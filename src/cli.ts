import { parseArgs } from "node:util";
import { version as VERSION } from "../package.json" with { type: "json" };
import {
    clearSessionCache,
    deleteKeychainToken,
    pollDeviceToken,
    requestDeviceCode,
    resolveAuthSession,
    resolveClientId,
    verifyAndSaveToken,
    type AuthSession,
} from "./auth.ts";
import {
    loadConfig,
    resolveCloneDir,
    saveConfig,
    type Config,
} from "./config.ts";
import { filterRepos, type SortMode } from "./filter.ts";
import { shortenPath } from "./fs.ts";
import {
    cloneRepo,
    deleteLocalRepo,
    findLocalRepoPath,
    findLocalRepos,
    tryGetRepoPath,
} from "./git.ts";
import {
    fetchStarredRepos,
    isStarCacheFresh,
    isUnauthorizedError,
    isValidGitHubRepo,
    loadStarCache,
    saveStarCache,
    type StarredRepo,
} from "./github.ts";
import {
    formatHistoryLine,
    loadHistoryEntries,
    saveHistoryEntry,
} from "./history.ts";

export interface UILaunchOptions {
    config: Config;
    initialSession: AuthSession | null;
    initialRepos: StarredRepo[];
    initialQuery?: string;
    initialLocalOnly?: boolean;
    initialSortMode?: SortMode;
    refreshOnStart: boolean;
}

export interface CliDeps {
    loadConfig: typeof loadConfig;
    saveConfig: typeof saveConfig;
    resolveAuthSession: typeof resolveAuthSession;
    loadStarCache: typeof loadStarCache;
    saveStarCache: typeof saveStarCache;
    fetchStarredRepos: typeof fetchStarredRepos;
    findLocalRepoPath: typeof findLocalRepoPath;
    findLocalRepos: typeof findLocalRepos;
    cloneRepo: typeof cloneRepo;
    deleteLocalRepo: typeof deleteLocalRepo;
    loadHistoryEntries: typeof loadHistoryEntries;
    saveHistoryEntry: typeof saveHistoryEntry;
    deleteKeychainToken: typeof deleteKeychainToken;
    verifyAndSaveToken: typeof verifyAndSaveToken;
    resolveClientId: typeof resolveClientId;
    requestDeviceCode: typeof requestDeviceCode;
    pollDeviceToken: typeof pollDeviceToken;
    readSecretLine: typeof readSecretLine;
    readStdin: () => Promise<string>;
    isStdinTTY: boolean;
    isStdoutTTY: boolean;
    isCI?: boolean;
    term?: string;
    writeStdout: (text: string) => void;
    writeStderr: (text: string) => void;
    launchUI: (opts: UILaunchOptions) => Promise<void>;
}

const TOKEN_RE = /^[!-~]+$/;

const TOP_LEVEL_HELP = `amulets ${VERSION} — minimal TUI and CLI for GitHub starred repositories

Usage:
  amulets [options]
  amulets <command> [args] [options]

Commands:
  clone <owner/repo>  Clone a starred repo (no-op if already local)
  path <owner/repo>   Print local path of a cloned repo
  rm <owner/repo>     Delete a local git clone (requires --yes)

Options:
  --dir <path>        Set and persist default clone directory
  --refresh           Force full refresh from GitHub (ignore cache)
  --print             Print starred owner/repo lines to stdout
  --json              Output JSON to stdout (with --print/--history/commands)
  --filter <query>    Filter results by name, language, or description (TUI or --print/--json)
  --local             Limit to locally cloned repos (TUI or --print/--json)
  --sort <mode>       Sort results: starred, stars, or pushed (TUI or --print/--json)
  --login             Authenticate with GitHub and save to OS Keychain
  --token-stdin       Read PAT from stdin (use with --login)
  --logout            Remove stored Keychain token
  --history           Print recently cloned or interacted-with projects
  --version, -v       Show version
  --help, -h          Show this help

Auth order:
  1. GITHUB_TOKEN or GH_TOKEN environment variable (headless-friendly)
  2. OS Keychain (via --login)
  3. gh auth token (GitHub CLI)

Examples:
  amulets
  amulets --print --filter "zig cli"
  amulets --json --local
  amulets --history --json
  amulets --dir ~/code
  printf '%s' "$GITHUB_TOKEN" | amulets --login --token-stdin
  amulets clone trycompai/comp
  amulets clone --help

Keybindings (TUI):
  ↑/↓, j/k            Move selection (g/G top/bottom, PgUp/PgDn page)
  ↵ / Space           Clone repo, or delete with confirmation if already local
  e                   Open local repo in primary editor
  u                   Pull latest changes for local repo (fast-forward only)
  o                   Open repo on GitHub in primary browser
  y                   Copy local path (if cloned) or GitHub URL to clipboard
  /                   Filter repositories
  l                   Toggle local-only repositories
  s                   Cycle sort order (starred / stars / pushed)
  c                   Configure clone directory
  p                   Toggle clone protocol (https/ssh)
  a                   Authentication menu
  q / Esc             Cancel active clone/pull first, then quit (Esc also clears active filter)
`;

