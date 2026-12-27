import { randomBytes } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export class DirectoryNotFoundError extends Error {
    constructor(dirPath: string) {
        super(`Directory not found: ${dirPath}`);
        this.name = "DirectoryNotFoundError";
    }
}

export function getXdgDir(
    envVar: "XDG_CONFIG_HOME" | "XDG_CACHE_HOME" | "XDG_STATE_HOME",
    fallbackDir: string,
): string {
    const xdg = process.env[envVar]?.trim();
    return xdg && isAbsolute(xdg)
        ? join(xdg, "amulets")
        : join(homedir(), fallbackDir, "amulets");
}

export function getCacheDir(): string {
    return getXdgDir("XDG_CACHE_HOME", ".cache");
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

export function shortenPath(absPath: string): string {
    const home = homedir();
    if (absPath === home) return "~";
    if (absPath.startsWith(`${home}${sep}`) || absPath.startsWith(`${home}/`)) {
        return `~/${absPath.slice(home.length + 1)}`;
    }
    return absPath;
}

export function assertInDir(baseDir: string, targetPath: string): void {
    const base = expandPath(baseDir);
    const target = resolve(targetPath);
    const rel = relative(base, target);
    if (
        rel.length === 0 ||
        isAbsolute(rel) ||
        rel === ".." ||
        rel.startsWith(`..${sep}`)
    ) {
        throw new Error(`Refusing path outside ${base}: ${target}`);
    }
}

export function writeFileAtomic(filePath: string, serialized: string): void {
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
