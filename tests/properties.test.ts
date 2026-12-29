import { afterAll, beforeAll, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/bun";
import type { StyledText } from "@opentui/core";
import { filterRepos } from "../src/filter.ts";
import { getRepoPath } from "../src/git.ts";
import {
    loadStarCache,
    parseGitHubRepoSlug,
    saveStarCache,
    type StarredRepo,
} from "../src/github.ts";
import { loadHistoryEntries, saveHistoryEntry } from "../src/history.ts";
import { parseEditorCommand } from "../src/platform.ts";
import {
    formatFooter,
    formatHeader,
    formatPromptBar,
    formatRow,
} from "../src/ui/format.ts";
import { createUIState } from "../src/ui/state.ts";
import { buildThemePalette } from "../src/ui/theme.ts";

function makeRepo(
    owner: string,
    name: string,
    fields: {
        description?: string;
        language?: string;
        stars?: number;
        diskUsageKb?: number | null;
    } = {},
): StarredRepo {
    return {
        fullName: `${owner}/${name}`,
        owner,
        name,
        description: fields.description ?? "",
        language: fields.language ?? "",
        stars: fields.stars ?? 0,
        diskUsageKb: fields.diskUsageKb ?? null,
        isPrivate: false,
        isFork: false,
        isArchived: false,
        pushedAt: "2026-01-01T00:00:00Z",
        starredAt: "2026-01-01T00:00:00Z",
        cloneUrl: `https://github.com/${owner}/${name}.git`,
        sshUrl: `git@github.com:${owner}/${name}.git`,
    };
}

function plainText(styled: StyledText): string {
    let out = "";
    for (const chunk of styled.chunks) out += chunk.text;
    return out;
}

const theme = buildThemePalette(null);

// Graphemes whose width differs from the sum of their code point widths.
const descriptionUnit = gen.constantFrom(
    "a",
    "b",
    " ",
    "\t",
    "\n",
    "é",
    "한",
    "⚡️",
    "❤️",
    "✔️",
    "☀️",
    "👨‍👩‍👧",
    "🇺🇸",
    "🏳️‍🌈",
    "1️⃣",
    "\u0301",
);

propTest(
    "formatRow never renders wider than the row",
    property(
        gen.stringOf(descriptionUnit, { maxLength: 60 }),
        gen.int({ min: 4, max: 140 }),
        gen.bool(),
        gen.int({ min: 0, max: 200_000 }),
        (description, width, isSelected, stars, cx) => {
            const repo = makeRepo("owner", "repo", {
                description,
                language: "TypeScript",
                stars,
            });
            const text = plainText(
                formatRow(repo, {
                    isSelected,
                    isCloned: false,
                    isBusy: false,
                    width,
                    theme,
                }),
            );
            const rendered = Bun.stringWidth(text);
            cx.collect(rendered === width ? "full" : "short");
            expect(rendered, "row-width").toBeLessThanOrEqual(width);
            if (isSelected) expect(rendered, "selected-fills").toBe(width);
        },
    ),
);

propTest(
    "header, prompt bar, and footer never exceed terminal width when zoomed",
    property(
        gen.int({ min: 4, max: 140 }),
        gen.bool(),
        gen.bool(),
        gen.constantFrom("browse", "confirm-delete", "auth-pat"),
        (width, isLocal, hasQuery, modeKind) => {
            const repo = {
                ...makeRepo("anthropics", "very-long-repository-name", {
                    description: "Sample repo",
                    diskUsageKb: 4200,
                }),
                isArchived: true,
                isPrivate: true,
            };
            const localRepos = isLocal
                ? new Map([[repo.fullName, `/tmp/clones/${repo.fullName}`]])
                : new Map<string, string>();
            const state = createUIState(
                {
                    cloneDir: "/tmp/clones",
                    protocol: "https",
                    shallow: false,
                },
                { token: "t", login: "long-github-user", source: "env" },
                [repo],
                localRepos,
            );
            if (hasQuery) {
                state.query = "very-long-search-query";
                state.localOnly = isLocal;
            }
            if (modeKind === "confirm-delete") {
                state.mode = {
                    kind: "confirm-delete",
                    repo,
                    targetPath: `/tmp/clones/${repo.fullName}`,
                };
            } else if (modeKind === "auth-pat") {
                state.mode = {
                    kind: "auth-pat",
                    token: "ghp_secret_token_value",
                };
            }

            const headerWidth = Bun.stringWidth(
                plainText(formatHeader(state, width, theme)),
            );
            expect(headerWidth, "header-width").toBeLessThanOrEqual(width);

            const bar = formatPromptBar(state, width, "cursor", theme);
            const barWidth =
                (bar.prefix === ""
                    ? 0
                    : Bun.stringWidth(plainText(bar.prefix))) +
                (bar.status === ""
                    ? 0
                    : Bun.stringWidth(plainText(bar.status)));
            expect(barWidth, "prompt-bar-width").toBeLessThanOrEqual(width);

            const footerWidth = Bun.stringWidth(
                plainText(formatFooter(state, width, "cursor", theme)),
            );
            expect(footerWidth, "footer-width").toBeLessThanOrEqual(width);
        },
    ),
);

const searchWord = gen.constantFrom("a", "ab", "b", "ba", "rust", "ts");

function fieldsMatch(repo: StarredRepo, token: string): boolean {
    const name = repo.name.toLowerCase();
    const fullName = repo.fullName.toLowerCase();
    const language = repo.language.toLowerCase();
    return (
        name.includes(token) ||
        fullName.includes(token) ||
        language.startsWith(token) ||
        repo.description.toLowerCase().includes(token)
    );
}

propTest(
    "filterRepos returns exactly the repos matching every term",
    property(
        gen.array(
            gen.record({
                owner: searchWord,
                name: searchWord,
                language: gen.constantFrom("", "Rust", "TypeScript"),
                description: gen.constantFrom("", "a b", "Rust tools"),
            }),
            { maxLength: 8 },
        ),
        gen.array(gen.constantFrom("a", "b", "ab", "ru", "ts", "A", "x"), {
            maxLength: 3,
        }),
        gen.constantFrom(" ", "  ", "\t"),
        (rows, terms, separator) => {
            const repos = rows.map((row) => makeRepo(row.owner, row.name, row));
            const query = ` ${terms.join(separator)} `;
            const result = filterRepos(repos, query);
            const tokens = query.trim().toLowerCase().split(/\s+/);

            expect(new Set(result).size, "no-duplicates").toBe(result.length);
            for (let i = 0; i < repos.length; i++) {
                const expected =
                    tokens[0] === "" ||
                    tokens.every((token) => fieldsMatch(repos[i]!, token));
                expect(result.includes(i), `match-${i}`).toBe(expected);
            }
        },
    ),
);

const ownerSegment = gen.stringOf(
    gen.constantFrom("a", "B", "z", "0", "9", "-"),
    { minLength: 1, maxLength: 6 },
);
const nameSegment = gen
    .stringOf(gen.constantFrom("a", "Z", "0", "-", "_", "."), {
        minLength: 1,
        maxLength: 8,
    })
    .filter((name) => name !== "." && name !== ".." && !/\.git$/i.test(name));

propTest(
    "every GitHub remote form parses back to the lowercase slug",
    property(
        ownerSegment,
        nameSegment,
        gen.constantFrom(
            "https://github.com/{o}/{n}",
            "https://github.com/{o}/{n}.git",
            "https://github.com/{o}/{n}/",
            "http://user@github.com/{o}/{n}.git",
            "git://github.com/{o}/{n}.git",
            "git@github.com:{o}/{n}.git",
            "git@github.com:{o}/{n}",
            "ssh://git@github.com/{o}/{n}.git",
            "ssh://git@github.com:22/{o}/{n}",
            "  https://GitHub.com/{o}/{n}.git  ",
        ),
        (owner, name, template) => {
            const url = template.replace("{o}", owner).replace("{n}", name);
            expect(parseGitHubRepoSlug(url), "slug").toBe(
                `${owner}/${name}`.toLowerCase(),
            );
        },
    ),
);

const pathSegment = gen.stringOf(
    gen.constantFrom("a", ".", "..", "/", "\\", " ", "~", "\0", "é"),
    { maxLength: 4 },
);

propTest(
    "getRepoPath stays inside cloneDir as <owner>/<name>",
    property(pathSegment, pathSegment, (owner, name, cx) => {
        const base = "/tmp/amulets-clone-root";
        let target: string;
        try {
            target = getRepoPath(base, owner, name);
        } catch {
            cx.collect("rejected");
            return;
        }
        cx.collect("accepted");
        expect(dirname(dirname(target)), "under-base").toBe(base);
        expect(basename(dirname(target)), "owner-segment").toBe(owner);
        expect(basename(target), "name-segment").toBe(name);
    }),
);

const shellArg = gen.stringOf(
    gen.constantFrom("a", "-", " ", "'", '"', "\\", "$", "é", "\t"),
    { minLength: 1, maxLength: 6 },
);

function shellQuote(arg: string): string {
    return `'${arg.replaceAll("'", "'\\''")}'`;
}

propTest(
    "parseEditorCommand undoes POSIX single quoting",
    property(gen.array(shellArg, { minLength: 1, maxLength: 4 }), (argv) => {
        const parsed = parseEditorCommand(argv.map(shellQuote).join(" "));
        expect(parsed?.cmd, "cmd").toBe(argv[0]);
        expect(parsed?.args, "args").toEqual(argv.slice(1));
    }),
);

let stateHome = "";
const prevStateHome = process.env.XDG_STATE_HOME;
const prevCacheHome = process.env.XDG_CACHE_HOME;

function restoreEnv(key: string, value: string | undefined): void {
    if (value === undefined) {
        delete process.env[key];
    } else {
        process.env[key] = value;
    }
}

beforeAll(() => {
    stateHome = mkdtempSync(join(tmpdir(), "amulets-prop-state-"));
});

afterAll(() => {
    restoreEnv("XDG_STATE_HOME", prevStateHome);
    restoreEnv("XDG_CACHE_HOME", prevCacheHome);
    rmSync(stateHome, { recursive: true, force: true });
});

let cacheCase = 0;

propTest(
    "star cache round-trips every repository GitHub can return",
    property(
        gen.uniqueArray(
            gen.record({
                owner: ownerSegment,
                name: nameSegment,
                description: gen.stringOf(descriptionUnit, { maxLength: 8 }),
                language: gen.constantFrom("", "C++", "Jupyter Notebook"),
                stars: gen.int({ min: 0, max: 500_000 }),
                diskUsageKb: gen.oneOf(
                    gen.constant(null),
                    gen.int({ min: 0, max: 2_000_000 }),
                ),
            }),
            {
                maxLength: 5,
                by: (row) => `${row.owner}/${row.name}`.toLowerCase(),
            },
        ),
        gen.constantFrom("octocat", "Some-User", "a.b_c"),
        (rows, login) => {
            process.env.XDG_CACHE_HOME = join(
                stateHome,
                `cache-${cacheCase++}`,
            );
            const repos = rows.map((row) => makeRepo(row.owner, row.name, row));
            saveStarCache(login, repos, repos.length);
            const loaded = loadStarCache(login);
            expect(loaded?.repos, "repos").toEqual(repos);
            expect(loaded?.totalCount, "total").toBe(repos.length);
        },
    ),
);

let historyCase = 0;

propTest(
    "history keeps the most recent entry per repo, newest first",
    property(
        gen.array(
            gen.record({
                repo: gen.constantFrom("a/x", "A/X", "b/y", "c/z", "d/w"),
                action: gen.constantFrom(
                    "cloned",
                    "opened",
                    "browser",
                    "deleted",
                ),
                path: gen.constantFrom(undefined, "", "/tmp/p"),
            }),
            { maxLength: 12 },
        ),
        (ops) => {
            process.env.XDG_STATE_HOME = join(stateHome, String(historyCase++));
            const expected: { repo: string; action: string; path?: string }[] =
                [];
            for (let i = 0; i < ops.length; i++) {
                const op = ops[i]!;
                const at = new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString();
                saveHistoryEntry({ ...op, at });
                const key = op.repo.toLowerCase();
                const existing = expected.findIndex(
                    (e) => e.repo.toLowerCase() === key,
                );
                if (existing !== -1) expected.splice(existing, 1);
                expected.unshift(
                    op.path
                        ? { repo: op.repo, action: op.action, path: op.path }
                        : { repo: op.repo, action: op.action },
                );
            }
            const loaded: typeof expected = loadHistoryEntries().map((e) =>
                e.path !== undefined
                    ? { repo: e.repo, action: e.action, path: e.path }
                    : { repo: e.repo, action: e.action },
            );
            expect(loaded, "history").toEqual(expected);
        },
    ),
);
