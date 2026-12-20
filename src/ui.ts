import {
    BoxRenderable,
    InputRenderable,
    InputRenderableEvents,
    TextRenderable,
    bold,
    decodePasteBytes,
    dim,
    fg,
    t,
    type CliRenderer,
    type KeyEvent,
    type PasteEvent,
    type StyledText,
} from "@opentui/core";
import {
    deleteKeychainToken,
    fetchViewerLogin,
    isGhAvailable,
    pollDeviceToken,
    readGhToken,
    requestDeviceCode,
    resolveClientId,
    saveKeychainToken,
} from "./auth.ts";
import {
    expandPath,
    formatShortPath,
    getRepoTargetPath,
    saveConfig,
} from "./config.ts";
import { detectEditor, openInEditor, type EditorCommand } from "./editor.ts";
import { filterRepos } from "./filter.ts";
import {
    cloneRepo,
    deleteClonedRepo,
    fetchAllStarredRepos,
    isRepoCloned,
    loadStarCache,
    saveStarCache,
    scanClonedRepos,
} from "./github.ts";
import type {
    AppConfig,
    AuthSession,
    DeviceCodeResponse,
    StarredRepo,
} from "./types.ts";

type UIMode =
    | { kind: "browse" }
    | { kind: "filter" }
    | { kind: "confirm-delete"; repo: StarredRepo; targetPath: string }
    | { kind: "config-dir" }
    | { kind: "auth"; ghAvailable: boolean; hasClientId: boolean }
    | { kind: "auth-pat" }
    | { kind: "auth-device"; device: DeviceCodeResponse };

interface AmuletsUIOptions {
    config: AppConfig;
    initialSession: AuthSession | null;
    initialRepos?: StarredRepo[];
    refreshOnStart?: boolean;
    onExit?: () => void;
    /** Optional dependency hooks for testing */
    deps?: {
        fetchStars?: typeof fetchAllStarredRepos;
        cloneRepo?: typeof cloneRepo;
        deleteClonedRepo?: typeof deleteClonedRepo;
        scanClonedRepos?: typeof scanClonedRepos;
        isRepoCloned?: typeof isRepoCloned;
        saveConfig?: typeof saveConfig;
        isGhAvailable?: typeof isGhAvailable;
        detectEditor?: () => EditorCommand | null;
        openInEditor?: typeof openInEditor;
    };
}

const ROW_BG_SELECTED = "#1e293b";
const ROW_BG_NORMAL = "transparent";
const HEADER_BG = "#0f172a";
const FOOTER_BG = "#0f172a";
const PROMPT_BG = "#111827";
const ACCENT = "#38bdf8";
const GREEN = "#4ade80";
const YELLOW = "#facc15";
const RED = "#f87171";
const MUTED = "#94a3b8";
const TEXT = "#e2e8f0";

function formatStars(count: number): string {
    if (count >= 1000) {
        return `${(count / 1000).toFixed(count >= 10000 ? 0 : 1)}k`;
    }
    return String(count);
}

function truncate(str: string, maxWidth: number): string {
    if (maxWidth <= 0) return "";
    if (Bun.stringWidth(str) <= maxWidth) return str;
    if (maxWidth === 1) return "…";
    let out = "";
    let width = 0;
    for (const ch of str) {
        const chWidth = Bun.stringWidth(ch);
        if (width + chWidth > maxWidth - 1) break;
        out += ch;
        width += chWidth;
    }
    return `${out}…`;
}

function padEnd(str: string, targetWidth: number): string {
    const truncated = truncate(str, targetWidth);
    const width = Bun.stringWidth(truncated);
    return width >= targetWidth
        ? truncated
        : truncated + " ".repeat(targetWidth - width);
}

function padStart(str: string, targetWidth: number): string {
    const truncated = truncate(str, targetWidth);
    const width = Bun.stringWidth(truncated);
    return width >= targetWidth
        ? truncated
        : " ".repeat(targetWidth - width) + truncated;
}

function safeTargetPath(
    cloneDir: string,
    repo: Pick<StarredRepo, "owner" | "name">,
): string | null {
    try {
        return getRepoTargetPath(cloneDir, repo.owner, repo.name);
    } catch {
        return null;
    }
}

