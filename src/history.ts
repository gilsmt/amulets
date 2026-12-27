import { readFileSync } from "node:fs";
import { join } from "node:path";
import { formatShortPath, getXdgDir, writeTextAtomic } from "./fs.ts";

export type HistoryAction = "cloned" | "opened" | "browser" | "deleted";

export interface HistoryEntry {
    readonly repo: string;
    readonly action: HistoryAction;
    readonly at: string;
    readonly path?: string;
}

export const MAX_HISTORY_ENTRIES = 100;

const HISTORY_ACTIONS: readonly HistoryAction[] = [
    "cloned",
    "opened",
    "browser",
    "deleted",
];

const VALID_ACTIONS = new Set<HistoryAction>(HISTORY_ACTIONS);

let ACTION_COL_WIDTH = 0;
for (const action of HISTORY_ACTIONS) {
    if (action.length > ACTION_COL_WIDTH) {
        ACTION_COL_WIDTH = action.length;
    }
}

function isHistoryAction(value: string): value is HistoryAction {
    return VALID_ACTIONS.has(value as HistoryAction);
}

function parseHistoryEntry(item: unknown): HistoryEntry | null {
    if (typeof item !== "object" || item === null) return null;
    const { repo, action, at, path } = item as Record<string, unknown>;

    if (typeof repo !== "string" || repo.length === 0) return null;
    if (typeof action !== "string" || !isHistoryAction(action)) return null;
    if (typeof at !== "string" || !Number.isFinite(Date.parse(at))) {
        return null;
    }
    if (path !== undefined && typeof path !== "string") return null;

    return path ? { repo, action, at, path } : { repo, action, at };
}

export function getHistoryPath(): string {
    return join(getXdgDir("XDG_STATE_HOME", ".local/state"), "history.json");
}

export function loadHistory(): HistoryEntry[] {
    try {
        const raw: unknown = JSON.parse(readFileSync(getHistoryPath(), "utf8"));
        if (typeof raw !== "object" || raw === null) return [];
        const { version, entries: rawEntries } = raw as Record<string, unknown>;
        if (version !== 1 || !Array.isArray(rawEntries)) {
            return [];
        }
        const entries: HistoryEntry[] = [];
        const seen = new Set<string>();
        for (const item of rawEntries) {
            if (entries.length >= MAX_HISTORY_ENTRIES) break;
            const entry = parseHistoryEntry(item);
            if (!entry) continue;
            const key = entry.repo.toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            entries.push(entry);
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
    const at = entry.at ?? String(new Date().toISOString());
    const normalized: HistoryEntry = entry.path
        ? { repo: entry.repo, action: entry.action, at, path: entry.path }
        : { repo: entry.repo, action: entry.action, at };
    const key = entry.repo.toLowerCase();
    const existing = loadHistory();
    const next: HistoryEntry[] = [normalized];
    for (const item of existing) {
        if (next.length >= MAX_HISTORY_ENTRIES) break;
        if (item.repo.toLowerCase() !== key) {
            next.push(item);
        }
    }
    writeTextAtomic(
        getHistoryPath(),
        `${JSON.stringify({ version: 1, entries: next }, null, 2)}\n`,
    );
    return next;
}

export function formatHistoryLine(entry: HistoryEntry): string {
    const parsedAt = Date.parse(entry.at);
    const iso = Number.isFinite(parsedAt)
        ? String(new Date(parsedAt).toISOString())
        : entry.at;
    const ts = iso.slice(0, 16).replace("T", " ");
    const action = entry.action.padEnd(ACTION_COL_WIDTH);
    const pathPart = entry.path ? `  ${formatShortPath(entry.path)}` : "";
    return `${ts}  ${action}  ${entry.repo}${pathPart}`;
}
