import type { StarredRepo } from "./types.ts";

interface IndexedRepo {
    readonly fullName: string;
    readonly name: string;
    readonly language: string;
    readonly description: string;
}

let cachedRepos: readonly StarredRepo[] | null = null;
let cachedIndex: IndexedRepo[] = [];

function getSearchIndex(repos: readonly StarredRepo[]): IndexedRepo[] {
    if (cachedRepos !== repos || cachedIndex.length !== repos.length) {
        const next: IndexedRepo[] = [];
        for (let i = 0; i < repos.length; i++) {
            const repo = repos[i];
            if (!repo) continue;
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

/**
 * Every space-separated term must match name, language, or description.
 * Returns indices into `repos` sorted by score, with ties kept in starred order.
 */
export function filterRepos(
    repos: readonly StarredRepo[],
    query: string,
): number[] {
    const trimmed = query.trim().toLowerCase();
    if (trimmed.length === 0) {
        const indices = new Array<number>(repos.length);
        for (let i = 0; i < repos.length; i++) indices[i] = i;
        return indices;
    }

    const tokens = trimmed.split(/\s+/);
    const indexed = getSearchIndex(repos);
    const scored: Array<{ index: number; score: number }> = [];

    for (let i = 0; i < indexed.length; i++) {
        const repo = indexed[i];
        if (!repo) continue;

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
    }

    scored.sort((a, b) => b.score - a.score || a.index - b.index);
    return scored.map((entry) => entry.index);
}
