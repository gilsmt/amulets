import {
    assert,
    choice,
    expect,
    host,
    test,
    type Choice,
} from "@anomaly/tear/mbt";
import { DirectoryNotFoundError } from "../src/fs.ts";
import type { StarredRepo } from "../src/github.ts";
import { createUIActions, createUIDeps } from "../src/ui/actions.ts";
import {
    createUIState,
    recomputeFilter,
    type UIMode,
    type UIState,
} from "../src/ui/state.ts";

interface Deferred<T> {
    promise: Promise<T>;
    resolve: (value: T) => void;
    reject: (err: Error) => void;
}

function deferred<T>(): Deferred<T> {
    let resolve!: (value: T) => void;
    let reject!: (err: Error) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

function makeRepos(names: readonly string[]): StarredRepo[] {
    return names.map((name, i) => ({
        fullName: `org/${name}`,
        owner: "org",
        name,
        description: `Repo ${name}`,
        language: "TypeScript",
        stars: 10 + i,
        diskUsageKb: 100,
        isPrivate: false,
        isFork: false,
        isArchived: false,
        pushedAt: "2026-01-01T00:00:00Z",
        starredAt: "2026-01-01T00:00:00Z",
        cloneUrl: `https://github.com/org/${name}.git`,
        sshUrl: `git@github.com:org/${name}.git`,
    }));
}

const DIR_A = "/tmp/amulets-act-a";
const DIR_B = "/tmp/amulets-act-b";
const REPOS_FULL = makeRepos(["alpha", "beta", "gamma"]);
const REPOS_SUBSET = makeRepos(["alpha", "gamma"]);

interface PendingOp<T> {
    repo: string;
    cloneDir: string;
    targetPath?: string;
    deferred: Deferred<T>;
    aborted: boolean;
}

interface PendingSync {
    onPage?: (repos: StarredRepo[], loaded: number, total: number) => void;
    deferred: Deferred<{ repos: StarredRepo[]; totalCount: number }>;
    aborted: boolean;
}

interface ActionsHostApp {
    state: UIState;
    actions: ReturnType<typeof createUIActions>;
    now: number;
    disk: Map<string, Map<string, string>>;
    pendingClones: PendingOp<string>[];
    pendingPulls: PendingOp<"updated" | "up-to-date">[];
    pendingDeletes: PendingOp<string>[];
    pendingEditors: PendingOp<void>[];
    pendingSyncs: PendingSync[];
    activeEditors: number;
    maxConcurrentEditors: number;
    renderedLocalRepos: [string, string][];
    renderedFiltered: string[];
}

type Act =
    | { op: "select"; idx: number }
    | { op: "toggleLocalOnly" }
    | { op: "cloneOrDelete" }
    | { op: "confirmDelete" }
    | { op: "pull" }
    | { op: "cancelGitOps" }
    | { op: "openEditor" }
    | { op: "copy" }
    | { op: "switchDir"; dir: string }
    | { op: "startSync" }
    | { op: "focusReturn"; advanceMs: number }
    | { op: "signOut" }
    | { op: "loginPat"; login: string }
    | { op: "externalClone"; repo: string; dir: string }
    | { op: "externalDelete"; repo: string; dir: string }
    | { op: "finishClone"; ok: boolean }
    | { op: "finishPull"; outcome: "ok" | "not-found" | "error" }
    | { op: "finishDelete"; outcome: "ok" | "not-found" | "error" }
    | { op: "finishEditor"; outcome: "ok" | "not-found" | "error" }
    | { op: "deliverSyncPage" }
    | { op: "finishSync"; subset: boolean }
    | { op: "failSync" };

interface Snap {
    mode: UIMode["kind"];
    confirmRepo: string | null;
    confirmPath: string | null;
    localOnly: boolean;
    cloneDir: string;
    selectedIdx: number;
    filteredCount: number;
    totalRepos: number;
    busyCount: number;
    localReposEntries: [string, string][];
    renderedLocalRepos: [string, string][];
    repoFullNames: string[];
    filteredFullNames: string[];
    renderedFiltered: string[];
    pendingClones: number;
    pendingPulls: number;
    pendingDeletes: number;
    pendingEditors: number;
    pendingSyncs: number;
    maxConcurrentEditors: number;
    hasSession: boolean;
}

function getDiskDir(
    disk: Map<string, Map<string, string>>,
    dir: string,
): Map<string, string> {
    let map = disk.get(dir);
    if (!map) {
        map = new Map();
        disk.set(dir, map);
    }
    return map;
}

const flush = () => new Promise<void>((r) => setImmediate(r));

const actionsHost = host<ActionsHostApp, Act, null, Snap>({
    open() {
        const disk = new Map<string, Map<string, string>>([
            [DIR_A, new Map([["org/alpha", `${DIR_A}/org/alpha`]])],
            [DIR_B, new Map([["org/beta", `${DIR_B}/org/beta`]])],
        ]);
        const initialLocal = new Map<string, string>([
            ["org/alpha", `${DIR_A}/org/alpha`],
        ]);
        const state = createUIState(
            { cloneDir: DIR_A, protocol: "https", shallow: false },
            { token: "tok", login: "octo", source: "env" },
            REPOS_FULL,
            initialLocal,
        );

        const captureRender = (app: ActionsHostApp) => {
            app.renderedLocalRepos = [...state.localRepos.entries()];
            app.renderedFiltered = state.filteredIndices
                .map((i) => state.repos[i]?.fullName)
                .filter((n): n is string => Boolean(n));
        };

        const app: ActionsHostApp = {
            state,
            actions: null as unknown as ReturnType<typeof createUIActions>,
            now: 100_000,
            disk,
            pendingClones: [],
            pendingPulls: [],
            pendingDeletes: [],
            pendingEditors: [],
            pendingSyncs: [],
            activeEditors: 0,
            maxConcurrentEditors: 0,
            renderedLocalRepos: [...initialLocal.entries()],
            renderedFiltered: REPOS_FULL.map((r) => r.fullName),
        };

        const deps = createUIDeps({
            saveConfig: () => {},
            saveStarCache: () => {},
            saveHistoryEntry: () => {},
            loadStarCache: (login) =>
                login === "octo"
                    ? {
                          version: 1,
                          login,
                          fetchedAt: "2026-01-01T00:00:00Z",
                          totalCount: REPOS_FULL.length,
                          repos: REPOS_FULL,
                      }
                    : null,
            deleteKeychainToken: async () => true,
            verifyAndSaveToken: async (token) => ({
                token,
                login: token === "tok-octo" ? "octo" : "alt",
                source: "keychain",
            }),
            discoverLocalRepos: (dir) => {
                const res = new Map<string, string>();
                for (const [k, v] of getDiskDir(disk, dir)) {
                    res.set(k.toLowerCase(), v);
                }
                return res;
            },
            findLocalRepoPath: (dir, repo) =>
                getDiskDir(disk, dir).get(`${repo.owner}/${repo.name}`) ?? null,
            cloneRepo: (repo, cfg, _onProgress, _token, signal) => {
                const d = deferred<string>();
                const entry: PendingOp<string> = {
                    repo: repo.fullName,
                    cloneDir: cfg.cloneDir,
                    deferred: d,
                    aborted: false,
                };
                signal?.addEventListener("abort", () => {
                    entry.aborted = true;
                    d.reject(new Error("Clone cancelled"));
                });
                app.pendingClones.push(entry);
                return d.promise;
            },
            pullLocalRepo: (
                cloneDir,
                targetPath,
                _onProgress,
                _token,
                signal,
            ) => {
                const d = deferred<"updated" | "up-to-date">();
                const entry: PendingOp<"updated" | "up-to-date"> = {
                    repo: targetPath,
                    cloneDir,
                    targetPath,
                    deferred: d,
                    aborted: false,
                };
                signal?.addEventListener("abort", () => {
                    entry.aborted = true;
                    d.reject(new Error("Pull cancelled"));
                });
                app.pendingPulls.push(entry);
                return d.promise;
            },
            deleteLocalRepo: (cloneDir, targetPath) => {
                const d = deferred<string>();
                app.pendingDeletes.push({
                    repo: targetPath,
                    cloneDir,
                    targetPath,
                    deferred: d,
                    aborted: false,
                });
                return d.promise;
            },
            openInEditor: async (dirPath) => {
                app.activeEditors++;
                if (app.activeEditors > app.maxConcurrentEditors) {
                    app.maxConcurrentEditors = app.activeEditors;
                }
                const d = deferred<void>();
                app.pendingEditors.push({
                    repo: dirPath,
                    cloneDir: state.config.cloneDir,
                    targetPath: dirPath,
                    deferred: d,
                    aborted: false,
                });
                try {
                    await d.promise;
                } finally {
                    app.activeEditors--;
                }
            },
            fetchStarredRepos: ({ signal, onPage }) => {
                const d = deferred<{
                    repos: StarredRepo[];
                    totalCount: number;
                }>();
                const entry: PendingSync = {
                    onPage,
                    deferred: d,
                    aborted: false,
                };
                signal?.addEventListener("abort", () => {
                    entry.aborted = true;
                    d.reject(new Error("Fetch aborted"));
                });
                app.pendingSyncs.push(entry);
                return d.promise;
            },
            copyToClipboard: async () => true,
            now: () => app.now,
        });

        app.actions = createUIActions({
            state,
            deps,
            primaryEditor: {
                cmd: "nvim",
                args: [],
                label: "nvim",
                isTerminal: true,
            },
            terminalHooks: {},
            statusTimeoutMs: 0,
            getListHeight: () => 5,
            setMode: (next) => {
                state.mode = next;
                captureRender(app);
            },
            render: () => {
                captureRender(app);
            },
            renderPromptBar: () => {},
        });

        return app;
    },
    async act(app, a) {
        switch (a.op) {
            case "select":
                if (app.state.filteredIndices.length > 0) {
                    app.state.selectedIdx = Math.min(
                        a.idx,
                        app.state.filteredIndices.length - 1,
                    );
                }
                break;
            case "toggleLocalOnly":
                app.state.localOnly = !app.state.localOnly;
                recomputeFilter(app.state, 5);
                app.renderedLocalRepos = [...app.state.localRepos.entries()];
                app.renderedFiltered = app.state.filteredIndices
                    .map((i) => app.state.repos[i]?.fullName)
                    .filter((n): n is string => Boolean(n));
                break;
            case "cloneOrDelete":
                void app.actions.cloneOrRequestDelete();
                break;
            case "confirmDelete":
                void app.actions.confirmDelete();
                break;
            case "pull":
                void app.actions.pullSelected();
                break;
            case "cancelGitOps":
                app.actions.cancelActiveGitOps();
                break;
            case "openEditor":
                app.actions.openSelectedInEditor();
                break;
            case "copy":
                app.actions.copySelected();
                break;
            case "switchDir":
                app.actions.saveCloneDir(a.dir);
                break;
            case "startSync":
                void app.actions.startSync(true);
                break;
            case "focusReturn":
                app.now += a.advanceMs;
                app.actions.refreshOnFocus();
                break;
            case "signOut":
                app.actions.signOut();
                break;
            case "loginPat":
                void app.actions.loginWithPat(
                    a.login === "octo" ? "tok-octo" : "tok-alt",
                );
                break;
            case "externalClone":
                getDiskDir(app.disk, a.dir).set(a.repo, `${a.dir}/${a.repo}`);
                break;
            case "externalDelete":
                getDiskDir(app.disk, a.dir).delete(a.repo);
                break;
            case "finishClone": {
                const op = app.pendingClones.shift();
                if (op && !op.aborted) {
                    if (a.ok) {
                        const dest = `${op.cloneDir}/${op.repo}`;
                        getDiskDir(app.disk, op.cloneDir).set(op.repo, dest);
                        op.deferred.resolve(dest);
                    } else {
                        op.deferred.reject(new Error("clone failed"));
                    }
                }
                break;
            }
            case "finishPull": {
                const op = app.pendingPulls.shift();
                if (op && !op.aborted) {
                    if (a.outcome === "ok") {
                        op.deferred.resolve("updated");
                    } else if (a.outcome === "not-found") {
                        const dirMap = getDiskDir(app.disk, op.cloneDir);
                        for (const [k, v] of dirMap) {
                            if (v === op.targetPath) dirMap.delete(k);
                        }
                        op.deferred.reject(
                            new DirectoryNotFoundError(op.targetPath ?? ""),
                        );
                    } else {
                        op.deferred.reject(new Error("pull failed"));
                    }
                }
                break;
            }
            case "finishDelete": {
                const op = app.pendingDeletes.shift();
                if (op) {
                    const dirMap = getDiskDir(app.disk, op.cloneDir);
                    for (const [k, v] of dirMap) {
                        if (v === op.targetPath) dirMap.delete(k);
                    }
                    if (a.outcome === "ok") {
                        op.deferred.resolve(op.targetPath ?? "");
                    } else if (a.outcome === "not-found") {
                        op.deferred.reject(
                            new DirectoryNotFoundError(op.targetPath ?? ""),
                        );
                    } else {
                        op.deferred.reject(new Error("delete failed"));
                    }
                }
                break;
            }
            case "finishEditor": {
                const op = app.pendingEditors.shift();
                if (op) {
                    if (a.outcome === "ok") {
                        op.deferred.resolve();
                    } else if (a.outcome === "not-found") {
                        const dirMap = getDiskDir(app.disk, op.cloneDir);
                        for (const [k, v] of dirMap) {
                            if (v === op.targetPath) dirMap.delete(k);
                        }
                        op.deferred.reject(
                            new DirectoryNotFoundError(op.targetPath ?? ""),
                        );
                    } else {
                        op.deferred.reject(new Error("editor failed"));
                    }
                }
                break;
            }
            case "deliverSyncPage": {
                const sync = app.pendingSyncs[0];
                if (sync && !sync.aborted) {
                    sync.onPage?.(REPOS_SUBSET, 2, 3);
                }
                break;
            }
            case "finishSync": {
                const sync = app.pendingSyncs.shift();
                if (sync && !sync.aborted) {
                    const repos = a.subset ? REPOS_SUBSET : REPOS_FULL;
                    sync.deferred.resolve({
                        repos,
                        totalCount: repos.length,
                    });
                }
                break;
            }
            case "failSync": {
                const sync = app.pendingSyncs.shift();
                if (sync && !sync.aborted) {
                    sync.deferred.reject(new Error("network error"));
                }
                break;
            }
        }
        await flush();
        return null;
    },
    async observe(app): Promise<Snap> {
        await flush();
        const s = app.state;
        const filteredFullNames = s.filteredIndices
            .map((i) => s.repos[i]?.fullName)
            .filter((n): n is string => Boolean(n));
        return {
            mode: s.mode.kind,
            confirmRepo:
                s.mode.kind === "confirm-delete" ? s.mode.repo.fullName : null,
            confirmPath:
                s.mode.kind === "confirm-delete" ? s.mode.targetPath : null,
            localOnly: s.localOnly,
            cloneDir: s.config.cloneDir,
            selectedIdx: s.selectedIdx,
            filteredCount: s.filteredIndices.length,
            totalRepos: s.repos.length,
            busyCount: s.busyRepos.size,
            localReposEntries: [...s.localRepos.entries()],
            renderedLocalRepos: app.renderedLocalRepos,
            repoFullNames: s.repos.map((r) => r.fullName),
            filteredFullNames,
            renderedFiltered: app.renderedFiltered,
            pendingClones: app.pendingClones.filter((p) => !p.aborted).length,
            pendingPulls: app.pendingPulls.filter((p) => !p.aborted).length,
            pendingDeletes: app.pendingDeletes.length,
            pendingEditors: app.pendingEditors.length,
            pendingSyncs: app.pendingSyncs.filter((p) => !p.aborted).length,
            maxConcurrentEditors: app.maxConcurrentEditors,
            hasSession: s.session !== null,
        };
    },
    close(app) {
        app.state.destroyed = true;
        app.actions.abortAll();
    },
});

export default test<Act, Record<string, never>, { app: typeof actionsHost }>({
    id: "actions-concurrency",
    maxSteps: 14,
    concurrency: 2,
    hosts: { app: actionsHost },
    state: () => ({}),
    choices(w): Choice<Act>[] {
        const s = w.snapshots.app;
        const list: Choice<Act>[] = [
            choice({ op: "select", idx: 0 }),
            choice({ op: "select", idx: 1 }),
            choice({ op: "select", idx: 2 }),
            choice({ op: "toggleLocalOnly" }, 2),
            choice({ op: "cloneOrDelete" }, 3),
            choice({ op: "pull" }, 2),
            choice({ op: "openEditor" }, 2),
            choice({ op: "copy" }),
            choice({ op: "switchDir", dir: DIR_A }),
            choice({ op: "switchDir", dir: DIR_B }),
            choice({ op: "loginPat", login: "octo" }),
            choice({ op: "loginPat", login: "alt" }),
            choice({ op: "externalClone", repo: "org/beta", dir: DIR_A }),
            choice({ op: "externalDelete", repo: "org/alpha", dir: DIR_A }),
            choice({ op: "focusReturn", advanceMs: 3_000 }, 2),
            choice({ op: "focusReturn", advanceMs: 35_000 }, 2),
        ];
        if (s.mode === "confirm-delete") {
            list.push(choice({ op: "confirmDelete" }, 4));
        }
        if (s.hasSession) {
            list.push(choice({ op: "startSync" }, 2));
            list.push(choice({ op: "signOut" }, 2));
        }
        if (s.pendingClones > 0 || s.pendingPulls > 0) {
            list.push(choice({ op: "cancelGitOps" }, 2));
        }
        if (s.pendingClones > 0) {
            list.push(
                choice({ op: "finishClone", ok: true }, 3),
                choice({ op: "finishClone", ok: false }),
            );
        }
        if (s.pendingPulls > 0) {
            list.push(
                choice({ op: "finishPull", outcome: "ok" }, 2),
                choice({ op: "finishPull", outcome: "not-found" }, 2),
                choice({ op: "finishPull", outcome: "error" }),
            );
        }
        if (s.pendingDeletes > 0) {
            list.push(
                choice({ op: "finishDelete", outcome: "ok" }, 2),
                choice({ op: "finishDelete", outcome: "not-found" }, 2),
                choice({ op: "finishDelete", outcome: "error" }),
            );
        }
        if (s.pendingEditors > 0) {
            list.push(
                choice({ op: "finishEditor", outcome: "ok" }, 2),
                choice({ op: "finishEditor", outcome: "not-found" }, 2),
                choice({ op: "finishEditor", outcome: "error" }),
            );
        }
        if (s.pendingSyncs > 0) {
            list.push(
                choice({ op: "deliverSyncPage" }, 2),
                choice({ op: "finishSync", subset: false }, 2),
                choice({ op: "finishSync", subset: true }, 2),
                choice({ op: "failSync" }),
            );
        }
        return list;
    },
    act(w, a) {
        w.hosts.app.send(a);
    },
    check(w) {
        const s = w.snapshots.app;
        const repoSet = new Set(s.repoFullNames);
        const localMap = new Map(s.localReposEntries);

        assert(
            s.maxConcurrentEditors <= 1,
            "single-terminal-editor",
            `maxConcurrentEditors=${s.maxConcurrentEditors}`,
        );

        for (const [fullName, localPath] of s.localReposEntries) {
            assert(
                repoSet.has(fullName),
                "local-repo-in-repos",
                `localRepos has ${fullName} which is not in state.repos`,
            );
            assert(
                localPath.startsWith(`${s.cloneDir}/`),
                "local-repo-in-clone-dir",
                `localRepos[${fullName}]=${localPath} outside cloneDir=${s.cloneDir}`,
            );
        }

        if (s.mode === "confirm-delete" && s.confirmRepo) {
            expect(
                localMap.get(s.confirmRepo) ?? null,
                "confirm-delete-matches-local",
            ).toEqual(s.confirmPath);
        }

        if (s.localOnly) {
            for (const fullName of s.filteredFullNames) {
                assert(
                    localMap.has(fullName),
                    "local-only-filtered-is-local",
                    `filtered has non-local ${fullName} while localOnly=true`,
                );
            }
            const expectedLocalCount = s.repoFullNames.filter((n) =>
                localMap.has(n),
            ).length;
            expect(s.filteredCount, "local-only-count-matches").toEqual(
                expectedLocalCount,
            );
        }

        expect(s.renderedFiltered, "rendered-filtered-matches-state").toEqual(
            s.filteredFullNames,
        );
        expect(s.renderedLocalRepos, "rendered-local-matches-state").toEqual(
            s.localReposEntries,
        );

        if (s.filteredCount === 0) {
            expect(s.selectedIdx, "selected-zero-when-empty").toEqual(0);
        } else {
            assert(
                s.selectedIdx >= 0 && s.selectedIdx < s.filteredCount,
                "selected-in-bounds",
                `selectedIdx=${s.selectedIdx} out of [0, ${s.filteredCount})`,
            );
        }

        const totalPendingBusy =
            s.pendingClones + s.pendingPulls + s.pendingDeletes;
        if (totalPendingBusy === 0) {
            expect(s.busyCount, "no-leaked-busy-repos").toEqual(0);
        }
    },
});
