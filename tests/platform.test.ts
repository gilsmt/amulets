import { describe, expect, test } from "bun:test";
import {
    chmodSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
    buildBrowserCommand,
    buildClipboardCommand,
    buildClipboardCommands,
    copyToClipboard,
    detectEditor,
    parseEditorCommand,
} from "../src/platform.ts";
import { getGitHubRepoUrl } from "../src/github.ts";
import { buildThemePalette } from "../src/ui/theme.ts";

describe("editor detection", () => {
    test("prefers VISUAL over EDITOR when both are available", () => {
        const detected = detectEditor({
            env: { VISUAL: "code --wait", EDITOR: "nvim" },
            which: (bin) =>
                bin === "code" || bin === "nvim" ? `/usr/bin/${bin}` : null,
            pathExists: () => false,
            platform: "linux",
        });
        expect(detected).toEqual({
            cmd: "code",
            args: ["--wait"],
            label: "code",
            isTerminal: false,
        });
    });

    test("skips stale VISUAL/EDITOR missing from PATH", () => {
        const detected = detectEditor({
            env: { VISUAL: "missing-editor", EDITOR: "code -w" },
            which: (bin) => (bin === "nvim" ? "/opt/homebrew/bin/nvim" : null),
            pathExists: () => false,
            platform: "linux",
        });
        expect(detected).toEqual({
            cmd: "nvim",
            args: [],
            label: "nvim",
            isTerminal: true,
        });
    });

    test("preserves quoted editor arguments without shell evaluation", () => {
        expect(parseEditorCommand('code --profile "Work Profile"')).toEqual({
            cmd: "code",
            args: ["--profile", "Work Profile"],
            label: "code",
            isTerminal: false,
        });
    });

    test("classifies terminal editors correctly", () => {
        expect(parseEditorCommand("/opt/homebrew/bin/nvim")).toEqual({
            cmd: "/opt/homebrew/bin/nvim",
            args: [],
            label: "nvim",
            isTerminal: true,
        });
        expect(parseEditorCommand("emacs -nw")?.isTerminal).toBe(true);
        expect(parseEditorCommand("cursor")?.isTerminal).toBe(false);
    });

    test("expands tilde-prefixed VISUAL/EDITOR paths before checking availability", () => {
        const expectedBin = resolve(join(homedir(), ".local/bin/nvim"));
        expect(parseEditorCommand("~/.local/bin/nvim --clean")).toEqual({
            cmd: expectedBin,
            args: ["--clean"],
            label: "nvim",
            isTerminal: true,
        });

        const detected = detectEditor({
            env: { EDITOR: "~/.local/bin/nvim --clean" },
            which: () => null,
            pathExists: (path) => path === expectedBin,
            platform: "linux",
        });
        expect(detected).toEqual({
            cmd: expectedBin,
            args: ["--clean"],
            label: "nvim",
            isTerminal: true,
        });
    });

    test("falls back to macOS .app bundle in priority order over lower-priority CLI shim", () => {
        const detected = detectEditor({
            env: { EDITOR: "code -w" },
            which: (bin) =>
                bin === "cursor" ? "/opt/homebrew/bin/cursor" : null,
            pathExists: (path) => path === "/Applications/Zed.app",
            platform: "darwin",
        });
        expect(detected).toEqual({
            cmd: "open",
            args: ["-a", "/Applications/Zed.app"],
            label: "zed",
            isTerminal: false,
        });
    });

    test("derives macOS app name for generic bundle binaries and open -a while keeping concise CLI names", () => {
        expect(
            parseEditorCommand(
                "/Applications/Zed.app/Contents/MacOS/cli --wait",
            ),
        ).toEqual({
            cmd: "/Applications/Zed.app/Contents/MacOS/cli",
            args: ["--wait"],
            label: "zed",
            isTerminal: false,
        });
        expect(
            parseEditorCommand(
                '"/Applications/Visual Studio Code.app/Contents/MacOS/Electron"',
            )?.label,
        ).toBe("visual studio code");
        expect(parseEditorCommand('open -Wa "/Applications/Zed.app"')).toEqual({
            cmd: "open",
            args: ["-Wa", "/Applications/Zed.app"],
            label: "zed",
            isTerminal: false,
        });
        expect(
            parseEditorCommand(
                '"/Applications/IntelliJ IDEA.app/Contents/MacOS/idea"',
            )?.label,
        ).toBe("idea");
        expect(
            parseEditorCommand(
                '"/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"',
            )?.label,
        ).toBe("code");
    });

    test("returns null when no editor is available", () => {
        expect(
            detectEditor({
                env: {},
                which: () => null,
                pathExists: () => false,
                platform: "linux",
            }),
        ).toBeNull();
    });
});

