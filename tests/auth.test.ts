import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import {
    clearCachedSession,
    readEnvToken,
    readGhToken,
    resolveAuthSession,
} from "../src/auth.ts";
import { fetchAllStarredRepos } from "../src/github.ts";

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
        clearCachedSession();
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

    test("fetchAllStarredRepos 401 error matches session-invalidation check", async () => {
        let caughtMessage = "";
        try {
            await fetchAllStarredRepos({
                token: "ghp_revoked",
                fetch: async () =>
                    new Response("Bad credentials", {
                        status: 401,
                        statusText: "Unauthorized",
                    }),
            });
        } catch (err) {
            caughtMessage = err instanceof Error ? err.message : String(err);
        }
        expect(caughtMessage).toContain("(401)");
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