const CLONE_HELP = `amulets clone — clone a starred GitHub repository

Usage:
  amulets clone <owner/repo> [options]

Options:
  --dir <path>    Clone into <path> for this run only (does not change config)
  --ssh           Use SSH URL for this run
  --https         Use HTTPS URL for this run
  --shallow       Clone with --depth 1
  --refresh       Force refresh of starred repositories from GitHub
  --dry-run       Show what would happen without cloning
  --json          Output structured JSON to stdout
  --help, -h      Show this help

Examples:
  amulets clone trycompai/comp
  amulets clone trycompai/comp --dir ~/code --shallow
  amulets clone trycompai/comp --dry-run --json
  cd "$(amulets clone trycompai/comp)"
`;

const PATH_HELP = `amulets path — print local path of a cloned repository

Usage:
  amulets path <owner/repo> [options]

Options:
  --dir <path>    Search <path> for this run only (does not change config)
  --json          Output structured JSON to stdout
  --help, -h      Show this help

Examples:
  amulets path trycompai/comp
  amulets path trycompai/comp --dir ~/code --json
  cd "$(amulets path trycompai/comp)"
`;

const RM_HELP = `amulets rm — delete a locally cloned git repository

Usage:
  amulets rm <owner/repo> [options]

Options:
  --dir <path>    Search <path> for this run only (does not change config)
  --yes, -y       Confirm deletion (required to actually remove files)
  --dry-run       Show the exact path that would be deleted
  --json          Output structured JSON to stdout
  --help, -h      Show this help

Examples:
  amulets rm trycompai/comp --dry-run
  amulets rm trycompai/comp --yes
  amulets rm trycompai/comp --dir ~/code --yes --json
`;

class DefaultCliDeps implements CliDeps {
    loadConfig = loadConfig;
    saveConfig = saveConfig;
    resolveAuthSession = resolveAuthSession;
    loadStarCache = loadStarCache;
    saveStarCache = saveStarCache;
    fetchStarredRepos = fetchStarredRepos;
    findLocalRepoPath = findLocalRepoPath;
    findLocalRepos = findLocalRepos;
    cloneRepo = cloneRepo;
    deleteLocalRepo = deleteLocalRepo;
    loadHistoryEntries = loadHistoryEntries;
    saveHistoryEntry = saveHistoryEntry;
    deleteKeychainToken = deleteKeychainToken;
    verifyAndSaveToken = verifyAndSaveToken;
    resolveClientId = resolveClientId;
    requestDeviceCode = requestDeviceCode;
    pollDeviceToken = pollDeviceToken;
    readSecretLine = readSecretLine;
    readStdin = () => Bun.stdin.text();
    writeStdout = (text: string) => {
        process.stdout.write(text);
    };
    writeStderr = (text: string) => {
        process.stderr.write(text);
    };
    launchUI: (opts: UILaunchOptions) => Promise<void>;

    constructor(launchUI: (opts: UILaunchOptions) => Promise<void>) {
        this.launchUI = launchUI;
    }

    get isStdinTTY(): boolean {
        return Boolean(process.stdin.isTTY);
    }

