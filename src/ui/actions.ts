import {
    authenticateAndSaveToken,
    clearSessionCache,
    deleteKeychainToken,
    fetchViewerLogin,
    pollDeviceToken,
    readGhToken,
    requestDeviceCode,
    resolveClientId,
    type AuthSession,
} from "../auth.ts";
import { saveConfig, type Config } from "../config.ts";
import { expandPath, formatShortPath } from "../fs.ts";
import {
    cloneRepo,
    deleteLocalRepo,
    discoverLocalRepos,
    findLocalRepoPath,
    matchLocalRepos,
    pullLocalRepo,
    tryGetRepoTargetPath,
} from "../git.ts";
import {
    fetchStarredRepos,
    getGitHubRepoUrl,
    isUnauthorizedError,
    loadStarCache,
    saveStarCache,
    type StarredRepo,
} from "../github.ts";
import { recordHistory, type HistoryAction } from "../history.ts";
import {
    copyToClipboard,
    detectEditor,
    openInBrowser,
    openInEditor,
    type EditorCommand,
    type TerminalHooks,
} from "../platform.ts";
import {
    clampSelection,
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
    authenticateAndSaveToken: typeof authenticateAndSaveToken;
    requestDeviceCode: typeof requestDeviceCode;
    pollDeviceToken: typeof pollDeviceToken;
    deleteKeychainToken: typeof deleteKeychainToken;
    resolveClientId: typeof resolveClientId;
    detectEditor: () => EditorCommand | null;
    openInEditor: typeof openInEditor;
    openInBrowser: typeof openInBrowser;
    copyToClipboard: (text: string) => Promise<boolean>;
    recordHistory: typeof recordHistory;
}

const PROGRESS_THROTTLE_MS = 40;
const DIRECTORY_NOT_FOUND_PREFIX = "Directory not found:";

interface ActionsContext {
    readonly state: UIState;
    readonly deps: UIDeps;
    readonly primaryEditor: EditorCommand | null;
    readonly terminalHooks: TerminalHooks;
    readonly getListHeight: () => number;
    readonly setMode: (next: UIMode) => void;
    readonly render: () => void;
    readonly renderPromptBar: () => void;
}

function errorMessage(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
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
        authenticateAndSaveToken,
        requestDeviceCode,
        pollDeviceToken,
        deleteKeychainToken,
        resolveClientId,
        detectEditor: () => detectEditor(),
        openInEditor,
        openInBrowser,
        copyToClipboard,
        recordHistory,
        ...overrides,
    };
}

