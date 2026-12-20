import { describe, expect, test } from "bun:test";
import { createTestRenderer } from "@opentui/core/testing";
import type { StarredRepo } from "../src/types.ts";
import { mountAmuletsUI } from "../src/ui/index.ts";

function makeRepos(count: number): StarredRepo[] {
    return Array.from({ length: count }, (_, i) => ({
        fullName: `org-${i % 10}/repo-${i}`,
        owner: `org-${i % 10}`,
        name: `repo-${i}`,
        description:
            i === 2 ? "special target repo" : `Sample repository #${i}`,
        language: i % 2 === 0 ? "TypeScript" : "Zig",
        stars: 1000 + i,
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
            const ui = mountAmuletsUI(setup.renderer, {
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
                    scanLocalRepos: () => new Map(local),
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

            // Pressing 'e' opens the actual detected flat path in primary editor
            setup.mockInput.pressKey("e");
            await Bun.sleep(10);
            await setup.renderOnce();
            expect(editorCalls).toEqual(["code:/tmp/amulets-ui-test/repo-0"]);

            // Pressing 'o' opens the repo on GitHub in primary browser
            setup.mockInput.pressKey("o");
            await Bun.sleep(10);
            await setup.renderOnce();
            expect(browserCalls).toEqual(["https://github.com/org-0/repo-0"]);

            // Pressing Enter on already-local repo opens delete confirmation for its exact path
            setup.mockInput.pressEnter();
            await setup.renderOnce();
            expect(ui.getState().mode).toBe("confirm-delete");
            expect(setup.captureCharFrame()).toContain("delete");

            // Cancel with 'n'
            setup.mockInput.pressKey("n");
            await setup.renderOnce();
            expect(ui.getState().mode).toBe("browse");
            expect(deletedCalls).toEqual([]);

            // Move down to uncloned repo-1: 'o' works before cloning too
            setup.mockInput.pressKey("j");
            await setup.renderOnce();
            expect(ui.getState().selectedIdx).toBe(1);
            setup.mockInput.pressKey("o");
            await Bun.sleep(10);
            expect(browserCalls).toEqual([
                "https://github.com/org-0/repo-0",
                "https://github.com/org-1/repo-1",
            ]);

            // Clone repo-1 with Space
            setup.mockInput.pressKey(" ");
            await Bun.sleep(20);
            await setup.renderOnce();
            expect(clonedCalls).toEqual(["org-1/repo-1"]);
            expect(ui.getState().clonedCount).toBe(2);

            // Confirm deletion on repo-1
            setup.mockInput.pressEnter();
            await setup.renderOnce();
            expect(ui.getState().mode).toBe("confirm-delete");
            setup.mockInput.pressKey("y");
            await Bun.sleep(20);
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

            // Filter with '/'
            setup.mockInput.pressKey("/");
            await setup.renderOnce();
            expect(ui.getState().mode).toBe("filter");
            await setup.mockInput.typeText("special target");
            await setup.renderOnce();
            expect(ui.getState().filteredCount).toBe(1);
            expect(setup.captureCharFrame()).toContain("org-2/repo-2");

            // Keep filter with Enter
            setup.mockInput.pressEnter();
            await setup.renderOnce();
            expect(ui.getState().mode).toBe("browse");
            expect(ui.getState().filteredCount).toBe(1);

            // Ctrl+C exits filter mode cleanly
            setup.mockInput.pressKey("/");
            await setup.renderOnce();
            expect(ui.getState().mode).toBe("filter");
            setup.mockInput.pressCtrlC();
            await setup.renderOnce();
            expect(ui.getState().mode).toBe("browse");
        } finally {
            await setup.dispose();
        }
    });

    test("avoids duplicate clone if repo appeared on disk externally", async () => {
        const setup = await createTestRenderer({ width: 90, height: 14 });
        let cloneCount = 0;

        try {
            const ui = mountAmuletsUI(setup.renderer, {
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
                    scanLocalRepos: () => new Map(),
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
            await Bun.sleep(10);
            await setup.renderOnce();

            expect(cloneCount).toBe(0);
            expect(ui.getState().clonedCount).toBe(1);
            expect(setup.captureCharFrame()).toContain("Already local");
        } finally {
            await setup.dispose();
        }
    });

    test("masks PAT entry and accepts pasted tokens", async () => {
        const setup = await createTestRenderer({ width: 80, height: 12 });
        try {
            const ui = mountAmuletsUI(setup.renderer, {
                config: {
                    cloneDir: "/tmp/amulets-ui-test",
                    protocol: "https",
                    shallow: false,
                },
                initialSession: null,
                initialRepos: [],
                refreshOnStart: false,
                deps: {
                    scanLocalRepos: () => new Map(),
                    saveConfig: () => {},
                    readGhToken: async () => null,
                    recordHistory: () => [],
                },
            });

            await setup.renderOnce();
            setup.mockInput.pressKey("a");
            await Bun.sleep(10);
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
            await Bun.sleep(100);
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
            const ui = mountAmuletsUI(setup.renderer, {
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
                    scanLocalRepos: () => new Map(local),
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

            // Complete deletion
            resolveDelete("/tmp/amulets-ui-test/org-0/repo-0");
            await Bun.sleep(20);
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
            const ui = mountAmuletsUI(setup.renderer, {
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
                    scanLocalRepos: () => new Map(),
                    saveConfig: () => {},
                    readGhToken: async () => null,
                    recordHistory: () => [],
                },
            });

            await setup.renderOnce();
            expect(ui.getState().scrollOffset).toBe(0);
            expect(ui.getState().selectedIdx).toBe(0);

            // Scroll down moves viewport and selection immediately
            await setup.mockMouse.scroll(10, 3, "down");
            await setup.renderOnce();
            expect(ui.getState().scrollOffset).toBeGreaterThan(0);
            expect(ui.getState().selectedIdx).toBe(ui.getState().scrollOffset);

            // Subsequent scroll down advances further
            const afterFirst = ui.getState().scrollOffset;
            await setup.mockMouse.scroll(10, 3, "down");
            await setup.renderOnce();
            expect(ui.getState().scrollOffset).toBeGreaterThan(afterFirst);

            // Scroll up reverses cleanly
            const beforeUp = ui.getState().scrollOffset;
            await setup.mockMouse.scroll(10, 3, "up");
            await setup.renderOnce();
            expect(ui.getState().scrollOffset).toBeLessThan(beforeUp);

            // Clicking a visible row selects that exact repo
            const baseOffset = ui.getState().scrollOffset;
            // Header is row y=0, listBox starts at y=1, so y=4 is visible row index 3
            await setup.mockMouse.click(10, 4);
            await setup.renderOnce();
            expect(ui.getState().selectedIdx).toBe(baseOffset + 3);
        } finally {
            await setup.dispose();
        }
    });
});
