import { readFileSync } from "node:fs";
import { getCachePath, writeTextAtomic } from "./config.ts";
import { isSafeGitUrl, parseGitHubSlugFromRemoteUrl } from "./git.ts";
import type { StarCache, StarredRepo } from "./types.ts";

export const CACHE_TTL_MS = 60 * 60 * 1000;

function parseStarredRepo(item: unknown): StarredRepo | null {
    if (typeof item !== "object" || item === null) return null;
    const record = item as Record<string, unknown>;
    const fullName = record.fullName;
    const owner = record.owner;
    const name = record.name;
    const description = record.description;
    const language = record.language;
    const stars = record.stars;
    const isPrivate = record.isPrivate;
    const isFork = record.isFork;
    const isArchived = record.isArchived;
    const pushedAt = record.pushedAt;
    const starredAt = record.starredAt;
    const cloneUrl = record.cloneUrl;
    const sshUrl = record.sshUrl;
    if (
        typeof fullName !== "string" ||
        typeof owner !== "string" ||
        typeof name !== "string" ||
        typeof description !== "string" ||
        typeof language !== "string" ||
        typeof stars !== "number" ||
        !Number.isFinite(stars) ||
        typeof isPrivate !== "boolean" ||
        typeof isFork !== "boolean" ||
        typeof isArchived !== "boolean" ||
        typeof pushedAt !== "string" ||
        typeof starredAt !== "string" ||
        typeof cloneUrl !== "string" ||
        typeof sshUrl !== "string"
    ) {
        return null;
    }
    if (
        !owner ||
        !name ||
        owner === "." ||
        owner === ".." ||
        name === "." ||
        name === ".." ||
        owner.includes("/") ||
        owner.includes("\\") ||
        name.includes("/") ||
        name.includes("\\")
    ) {
        return null;
    }
    const expectedSlug = `${owner}/${name}`.toLowerCase();
    if (
        fullName.toLowerCase() !== expectedSlug ||
        !isSafeGitUrl(cloneUrl) ||
        parseGitHubSlugFromRemoteUrl(cloneUrl) !== expectedSlug ||
        !isSafeGitUrl(sshUrl) ||
        parseGitHubSlugFromRemoteUrl(sshUrl) !== expectedSlug
    ) {
        return null;
    }
    // Copy validated fields into an owned literal so AOT preserves StarredRepo layout.
    return {
        fullName,
        owner,
        name,
        description,
        language,
        stars,
        isPrivate,
        isFork,
        isArchived,
        pushedAt,
        starredAt,
        cloneUrl,
        sshUrl,
    };
}

export function isCacheFresh(
    cache: StarCache | null,
    ttlMs: number = CACHE_TTL_MS,
    now: number = Date.now(),
): boolean {
    if (!cache || !cache.fetchedAt) return false;
    const fetchedMs = Date.parse(cache.fetchedAt);
    if (!Number.isFinite(fetchedMs)) return false;
    // Reject future timestamps to handle clock skew or tampering.
    return fetchedMs <= now && now - fetchedMs < ttlMs;
}

export function loadStarCache(login: string): StarCache | null {
    try {
        const raw: unknown = JSON.parse(
            readFileSync(getCachePath(login), "utf8"),
        );
        if (typeof raw !== "object" || raw === null) return null;
        const parsed = raw as Record<string, unknown>;
        if (
            parsed.version !== 1 ||
            parsed.login !== login ||
            !Array.isArray(parsed.repos)
        ) {
            return null;
        }
        const validRepos: StarredRepo[] = [];
        for (const item of parsed.repos) {
            const repo = parseStarredRepo(item);
            if (repo) validRepos.push(repo);
        }
        return {
            version: 1,
            login,
            fetchedAt:
                typeof parsed.fetchedAt === "string" ? parsed.fetchedAt : "",
            totalCount:
                typeof parsed.totalCount === "number"
                    ? parsed.totalCount
                    : validRepos.length,
            repos: validRepos,
        };
    } catch {
        return null;
    }
}

export function saveStarCache(
    login: string,
    repos: readonly StarredRepo[],
    totalCount: number,
): void {
    // Copy repo fields into plain objects before JSON.stringify so AOT does not mark live StarredRepo instances as exposed.
    const serializedRepos = [];
    for (const repo of repos) {
        serializedRepos.push({
            fullName: repo.fullName,
            owner: repo.owner,
            name: repo.name,
            description: repo.description,
            language: repo.language,
            stars: repo.stars,
            isPrivate: repo.isPrivate,
            isFork: repo.isFork,
            isArchived: repo.isArchived,
            pushedAt: repo.pushedAt,
            starredAt: repo.starredAt,
            cloneUrl: repo.cloneUrl,
            sshUrl: repo.sshUrl,
        });
    }
    const serialized = JSON.stringify({
        version: 1,
        login,
        fetchedAt: String(new Date().toISOString()),
        totalCount,
        repos: serializedRepos,
    });
    writeTextAtomic(getCachePath(login), serialized);
}
