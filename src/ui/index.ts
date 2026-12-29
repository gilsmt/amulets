import {
    BoxRenderable,
    CliRenderEvents,
    InputRenderable,
    InputRenderableEvents,
    MacOSScrollAccel,
    MouseButton,
    TextRenderable,
    decodePasteBytes,
    type CliRenderer,
    type KeyEvent,
    type MouseEvent,
    type PasteEvent,
    type TerminalColors,
} from "@opentui/core";
import type { AuthSession } from "../auth.ts";
import type { Config } from "../config.ts";
import type { SortMode } from "../filter.ts";
import { shortenPath } from "../fs.ts";
import { matchLocalRepos } from "../git.ts";
import type { StarredRepo } from "../github.ts";
import { createUIActions, createUIDeps, type UIDeps } from "./actions.ts";
import { createClipboardWriter } from "./clipboard.ts";
import {
    MIN_LAYOUT_WIDTH,
    formatFooter,
    formatHeader,
    formatPromptBar,
    formatRow,
    formatStaticView,
} from "./format.ts";
import {
    clampSelection,
    createUIState,
    cycleSortMode,
    getUISnapshot,
    recomputeFilter,
    scrollViewport,
    type UIMode,
} from "./state.ts";
import {
    buildThemePalette,
    isNoColorEnabled,
    type ThemePalette,
} from "./theme.ts";

interface UIOptions {
    config: Config;
    initialSession: AuthSession | null;
    initialRepos?: StarredRepo[];
    initialQuery?: string;
    initialLocalOnly?: boolean;
    initialSortMode?: SortMode;
    refreshOnStart?: boolean;
    onExit?: () => void;
    statusTimeoutMs?: number;
    /** Optional dependency overrides for testing */
    deps?: Partial<UIDeps>;
}

interface RowCache {
    repo: StarredRepo | null;
    isSelected: boolean;
    isCloned: boolean;
    isBusy: boolean;
    width: number;
    themeGeneration: number;
    isEmpty: boolean;
}

function createRowCache(): RowCache {
    return {
        repo: null,
        isSelected: false,
        isCloned: false,
        isBusy: false,
        width: 0,
        themeGeneration: -1,
        isEmpty: false,
    };
}

function resetRowCache(cache: RowCache): void {
    cache.repo = null;
    cache.isSelected = false;
    cache.isCloned = false;
    cache.isBusy = false;
    cache.width = 0;
    cache.themeGeneration = -1;
    cache.isEmpty = false;
}

