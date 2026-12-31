import { describe, expect, test } from "bun:test";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, resolveCloneDir } from "../src/config.ts";
import { assertInDir, expandPath, getCacheDir } from "../src/fs.ts";
import {
    cloneRepo,
    deleteLocalRepo,
    discoverLocalRepos,
    findLocalRepoPath,
    findLocalRepos,
    getRepoPath,
    pullLocalRepo,
} from "../src/git.ts";
import {
    STAR_CACHE_TTL_MS,
    fetchStarredRepos,
    getStarCachePath,
    isSafeGitUrl,
    isStarCacheFresh,
    loadStarCache,
    type StarredRepo,
} from "../src/github.ts";

function makeRepo(owner: string, name: string): StarredRepo {
    return {
        fullName: `${owner}/${name}`,
        owner,
        name,
        description: "",
        language: "TypeScript",
        stars: 10,
        diskUsageKb: null,
        isPrivate: false,
        isFork: false,
        isArchived: false,
        pushedAt: "2026-01-01T00:00:00Z",
        starredAt: "2026-01-01T00:00:00Z",
        cloneUrl: `https://github.com/${owner}/${name}.git`,
        sshUrl: `git@github.com:${owner}/${name}.git`,
    };
}

function createFakeGitRepo(dir: string, originUrl?: string): void {
    mkdirSync(join(dir, ".git"), { recursive: true });
    if (originUrl) {
        writeFileSync(
            join(dir, ".git", "config"),
            `[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = ${originUrl}\n`,
            "utf8",
        );
    }
}

describe("config & path safety", () => {
    test("expands bare ~ to the home directory", () => {
        expect(expandPath("~")).toBe(homedir());
    });

    test("rejects traversal and unsafe segments", () => {
        const base = "/tmp/amulets-test-base";
        expect(() => getRepoPath(base, "..", "etc")).toThrow();
        expect(() => getRepoPath(base, "owner", "../escape")).toThrow();
        expect(() => getRepoPath(base, "a/b", "c")).toThrow();
        expect(() => assertInDir(base, base)).toThrow();
        expect(() => assertInDir(base, "/tmp/other")).toThrow();
    });

    test("accepts dot-prefixed child names inside the base directory", () => {
        const base = "/tmp/amulets-test-base";
        expect(() =>
            assertInDir(base, join(base, "..cache", "repo")),
        ).not.toThrow();
        expect(getRepoPath(base, "..owner", "repo")).toBe(
            join(base, "..owner", "repo"),
        );
    });

    test("expandPath rejects empty input instead of resolving to cwd", () => {
        expect(() => expandPath("   ")).toThrow();
    });

    test("resolveCloneDir rejects filesystem root and loadConfig falls back safely", () => {
        expect(() => resolveCloneDir("/")).toThrow(/filesystem root/);

        const prevConfigHome = process.env.XDG_CONFIG_HOME;
        const configHome = mkdtempSync(join(tmpdir(), "amulets-cfg-root-"));
        process.env.XDG_CONFIG_HOME = configHome;
        try {
            mkdirSync(join(configHome, "amulets"), { recursive: true });
            writeFileSync(
                join(configHome, "amulets", "config.json"),
                JSON.stringify({
                    cloneDir: "/",
                    protocol: "ssh",
                    shallow: true,
                }),
                "utf8",
            );
            const loaded = loadConfig();
            expect(loaded.cloneDir).toBe(join(homedir(), "Downloads"));
            expect(loaded.protocol).toBe("ssh");
            expect(loaded.shallow).toBe(true);
        } finally {
            if (prevConfigHome === undefined) {
                delete process.env.XDG_CONFIG_HOME;
            } else {
                process.env.XDG_CONFIG_HOME = prevConfigHome;
            }
            rmSync(configHome, { recursive: true, force: true });
        }
    });
});

