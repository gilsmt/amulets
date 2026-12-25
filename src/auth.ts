import { createHash } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { secrets } from "bun";
import { getCacheDir, writeTextAtomic } from "./fs.ts";
import { fetchGitHubJson } from "./github.ts";

export type AuthSource = "env" | "gh" | "keychain";

export interface AuthSession {
    readonly token: string;
    readonly login: string;
    readonly source: AuthSource;
}

export interface DeviceCode {
    readonly deviceCode: string;
    readonly userCode: string;
    readonly verificationUri: string;
    readonly expiresIn: number;
    readonly interval: number;
}

const KEYCHAIN_SERVICE = "amulets";
const KEYCHAIN_ACCOUNT = "github-token";
const GITHUB_API = "https://api.github.com";
const GITHUB_DEVICE_CODE_URL = "https://github.com/login/device/code";
const GITHUB_OAUTH_TOKEN_URL = "https://github.com/login/oauth/access_token";
const GH_TOKEN_TIMEOUT_MS = 5_000;
const SHA256_HEX_LENGTH = 64;
const DEFAULT_DEVICE_EXPIRES_SEC = 900;
const MIN_DEVICE_POLL_INTERVAL_SEC = 5;
const DEVICE_SLOW_DOWN_STEP_MS = 5_000;

// GitHub's OAuth endpoints expect form-encoded bodies, not JSON.
const OAUTH_HEADERS = {
    Accept: "application/json",
    "Content-Type": "application/x-www-form-urlencoded",
} as const;

interface ResolveAuthSessionOptions {
    readEnvToken?: () => string | null;
    readKeychainToken?: () => Promise<string | null>;
    readGhToken?: () => Promise<string | null>;
    fetchViewerLogin?: (token: string) => Promise<string>;
}

interface RawDeviceCodeResponse {
    device_code?: string;
    user_code?: string;
    verification_uri?: string;
    expires_in?: number;
    interval?: number;
    error_description?: string;
}

function getSessionCachePath(): string {
    return join(getCacheDir(), "session.json");
}

function hashToken(token: string): string {
    return createHash("sha256").update(token).digest("hex");
}

async function readKeychainToken(): Promise<string | null> {
    try {
        const token = await secrets.get({
            service: KEYCHAIN_SERVICE,
            name: KEYCHAIN_ACCOUNT,
        });
        return token?.trim() || null;
    } catch {
        return null;
    }
}

async function saveKeychainToken(token: string): Promise<void> {
    await secrets.set({
        service: KEYCHAIN_SERVICE,
        name: KEYCHAIN_ACCOUNT,
        value: token.trim(),
    });
}

function loadSessionCache(): { tokenHash: string; login: string } | null {
    try {
        const raw: unknown = JSON.parse(
            readFileSync(getSessionCachePath(), "utf8"),
        );
        if (typeof raw !== "object" || raw === null) return null;
        const record = raw as Record<string, unknown>;
        if (
            record.version !== 1 ||
            typeof record.tokenHash !== "string" ||
            record.tokenHash.length !== SHA256_HEX_LENGTH ||
            typeof record.login !== "string" ||
            record.login.length === 0
        ) {
            return null;
        }
        return { tokenHash: record.tokenHash, login: record.login };
    } catch {
        return null;
    }
}

function saveSessionCache(token: string, login: string): void {
    try {
        writeTextAtomic(
            getSessionCachePath(),
            `${JSON.stringify({
                version: 1,
                tokenHash: hashToken(token),
                login,
            })}\n`,
        );
    } catch {
        // Session caching is best-effort and must never fail authentication.
    }
}

export function readEnvToken(
    env: NodeJS.ProcessEnv = process.env,
): string | null {
    return env.GITHUB_TOKEN?.trim() || env.GH_TOKEN?.trim() || null;
}

export async function readGhToken(
    timeoutMs: number = GH_TOKEN_TIMEOUT_MS,
): Promise<string | null> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
        const proc = Bun.spawn(["gh", "auth", "token"], {
            stdin: "ignore",
            stdout: "pipe",
            stderr: "ignore",
            env: process.env,
        });
        const resultPromise = Promise.all([proc.stdout.text(), proc.exited])
            .then(([raw, code]) => {
                const text = raw.trim();
                return code === 0 && text.length > 0 ? text : null;
            })
            .catch(() => null);

        const timeoutPromise = new Promise<null>((resolve) => {
            timer = setTimeout(() => {
                try {
                    proc.kill("SIGKILL");
                    proc.unref();
                } catch {
                    // Process already exited.
                }
                resolve(null);
            }, timeoutMs);
        });

        return await Promise.race([resultPromise, timeoutPromise]);
    } catch {
        return null;
    } finally {
        if (timer !== null) clearTimeout(timer);
    }
}

export function resolveClientId(configClientId?: string): string | null {
    return (
        process.env.AMULETS_GITHUB_CLIENT_ID?.trim() ||
        configClientId?.trim() ||
        null
    );
}

export function clearSessionCache(): void {
    try {
        rmSync(getSessionCachePath(), { force: true });
    } catch {
        // Best-effort cleanup of cached session metadata.
    }
}

