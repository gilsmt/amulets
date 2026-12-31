import { readFileSync } from "node:fs";
import { join } from "node:path";
import { version as VERSION } from "../package.json" with { type: "json" };
import { getCacheDir, writeFileAtomic } from "./fs.ts";

export interface StarredRepo {
    readonly fullName: string;
    readonly owner: string;
    readonly name: string;
    readonly description: string;
    readonly language: string;
    readonly stars: number;
    readonly diskUsageKb: number | null;
    readonly isPrivate: boolean;
    readonly isFork: boolean;
    readonly isArchived: boolean;
    readonly pushedAt: string;
    readonly starredAt: string;
    readonly cloneUrl: string;
    readonly sshUrl: string;
}

interface StarCache {
    readonly version: 1;
    readonly login: string;
    readonly fetchedAt: string;
    readonly totalCount: number;
    readonly repos: StarredRepo[];
}

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export class GitHubApiError extends Error {
    readonly status: number;

    constructor(status: number, message: string) {
        super(message);
        this.name = "GitHubApiError";
        this.status = status;
    }
}

export const STAR_CACHE_TTL_MS = 60 * 60 * 1000;
export const GITHUB_API = "https://api.github.com";

const GITHUB_USER_AGENT = `amulets/${VERSION}`;
const REQUEST_TIMEOUT_MS = 20_000;
const STARS_PAGE_SIZE = 100;
const GITHUB_GRAPHQL = `${GITHUB_API}/graphql`;
const SAFE_REPO_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const UNSAFE_CACHE_KEY_RE = /[^a-zA-Z0-9._-]/g;
const GITHUB_HTTPS_RE =
    /^(?:https?|git):\/\/(?:[^/@\s]+@)?github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i;
const GITHUB_SSH_SCP_RE =
    /^git@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i;
const GITHUB_SSH_URL_RE =
    /^ssh:\/\/(?:[^/@\s]+@)?github\.com(?::\d+)?\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i;

