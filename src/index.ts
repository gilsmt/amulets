#!/usr/bin/env bun
import { createCliDeps, runCli, type UILaunchOptions } from "./cli.ts";

async function launchUI(opts: UILaunchOptions): Promise<void> {
    const [{ createCliRenderer }, { mountUI }] = await Promise.all([
        import("@opentui/core"),
        import("./ui/index.ts"),
    ]);

    const renderer = await createCliRenderer({
        exitOnCtrlC: false,
        screenMode: "alternate-screen",
        useMouse: true,
        enableMouseMovement: false,
        openConsoleOnError: false,
    });

    try {
        mountUI(renderer, {
            config: opts.config,
            initialSession: opts.initialSession,
            initialRepos: opts.initialRepos,
            initialQuery: opts.initialQuery,
            initialLocalOnly: opts.initialLocalOnly,
            initialSortMode: opts.initialSortMode,
            refreshOnStart: opts.refreshOnStart,
            onExit: () => {
                renderer.destroy();
            },
        });
        await renderer.closed;
    } finally {
        renderer.destroy();
    }
}

runCli(process.argv.slice(2), createCliDeps(launchUI))
    .then((code) => {
        if (code !== 0) process.exitCode = code;
    })
    .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`amulets: ${msg}`);
        process.exitCode = 1;
    });
