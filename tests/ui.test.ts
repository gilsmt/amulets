import { describe, expect, test } from "bun:test";
import { createTestRenderer, ManualClock } from "@opentui/core/testing";
import type { StarredRepo } from "../src/github.ts";
import { formatPromptBar, formatStaticView } from "../src/ui/format.ts";
import { mountUI } from "../src/ui/index.ts";
import { createUIState } from "../src/ui/state.ts";
import { buildThemePalette } from "../src/ui/theme.ts";

const flushAsync = () => new Promise<void>((resolve) => setImmediate(resolve));

function makeRepos(count: number): StarredRepo[] {
    return Array.from({ length: count }, (_, i) => ({
        fullName: `org-${i % 10}/repo-${i}`,
        owner: `org-${i % 10}`,
        name: `repo-${i}`,
        description:
            i === 2 ? "special target repo" : `Sample repository #${i}`,
        language: i % 2 === 0 ? "TypeScript" : "Zig",
        stars: 1000 + i,
        diskUsageKb: null,
        isPrivate: false,
        isFork: false,
        isArchived: false,
        pushedAt: "2026-01-01T00:00:00Z",
        starredAt: "2026-01-01T00:00:00Z",
        cloneUrl: `https://github.com/org-${i % 10}/repo-${i}.git`,
        sshUrl: `git@github.com:org-${i % 10}/repo-${i}.git`,
    }));
}

