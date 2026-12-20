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

function isValidEntry(item: unknown): item is HistoryEntry {
    if (typeof item !== "object" || item === null) return false;
    const record = item as Record<string, unknown>;
    return (
        typeof record.repo === "string" &&
        record.repo.length > 0 &&
        typeof record.action === "string" &&
        VALID_ACTIONS.has(record.action as HistoryAction) &&
        typeof record.at === "string" &&
        Number.isFinite(Date.parse(record.at)) &&
        (record.path === undefined || typeof record.path === "string")
    );
}

export function loadHistory(): HistoryEntry[] {
    try {
        const parsed = JSON.parse(
            readFileSync(getHistoryPath(), "utf8"),
        ) as Partial<HistoryFile>;
        if (parsed.version !== 1 || !Array.isArray(parsed.entries)) {
            return [];
        }
        return parsed.entries.filter(isValidEntry);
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
