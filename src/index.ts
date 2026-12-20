#!/usr/bin/env bun
import { parseArgs as parseCliArgs } from "node:util";
import { createCliRenderer } from "@opentui/core";
import {
    authenticateAndSaveToken,
    deleteKeychainToken,
    pollDeviceToken,
    readSecretLine,
    requestDeviceCode,
    resolveAuthSession,
    resolveClientId,
} from "./auth.ts";
import { isCacheFresh, loadStarCache, saveStarCache } from "./cache.ts";
import { expandPath, loadConfig, saveConfig } from "./config.ts";
import { fetchAllStarredRepos } from "./github.ts";
import { formatHistoryLine, loadHistory } from "./history.ts";
import { mountAmuletsUI } from "./ui/index.ts";

const VERSION = "0.3.0";

const HELP = `amulets ${VERSION} — minimal TUI for GitHub starred repositories

Usage:
  amulets [options]

Options:
  --dir <path>    Set and persist default clone directory
  --refresh       Force full refresh from GitHub (ignore cache)
  --print         Print starred owner/repo lines to stdout and exit (pipeable)
  --json          Print starred repositories as JSON to stdout and exit
  --history       Print recently cloned or interacted-with projects and exit
  --login         Authenticate with GitHub (Device Flow or PAT) and save to OS Keychain
  --logout        Remove stored Keychain token
  --version, -v   Show version
  --help, -h      Show this help

Keybindings:
  ↑/↓, j/k        Move selection (g/G top/bottom, PgUp/PgDn page)
  ↵ / Space       Clone repo, or delete with confirmation if already local
  e               Open local repo in primary editor
  o               Open repo on GitHub in primary browser
  /               Filter repositories
  c               Configure clone directory
  p               Toggle clone protocol (https/ssh)
  r               Refresh stars from GitHub
  a               Authentication menu
  q / Esc         Quit (Esc clears active filter first)
`;

function parseArgs(argv: string[]) {
    const { values } = parseCliArgs({
        args: argv,
        strict: true,
        allowPositionals: false,
        options: {
            dir: { type: "string" },
            refresh: { type: "boolean", default: false },
            print: { type: "boolean", default: false },
            json: { type: "boolean", default: false },
            history: { type: "boolean", default: false },
            login: { type: "boolean", default: false },
            logout: { type: "boolean", default: false },
            help: { type: "boolean", short: "h", default: false },
            version: { type: "boolean", short: "v", default: false },
        },
    });

    if (values.dir !== undefined && values.dir.startsWith("-")) {
        throw new Error("Missing value for --dir");
    }

    return {
        dir: values.dir !== undefined ? expandPath(values.dir) : undefined,
        refresh: values.refresh,
        print: values.print,
        json: values.json,
        history: values.history,
        login: values.login,
        logout: values.logout,
        help: values.help,
        version: values.version,
    };
}

async function runCliLogin(): Promise<void> {
    const config = loadConfig();
    const clientId = resolveClientId(config.clientId);

    let token: string;
    if (clientId) {
        const device = await requestDeviceCode(clientId);
        console.log(`Open: ${device.verificationUri}`);
        console.log(`Code: ${device.userCode}`);
        token = await pollDeviceToken(clientId, device);
    } else {
        token = await readSecretLine("Enter GitHub Personal Access Token:");
        if (!token) {
            throw new Error("No token provided.");
        }
    }

    const session = await authenticateAndSaveToken(token);
    console.log(`Signed in as @${session.login} (stored in OS Keychain).`);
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
    if (args.history) {
        const entries = loadHistory();
        if (args.json) {
            process.stdout.write(`${JSON.stringify(entries, null, 2)}\n`);
        } else if (entries.length > 0) {
            process.stdout.write(
                `${entries.map(formatHistoryLine).join("\n")}\n`,
            );
        } else if (process.stdout.isTTY) {
            console.log("No recent history yet.");
        }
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

    if (args.print || args.json) {
        if (!session) {
            console.error(
                "Not authenticated. Run `amulets --login` or `gh auth login`.",
            );
            process.exit(1);
        }
        const cached = args.refresh ? null : loadStarCache(session.login);
        let repos = cached && isCacheFresh(cached) ? cached.repos : null;
        if (!repos) {
            const result = await fetchAllStarredRepos({ token: session.token });
            saveStarCache(session.login, result.repos, result.totalCount);
            repos = result.repos;
        }

        if (args.json) {
            process.stdout.write(`${JSON.stringify(repos, null, 2)}\n`);
        } else if (repos.length > 0) {
            process.stdout.write(
                `${repos.map((repo) => repo.fullName).join("\n")}\n`,
            );
        }
        return;
    }

    const cached =
        session && !args.refresh ? loadStarCache(session.login) : null;
    const renderer = await createCliRenderer({
        exitOnCtrlC: false,
        screenMode: "alternate-screen",
        useMouse: true,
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