const STARRED_QUERY = `
query($cursor: String) {
  viewer {
    starredRepositories(first: ${STARS_PAGE_SIZE}, after: $cursor, orderBy: { field: STARRED_AT, direction: DESC }) {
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
          diskUsage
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

interface GraphQLStarEdge {
    starredAt: string;
    node: {
        name: string;
        nameWithOwner: string;
        description: string | null;
        stargazerCount: number;
        diskUsage?: number | null;
        isPrivate: boolean;
        isFork: boolean;
        isArchived: boolean;
        pushedAt: string | null;
        url: string;
        sshUrl: string;
        owner: { login: string };
        primaryLanguage: { name: string } | null;
    } | null;
}

interface GraphQLStarResponse {
    data?: {
        viewer?: {
            starredRepositories?: {
                totalCount: number;
                pageInfo: {
                    hasNextPage: boolean;
                    endCursor: string | null;
                };
                edges: Array<GraphQLStarEdge | null>;
            };
        };
    };
    errors?: Array<{ message: string }>;
}

interface FetchStarredReposOptions {
    token: string;
    signal?: AbortSignal;
    onPage?: (repos: StarredRepo[]) => void;
    fetch?: FetchFn;
}

function parseStarredRepo(item: unknown): StarredRepo | null {
    if (typeof item !== "object" || item === null) return null;
    const {
        fullName,
        owner,
        name,
        description,
        language,
        stars,
        diskUsageKb,
        isPrivate,
        isFork,
        isArchived,
        pushedAt,
        starredAt,
        cloneUrl,
        sshUrl,
    } = item as Record<string, unknown>;

    if (
        typeof fullName !== "string" ||
        typeof owner !== "string" ||
        typeof name !== "string" ||
        typeof description !== "string" ||
        typeof language !== "string" ||
        typeof pushedAt !== "string" ||
        typeof starredAt !== "string" ||
        typeof cloneUrl !== "string" ||
        typeof sshUrl !== "string"
    ) {
        return null;
    }
    if (typeof stars !== "number" || !Number.isFinite(stars) || stars < 0) {
        return null;
    }
    if (
        typeof isPrivate !== "boolean" ||
        typeof isFork !== "boolean" ||
        typeof isArchived !== "boolean"
    ) {
        return null;
    }
    if (
        diskUsageKb !== null &&
        (typeof diskUsageKb !== "number" ||
            !Number.isFinite(diskUsageKb) ||
            diskUsageKb < 0)
    ) {
        return null;
    }
    if (!isValidGitHubRepo(owner, name)) return null;

    const expectedSlug = `${owner}/${name}`.toLowerCase();
    if (fullName.toLowerCase() !== expectedSlug) return null;
    if (
        !isSafeGitUrl(cloneUrl) ||
        parseGitHubRepoSlug(cloneUrl) !== expectedSlug
    ) {
        return null;
    }
    if (!isSafeGitUrl(sshUrl) || parseGitHubRepoSlug(sshUrl) !== expectedSlug) {
        return null;
    }

    // Copy validated fields into an owned literal so AOT preserves StarredRepo layout.
    return {
        fullName,
        owner,
        name,
        description,
        language,
        stars,
        diskUsageKb,
        isPrivate,
        isFork,
        isArchived,
        pushedAt,
        starredAt,
        cloneUrl,
        sshUrl,
    };
}

export function isUnauthorizedError(err: unknown): boolean {
    if (err instanceof GitHubApiError) {
        return err.status === 401;
    }
    return err instanceof Error && err.message.includes("(401)");
}

const DIGITS_ONLY_RE = /^\d+$/;

function parseRetryAfterMs(headers: Headers, nowMs: number): number | null {
    const retryAfter = headers.get("retry-after")?.trim();
    if (retryAfter) {
        if (DIGITS_ONLY_RE.test(retryAfter)) {
            const seconds = Number(retryAfter);
            if (Number.isFinite(seconds) && seconds > 0) {
                return seconds * 1000;
            }
        }
        const dateMs = Date.parse(retryAfter);
        if (Number.isFinite(dateMs) && dateMs > nowMs) {
            return dateMs - nowMs;
        }
    }
    const resetRaw = headers.get("x-ratelimit-reset")?.trim();
    if (resetRaw && DIGITS_ONLY_RE.test(resetRaw)) {
        const resetMs = Number(resetRaw) * 1000;
        if (Number.isFinite(resetMs) && resetMs > nowMs) {
            return resetMs - nowMs;
        }
    }
    return null;
}

function formatRetryWait(ms: number): string {
    const totalSeconds = Math.max(1, Math.ceil(ms / 1000));
    if (totalSeconds < 60) return `${totalSeconds}s`;
    return `${Math.ceil(totalSeconds / 60)}m`;
}

export async function fetchGitHubJson<T>(
    url: string,
    init: RequestInit,
    errorPrefix: string,
    fetchFn: FetchFn = fetch,
): Promise<T> {
    const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const signal = init.signal
        ? AbortSignal.any([init.signal, timeoutSignal])
        : timeoutSignal;
    const res = await fetchFn(url, {
        ...init,
        signal,
        headers: {
            "User-Agent": GITHUB_USER_AGENT,
            ...init.headers,
        },
    });
    if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        const isRateLimited =
            res.status === 429 ||
            (res.status === 403 &&
                (res.headers.get("x-ratelimit-remaining")?.trim() === "0" ||
                    res.headers.has("retry-after")));
        if (isRateLimited) {
            const retryMs = parseRetryAfterMs(res.headers, Date.now());
            const detail =
                retryMs !== null
                    ? `${res.status}, retry in ${formatRetryWait(retryMs)}`
                    : String(res.status);
            throw new GitHubApiError(
                res.status,
                `GitHub API rate limit exceeded (${detail})`,
            );
        }
        const suffix = res.statusText ? `: ${res.statusText}` : "";
        throw new GitHubApiError(
            res.status,
            `${errorPrefix} (${res.status})${suffix}`,
        );
    }
    return (await res.json()) as T;
}

function hasControlOrWhitespace(str: string): boolean {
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

export function isValidGitHubRepo(owner: string, name: string): boolean {
    return (
        SAFE_REPO_SEGMENT_RE.test(owner) &&
        SAFE_REPO_SEGMENT_RE.test(name) &&
        owner !== "." &&
        owner !== ".." &&
        name !== "." &&
        name !== ".."
    );
}

export function parseGitHubRepoSlug(rawUrl: string): string | null {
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

export function getGitHubRepoUrl(
    repo: Pick<StarredRepo, "owner" | "name">,
): string {
    const { owner, name } = repo;
    if (!isValidGitHubRepo(owner, name)) {
        throw new Error(`Invalid GitHub repository: ${owner}/${name}`);
    }
    return `https://github.com/${owner}/${name}`;
}

export function getStarCachePath(login: string): string {
    const safeLogin = login.replace(UNSAFE_CACHE_KEY_RE, "_");
    return join(getCacheDir(), `stars-${safeLogin}.json`);
}

export function isStarCacheFresh(
    cache: StarCache | null,
    ttlMs: number = STAR_CACHE_TTL_MS,
    now: number = Date.now(),
): boolean {
    if (!cache || !cache.fetchedAt) return false;
    const fetchedMs = Date.parse(cache.fetchedAt);
    if (!Number.isFinite(fetchedMs)) return false;
    // Reject future timestamps to handle clock skew or tampering.
    return fetchedMs <= now && now - fetchedMs < ttlMs;
}

