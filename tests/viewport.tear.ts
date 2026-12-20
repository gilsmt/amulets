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
    type TestRendererSetup,
} from "@opentui/core/testing";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StarredRepo } from "../src/types.ts";
import { mountAmuletsUI } from "../src/ui/index.ts";

function makeRepos(count: number, starBump = 0): StarredRepo[] {
    return Array.from({ length: count }, (_, i) => ({
        fullName: `org-${i % 5}/repo-${String(i).padStart(2, "0")}`,
        owner: `org-${i % 5}`,
        name: `repo-${String(i).padStart(2, "0")}`,
        description:
            i % 3 === 0 ? `target item ${i} rev${starBump}` : `item ${i}`,
        language: i % 2 === 0 ? "TypeScript" : "Rust",
        stars: 100 + i + starBump,
        isPrivate: false,
        isFork: false,
        isArchived: false,
        pushedAt: "2026-01-01T00:00:00Z",
        starredAt: "2026-01-01T00:00:00Z",
        cloneUrl: `https://github.com/org-${i % 5}/repo-${String(i).padStart(2, "0")}.git`,
        sshUrl: `git@github.com:org-${i % 5}/repo-${String(i).padStart(2, "0")}.git`,
    }));
}

interface ViewportApp {
    setup: TestRendererSetup;
    ui: ReturnType<typeof mountAmuletsUI>;
    cacheDir: string;
    prevCacheHome: string | undefined;
    width: number;
    height: number;
    syncRevision: number;
    pendingSync:
        ((res: { repos: StarredRepo[]; totalCount: number }) => void) | null;
}

type Act =
    | { op: "scrollDown" }
    | { op: "scrollUp" }
    | { op: "clickY"; y: number }
    | { op: "keyDown" }
    | { op: "keyUp" }
    | { op: "pageDown" }
    | { op: "pageUp" }
    | { op: "jumpTop" }
    | { op: "jumpBottom" }
    | { op: "openFilter" }
    | { op: "typeFilter"; text: string }
    | { op: "submitFilter" }
    | { op: "escape" }
    | { op: "resize"; width: number; height: number }
    | { op: "startSync" }
    | { op: "finishSync"; count: number };

interface Snap {
    mode: string;
    query: string;
    selectedIdx: number;
    scrollOffset: number;
    totalRepos: number;
    filteredCount: number;
    listHeight: number;
    width: number;
    height: number;
    hasPendingSync: boolean;
    selectedLinePresent: boolean;
    frameLineCount: number;
}

const flushMicrotasks = async () => {
    for (let i = 0; i < 4; i++) await Promise.resolve();
};

const viewportHost = host<ViewportApp, Act, null, Snap>({
    async open() {
        const cacheDir = mkdtempSync(join(tmpdir(), "amulets-tear-vp-"));
        const prevCacheHome = process.env.XDG_CACHE_HOME;
        process.env.XDG_CACHE_HOME = cacheDir;

        const width = 80;
        const height = 12;
        const setup = await createTestRenderer({
            width,
            height,
            exitOnCtrlC: false,
        });

        const app: ViewportApp = {
            setup,
            ui: undefined as unknown as ReturnType<typeof mountAmuletsUI>,
            cacheDir,
            prevCacheHome,
            width,
            height,
            syncRevision: 0,
            pendingSync: null,
        };

        app.ui = mountAmuletsUI(setup.renderer, {
            config: {
                cloneDir: "/tmp/amulets-tear-vp-dir",
                protocol: "https",
                shallow: false,
            },
            initialSession: {
                token: "tok",
                login: "octocat",
                source: "env",
            },
            initialRepos: makeRepos(25, 0),
            refreshOnStart: false,
            onExit: () => {},
            deps: {
                discoverLocalRepos: () => new Map(),
                findLocalRepoPath: () => null,
                cloneRepo: async () => "/tmp/noop",
                deleteLocalRepo: async () => "/tmp/noop",
                saveConfig: () => {},
                loadStarCache: () => null,
                saveStarCache: () => {},
                readGhToken: async () => null,
                fetchViewerLogin: async () => "octocat",
                authenticateAndSaveToken: async () => ({
                    token: "tok",
                    login: "octocat",
                    source: "keychain",
                }),
                requestDeviceCode: async () => {
                    throw new Error("disabled");
                },
                pollDeviceToken: async () => {
                    throw new Error("disabled");
                },
                deleteKeychainToken: async () => false,
                detectEditor: () => null,
                openInEditor: async () => {},
                openInBrowser: async () => {},
                recordHistory: () => [],
                fetchStars: () =>
                    new Promise((resolve) => {
                        app.pendingSync = resolve;
                    }),
            },
        });

        await setup.renderOnce();
        return app;
    },
    async act(app, a) {
        switch (a.op) {
            case "scrollDown":
                await app.setup.mockMouse.scroll(4, 2, "down");
                break;
            case "scrollUp":
                await app.setup.mockMouse.scroll(4, 2, "up");
                break;
            case "clickY":
                await app.setup.mockMouse.click(4, a.y);
                break;
            case "keyDown":
                app.setup.mockInput.pressArrow("down");
                break;
            case "keyUp":
                app.setup.mockInput.pressArrow("up");
                break;
            case "pageDown":
                app.setup.mockInput.pressKey("j");
                break;
            case "pageUp":
                app.setup.mockInput.pressKey("k");
                break;
            case "jumpTop":
                app.setup.mockInput.pressKey("g");
                break;
            case "jumpBottom":
                app.setup.mockInput.pressKey("G");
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
            case "escape":
                app.setup.mockInput.pressEscape();
                break;
            case "resize":
                app.width = a.width;
                app.height = a.height;
                app.setup.resize(a.width, a.height);
                break;
            case "startSync":
                app.setup.mockInput.pressKey("r");
                break;
            case "finishSync": {
                const resolve = app.pendingSync;
                app.pendingSync = null;
                if (resolve) {
                    app.syncRevision++;
                    const repos = makeRepos(a.count, app.syncRevision * 10);
                    resolve({ repos, totalCount: repos.length });
                }
                break;
            }
        }
        await flushMicrotasks();
        await app.setup.renderOnce();
        return null;
    },
    async observe(app): Promise<Snap> {
        await flushMicrotasks();
        await app.setup.renderOnce();
        const st = app.ui.getState();
        const listHeight = Math.max(1, app.height - 3);
        const frame = app.setup.captureCharFrame();
        const lines = frame.trimEnd().split("\n");
        const selectedRowOffset = st.selectedIdx - st.scrollOffset;
        const renderedSelectedLine = lines[1 + selectedRowOffset] ?? "";
        return {
            mode: st.mode,
            query: st.query,
            selectedIdx: st.selectedIdx,
            scrollOffset: st.scrollOffset,
            totalRepos: st.totalRepos,
            filteredCount: st.filteredCount,
            listHeight,
            width: app.width,
            height: app.height,
            hasPendingSync: app.pendingSync !== null,
            selectedLinePresent:
                st.filteredCount === 0 || renderedSelectedLine.includes("❯"),
            frameLineCount: lines.length,
        };
    },
    async close(app) {
        await app.setup.dispose();
        if (app.prevCacheHome === undefined) {
            delete process.env.XDG_CACHE_HOME;
        } else {
            process.env.XDG_CACHE_HOME = app.prevCacheHome;
        }
        rmSync(app.cacheDir, { recursive: true, force: true });
    },
});

