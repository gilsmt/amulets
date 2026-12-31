import { describe, expect, test } from "bun:test";
import { RGBA } from "@opentui/core";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { getGitHubRepoUrl } from "../src/github.ts";
import {
    buildBrowserCommand,
    detectEditor,
    parseEditorCommand,
} from "../src/platform.ts";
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
        expect(theme.chromeBg.a).toBe(0);
        expect(theme.rowBg.a).toBe(0);
        expect(theme.selectedBg.a).toBe(0);
    });

    test("derives subtle surface tints and guards contrast across OSC themes", () => {
        const dark = buildThemePalette(
            {
                defaultForeground: "#e2e8f0",
                defaultBackground: "#101419",
                palette: [],
            },
            {},
        );
        expect(dark.hasSurfaceTint).toBe(true);
        expect(dark.chromeBg.a).toBe(1);
        expect(dark.selectedBg.a).toBe(1);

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
        expect(light.selectedBg.toInts()).toEqual([0xdb, 0xea, 0xfe, 255]);

        // Rejects OSC 17 selection highlights that wash out muted row text.
        const mocha = buildThemePalette(
            {
                defaultForeground: "#cdd6f4",
                defaultBackground: "#1e1e2e",
                highlightBackground: "#585b70",
                palette: [],
            },
            {},
        );
        expect(mocha.selectedBg.a).toBe(1);
        expect(mocha.selectedBg.toInts()).not.toEqual([0x58, 0x5b, 0x70, 255]);

        // Limits muted fade on lower-contrast light themes so secondary text stays legible.
        const solarizedLight = buildThemePalette(
            {
                defaultForeground: "#657b83",
                defaultBackground: "#fdf6e3",
                palette: [],
            },
            {},
        );
        const [mutedR] = solarizedLight.muted.toInts();
        expect(mutedR).toBeGreaterThan(0x65);
        expect(mutedR).toBeLessThan(140);
    });

    test("falls back cleanly on degenerate fg/bg contrast and malformed hex snapshots", () => {
        const degenerate = buildThemePalette(
            {
                defaultForeground: "#000000",
                defaultBackground: "#000000",
                palette: [],
            },
            {},
        );
        expect(degenerate.hasSurfaceTint).toBe(false);
        expect(degenerate.chromeBg.a).toBe(0);
        expect(degenerate.selectedBg.a).toBe(0);

        const malformed = buildThemePalette(
            {
                defaultForeground: "rgb:ffff/ffff/ffff",
                defaultBackground: "#101419",
                palette: [null, "bad", "not-a-hex", null, null, null, "bad"],
            },
            {},
        );
        expect(malformed.hasSurfaceTint).toBe(false);
        expect(malformed.text.toInts()).toEqual(
            RGBA.defaultForeground().toInts(),
        );
        expect(malformed.red.toInts()).toEqual(RGBA.fromIndex(1).toInts());
        expect(malformed.accent.toInts()).toEqual(RGBA.fromIndex(6).toInts());
    });

    test("disables ANSI and RGB colors when NO_COLOR is non-empty or FORCE_COLOR=0", () => {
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
        expect(plain.chromeBg.a).toBe(0);
        expect(plain.rowBg.a).toBe(0);
        expect(plain.selectedBg.a).toBe(0);

        const forcedOff = buildThemePalette(oscColors, { FORCE_COLOR: "0" });
        expect(forcedOff.hasSurfaceTint).toBe(false);
        expect(forcedOff.accent.intent).toBe("default");

        // NO_COLOR takes precedence over FORCE_COLOR=1.
        const noColorWins = buildThemePalette(oscColors, {
            NO_COLOR: "1",
            FORCE_COLOR: "1",
        });
        expect(noColorWins.hasSurfaceTint).toBe(false);
        expect(noColorWins.accent.intent).toBe("default");

        // Empty NO_COLOR leaves colors enabled per no-color.org.
        const empty = buildThemePalette(oscColors, { NO_COLOR: "" });
        expect(empty.hasSurfaceTint).toBe(true);
        expect(empty.accent.intent).toBe("indexed");
    });
});