export function loadStarCache(login: string): StarCache | null {
    let raw: unknown;
    try {
        raw = JSON.parse(readFileSync(getStarCachePath(login), "utf8"));
    } catch {
        return null;
    }
    if (typeof raw !== "object" || raw === null) return null;

    const data = raw as Record<string, unknown>;
    if (data.version !== 1 || data.login !== login) return null;
    if (!Array.isArray(data.repos)) return null;

    const repos: StarredRepo[] = [];
    const seen = new Set<string>();
    for (const item of data.repos) {
        const repo = parseStarredRepo(item);
        if (!repo) continue;
        const slug = repo.fullName.toLowerCase();
        if (seen.has(slug)) continue;
        seen.add(slug);
        repos.push(repo);
    }
    if (data.repos.length > 0 && repos.length === 0) return null;

    const fetchedAt =
        typeof data.fetchedAt === "string" ? String(data.fetchedAt) : "";
    const totalCount =
        typeof data.totalCount === "number" && data.totalCount >= 0
            ? Number(data.totalCount)
            : repos.length;

    return { version: 1, login, fetchedAt, totalCount, repos };
}

export function saveStarCache(
    login: string,
    repos: readonly StarredRepo[],
    totalCount: number,
): void {
    // Copy repo fields into plain objects before JSON.stringify so AOT does not mark live StarredRepo instances as exposed.
    const serializedRepos = [];
    for (const repo of repos) {
        serializedRepos.push({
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
        });
    }
    const serialized = JSON.stringify({
        version: 1,
        login,
        fetchedAt: String(new Date().toISOString()),
        totalCount,
        repos: serializedRepos,
    });
    writeFileAtomic(getStarCachePath(login), serialized);
}

function parseGraphQLEdge(edge: GraphQLStarEdge | null): StarredRepo | null {
    if (!edge?.node) return null;
    const { starredAt, node } = edge;
    const owner = String(node.owner.login);
    const name = String(node.name);
    if (!isValidGitHubRepo(owner, name)) return null;

    const expectedSlug = `${owner}/${name}`.toLowerCase();
    if (node.nameWithOwner.toLowerCase() !== expectedSlug) return null;

    const cloneUrl = `${node.url}.git`;
    if (
        !isSafeGitUrl(cloneUrl) ||
        parseGitHubRepoSlug(cloneUrl) !== expectedSlug ||
        !isSafeGitUrl(node.sshUrl) ||
        parseGitHubRepoSlug(node.sshUrl) !== expectedSlug
    ) {
        return null;
    }

    return {
        fullName: String(node.nameWithOwner),
        owner,
        name,
        description: node.description ? String(node.description) : "",
        language: node.primaryLanguage?.name
            ? String(node.primaryLanguage.name)
            : "",
        stars: Number(node.stargazerCount),
        diskUsageKb:
            typeof node.diskUsage === "number" &&
            Number.isFinite(node.diskUsage) &&
            node.diskUsage >= 0
                ? Number(node.diskUsage)
                : null,
        isPrivate: Boolean(node.isPrivate),
        isFork: Boolean(node.isFork),
        isArchived: Boolean(node.isArchived),
        pushedAt: node.pushedAt ? String(node.pushedAt) : "",
        starredAt: String(starredAt),
        cloneUrl,
        sshUrl: String(node.sshUrl),
    };
}

export async function fetchStarredRepos(
    options: FetchStarredReposOptions,
): Promise<{ repos: StarredRepo[]; totalCount: number }> {
    const repos: StarredRepo[] = [];
    const seenCursors = new Set<string>();
    const seenRepos = new Set<string>();
    let cursor: string | null = null;
    let totalCount: number;

    while (true) {
        if (options.signal?.aborted) {
            throw new Error("Fetch aborted");
        }

        const json: GraphQLStarResponse = await fetchGitHubJson(
            GITHUB_GRAPHQL,
            {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${options.token}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    query: STARRED_QUERY,
                    variables: { cursor },
                }),
                signal: options.signal,
            },
            "GitHub API error",
            options.fetch,
        );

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
            const repo = parseGraphQLEdge(edge);
            if (!repo) continue;
            const slug = repo.fullName.toLowerCase();
            if (seenRepos.has(slug)) continue;
            seenRepos.add(slug);
            pageRepos.push(repo);
        }

        for (const repo of pageRepos) {
            repos.push(repo);
        }
        options.onPage?.(pageRepos);

        const nextCursor = starredRepositories.pageInfo.endCursor;
        if (!starredRepositories.pageInfo.hasNextPage || !nextCursor) {
            break;
        }
        if (seenCursors.has(nextCursor)) {
            throw new Error("GitHub pagination stalled on a repeated cursor");
        }
        seenCursors.add(nextCursor);
        cursor = nextCursor;
    }

    return { repos, totalCount };
}
