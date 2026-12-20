import {
    existsSync,
    lstatSync,
    mkdirSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmdirSync,
    writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
    assertContainedPath,
    expandPath,
    getCachePath,
    getRepoTargetPath,
} from "./config.ts";
import type { AppConfig, StarCache, StarredRepo } from "./types.ts";

const SAFE_GIT_URL_RE = /^(https:\/\/|git@|ssh:\/\/)/;

function isValidStarredRepo(item: unknown): item is StarredRepo {
    if (typeof item !== "object" || item === null) return false;
    const record = item as Record<string, unknown>;
    return (
        typeof record.fullName === "string" &&
        typeof record.owner === "string" &&
        typeof record.name === "string" &&
        typeof record.description === "string" &&
        typeof record.language === "string" &&
        typeof record.stars === "number" &&
        Number.isFinite(record.stars) &&
        typeof record.isPrivate === "boolean" &&
        typeof record.isFork === "boolean" &&
        typeof record.isArchived === "boolean" &&
        typeof record.pushedAt === "string" &&
        typeof record.starredAt === "string" &&
        typeof record.cloneUrl === "string" &&
        SAFE_GIT_URL_RE.test(record.cloneUrl) &&
        typeof record.sshUrl === "string" &&
        SAFE_GIT_URL_RE.test(record.sshUrl)
    );
}

const GITHUB_GRAPHQL = "https://api.github.com/graphql";

const STARRED_QUERY = `
query($cursor: String) {
  viewer {
    starredRepositories(first: 100, after: $cursor, orderBy: { field: STARRED_AT, direction: DESC }) {
      totalCount
      pageInfo {
        hasNextPage
        endCursor
      }
      edges {
        starredAt
        node {
          name
          nameWithOwner
          description
          stargazerCount
          isPrivate
          isFork
          isArchived
          pushedAt
          url
          sshUrl
          owner {
            login
          }
          primaryLanguage {
            name
          }
        }
      }
    }
  }
}
`;

interface GraphQLStarResponse {
    data?: {
        viewer?: {
            starredRepositories?: {
                totalCount: number;
                pageInfo: {
                    hasNextPage: boolean;
                    endCursor: string | null;
                };
                edges: Array<{
                    starredAt: string;
                    node: {
                        name: string;
                        nameWithOwner: string;
                        description: string | null;
                        stargazerCount: number;
                        isPrivate: boolean;
                        isFork: boolean;
                        isArchived: boolean;
                        pushedAt: string | null;
                        url: string;
                        sshUrl: string;
                        owner: { login: string };
                        primaryLanguage: { name: string } | null;
                    } | null;
                } | null>;
            };
        };
    };
    errors?: Array<{ message: string }>;
}

export const CACHE_TTL_MS = 60 * 60 * 1000;

export function isCacheFresh(
    cache: StarCache | null,
    ttlMs: number = CACHE_TTL_MS,
    now: number = Date.now(),
): boolean {
    if (!cache || !cache.fetchedAt) return false;
    const fetchedMs = Date.parse(cache.fetchedAt);
    if (!Number.isFinite(fetchedMs)) return false;
    // A timestamp in the future is not trustworthy (clock skew or tampering).
    return fetchedMs <= now && now - fetchedMs < ttlMs;
}

export function loadStarCache(login: string): StarCache | null {
    const path = getCachePath(login);
    if (!existsSync(path)) return null;
    try {
        const parsed = JSON.parse(
            readFileSync(path, "utf8"),
        ) as Partial<StarCache>;
        if (
            parsed.version !== 1 ||
            parsed.login !== login ||
            !Array.isArray(parsed.repos)
        ) {
            return null;
        }
        const validRepos = parsed.repos.filter(isValidStarredRepo);
        return {
            version: 1,
            login: parsed.login,
            fetchedAt:
                typeof parsed.fetchedAt === "string" ? parsed.fetchedAt : "",
            totalCount:
                typeof parsed.totalCount === "number"
                    ? parsed.totalCount
                    : validRepos.length,
            repos: validRepos,
        };
    } catch {
        return null;
    }
}

export function saveStarCache(
    login: string,
    repos: StarredRepo[],
    totalCount: number,
): void {
    const path = getCachePath(login);
    const dir = dirname(path);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const cache: StarCache = {
        version: 1,
        login,
        fetchedAt: new Date().toISOString(),
        totalCount,
        repos,
    };
    const tmpPath = `${path}.${process.pid}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(cache), {
        encoding: "utf8",
        mode: 0o600,
    });
    renameSync(tmpPath, path);
}

interface FetchStarsOptions {
    token: string;
    signal?: AbortSignal;
    onPage?: (repos: StarredRepo[], loaded: number, total: number) => void;
}

export async function fetchAllStarredRepos(
    options: FetchStarsOptions,
): Promise<{ repos: StarredRepo[]; totalCount: number }> {
    const repos: StarredRepo[] = [];
    let cursor: string | null = null;
    let totalCount: number;

    while (true) {
        if (options.signal?.aborted) {
            throw new Error("Fetch aborted");
        }

        const res = await fetch(GITHUB_GRAPHQL, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${options.token}`,
                "Content-Type": "application/json",
                "User-Agent": "amulets",
            },
            body: JSON.stringify({
                query: STARRED_QUERY,
                variables: { cursor },
            }),
            signal: options.signal,
        });

        if (!res.ok) {
            throw new Error(
                `GitHub API error (${res.status}): ${res.statusText}`,
            );
        }

        const json = (await res.json()) as GraphQLStarResponse;
        if (json.errors && json.errors.length > 0) {
            throw new Error(json.errors.map((e) => e.message).join("; "));
        }

        const starredRepositories = json.data?.viewer?.starredRepositories;
        if (!starredRepositories) {
            throw new Error("Unexpected GitHub GraphQL response");
        }

        totalCount = starredRepositories.totalCount;
        const pageRepos: StarredRepo[] = [];
        for (const edge of starredRepositories.edges) {
            if (!edge?.node) continue;
            const { starredAt, node } = edge;
            pageRepos.push({
                fullName: node.nameWithOwner,
                owner: node.owner.login,
                name: node.name,
                description: node.description ?? "",
                language: node.primaryLanguage?.name ?? "",
                stars: node.stargazerCount,
                isPrivate: node.isPrivate,
                isFork: node.isFork,
                isArchived: node.isArchived,
                pushedAt: node.pushedAt ?? "",
                starredAt,
                cloneUrl: `${node.url}.git`,
                sshUrl: node.sshUrl,
            });
        }

        repos.push(...pageRepos);
        options.onPage?.(pageRepos, repos.length, totalCount);

        if (
            !starredRepositories.pageInfo.hasNextPage ||
            !starredRepositories.pageInfo.endCursor
        ) {
            break;
        }
        cursor = starredRepositories.pageInfo.endCursor;
    }

    return { repos, totalCount };
}

