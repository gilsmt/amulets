import { existsSync } from "node:fs";

function detectLinuxLibc(): "glibc" | "musl" {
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

const define: Record<string, string> = {};
if (process.platform === "linux") {
    define["process.env.OPENTUI_LIBC"] = JSON.stringify(detectLinuxLibc());
}

const result = await Bun.build({
    entrypoints: ["./src/index.ts"],
    compile: {
        outfile: "./dist/amulets",
    },
    define,
});

if (!result.success) {
    for (const log of result.logs) {
        console.error(log);
    }
    process.exit(1);
}
