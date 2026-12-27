import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
    formatHistoryLine,
    getHistoryPath,
    loadHistoryEntries,
    MAX_HISTORY_ENTRIES,
    saveHistoryEntry,
} from "../src/history.ts";

describe("history", () => {
    const prevStateHome = process.env.XDG_STATE_HOME;
    let stateHome = "";

    beforeEach(() => {
        stateHome = mkdtempSync(join(tmpdir(), "amulets-history-"));
        process.env.XDG_STATE_HOME = stateHome;
    });

    afterEach(() => {
        if (prevStateHome === undefined) {
            delete process.env.XDG_STATE_HOME;
        } else {
            process.env.XDG_STATE_HOME = prevStateHome;
        }
        rmSync(stateHome, { recursive: true, force: true });
    });

    test("returns empty list when history file is missing or corrupt", () => {
        expect(loadHistoryEntries()).toEqual([]);
        const path = getHistoryPath();
        mkdirSync(join(stateHome, "amulets"), { recursive: true });
        writeFileSync(path, "{bad json", "utf8");
        expect(loadHistoryEntries()).toEqual([]);
    });

    test("drops malformed entries, omits empty paths, deduplicates, and caps on load", () => {
        mkdirSync(join(stateHome, "amulets"), { recursive: true });
        const overflow = Array.from(
            { length: MAX_HISTORY_ENTRIES + 5 },
            (_, i) => ({
                repo: `org/repo-${i}`,
                action: "browser",
                at: "2026-12-20T18:00:00.000Z",
            }),
        );
        writeFileSync(
            getHistoryPath(),
            JSON.stringify({
                version: 1,
                entries: [
                    {
                        repo: "acme/widget",
                        action: "cloned",
                        at: "2026-12-20T18:00:00.000Z",
                        path: "/tmp/widget",
                    },
                    {
                        repo: "Acme/Widget",
                        action: "opened",
                        at: "2026-12-20T17:00:00.000Z",
                        path: "/tmp/old-widget",
                    },
                    {
                        repo: "acme/empty-path",
                        action: "browser",
                        at: "2026-12-20T18:00:00.000Z",
                        path: "",
                    },
                    {
                        repo: "bad/action",
                        action: "exploded",
                        at: "2026-12-20T18:00:00.000Z",
                    },
                    {
                        repo: "",
                        action: "opened",
                        at: "2026-12-20T18:00:00.000Z",
                    },
                    {
                        repo: "bad/date",
                        action: "browser",
                        at: "not-a-date",
                    },
                    ...overflow,
                ],
            }),
            "utf8",
        );

        const loaded = loadHistoryEntries();
        expect(loaded.length).toBe(MAX_HISTORY_ENTRIES);
        expect(loaded.slice(0, 3)).toEqual([
            {
                repo: "acme/widget",
                action: "cloned",
                at: "2026-12-20T18:00:00.000Z",
                path: "/tmp/widget",
            },
            {
                repo: "acme/empty-path",
                action: "browser",
                at: "2026-12-20T18:00:00.000Z",
            },
            {
                repo: "org/repo-0",
                action: "browser",
                at: "2026-12-20T18:00:00.000Z",
            },
        ]);
    });

    test("prepends newest first, deduplicates case-insensitively, and caps entries", () => {
        saveHistoryEntry({
            repo: "Acme/Widget",
            action: "cloned",
            path: "/tmp/widget",
            at: "2026-12-20T18:00:00.000Z",
        });
        saveHistoryEntry({
            repo: "other/repo",
            action: "browser",
            at: "2026-12-20T18:01:00.000Z",
        });
        saveHistoryEntry({
            repo: "acme/widget",
            action: "opened",
            path: "/tmp/widget",
            at: "2026-12-20T18:02:00.000Z",
        });

        expect(loadHistoryEntries()).toEqual([
            {
                repo: "acme/widget",
                action: "opened",
                at: "2026-12-20T18:02:00.000Z",
                path: "/tmp/widget",
            },
            {
                repo: "other/repo",
                action: "browser",
                at: "2026-12-20T18:01:00.000Z",
            },
        ]);

        for (let i = 0; i < MAX_HISTORY_ENTRIES + 5; i++) {
            saveHistoryEntry({
                repo: `org/repo-${i}`,
                action: "browser",
                at: "2026-12-20T19:00:00.000Z",
            });
        }
        expect(loadHistoryEntries().length).toBe(MAX_HISTORY_ENTRIES);
        expect(loadHistoryEntries()[0]?.repo).toBe(
            `org/repo-${MAX_HISTORY_ENTRIES + 4}`,
        );
    });

    test("formats history lines cleanly with short paths", () => {
        const homeRepo = join(homedir(), "code", "comp");
        expect(
            formatHistoryLine({
                repo: "trycompai/comp",
                action: "opened",
                at: "2026-12-20T18:42:15.123Z",
                path: homeRepo,
            }),
        ).toBe("2026-12-20 18:42  opened   trycompai/comp  ~/code/comp");

        expect(
            formatHistoryLine({
                repo: "acme/tool",
                action: "browser",
                at: "2026-12-20T18:42:15.123Z",
            }),
        ).toBe("2026-12-20 18:42  browser  acme/tool");

        expect(
            formatHistoryLine({
                repo: "acme/offset",
                action: "deleted",
                at: "2026-12-20T20:42:15+02:00",
            }),
        ).toBe("2026-12-20 18:42  deleted  acme/offset");

        expect(
            formatHistoryLine({
                repo: "acme/rfc2822",
                action: "cloned",
                at: "Sun, 20 Dec 2026 18:42:15 GMT",
            }),
        ).toBe("2026-12-20 18:42  cloned   acme/rfc2822");
    });
});
