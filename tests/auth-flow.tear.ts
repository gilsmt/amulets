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
import type { DeviceCode, StarredRepo } from "../src/types.ts";
import { mountAmuletsUI } from "../src/ui/index.ts";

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

function makeRepos(login: string, count: number): StarredRepo[] {
    return Array.from({ length: count }, (_, i) => ({
        fullName: `${login}/repo-${i}`,
        owner: login,
        name: `repo-${i}`,
        description: `Repo ${i}`,
        language: "TypeScript",
        stars: 10 + i,
        isPrivate: false,
        isFork: false,
        isArchived: false,
        pushedAt: "2026-01-01T00:00:00Z",
        starredAt: "2026-01-01T00:00:00Z",
        cloneUrl: `https://github.com/${login}/repo-${i}.git`,
        sshUrl: `git@github.com:${login}/repo-${i}.git`,
    }));
}

interface PendingOp<T> {
    deferred: Deferred<T>;
    aborted: boolean;
    meta: string;
}

interface AuthApp {
    setup: TestRendererSetup;
    ui: ReturnType<typeof mountAmuletsUI>;
    cacheDir: string;
    prevCacheHome: string | undefined;
    keychainToken: string | null;
    lastDeleteFailed: boolean;
    pendingGhReads: PendingOp<string | null>[];
    pendingDeviceCodes: PendingOp<DeviceCode>[];
    pendingPollTokens: PendingOp<string>[];
    pendingLoginChecks: PendingOp<string>[];
    pendingKeychainSaves: PendingOp<void>[];
    pendingKeychainDeletes: PendingOp<boolean>[];
    pendingSyncs: PendingOp<{ repos: StarredRepo[]; totalCount: number }>[];
    tokenCounter: number;
}

type Act =
    | { op: "openAuth" }
    | { op: "chooseGh" }
    | { op: "chooseDevice" }
    | { op: "choosePat" }
    | { op: "submitPat" }
    | { op: "signOut" }
    | { op: "escape" }
    | { op: "ctrlC" }
    | { op: "finishGhRead"; found: boolean }
    | { op: "finishDeviceCode"; ok: boolean }
    | { op: "finishPollToken"; ok: boolean }
    | { op: "finishLoginCheck"; ok: boolean }
    | { op: "finishKeychainSave" }
    | { op: "finishKeychainDelete"; ok: boolean }
    | { op: "finishSync"; ok: boolean };

interface Snap {
    mode: string;
    totalRepos: number;
    clonedCount: number;
    keychainToken: string | null;
    lastDeleteFailed: boolean;
    frameHasPat: boolean;
    frameLogin: string | null;
    pendingGhReads: number;
    pendingDeviceCodes: number;
    pendingPollTokens: number;
    pendingLoginChecks: number;
    pendingKeychainSaves: number;
    pendingKeychainDeletes: number;
    pendingSyncs: number;
}

interface State {
    signedOutWithoutNewLogin: boolean;
}

const PAT_SECRET = "ghp_tear_auth_secret";

const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
};

function trackAbort<T>(op: PendingOp<T>, signal?: AbortSignal): void {
    if (signal?.aborted) {
        op.aborted = true;
        op.deferred.reject(new Error("aborted"));
        return;
    }
    signal?.addEventListener(
        "abort",
        () => {
            op.aborted = true;
            op.deferred.reject(new Error("aborted"));
        },
        { once: true },
    );
}

