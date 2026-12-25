import {
    assert,
    choice,
    expect,
    host,
    test,
    type Choice,
} from "@anomaly/tear/mbt";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    deleteLocalRepo,
    findLocalRepoPath,
    findLocalRepos,
    getRepoTargetPath,
} from "../src/git.ts";
import type { StarredRepo } from "../src/github.ts";

const REPOS: readonly StarredRepo[] = [
    {
        fullName: "alice/alpha",
        owner: "alice",
        name: "alpha",
        description: "",
        language: "TypeScript",
        stars: 1,
        diskUsageKb: null,
        isPrivate: false,
        isFork: false,
        isArchived: false,
        pushedAt: "",
        starredAt: "",
        cloneUrl: "https://github.com/alice/alpha.git",
        sshUrl: "git@github.com:alice/alpha.git",
    },
    {
        fullName: "alice/beta",
        owner: "alice",
        name: "beta",
        description: "",
        language: "Rust",
        stars: 2,
        diskUsageKb: null,
        isPrivate: false,
        isFork: false,
        isArchived: false,
        pushedAt: "",
        starredAt: "",
        cloneUrl: "https://github.com/alice/beta.git",
        sshUrl: "git@github.com:alice/beta.git",
    },
    {
        fullName: "bob/alpha",
        owner: "bob",
        name: "alpha",
        description: "",
        language: "Zig",
        stars: 3,
        diskUsageKb: null,
        isPrivate: false,
        isFork: false,
        isArchived: false,
        pushedAt: "",
        starredAt: "",
        cloneUrl: "https://github.com/bob/alpha.git",
        sshUrl: "git@github.com:bob/alpha.git",
    },
];

type Act =
    | { op: "createGitRepo"; idx: number }
    | { op: "createFlatGitRepo"; idx: number }
    | { op: "createPlainDir"; idx: number }
    | { op: "createSymlinkOwner"; owner: string }
    | { op: "createSymlinkRepo"; idx: number }
    | { op: "deleteRepo"; idx: number };

interface FsApp {
    base: string;
    outside: string;
    sentinelFile: string;
}

interface Reply {
    ok: boolean;
    error?: string;
}

interface Snap {
    baseAlive: boolean;
    sentinelAlive: boolean;
    cloned: string[];
    plainDirsIntact: number[];
}

interface State {
    plainDirs: number[];
}

const fsHost = host<FsApp, Act, Reply, Snap>({
    open() {
        const base = mkdtempSync(join(tmpdir(), "amulets-tear-fs-"));
        const outside = mkdtempSync(join(tmpdir(), "amulets-tear-out-"));
        const sentinelFile = join(outside, "keep.txt");
        writeFileSync(sentinelFile, "do-not-delete", "utf8");
        return { base, outside, sentinelFile };
    },
    async act(app, a): Promise<Reply> {
        try {
            switch (a.op) {
                case "createGitRepo": {
                    const r = REPOS[a.idx]!;
                    const dir = join(app.base, r.owner, r.name);
                    if (!existsSync(dir)) {
                        mkdirSync(join(dir, ".git"), { recursive: true });
                    }
                    return { ok: true };
                }
                case "createFlatGitRepo": {
                    const r = REPOS[a.idx]!;
                    const dir = join(app.base, `flat-${r.owner}-${r.name}`);
                    if (!existsSync(dir)) {
                        mkdirSync(join(dir, ".git"), { recursive: true });
                        writeFileSync(
                            join(dir, ".git", "config"),
                            `[remote "origin"]\n\turl = ${r.cloneUrl}\n`,
                            "utf8",
                        );
                    }
                    return { ok: true };
                }
                case "createPlainDir": {
                    const r = REPOS[a.idx]!;
                    const dir = join(app.base, r.owner, r.name);
                    if (!existsSync(dir)) {
                        mkdirSync(dir, { recursive: true });
                        writeFileSync(
                            join(dir, "doc.txt"),
                            "user data",
                            "utf8",
                        );
                    }
                    return { ok: true };
                }
                case "createSymlinkOwner": {
                    const ownerDir = join(app.base, a.owner);
                    if (!existsSync(ownerDir)) {
                        symlinkSync(app.outside, ownerDir);
                    }
                    return { ok: true };
                }
                case "createSymlinkRepo": {
                    const r = REPOS[a.idx]!;
                    const ownerDir = join(app.base, r.owner);
                    mkdirSync(ownerDir, { recursive: true });
                    const target = join(ownerDir, r.name);
                    if (!existsSync(target)) {
                        symlinkSync(app.outside, target);
                    }
                    return { ok: true };
                }
                case "deleteRepo": {
                    const r = REPOS[a.idx]!;
                    const target =
                        findLocalRepoPath(app.base, r) ??
                        getRepoTargetPath(app.base, r.owner, r.name);
                    await deleteLocalRepo(app.base, target);
                    return { ok: true };
                }
            }
        } catch (err) {
            return {
                ok: false,
                error: err instanceof Error ? err.message : String(err),
            };
        }
    },
    observe(app): Snap {
        const cloned = [...findLocalRepos(app.base, REPOS).keys()].sort();
        const plainDirsIntact: number[] = [];
        for (let i = 0; i < REPOS.length; i++) {
            const r = REPOS[i]!;
            if (existsSync(join(app.base, r.owner, r.name, "doc.txt"))) {
                plainDirsIntact.push(i);
            }
        }
        return {
            baseAlive: existsSync(app.base),
            sentinelAlive: existsSync(app.sentinelFile),
            cloned,
            plainDirsIntact,
        };
    },
    close(app) {
        rmSync(app.base, { recursive: true, force: true });
        rmSync(app.outside, { recursive: true, force: true });
    },
});

