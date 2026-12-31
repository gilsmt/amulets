import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { runCli, type CliDeps } from "../src/cli.ts";
import type { Config } from "../src/config.ts";
import type { HistoryEntry } from "../src/history.ts";
import type { StarredRepo } from "../src/github.ts";

function makeRepo(
    owner: string,
    name: string,
    overrides: Partial<StarredRepo> = {},
): StarredRepo {
    return {
        fullName: `${owner}/${name}`,
        owner,
        name,
        description: overrides.description ?? "",
        language: overrides.language ?? "TypeScript",
        stars: overrides.stars ?? 42,
        diskUsageKb: overrides.diskUsageKb ?? 1024,
        isPrivate: false,
        isFork: false,
        isArchived: false,
        pushedAt: overrides.pushedAt ?? "2026-01-01T00:00:00Z",
        starredAt: "2026-01-01T00:00:00Z",
        cloneUrl: `https://github.com/${owner}/${name}.git`,
        sshUrl: `git@github.com:${owner}/${name}.git`,
    };
}

function createMockCli(overrides: Partial<CliDeps> = {}) {
    let stdout = "";
    let stderr = "";
    let savedConfig: Config | null = null;
    let launchedTui = false;
    const history: HistoryEntry[] = [];
    const savedTokens: string[] = [];
    const repos: StarredRepo[] = [
        makeRepo("trycompai", "comp", {
            language: "TypeScript",
            description: "compliance toolkit",
            stars: 42,
            pushedAt: "2026-06-01T00:00:00Z",
        }),
        makeRepo("acme", "zig-cli", {
            language: "Zig",
            description: "fast command line tool",
            stars: 500,
            pushedAt: "2026-01-01T00:00:00Z",
        }),
    ];
    const local = new Map<string, string>([
        ["trycompai/comp", "/tmp/amulets-cli/comp"],
    ]);

    const deps: CliDeps = {
        loadConfig: () => ({
            cloneDir: "/tmp/amulets-cli",
            protocol: "https",
            shallow: false,
        }),
        saveConfig: (cfg) => {
            savedConfig = { ...cfg };
        },
        resolveAuthSession: async () => ({
            token: "test-token",
            login: "octocat",
            source: "env",
        }),
        loadStarCache: () => ({
            version: 1,
            login: "octocat",
            fetchedAt: new Date().toISOString(),
            totalCount: repos.length,
            repos,
        }),
        saveStarCache: () => {},
        fetchStarredRepos: async () => ({
            repos,
            totalCount: repos.length,
        }),
        findLocalRepoPath: (_dir, repo) =>
            local.get(`${repo.owner}/${repo.name}`.toLowerCase()) ?? null,
        findLocalRepos: (_dir, list) => {
            const out = new Map<string, string>();
            for (const r of list) {
                const p = local.get(r.fullName.toLowerCase());
                if (p) out.set(r.fullName, p);
            }
            return out;
        },
        cloneRepo: async (repo, cfg) => {
            const dest = `${cfg.cloneDir}/${repo.owner}/${repo.name}`;
            local.set(repo.fullName.toLowerCase(), dest);
            return dest;
        },
        deleteLocalRepo: async (_dir, targetPath) => {
            for (const [k, v] of local) {
                if (v === targetPath) local.delete(k);
            }
            return targetPath;
        },
        loadHistoryEntries: () => history,
        saveHistoryEntry: (entry) => {
            const full: HistoryEntry = {
                repo: entry.repo,
                action: entry.action,
                at: entry.at ?? "2026-12-20T18:00:00.000Z",
                ...(entry.path ? { path: entry.path } : {}),
            };
            history.unshift(full);
        },
        deleteKeychainToken: async () => true,
        verifyAndSaveToken: async (token) => {
            savedTokens.push(token);
            return { token, login: "octocat", source: "keychain" };
        },
        resolveClientId: () => null,
        requestDeviceCode: async () => {
            throw new Error("unused");
        },
        pollDeviceToken: async () => {
            throw new Error("unused");
        },
        readSecretLine: async () => {
            throw new Error("should not prompt");
        },
        readStdin: async () => "ghp_from_stdin\n",
        isStdinTTY: false,
        isStdoutTTY: false,
        writeStdout: (text) => {
            stdout += text;
        },
        writeStderr: (text) => {
            stderr += text;
        },
        launchUI: async () => {
            launchedTui = true;
        },
        ...overrides,
    };

    return {
        deps,
        local,
        history,
        savedTokens,
        get stdout() {
            return stdout;
        },
        get stderr() {
            return stderr;
        },
        get savedConfig() {
            return savedConfig;
        },
        get launchedTui() {
            return launchedTui;
        },
    };
}