describe("local repo discovery & safe git operations", () => {
    test("auto-detects flat clones, renamed clones, and nested owner/repo clones", () => {
        const base = mkdtempSync(join(tmpdir(), "amulets-discover-"));
        try {
            const flatComp = join(base, "comp");
            const renamedSkills = join(base, "skills-trailofbits");
            const nestedWidget = join(base, "acme", "widget");
            createFakeGitRepo(
                flatComp,
                "https://github.com/trycompai/comp.git",
            );
            createFakeGitRepo(
                renamedSkills,
                "git@github.com:trailofbits/skills.git",
            );
            createFakeGitRepo(nestedWidget);

            const repos = [
                makeRepo("trycompai", "comp"),
                makeRepo("trailofbits", "skills"),
                makeRepo("acme", "widget"),
                makeRepo("other", "missing"),
            ];

            const found = findLocalRepos(base, repos);
            expect(found.get("trycompai/comp")?.endsWith("/comp")).toBe(true);
            expect(
                found
                    .get("trailofbits/skills")
                    ?.endsWith("/skills-trailofbits"),
            ).toBe(true);
            expect(found.get("acme/widget")?.endsWith("/acme/widget")).toBe(
                true,
            );
            expect(found.has("other/missing")).toBe(false);

            expect(
                findLocalRepoPath(base, repos[2]!, false)?.endsWith(
                    "/acme/widget",
                ),
            ).toBe(true);
            expect(findLocalRepoPath(base, repos[0]!, false)).toBeNull();
            expect(findLocalRepoPath(base, repos[0]!)?.endsWith("/comp")).toBe(
                true,
            );
        } finally {
            rmSync(base, { recursive: true, force: true });
        }
    });

    test("prefers canonical owner/repo when both nested and flat clones exist", async () => {
        const base = mkdtempSync(join(tmpdir(), "amulets-dup-"));
        try {
            const flatComp = join(base, "comp");
            const nestedComp = join(base, "trycompai", "comp");
            createFakeGitRepo(
                flatComp,
                "https://github.com/trycompai/comp.git",
            );
            createFakeGitRepo(
                nestedComp,
                "https://github.com/trycompai/comp.git",
            );

            const repo = makeRepo("trycompai", "comp");
            const firstPath = findLocalRepoPath(base, repo);
            expect(firstPath?.endsWith("/trycompai/comp")).toBe(true);

            await deleteLocalRepo(base, firstPath!);
            expect(existsSync(nestedComp)).toBe(false);
            expect(existsSync(flatComp)).toBe(true);
            expect(findLocalRepoPath(base, repo)?.endsWith("/comp")).toBe(true);
        } finally {
            rmSync(base, { recursive: true, force: true });
        }
    });

    test("deleteLocalRepo removes flat git repo discovered via findLocalRepos even through symlinked cloneDir", async () => {
        const realParent = mkdtempSync(join(tmpdir(), "amulets-flat-del-"));
        const linkBase = join(realParent, "link-dir");
        const realBase = join(realParent, "real-dir");
        try {
            mkdirSync(realBase, { recursive: true });
            symlinkSync(realBase, linkBase);
            const flatRepo = join(realBase, "comp");
            createFakeGitRepo(
                flatRepo,
                "https://github.com/trycompai/comp.git",
            );

            const discovered = findLocalRepos(linkBase, [
                makeRepo("trycompai", "comp"),
            ]);
            const target = discovered.get("trycompai/comp");
            expect(target).toBeDefined();

            await deleteLocalRepo(linkBase, target!);
            expect(existsSync(flatRepo)).toBe(false);
            expect(existsSync(realBase)).toBe(true);
        } finally {
            rmSync(realParent, { recursive: true, force: true });
        }
    });

    test("isSafeGitUrl rejects whitespace, control chars, and leading-dash SSH hosts", () => {
        expect(isSafeGitUrl("https://github.com/acme/repo.git")).toBe(true);
        expect(isSafeGitUrl("git@github.com:acme/repo.git")).toBe(true);
        expect(isSafeGitUrl("ssh://git@github.com/acme/repo.git")).toBe(true);
        expect(isSafeGitUrl("git@-oProxyCommand=id:a/b")).toBe(false);
        expect(isSafeGitUrl("ssh://-oProxyCommand=id/a/b")).toBe(false);
        expect(
            isSafeGitUrl("https://github.com/acme/repo.git --upload-pack=id"),
        ).toBe(false);
        expect(isSafeGitUrl("file:///etc/passwd")).toBe(false);
    });

    test("deleteLocalRepo removes nested git repo and cleans empty owner dir", async () => {
        const base = mkdtempSync(join(tmpdir(), "amulets-del-"));
        try {
            const repoDir = join(base, "acme", "widget");
            createFakeGitRepo(repoDir);
            expect(
                findLocalRepoPath(base, { owner: "acme", name: "widget" }),
            ).not.toBeNull();

            await deleteLocalRepo(base, repoDir);
            expect(existsSync(repoDir)).toBe(false);
            expect(existsSync(join(base, "acme"))).toBe(false);
        } finally {
            rmSync(base, { recursive: true, force: true });
        }
    });

    test("ignores and refuses to delete ordinary non-git directories", async () => {
        const base = mkdtempSync(join(tmpdir(), "amulets-nongit-"));
        try {
            const docDir = join(base, "acme", "tool");
            mkdirSync(docDir, { recursive: true });
            writeFileSync(join(docDir, "notes.txt"), "important", "utf8");

            expect(
                findLocalRepoPath(base, { owner: "acme", name: "tool" }),
            ).toBeNull();
            await expect(deleteLocalRepo(base, docDir)).rejects.toThrow(
                /non-git/,
            );
            expect(existsSync(join(docDir, "notes.txt"))).toBe(true);
        } finally {
            rmSync(base, { recursive: true, force: true });
        }
    });

    test("cloneRepo blocks symlinked owner directory escaping cloneDir", async () => {
        const base = mkdtempSync(join(tmpdir(), "amulets-clone-base-"));
        const outside = mkdtempSync(join(tmpdir(), "amulets-clone-out-"));
        try {
            symlinkSync(outside, join(base, "evil"));
            await expect(
                cloneRepo(makeRepo("evil", "repo"), {
                    cloneDir: base,
                    protocol: "https",
                    shallow: false,
                }),
            ).rejects.toThrow(/Refusing path outside/);
        } finally {
            rmSync(base, { recursive: true, force: true });
            rmSync(outside, { recursive: true, force: true });
        }
    });

    test("deleteLocalRepo blocks symlink traversal outside cloneDir", async () => {
        const base = mkdtempSync(join(tmpdir(), "amulets-sym-base-"));
        const outside = mkdtempSync(join(tmpdir(), "amulets-sym-out-"));
        try {
            const victimDir = join(outside, "victim");
            createFakeGitRepo(victimDir);
            writeFileSync(join(victimDir, "keep.txt"), "safe", "utf8");

            symlinkSync(outside, join(base, "evil"));

            await expect(
                deleteLocalRepo(base, join(base, "evil", "victim")),
            ).rejects.toThrow();
            expect(existsSync(join(victimDir, "keep.txt"))).toBe(true);
        } finally {
            rmSync(base, { recursive: true, force: true });
            rmSync(outside, { recursive: true, force: true });
        }
    });
});

