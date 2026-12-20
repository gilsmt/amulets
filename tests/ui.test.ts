import { describe, expect, test } from "bun:test";
import { createTestRenderer } from "@opentui/core/testing";
import { mountAmuletsUI } from "../src/ui.ts";
import type { StarredRepo } from "../src/types.ts";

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
    test("windows 3,000 repos, navigates, filters, clones, and confirms delete", async () => {
        const setup = await createTestRenderer({ width: 90, height: 14 });
        const cloned = new Set<string>(["org-0/repo-0"]);
        const clonedCalls: string[] = [];
        const deletedCalls: string[] = [];
        const openedCalls: string[] = [];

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
                    scanClonedRepos: () => new Set(cloned),
                    cloneRepo: async (repo) => {
                        clonedCalls.push(repo.fullName);
                        cloned.add(repo.fullName);
                        return `/tmp/amulets-ui-test/${repo.fullName}`;
                    },
                    deleteClonedRepo: async (_dir, repo) => {
                        deletedCalls.push(`${repo.owner}/${repo.name}`);
                        cloned.delete(`${repo.owner}/${repo.name}`);
                        return `/tmp/amulets-ui-test/${repo.owner}/${repo.name}`;
                    },
                    saveConfig: () => {},
                    isGhAvailable: async () => false,
                    detectEditor: () => ({
                        cmd: "code",
                        args: [],
                        label: "code",
                        isTerminal: false,
                    }),
                    openInEditor: async (targetPath, editor) => {
                        openedCalls.push(`${editor.label}:${targetPath}`);
                    },
                },
            });

            await setup.renderOnce();
            const frame = setup.captureCharFrame();
            expect(frame).toContain("amulets");
            expect(frame).toContain("@octocat");
            expect(frame).toContain("3000");
            expect(frame).toContain("org-0/repo-0");
            expect(frame).toContain("[e] open in code");

            // Pressing 'e' on already-cloned repo opens it in the primary editor
            setup.mockInput.pressKey("e");
            await Bun.sleep(10);
            await setup.renderOnce();
            expect(openedCalls).toEqual([
                "code:/tmp/amulets-ui-test/org-0/repo-0",
            ]);

            // Pressing Enter on already-cloned repo opens delete confirmation
            setup.mockInput.pressEnter();
            await setup.renderOnce();
            expect(ui.getState().mode).toBe("confirm-delete");
            expect(setup.captureCharFrame()).toContain("delete");

            // Cancel with 'n'
            setup.mockInput.pressKey("n");
            await setup.renderOnce();
            expect(ui.getState().mode).toBe("browse");
            expect(deletedCalls).toEqual([]);

            // Move down to uncloned repo-1 and clone with Space
            setup.mockInput.pressKey("j");
            await setup.renderOnce();
            expect(ui.getState().selectedIdx).toBe(1);
            setup.mockInput.pressKey(" ");
            await Bun.sleep(20);
            await setup.renderOnce();
            expect(clonedCalls).toEqual(["org-1/repo-1"]);
            expect(ui.getState().clonedCount).toBe(2);

            // Now confirm deletion on repo-1
            setup.mockInput.pressEnter();
            await setup.renderOnce();
            expect(ui.getState().mode).toBe("confirm-delete");
            setup.mockInput.pressKey("y");
            await Bun.sleep(20);
            await setup.renderOnce();
            expect(deletedCalls).toEqual(["org-1/repo-1"]);
            expect(ui.getState().clonedCount).toBe(1);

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

            // Ctrl+C exits filter mode cleanly instead of being swallowed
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
                    scanClonedRepos: () => new Set(),
                    saveConfig: () => {},
                    isGhAvailable: async () => false,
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
        const cloned = new Set<string>(["org-0/repo-0"]);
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
                    scanClonedRepos: () => new Set(cloned),
                    cloneRepo: async () => {
                        cloneCount++;
                        return "/tmp/amulets-ui-test/org-0/repo-0";
                    },
                    deleteClonedRepo: () =>
                        new Promise<string>((resolve) => {
                            resolveDelete = (path) => {
                                cloned.delete("org-0/repo-0");
                                resolve(path);
                            };
                        }),
                    saveConfig: () => {},
                    isGhAvailable: async () => false,
                },
            });

            await setup.renderOnce();
            // Confirm delete on org-0/repo-0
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

            // Now complete deletion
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
});