describe("CLI for agents", () => {
    test("fails fast on conflicting flags, missing values, and non-TTY bare launch", async () => {
        const cases: string[][] = [
            ["--login", "--logout"],
            ["--history", "--print"],
            ["--history", "--filter", "zig"],
            ["--history", "--sort", "stars"],
            ["--history", "--refresh"],
            ["--dir", "/tmp/x", "--login"],
            ["--login", "--token-stdin", "--filter", "zig"],
            ["--login", "--token-stdin", "--local"],
            ["--login", "--token-stdin", "--sort", "stars"],
            ["--logout", "--filter", "zig"],
            ["--logout", "--local"],
            ["--logout", "--sort", "stars"],
            ["--token-stdin"],
            ["--filter", "zig"],
            ["--local"],
            ["--sort", "stars"],
            ["--sort", "bogus"],
            ["--sort", "--json"],
            ["--dir", "/"],
            ["--dir", "--json"],
            ["--filter", "--json"],
            ["bogus-cmd"],
        ];
        for (const args of cases) {
            let deletedKeychain = false;
            const mock = createMockCli({
                deleteKeychainToken: async () => {
                    deletedKeychain = true;
                    return true;
                },
            });
            await expect(runCli(args, mock.deps)).rejects.toThrow();
            expect(deletedKeychain).toBe(false);
            expect(mock.savedTokens).toHaveLength(0);
        }

        const bareNonTty = createMockCli();
        expect(await runCli([], bareNonTty.deps)).toBe(1);
        expect(bareNonTty.launchedTui).toBe(false);
        expect(bareNonTty.stderr).toContain("Interactive TUI requires a TTY");

        const dumbTerm = createMockCli({
            isStdinTTY: true,
            isStdoutTTY: true,
            term: "dumb",
        });
        expect(await runCli([], dumbTerm.deps)).toBe(1);
        expect(dumbTerm.launchedTui).toBe(false);
        expect(dumbTerm.stderr).toContain("TERM=dumb");

        const ciTty = createMockCli({
            isStdinTTY: true,
            isStdoutTTY: true,
            isCI: true,
        });
        expect(await runCli([], ciTty.deps)).toBe(1);
        expect(ciTty.launchedTui).toBe(false);
        expect(ciTty.stderr).toContain("disabled in CI");
    });

    test("saves --dir and exits cleanly without launching TUI in non-TTY", async () => {
        const mock = createMockCli();
        const code = await runCli(["--dir", "/tmp/my-clones"], mock.deps);
        expect(code).toBe(0);
        expect(mock.launchedTui).toBe(false);
        expect(mock.savedConfig?.cloneDir).toBe(resolve("/tmp/my-clones"));
        expect(mock.stdout).toContain("/tmp/my-clones");
    });

    test("filters stars, scopes --local, and includes localPath in --json", async () => {
        const filtered = createMockCli();
        expect(
            await runCli(["--print", "--filter", "zig"], filtered.deps),
        ).toBe(0);
        expect(filtered.stdout.trim()).toBe("acme/zig-cli");

        const localOnly = createMockCli();
        expect(await runCli(["--json", "--local"], localOnly.deps)).toBe(0);
        const parsed = JSON.parse(localOnly.stdout) as Array<{
            fullName: string;
            localPath: string | null;
        }>;
        expect(parsed).toHaveLength(1);
        expect(parsed[0]?.fullName).toBe("trycompai/comp");
        expect(parsed[0]?.localPath).toBe("/tmp/amulets-cli/comp");

        const allJson = createMockCli();
        expect(await runCli(["--json"], allJson.deps)).toBe(0);
        const allParsed = JSON.parse(allJson.stdout) as Array<{
            fullName: string;
            localPath: string | null;
        }>;
        expect(
            allParsed.find((r) => r.fullName === "acme/zig-cli")?.localPath,
        ).toBeNull();

        const byStars = createMockCli();
        expect(await runCli(["--print", "--sort", "stars"], byStars.deps)).toBe(
            0,
        );
        expect(byStars.stdout.trim()).toBe("acme/zig-cli\ntrycompai/comp");

        const byPushed = createMockCli();
        expect(
            await runCli(["--print", "--sort", "pushed"], byPushed.deps),
        ).toBe(0);
        expect(byPushed.stdout.trim()).toBe("trycompai/comp\nacme/zig-cli");
    });

    test("supports --login --token-stdin without echoing secrets or prompting", async () => {
        const mock = createMockCli();
        const code = await runCli(["--login", "--token-stdin"], mock.deps);
        expect(code).toBe(0);
        expect(mock.savedTokens).toEqual(["ghp_from_stdin"]);
        expect(mock.stdout).not.toContain("ghp_from_stdin");

        const ttyMock = createMockCli({ isStdinTTY: true, isStdoutTTY: true });
        await expect(
            runCli(["--login", "--token-stdin"], ttyMock.deps),
        ).rejects.toThrow(/requires piped input/);

        const emptyMock = createMockCli({ readStdin: async () => "   \n" });
        await expect(
            runCli(["--login", "--token-stdin"], emptyMock.deps),
        ).rejects.toThrow(/No token received/);

        const multilineMock = createMockCli({
            readStdin: async () => "tok-one\ntok-two\n",
        });
        await expect(
            runCli(["--login", "--token-stdin"], multilineMock.deps),
        ).rejects.toThrow(/without whitespace or control characters/);

        const hugeMock = createMockCli({
            readStdin: async () => "a".repeat(4097),
        });
        await expect(
            runCli(["--login", "--token-stdin"], hugeMock.deps),
        ).rejects.toThrow(/4 KiB limit/);
    });

    test("clone refreshes expired star cache and non-TTY rejects ignored --refresh", async () => {
        let fetched = 0;
        const staleMock = createMockCli({
            loadStarCache: () => ({
                version: 1,
                login: "octocat",
                fetchedAt: "2020-01-01T00:00:00.000Z",
                totalCount: 1,
                repos: [makeRepo("acme", "zig-cli")],
            }),
            fetchStarredRepos: async () => {
                fetched++;
                return {
                    repos: [makeRepo("acme", "zig-cli")],
                    totalCount: 1,
                };
            },
        });
        expect(await runCli(["clone", "acme/zig-cli"], staleMock.deps)).toBe(0);
        expect(fetched).toBe(1);

        const refreshNonTty = createMockCli();
        await expect(
            runCli(
                ["--dir", "/tmp/my-clones", "--refresh"],
                refreshNonTty.deps,
            ),
        ).rejects.toThrow(/--refresh requires/);
        expect(refreshNonTty.savedConfig).toBeNull();

        const unauthDirPrint = createMockCli({
            resolveAuthSession: async () => null,
        });
        await expect(
            runCli(["--dir", "/tmp/my-clones", "--print"], unauthDirPrint.deps),
        ).rejects.toThrow(/Not authenticated/);
        expect(unauthDirPrint.savedConfig).toBeNull();
    });

    test("clone is idempotent, supports --dry-run, overrides --dir without saving config, and records history", async () => {
        const already = createMockCli();
        expect(
            await runCli(["clone", "trycompai/comp", "--json"], already.deps),
        ).toBe(0);
        expect(JSON.parse(already.stdout)).toEqual({
            repo: "trycompai/comp",
            path: "/tmp/amulets-cli/comp",
            alreadyCloned: true,
            dryRun: false,
        });
        expect(already.history).toHaveLength(0);

        const dry = createMockCli();
        expect(
            await runCli(
                ["clone", "acme/zig-cli", "--dry-run", "--json"],
                dry.deps,
            ),
        ).toBe(0);
        expect(JSON.parse(dry.stdout).dryRun).toBe(true);
        expect(dry.local.has("acme/zig-cli")).toBe(false);
        expect(dry.history).toHaveLength(0);

        const cloned = createMockCli();
        expect(
            await runCli(
                ["clone", "acme/zig-cli", "--dir", "/tmp/other"],
                cloned.deps,
            ),
        ).toBe(0);
        expect(cloned.stdout.trim()).toBe("/tmp/other/acme/zig-cli");
        expect(cloned.savedConfig).toBeNull();
        expect(cloned.history[0]?.action).toBe("cloned");

        const missing = createMockCli();
        await expect(
            runCli(["clone", "nobody/nope"], missing.deps),
        ).rejects.toThrow(/not found in @octocat's stars/);
    });

    test("path returns local path or exits 1 with clone hint", async () => {
        const found = createMockCli();
        expect(await runCli(["path", "trycompai/comp"], found.deps)).toBe(0);
        expect(found.stdout.trim()).toBe("/tmp/amulets-cli/comp");

        const missing = createMockCli();
        expect(await runCli(["path", "acme/zig-cli"], missing.deps)).toBe(1);
        expect(missing.stderr).toContain("amulets clone acme/zig-cli");
    });

    test("rm requires --yes, supports --dry-run, records history, and is idempotent when absent", async () => {
        const refuse = createMockCli();
        await expect(
            runCli(["rm", "trycompai/comp"], refuse.deps),
        ).rejects.toThrow(/without --yes/);
        expect(refuse.local.has("trycompai/comp")).toBe(true);

        const dry = createMockCli();
        expect(
            await runCli(["rm", "trycompai/comp", "--dry-run"], dry.deps),
        ).toBe(0);
        expect(dry.stdout).toContain("would remove /tmp/amulets-cli/comp");
        expect(dry.local.has("trycompai/comp")).toBe(true);

        const yes = createMockCli();
        expect(
            await runCli(["rm", "trycompai/comp", "--yes", "--json"], yes.deps),
        ).toBe(0);
        expect(JSON.parse(yes.stdout).removed).toBe(true);
        expect(yes.local.has("trycompai/comp")).toBe(false);
        expect(yes.history[0]?.action).toBe("deleted");

        const retry = createMockCli();
        expect(await runCli(["rm", "acme/zig-cli", "--yes"], retry.deps)).toBe(
            0,
        );
        expect(retry.stdout).toContain("Not cloned locally");
    });

    test("forwards --local, --filter, and --sort into interactive TUI launch and always background-syncs when signed in", async () => {
        const received: Array<{
            initialQuery?: string;
            initialLocalOnly?: boolean;
            initialSortMode?: string;
            refreshOnStart: boolean;
        }> = [];
        const mock = createMockCli({
            isStdinTTY: true,
            isStdoutTTY: true,
            launchUI: async (opts) => {
                received.push({
                    initialQuery: opts.initialQuery,
                    initialLocalOnly: opts.initialLocalOnly,
                    initialSortMode: opts.initialSortMode,
                    refreshOnStart: opts.refreshOnStart,
                });
            },
        });
        expect(
            await runCli(
                ["--local", "--filter", "zig", "--sort", "stars"],
                mock.deps,
            ),
        ).toBe(0);
        expect(received).toEqual([
            {
                initialQuery: "zig",
                initialLocalOnly: true,
                initialSortMode: "stars",
                refreshOnStart: true,
            },
        ]);
    });

    test("clone aborts git and returns 130/143 on SIGINT/SIGTERM without recording history", async () => {
        for (const [sig, expectedCode] of [
            ["SIGINT", 130],
            ["SIGTERM", 143],
        ] as const) {
            let receivedSignal: AbortSignal | undefined;
            const beforeCount = process.listenerCount(sig);
            const mock = createMockCli({
                cloneRepo: (_repo, _cfg, _onProgress, _token, signal) => {
                    receivedSignal = signal;
                    return new Promise<string>((_resolve, reject) => {
                        signal?.addEventListener("abort", () => {
                            reject(new Error("Clone cancelled"));
                        });
                        setImmediate(() => {
                            process.emit(sig, sig);
                        });
                    });
                },
            });
            expect(await runCli(["clone", "acme/zig-cli"], mock.deps)).toBe(
                expectedCode,
            );
            expect(receivedSignal?.aborted).toBe(true);
            expect(mock.history).toHaveLength(0);
            expect(process.listenerCount(sig)).toBe(beforeCount);
        }
    });

    test("treats star cache write failures as best-effort during --print and clone", async () => {
        const printMock = createMockCli({
            saveStarCache: () => {
                throw new Error("EROFS: read-only file system");
            },
        });
        expect(await runCli(["--print", "--refresh"], printMock.deps)).toBe(0);
        expect(printMock.stdout.trim()).toBe("trycompai/comp\nacme/zig-cli");

        const cloneMock = createMockCli({
            loadStarCache: () => null,
            saveStarCache: () => {
                throw new Error("EROFS: read-only file system");
            },
        });
        expect(await runCli(["clone", "acme/zig-cli"], cloneMock.deps)).toBe(0);
        expect(cloneMock.stdout.trim()).toBe("/tmp/amulets-cli/acme/zig-cli");
    });
});