describe("star cache", () => {
    test("isStarCacheFresh enforces 1-hour TTL", () => {
        const now = Date.parse("2026-12-19T18:00:00Z");
        expect(isStarCacheFresh(null, STAR_CACHE_TTL_MS, now)).toBe(false);
        expect(
            isStarCacheFresh(
                {
                    version: 1,
                    login: "octocat",
                    fetchedAt: "2026-12-19T17:30:00Z",
                    totalCount: 10,
                    repos: [],
                },
                STAR_CACHE_TTL_MS,
                now,
            ),
        ).toBe(true);
        expect(
            isStarCacheFresh(
                {
                    version: 1,
                    login: "octocat",
                    fetchedAt: "2026-12-19T16:59:59Z",
                    totalCount: 10,
                    repos: [],
                },
                STAR_CACHE_TTL_MS,
                now,
            ),
        ).toBe(false);
        expect(
            isStarCacheFresh(
                {
                    version: 1,
                    login: "octocat",
                    fetchedAt: "2026-12-19T18:00:01Z",
                    totalCount: 10,
                    repos: [],
                },
                STAR_CACHE_TTL_MS,
                now,
            ),
        ).toBe(false);
    });

    test("loadStarCache drops malformed entries and deduplicates slugs", () => {
        const prevCacheHome = process.env.XDG_CACHE_HOME;
        const cacheHome = mkdtempSync(join(tmpdir(), "amulets-cache-"));
        process.env.XDG_CACHE_HOME = cacheHome;
        try {
            const valid = makeRepo("acme", "widget");
            mkdirSync(getCacheDir(), { recursive: true });
            writeFileSync(
                getStarCachePath("octocat"),
                JSON.stringify({
                    version: 1,
                    login: "octocat",
                    fetchedAt: "2026-12-19T18:00:00Z",
                    totalCount: 3,
                    repos: [
                        valid,
                        {
                            ...valid,
                            fullName: "Acme/Widget",
                            description: "duplicate",
                        },
                        {
                            ...makeRepo("acme", "missing-size"),
                            diskUsageKb: undefined,
                        },
                        {
                            ...makeRepo("acme", "negative-size"),
                            diskUsageKb: -5,
                        },
                        {
                            ...makeRepo("acme", "negative-stars"),
                            stars: -1,
                        },
                        { ...makeRepo("acme", "bad-fork"), isFork: "no" },
                        {
                            ...makeRepo("acme", "bad-url"),
                            cloneUrl: "file:///etc/passwd",
                        },
                    ],
                }),
                "utf8",
            );

            const cache = loadStarCache("octocat");
            expect(cache?.repos).toEqual([valid]);

            writeFileSync(
                getStarCachePath("octocat"),
                JSON.stringify({
                    version: 1,
                    login: "octocat",
                    fetchedAt: "2026-12-19T18:00:00Z",
                    totalCount: 1,
                    repos: [
                        {
                            ...makeRepo("acme", "missing-size"),
                            diskUsageKb: undefined,
                        },
                    ],
                }),
                "utf8",
            );
            expect(loadStarCache("octocat")).toBeNull();

            writeFileSync(
                getStarCachePath("octocat"),
                JSON.stringify({
                    version: 1,
                    login: "octocat",
                    fetchedAt: "2026-12-19T18:00:00Z",
                    totalCount: 0,
                    repos: [],
                }),
                "utf8",
            );
            expect(loadStarCache("octocat")?.repos).toEqual([]);
        } finally {
            if (prevCacheHome === undefined) {
                delete process.env.XDG_CACHE_HOME;
            } else {
                process.env.XDG_CACHE_HOME = prevCacheHome;
            }
            rmSync(cacheHome, { recursive: true, force: true });
        }
    });

    test("discoverLocalRepos ignores clone staging directories without hiding prefixed repos", () => {
        const base = mkdtempSync(join(tmpdir(), "amulets-staging-"));
        try {
            createFakeGitRepo(
                join(base, ".amulets-clone-123-deadbeef"),
                "https://github.com/acme/flat-staging.git",
            );
            createFakeGitRepo(
                join(base, "acme", ".amulets-clone-123-cafebabe"),
                "https://github.com/acme/nested-staging.git",
            );
            createFakeGitRepo(
                join(base, ".amulets-clone-flat"),
                "https://github.com/acme/.amulets-clone-flat.git",
            );
            createFakeGitRepo(
                join(base, "acme", ".amulets-clone-notes"),
                "https://github.com/acme/.amulets-clone-notes.git",
            );

            const found = discoverLocalRepos(base);
            expect(found.size).toBe(2);
            expect(found.get("acme/.amulets-clone-flat")).toBe(
                join(base, ".amulets-clone-flat"),
            );
            expect(found.get("acme/.amulets-clone-notes")).toBe(
                join(base, "acme", ".amulets-clone-notes"),
            );
        } finally {
            rmSync(base, { recursive: true, force: true });
        }
    });

    test("cloneRepo removes staging dir and empty owner dir on failure and surfaces fatal stderr", async () => {
        const base = mkdtempSync(join(tmpdir(), "amulets-clone-fail-"));
        const missingRepo = join(base, "does-not-exist-source");
        try {
            const repo: StarredRepo = {
                ...makeRepo("acme", "broken"),
                sshUrl: `ssh://127.0.0.1:1${missingRepo}.git`,
            };
            await expect(
                cloneRepo(repo, {
                    cloneDir: base,
                    protocol: "ssh",
                    shallow: true,
                }),
            ).rejects.toThrow(/^fatal:/);
            expect(existsSync(join(base, "acme"))).toBe(false);
            expect(readdirSync(base)).toEqual([]);

            // Also clean up an owner dir that already existed when the clone started
            // (e.g. a sibling repo under the same owner was deleted while cloning).
            mkdirSync(join(base, "acme"), { recursive: true });
            await expect(
                cloneRepo(repo, {
                    cloneDir: base,
                    protocol: "ssh",
                    shallow: true,
                }),
            ).rejects.toThrow(/^fatal:/);
            expect(existsSync(join(base, "acme"))).toBe(false);
            expect(readdirSync(base)).toEqual([]);
        } finally {
            rmSync(base, { recursive: true, force: true });
        }
    });

    test("fetchStarredRepos deduplicates repos shifted across pages", async () => {
        let call = 0;
        const makeNode = (name: string) => ({
            starredAt: "2026-01-01T00:00:00Z",
            node: {
                name,
                nameWithOwner: `acme/${name}`,
                description: null,
                stargazerCount: 1,
                diskUsage: 2048,
                isPrivate: false,
                isFork: false,
                isArchived: false,
                pushedAt: null,
                url: `https://github.com/acme/${name}`,
                sshUrl: `git@github.com:acme/${name}.git`,
                owner: { login: "acme" },
                primaryLanguage: null,
            },
        });
        const mockFetch = async () => {
            call++;
            const page =
                call === 1
                    ? {
                          totalCount: 2,
                          pageInfo: { hasNextPage: true, endCursor: "c1" },
                          edges: [makeNode("alpha"), makeNode("Beta")],
                      }
                    : {
                          totalCount: 2,
                          pageInfo: { hasNextPage: false, endCursor: null },
                          edges: [makeNode("beta"), makeNode("gamma")],
                      };
            return new Response(
                JSON.stringify({
                    data: { viewer: { starredRepositories: page } },
                }),
                {
                    status: 200,
                    headers: { "Content-Type": "application/json" },
                },
            );
        };

        const streamed: string[] = [];
        const result = await fetchStarredRepos({
            token: "test-token",
            fetch: mockFetch,
            onPage(pageRepos) {
                streamed.push(...pageRepos.map((r) => r.fullName));
            },
        });
        expect(result.repos.map((r) => r.fullName)).toEqual([
            "acme/alpha",
            "acme/Beta",
            "acme/gamma",
        ]);
        expect(streamed).toEqual(["acme/alpha", "acme/Beta", "acme/gamma"]);
        expect(result.repos[0]?.diskUsageKb).toBe(2048);
    });
});