describe("browser opener", () => {
    test("builds platform-specific opener commands for safe HTTP/HTTPS URLs", () => {
        expect(
            buildBrowserCommand("https://github.com/trycompai/comp", "darwin"),
        ).toEqual(["open", "https://github.com/trycompai/comp"]);
        expect(
            buildBrowserCommand("https://github.com/trycompai/comp", "linux"),
        ).toEqual(["xdg-open", "https://github.com/trycompai/comp"]);
        expect(
            buildBrowserCommand("https://github.com/trycompai/comp", "win32"),
        ).toEqual([
            "rundll32.exe",
            "url.dll,FileProtocolHandler",
            "https://github.com/trycompai/comp",
        ]);
    });

    test("rejects non-HTTP URLs and unsafe GitHub repo segments", () => {
        expect(() => buildBrowserCommand("file:///etc/passwd")).toThrow();
        expect(() => buildBrowserCommand("javascript:alert(1)")).toThrow();
        expect(getGitHubRepoUrl({ owner: "trycompai", name: "comp" })).toBe(
            "https://github.com/trycompai/comp",
        );
        expect(() =>
            getGitHubRepoUrl({ owner: "../evil", name: "repo" }),
        ).toThrow();
    });
});

describe("clipboard command builder", () => {
    test("selects platform-appropriate clipboard command", () => {
        expect(
            buildClipboardCommand({
                platform: "darwin",
                which: (bin) => (bin === "pbcopy" ? "/usr/bin/pbcopy" : null),
            }),
        ).toEqual(["pbcopy"]);
        expect(
            buildClipboardCommand({
                platform: "linux",
                env: { WAYLAND_DISPLAY: "wayland-0" },
                which: (bin) => (bin === "wl-copy" ? "/usr/bin/wl-copy" : null),
            }),
        ).toEqual(["wl-copy"]);
        expect(
            buildClipboardCommand({
                platform: "linux",
                env: { DISPLAY: ":0" },
                which: (bin) => (bin === "xclip" ? "/usr/bin/xclip" : null),
            }),
        ).toEqual(["xclip", "-selection", "clipboard"]);
        expect(
            buildClipboardCommand({
                platform: "linux",
                env: {},
                which: () => "/usr/bin/xclip",
            }),
        ).toBeNull();
        expect(
            buildClipboardCommands({
                platform: "linux",
                env: { WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0" },
                which: (bin) => `/usr/bin/${bin}`,
            }),
        ).toEqual([
            ["wl-copy"],
            ["xclip", "-selection", "clipboard"],
            ["xsel", "--clipboard", "--input"],
        ]);
    });

    test("falls back to next Linux clipboard backend on runtime failure and enforces timeout", async () => {
        if (process.platform === "win32") return;
        const binDir = mkdtempSync(join(tmpdir(), "amulets-clip-"));
        const outFile = join(binDir, "copied.txt");
        const prevPath = process.env.PATH;

        try {
            const writeShim = (name: string, body: string) => {
                const file = join(binDir, name);
                writeFileSync(file, `#!/bin/sh\n${body}\n`, "utf8");
                chmodSync(file, 0o755);
            };
            writeShim("wl-copy", "exit 1");
            writeShim("xclip", `cat > "${outFile}"`);
            writeShim("xsel", "exec sleep 10");

            process.env.PATH = `${binDir}:${prevPath ?? ""}`;

            const ok = await copyToClipboard("https://github.com/a/b", {
                platform: "linux",
                env: { WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0" },
                which: (bin) =>
                    bin === "wl-copy" || bin === "xclip"
                        ? join(binDir, bin)
                        : null,
                timeoutMs: 1_000,
            });
            expect(ok).toBe(true);
            expect(readFileSync(outFile, "utf8")).toBe(
                "https://github.com/a/b",
            );

            const timedOut = await copyToClipboard("slow", {
                platform: "linux",
                env: { DISPLAY: ":0" },
                which: (bin) => (bin === "xsel" ? join(binDir, bin) : null),
                timeoutMs: 100,
            });
            expect(timedOut).toBe(false);
        } finally {
            if (prevPath === undefined) {
                delete process.env.PATH;
            } else {
                process.env.PATH = prevPath;
            }
            rmSync(binDir, { recursive: true, force: true });
        }
    });
});

describe("terminal-native theme palette", () => {
    test("defaults to terminal default foreground and ANSI indexed slots", () => {
        const theme = buildThemePalette(undefined, {});
        expect(theme.hasSurfaceTint).toBe(false);
        expect(theme.text.intent).toBe("default");
        expect(theme.accent.intent).toBe("indexed");
        expect(theme.accent.slot).toBe(6);
        expect(theme.green.intent).toBe("indexed");
        expect(theme.green.slot).toBe(2);
        expect(theme.yellow.intent).toBe("indexed");
        expect(theme.yellow.slot).toBe(3);
        expect(theme.red.intent).toBe("indexed");
        expect(theme.red.slot).toBe(1);
        expect(theme.chromeBg).toBe("transparent");
        expect(theme.selectedBg).toBe("transparent");
    });

    test("derives subtle surface tints from dark and light OSC terminal colors", () => {
        const dark = buildThemePalette(
            {
                defaultForeground: "#e2e8f0",
                defaultBackground: "#101419",
                palette: [],
            },
            {},
        );
        expect(dark.hasSurfaceTint).toBe(true);
        expect(dark.chromeBg).not.toBe("transparent");
        expect(dark.selectedBg).not.toBe("transparent");

        const light = buildThemePalette(
            {
                defaultForeground: "#1e293b",
                defaultBackground: "#fafafa",
                highlightBackground: "#dbeafe",
                palette: [],
            },
            {},
        );
        expect(light.hasSurfaceTint).toBe(true);
        expect(light.selectedBg).not.toBe("transparent");
    });

    test("disables ANSI and RGB colors when NO_COLOR is non-empty", () => {
        const oscColors = {
            defaultForeground: "#e2e8f0",
            defaultBackground: "#101419",
            highlightBackground: "#334155",
            palette: ["#000000", "#ff0000", "#00ff00"],
        };
        const plain = buildThemePalette(oscColors, { NO_COLOR: "1" });
        expect(plain.hasSurfaceTint).toBe(false);
        expect(plain.text.intent).toBe("default");
        expect(plain.muted.intent).toBe("default");
        expect(plain.accent.intent).toBe("default");
        expect(plain.green.intent).toBe("default");
        expect(plain.yellow.intent).toBe("default");
        expect(plain.red.intent).toBe("default");
        expect(plain.chromeBg).toBe("transparent");
        expect(plain.rowBg).toBe("transparent");
        expect(plain.selectedBg).toBe("transparent");

        // Empty NO_COLOR leaves colors enabled per no-color.org.
        const empty = buildThemePalette(oscColors, { NO_COLOR: "" });
        expect(empty.hasSurfaceTint).toBe(true);
        expect(empty.accent.intent).toBe("indexed");
    });
});
