import { describe, expect, test } from "bun:test";
import { detectEditor, parseEditorCommand } from "../src/editor.ts";

describe("editor detection", () => {
    test("prefers VISUAL over EDITOR when both are available", () => {
        const detected = detectEditor(
            { VISUAL: "code --wait", EDITOR: "nvim" },
            (bin) =>
                bin === "code" || bin === "nvim" ? `/usr/bin/${bin}` : null,
            () => false,
            "linux",
        );
        expect(detected).toEqual({
            cmd: "code",
            args: ["--wait"],
            label: "code",
            isTerminal: false,
        });
    });

    test("skips stale VISUAL/EDITOR missing from PATH", () => {
        const detected = detectEditor(
            { VISUAL: "missing-editor", EDITOR: "code -w" },
            (bin) => (bin === "nvim" ? "/opt/homebrew/bin/nvim" : null),
            () => false,
            "linux",
        );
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
        expect(parseEditorCommand("code --wait")).toEqual({
            cmd: "code",
            args: ["--wait"],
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

    test("falls back to macOS .app bundle in priority order over lower-priority CLI shim", () => {
        const detected = detectEditor(
            { EDITOR: "code -w" },
            (bin) => (bin === "cursor" ? "/opt/homebrew/bin/cursor" : null),
            (path) => path === "/Applications/Zed.app",
            "darwin",
        );
        expect(detected).toEqual({
            cmd: "open",
            args: ["-a", "/Applications/Zed.app"],
            label: "zed",
            isTerminal: false,
        });
    });

    test("returns null when no editor is available", () => {
        expect(
            detectEditor(
                {},
                () => null,
                () => false,
                "linux",
            ),
        ).toBeNull();
    });
});
