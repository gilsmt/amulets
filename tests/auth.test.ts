import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import {
    clearSessionCache,
    readEnvToken,
    readGhToken,
    resolveAuthSession,
} from "../src/auth.ts";
import { createCliDeps, runCli } from "../src/cli.ts";
import {
    fetchStarredRepos,
    GitHubApiError,
    isUnauthorizedError,
} from "../src/github.ts";

describe("readEnvToken", () => {
    test("falls back to GH_TOKEN when GITHUB_TOKEN is blank", () => {
        expect(
            readEnvToken({
                GITHUB_TOKEN: "   ",
                GH_TOKEN: "gh-fallback-token",
            }),
        ).toBe("gh-fallback-token");
    });

    test("prefers GITHUB_TOKEN when both are non-empty", () => {
        expect(
            readEnvToken({
                GITHUB_TOKEN: "primary-token",
                GH_TOKEN: "secondary-token",
            }),
        ).toBe("primary-token");
    });

    test("returns null when both are blank or unset", () => {
        expect(readEnvToken({ GITHUB_TOKEN: "", GH_TOKEN: "  " })).toBeNull();
        expect(readEnvToken({})).toBeNull();
    });
});

describe("resolveAuthSession", () => {
    const prevCacheHome = process.env.XDG_CACHE_HOME;
    let tempDir: string | null = null;

    afterEach(() => {
        if (prevCacheHome === undefined) {
            delete process.env.XDG_CACHE_HOME;
        } else {
            process.env.XDG_CACHE_HOME = prevCacheHome;
        }
        if (tempDir) {
            rmSync(tempDir, { recursive: true, force: true });
            tempDir = null;
        }
    });

    test("caches tokenHash -> login so subsequent and offline startups skip /user", async () => {
        tempDir = mkdtempSync(join(tmpdir(), "amulets-auth-test-"));
        process.env.XDG_CACHE_HOME = tempDir;

        let verifyCalls = 0;
        const first = await resolveAuthSession({
            readEnvToken: () => "ghp_secret_token_1",
            readKeychainToken: async () => null,
            readGhToken: async () => null,
            fetchViewerLogin: async () => {
                verifyCalls++;
                return "octocat";
            },
        });
        expect(first).toEqual({
            token: "ghp_secret_token_1",
            login: "octocat",
            source: "env",
        });
        expect(verifyCalls).toBe(1);

        // Offline second launch with same token succeeds without calling /user.
        const second = await resolveAuthSession({
            readEnvToken: () => "ghp_secret_token_1",
            readKeychainToken: async () => null,
            readGhToken: async () => null,
            fetchViewerLogin: async () => {
                throw new Error("offline");
            },
        });
        expect(second).toEqual({
            token: "ghp_secret_token_1",
            login: "octocat",
            source: "env",
        });

        // A different token re-verifies against GitHub.
        const third = await resolveAuthSession({
            readEnvToken: () => "ghp_different_token_2",
            readKeychainToken: async () => null,
            readGhToken: async () => null,
            fetchViewerLogin: async () => {
                verifyCalls++;
                return "hubot";
            },
        });
        expect(third).toEqual({
            token: "ghp_different_token_2",
            login: "hubot",
            source: "env",
        });
        expect(verifyCalls).toBe(2);

        // Clearing cached session forces re-verification.
        clearSessionCache();
        const fourth = await resolveAuthSession({
            readEnvToken: () => "ghp_different_token_2",
            readKeychainToken: async () => null,
            readGhToken: async () => null,
            fetchViewerLogin: async () => {
                verifyCalls++;
                return "hubot";
            },
        });
        expect(fourth?.login).toBe("hubot");
        expect(verifyCalls).toBe(3);
    });

    test("fetchStarredRepos 401 error matches session-invalidation check", async () => {
        let caught: unknown = null;
        try {
            await fetchStarredRepos({
                token: "ghp_revoked",
                fetch: async () =>
                    new Response("Bad credentials", {
                        status: 401,
                        statusText: "Unauthorized",
                    }),
            });
        } catch (err) {
            caught = err;
        }
        expect(caught).toBeInstanceOf(GitHubApiError);
        expect(isUnauthorizedError(caught)).toBe(true);
        expect(caught instanceof Error ? caught.message : "").toContain(
            "(401)",
        );

        expect(
            isUnauthorizedError(new GitHubApiError(403, "Forbidden (401)")),
        ).toBe(false);
        expect(isUnauthorizedError(new Error("GitHub API error (401)"))).toBe(
            true,
        );
        expect(isUnauthorizedError(new Error("Network timeout"))).toBe(false);
        expect(isUnauthorizedError("(401)")).toBe(false);
    });

    test("CLI refresh clears cached session.json on GitHubApiError 401", async () => {
        tempDir = mkdtempSync(join(tmpdir(), "amulets-auth-401-"));
        process.env.XDG_CACHE_HOME = tempDir;

        let verifyCalls = 0;
        const first = await resolveAuthSession({
            readEnvToken: () => "ghp_revoked_token",
            readKeychainToken: async () => null,
            readGhToken: async () => null,
            fetchViewerLogin: async () => {
                verifyCalls++;
                return "octocat";
            },
        });
        expect(first?.login).toBe("octocat");
        expect(verifyCalls).toBe(1);

        const deps = Object.assign(
            createCliDeps(async () => {}),
            {
                loadConfig: () => ({
                    cloneDir: tempDir!,
                    protocol: "https" as const,
                    shallow: false,
                }),
                resolveAuthSession: async () => first,
                loadStarCache: () => null,
                fetchStarredRepos: async () => {
                    throw new GitHubApiError(
                        401,
                        "GitHub API error (401): Unauthorized",
                    );
                },
                writeStdout: () => {},
                writeStderr: () => {},
            },
        );

        await expect(runCli(["--print", "--refresh"], deps)).rejects.toThrow(
            /401/,
        );

        // Because 401 cleared session.json, the next resolveAuthSession must re-verify.
        const second = await resolveAuthSession({
            readEnvToken: () => "ghp_revoked_token",
            readKeychainToken: async () => null,
            readGhToken: async () => null,
            fetchViewerLogin: async () => {
                verifyCalls++;
                return "octocat";
            },
        });
        expect(second?.login).toBe("octocat");
        expect(verifyCalls).toBe(2);
    });

    test("readGhToken returns null within timeout even when a descendant keeps stdout open", async () => {
        if (process.platform === "win32") return;
        const binDir = mkdtempSync(join(tmpdir(), "amulets-gh-timeout-"));
        const prevPath = process.env.PATH;
        try {
            const shim = join(binDir, "gh");
            writeFileSync(shim, "#!/bin/sh\nsleep 5 &\nwait\n", "utf8");
            chmodSync(shim, 0o755);
            process.env.PATH = `${binDir}:${prevPath ?? ""}`;

            const start = Date.now();
            const token = await readGhToken(100);
            expect(token).toBeNull();
            expect(Date.now() - start).toBeLessThan(2_000);
        } finally {
            if (prevPath === undefined) {
                delete process.env.PATH;
            } else {
                process.env.PATH = prevPath;
            }
            rmSync(binDir, { recursive: true, force: true });
        }
    });
});
