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
import { join, relative } from "node:path";
import {
    deleteLocalRepo,
    findLocalRepoPath,
    findLocalRepos,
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
        fullName: "bob/alpha",
        owner: "bob",
        name: "alpha",
        description: "",
        language: "Rust",
        stars: 2,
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
    | { op: "createNested"; idx: number }
    | { op: "createFlat"; idx: number; ssh: boolean }
    | { op: "createConflictingNested" }
    | { op: "createBogusGitFileDir"; idx: number }
    | { op: "createOutsideSymlink"; idx: number }
    | { op: "deleteDiscovered"; idx: number };

interface GitFsApp {
    root: string;
    realBase: string;
    linkBase: string;
    outside: string;
    sentinel: string;
}

interface Reply {
    op: Act["op"];
    idx?: number;
    hadTarget: boolean;
    ok: boolean;
    error?: string;
}

interface Snap {
    baseAlive: boolean;
    sentinelAlive: boolean;
    bogusDocsAlive: number[];
    scanned: Record<string, string>;
    found: Record<string, string | null>;
}

const gitFsHost = host<GitFsApp, Act, Reply, Snap>({
    open() {
        const root = mkdtempSync(join(tmpdir(), "amulets-tear-git-"));
        const realBase = join(root, "real-clones");
        const linkBase = join(root, "link-clones");
        const outside = join(root, "outside");
        mkdirSync(realBase, { recursive: true });
        mkdirSync(outside, { recursive: true });
        symlinkSync(realBase, linkBase);
        const sentinel = join(outside, "keep.txt");
        writeFileSync(sentinel, "keep", "utf8");
        return { root, realBase, linkBase, outside, sentinel };
    },
    async act(app, a): Promise<Reply> {
        try {
            switch (a.op) {
                case "createNested": {
                    const r = REPOS[a.idx]!;
                    const dir = join(app.realBase, r.owner, r.name);
                    if (!existsSync(dir)) {
                        mkdirSync(join(dir, ".git"), { recursive: true });
                        writeFileSync(
                            join(dir, ".git", "config"),
                            `[remote "origin"]\n\turl = ${r.cloneUrl}\n`,
                            "utf8",
                        );
                    }
                    return { op: a.op, idx: a.idx, hadTarget: true, ok: true };
                }
                case "createFlat": {
                    const r = REPOS[a.idx]!;
                    const dir = join(app.realBase, `flat-${r.owner}-${r.name}`);
                    if (!existsSync(dir)) {
                        mkdirSync(join(dir, ".git"), { recursive: true });
                        const url = a.ssh
                            ? `git@github.com:${r.owner.toUpperCase()}/${r.name.toUpperCase()}.git`
                            : `https://github.com/${r.owner.toUpperCase()}/${r.name}.git`;
                        writeFileSync(
                            join(dir, ".git", "config"),
                            `[remote "origin"]\n\turl = ${url}\n`,
                            "utf8",
                        );
                    }
                    return { op: a.op, idx: a.idx, hadTarget: true, ok: true };
                }
                case "createConflictingNested": {
                    // Directory named alice/alpha whose remote actually points to bob/alpha
                    const dir = join(app.realBase, "alice", "alpha");
                    if (!existsSync(dir)) {
                        mkdirSync(join(dir, ".git"), { recursive: true });
                        writeFileSync(
                            join(dir, ".git", "config"),
                            `[remote "origin"]\n\turl = https://github.com/bob/alpha.git\n`,
                            "utf8",
                        );
                    }
                    return { op: a.op, hadTarget: true, ok: true };
                }
                case "createBogusGitFileDir": {
                    const r = REPOS[a.idx]!;
                    const dir = join(app.realBase, r.owner, r.name);
                    if (!existsSync(dir)) {
                        mkdirSync(dir, { recursive: true });
                        writeFileSync(
                            join(dir, ".git"),
                            "gitdir: /nonexistent/path/nowhere\n",
                            "utf8",
                        );
                        writeFileSync(
                            join(dir, "precious.txt"),
                            "do not delete",
                            "utf8",
                        );
                    }
                    return { op: a.op, idx: a.idx, hadTarget: true, ok: true };
                }
                case "createOutsideSymlink": {
                    const r = REPOS[a.idx]!;
                    const ownerDir = join(app.realBase, r.owner);
                    mkdirSync(ownerDir, { recursive: true });
                    const target = join(ownerDir, r.name);
                    if (!existsSync(target)) {
                        symlinkSync(app.outside, target);
                    }
                    return { op: a.op, idx: a.idx, hadTarget: true, ok: true };
                }
                case "deleteDiscovered": {
                    const r = REPOS[a.idx]!;
                    const target = findLocalRepos(app.linkBase, REPOS).get(
                        r.fullName,
                    );
                    if (!target) {
                        return {
                            op: a.op,
                            idx: a.idx,
                            hadTarget: false,
                            ok: true,
                        };
                    }
                    await deleteLocalRepo(app.linkBase, target);
                    return { op: a.op, idx: a.idx, hadTarget: true, ok: true };
                }
            }
        } catch (err) {
            return {
                op: a.op,
                idx: "idx" in a ? a.idx : undefined,
                hadTarget: true,
                ok: false,
                error: err instanceof Error ? err.message : String(err),
            };
        }
    },
    observe(app): Snap {
        const scannedMap = findLocalRepos(app.linkBase, REPOS);
        const scanned: Record<string, string> = {};
        const found: Record<string, string | null> = {};
        const bogusDocsAlive: number[] = [];

        for (let i = 0; i < REPOS.length; i++) {
            const r = REPOS[i]!;
            const s = scannedMap.get(r.fullName);
            if (s) scanned[r.fullName] = relative(app.linkBase, s);
            const f = findLocalRepoPath(app.linkBase, r);
            found[r.fullName] = f ? relative(app.linkBase, f) : null;
            if (
                existsSync(join(app.realBase, r.owner, r.name, "precious.txt"))
            ) {
                bogusDocsAlive.push(i);
            }
        }
        return {
            baseAlive: existsSync(app.realBase),
            sentinelAlive: existsSync(app.sentinel),
            bogusDocsAlive,
            scanned,
            found,
        };
    },
    close(app) {
        rmSync(app.root, { recursive: true, force: true });
    },
});

export default test<Act, Record<string, never>, { fs: typeof gitFsHost }>({
    id: "amulets-git-discovery",
    maxSteps: 12,
    hosts: { fs: gitFsHost },
    choices(): Choice<Act>[] {
        return [
            choice({ op: "createNested", idx: 0 }),
            choice({ op: "createNested", idx: 1 }),
            choice({ op: "createFlat", idx: 0, ssh: false }),
            choice({ op: "createFlat", idx: 1, ssh: true }),
            choice({ op: "createConflictingNested" }),
            choice({ op: "createBogusGitFileDir", idx: 0 }),
            choice({ op: "createBogusGitFileDir", idx: 1 }),
            choice({ op: "createOutsideSymlink", idx: 0 }),
            choice({ op: "deleteDiscovered", idx: 0 }, 2),
            choice({ op: "deleteDiscovered", idx: 1 }, 2),
        ];
    },
    act(w, a) {
        w.hosts.fs.send(a);
    },
    reply(_w, sent, rawReply) {
        const reply = rawReply as Reply | undefined;
        if (sent.action.op === "deleteDiscovered" && reply?.hadTarget) {
            assert(
                reply.ok,
                "discovered-repo-deletable",
                `deleteLocalRepo failed on discovered path: ${reply.error}`,
            );
        }
    },
    check(w) {
        const s = w.snapshots.fs;
        assert(s.baseAlive, "clone-dir-alive", "cloneDir was removed");
        assert(
            s.sentinelAlive,
            "outside-sentinel-intact",
            "outside file was deleted",
        );
        for (const idx of s.bogusDocsAlive) {
            const r = REPOS[idx]!;
            assert(
                s.scanned[r.fullName] !== `${r.owner}/${r.name}`,
                "bogus-git-file-not-detected",
                `folder with broken .git file detected as repo ${r.fullName}`,
            );
        }
        for (const r of REPOS) {
            expect(
                s.found[r.fullName] ?? null,
                "find-matches-scan-exact-path",
            ).toEqual(s.scanned[r.fullName] ?? null);
        }
    },
});
