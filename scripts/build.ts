import { existsSync } from "node:fs";

const UNUSED_FEATURES = [
    "sqlite",
    "sql",
    "redis",
    "s3",
    "test",
    "image",
    "profiler",
    "inspector",
    "bundler",
    "serve",
    "html-rewriter",
    "markdown",
    "yaml",
    "toml",
    "json5",
    "jsonc",
    "jsonl",
    "xml",
    "archive",
    "webview",
    "cron",
    "fs-router",
    "shell",
    "http2",
    "http3",
    "websocket",
    "udp",
    "password",
    "csrf",
    "cookie",
    "open-in-editor",
    "reload",
    "execve",
    "process-report",
    "ipc",
    "temporal",
    "shadow-realm",
    "webassembly",
    "worker",
    "native-addons",
    "node-vm",
    "web-crypto",
    "bun-jsc",
    "serialize",
    "module-graph",
    "mmap",
    "alloc-unsafe",
    "plugin",
    "terminal",
    "glob",
    "semver",
    "diff",
    "color",
    "hash",
    "crypto-hasher",
    "url-pattern",
    "bun-info",
    "macros",
    "source-maps",
] as const;

// Safe to trim only under AOT paired with disallowCodeGenerationFromStrings: "strict",
// which makes new Function() in bun-ffi-structs throw EvalError (handled cleanly) instead
// of ERR_FEATURE_REMOVED.
const AOT_ONLY_UNUSED_FEATURES = ["interpreter"] as const;

// amulets never uses OpenTUI's tree-sitter highlighting, so stub its unused
// parser worker and .wasm/.scm grammar assets (~6.5 MiB).
const stripUnusedOpenTuiAssets: Bun.BunPlugin = {
    name: "strip-unused-opentui-assets",
    setup(build) {
        build.onResolve(
            {
                filter: /^(?:@opentui\/core\/parser\.worker|web-tree-sitter\/.*|\.\/assets\/.*\.(?:wasm|scm))$/,
            },
            (args) => {
                if (
                    args.path.startsWith("./assets/") &&
                    !args.importer.includes("@opentui/core")
                ) {
                    return undefined;
                }
                return { path: args.path, namespace: "unused-opentui-asset" };
            },
        );
        build.onLoad(
            { filter: /.*/, namespace: "unused-opentui-asset" },
            () => ({
                contents: "export default '';",
                loader: "js",
            }),
        );
    },
};

function parseFlag(name: string): string | undefined {
    const idx = process.argv.indexOf(name);
    if (idx === -1) return undefined;
    const value = process.argv[idx + 1];
    if (!value || value.startsWith("-")) {
        throw new Error(`Missing value for ${name}`);
    }
    return value;
}

function hasFlag(name: string): boolean {
    return process.argv.includes(name);
}

function detectHostLinuxLibc(): "glibc" | "musl" {
    const override = process.env.OPENTUI_LIBC?.trim();
    if (override === "musl" || override === "glibc") return override;
    if (
        existsSync("/lib/ld-musl-x86_64.so.1") ||
        existsSync("/lib/ld-musl-aarch64.so.1")
    ) {
        return "musl";
    }
    return "glibc";
}

function resolveLibcForTarget(target?: string): "glibc" | "musl" | undefined {
    if (target) {
        if (!target.startsWith("bun-linux-")) return undefined;
        return target.endsWith("-musl") ? "musl" : "glibc";
    }
    return process.platform === "linux" ? detectHostLinuxLibc() : undefined;
}

const target = parseFlag("--target");
const outfile = parseFlag("--outfile") ?? "./dist/amulets";
const useAot = !hasFlag("--no-aot");
const libc = resolveLibcForTarget(target);

const define: Record<string, string> = {};
if (libc) {
    define["process.env.OPENTUI_LIBC"] = JSON.stringify(libc);
}

const result = await Bun.build({
    entrypoints: ["./src/index.ts"],
    minify: true,
    plugins: [stripUnusedOpenTuiAssets],
    ...(useAot ? {} : { bytecode: true, format: "esm" }),
    compile: {
        outfile,
        ...(useAot
            ? {
                  aot: true,
                  disallowCodeGenerationFromStrings: "strict",
                  functionSource: false,
                  trim: {
                      remove: [...UNUSED_FEATURES, ...AOT_ONLY_UNUSED_FEATURES],
                  },
              }
            : {
                  trim: { remove: [...UNUSED_FEATURES] },
              }),
        autoloadDotenv: false,
        autoloadBunfig: false,
        ...(target ? { target: target as Bun.Build.CompileTarget } : {}),
    },
    define,
});

if (!result.success) {
    for (const log of result.logs) {
        console.error(log);
    }
    process.exit(1);
}
