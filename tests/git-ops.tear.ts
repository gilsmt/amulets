import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    cloneRepo,
    deleteLocalRepo,
    findLocalRepos,
    getRepoTargetPath,
    pullLocalRepo,
} from "../src/git.ts";
import type { StarredRepo } from "../src/github.ts";

function repo(owner: string, name: string): StarredRepo {
    return {
        fullName: `${owner}/${name}`,
        owner,
        name,
        description: "",
        language: "",
        stars: 0,
        diskUsageKb: null,
        isPrivate: false,
        isFork: false,
        isArchived: false,
        pushedAt: "",
        starredAt: "",
        cloneUrl: `https://github.com/${owner}/${name}.git`,
        sshUrl: `git@github.com:${owner}/${name}.git`,
    };
}

// ghost has no remote, so cloning it always fails.
const REPOS = [
    repo("alice", "alpha"),
    repo("alice", "beta"),
    repo("alice", "ghost"),
] as const;
const WITH_REMOTE = [0, 1];

type Act =
    | { op: "clone"; idx: number }
    | { op: "pull"; idx: number }
    | { op: "delete"; idx: number }
    | { op: "push"; idx: number }
    | { op: "cloneCancel"; idx: number }
    | { op: "pullCancel"; idx: number };

interface Reply {
    ok: boolean;
    outcome?: string;
    headBefore?: string | null;
    headAfter?: string | null;
    error?: string;
}

interface Snap {
    local: string[];
    stagingLeftovers: string[];
    emptyOwnerDirs: string[];
    lockFiles: string[];
}

function abortSoon(): AbortSignal {
    const controller = new AbortController();
    setImmediate(() => controller.abort());
    return controller.signal;
}

function findLocks(dir: string, out: string[]): void {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, e.name);
        if (e.isDirectory()) findLocks(full, out);
        else if (e.name.endsWith(".lock")) out.push(full);
    }
}

interface GitApp {
    root: string;
    base: string;
    remotes: string;
    pushes: number;
    prevGitConfigGlobal: string | undefined;
    prevGitConfigNoSystem: string | undefined;
}

function git(args: string[], cwd?: string): string {
    const res = Bun.spawnSync(["git", ...args], {
        cwd,
        env: process.env,
        stdout: "pipe",
        stderr: "pipe",
    });
    if (res.exitCode !== 0) {
        throw new Error(`git ${args.join(" ")}: ${res.stderr.toString()}`);
    }
    return res.stdout.toString().trim();
}

function headOf(dir: string): string | null {
    try {
        return git(["-C", dir, "rev-parse", "HEAD"]);
    } catch {
        return null;
    }
}

const COMMIT = ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q"];

