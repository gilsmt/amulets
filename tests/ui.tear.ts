import {
    assert,
    choice,
    expect,
    host,
    test,
    type Choice,
} from "@anomaly/tear/mbt";
import {
    createTestRenderer,
    ManualClock,
    type TestRendererSetup,
} from "@opentui/core/testing";
import type { StarredRepo } from "../src/github.ts";
import { mountUI } from "../src/ui/index.ts";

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

function makeRepos(count: number, prefix = "repo"): StarredRepo[] {
    return Array.from({ length: count }, (_, i) => ({
        fullName: `org-0/${prefix}-${i}`,
        owner: "org-0",
        name: `${prefix}-${i}`,
        description: i === 2 ? "special target" : `Item ${i}`,
        language: i % 2 === 0 ? "TypeScript" : "Rust",
        stars: 100 + i,
        diskUsageKb: null,
        isPrivate: false,
        isFork: false,
        isArchived: false,
        pushedAt: "2026-01-01T00:00:00Z",
        starredAt: "2026-01-01T00:00:00Z",
        cloneUrl: `https://github.com/org-0/${prefix}-${i}.git`,
        sshUrl: `git@github.com:org-0/${prefix}-${i}.git`,
    }));
}

interface PendingSync {
    id: number;
    onPage?: (repos: StarredRepo[], loaded: number, total: number) => void;
    deferred: Deferred<{ repos: StarredRepo[]; totalCount: number }>;
    aborted: boolean;
}

interface PendingClone {
    repo: StarredRepo;
    cloneDir: string;
    deferred: Deferred<string>;
}

interface PendingPull {
    deferred: Deferred<"updated" | "up-to-date">;
}

interface AppInstance {
    setup: TestRendererSetup;
    clock: ManualClock;
    ui: ReturnType<typeof mountUI>;
    clonedByDir: Map<string, Map<string, string>>;
    pendingSyncs: PendingSync[];
    pendingClones: PendingClone[];
    pendingPulls: PendingPull[];
    nextSyncId: number;
    deletedCount: number;
    openedCount: number;
    browserCount: number;
    copiedCount: number;
    exited: boolean;
}

type Act =
    | { op: "moveDown" }
    | { op: "moveUp" }
    | { op: "jumpTop" }
    | { op: "jumpBottom" }
    | { op: "activate" }
    | { op: "confirmYes" }
    | { op: "confirmNo" }
    | { op: "escape" }
    | { op: "ctrlC" }
    | { op: "openFilter" }
    | { op: "typeFilter"; text: string }
    | { op: "submitFilter" }
    | { op: "openConfigDir" }
    | { op: "submitConfigDir"; dir: string }
    | { op: "toggleProtocol" }
    | { op: "openEditor" }
    | { op: "openBrowser" }
    | { op: "copySelected" }
    | { op: "pullSelected" }
    | { op: "cycleSort" }
    | { op: "toggleLocalOnly" }
    | { op: "deliverSyncPage" }
    | { op: "finishSync" }
    | { op: "failSync" }
    | { op: "finishClone" }
    | { op: "failClone" }
    | { op: "finishPull" }
    | { op: "failPull" }
    | { op: "openAuth" }
    | { op: "openPat" }
    | { op: "typePat"; text: string };

interface Snap {
    mode: string;
    query: string;
    selectedIdx: number;
    totalRepos: number;
    filteredCount: number;
    clonedCount: number;
    cloneDir: string;
    actualClonedInDir: number;
    pendingSyncs: number;
    pendingClones: number;
    pendingPulls: number;
    deletedCount: number;
    openedCount: number;
    browserCount: number;
    copiedCount: number;
    frameHasSecret: boolean;
    exited: boolean;
}

interface State {
    exited: boolean;
}

const DIR_A = "/tmp/amulets-tear-a";
const DIR_B = "/tmp/amulets-tear-b";
const SECRET_PAT = "ghp_tear_secret_123";

function getDirMap(
    app: Pick<AppInstance, "clonedByDir">,
    dir: string,
): Map<string, string> {
    let map = app.clonedByDir.get(dir);
    if (!map) {
        map = new Map<string, string>();
        app.clonedByDir.set(dir, map);
    }
    return map;
}

