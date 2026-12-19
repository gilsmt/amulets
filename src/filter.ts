import type { StarredRepo } from "./types.ts";

/**
 * Fast multi-token scorer over thousands of starred repos.
 * Supports space-separated terms that must all match name, language, or description.
 * Returns matched indices sorted by relevance (stable by original starred order).
 */
export function filterRepos(
    repos: readonly StarredRepo[],
    query: string,
): number[] {
    const trimmed = query.trim().toLowerCase();
    if (trimmed.length === 0) {
        const all = new Array<number>(repos.length);
        for (let i = 0; i < repos.length; i++) all[i] = i;
        return all;
    }

    const tokens = trimmed.split(/\s+/);
    const scored: Array<{ index: number; score: number }> = [];

    for (let i = 0; i < repos.length; i++) {
        const repo = repos[i];
        if (!repo) continue;
        const fullName = repo.fullName.toLowerCase();
        const name = repo.name.toLowerCase();
        const lang = repo.language.toLowerCase();
        const desc = repo.description.toLowerCase();

        let totalScore = 0;
        let matched = true;

        for (const token of tokens) {
            if (name === token) {
                totalScore += 100;
            } else if (name.startsWith(token)) {
                totalScore += 60;
            } else if (fullName.startsWith(token)) {
                totalScore += 50;
            } else if (name.includes(token)) {
                totalScore += 40;
            } else if (fullName.includes(token)) {
                totalScore += 30;
            } else if (lang === token) {
                totalScore += 25;
            } else if (lang.startsWith(token)) {
                totalScore += 20;
            } else if (desc.includes(token)) {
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