export function createUIActions(ctx: ActionsContext) {
    const { state, deps } = ctx;
    let authAbort: AbortController | null = null;
    let sessionEpoch = 0;
    let pendingKeychainOp: Promise<void> = Promise.resolve();
    let terminalHandoffActive = false;
    const activeGitOps = new Set<AbortController>();

    function enqueueKeychainOp<T>(fn: () => Promise<T>): Promise<T> {
        const result = pendingKeychainOp.then(fn, fn);
        pendingKeychainOp = result.then(
            () => undefined,
            () => undefined,
        );
        return result;
    }

    function recordInteraction(
        repo: string,
        action: HistoryAction,
        path?: string,
    ): void {
        try {
            deps.recordHistory({ repo, action, path });
        } catch {
            // History tracking is best-effort and must never fail repo actions.
        }
    }

    function setStatus(text: string, tone: StatusTone = "normal"): void {
        state.status = { text, tone };
        ctx.render();
    }

    function cancelSync(): void {
        state.sync?.controller.abort();
        state.sync = null;
    }

    function cancelGitOps(): void {
        for (const controller of activeGitOps) {
            controller.abort();
        }
        activeGitOps.clear();
    }

    function resetSessionOps(): void {
        sessionEpoch += 1;
        cancelSync();
        cancelGitOps();
    }

    function isSessionStale(epoch: number, signal?: AbortSignal): boolean {
        return (
            state.destroyed ||
            sessionEpoch !== epoch ||
            Boolean(signal?.aborted)
        );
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
                state.localRepos = matchLocalRepos(
                    deps.discoverLocalRepos(state.config.cloneDir),
                    state.repos,
                );
                if (state.localOnly) {
                    recomputeFilter(state, ctx.getListHeight(), true);
                }
            }
            state.status = { text: okMessage, tone: "ok" };
            return true;
        } catch (err) {
            state.status = {
                text: `Failed to save config: ${errorMessage(err)}`,
                tone: "error",
            };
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
        state.localRepos = matchLocalRepos(
            deps.discoverLocalRepos(state.config.cloneDir),
            state.repos,
        );
        recomputeFilter(state, ctx.getListHeight());
        state.status = { text: message, tone: "ok" };
        ctx.setMode({ kind: "browse" });
        void startSync(true);
    }

    async function startSync(force = false): Promise<void> {
        if (!state.session) return;
        if (state.sync && !force) return;
        cancelSync();

        const activeSession = state.session;
        const opEpoch = sessionEpoch;
        const controller = new AbortController();
        const syncState = { controller, progress: "0" };
        state.sync = syncState;
        ctx.render();

        const isSyncStale = () =>
            isSessionStale(opEpoch, controller.signal) ||
            state.session?.login !== activeSession.login;

        // Keep cached rows visible during warm sync so partial pages do not shrink the list.
        const hadReposAtStart = state.repos.length > 0;
        const streamed: StarredRepo[] = [];
        // Scan cloneDir once for a cold sync so multi-page streaming does not walk disk per page.
        let coldScanDir = state.config.cloneDir;
        let coldDiscovered = hadReposAtStart
            ? null
            : deps.discoverLocalRepos(coldScanDir);
        try {
            const result = await deps.fetchStarredRepos({
                token: activeSession.token,
                signal: controller.signal,
                onPage(pageRepos, loaded, total) {
                    if (isSyncStale()) return;
                    for (const repo of pageRepos) {
                        streamed.push(repo);
                    }
                    syncState.progress =
                        total > 0 ? `${loaded}/${total}` : `${loaded}`;
                    if (!hadReposAtStart) {
                        const snapshot: StarredRepo[] = [];
                        for (const repo of streamed) {
                            snapshot.push(repo);
                        }
                        state.repos = snapshot;
                        if (state.config.cloneDir !== coldScanDir) {
                            coldScanDir = state.config.cloneDir;
                            coldDiscovered =
                                deps.discoverLocalRepos(coldScanDir);
                            state.localRepos = matchLocalRepos(
                                coldDiscovered,
                                state.repos,
                            );
                        } else if (coldDiscovered && coldDiscovered.size > 0) {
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
                        recomputeFilter(state, ctx.getListHeight(), true);
                    }
                    ctx.render();
                },
            });
            if (isSyncStale()) return;

            const prevSelectedFullName = hadReposAtStart
                ? getSelectedRepo(state)?.fullName
                : undefined;
            state.repos = result.repos;
            state.localRepos = matchLocalRepos(
                deps.discoverLocalRepos(state.config.cloneDir),
                state.repos,
            );
            const listHeight = ctx.getListHeight();
            recomputeFilter(state, listHeight, true);
            dismissStaleDeleteConfirm();
            if (prevSelectedFullName) {
                const keptIdx = state.filteredIndices.findIndex(
                    (repoIdx) =>
                        state.repos[repoIdx]?.fullName === prevSelectedFullName,
                );
                if (keptIdx !== -1) {
                    state.selectedIdx = keptIdx;
                    clampSelection(state, listHeight);
                }
            }
            deps.saveStarCache(
                activeSession.login,
                state.repos,
                result.totalCount,
            );
            if (state.sync === syncState) {
                state.sync = null;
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
            if (state.sync === syncState) {
                state.sync = null;
            }
            const msg = errorMessage(err);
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
            if (!state.destroyed && state.sync === syncState) {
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
            setStatus(
                `Already local at ${formatShortPath(discoveredPath)}`,
                "ok",
            );
            return;
        }

        const targetPath = tryGetRepoTargetPath(cloneDirSnapshot, repo);
        if (!targetPath) {
            setStatus(
                `Refusing unsafe repository path: ${repo.fullName}`,
                "error",
            );
            return;
        }

        const opEpoch = sessionEpoch;
        const cloneController = new AbortController();
        activeGitOps.add(cloneController);
        state.busyRepos.add(repo.fullName);
        setStatus(`Cloning ${repo.fullName}…`, "warn");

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
                    if (isSessionStale(opEpoch, cloneController.signal)) return;
                    const now = Number(performance.now());
                    if (now - lastProgressAt < PROGRESS_THROTTLE_MS) return;
                    lastProgressAt = now;
                    state.status = {
                        text: `${repo.fullName}: ${line}`,
                        tone: "warn",
                    };
                    ctx.renderPromptBar();
                },
                state.session?.token,
                cloneController.signal,
            );
            if (isSessionStale(opEpoch, cloneController.signal)) return;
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
            recordInteraction(repo.fullName, "cloned", clonedPath);
            setStatus(
                `Cloned ${repo.fullName} → ${formatShortPath(clonedPath)}`,
                "ok",
            );
        } catch (err) {
            if (isSessionStale(opEpoch, cloneController.signal)) return;
            state.busyRepos.delete(repo.fullName);
            setStatus(
                `Clone failed (${repo.fullName}): ${errorMessage(err)}`,
                "error",
            );
        } finally {
            activeGitOps.delete(cloneController);
            if (state.busyRepos.delete(repo.fullName) && !state.destroyed) {
                ctx.render();
            }
        }
    }

    function reconcileLocalRepo(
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
        const localPath = state.localRepos.get(repo.fullName);
        if (!localPath) {
            setStatus(
                `Clone ${repo.fullName} first (press enter/space).`,
                "warn",
            );
            return;
        }

        const cloneDirSnapshot = state.config.cloneDir;
        const opEpoch = sessionEpoch;
        const pullController = new AbortController();
        activeGitOps.add(pullController);
        state.busyRepos.add(repo.fullName);
        setStatus(`Pulling ${repo.fullName}…`, "warn");

        let lastProgressAt = 0;
        try {
            const outcome = await deps.pullLocalRepo(
                cloneDirSnapshot,
                localPath,
                (line) => {
                    if (isSessionStale(opEpoch, pullController.signal)) return;
                    const now = Number(performance.now());
                    if (now - lastProgressAt < PROGRESS_THROTTLE_MS) return;
                    lastProgressAt = now;
                    state.status = {
                        text: `${repo.fullName}: ${line}`,
                        tone: "warn",
                    };
                    ctx.renderPromptBar();
                },
                state.session?.token,
                pullController.signal,
            );
            if (isSessionStale(opEpoch, pullController.signal)) return;
            state.busyRepos.delete(repo.fullName);
            setStatus(
                outcome === "up-to-date"
                    ? `${repo.fullName} is already up to date.`
                    : `Updated ${repo.fullName}.`,
                "ok",
            );
        } catch (err) {
            if (isSessionStale(opEpoch, pullController.signal)) return;
            state.busyRepos.delete(repo.fullName);
            const msg = errorMessage(err);
            if (msg.startsWith(DIRECTORY_NOT_FOUND_PREFIX)) {
                reconcileLocalRepo(repo, cloneDirSnapshot);
            }
            setStatus(`Pull failed (${repo.fullName}): ${msg}`, "error");
        } finally {
            activeGitOps.delete(pullController);
            if (state.busyRepos.delete(repo.fullName) && !state.destroyed) {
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
        const opEpoch = sessionEpoch;
        state.busyRepos.add(repo.fullName);
        setStatus(`Deleting ${repo.fullName}…`, "warn");
        try {
            const removed = await deps.deleteLocalRepo(
                cloneDirSnapshot,
                targetPath,
            );
            if (state.destroyed) return;
            reconcileLocalRepo(repo, cloneDirSnapshot);
            recordInteraction(repo.fullName, "deleted", removed);
            if (isSessionStale(opEpoch)) return;
            state.busyRepos.delete(repo.fullName);
            setStatus(`Deleted ${formatShortPath(removed)}`, "ok");
        } catch (err) {
            if (state.destroyed) return;
            const msg = errorMessage(err);
            if (msg.startsWith(DIRECTORY_NOT_FOUND_PREFIX)) {
                reconcileLocalRepo(repo, cloneDirSnapshot);
            }
            if (isSessionStale(opEpoch)) return;
            state.busyRepos.delete(repo.fullName);
            setStatus(`Delete failed: ${msg}`, "error");
        } finally {
            if (state.busyRepos.delete(repo.fullName) && !state.destroyed) {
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
        const editor = ctx.primaryEditor;
        if (!editor) {
            setStatus("No editor found. Set $VISUAL or $EDITOR.", "error");
            return;
        }
        if (editor.isTerminal) {
            if (terminalHandoffActive) return;
            terminalHandoffActive = true;
        }
        const opEpoch = sessionEpoch;
        setStatus(`Opening ${repo.fullName} in ${editor.label}…`, "ok");
        void deps
            .openInEditor(localPath, editor, ctx.terminalHooks)
            .then(() => {
                recordInteraction(repo.fullName, "opened", localPath);
                if (!isSessionStale(opEpoch)) {
                    setStatus(
                        `Opened ${repo.fullName} in ${editor.label}.`,
                        "ok",
                    );
                }
            })
            .catch((err) => {
                if (state.destroyed) return;
                const msg = errorMessage(err);
                if (msg.startsWith(DIRECTORY_NOT_FOUND_PREFIX)) {
                    reconcileLocalRepo(repo, cloneDirSnapshot);
                }
                if (isSessionStale(opEpoch)) {
                    ctx.render();
                    return;
                }
                setStatus(`Failed to open ${editor.label}: ${msg}`, "error");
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
            setStatus(errorMessage(err), "error");
            return;
        }
        const opEpoch = sessionEpoch;
        setStatus(`Opening ${repo.fullName} on GitHub…`, "ok");
        void deps
            .openInBrowser(url)
            .then(() => {
                recordInteraction(repo.fullName, "browser");
                if (!isSessionStale(opEpoch)) {
                    setStatus(`Opened ${repo.fullName} on GitHub.`, "ok");
                }
            })
            .catch((err) => {
                if (!isSessionStale(opEpoch)) {
                    setStatus(
                        `Failed to open browser: ${errorMessage(err)}`,
                        "error",
                    );
                }
            });
    }

    function copySelected(): void {
        const repo = getSelectedRepo(state);
        if (!repo) return;
        const localPath = state.localRepos.get(repo.fullName);
        let target: string;
        let display: string;
        if (localPath) {
            target = localPath;
            display = formatShortPath(localPath);
        } else {
            try {
                target = getGitHubRepoUrl(repo);
                display = target;
            } catch (err) {
                setStatus(errorMessage(err), "error");
                return;
            }
        }
        const opEpoch = sessionEpoch;
        void deps
            .copyToClipboard(target)
            .then((copied) => {
                if (!isSessionStale(opEpoch)) {
                    setStatus(
                        copied
                            ? `Copied ${display}`
                            : "Clipboard copy unavailable.",
                        copied ? "ok" : "warn",
                    );
                }
            })
            .catch((err) => {
                if (!isSessionStale(opEpoch)) {
                    setStatus(`Failed to copy: ${errorMessage(err)}`, "error");
                }
            });
    }

    async function openAuthMenu(): Promise<void> {
        const hasClientId =
            deps.resolveClientId(state.config.clientId) !== null;
        const authMode: UIMode = {
            kind: "auth",
            ghToken: null,
            hasClientId,
            checkingGh: true,
        };
        ctx.setMode(authMode);
        const ghToken = await deps.readGhToken();
        if (state.destroyed || state.mode !== authMode) return;
        ctx.setMode({
            kind: "auth",
            ghToken,
            hasClientId,
            checkingGh: false,
        });
    }

    async function useGhAuth(): Promise<void> {
        const cachedToken =
            state.mode.kind === "auth" && !state.mode.checkingGh
                ? state.mode.ghToken
                : undefined;
        const controller = beginAuthAttempt();
        const token =
            cachedToken !== undefined ? cachedToken : await deps.readGhToken();
        if (isAuthStale(controller)) return;

        if (!token) {
            state.status = {
                text: "gh auth token unavailable. Run `gh auth login` first.",
                tone: "warn",
            };
            ctx.setMode({ kind: "browse" });
            return;
        }

        state.status = {
            text: "Verifying gh token with GitHub…",
            tone: "warn",
        };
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
            setStatus(`gh login failed: ${errorMessage(err)}`, "error");
        } finally {
            if (authAbort === controller) authAbort = null;
        }
    }

    async function saveVerifiedToken(
        token: string,
        controller: AbortController,
        message: (login: string) => string,
    ): Promise<void> {
        const session = await enqueueKeychainOp(async () => {
            if (isAuthStale(controller)) {
                throw new Error("Authentication cancelled");
            }
            const saved = await deps.authenticateAndSaveToken(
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
            state.status = {
                text: "Set AMULETS_GITHUB_CLIENT_ID env var or config.clientId for Device Flow.",
                tone: "warn",
            };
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
            await saveVerifiedToken(
                token,
                controller,
                (login) => `Signed in as @${login} (keychain).`,
            );
        } catch (err) {
            if (isAuthStale(controller)) return;
            state.status = {
                text: `Device login failed: ${errorMessage(err)}`,
                tone: "error",
            };
            ctx.setMode({ kind: "browse" });
        } finally {
            if (authAbort === controller) authAbort = null;
        }
    }

    async function finishPatLogin(rawToken: string): Promise<void> {
        const token = rawToken.trim();
        ctx.setMode({ kind: "browse" });
        if (!token) return;

        const controller = beginAuthAttempt();
        setStatus("Verifying token with GitHub…", "warn");
        try {
            await saveVerifiedToken(
                token,
                controller,
                (login) => `Signed in as @${login} (saved to OS Keychain).`,
            );
        } catch (err) {
            if (isAuthStale(controller)) return;
            setStatus(`Token login failed: ${errorMessage(err)}`, "error");
        } finally {
            if (authAbort === controller) authAbort = null;
        }
    }

    function signOut(): void {
        const controller = beginAuthAttempt();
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
                    `Signed out, but failed to remove Keychain token: ${errorMessage(err)}`,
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
                const cloneDir = expandPath(trimmed);
                updateConfig(
                    {
                        cloneDir,
                        protocol: state.config.protocol,
                        shallow: state.config.shallow,
                        clientId: state.config.clientId,
                    },
                    `Clone directory set to ${formatShortPath(cloneDir)}`,
                );
            } catch (err) {
                state.status = {
                    text: `Invalid directory: ${errorMessage(err)}`,
                    tone: "error",
                };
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

    function abortAll(): void {
        cancelSync();
        cancelPendingAuth();
        cancelGitOps();
    }

    return {
        setStatus,
        cancelPendingAuth,
        startSync,
        cloneOrRequestDelete,
        pullSelected,
        confirmDelete,
        openSelectedInEditor,
        openSelectedInBrowser,
        copySelected,
        openAuthMenu,
        useGhAuth,
        startDeviceFlow,
        finishPatLogin,
        signOut,
        saveCloneDir,
        toggleProtocol,
        abortAll,
    };
}
