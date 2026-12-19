import { existsSync } from "node:fs";

function parseFlag(name: string): string | undefined {
    const idx = process.argv.indexOf(name);
    if (idx === -1) return undefined;
    const value = process.argv[idx + 1];
    if (!value || value.startsWith("-")) {
        throw new Error(`Missing value for ${name}`);
    }
    return value;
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
const libc = resolveLibcForTarget(target);

const define: Record<string, string> = {};
if (libc) {
    define["process.env.OPENTUI_LIBC"] = JSON.stringify(libc);
}

const result = await Bun.build({
    entrypoints: ["./src/index.ts"],
    compile: {
        outfile,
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
