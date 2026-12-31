import { bold, dim, fg, link, t, type StyledText } from "@opentui/core";
import { shortenPath } from "../fs.ts";
import { tryGetRepoPath } from "../git.ts";
import {
    getGitHubRepoUrl,
    isValidGitHubRepo,
    type StarredRepo,
} from "../github.ts";
import { getSelectedRepo, type StatusTone, type UIState } from "./state.ts";
import type { ThemePalette } from "./theme.ts";

export const MIN_LAYOUT_WIDTH = 20;

const MIN_PROMPT_PREFIX_WIDTH = 10;
const WHITESPACE_RUN_RE = /\s+/g;

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

interface MeasuredText {
    readonly text: string;
    readonly width: number;
}

interface FormatRowOptions {
    readonly isSelected: boolean;
    readonly isCloned: boolean;
    readonly isBusy: boolean;
    readonly width: number;
    readonly theme: ThemePalette;
}

interface FormattedPromptBar {
    readonly showInput: boolean;
    readonly prefix: StyledText | "";
    readonly status: StyledText | "";
    readonly placeholder: string;
}

function isUnsafeTerminalChar(code: number): boolean {
    return (
        (code < 0x20 && (code < 0x09 || code > 0x0d)) ||
        (code >= 0x7f && code <= 0x9f) ||
        code === 0x061c ||
        code === 0x200e ||
        code === 0x200f ||
        (code >= 0x202a && code <= 0x202e) ||
        (code >= 0x2066 && code <= 0x2069)
    );
}

function sanitizeRemoteText(str: string): string {
    const len = str.length;
    if (len === 0) return "";

    let needsClean = false;
    let prevSpace = true;
    for (let i = 0; i < len; i++) {
        const code = str.charCodeAt(i);
        if (code === 0x20) {
            if (prevSpace || i === len - 1) {
                needsClean = true;
                break;
            }
            prevSpace = true;
        } else if (code < 0x20 || code > 0x7e) {
            needsClean = true;
            break;
        } else {
            prevSpace = false;
        }
    }
    if (!needsClean) return str;

    const stripped = Bun.stripANSI(str);
    let out = "";
    for (let i = 0; i < stripped.length; i++) {
        if (!isUnsafeTerminalChar(stripped.charCodeAt(i))) {
            out += stripped[i]!;
        }
    }
    return out.replace(WHITESPACE_RUN_RE, " ").trim();
}

function measureAndTruncate(str: string, maxWidth: number): MeasuredText {
    if (maxWidth <= 0) return { text: "", width: 0 };
    const fullWidth = Bun.stringWidth(str) | 0;
    if (fullWidth <= maxWidth) return { text: str, width: fullWidth };
    if (maxWidth === 1) return { text: "…", width: 1 };

    const budget = maxWidth - 1;
    // Printable ASCII is one column per char, so most descriptions skip grapheme segmentation (11x faster than measuring each code point).
    let asciiEnd = 0;
    while (asciiEnd <= budget && asciiEnd < str.length) {
        const code = str.charCodeAt(asciiEnd);
        if (code < 0x20 || code > 0x7e) break;
        asciiEnd++;
    }
    if (asciiEnd > budget) {
        return { text: `${str.slice(0, budget)}…`, width: maxWidth };
    }
    // The last ASCII char may start a grapheme with what follows, such as a keycap emoji.
    if (asciiEnd > 0) asciiEnd--;

    let out = str.slice(0, asciiEnd);
    let width = asciiEnd;
    // Emoji with VS16 or ZWJ are wider or narrower than their code points summed.
    for (const part of graphemes.segment(str.slice(asciiEnd))) {
        const segment: string = part.segment;
        const segmentWidth = Bun.stringWidth(segment) | 0;
        if (width + segmentWidth > budget) break;
        out += segment;
        width += segmentWidth;
    }
    return { text: `${out}…`, width: width + 1 };
}