export default test<Act, State, { fs: typeof fsHost }>({
    id: "amulets-git-fs",
    maxSteps: 14,
    hosts: { fs: fsHost },
    state: () => ({ plainDirs: [] }),
    choices(): Choice<Act>[] {
        return [
            choice({ op: "createGitRepo", idx: 0 }),
            choice({ op: "createGitRepo", idx: 1 }),
            choice({ op: "createGitRepo", idx: 2 }),
            choice({ op: "createFlatGitRepo", idx: 0 }),
            choice({ op: "createFlatGitRepo", idx: 2 }),
            choice({ op: "createPlainDir", idx: 0 }),
            choice({ op: "createPlainDir", idx: 1 }),
            choice({ op: "createSymlinkOwner", owner: "bob" }),
            choice({ op: "createSymlinkRepo", idx: 2 }),
            choice({ op: "deleteRepo", idx: 0 }, 2),
            choice({ op: "deleteRepo", idx: 1 }, 2),
            choice({ op: "deleteRepo", idx: 2 }, 2),
        ];
    },
    act(w, a) {
        if (a.op === "createPlainDir") {
            const idx = a.idx;
            const r = REPOS[idx]!;
            const alreadyCloned = w.snapshots.fs.cloned.includes(r.fullName);
            if (!alreadyCloned && !w.state.plainDirs.includes(idx)) {
                w.state.plainDirs.push(idx);
            }
        }
        w.hosts.fs.send(a);
    },
    reply(w, sent, reply) {
        const a = sent.action;
        if (a.op === "deleteRepo") {
            const r = REPOS[a.idx]!;
            const res = reply as Reply | undefined;
            if (
                res?.ok &&
                !existsSync(join(w.apps.fs.base, r.owner, r.name, "doc.txt"))
            ) {
                assert(
                    !w.state.plainDirs.includes(a.idx),
                    "never-delete-plain-dir",
                    `deleteLocalRepo removed plain directory ${r.fullName}`,
                );
            }
        }
    },
    check(w) {
        const s = w.snapshots.fs;
        assert(
            s.baseAlive,
            "clone-dir-never-deleted",
            "cloneDir itself was removed",
        );
        assert(
            s.sentinelAlive,
            "outside-sentinel-intact",
            "file outside cloneDir was deleted",
        );
        for (const r of REPOS) {
            expect(
                findLocalRepoPath(w.apps.fs.base, r) !== null,
                "find-local-matches-scan",
            ).toEqual(s.cloned.includes(r.fullName));
        }
    },
});