export default test<Act, Record<string, never>, { vp: typeof viewportHost }>({
    id: "amulets-viewport",
    maxSteps: 16,
    hosts: { vp: viewportHost },
    choices(w): Choice<Act>[] {
        const s = w.snapshots.vp;
        const list: Choice<Act>[] = [
            choice({ op: "scrollDown" }, 3),
            choice({ op: "scrollUp" }, 3),
            choice({ op: "clickY", y: 0 }),
            choice({ op: "clickY", y: 1 }, 2),
            choice({ op: "clickY", y: 3 }, 2),
            choice({ op: "clickY", y: 8 }),
            choice({ op: "resize", width: 22, height: 4 }),
            choice({ op: "resize", width: 80, height: 12 }),
            choice({ op: "resize", width: 100, height: 20 }),
        ];

        if (s.mode === "browse") {
            list.push(
                choice({ op: "keyDown" }, 2),
                choice({ op: "keyUp" }, 2),
                choice({ op: "pageDown" }),
                choice({ op: "pageUp" }),
                choice({ op: "jumpTop" }),
                choice({ op: "jumpBottom" }),
                choice({ op: "openFilter" }, 2),
                choice({ op: "startSync" }),
            );
        } else if (s.mode === "filter") {
            list.push(
                choice({ op: "typeFilter", text: "target" }, 2),
                choice({ op: "typeFilter", text: "nomatchxyz" }),
                choice({ op: "keyDown" }),
                choice({ op: "keyUp" }),
                choice({ op: "submitFilter" }, 2),
                choice({ op: "escape" }, 2),
            );
        }

        if (s.hasPendingSync) {
            list.push(
                choice({ op: "finishSync", count: 0 }),
                choice({ op: "finishSync", count: 3 }),
                choice({ op: "finishSync", count: 25 }),
            );
        }

        return list;
    },
    act(w, a) {
        w.hosts.vp.send(a);
    },
    check(w) {
        const s = w.snapshots.vp;
        const maxScroll = Math.max(0, s.filteredCount - s.listHeight);
        assert(
            s.scrollOffset >= 0 && s.scrollOffset <= maxScroll,
            "scroll-offset-in-bounds",
            `scrollOffset=${s.scrollOffset} outside [0, ${maxScroll}]`,
        );
        if (s.filteredCount === 0) {
            expect(s.selectedIdx, "selected-zero-when-empty").toEqual(0);
            expect(s.scrollOffset, "scroll-zero-when-empty").toEqual(0);
        } else {
            assert(
                s.selectedIdx >= s.scrollOffset &&
                    s.selectedIdx < s.scrollOffset + s.listHeight,
                "selected-within-viewport",
                `selectedIdx=${s.selectedIdx} not in [${s.scrollOffset}, ${s.scrollOffset + s.listHeight})`,
            );
            assert(
                s.selectedLinePresent,
                "selected-cursor-rendered",
                `cursor ❯ missing on row ${s.selectedIdx - s.scrollOffset} (mode=${s.mode})`,
            );
        }
    },
});
