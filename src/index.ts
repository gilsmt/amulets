#!/usr/bin/env bun
import { createCliDeps, runCli, type TuiLaunchOptions } from "./cli.ts";

async function launchTui(opts: TuiLaunchOptions): Promise<void> {
    const [{ createCliRenderer }, { mountAmuletsUI }] = await Promise.all([
        import("@opentui/core"),
        import("./ui/index.ts"),
    ]);
    const renderer = await createCliRenderer({
        exitOnCtrlC: false,
        screenMode: "alternate-screen",
        useMouse: true,
    });

    try {
        mountAmuletsUI(renderer, {
            config: opts.config,
            initialSession: opts.initialSession,
            initialRepos: opts.initialRepos,
            initialQuery: opts.initialQuery,
            initialLocalOnly: opts.initialLocalOnly,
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

runCli(process.argv.slice(2), createCliDeps(launchTui))
    .then((code) => {
        if (code !== 0) process.exit(code);
    })
    .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`amulets: ${msg}`);
        process.exit(1);
    });