function isGitRepository(dirPath: string): boolean {
    return existsSync(join(dirPath, ".git"));
}

export function isRepoCloned(
    cloneDir: string,
    repo: Pick<StarredRepo, "owner" | "name">,
): boolean {
    try {
        const target = getRepoTargetPath(cloneDir, repo.owner, repo.name);
        return isGitRepository(target);
    } catch {
        return false;
    }
}

export function scanClonedRepos(
    cloneDir: string,
    repos: readonly StarredRepo[],
): Set<string> {
    const cloned = new Set<string>();
    const resolvedBase = resolve(expandPath(cloneDir));
    if (!existsSync(resolvedBase)) return cloned;
    for (const repo of repos) {
        if (isRepoCloned(resolvedBase, repo)) {
            cloned.add(repo.fullName);
        }
    }
    return cloned;
}

export async function cloneRepo(
    repo: StarredRepo,
    config: AppConfig,
    onProgress?: (line: string) => void,
    token?: string,
): Promise<string> {
    const base = resolve(expandPath(config.cloneDir));
    const target = getRepoTargetPath(base, repo.owner, repo.name);
    if (existsSync(target)) {
        throw new Error(`Directory already exists: ${target}`);
    }

    const url = config.protocol === "ssh" ? repo.sshUrl : repo.cloneUrl;
    if (!SAFE_GIT_URL_RE.test(url)) {
        throw new Error(`Refusing unsafe git URL: ${url}`);
    }

    const ownerDir = dirname(target);
    if (existsSync(base) && existsSync(ownerDir)) {
        assertContainedPath(realpathSync(base), realpathSync(ownerDir));
    }
    mkdirSync(ownerDir, { recursive: true });
    assertContainedPath(realpathSync(base), realpathSync(ownerDir));

    const args = ["git", "clone", "--progress"];
    if (config.shallow) args.push("--depth", "1");
    args.push("--", url, target);

    const env: Record<string, string | undefined> = {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
    };
    if (config.protocol === "https" && token && token.trim().length > 0) {
        const basic = Buffer.from(
            `x-access-token:${token.trim()}`,
            "utf8",
        ).toString("base64");
        env.GIT_CONFIG_COUNT = "1";
        env.GIT_CONFIG_KEY_0 = "http.https://github.com/.extraheader";
        env.GIT_CONFIG_VALUE_0 = `Authorization: basic ${basic}`;
    }

    const proc = Bun.spawn(args, {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "pipe",
        env,
    });

    let lastErrorLine = "";
    const reader = proc.stderr.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const parts = buffer.split(/[\r\n]+/);
        buffer = parts.pop() ?? "";
        for (const part of parts) {
            const trimmed = part.trim();
            if (trimmed.length > 0) {
                lastErrorLine = trimmed;
                onProgress?.(trimmed);
            }
        }
    }
    buffer += decoder.decode();
    const trailing = buffer.trim();
    if (trailing.length > 0) {
        lastErrorLine = trailing;
        onProgress?.(trailing);
    }

    const exitCode = await proc.exited;
    if (exitCode !== 0) {
        throw new Error(
            lastErrorLine || `git clone failed with exit code ${exitCode}`,
        );
    }
    return target;
}

export async function deleteClonedRepo(
    cloneDir: string,
    repo: Pick<StarredRepo, "owner" | "name">,
): Promise<string> {
    const base = resolve(expandPath(cloneDir));
    const target = getRepoTargetPath(base, repo.owner, repo.name);
    assertContainedPath(base, target);

    // Use lstatSync so we detect symlinks too, without following them
    let stat;
    try {
        stat = lstatSync(target);
    } catch {
        throw new Error(`Directory not found: ${target}`);
    }

    // Prevent symlink traversal via <cloneDir>/<owner>
    const realBase = realpathSync(base);
    const ownerDir = dirname(target);
    const realOwnerDir = realpathSync(ownerDir);
    assertContainedPath(realBase, realOwnerDir);

    if (stat.isSymbolicLink()) {
        await rm(target, { force: false });
    } else {
        const realTarget = realpathSync(target);
        assertContainedPath(realBase, realTarget);
        if (!isGitRepository(realTarget)) {
            throw new Error(
                `Refusing to delete non-git directory: ${realTarget}`,
            );
        }
        await rm(target, { recursive: true, force: false });
    }

    // Clean up empty parent owner directory if nothing else lives in it
    try {
        rmdirSync(ownerDir);
    } catch {
        // Owner directory is non-empty; keep it
    }
    return target;
}
