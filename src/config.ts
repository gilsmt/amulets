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

    try {
        const raw: unknown = JSON.parse(readFileSync(getConfigPath(), "utf8"));
        if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
            return fallback;
        }
        const {
            cloneDir: rawCloneDir,
            protocol,
            shallow,
            clientId: rawClientId,
        } = raw as Record<string, unknown>;
        let cloneDir = fallback.cloneDir;
        if (typeof rawCloneDir === "string" && rawCloneDir.trim().length > 0) {
            try {
                cloneDir = resolveCloneDir(rawCloneDir);
            } catch {
                // Keep default cloneDir if the saved path is invalid or a filesystem root.
            }
        }
        return {
            cloneDir,
            protocol: protocol === "ssh" ? "ssh" : "https",
            shallow: shallow === true,
            clientId:
                typeof rawClientId === "string" && rawClientId.trim().length > 0
                    ? rawClientId.trim()
                    : undefined,
        };
    } catch {
        return fallback;
    }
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
