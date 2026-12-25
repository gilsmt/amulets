import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { expandPath, getCacheDir, getXdgDir, writeTextAtomic } from "./fs.ts";
import type { AppConfig } from "./types.ts";

function getConfigPath(): string {
    return join(getXdgDir("XDG_CONFIG_HOME", ".config"), "config.json");
}

export function getCachePath(login: string): string {
    const safeLogin = login.replace(/[^a-zA-Z0-9._-]/g, "_");
    return join(getCacheDir(), `stars-${safeLogin}.json`);
}

export function getSessionCachePath(): string {
    return join(getCacheDir(), "session.json");
}

export function loadConfig(): AppConfig {
    const fallback: AppConfig = {
        cloneDir: resolve(join(homedir(), "Downloads")),
        protocol: "https",
        shallow: false,
        clientId: undefined,
    };

    try {
        const parsed: unknown = JSON.parse(
            readFileSync(getConfigPath(), "utf8"),
        );
        if (typeof parsed !== "object" || parsed === null) return fallback;
        const raw = parsed as Record<string, unknown>;
        const rawCloneDir = raw.cloneDir;
        const rawClientId = raw.clientId;
        return {
            cloneDir:
                typeof rawCloneDir === "string" && rawCloneDir.trim().length > 0
                    ? expandPath(rawCloneDir)
                    : fallback.cloneDir,
            protocol: raw.protocol === "ssh" ? "ssh" : "https",
            shallow: raw.shallow === true,
            clientId:
                typeof rawClientId === "string" && rawClientId.trim().length > 0
                    ? rawClientId.trim()
                    : undefined,
        };
    } catch {
        return fallback;
    }
}

export function saveConfig(config: AppConfig): void {
    const serialized = `${JSON.stringify(
        {
            cloneDir: expandPath(config.cloneDir),
            protocol: config.protocol,
            shallow: config.shallow,
            ...(config.clientId ? { clientId: config.clientId } : {}),
        },
        null,
        2,
    )}\n`;
    writeTextAtomic(getConfigPath(), serialized);
}