function errorMessage(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

export function mountAmuletsUI(
    renderer: CliRenderer,
    options: AmuletsUIOptions,
) {
    const deps = {
        fetchStars: options.deps?.fetchStars ?? fetchAllStarredRepos,
        cloneRepo: options.deps?.cloneRepo ?? cloneRepo,
        deleteClonedRepo: options.deps?.deleteClonedRepo ?? deleteClonedRepo,
        scanClonedRepos: options.deps?.scanClonedRepos ?? scanClonedRepos,
        isRepoCloned: options.deps?.isRepoCloned ?? isRepoCloned,
        saveConfig: options.deps?.saveConfig ?? saveConfig,
        isGhAvailable: options.deps?.isGhAvailable ?? isGhAvailable,
        detectEditor: options.deps?.detectEditor ?? detectEditor,
        openInEditor: options.deps?.openInEditor ?? openInEditor,
    };

    const primaryEditor = deps.detectEditor();
    const editorLabel = primaryEditor ? primaryEditor.label : "editor";

    let config: AppConfig = { ...options.config };
    let session: AuthSession | null = options.initialSession;
    let repos: StarredRepo[] = options.initialRepos
        ? [...options.initialRepos]
        : [];
    let clonedSet: Set<string> = deps.scanClonedRepos(config.cloneDir, repos);
    let query = "";
    let filteredIndices: number[] = filterRepos(repos, query);
    let selectedIdx = 0;
    let scrollOffset = 0;
    let mode: UIMode = { kind: "browse" };
    let patToken = "";
    let syncing = false;
    let syncProgress = "";
    const busyRepos = new Set<string>();
    let statusMessage = "";
    let statusTone: "normal" | "ok" | "warn" | "error" = "normal";
    let syncAbort: AbortController | null = null;
    let deviceAbort: AbortController | null = null;
    let destroyed = false;
    // Bumped whenever clonedSet changes outside of a sync, so an in-flight
    // sync cannot overwrite those local changes with its older snapshot.
    let cloneStateVersion = 0;
    // Bumped on every login attempt, cancellation, or logout so stale async
    // auth completions can never save a token or sign the user back in.
    let authAttemptId = 0;

    // Root layout: dense, zero-gap terminal shell
    const root = new BoxRenderable(renderer, {
        id: "amulets-root",
        width: "100%",
        height: "100%",
        flexDirection: "column",
        gap: 0,
        padding: 0,
        margin: 0,
    });

    const header = new TextRenderable(renderer, {
        id: "amulets-header",
        width: "100%",
        height: 1,
        flexShrink: 0,
        wrapMode: "none",
        bg: HEADER_BG,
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
        height: 1,
        flexShrink: 0,
        flexDirection: "row",
        gap: 0,
        backgroundColor: PROMPT_BG,
    });

    const promptPrefix = new TextRenderable(renderer, {
        id: "amulets-prompt-prefix",
        height: 1,
        flexShrink: 0,
        wrapMode: "none",
        content: "",
    });

    const promptInput = new InputRenderable(renderer, {
        id: "amulets-prompt-input",
        flexGrow: 1,
        value: "",
        placeholder: "",
        backgroundColor: PROMPT_BG,
        focusedBackgroundColor: PROMPT_BG,
        textColor: TEXT,
        placeholderColor: MUTED,
        cursorColor: ACCENT,
        visible: false,
    });

    const statusText = new TextRenderable(renderer, {
        id: "amulets-status-text",
        flexGrow: 1,
        height: 1,
        wrapMode: "none",
        content: "",
    });

    const footer = new TextRenderable(renderer, {
        id: "amulets-footer",
        width: "100%",
        height: 1,
        flexShrink: 0,
        wrapMode: "none",
        bg: FOOTER_BG,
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

    // Manual viewport windowing pool: only allocate rows that fit in terminal height
    const rowPool: TextRenderable[] = [];

    function getListHeight(): number {
        return Math.max(1, renderer.height - 3);
    }

    function ensureRowPool(height: number): void {
        while (rowPool.length < height) {
            const row = new TextRenderable(renderer, {
                id: `amulets-row-${rowPool.length}`,
                width: "100%",
                height: 1,
                flexShrink: 0,
                wrapMode: "none",
                content: "",
            });
            listBox.add(row);
            rowPool.push(row);
        }
        while (rowPool.length > height) {
            const removed = rowPool.pop();
            if (removed) {
                listBox.remove(removed);
                removed.destroy();
            }
        }
    }

    function setStatus(
        msg: string,
        tone: "normal" | "ok" | "warn" | "error" = "normal",
    ): void {
        statusMessage = msg;
        statusTone = tone;
        render();
    }

    function clampSelection(): void {
        const filteredCount = filteredIndices.length;
        if (filteredCount === 0) {
            selectedIdx = 0;
            scrollOffset = 0;
            return;
        }
        if (selectedIdx >= filteredCount) selectedIdx = filteredCount - 1;
        if (selectedIdx < 0) selectedIdx = 0;

        const listHeight = getListHeight();
        if (selectedIdx < scrollOffset) {
            scrollOffset = selectedIdx;
        } else if (selectedIdx >= scrollOffset + listHeight) {
            scrollOffset = selectedIdx - listHeight + 1;
        }
        const maxScroll = Math.max(0, filteredCount - listHeight);
        if (scrollOffset > maxScroll) scrollOffset = maxScroll;
        if (scrollOffset < 0) scrollOffset = 0;
    }

    function getSelectedRepo(): StarredRepo | null {
        const repoIdx = filteredIndices[selectedIdx];
        if (repoIdx === undefined) return null;
        return repos[repoIdx] ?? null;
    }

    function recomputeFilter(): void {
        filteredIndices = filterRepos(repos, query);
        selectedIdx = 0;
        scrollOffset = 0;
        clampSelection();
    }

    function formatRow(
        repo: StarredRepo,
        isSelected: boolean,
        width: number,
    ): StyledText {
        const isCloned = clonedSet.has(repo.fullName);
        const isBusy = busyRepos.has(repo.fullName);
        const cursor = isSelected ? "❯ " : "  ";
        const marker = isBusy ? "◌ " : isCloned ? "● " : "  ";
        const markerColor = isBusy ? YELLOW : isCloned ? GREEN : MUTED;

        // Responsive column widths for shell-like density
        const fixedPrefix = 4;
        const showLang = width >= 64;
        const showStars = width >= 50;
        const langWidth = showLang ? 12 : 0;
        const starsWidth = showStars ? 7 : 0;
        const nameWidth = Math.min(
            36,
            Math.max(
                18,
                Math.floor(
                    (width - fixedPrefix - langWidth - starsWidth) * 0.45,
                ),
            ),
        );
        const gaps = (showLang ? 1 : 0) + (showStars ? 1 : 0) + 1;
        const descWidth = Math.max(
            0,
            width - fixedPrefix - nameWidth - langWidth - starsWidth - gaps,
        );

        const nameCol = padEnd(repo.fullName, nameWidth);
        const langCol = showLang
            ? ` ${padEnd(repo.language || "-", langWidth)}`
            : "";
        const starsCol = showStars
            ? ` ${padStart(`★${formatStars(repo.stars)}`, starsWidth)}`
            : "";
        const descCol =
            descWidth > 4
                ? ` ${truncate(repo.description.replace(/\s+/g, " "), descWidth)}`
                : "";

        return t`${fg(isSelected ? ACCENT : MUTED)(cursor)}${fg(markerColor)(marker)}${
            isSelected ? bold(fg(TEXT)(nameCol)) : fg(TEXT)(nameCol)
        }${fg(MUTED)(langCol)}${fg(YELLOW)(starsCol)}${dim(fg(MUTED)(descCol))}`;
    }

    function renderHeader(): void {
        const width = Math.max(20, renderer.width);
        const userPart = session ? `@${session.login}` : "signed out";
        const countPart =
            filteredIndices.length === repos.length
                ? `${repos.length}`
                : `${filteredIndices.length}/${repos.length}`;
        const localPart = `${clonedSet.size} local`;
        const dirPart = `${formatShortPath(config.cloneDir)} (${config.protocol})`;
        const syncPart = syncing ? ` · syncing ${syncProgress}` : "";
        const rightMeta = ` ${countPart} ★ · ${localPart} · ${dirPart}${syncPart}`;
        const leftMeta = ` amulets · ${userPart}`;
        const remaining = width - leftMeta.length - rightMeta.length;
        const spacer = remaining > 0 ? " ".repeat(remaining) : " ";

        header.content = t`${bold(fg(ACCENT)(" amulets"))}${dim(fg(MUTED)(" · "))}${fg(session ? GREEN : YELLOW)(userPart)}${fg(MUTED)(truncate(spacer + rightMeta, Math.max(0, width - leftMeta.length)))}`;
    }

    function renderStaticLines(
        lines: Array<string | StyledText>,
        listHeight: number,
    ): void {
        for (let i = 0; i < listHeight; i++) {
            const row = rowPool[i];
            if (!row) continue;
            row.bg = ROW_BG_NORMAL;
            row.content = lines[i] ?? "";
        }
    }

    function renderList(listHeight: number): void {
        const width = Math.max(20, renderer.width);
        ensureRowPool(listHeight);

        if (mode.kind === "auth") {
            renderStaticLines(
                [
                    "",
                    t`  ${bold(fg(ACCENT)("GitHub Authentication"))}`,
                    "",
                    t`  Current: ${session ? fg(GREEN)(`@${session.login} (${session.source})`) : fg(YELLOW)("not signed in")}`,
                    "",
                    t`  ${bold(fg(TEXT)("[1 / g]"))} Use GitHub CLI token (${mode.ghAvailable ? fg(GREEN)("gh detected") : fg(MUTED)("gh not found")})`,
                    t`  ${bold(fg(TEXT)("[2 / d]"))} OAuth Device Flow (${mode.hasClientId ? fg(GREEN)("client_id configured") : fg(YELLOW)("set AMULETS_GITHUB_CLIENT_ID")})`,
                    t`  ${bold(fg(TEXT)("[3 / t]"))} Enter Personal Access Token (saved in OS Keychain)`,
                    t`  ${bold(fg(TEXT)("[4 / x]"))} Sign out (remove stored Keychain token)`,
                    "",
                    t`  ${dim(fg(MUTED)("Esc to cancel"))}`,
                ],
                listHeight,
            );
            return;
        }

        if (mode.kind === "auth-device") {
            renderStaticLines(
                [
                    "",
                    t`  ${bold(fg(ACCENT)("GitHub Device Flow"))}`,
                    "",
                    t`  1. Open:  ${bold(fg(TEXT)(mode.device.verification_uri))}`,
                    t`  2. Code:  ${bold(fg(GREEN)(mode.device.user_code))}`,
                    "",
                    t`  ${dim(fg(MUTED)("Waiting for browser authorization… (Esc to cancel)"))}`,
                ],
                listHeight,
            );
            return;
        }

        if (!session && repos.length === 0) {
            renderStaticLines(
                [
                    "",
                    t`  ${bold(fg(YELLOW)("Not signed in to GitHub."))}`,
                    "",
                    t`  Press ${bold(fg(ACCENT)("a"))} to authenticate via gh CLI, Device Flow, or PAT.`,
                ],
                listHeight,
            );
            return;
        }

        if (filteredIndices.length === 0) {
            const emptyMsg = syncing
                ? t`  ${dim(fg(MUTED)("Fetching starred repositories…"))}`
                : query.length > 0
                  ? t`  ${dim(fg(MUTED)(`No starred repositories match "${query}"`))}`
                  : t`  ${dim(fg(MUTED)("No starred repositories found."))}`;
            renderStaticLines(["", emptyMsg], listHeight);
            return;
        }

        for (let i = 0; i < listHeight; i++) {
            const row = rowPool[i];
            if (!row) continue;
            const listIdx = scrollOffset + i;
            const repoIdx = filteredIndices[listIdx];
            const repo = repoIdx !== undefined ? repos[repoIdx] : undefined;
            if (!repo) {
                row.bg = ROW_BG_NORMAL;
                row.content = "";
                continue;
            }
            const isSelected = listIdx === selectedIdx;
            row.bg = isSelected ? ROW_BG_SELECTED : ROW_BG_NORMAL;
            row.content = formatRow(repo, isSelected, width);
        }
    }

    function renderPromptBar(): void {
        const isInputMode =
            mode.kind === "filter" || mode.kind === "config-dir";
        promptInput.visible = isInputMode;
        statusText.visible = !isInputMode;

        if (mode.kind === "filter") {
            promptPrefix.content = t`${bold(fg(ACCENT)(" / "))}`;
            promptInput.placeholder =
                "filter by owner/repo, language, or description";
            return;
        }
        if (mode.kind === "config-dir") {
            promptPrefix.content = t`${bold(fg(ACCENT)(" dir: "))}`;
            promptInput.placeholder = "~/Downloads";
            return;
        }
        if (mode.kind === "auth-pat") {
            promptPrefix.content = t`${bold(fg(ACCENT)(" token: "))}`;
            const hint = " hidden · ↵ save · esc cancel";
            const maxBullets = Math.max(1, renderer.width - 9 - hint.length);
            const bullets = "•".repeat(Math.min(patToken.length, maxBullets));
            statusText.content =
                patToken.length > 0
                    ? t`${fg(TEXT)(bullets)}${dim(fg(MUTED)(hint))}`
                    : t`${dim(fg(MUTED)("paste or type token (hidden) · ↵ save · esc cancel"))}`;
            return;
        }
        if (mode.kind === "confirm-delete") {
            promptPrefix.content = t`${bold(fg(RED)(" delete "))}`;
            statusText.content = t`${fg(TEXT)(truncate(formatShortPath(mode.targetPath), Math.max(10, renderer.width - 36)))}${fg(RED)("? [y/↵] yes  [n/esc] no")}`;
            return;
        }

        promptPrefix.content =
            query.length > 0 ? t`${fg(ACCENT)(` /${query} `)}` : "";
        const toneColor =
            statusTone === "ok"
                ? GREEN
                : statusTone === "warn"
                  ? YELLOW
                  : statusTone === "error"
                    ? RED
                    : MUTED;
        const selectedRepo = getSelectedRepo();
        if (!statusMessage && selectedRepo) {
            const target = safeTargetPath(config.cloneDir, selectedRepo);
            if (!target) {
                statusText.content = t`${fg(RED)(truncate(` invalid repository path: ${selectedRepo.fullName}`, Math.max(10, renderer.width)))}`;
                return;
            }
            if (clonedSet.has(selectedRepo.fullName)) {
                const maxPrefix = Math.max(10, renderer.width - 36);
                const prefix = truncate(
                    ` ● ${formatShortPath(target)}`,
                    maxPrefix,
                );
                statusText.content = t`${fg(GREEN)(prefix)}  ${bold(fg(ACCENT)(`[e] open in ${editorLabel}`))}  ${dim(fg(MUTED)("[↵] delete"))}`;
                return;
            }
            statusText.content = t`${fg(MUTED)(truncate(` press enter/space to clone → ${formatShortPath(target)}`, Math.max(10, renderer.width - (query.length > 0 ? query.length + 4 : 0))))}`;
            return;
        }
        statusText.content = t`${fg(toneColor)(truncate(` ${statusMessage}`, Math.max(10, renderer.width - (query.length > 0 ? query.length + 4 : 0))))}`;
    }

    function renderFooter(): void {
        const selectedRepo = getSelectedRepo();
        const isSelectedCloned = selectedRepo
            ? clonedSet.has(selectedRepo.fullName)
            : false;
        const hints = (() => {
            switch (mode.kind) {
                case "filter":
                    return " ↵ keep · ↑/↓ move · esc clear";
                case "confirm-delete":
                    return " y/↵ confirm delete · n/esc cancel";
                case "config-dir":
                    return " ↵ save directory · esc cancel";
                case "auth":
                    return " 1/g gh · 2/d device · 3/t pat · 4/x logout · esc back";
                case "auth-pat":
                    return " ↵ save token to keychain · esc cancel";
                case "auth-device":
                    return " waiting for GitHub · esc cancel";
                default:
                    return isSelectedCloned
                        ? ` ↑/↓ j/k move · e open in ${editorLabel} · ↵/␣ delete · / filter · c dir · p proto · r sync · a auth · q quit`
                        : " ↑/↓ j/k move · ↵/␣ clone · / filter · c dir · p proto · r sync · a auth · q quit";
            }
        })();
        footer.content = t`${dim(fg(MUTED)(truncate(hints, Math.max(10, renderer.width))))}`;
    }

    function render(): void {
        if (destroyed) return;
        clampSelection();
        renderHeader();
        renderList(getListHeight());
        renderPromptBar();
        renderFooter();
    }

    function exitInputMode(): void {
        promptInput.blur();
        if (mode.kind === "auth-pat") {
            patToken = "";
        }
        mode = { kind: "browse" };
        render();
    }

    function openFilterMode(): void {
        mode = { kind: "filter" };
        promptInput.value = query;
        render();
        promptInput.focus();
    }

    function openConfigDirMode(): void {
        mode = { kind: "config-dir" };
        promptInput.value = formatShortPath(config.cloneDir);
        render();
        promptInput.focus();
    }

    async function openAuthMenu(): Promise<void> {
        const hasClientId = resolveClientId(config.clientId) !== null;
        mode = { kind: "auth", ghAvailable: false, hasClientId };
        render();
        const ghAvailable = await deps.isGhAvailable();
        if (destroyed || mode.kind !== "auth") return;
        mode = { kind: "auth", ghAvailable, hasClientId };
        render();
    }

    function applyAuthSession(nextSession: AuthSession, message: string): void {
        syncAbort?.abort();
        syncAbort = null;
        syncing = false;
        syncProgress = "";
        session = nextSession;
        mode = { kind: "browse" };

        const cached = loadStarCache(nextSession.login);
        repos = cached ? cached.repos : [];
        clonedSet = deps.scanClonedRepos(config.cloneDir, repos);
        cloneStateVersion++;
        recomputeFilter();
        setStatus(message, "ok");
        void startSync(true);
    }

    async function startSync(force = false): Promise<void> {
        if (!session) return;
        if (syncing && !force) return;
        syncAbort?.abort();
        const activeSession = session;
        const controller = new AbortController();
        syncAbort = controller;
        syncing = true;
        syncProgress = "0";
        render();

        const streamed: StarredRepo[] = [];
        const streamedCloned = new Set<string>();
        const scanDirSnapshot = config.cloneDir;
        const versionAtStart = cloneStateVersion;
        try {
            const result = await deps.fetchStars({
                token: activeSession.token,
                signal: controller.signal,
                onPage(pageRepos, loaded, total) {
                    if (
                        destroyed ||
                        controller.signal.aborted ||
                        session?.login !== activeSession.login
                    )
                        return;
                    streamed.push(...pageRepos);
                    for (const repo of pageRepos) {
                        if (deps.isRepoCloned(scanDirSnapshot, repo)) {
                            streamedCloned.add(repo.fullName);
                        }
                    }
                    syncProgress =
                        total > 0 ? `${loaded}/${total}` : `${loaded}`;
                    if (
                        repos.length === 0 ||
                        streamed.length >= repos.length ||
                        repos.length < 100
                    ) {
                        repos = [...streamed];
                        clonedSet =
                            config.cloneDir === scanDirSnapshot &&
                            cloneStateVersion === versionAtStart
                                ? new Set(streamedCloned)
                                : deps.scanClonedRepos(config.cloneDir, repos);
                        filteredIndices = filterRepos(repos, query);
                        clampSelection();
                    }
                    render();
                },
            });
            if (
                destroyed ||
                controller.signal.aborted ||
                session?.login !== activeSession.login
            )
                return;
            repos = result.repos;
            clonedSet =
                config.cloneDir === scanDirSnapshot &&
                cloneStateVersion === versionAtStart &&
                streamed.length === result.repos.length
                    ? streamedCloned
                    : deps.scanClonedRepos(config.cloneDir, repos);
            filteredIndices = filterRepos(repos, query);
            clampSelection();
            saveStarCache(activeSession.login, repos, result.totalCount);
            setStatus(`Synced ${repos.length} starred repositories.`, "ok");
        } catch (err) {
            if (
                destroyed ||
                controller.signal.aborted ||
                session?.login !== activeSession.login
            )
                return;
            const msg = errorMessage(err);
            setStatus(`Sync failed: ${msg}`, "error");
        } finally {
            if (!destroyed && syncAbort === controller) {
                syncing = false;
                syncProgress = "";
                syncAbort = null;
                render();
            }
        }
    }

    async function handleCloneOrDelete(): Promise<void> {
        const selectedRepo = getSelectedRepo();
        if (!selectedRepo) return;
        if (busyRepos.has(selectedRepo.fullName)) {
            setStatus(`${selectedRepo.fullName} is already busy…`, "warn");
            return;
        }

        const targetPath = safeTargetPath(config.cloneDir, selectedRepo);
        if (!targetPath) {
            setStatus(
                `Refusing unsafe repository path: ${selectedRepo.fullName}`,
                "error",
            );
            return;
        }
        if (clonedSet.has(selectedRepo.fullName)) {
            mode = {
                kind: "confirm-delete",
                repo: selectedRepo,
                targetPath,
            };
            render();
            return;
        }

        const cloneDirSnapshot = config.cloneDir;
        busyRepos.add(selectedRepo.fullName);
        setStatus(`Cloning ${selectedRepo.fullName}…`, "warn");
        try {
            await deps.cloneRepo(
                selectedRepo,
                { ...config, cloneDir: cloneDirSnapshot },
                (line) => {
                    if (destroyed) return;
                    statusMessage = `${selectedRepo.fullName}: ${line}`;
                    statusTone = "warn";
                    renderPromptBar();
                },
                session?.token,
            );
            if (destroyed) return;
            if (config.cloneDir === cloneDirSnapshot) {
                cloneStateVersion++;
                if (repos.some((r) => r.fullName === selectedRepo.fullName)) {
                    clonedSet.add(selectedRepo.fullName);
                }
            }
            setStatus(
                `Cloned ${selectedRepo.fullName} → ${formatShortPath(targetPath)}`,
                "ok",
            );
        } catch (err) {
            if (destroyed) return;
            const msg = errorMessage(err);
            setStatus(
                `Clone failed (${selectedRepo.fullName}): ${msg}`,
                "error",
            );
        } finally {
            busyRepos.delete(selectedRepo.fullName);
            if (!destroyed) render();
        }
    }

    async function confirmDelete(): Promise<void> {
        if (mode.kind !== "confirm-delete") return;
        const { repo } = mode;
        mode = { kind: "browse" };
        if (busyRepos.has(repo.fullName)) {
            setStatus(`${repo.fullName} is already busy…`, "warn");
            return;
        }
        const cloneDirSnapshot = config.cloneDir;
        busyRepos.add(repo.fullName);
        setStatus(`Deleting ${repo.fullName}…`, "warn");
        try {
            const removed = await deps.deleteClonedRepo(cloneDirSnapshot, repo);
            if (destroyed) return;
            if (config.cloneDir === cloneDirSnapshot) {
                cloneStateVersion++;
                clonedSet.delete(repo.fullName);
            }
            setStatus(`Deleted ${formatShortPath(removed)}`, "ok");
        } catch (err) {
            if (destroyed) return;
            const msg = errorMessage(err);
            setStatus(`Delete failed: ${msg}`, "error");
        } finally {
            busyRepos.delete(repo.fullName);
            if (!destroyed) render();
        }
    }

    function cancelPendingAuth(): void {
        authAttemptId++;
        deviceAbort?.abort();
        deviceAbort = null;
    }

    async function startDeviceFlow(): Promise<void> {
        const clientId = resolveClientId(config.clientId);
        if (!clientId) {
            setStatus(
                "Set AMULETS_GITHUB_CLIENT_ID env var or config.clientId for Device Flow.",
                "warn",
            );
            mode = { kind: "browse" };
            render();
            return;
        }
        cancelPendingAuth();
        const attempt = authAttemptId;
        const controller = new AbortController();
        deviceAbort = controller;
        try {
            const device = await requestDeviceCode(clientId, controller.signal);
            if (
                destroyed ||
                controller.signal.aborted ||
                attempt !== authAttemptId
            )
                return;
            mode = { kind: "auth-device", device };
            render();

            const token = await pollDeviceToken(
                clientId,
                device,
                controller.signal,
            );
            if (
                destroyed ||
                controller.signal.aborted ||
                attempt !== authAttemptId
            )
                return;
            const login = await fetchViewerLogin(token, controller.signal);
            if (
                destroyed ||
                controller.signal.aborted ||
                attempt !== authAttemptId
            )
                return;
            await saveKeychainToken(token);
            if (
                destroyed ||
                controller.signal.aborted ||
                attempt !== authAttemptId
            )
                return;
            applyAuthSession(
                { token, login, source: "keychain" },
                `Signed in as @${login} (keychain).`,
            );
        } catch (err) {
            if (
                destroyed ||
                controller.signal.aborted ||
                attempt !== authAttemptId
            )
                return;
            mode = { kind: "browse" };
            const msg = errorMessage(err);
            setStatus(`Device login failed: ${msg}`, "error");
        } finally {
            if (deviceAbort === controller) deviceAbort = null;
        }
    }

    async function finishPatLogin(rawToken: string): Promise<void> {
        const token = rawToken.trim();
        exitInputMode();
        if (!token) return;
        cancelPendingAuth();
        const attempt = authAttemptId;
        setStatus("Verifying token with GitHub…", "warn");
        try {
            const login = await fetchViewerLogin(token);
            if (destroyed || attempt !== authAttemptId) return;
            await saveKeychainToken(token);
            if (destroyed || attempt !== authAttemptId) return;
            applyAuthSession(
                { token, login, source: "keychain" },
                `Signed in as @${login} (saved to OS Keychain).`,
            );
        } catch (err) {
            if (destroyed || attempt !== authAttemptId) return;
            const msg = errorMessage(err);
            setStatus(`Token login failed: ${msg}`, "error");
        }
    }

    async function useGhAuth(): Promise<void> {
        cancelPendingAuth();
        const attempt = authAttemptId;
        const token = await readGhToken();
        if (destroyed || attempt !== authAttemptId) return;
        if (!token) {
            setStatus(
                "gh auth token unavailable. Run `gh auth login` first.",
                "warn",
            );
            mode = { kind: "browse" };
            render();
            return;
        }
        mode = { kind: "browse" };
        try {
            const login = await fetchViewerLogin(token);
            if (destroyed || attempt !== authAttemptId) return;
            applyAuthSession(
                { token, login, source: "gh" },
                `Signed in as @${login} (gh CLI).`,
            );
        } catch (err) {
            if (destroyed || attempt !== authAttemptId) return;
            const msg = errorMessage(err);
            setStatus(`gh login failed: ${msg}`, "error");
        }
    }

    function requestExit(): void {
        syncAbort?.abort();
        deviceAbort?.abort();
        if (options.onExit) {
            options.onExit();
        } else {
            renderer.destroy();
        }
    }

    // Input events for filter / config-dir / auth-pat modes
    const onInputChange = (value: string) => {
        if (mode.kind === "filter") {
            query = value;
            recomputeFilter();
            render();
        }
    };

    const onInputEnter = (value: string) => {
        if (mode.kind === "filter") {
            if (value !== query) {
                query = value;
                recomputeFilter();
            }
            exitInputMode();
            return;
        }
        if (mode.kind === "config-dir") {
            const trimmed = value.trim();
            if (trimmed.length > 0) {
                const nextConfig = { ...config, cloneDir: expandPath(trimmed) };
                try {
                    deps.saveConfig(nextConfig);
                    config = nextConfig;
                    clonedSet = deps.scanClonedRepos(config.cloneDir, repos);
                    cloneStateVersion++;
                    setStatus(
                        `Clone directory set to ${formatShortPath(config.cloneDir)}`,
                        "ok",
                    );
                } catch (err) {
                    const msg = errorMessage(err);
                    setStatus(`Failed to save config: ${msg}`, "error");
                }
            }
            exitInputMode();
            return;
        }
    };

    const onPaste = (event: PasteEvent) => {
        if (destroyed || mode.kind !== "auth-pat") return;
        event.stopPropagation();
        const text = decodePasteBytes(event.bytes).replace(/\s+/g, "");
        if (text.length === 0) return;
        patToken += text;
        renderPromptBar();
    };

    promptInput.on(InputRenderableEvents.INPUT, onInputChange);
    promptInput.on(InputRenderableEvents.ENTER, onInputEnter);

    function handleOpenInEditor(): void {
        const selectedRepo = getSelectedRepo();
        if (!selectedRepo) return;
        if (!clonedSet.has(selectedRepo.fullName)) {
            setStatus(
                `Clone ${selectedRepo.fullName} first (press enter/space).`,
                "warn",
            );
            return;
        }
        const targetPath = safeTargetPath(config.cloneDir, selectedRepo);
        if (!targetPath) {
            setStatus(
                `Refusing unsafe repository path: ${selectedRepo.fullName}`,
                "error",
            );
            return;
        }
        const editor = primaryEditor ?? deps.detectEditor();
        if (!editor) {
            setStatus("No editor found. Set $VISUAL or $EDITOR.", "error");
            return;
        }
        setStatus(`Opening ${selectedRepo.fullName} in ${editor.label}…`, "ok");
        void deps
            .openInEditor(targetPath, editor, renderer)
            .then(() => {
                if (!destroyed) {
                    setStatus(
                        `Opened ${selectedRepo.fullName} in ${editor.label}.`,
                        "ok",
                    );
                }
            })
            .catch((err) => {
                if (!destroyed) {
                    setStatus(
                        `Failed to open ${editor.label}: ${errorMessage(err)}`,
                        "error",
                    );
                }
            });
    }

    function handleToggleProtocol(): void {
        const nextConfig: AppConfig = {
            ...config,
            protocol: config.protocol === "https" ? "ssh" : "https",
        };
        try {
            deps.saveConfig(nextConfig);
            config = nextConfig;
            setStatus(`Clone protocol switched to ${config.protocol}.`, "ok");
        } catch (err) {
            setStatus(`Failed to save config: ${errorMessage(err)}`, "error");
        }
    }

    function handleSignOut(): void {
        cancelPendingAuth();
        const previousSource = session?.source;
        syncAbort?.abort();
        syncAbort = null;
        syncing = false;
        syncProgress = "";
        session = null;
        repos = [];
        clonedSet.clear();
        cloneStateVersion++;
        recomputeFilter();
        mode = { kind: "browse" };
        void (async () => {
            try {
                const removed = await deleteKeychainToken();
                if (destroyed) return;
                const isExternal =
                    previousSource === "gh" || previousSource === "env";
                const msg = isExternal
                    ? removed
                        ? "Signed out and removed Keychain token (external auth still set)."
                        : "Signed out (external auth source is still configured)."
                    : removed
                      ? "Signed out and removed stored Keychain token."
                      : "Signed out.";
                setStatus(msg, "ok");
            } catch (err) {
                if (destroyed) return;
                setStatus(
                    `Signed out, but failed to remove Keychain token: ${errorMessage(err)}`,
                    "error",
                );
            }
        })();
    }

    function handleCtrlC(): void {
        if (mode.kind === "browse") {
            requestExit();
        } else if (mode.kind === "auth-device") {
            cancelPendingAuth();
            mode = { kind: "browse" };
            setStatus("Device login cancelled.", "normal");
        } else if (mode.kind === "auth") {
            cancelPendingAuth();
            mode = { kind: "browse" };
            render();
        } else if (
            mode.kind === "filter" ||
            mode.kind === "config-dir" ||
            mode.kind === "auth-pat"
        ) {
            exitInputMode();
        } else {
            mode = { kind: "browse" };
            render();
        }
    }

    function isPrintablePatKey(key: KeyEvent): boolean {
        return (
            !key.ctrl &&
            !key.meta &&
            key.sequence.length > 0 &&
            key.sequence > " " &&
            key.sequence !== "\u007f" &&
            key.sequence !== "\b"
        );
    }

    function handlePatKey(key: KeyEvent): void {
        if (key.name === "escape") {
            exitInputMode();
        } else if (key.name === "return") {
            const token = patToken;
            patToken = "";
            void finishPatLogin(token);
        } else if (key.name === "backspace") {
            patToken = patToken.slice(0, -1);
            renderPromptBar();
        } else if (isPrintablePatKey(key)) {
            patToken += key.sequence;
            renderPromptBar();
        }
    }

    function handleConfirmDeleteKey(key: KeyEvent): void {
        if (key.name === "y" || key.name === "return") {
            void confirmDelete();
        } else if (key.name === "n" || key.name === "escape") {
            mode = { kind: "browse" };
            setStatus("Delete cancelled.", "normal");
        }
    }

    function handleAuthMenuKey(key: KeyEvent): void {
        switch (key.name) {
            case "escape":
            case "q":
                cancelPendingAuth();
                mode = { kind: "browse" };
                render();
                break;
            case "1":
            case "g":
                void useGhAuth();
                break;
            case "2":
            case "d":
                void startDeviceFlow();
                break;
            case "3":
            case "t":
                cancelPendingAuth();
                mode = { kind: "auth-pat" };
                patToken = "";
                promptInput.blur();
                render();
                break;
            case "4":
            case "x":
                handleSignOut();
                break;
        }
    }

    function handleInputModeKey(key: KeyEvent): void {
        if (key.name === "escape") {
            key.stopPropagation();
            if (mode.kind === "filter") {
                query = "";
                promptInput.value = "";
                recomputeFilter();
            }
            exitInputMode();
            return;
        }
        if (
            mode.kind === "filter" &&
            (key.name === "up" || key.name === "down")
        ) {
            key.stopPropagation();
            selectedIdx += key.name === "down" ? 1 : -1;
            render();
        }
    }

    function handleBrowseKey(key: KeyEvent): void {
        const pageStep = Math.max(1, getListHeight() - 2);
        const moveSelection = (delta: number, clearStatus = false) => {
            key.stopPropagation();
            selectedIdx += delta;
            if (clearStatus) statusMessage = "";
            render();
        };

        if (key.name === "q") {
            key.stopPropagation();
            requestExit();
        } else if (key.name === "escape") {
            key.stopPropagation();
            if (query.length > 0) {
                query = "";
                recomputeFilter();
                render();
            } else {
                requestExit();
            }
        } else if (key.name === "j" || key.name === "down") {
            moveSelection(1, true);
        } else if (key.name === "k" || key.name === "up") {
            moveSelection(-1, true);
        } else if (key.name === "pagedown" || (key.ctrl && key.name === "d")) {
            moveSelection(pageStep);
        } else if (key.name === "pageup" || (key.ctrl && key.name === "u")) {
            moveSelection(-pageStep);
        } else if (key.name === "g") {
            key.stopPropagation();
            selectedIdx = key.shift
                ? Math.max(0, filteredIndices.length - 1)
                : 0;
            render();
        } else if (key.name === "e") {
            key.stopPropagation();
            handleOpenInEditor();
        } else if (key.name === "return" || key.name === "space") {
            key.stopPropagation();
            void handleCloneOrDelete();
        } else if (key.name === "/" || key.sequence === "/") {
            key.stopPropagation();
            openFilterMode();
        } else if (key.name === "c") {
            key.stopPropagation();
            openConfigDirMode();
        } else if (key.name === "r") {
            key.stopPropagation();
            void (session ? startSync() : openAuthMenu());
        } else if (key.name === "p") {
            key.stopPropagation();
            handleToggleProtocol();
        } else if (key.name === "a") {
            key.stopPropagation();
            void openAuthMenu();
        }
    }

    const onKeyPress = (key: KeyEvent) => {
        if (destroyed) return;

        if (key.ctrl && key.name === "c") {
            key.stopPropagation();
            handleCtrlC();
            return;
        }

        switch (mode.kind) {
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
                if (key.name === "escape") {
                    cancelPendingAuth();
                    mode = { kind: "browse" };
                    setStatus("Device login cancelled.", "normal");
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

    renderer.keyInput.on("keypress", onKeyPress);
    renderer.keyInput.on("paste", onPaste);
    renderer.on("resize", render);

    const cleanup = () => {
        destroyed = true;
        syncAbort?.abort();
        deviceAbort?.abort();
        renderer.keyInput.off("keypress", onKeyPress);
        renderer.keyInput.off("paste", onPaste);
        renderer.off("resize", render);
        promptInput.off(InputRenderableEvents.INPUT, onInputChange);
        promptInput.off(InputRenderableEvents.ENTER, onInputEnter);
    };
    renderer.once("destroy", cleanup);

    // Initial render (instant from cache!) then background sync
    render();
    if (session && (options.refreshOnStart || repos.length === 0)) {
        void startSync();
    }

    return {
        getState: () => ({
            mode: mode.kind,
            query,
            selectedIdx,
            totalRepos: repos.length,
            filteredCount: filteredIndices.length,
            clonedCount: clonedSet.size,
            cloneDir: config.cloneDir,
        }),
        render,
        cleanup,
    };
}