    get isStdoutTTY(): boolean {
        return Boolean(process.stdout.isTTY);
    }

    get isCI(): boolean {
        const value = process.env.CI?.trim().toLowerCase();
        return (
            value !== undefined &&
            value !== "" &&
            value !== "0" &&
            value !== "false"
        );
    }

    get term(): string | undefined {
        const value = process.env.TERM;
        return typeof value === "string" ? String(value) : undefined;
    }
}

function writeJson(deps: CliDeps, payload: unknown): void {
    deps.writeStdout(`${JSON.stringify(payload, null, 2)}\n`);
}

function requireSingleRepoArg(
    positionals: string[],
    command: "clone" | "path" | "rm",
    example: string,
): { owner: string; name: string; fullName: string } {
    if (positionals.length !== 1 || !positionals[0]) {
        throw new Error(
            `Expected one <owner/repo> argument.\n  Example: ${example}`,
        );
    }
    const raw = positionals[0];
    const parts = raw.trim().split("/");
    const [owner, name] = parts;
    if (parts.length !== 2 || !owner || !name) {
        throw new Error(
            `Invalid repository "${raw}". Expected <owner/repo>.\n  Example: amulets ${command} trycompai/comp`,
        );
    }
    if (!isValidGitHubRepo(owner, name)) {
        throw new Error(`Invalid GitHub repository: ${owner}/${name}`);
    }
    return { owner, name, fullName: `${owner}/${name}` };
}

function missingValueError(flag: string, example: string): Error {
    return new Error(`Missing value for ${flag}. Example: ${example}`);
}

function unauthenticatedError(): Error {
    return new Error(
        "Not authenticated. Run `amulets --login`, run `gh auth login`, or set GITHUB_TOKEN / GH_TOKEN.",
    );
}

async function readSecretLine(promptLabel: string): Promise<string> {
    if (!process.stdin.isTTY) {
        return (prompt(promptLabel) ?? "").trim();
    }
    return new Promise((resolve, reject) => {
        const stdin = process.stdin;
        const prevRaw = stdin.isRaw;
        stdin.setRawMode(true);
        stdin.resume();
        process.stdout.write(`${promptLabel} `);
        let value = "";

        const cleanup = () => {
            stdin.off("data", onData);
            stdin.off("end", onEnd);
            stdin.setRawMode(Boolean(prevRaw));
            stdin.pause();
        };

        const onEnd = () => {
            cleanup();
            process.stdout.write("\n");
            resolve(value.trim());
        };

        const onData = (chunk: Buffer) => {
            for (const ch of chunk.toString("utf8")) {
                if (ch === "\u0003") {
                    cleanup();
                    process.stdout.write("\n");
                    reject(new Error("Cancelled."));
                    return;
                }
                if (ch === "\u0004") {
                    cleanup();
                    process.stdout.write("\n");
                    if (value.length === 0) {
                        reject(new Error("Cancelled."));
                    } else {
                        resolve(value.trim());
                    }
                    return;
                }
                if (ch === "\r" || ch === "\n") {
                    cleanup();
                    process.stdout.write("\n");
                    resolve(value.trim());
                    return;
                }
                if (ch === "\u007f" || ch === "\b") {
                    if (value.length > 0) value = value.slice(0, -1);
                    continue;
                }
                value += ch;
            }
        };
        stdin.on("data", onData);
        stdin.once("end", onEnd);
    });
}

function parseDirFlag(
    raw: string | undefined,
    example: string,
): string | undefined {
    if (raw === undefined) return undefined;
    if (raw.startsWith("-")) {
        throw missingValueError("--dir", example);
    }
    return resolveCloneDir(raw);
}

function parseSortFlag(raw: string | undefined): SortMode | undefined {
    if (raw === undefined) return undefined;
    if (raw.startsWith("-")) {
        throw missingValueError("--sort", "amulets --print --sort stars");
    }
    const normalized = raw.trim().toLowerCase();
    if (
        normalized === "starred" ||
        normalized === "stars" ||
        normalized === "pushed"
    ) {
        return normalized;
    }
    throw new Error(
        `Invalid --sort value "${raw}". Expected: starred, stars, or pushed.`,
    );
}

