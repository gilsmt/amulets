import type { StarredRepo } from "./github.ts";

export type SortMode = "starred" | "stars" | "pushed";

interface IndexedRepo {
    readonly fullName: string;
    readonly name: string;
    readonly language: string;
    readonly description: string;
}

const TOKEN_SPLIT_RE = /\s+/;

let cachedRepos: readonly StarredRepo[] | null = null;
let cachedIndex: IndexedRepo[] = [];

function getSearchIndex(repos: readonly StarredRepo[]): IndexedRepo[] {
    if (cachedRepos !== repos || cachedIndex.length !== repos.length) {
        const next: IndexedRepo[] = [];
        for (const repo of repos) {
            next.push({
                fullName: repo.fullName.toLowerCase(),
                name: repo.name.toLowerCase(),
                language: repo.language.toLowerCase(),
                description: repo.description.toLowerCase(),
            });
        }
        cachedRepos = repos;
        cachedIndex = next;
    }
    return cachedIndex;
}

function compareBySortMode(
    repos: readonly StarredRepo[],
    aIdx: number,
    bIdx: number,
    sortMode: SortMode,
): number {
    if (sortMode === "stars") {
        const aStars = repos[aIdx]?.stars ?? 0;
        const bStars = repos[bIdx]?.stars ?? 0;
        if (bStars !== aStars) return bStars - aStars;
    } else if (sortMode === "pushed") {
        const aPushed = repos[aIdx]?.pushedAt ?? "";
        const bPushed = repos[bIdx]?.pushedAt ?? "";
        if (bPushed !== aPushed) return bPushed > aPushed ? 1 : -1;
    }
    return aIdx - bIdx;
}

/**
 * Every space-separated term must match name, language, or description.
 * Returns indices into `repos` sorted by score, with ties broken by `sortMode`.
 */
export function filterRepos(
    repos: readonly StarredRepo[],
    query: string,
    sortMode: SortMode = "starred",
): number[] {
    const trimmed = query.trim().toLowerCase();
    if (trimmed.length === 0) {
        const indices: number[] = [];
        for (let i = 0; i < repos.length; i++) {
            indices.push(i);
        }
        if (sortMode !== "starred") {
            indices.sort((a, b) => compareBySortMode(repos, a, b, sortMode));
        }
        return indices;
    }

    const tokens = trimmed.split(TOKEN_SPLIT_RE);
    const indexed = getSearchIndex(repos);
    const scored: Array<{ index: number; score: number }> = [];

    let i = 0;
    for (const repo of indexed) {
        let totalScore = 0;
        let matched = true;

        for (const token of tokens) {
            if (repo.name === token) {
                totalScore += 100;
            } else if (repo.name.startsWith(token)) {
                totalScore += 60;
            } else if (repo.fullName.startsWith(token)) {
                totalScore += 50;
            } else if (repo.name.includes(token)) {
                totalScore += 40;
            } else if (repo.fullName.includes(token)) {
                totalScore += 30;
            } else if (repo.language === token) {
                totalScore += 25;
            } else if (repo.language.startsWith(token)) {
                totalScore += 20;
            } else if (repo.description.includes(token)) {
                totalScore += 10;
            } else {
                matched = false;
                break;
            }
        }

        if (matched) {
            scored.push({ index: i, score: totalScore });
        }
        i++;
    }

    scored.sort(
        (a, b) =>
            b.score - a.score ||
            compareBySortMode(repos, a.index, b.index, sortMode),
    );
    const result: number[] = [];
    for (const entry of scored) {
        result.push(entry.index);
    }
    return result;
}
