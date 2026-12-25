import { randomBytes } from "node:crypto";
import {
    existsSync,
    lstatSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmdirSync,
    statSync,
    type Dirent,
    type Stats,
} from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { expandPath } from "./config.ts";
import type { AppConfig, StarredRepo } from "./types.ts";

const GITHUB_HTTPS_RE =
    /^(?:https?|git):\/\/(?:[^/@\s]+@)?github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i;
const GITHUB_SSH_SCP_RE =
    /^git@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i;
const GITHUB_SSH_URL_RE =
    /^ssh:\/\/(?:[^/@\s]+@)?github\.com(?::\d+)?\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i;
const REMOTE_SECTION_RE = /^\[\s*remote\s+"([^"]+)"\s*\]$/i;
const ANY_SECTION_RE = /^\[/;
const URL_LINE_RE = /^url\s*=\s*(.+)$/i;
const CLONE_STAGING_PREFIX = ".amulets-clone-";
const CLONE_STAGING_RE = /^\.amulets-clone-\d+-[0-9a-f]{8}$/;
const GIT_ERROR_LINE_RE = /^(?:fatal|error):/i;
const LINE_BREAK_RE = /\r?\n/;
const GITDIR_LINE_RE = /^gitdir:\s*(.+)$/i;
const PROGRESS_BREAK_RE = /[\r\n]+/;

export function hasControlOrWhitespace(str: string): boolean {
    for (let i = 0; i < str.length; i++) {
        const code = str.charCodeAt(i);
        if (code <= 0x20 || code === 0x7f) return true;
    }
    return false;
}

export function isSafeGitUrl(url: string): boolean {
    if (url.length === 0 || hasControlOrWhitespace(url)) return false;
    if (url.startsWith("https://")) {
        try {
            const parsed = new URL(url);
            return (
                parsed.protocol === "https:" &&
                parsed.hostname.length > 0 &&
                parsed.username.length === 0 &&
                parsed.password.length === 0
            );
        } catch {
            return false;
        }
    }
    if (url.startsWith("git@")) {
        return !url.startsWith("git@-") && url.includes(":");
    }
    if (url.startsWith("ssh://")) {
        if (url.startsWith("ssh://-")) return false;
        try {
            const parsed = new URL(url);
            return (
                parsed.protocol === "ssh:" &&
                parsed.hostname.length > 0 &&
                parsed.password.length === 0
            );
        } catch {
            return false;
        }
    }
    return false;
}

export function assertContainedPath(baseDir: string, targetPath: string): void {
    const base = expandPath(baseDir);
    const target = resolve(targetPath);
    const rel = relative(base, target);
    if (
        rel.length === 0 ||
        isAbsolute(rel) ||
        rel === ".." ||
        rel.startsWith(`..${sep}`)
    ) {
        throw new Error(`Refusing path outside clone directory: ${target}`);
    }
}

export function getRepoTargetPath(
    cloneDir: string,
    owner: string,
    name: string,
): string {
    if (
        !owner ||
        !name ||
        owner.includes("/") ||
        owner.includes("\\") ||
        name.includes("/") ||
        name.includes("\\")
    ) {
        throw new Error(`Invalid repository path segment: ${owner}/${name}`);
    }
    if (owner === "." || owner === ".." || name === "." || name === "..") {
        throw new Error(`Unsafe repository path segment: ${owner}/${name}`);
    }
    const base = expandPath(cloneDir);
    const target = resolve(base, owner, name);
    assertContainedPath(base, target);
    return target;
}

export function safeRepoTargetPath(
    cloneDir: string,
    repo: Pick<StarredRepo, "owner" | "name">,
): string | null {
    try {
        return getRepoTargetPath(cloneDir, repo.owner, repo.name);
    } catch {
        return null;
    }
}

export function parseGitHubSlugFromRemoteUrl(rawUrl: string): string | null {
    const url = rawUrl.trim();
    const match =
        GITHUB_HTTPS_RE.exec(url) ??
        GITHUB_SSH_SCP_RE.exec(url) ??
        GITHUB_SSH_URL_RE.exec(url);
    if (!match) return null;
    const owner = match[1];
    const name = match[2];
    if (!owner || !name) return null;
    return `${owner}/${name}`.toLowerCase();
}

function pathExistsNoFollow(targetPath: string): boolean {
    try {
        lstatSync(targetPath);
        return true;
    } catch (err) {
        if (
            err &&
            typeof err === "object" &&
            "code" in err &&
            err.code === "ENOENT"
        ) {
            return false;
        }
        return true;
    }
}

function resolveGitConfigPath(
    dirPath: string,
    realBase: string,
): string | null {
    const dotGit = join(dirPath, ".git");
    let stat: Stats;
    try {
        stat = lstatSync(dotGit);
    } catch {
        return null;
    }
    if (stat.isDirectory()) {
        return join(dotGit, "config");
    }
    if (stat.isFile()) {
        try {
            const firstLine = readFileSync(dotGit, "utf8").split(
                LINE_BREAK_RE,
            )[0];
            const match = firstLine?.match(GITDIR_LINE_RE);
            if (!match?.[1]) return null;
            const gitDir = resolve(dirPath, match[1].trim());
            const realGitDir = isContainedRealDir(realBase, gitDir);
            if (!realGitDir || !statSync(realGitDir).isDirectory()) return null;
            const commonDirFile = join(realGitDir, "commondir");
            try {
                if (lstatSync(commonDirFile).isFile()) {
                    const rel = readFileSync(commonDirFile, "utf8").trim();
                    if (rel) {
                        const commonDir = resolve(realGitDir, rel);
                        const realCommonDir = isContainedRealDir(
                            realBase,
                            commonDir,
                        );
                        if (
                            realCommonDir &&
                            statSync(realCommonDir).isDirectory()
                        ) {
                            return join(realCommonDir, "config");
                        }
                    }
                }
            } catch {
                // No commondir file or unreadable; fall back to gitDir/config.
            }
            return join(realGitDir, "config");
        } catch {
            return null;
        }
    }
    return null;
}

function isGitRepository(dirPath: string, realBase: string): boolean {
    return resolveGitConfigPath(dirPath, realBase) !== null;
}

function readGitHubRemoteSlug(
    dirPath: string,
    realBase: string,
): string | null {
    const configPath = resolveGitConfigPath(dirPath, realBase);
    if (!configPath) return null;

    let content: string;
    try {
        if (!lstatSync(configPath).isFile()) return null;
        const realConfig = realpathSync(configPath);
        assertContainedPath(realBase, realConfig);
        content = String(readFileSync(realConfig, "utf8"));
    } catch {
        return null;
    }

    let currentRemote: string | null = null;
    let originSlug: string | null = null;
    let fallbackSlug: string | null = null;

    for (const rawLine of content.split(LINE_BREAK_RE)) {
        const line = rawLine.trim();
        if (line.length === 0 || line.startsWith("#") || line.startsWith(";")) {
            continue;
        }
        const section = REMOTE_SECTION_RE.exec(line);
        if (section) {
            currentRemote = section[1] ?? null;
            continue;
        }
        if (ANY_SECTION_RE.test(line)) {
            currentRemote = null;
            continue;
        }
        if (!currentRemote) continue;

        const urlMatch = URL_LINE_RE.exec(line);
        if (!urlMatch?.[1]) continue;

        const slug = parseGitHubSlugFromRemoteUrl(urlMatch[1]);
        if (!slug) continue;

        if (currentRemote === "origin") {
            originSlug = slug;
            break;
        }
        if (!fallbackSlug) {
            fallbackSlug = slug;
        }
    }

    return originSlug ?? fallbackSlug;
}

function isContainedRealDir(realBase: string, dirPath: string): string | null {
    try {
        const real = realpathSync(dirPath);
        assertContainedPath(realBase, real);
        return real;
    } catch {
        return null;
    }
}

/**
 * Finds flat `<cloneDir>/<repo>` and nested `<cloneDir>/<owner>/<repo>` clones
 * in one pass, mapped from lowercase `owner/repo` slug to absolute path.
 * Prefers nested canonical paths over flat clones so deleting a duplicate
 * leaves the original intact.
 */
export function discoverLocalRepos(cloneDir: string): Map<string, string> {
    const discovered = new Map<string, string>();
    const canonicalSlugs = new Set<string>();

    let base: string;
    try {
        base = expandPath(cloneDir);
    } catch {
        return discovered;
    }
    if (!existsSync(base)) return discovered;

    let realBase: string;
    try {
        realBase = realpathSync(base);
    } catch {
        return discovered;
    }

    let topEntries: Dirent[];
    try {
        topEntries = readdirSync(realBase, { withFileTypes: true });
    } catch {
        return discovered;
    }

    for (const entry of topEntries) {
        const entryName = String(entry.name);
        if (
            (!entry.isDirectory() && !entry.isSymbolicLink()) ||
            entryName === ".git" ||
            CLONE_STAGING_RE.test(entryName) ||
            entryName.endsWith(".app")
        ) {
            continue;
        }
        const entryPath = join(base, entryName);
        const realEntry = isContainedRealDir(realBase, entryPath);
        if (!realEntry) continue;

        if (isGitRepository(realEntry, realBase)) {
            const slug = readGitHubRemoteSlug(realEntry, realBase);
            if (slug && !canonicalSlugs.has(slug) && !discovered.has(slug)) {
                discovered.set(slug, entryPath);
            }
            continue;
        }

        let childEntries: Dirent[];
        try {
            childEntries = readdirSync(realEntry, { withFileTypes: true });
        } catch {
            continue;
        }

        for (const child of childEntries) {
            const childName = String(child.name);
            if (
                (!child.isDirectory() && !child.isSymbolicLink()) ||
                CLONE_STAGING_RE.test(childName)
            ) {
                continue;
            }
            const childPath = join(entryPath, childName);
            const realChild = isContainedRealDir(realBase, childPath);
            if (!realChild || !isGitRepository(realChild, realBase)) continue;

            const remoteSlug = readGitHubRemoteSlug(realChild, realBase);
            const pathSlug = `${entryName}/${childName}`.toLowerCase();
            const slug = remoteSlug ?? pathSlug;
            const isCanonical = slug === pathSlug;

            if (isCanonical) {
                discovered.set(slug, childPath);
                canonicalSlugs.add(slug);
            } else if (!canonicalSlugs.has(slug) && !discovered.has(slug)) {
                discovered.set(slug, childPath);
            }
        }
    }

    return discovered;
}

export function matchLocalRepos(
    discovered: ReadonlyMap<string, string>,
    repos: readonly StarredRepo[],
): Map<string, string> {
    const matched = new Map<string, string>();
    if (repos.length === 0 || discovered.size === 0) return matched;

    for (const repo of repos) {
        const localPath = discovered.get(repo.fullName.toLowerCase());
        if (localPath) {
            matched.set(repo.fullName, localPath);
        }
    }
    return matched;
}

export function scanLocalRepos(
    cloneDir: string,
    repos: readonly StarredRepo[],
): Map<string, string> {
    if (repos.length === 0) return new Map();
    return matchLocalRepos(discoverLocalRepos(cloneDir), repos);
}

export function findLocalRepoPath(
    cloneDir: string,
    repo: Pick<StarredRepo, "owner" | "name">,
): string | null {
    const target = safeRepoTargetPath(cloneDir, repo);
    if (target) {
        try {
            const realBase = realpathSync(expandPath(cloneDir));
            const realTarget = isContainedRealDir(realBase, target);
            if (realTarget && isGitRepository(realTarget, realBase)) {
                const remoteSlug = readGitHubRemoteSlug(realTarget, realBase);
                const expectedSlug = `${repo.owner}/${repo.name}`.toLowerCase();
                if (!remoteSlug || remoteSlug === expectedSlug) {
                    return target;
                }
            }
        } catch {
            // Base directory may not exist yet.
        }
    }
    const slug = `${repo.owner}/${repo.name}`.toLowerCase();
    return discoverLocalRepos(cloneDir).get(slug) ?? null;
}

function buildGitEnv(token?: string): Record<string, string | undefined> {
    const env: Record<string, string | undefined> = {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
    };
    delete env.GIT_DIR;
    delete env.GIT_WORK_TREE;
    delete env.GIT_COMMON_DIR;
    delete env.GIT_INDEX_FILE;
    delete env.GIT_OBJECT_DIRECTORY;
    delete env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
    const trimmed = token?.trim();
    if (trimmed) {
        const basic = Buffer.from(`x-access-token:${trimmed}`, "utf8").toString(
            "base64",
        );
        env.GIT_CONFIG_COUNT = "1";
        env.GIT_CONFIG_KEY_0 = "http.https://github.com/.extraheader";
        env.GIT_CONFIG_VALUE_0 = `Authorization: basic ${basic}`;
    }
    return env;
}

async function readProgressStream(
    stream: ReadableStream<Uint8Array>,
    onProgress?: (line: string) => void,
): Promise<string> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let lastLine = "";
    let lastErrorLine = "";

    const recordLine = (line: string) => {
        lastLine = line;
        if (GIT_ERROR_LINE_RE.test(line)) {
            lastErrorLine = line;
        }
        onProgress?.(line);
    };

    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const parts = buffer.split(PROGRESS_BREAK_RE);
        buffer = parts.pop() ?? "";
        for (const part of parts) {
            const trimmed = part.trim();
            if (trimmed.length > 0) {
                recordLine(trimmed);
            }
        }
    }
    const trailing = (buffer + decoder.decode()).trim();
    if (trailing.length > 0) {
        recordLine(trailing);
    }
    return lastErrorLine || lastLine;
}

