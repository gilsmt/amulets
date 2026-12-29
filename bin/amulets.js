#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";

const PLATFORM_PACKAGES = {
    "darwin-arm64": "@gilsmt/amulets-darwin-arm64",
    "darwin-x64": "@gilsmt/amulets-darwin-x64",
    "linux-x64": "@gilsmt/amulets-linux-x64",
    "linux-arm64": "@gilsmt/amulets-linux-arm64",
};

const key = `${process.platform}-${process.arch}`;
const pkgName = PLATFORM_PACKAGES[key];

const MUSL_LOADERS = {
    x64: "/lib/ld-musl-x86_64.so.1",
    arm64: "/lib/ld-musl-aarch64.so.1",
};

function isLinuxMusl() {
    if (process.platform !== "linux") return false;
    try {
        const report = process.report?.getReport?.();
        if (report && report.header) {
            return !report.header.glibcVersionRuntime;
        }
    } catch {
        // process.report may be unavailable in restricted runtimes.
    }
    const loader = MUSL_LOADERS[process.arch];
    return loader ? existsSync(loader) : false;
}

const musl = pkgName ? isLinuxMusl() : false;
if (!pkgName || musl) {
    const label = musl ? `${key}-musl` : key;
    console.error(
        `amulets: Unsupported npm binary platform (${label}).\n` +
            "Supported npm targets: darwin-arm64, darwin-x64, linux-x64 (glibc), linux-arm64 (glibc).\n" +
            "Install from GitHub Releases or source: https://github.com/gilsmt/amulets#install",
    );
    process.exit(1);
}

const require = createRequire(import.meta.url);
let binPath;
try {
    binPath = require.resolve(`${pkgName}/bin/amulets`);
} catch {
    console.error(
        `amulets: Missing platform binary package ${pkgName}.\n` +
            "If you installed with --omit=optional or --no-optional, reinstall without it:\n" +
            "  npm install -g @gilsmt/amulets\n" +
            "Or install from GitHub Releases: https://github.com/gilsmt/amulets#install",
    );
    process.exit(1);
}

const child = spawn(binPath, process.argv.slice(2), {
    stdio: "inherit",
});

// Ignore SIGINT in the wrapper so TTY Ctrl+C is not double-delivered to the child process group.
const ignoreSigint = () => {};
const forwardSigterm = () => {
    child.kill("SIGTERM");
};
const forwardSighup = () => {
    child.kill("SIGHUP");
};

process.on("SIGINT", ignoreSigint);
process.on("SIGTERM", forwardSigterm);
process.on("SIGHUP", forwardSighup);

const detachHandlers = () => {
    process.off("SIGINT", ignoreSigint);
    process.off("SIGTERM", forwardSigterm);
    process.off("SIGHUP", forwardSighup);
};

child.on("error", (err) => {
    detachHandlers();
    console.error(`amulets: Failed to launch ${binPath}: ${err.message}`);
    process.exit(1);
});

child.on("exit", (code, signal) => {
    detachHandlers();
    if (signal) {
        process.kill(process.pid, signal);
        return;
    }
    process.exit(code ?? 1);
});