const flushAsync = () => new Promise<void>((resolve) => setImmediate(resolve));

const appHost = host<AppInstance, Act, null, Snap>({
    async open() {
        const clock = new ManualClock();
        const setup = await createTestRenderer({
            width: 80,
            height: 14,
            exitOnCtrlC: false,
            clock,
        });
        const clonedByDir = new Map<string, Map<string, string>>([
            [DIR_A, new Map([["org-0/repo-0", `${DIR_A}/repo-0`]])],
            [DIR_B, new Map([["org-0/repo-1", `${DIR_B}/org-0/repo-1`]])],
        ]);
        const pendingSyncs: PendingSync[] = [];
        const pendingClones: PendingClone[] = [];
        const pendingPulls: PendingPull[] = [];

        const base = {
            setup,
            clock,
            clonedByDir,
            pendingSyncs,
            pendingClones,
            pendingPulls,
            nextSyncId: 1,
            deletedCount: 0,
            openedCount: 0,
            browserCount: 0,
            copiedCount: 0,
            exited: false,
        };

        const ui = mountUI(setup.renderer, {
            config: {
                cloneDir: DIR_A,
                protocol: "https",
                shallow: false,
            },
            initialSession: {
                token: "test-token",
                login: "octocat",
                source: "env",
            },
            initialRepos: makeRepos(4),
            refreshOnStart: false,
            onExit: () => {
                base.exited = true;
            },
            deps: {
                fetchStarredRepos: ({ signal, onPage }) => {
                    const d = deferred<{
                        repos: StarredRepo[];
                        totalCount: number;
                    }>();
                    const entry: PendingSync = {
                        id: base.nextSyncId++,
                        onPage,
                        deferred: d,
                        aborted: false,
                    };
                    signal?.addEventListener("abort", () => {
                        entry.aborted = true;
                        d.reject(new Error("Fetch aborted"));
                    });
                    pendingSyncs.push(entry);
                    return d.promise;
                },
                discoverLocalRepos: (cloneDir) => {
                    const map = getDirMap(base, cloneDir);
                    const result = new Map<string, string>();
                    for (const [fullName, path] of map) {
                        result.set(fullName.toLowerCase(), path);
                    }
                    return result;
                },
                findLocalRepoPath: (cloneDir, repo) =>
                    getDirMap(base, cloneDir).get(
                        `${repo.owner}/${repo.name}`,
                    ) ?? null,
                cloneRepo: (repo, cfg) => {
                    const d = deferred<string>();
                    pendingClones.push({
                        repo,
                        cloneDir: cfg.cloneDir,
                        deferred: d,
                    });
                    return d.promise;
                },
                pullLocalRepo: () => {
                    const d = deferred<"updated" | "up-to-date">();
                    pendingPulls.push({ deferred: d });
                    return d.promise;
                },
                deleteLocalRepo: async (cloneDir, targetPath) => {
                    const map = getDirMap(base, cloneDir);
                    for (const [k, v] of map) {
                        if (v === targetPath) map.delete(k);
                    }
                    base.deletedCount++;
                    return targetPath;
                },
                saveConfig: () => {},
                loadStarCache: () => null,
                saveStarCache: () => {},
                readGhToken: async () => null,
                detectEditor: () => ({
                    cmd: "zed",
                    args: [],
                    label: "zed",
                    isTerminal: false,
                }),
                openInEditor: async () => {
                    base.openedCount++;
                },
                openInBrowser: async () => {
                    base.browserCount++;
                },
                copyToClipboard: async () => {
                    base.copiedCount++;
                    return true;
                },
                saveHistoryEntry: () => {},
            },
        });

        const instance: AppInstance = Object.assign(base, { ui });

        await setup.renderOnce();
        return instance;
    },
    async act(app, a) {
        switch (a.op) {
            case "moveDown":
                app.setup.mockInput.pressKey("j");
                break;
            case "moveUp":
                app.setup.mockInput.pressKey("k");
                break;
            case "jumpTop":
                app.setup.mockInput.pressKey("g");
                break;
            case "jumpBottom":
                app.setup.mockInput.pressKey("G");
                break;
            case "activate":
                app.setup.mockInput.pressEnter();
                break;
            case "confirmYes":
                app.setup.mockInput.pressKey("y");
                break;
            case "confirmNo":
                app.setup.mockInput.pressKey("n");
                break;
            case "escape":
                app.setup.mockInput.pressEscape();
                app.clock.advance(60);
                break;
            case "ctrlC":
                app.setup.mockInput.pressCtrlC();
                break;
            case "openFilter":
                app.setup.mockInput.pressKey("/");
                break;
            case "typeFilter":
                await app.setup.mockInput.typeText(a.text);
                break;
            case "submitFilter":
                app.setup.mockInput.pressEnter();
                break;
            case "openConfigDir":
                app.setup.mockInput.pressKey("c");
                break;
            case "submitConfigDir":
                app.setup.mockInput.pressKey("u", { ctrl: true });
                await app.setup.mockInput.typeText(a.dir);
                app.setup.mockInput.pressEnter();
                break;
            case "toggleProtocol":
                app.setup.mockInput.pressKey("p");
                break;
            case "openEditor":
                app.setup.mockInput.pressKey("e");
                break;
            case "openBrowser":
                app.setup.mockInput.pressKey("o");
                break;
            case "copySelected":
                app.setup.mockInput.pressKey("y");
                break;
            case "pullSelected":
                app.setup.mockInput.pressKey("u");
                break;
            case "cycleSort":
                app.setup.mockInput.pressKey("s");
                break;
            case "toggleLocalOnly":
                app.setup.mockInput.pressKey("l");
                break;
            case "deliverSyncPage": {
                const sync = app.pendingSyncs[0];
                if (sync && !sync.aborted) {
                    const page = makeRepos(2, "repo");
                    sync.onPage?.(page, page.length, 4);
                }
                break;
            }
            case "finishSync": {
                const sync = app.pendingSyncs.shift();
                if (sync && !sync.aborted) {
                    const list = makeRepos(4, "repo");
                    sync.onPage?.(list, list.length, list.length);
                    sync.deferred.resolve({
                        repos: list,
                        totalCount: list.length,
                    });
                }
                break;
            }
            case "failSync": {
                const sync = app.pendingSyncs.shift();
                if (sync && !sync.aborted) {
                    sync.deferred.reject(new Error("network down"));
                }
                break;
            }
            case "finishClone": {
                const clone = app.pendingClones.shift();
                if (clone) {
                    const dest = `${clone.cloneDir}/${clone.repo.fullName}`;
                    getDirMap(app, clone.cloneDir).set(
                        clone.repo.fullName,
                        dest,
                    );
                    clone.deferred.resolve(dest);
                }
                break;
            }
            case "failClone": {
                const clone = app.pendingClones.shift();
                if (clone) {
                    clone.deferred.reject(new Error("git failed"));
                }
                break;
            }
            case "finishPull": {
                const pull = app.pendingPulls.shift();
                if (pull) {
                    pull.deferred.resolve("updated");
                }
                break;
            }
            case "failPull": {
                const pull = app.pendingPulls.shift();
                if (pull) {
                    pull.deferred.reject(new Error("not fast-forward"));
                }
                break;
            }
            case "openAuth":
                app.setup.mockInput.pressKey("a");
                break;
            case "openPat":
                app.setup.mockInput.pressKey("t");
                break;
            case "typePat":
                await app.setup.mockInput.typeText(a.text);
                break;
        }
        await flushAsync();
        await app.setup.renderOnce();
        return null;
    },
    async observe(app): Promise<Snap> {
        await flushAsync();
        await app.setup.renderOnce();
        const st = app.ui.getState();
        const frame = app.setup.captureCharFrame();
        return {
            ...st,
            actualClonedInDir: getDirMap(app, st.cloneDir).size,
            pendingSyncs: app.pendingSyncs.length,
            pendingClones: app.pendingClones.length,
            pendingPulls: app.pendingPulls.length,
            deletedCount: app.deletedCount,
            openedCount: app.openedCount,
            browserCount: app.browserCount,
            copiedCount: app.copiedCount,
            frameHasSecret: frame.includes(SECRET_PAT),
            exited: app.exited,
        };
    },
    async close(app) {
        await app.setup.dispose();
    },
});