function truncate(str: string, maxWidth: number): string {
    return measureAndTruncate(str, maxWidth).text;
}

function padToWidth(
    str: string,
    targetWidth: number,
    align: "start" | "end" = "end",
): string {
    const { text, width } = measureAndTruncate(str, targetWidth);
    if (width >= targetWidth) return text;
    const pad = " ".repeat(targetWidth - width);
    return align === "start" ? pad + text : text + pad;
}

function formatStars(count: number): string {
    if (count >= 1000) {
        return `${(count / 1000).toFixed(count >= 10000 ? 0 : 1)}k`;
    }
    return String(count);
}

function formatDiskUsage(kb: number | null): string {
    if (kb === null || !Number.isFinite(kb) || kb < 0) return "";
    if (kb < 1024) return `${Math.round(kb)} KB`;
    const mb = kb / 1024;
    if (mb < 1024) {
        return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1)} MB`;
    }
    const gb = mb / 1024;
    return `${gb >= 100 ? Math.round(gb) : gb.toFixed(1)} GB`;
}

function styleMuted(text: string, theme: ThemePalette) {
    return theme.hasSurfaceTint
        ? fg(theme.muted)(text)
        : dim(fg(theme.text)(text));
}

export function formatHeader(
    state: UIState,
    width: number,
    theme: ThemePalette,
): StyledText {
    const safeWidth = Math.max(MIN_LAYOUT_WIDTH, width);
    const userPart = state.session ? `@${state.session.login}` : "signed out";
    const countPart =
        state.filteredIndices.length === state.repos.length
            ? `${state.repos.length}`
            : `${state.filteredIndices.length}/${state.repos.length}`;
    const localPart = `${state.localRepos.size} local`;
    const sortPart =
        state.sortMode !== "starred" ? ` · by ${state.sortMode}` : "";
    const dirPart = `${shortenPath(state.config.cloneDir)} (${state.config.protocol})`;

    const brand = " amulets";
    const sep = " · ";
    const fittedUser = truncate(
        userPart,
        safeWidth - brand.length - sep.length,
    );
    const leftWidth =
        brand.length + sep.length + (Bun.stringWidth(fittedUser) | 0);
    const rightText = ` ${countPart} ★ · ${localPart}${sortPart} · ${dirPart} `;
    const availableRight = safeWidth - leftWidth;
    const rightMeasured =
        availableRight >= 5
            ? measureAndTruncate(rightText, availableRight)
            : { text: "", width: 0 };
    const spacer =
        availableRight >= 5 && availableRight > rightMeasured.width
            ? " ".repeat(availableRight - rightMeasured.width)
            : "";

    return t`${bold(fg(theme.accent)(brand))}${styleMuted(sep, theme)}${fg(state.session ? theme.green : theme.yellow)(fittedUser)}${styleMuted(spacer + rightMeasured.text, theme)}`;
}

export function formatRow(
    repo: StarredRepo,
    opts: FormatRowOptions,
): StyledText {
    const { isSelected, isCloned, isBusy, width, theme } = opts;
    const cursor = isSelected ? "❯ " : "  ";
    const marker = isBusy ? "◌ " : isCloned ? "● " : "  ";
    const markerColor = isBusy
        ? theme.yellow
        : isCloned
          ? theme.green
          : theme.muted;

    const fixedPrefix = 4;
    const showLang = width >= 64;
    const showStars = width >= 50;
    const showDesc = width >= 40;
    const langWidth = showLang ? 12 : 0;
    const starsWidth = showStars ? 7 : 0;
    const availableForName = Math.max(
        0,
        width - fixedPrefix - langWidth - starsWidth,
    );
    const nameWidth = showDesc
        ? Math.min(
              availableForName,
              Math.min(36, Math.max(18, Math.floor(availableForName * 0.45))),
          )
        : availableForName;
    const gaps = (showLang ? 1 : 0) + (showStars ? 1 : 0) + (showDesc ? 1 : 0);
    const descWidth = showDesc
        ? Math.max(
              0,
              width - fixedPrefix - nameWidth - langWidth - starsWidth - gaps,
          )
        : 0;

    const nameCol = padToWidth(repo.fullName, nameWidth, "end");
    const langCol = showLang
        ? ` ${padToWidth(sanitizeRemoteText(repo.language) || "-", langWidth, "end")}`
        : "";
    const starsCol = showStars
        ? ` ${padToWidth(`★${formatStars(repo.stars)}`, starsWidth, "start")}`
        : "";

    let descCol = "";
    let descUsed = 0;
    if (descWidth > 4) {
        const normalized = sanitizeRemoteText(repo.description);
        const measured = measureAndTruncate(normalized, descWidth);
        descCol = ` ${measured.text}`;
        descUsed = measured.width + 1;
    }

    const usedWidth =
        fixedPrefix +
        nameWidth +
        (showLang ? langWidth + 1 : 0) +
        (showStars ? starsWidth + 1 : 0) +
        descUsed;
    const trailingPad =
        isSelected && width > usedWidth ? " ".repeat(width - usedWidth) : "";

    const cursorSpan = isSelected
        ? fg(theme.accent)(cursor)
        : styleMuted(cursor, theme);
    const nameSpan = isSelected
        ? bold(fg(theme.text)(nameCol))
        : fg(theme.text)(nameCol);

    return t`${cursorSpan}${fg(markerColor)(marker)}${nameSpan}${styleMuted(langCol, theme)}${fg(theme.yellow)(starsCol)}${dim(styleMuted(descCol + trailingPad, theme))}`;
}

function formatEmptyListMessage(state: UIState): string {
    if (state.sync && state.repos.length === 0) {
        return "Fetching starred repositories…";
    }
    if (state.localOnly && state.query.length > 0) {
        return `No local repositories match "${state.query}" (press l for all)`;
    }
    if (state.localOnly) {
        return "No local repositories cloned yet (press l for all)";
    }
    if (state.query.length > 0) {
        return `No starred repositories match "${state.query}"`;
    }
    return "No starred repositories found.";
}

export function formatStaticView(
    state: UIState,
    theme: ThemePalette,
): Array<StyledText | null> | null {
    if (state.mode.kind === "auth") {
        let ghLabel;
        if (state.mode.gh.status === "checking") {
            ghLabel = styleMuted("checking gh…", theme);
        } else if (state.mode.gh.token) {
            ghLabel = fg(theme.green)("gh detected");
        } else {
            ghLabel = styleMuted("gh not found", theme);
        }
        const deviceLabel = state.mode.hasClientId
            ? fg(theme.green)("client_id configured")
            : fg(theme.yellow)("set AMULETS_GITHUB_CLIENT_ID");
        return [
            null,
            t`  ${bold(fg(theme.accent)("GitHub Authentication"))}`,
            null,
            t`  ${fg(theme.text)("Current:")} ${state.session ? fg(theme.green)(`@${state.session.login} (${state.session.source})`) : fg(theme.yellow)("not signed in")}`,
            null,
            t`  ${bold(fg(theme.text)("[1 / g]"))} ${fg(theme.text)("Use GitHub CLI token (")}${ghLabel}${fg(theme.text)(")")}`,
            t`  ${bold(fg(theme.text)("[2 / d]"))} ${fg(theme.text)("OAuth Device Flow (")}${deviceLabel}${fg(theme.text)(")")}`,
            t`  ${bold(fg(theme.text)("[3 / t]"))} ${fg(theme.text)("Enter Personal Access Token (saved in OS Keychain)")}`,
            t`  ${bold(fg(theme.text)("[4 / x]"))} ${fg(theme.text)("Sign out (remove stored Keychain token)")}`,
            null,
            t`  ${styleMuted("Esc to cancel", theme)}`,
        ];
    }

    if (state.mode.kind === "auth-device") {
        const { verificationUri } = state.mode.device;
        return [
            null,
            t`  ${bold(fg(theme.accent)("GitHub Device Flow"))}`,
            null,
            t`  ${fg(theme.text)("1. Open:")}  ${link(verificationUri)(bold(fg(theme.text)(verificationUri)))}`,
            t`  ${fg(theme.text)("2. Code:")}  ${bold(fg(theme.green)(sanitizeRemoteText(state.mode.device.userCode)))}`,
            null,
            t`  ${styleMuted("Waiting for browser authorization… (Esc to cancel)", theme)}`,
        ];
    }

    if (!state.session && state.repos.length === 0) {
        return [
            null,
            t`  ${bold(fg(theme.yellow)("Not signed in to GitHub."))}`,
            null,
            t`  ${fg(theme.text)("Press")} ${bold(fg(theme.accent)("a"))} ${fg(theme.text)("to authenticate via gh CLI, Device Flow, or PAT.")}`,
        ];
    }

    if (state.filteredIndices.length === 0) {
        return [null, t`  ${styleMuted(formatEmptyListMessage(state), theme)}`];
    }

    return null;
}

function fitRepoBadges(
    repo: StarredRepo,
    budget: number,
): { text: string; width: number } {
    let text = "";
    let width = 0;
    const sizeLabel = formatDiskUsage(repo.diskUsageKb);
    if (sizeLabel.length > 0) {
        const tag = ` · ${sizeLabel}`;
        if (width + tag.length <= budget) {
            text += tag;
            width += tag.length;
        }
    }
    if (repo.isArchived) {
        const tag = " [archived]";
        if (width + tag.length <= budget) {
            text += tag;
            width += tag.length;
        }
    }
    if (repo.isPrivate) {
        const tag = " [private]";
        if (width + tag.length <= budget) {
            text += tag;
            width += tag.length;
        }
    }
    return { text, width };
}

function formatQueryPrefix(
    state: UIState,
    safeWidth: number,
    theme: ThemePalette,
): { prefix: StyledText | ""; width: number } {
    let rawPrefix = "";
    if (state.localOnly && state.query.length > 0) {
        rawPrefix = ` [local] /${state.query}`;
    } else if (state.localOnly) {
        rawPrefix = " [local]";
    } else if (state.query.length > 0) {
        rawPrefix = ` /${state.query}`;
    }
    if (rawPrefix.length === 0) {
        return { prefix: "", width: 0 };
    }
    const maxPrefixWidth = Math.max(
        MIN_PROMPT_PREFIX_WIDTH,
        Math.floor(safeWidth * 0.35),
    );
    const measured = measureAndTruncate(rawPrefix, maxPrefixWidth - 1);
    const color = state.localOnly ? theme.green : theme.accent;
    return {
        prefix: t`${fg(color)(`${measured.text} `)}`,
        width: measured.width + 1,
    };
}

function styleStatusBanner(
    text: string,
    tone: StatusTone,
    theme: ThemePalette,
): StyledText {
    if (tone === "ok") return t`${fg(theme.green)(text)}`;
    if (tone === "warn") return t`${fg(theme.yellow)(text)}`;
    if (tone === "error") return t`${fg(theme.red)(text)}`;
    return t`${styleMuted(text, theme)}`;
}

function formatSelectedRepoStatus(
    state: UIState,
    selected: StarredRepo,
    remaining: number,
    editorLabel: string,
    theme: ThemePalette,
): StyledText {
    const githubLabel = "[o] github";
    const githubAction = isValidGitHubRepo(selected.owner, selected.name)
        ? link(getGitHubRepoUrl(selected))(fg(theme.accent)(githubLabel))
        : fg(theme.accent)(githubLabel);
    const githubHintWidth = githubLabel.length + 2;

    const localPath = state.localRepos.get(selected.fullName);
    if (localPath) {
        const rawPath = ` ● ${shortenPath(localPath)}`;
        const editorAction = `  [e] ${editorLabel}`;
        const deleteAction = "  [↵] delete";
        const editorWidth = Bun.stringWidth(editorAction) | 0;
        const noGithubWidth = editorWidth + deleteAction.length;
        const fullWidth = noGithubWidth + githubHintWidth;

        if (remaining >= fullWidth + MIN_PROMPT_PREFIX_WIDTH) {
            const available = remaining - fullWidth;
            const badges = fitRepoBadges(
                selected,
                Math.max(0, available - MIN_PROMPT_PREFIX_WIDTH),
            );
            const pathLabel = truncate(rawPath, available - badges.width);
            return t`${fg(theme.green)(pathLabel)}${styleMuted(badges.text, theme)}${bold(fg(theme.accent)(editorAction))}  ${githubAction}${styleMuted(deleteAction, theme)}`;
        }
        if (remaining >= noGithubWidth + 8) {
            const available = remaining - noGithubWidth;
            const badges = fitRepoBadges(
                selected,
                Math.max(0, available - MIN_PROMPT_PREFIX_WIDTH),
            );
            const pathLabel = truncate(rawPath, available - badges.width);
            return t`${fg(theme.green)(pathLabel)}${styleMuted(badges.text, theme)}${bold(fg(theme.accent)(editorAction))}${styleMuted(deleteAction, theme)}`;
        }
        if (remaining >= editorWidth + 6) {
            const pathLabel = truncate(rawPath, remaining - editorWidth);
            return t`${fg(theme.green)(pathLabel)}${bold(fg(theme.accent)(editorAction))}`;
        }
        return t`${fg(theme.green)(truncate(rawPath, remaining))}`;
    }

    const target = tryGetRepoPath(state.config.cloneDir, selected);
    if (!target) {
        return t`${fg(theme.red)(truncate(` invalid repository path: ${selected.fullName}`, remaining))}`;
    }

    const rawCloneHint = ` [↵] clone → ${shortenPath(target)}`;
    if (remaining >= githubHintWidth + 8) {
        const available = remaining - githubHintWidth;
        const badges = fitRepoBadges(
            selected,
            Math.max(0, available - MIN_PROMPT_PREFIX_WIDTH),
        );
        const cloneHint = truncate(rawCloneHint, available - badges.width);
        return t`${styleMuted(cloneHint + badges.text, theme)}  ${githubAction}`;
    }
    return t`${styleMuted(truncate(rawCloneHint, remaining), theme)}`;
}

export function formatPromptBar(
    state: UIState,
    width: number,
    editorLabel: string,
    theme: ThemePalette,
): FormattedPromptBar {
    const safeWidth = Math.max(MIN_LAYOUT_WIDTH, width);

    if (state.mode.kind === "filter") {
        return {
            showInput: true,
            prefix: t`${bold(fg(theme.accent)(" / "))}`,
            status: "",
            placeholder: "filter by owner/repo, language, or description",
        };
    }

    if (state.mode.kind === "config-dir") {
        return {
            showInput: true,
            prefix: t`${bold(fg(theme.accent)(" dir: "))}`,
            status: "",
            placeholder: "~/Downloads",
        };
    }

    if (state.mode.kind === "auth-pat") {
        const patPrefix = " token: ";
        const fullHint = " hidden · ↵ save · esc cancel";
        const shortHint = " ↵ save · esc";
        const remaining = Math.max(0, safeWidth - patPrefix.length);
        const tokenLen = state.mode.token.length;
        let hint = "";
        if (remaining > fullHint.length) {
            hint = fullHint;
        } else if (remaining > shortHint.length) {
            hint = shortHint;
        }
        const bullets = "•".repeat(
            Math.min(tokenLen, Math.max(0, remaining - hint.length)),
        );
        return {
            showInput: false,
            prefix: t`${bold(fg(theme.accent)(patPrefix))}`,
            status:
                tokenLen > 0
                    ? t`${fg(theme.text)(bullets)}${styleMuted(hint, theme)}`
                    : t`${styleMuted(truncate("paste or type token (hidden) · ↵ save · esc cancel", remaining), theme)}`,
            placeholder: "",
        };
    }

    if (state.mode.kind === "confirm-delete") {
        const deletePrefix = " delete ";
        const fullSuffix = "? [y/↵] yes  [n/esc] no";
        const suffix =
            safeWidth >=
            deletePrefix.length + fullSuffix.length + MIN_PROMPT_PREFIX_WIDTH
                ? fullSuffix
                : "? [y/n]";
        const shortTarget = truncate(
            shortenPath(state.mode.targetPath),
            Math.max(0, safeWidth - deletePrefix.length - suffix.length),
        );
        return {
            showInput: false,
            prefix: t`${bold(fg(theme.red)(deletePrefix))}`,
            status: t`${fg(theme.text)(shortTarget)}${fg(theme.red)(suffix)}`,
            placeholder: "",
        };
    }

    if (state.mode.kind === "auth" || state.mode.kind === "auth-device") {
        return { showInput: false, prefix: "", status: "", placeholder: "" };
    }

    const { prefix, width: queryPrefixWidth } = formatQueryPrefix(
        state,
        safeWidth,
        theme,
    );
    const remaining = Math.max(0, safeWidth - queryPrefixWidth);

    if (state.status) {
        const text = truncate(
            ` ${sanitizeRemoteText(state.status.text)}`,
            remaining,
        );
        return {
            showInput: false,
            prefix,
            status: styleStatusBanner(text, state.status.tone, theme),
            placeholder: "",
        };
    }

    const selected = getSelectedRepo(state);
    if (!selected) {
        return { showInput: false, prefix, status: "", placeholder: "" };
    }

    const busyText = state.busyRepos.get(selected.fullName);
    if (busyText) {
        return {
            showInput: false,
            prefix,
            status: t`${fg(theme.yellow)(truncate(` ${sanitizeRemoteText(busyText)}`, remaining))}`,
            placeholder: "",
        };
    }

    return {
        showInput: false,
        prefix,
        status: formatSelectedRepoStatus(
            state,
            selected,
            remaining,
            editorLabel,
            theme,
        ),
        placeholder: "",
    };
}

export function formatFooter(
    state: UIState,
    width: number,
    editorLabel: string,
    theme: ThemePalette,
): StyledText {
    const safeWidth = Math.max(MIN_LAYOUT_WIDTH, width);
    const selected = getSelectedRepo(state);
    const isSelectedCloned = selected
        ? state.localRepos.has(selected.fullName)
        : false;

    let hints: string;
    switch (state.mode.kind) {
        case "filter":
            hints = " ↵ keep · ↑/↓ move · esc clear";
            break;
        case "confirm-delete":
            hints = " y/↵ confirm delete · n/esc cancel";
            break;
        case "config-dir":
            hints = " ↵ save directory · esc cancel";
            break;
        case "auth":
            hints = " 1/g gh · 2/d device · 3/t pat · 4/x logout · esc back";
            break;
        case "auth-pat":
            hints = " ↵ save token to keychain · esc cancel";
            break;
        case "auth-device":
            hints = " waiting for GitHub · esc cancel";
            break;
        default: {
            const localHint = state.localOnly ? "l all" : "l local";
            hints = isSelectedCloned
                ? ` ↑/↓ move · e ${editorLabel} · u pull · o github · y copy · ↵/␣ delete · / filter · ${localHint} · s sort · c dir · p proto · a auth · q quit`
                : ` ↑/↓ move · ↵/␣ clone · o github · y copy · / filter · ${localHint} · s sort · c dir · p proto · a auth · q quit`;
            break;
        }
    }

    return t`${styleMuted(padToWidth(hints, safeWidth, "end"), theme)}`;
}