function resolveContainedLocalRepo(
    cloneDir: string,
    targetPath: string,
): { realBase: string; realTarget: string } {
    const base = expandPath(cloneDir);
    const resolvedTarget = resolve(targetPath);
    let realBase: string;
    try {
        realBase = realpathSync(base);
    } catch {
        throw new Error(`Clone directory not found: ${base}`);
    }

    let lexicallyContained = false;
    try {
        assertContainedPath(base, resolvedTarget);
        lexicallyContained = true;
    } catch {
        // Retry against realBase below.
    }
    if (!lexicallyContained) {
        assertContainedPath(realBase, resolvedTarget);
    }

    let realTarget: string;
    try {
        realTarget = realpathSync(resolvedTarget);
    } catch {
        throw new Error(`Directory not found: ${resolvedTarget}`);
    }
    assertContainedPath(realBase, realTarget);
    if (!isGitRepository(realTarget, realBase)) {
        throw new Error(`Not a git repository: ${realTarget}`);
    }
    return { realBase, realTarget };
}

async function runGitRevParse(
    cwd: string,
    args: string[],
    env: Record<string, string | undefined>,
    signal?: AbortSignal,
): Promise<{ exitCode: number; stdout: string }> {
    const proc = Bun.spawn(["git", "-C", cwd, "rev-parse", ...args], {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
        env,
    });
    const onAbort = () => proc.kill();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
        const stdout = await new Response(proc.stdout).text();
        const exitCode = await proc.exited;
        return { exitCode, stdout };
    } finally {
        signal?.removeEventListener("abort", onAbort);
    }
}

