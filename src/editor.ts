import { existsSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import type { CliRenderer } from "@opentui/core";

export interface EditorCommand {
    readonly cmd: string;
    readonly args: readonly string[];
    readonly label: string;
    readonly isTerminal: boolean;
}

const TERMINAL_EDITORS = new Set([
    "nvim",
    "vim",
    "vi",
    "nano",
    "hx",
    "helix",
    "micro",
    "kak",
    "joe",
    "jed",
    "pico",
]);

const FALLBACK_EDITORS: ReadonlyArray<{
    readonly cli: string;
    readonly appPath?: string;
    readonly label: string;
}> = [
    {
        cli: "code",
        appPath: "/Applications/Visual Studio Code.app",
        label: "code",
    },
    { cli: "zed", appPath: "/Applications/Zed.app", label: "zed" },
    { cli: "cursor", appPath: "/Applications/Cursor.app", label: "cursor" },
    {
        cli: "windsurf",
        appPath: "/Applications/Windsurf.app",
        label: "windsurf",
    },
    {
        cli: "subl",
        appPath: "/Applications/Sublime Text.app",
        label: "subl",
    },
    { cli: "nvim", label: "nvim" },
    { cli: "vim", label: "vim" },
    { cli: "nano", label: "nano" },
    { cli: "hx", label: "hx" },
];

function tokenizeCommand(raw: string): string[] {
    const tokens: string[] = [];
    let current = "";
    let quote: "'" | '"' | null = null;
    let inToken = false;

    for (let i = 0; i < raw.length; i++) {
        const ch = raw[i]!;
        if (quote) {
            if (ch === "\\" && quote === '"' && i + 1 < raw.length) {
                current += raw[++i]!;
            } else if (ch === quote) {
                quote = null;
            } else {
                current += ch;
            }
            continue;
        }
        if (ch === "'" || ch === '"') {
            quote = ch;
            inToken = true;
            continue;
        }
        if (ch === "\\" && i + 1 < raw.length) {
            current += raw[++i]!;
            inToken = true;
            continue;
        }
        if (/\s/.test(ch)) {
            if (inToken) {
                tokens.push(current);
                current = "";
                inToken = false;
            }
            continue;
        }
        current += ch;
        inToken = true;
    }
    if (inToken) {
        tokens.push(current);
    }
    return tokens;
}

export function parseEditorCommand(raw: string): EditorCommand | null {
    const tokens = tokenizeCommand(raw.trim());
    const cmd = tokens[0];
    if (!cmd) return null;
    const args = tokens.slice(1);
    const label = basename(cmd);
    const isTerminal =
        TERMINAL_EDITORS.has(label) ||
        ((label === "emacs" || label === "emacsclient") &&
            (args.includes("-nw") || args.includes("--tty")));
    return { cmd, args, label, isTerminal };
}

function isCommandAvailable(
    cmd: string,
    which: (bin: string) => string | null,
    pathExists: (path: string) => boolean,
): boolean {
    if (isAbsolute(cmd) || cmd.includes("/")) {
        return pathExists(cmd);
    }
    return which(cmd) !== null;
}

export function detectEditor(
    env: Record<string, string | undefined> = process.env,
    which: (bin: string) => string | null = (bin) => Bun.which(bin),
    pathExists: (path: string) => boolean = existsSync,
    platform: NodeJS.Platform = process.platform,
): EditorCommand | null {
    for (const raw of [env.VISUAL, env.EDITOR]) {
        if (!raw || raw.trim().length === 0) continue;
        const parsed = parseEditorCommand(raw);
        if (parsed && isCommandAvailable(parsed.cmd, which, pathExists)) {
            return parsed;
        }
    }

    for (const candidate of FALLBACK_EDITORS) {
        if (which(candidate.cli)) {
            return parseEditorCommand(candidate.cli);
        }
        if (
            platform === "darwin" &&
            candidate.appPath &&
            pathExists(candidate.appPath)
        ) {
            return {
                cmd: "open",
                args: ["-a", candidate.appPath],
                label: candidate.label,
                isTerminal: false,
            };
        }
    }

    return null;
}

export async function openInEditor(
    targetPath: string,
    editor: EditorCommand,
    renderer?: CliRenderer,
): Promise<void> {
    if (!existsSync(targetPath)) {
        throw new Error(`Directory not found: ${targetPath}`);
    }

    const argv = [editor.cmd, ...editor.args, targetPath];

    if (editor.isTerminal) {
        if (renderer) {
            await renderer.suspend();
        }
        try {
            const result = Bun.spawnSync(argv, {
                stdin: "inherit",
                stdout: "inherit",
                stderr: "inherit",
            });
            if (result.exitCode !== 0) {
                throw new Error(
                    `${editor.label} exited with code ${result.exitCode}`,
                );
            }
        } finally {
            if (renderer) {
                await renderer.resume();
            }
        }
        return;
    }

    const proc = Bun.spawn(argv, {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
    });
    proc.unref();
}
