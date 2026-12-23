import { readFileSync } from "node:fs";
import { getCachePath, writeJsonAtomic } from "./config.ts";
import { isSafeGitUrl, parseGitHubSlugFromRemoteUrl } from "./git.ts";
import type { StarCache, StarredRepo } from "./types.ts";

export const CACHE_TTL_MS = 60 * 60 * 1000;

function isValidStarredRepo(item: unknown): item is StarredRepo {
    if (typeof item !== "object" || item === null) return false;
    const record = item as Record<string, unknown>;
    if (
        typeof record.fullName !== "string" ||
        typeof record.owner !== "string" ||
        typeof record.name !== "string" ||
        typeof record.description !== "string" ||
        typeof record.language !== "string" ||
        typeof record.stars !== "number" ||
        !Number.isFinite(record.stars) ||
        typeof record.isPrivate !== "boolean" ||
        typeof record.isFork !== "boolean" ||
        typeof record.isArchived !== "boolean" ||
        typeof record.pushedAt !== "string" ||
        typeof record.starredAt !== "string" ||
        typeof record.cloneUrl !== "string" ||
        typeof record.sshUrl !== "string"
    ) {
        return false;
    }
    if (
        !record.owner ||
        !record.name ||
        record.owner === "." ||
        record.owner === ".." ||
        record.name === "." ||
        record.name === ".." ||
        record.owner.includes("/") ||
        record.owner.includes("\\") ||
        record.name.includes("/") ||
        record.name.includes("\\")
    ) {
        return false;
    }
    const expectedSlug = `${record.owner}/${record.name}`.toLowerCase();
    return (
        record.fullName.toLowerCase() === expectedSlug &&
        isSafeGitUrl(record.cloneUrl) &&
        parseGitHubSlugFromRemoteUrl(record.cloneUrl) === expectedSlug &&
        isSafeGitUrl(record.sshUrl) &&
        parseGitHubSlugFromRemoteUrl(record.sshUrl) === expectedSlug
    );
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
        const parsed = JSON.parse(
            readFileSync(getCachePath(login), "utf8"),
        ) as Partial<StarCache>;
        if (
            parsed.version !== 1 ||
            parsed.login !== login ||
            !Array.isArray(parsed.repos)
        ) {
            return null;
        }
        const validRepos = parsed.repos.filter(isValidStarredRepo);
        return {
            version: 1,
            login: parsed.login,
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
    repos: StarredRepo[],
    totalCount: number,
): void {
    const cache: StarCache = {
        version: 1,
        login,
        fetchedAt: new Date().toISOString(),
        totalCount,
        repos,
    };
    writeJsonAtomic(getCachePath(login), cache);
}