const gitHost = host<GitApp, Act, Reply, Snap>({
    open() {
        const root = mkdtempSync(join(tmpdir(), "amulets-tear-gitops-"));
        const base = join(root, "clones");
        const remotes = join(root, "remotes");
        mkdirSync(base);
        const gitconfig = join(root, "gitconfig");
        writeFileSync(
            gitconfig,
            `[url "file://${remotes}/"]\n\tinsteadOf = https://github.com/\n[init]\n\tdefaultBranch = main\n`,
        );
        const prevGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
        const prevGitConfigNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
        process.env.GIT_CONFIG_GLOBAL = gitconfig;
        process.env.GIT_CONFIG_NOSYSTEM = "1";
        for (const idx of WITH_REMOTE) {
            const r = REPOS[idx]!;
            const bare = join(remotes, r.owner, `${r.name}.git`);
            git(["init", "-q", "--bare", bare]);
            const work = join(root, "work", r.name);
            git(["clone", "-q", bare, work]);
            writeFileSync(join(work, "f"), "0");
            git(["add", "f"], work);
            git([...COMMIT, "-m", "init"], work);
            git(["push", "-q", "origin", "HEAD:main"], work);
        }
        return {
            root,
            base,
            remotes,
            pushes: 0,
            prevGitConfigGlobal,
            prevGitConfigNoSystem,
        };
    },
    async act(app, a): Promise<Reply> {
        const r = REPOS[a.idx]!;
        const target = getRepoTargetPath(app.base, r.owner, r.name);
        try {
            switch (a.op) {
                case "clone": {
                    const path = await cloneRepo(r, {
                        cloneDir: app.base,
                        protocol: "https",
                        shallow: false,
                        clientId: "",
                    });
                    return { ok: true, outcome: path.slice(app.base.length) };
                }
                case "pull": {
                    const headBefore = headOf(target);
                    const outcome = await pullLocalRepo(app.base, target);
                    return {
                        ok: true,
                        outcome,
                        headBefore,
                        headAfter: headOf(target),
                    };
                }
                case "cloneCancel": {
                    const path = await cloneRepo(
                        r,
                        {
                            cloneDir: app.base,
                            protocol: "https",
                            shallow: false,
                            clientId: "",
                        },
                        undefined,
                        undefined,
                        abortSoon(),
                    );
                    return { ok: true, outcome: path.slice(app.base.length) };
                }
                case "pullCancel": {
                    await pullLocalRepo(
                        app.base,
                        target,
                        undefined,
                        undefined,
                        abortSoon(),
                    );
                    return { ok: true };
                }
                case "delete": {
                    await deleteLocalRepo(app.base, target);
                    return { ok: true };
                }
                case "push": {
                    const work = join(app.root, "work", r.name);
                    app.pushes += 1;
                    writeFileSync(join(work, "f"), String(app.pushes));
                    git([...COMMIT, "-am", `c${app.pushes}`], work);
                    git(["push", "-q", "origin", "HEAD:main"], work);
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
        const stagingLeftovers: string[] = [];
        const emptyOwnerDirs: string[] = [];
        for (const owner of readdirSync(app.base)) {
            if (owner.startsWith(".amulets-clone-")) {
                stagingLeftovers.push(owner);
                continue;
            }
            const entries = readdirSync(join(app.base, owner));
            if (entries.length === 0) emptyOwnerDirs.push(owner);
            for (const e of entries) {
                if (e.startsWith(".amulets-clone-")) {
                    stagingLeftovers.push(`${owner}/${e}`);
                }
            }
        }
        const lockFiles: string[] = [];
        for (const r of REPOS) {
            const gitDir = join(
                getRepoTargetPath(app.base, r.owner, r.name),
                ".git",
            );
            if (existsSync(gitDir)) findLocks(gitDir, lockFiles);
        }
        return {
            local: [...findLocalRepos(app.base, REPOS).keys()].sort(),
            stagingLeftovers,
            emptyOwnerDirs,
            lockFiles: lockFiles.map((p) => p.slice(app.base.length)),
        };
    },
    close(app) {
        if (app.prevGitConfigGlobal === undefined) {
            delete process.env.GIT_CONFIG_GLOBAL;
        } else {
            process.env.GIT_CONFIG_GLOBAL = app.prevGitConfigGlobal;
        }
        if (app.prevGitConfigNoSystem === undefined) {
            delete process.env.GIT_CONFIG_NOSYSTEM;
        } else {
            process.env.GIT_CONFIG_NOSYSTEM = app.prevGitConfigNoSystem;
        }
        rmSync(app.root, { recursive: true, force: true });
    },
});

export default test<Act, null, { git: typeof gitHost }>({
    id: "amulets-git-ops",
    maxSteps: 10,
    concurrency: 2,
    hosts: { git: gitHost },
    choices(): Choice<Act>[] {
        const list: Choice<Act>[] = [];
        for (let idx = 0; idx < REPOS.length; idx++) {
            list.push(
                choice<Act>({ op: "clone", idx }, 2),
                choice<Act>({ op: "delete", idx }),
                choice<Act>({ op: "cloneCancel", idx }),
            );
        }
        for (const idx of WITH_REMOTE) {
            list.push(
                choice<Act>({ op: "pull", idx }, 2),
                choice<Act>({ op: "push", idx }),
                choice<Act>({ op: "pullCancel", idx }),
            );
        }
        return list;
    },
    act(w, a) {
        w.hosts.git.send(a);
    },
    reply(_w, sent, reply) {
        const a = sent.action;
        const res = reply as Reply;
        if (a.op === "clone" && a.idx === 2) {
            assert(
                !res.ok,
                "ghost-clone-fails",
                "clone without a remote succeeded",
            );
            assert(
                Boolean(res.error?.includes("fatal:")),
                "clone-error-has-fatal-line",
                res.error ?? "<missing error>",
            );
        }
        if (
            a.op === "pull" &&
            res.ok &&
            res.headBefore !== null &&
            res.headAfter !== null
        ) {
            const changed = res.headBefore !== res.headAfter;
            assert(
                (res.outcome === "updated") === changed,
                "pull-outcome-matches-head",
                `${res.outcome} but HEAD ${res.headBefore} -> ${res.headAfter}`,
            );
        }
    },
    check(w) {
        const s = w.snapshots.git;
        assert(
            s.stagingLeftovers.length === 0,
            "no-staging-leftovers",
            s.stagingLeftovers.join(", "),
        );
        assert(
            s.lockFiles.length === 0,
            "no-git-lock-files",
            s.lockFiles.join(", "),
        );
        assert(
            s.emptyOwnerDirs.length === 0,
            "no-empty-owner-dirs",
            s.emptyOwnerDirs.join(", "),
        );
        for (const r of REPOS) {
            const onDisk = existsSync(
                join(
                    getRepoTargetPath(w.apps.git.base, r.owner, r.name),
                    ".git",
                ),
            );
            assert(
                onDisk === s.local.includes(r.fullName),
                "scan-matches-disk",
                r.fullName,
            );
        }
    },
});