function trySaveHistoryEntry(
    deps: CliDeps,
    repo: string,
    action: "cloned" | "deleted",
    path: string,
): void {
    try {
        deps.saveHistoryEntry({ repo, action, path });
    } catch {
        // History tracking is best-effort and must never fail repo commands.
    }
}

async function fetchAndCacheStarredRepos(
    deps: CliDeps,
    session: AuthSession,
): Promise<StarredRepo[]> {
    try {
        const result = await deps.fetchStarredRepos({
            token: session.token,
        });
        try {
            deps.saveStarCache(session.login, result.repos, result.totalCount);
        } catch {
            // Star caching is best-effort and must never fail star listing or cloning.
        }
        return result.repos;
    } catch (err) {
        if (isUnauthorizedError(err)) {
            clearSessionCache();
        }
        throw err;
    }
}

async function resolveStarredRepo(
    deps: CliDeps,
    session: AuthSession,
    slug: string,
    name: string,
    refresh: boolean,
): Promise<StarredRepo> {
    const target = slug.toLowerCase();
    const cached = refresh ? null : deps.loadStarCache(session.login);
    if (cached && isStarCacheFresh(cached)) {
        const fromCache = cached.repos.find(
            (r) => r.fullName.toLowerCase() === target,
        );
        if (fromCache) return fromCache;
    }

    const repos = await fetchAndCacheStarredRepos(deps, session);
    const found = repos.find((r) => r.fullName.toLowerCase() === target);
    if (!found) {
        throw new Error(
            `Repository not found in @${session.login}'s stars: ${slug}\n  Search stars: amulets --print --filter "${name}"`,
        );
    }
    return found;
}

async function cloneWithSignalHandling(
    deps: CliDeps,
    repo: StarredRepo,
    config: Config,
    token: string,
): Promise<
    { ok: true; path: string } | { ok: false; exitCode: 129 | 130 | 143 }