async function assertEffectiveGitPathsContained(
    realBase: string,
    realTarget: string,
    env: Record<string, string | undefined>,
    signal?: AbortSignal,
): Promise<void> {
    const res = await runGitRevParse(
        realTarget,
        ["--show-toplevel", "--absolute-git-dir", "--git-common-dir"],
        env,
        signal,
    );
    if (signal?.aborted) {
        throw new Error("Pull cancelled");
    }
    const lines = res.stdout
        .split(LINE_BREAK_RE)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
    if (res.exitCode !== 0 || lines.length < 3) {
        throw new Error(`Unable to verify git repository: ${realTarget}`);
    }
    for (const rawPath of lines.slice(0, 3)) {
        const resolved = resolve(realTarget, rawPath);
        let realResolved: string;
        try {
            realResolved = realpathSync(resolved);
        } catch {
            throw new Error(`Refusing unresolvable git path: ${rawPath}`);
        }
        assertContainedPath(realBase, realResolved);
    }
}

async function readGitHead(
    realTarget: string,
    env: Record<string, string | undefined>,
    signal?: AbortSignal,
): Promise<string | null> {
    const res = await runGitRevParse(
        realTarget,
        ["--verify", "-q", "HEAD"],
        env,
        signal,
    );
    if (res.exitCode !== 0) return null;
    const head = res.stdout.trim();
    return head.length > 0 ? head : null;
}

