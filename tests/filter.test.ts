import { describe, expect, test } from "bun:test";
import { filterRepos } from "../src/filter.ts";
import type { StarredRepo } from "../src/types.ts";

function makeRepo(
    i: number,
    overrides: Partial<StarredRepo> = {},
): StarredRepo {
    const owner = overrides.owner ?? `owner-${i % 50}`;
    const name = overrides.name ?? `repo-${i}`;
    return {
        fullName: `${owner}/${name}`,
        owner,
        name,
        description: overrides.description ?? `Description for project ${i}`,
        language: overrides.language ?? (i % 2 === 0 ? "TypeScript" : "Rust"),
        stars: overrides.stars ?? i * 10,
        isPrivate: false,
        isFork: false,
        isArchived: false,
        pushedAt: overrides.pushedAt ?? "2026-01-01T00:00:00Z",
        starredAt: "2026-01-01T00:00:00Z",
        cloneUrl: `https://github.com/${owner}/${name}.git`,
        sshUrl: `git@github.com:${owner}/${name}.git`,
    };
}

describe("filterRepos", () => {
    test("returns all indices when query is empty", () => {
        const repos = [makeRepo(0), makeRepo(1), makeRepo(2)];
        expect(filterRepos(repos, "   ")).toEqual([0, 1, 2]);
    });

    test("ranks exact repo name match ahead of description match", () => {
        const repos = [
            makeRepo(0, { name: "other", description: "built on bun" }),
            makeRepo(1, { name: "bun-toolkit", description: "helpers" }),
            makeRepo(2, { name: "bun", description: "fast runtime" }),
        ];
        expect(filterRepos(repos, "bun")).toEqual([2, 1, 0]);
    });

    test("supports multi-token matching across name, language, and description", () => {
        const repos = [
            makeRepo(0, {
                name: "tui",
                language: "Rust",
                description: "terminal widgets",
            }),
            makeRepo(1, {
                name: "tui",
                language: "TypeScript",
                description: "terminal ui",
            }),
            makeRepo(2, {
                name: "web",
                language: "TypeScript",
                description: "browser app",
            }),
        ];
        expect(filterRepos(repos, "tui typescript")).toEqual([1]);
    });

    test("filters 5,000 repositories accurately", () => {
        const repos = Array.from({ length: 5000 }, (_, i) => makeRepo(i));
        const matched = filterRepos(repos, "rust 42");
        expect(matched.length).toBeGreaterThan(0);
        for (const idx of matched) {
            const repo = repos[idx]!;
            expect(repo.language).toBe("Rust");
            expect(`${repo.fullName} ${repo.description}`.includes("42")).toBe(
                true,
            );
        }
    });

    test("sorts by stars and pushedAt when query is empty and breaks ties on active queries", () => {
        const repos = [
            makeRepo(0, {
                name: "alpha",
                stars: 50,
                pushedAt: "2026-01-01T00:00:00Z",
                description: "tool",
            }),
            makeRepo(1, {
                name: "beta",
                stars: 500,
                pushedAt: "2026-02-01T00:00:00Z",
                description: "tool",
            }),
            makeRepo(2, {
                name: "gamma",
                stars: 200,
                pushedAt: "2026-06-01T00:00:00Z",
                description: "tool",
            }),
        ];
        expect(filterRepos(repos, "", "starred")).toEqual([0, 1, 2]);
        expect(filterRepos(repos, "", "stars")).toEqual([1, 2, 0]);
        expect(filterRepos(repos, "", "pushed")).toEqual([2, 1, 0]);
        expect(filterRepos(repos, "tool", "stars")).toEqual([1, 2, 0]);
        expect(filterRepos(repos, "tool", "pushed")).toEqual([2, 1, 0]);
    });
});
