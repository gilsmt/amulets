import { describe, expect, test } from "bun:test";
import { CliRenderEvents } from "@opentui/core";
import {
    createTestRenderer,
    ManualClock,
    type TestRendererSetup,
} from "@opentui/core/testing";
import type { AuthSession } from "../src/auth.ts";
import type { SortMode } from "../src/filter.ts";
import { DirectoryNotFoundError } from "../src/fs.ts";
import type { StarredRepo } from "../src/github.ts";
import type { UIDeps } from "../src/ui/actions.ts";
import { createClipboardWriter } from "../src/ui/clipboard.ts";
import {
    formatPromptBar,
    formatRow,
    formatStaticView,
} from "../src/ui/format.ts";
import { mountUI } from "../src/ui/index.ts";
import { createUIState } from "../src/ui/state.ts";
import { buildThemePalette } from "../src/ui/theme.ts";

const flushAsync = () => new Promise<void>((resolve) => setImmediate(resolve));

const DEFAULT_SESSION: AuthSession = {
    token: "test-token",
    login: "octocat",
    source: "env",
};

const DEFAULT_CLONE_DIR = "/tmp/amulets-ui-test";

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

interface TestUIOptions {
    width?: number;
    height?: number;
    clock?: ManualClock;
    exitOnCtrlC?: boolean;
    session?: AuthSession | null;
    repos?: StarredRepo[];
    local?: Map<string, string>;
    initialQuery?: string;
    initialLocalOnly?: boolean;
    initialSortMode?: SortMode;
    refreshOnStart?: boolean;
    statusTimeoutMs?: number;
    onExit?: () => void;
    deps?: Partial<UIDeps>;
    beforeMount?: (setup: TestRendererSetup) => void;
}

interface MountedTestUI {
    setup: TestRendererSetup;
    ui: ReturnType<typeof mountUI>;
    local: Map<string, string>;
    clock?: ManualClock;
}

async function withUI(
    opts: TestUIOptions,
    run: (ctx: MountedTestUI) => Promise<void>,
): Promise<void> {
    const setup = await createTestRenderer({
        width: opts.width ?? 96,
        height: opts.height ?? 14,
        clock: opts.clock,
        exitOnCtrlC: opts.exitOnCtrlC,
    });
    const local = opts.local ?? new Map<string, string>();
    try {
        opts.beforeMount?.(setup);
        const ui = mountUI(setup.renderer, {
            config: {
                cloneDir: DEFAULT_CLONE_DIR,
                protocol: "https",
                shallow: false,
            },
            initialSession:
                opts.session === undefined ? DEFAULT_SESSION : opts.session,
            initialRepos: opts.repos ?? makeRepos(2),
            initialQuery: opts.initialQuery,
            initialLocalOnly: opts.initialLocalOnly,
            initialSortMode: opts.initialSortMode,
            refreshOnStart: opts.refreshOnStart ?? false,
            statusTimeoutMs: opts.statusTimeoutMs,
            onExit: opts.onExit,
            deps: {
                discoverLocalRepos: () => new Map(local),
                findLocalRepoPath: (_dir, repo) =>
                    local.get(`${repo.owner}/${repo.name}`) ?? null,
                saveConfig: () => {},
                readGhToken: async () => null,
                saveHistoryEntry: () => {},
                ...opts.deps,
            },
        });
        await setup.renderOnce();
        await run({ setup, ui, local, clock: opts.clock });
    } finally {
        await setup.dispose();
    }
}

function styledTextString(value: ReturnType<typeof formatPromptBar>["status"]) {
    if (typeof value === "string") return value;
    let out = "";
    for (const chunk of value.chunks) out += chunk.text;
    return out;
}