export function mountUI(renderer: CliRenderer, options: UIOptions) {
    const clipboard = createClipboardWriter(renderer);
    const deps = createUIDeps({
        copyToClipboard: clipboard.writeText,
        ...options.deps,
    });
    const primaryEditor = deps.detectEditor();
    const editorLabel = primaryEditor ? primaryEditor.label : "editor";

    const initialRepos = options.initialRepos ?? [];
    const state = createUIState(
        options.config,
        options.initialSession,
        initialRepos,
        initialRepos.length > 0
            ? matchLocalRepos(
                  deps.discoverLocalRepos(options.config.cloneDir),
                  initialRepos,
              )
            : new Map(),
    );
    if (options.initialQuery) {
        state.query = options.initialQuery;
    }
    if (options.initialLocalOnly) {
        state.localOnly = true;
    }
    if (options.initialSortMode) {
        state.sortMode = options.initialSortMode;
    }

    let theme: ThemePalette = buildThemePalette();
    let themeGeneration = 0;

    const root = new BoxRenderable(renderer, {
        id: "amulets-root",
        width: "100%",
        height: "100%",
        flexDirection: "column",
        gap: 0,
        padding: 0,
        margin: 0,
    });

    const HEADER_HEIGHT = 1;
    const PROMPT_BAR_HEIGHT = 1;
    const FOOTER_HEIGHT = 1;
    const CHROME_ROWS = HEADER_HEIGHT + PROMPT_BAR_HEIGHT + FOOTER_HEIGHT;

    const header = new TextRenderable(renderer, {
        id: "amulets-header",
        width: "100%",
        height: HEADER_HEIGHT,
        flexShrink: 0,
        wrapMode: "none",
        selectable: false,
        fg: theme.text,
        bg: theme.chromeBg,
        content: "",
    });

    const listBox = new BoxRenderable(renderer, {
        id: "amulets-list",
        width: "100%",
        flexGrow: 1,
        minHeight: 0,
        flexDirection: "column",
        gap: 0,
        padding: 0,
        margin: 0,
    });

    const promptBar = new BoxRenderable(renderer, {
        id: "amulets-prompt-bar",
        width: "100%",
        height: PROMPT_BAR_HEIGHT,
        flexShrink: 0,
        flexDirection: "row",
        gap: 0,
        backgroundColor: theme.chromeBg,
    });

    const promptPrefix = new TextRenderable(renderer, {
        id: "amulets-prompt-prefix",
        height: 1,
        flexShrink: 0,
        wrapMode: "none",
        selectable: false,
        fg: theme.text,
        content: "",
    });

    const promptInput = new InputRenderable(renderer, {
        id: "amulets-prompt-input",
        flexGrow: 1,
        value: "",
        placeholder: "",
        backgroundColor: theme.chromeBg,
        focusedBackgroundColor: theme.chromeBg,
        textColor: theme.text,
        focusedTextColor: theme.text,
        placeholderColor: theme.muted,
        cursorColor: theme.accent,
        visible: false,
    });

    const statusText = new TextRenderable(renderer, {
        id: "amulets-status-text",
        flexGrow: 1,
        height: 1,
        wrapMode: "none",
        selectable: false,
        fg: theme.text,
        content: "",
    });

    const footer = new TextRenderable(renderer, {
        id: "amulets-footer",
        width: "100%",
        height: FOOTER_HEIGHT,
        flexShrink: 0,
        wrapMode: "none",
        selectable: false,
        fg: theme.text,
        bg: theme.chromeBg,
        content: "",
    });

    promptBar.add(promptPrefix);
    promptBar.add(statusText);
    promptBar.add(promptInput);

    root.add(header);
    root.add(listBox);
    root.add(promptBar);
    root.add(footer);
    renderer.root.add(root);

    // Allocate only enough row renderables to fill the terminal height.
    const rowPool: TextRenderable[] = [];
    const rowCache: RowCache[] = [];

    function getChromeLayout(): {
        readonly showHeader: boolean;
        readonly showPrompt: boolean;
        readonly showFooter: boolean;
        readonly listRows: number;
    } {
        const height = Math.max(1, Number(renderer.height));
        if (height >= CHROME_ROWS + 1) {
            return {
                showHeader: true,
                showPrompt: true,
                showFooter: true,
                listRows: height - CHROME_ROWS,
            };
        }
        if (height === 3) {
            return {
                showHeader: true,
                showPrompt: true,
                showFooter: false,
                listRows: 1,
            };
        }
        if (height === 2) {
            return {
                showHeader: false,
                showPrompt: true,
                showFooter: false,
                listRows: 1,
            };
        }
        const promptOnly =
            state.mode.kind === "filter" ||
            state.mode.kind === "config-dir" ||
            state.mode.kind === "confirm-delete" ||
            state.mode.kind === "auth-pat";
        return {
            showHeader: false,
            showPrompt: promptOnly,
            showFooter: false,
            listRows: promptOnly ? 0 : 1,
        };
    }

    function getListHeight(): number {
        return Math.max(1, getChromeLayout().listRows);
    }

    if (
        state.query.length > 0 ||
        state.localOnly ||
        state.sortMode !== "starred"
    ) {
        recomputeFilter(state, getListHeight());
    }

    function getRendererWidth(): number {
        return Number(renderer.width);
    }

    function ensureRowPool(height: number): void {
        while (rowPool.length < height) {
            const row = new TextRenderable(renderer, {
                id: `amulets-row-${rowPool.length}`,
                width: "100%",
                height: 1,
                flexShrink: 0,
                wrapMode: "none",
                selectable: false,
                fg: theme.text,
                bg: theme.rowBg,
                content: "",
            });
            listBox.add(row);
            rowPool.push(row);
            rowCache.push(createRowCache());
        }
        while (rowPool.length > height) {
            const removed = rowPool.pop();
            rowCache.pop();
            if (removed) {
                listBox.remove(removed);
                removed.destroy();
            }
        }
    }

    function applyTheme(colors: TerminalColors): void {
        if (state.destroyed) return;
        theme = buildThemePalette(colors);
        themeGeneration++;

        header.fg = theme.text;
        header.bg = theme.chromeBg;
        promptBar.backgroundColor = theme.chromeBg;
        promptPrefix.fg = theme.text;
        statusText.fg = theme.text;
        footer.fg = theme.text;
        footer.bg = theme.chromeBg;

        promptInput.backgroundColor = theme.chromeBg;
        promptInput.focusedBackgroundColor = theme.chromeBg;
        promptInput.textColor = theme.text;
        promptInput.focusedTextColor = theme.text;
        promptInput.placeholderColor = theme.muted;
        promptInput.cursorColor = theme.accent;

        for (let i = 0; i < rowPool.length; i++) {
            const row = rowPool[i];
            const cache = rowCache[i];
            if (!row || !cache) continue;
            row.fg = theme.text;
            resetRowCache(cache);
        }
        render();
    }

    function renderPromptBar(): void {
        const formatted = formatPromptBar(
            state,
            getRendererWidth(),
            editorLabel,
            theme,
        );
        promptPrefix.visible = formatted.prefix !== "";
        promptInput.visible = formatted.showInput;
        statusText.visible = !formatted.showInput;
        promptPrefix.content = formatted.prefix;
        if (formatted.showInput) {
            promptInput.placeholder = formatted.placeholder;
        } else {
            statusText.content = formatted.status;
        }
    }

    function renderList(listRows: number): void {
        const width = Math.max(MIN_LAYOUT_WIDTH, getRendererWidth());
        ensureRowPool(listRows);
        if (listRows === 0) return;

        const staticLines = formatStaticView(state, theme, listRows);
        if (staticLines) {
            for (let i = 0; i < listRows; i++) {
                const row = rowPool[i];
                const cache = rowCache[i];
                if (!row || !cache) continue;
                row.bg = theme.rowBg;
                row.content = staticLines[i] ?? "";
                resetRowCache(cache);
            }
            return;
        }

        for (let i = 0; i < listRows; i++) {
            const row = rowPool[i];
            const cache = rowCache[i];
            if (!row || !cache) continue;

            const listIdx = state.scrollOffset + i;
            const repoIdx = state.filteredIndices[listIdx];
            const repo =
                repoIdx !== undefined ? state.repos[repoIdx] : undefined;

            if (!repo) {
                if (
                    !cache.isEmpty ||
                    cache.themeGeneration !== themeGeneration
                ) {
                    row.bg = theme.rowBg;
                    row.content = "";
                    cache.repo = null;
                    cache.isEmpty = true;
                    cache.themeGeneration = themeGeneration;
                }
                continue;
            }

            const isSelected = listIdx === state.selectedIdx;
            const isCloned = state.localRepos.has(repo.fullName);
            const isBusy = state.busyRepos.has(repo.fullName);

            if (
                cache.isEmpty ||
                cache.repo !== repo ||
                cache.isSelected !== isSelected ||
                cache.isCloned !== isCloned ||
                cache.isBusy !== isBusy ||
                cache.width !== width ||
                cache.themeGeneration !== themeGeneration
            ) {
                row.bg = isSelected ? theme.selectedBg : theme.rowBg;
                row.content = formatRow(repo, {
                    isSelected,
                    isCloned,
                    isBusy,
                    width,
                    theme,
                });
                cache.repo = repo;
                cache.isSelected = isSelected;
                cache.isCloned = isCloned;
                cache.isBusy = isBusy;
                cache.width = width;
                cache.themeGeneration = themeGeneration;
                cache.isEmpty = false;
            }
        }
    }

    function render(): void {
        if (state.destroyed) return;
        const layout = getChromeLayout();
        const width = getRendererWidth();
        header.visible = layout.showHeader;
        listBox.visible = layout.listRows > 0;
        promptBar.visible = layout.showPrompt;
        footer.visible = layout.showFooter;

        clampSelection(state, Math.max(1, layout.listRows));
        if (layout.showHeader) {
            header.content = formatHeader(state, width, theme);
        }
        renderList(layout.listRows);
        if (layout.showPrompt) {
            renderPromptBar();
        }
        if (layout.showFooter) {
            footer.content = formatFooter(state, width, editorLabel, theme);
        }
    }

    function setMode(next: UIMode): void {
        const wasInput =
            state.mode.kind === "filter" || state.mode.kind === "config-dir";
        const isInput = next.kind === "filter" || next.kind === "config-dir";

        if (wasInput && !isInput) {
            promptInput.blur();
        }
        state.mode = next;
        if (next.kind === "filter") {
            promptInput.value = state.query;
        } else if (next.kind === "config-dir") {
            promptInput.value = shortenPath(state.config.cloneDir);
        }

        render();
        if (isInput) {
            promptInput.focus();
        }
    }

    function requestExit(): void {
        if (actions.cancelActiveGitOps()) return;
        actions.abortAll();
        if (options.onExit) {
            options.onExit();
        } else {
            renderer.destroy();
        }
    }

    const actions = createUIActions({
        state,
        deps,
        primaryEditor,
        terminalHooks: {
            suspend: () => renderer.suspend(),
            resume: () => renderer.resume(),
        },
        statusTimeoutMs: options.statusTimeoutMs,
        getListHeight,
        setMode,
        render,
        renderPromptBar,
    });

    const onInputChange = (value: string) => {
        if (state.mode.kind === "filter") {
            state.query = value;
            recomputeFilter(state, getListHeight());
            render();
        }
    };

    const onInputEnter = (value: string) => {
        if (state.mode.kind === "filter") {
            if (value !== state.query) {
                state.query = value;
                recomputeFilter(state, getListHeight());
            }
            setMode({ kind: "browse" });
            return;
        }
        if (state.mode.kind === "config-dir") {
            actions.saveCloneDir(value);
        }
    };

    const onPaste = (event: PasteEvent) => {
        if (state.destroyed || state.mode.kind !== "auth-pat") return;
        event.stopPropagation();
        const text = decodePasteBytes(event.bytes).replace(/\s+/g, "");
        if (text.length === 0) return;
        state.mode = { kind: "auth-pat", token: state.mode.token + text };
        renderPromptBar();
    };

    function cancelDeviceFlow(): void {
        actions.cancelPendingAuth();
        actions.assignStatus("Device login cancelled.", "normal");
        setMode({ kind: "browse" });
    }

    function cancelFilter(): void {
        state.query = "";
        promptInput.value = "";
        recomputeFilter(state, getListHeight());
        setMode({ kind: "browse" });
    }

    function cancelConfirmDelete(): void {
        actions.assignStatus("Delete cancelled.", "normal");
        setMode({ kind: "browse" });
    }

    function handleCtrlC(): void {
        switch (state.mode.kind) {
            case "browse":
                requestExit();
                return;
            case "filter":
                cancelFilter();
                return;
            case "confirm-delete":
                cancelConfirmDelete();
                return;
            case "auth-device":
                cancelDeviceFlow();
                return;
            case "auth":
                actions.cancelPendingAuth();
                setMode({ kind: "browse" });
                return;
            default:
                setMode({ kind: "browse" });
        }
    }

    function handlePatKey(key: KeyEvent): void {
        if (state.mode.kind !== "auth-pat") return;
        if (key.name === "escape") {
            setMode({ kind: "browse" });
        } else if (key.name === "return") {
            void actions.loginWithPat(state.mode.token);
        } else if (key.name === "backspace") {
            state.mode = {
                kind: "auth-pat",
                token: state.mode.token.slice(0, -1),
            };
            renderPromptBar();
        } else if (
            !key.ctrl &&
            !key.meta &&
            key.sequence.length > 0 &&
            key.sequence > " " &&
            key.sequence !== "\u007f" &&
            key.sequence !== "\b"
        ) {
            state.mode = {
                kind: "auth-pat",
                token: state.mode.token + key.sequence,
            };
            renderPromptBar();
        }
    }

    function handleConfirmDeleteKey(key: KeyEvent): void {
        if (key.meta || key.ctrl) return;
        if (key.name === "y" || key.name === "return") {
            void actions.confirmDelete();
        } else if (key.name === "n" || key.name === "escape") {
            cancelConfirmDelete();
        }
    }

    function handleAuthMenuKey(key: KeyEvent): void {
        if (key.meta || key.ctrl) return;
        switch (key.name) {
            case "escape":
            case "q":
                actions.cancelPendingAuth();
                setMode({ kind: "browse" });
                break;
            case "1":
            case "g":
                void actions.loginWithGh();
                break;
            case "2":
            case "d":
                void actions.startDeviceFlow();
                break;
            case "3":
            case "t":
                actions.cancelPendingAuth();
                setMode({ kind: "auth-pat", token: "" });
                break;
            case "4":
            case "x":
                actions.signOut();
                break;
        }
    }

    function handleInputModeKey(key: KeyEvent): void {
        if (key.meta || key.ctrl) return;
        if (key.name === "escape") {
            key.stopPropagation();
            if (state.mode.kind === "filter") {
                cancelFilter();
            } else {
                setMode({ kind: "browse" });
            }
            return;
        }
        if (
            state.mode.kind === "filter" &&
            (key.name === "up" || key.name === "down")
        ) {
            key.stopPropagation();
            state.selectedIdx += key.name === "down" ? 1 : -1;
            render();
        }
    }

    function moveSelection(delta: number): void {
        const prevIdx = state.selectedIdx;
        const hadStatus = state.status !== null;
        state.selectedIdx += delta;
        clampSelection(state, getListHeight());
        actions.clearStatus();
        if (state.selectedIdx !== prevIdx || hadStatus) {
            render();
        }
    }

    function handleBrowseKey(key: KeyEvent): void {
        if (key.meta) return;
        const pageStep = Math.max(1, getListHeight() - 2);
        if (key.ctrl) {
            if (key.name === "d") {
                key.stopPropagation();
                moveSelection(pageStep);
            } else if (key.name === "u") {
                key.stopPropagation();
                moveSelection(-pageStep);
            }
            return;
        }

        if (key.name === "q") {
            key.stopPropagation();
            requestExit();
        } else if (key.name === "escape") {
            key.stopPropagation();
            if (actions.cancelActiveGitOps()) return;
            if (state.query.length > 0 || state.localOnly) {
                state.query = "";
                state.localOnly = false;
                actions.clearStatus();
                recomputeFilter(state, getListHeight());
                render();
            } else {
                requestExit();
            }
        } else if (key.name === "j" || key.name === "down") {
            key.stopPropagation();
            moveSelection(1);
        } else if (key.name === "k" || key.name === "up") {
            key.stopPropagation();
            moveSelection(-1);
        } else if (key.name === "pagedown") {
            key.stopPropagation();
            moveSelection(pageStep);
        } else if (key.name === "pageup") {
            key.stopPropagation();
            moveSelection(-pageStep);
        } else if (key.name === "g") {
            key.stopPropagation();
            const target = key.shift
                ? Math.max(0, state.filteredIndices.length - 1)
                : 0;
            moveSelection(target - state.selectedIdx);
        } else if (key.name === "e") {
            key.stopPropagation();
            actions.openSelectedInEditor();
        } else if (key.name === "o") {
            key.stopPropagation();
            actions.openSelectedInBrowser();
        } else if (key.name === "y") {
            key.stopPropagation();
            actions.copySelected();
        } else if (key.name === "u") {
            key.stopPropagation();
            void actions.pullSelected();
        } else if (key.name === "return" || key.name === "space") {
            key.stopPropagation();
            void actions.cloneOrRequestDelete();
        } else if (key.name === "/" || key.sequence === "/") {
            key.stopPropagation();
            actions.clearStatus();
            setMode({ kind: "filter" });
        } else if (key.name === "l") {
            key.stopPropagation();
            state.localOnly = !state.localOnly;
            actions.clearStatus();
            recomputeFilter(state, getListHeight());
            render();
        } else if (key.name === "s") {
            key.stopPropagation();
            state.sortMode = cycleSortMode(state.sortMode);
            actions.clearStatus();
            recomputeFilter(state, getListHeight());
            render();
        } else if (key.name === "c") {
            key.stopPropagation();
            actions.clearStatus();
            setMode({ kind: "config-dir" });
        } else if (key.name === "p") {
            key.stopPropagation();
            actions.toggleProtocol();
        } else if (key.name === "a") {
            key.stopPropagation();
            void actions.openAuthMenu();
        }
    }

    const onKeyPress = (key: KeyEvent) => {
        if (state.destroyed) return;

        if (key.ctrl && key.name === "c") {
            key.stopPropagation();
            handleCtrlC();
            return;
        }

        switch (state.mode.kind) {
            case "auth-pat":
                key.stopPropagation();
                handlePatKey(key);
                return;
            case "confirm-delete":
                key.stopPropagation();
                handleConfirmDeleteKey(key);
                return;
            case "auth":
                key.stopPropagation();
                handleAuthMenuKey(key);
                return;
            case "auth-device":
                key.stopPropagation();
                if (!key.meta && !key.ctrl && key.name === "escape") {
                    cancelDeviceFlow();
                }
                return;
            case "filter":
            case "config-dir":
                handleInputModeKey(key);
                return;
            default:
                handleBrowseKey(key);
        }
    };

    const scrollAccel = new MacOSScrollAccel({
        A: 0.65,
        tau: 3.5,
        maxMultiplier: 5,
    });
    let scrollAccumulator = 0;
    let lastScrollDir: "up" | "down" | null = null;

    function isListInteractive(): boolean {
        return state.mode.kind === "browse" || state.mode.kind === "filter";
    }

    const onMouseScroll = (event: MouseEvent) => {
        if (state.destroyed || !isListInteractive() || !event.scroll) return;
        const { direction, delta } = event.scroll;
        if (direction !== "up" && direction !== "down") return;

        event.stopPropagation();
        if (lastScrollDir !== direction) {
            lastScrollDir = direction;
            scrollAccumulator = 0;
            scrollAccel.reset();
        }

        const sign = direction === "down" ? 1 : -1;
        scrollAccumulator += sign * (delta || 1) * scrollAccel.tick();
        const step = Math.trunc(scrollAccumulator);
        if (step === 0) return;
        scrollAccumulator -= step;

        const moved = scrollViewport(state, getListHeight(), step);
        if (!moved) {
            scrollAccumulator = 0;
            return;
        }
        if (state.mode.kind === "browse") {
            actions.clearStatus();
        }
        render();
    };

    const onListMouseDown = (event: MouseEvent) => {
        if (
            state.destroyed ||
            !isListInteractive() ||
            event.button !== MouseButton.LEFT
        ) {
            return;
        }
        const clickedRow = event.y - listBox.y;
        const targetIdx = state.scrollOffset + clickedRow;
        if (targetIdx < 0 || targetIdx >= state.filteredIndices.length) return;

        event.stopPropagation();
        const changed =
            targetIdx !== state.selectedIdx ||
            (state.mode.kind === "browse" && state.status !== null);
        state.selectedIdx = targetIdx;
        if (state.mode.kind === "browse") {
            actions.clearStatus();
        }
        if (changed) {
            render();
        }
    };

    let wasBlurred = false;
    const onBlur = () => {
        wasBlurred = true;
    };
    const onFocus = () => {
        if (!wasBlurred) return;
        wasBlurred = false;
        actions.refreshOnFocus();
    };

    root.onMouseScroll = onMouseScroll;
    listBox.onMouseDown = onListMouseDown;

    promptInput.on(InputRenderableEvents.INPUT, onInputChange);
    promptInput.on(InputRenderableEvents.ENTER, onInputEnter);
    renderer.keyInput.on("keypress", onKeyPress);
    renderer.keyInput.on("paste", onPaste);
    renderer.on("resize", render);
    renderer.on(CliRenderEvents.BLUR, onBlur);
    renderer.on(CliRenderEvents.FOCUS, onFocus);
    renderer.on(CliRenderEvents.PALETTE, applyTheme);

    const cleanup = () => {
        if (state.destroyed) return;
        state.destroyed = true;
        if (state.mode.kind === "auth-pat") {
            state.mode = { kind: "browse" };
        }
        actions.abortAll();
        clipboard.dispose();
        renderer.off("destroy", cleanup);
        renderer.keyInput.off("keypress", onKeyPress);
        renderer.keyInput.off("paste", onPaste);
        renderer.off("resize", render);
        renderer.off(CliRenderEvents.BLUR, onBlur);
        renderer.off(CliRenderEvents.FOCUS, onFocus);
        renderer.off(CliRenderEvents.PALETTE, applyTheme);
        promptInput.off(InputRenderableEvents.INPUT, onInputChange);
        promptInput.off(InputRenderableEvents.ENTER, onInputEnter);
        root.onMouseScroll = undefined;
        listBox.onMouseDown = undefined;
    };
    renderer.once("destroy", cleanup);

    // Render immediately with ANSI defaults, then apply surface tints if OSC palette queries respond.
    render();
    if (!isNoColorEnabled()) {
        void renderer
            .getPalette({ size: 16, timeout: 400 })
            .then(applyTheme)
            .catch(() => {
                // Headless/test renderer or terminal without OSC palette support.
            });
    }

    if (state.session && (options.refreshOnStart || state.repos.length === 0)) {
        void actions.startSync();
    }

    return {
        getState: () => getUISnapshot(state),
        render,
        cleanup,
    };
}
