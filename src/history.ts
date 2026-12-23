import { readFileSync } from "node:fs";
import { formatShortPath, getHistoryPath, writeJsonAtomic } from "./config.ts";
import type { HistoryAction, HistoryEntry } from "./types.ts";

export const MAX_HISTORY_ENTRIES = 100;

const VALID_ACTIONS = new Set<HistoryAction>([
    "cloned",
    "opened",
    "browser",
    "deleted",
]);

interface HistoryFile {
    readonly version: 1;
    readonly entries: HistoryEntry[];
}

function parseHistoryEntry(item: unknown): HistoryEntry | null {
    if (typeof item !== "object" || item === null) return null;
    const record = item as Record<string, unknown>;
    const repo = record.repo;
    const action = record.action;
    const at = record.at;
    const path = record.path;
    if (
        typeof repo !== "string" ||
        repo.length === 0 ||
        typeof action !== "string" ||
        !VALID_ACTIONS.has(action as HistoryAction) ||
        typeof at !== "string" ||
        !Number.isFinite(Date.parse(at)) ||
        (path !== undefined && typeof path !== "string")
    ) {
        return null;
    }
    const validAction = action as HistoryAction;
    return typeof path === "string"
        ? { repo, action: validAction, at, path }
        : { repo, action: validAction, at };
}

export function loadHistory(): HistoryEntry[] {
    try {
        const raw: unknown = JSON.parse(readFileSync(getHistoryPath(), "utf8"));
        if (typeof raw !== "object" || raw === null) return [];
        const parsed = raw as Record<string, unknown>;
        if (parsed.version !== 1 || !Array.isArray(parsed.entries)) {
            return [];
        }
        const entries: HistoryEntry[] = [];
        for (const item of parsed.entries) {
            const entry = parseHistoryEntry(item);
            if (entry) entries.push(entry);
        }
        return entries;
    } catch {
        return [];
    }
}

export function recordHistory(entry: {
    repo: string;
    action: HistoryAction;
    path?: string;
    at?: string;
}): HistoryEntry[] {
    const normalized: HistoryEntry = {
        repo: entry.repo,
        action: entry.action,
        at: entry.at ?? new Date().toISOString(),
        ...(entry.path ? { path: entry.path } : {}),
    };
    const key = entry.repo.toLowerCase();
    const existing = loadHistory().filter((e) => e.repo.toLowerCase() !== key);
    const next = [normalized, ...existing].slice(0, MAX_HISTORY_ENTRIES);
    const payload: HistoryFile = { version: 1, entries: next };
    writeJsonAtomic(getHistoryPath(), payload, true);
    return next;
}

export function formatHistoryLine(entry: HistoryEntry): string {
    const ts = entry.at.slice(0, 16).replace("T", " ");
    const action = entry.action.padEnd(7);
    const pathPart = entry.path ? `  ${formatShortPath(entry.path)}` : "";
    return `${ts}  ${action}  ${entry.repo}${pathPart}`;
}
