import { existsSync, statSync } from "node:fs";
import { basename, isAbsolute, sep } from "node:path";
import { expandPath } from "./fs.ts";

export interface EditorCommand {
    readonly cmd: string;
    readonly args: readonly string[];
    readonly label: string;
    readonly isTerminal: boolean;
}

export interface TerminalHooks {
    suspend?: () => Promise<void>;
    resume?: () => Promise<void>;
}

const CLIPBOARD_TIMEOUT_MS = 2_000;
const MACOS_APP_BUNDLE_RE = /(?:^|[\\/])([^\\/]+)\.app[\\/]Contents[\\/]/i;
const OPEN_APP_FLAG_RE = /^-[^-]*a$/;
const APP_SUFFIX_RE = /\.app$/i;
const GENERIC_APP_BINARIES = new Set([
    "cli",
    "electron",
    "launcher",
    "bin",
    "run",
    "main",
]);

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

interface DetectEditorOptions {
    env?: Record<string, string | undefined>;
    which?: (bin: string) => string | null;
    pathExists?: (path: string) => boolean;
    platform?: NodeJS.Platform;
}

interface ClipboardCommandOptions {
    env?: Record<string, string | undefined>;
    which?: (bin: string) => string | null;
    platform?: NodeJS.Platform;
}

let terminalHandoffTail: Promise<void> = Promise.resolve();

function withTerminalHandoffLock<T>(task: () => Promise<T>): Promise<T> {
    const run = terminalHandoffTail.then(task, task);
    terminalHandoffTail = run.then(
        () => undefined,
        () => undefined,
    );
    return run;
}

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

function isCommandAvailable(
    cmd: string,
    which: (bin: string) => string | null,
    pathExists: (path: string) => boolean,
): boolean {
    if (isAbsolute(cmd) || cmd.includes("/") || cmd.includes(sep)) {
        return pathExists(cmd);
    }
    return which(cmd) !== null;
}

function deriveEditorLabel(
    cmd: string,
    args: readonly string[],
    base: string,
): string {
    if (base === "open") {
        const appFlagIdx = args.findIndex((arg) => OPEN_APP_FLAG_RE.test(arg));
        const appTarget = appFlagIdx !== -1 ? args[appFlagIdx + 1] : undefined;
        if (appTarget) {
            const appName = basename(appTarget).replace(APP_SUFFIX_RE, "");
            if (appName.length > 0) return appName.toLowerCase();
        }
    }
    if (GENERIC_APP_BINARIES.has(base.toLowerCase())) {
        const appMatch = MACOS_APP_BUNDLE_RE.exec(cmd);
        if (appMatch?.[1]) {
            return appMatch[1].toLowerCase();
        }
    }
    return base;
}

export function parseEditorCommand(raw: string): EditorCommand | null {
    const [rawCmd, ...args] = tokenizeCommand(raw.trim());
    if (!rawCmd) return null;
    const cmd =
        rawCmd.startsWith("~/") || rawCmd.startsWith(`~${sep}`)
            ? expandPath(rawCmd)
            : rawCmd;
    const base = basename(cmd);
    const label = deriveEditorLabel(cmd, args, base);
    const isTerminal =
        TERMINAL_EDITORS.has(base) ||
        ((base === "emacs" || base === "emacsclient") &&
            (args.includes("-nw") || args.includes("--tty")));
    return { cmd, args, label, isTerminal };
}