export default test<Act, State, { app: typeof appHost }>({
    id: "amulets-ui-model",
    maxSteps: 18,
    hosts: { app: appHost },
    state: () => ({ exited: false }),
    choices(w): Choice<Act>[] {
        const s = w.snapshots.app;
        if (s.exited) return [];

        const list: Choice<Act>[] = [];
        if (s.mode === "browse") {
            list.push(
                choice({ op: "moveDown" }, 3),
                choice({ op: "moveUp" }, 2),
                choice({ op: "jumpTop" }),
                choice({ op: "jumpBottom" }),
                choice({ op: "activate" }, 3),
                choice({ op: "openFilter" }, 2),
                choice({ op: "openConfigDir" }, 2),
                choice({ op: "toggleProtocol" }),
                choice({ op: "openEditor" }),
                choice({ op: "openBrowser" }),
                choice({ op: "copySelected" }),
                choice({ op: "pullSelected" }, 2),
                choice({ op: "cycleSort" }, 2),
                choice({ op: "toggleLocalOnly" }, 2),
                choice({ op: "openAuth" }),
            );
        } else if (s.mode === "confirm-delete") {
            list.push(
                choice({ op: "confirmYes" }),
                choice({ op: "confirmNo" }),
                choice({ op: "escape" }),
                choice({ op: "ctrlC" }),
            );
        } else if (s.mode === "filter") {
            list.push(
                choice({ op: "typeFilter", text: "special" }, 2),
                choice({ op: "moveDown" }),
                choice({ op: "submitFilter" }, 2),
                choice({ op: "escape" }),
                choice({ op: "ctrlC" }),
            );
        } else if (s.mode === "config-dir") {
            list.push(
                choice({ op: "submitConfigDir", dir: DIR_B }, 2),
                choice({ op: "submitConfigDir", dir: DIR_A }, 2),
                choice({ op: "escape" }),
                choice({ op: "ctrlC" }),
            );
        } else if (s.mode === "auth") {
            list.push(
                choice({ op: "openPat" }, 2),
                choice({ op: "escape" }),
                choice({ op: "ctrlC" }),
            );
        } else if (s.mode === "auth-pat") {
            list.push(
                choice({ op: "typePat", text: SECRET_PAT }, 2),
                choice({ op: "escape" }),
                choice({ op: "ctrlC" }),
            );
        }

        if (s.pendingSyncs > 0) {
            list.push(
                choice({ op: "deliverSyncPage" }, 2),
                choice({ op: "finishSync" }, 2),
                choice({ op: "failSync" }),
            );
        }
        if (s.pendingClones > 0) {
            list.push(
                choice({ op: "finishClone" }, 2),
                choice({ op: "failClone" }),
            );
        }
        if (s.pendingPulls > 0) {
            list.push(
                choice({ op: "finishPull" }, 2),
                choice({ op: "failPull" }),
            );
        }

        return list;
    },
    act(w, a) {
        w.hosts.app.send(a);
    },
    check(w) {
        const s = w.snapshots.app;
        assert(
            !s.frameHasSecret,
            "pat-never-rendered",
            "raw PAT appeared on screen",
        );
        expect(s.filteredCount <= s.totalRepos, "filtered-lte-total").toEqual(
            true,
        );
        expect(s.clonedCount <= s.totalRepos, "cloned-lte-total").toEqual(true);
        if (s.filteredCount === 0) {
            expect(s.selectedIdx, "selected-zero-when-empty").toEqual(0);
        } else {
            assert(
                s.selectedIdx >= 0 && s.selectedIdx < s.filteredCount,
                "selected-in-bounds",
                `selectedIdx=${s.selectedIdx} out of [0, ${s.filteredCount})`,
            );
        }
        if (
            s.pendingSyncs === 0 &&
            s.pendingClones === 0 &&
            s.totalRepos === 4
        ) {
            expect(s.clonedCount, "cloned-count-matches-disk").toEqual(
                s.actualClonedInDir,
            );
        }
    },
});
