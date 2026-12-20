import {
    assert,
    choice,
    expect,
    host,
    test,
    type Choice,
} from "@anomaly/tear/mbt";
import { fetchAllStarredRepos } from "../src/github.ts";

interface MockPage {
    totalCount: number;
    hasNextPage: boolean;
    endCursor: string | null;
    repoNames: string[];
    includeNullEdge: boolean;
}

interface PaginationApp {
    queue: MockPage[];
    abortedBeforeStart: boolean;
    requestsMade: number;
    lastResult: {
        ok: boolean;
        repoCount: number;
        totalCount: number;
        error?: string;
    } | null;
}

type Act =
    | {
          op: "pushPage";
          cursor: string | null;
          hasNextPage: boolean;
          repoCount: number;
          includeNullEdge: boolean;
      }
    | { op: "runFetch" };

interface Snap {
    queuedPages: number;
    requestsMade: number;
    lastResult: PaginationApp["lastResult"];
}

const MAX_SAFE_REQUESTS = 12;

const paginationHost = host<PaginationApp, Act, null, Snap>({
    open() {
        return {
            queue: [],
            abortedBeforeStart: false,
            requestsMade: 0,
            lastResult: null,
        };
    },
    async act(app, a) {
        if (a.op === "pushPage") {
            const names = Array.from(
                { length: a.repoCount },
                (_, i) => `repo-${app.queue.length}-${i}`,
            );
            app.queue.push({
                totalCount: Math.max(1, names.length),
                hasNextPage: a.hasNextPage,
                endCursor: a.cursor,
                repoNames: names,
                includeNullEdge: a.includeNullEdge,
            });
            return null;
        }

        const pages = [...app.queue];
        app.queue = [];
        app.requestsMade = 0;

        const origFetch = globalThis.fetch;
        let pageIdx = 0;
        globalThis.fetch = (async () => {
            app.requestsMade++;
            if (app.requestsMade > MAX_SAFE_REQUESTS) {
                return new Response(
                    JSON.stringify({
                        errors: [{ message: "infinite-pagination-guard" }],
                    }),
                    {
                        status: 200,
                        headers: { "Content-Type": "application/json" },
                    },
                );
            }
            const page = pages[Math.min(pageIdx, pages.length - 1)];
            pageIdx++;
            if (!page) {
                return new Response(
                    JSON.stringify({
                        data: {
                            viewer: {
                                starredRepositories: {
                                    totalCount: 0,
                                    pageInfo: {
                                        hasNextPage: false,
                                        endCursor: null,
                                    },
                                    edges: [],
                                },
                            },
                        },
                    }),
                    {
                        status: 200,
                        headers: { "Content-Type": "application/json" },
                    },
                );
            }
            const edges: unknown[] = page.repoNames.map((name) => ({
                starredAt: "2026-01-01T00:00:00Z",
                node: {
                    name,
                    nameWithOwner: `acme/${name}`,
                    description: null,
                    stargazerCount: 5,
                    isPrivate: false,
                    isFork: false,
                    isArchived: false,
                    pushedAt: null,
                    url: `https://github.com/acme/${name}`,
                    sshUrl: `git@github.com:acme/${name}.git`,
                    owner: { login: "acme" },
                    primaryLanguage: null,
                },
            }));
            if (page.includeNullEdge) {
                edges.push(null, {
                    starredAt: "2026-01-01T00:00:00Z",
                    node: null,
                });
            }
            return new Response(
                JSON.stringify({
                    data: {
                        viewer: {
                            starredRepositories: {
                                totalCount: page.totalCount,
                                pageInfo: {
                                    hasNextPage: page.hasNextPage,
                                    endCursor: page.endCursor,
                                },
                                edges,
                            },
                        },
                    },
                }),
                {
                    status: 200,
                    headers: { "Content-Type": "application/json" },
                },
            );
        }) as unknown as typeof fetch;

        try {
            const res = await fetchAllStarredRepos({ token: "test-tok" });
            app.lastResult = {
                ok: true,
                repoCount: res.repos.length,
                totalCount: res.totalCount,
            };
        } catch (err) {
            app.lastResult = {
                ok: false,
                repoCount: 0,
                totalCount: 0,
                error: err instanceof Error ? err.message : String(err),
            };
        } finally {
            globalThis.fetch = origFetch;
        }
        return null;
    },
    observe(app): Snap {
        return {
            queuedPages: app.queue.length,
            requestsMade: app.requestsMade,
            lastResult: app.lastResult,
        };
    },
});

export default test<Act, Record<string, never>, { gh: typeof paginationHost }>({
    id: "amulets-github-pagination",
    maxSteps: 6,
    hosts: { gh: paginationHost },
    choices(w): Choice<Act>[] {
        const s = w.snapshots.gh;
        const list: Choice<Act>[] = [
            choice({
                op: "pushPage",
                cursor: "c1",
                hasNextPage: true,
                repoCount: 2,
                includeNullEdge: false,
            }),
            choice({
                op: "pushPage",
                cursor: "c1",
                hasNextPage: true,
                repoCount: 1,
                includeNullEdge: true,
            }),
            choice({
                op: "pushPage",
                cursor: "c2",
                hasNextPage: false,
                repoCount: 1,
                includeNullEdge: false,
            }),
            choice({
                op: "pushPage",
                cursor: null,
                hasNextPage: true,
                repoCount: 1,
                includeNullEdge: false,
            }),
        ];
        if (s.queuedPages > 0) {
            list.push(choice({ op: "runFetch" }, 3));
        }
        return list;
    },
    act(w, a) {
        w.hosts.gh.send(a);
    },
    check(w) {
        const s = w.snapshots.gh;
        if (s.lastResult) {
            assert(
                s.lastResult.error !== "infinite-pagination-guard",
                "no-infinite-cursor-loop",
                `fetchAllStarredRepos looped ${s.requestsMade} times on repeated endCursor`,
            );
            expect(
                s.requestsMade <= MAX_SAFE_REQUESTS,
                "bounded-pagination-requests",
            ).toEqual(true);
        }
    },
});