export async function deleteKeychainToken(): Promise<boolean> {
    clearSessionCache();
    return secrets.delete({
        service: KEYCHAIN_SERVICE,
        name: KEYCHAIN_ACCOUNT,
    });
}

export async function fetchViewerLogin(
    token: string,
    signal?: AbortSignal,
): Promise<string> {
    const { login } = await fetchGitHubJson<{ login?: string }>(
        `${GITHUB_API}/user`,
        {
            headers: {
                Authorization: `Bearer ${token}`,
                Accept: "application/vnd.github+json",
            },
            signal,
        },
        "GitHub authentication failed",
    );
    if (!login) {
        throw new Error("GitHub response missing user login");
    }
    return login;
}

export async function authenticateAndSaveToken(
    rawToken: string,
    signal?: AbortSignal,
): Promise<AuthSession> {
    const token = rawToken.trim();
    const login = await fetchViewerLogin(token, signal);
    if (signal?.aborted) {
        throw new Error("Authentication cancelled");
    }
    await saveKeychainToken(token);
    saveSessionCache(token, login);
    return { token, login, source: "keychain" };
}

export async function resolveAuthSession(
    options: ResolveAuthSessionOptions = {},
): Promise<AuthSession | null> {
    const getEnv = options.readEnvToken ?? readEnvToken;
    const getKeychain = options.readKeychainToken ?? readKeychainToken;
    const getGh = options.readGhToken ?? readGhToken;
    const verifyLogin = options.fetchViewerLogin ?? fetchViewerLogin;
    const cached = loadSessionCache();

    const candidates: Array<{
        source: AuthSource;
        get: () => Promise<string | null>;
    }> = [
        { source: "env", get: async () => getEnv() },
        { source: "keychain", get: getKeychain },
        { source: "gh", get: getGh },
    ];

    for (const candidate of candidates) {
        const token = await candidate.get();
        if (!token) continue;
        if (cached && cached.tokenHash === hashToken(token)) {
            return { token, login: cached.login, source: candidate.source };
        }
        try {
            const login = await verifyLogin(token);
            saveSessionCache(token, login);
            return { token, login, source: candidate.source };
        } catch {
            // Try the next credential source when a token is expired, revoked, or offline.
        }
    }
    return null;
}

export async function requestDeviceCode(
    clientId: string,
    signal?: AbortSignal,
): Promise<DeviceCode> {
    const data = await fetchGitHubJson<RawDeviceCodeResponse>(
        GITHUB_DEVICE_CODE_URL,
        {
            method: "POST",
            headers: OAUTH_HEADERS,
            body: new URLSearchParams({
                client_id: clientId,
                scope: "read:user repo",
            }),
            signal,
        },
        "Device code request failed",
    );

    if (!data.device_code || !data.user_code || !data.verification_uri) {
        throw new Error(
            data.error_description ??
                "Invalid device code response from GitHub",
        );
    }

    let parsedUri: URL;
    try {
        parsedUri = new URL(data.verification_uri);
    } catch {
        throw new Error("Invalid verification URL from GitHub");
    }
    if (parsedUri.protocol !== "https:") {
        throw new Error("Refusing non-HTTPS verification URL from GitHub");
    }

    return {
        deviceCode: data.device_code,
        userCode: data.user_code,
        verificationUri: parsedUri.toString(),
        expiresIn: data.expires_in ?? DEFAULT_DEVICE_EXPIRES_SEC,
        interval: data.interval ?? MIN_DEVICE_POLL_INTERVAL_SEC,
    };
}

export async function pollDeviceToken(
    clientId: string,
    device: DeviceCode,
    signal?: AbortSignal,
): Promise<string> {
    let intervalMs =
        Math.max(device.interval, MIN_DEVICE_POLL_INTERVAL_SEC) * 1000;
    const deadline = Date.now() + device.expiresIn * 1000;

    while (Date.now() < deadline) {
        try {
            await delay(intervalMs, undefined, { signal });
        } catch {
            throw new Error("Device login cancelled");
        }

        const body = await fetchGitHubJson<{
            access_token?: string;
            error?: string;
            error_description?: string;
            interval?: number;
        }>(
            GITHUB_OAUTH_TOKEN_URL,
            {
                method: "POST",
                headers: OAUTH_HEADERS,
                body: new URLSearchParams({
                    client_id: clientId,
                    device_code: device.deviceCode,
                    grant_type: "urn:ietf:params:oauth:grant-type:device_code",
                }),
                signal,
            },
            "Device token exchange failed",
        );

        if (body.access_token) {
            return body.access_token;
        }

        switch (body.error) {
            case "authorization_pending":
                break;
            case "slow_down":
                intervalMs =
                    typeof body.interval === "number" &&
                    Number.isFinite(body.interval)
                        ? Math.max(
                              body.interval,
                              MIN_DEVICE_POLL_INTERVAL_SEC,
                          ) * 1000
                        : intervalMs + DEVICE_SLOW_DOWN_STEP_MS;
                break;
            case "expired_token":
                throw new Error("Device code expired. Please try again.");
            case "access_denied":
                throw new Error("Authorization denied in browser.");
            default:
                throw new Error(
                    body.error_description ??
                        body.error ??
                        "Device login failed",
                );
        }
    }

    throw new Error("Device code expired. Please try again.");
}
