#!/usr/bin/env bun
import { createCliRenderer } from "@opentui/core";
import {
    deleteKeychainToken,
    fetchViewerLogin,
    pollDeviceToken,
    requestDeviceCode,
    resolveAuthSession,
    resolveClientId,
    saveKeychainToken,
} from "./auth.ts";
import { expandPath, loadConfig, saveConfig } from "./config.ts";
import {
    fetchAllStarredRepos,
    isCacheFresh,
    loadStarCache,
    saveStarCache,
} from "./github.ts";
import { mountAmuletsUI } from "./ui.ts";

const VERSION = "0.1.3";

const HELP = `amulets ${VERSION} — minimal TUI for GitHub starred repositories

Usage:
  amulets [options]

Options:
  --dir <path>    Set and persist default clone directory
  --refresh       Force full refresh from GitHub (ignore cache)
  --print         Print starred owner/repo lines to stdout and exit (pipeable)
  --json          Print starred repositories as JSON to stdout and exit
  --login         Authenticate with GitHub (Device Flow or PAT) and save to OS Keychain
  --logout        Remove stored Keychain token
  --version, -v   Show version
  --help, -h      Show this help

Keybindings:
  ↑/↓, j/k        Move selection
  ↵ / Space       Clone repo, or delete with confirmation if already cloned
  /               Filter repositories
  e               Open cloned repo in editor
  c               Configure clone directory
  p               Toggle clone protocol (https/ssh)
  r               Refresh stars from GitHub
  a               Authentication menu
  q / Esc         Quit (Esc clears active filter first)
`;

function parseArgs(argv: string[]) {
    const args = {
        dir: undefined as string | undefined,
        refresh: false,
        print: false,
        json: false,
        login: false,
        logout: false,
        help: false,
        version: false,
    };

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        switch (arg) {
            case "--dir": {
                const next = argv[i + 1];
                if (!next || next.startsWith("-")) {
                    throw new Error("Missing value for --dir");
                }
                args.dir = expandPath(next);
                i++;
                break;
            }
            case "--refresh":
                args.refresh = true;
                break;
            case "--print":
                args.print = true;
                break;
            case "--json":
                args.json = true;
                break;
            case "--login":
                args.login = true;
                break;
            case "--logout":
                args.logout = true;
                break;
            case "-h":
            case "--help":
                args.help = true;
                break;
            case "-v":
            case "--version":
                args.version = true;
                break;
            default:
                throw new Error(`Unknown option: ${arg}`);
        }
    }
    return args;
}

async function readSecretLine(promptLabel: string): Promise<string> {
    if (!process.stdin.isTTY) {
        return (prompt(promptLabel) ?? "").trim();
    }
    process.stdout.write(`${promptLabel} `);
    return new Promise((resolve, reject) => {
        const stdin = process.stdin;
        const prevRaw = stdin.isRaw;
        stdin.setRawMode(true);
        stdin.resume();
        let value = "";

        const cleanup = () => {
            stdin.off("data", onData);
            stdin.setRawMode(Boolean(prevRaw));
            stdin.pause();
        };

        const onData = (chunk: Buffer) => {
            const str = chunk.toString("utf8");
            for (const ch of str) {
                if (ch === "\u0003") {
                    cleanup();
                    process.stdout.write("\n");
                    reject(new Error("Cancelled."));
                    return;
                }
                if (ch === "\r" || ch === "\n") {
                    cleanup();
                    process.stdout.write("\n");
                    resolve(value.trim());
                    return;
                }
                if (ch === "\u007f" || ch === "\b") {
                    if (value.length > 0) value = value.slice(0, -1);
                    continue;
                }
                value += ch;
            }
        };
        stdin.on("data", onData);
    });
}

async function runCliLogin(): Promise<void> {
    const config = loadConfig();
    const clientId = resolveClientId(config.clientId);

    if (clientId) {
        const device = await requestDeviceCode(clientId);
        console.log(`Open: ${device.verification_uri}`);
        console.log(`Code: ${device.user_code}`);
        const token = await pollDeviceToken(clientId, device);
        const login = await fetchViewerLogin(token);
        await saveKeychainToken(token);
        console.log(`Signed in as @${login} (stored in OS Keychain).`);
        return;
    }

    const token = await readSecretLine("Enter GitHub Personal Access Token:");
    if (!token) {
        throw new Error("No token provided.");
    }
    const login = await fetchViewerLogin(token);
    await saveKeychainToken(token);
    console.log(`Signed in as @${login} (stored in OS Keychain).`);
}

async function main(): Promise<void> {
    const args = parseArgs(process.argv.slice(2));

    if (args.help) {
        console.log(HELP);
        return;
    }
    if (args.version) {
        console.log(VERSION);
        return;
    }
    if (args.logout) {
        const removed = await deleteKeychainToken();
        console.log(
            removed
                ? "Removed stored Keychain token."
                : "No stored Keychain token found.",
        );
        return;
    }
    if (args.login) {
        await runCliLogin();
        return;
    }

    const config = loadConfig();
    if (args.dir) {
        config.cloneDir = args.dir;
        saveConfig(config);
    }

    const session = await resolveAuthSession();

    // Non-interactive pipeable modes (--print / --json)
    if (args.print || args.json) {
        if (!session) {
            console.error(
                "Not authenticated. Run `amulets --login` or `gh auth login`.",
            );
            process.exit(1);
        }
        const cached = args.refresh ? null : loadStarCache(session.login);
        const repos =
            cached && isCacheFresh(cached)
                ? cached.repos
                : await (async () => {
                      const result = await fetchAllStarredRepos({
                          token: session.token,
                      });
                      saveStarCache(
                          session.login,
                          result.repos,
                          result.totalCount,
                      );
                      return result.repos;
                  })();

        if (args.json) {
            console.log(JSON.stringify(repos, null, 2));
        } else {
            for (const repo of repos) {
                console.log(repo.fullName);
            }
        }
        return;
    }

    const cached =
        session && !args.refresh ? loadStarCache(session.login) : null;
    const renderer = await createCliRenderer({
        exitOnCtrlC: false,
        screenMode: "alternate-screen",
    });

    try {
        mountAmuletsUI(renderer, {
            config,
            initialSession: session,
            initialRepos: cached?.repos ?? [],
            refreshOnStart: Boolean(session) && !isCacheFresh(cached),
            onExit: () => {
                renderer.destroy();
            },
        });
        await renderer.closed;
    } finally {
        renderer.destroy();
    }
}

main().catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`amulets: ${msg}`);
    process.exit(1);
});