const authHost = host<AuthApp, Act, null, Snap>({
    async open() {
        const cacheDir = mkdtempSync(join(tmpdir(), "amulets-tear-auth-"));
        const prevCacheHome = process.env.XDG_CACHE_HOME;
        process.env.XDG_CACHE_HOME = cacheDir;

        const setup = await createTestRenderer({
            width: 80,
            height: 14,
            exitOnCtrlC: false,
        });

        const app: AuthApp = {
            setup,
            ui: undefined as unknown as ReturnType<typeof mountAmuletsUI>,
            cacheDir,
            prevCacheHome,
            keychainToken: "tok-init",
            lastDeleteFailed: false,
            pendingGhReads: [],
            pendingDeviceCodes: [],
            pendingPollTokens: [],
            pendingLoginChecks: [],
            pendingKeychainSaves: [],
            pendingKeychainDeletes: [],
            pendingSyncs: [],
            tokenCounter: 1,
        };

        app.ui = mountAmuletsUI(setup.renderer, {
            config: {
                cloneDir: "/tmp/amulets-tear-auth-dir",
                protocol: "https",
                shallow: false,
                clientId: "test-client-id",
            },
            initialSession: {
                token: "tok-init",
                login: "alice",
                source: "keychain",
            },
            initialRepos: makeRepos("alice", 2),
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
                detectEditor: () => null,
                openInEditor: async () => {},
                openInBrowser: async () => {},
                recordHistory: () => [],
                readGhToken: () => {
                    const op: PendingOp<string | null> = {
                        deferred: deferred(),
                        aborted: false,
                        meta: "gh",
                    };
                    app.pendingGhReads.push(op);
                    return op.deferred.promise;
                },
                requestDeviceCode: (_clientId, signal) => {
                    const op: PendingOp<DeviceCode> = {
                        deferred: deferred(),
                        aborted: false,
                        meta: "device-code",
                    };
                    trackAbort(op, signal);
                    app.pendingDeviceCodes.push(op);
                    return op.deferred.promise;
                },
                pollDeviceToken: (_clientId, _device, signal) => {
                    const op: PendingOp<string> = {
                        deferred: deferred(),
                        aborted: false,
                        meta: `tok-dev-${app.tokenCounter++}`,
                    };
                    trackAbort(op, signal);
                    app.pendingPollTokens.push(op);
                    return op.deferred.promise;
                },
                fetchViewerLogin: (token, signal) => {
                    const op: PendingOp<string> = {
                        deferred: deferred(),
                        aborted: false,
                        meta: token,
                    };
                    trackAbort(op, signal);
                    app.pendingLoginChecks.push(op);
                    return op.deferred.promise;
                },
                authenticateAndSaveToken: async (rawToken, signal) => {
                    const token = rawToken.trim();
                    const loginOp: PendingOp<string> = {
                        deferred: deferred(),
                        aborted: false,
                        meta: token,
                    };
                    trackAbort(loginOp, signal);
                    app.pendingLoginChecks.push(loginOp);
                    const login = await loginOp.deferred.promise;
                    if (signal?.aborted) {
                        throw new Error("Authentication cancelled");
                    }
                    const saveOp: PendingOp<void> = {
                        deferred: deferred(),
                        aborted: false,
                        meta: token,
                    };
                    app.pendingKeychainSaves.push(saveOp);
                    await saveOp.deferred.promise;
                    app.keychainToken = token;
                    return { token, login, source: "keychain" };
                },
                deleteKeychainToken: () => {
                    const op: PendingOp<boolean> = {
                        deferred: deferred(),
                        aborted: false,
                        meta: "delete",
                    };
                    app.pendingKeychainDeletes.push(op);
                    return op.deferred.promise;
                },
                fetchStars: ({ signal }) => {
                    const op: PendingOp<{
                        repos: StarredRepo[];
                        totalCount: number;
                    }> = {
                        deferred: deferred(),
                        aborted: false,
                        meta: "sync",
                    };
                    trackAbort(op, signal);
                    app.pendingSyncs.push(op);
                    return op.deferred.promise;
                },
            },
        });

        await setup.renderOnce();
        return app;
    },
    async act(app, a) {
        switch (a.op) {
            case "openAuth":
                app.setup.mockInput.pressKey("a");
                break;
            case "chooseGh":
                app.setup.mockInput.pressKey("g");
                break;
            case "chooseDevice":
                app.setup.mockInput.pressKey("d");
                break;
            case "choosePat":
                app.setup.mockInput.pressKey("t");
                break;
            case "submitPat":
                await app.setup.mockInput.typeText(PAT_SECRET);
                app.setup.mockInput.pressEnter();
                break;
            case "signOut":
                app.setup.mockInput.pressKey("x");
                break;
            case "escape":
                app.setup.mockInput.pressEscape();
                // Wait past OpenTUI's 50ms escape disambiguation window so Esc
                // isn't merged with the next action's keystroke as Alt+<key>.
                await Bun.sleep(60);
                break;
            case "ctrlC":
                app.setup.mockInput.pressCtrlC();
                break;
            case "finishGhRead": {
                const op = app.pendingGhReads.shift();
                if (op && !op.aborted) {
                    op.deferred.resolve(
                        a.found ? `tok-gh-${app.tokenCounter++}` : null,
                    );
                }
                break;
            }
            case "finishDeviceCode": {
                const op = app.pendingDeviceCodes.shift();
                if (op && !op.aborted) {
                    if (a.ok) {
                        op.deferred.resolve({
                            deviceCode: "dev-1",
                            userCode: "ABCD-1234",
                            verificationUri: "https://github.com/login/device",
                            expiresIn: 900,
                            interval: 5,
                        });
                    } else {
                        op.deferred.reject(new Error("device code error"));
                    }
                }
                break;
            }
            case "finishPollToken": {
                const op = app.pendingPollTokens.shift();
                if (op && !op.aborted) {
                    if (a.ok) {
                        op.deferred.resolve(op.meta);
                    } else {
                        op.deferred.reject(new Error("denied"));
                    }
                }
                break;
            }
            case "finishLoginCheck": {
                const op = app.pendingLoginChecks.shift();
                if (op && !op.aborted) {
                    if (a.ok) {
                        op.deferred.resolve("bob");
                    } else {
                        op.deferred.reject(new Error("401"));
                    }
                }
                break;
            }
            case "finishKeychainSave": {
                const op = app.pendingKeychainSaves.shift();
                if (op) {
                    op.deferred.resolve();
                }
                break;
            }
            case "finishKeychainDelete": {
                const op = app.pendingKeychainDeletes.shift();
                if (op) {
                    if (a.ok) {
                        const had = app.keychainToken !== null;
                        app.keychainToken = null;
                        app.lastDeleteFailed = false;
                        op.deferred.resolve(had);
                    } else {
                        app.lastDeleteFailed = true;
                        op.deferred.reject(new Error("keychain locked"));
                    }
                }
                break;
            }
            case "finishSync": {
                const op = app.pendingSyncs.shift();
                if (op && !op.aborted) {
                    if (a.ok) {
                        const repos = makeRepos("bob", 2);
                        op.deferred.resolve({
                            repos,
                            totalCount: repos.length,
                        });
                    } else {
                        op.deferred.reject(new Error("offline"));
                    }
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
        const frame = app.setup.captureCharFrame();
        const firstLine = frame.split("\n")[0] ?? "";
        const loginMatch = firstLine.match(/@([a-z0-9_-]+)/i);
        return {
            mode: st.mode,
            totalRepos: st.totalRepos,
            clonedCount: st.clonedCount,
            keychainToken: app.keychainToken,
            lastDeleteFailed: app.lastDeleteFailed,
            frameHasPat: frame.includes(PAT_SECRET),
            frameLogin: loginMatch?.[1] ?? null,
            pendingGhReads: app.pendingGhReads.length,
            pendingDeviceCodes: app.pendingDeviceCodes.length,
            pendingPollTokens: app.pendingPollTokens.length,
            pendingLoginChecks: app.pendingLoginChecks.length,
            pendingKeychainSaves: app.pendingKeychainSaves.length,
            pendingKeychainDeletes: app.pendingKeychainDeletes.length,
            pendingSyncs: app.pendingSyncs.length,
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

export default test<Act, State, { auth: typeof authHost }>({
    id: "amulets-auth-flow",
    maxSteps: 16,
    hosts: { auth: authHost },
    state: () => ({ signedOutWithoutNewLogin: false }),
    choices(w): Choice<Act>[] {
        const s = w.snapshots.auth;
        const list: Choice<Act>[] = [];

        if (s.mode === "browse") {
            list.push(choice({ op: "openAuth" }, 3));
        } else if (s.mode === "auth") {
            list.push(
                choice({ op: "chooseGh" }, 2),
                choice({ op: "chooseDevice" }, 2),
                choice({ op: "choosePat" }, 2),
                choice({ op: "signOut" }, 3),
                choice({ op: "escape" }),
                choice({ op: "ctrlC" }),
            );
        } else if (s.mode === "auth-pat") {
            list.push(
                choice({ op: "submitPat" }, 3),
                choice({ op: "escape" }),
                choice({ op: "ctrlC" }),
            );
        } else if (s.mode === "auth-device") {
            list.push(choice({ op: "escape" }, 2), choice({ op: "ctrlC" }));
        }

        if (s.pendingGhReads > 0) {
            list.push(
                choice({ op: "finishGhRead", found: true }, 2),
                choice({ op: "finishGhRead", found: false }),
            );
        }
        if (s.pendingDeviceCodes > 0) {
            list.push(
                choice({ op: "finishDeviceCode", ok: true }, 2),
                choice({ op: "finishDeviceCode", ok: false }),
            );
        }
        if (s.pendingPollTokens > 0) {
            list.push(
                choice({ op: "finishPollToken", ok: true }, 2),
                choice({ op: "finishPollToken", ok: false }),
            );
        }
        if (s.pendingLoginChecks > 0) {
            list.push(
                choice({ op: "finishLoginCheck", ok: true }, 2),
                choice({ op: "finishLoginCheck", ok: false }),
            );
        }
        if (s.pendingKeychainSaves > 0) {
            list.push(choice({ op: "finishKeychainSave" }, 3));
        }
        if (s.pendingKeychainDeletes > 0) {
            list.push(
                choice({ op: "finishKeychainDelete", ok: true }, 3),
                choice({ op: "finishKeychainDelete", ok: false }),
            );
        }
        if (s.pendingSyncs > 0) {
            list.push(
                choice({ op: "finishSync", ok: true }),
                choice({ op: "finishSync", ok: false }),
            );
        }

        return list;
    },
    act(w, a) {
        if (a.op === "signOut") {
            w.state.signedOutWithoutNewLogin = true;
        } else if (
            a.op === "chooseGh" ||
            a.op === "chooseDevice" ||
            a.op === "submitPat"
        ) {
            w.state.signedOutWithoutNewLogin = false;
        }
        w.hosts.auth.send(a);
    },
    check(w) {
        const s = w.snapshots.auth;
        assert(
            !s.frameHasPat,
            "pat-never-rendered",
            "raw PAT secret appeared in frame",
        );
        if (w.state.signedOutWithoutNewLogin) {
            expect(s.frameLogin, "no-ghost-login-after-signout").toEqual(null);
            expect(s.totalRepos, "signed-out-has-no-repos").toEqual(0);
            expect(s.clonedCount, "signed-out-has-no-cloned").toEqual(0);
        }
        const keychainQuiet =
            s.pendingKeychainSaves === 0 && s.pendingKeychainDeletes === 0;
        if (
            w.state.signedOutWithoutNewLogin &&
            keychainQuiet &&
            !s.lastDeleteFailed
        ) {
            expect(s.keychainToken, "signed-out-keychain-cleared").toEqual(
                null,
            );
        }
    },
});
