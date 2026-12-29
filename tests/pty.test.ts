import { afterEach, describe, expect, test } from "bun:test";
import {
    chmodSync,
    mkdirSync,
    mkdtempSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const ENTRY = join(ROOT, "src/index.ts");
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

async function waitForOutput(
    getOutput: () => string,
    needle: string,
    timeoutMs = 8_000,
): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (getOutput().includes(needle)) return;
        await Bun.sleep(20);
    }
    throw new Error(
        `Timed out waiting for ${JSON.stringify(needle)} in PTY output:\n${getOutput()}`,
    );
}

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop();
        if (dir) rmSync(dir, { recursive: true, force: true });
    }
});

describe("real PTY smoke tests", () => {
    test("amulets --login masks PAT input in raw mode and cancels cleanly on Ctrl-C", async () => {
        if (process.platform === "win32") return;
        const xdg = makeTempDir("amulets-pty-login-");
        let output = "";
        const proc = Bun.spawn([process.execPath, ENTRY, "--login"], {
            cwd: ROOT,
            env: {
                ...process.env,
                TERM: "xterm-256color",
                NO_COLOR: "1",
                XDG_CONFIG_HOME: join(xdg, "config"),
                XDG_CACHE_HOME: join(xdg, "cache"),
                XDG_STATE_HOME: join(xdg, "state"),
                AMULETS_GITHUB_CLIENT_ID: "",
                GITHUB_TOKEN: "",
                GH_TOKEN: "",
            },
            terminal: {
                cols: 80,
                rows: 24,
                data(_term, data) {
                    output += new TextDecoder().decode(data);
                },
            },
        });

        try {
            await waitForOutput(
                () => output,
                "Enter GitHub Personal Access Token: ",
            );
            proc.terminal?.write("ghp_secret_123");
            await Bun.sleep(50);

            proc.terminal?.write("\x03");
            const code = await proc.exited;
            expect(code).toBe(1);
            expect(output).toContain("Cancelled.");
            expect(output).not.toContain("ghp_secret_123");
        } finally {
            try {
                proc.kill("SIGKILL");
            } catch {
                // Already exited.
            }
            proc.terminal?.close();
        }
    });

    test("createCliRenderer + mountUI enters and exits alt-screen cleanly on q", async () => {
        if (process.platform === "win32") return;
        const script = `
import { createCliRenderer } from "@opentui/core";
import { mountUI } from "./src/ui/index.ts";

const renderer = await createCliRenderer({
    exitOnCtrlC: false,
    screenMode: "alternate-screen",
    useMouse: true,
});
try {
    mountUI(renderer, {
        config: { cloneDir: "/tmp/amulets-pty", protocol: "https", shallow: false },
        initialSession: { token: "t", login: "octocat", source: "env" },
        initialRepos: [{
            fullName: "acme/widget",
            name: "widget",
            owner: "acme",
            description: "PTY smoke repo",
            language: "TypeScript",
            stars: 42,
            diskUsageKb: 1024,
            cloneUrl: "https://github.com/acme/widget.git",
            sshUrl: "git@github.com:acme/widget.git",
            pushedAt: "2026-01-01T00:00:00Z",
            starredAt: "2026-01-01T00:00:00Z",
            isFork: false,
            isArchived: false,
            isPrivate: false,
        }],
        refreshOnStart: false,
        deps: {
            discoverLocalRepos: () => new Map(),
            saveConfig: () => {},
            readGhToken: async () => null,
            saveHistoryEntry: () => {},
        },
        onExit: () => {
            renderer.destroy();
        },
    });
    await renderer.closed;
} finally {
    renderer.destroy();
}
`;
        let output = "";
        const proc = Bun.spawn([process.execPath, "-e", script], {
            cwd: ROOT,
            env: {
                ...process.env,
                TERM: "xterm-256color",
                NO_COLOR: "1",
            },
            terminal: {
                cols: 80,
                rows: 24,
                data(_term, data) {
                    output += new TextDecoder().decode(data);
                },
            },
        });

        try {
            await waitForOutput(() => output, "acme/widget");
            expect(output).toContain("\x1b[?1049h");

            // Simulate zooming in (smaller cols/rows via SIGWINCH) and zooming back out.
            proc.terminal?.resize(24, 3);
            await Bun.sleep(80);
            proc.terminal?.resize(80, 24);
            await Bun.sleep(80);

            proc.terminal?.write("q");
            const code = await proc.exited;
            expect(code).toBe(0);
            expect(output).toContain("\x1b[?1049l");
        } finally {
            try {
                proc.kill("SIGKILL");
            } catch {
                // Already exited.
            }
            proc.terminal?.close();
        }
    });

    test("cloneRepo detaches from controlling /dev/tty so SSH prompts cannot corrupt the TUI", async () => {
        if (process.platform === "win32") return;
        const root = makeTempDir("amulets-pty-git-tty-");
        const binDir = join(root, "bin");
        const cloneDir = join(root, "clones");
        mkdirSync(binDir, { recursive: true });
        mkdirSync(cloneDir, { recursive: true });
        const fakeGit = join(binDir, "git");
        writeFileSync(
            fakeGit,
            `#!/bin/sh
if (printf 'LEAKED_TTY_PROMPT\\n' > /dev/tty) 2>/dev/null; then
    exit 99
fi
printf 'Host key verification failed.\\nfatal: Could not read from remote repository.\\n' >&2
exit 128
`,
            "utf8",
        );
        chmodSync(fakeGit, 0o755);

        const script = `
import { cloneRepo } from "./src/git.ts";
try {
    await cloneRepo(
        {
            fullName: "acme/widget",
            owner: "acme",
            name: "widget",
            description: "",
            language: "",
            stars: 0,
            diskUsageKb: null,
            isPrivate: false,
            isFork: false,
            isArchived: false,
            pushedAt: "",
            starredAt: "",
            cloneUrl: "https://github.com/acme/widget.git",
            sshUrl: "git@github.com:acme/widget.git",
        },
        { cloneDir: ${JSON.stringify(cloneDir)}, protocol: "ssh", shallow: false },
    );
    console.log("UNEXPECTED_OK");
} catch (err) {
    console.log("CLONE_ERR:" + (err instanceof Error ? err.message : String(err)));
}
`;
        let output = "";
        const proc = Bun.spawn([process.execPath, "-e", script], {
            cwd: ROOT,
            env: {
                ...process.env,
                PATH: `${binDir}:${process.env.PATH ?? ""}`,
            },
            terminal: {
                cols: 80,
                rows: 24,
                data(_term, data) {
                    output += new TextDecoder().decode(data);
                },
            },
        });

        try {
            const code = await proc.exited;
            expect(code).toBe(0);
            expect(output).not.toContain("LEAKED_TTY_PROMPT");
            expect(output).toContain("CLONE_ERR:");
            expect(output).toContain("Host key verification failed.");
        } finally {
            try {
                proc.kill("SIGKILL");
            } catch {
                // Already exited.
            }
            proc.terminal?.close();
        }
    });
});