export function detectEditor(
    options: DetectEditorOptions = {},
): EditorCommand | null {
    const env = options.env ?? process.env;
    const which = options.which ?? ((bin) => Bun.which(bin));
    const pathExists = options.pathExists ?? existsSync;
    const platform = options.platform ?? process.platform;

    const visual = typeof env.VISUAL === "string" ? env.VISUAL : "";
    const editor = typeof env.EDITOR === "string" ? env.EDITOR : "";
    for (const raw of [visual, editor]) {
        if (raw.trim().length === 0) continue;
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
    hooks?: TerminalHooks,
): Promise<void> {
    let isDir: boolean;
    try {
        isDir = statSync(targetPath).isDirectory();
    } catch {
        isDir = false;
    }
    if (!isDir) {
        throw new Error(`Directory not found: ${targetPath}`);
    }

    const argv = [editor.cmd, ...editor.args, targetPath];

    if (editor.isTerminal) {
        return withTerminalHandoffLock(async () => {
            await hooks?.suspend?.();
            try {
                const proc = Bun.spawn(argv, {
                    stdin: "inherit",
                    stdout: "inherit",
                    stderr: "inherit",
                });
                const exitCode = await proc.exited;
                if (exitCode !== 0) {
                    throw new Error(
                        `${editor.label} exited with code ${exitCode}`,
                    );
                }
            } finally {
                await hooks?.resume?.();
            }
        });
    }

    const proc = Bun.spawn(argv, {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
    });
    proc.unref();
}

export function buildBrowserCommand(
    rawUrl: string,
    platform: NodeJS.Platform = process.platform,
): string[] {
    let parsed: URL;
    try {
        parsed = new URL(rawUrl);
    } catch {
        throw new Error(`Invalid URL: ${rawUrl}`);
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        throw new Error(`Refusing non-HTTP URL: ${rawUrl}`);
    }
    const url = parsed.toString();

    if (platform === "darwin") {
        return ["open", url];
    }
    if (platform === "win32") {
        // Use rundll32 instead of cmd /c start to avoid shell metacharacter parsing.
        return ["rundll32.exe", "url.dll,FileProtocolHandler", url];
    }
    return ["xdg-open", url];
}

export async function openInBrowser(
    url: string,
    platform: NodeJS.Platform = process.platform,
): Promise<void> {
    const argv = buildBrowserCommand(url, platform);
    const proc = Bun.spawn(argv, {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
    });
    proc.unref();
}

export function buildClipboardCommands(
    options: ClipboardCommandOptions = {},
): string[][] {
    const env = options.env ?? process.env;
    const which = options.which ?? ((bin) => Bun.which(bin));
    const platform = options.platform ?? process.platform;

    if (platform === "darwin") {
        return which("pbcopy") ? [["pbcopy"]] : [];
    }
    if (platform === "win32") {
        return which("clip") ? [["clip"]] : [];
    }
    const commands: string[][] = [];
    if (env.WAYLAND_DISPLAY && which("wl-copy")) {
        commands.push(["wl-copy"]);
    }
    if (env.DISPLAY) {
        if (which("xclip")) commands.push(["xclip", "-selection", "clipboard"]);
        if (which("xsel")) commands.push(["xsel", "--clipboard", "--input"]);
    }
    return commands;
}

export function buildClipboardCommand(
    options: ClipboardCommandOptions = {},
): string[] | null {
    return buildClipboardCommands(options)[0] ?? null;
}

export async function copyToClipboard(
    text: string,
    options?: ClipboardCommandOptions & { timeoutMs?: number },
): Promise<boolean> {
    const commands = buildClipboardCommands(options);
    if (commands.length === 0) return false;
    const payload = new TextEncoder().encode(text);
    const timeoutMs = options?.timeoutMs ?? CLIPBOARD_TIMEOUT_MS;

    for (const argv of commands) {
        let timer: ReturnType<typeof setTimeout> | null = null;
        try {
            const proc = Bun.spawn(argv, {
                stdin: payload,
                stdout: "ignore",
                stderr: "ignore",
                env: process.env,
            });
            let timedOut = false;
            timer = setTimeout(() => {
                timedOut = true;
                try {
                    proc.kill("SIGKILL");
                } catch {
                    // Process already exited.
                }
            }, timeoutMs);
            const code = await proc.exited;
            if (!timedOut && code === 0) return true;
        } catch {
            // Try the next clipboard backend if available.
        } finally {
            if (timer !== null) clearTimeout(timer);
        }
    }
    return false;
}
