import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, parse, resolve } from "node:path";
import { expandPath, getXdgDir, writeFileAtomic } from "./fs.ts";

export interface Config {
    cloneDir: string;
    protocol: "https" | "ssh";
    shallow: boolean;
    clientId?: string;
}

function getConfigPath(): string {
    return join(getXdgDir("XDG_CONFIG_HOME", ".config"), "config.json");
}

export function resolveCloneDir(input: string): string {
    const resolved = expandPath(input);
    if (parse(resolved).root === resolved) {
        throw new Error(
            `Refusing filesystem root as clone directory: ${resolved}`,
        );
    }
    return resolved;
}

export function loadConfig(): Config {
    const fallback: Config = {
        cloneDir: resolve(join(homedir(), "Downloads")),
        protocol: "https",
        shallow: false,
        clientId: undefined,
    };

    let raw: unknown;
    try {
        raw = JSON.parse(readFileSync(getConfigPath(), "utf8"));
    } catch {
        return fallback;
    }
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        return fallback;
    }

    const data = raw as Record<string, unknown>;
    let cloneDir = fallback.cloneDir;
    if (typeof data.cloneDir === "string" && data.cloneDir.trim().length > 0) {
        try {
            cloneDir = resolveCloneDir(String(data.cloneDir));
        } catch {
            // Keep default cloneDir if the saved path is invalid or a filesystem root.
        }
    }
    const clientId =
        typeof data.clientId === "string" && data.clientId.trim().length > 0
            ? String(data.clientId).trim()
            : undefined;

    return {
        cloneDir,
        protocol: data.protocol === "ssh" ? "ssh" : "https",
        shallow: data.shallow === true,
        clientId,
    };
}

export function saveConfig(config: Config): void {
    const serialized = `${JSON.stringify(
        {
            cloneDir: resolveCloneDir(config.cloneDir),
            protocol: config.protocol,
            shallow: config.shallow,
            ...(config.clientId ? { clientId: config.clientId } : {}),
        },
        null,
        2,
    )}\n`;
    writeFileAtomic(getConfigPath(), serialized);
}
