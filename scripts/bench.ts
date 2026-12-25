import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bench, do_not_optimize, run, summary } from "mitata";
import { filterRepos } from "../src/filter.ts";
import {
    loadStarCache,
    saveStarCache,
    type StarredRepo,
} from "../src/github.ts";
import { formatRow } from "../src/ui/format.ts";
import { buildThemePalette } from "../src/ui/theme.ts";

const REPO_COUNT = 5_000;
const VISIBLE_ROWS = 50;
const LANGUAGES = [
    "TypeScript",
    "Rust",
    "Zig",
    "Go",
    "Python",
    "C",
    "Swift",
    "Shell",
];

function makeRepos(count: number, withEmoji = false): StarredRepo[] {
    const repos: StarredRepo[] = [];
    for (let i = 0; i < count; i++) {
        const owner = `org-${i % 100}`;
        const name = `project-${i}`;
        const language = LANGUAGES[i % LANGUAGES.length] ?? "TypeScript";
        repos.push({
            fullName: `${owner}/${name}`,
            owner,
            name,
            description: withEmoji
                ? `Fast 🚀 ${language} CLI toolkit ❤️ for repo #${i} with 👨‍👩‍👧 grapheme clusters`
                : `Fast ${language} CLI toolkit for repository workflow #${i}`,
            language,
            stars: (i * 37) % 50_000,
            diskUsageKb: ((i * 97) % 50_000) + 12,
            isPrivate: false,
            isFork: i % 11 === 0,
            isArchived: i % 29 === 0,
            pushedAt: "2026-12-01T00:00:00Z",
            starredAt: "2026-12-15T00:00:00Z",
            cloneUrl: `https://github.com/${owner}/${name}.git`,
            sshUrl: `git@github.com:${owner}/${name}.git`,
        });
    }
    return repos;
}

const repos5k = makeRepos(REPO_COUNT);
const asciiRows = repos5k.slice(0, VISIBLE_ROWS);
const emojiRows = makeRepos(VISIBLE_ROWS, true);
const theme = buildThemePalette(undefined, {});

// Warm the search index once outside the filter benchmark.
if (filterRepos(repos5k, "zig cli").length === 0) {
    throw new Error("Expected filterRepos sanity check to match");
}

const tempCacheHome = mkdtempSync(join(tmpdir(), "amulets-bench-"));
const prevCacheHome = process.env.XDG_CACHE_HOME;
process.env.XDG_CACHE_HOME = tempCacheHome;
saveStarCache("bench-user", repos5k, REPO_COUNT);

if (loadStarCache("bench-user")?.repos.length !== REPO_COUNT) {
    throw new Error("Expected star cache sanity check to load 5,000 repos");
}

summary(() => {
    bench("filterRepos (5,000 repos, multi-token)", () =>
        do_not_optimize(filterRepos(repos5k, "zig cli")),
    );

    bench("filterRepos (5,000 repos, no match)", () =>
        do_not_optimize(filterRepos(repos5k, "nonexistent-token-xyz")),
    );
});

bench("loadStarCache (5,000 repos)", () =>
    do_not_optimize(loadStarCache("bench-user")),
).gc("inner");

summary(() => {
    bench("formatRow (50 ASCII rows, 120 cols)", () => {
        let total = 0;
        for (let i = 0; i < asciiRows.length; i++) {
            const repo = asciiRows[i]!;
            const out = formatRow(repo, {
                isSelected: i === 0,
                isCloned: i % 4 === 0,
                isBusy: false,
                width: 120,
                theme,
            });
            total += out.chunks.length;
        }
        return do_not_optimize(total);
    });

    bench("formatRow (50 emoji rows, 120 cols)", () => {
        let total = 0;
        for (let i = 0; i < emojiRows.length; i++) {
            const repo = emojiRows[i]!;
            const out = formatRow(repo, {
                isSelected: i === 0,
                isCloned: i % 4 === 0,
                isBusy: false,
                width: 120,
                theme,
            });
            total += out.chunks.length;
        }
        return do_not_optimize(total);
    });
});

try {
    await run();
} finally {
    if (prevCacheHome === undefined) {
        delete process.env.XDG_CACHE_HOME;
    } else {
        process.env.XDG_CACHE_HOME = prevCacheHome;
    }
    rmSync(tempCacheHome, { recursive: true, force: true });
}