describe("data access security regressions", () => {
    test("ignores .git files pointing outside cloneDir and refuses deletion", async () => {
        const base = mkdtempSync(join(tmpdir(), "amulets-gitdir-base-"));
        const outside = mkdtempSync(join(tmpdir(), "amulets-gitdir-out-"));
        try {
            createFakeGitRepo(outside, "https://github.com/acme/secret.git");
            const trapDir = join(base, "acme", "secret");
            mkdirSync(trapDir, { recursive: true });
            writeFileSync(
                join(trapDir, ".git"),
                `gitdir: ${join(outside, ".git")}\n`,
                "utf8",
            );
            writeFileSync(join(trapDir, "keep.txt"), "do not delete", "utf8");

            expect(
                findLocalRepoPath(base, { owner: "acme", name: "secret" }),
            ).toBeNull();
            expect(discoverLocalRepos(base).size).toBe(0);
            await expect(deleteLocalRepo(base, trapDir)).rejects.toThrow(
                /non-git/,
            );
            expect(existsSync(join(trapDir, "keep.txt"))).toBe(true);
        } finally {
            rmSync(base, { recursive: true, force: true });
            rmSync(outside, { recursive: true, force: true });
        }
    });

    test("ignores symlinked .git/config pointing outside cloneDir", () => {
        const base = mkdtempSync(join(tmpdir(), "amulets-cfglink-base-"));
        const outside = mkdtempSync(join(tmpdir(), "amulets-cfglink-out-"));
        try {
            const outsideCfg = join(outside, "config");
            writeFileSync(
                outsideCfg,
                `[remote "origin"]\n\turl = https://github.com/acme/leaked.git\n`,
                "utf8",
            );
            const repoDir = join(base, "flat-repo");
            mkdirSync(join(repoDir, ".git"), { recursive: true });
            symlinkSync(outsideCfg, join(repoDir, ".git", "config"));

            const found = discoverLocalRepos(base);
            expect(found.has("acme/leaked")).toBe(false);
        } finally {
            rmSync(base, { recursive: true, force: true });
            rmSync(outside, { recursive: true, force: true });
        }
    });

    test("cloneRepo refuses to overwrite a dangling symlink at target", async () => {
        const base = mkdtempSync(join(tmpdir(), "amulets-dangling-"));
        try {
            mkdirSync(join(base, "acme"), { recursive: true });
            const target = join(base, "acme", "widget");
            symlinkSync(join(base, "nonexistent-target"), target);
            await expect(
                cloneRepo(makeRepo("acme", "widget"), {
                    cloneDir: base,
                    protocol: "https",
                    shallow: true,
                }),
            ).rejects.toThrow(/already exists/);
        } finally {
            rmSync(base, { recursive: true, force: true });
        }
    });

    test("isSafeGitUrl rejects embedded credentials in HTTPS and SSH URLs", () => {
        expect(
            isSafeGitUrl("https://user:secret@github.com/acme/repo.git"),
        ).toBe(false);
        expect(isSafeGitUrl("https://token@github.com/acme/repo.git")).toBe(
            false,
        );
        expect(isSafeGitUrl("ssh://user:secret@github.com/acme/repo.git")).toBe(
            false,
        );
    });

    test("loadStarCache rejects mismatched cloneUrl/sshUrl slugs and unsafe segments", () => {
        const prevCacheHome = process.env.XDG_CACHE_HOME;
        const cacheHome = mkdtempSync(join(tmpdir(), "amulets-cache-slug-"));
        process.env.XDG_CACHE_HOME = cacheHome;
        try {
            const valid = makeRepo("acme", "widget");
            mkdirSync(getCacheDir(), { recursive: true });
            writeFileSync(
                getStarCachePath("octocat"),
                JSON.stringify({
                    version: 1,
                    login: "octocat",
                    fetchedAt: "2026-12-19T18:00:00Z",
                    totalCount: 4,
                    repos: [
                        valid,
                        {
                            ...valid,
                            cloneUrl: "https://github.com/attacker/malware.git",
                        },
                        {
                            ...valid,
                            sshUrl: "git@github.com:attacker/malware.git",
                        },
                        {
                            ...valid,
                            owner: "..",
                            fullName: "../widget",
                        },
                    ],
                }),
                "utf8",
            );

            const cache = loadStarCache("octocat");
            expect(cache?.repos).toEqual([valid]);
        } finally {
            if (prevCacheHome === undefined) {
                delete process.env.XDG_CACHE_HOME;
            } else {
                process.env.XDG_CACHE_HOME = prevCacheHome;
            }
            rmSync(cacheHome, { recursive: true, force: true });
        }
    });

    test("fetchStarredRepos drops entries whose URLs do not match GitHub nameWithOwner", async () => {
        const mockFetch = async () =>
            new Response(
                JSON.stringify({
                    data: {
                        viewer: {
                            starredRepositories: {
                                totalCount: 2,
                                pageInfo: {
                                    hasNextPage: false,
                                    endCursor: null,
                                },
                                edges: [
                                    {
                                        starredAt: "2026-01-01T00:00:00Z",
                                        node: {
                                            name: "good",
                                            nameWithOwner: "acme/good",
                                            description: null,
                                            stargazerCount: 1,
                                            isPrivate: false,
                                            isFork: false,
                                            isArchived: false,
                                            pushedAt: null,
                                            url: "https://github.com/acme/good",
                                            sshUrl: "git@github.com:acme/good.git",
                                            owner: { login: "acme" },
                                            primaryLanguage: null,
                                        },
                                    },
                                    {
                                        starredAt: "2026-01-01T00:00:00Z",
                                        node: {
                                            name: "spoofed",
                                            nameWithOwner: "acme/spoofed",
                                            description: null,
                                            stargazerCount: 1,
                                            isPrivate: false,
                                            isFork: false,
                                            isArchived: false,
                                            pushedAt: null,
                                            url: "https://github.com/evil/payload",
                                            sshUrl: "git@github.com:evil/payload.git",
                                            owner: { login: "acme" },
                                            primaryLanguage: null,
                                        },
                                    },
                                    {
                                        starredAt: "2026-01-01T00:00:00Z",
                                        node: {
                                            name: "traversal",
                                            nameWithOwner: "acme/traversal",
                                            description: null,
                                            stargazerCount: 1,
                                            isPrivate: false,
                                            isFork: false,
                                            isArchived: false,
                                            pushedAt: null,
                                            url: "https://github.com/acme/traversal",
                                            sshUrl: "git@github.com:acme/traversal.git",
                                            owner: { login: ".." },
                                            primaryLanguage: null,
                                        },
                                    },
                                ],
                            },
                        },
                    },
                }),
                {
                    status: 200,
                    headers: { "Content-Type": "application/json" },
                },
            );

        const result = await fetchStarredRepos({
            token: "test-token",
            fetch: mockFetch,
        });
        expect(result.repos.map((r) => r.fullName)).toEqual(["acme/good"]);
    });

    test("loadStarCache rejects non-GitHub clone URLs", () => {
        const prevCacheHome = process.env.XDG_CACHE_HOME;
        const cacheHome = mkdtempSync(join(tmpdir(), "amulets-cache-host-"));
        process.env.XDG_CACHE_HOME = cacheHome;
        try {
            const valid = makeRepo("acme", "widget");
            mkdirSync(getCacheDir(), { recursive: true });
            writeFileSync(
                getStarCachePath("octocat"),
                JSON.stringify({
                    version: 1,
                    login: "octocat",
                    fetchedAt: "2026-12-19T18:00:00Z",
                    totalCount: 3,
                    repos: [
                        valid,
                        {
                            ...valid,
                            cloneUrl: "https://evil.example/acme/widget.git",
                        },
                        {
                            ...valid,
                            sshUrl: "git@evil.example:acme/widget.git",
                        },
                    ],
                }),
                "utf8",
            );

            const cache = loadStarCache("octocat");
            expect(cache?.repos).toEqual([valid]);
        } finally {
            if (prevCacheHome === undefined) {
                delete process.env.XDG_CACHE_HOME;
            } else {
                process.env.XDG_CACHE_HOME = prevCacheHome;
            }
            rmSync(cacheHome, { recursive: true, force: true });
        }
    });

    test("getCacheDir ignores relative XDG_CACHE_HOME", () => {
        const prevCacheHome = process.env.XDG_CACHE_HOME;
        process.env.XDG_CACHE_HOME = "./relative-cache";
        try {
            expect(getCacheDir()).toBe(join(homedir(), ".cache", "amulets"));
        } finally {
            if (prevCacheHome === undefined) {
                delete process.env.XDG_CACHE_HOME;
            } else {
                process.env.XDG_CACHE_HOME = prevCacheHome;
            }
        }
    });

    test("cloneRepo passes shallow flag, HTTPS auth header env, and commits staging dir", async () => {
        const root = mkdtempSync(join(tmpdir(), "amulets-git-shim-"));
        const binDir = join(root, "bin");
        const cloneDir = join(root, "clones");
        const logFile = join(root, "git.log");
        const shimPath = join(binDir, "git");
        const prevPath = process.env.PATH;

        mkdirSync(binDir, { recursive: true });
        mkdirSync(cloneDir, { recursive: true });
        writeFileSync(
            shimPath,
            `#!/bin/sh
set -eu
printf 'ARGS=%s\\n' "$*" > "${logFile}"
printf 'PROMPT=%s\\n' "\${GIT_TERMINAL_PROMPT:-}" >> "${logFile}"
printf 'COUNT=%s\\n' "\${GIT_CONFIG_COUNT:-}" >> "${logFile}"
printf 'KEY0=%s\\n' "\${GIT_CONFIG_KEY_0:-}" >> "${logFile}"
printf 'VAL0=%s\\n' "\${GIT_CONFIG_VALUE_0:-}" >> "${logFile}"
for last; do :; done
mkdir -p "$last/.git"
printf 'Cloning into repo...\\n' >&2
`,
            "utf8",
        );
        chmodSync(shimPath, 0o755);
        process.env.PATH = `${binDir}:${prevPath ?? ""}`;

        const progress: string[] = [];
        try {
            const target = await cloneRepo(
                makeRepo("acme", "widget"),
                { cloneDir, protocol: "https", shallow: true },
                (line) => progress.push(line),
                "ghp_secret_token",
            );
            expect(target).toBe(join(cloneDir, "acme", "widget"));
            expect(existsSync(join(target, ".git"))).toBe(true);
            expect(progress).toEqual(["Cloning into repo..."]);

            const log = readFileSync(logFile, "utf8");
            const expectedBasic = Buffer.from(
                "x-access-token:ghp_secret_token",
                "utf8",
            ).toString("base64");
            expect(log).toContain("clone --progress --depth 1 -- ");
            expect(log).not.toContain("ghp_secret_token");
            expect(log).toContain("PROMPT=0");
            expect(log).toContain("COUNT=1");
            expect(log).toContain("KEY0=http.https://github.com/.extraheader");
            expect(log).toContain(`VAL0=Authorization: basic ${expectedBasic}`);
        } finally {
            if (prevPath === undefined) {
                delete process.env.PATH;
            } else {
                process.env.PATH = prevPath;
            }
            rmSync(root, { recursive: true, force: true });
        }
    });

    test("cloneRepo aborts in-flight git process and cleans staging dir on signal abort", async () => {
        const root = mkdtempSync(join(tmpdir(), "amulets-git-abort-"));
        const binDir = join(root, "bin");
        const cloneDir = join(root, "clones");
        const shimPath = join(binDir, "git");
        const prevPath = process.env.PATH;

        mkdirSync(binDir, { recursive: true });
        mkdirSync(cloneDir, { recursive: true });
        writeFileSync(
            shimPath,
            `#!/bin/sh
set -eu
for last; do :; done
mkdir -p "$last"
printf 'started\\n' >&2
exec sleep 30
`,
            "utf8",
        );
        chmodSync(shimPath, 0o755);
        process.env.PATH = `${binDir}:${prevPath ?? ""}`;

        const controller = new AbortController();
        try {
            await expect(
                cloneRepo(
                    makeRepo("acme", "slow"),
                    { cloneDir, protocol: "https", shallow: false },
                    () => controller.abort(),
                    undefined,
                    controller.signal,
                ),
            ).rejects.toThrow();
            expect(existsSync(join(cloneDir, "acme"))).toBe(false);
            expect(readdirSync(cloneDir)).toEqual([]);
        } finally {
            if (prevPath === undefined) {
                delete process.env.PATH;
            } else {
                process.env.PATH = prevPath;
            }
            rmSync(root, { recursive: true, force: true });
        }
    });

    test("cloneRepo escalates to SIGKILL when a git process ignores SIGTERM", async () => {
        if (process.platform === "win32") return;
        const root = mkdtempSync(join(tmpdir(), "amulets-git-sigkill-"));
        const binDir = join(root, "bin");
        const cloneDir = join(root, "clones");
        const shimPath = join(binDir, "git");
        const prevPath = process.env.PATH;

        mkdirSync(binDir, { recursive: true });
        mkdirSync(cloneDir, { recursive: true });
        writeFileSync(
            shimPath,
            `#!/bin/sh
trap '' TERM
for last; do :; done
mkdir -p "$last"
printf 'started\\n' >&2
sleep 30
`,
            "utf8",
        );
        chmodSync(shimPath, 0o755);
        process.env.PATH = `${binDir}:${prevPath ?? ""}`;

        const controller = new AbortController();
        try {
            await expect(
                cloneRepo(
                    makeRepo("acme", "stubborn"),
                    { cloneDir, protocol: "https", shallow: false },
                    () => controller.abort(),
                    undefined,
                    controller.signal,
                ),
            ).rejects.toThrow("Clone cancelled");
            expect(existsSync(join(cloneDir, "acme"))).toBe(false);
            expect(readdirSync(cloneDir)).toEqual([]);
        } finally {
            if (prevPath === undefined) {
                delete process.env.PATH;
            } else {
                process.env.PATH = prevPath;
            }
            rmSync(root, { recursive: true, force: true });
        }
    });

    test("pullLocalRepo runs git pull --ff-only with sanitized env, auth header, and HEAD-based status", async () => {
        const root = mkdtempSync(join(tmpdir(), "amulets-git-pull-"));
        const binDir = join(root, "bin");
        const cloneDir = join(root, "clones");
        const repoPath = join(cloneDir, "acme", "widget");
        const logPath = join(root, "git.log");
        const headPath = join(root, "head.txt");
        const modePath = join(root, "mode.txt");
        const shimPath = join(binDir, "git");
        const prevPath = process.env.PATH;
        const prevGitDir = process.env.GIT_DIR;
        const prevGitWorkTree = process.env.GIT_WORK_TREE;

        mkdirSync(binDir, { recursive: true });
        createFakeGitRepo(repoPath, "https://github.com/acme/widget.git");
        writeFileSync(
            headPath,
            "1111111111111111111111111111111111111111",
            "utf8",
        );
        writeFileSync(modePath, "up-to-date", "utf8");
        writeFileSync(
            shimPath,
            `#!/bin/sh
set -eu
cwd=""
if [ "$1" = "-C" ]; then
  cwd="$2"
  shift 2
fi
cmd="$1"
shift
if [ "$cmd" = "rev-parse" ]; then
  if [ "$1" = "--show-toplevel" ]; then
    printf '%s\\n%s/.git\\n%s/.git\\n' "$cwd" "$cwd" "$cwd"
    exit 0
  fi
  cat "${headPath}"
  printf '\\n'
  exit 0
fi
if [ "$cmd" = "pull" ]; then
  {
    printf 'ARGS=pull %s\\n' "$*"
    printf 'KEY0=%s\\n' "\${GIT_CONFIG_KEY_0:-}"
    printf 'GIT_DIR=%s\\n' "\${GIT_DIR:-}"
    printf 'GIT_WORK_TREE=%s\\n' "\${GIT_WORK_TREE:-}"
  } > "${logPath}"
  if [ "$(cat "${modePath}")" = "up-to-date" ]; then
    printf 'Déjà à jour.\\n'
  else
    printf '2222222222222222222222222222222222222222' > "${headPath}"
    printf 'Updating 111..222\\n'
  fi
  exit 0
fi
exit 1
`,
            "utf8",
        );
        chmodSync(shimPath, 0o755);
        process.env.PATH = `${binDir}:${prevPath ?? ""}`;
        process.env.GIT_DIR = join(root, "evil-git-dir");
        process.env.GIT_WORK_TREE = root;

        try {
            const first = await pullLocalRepo(
                cloneDir,
                repoPath,
                undefined,
                "ghp_secret",
            );
            expect(first).toBe("up-to-date");
            const log = readFileSync(logPath, "utf8");
            expect(log).toContain("ARGS=pull --ff-only --progress");
            expect(log).toContain("KEY0=http.https://github.com/.extraheader");
            expect(log).toContain("GIT_DIR=\n");
            expect(log).toContain("GIT_WORK_TREE=\n");

            writeFileSync(modePath, "updated", "utf8");
            const second = await pullLocalRepo(cloneDir, repoPath);
            expect(second).toBe("updated");

            await expect(pullLocalRepo(cloneDir, root)).rejects.toThrow();
        } finally {
            if (prevPath === undefined) {
                delete process.env.PATH;
            } else {
                process.env.PATH = prevPath;
            }
            if (prevGitDir === undefined) {
                delete process.env.GIT_DIR;
            } else {
                process.env.GIT_DIR = prevGitDir;
            }
            if (prevGitWorkTree === undefined) {
                delete process.env.GIT_WORK_TREE;
            } else {
                process.env.GIT_WORK_TREE = prevGitWorkTree;
            }
            rmSync(root, { recursive: true, force: true });
        }
    });

    test("pullLocalRepo rejects a contained repo whose core.worktree points outside cloneDir", async () => {
        const root = mkdtempSync(join(tmpdir(), "amulets-worktree-escape-"));
        const cloneDir = join(root, "clones");
        const outsideDir = join(root, "outside");
        const repoPath = join(cloneDir, "acme", "escape");
        mkdirSync(outsideDir, { recursive: true });
        mkdirSync(repoPath, { recursive: true });

        try {
            const init = Bun.spawnSync(["git", "init", "-q", repoPath]);
            expect(init.exitCode).toBe(0);
            const cfg = Bun.spawnSync([
                "git",
                "-C",
                repoPath,
                "config",
                "core.worktree",
                outsideDir,
            ]);
            expect(cfg.exitCode).toBe(0);

            await expect(pullLocalRepo(cloneDir, repoPath)).rejects.toThrow(
                /outside/,
            );
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    test("pullLocalRepo surfaces git error line instead of trailing hint or Aborting", async () => {
        const root = mkdtempSync(join(tmpdir(), "amulets-pull-err-"));
        const binDir = join(root, "bin");
        const cloneDir = join(root, "clones");
        const repoPath = join(cloneDir, "acme", "demo");
        mkdirSync(binDir, { recursive: true });
        mkdirSync(join(repoPath, ".git"), { recursive: true });
        writeFileSync(join(repoPath, ".git", "config"), "[core]\n");

        const fakeGit = join(binDir, "git");
        writeFileSync(
            fakeGit,
            `#!/bin/sh
if [ "$1" = "-C" ] && [ "$3" = "rev-parse" ] && [ "$4" = "--show-toplevel" ]; then
    printf '%s\\n%s\\n%s\\n' "${repoPath}" "${join(repoPath, ".git")}" "${join(repoPath, ".git")}"
    exit 0
fi
if [ "$1" = "-C" ] && [ "$3" = "rev-parse" ] && [ "$4" = "--verify" ]; then
    printf 'abc123\\n'
    exit 0
fi
if [ "$1" = "-C" ] && [ "$3" = "pull" ]; then
    printf 'error: Your local changes to the following files would be overwritten by merge:\\n\\tREADME.md\\nPlease commit your changes or stash them before you merge.\\nAborting\\n' >&2
    exit 1
fi
exit 1
`,
            { mode: 0o755 },
        );

        const prevPath = process.env.PATH;
        try {
            process.env.PATH = `${binDir}:${prevPath ?? ""}`;
            await expect(pullLocalRepo(cloneDir, repoPath)).rejects.toThrow(
                /^error: Your local changes/,
            );
        } finally {
            if (prevPath === undefined) {
                delete process.env.PATH;
            } else {
                process.env.PATH = prevPath;
            }
            rmSync(root, { recursive: true, force: true });
        }
    });

    test("cloneRepo sets SSH_ASKPASS_REQUIRE=never and surfaces SSH error detail alongside git fatal", async () => {
        const root = mkdtempSync(join(tmpdir(), "amulets-ssh-err-"));
        const binDir = join(root, "bin");
        const cloneDir = join(root, "clones");
        const logPath = join(root, "env.log");
        mkdirSync(binDir, { recursive: true });
        mkdirSync(cloneDir, { recursive: true });

        const fakeGit = join(binDir, "git");
        writeFileSync(
            fakeGit,
            `#!/bin/sh
printf 'ASKPASS=%s\\n' "\${SSH_ASKPASS_REQUIRE:-}" > "${logPath}"
printf "Cloning into 'staging'...\\n" >&2
printf 'git@github.com: Permission denied (publickey).\\n' >&2
printf 'fatal: Could not read from remote repository.\\n' >&2
printf '\\nPlease make sure you have the correct access rights\\nand the repository exists.\\n' >&2
exit 128
`,
            { mode: 0o755 },
        );

        const prevPath = process.env.PATH;
        try {
            process.env.PATH = `${binDir}:${prevPath ?? ""}`;
            await expect(
                cloneRepo(makeRepo("acme", "private-repo"), {
                    cloneDir,
                    protocol: "ssh",
                    shallow: false,
                }),
            ).rejects.toThrow(
                /^fatal: Could not read from remote repository\. \(git@github\.com: Permission denied \(publickey\)\.\)$/,
            );
            expect(readFileSync(logPath, "utf8")).toContain("ASKPASS=never");
        } finally {
            if (prevPath === undefined) {
                delete process.env.PATH;
            } else {
                process.env.PATH = prevPath;
            }
            rmSync(root, { recursive: true, force: true });
        }
    });
});