describe("UI formatting", () => {
    const theme = buildThemePalette(undefined, {});

    test("truncates long browse-mode filter prefix and drops badges at narrow width without clipping actions", () => {
        const repo: StarredRepo = {
            ...makeRepos(1)[0]!,
            fullName: "trycompai/comp",
            owner: "trycompai",
            name: "comp",
            isArchived: true,
            isPrivate: true,
        };
        const state = createUIState(
            { cloneDir: DEFAULT_CLONE_DIR, protocol: "https", shallow: false },
            DEFAULT_SESSION,
            [repo],
            new Map(),
        );
        state.query =
            "special-filter-query-that-is-way-too-long-for-an-80-column-terminal-bar";

        const longPrefixBar = formatPromptBar(state, 80, "editor", theme);
        expect(styledTextString(longPrefixBar.prefix)).toContain("…");
        expect(styledTextString(longPrefixBar.status)).toContain("[o] github");

        state.query = "";
        state.localRepos.set(
            "trycompai/comp",
            `${DEFAULT_CLONE_DIR}/trycompai/comp`,
        );
        const narrowBar = formatPromptBar(state, 60, "editor", theme);
        const narrowStatus = styledTextString(narrowBar.status);
        expect(narrowStatus).toContain("[o] github");
        expect(narrowStatus).toContain("[↵] delete");
        expect(Bun.stringWidth(narrowStatus)).toBeLessThanOrEqual(60);
    });

    test("hides browse-mode repo actions in auth and auth-device modes", () => {
        const repos = makeRepos(1);
        const state = createUIState(
            { cloneDir: DEFAULT_CLONE_DIR, protocol: "https", shallow: false },
            DEFAULT_SESSION,
            repos,
            new Map([["org-0/repo-0", `${DEFAULT_CLONE_DIR}/repo-0`]]),
        );

        state.mode = {
            kind: "auth",
            ghToken: null,
            hasClientId: true,
            checkingGh: false,
        };
        expect(formatPromptBar(state, 96, "code", theme)).toEqual({
            showInput: false,
            prefix: "",
            status: "",
            placeholder: "",
        });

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
        expect(formatPromptBar(state, 96, "code", theme)).toEqual({
            showInput: false,
            prefix: "",
            status: "",
            placeholder: "",
        });
    });

    test("attaches OSC 8 links to Device Flow URL and prompt bar GitHub action", () => {
        const repos = makeRepos(1);
        const state = createUIState(
            { cloneDir: DEFAULT_CLONE_DIR, protocol: "https", shallow: false },
            DEFAULT_SESSION,
            repos,
            new Map(),
        );

        const unclonedPrompt = formatPromptBar(state, 100, "zed", theme);
        const unclonedGithub =
            typeof unclonedPrompt.status === "string"
                ? undefined
                : unclonedPrompt.status.chunks.find((c) =>
                      c.text.includes("[o] github"),
                  );
        expect(unclonedGithub?.link?.url).toBe(
            "https://github.com/org-0/repo-0",
        );

        state.localRepos.set(
            "org-0/repo-0",
            `${DEFAULT_CLONE_DIR}/org-0/repo-0`,
        );
        const localPrompt = formatPromptBar(state, 100, "zed", theme);
        const localGithub =
            typeof localPrompt.status === "string"
                ? undefined
                : localPrompt.status.chunks.find((c) =>
                      c.text.includes("[o] github"),
                  );
        expect(localGithub?.link?.url).toBe("https://github.com/org-0/repo-0");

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

    test("does not split combining marks or keycap emoji at the ASCII truncation boundary", () => {
        const baseRepo = makeRepos(1)[0]!;
        const prefix = "01234567890123456789012";

        const combiningRow = styledTextString(
            formatRow(
                { ...baseRepo, description: `${prefix}c\u0301rest` },
                {
                    isSelected: false,
                    isCloned: false,
                    isBusy: false,
                    width: 60,
                    theme,
                },
            ),
        );
        expect(combiningRow).toContain(`${prefix}c\u0301…`);

        const keycapRow = styledTextString(
            formatRow(
                { ...baseRepo, description: `${prefix}1\uFE0F\u20E3rest` },
                {
                    isSelected: false,
                    isCloned: false,
                    isBusy: false,
                    width: 60,
                    theme,
                },
            ),
        );
        expect(keycapRow).toContain(`${prefix}…`);
        expect(keycapRow).not.toContain(`${prefix}1…`);
    });
});

describe("amulets TUI", () => {
    test("windows 3,000 repos, navigates, filters, opens editor/browser, clones, confirms delete, and ignores unbound Ctrl shortcuts", async () => {
        const local = new Map<string, string>([
            ["org-0/repo-0", `${DEFAULT_CLONE_DIR}/repo-0`],
        ]);
        const clonedCalls: string[] = [];
        const deletedCalls: string[] = [];
        const editorCalls: string[] = [];
        const browserCalls: string[] = [];
        const historyCalls: string[] = [];
        let exited = false;
        let savedConfigs = 0;

        await withUI(
            {
                repos: makeRepos(3000),
                local,
                onExit: () => {
                    exited = true;
                },
                deps: {
                    cloneRepo: async (repo) => {
                        const dest = `${DEFAULT_CLONE_DIR}/${repo.fullName}`;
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
                    saveConfig: () => {
                        savedConfigs++;
                    },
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
                    saveHistoryEntry: (entry) => {
                        historyCalls.push(`${entry.action}:${entry.repo}`);
                    },
                },
            },
            async ({ setup, ui }) => {
                const frame = setup.captureCharFrame();
                expect(frame).toContain("amulets");
                expect(frame).toContain("@octocat");
                expect(frame).toContain("3000");
                expect(frame).toContain("org-0/repo-0");
                expect(frame).toContain("[e] code");
                expect(frame).toContain("[o] github");

                // Unbound Ctrl shortcuts are ignored in browse mode.
                setup.mockInput.pressKey("q", { ctrl: true });
                setup.mockInput.pressKey("p", { ctrl: true });
                setup.mockInput.pressKey("a", { ctrl: true });
                setup.mockInput.pressKey("j", { ctrl: true });
                await setup.renderOnce();
                expect(exited).toBe(false);
                expect(savedConfigs).toBe(0);
                expect(ui.getState().selectedIdx).toBe(0);

                // Page and top/bottom navigation clear active status banners.
                for (const nav of [
                    () => setup.mockInput.pressKey("d", { ctrl: true }),
                    () => setup.mockInput.pressKey("u", { ctrl: true }),
                    () => setup.mockInput.pressKey("G"),
                    () => setup.mockInput.pressKey("g"),
                ]) {
                    setup.mockInput.pressKey("p");
                    await setup.renderOnce();
                    expect(setup.captureCharFrame()).toContain(
                        "Clone protocol switched",
                    );
                    nav();
                    await setup.renderOnce();
                    expect(setup.captureCharFrame()).not.toContain(
                        "Clone protocol switched",
                    );
                }
                expect(ui.getState().selectedIdx).toBe(0);

                setup.mockInput.pressKey("e");
                await flushAsync();
                await setup.renderOnce();
                expect(editorCalls).toEqual([
                    `code:${DEFAULT_CLONE_DIR}/repo-0`,
                ]);

                setup.mockInput.pressKey("o");
                await flushAsync();
                await setup.renderOnce();
                expect(browserCalls).toEqual([
                    "https://github.com/org-0/repo-0",
                ]);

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
                expect(deletedCalls).toEqual([
                    `${DEFAULT_CLONE_DIR}/org-1/repo-1`,
                ]);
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
            },
        );
    });

    test("discovers externally cloned repos before cloning or opening in editor", async () => {
        let cloneCount = 0;
        await withUI(
            {
                width: 90,
                repos: makeRepos(1),
                deps: {
                    findLocalRepoPath: () => `${DEFAULT_CLONE_DIR}/repo-0`,
                    cloneRepo: async () => {
                        cloneCount++;
                        return `${DEFAULT_CLONE_DIR}/org-0/repo-0`;
                    },
                },
            },
            async ({ setup, ui }) => {
                expect(ui.getState().clonedCount).toBe(0);
                setup.mockInput.pressEnter();
                await flushAsync();
                await setup.renderOnce();
                expect(cloneCount).toBe(0);
                expect(ui.getState().clonedCount).toBe(1);
                expect(setup.captureCharFrame()).toContain("Already local");
            },
        );

        const editorCalls: string[] = [];
        await withUI(
            {
                width: 90,
                repos: makeRepos(1),
                deps: {
                    findLocalRepoPath: () => `${DEFAULT_CLONE_DIR}/repo-0`,
                    detectEditor: () => ({
                        cmd: "code",
                        args: [],
                        label: "code",
                        isTerminal: false,
                    }),
                    openInEditor: async (targetPath, editor) => {
                        editorCalls.push(`${editor.label}:${targetPath}`);
                    },
                },
            },
            async ({ setup, ui }) => {
                expect(ui.getState().clonedCount).toBe(0);
                setup.mockInput.pressKey("e");
                await flushAsync();
                await setup.renderOnce();
                expect(editorCalls).toEqual([
                    `code:${DEFAULT_CLONE_DIR}/repo-0`,
                ]);
                expect(ui.getState().clonedCount).toBe(1);
                expect(setup.captureCharFrame()).toContain(
                    "Opened org-0/repo-0",
                );
            },
        );
    });

    test("discovers externally cloned repos before pulling", async () => {
        const pullCalls: string[] = [];
        await withUI(
            {
                width: 90,
                repos: makeRepos(1),
                deps: {
                    findLocalRepoPath: () => `${DEFAULT_CLONE_DIR}/repo-0`,
                    pullLocalRepo: async (_dir, targetPath) => {
                        pullCalls.push(targetPath);
                        return "updated";
                    },
                },
            },
            async ({ setup, ui }) => {
                expect(ui.getState().clonedCount).toBe(0);
                setup.mockInput.pressKey("u");
                await flushAsync();
                await setup.renderOnce();
                expect(pullCalls).toEqual([`${DEFAULT_CLONE_DIR}/repo-0`]);
                expect(ui.getState().clonedCount).toBe(1);
                expect(setup.captureCharFrame()).toContain(
                    "Updated org-0/repo-0.",
                );
            },
        );
    });

    test("discovers externally cloned repos before copying", async () => {
        const copied: string[] = [];
        const scanFlags: Array<boolean | undefined> = [];
        await withUI(
            {
                width: 90,
                repos: makeRepos(1),
                deps: {
                    findLocalRepoPath: (_dir, _repo, scan) => {
                        scanFlags.push(scan);
                        return `${DEFAULT_CLONE_DIR}/repo-0`;
                    },
                    copyToClipboard: async (text) => {
                        copied.push(text);
                        return true;
                    },
                },
            },
            async ({ setup, ui }) => {
                expect(ui.getState().clonedCount).toBe(0);
                setup.mockInput.pressKey("y");
                await flushAsync();
                await setup.renderOnce();
                expect(scanFlags).toEqual([false]);
                expect(copied).toEqual([`${DEFAULT_CLONE_DIR}/repo-0`]);
                expect(ui.getState().clonedCount).toBe(1);
                expect(setup.captureCharFrame()).toContain(
                    `Copied ${DEFAULT_CLONE_DIR}/repo-0`,
                );
            },
        );
    });

    test("masks PAT entry and accepts bracketed paste", async () => {
        const clock = new ManualClock();
        await withUI(
            { width: 80, height: 12, clock, session: null, repos: [] },
            async ({ setup, ui }) => {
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
                expect(
                    (setup.captureCharFrame().match(/•/g) ?? []).length,
                ).toBe(14);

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
            },
        );
    });

    test("blocks duplicate Enter and editor launches while a repo is busy cloning or deleting", async () => {
        const local = new Map<string, string>([
            ["org-0/repo-0", `${DEFAULT_CLONE_DIR}/org-0/repo-0`],
        ]);
        const editorCalls: string[] = [];
        let cloneCount = 0;
        let resolveDelete!: (path: string) => void;
        let resolveClone!: (path: string) => void;

        await withUI(
            {
                local,
                deps: {
                    deleteLocalRepo: () =>
                        new Promise<string>((resolve) => {
                            resolveDelete = (path) => {
                                local.delete("org-0/repo-0");
                                resolve(path);
                            };
                        }),
                    cloneRepo: () =>
                        new Promise<string>((resolve) => {
                            cloneCount++;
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
                },
            },
            async ({ setup, ui }) => {
                setup.mockInput.pressEnter();
                await setup.renderOnce();
                expect(ui.getState().mode).toBe("confirm-delete");

                setup.mockInput.pressEnter();
                await setup.renderOnce();
                expect(ui.getState().mode).toBe("browse");
                expect(setup.captureCharFrame()).toContain(
                    "Deleting org-0/repo-0",
                );

                setup.mockInput.pressEnter();
                await setup.renderOnce();
                expect(cloneCount).toBe(0);
                expect(setup.captureCharFrame()).toContain("already busy");

                setup.mockInput.pressKey("e");
                await flushAsync();
                await setup.renderOnce();
                expect(editorCalls).toEqual([]);
                expect(setup.captureCharFrame()).toContain(
                    "org-0/repo-0 is already busy",
                );

                resolveDelete(`${DEFAULT_CLONE_DIR}/org-0/repo-0`);
                await flushAsync();
                await setup.renderOnce();
                expect(ui.getState().clonedCount).toBe(0);
                expect(setup.captureCharFrame()).toContain("Deleted");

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

                resolveClone(`${DEFAULT_CLONE_DIR}/org-1/repo-1`);
                await flushAsync();
            },
        );
    });

    test("scrolls with trackpad/wheel and selects rows on click or drag without starting text selection", async () => {
        await withUI(
            { width: 90, repos: makeRepos(100) },
            async ({ setup, ui }) => {
                await setup.mockMouse.scroll(10, 3, "down");
                await setup.renderOnce();
                expect(ui.getState().scrollOffset).toBeGreaterThan(0);
                expect(ui.getState().selectedIdx).toBe(
                    ui.getState().scrollOffset,
                );

                const afterFirst = ui.getState().scrollOffset;
                await setup.mockMouse.scroll(10, 3, "down");
                await setup.renderOnce();
                expect(ui.getState().scrollOffset).toBeGreaterThan(afterFirst);

                const beforeUp = ui.getState().scrollOffset;
                await setup.mockMouse.scroll(10, 3, "up");
                await setup.renderOnce();
                expect(ui.getState().scrollOffset).toBeLessThan(beforeUp);

                const baseOffset = ui.getState().scrollOffset;
                await setup.mockMouse.click(10, 4, undefined, { delayMs: 0 });
                await setup.renderOnce();
                expect(ui.getState().selectedIdx).toBe(baseOffset + 3);

                await setup.mockMouse.drag(4, 2, 18, 2, undefined, {
                    delayMs: 0,
                });
                await setup.renderOnce();
                expect(setup.renderer.getSelection()).toBeNull();
                expect(ui.getState().selectedIdx).toBe(baseOffset + 1);
            },
        );
    });

    test("Ctrl+C cancels filter and delete confirmation and ignores modified arrow keys in filter", async () => {
        const local = new Map<string, string>([
            ["org-0/repo-0", `${DEFAULT_CLONE_DIR}/repo-0`],
        ]);
        await withUI(
            { exitOnCtrlC: false, repos: makeRepos(5), local },
            async ({ setup, ui }) => {
                setup.mockInput.pressKey("/");
                await setup.renderOnce();
                await setup.mockInput.typeText("repo-");
                await setup.renderOnce();
                expect(ui.getState().mode).toBe("filter");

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
            },
        );
    });

    test("toggles local-only filter (l), applies initialQuery/initialLocalOnly, clears on Esc, and ignores r", async () => {
        const clock = new ManualClock();
        const local = new Map<string, string>([
            ["org-0/repo-0", `${DEFAULT_CLONE_DIR}/org-0/repo-0`],
            ["org-2/repo-2", `${DEFAULT_CLONE_DIR}/org-2/repo-2`],
        ]);
        let syncCalls = 0;

        await withUI(
            {
                clock,
                repos: makeRepos(5),
                local,
                deps: {
                    fetchStarredRepos: async () => {
                        syncCalls++;
                        return { repos: makeRepos(5), totalCount: 5 };
                    },
                    deleteLocalRepo: async (_dir, targetPath) => {
                        for (const [slug, p] of local) {
                            if (p === targetPath) local.delete(slug);
                        }
                        return targetPath;
                    },
                },
            },
            async ({ setup, ui }) => {
                setup.mockInput.pressKey("r");
                await flushAsync();
                expect(syncCalls).toBe(0);

                setup.mockInput.pressKey("l");
                await setup.renderOnce();
                expect(ui.getState().localOnly).toBe(true);
                expect(ui.getState().filteredCount).toBe(2);
                const localFrame = setup.captureCharFrame();
                expect(localFrame).toContain("[local]");
                expect(localFrame).toContain("l all");
                expect(localFrame).not.toContain("org-1/repo-1");

                setup.mockInput.pressEnter();
                await setup.renderOnce();
                setup.mockInput.pressKey("y");
                await flushAsync();
                await setup.renderOnce();
                expect(ui.getState().filteredCount).toBe(1);

                setup.mockInput.pressEscape();
                clock.advance(60);
                await setup.renderOnce();
                expect(ui.getState().localOnly).toBe(false);
                expect(ui.getState().filteredCount).toBe(5);
            },
        );

        await withUI(
            {
                width: 60,
                height: 10,
                repos: [
                    {
                        ...makeRepos(1)[0]!,
                        fullName: "trycompai/comp",
                        owner: "trycompai",
                        name: "comp",
                        description: "compliance",
                    },
                    {
                        ...makeRepos(1)[0]!,
                        fullName: "acme/zig-cli",
                        owner: "acme",
                        name: "zig-cli",
                        description: "zig tool",
                    },
                ],
                local: new Map([
                    ["trycompai/comp", `${DEFAULT_CLONE_DIR}/trycompai/comp`],
                ]),
                initialQuery: "zig",
                initialLocalOnly: true,
            },
            async ({ setup, ui }) => {
                expect(ui.getState().filteredCount).toBe(0);
                expect(setup.captureCharFrame()).toContain(
                    'No local repositories match "zig"',
                );
            },
        );

        await withUI(
            {
                width: 90,
                height: 10,
                repos: [
                    {
                        ...makeRepos(1)[0]!,
                        fullName: "org/low",
                        owner: "org",
                        name: "low",
                        stars: 10,
                    },
                    {
                        ...makeRepos(1)[0]!,
                        fullName: "org/high",
                        owner: "org",
                        name: "high",
                        stars: 5000,
                    },
                ],
                initialSortMode: "stars",
            },
            async ({ setup, ui }) => {
                expect(ui.getState().sortMode).toBe("stars");
                expect(setup.captureCharFrame()).toContain("❯   org/high");
            },
        );
    });

    test("supports clipboard copy (y), pull (u), sort cycling (s), remote sizes, and archived/private badges", async () => {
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
        const copied: string[] = [];
        const pulled: string[] = [];

        await withUI(
            {
                width: 120,
                repos,
                local: new Map([
                    ["org/first", `${DEFAULT_CLONE_DIR}/org/first`],
                ]),
                deps: {
                    copyToClipboard: async (text) => {
                        copied.push(text);
                        return true;
                    },
                    pullLocalRepo: async (_dir, targetPath) => {
                        pulled.push(targetPath);
                        return "updated";
                    },
                },
            },
            async ({ setup, ui }) => {
                const firstFrame = setup.captureCharFrame();
                expect(firstFrame).toContain("· 14.2 MB");
                expect(firstFrame).toContain("[archived]");

                setup.mockInput.pressKey("y");
                await flushAsync();
                await setup.renderOnce();
                expect(copied).toEqual([`${DEFAULT_CLONE_DIR}/org/first`]);
                expect(setup.captureCharFrame()).toContain("Copied");

                setup.mockInput.pressKey("u");
                await flushAsync();
                await setup.renderOnce();
                expect(pulled).toEqual([`${DEFAULT_CLONE_DIR}/org/first`]);
                expect(setup.captureCharFrame()).toContain(
                    "Updated org/first.",
                );

                setup.mockInput.pressKey("j");
                await setup.renderOnce();
                const secondFrame = setup.captureCharFrame();
                expect(secondFrame).toContain("· 420 KB");
                expect(secondFrame).toContain("[private]");

                setup.mockInput.pressKey("y");
                await flushAsync();
                expect(copied[1]).toBe("https://github.com/org/popular");

                setup.mockInput.pressKey("u");
                await flushAsync();
                await setup.renderOnce();
                expect(setup.captureCharFrame()).toContain(
                    "Clone org/popular first",
                );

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

                setup.mockInput.pressKey("j");
                setup.mockInput.pressKey("j");
                await setup.renderOnce();
                expect(setup.captureCharFrame()).toContain("· 1.5 GB");
            },
        );
    });

    test("evicts externally deleted local paths when open or pull hits Directory not found", async () => {
        const local = new Map<string, string>([
            ["org-0/repo-0", `${DEFAULT_CLONE_DIR}/org-0/repo-0`],
            ["org-1/repo-1", `${DEFAULT_CLONE_DIR}/org-1/repo-1`],
        ]);
        await withUI(
            {
                width: 100,
                height: 12,
                local,
                initialLocalOnly: true,
                deps: {
                    findLocalRepoPath: () => null,
                    detectEditor: () => ({
                        cmd: "zed",
                        args: [],
                        label: "zed",
                        isTerminal: false,
                    }),
                    openInEditor: async (p) => {
                        throw new DirectoryNotFoundError(p);
                    },
                    pullLocalRepo: async (_dir, p) => {
                        throw new DirectoryNotFoundError(p);
                    },
                },
            },
            async ({ setup, ui }) => {
                expect(ui.getState().clonedCount).toBe(2);

                setup.mockInput.pressKey("e");
                await flushAsync();
                await setup.renderOnce();
                expect(ui.getState().clonedCount).toBe(1);
                expect(ui.getState().filteredCount).toBe(1);

                setup.mockInput.pressKey("u");
                await flushAsync();
                await setup.renderOnce();
                expect(ui.getState().clonedCount).toBe(0);
                expect(ui.getState().filteredCount).toBe(0);
            },
        );
    });

    test("warm background sync stays silent, preserves selection and status, and mutes offline failures", async () => {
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

        await withUI(
            {
                width: 100,
                height: 12,
                repos: initial,
                refreshOnStart: true,
                deps: {
                    fetchStarredRepos: () => syncPromise,
                    copyToClipboard: async () => true,
                    saveStarCache: () => {},
                },
            },
            async ({ setup, ui }) => {
                expect(setup.captureCharFrame()).not.toContain("syncing");
                setup.mockInput.pressKey("j");
                await setup.renderOnce();
                setup.mockInput.pressKey("y");
                await flushAsync();
                await setup.renderOnce();

                resolveSync({ repos: [prepended, ...initial], totalCount: 3 });
                await flushAsync();
                await setup.renderOnce();

                expect(ui.getState().selectedIdx).toBe(2);
                const frame = setup.captureCharFrame();
                expect(frame).toContain(
                    "Copied https://github.com/org-1/repo-1",
                );
                expect(frame).not.toContain("Synced 3");
            },
        );

        await withUI(
            {
                width: 100,
                height: 12,
                repos: initial,
                refreshOnStart: true,
                deps: {
                    fetchStarredRepos: async () => {
                        throw new Error("Unable to connect");
                    },
                    saveStarCache: () => {},
                },
            },
            async ({ setup }) => {
                await flushAsync();
                await setup.renderOnce();
                const offlineFrame = setup.captureCharFrame();
                expect(offlineFrame).toContain(
                    "Using cached stars (sync unavailable).",
                );
                expect(offlineFrame).not.toContain("Sync failed:");
            },
        );
    });

    test("shows empty-filter messages during warm background sync and fetching message during cold sync", async () => {
        const neverResolves = new Promise<{
            repos: StarredRepo[];
            totalCount: number;
        }>(() => {});

        await withUI(
            {
                width: 100,
                height: 12,
                repos: makeRepos(2),
                initialQuery: "nonexistent",
                initialLocalOnly: true,
                refreshOnStart: true,
                deps: {
                    fetchStarredRepos: () => neverResolves,
                    saveStarCache: () => {},
                },
            },
            async ({ setup }) => {
                const localFrame = setup.captureCharFrame();
                expect(localFrame).toContain(
                    'No local repositories match "nonexistent" (press l for all)',
                );
                expect(localFrame).not.toContain(
                    "Fetching starred repositories…",
                );

                setup.mockInput.pressKey("l");
                await setup.renderOnce();
                const allFrame = setup.captureCharFrame();
                expect(allFrame).toContain(
                    'No starred repositories match "nonexistent"',
                );
                expect(allFrame).not.toContain(
                    "Fetching starred repositories…",
                );
            },
        );

        await withUI(
            {
                width: 100,
                height: 12,
                repos: [],
                refreshOnStart: true,
                deps: {
                    fetchStarredRepos: () => neverResolves,
                    saveStarCache: () => {},
                },
            },
            async ({ setup }) => {
                expect(setup.captureCharFrame()).toContain(
                    "Fetching starred repositories…",
                );
            },
        );
    });

    test("serializes terminal-editor handoffs and strips ANSI/OSC escapes from repo text and status banners", async () => {
        const clock = new ManualClock();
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
        let openCalls = 0;
        let finishOpen!: () => void;

        await withUI(
            {
                width: 120,
                height: 10,
                clock,
                repos,
                local: new Map([["org/safe", `${DEFAULT_CLONE_DIR}/org/safe`]]),
                initialLocalOnly: true,
                deps: {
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
                    pullLocalRepo: async () => {
                        throw new Error(
                            "remote:\x1b[31m boom\x1b]8;;https://evil.example\x07!\x1b]8;;\x07\x07",
                        );
                    },
                },
            },
            async ({ setup }) => {
                const frame = setup.captureCharFrame();
                expect(frame).toContain("Rust");
                expect(frame).toContain("CleanLink one two!");
                expect(frame).not.toContain("evil.example");
                expect(frame).not.toContain("\x1b");

                setup.mockInput.pressKey("e");
                setup.mockInput.pressKey("e");
                await flushAsync();
                expect(openCalls).toBe(1);
                finishOpen();
                await flushAsync();

                setup.mockInput.pressKey("e");
                await flushAsync();
                expect(openCalls).toBe(2);
                finishOpen();
                await flushAsync();

                setup.mockInput.pressKey("u");
                await flushAsync();
                await setup.renderOnce();
                const errFrame = setup.captureCharFrame();
                expect(errFrame).toContain(
                    "Pull failed (org/safe): remote: boom!",
                );
                expect(errFrame).not.toContain("evil.example");
                expect(errFrame).not.toContain("\x1b");

                setup.mockInput.pressEscape();
                clock.advance(60);
                await setup.renderOnce();
                const cleared = setup.captureCharFrame();
                expect(cleared).not.toContain("Pull failed");
                expect(cleared).toContain("[o] github");
            },
        );
    });

    test("ignores stale openAuthMenu gh checks when auth menu is reopened", async () => {
        const clock = new ManualClock();
        const resolvers: Array<(token: string | null) => void> = [];

        await withUI(
            {
                width: 80,
                clock,
                session: null,
                repos: [],
                deps: {
                    readGhToken: () =>
                        new Promise<string | null>((resolve) => {
                            resolvers.push(resolve);
                        }),
                },
            },
            async ({ setup }) => {
                setup.mockInput.pressKey("a");
                await setup.renderOnce();
                setup.mockInput.pressEscape();
                clock.advance(60);
                await setup.renderOnce();
                setup.mockInput.pressKey("a");
                await setup.renderOnce();
                expect(resolvers.length).toBe(2);

                resolvers[0]?.(null);
                await flushAsync();
                await setup.renderOnce();
                expect(setup.captureCharFrame()).toContain("checking gh…");

                resolvers[1]?.("gho_valid_token");
                await flushAsync();
                await setup.renderOnce();
                expect(setup.captureCharFrame()).toContain("gh detected");
            },
        );
    });

    test("rolls back orphaned keychain token if PAT save finishes after cancel while signed out", async () => {
        const clock = new ManualClock();
        let finishSave!: () => void;
        let keychainToken: string | null = null;
        let deleteCalls = 0;

        await withUI(
            {
                width: 80,
                clock,
                session: null,
                repos: [],
                deps: {
                    verifyAndSaveToken: async (rawToken) => {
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
                },
            },
            async ({ setup }) => {
                setup.mockInput.pressKey("a");
                await setup.renderOnce();
                setup.mockInput.pressKey("t");
                await setup.renderOnce();
                await setup.mockInput.typeText("ghp_cancelled_mid_save");
                setup.mockInput.pressEnter();
                await flushAsync();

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
            },
        );
    });

    test("signOut clears active query, aborts in-flight pull, and blocks stale progress or status updates", async () => {
        const clock = new ManualClock();
        let pullSignal: AbortSignal | undefined;
        let emitProgress: ((line: string) => void) | undefined;
        let resolvePull!: (res: "updated" | "up-to-date") => void;

        await withUI(
            {
                width: 100,
                height: 12,
                clock,
                session: {
                    token: "tok-alice",
                    login: "alice",
                    source: "keychain",
                },
                repos: makeRepos(3),
                local: new Map([
                    ["org-0/repo-0", `${DEFAULT_CLONE_DIR}/org-0/repo-0`],
                ]),
                initialQuery: "repo-0",
                deps: {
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
                },
            },
            async ({ setup, ui }) => {
                expect(ui.getState().query).toBe("repo-0");
                setup.mockInput.pressKey("u");
                await flushAsync();
                expect(pullSignal?.aborted).toBe(false);

                setup.mockInput.pressKey("a");
                await setup.renderOnce();
                setup.mockInput.pressKey("x");
                await flushAsync();
                await setup.renderOnce();

                expect(ui.getState().query).toBe("");
                expect(ui.getState().totalRepos).toBe(0);
                expect(pullSignal?.aborted).toBe(true);

                emitProgress?.("Receiving objects: 50%");
                resolvePull("updated");
                await flushAsync();
                await setup.renderOnce();

                const frame = setup.captureCharFrame();
                expect(frame).toContain("Signed out");
                expect(frame).not.toContain("Updated org-0/repo-0");
                expect(frame).not.toContain("Receiving objects");
            },
        );
    });

    test("background sync dismisses confirm-delete if the repo is no longer starred", async () => {
        const repos = makeRepos(2);
        let finishSync!: (res: {
            repos: StarredRepo[];
            totalCount: number;
        }) => void;

        await withUI(
            {
                width: 100,
                height: 12,
                repos,
                local: new Map([
                    ["org-0/repo-0", `${DEFAULT_CLONE_DIR}/org-0/repo-0`],
                ]),
                refreshOnStart: true,
                deps: {
                    fetchStarredRepos: () =>
                        new Promise((resolve) => {
                            finishSync = resolve;
                        }),
                    saveStarCache: () => {},
                },
            },
            async ({ setup, ui }) => {
                setup.mockInput.pressEnter();
                await flushAsync();
                await setup.renderOnce();
                expect(ui.getState().mode).toBe("confirm-delete");

                finishSync({ repos: [repos[1]!], totalCount: 1 });
                await flushAsync();
                await setup.renderOnce();

                expect(ui.getState().mode).toBe("browse");
                expect(setup.captureCharFrame()).not.toContain("Delete org-0");
            },
        );
    });

    test("default clipboard wiring routes remote sessions through OpenTUI OSC 52 and disposes cleanly", async () => {
        const oscCalls: string[] = [];
        await withUI(
            {
                width: 100,
                height: 12,
                repos: makeRepos(1),
                beforeMount: (setup) => {
                    if (setup.renderer.capabilities) {
                        setup.renderer.capabilities.remote = true;
                        setup.renderer.capabilities.osc52_support = "supported";
                    }
                    setup.renderer.copyToClipboardOSC52 = (text: string) => {
                        oscCalls.push(text);
                        return true;
                    };
                },
            },
            async ({ setup }) => {
                setup.mockInput.pressKey("y");
                await flushAsync();
                await setup.renderOnce();

                expect(oscCalls).toEqual(["https://github.com/org-0/repo-0"]);
                expect(setup.captureCharFrame()).toContain(
                    "Copied https://github.com/org-0/repo-0",
                );

                const writer = createClipboardWriter(setup.renderer);
                writer.dispose();
                expect(await writer.writeText("after-dispose")).toBe(false);
                expect(oscCalls).toEqual(["https://github.com/org-0/repo-0"]);
            },
        );
    });

    test("entering filter mode clears stale status banners so matched repo actions remain visible", async () => {
        const clock = new ManualClock();
        await withUI(
            {
                width: 110,
                height: 12,
                clock,
                repos: makeRepos(3),
                deps: {
                    copyToClipboard: async () => true,
                },
            },
            async ({ setup, ui }) => {
                setup.mockInput.pressKey("y");
                await flushAsync();
                await setup.renderOnce();
                expect(setup.captureCharFrame()).toContain(
                    "Copied https://github.com/org-0/repo-0",
                );

                setup.mockInput.pressKey("/");
                await setup.renderOnce();
                await setup.mockInput.typeText("special target");
                await setup.renderOnce();
                setup.mockInput.pressEnter();
                await setup.renderOnce();

                expect(ui.getState().mode).toBe("browse");
                const filteredFrame = setup.captureCharFrame();
                expect(filteredFrame).not.toContain(
                    "Copied https://github.com/org-0/repo-0",
                );
                expect(filteredFrame).toContain("org-2/repo-2");
                expect(filteredFrame).toContain("[o] github");

                setup.mockInput.pressKey("y");
                await flushAsync();
                await setup.renderOnce();
                expect(setup.captureCharFrame()).toContain(
                    "Copied https://github.com/org-2/repo-2",
                );

                setup.mockInput.pressKey("/");
                await setup.renderOnce();
                setup.mockInput.pressEscape();
                clock.advance(60);
                await setup.renderOnce();

                const cancelledFrame = setup.captureCharFrame();
                expect(cancelledFrame).not.toContain(
                    "Copied https://github.com/org-2/repo-2",
                );
                expect(cancelledFrame).toContain("[o] github");
            },
        );
    });

    test("scopes clone progress to the busy repo without stomping other selected repos", async () => {
        const progressByRepo = new Map<string, (line: string) => void>();
        const finishByRepo = new Map<string, (path: string) => void>();

        await withUI(
            {
                width: 110,
                height: 12,
                repos: makeRepos(2),
                deps: {
                    cloneRepo: (repo, _cfg, onProgress) =>
                        new Promise<string>((resolve) => {
                            if (onProgress) {
                                progressByRepo.set(repo.fullName, onProgress);
                            }
                            finishByRepo.set(repo.fullName, resolve);
                        }),
                },
            },
            async ({ setup }) => {
                setup.mockInput.pressEnter();
                await flushAsync();
                await setup.renderOnce();
                expect(setup.captureCharFrame()).toContain(
                    "Cloning org-0/repo-0",
                );

                // Navigate to repo-1 while repo-0 clones in the background.
                setup.mockInput.pressKey("j");
                await setup.renderOnce();
                progressByRepo.get("org-0/repo-0")?.("Receiving objects: 42%");
                await setup.renderOnce();

                const browsingFrame = setup.captureCharFrame();
                expect(browsingFrame).not.toContain("Receiving objects: 42%");
                expect(browsingFrame).toContain("clone →");

                // Navigate back to repo-0 and confirm latest progress is visible.
                setup.mockInput.pressKey("k");
                await setup.renderOnce();
                expect(setup.captureCharFrame()).toContain(
                    "org-0/repo-0: Receiving objects: 42%",
                );

                finishByRepo.get("org-0/repo-0")?.(
                    `${DEFAULT_CLONE_DIR}/org-0/repo-0`,
                );
                await flushAsync();
                await setup.renderOnce();
                expect(setup.captureCharFrame()).toContain(
                    "Cloned org-0/repo-0",
                );
            },
        );
    });

    test("auto-clears transient banners, keeps errors, drops stale copy completions, and clears status on c/a", async () => {
        const clock = new ManualClock();
        const copyResolvers: Array<(copied: boolean) => void> = [];

        await withUI(
            {
                width: 110,
                height: 12,
                clock,
                repos: makeRepos(2),
                statusTimeoutMs: 25,
                deps: {
                    copyToClipboard: () =>
                        new Promise<boolean>((resolve) => {
                            copyResolvers.push(resolve);
                        }),
                    cloneRepo: async () => {
                        throw new Error("remote unreachable");
                    },
                },
            },
            async ({ setup }) => {
                // Start copy on repo-0, then move to repo-1 and copy repo-1 before repo-0 resolves.
                setup.mockInput.pressKey("y");
                setup.mockInput.pressKey("j");
                setup.mockInput.pressKey("y");
                await flushAsync();
                expect(copyResolvers.length).toBe(2);

                copyResolvers[1]?.(true);
                copyResolvers[0]?.(true);
                await flushAsync();
                await setup.renderOnce();
                expect(setup.captureCharFrame()).toContain(
                    "Copied https://github.com/org-1/repo-1",
                );
                expect(setup.captureCharFrame()).not.toContain(
                    "Copied https://github.com/org-0/repo-0",
                );

                // Transient "ok" status auto-clears back to repo actions.
                await Bun.sleep(50);
                await setup.renderOnce();
                const clearedFrame = setup.captureCharFrame();
                expect(clearedFrame).not.toContain("Copied");
                expect(clearedFrame).toContain("[o] github");

                // Errors persist past the auto-clear timeout.
                setup.mockInput.pressEnter();
                await flushAsync();
                await setup.renderOnce();
                expect(setup.captureCharFrame()).toContain(
                    "Clone failed (org-1/repo-1): remote unreachable",
                );
                await Bun.sleep(50);
                await setup.renderOnce();
                expect(setup.captureCharFrame()).toContain(
                    "Clone failed (org-1/repo-1): remote unreachable",
                );

                // Entering config-dir (c) clears stale status so Esc does not resurrect it.
                setup.mockInput.pressKey("c");
                await setup.renderOnce();
                setup.mockInput.pressEscape();
                clock.advance(60);
                await setup.renderOnce();
                expect(setup.captureCharFrame()).not.toContain("Clone failed");
            },
        );
    });

    test("reuses in-flight openAuthMenu gh check when pressing g immediately", async () => {
        const clock = new ManualClock();
        let ghCalls = 0;
        let resolveGh!: (token: string | null) => void;

        await withUI(
            {
                width: 90,
                clock,
                session: null,
                repos: [],
                deps: {
                    readGhToken: () => {
                        ghCalls++;
                        return new Promise<string | null>((resolve) => {
                            resolveGh = resolve;
                        });
                    },
                    fetchViewerLogin: async () => "octocat",
                    fetchStarredRepos: async () => ({
                        repos: [],
                        totalCount: 0,
                    }),
                    saveStarCache: () => {},
                },
            },
            async ({ setup }) => {
                setup.mockInput.pressKey("a");
                await setup.renderOnce();
                setup.mockInput.pressKey("g");
                await flushAsync();
                expect(ghCalls).toBe(1);

                resolveGh("gho_reused");
                await flushAsync();
                await setup.renderOnce();
                expect(setup.captureCharFrame()).toContain("@octocat");
            },
        );
    });

    test("q, Esc, and Ctrl-C cancel active clone/pull before quitting", async () => {
        const clock = new ManualClock();
        let exited = 0;
        let cloneSignal: AbortSignal | undefined;
        let pullSignal: AbortSignal | undefined;

        await withUI(
            {
                width: 90,
                clock,
                exitOnCtrlC: false,
                repos: makeRepos(2),
                local: new Map([
                    ["org-1/repo-1", `${DEFAULT_CLONE_DIR}/org-1/repo-1`],
                ]),
                initialQuery: "repo",
                onExit: () => {
                    exited++;
                },
                deps: {
                    cloneRepo: (_repo, _cfg, _onProgress, _token, signal) => {
                        cloneSignal = signal;
                        return new Promise<string>((_resolve, reject) => {
                            signal?.addEventListener("abort", () => {
                                reject(new Error("Clone cancelled"));
                            });
                        });
                    },
                    pullLocalRepo: (
                        _cloneDir,
                        _targetPath,
                        _onProgress,
                        _token,
                        signal,
                    ) => {
                        pullSignal = signal;
                        return new Promise<"updated" | "up-to-date">(
                            (_resolve, reject) => {
                                signal?.addEventListener("abort", () => {
                                    reject(new Error("Pull cancelled"));
                                });
                            },
                        );
                    },
                },
            },
            async ({ setup, ui }) => {
                // Start cloning repo-0 while filter "repo" is active.
                setup.mockInput.pressEnter();
                await flushAsync();
                await setup.renderOnce();
                expect(cloneSignal?.aborted).toBe(false);

                // First Esc cancels the clone without clearing the filter or exiting.
                setup.mockInput.pressEscape();
                clock.advance(60);
                await flushAsync();
                await setup.renderOnce();
                expect(cloneSignal?.aborted).toBe(true);
                expect(exited).toBe(0);
                expect(ui.getState().query).toBe("repo");
                expect(setup.captureCharFrame()).toContain(
                    "Cancelled org-0/repo-0.",
                );

                // Second Esc clears the active filter without exiting.
                setup.mockInput.pressEscape();
                clock.advance(60);
                await setup.renderOnce();
                expect(ui.getState().query).toBe("");
                expect(exited).toBe(0);

                // Start cloning again; first q cancels it, second q exits.
                setup.mockInput.pressEnter();
                await flushAsync();
                await setup.renderOnce();
                expect(cloneSignal?.aborted).toBe(false);

                setup.mockInput.pressKey("q");
                await flushAsync();
                await setup.renderOnce();
                expect(cloneSignal?.aborted).toBe(true);
                expect(exited).toBe(0);
                expect(setup.captureCharFrame()).toContain(
                    "Cancelled org-0/repo-0.",
                );

                // Move to cloned repo-1, start pull; first Ctrl-C cancels it, second exits.
                setup.mockInput.pressKey("j");
                setup.mockInput.pressKey("u");
                await flushAsync();
                await setup.renderOnce();
                expect(pullSignal?.aborted).toBe(false);

                setup.mockInput.pressCtrlC();
                await flushAsync();
                await setup.renderOnce();
                expect(pullSignal?.aborted).toBe(true);
                expect(exited).toBe(0);
                expect(setup.captureCharFrame()).toContain(
                    "Cancelled org-1/repo-1.",
                );

                setup.mockInput.pressCtrlC();
                expect(exited).toBe(1);
            },
        );
    });

    test("preserves selected repo identity across local-list mutations and cold-sync streaming", async () => {
        const repos = makeRepos(3);
        let resolveDelete!: (path: string) => void;
        let resolveClone!: (path: string) => void;

        await withUI(
            {
                width: 90,
                height: 12,
                repos,
                local: new Map([
                    ["org-0/repo-0", `${DEFAULT_CLONE_DIR}/org-0/repo-0`],
                    ["org-1/repo-1", `${DEFAULT_CLONE_DIR}/org-1/repo-1`],
                    ["org-2/repo-2", `${DEFAULT_CLONE_DIR}/org-2/repo-2`],
                ]),
                initialLocalOnly: true,
                deps: {
                    deleteLocalRepo: () =>
                        new Promise<string>((resolve) => {
                            resolveDelete = resolve;
                        }),
                    cloneRepo: () =>
                        new Promise<string>((resolve) => {
                            resolveClone = resolve;
                        }),
                },
            },
            async ({ setup, ui, local }) => {
                // Start deleting org-0/repo-0, then move cursor to org-1/repo-1.
                setup.mockInput.pressEnter();
                await setup.renderOnce();
                setup.mockInput.pressKey("y");
                await setup.renderOnce();
                setup.mockInput.pressKey("j");
                await setup.renderOnce();
                expect(ui.getState().selectedIdx).toBe(1);
                expect(setup.captureCharFrame()).toContain("❯ ● org-1/repo-1");

                local.delete("org-0/repo-0");
                resolveDelete(`${DEFAULT_CLONE_DIR}/org-0/repo-0`);
                await flushAsync();
                await setup.renderOnce();

                // org-0/repo-0 vanished above the cursor; selection must stay on org-1/repo-1.
                expect(ui.getState().selectedIdx).toBe(0);
                expect(setup.captureCharFrame()).toContain("❯ ● org-1/repo-1");

                // Start cloning org-0/repo-0 in all-repos view, return to local-only on org-2/repo-2.
                setup.mockInput.pressKey("l");
                await setup.renderOnce();
                setup.mockInput.pressEnter();
                await flushAsync();
                await setup.renderOnce();
                setup.mockInput.pressKey("l");
                await setup.renderOnce();
                setup.mockInput.pressKey("j");
                await setup.renderOnce();
                expect(ui.getState().selectedIdx).toBe(1);
                expect(setup.captureCharFrame()).toContain("❯ ● org-2/repo-2");

                const clonedPath = `${DEFAULT_CLONE_DIR}/org-0/repo-0`;
                local.set("org-0/repo-0", clonedPath);
                resolveClone(clonedPath);
                await flushAsync();
                await setup.renderOnce();

                // org-0/repo-0 appeared ahead of the cursor; selection must stay on org-2/repo-2.
                expect(ui.getState().selectedIdx).toBe(2);
                expect(setup.captureCharFrame()).toContain("❯ ● org-2/repo-2");
            },
        );

        const page1: StarredRepo[] = [
            { ...repos[0]!, stars: 50 },
            { ...repos[1]!, stars: 10 },
        ];
        const page2: StarredRepo[] = [{ ...repos[2]!, stars: 500 }];
        let emitPage2!: () => void;
        let finishSync!: () => void;

        await withUI(
            {
                width: 90,
                height: 12,
                repos: [],
                refreshOnStart: true,
                deps: {
                    saveStarCache: () => {},
                    fetchStarredRepos: ({ onPage }) => {
                        onPage?.(page1, page1.length, 3);
                        return new Promise((resolve) => {
                            emitPage2 = () => {
                                onPage?.(page2, 3, 3);
                            };
                            finishSync = () => {
                                resolve({
                                    repos: [...page1, ...page2],
                                    totalCount: 3,
                                });
                            };
                        });
                    },
                },
            },
            async ({ setup, ui }) => {
                await flushAsync();
                await setup.renderOnce();
                // Sort by stars ([repo-0 (50), repo-1 (10)]) and select repo-1.
                setup.mockInput.pressKey("s");
                setup.mockInput.pressKey("j");
                await setup.renderOnce();
                expect(ui.getState().selectedIdx).toBe(1);
                expect(setup.captureCharFrame()).toContain("❯   org-1/repo-1");

                // Page 2 streams in repo-2 (500 stars) ahead of repo-1.
                emitPage2();
                await setup.renderOnce();
                expect(ui.getState().selectedIdx).toBe(2);
                expect(setup.captureCharFrame()).toContain("❯   org-1/repo-1");

                finishSync();
                await flushAsync();
                await setup.renderOnce();
                expect(ui.getState().selectedIdx).toBe(2);
                expect(setup.captureCharFrame()).toContain("❯   org-1/repo-1");
            },
        );
    });

    test("skips discoverLocalRepos when there are no repos to match", async () => {
        let discoverCalls = 0;

        await withUI(
            {
                width: 90,
                height: 12,
                session: null,
                repos: [],
                deps: {
                    discoverLocalRepos: () => {
                        discoverCalls++;
                        return new Map();
                    },
                    loadStarCache: () => null,
                    saveStarCache: () => {},
                    verifyAndSaveToken: async (token) => ({
                        token,
                        login: "octocat",
                        source: "keychain",
                    }),
                    fetchStarredRepos: async () => ({
                        repos: [],
                        totalCount: 0,
                    }),
                },
            },
            async ({ setup }) => {
                expect(discoverCalls).toBe(0);

                // Changing cloneDir while empty must not scan disk.
                setup.mockInput.pressKey("c");
                await setup.renderOnce();
                setup.mockInput.pressKey("u", { ctrl: true });
                await setup.mockInput.typeText("/tmp/amulets-empty-dir");
                setup.mockInput.pressEnter();
                await flushAsync();
                await setup.renderOnce();
                expect(discoverCalls).toBe(0);

                // Signing in with no cached stars and 0 remote stars must not scan disk.
                setup.mockInput.pressKey("a");
                await setup.renderOnce();
                setup.mockInput.pressKey("t");
                await setup.renderOnce();
                await setup.mockInput.typeText("ghp_empty_account");
                setup.mockInput.pressEnter();
                await flushAsync();
                await setup.renderOnce();
                expect(discoverCalls).toBe(0);
            },
        );

        discoverCalls = 0;
        const repos = makeRepos(2);
        let emitPage1!: () => void;
        let emitPage2!: () => void;
        let finishSync!: () => void;

        await withUI(
            {
                width: 90,
                height: 12,
                repos: [],
                refreshOnStart: true,
                deps: {
                    discoverLocalRepos: () => {
                        discoverCalls++;
                        return new Map([
                            [
                                "org-1/repo-1",
                                `${DEFAULT_CLONE_DIR}/org-1/repo-1`,
                            ],
                        ]);
                    },
                    saveStarCache: () => {},
                    fetchStarredRepos: ({ onPage }) =>
                        new Promise((resolve) => {
                            emitPage1 = () => onPage?.([repos[0]!], 1, 2);
                            emitPage2 = () => onPage?.([repos[1]!], 2, 2);
                            finishSync = () =>
                                resolve({ repos, totalCount: 2 });
                        }),
                },
            },
            async ({ setup, ui }) => {
                // Before the first page arrives, cold sync has no repos to match yet.
                expect(discoverCalls).toBe(0);

                emitPage1();
                await setup.renderOnce();
                expect(discoverCalls).toBe(1);
                expect(ui.getState().clonedCount).toBe(0);

                // Subsequent streamed pages reuse the single cold-sync scan.
                emitPage2();
                await setup.renderOnce();
                expect(discoverCalls).toBe(1);
                expect(ui.getState().clonedCount).toBe(1);

                finishSync();
                await flushAsync();
                await setup.renderOnce();
                expect(discoverCalls).toBe(2);
                expect(ui.getState().clonedCount).toBe(1);
            },
        );
    });

    test("treats star cache write failures as best-effort during cold and warm sync", async () => {
        const initial = makeRepos(2);
        const fresh: StarredRepo[] = [
            {
                ...initial[0]!,
                fullName: "new-org/fresh-star",
                owner: "new-org",
                name: "fresh-star",
            },
            ...initial,
        ];

        await withUI(
            {
                width: 100,
                height: 12,
                repos: [],
                refreshOnStart: true,
                deps: {
                    fetchStarredRepos: async () => ({
                        repos: fresh,
                        totalCount: fresh.length,
                    }),
                    saveStarCache: () => {
                        throw new Error("EROFS: read-only file system");
                    },
                },
            },
            async ({ setup, ui }) => {
                await flushAsync();
                await setup.renderOnce();
                expect(ui.getState().totalRepos).toBe(3);
                const coldFrame = setup.captureCharFrame();
                expect(coldFrame).toContain("Synced 3 starred repositories.");
                expect(coldFrame).not.toContain("Sync failed:");
            },
        );

        await withUI(
            {
                width: 100,
                height: 12,
                repos: initial,
                refreshOnStart: true,
                deps: {
                    fetchStarredRepos: async () => ({
                        repos: fresh,
                        totalCount: fresh.length,
                    }),
                    saveStarCache: () => {
                        throw new Error("EROFS: read-only file system");
                    },
                },
            },
            async ({ setup, ui }) => {
                await flushAsync();
                await setup.renderOnce();
                expect(ui.getState().totalRepos).toBe(3);
                const warmFrame = setup.captureCharFrame();
                expect(warmFrame).toContain("new-org/fresh-star");
                expect(warmFrame).not.toContain("Using cached stars");
                expect(warmFrame).not.toContain("Sync failed:");
            },
        );
    });

    test("refreshes local clones and stars on blur-to-focus with separate cooldowns", async () => {
        const repos = makeRepos(3);
        const withNewStar: StarredRepo[] = [
            {
                ...repos[0]!,
                fullName: "new-org/starred-in-browser",
                owner: "new-org",
                name: "starred-in-browser",
            },
            ...repos,
        ];
        let now = 100_000;
        let discoverCalls = 0;
        let fetchCalls = 0;
        let remoteRepos = repos;
        const localDisk = new Map<string, string>();

        await withUI(
            {
                width: 100,
                height: 12,
                repos,
                initialLocalOnly: false,
                refreshOnStart: false,
                deps: {
                    now: () => now,
                    discoverLocalRepos: () => {
                        discoverCalls++;
                        return new Map(localDisk);
                    },
                    saveStarCache: () => {},
                    fetchStarredRepos: async () => {
                        fetchCalls++;
                        return {
                            repos: remoteRepos,
                            totalCount: remoteRepos.length,
                        };
                    },
                },
            },
            async ({ setup, ui }) => {
                // Mount scans once for initialRepos.
                expect(discoverCalls).toBe(1);
                expect(fetchCalls).toBe(0);

                // Focus without a prior blur (e.g. startup focus report) does nothing.
                setup.renderer.emit(CliRenderEvents.FOCUS);
                await flushAsync();
                expect(discoverCalls).toBe(1);
                expect(fetchCalls).toBe(0);

                // External clone + new star while unfocused, then return focus.
                localDisk.set(
                    repos[1]!.fullName.toLowerCase(),
                    `${DEFAULT_CLONE_DIR}/${repos[1]!.fullName}`,
                );
                remoteRepos = withNewStar;
                setup.renderer.emit(CliRenderEvents.BLUR);
                setup.renderer.emit(CliRenderEvents.FOCUS);
                await flushAsync();
                await setup.renderOnce();
                expect(fetchCalls).toBe(1);
                expect(ui.getState().clonedCount).toBe(1);
                expect(ui.getState().totalRepos).toBe(4);
                const afterFirstFocusDiscover = discoverCalls;

                // Immediate blur/focus stays within both cooldowns.
                now += 500;
                setup.renderer.emit(CliRenderEvents.BLUR);
                setup.renderer.emit(CliRenderEvents.FOCUS);
                await flushAsync();
                expect(discoverCalls).toBe(afterFirstFocusDiscover);
                expect(fetchCalls).toBe(1);

                // After 3s, local clones re-scan (and update local-only list) without re-fetching GitHub.
                setup.mockInput.pressKey("l");
                await setup.renderOnce();
                expect(ui.getState().filteredCount).toBe(1);
                localDisk.delete(repos[1]!.fullName.toLowerCase());
                now += 3_000;
                setup.renderer.emit(CliRenderEvents.BLUR);
                setup.renderer.emit(CliRenderEvents.FOCUS);
                await flushAsync();
                await setup.renderOnce();
                expect(discoverCalls).toBe(afterFirstFocusDiscover + 1);
                expect(fetchCalls).toBe(1);
                expect(ui.getState().clonedCount).toBe(0);
                expect(ui.getState().filteredCount).toBe(0);

                // After 30s since last sync, focus return triggers a silent warm sync again.
                now += 30_000;
                setup.renderer.emit(CliRenderEvents.BLUR);
                setup.renderer.emit(CliRenderEvents.FOCUS);
                await flushAsync();
                expect(fetchCalls).toBe(2);
            },
        );
    });

    test("skips focus-return refresh while in auth/delete modals or while a git op is busy", async () => {
        const repos = makeRepos(2);
        const clock = new ManualClock();
        const local = new Map<string, string>([
            [repos[1]!.fullName, `${DEFAULT_CLONE_DIR}/${repos[1]!.fullName}`],
        ]);
        let discoverCalls = 0;
        let fetchCalls = 0;
        let finishClone!: (dest: string) => void;

        await withUI(
            {
                width: 100,
                height: 12,
                clock,
                repos,
                local,
                refreshOnStart: false,
                deps: {
                    now: () => 100_000,
                    discoverLocalRepos: () => {
                        discoverCalls++;
                        return new Map(local);
                    },
                    fetchStarredRepos: async () => {
                        fetchCalls++;
                        return { repos, totalCount: repos.length };
                    },
                    cloneRepo: () =>
                        new Promise<string>((resolve) => {
                            finishClone = resolve;
                        }),
                },
            },
            async ({ setup, ui }) => {
                expect(discoverCalls).toBe(1);

                // Open auth modal: blur -> focus must not trigger background refresh.
                setup.mockInput.pressKey("a");
                await flushAsync();
                expect(ui.getState().mode).toBe("auth");
                setup.renderer.emit(CliRenderEvents.BLUR);
                setup.renderer.emit(CliRenderEvents.FOCUS);
                await flushAsync();
                expect(discoverCalls).toBe(1);
                expect(fetchCalls).toBe(0);
                setup.mockInput.pressEscape();
                clock.advance(60);
                await flushAsync();
                expect(ui.getState().mode).toBe("browse");

                // Open confirm-delete modal: blur -> focus must not trigger background refresh.
                setup.mockInput.pressKey("j");
                setup.mockInput.pressEnter();
                await flushAsync();
                expect(ui.getState().mode).toBe("confirm-delete");
                setup.renderer.emit(CliRenderEvents.BLUR);
                setup.renderer.emit(CliRenderEvents.FOCUS);
                await flushAsync();
                expect(discoverCalls).toBe(1);
                expect(fetchCalls).toBe(0);
                setup.mockInput.pressKey("n");
                await flushAsync();
                expect(ui.getState().mode).toBe("browse");

                // Start a clone: blur -> focus must wait while repo is busy.
                setup.mockInput.pressKey("k");
                setup.mockInput.pressEnter();
                await flushAsync();
                await setup.renderOnce();
                expect(setup.captureCharFrame()).toContain("Cloning ");
                setup.renderer.emit(CliRenderEvents.BLUR);
                setup.renderer.emit(CliRenderEvents.FOCUS);
                await flushAsync();
                expect(discoverCalls).toBe(1);
                expect(fetchCalls).toBe(0);

                finishClone(`${DEFAULT_CLONE_DIR}/${repos[0]!.fullName}`);
                await flushAsync();
            },
        );
    });

    test("reflows cleanly when zooming in to extreme narrow/short sizes and zooming back out", async () => {
        const repos = makeRepos(20);
        const local = new Map<string, string>([
            [
                repos[10]!.fullName,
                `${DEFAULT_CLONE_DIR}/${repos[10]!.fullName}`,
            ],
        ]);

        await withUI(
            {
                width: 100,
                height: 20,
                repos,
                local,
                refreshOnStart: false,
                deps: {
                    discoverLocalRepos: () =>
                        new Map([
                            [
                                repos[10]!.fullName.toLowerCase(),
                                local.get(repos[10]!.fullName)!,
                            ],
                        ]),
                    detectEditor: () => ({
                        cmd: "cursor",
                        args: [],
                        label: "cursor",
                        isTerminal: false,
                    }),
                },
            },
            async ({ setup, ui }) => {
                for (let i = 0; i < 10; i++) setup.mockInput.pressKey("j");
                await setup.renderOnce();
                expect(ui.getState().selectedIdx).toBe(10);

                // Zoom in to medium-narrow: drops [o] github cleanly, keeps [e] cursor and [↵] delete intact.
                setup.resize(45, 8);
                await setup.renderOnce();
                let frame = setup.captureCharFrame();
                expect(frame).toContain("[e] cursor");
                expect(frame).toContain("[↵] delete");
                expect(frame).not.toContain("[↵] delet\n");
                expect(ui.getState().selectedIdx).toBe(10);

                // Zoom in to 32x6: gives full row width to repo name instead of a chopped description.
                setup.resize(32, 6);
                await setup.renderOnce();
                frame = setup.captureCharFrame();
                expect(frame).toContain("org-0/repo-10");
                expect(frame).toContain("[e] cursor");
                expect(frame).toContain("[↵] delete");

                // Zoom in to 20x5: drops delete cleanly, keeps [e] cursor intact without mid-word clipping.
                setup.resize(20, 5);
                await setup.renderOnce();
                frame = setup.captureCharFrame();
                expect(frame).toContain("[e] cursor");

                // Zoom in to 3, 2, and 1 rows: sheds chrome without colliding rows onto prompt bar.
                setup.resize(14, 3);
                await setup.renderOnce();
                let lines = setup
                    .captureCharFrame()
                    .split("\n")
                    .filter((l) => l.length > 0);
                expect(lines.length).toBe(3);
                expect(lines[0]).toContain("amulets");
                expect(lines[1]).toContain("❯");
                expect(lines[2]).toContain("●");

                setup.resize(14, 2);
                await setup.renderOnce();
                lines = setup
                    .captureCharFrame()
                    .split("\n")
                    .filter((l) => l.length > 0);
                expect(lines.length).toBe(2);
                expect(lines[0]).toContain("❯");
                expect(lines[1]).toContain("●");

                setup.resize(14, 1);
                await setup.renderOnce();
                lines = setup
                    .captureCharFrame()
                    .split("\n")
                    .filter((l) => l.length > 0);
                expect(lines.length).toBe(1);
                expect(lines[0]).toContain("❯");

                // Entering filter mode at height 1 swaps cleanly to the prompt bar without overlapping.
                setup.mockInput.pressKey("/");
                await setup.renderOnce();
                lines = setup
                    .captureCharFrame()
                    .split("\n")
                    .filter((l) => l.length > 0);
                expect(lines.length).toBe(1);
                expect(lines[0]).toContain("/");
                setup.mockInput.pressEnter();
                await setup.renderOnce();

                // Zoom back out: full chrome and selected item return intact.
                setup.resize(100, 20);
                await setup.renderOnce();
                frame = setup.captureCharFrame();
                expect(ui.getState().selectedIdx).toBe(10);
                expect(frame).toContain("org-0/repo-10");
                expect(frame).toContain("[o] github");
                expect(frame).toContain("[↵] delete");
                expect(frame).toContain("↑/↓ move");
            },
        );
    });
});