> {
    const controller = new AbortController();
    let cancelledSignal: NodeJS.Signals | null = null;
    const onSignal = (sig: NodeJS.Signals) => {
        if (cancelledSignal) return;
        cancelledSignal = sig;
        controller.abort();
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    process.on("SIGHUP", onSignal);

    try {
        const path = await deps.cloneRepo(
            repo,
            config,
            undefined,
            token,
            controller.signal,
        );
        return { ok: true, path };
    } catch (err) {
        if (!cancelledSignal) throw err;
        if (cancelledSignal === "SIGINT") return { ok: false, exitCode: 130 };
        if (cancelledSignal === "SIGHUP") return { ok: false, exitCode: 129 };
        return { ok: false, exitCode: 143 };
    } finally {
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
        process.off("SIGHUP", onSignal);
    }
}

async function runCloneCommand(argv: string[], deps: CliDeps): Promise<number> {
    const { values, positionals } = parseArgs({
        args: argv,
        strict: true,
        allowPositionals: true,
        options: {
            dir: { type: "string" },
            ssh: { type: "boolean", default: false },
            https: { type: "boolean", default: false },
            shallow: { type: "boolean", default: false },
            refresh: { type: "boolean", default: false },
            "dry-run": { type: "boolean", default: false },
            json: { type: "boolean", default: false },
            help: { type: "boolean", short: "h", default: false },
        },
    });

    if (values.help) {
        deps.writeStdout(CLONE_HELP);
        return 0;
    }
    if (values.ssh && values.https) {
        throw new Error("Choose either --ssh or --https, not both.");
    }
    const slug = requireSingleRepoArg(
        positionals,
        "clone",
        "amulets clone trycompai/comp",
    );
    const dirOverride = parseDirFlag(
        values.dir,
        "amulets clone trycompai/comp --dir ~/code",
    );
    const baseConfig = deps.loadConfig();
    const config: Config = {
        cloneDir: dirOverride ?? baseConfig.cloneDir,
        protocol: values.ssh
            ? "ssh"
            : values.https
              ? "https"
              : baseConfig.protocol,
        shallow: values.shallow || baseConfig.shallow,
        clientId: baseConfig.clientId,
    };
    const dryRun = values["dry-run"];

    const existingPath = deps.findLocalRepoPath(config.cloneDir, slug);
    if (existingPath) {
        if (values.json) {
            writeJson(deps, {
                repo: slug.fullName,
                path: existingPath,
                alreadyCloned: true,
                dryRun,
            });
        } else {
            deps.writeStdout(`${existingPath}\n`);
        }
        return 0;
    }

    if (dryRun) {
        const plannedPath = tryGetRepoPath(config.cloneDir, slug);
        if (!plannedPath) {
            throw new Error(
                `Refusing unsafe repository path: ${slug.fullName}`,
            );
        }
        if (values.json) {
            writeJson(deps, {
                repo: slug.fullName,
                path: plannedPath,
                protocol: config.protocol,
                shallow: config.shallow,
                alreadyCloned: false,
                dryRun: true,
            });
        } else {
            deps.writeStdout(
                `would clone ${slug.fullName} -> ${plannedPath} (${config.protocol}${config.shallow ? ", shallow" : ""})\n`,
            );
        }
        return 0;
    }

    const session = await deps.resolveAuthSession();
    if (!session) {
        throw unauthenticatedError();
    }

    const repo = await resolveStarredRepo(
        deps,
        session,
        slug.fullName,
        slug.name,
        values.refresh,
    );
    const outcome = await cloneWithSignalHandling(
        deps,
        repo,
        config,
        session.token,
    );
    if (!outcome.ok) return outcome.exitCode;

    const { path } = outcome;
    trySaveHistoryEntry(deps, repo.fullName, "cloned", path);

    if (values.json) {
        writeJson(deps, {
            repo: repo.fullName,
            path,
            protocol: config.protocol,
            shallow: config.shallow,
            alreadyCloned: false,
            dryRun: false,
        });
    } else {
        deps.writeStdout(`${path}\n`);
    }
    return 0;
}

function runPathCommand(argv: string[], deps: CliDeps): number {
    const { values, positionals } = parseArgs({
        args: argv,
        strict: true,
        allowPositionals: true,
        options: {
            dir: { type: "string" },
            json: { type: "boolean", default: false },
            help: { type: "boolean", short: "h", default: false },
        },
    });

    if (values.help) {
        deps.writeStdout(PATH_HELP);
        return 0;
    }
    const slug = requireSingleRepoArg(
        positionals,
        "path",
        "amulets path trycompai/comp",
    );
    const dirOverride = parseDirFlag(
        values.dir,
        "amulets path trycompai/comp --dir ~/code",
    );
    const cloneDir = dirOverride ?? deps.loadConfig().cloneDir;
    const localPath = deps.findLocalRepoPath(cloneDir, slug);

    if (!localPath) {
        if (values.json) {
            writeJson(deps, { repo: slug.fullName, path: null });
        } else {
            deps.writeStderr(
                `amulets: Not cloned locally: ${slug.fullName}\n  Clone it: amulets clone ${slug.fullName}\n`,
            );
        }
        return 1;
    }

    if (values.json) {
        writeJson(deps, { repo: slug.fullName, path: localPath });
    } else {
        deps.writeStdout(`${localPath}\n`);
    }
    return 0;
}

async function runRmCommand(argv: string[], deps: CliDeps): Promise<number> {
    const { values, positionals } = parseArgs({
        args: argv,
        strict: true,
        allowPositionals: true,
        options: {
            dir: { type: "string" },
            yes: { type: "boolean", short: "y", default: false },
            "dry-run": { type: "boolean", default: false },
            json: { type: "boolean", default: false },
            help: { type: "boolean", short: "h", default: false },
        },
    });

    if (values.help) {
        deps.writeStdout(RM_HELP);
        return 0;
    }
    const slug = requireSingleRepoArg(
        positionals,
        "rm",
        "amulets rm trycompai/comp --dry-run",
    );
    const dirOverride = parseDirFlag(
        values.dir,
        "amulets rm trycompai/comp --dir ~/code --yes",
    );
    const cloneDir = dirOverride ?? deps.loadConfig().cloneDir;
    const localPath = deps.findLocalRepoPath(cloneDir, slug);
    const dryRun = values["dry-run"];

    if (!localPath) {
        if (values.json) {
            writeJson(deps, {
                repo: slug.fullName,
                path: null,
                removed: false,
                dryRun,
            });
        } else {
            deps.writeStdout(`Not cloned locally: ${slug.fullName}\n`);
        }
        return 0;
    }

    if (dryRun) {
        if (values.json) {
            writeJson(deps, {
                repo: slug.fullName,
                path: localPath,
                removed: false,
                dryRun: true,
            });
        } else {
            deps.writeStdout(`would remove ${localPath}\n`);
        }
        return 0;
    }

    if (!values.yes) {
        throw new Error(
            `Refusing to delete ${localPath} without --yes.\n  Preview: amulets rm ${slug.fullName} --dry-run\n  Delete:  amulets rm ${slug.fullName} --yes`,
        );
    }

    const removed = await deps.deleteLocalRepo(cloneDir, localPath);
    trySaveHistoryEntry(deps, slug.fullName, "deleted", removed);

    if (values.json) {
        writeJson(deps, {
            repo: slug.fullName,
            path: removed,
            removed: true,
            dryRun: false,
        });
    } else {
        deps.writeStdout(`Removed ${removed}\n`);
    }
    return 0;
}

async function runLogin(deps: CliDeps, tokenStdin: boolean): Promise<void> {
    let token: string;
    if (tokenStdin) {
        if (deps.isStdinTTY) {
            throw new Error(
                "--token-stdin requires piped input.\n  Example: printf '%s' \"$GITHUB_TOKEN\" | amulets --login --token-stdin",
            );
        }
        const raw = await deps.readStdin();
        if (raw.length > 4096) {
            throw new Error(
                "Token input on stdin exceeds 4 KiB limit. Pipe a single GitHub token.",
            );
        }
        token = raw.trim();
        if (!token) {
            throw new Error("No token received on stdin.");
        }
        if (!TOKEN_RE.test(token)) {
            throw new Error(
                "Invalid token on stdin: expected a single token without whitespace or control characters.",
            );
        }
    } else {
        const config = deps.loadConfig();
        const clientId = deps.resolveClientId(config.clientId);
        if (clientId) {
            const device = await deps.requestDeviceCode(clientId);
            deps.writeStdout(`Open: ${device.verificationUri}\n`);
            deps.writeStdout(`Code: ${device.userCode}\n`);
            token = await deps.pollDeviceToken(clientId, device);
        } else {
            if (!deps.isStdinTTY) {
                throw new Error(
                    "Interactive login requires a TTY.\n  Pipe a token: printf '%s' \"$GITHUB_TOKEN\" | amulets --login --token-stdin\n  Or set GITHUB_TOKEN / GH_TOKEN in your environment.",
                );
            }
            token = await deps.readSecretLine(
                "Enter GitHub Personal Access Token:",
            );
            if (!token) {
                throw new Error("No token provided.");
            }
        }
    }

    const session = await deps.verifyAndSaveToken(token);
    deps.writeStdout(
        `Signed in as @${session.login} (stored in OS Keychain).\n`,
    );
}

function validateTopLevelFlags(values: {
    dir?: string;
    refresh: boolean;
    print: boolean;
    json: boolean;
    filter?: string;
    local: boolean;
    sort?: SortMode;
    history: boolean;
    login: boolean;
    tokenStdin: boolean;
    logout: boolean;
}): void {
    if (values.login && values.logout) {
        throw new Error("Cannot combine --login and --logout.");
    }
    if (values.history && (values.login || values.logout || values.print)) {
        throw new Error(
            "Cannot combine --history with --login, --logout, or --print. Use `amulets --history --json` for JSON output.",
        );
    }
    if ((values.login || values.logout) && (values.print || values.json)) {
        throw new Error(
            `Cannot combine ${values.login ? "--login" : "--logout"} with --print or --json.`,
        );
    }
    if (values.tokenStdin && !values.login) {
        throw new Error(
            "--token-stdin requires --login.\n  Example: printf '%s' \"$GITHUB_TOKEN\" | amulets --login --token-stdin",
        );
    }
    if (
        (values.filter !== undefined ||
            values.local ||
            values.sort !== undefined) &&
        (values.history || values.login || values.logout)
    ) {
        throw new Error(
            "Cannot combine --filter, --local, or --sort with --history, --login, or --logout.",
        );
    }
    if (values.refresh && (values.history || values.login || values.logout)) {
        throw new Error(
            "Cannot combine --refresh with --history, --login, or --logout.",
        );
    }
    if (
        values.dir !== undefined &&
        (values.history || values.login || values.logout)
    ) {
        throw new Error(
            "Cannot combine --dir with --history, --login, or --logout.",
        );
    }
}

export function createCliDeps(
    launchUI: (opts: UILaunchOptions) => Promise<void>,
): CliDeps {
    return new DefaultCliDeps(launchUI);
}

async function runStarOutput(
    deps: CliDeps,
    session: AuthSession,
    config: Config,
    opts: {
        refresh: boolean;
        json: boolean;
        local: boolean;
        filter?: string;
        sort?: SortMode;
    },
): Promise<void> {
    const cached = opts.refresh ? null : deps.loadStarCache(session.login);
    const repos =
        cached && isStarCacheFresh(cached)
            ? cached.repos
            : await fetchAndCacheStarredRepos(deps, session);

    const localMap =
        opts.json || opts.local
            ? deps.findLocalRepos(config.cloneDir, repos)
            : new Map<string, string>();
    let filtered: StarredRepo[];
    if (
        opts.filter !== undefined ||
        (opts.sort !== undefined && opts.sort !== "starred")
    ) {
        filtered = [];
        for (const idx of filterRepos(
            repos,
            opts.filter ?? "",
            opts.sort ?? "starred",
        )) {
            const repo = repos[idx];
            if (repo) filtered.push(repo);
        }
    } else {
        filtered = repos;
    }
    const output = opts.local
        ? filtered.filter((repo) => localMap.has(repo.fullName))
        : filtered;

    if (opts.json) {
        const enriched = [];
        for (const repo of output) {
            enriched.push({
                fullName: repo.fullName,
                owner: repo.owner,
                name: repo.name,
                description: repo.description,
                language: repo.language,
                stars: repo.stars,
                diskUsageKb: repo.diskUsageKb,
                isPrivate: repo.isPrivate,
                isFork: repo.isFork,
                isArchived: repo.isArchived,
                pushedAt: repo.pushedAt,
                starredAt: repo.starredAt,
                cloneUrl: repo.cloneUrl,
                sshUrl: repo.sshUrl,
                localPath: localMap.get(repo.fullName) ?? null,
            });
        }
        writeJson(deps, enriched);
    } else if (output.length > 0) {
        deps.writeStdout(`${output.map((r) => r.fullName).join("\n")}\n`);
    }
}

export async function runCli(argv: string[], deps: CliDeps): Promise<number> {
    const first = argv[0];
    if (first === "clone") return runCloneCommand(argv.slice(1), deps);
    if (first === "path") return runPathCommand(argv.slice(1), deps);
    if (first === "rm") return runRmCommand(argv.slice(1), deps);

    const { values, positionals } = parseArgs({
        args: argv,
        strict: true,
        allowPositionals: true,
        options: {
            dir: { type: "string" },
            refresh: { type: "boolean", default: false },
            print: { type: "boolean", default: false },
            json: { type: "boolean", default: false },
            filter: { type: "string" },
            local: { type: "boolean", default: false },
            sort: { type: "string" },
            history: { type: "boolean", default: false },
            login: { type: "boolean", default: false },
            "token-stdin": { type: "boolean", default: false },
            logout: { type: "boolean", default: false },
            help: { type: "boolean", short: "h", default: false },
            version: { type: "boolean", short: "v", default: false },
        },
    });

    if (values.help) {
        deps.writeStdout(TOP_LEVEL_HELP);
        return 0;
    }
    if (values.version) {
        deps.writeStdout(`${VERSION}\n`);
        return 0;
    }
    if (positionals.length > 0) {
        throw new Error(
            `Unknown command "${positionals[0]}".\n  Commands: clone, path, rm\n  Run \`amulets --help\` for usage.`,
        );
    }

    const dir = parseDirFlag(values.dir, "amulets --dir ~/code");
    const sort = parseSortFlag(values.sort);
    if (values.filter !== undefined && values.filter.startsWith("-")) {
        throw missingValueError(
            "--filter",
            'amulets --print --filter "zig cli"',
        );
    }

    validateTopLevelFlags({
        dir,
        refresh: values.refresh,
        print: values.print,
        json: values.json,
        filter: values.filter,
        local: values.local,
        sort,
        history: values.history,
        login: values.login,
        tokenStdin: values["token-stdin"],
        logout: values.logout,
    });

    if (values.history) {
        const entries = deps.loadHistoryEntries();
        if (values.json) {
            writeJson(deps, entries);
        } else if (entries.length > 0) {
            deps.writeStdout(`${entries.map(formatHistoryLine).join("\n")}\n`);
        } else if (deps.isStdoutTTY) {
            deps.writeStdout("No recent history yet.\n");
        }
        return 0;
    }

    if (values.logout) {
        const removed = await deps.deleteKeychainToken();
        deps.writeStdout(
            removed
                ? "Removed stored Keychain token.\n"
                : "No stored Keychain token found.\n",
        );
        return 0;
    }

    if (values.login) {
        await runLogin(deps, values["token-stdin"]);
        return 0;
    }

    const wantsStarOutput = values.print || values.json;
    const isDumbTerm = deps.term?.trim().toLowerCase() === "dumb";
    const isInteractive =
        deps.isStdinTTY && deps.isStdoutTTY && !isDumbTerm && !deps.isCI;

    if (!wantsStarOutput && !isInteractive) {
        let interactiveFlag: string | null = null;
        let exampleFlag = "";
        if (values.refresh) {
            interactiveFlag = "--refresh";
            exampleFlag = "--refresh";
        } else if (values.filter !== undefined) {
            interactiveFlag = "--filter";
            exampleFlag = `--filter "${values.filter}"`;
        } else if (sort !== undefined) {
            interactiveFlag = "--sort";
            exampleFlag = `--sort ${sort}`;
        } else if (values.local) {
            interactiveFlag = "--local";
            exampleFlag = "--local";
        }
        if (interactiveFlag) {
            throw new Error(
                `${interactiveFlag} requires --print, --json, or an interactive TTY.\n  Example: amulets --print ${exampleFlag}`,
            );
        }
        if (dir !== undefined) {
            const config = deps.loadConfig();
            config.cloneDir = dir;
            deps.saveConfig(config);
            deps.writeStdout(`Clone directory set to ${shortenPath(dir)}.\n`);
            return 0;
        }
        let reason = "Interactive TUI requires a TTY.";
        if (isDumbTerm) {
            reason = "Interactive TUI is not supported when TERM=dumb.";
        } else if (deps.isCI) {
            reason = "Interactive TUI is disabled in CI.";
        }
        deps.writeStderr(
            `amulets: ${reason}\n  List stars:  amulets --print\n  JSON output: amulets --json\n  Clone repo:  amulets clone <owner/repo>\n  Help:        amulets --help\n`,
        );
        return 1;
    }

    const session = await deps.resolveAuthSession();
    if (wantsStarOutput && !session) {
        throw unauthenticatedError();
    }

    const config = deps.loadConfig();
    if (dir !== undefined) {
        config.cloneDir = dir;
        deps.saveConfig(config);
    }

    if (wantsStarOutput) {
        await runStarOutput(deps, session!, config, {
            refresh: values.refresh,
            json: values.json,
            local: values.local,
            filter: values.filter,
            sort,
        });
        return 0;
    }

    const cached =
        session && !values.refresh ? deps.loadStarCache(session.login) : null;
    await deps.launchUI({
        config,
        initialSession: session,
        initialRepos: cached?.repos ?? [],
        initialQuery: values.filter,
        initialLocalOnly: values.local,
        initialSortMode: sort,
        refreshOnStart: Boolean(session),
    });
    return 0;
}
