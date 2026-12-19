import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { AppConfig } from "./types.ts";

function xdgDir(
    envVar: "XDG_CONFIG_HOME" | "XDG_CACHE_HOME",
    fallbackDir: string,
): string {
    const xdg = process.env[envVar];
    return xdg && xdg.length > 0
        ? join(xdg, "amulets")
        : join(homedir(), fallbackDir, "amulets");
}

function getConfigDir(): string {
    return xdgDir("XDG_CONFIG_HOME", ".config");
}

export function getCacheDir(): string {
    return xdgDir("XDG_CACHE_HOME", ".cache");
}

function getConfigPath(): string {
    return join(getConfigDir(), "config.json");
}

export function getCachePath(login: string): string {
    const safeLogin = login.replace(/[^a-zA-Z0-9._-]/g, "_");
    return join(getCacheDir(), `stars-${safeLogin}.json`);
}

function defaultConfig(): AppConfig {
    return {
        cloneDir: join(homedir(), "Downloads"),
        protocol: "https",
        shallow: false,
    };
}

export function expandPath(input: string): string {
    const trimmed = input.trim();
    if (trimmed.length === 0) {
        throw new Error("Cannot expand an empty path");
    }
    if (trimmed === "~") return homedir();
    if (trimmed.startsWith("~/")) return join(homedir(), trimmed.slice(2));
    return resolve(trimmed);
}

export function formatShortPath(absPath: string): string {
    const home = homedir();
    if (absPath === home) return "~";
    if (absPath.startsWith(`${home}/`))
        return `~/${absPath.slice(home.length + 1)}`;
    return absPath;
}

export function loadConfig(): AppConfig {
    const fallback = defaultConfig();
    const path = getConfigPath();
    if (!existsSync(path)) return fallback;

    try {
        const raw = JSON.parse(
            readFileSync(path, "utf8"),
        ) as Partial<AppConfig>;
        return {
            cloneDir:
                typeof raw.cloneDir === "string" &&
                raw.cloneDir.trim().length > 0
                    ? expandPath(raw.cloneDir)
                    : fallback.cloneDir,
            protocol: raw.protocol === "ssh" ? "ssh" : "https",
            shallow: raw.shallow === true,
            clientId:
                typeof raw.clientId === "string" &&
                raw.clientId.trim().length > 0
                    ? raw.clientId.trim()
                    : undefined,
        };
    } catch {
        return fallback;
    }
}

export function saveConfig(config: AppConfig): void {
    const path = getConfigPath();
    mkdirSync(dirname(path), { recursive: true });
    const payload: AppConfig = {
        cloneDir: expandPath(config.cloneDir),
        protocol: config.protocol,
        shallow: config.shallow,
        ...(config.clientId ? { clientId: config.clientId } : {}),
    };
    writeFileSync(path, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
}

export function getRepoTargetPath(
    cloneDir: string,
    owner: string,
    name: string,
): string {
    if (
        !owner ||
        !name ||
        owner.includes("/") ||
        owner.includes("\\") ||
        name.includes("/") ||
        name.includes("\\")
    ) {
        throw new Error(`Invalid repository path segment: ${owner}/${name}`);
    }
    if (owner === "." || owner === ".." || name === "." || name === "..") {
        throw new Error(`Unsafe repository path segment: ${owner}/${name}`);
    }
    const base = resolve(expandPath(cloneDir));
    const target = resolve(base, owner, name);
    assertContainedPath(base, target);
    return target;
}

export function assertContainedPath(baseDir: string, targetPath: string): void {
    const base = resolve(expandPath(baseDir));
    const target = resolve(targetPath);
    const rel = relative(base, target);
    if (
        rel.length === 0 ||
        isAbsolute(rel) ||
        rel === ".." ||
        rel.startsWith(`..${sep}`)
    ) {
        throw new Error(`Refusing path outside clone directory: ${target}`);
    }
}