export async function pullLocalRepo(
    cloneDir: string,
    targetPath: string,
    onProgress?: (line: string) => void,
    token?: string,
    signal?: AbortSignal,
): Promise<"updated" | "up-to-date"> {
    if (signal?.aborted) {
        throw new Error("Pull cancelled");
    }
    const { realBase, realTarget } = resolveContainedLocalRepo(
        cloneDir,
        targetPath,
    );
    const env = buildGitEnv(token);
    await assertEffectiveGitPathsContained(realBase, realTarget, env, signal);
    const beforeHead = await readGitHead(realTarget, env, signal);
    if (signal?.aborted) {
        throw new Error("Pull cancelled");
    }

    const proc = Bun.spawn(
        ["git", "-C", realTarget, "pull", "--ff-only", "--progress"],
        {
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
            env,
        },
    );
    const onAbort = () => proc.kill();
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
        const [stdout, lastErrorLine] = await Promise.all([
            new Response(proc.stdout).text(),
            readProgressStream(proc.stderr, onProgress),
        ]);
        const exitCode = await proc.exited;
        if (signal?.aborted) {
            throw new Error("Pull cancelled");
        }
        if (exitCode !== 0) {
            throw new Error(
                lastErrorLine ||
                    stdout.trim() ||
                    `git pull failed with exit code ${exitCode}`,
            );
        }
        const afterHead = await readGitHead(realTarget, env, signal);
        if (signal?.aborted) {
            throw new Error("Pull cancelled");
        }
        return beforeHead !== null && beforeHead === afterHead
            ? "up-to-date"
            : "updated";
    } finally {
        signal?.removeEventListener("abort", onAbort);
    }
}

