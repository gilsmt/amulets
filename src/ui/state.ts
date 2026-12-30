import type { AuthSession, DeviceCode } from "../auth.ts";
import type { Config } from "../config.ts";
import { filterRepos, type SortMode } from "../filter.ts";
import type { StarredRepo } from "../github.ts";

export type StatusTone = "normal" | "ok" | "warn" | "error";

interface StatusBanner {
    readonly text: string;
    readonly tone: StatusTone;
}

type GhAuthState =
    | { readonly status: "checking"; readonly promise: Promise<string | null> }
    | { readonly status: "ready"; readonly token: string | null };

export type UIMode =
    | { kind: "browse" }
    | { kind: "filter" }
    | { kind: "confirm-delete"; repo: StarredRepo; targetPath: string }
    | { kind: "config-dir" }
    | { kind: "auth"; hasClientId: boolean; gh: GhAuthState }
    | { kind: "auth-pat"; token: string }
    | { kind: "auth-device"; device: DeviceCode };

export interface UIState {
    config: Config;
    session: AuthSession | null;
    repos: StarredRepo[];
    localRepos: Map<string, string>;
    busyRepos: Map<string, string>;
    query: string;
    localOnly: boolean;
    sortMode: SortMode;
    filteredIndices: number[];
    selectedIdx: number;
    scrollOffset: number;
    mode: UIMode;
    sync: AbortController | null;
    status: StatusBanner | null;
    destroyed: boolean;
}

interface UISnapshot {
    readonly mode: UIMode["kind"];
    readonly query: string;
    readonly localOnly: boolean;
    readonly sortMode: SortMode;
    readonly selectedIdx: number;
    readonly scrollOffset: number;
    readonly totalRepos: number;
    readonly filteredCount: number;
    readonly clonedCount: number;
    readonly cloneDir: string;
}

export function createUIState(
    config: Config,
    session: AuthSession | null,
    repos: StarredRepo[],
    localRepos: Map<string, string>,
): UIState {
    const ownedRepos: StarredRepo[] = [];
    for (const repo of repos) {
        ownedRepos.push(repo);
    }
    return {
        config: {
            cloneDir: config.cloneDir,
            protocol: config.protocol,
            shallow: config.shallow,
            clientId: config.clientId,
        },
        session,
        repos: ownedRepos,
        localRepos,
        busyRepos: new Map(),
        query: "",
        localOnly: false,
        sortMode: "starred",
        filteredIndices: filterRepos(ownedRepos, "", "starred"),
        selectedIdx: 0,
        scrollOffset: 0,
        mode: { kind: "browse" },
        sync: null,
        status: null,
        destroyed: false,
    };
}

export function clampSelection(state: UIState, listHeight: number): void {
    const count = state.filteredIndices.length;
    if (count === 0) {
        state.selectedIdx = 0;
        state.scrollOffset = 0;
        return;
    }
    if (state.selectedIdx >= count) state.selectedIdx = count - 1;
    if (state.selectedIdx < 0) state.selectedIdx = 0;

    if (state.selectedIdx < state.scrollOffset) {
        state.scrollOffset = state.selectedIdx;
    } else if (state.selectedIdx >= state.scrollOffset + listHeight) {
        state.scrollOffset = state.selectedIdx - listHeight + 1;
    }
    const maxScroll = Math.max(0, count - listHeight);
    if (state.scrollOffset > maxScroll) state.scrollOffset = maxScroll;
    if (state.scrollOffset < 0) state.scrollOffset = 0;
}

export function getSelectedRepo(state: UIState): StarredRepo | null {
    const idx = state.filteredIndices[state.selectedIdx];
    return idx !== undefined ? (state.repos[idx] ?? null) : null;
}

export function cycleSortMode(current: SortMode): SortMode {
    if (current === "starred") return "stars";
    if (current === "stars") return "pushed";
    return "starred";
}

export function recomputeFilter(
    state: UIState,
    listHeight: number,
    preserveSelection = false,
    selectedFullName?: string,
): void {
    const prevSelectedFullName = preserveSelection
        ? (selectedFullName ?? getSelectedRepo(state)?.fullName)
        : undefined;
    const matched = filterRepos(state.repos, state.query, state.sortMode);
    if (state.localOnly) {
        const localIndices: number[] = [];
        for (const idx of matched) {
            const repo = state.repos[idx];
            if (repo && state.localRepos.has(repo.fullName)) {
                localIndices.push(idx);
            }
        }
        state.filteredIndices = localIndices;
    } else {
        state.filteredIndices = matched;
    }
    if (!preserveSelection) {
        state.selectedIdx = 0;
        state.scrollOffset = 0;
    } else if (prevSelectedFullName) {
        for (let i = 0; i < state.filteredIndices.length; i++) {
            const repoIdx = state.filteredIndices[i];
            if (
                repoIdx !== undefined &&
                state.repos[repoIdx]?.fullName === prevSelectedFullName
            ) {
                state.selectedIdx = i;
                break;
            }
        }
    }
    clampSelection(state, listHeight);
}

export function scrollViewport(
    state: UIState,
    listHeight: number,
    delta: number,
): boolean {
    const count = state.filteredIndices.length;
    if (count === 0 || delta === 0) return false;

    const prevScroll = state.scrollOffset;
    const prevSelected = state.selectedIdx;
    const maxScroll = Math.max(0, count - listHeight);

    const nextScroll = Math.max(
        0,
        Math.min(maxScroll, state.scrollOffset + delta),
    );
    state.scrollOffset = nextScroll;
    state.selectedIdx = Math.max(
        0,
        Math.min(count - 1, state.selectedIdx + delta),
    );

    const visibleEnd = Math.min(count - 1, state.scrollOffset + listHeight - 1);
    if (state.selectedIdx < state.scrollOffset) {
        state.selectedIdx = state.scrollOffset;
    } else if (state.selectedIdx > visibleEnd) {
        state.selectedIdx = visibleEnd;
    }

    return (
        state.scrollOffset !== prevScroll || state.selectedIdx !== prevSelected
    );
}

export function getUISnapshot(state: UIState): UISnapshot {
    return {
        mode: state.mode.kind,
        query: state.query,
        localOnly: state.localOnly,
        sortMode: state.sortMode,
        selectedIdx: state.selectedIdx,
        scrollOffset: state.scrollOffset,
        totalRepos: state.repos.length,
        filteredCount: state.filteredIndices.length,
        clonedCount: state.localRepos.size,
        cloneDir: state.config.cloneDir,
    };
}
