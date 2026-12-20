import { describe, expect, test } from "bun:test";
import {
    mkdtempSync,
    mkdirSync,
    existsSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
    assertContainedPath,
    expandPath,
    formatShortPath,
    getCacheDir,
    getCachePath,
    getRepoTargetPath,
} from "../src/config.ts";
import {
    CACHE_TTL_MS,
    cloneRepo,
    deleteClonedRepo,
    isCacheFresh,
    isRepoCloned,
    loadStarCache,
} from "../src/github.ts";

describe("config & path safety", () => {
    test("expands ~ paths and formats short display paths", () => {
        expect(expandPath("~")).toBe(homedir());
        expect(expandPath("~/Downloads")).toBe(join(homedir(), "Downloads"));
        expect(formatShortPath(join(homedir(), "Downloads"))).toBe(
            "~/Downloads",
        );
    });

    test("computes nested owner/repo target path", () => {
        const base = "/tmp/amulets-test-base";
        expect(getRepoTargetPath(base, "oven-sh", "bun")).toBe(
            join(base, "oven-sh", "bun"),
        );
    });

    test("rejects traversal and unsafe segments", () => {
        const base = "/tmp/amulets-test-base";
        expect(() => getRepoTargetPath(base, "..", "etc")).toThrow();
        expect(() => getRepoTargetPath(base, "owner", "../escape")).toThrow();
        expect(() => getRepoTargetPath(base, "a/b", "c")).toThrow();
        expect(() => assertContainedPath(base, base)).toThrow();
        expect(() => assertContainedPath(base, "/tmp/other")).toThrow();
    });

    test("accepts dot-prefixed child names inside the base directory", () => {
        const base = "/tmp/amulets-test-base";
        expect(() =>
            assertContainedPath(base, join(base, "..cache", "repo")),
        ).not.toThrow();
        expect(getRepoTargetPath(base, "..owner", "repo")).toBe(
            join(base, "..owner", "repo"),
        );
    });

    test("expandPath rejects empty input instead of resolving to cwd", () => {
        expect(() => expandPath("   ")).toThrow();
    });

    test("deleteClonedRepo removes git repo and cleans empty owner dir", async () => {
        const base = mkdtempSync(join(tmpdir(), "amulets-del-"));
        try {
            const repoDir = join(base, "acme", "widget");
            mkdirSync(join(repoDir, ".git"), { recursive: true });
            expect(isRepoCloned(base, { owner: "acme", name: "widget" })).toBe(
                true,
            );

            await deleteClonedRepo(base, { owner: "acme", name: "widget" });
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

            expect(isRepoCloned(base, { owner: "acme", name: "tool" })).toBe(
                false,
            );
            await expect(
                deleteClonedRepo(base, { owner: "acme", name: "tool" }),
            ).rejects.toThrow(/non-git/);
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
                cloneRepo(
                    {
                        fullName: "evil/repo",
                        owner: "evil",
                        name: "repo",
                        description: "",
                        language: "",
                        stars: 0,
                        isPrivate: false,
                        isFork: false,
                        isArchived: false,
                        pushedAt: "",
                        starredAt: "",
                        cloneUrl: "https://github.com/evil/repo.git",
                        sshUrl: "git@github.com:evil/repo.git",
                    },
                    { cloneDir: base, protocol: "https", shallow: false },
                ),
            ).rejects.toThrow(/outside clone directory/);
        } finally {
            rmSync(base, { recursive: true, force: true });
            rmSync(outside, { recursive: true, force: true });
        }
    });

    test("deleteClonedRepo blocks symlink traversal outside cloneDir", async () => {
        const base = mkdtempSync(join(tmpdir(), "amulets-sym-base-"));
        const outside = mkdtempSync(join(tmpdir(), "amulets-sym-out-"));
        try {
            const victimDir = join(outside, "victim");
            mkdirSync(victimDir, { recursive: true });
            writeFileSync(join(victimDir, "keep.txt"), "safe", "utf8");

            // Symlink <base>/evil -> <outside>
            symlinkSync(outside, join(base, "evil"));

            await expect(
                deleteClonedRepo(base, { owner: "evil", name: "victim" }),
            ).rejects.toThrow();
            expect(existsSync(join(victimDir, "keep.txt"))).toBe(true);
        } finally {
            rmSync(base, { recursive: true, force: true });
            rmSync(outside, { recursive: true, force: true });
        }
    });

    test("isCacheFresh enforces 1-hour TTL", () => {
        const now = Date.parse("2026-12-19T18:00:00Z");
        expect(isCacheFresh(null, CACHE_TTL_MS, now)).toBe(false);
        expect(
            isCacheFresh(
                {
                    version: 1,
                    login: "octocat",
                    fetchedAt: "2026-12-19T17:30:00Z",
                    totalCount: 10,
                    repos: [],
                },
                CACHE_TTL_MS,
                now,
            ),
        ).toBe(true);
        expect(
            isCacheFresh(
                {
                    version: 1,
                    login: "octocat",
                    fetchedAt: "2026-12-19T16:59:59Z",
                    totalCount: 10,
                    repos: [],
                },
                CACHE_TTL_MS,
                now,
            ),
        ).toBe(false);
        expect(
            isCacheFresh(
                {
                    version: 1,
                    login: "octocat",
                    fetchedAt: "2026-12-19T18:00:01Z",
                    totalCount: 10,
                    repos: [],
                },
                CACHE_TTL_MS,
                now,
            ),
        ).toBe(false);
    });

    test("loadStarCache drops entries missing required fields", () => {
        const prevCacheHome = process.env.XDG_CACHE_HOME;
        const cacheHome = mkdtempSync(join(tmpdir(), "amulets-cache-"));
        process.env.XDG_CACHE_HOME = cacheHome;
        try {
            const valid = {
                fullName: "acme/widget",
                owner: "acme",
                name: "widget",
                description: "a widget",
                language: "TypeScript",
                stars: 10,
                isPrivate: false,
                isFork: false,
                isArchived: false,
                pushedAt: "2026-01-01T00:00:00Z",
                starredAt: "2026-01-01T00:00:00Z",
                cloneUrl: "https://github.com/acme/widget.git",
                sshUrl: "git@github.com:acme/widget.git",
            };
            mkdirSync(getCacheDir(), { recursive: true });
            writeFileSync(
                getCachePath("octocat"),
                JSON.stringify({
                    version: 1,
                    login: "octocat",
                    fetchedAt: "2026-12-19T18:00:00Z",
                    totalCount: 3,
                    repos: [
                        valid,
                        { ...valid, isFork: "no" },
                        { ...valid, cloneUrl: "file:///etc/passwd" },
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
});
