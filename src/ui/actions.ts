import {
    clearSessionCache,
    deleteKeychainToken,
    fetchViewerLogin,
    pollDeviceToken,
    readGhToken,
    requestDeviceCode,
    resolveClientId,
    verifyAndSaveToken,
    type AuthSession,
} from "../auth.ts";
import { resolveCloneDir, saveConfig, type Config } from "../config.ts";
import { DirectoryNotFoundError, shortenPath } from "../fs.ts";
import {
    cloneRepo,
    deleteLocalRepo,
    discoverLocalRepos,
    findLocalRepoPath,
    matchLocalRepos,
    pullLocalRepo,
    tryGetRepoPath,
} from "../git.ts";
import {
    fetchStarredRepos,
    getGitHubRepoUrl,
    isUnauthorizedError,
    loadStarCache,
    saveStarCache,
    type StarredRepo,
} from "../github.ts";
import { saveHistoryEntry, type HistoryAction } from "../history.ts";
import {
    detectEditor,
    openInBrowser,
    openInEditor,
    type EditorCommand,
    type TerminalHooks,
} from "../platform.ts";
import {
    getSelectedRepo,
    recomputeFilter,
    type StatusTone,
    type UIMode,
    type UIState,
} from "./state.ts";

export interface UIDeps {
    fetchStarredRepos: typeof fetchStarredRepos;
    cloneRepo: typeof cloneRepo;
    pullLocalRepo: typeof pullLocalRepo;
    deleteLocalRepo: typeof deleteLocalRepo;
    discoverLocalRepos: typeof discoverLocalRepos;
    findLocalRepoPath: typeof findLocalRepoPath;
    saveConfig: typeof saveConfig;
    loadStarCache: typeof loadStarCache;
    saveStarCache: typeof saveStarCache;
    readGhToken: typeof readGhToken;
    fetchViewerLogin: typeof fetchViewerLogin;
    verifyAndSaveToken: typeof verifyAndSaveToken;
    requestDeviceCode: typeof requestDeviceCode;
    pollDeviceToken: typeof pollDeviceToken;
    deleteKeychainToken: typeof deleteKeychainToken;
    resolveClientId: typeof resolveClientId;
    detectEditor: () => EditorCommand | null;
    openInEditor: typeof openInEditor;
    openInBrowser: typeof openInBrowser;
    copyToClipboard: (text: string) => Promise<boolean>;
    saveHistoryEntry: typeof saveHistoryEntry;
    now: () => number;
}

const PROGRESS_THROTTLE_MS = 40;
const DEFAULT_STATUS_TIMEOUT_MS = 4_000;
const FOCUS_LOCAL_COOLDOWN_MS = 2_000;
const FOCUS_SYNC_COOLDOWN_MS = 30_000;

interface ActionsContext {
    readonly state: UIState;
    readonly deps: UIDeps;
    readonly primaryEditor: EditorCommand | null;
    readonly terminalHooks: TerminalHooks;
    readonly statusTimeoutMs?: number;
    readonly getListHeight: () => number;
    readonly setMode: (next: UIMode) => void;
    readonly render: () => void;
    readonly renderPromptBar: () => void;
}