describe("amulets TUI", () => {
    test("windows 3,000 repos, navigates, filters, opens editor/browser, clones, and confirms delete", async () => {
        const setup = await createTestRenderer({ width: 96, height: 14 });
        const local = new Map<string, string>([
            ["org-0/repo-0", "/tmp/amulets-ui-test/repo-0"],
        ]);
        const clonedCalls: string[] = [];
        const deletedCalls: string[] = [];
        const editorCalls: string[] = [];
        const browserCalls: string[] = [];
        const historyCalls: string[] = [];

        try {
            const ui = mountUI(setup.renderer, {
                config: {
                    cloneDir: "/tmp/amulets-ui-test",
                    protocol: "https",
                    shallow: false,
                },
                initialSession: {
                    token: "test-token",
                    login: "octocat",
                    source: "env",
                },
                initialRepos: makeRepos(3000),
                refreshOnStart: false,
                deps: {
                    discoverLocalRepos: () => new Map(local),
                    findLocalRepoPath: (_dir, repo) =>
                        local.get(`${repo.owner}/${repo.name}`) ?? null,
                    cloneRepo: async (repo) => {
                        const dest = `/tmp/amulets-ui-test/${repo.fullName}`;
                        clonedCalls.push(repo.fullName);
                        local.set(repo.fullName, dest);
                        return dest;
                    },
                    deleteLocalRepo: async (_dir, targetPath) => {
                        deletedCalls.push(targetPath);
                        for (const [k, v] of local) {
                            if (v === targetPath) local.delete(k);
                        }
                        return targetPath;
                    },
                    saveConfig: () => {},
                    readGhToken: async () => null,
                    detectEditor: () => ({
                        cmd: "code",
                        args: [],
                        label: "code",
                        isTerminal: false,
                    }),
                    openInEditor: async (targetPath, editor) => {
                        editorCalls.push(`${editor.label}:${targetPath}`);
                    },
                    openInBrowser: async (url) => {
                        browserCalls.push(url);
                    },
                    recordHistory: (entry) => {
                        historyCalls.push(`${entry.action}:${entry.repo}`);
                        return [];
                    },
                },
            });

            await setup.renderOnce();
            const frame = setup.captureCharFrame();
            expect(frame).toContain("amulets");
            expect(frame).toContain("@octocat");
            expect(frame).toContain("3000");
            expect(frame).toContain("org-0/repo-0");
            expect(frame).toContain("[e] code");
            expect(frame).toContain("[o] github");

            setup.mockInput.pressKey("e");
            await flushAsync();
            await setup.renderOnce();
            expect(editorCalls).toEqual(["code:/tmp/amulets-ui-test/repo-0"]);

            setup.mockInput.pressKey("o");
            await flushAsync();
            await setup.renderOnce();
            expect(browserCalls).toEqual(["https://github.com/org-0/repo-0"]);

            setup.mockInput.pressEnter();
            await setup.renderOnce();
            expect(ui.getState().mode).toBe("confirm-delete");
            expect(setup.captureCharFrame()).toContain("delete");

            setup.mockInput.pressKey("n");
            await setup.renderOnce();
            expect(ui.getState().mode).toBe("browse");
            expect(deletedCalls).toEqual([]);

            setup.mockInput.pressKey("j");
            await setup.renderOnce();
            expect(ui.getState().selectedIdx).toBe(1);
            setup.mockInput.pressKey("o");
            await flushAsync();
            expect(browserCalls).toEqual([
                "https://github.com/org-0/repo-0",
                "https://github.com/org-1/repo-1",
            ]);

            setup.mockInput.pressKey(" ");
            await flushAsync();
            await setup.renderOnce();
            expect(clonedCalls).toEqual(["org-1/repo-1"]);
            expect(ui.getState().clonedCount).toBe(2);

            setup.mockInput.pressEnter();
            await setup.renderOnce();
            expect(ui.getState().mode).toBe("confirm-delete");
            setup.mockInput.pressKey("y");
            await flushAsync();
            await setup.renderOnce();
            expect(deletedCalls).toEqual(["/tmp/amulets-ui-test/org-1/repo-1"]);
            expect(ui.getState().clonedCount).toBe(1);
            expect(historyCalls).toEqual([
                "opened:org-0/repo-0",
                "browser:org-0/repo-0",
                "browser:org-1/repo-1",
                "cloned:org-1/repo-1",
                "deleted:org-1/repo-1",
            ]);

            setup.mockInput.pressKey("/");
            await setup.renderOnce();
            expect(ui.getState().mode).toBe("filter");
            await setup.mockInput.typeText("special target");
            await setup.renderOnce();
            expect(ui.getState().filteredCount).toBe(1);
            expect(setup.captureCharFrame()).toContain("org-2/repo-2");

            setup.mockInput.pressEnter();
            await setup.renderOnce();
            expect(ui.getState().mode).toBe("browse");
            expect(ui.getState().filteredCount).toBe(1);
        } finally {
            await setup.dispose();
        }
    });

    test("avoids duplicate clone if repo appeared on disk externally", async () => {
        const setup = await createTestRenderer({ width: 90, height: 14 });
        let cloneCount = 0;

        try {
            const ui = mountUI(setup.renderer, {
                config: {
                    cloneDir: "/tmp/amulets-ui-test",
                    protocol: "https",
                    shallow: false,
                },
                initialSession: {
                    token: "test-token",
                    login: "octocat",
                    source: "env",
                },
                initialRepos: makeRepos(1),
                refreshOnStart: false,
                deps: {
                    discoverLocalRepos: () => new Map(),
                    findLocalRepoPath: () => "/tmp/amulets-ui-test/repo-0",
                    cloneRepo: async () => {
                        cloneCount++;
                        return "/tmp/amulets-ui-test/org-0/repo-0";
                    },
                    saveConfig: () => {},
                    readGhToken: async () => null,
                    recordHistory: () => [],
                },
            });

            await setup.renderOnce();
            expect(ui.getState().clonedCount).toBe(0);

            setup.mockInput.pressEnter();
            await flushAsync();
            await setup.renderOnce();

            expect(cloneCount).toBe(0);
            expect(ui.getState().clonedCount).toBe(1);
            expect(setup.captureCharFrame()).toContain("Already local");
        } finally {
            await setup.dispose();
        }
    });

    test("opens repo in editor if it appeared on disk externally", async () => {
        const setup = await createTestRenderer({ width: 90, height: 14 });
        const editorCalls: string[] = [];

        try {
            const ui = mountUI(setup.renderer, {
                config: {
                    cloneDir: "/tmp/amulets-ui-test",
                    protocol: "https",
                    shallow: false,
                },
                initialSession: {
                    token: "test-token",
                    login: "octocat",
                    source: "env",
                },
                initialRepos: makeRepos(1),
                refreshOnStart: false,
                deps: {
                    discoverLocalRepos: () => new Map(),
                    findLocalRepoPath: () => "/tmp/amulets-ui-test/repo-0",
                    detectEditor: () => ({
                        cmd: "code",
                        args: [],
                        label: "code",
                        isTerminal: false,
                    }),
                    openInEditor: async (targetPath, editor) => {
                        editorCalls.push(`${editor.label}:${targetPath}`);
                    },
                    saveConfig: () => {},
                    readGhToken: async () => null,
                    recordHistory: () => [],
                },
            });

            await setup.renderOnce();
            expect(ui.getState().clonedCount).toBe(0);

            setup.mockInput.pressKey("e");
            await flushAsync();
            await setup.renderOnce();

            expect(editorCalls).toEqual(["code:/tmp/amulets-ui-test/repo-0"]);
            expect(ui.getState().clonedCount).toBe(1);
            expect(setup.captureCharFrame()).toContain("Opened org-0/repo-0");
        } finally {
            await setup.dispose();
        }
    });

    test("masks PAT entry and accepts pasted tokens", async () => {
        const clock = new ManualClock();
        const setup = await createTestRenderer({
            width: 80,
            height: 12,
            clock,
        });
        try {
            const ui = mountUI(setup.renderer, {
                config: {
                    cloneDir: "/tmp/amulets-ui-test",
                    protocol: "https",
                    shallow: false,
                },
                initialSession: null,
                initialRepos: [],
                refreshOnStart: false,
                deps: {
                    discoverLocalRepos: () => new Map(),
                    saveConfig: () => {},
                    readGhToken: async () => null,
                    recordHistory: () => [],
                },
            });

            await setup.renderOnce();
            setup.mockInput.pressKey("a");
            await flushAsync();
            await setup.renderOnce();
            expect(ui.getState().mode).toBe("auth");

            setup.mockInput.pressKey("t");
            await setup.renderOnce();
            expect(ui.getState().mode).toBe("auth-pat");

            await setup.mockInput.typeText("ghp_supersecret");
            await setup.renderOnce();
            let frame = setup.captureCharFrame();
            expect(frame).not.toContain("ghp_supersecret");
            expect((frame.match(/•/g) ?? []).length).toBe(15);

            setup.mockInput.pressBackspace();
            await setup.renderOnce();
            frame = setup.captureCharFrame();
            expect((frame.match(/•/g) ?? []).length).toBe(14);

            await setup.mockInput.pasteBracketedText("abc");
            await setup.renderOnce();
            frame = setup.captureCharFrame();
            expect(frame).not.toContain("abc");
            expect((frame.match(/•/g) ?? []).length).toBe(17);

            setup.mockInput.pressEscape();
            clock.advance(60);
            await flushAsync();
            await setup.renderOnce();
            expect(ui.getState().mode).toBe("browse");
        } finally {
            await setup.dispose();
        }
    });

    test("shows deleting feedback immediately and ignores Enter while delete is in flight", async () => {
        const setup = await createTestRenderer({ width: 90, height: 14 });
        const local = new Map<string, string>([
            ["org-0/repo-0", "/tmp/amulets-ui-test/org-0/repo-0"],
        ]);
        let cloneCount = 0;
        let resolveDelete!: (path: string) => void;

        try {
            const ui = mountUI(setup.renderer, {
                config: {
                    cloneDir: "/tmp/amulets-ui-test",
                    protocol: "https",
                    shallow: false,
                },
                initialSession: {
                    token: "test-token",
                    login: "octocat",
                    source: "env",
                },
                initialRepos: makeRepos(2),
                refreshOnStart: false,
                deps: {
                    discoverLocalRepos: () => new Map(local),
                    findLocalRepoPath: (_dir, repo) =>
                        local.get(`${repo.owner}/${repo.name}`) ?? null,
                    cloneRepo: async () => {
                        cloneCount++;
                        return "/tmp/amulets-ui-test/org-0/repo-0";
                    },
                    deleteLocalRepo: () =>
                        new Promise<string>((resolve) => {
                            resolveDelete = (path) => {
                                local.delete("org-0/repo-0");
                                resolve(path);
                            };
                        }),
                    saveConfig: () => {},
                    readGhToken: async () => null,
                    recordHistory: () => [],
                },
            });

            await setup.renderOnce();
            setup.mockInput.pressEnter();
            await setup.renderOnce();
            expect(ui.getState().mode).toBe("confirm-delete");

            setup.mockInput.pressEnter();
            await setup.renderOnce();
            expect(ui.getState().mode).toBe("browse");
            expect(setup.captureCharFrame()).toContain("Deleting org-0/repo-0");

            // Pressing Enter again while deletion is running must NOT re-clone
            setup.mockInput.pressEnter();
            await setup.renderOnce();
            expect(cloneCount).toBe(0);
            expect(setup.captureCharFrame()).toContain("already busy");

            resolveDelete("/tmp/amulets-ui-test/org-0/repo-0");
            await flushAsync();
            await setup.renderOnce();
            expect(ui.getState().clonedCount).toBe(0);
            expect(setup.captureCharFrame()).toContain("Deleted");
            expect(cloneCount).toBe(0);
        } finally {
            await setup.dispose();
        }
    });

    test("scrolls smoothly with mouse wheel / trackpad and selects rows on click", async () => {
        const setup = await createTestRenderer({ width: 90, height: 14 });
        try {
            const ui = mountUI(setup.renderer, {
                config: {
                    cloneDir: "/tmp/amulets-ui-test",
                    protocol: "https",
                    shallow: false,
                },
                initialSession: {
                    token: "test-token",
                    login: "octocat",
                    source: "env",
                },
                initialRepos: makeRepos(100),
                refreshOnStart: false,
                deps: {
                    discoverLocalRepos: () => new Map(),
                    saveConfig: () => {},
                    readGhToken: async () => null,
                    recordHistory: () => [],
                },
            });

            await setup.renderOnce();
            expect(ui.getState().scrollOffset).toBe(0);
            expect(ui.getState().selectedIdx).toBe(0);

            await setup.mockMouse.scroll(10, 3, "down");
            await setup.renderOnce();
            expect(ui.getState().scrollOffset).toBeGreaterThan(0);
            expect(ui.getState().selectedIdx).toBe(ui.getState().scrollOffset);

            const afterFirst = ui.getState().scrollOffset;
            await setup.mockMouse.scroll(10, 3, "down");
            await setup.renderOnce();
            expect(ui.getState().scrollOffset).toBeGreaterThan(afterFirst);

            const beforeUp = ui.getState().scrollOffset;
            await setup.mockMouse.scroll(10, 3, "up");
            await setup.renderOnce();
            expect(ui.getState().scrollOffset).toBeLessThan(beforeUp);

            const baseOffset = ui.getState().scrollOffset;
            // Header is row y=0, listBox starts at y=1, so y=4 is visible row index 3
            await setup.mockMouse.click(10, 4);
            await setup.renderOnce();
            expect(ui.getState().selectedIdx).toBe(baseOffset + 3);
        } finally {
            await setup.dispose();
        }
    });

    test("cold multi-page sync discovers local repos once for streaming", async () => {
        const setup = await createTestRenderer({ width: 90, height: 14 });
        const pages = [makeRepos(2), makeRepos(2), makeRepos(2)];
        // Give each page distinct repo names.
        pages[1] = pages[1]!.map((r, i) => ({
            ...r,
            fullName: `org-1/repo-${i}`,
            owner: "org-1",
            name: `repo-${i}`,
        }));
        pages[2] = pages[2]!.map((r, i) => ({
            ...r,
            fullName: `org-2/repo-${i}`,
            owner: "org-2",
            name: `repo-${i}`,
        }));
        let discoverCalls = 0;
        const local = new Map<string, string>([
            ["org-1/repo-0", "/tmp/amulets-ui-test/org-1/repo-0"],
        ]);

        let resolveSyncDone!: () => void;
        const syncDone = new Promise<void>((resolve) => {
            resolveSyncDone = resolve;
        });

        try {
            const ui = mountUI(setup.renderer, {
                config: {
                    cloneDir: "/tmp/amulets-ui-test",
                    protocol: "https",
                    shallow: false,
                },
                initialSession: {
                    token: "test-token",
                    login: "octocat",
                    source: "env",
                },
                initialRepos: [],
                refreshOnStart: true,
                deps: {
                    discoverLocalRepos: () => {
                        discoverCalls++;
                        return new Map(local);
                    },
                    fetchStarredRepos: async ({ onPage }) => {
                        const all: StarredRepo[] = [];
                        for (const page of pages) {
                            all.push(...page);
                            onPage?.(page, all.length, 6);
                            await Promise.resolve();
                        }
                        return { repos: all, totalCount: all.length };
                    },
                    saveStarCache: () => {
                        resolveSyncDone();
                    },
                    saveConfig: () => {},
                    readGhToken: async () => null,
                    recordHistory: () => [],
                },
            });

            await syncDone;
            await flushAsync();
            await setup.renderOnce();
            expect(ui.getState().clonedCount).toBe(1);
            // 1 on mount + 1 before cold streaming + 1 final authoritative scan (not +3 per page).
            expect(discoverCalls).toBe(3);
        } finally {
            await setup.dispose();
        }
    });

    test("clears status banner on page and top/bottom navigation just like j/k", async () => {
        const setup = await createTestRenderer({ width: 96, height: 14 });
        try {
            const ui = mountUI(setup.renderer, {
                config: {
                    cloneDir: "/tmp/amulets-ui-test",
                    protocol: "https",
                    shallow: false,
                },
                initialSession: {
                    token: "test-token",
                    login: "octocat",
                    source: "env",
                },
                initialRepos: makeRepos(50),
                refreshOnStart: false,
                deps: {
                    discoverLocalRepos: () => new Map(),
                    saveConfig: () => {},
                    readGhToken: async () => null,
                    recordHistory: () => [],
                },
            });

            await setup.renderOnce();

            setup.mockInput.pressKey("p");
            await setup.renderOnce();
            expect(setup.captureCharFrame()).toContain(
                "Clone protocol switched",
            );

            setup.mockInput.pressKey("d", { ctrl: true });
            await setup.renderOnce();
            expect(ui.getState().selectedIdx).toBeGreaterThan(0);
            expect(setup.captureCharFrame()).not.toContain(
                "Clone protocol switched",
            );

            setup.mockInput.pressKey("p");
            await setup.renderOnce();
            expect(setup.captureCharFrame()).toContain(
                "Clone protocol switched",
            );

            setup.mockInput.pressKey("u", { ctrl: true });
            await setup.renderOnce();
            expect(ui.getState().selectedIdx).toBe(0);
            expect(setup.captureCharFrame()).not.toContain(
                "Clone protocol switched",
            );

            setup.mockInput.pressKey("p");
            await setup.renderOnce();
            expect(setup.captureCharFrame()).toContain(
                "Clone protocol switched",
            );

            setup.mockInput.pressKey("G");
            await setup.renderOnce();
            expect(ui.getState().selectedIdx).toBe(49);
            expect(setup.captureCharFrame()).not.toContain(
                "Clone protocol switched",
            );

            setup.mockInput.pressKey("p");
            await setup.renderOnce();
            expect(setup.captureCharFrame()).toContain(
                "Clone protocol switched",
            );

            setup.mockInput.pressKey("g");
            await setup.renderOnce();
            expect(ui.getState().selectedIdx).toBe(0);
            expect(setup.captureCharFrame()).not.toContain(
                "Clone protocol switched",
            );
        } finally {
            await setup.dispose();
        }
    });

    test("ignores unbound Ctrl shortcuts in browse mode", async () => {
        const setup = await createTestRenderer({ width: 96, height: 14 });
        let exited = false;
        let savedConfigs = 0;

        try {
            const ui = mountUI(setup.renderer, {
                config: {
                    cloneDir: "/tmp/amulets-ui-test",
                    protocol: "https",
                    shallow: false,
                },
                initialSession: {
                    token: "test-token",
                    login: "octocat",
                    source: "env",
                },
                initialRepos: makeRepos(50),
                refreshOnStart: false,
                onExit: () => {
                    exited = true;
                },
                deps: {
                    discoverLocalRepos: () => new Map(),
                    saveConfig: () => {
                        savedConfigs++;
                    },
                    readGhToken: async () => null,
                    recordHistory: () => [],
                },
            });

            await setup.renderOnce();

            setup.mockInput.pressKey("q", { ctrl: true });
            setup.mockInput.pressKey("p", { ctrl: true });
            setup.mockInput.pressKey("a", { ctrl: true });
            setup.mockInput.pressKey("j", { ctrl: true });
            await setup.renderOnce();

            expect(exited).toBe(false);
            expect(savedConfigs).toBe(0);
            expect(ui.getState().mode).toBe("browse");
            expect(ui.getState().selectedIdx).toBe(0);
        } finally {
            await setup.dispose();
        }
    });

    test("hides browse-mode repo actions from prompt bar in auth and device-flow views", async () => {
        const clock = new ManualClock();
        const setup = await createTestRenderer({
            width: 96,
            height: 14,
            clock,
        });
        const local = new Map<string, string>([
            ["org-0/repo-0", "/tmp/amulets-ui-test/repo-0"],
        ]);

        try {
            const ui = mountUI(setup.renderer, {
                config: {
                    cloneDir: "/tmp/amulets-ui-test",
                    protocol: "https",
                    shallow: false,
                },
                initialSession: {
                    token: "test-token",
                    login: "octocat",
                    source: "env",
                },
                initialRepos: makeRepos(2),
                refreshOnStart: false,
                deps: {
                    discoverLocalRepos: () => new Map(local),
                    saveConfig: () => {},
                    readGhToken: async () => null,
                    resolveClientId: () => "test-client-id",
                    requestDeviceCode: async () => ({
                        deviceCode: "dev-code",
                        userCode: "ABCD-1234",
                        verificationUri: "https://github.com/login/device",
                        expiresIn: 900,
                        interval: 5,
                    }),
                    pollDeviceToken: (_clientId, _device, signal) =>
                        new Promise<string>((_resolve, reject) => {
                            signal?.addEventListener("abort", () => {
                                reject(new Error("Device login cancelled"));
                            });
                        }),
                    detectEditor: () => ({
                        cmd: "code",
                        args: [],
                        label: "code",
                        isTerminal: false,
                    }),
                    recordHistory: () => [],
                },
            });

            await setup.renderOnce();
            expect(setup.captureCharFrame()).toContain("[e] code");

            setup.mockInput.pressKey("a");
            await flushAsync();
            await setup.renderOnce();
            expect(ui.getState().mode).toBe("auth");
            const authFrame = setup.captureCharFrame();
            expect(authFrame).toContain("GitHub Authentication");
            expect(authFrame).not.toContain("[e] code");
            expect(authFrame).not.toContain("[o] github");
            expect(authFrame).not.toContain("[↵] delete");

            setup.mockInput.pressKey("d");
            await flushAsync();
            await setup.renderOnce();
            expect(ui.getState().mode).toBe("auth-device");
            const deviceFrame = setup.captureCharFrame();
            expect(deviceFrame).toContain("ABCD-1234");
            expect(deviceFrame).not.toContain("[e] code");
            expect(deviceFrame).not.toContain("[o] github");
            expect(deviceFrame).not.toContain("[↵] delete");

            setup.mockInput.pressEscape();
            clock.advance(60);
            await flushAsync();
            await setup.renderOnce();
            expect(ui.getState().mode).toBe("browse");
        } finally {
            await setup.dispose();
        }
    });

    test("Ctrl+C cancels filter and delete confirmation like Esc and ignores modified input nav keys", async () => {
        const setup = await createTestRenderer({
            width: 96,
            height: 14,
            exitOnCtrlC: false,
        });
        const local = new Map<string, string>([
            ["org-0/repo-0", "/tmp/amulets-ui-test/repo-0"],
        ]);

        try {
            const ui = mountUI(setup.renderer, {
                config: {
                    cloneDir: "/tmp/amulets-ui-test",
                    protocol: "https",
                    shallow: false,
                },
                initialSession: {
                    token: "test-token",
                    login: "octocat",
                    source: "env",
                },
                initialRepos: makeRepos(5),
                refreshOnStart: false,
                deps: {
                    discoverLocalRepos: () => new Map(local),
                    findLocalRepoPath: (_dir, repo) =>
                        local.get(`${repo.owner}/${repo.name}`) ?? null,
                    saveConfig: () => {},
                    readGhToken: async () => null,
                    recordHistory: () => [],
                },
            });

            await setup.renderOnce();

            setup.mockInput.pressKey("/");
            await setup.renderOnce();
            await setup.mockInput.typeText("repo-");
            await setup.renderOnce();
            expect(ui.getState().mode).toBe("filter");
            expect(ui.getState().query).toBe("repo-");

            setup.mockInput.pressArrow("down", { ctrl: true });
            await setup.renderOnce();
            expect(ui.getState().selectedIdx).toBe(0);

            setup.mockInput.pressCtrlC();
            await setup.renderOnce();
            expect(ui.getState().mode).toBe("browse");
            expect(ui.getState().query).toBe("");
            expect(ui.getState().filteredCount).toBe(5);

            setup.mockInput.pressEnter();
            await setup.renderOnce();
            expect(ui.getState().mode).toBe("confirm-delete");

            setup.mockInput.pressCtrlC();
            await setup.renderOnce();
            expect(ui.getState().mode).toBe("browse");
            expect(setup.captureCharFrame()).toContain("Delete cancelled.");
        } finally {
            await setup.dispose();
        }
    });

    test("refuses to open editor while a repo is busy cloning or deleting", async () => {
        const setup = await createTestRenderer({ width: 96, height: 14 });
        const local = new Map<string, string>([
            ["org-0/repo-0", "/tmp/amulets-ui-test/org-0/repo-0"],
        ]);
        const editorCalls: string[] = [];
        let resolveDelete!: (path: string) => void;
        let resolveClone!: (path: string) => void;

        try {
            mountUI(setup.renderer, {
                config: {
                    cloneDir: "/tmp/amulets-ui-test",
                    protocol: "https",
                    shallow: false,
                },
                initialSession: {
                    token: "test-token",
                    login: "octocat",
                    source: "env",
                },
                initialRepos: makeRepos(2),
                refreshOnStart: false,
                deps: {
                    discoverLocalRepos: () => new Map(local),
                    findLocalRepoPath: (_dir, repo) =>
                        local.get(`${repo.owner}/${repo.name}`) ?? null,
                    deleteLocalRepo: () =>
                        new Promise<string>((resolve) => {
                            resolveDelete = (path) => {
                                local.delete("org-0/repo-0");
                                resolve(path);
                            };
                        }),
                    cloneRepo: () =>
                        new Promise<string>((resolve) => {
                            resolveClone = (path) => {
                                local.set("org-1/repo-1", path);
                                resolve(path);
                            };
                        }),
                    detectEditor: () => ({
                        cmd: "code",
                        args: [],
                        label: "code",
                        isTerminal: false,
                    }),
                    openInEditor: async (targetPath, editor) => {
                        editorCalls.push(`${editor.label}:${targetPath}`);
                    },
                    saveConfig: () => {},
                    readGhToken: async () => null,
                    recordHistory: () => [],
                },
            });

            await setup.renderOnce();

            setup.mockInput.pressEnter();
            await setup.renderOnce();
            setup.mockInput.pressKey("y");
            await setup.renderOnce();

            setup.mockInput.pressKey("e");
            await flushAsync();
            await setup.renderOnce();
            expect(editorCalls).toEqual([]);
            expect(setup.captureCharFrame()).toContain(
                "org-0/repo-0 is already busy",
            );

            resolveDelete("/tmp/amulets-ui-test/org-0/repo-0");
            await flushAsync();

            setup.mockInput.pressKey("j");
            await setup.renderOnce();
            setup.mockInput.pressEnter();
            await setup.renderOnce();

            setup.mockInput.pressKey("e");
            await flushAsync();
            await setup.renderOnce();
            expect(editorCalls).toEqual([]);
            expect(setup.captureCharFrame()).toContain(
                "org-1/repo-1 is already busy",
            );

            resolveClone("/tmp/amulets-ui-test/org-1/repo-1");
            await flushAsync();
        } finally {
            await setup.dispose();
        }
    });

    test("truncates long browse-mode filter prefix so prompt bar actions stay visible", async () => {
        const setup = await createTestRenderer({ width: 80, height: 14 });
        const longQuery =
            "special-filter-query-that-is-way-too-long-for-an-80-column-terminal-bar";

        try {
            const ui = mountUI(setup.renderer, {
                config: {
                    cloneDir: "/tmp/amulets-ui-test",
                    protocol: "https",
                    shallow: false,
                },
                initialSession: {
                    token: "test-token",
                    login: "octocat",
                    source: "env",
                },
                initialRepos: [
                    {
                        ...makeRepos(1)[0]!,
                        description: longQuery,
                    },
                ],
                refreshOnStart: false,
                deps: {
                    discoverLocalRepos: () => new Map(),
                    findLocalRepoPath: () => null,
                    saveConfig: () => {},
                    readGhToken: async () => null,
                    recordHistory: () => [],
                },
            });

            await setup.renderOnce();
            setup.mockInput.pressKey("/");
            await setup.renderOnce();
            await setup.mockInput.typeText(longQuery);
            setup.mockInput.pressEnter();
            await setup.renderOnce();

            expect(ui.getState().mode).toBe("browse");
            const frame = setup.captureCharFrame();
            expect(frame).toContain("…");
            expect(frame).toContain("[o] github");
        } finally {
            await setup.dispose();
        }
    });

    test("clears active filter query when signing out", async () => {
        const setup = await createTestRenderer({ width: 96, height: 14 });

        try {
            const ui = mountUI(setup.renderer, {
                config: {
                    cloneDir: "/tmp/amulets-ui-test",
                    protocol: "https",
                    shallow: false,
                },
                initialSession: {
                    token: "test-token",
                    login: "octocat",
                    source: "keychain",
                },
                initialRepos: makeRepos(3),
                refreshOnStart: false,
                deps: {
                    discoverLocalRepos: () => new Map(),
                    findLocalRepoPath: () => null,
                    saveConfig: () => {},
                    readGhToken: async () => null,
                    deleteKeychainToken: async () => true,
                    recordHistory: () => [],
                },
            });

            await setup.renderOnce();
            setup.mockInput.pressKey("/");
            await setup.renderOnce();
            await setup.mockInput.typeText("special");
            setup.mockInput.pressEnter();
            await setup.renderOnce();
            expect(ui.getState().query).toBe("special");

            setup.mockInput.pressKey("a");
            await setup.renderOnce();
            setup.mockInput.pressKey("4");
            await flushAsync();
            await setup.renderOnce();

            expect(ui.getState().mode).toBe("browse");
            expect(ui.getState().query).toBe("");
            expect(ui.getState().totalRepos).toBe(0);
        } finally {
            await setup.dispose();
        }
    });

    test("toggles local-only filter with l, updates on delete, clears on Esc, and ignores r", async () => {
        const clock = new ManualClock();
        const setup = await createTestRenderer({
            width: 96,
            height: 14,
            clock,
        });
        const local = new Map<string, string>([
            ["org-0/repo-0", "/tmp/amulets-ui-test/org-0/repo-0"],
            ["org-2/repo-2", "/tmp/amulets-ui-test/org-2/repo-2"],
        ]);
        let syncCalls = 0;

        try {
            const ui = mountUI(setup.renderer, {
                config: {
                    cloneDir: "/tmp/amulets-ui-test",
                    protocol: "https",
                    shallow: false,
                },
                initialSession: {
                    token: "test-token",
                    login: "octocat",
                    source: "env",
                },
                initialRepos: makeRepos(5),
                refreshOnStart: false,
                deps: {
                    fetchStarredRepos: async () => {
                        syncCalls++;
                        return { repos: makeRepos(5), totalCount: 5 };
                    },
                    discoverLocalRepos: () => new Map(local),
                    findLocalRepoPath: (_dir, repo) =>
                        local.get(`${repo.owner}/${repo.name}`) ?? null,
                    deleteLocalRepo: async (_dir, targetPath) => {
                        for (const [slug, p] of local) {
                            if (p === targetPath) local.delete(slug);
                        }
                        return targetPath;
                    },
                    saveConfig: () => {},
                    readGhToken: async () => null,
                    recordHistory: () => [],
                },
            });

            await setup.renderOnce();
            expect(ui.getState().filteredCount).toBe(5);
            expect(ui.getState().localOnly).toBe(false);

            // Pressing r does not trigger manual sync anymore.
            setup.mockInput.pressKey("r");
            await flushAsync();
            await setup.renderOnce();
            expect(syncCalls).toBe(0);

            // Pressing l filters to local-only repos.
            setup.mockInput.pressKey("l");
            await setup.renderOnce();
            expect(ui.getState().localOnly).toBe(true);
            expect(ui.getState().filteredCount).toBe(2);
            const localFrame = setup.captureCharFrame();
            expect(localFrame).toContain("[local]");
            expect(localFrame).toContain("l all");
            expect(localFrame).toContain("org-0/repo-0");
            expect(localFrame).toContain("org-2/repo-2");
            expect(localFrame).not.toContain("org-1/repo-1");

            // Deleting a local repo while local-only is active removes it from the filtered list.
            setup.mockInput.pressEnter();
            await setup.renderOnce();
            setup.mockInput.pressKey("y");
            await flushAsync();
            await setup.renderOnce();
            expect(ui.getState().localOnly).toBe(true);
            expect(ui.getState().filteredCount).toBe(1);

            // Pressing l again restores all repos.
            setup.mockInput.pressKey("l");
            await setup.renderOnce();
            expect(ui.getState().localOnly).toBe(false);
            expect(ui.getState().filteredCount).toBe(5);

            // Esc clears local-only filter before quitting.
            setup.mockInput.pressKey("l");
            await setup.renderOnce();
            expect(ui.getState().localOnly).toBe(true);
            setup.mockInput.pressEscape();
            clock.advance(60);
            await setup.renderOnce();
            expect(ui.getState().localOnly).toBe(false);
            expect(ui.getState().filteredCount).toBe(5);
        } finally {
            await setup.dispose();
        }
    });

    test("supports clipboard copy (y), fast-forward pull (u), sort cycling (s), and archived/private badges", async () => {
        const setup = await createTestRenderer({ width: 120, height: 14 });
        const repos: StarredRepo[] = [
            {
                ...makeRepos(1)[0]!,
                fullName: "org/first",
                owner: "org",
                name: "first",
                stars: 10,
                diskUsageKb: 14_540,
                pushedAt: "2026-01-01T00:00:00Z",
                isArchived: true,
            },
            {
                ...makeRepos(1)[0]!,
                fullName: "org/popular",
                owner: "org",
                name: "popular",
                stars: 9000,
                diskUsageKb: 420,
                pushedAt: "2026-02-01T00:00:00Z",
                isPrivate: true,
            },
            {
                ...makeRepos(1)[0]!,
                fullName: "org/recent",
                owner: "org",
                name: "recent",
                stars: 50,
                diskUsageKb: 1_572_864,
                pushedAt: "2026-09-01T00:00:00Z",
            },
        ];
        const local = new Map<string, string>([
            ["org/first", "/tmp/amulets-ui-test/org/first"],
        ]);
        const copied: string[] = [];
        const pulled: string[] = [];

        try {
            const ui = mountUI(setup.renderer, {
                config: {
                    cloneDir: "/tmp/amulets-ui-test",
                    protocol: "https",
                    shallow: false,
                },
                initialSession: {
                    token: "test-token",
                    login: "octocat",
                    source: "env",
                },
                initialRepos: repos,
                refreshOnStart: false,
                deps: {
                    discoverLocalRepos: () => new Map(local),
                    copyToClipboard: async (text) => {
                        copied.push(text);
                        return true;
                    },
                    pullLocalRepo: async (_dir, targetPath) => {
                        pulled.push(targetPath);
                        return "updated";
                    },
                    saveConfig: () => {},
                    readGhToken: async () => null,
                    recordHistory: () => [],
                },
            });

            await setup.renderOnce();
            // Prompt bar shows remote size and [archived] badge for first repo.
            const firstFrame = setup.captureCharFrame();
            expect(firstFrame).toContain("· 14.2 MB");
            expect(firstFrame).toContain("[archived]");

            // y on cloned repo copies local path.
            setup.mockInput.pressKey("y");
            await flushAsync();
            await setup.renderOnce();
            expect(copied).toEqual(["/tmp/amulets-ui-test/org/first"]);
            expect(setup.captureCharFrame()).toContain("Copied");

            // u on cloned repo pulls updates.
            setup.mockInput.pressKey("u");
            await flushAsync();
            await setup.renderOnce();
            expect(pulled).toEqual(["/tmp/amulets-ui-test/org/first"]);
            expect(setup.captureCharFrame()).toContain("Updated org/first.");

            // Move to uncloned private repo: shows KB size, y copies GitHub URL, u warns to clone first.
            setup.mockInput.pressKey("j");
            await setup.renderOnce();
            const secondFrame = setup.captureCharFrame();
            expect(secondFrame).toContain("· 420 KB");
            expect(secondFrame).toContain("[private]");

            setup.mockInput.pressKey("y");
            await flushAsync();
            await setup.renderOnce();
            expect(copied[1]).toBe("https://github.com/org/popular");

            setup.mockInput.pressKey("u");
            await flushAsync();
            await setup.renderOnce();
            expect(setup.captureCharFrame()).toContain(
                "Clone org/popular first",
            );

            // s cycles sort mode: starred -> stars -> pushed -> starred.
            setup.mockInput.pressKey("s");
            await setup.renderOnce();
            expect(ui.getState().sortMode).toBe("stars");
            expect(setup.captureCharFrame()).toContain("by stars");

            setup.mockInput.pressKey("s");
            await setup.renderOnce();
            expect(ui.getState().sortMode).toBe("pushed");
            expect(setup.captureCharFrame()).toContain("by pushed");

            setup.mockInput.pressKey("s");
            await setup.renderOnce();
            expect(ui.getState().sortMode).toBe("starred");

            // Move to third repo (index 2) to confirm GB formatting.
            setup.mockInput.pressKey("j");
            setup.mockInput.pressKey("j");
            await setup.renderOnce();
            expect(setup.captureCharFrame()).toContain("· 1.5 GB");
        } finally {
            await setup.dispose();
        }
    });

    test("applies initialQuery and initialLocalOnly on first render and keeps narrow prompt actions visible", async () => {
        const setup = await createTestRenderer({ width: 60, height: 10 });
        const repos: StarredRepo[] = [
            {
                ...makeRepos(1)[0]!,
                fullName: "trycompai/comp",
                owner: "trycompai",
                name: "comp",
                description: "compliance",
                isArchived: true,
                isPrivate: true,
            },
            {
                ...makeRepos(1)[0]!,
                fullName: "acme/zig-cli",
                owner: "acme",
                name: "zig-cli",
                description: "zig tool",
            },
        ];
        const local = new Map<string, string>([
            ["trycompai/comp", "/tmp/amulets-ui-test/trycompai/comp"],
        ]);

        try {
            const ui = mountUI(setup.renderer, {
                config: {
                    cloneDir: "/tmp/amulets-ui-test",
                    protocol: "https",
                    shallow: false,
                },
                initialSession: {
                    token: "test-token",
                    login: "octocat",
                    source: "env",
                },
                initialRepos: repos,
                initialQuery: "zig",
                initialLocalOnly: true,
                refreshOnStart: false,
                deps: {
                    discoverLocalRepos: () => new Map(local),
                    detectEditor: () => null,
                    saveConfig: () => {},
                    readGhToken: async () => null,
                    recordHistory: () => [],
                },
            });

            await setup.renderOnce();
            // Neither repo is both local AND matching "zig".
            expect(ui.getState().filteredCount).toBe(0);
            expect(setup.captureCharFrame()).toContain(
                'No local repositories match "zig"',
            );

            // Clearing query leaves local archived+private repo selected at width 60:
            // badges omit gracefully so [↵] delete stays visible without overflow.
            setup.mockInput.pressKey("l");
            await setup.renderOnce();
            expect(ui.getState().filteredCount).toBe(1);
            // Toggle back to unfiltered browse on local repo to inspect width-60 prompt bar.
            const setupNarrow = await createTestRenderer({
                width: 60,
                height: 10,
            });
            try {
                mountUI(setupNarrow.renderer, {
                    config: {
                        cloneDir: "/tmp/amulets-ui-test",
                        protocol: "https",
                        shallow: false,
                    },
                    initialSession: {
                        token: "test-token",
                        login: "octocat",
                        source: "env",
                    },
                    initialRepos: repos,
                    refreshOnStart: false,
                    deps: {
                        discoverLocalRepos: () => new Map(local),
                        detectEditor: () => null,
                        saveConfig: () => {},
                        readGhToken: async () => null,
                        recordHistory: () => [],
                    },
                });
                await setupNarrow.renderOnce();
                const frame = setupNarrow.captureCharFrame();
                expect(frame).toContain("[↵] delete");
                expect(frame).toContain("[o] github");
            } finally {
                await setupNarrow.dispose();
            }
        } finally {
            await setup.dispose();
        }
    });

    test("evicts externally deleted local paths from state.localRepos when open, pull, or delete hits Directory not found", async () => {
        const setup = await createTestRenderer({ width: 100, height: 12 });
        const repos = makeRepos(2);
        const local = new Map<string, string>([
            ["org-0/repo-0", "/tmp/amulets-ui-test/org-0/repo-0"],
            ["org-1/repo-1", "/tmp/amulets-ui-test/org-1/repo-1"],
        ]);

        try {
            const ui = mountUI(setup.renderer, {
                config: {
                    cloneDir: "/tmp/amulets-ui-test",
                    protocol: "https",
                    shallow: false,
                },
                initialSession: {
                    token: "test-token",
                    login: "octocat",
                    source: "env",
                },
                initialRepos: repos,
                initialLocalOnly: true,
                refreshOnStart: false,
                deps: {
                    discoverLocalRepos: () => new Map(local),
                    findLocalRepoPath: () => null,
                    detectEditor: () => ({
                        cmd: "zed",
                        args: [],
                        label: "zed",
                        isTerminal: false,
                    }),
                    openInEditor: async (p) => {
                        throw new Error(`Directory not found: ${p}`);
                    },
                    pullLocalRepo: async (_dir, p) => {
                        throw new Error(`Directory not found: ${p}`);
                    },
                    saveConfig: () => {},
                    readGhToken: async () => null,
                    recordHistory: () => [],
                },
            });

            await setup.renderOnce();
            expect(ui.getState().clonedCount).toBe(2);
            expect(ui.getState().filteredCount).toBe(2);

            // Pressing e on externally deleted repo evicts it and updates local-only list.
            setup.mockInput.pressKey("e");
            await flushAsync();
            await setup.renderOnce();
            expect(ui.getState().clonedCount).toBe(1);
            expect(ui.getState().filteredCount).toBe(1);

            // Pressing u on the remaining externally deleted repo evicts it too.
            setup.mockInput.pressKey("u");
            await flushAsync();
            await setup.renderOnce();
            expect(ui.getState().clonedCount).toBe(0);
            expect(ui.getState().filteredCount).toBe(0);
        } finally {
            await setup.dispose();
        }
    });

    test("warm background sync preserves selected repo, avoids clobbering status, and mutes offline failures", async () => {
        const setup = await createTestRenderer({ width: 100, height: 12 });
        const initial = makeRepos(2);
        const prepended: StarredRepo = {
            ...initial[0]!,
            fullName: "new-org/fresh-star",
            owner: "new-org",
            name: "fresh-star",
        };
        let resolveSync!: (value: {
            repos: StarredRepo[];
            totalCount: number;
        }) => void;
        const syncPromise = new Promise<{
            repos: StarredRepo[];
            totalCount: number;
        }>((resolve) => {
            resolveSync = resolve;
        });

        try {
            const ui = mountUI(setup.renderer, {
                config: {
                    cloneDir: "/tmp/amulets-ui-test",
                    protocol: "https",
                    shallow: false,
                },
                initialSession: {
                    token: "test-token",
                    login: "octocat",
                    source: "env",
                },
                initialRepos: initial,
                refreshOnStart: true,
                deps: {
                    discoverLocalRepos: () => new Map(),
                    fetchStarredRepos: () => syncPromise,
                    copyToClipboard: async () => true,
                    saveStarCache: () => {},
                    saveConfig: () => {},
                    readGhToken: async () => null,
                    recordHistory: () => [],
                },
            });

            await setup.renderOnce();
            // Background sync stays silent in the header.
            expect(setup.captureCharFrame()).not.toContain("syncing");
            // User selects second repo (org-1/repo-1) and copies its URL while sync is in flight.
            setup.mockInput.pressKey("j");
            await setup.renderOnce();
            expect(ui.getState().selectedIdx).toBe(1);
            setup.mockInput.pressKey("y");
            await flushAsync();
            await setup.renderOnce();
            expect(setup.captureCharFrame()).toContain(
                "Copied https://github.com/org-1/repo-1",
            );

            // Warm sync finishes with a new repo prepended at index 0.
            resolveSync({
                repos: [prepended, ...initial],
                totalCount: 3,
            });
            await flushAsync();
            await setup.renderOnce();

            // Cursor stays on org-1/repo-1 (now index 2) and active Copied status is preserved.
            expect(ui.getState().selectedIdx).toBe(2);
            const frame = setup.captureCharFrame();
            expect(frame).toContain("Copied https://github.com/org-1/repo-1");
            expect(frame).not.toContain("Synced 3");
        } finally {
            await setup.dispose();
        }

        // Offline warm sync shows muted fallback notice rather than red Sync failed.
        const setupOffline = await createTestRenderer({
            width: 100,
            height: 12,
        });
        try {
            mountUI(setupOffline.renderer, {
                config: {
                    cloneDir: "/tmp/amulets-ui-test",
                    protocol: "https",
                    shallow: false,
                },
                initialSession: {
                    token: "test-token",
                    login: "octocat",
                    source: "env",
                },
                initialRepos: initial,
                refreshOnStart: true,
                deps: {
                    discoverLocalRepos: () => new Map(),
                    fetchStarredRepos: async () => {
                        throw new Error("Unable to connect");
                    },
                    saveStarCache: () => {},
                    saveConfig: () => {},
                    readGhToken: async () => null,
                    recordHistory: () => [],
                },
            });

            await flushAsync();
            await setupOffline.renderOnce();
            const offlineFrame = setupOffline.captureCharFrame();
            expect(offlineFrame).toContain(
                "Using cached stars (sync unavailable).",
            );
            expect(offlineFrame).not.toContain("Sync failed:");
        } finally {
            await setupOffline.dispose();
        }
    });

    test("ignores overlapping terminal-editor launches and strips ANSI/OSC escapes from repo text", async () => {
        const setup = await createTestRenderer({ width: 120, height: 10 });
        const repos: StarredRepo[] = [
            {
                ...makeRepos(1)[0]!,
                fullName: "org/safe",
                owner: "org",
                name: "safe",
                language: "\x1b[31mRust\x1b[0m",
                description:
                    "Clean\x1b]8;;https://evil.example\x07Link\x1b]8;;\x07\x9b31m\x1bP1+q\x1b\\\fone\u00a0\u00a0two\x07!",
            },
        ];
        const local = new Map<string, string>([
            ["org/safe", "/tmp/amulets-ui-test/org/safe"],
        ]);
        let openCalls = 0;
        let finishOpen!: () => void;

        try {
            mountUI(setup.renderer, {
                config: {
                    cloneDir: "/tmp/amulets-ui-test",
                    protocol: "https",
                    shallow: false,
                },
                initialSession: {
                    token: "test-token",
                    login: "octocat",
                    source: "env",
                },
                initialRepos: repos,
                refreshOnStart: false,
                deps: {
                    discoverLocalRepos: () => new Map(local),
                    detectEditor: () => ({
                        cmd: "nvim",
                        args: [],
                        label: "nvim",
                        isTerminal: true,
                    }),
                    openInEditor: () => {
                        openCalls++;
                        return new Promise<void>((resolve) => {
                            finishOpen = resolve;
                        });
                    },
                    saveConfig: () => {},
                    readGhToken: async () => null,
                    recordHistory: () => [],
                },
            });

            await setup.renderOnce();
            const frame = setup.captureCharFrame();
            expect(frame).toContain("Rust");
            expect(frame).toContain("CleanLink one two!");
            expect(frame).not.toContain("evil.example");
            expect(frame).not.toContain("\x1b");

            // Double-tapping e while a terminal editor handoff is active only launches once.
            setup.mockInput.pressKey("e");
            setup.mockInput.pressKey("e");
            await flushAsync();
            expect(openCalls).toBe(1);

            finishOpen();
            await flushAsync();

            // Once finished, pressing e again launches normally.
            setup.mockInput.pressKey("e");
            await flushAsync();
            expect(openCalls).toBe(2);
            finishOpen();
            await flushAsync();
        } finally {
            await setup.dispose();
        }
    });

    test("sanitizes ANSI/OSC escapes in status banners and clears status when Esc clears filters", async () => {
        const clock = new ManualClock();
        const setup = await createTestRenderer({
            width: 120,
            height: 10,
            clock,
        });
        const repos = makeRepos(2);
        const local = new Map<string, string>([
            ["org-0/repo-0", "/tmp/amulets-ui-test/org-0/repo-0"],
        ]);

        try {
            mountUI(setup.renderer, {
                config: {
                    cloneDir: "/tmp/amulets-ui-test",
                    protocol: "https",
                    shallow: false,
                },
                initialSession: {
                    token: "test-token",
                    login: "octocat",
                    source: "env",
                },
                initialRepos: repos,
                initialLocalOnly: true,
                refreshOnStart: false,
                deps: {
                    discoverLocalRepos: () => new Map(local),
                    pullLocalRepo: async () => {
                        throw new Error(
                            "remote:\x1b[31m boom\x1b]8;;https://evil.example\x07!\x1b]8;;\x07\x07",
                        );
                    },
                    saveConfig: () => {},
                    readGhToken: async () => null,
                    recordHistory: () => [],
                },
            });

            await setup.renderOnce();
            setup.mockInput.pressKey("u");
            await flushAsync();
            await setup.renderOnce();

            const errFrame = setup.captureCharFrame();
            expect(errFrame).toContain(
                "Pull failed (org-0/repo-0): remote: boom!",
            );
            expect(errFrame).not.toContain("evil.example");
            expect(errFrame).not.toContain("\x1b");

            // Pressing Esc clears localOnly AND clears the stale status banner.
            setup.mockInput.pressEscape();
            clock.advance(60);
            await setup.renderOnce();
            const clearedFrame = setup.captureCharFrame();
            expect(clearedFrame).not.toContain("Pull failed");
            expect(clearedFrame).toContain("[o] github");
        } finally {
            await setup.dispose();
        }
    });

    test("clicking or dragging list rows selects the row without starting text selection", async () => {
        const clock = new ManualClock();
        const setup = await createTestRenderer({
            width: 80,
            height: 12,
            clock,
        });
        const repos = makeRepos(5);

        try {
            mountUI(setup.renderer, {
                config: {
                    cloneDir: "/tmp/amulets-ui-test",
                    protocol: "https",
                    shallow: false,
                },
                initialSession: {
                    token: "test-token",
                    login: "octocat",
                    source: "env",
                },
                initialRepos: repos,
                refreshOnStart: false,
                deps: {
                    discoverLocalRepos: () => new Map(),
                    saveConfig: () => {},
                    readGhToken: async () => null,
                    recordHistory: () => [],
                },
            });

            await setup.renderOnce();
            await setup.mockMouse.drag(4, 2, 18, 2);
            await setup.renderOnce();

            expect(setup.renderer.getSelection()).toBeNull();
            expect(setup.captureCharFrame()).toContain("❯   org-1/repo-1");
        } finally {
            await setup.dispose();
        }
    });

    test("ignores stale openAuthMenu gh checks when auth menu is reopened", async () => {
        const clock = new ManualClock();
        const setup = await createTestRenderer({
            width: 80,
            height: 14,
            clock,
        });
        const resolvers: Array<(token: string | null) => void> = [];

        try {
            mountUI(setup.renderer, {
                config: {
                    cloneDir: "/tmp/amulets-ui-test",
                    protocol: "https",
                    shallow: false,
                },
                initialSession: null,
                initialRepos: [],
                refreshOnStart: false,
                deps: {
                    discoverLocalRepos: () => new Map(),
                    saveConfig: () => {},
                    readGhToken: () =>
                        new Promise<string | null>((resolve) => {
                            resolvers.push(resolve);
                        }),
                    recordHistory: () => [],
                },
            });

            await setup.renderOnce();
            // Open auth menu #1, close it, then reopen auth menu #2 while #1 is still pending.
            setup.mockInput.pressKey("a");
            await setup.renderOnce();
            setup.mockInput.pressEscape();
            clock.advance(60);
            await setup.renderOnce();
            setup.mockInput.pressKey("a");
            await setup.renderOnce();
            expect(resolvers.length).toBe(2);

            // Stale #1 resolves with null; menu #2 must keep showing "checking gh…".
            resolvers[0]?.(null);
            await flushAsync();
            await setup.renderOnce();
            expect(setup.captureCharFrame()).toContain("checking gh…");

            // Active #2 resolves with a token; menu #2 updates cleanly.
            resolvers[1]?.("gho_valid_token");
            await flushAsync();
            await setup.renderOnce();
            expect(setup.captureCharFrame()).toContain("gh detected");
        } finally {
            await setup.dispose();
        }
    });

    test("rolls back orphaned keychain token if PAT save finishes after cancel while signed out", async () => {
        const clock = new ManualClock();
        const setup = await createTestRenderer({
            width: 80,
            height: 14,
            clock,
        });
        let finishSave!: () => void;
        let keychainToken: string | null = null;
        let deleteCalls = 0;

        try {
            mountUI(setup.renderer, {
                config: {
                    cloneDir: "/tmp/amulets-ui-test",
                    protocol: "https",
                    shallow: false,
                },
                initialSession: null,
                initialRepos: [],
                refreshOnStart: false,
                deps: {
                    discoverLocalRepos: () => new Map(),
                    saveConfig: () => {},
                    readGhToken: async () => null,
                    authenticateAndSaveToken: async (rawToken) => {
                        await new Promise<void>((resolve) => {
                            finishSave = resolve;
                        });
                        keychainToken = rawToken.trim();
                        return {
                            token: rawToken.trim(),
                            login: "octocat",
                            source: "keychain",
                        };
                    },
                    deleteKeychainToken: async () => {
                        deleteCalls += 1;
                        keychainToken = null;
                        return true;
                    },
                    recordHistory: () => [],
                },
            });

            await setup.renderOnce();
            setup.mockInput.pressKey("a");
            await setup.renderOnce();
            setup.mockInput.pressKey("t");
            await setup.renderOnce();
            await setup.mockInput.typeText("ghp_cancelled_mid_save");
            setup.mockInput.pressEnter();
            await flushAsync();

            // Cancel pending auth via auth menu Esc while keychain write is in flight.
            setup.mockInput.pressKey("a");
            await setup.renderOnce();
            setup.mockInput.pressEscape();
            clock.advance(60);
            await setup.renderOnce();

            finishSave();
            await flushAsync();
            await setup.renderOnce();

            expect(deleteCalls).toBe(1);
            expect(keychainToken).toBeNull();
            expect(setup.captureCharFrame()).not.toContain("@octocat");
        } finally {
            await setup.dispose();
        }
    });

    test("signOut aborts in-flight pull and blocks stale progress or status updates", async () => {
        const clock = new ManualClock();
        const setup = await createTestRenderer({
            width: 100,
            height: 12,
            clock,
        });
        const repos = makeRepos(2);
        const local = new Map<string, string>([
            ["org-0/repo-0", "/tmp/amulets-ui-test/org-0/repo-0"],
        ]);
        let pullSignal: AbortSignal | undefined;
        let emitProgress: ((line: string) => void) | undefined;
        let resolvePull!: (res: "updated" | "up-to-date") => void;

        try {
            mountUI(setup.renderer, {
                config: {
                    cloneDir: "/tmp/amulets-ui-test",
                    protocol: "https",
                    shallow: false,
                },
                initialSession: {
                    token: "tok-alice",
                    login: "alice",
                    source: "keychain",
                },
                initialRepos: repos,
                refreshOnStart: false,
                deps: {
                    discoverLocalRepos: () => new Map(local),
                    saveConfig: () => {},
                    readGhToken: async () => null,
                    deleteKeychainToken: async () => true,
                    pullLocalRepo: async (
                        _dir,
                        _target,
                        onProgress,
                        _token,
                        signal,
                    ) => {
                        pullSignal = signal;
                        emitProgress = onProgress;
                        return new Promise<"updated" | "up-to-date">(
                            (resolve) => {
                                resolvePull = resolve;
                            },
                        );
                    },
                    recordHistory: () => [],
                },
            });

            await setup.renderOnce();
            setup.mockInput.pressKey("u");
            await flushAsync();
            expect(pullSignal?.aborted).toBe(false);

            // Sign out while pull is running.
            setup.mockInput.pressKey("a");
            await setup.renderOnce();
            setup.mockInput.pressKey("x");
            await flushAsync();
            await setup.renderOnce();

            expect(pullSignal?.aborted).toBe(true);
            emitProgress?.("Receiving objects: 50%");
            resolvePull("updated");
            await flushAsync();
            await setup.renderOnce();

            const frame = setup.captureCharFrame();
            expect(frame).toContain("Signed out");
            expect(frame).not.toContain("Updated org-0/repo-0");
            expect(frame).not.toContain("Receiving objects");
        } finally {
            await setup.dispose();
        }
    });

    test("background sync dismisses confirm-delete if the repo is no longer starred", async () => {
        const clock = new ManualClock();
        const setup = await createTestRenderer({
            width: 100,
            height: 12,
            clock,
        });
        const repos = makeRepos(2);
        const local = new Map<string, string>([
            ["org-0/repo-0", "/tmp/amulets-ui-test/org-0/repo-0"],
        ]);
        let finishSync!: (res: {
            repos: StarredRepo[];
            totalCount: number;
        }) => void;

        try {
            const ui = mountUI(setup.renderer, {
                config: {
                    cloneDir: "/tmp/amulets-ui-test",
                    protocol: "https",
                    shallow: false,
                },
                initialSession: {
                    token: "tok-alice",
                    login: "alice",
                    source: "env",
                },
                initialRepos: repos,
                refreshOnStart: true,
                deps: {
                    discoverLocalRepos: () => new Map(local),
                    fetchStarredRepos: () =>
                        new Promise((resolve) => {
                            finishSync = resolve;
                        }),
                    saveStarCache: () => {},
                    saveConfig: () => {},
                    readGhToken: async () => null,
                    recordHistory: () => [],
                },
            });

            await setup.renderOnce();
            // Enter confirm-delete for org-0/repo-0 while startup warm sync is in flight.
            setup.mockInput.pressEnter();
            await flushAsync();
            await setup.renderOnce();
            expect(ui.getState().mode).toBe("confirm-delete");

            // Sync finishes with org-0/repo-0 unstarred.
            finishSync({ repos: [repos[1]!], totalCount: 1 });
            await flushAsync();
            await setup.renderOnce();

            expect(ui.getState().mode).toBe("browse");
            expect(setup.captureCharFrame()).not.toContain("Delete org-0");
        } finally {
            await setup.dispose();
        }
    });

    test("attaches OSC 8 links to Device Flow URL and prompt bar GitHub action", () => {
        const theme = buildThemePalette(undefined, {});
        const repos = makeRepos(1);
        const state = createUIState(
            {
                cloneDir: "/tmp/amulets-ui-test",
                protocol: "https",
                shallow: false,
            },
            { token: "t", login: "octocat", source: "env" },
            repos,
            new Map(),
        );

        const unclonedPrompt = formatPromptBar(state, 100, "zed", theme);
        const unclonedGithubChunk =
            typeof unclonedPrompt.status === "string"
                ? undefined
                : unclonedPrompt.status.chunks.find((c) =>
                      c.text.includes("[o] github"),
                  );
        expect(unclonedGithubChunk?.link?.url).toBe(
            "https://github.com/org-0/repo-0",
        );

        state.localRepos.set(
            "org-0/repo-0",
            "/tmp/amulets-ui-test/org-0/repo-0",
        );
        const localPrompt = formatPromptBar(state, 100, "zed", theme);
        const localGithubChunk =
            typeof localPrompt.status === "string"
                ? undefined
                : localPrompt.status.chunks.find((c) =>
                      c.text.includes("[o] github"),
                  );
        expect(localGithubChunk?.link?.url).toBe(
            "https://github.com/org-0/repo-0",
        );

        state.mode = {
            kind: "auth-device",
            device: {
                deviceCode: "dev-code",
                userCode: "ABCD-1234",
                verificationUri: "https://github.com/login/device",
                expiresIn: 900,
                interval: 5,
            },
        };
        const lines = formatStaticView(state, theme) ?? [];
        const uriChunk = lines
            .flatMap((line) => (typeof line === "string" ? [] : line.chunks))
            .find((c) => c.text === "https://github.com/login/device");
        expect(uriChunk?.link?.url).toBe("https://github.com/login/device");
    });

    test("default clipboard wiring routes remote sessions through OpenTUI OSC 52 and disposes cleanly", async () => {
        const setup = await createTestRenderer({ width: 100, height: 12 });
        const oscCalls: string[] = [];
        if (setup.renderer.capabilities) {
            setup.renderer.capabilities.remote = true;
            setup.renderer.capabilities.osc52_support = "supported";
        }
        setup.renderer.copyToClipboardOSC52 = (text: string) => {
            oscCalls.push(text);
            return true;
        };

        try {
            mountUI(setup.renderer, {
                config: {
                    cloneDir: "/tmp/amulets-ui-test",
                    protocol: "https",
                    shallow: false,
                },
                initialSession: {
                    token: "test-token",
                    login: "octocat",
                    source: "env",
                },
                initialRepos: makeRepos(1),
                refreshOnStart: false,
                deps: {
                    discoverLocalRepos: () => new Map(),
                    saveConfig: () => {},
                    readGhToken: async () => null,
                    recordHistory: () => [],
                },
            });

            await setup.renderOnce();
            setup.mockInput.pressKey("y");
            await flushAsync();
            await setup.renderOnce();

            expect(oscCalls).toEqual(["https://github.com/org-0/repo-0"]);
            expect(setup.captureCharFrame()).toContain(
                "Copied https://github.com/org-0/repo-0",
            );
        } finally {
            await setup.dispose();
        }
    });
});
