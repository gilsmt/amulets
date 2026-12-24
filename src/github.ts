import { isSafeGitUrl, parseGitHubSlugFromRemoteUrl } from "./git.ts";
import type { StarredRepo } from "./types.ts";

const GITHUB_USER_AGENT = "amulets";
const STARS_PAGE_SIZE = 100;

const GITHUB_GRAPHQL = "https://api.github.com/graphql";
const SAFE_REPO_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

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

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

interface FetchStarsOptions {
    token: string;
    signal?: AbortSignal;
    onPage?: (repos: StarredRepo[], loaded: number, total: number) => void;
    fetch?: FetchFn;
}

const REQUEST_TIMEOUT_MS = 20_000;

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
        const suffix = res.statusText ? `: ${res.statusText}` : "";
        throw new Error(`${errorPrefix} (${res.status})${suffix}`);
    }
    return (await res.json()) as T;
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

export function getRepoWebUrl(
    repo: Pick<StarredRepo, "owner" | "name">,
): string {
    const { owner, name } = repo;
    if (!isValidGitHubRepo(owner, name)) {
        throw new Error(`Invalid GitHub repository: ${owner}/${name}`);
    }
    return `https://github.com/${owner}/${name}`;
}

export async function fetchAllStarredRepos(
    options: FetchStarsOptions,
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
            if (!edge?.node) continue;
            const { starredAt, node } = edge;
            const expectedSlug = node.nameWithOwner.toLowerCase();
            if (seenRepos.has(expectedSlug)) continue;
            seenRepos.add(expectedSlug);
            const cloneUrl = `${node.url}.git`;
            if (
                !isSafeGitUrl(cloneUrl) ||
                parseGitHubSlugFromRemoteUrl(cloneUrl) !== expectedSlug ||
                !isSafeGitUrl(node.sshUrl) ||
                parseGitHubSlugFromRemoteUrl(node.sshUrl) !== expectedSlug
            ) {
                continue;
            }
            pageRepos.push({
                fullName: String(node.nameWithOwner),
                owner: String(node.owner.login),
                name: String(node.name),
                description: node.description ? String(node.description) : "",
                language: node.primaryLanguage?.name
                    ? String(node.primaryLanguage.name)
                    : "",
                stars: Number(node.stargazerCount),
                isPrivate: Boolean(node.isPrivate),
                isFork: Boolean(node.isFork),
                isArchived: Boolean(node.isArchived),
                pushedAt: node.pushedAt ? String(node.pushedAt) : "",
                starredAt: String(starredAt),
                cloneUrl,
                sshUrl: String(node.sshUrl),
            });
        }

        for (const repo of pageRepos) {
            repos.push(repo);
        }
        options.onPage?.(pageRepos, repos.length, totalCount);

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