function getErrorMessage(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

function sameLocalRepos(
    a: ReadonlyMap<string, string>,
    b: ReadonlyMap<string, string>,
): boolean {
    if (a.size !== b.size) return false;
    for (const [key, value] of a) {
        if (b.get(key) !== value) return false;
    }
    return true;
}

export function createUIDeps(overrides?: Partial<UIDeps>): UIDeps {
    return {
        fetchStarredRepos,
        cloneRepo,
        pullLocalRepo,
        deleteLocalRepo,
        discoverLocalRepos,
        findLocalRepoPath,
        saveConfig,
        loadStarCache,
        saveStarCache,
        readGhToken,
        fetchViewerLogin,
        verifyAndSaveToken,
        requestDeviceCode,
        pollDeviceToken,
        deleteKeychainToken,
        resolveClientId,
        detectEditor,
        openInEditor,
        openInBrowser,
        copyToClipboard: async () => false,
        saveHistoryEntry,
        now: Date.now,
        ...overrides,
    };
}

export function createUIActions(ctx: ActionsContext) {
    const { state, deps } = ctx;
    const statusTimeoutMs = ctx.statusTimeoutMs ?? DEFAULT_STATUS_TIMEOUT_MS;
    let authAbort: AbortController | null = null;
    let pendingAuthGhCheck: {
        mode: UIMode;
        promise: Promise<string | null>;
    } | null = null;
    let sessionAbort = new AbortController();
    const gitOps = new Map<string, AbortController>();
    let statusEpoch = 0;
    let statusTimer: ReturnType<typeof setTimeout> | null = null;
    let pendingKeychainOp: Promise<void> = Promise.resolve();
    let terminalHandoffActive = false;
    let lastLocalRefreshAt: number | null = null;
    let lastSyncAt: number | null = null;

    function enqueueKeychainOp<T>(fn: () => Promise<T>): Promise<T> {
        const result = pendingKeychainOp.then(fn, fn);
        pendingKeychainOp = result.then(
            () => undefined,
            () => undefined,
        );
        return result;
    }

    function trySaveHistoryEntry(
        repo: string,
        action: HistoryAction,
        path?: string,
    ): void {
        try {
            deps.saveHistoryEntry({ repo, action, path });
        } catch {
            // History tracking is best-effort and must never fail repo actions.
        }
    }

    function cancelStatusTimer(): void {
        if (statusTimer !== null) {
            clearTimeout(statusTimer);
            statusTimer = null;
        }
    }

    function assignStatus(
        text: string,
        tone: StatusTone = "normal",
        persist = false,
    ): void {
        cancelStatusTimer();
        const epoch = ++statusEpoch;
        state.status = { text, tone };
        if (!persist && tone !== "error" && statusTimeoutMs > 0) {
            statusTimer = setTimeout(() => {
                statusTimer = null;
                if (state.destroyed || statusEpoch !== epoch) return;
                state.status = null;
                ctx.renderPromptBar();
            }, statusTimeoutMs);
            statusTimer.unref?.();
        }
    }

    function clearStatus(): void {
        cancelStatusTimer();
        statusEpoch += 1;
        state.status = null;
    }

    function setStatus(
        text: string,
        tone: StatusTone = "normal",
        persist = false,
    ): void {
        assignStatus(text, tone, persist);
        ctx.render();
    }

    function cancelSync(): void {
        state.sync?.abort();
        state.sync = null;
    }

    function resetSessionOps(): void {
        sessionAbort.abort();
        sessionAbort = new AbortController();
        gitOps.clear();
        cancelSync();
        state.busyRepos.clear();
    }

    function cancelActiveGitOps(): boolean {
        if (gitOps.size === 0) return false;
        const count = gitOps.size;
        let firstRepo = "";
        const controllers: AbortController[] = [];
        for (const [fullName, controller] of gitOps) {
            if (firstRepo.length === 0) firstRepo = fullName;
            state.busyRepos.delete(fullName);
            controllers.push(controller);
        }
        gitOps.clear();
        for (const controller of controllers) {
            controller.abort();
        }
        setStatus(
            count === 1
                ? `Cancelled ${firstRepo}.`
                : `Cancelled ${count} active operations.`,
            "normal",
        );
        return true;
    }

    function dismissStaleDeleteConfirm(): void {
        if (
            state.mode.kind === "confirm-delete" &&
            state.localRepos.get(state.mode.repo.fullName) !==
                state.mode.targetPath
        ) {
            ctx.setMode({ kind: "browse" });
        }
    }

    function cancelPendingAuth(): void {
        authAbort?.abort();
        authAbort = null;
    }

    function beginAuthAttempt(): AbortController {
        cancelPendingAuth();
        const controller = new AbortController();
        authAbort = controller;
        return controller;
    }

    function isAuthStale(controller: AbortController): boolean {
        return (
            state.destroyed ||
            controller.signal.aborted ||
            authAbort !== controller
        );
    }

    function updateConfig(nextConfig: Config, okMessage: string): boolean {
        try {
            deps.saveConfig(nextConfig);
            const dirChanged = nextConfig.cloneDir !== state.config.cloneDir;
            state.config = nextConfig;
            if (dirChanged) {
                state.localRepos =
                    state.repos.length > 0
                        ? matchLocalRepos(
                              deps.discoverLocalRepos(state.config.cloneDir),
                              state.repos,
                          )
                        : new Map();
                if (state.localOnly) {
                    recomputeFilter(state, ctx.getListHeight(), true);
                }
            }
            assignStatus(okMessage, "ok");
            return true;
        } catch (err) {
            assignStatus(
                `Failed to save config: ${getErrorMessage(err)}`,
                "error",
            );
            return false;
        }
    }

    function applyAuthSession(nextSession: AuthSession, message: string): void {
        resetSessionOps();
        state.session = nextSession;
        const cached = deps.loadStarCache(nextSession.login);
        const nextRepos: StarredRepo[] = [];
        if (cached) {
            for (const repo of cached.repos) {
                nextRepos.push(repo);
            }
        }
        state.repos = nextRepos;
        state.localRepos =
            state.repos.length > 0
                ? matchLocalRepos(
                      deps.discoverLocalRepos(state.config.cloneDir),
                      state.repos,
                  )
                : new Map();
        recomputeFilter(state, ctx.getListHeight());
        assignStatus(message, "ok");
        ctx.setMode({ kind: "browse" });
        void startSync(true);
    }

    async function startSync(force = false): Promise<void> {
        if (!state.session) return;
        if (state.sync && !force) return;
        cancelSync();

        const activeSession = state.session;
        const controller = new AbortController();
        const signal = AbortSignal.any([
            sessionAbort.signal,
            controller.signal,
        ]);
        state.sync = controller;

        const isSyncStale = () =>
            signal.aborted || state.session?.login !== activeSession.login;

        // Keep cached rows visible during warm sync so partial pages do not shrink the list.
        const hadReposAtStart = state.repos.length > 0;
        if (!hadReposAtStart) {
            ctx.render();
        }
        const streamed: StarredRepo[] = [];
        // Scan cloneDir once for a cold sync so multi-page streaming does not walk disk per page.
        let coldScanDir = state.config.cloneDir;
        let coldDiscovered: Map<string, string> | null = null;
        try {
            const result = await deps.fetchStarredRepos({
                token: activeSession.token,
                signal,
                onPage(pageRepos) {
                    if (hadReposAtStart || isSyncStale()) return;
                    const prevSelectedFullName =
                        getSelectedRepo(state)?.fullName;
                    for (const repo of pageRepos) {
                        streamed.push(repo);
                    }
                    const snapshot: StarredRepo[] = [];
                    for (const repo of streamed) {
                        snapshot.push(repo);
                    }
                    state.repos = snapshot;
                    if (state.repos.length > 0) {
                        if (
                            coldDiscovered === null ||
                            state.config.cloneDir !== coldScanDir
                        ) {
                            coldScanDir = state.config.cloneDir;
                            coldDiscovered =
                                deps.discoverLocalRepos(coldScanDir);
                            state.localRepos = matchLocalRepos(
                                coldDiscovered,
                                state.repos,
                            );
                        } else if (coldDiscovered.size > 0) {
                            for (const repo of pageRepos) {
                                const localPath = coldDiscovered.get(
                                    repo.fullName.toLowerCase(),
                                );
                                if (
                                    localPath &&
                                    !state.localRepos.has(repo.fullName)
                                ) {
                                    state.localRepos.set(
                                        repo.fullName,
                                        localPath,
                                    );
                                }
                            }
                        }
                    }
                    recomputeFilter(
                        state,
                        ctx.getListHeight(),
                        true,
                        prevSelectedFullName,
                    );
                    ctx.render();
                },
            });
            if (isSyncStale()) return;

            const prevSelectedFullName = getSelectedRepo(state)?.fullName;
            state.repos = result.repos;
            state.localRepos =
                state.repos.length > 0
                    ? matchLocalRepos(
                          deps.discoverLocalRepos(state.config.cloneDir),
                          state.repos,
                      )
                    : new Map();
            recomputeFilter(
                state,
                ctx.getListHeight(),
                true,
                prevSelectedFullName,
            );
            dismissStaleDeleteConfirm();
            try {
                deps.saveStarCache(
                    activeSession.login,
                    state.repos,
                    result.totalCount,
                );
            } catch {
                // Star caching is best-effort and must never fail sync.
            }
            if (state.sync === controller) {
                state.sync = null;
            }
            const syncedAt = deps.now();
            lastSyncAt = syncedAt;
            if (state.repos.length > 0) {
                lastLocalRefreshAt = syncedAt;
            }
            if (hadReposAtStart) {
                ctx.render();
            } else {
                setStatus(
                    `Synced ${state.repos.length} starred repositories.`,
                    "ok",
                );
            }
        } catch (err) {
            if (isSyncStale()) return;
            if (state.sync === controller) {
                state.sync = null;
            }
            lastSyncAt = deps.now();
            const msg = getErrorMessage(err);
            const isAuthError = isUnauthorizedError(err);
            if (isAuthError) {
                clearSessionCache();
            }
            if (!hadReposAtStart || isAuthError) {
                setStatus(`Sync failed: ${msg}`, "error");
            } else if (state.status === null && state.busyRepos.size === 0) {
                setStatus("Using cached stars (sync unavailable).", "normal");
            } else {
                ctx.render();
            }
        } finally {
            if (!state.destroyed && state.sync === controller) {
                state.sync = null;
                ctx.render();
            }
        }
    }

    async function cloneOrRequestDelete(): Promise<void> {
        const repo = getSelectedRepo(state);
        if (!repo) return;
        if (state.busyRepos.has(repo.fullName)) {
            setStatus(`${repo.fullName} is already busy…`, "warn");
            return;
        }

        const trackedLocal = state.localRepos.get(repo.fullName);
        if (trackedLocal) {
            ctx.setMode({
                kind: "confirm-delete",
                repo,
                targetPath: trackedLocal,
            });
            return;
        }

        // Check disk right before cloning in case the repo was cloned externally.
        const cloneDirSnapshot = state.config.cloneDir;
        const discoveredPath = deps.findLocalRepoPath(cloneDirSnapshot, repo);
        if (discoveredPath) {
            state.localRepos.set(repo.fullName, discoveredPath);
            if (state.localOnly) {
                recomputeFilter(state, ctx.getListHeight(), true);
            }
            setStatus(`Already local at ${shortenPath(discoveredPath)}`, "ok");
            return;
        }

        const targetPath = tryGetRepoPath(cloneDirSnapshot, repo);
        if (!targetPath) {
            setStatus(
                `Refusing unsafe repository path: ${repo.fullName}`,
                "error",
            );
            return;
        }

        const controller = new AbortController();
        const signal = AbortSignal.any([
            sessionAbort.signal,
            controller.signal,
        ]);
        clearStatus();
        gitOps.set(repo.fullName, controller);
        state.busyRepos.set(repo.fullName, `Cloning ${repo.fullName}…`);
        ctx.render();

        let lastProgressAt = 0;
        try {
            const clonedPath = await deps.cloneRepo(
                repo,
                {
                    cloneDir: cloneDirSnapshot,
                    protocol: state.config.protocol,
                    shallow: state.config.shallow,
                    clientId: state.config.clientId,
                },
                (line) => {
                    if (signal.aborted) return;
                    state.busyRepos.set(
                        repo.fullName,
                        `${repo.fullName}: ${line}`,
                    );
                    if (
                        state.status !== null ||
                        getSelectedRepo(state)?.fullName !== repo.fullName
                    ) {
                        return;
                    }
                    const now = Number(performance.now());
                    if (now - lastProgressAt < PROGRESS_THROTTLE_MS) return;
                    lastProgressAt = now;
                    ctx.renderPromptBar();
                },
                state.session?.token,
                signal,
            );
            if (signal.aborted) return;
            state.busyRepos.delete(repo.fullName);
            if (
                state.config.cloneDir === cloneDirSnapshot &&
                state.repos.some((r) => r.fullName === repo.fullName)
            ) {
                state.localRepos.set(repo.fullName, clonedPath);
                if (state.localOnly) {
                    recomputeFilter(state, ctx.getListHeight(), true);
                }
            }
            trySaveHistoryEntry(repo.fullName, "cloned", clonedPath);
            setStatus(
                `Cloned ${repo.fullName} → ${shortenPath(clonedPath)}`,
                "ok",
            );
        } catch (err) {
            if (signal.aborted) return;
            state.busyRepos.delete(repo.fullName);
            setStatus(
                `Clone failed (${repo.fullName}): ${getErrorMessage(err)}`,
                "error",
            );
        } finally {
            if (gitOps.get(repo.fullName) === controller) {
                gitOps.delete(repo.fullName);
            }
            if (!signal.aborted && state.busyRepos.delete(repo.fullName)) {
                ctx.render();
            }
        }
    }

    function refreshLocalRepo(
        repo: StarredRepo,
        cloneDirSnapshot: string,
    ): void {
        if (state.config.cloneDir !== cloneDirSnapshot) return;
        const anotherCopy = deps.findLocalRepoPath(cloneDirSnapshot, repo);
        if (
            anotherCopy &&
            state.repos.some((r) => r.fullName === repo.fullName)
        ) {
            state.localRepos.set(repo.fullName, anotherCopy);
        } else {
            state.localRepos.delete(repo.fullName);
        }
        if (state.localOnly) {
            recomputeFilter(state, ctx.getListHeight(), true);
        }
        dismissStaleDeleteConfirm();
    }

    async function pullSelected(): Promise<void> {
        const repo = getSelectedRepo(state);
        if (!repo) return;
        if (state.busyRepos.has(repo.fullName)) {
            setStatus(`${repo.fullName} is already busy…`, "warn");
            return;
        }
        const cloneDirSnapshot = state.config.cloneDir;
        const localPath =
            state.localRepos.get(repo.fullName) ??
            deps.findLocalRepoPath(cloneDirSnapshot, repo);
        if (!localPath) {
            setStatus(
                `Clone ${repo.fullName} first (press enter/space).`,
                "warn",
            );
            return;
        }
        state.localRepos.set(repo.fullName, localPath);

        const controller = new AbortController();
        const signal = AbortSignal.any([
            sessionAbort.signal,
            controller.signal,
        ]);
        clearStatus();
        gitOps.set(repo.fullName, controller);
        state.busyRepos.set(repo.fullName, `Pulling ${repo.fullName}…`);
        ctx.render();

        let lastProgressAt = 0;
        try {
            const outcome = await deps.pullLocalRepo(
                cloneDirSnapshot,
                localPath,
                (line) => {
                    if (signal.aborted) return;
                    state.busyRepos.set(
                        repo.fullName,
                        `${repo.fullName}: ${line}`,
                    );
                    if (
                        state.status !== null ||
                        getSelectedRepo(state)?.fullName !== repo.fullName
                    ) {
                        return;
                    }
                    const now = Number(performance.now());
                    if (now - lastProgressAt < PROGRESS_THROTTLE_MS) return;
                    lastProgressAt = now;
                    ctx.renderPromptBar();
                },
                state.session?.token,
                signal,
            );
            if (signal.aborted) return;
            state.busyRepos.delete(repo.fullName);
            setStatus(
                outcome === "up-to-date"
                    ? `${repo.fullName} is already up to date.`
                    : `Updated ${repo.fullName}.`,
                "ok",
            );
        } catch (err) {
            if (signal.aborted) return;
            state.busyRepos.delete(repo.fullName);
            if (err instanceof DirectoryNotFoundError) {
                refreshLocalRepo(repo, cloneDirSnapshot);
            }
            setStatus(
                `Pull failed (${repo.fullName}): ${getErrorMessage(err)}`,
                "error",
            );
        } finally {
            if (gitOps.get(repo.fullName) === controller) {
                gitOps.delete(repo.fullName);
            }
            if (!signal.aborted && state.busyRepos.delete(repo.fullName)) {
                ctx.render();
            }
        }
    }

    async function confirmDelete(): Promise<void> {
        if (state.mode.kind !== "confirm-delete") return;
        const { repo, targetPath } = state.mode;
        ctx.setMode({ kind: "browse" });

        if (state.busyRepos.has(repo.fullName)) {
            setStatus(`${repo.fullName} is already busy…`, "warn");
            return;
        }

        const cloneDirSnapshot = state.config.cloneDir;
        const signal = sessionAbort.signal;
        clearStatus();
        state.busyRepos.set(repo.fullName, `Deleting ${repo.fullName}…`);
        ctx.render();
        try {
            const removed = await deps.deleteLocalRepo(
                cloneDirSnapshot,
                targetPath,
            );
            if (state.destroyed) return;
            refreshLocalRepo(repo, cloneDirSnapshot);
            trySaveHistoryEntry(repo.fullName, "deleted", removed);
            if (signal.aborted) {
                ctx.render();
                return;
            }
            state.busyRepos.delete(repo.fullName);
            setStatus(`Deleted ${shortenPath(removed)}`, "ok");
        } catch (err) {
            if (state.destroyed) return;
            if (err instanceof DirectoryNotFoundError) {
                refreshLocalRepo(repo, cloneDirSnapshot);
                if (signal.aborted) {
                    ctx.render();
                    return;
                }
            }
            if (signal.aborted) return;
            state.busyRepos.delete(repo.fullName);
            setStatus(`Delete failed: ${getErrorMessage(err)}`, "error");
        } finally {
            if (!signal.aborted && state.busyRepos.delete(repo.fullName)) {
                ctx.render();
            }
        }
    }

    function openSelectedInEditor(): void {
        const repo = getSelectedRepo(state);
        if (!repo) return;
        if (state.busyRepos.has(repo.fullName)) {
            setStatus(`${repo.fullName} is already busy…`, "warn");
            return;
        }
        const cloneDirSnapshot = state.config.cloneDir;
        const trackedLocal = state.localRepos.get(repo.fullName);
        const localPath =
            trackedLocal ?? deps.findLocalRepoPath(cloneDirSnapshot, repo);
        if (!localPath) {
            setStatus(
                `Clone ${repo.fullName} first (press enter/space).`,
                "warn",
            );
            return;
        }
        const discoveredLocal = !trackedLocal;
        if (discoveredLocal) {
            state.localRepos.set(repo.fullName, localPath);
        }
        const editor = ctx.primaryEditor;
        if (!editor) {
            setStatus("No editor found. Set $VISUAL or $EDITOR.", "error");
            return;
        }
        if (discoveredLocal) {
            ctx.render();
        }
        if (editor.isTerminal) {
            if (terminalHandoffActive) return;
            terminalHandoffActive = true;
        }
        const signal = sessionAbort.signal;
        const opStatusEpoch = ++statusEpoch;
        void deps
            .openInEditor(localPath, editor, ctx.terminalHooks)
            .then(() => {
                trySaveHistoryEntry(repo.fullName, "opened", localPath);
                if (!signal.aborted && statusEpoch === opStatusEpoch) {
                    setStatus(
                        `Opened ${repo.fullName} in ${editor.label}.`,
                        "ok",
                    );
                }
            })
            .catch((err) => {
                if (state.destroyed) return;
                if (err instanceof DirectoryNotFoundError) {
                    refreshLocalRepo(repo, cloneDirSnapshot);
                }
                if (signal.aborted || statusEpoch !== opStatusEpoch) {
                    ctx.render();
                    return;
                }
                setStatus(
                    `Failed to open ${editor.label}: ${getErrorMessage(err)}`,
                    "error",
                );
            })
            .finally(() => {
                if (editor.isTerminal) {
                    terminalHandoffActive = false;
                }
            });
    }

    function openSelectedInBrowser(): void {
        const repo = getSelectedRepo(state);
        if (!repo) return;
        let url: string;
        try {
            url = getGitHubRepoUrl(repo);
        } catch (err) {
            setStatus(getErrorMessage(err), "error");
            return;
        }
        const signal = sessionAbort.signal;
        const opStatusEpoch = ++statusEpoch;
        void deps
            .openInBrowser(url)
            .then(() => {
                trySaveHistoryEntry(repo.fullName, "browser");
                if (!signal.aborted && statusEpoch === opStatusEpoch) {
                    setStatus(`Opened ${repo.fullName} on GitHub.`, "ok");
                }
            })
            .catch((err) => {
                if (!signal.aborted && statusEpoch === opStatusEpoch) {
                    setStatus(
                        `Failed to open browser: ${getErrorMessage(err)}`,
                        "error",
                    );
                }
            });
    }

    function copySelected(): void {
        const repo = getSelectedRepo(state);
        if (!repo) return;
        const trackedLocal = state.localRepos.get(repo.fullName);
        const localPath =
            trackedLocal ??
            deps.findLocalRepoPath(state.config.cloneDir, repo, false);
        let target: string;
        let display: string;
        if (localPath) {
            if (!trackedLocal) {
                state.localRepos.set(repo.fullName, localPath);
                ctx.render();
            }
            target = localPath;
            display = shortenPath(localPath);
        } else {
            try {
                target = getGitHubRepoUrl(repo);
                display = target;
            } catch (err) {
                setStatus(getErrorMessage(err), "error");
                return;
            }
        }
        const signal = sessionAbort.signal;
        const opStatusEpoch = ++statusEpoch;
        void deps
            .copyToClipboard(target)
            .then((copied) => {
                if (!signal.aborted && statusEpoch === opStatusEpoch) {
                    setStatus(
                        copied
                            ? `Copied ${display}`
                            : "Clipboard copy unavailable.",
                        copied ? "ok" : "warn",
                    );
                }
            })
            .catch((err) => {
                if (!signal.aborted && statusEpoch === opStatusEpoch) {
                    setStatus(
                        `Failed to copy: ${getErrorMessage(err)}`,
                        "error",
                    );
                }
            });
    }

    async function openAuthMenu(): Promise<void> {
        clearStatus();
        const hasClientId =
            deps.resolveClientId(state.config.clientId) !== null;
        const authMode: UIMode = {
            kind: "auth",
            ghToken: null,
            hasClientId,
            checkingGh: true,
        };
        const ghPromise = deps.readGhToken();
        pendingAuthGhCheck = { mode: authMode, promise: ghPromise };
        ctx.setMode(authMode);
        const ghToken = await ghPromise;
        if (pendingAuthGhCheck?.mode === authMode) {
            pendingAuthGhCheck = null;
        }
        if (state.destroyed || state.mode !== authMode) return;
        ctx.setMode({
            kind: "auth",
            ghToken,
            hasClientId,
            checkingGh: false,
        });
    }

    async function loginWithGh(): Promise<void> {
        const inFlightGh =
            pendingAuthGhCheck?.mode === state.mode
                ? pendingAuthGhCheck.promise
                : null;
        const cachedToken =
            state.mode.kind === "auth" && !state.mode.checkingGh
                ? state.mode.ghToken
                : undefined;
        const controller = beginAuthAttempt();
        const token =
            cachedToken !== undefined
                ? cachedToken
                : await (inFlightGh ?? deps.readGhToken());
        if (isAuthStale(controller)) return;

        if (!token) {
            assignStatus(
                "gh auth token unavailable. Run `gh auth login` first.",
                "warn",
            );
            ctx.setMode({ kind: "browse" });
            return;
        }

        assignStatus("Verifying gh token with GitHub…", "warn", true);
        ctx.setMode({ kind: "browse" });
        try {
            const login = await deps.fetchViewerLogin(token, controller.signal);
            if (isAuthStale(controller)) return;
            applyAuthSession(
                { token, login, source: "gh" },
                `Signed in as @${login} (gh CLI).`,
            );
        } catch (err) {
            if (isAuthStale(controller)) return;
            setStatus(`gh login failed: ${getErrorMessage(err)}`, "error");
        } finally {
            if (authAbort === controller) authAbort = null;
        }
    }

    async function completeTokenLogin(
        token: string,
        controller: AbortController,
        message: (login: string) => string,
    ): Promise<void> {
        const session = await enqueueKeychainOp(async () => {
            if (isAuthStale(controller)) {
                throw new Error("Authentication cancelled");
            }
            const saved = await deps.verifyAndSaveToken(
                token,
                controller.signal,
            );
            if (isAuthStale(controller)) {
                if (state.session?.source !== "keychain") {
                    await deps.deleteKeychainToken().catch(() => {});
                }
                throw new Error("Authentication cancelled");
            }
            return saved;
        });
        if (isAuthStale(controller)) return;
        applyAuthSession(session, message(session.login));
    }

    async function startDeviceFlow(): Promise<void> {
        const clientId = deps.resolveClientId(state.config.clientId);
        if (!clientId) {
            assignStatus(
                "Set AMULETS_GITHUB_CLIENT_ID env var or config.clientId for Device Flow.",
                "warn",
            );
            ctx.setMode({ kind: "browse" });
            return;
        }

        const controller = beginAuthAttempt();
        try {
            const device = await deps.requestDeviceCode(
                clientId,
                controller.signal,
            );
            if (isAuthStale(controller)) return;
            ctx.setMode({ kind: "auth-device", device });

            const token = await deps.pollDeviceToken(
                clientId,
                device,
                controller.signal,
            );
            if (isAuthStale(controller)) return;
            await completeTokenLogin(
                token,
                controller,
                (login) => `Signed in as @${login} (keychain).`,
            );
        } catch (err) {
            if (isAuthStale(controller)) return;
            assignStatus(
                `Device login failed: ${getErrorMessage(err)}`,
                "error",
            );
            ctx.setMode({ kind: "browse" });
        } finally {
            if (authAbort === controller) authAbort = null;
        }
    }

    async function loginWithPat(rawToken: string): Promise<void> {
        const token = rawToken.trim();
        ctx.setMode({ kind: "browse" });
        if (!token) return;

        const controller = beginAuthAttempt();
        setStatus("Verifying token with GitHub…", "warn", true);
        try {
            await completeTokenLogin(
                token,
                controller,
                (login) => `Signed in as @${login} (saved to OS Keychain).`,
            );
        } catch (err) {
            if (isAuthStale(controller)) return;
            setStatus(`Token login failed: ${getErrorMessage(err)}`, "error");
        } finally {
            if (authAbort === controller) authAbort = null;
        }
    }

    function signOut(): void {
        const controller = beginAuthAttempt();
        clearStatus();
        resetSessionOps();
        const previousSource = state.session?.source;
        state.session = null;
        state.repos = [];
        state.localRepos.clear();
        state.query = "";
        state.localOnly = false;
        state.sortMode = "starred";
        recomputeFilter(state, ctx.getListHeight());
        ctx.setMode({ kind: "browse" });

        void enqueueKeychainOp(async () => {
            try {
                const removed = await deps.deleteKeychainToken();
                if (isAuthStale(controller) || state.session !== null) return;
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
                if (isAuthStale(controller) || state.session !== null) return;
                setStatus(
                    `Signed out, but failed to remove Keychain token: ${getErrorMessage(err)}`,
                    "error",
                );
            } finally {
                if (authAbort === controller) authAbort = null;
            }
        });
    }

    function saveCloneDir(rawInput: string): void {
        const trimmed = rawInput.trim();
        if (trimmed.length > 0) {
            try {
                const cloneDir = resolveCloneDir(trimmed);
                updateConfig(
                    {
                        cloneDir,
                        protocol: state.config.protocol,
                        shallow: state.config.shallow,
                        clientId: state.config.clientId,
                    },
                    `Clone directory set to ${shortenPath(cloneDir)}`,
                );
            } catch (err) {
                assignStatus(
                    `Invalid directory: ${getErrorMessage(err)}`,
                    "error",
                );
            }
        }
        ctx.setMode({ kind: "browse" });
    }

    function toggleProtocol(): void {
        const protocol = state.config.protocol === "https" ? "ssh" : "https";
        updateConfig(
            {
                cloneDir: state.config.cloneDir,
                protocol,
                shallow: state.config.shallow,
                clientId: state.config.clientId,
            },
            `Clone protocol switched to ${protocol}.`,
        );
        ctx.render();
    }

    function refreshOnFocus(): void {
        if (
            state.destroyed ||
            terminalHandoffActive ||
            state.busyRepos.size > 0
        ) {
            return;
        }
        if (state.mode.kind !== "browse" && state.mode.kind !== "filter") {
            return;
        }

        const now = deps.now();
        if (
            state.repos.length > 0 &&
            (lastLocalRefreshAt === null ||
                now - lastLocalRefreshAt >= FOCUS_LOCAL_COOLDOWN_MS)
        ) {
            lastLocalRefreshAt = now;
            const nextLocal = matchLocalRepos(
                deps.discoverLocalRepos(state.config.cloneDir),
                state.repos,
            );
            if (!sameLocalRepos(state.localRepos, nextLocal)) {
                const prevSelectedFullName = getSelectedRepo(state)?.fullName;
                state.localRepos = nextLocal;
                if (state.localOnly) {
                    recomputeFilter(
                        state,
                        ctx.getListHeight(),
                        true,
                        prevSelectedFullName,
                    );
                }
                ctx.render();
            }
        }

        if (
            state.session &&
            !state.sync &&
            (lastSyncAt === null || now - lastSyncAt >= FOCUS_SYNC_COOLDOWN_MS)
        ) {
            void startSync();
        }
    }

    function abortAll(): void {
        cancelStatusTimer();
        pendingAuthGhCheck = null;
        sessionAbort.abort();
        gitOps.clear();
        cancelSync();
        cancelPendingAuth();
    }

    return {
        assignStatus,
        clearStatus,
        setStatus,
        cancelPendingAuth,
        cancelActiveGitOps,
        startSync,
        refreshOnFocus,
        cloneOrRequestDelete,
        pullSelected,
        confirmDelete,
        openSelectedInEditor,
        openSelectedInBrowser,
        copySelected,
        openAuthMenu,
        loginWithGh,
        startDeviceFlow,
        loginWithPat,
        signOut,
        saveCloneDir,
        toggleProtocol,
        abortAll,
    };
}