export async function cloneRepo(
    repo: StarredRepo,
    config: AppConfig,
    onProgress?: (line: string) => void,
    token?: string,
    signal?: AbortSignal,
): Promise<string> {
    if (signal?.aborted) {
        throw new Error("Clone cancelled");
    }
    const base = expandPath(config.cloneDir);
    const target = getRepoTargetPath(base, repo.owner, repo.name);
    if (pathExistsNoFollow(target)) {
        throw new Error(`Directory already exists: ${target}`);
    }

    const url = config.protocol === "ssh" ? repo.sshUrl : repo.cloneUrl;
    if (!isSafeGitUrl(url)) {
        throw new Error(`Refusing unsafe git URL: ${url}`);
    }

    const ownerDir = dirname(target);
    if (existsSync(base) && existsSync(ownerDir)) {
        assertContainedPath(realpathSync(base), realpathSync(ownerDir));
    }
    mkdirSync(ownerDir, { recursive: true });
    const realBase = realpathSync(base);
    assertContainedPath(realBase, realpathSync(ownerDir));

    // Clone into a sibling staging dir so killed or failed clones never block target.
    const stagingPath = join(
        ownerDir,
        `${CLONE_STAGING_PREFIX}${process.pid}-${randomBytes(4).toString("hex")}`,
    );
    const args = ["git", "clone", "--progress"];
    if (config.shallow) args.push("--depth", "1");
    args.push("--", url, stagingPath);

    const env = buildGitEnv(config.protocol === "https" ? token : undefined);

    const cleanupStaging = async () => {
        try {
            if (existsSync(stagingPath)) {
                const realStaging = realpathSync(stagingPath);
                assertContainedPath(realBase, realStaging);
                await rm(stagingPath, { recursive: true, force: true });
            }
        } catch {
            // Best-effort cleanup of staging dir.
        }
        try {
            rmdirSync(ownerDir);
        } catch {
            // Keep owner dir if another entry exists inside it.
        }
    };

    const proc = Bun.spawn(args, {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "pipe",
        env,
    });
    const onAbort = () => proc.kill();
    signal?.addEventListener("abort", onAbort, { once: true });

    let committed = false;
    try {
        const lastErrorLine = await readProgressStream(proc.stderr, onProgress);

        const exitCode = await proc.exited;
        if (signal?.aborted) {
            throw new Error("Clone cancelled");
        }
        if (exitCode !== 0) {
            throw new Error(
                lastErrorLine || `git clone failed with exit code ${exitCode}`,
            );
        }
        if (pathExistsNoFollow(target)) {
            throw new Error(`Directory already exists: ${target}`);
        }
        renameSync(stagingPath, target);
        committed = true;
        return target;
    } finally {
        signal?.removeEventListener("abort", onAbort);
        if (!committed) {
            await cleanupStaging();
        }
    }
}

export async function deleteLocalRepo(
    cloneDir: string,
    targetPath: string,
): Promise<string> {
    const base = expandPath(cloneDir);
    const resolvedTarget = resolve(targetPath);
    let realBase: string;
    try {
        realBase = realpathSync(base);
    } catch {
        throw new Error(`Clone directory not found: ${base}`);
    }

    // Accept targets under either the logical or real base path, such as
    // /tmp and /private/tmp on macOS. Real containment is enforced below.
    let lexicallyContained = false;
    try {
        assertContainedPath(base, resolvedTarget);
        lexicallyContained = true;
    } catch {
        // Retry against realBase below.
    }
    if (!lexicallyContained) {
        assertContainedPath(realBase, resolvedTarget);
    }

    // Use lstatSync so symlinks are detected without following them.
    let stat: Stats;
    try {
        stat = lstatSync(resolvedTarget);
    } catch {
        throw new Error(`Directory not found: ${resolvedTarget}`);
    }

    const parentDir = dirname(resolvedTarget);
    const realParent = realpathSync(parentDir);
    if (realParent !== realBase) {
        assertContainedPath(realBase, realParent);
    }

    if (stat.isSymbolicLink()) {
        await rm(resolvedTarget, { force: false });
    } else {
        const realTarget = realpathSync(resolvedTarget);
        assertContainedPath(realBase, realTarget);
        if (!isGitRepository(realTarget, realBase)) {
            throw new Error(
                `Refusing to delete non-git directory: ${realTarget}`,
            );
        }
        await rm(resolvedTarget, { recursive: true, force: false });
    }

    // Clean up an empty owner directory for nested clones, never cloneDir itself.
    if (realParent !== realBase) {
        try {
            rmdirSync(parentDir);
        } catch {
            // Non-empty owner directory; keep it.
        }
    }
    return resolvedTarget;
}
