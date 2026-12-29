import {
    chmodSync,
    copyFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import pkg from "../package.json" with { type: "json" };

const ROOT_DIR = resolve(import.meta.dir, "..");
const MAIN_PACKAGE = "@gilsmt/amulets";
const HOMEPAGE_URL = "https://github.com/gilsmt/amulets#readme";
const DESCRIPTION =
    "Minimal TUI and CLI for browsing, cloning, and managing GitHub starred repositories";
const REQUIRED_LICENSE_FILES = [
    "LICENSE",
    "LICENSE-FFMPEG",
    "FFMPEG-SOURCE.md",
] as const;

interface PlatformTarget {
    readonly slug: string;
    readonly name: string;
    readonly os: string;
    readonly cpu: string;
    readonly libc?: readonly string[];
}

const TARGETS: readonly PlatformTarget[] = [
    {
        slug: "darwin-arm64",
        name: "@gilsmt/amulets-darwin-arm64",
        os: "darwin",
        cpu: "arm64",
    },
    {
        slug: "darwin-x64",
        name: "@gilsmt/amulets-darwin-x64",
        os: "darwin",
        cpu: "x64",
    },
    {
        slug: "linux-x64",
        name: "@gilsmt/amulets-linux-x64",
        os: "linux",
        cpu: "x64",
        libc: ["glibc"],
    },
    {
        slug: "linux-arm64",
        name: "@gilsmt/amulets-linux-arm64",
        os: "linux",
        cpu: "arm64",
        libc: ["glibc"],
    },
];

function parseFlag(name: string): string | undefined {
    const idx = process.argv.indexOf(name);
    if (idx === -1) return undefined;
    const value = process.argv[idx + 1];
    if (!value || value.startsWith("-")) {
        throw new Error(`Missing value for ${name}`);
    }
    return value;
}

function runChecked(cmd: string[], cwd: string): string {
    const proc = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
    const stdout = proc.stdout.toString("utf8");
    if (proc.exitCode !== 0) {
        throw new Error(
            `Command failed (${proc.exitCode}): ${cmd.join(" ")}\n${stdout}${proc.stderr.toString("utf8")}`,
        );
    }
    return stdout;
}

function packTarball(pkgDir: string, packDir: string): string {
    const filename = runChecked(
        ["npm", "pack", "--pack-destination", packDir],
        pkgDir,
    )
        .trim()
        .split(/\r?\n/)
        .at(-1)
        ?.trim();
    if (!filename?.endsWith(".tgz")) {
        throw new Error(`Unexpected npm pack output for ${pkgDir}`);
    }
    return join(packDir, filename);
}

function smokeTestNpmPackages(
    outDir: string,
    expectedVersion: string,
    preparedSlugs: ReadonlySet<string>,
): void {
    const hostSlug = `${process.platform}-${process.arch}`;
    if (!preparedSlugs.has(hostSlug)) {
        throw new Error(
            `Cannot run --smoke on ${hostSlug}: prepared targets are ${[...preparedSlugs].join(", ")}`,
        );
    }
    const smokeRoot = mkdtempSync(join(tmpdir(), "amulets-npm-smoke-"));
    try {
        const packDir = join(smokeRoot, "packs");
        const projectDir = join(smokeRoot, "install");
        mkdirSync(packDir, { recursive: true });
        mkdirSync(projectDir, { recursive: true });

        const binTarball = packTarball(join(outDir, hostSlug), packDir);
        const mainTarball = packTarball(join(outDir, "amulets"), packDir);
        writeJson(join(projectDir, "package.json"), { private: true });
        runChecked(
            [
                "npm",
                "install",
                "--offline",
                "--no-audit",
                "--no-fund",
                binTarball,
                mainTarball,
            ],
            projectDir,
        );
        const binPath = join(projectDir, "node_modules", ".bin", "amulets");
        const actualVersion = runChecked(
            [binPath, "--version"],
            projectDir,
        ).trim();
        if (actualVersion !== expectedVersion) {
            throw new Error(
                `Expected ${binPath} --version "${expectedVersion}", got "${actualVersion}"`,
            );
        }
    } finally {
        rmSync(smokeRoot, { recursive: true, force: true });
    }
}

function writeJson(filePath: string, payload: unknown): void {
    writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
}

function extractTarball(tarballPath: string, destDir: string): void {
    mkdirSync(destDir, { recursive: true });
    runChecked(["tar", "-xzf", tarballPath, "-C", destDir], ROOT_DIR);
}

function isSameOrAncestor(candidate: string, target: string): boolean {
    const rel = relative(candidate, target);
    return (
        rel.length === 0 ||
        (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))
    );
}

