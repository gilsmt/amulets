import { randomBytes } from "node:crypto";
import {
    mkdirSync,
    readFileSync,
    renameSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { AppConfig } from "./types.ts";

function xdgDir(
    envVar: "XDG_CONFIG_HOME" | "XDG_CACHE_HOME" | "XDG_STATE_HOME",
    fallbackDir: string,
): string {
    const xdg = process.env[envVar]?.trim();
    return xdg && isAbsolute(xdg)
        ? join(xdg, "amulets")
        : join(homedir(), fallbackDir, "amulets");
}

function getConfigPath(): string {
    return join(xdgDir("XDG_CONFIG_HOME", ".config"), "config.json");
}

export function getCacheDir(): string {
    return xdgDir("XDG_CACHE_HOME", ".cache");
}

export function getCachePath(login: string): string {
    const safeLogin = login.replace(/[^a-zA-Z0-9._-]/g, "_");
    return join(getCacheDir(), `stars-${safeLogin}.json`);
}

export function getSessionCachePath(): string {
    return join(getCacheDir(), "session.json");
}

export function getHistoryPath(): string {
    return join(xdgDir("XDG_STATE_HOME", ".local/state"), "history.json");
}

export function expandPath(input: string): string {
    const trimmed = input.trim();
    if (trimmed.length === 0) {
        throw new Error("Cannot expand an empty path");
    }
    if (trimmed === "~") return resolve(homedir());
    if (trimmed.startsWith("~/") || trimmed.startsWith(`~${sep}`)) {
        return resolve(join(homedir(), trimmed.slice(2)));
    }
    return resolve(trimmed);
}

export function formatShortPath(absPath: string): string {
    const home = homedir();
    if (absPath === home) return "~";
    if (absPath.startsWith(`${home}${sep}`) || absPath.startsWith(`${home}/`)) {
        return `~/${absPath.slice(home.length + 1)}`;
    }
    return absPath;
}

export function writeTextAtomic(filePath: string, serialized: string): void {
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    const tmpPath = `${filePath}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
    writeFileSync(tmpPath, serialized, {
        encoding: "utf8",
        mode: 0o600,
        flag: "wx",
    });
    try {
        renameSync(tmpPath, filePath);
    } catch (err) {
        try {
            rmSync(tmpPath, { force: true });
        } catch {
            // Best-effort cleanup of temp file.
        }
        throw err;
    }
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
