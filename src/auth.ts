import { secrets } from "bun";
import type { AuthSession, AuthSource, DeviceCodeResponse } from "./types.ts";

const KEYCHAIN_SERVICE = "amulets";
const KEYCHAIN_ACCOUNT = "github-token";
const GITHUB_API = "https://api.github.com";

// GitHub's OAuth endpoints expect form-encoded bodies, not JSON.
const OAUTH_HEADERS = {
    Accept: "application/json",
    "Content-Type": "application/x-www-form-urlencoded",
    "User-Agent": "amulets",
} as const;

export function readEnvToken(): string | null {
    return (
        process.env.GITHUB_TOKEN?.trim() || process.env.GH_TOKEN?.trim() || null
    );
}

export async function readGhToken(): Promise<string | null> {
    try {
        const proc = Bun.spawn(["gh", "auth", "token"], {
            stdout: "pipe",
            stderr: "ignore",
        });
        const text = (await new Response(proc.stdout).text()).trim();
        const code = await proc.exited;
        if (code === 0 && text.length > 0) return text;
        return null;
    } catch {
        return null;
    }
}

export async function isGhAvailable(): Promise<boolean> {
    const token = await readGhToken();
    return token !== null;
}

async function readKeychainToken(): Promise<string | null> {
    try {
        const token = await secrets.get({
            service: KEYCHAIN_SERVICE,
            name: KEYCHAIN_ACCOUNT,
        });
        return token && token.trim().length > 0 ? token.trim() : null;
    } catch {
        return null;
    }
}

export async function saveKeychainToken(token: string): Promise<void> {
    await secrets.set({
        service: KEYCHAIN_SERVICE,
        name: KEYCHAIN_ACCOUNT,
        value: token.trim(),
    });
}

export async function deleteKeychainToken(): Promise<boolean> {
    return secrets.delete({
        service: KEYCHAIN_SERVICE,
        name: KEYCHAIN_ACCOUNT,
    });
}

export async function fetchViewerLogin(
    token: string,
    signal?: AbortSignal,
): Promise<string> {
    const res = await fetch(`${GITHUB_API}/user`, {
        headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/vnd.github+json",
            "User-Agent": "amulets",
        },
        signal,
    });
    if (!res.ok) {
        throw new Error(`GitHub authentication failed (${res.status})`);
    }
    const data = (await res.json()) as { login?: string };
    if (!data.login) {
        throw new Error("GitHub response missing user login");
    }
    return data.login;
}

export async function resolveAuthSession(): Promise<AuthSession | null> {
    const candidates: Array<{
        source: AuthSource;
        get: () => Promise<string | null>;
    }> = [
        { source: "env", get: async () => readEnvToken() },
        { source: "keychain", get: readKeychainToken },
        { source: "gh", get: readGhToken },
    ];

    for (const candidate of candidates) {
        const token = await candidate.get();
        if (!token) continue;
        try {
            const login = await fetchViewerLogin(token);
            return { token, login, source: candidate.source };
        } catch {
            // Token expired, revoked, or network unavailable — try next source
        }
    }
    return null;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
        return Promise.reject(new Error("Device login cancelled"));
    }
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            clearTimeout(timer);
            reject(new Error("Device login cancelled"));
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}

export function resolveClientId(configClientId?: string): string | null {
    const fromEnv = process.env.AMULETS_GITHUB_CLIENT_ID?.trim();
    if (fromEnv) return fromEnv;
    if (configClientId?.trim()) return configClientId.trim();
    return null;
}

export async function requestDeviceCode(
    clientId: string,
    signal?: AbortSignal,
): Promise<DeviceCodeResponse> {
    const res = await fetch("https://github.com/login/device/code", {
        method: "POST",
        headers: OAUTH_HEADERS,
        body: new URLSearchParams({
            client_id: clientId,
            scope: "read:user repo",
        }),
        signal,
    });

    if (!res.ok) {
        throw new Error(`Device code request failed (${res.status})`);
    }

    const data = (await res.json()) as Partial<DeviceCodeResponse> & {
        error_description?: string;
    };
    if (!data.device_code || !data.user_code || !data.verification_uri) {
        throw new Error(
            data.error_description ??
                "Invalid device code response from GitHub",
        );
    }

    return {
        device_code: data.device_code,
        user_code: data.user_code,
        verification_uri: data.verification_uri,
        expires_in: data.expires_in ?? 900,
        interval: data.interval ?? 5,
    };
}

export async function pollDeviceToken(
    clientId: string,
    device: DeviceCodeResponse,
    signal?: AbortSignal,
): Promise<string> {
    let intervalMs = Math.max(device.interval, 5) * 1000;
    const deadline = Date.now() + device.expires_in * 1000;

    while (Date.now() < deadline) {
        await sleepAbortable(intervalMs, signal);

        const res = await fetch("https://github.com/login/oauth/access_token", {
            method: "POST",
            headers: OAUTH_HEADERS,
            body: new URLSearchParams({
                client_id: clientId,
                device_code: device.device_code,
                grant_type: "urn:ietf:params:oauth:grant-type:device_code",
            }),
            signal,
        });

        if (!res.ok) {
            throw new Error(`Device token exchange failed (${res.status})`);
        }

        const body = (await res.json()) as {
            access_token?: string;
            error?: string;
            error_description?: string;
            interval?: number;
        };

        if (body.access_token) {
            return body.access_token;
        }

        switch (body.error) {
            case "authorization_pending":
                break;
            case "slow_down":
                intervalMs =
                    typeof body.interval === "number"
                        ? body.interval * 1000
                        : intervalMs + 5000;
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