const version = parseFlag("--version") ?? pkg.version;
if (version !== pkg.version) {
    throw new Error(
        `Version mismatch: tag/flag "${version}" does not match package.json "${pkg.version}"`,
    );
}

const assetsDir = resolve(parseFlag("--assets") ?? "./dist-assets");
const outDir = resolve(parseFlag("--out") ?? "./dist/npm");
if (
    outDir === parse(outDir).root ||
    isSameOrAncestor(outDir, ROOT_DIR) ||
    isSameOrAncestor(outDir, assetsDir)
) {
    throw new Error(`Refusing unsafe output directory: ${outDir}`);
}

const targetFilter = parseFlag("--targets")
    ?.split(",")
    .map((s) => s.trim())
    .filter(Boolean);

if (targetFilter) {
    const knownSlugs = new Set(TARGETS.map((t) => t.slug));
    const unknown = targetFilter.filter((slug) => !knownSlugs.has(slug));
    if (unknown.length > 0) {
        throw new Error(`Unknown target(s): ${unknown.join(", ")}`);
    }
}

const selectedTargets = targetFilter
    ? TARGETS.filter((t) => targetFilter.includes(t.slug))
    : TARGETS;

if (selectedTargets.length === 0) {
    throw new Error("No matching targets selected.");
}

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

for (const target of selectedTargets) {
    const tarballPath = join(assetsDir, `amulets-${target.slug}.tar.gz`);
    if (!existsSync(tarballPath)) {
        throw new Error(`Missing release archive: ${tarballPath}`);
    }

    const pkgDir = join(outDir, target.slug);
    const stageDir = join(pkgDir, ".extract");
    const binDir = join(pkgDir, "bin");
    extractTarball(tarballPath, stageDir);
    mkdirSync(binDir, { recursive: true });

    const binaryDest = join(binDir, "amulets");
    copyFileSync(join(stageDir, "amulets"), binaryDest);
    chmodSync(binaryDest, 0o755);

    for (const file of REQUIRED_LICENSE_FILES) {
        const src = join(stageDir, file);
        if (!existsSync(src)) {
            throw new Error(
                `Missing required file "${file}" in ${tarballPath}`,
            );
        }
        copyFileSync(src, join(pkgDir, file));
    }
    rmSync(stageDir, { recursive: true, force: true });

    writeJson(join(pkgDir, "package.json"), {
        name: target.name,
        version,
        description: `Prebuilt ${target.slug} binary for ${MAIN_PACKAGE}`,
        license: pkg.license,
        repository: pkg.repository,
        homepage: HOMEPAGE_URL,
        bugs: pkg.bugs,
        os: [target.os],
        cpu: [target.cpu],
        ...(target.libc ? { libc: target.libc } : {}),
        files: ["bin", ...REQUIRED_LICENSE_FILES],
        publishConfig: { access: "public" },
    });
}

const mainDir = join(outDir, "amulets");
const mainBinDir = join(mainDir, "bin");
mkdirSync(mainBinDir, { recursive: true });

const shimDest = join(mainBinDir, "amulets.js");
copyFileSync(join(ROOT_DIR, "bin/amulets.js"), shimDest);
chmodSync(shimDest, 0o755);
// Rewrite the relative screenshot path so the image renders on npmjs.com.
const readme = readFileSync(join(ROOT_DIR, "README.md"), "utf8").replace(
    "](docs/screenshot.png)",
    `](https://raw.githubusercontent.com/gilsmt/amulets/v${version}/docs/screenshot.png)`,
);
writeFileSync(join(mainDir, "README.md"), readme, "utf8");
copyFileSync(join(ROOT_DIR, "LICENSE"), join(mainDir, "LICENSE"));

const optionalDependencies = Object.fromEntries(
    TARGETS.map((target) => [target.name, version]),
);

writeJson(join(mainDir, "package.json"), {
    name: MAIN_PACKAGE,
    version,
    description: DESCRIPTION,
    type: "module",
    license: pkg.license,
    repository: pkg.repository,
    homepage: HOMEPAGE_URL,
    bugs: pkg.bugs,
    keywords: [
        "github",
        "stars",
        "starred",
        "tui",
        "cli",
        "git",
        "clone",
        "terminal",
    ],
    bin: {
        amulets: "bin/amulets.js",
    },
    files: ["bin", "README.md", "LICENSE"],
    engines: {
        node: ">=20",
    },
    optionalDependencies,
    publishConfig: { access: "public" },
});

if (process.argv.includes("--smoke")) {
    smokeTestNpmPackages(
        outDir,
        version,
        new Set(selectedTargets.map((target) => target.slug)),
    );
}
