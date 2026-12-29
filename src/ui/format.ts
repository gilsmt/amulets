import { bold, dim, fg, link, t, type StyledText } from "@opentui/core";
import { shortenPath } from "../fs.ts";
import { tryGetRepoPath } from "../git.ts";
import { getGitHubRepoUrl, type StarredRepo } from "../github.ts";
import { getSelectedRepo, type UIState } from "./state.ts";
import type { ThemePalette } from "./theme.ts";

export const MIN_LAYOUT_WIDTH = 1;

const MIN_PROMPT_PREFIX_WIDTH = 10;
const MIN_ROW_DESC_WIDTH = 40;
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

function isControlChar(code: number): boolean {
    return (
        (code < 0x20 && (code < 0x09 || code > 0x0d)) ||
        (code >= 0x7f && code <= 0x9f)
    );
}

// Strip ANSI/OSC/DCS terminal escapes and non-whitespace control bytes while preserving ECMAScript whitespace normalization.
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
        if (!isControlChar(stripped.charCodeAt(i))) {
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

function tryGetGitHubRepoUrl(
    repo: Pick<StarredRepo, "owner" | "name">,
): string | null {
    try {
        return getGitHubRepoUrl(repo);
    } catch {
        return null;
    }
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

    const leftText = ` amulets · ${userPart}`;
    const leftWidth = Bun.stringWidth(leftText) | 0;
    if (leftWidth > safeWidth) {
        const brandPrefixWidth = 11;
        if (safeWidth <= brandPrefixWidth) {
            return t`${bold(fg(theme.accent)(truncate(leftText, safeWidth)))}`;
        }
        const truncatedUser = truncate(userPart, safeWidth - brandPrefixWidth);
        return t`${bold(fg(theme.accent)(" amulets"))}${styleMuted(" · ", theme)}${fg(state.session ? theme.green : theme.yellow)(truncatedUser)}`;
    }

    const rightText = ` ${countPart} ★ · ${localPart}${sortPart} · ${dirPart} `;
    const availableRight = safeWidth - leftWidth;
    if (availableRight < 5) {
        return t`${bold(fg(theme.accent)(" amulets"))}${styleMuted(" · ", theme)}${fg(state.session ? theme.green : theme.yellow)(userPart)}`;
    }
    const rightMeasured = measureAndTruncate(rightText, availableRight);
    const spacer =
        availableRight > rightMeasured.width
            ? " ".repeat(availableRight - rightMeasured.width)
            : "";

    return t`${bold(fg(theme.accent)(" amulets"))}${styleMuted(" · ", theme)}${fg(state.session ? theme.green : theme.yellow)(userPart)}${styleMuted(spacer + rightMeasured.text, theme)}`;
}

export function formatRow(
    repo: StarredRepo,
    opts: FormatRowOptions,
): StyledText {
    const { isSelected, isCloned, isBusy, width, theme } = opts;
    const safeWidth = Math.max(MIN_LAYOUT_WIDTH, width);
    const cursor = isSelected ? "❯ " : "  ";
    const marker = isBusy ? "◌ " : isCloned ? "● " : "  ";
    const markerColor = isBusy
        ? theme.yellow
        : isCloned
          ? theme.green
          : theme.muted;

    const fixedPrefix = 4;
    if (safeWidth < fixedPrefix) {
        const compact = truncate(`${cursor}${marker}`, safeWidth);
        return isSelected
            ? t`${fg(theme.accent)(compact)}`
            : t`${styleMuted(compact, theme)}`;
    }

    const showLang = safeWidth >= 64;
    const showStars = safeWidth >= 50;
    const showDesc = safeWidth >= MIN_ROW_DESC_WIDTH;
    const langWidth = showLang ? 12 : 0;
    const starsWidth = showStars ? 7 : 0;
    const availableForName = Math.max(
        0,
        safeWidth - fixedPrefix - langWidth - starsWidth,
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
              safeWidth -
                  fixedPrefix -
                  nameWidth -
                  langWidth -
                  starsWidth -
                  gaps,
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
        isSelected && safeWidth > usedWidth
            ? " ".repeat(safeWidth - usedWidth)
            : "";

    const cursorSpan = isSelected
        ? fg(theme.accent)(cursor)
        : styleMuted(cursor, theme);
    const nameSpan = isSelected
        ? bold(fg(theme.text)(nameCol))
        : fg(theme.text)(nameCol);

    return t`${cursorSpan}${fg(markerColor)(marker)}${nameSpan}${styleMuted(langCol, theme)}${fg(theme.yellow)(starsCol)}${dim(styleMuted(descCol + trailingPad, theme))}`;
}

function compactStaticLines(
    lines: Array<string | StyledText>,
    listHeight?: number,
): Array<string | StyledText> {
    if (listHeight === undefined || lines.length <= listHeight) {
        return lines;
    }
    const compact: Array<string | StyledText> = [];
    for (const line of lines) {
        if (line !== "") compact.push(line);
    }
    return compact;
}

export function formatStaticView(
    state: UIState,
    theme: ThemePalette,
    listHeight?: number,
): Array<string | StyledText> | null {
    if (state.mode.kind === "auth") {
        const ghLabel = state.mode.checkingGh
            ? styleMuted("checking gh…", theme)
            : state.mode.ghToken
              ? fg(theme.green)("gh detected")
              : styleMuted("gh not found", theme);
        const deviceLabel = state.mode.hasClientId
            ? fg(theme.green)("client_id configured")
            : fg(theme.yellow)("set AMULETS_GITHUB_CLIENT_ID");
        return compactStaticLines(
            [
                "",
                t`  ${bold(fg(theme.accent)("GitHub Authentication"))}`,
                "",
                t`  ${fg(theme.text)("Current:")} ${state.session ? fg(theme.green)(`@${state.session.login} (${state.session.source})`) : fg(theme.yellow)("not signed in")}`,
                "",
                t`  ${bold(fg(theme.text)("[1 / g]"))} ${fg(theme.text)("Use GitHub CLI token (")}${ghLabel}${fg(theme.text)(")")}`,
                t`  ${bold(fg(theme.text)("[2 / d]"))} ${fg(theme.text)("OAuth Device Flow (")}${deviceLabel}${fg(theme.text)(")")}`,
                t`  ${bold(fg(theme.text)("[3 / t]"))} ${fg(theme.text)("Enter Personal Access Token (saved in OS Keychain)")}`,
                t`  ${bold(fg(theme.text)("[4 / x]"))} ${fg(theme.text)("Sign out (remove stored Keychain token)")}`,
                "",
                t`  ${styleMuted("Esc to cancel", theme)}`,
            ],
            listHeight,
        );
    }

    if (state.mode.kind === "auth-device") {
        const uri = state.mode.device.verificationUri;
        return compactStaticLines(
            [
                "",
                t`  ${bold(fg(theme.accent)("GitHub Device Flow"))}`,
                "",
                t`  ${fg(theme.text)("1. Open:")}  ${link(uri)(bold(fg(theme.text)(uri)))}`,
                t`  ${fg(theme.text)("2. Code:")}  ${bold(fg(theme.green)(sanitizeRemoteText(state.mode.device.userCode)))}`,
                "",
                t`  ${styleMuted("Waiting for browser authorization… (Esc to cancel)", theme)}`,
            ],
            listHeight,
        );
    }

    if (!state.session && state.repos.length === 0) {
        return compactStaticLines(
            [
                "",
                t`  ${bold(fg(theme.yellow)("Not signed in to GitHub."))}`,
                "",
                t`  ${fg(theme.text)("Press")} ${bold(fg(theme.accent)("a"))} ${fg(theme.text)("to authenticate via gh CLI, Device Flow, or PAT.")}`,
            ],
            listHeight,
        );
    }

    if (state.filteredIndices.length === 0) {
        const message =
            state.sync && state.repos.length === 0
                ? "Fetching starred repositories…"
                : state.localOnly && state.query.length > 0
                  ? `No local repositories match "${state.query}" (press l for all)`
                  : state.localOnly
                    ? "No local repositories cloned yet (press l for all)"
                    : state.query.length > 0
                      ? `No starred repositories match "${state.query}"`
                      : "No starred repositories found.";
        return compactStaticLines(
            ["", t`  ${styleMuted(message, theme)}`],
            listHeight,
        );
    }

    return null;
}

export function formatPromptBar(
    state: UIState,
    width: number,
    editorLabel: string,
    theme: ThemePalette,
): FormattedPromptBar {
    const safeWidth = Math.max(MIN_LAYOUT_WIDTH, width);

    if (state.mode.kind === "filter") {
        const prefixText = safeWidth >= 4 ? " / " : "/";
        return {
            showInput: true,
            prefix: t`${bold(fg(theme.accent)(prefixText))}`,
            status: "",
            placeholder: "filter by owner/repo, language, or description",
        };
    }

    if (state.mode.kind === "config-dir") {
        const prefixText = safeWidth >= 10 ? " dir: " : " : ";
        return {
            showInput: true,
            prefix: t`${bold(fg(theme.accent)(truncate(prefixText, safeWidth)))}`,
            status: "",
            placeholder: "~/Downloads",
        };
    }

    if (state.mode.kind === "auth-pat") {
        const prefixText =
            safeWidth >= 16 ? " token: " : safeWidth >= 10 ? " tok: " : "";
        const prefixWidth = prefixText.length;
        const remaining = Math.max(0, safeWidth - prefixWidth);
        const tokenLen = state.mode.token.length;
        const fullHint = " hidden · ↵ save · esc cancel";
        const shortHint = " ↵ save · esc";
        const hint =
            remaining >= fullHint.length + 1
                ? fullHint
                : remaining >= shortHint.length + 1
                  ? shortHint
                  : "";
        const maxBullets = Math.max(0, remaining - hint.length);
        const bullets = "•".repeat(Math.min(tokenLen, maxBullets));
        return {
            showInput: false,
            prefix: prefixText ? t`${bold(fg(theme.accent)(prefixText))}` : "",
            status:
                tokenLen > 0
                    ? t`${fg(theme.text)(bullets)}${styleMuted(hint, theme)}`
                    : t`${styleMuted(truncate("paste or type token (hidden) · ↵ save · esc cancel", remaining), theme)}`,
            placeholder: "",
        };
    }

    if (state.mode.kind === "confirm-delete") {
        const prefixText =
            safeWidth >= 20 ? " delete " : safeWidth >= 12 ? " del " : "";
        const remaining = Math.max(0, safeWidth - prefixText.length);
        const fullSuffix = "? [y/↵] yes  [n/esc] no";
        const shortSuffix = "? [y/n]";
        const targetText = shortenPath(state.mode.targetPath);
        let status: StyledText;
        if (remaining >= fullSuffix.length + 8) {
            const shortTarget = truncate(
                targetText,
                remaining - fullSuffix.length,
            );
            status = t`${fg(theme.text)(shortTarget)}${fg(theme.red)(fullSuffix)}`;
        } else if (remaining >= shortSuffix.length + 4) {
            const shortTarget = truncate(
                targetText,
                remaining - shortSuffix.length,
            );
            status = t`${fg(theme.text)(shortTarget)}${fg(theme.red)(shortSuffix)}`;
        } else {
            status = t`${fg(theme.red)(truncate(`${targetText}? y/n`, remaining))}`;
        }
        return {
            showInput: false,
            prefix: prefixText ? t`${bold(fg(theme.red)(prefixText))}` : "",
            status,
            placeholder: "",
        };
    }

    if (state.mode.kind === "auth" || state.mode.kind === "auth-device") {
        return { showInput: false, prefix: "", status: "", placeholder: "" };
    }

    let queryPrefix = "";
    let queryPrefixWidth = 0;
    const rawPrefix =
        state.localOnly && state.query.length > 0
            ? ` [local] /${state.query}`
            : state.localOnly
              ? " [local]"
              : state.query.length > 0
                ? ` /${state.query}`
                : "";
    if (rawPrefix.length > 0 && safeWidth >= 10) {
        const maxPrefixWidth = Math.min(
            safeWidth - 1,
            Math.max(4, Math.floor(safeWidth * 0.35)),
        );
        const measured = measureAndTruncate(rawPrefix, maxPrefixWidth - 1);
        queryPrefix = `${measured.text} `;
        queryPrefixWidth = measured.width + 1;
    }
    const prefix = queryPrefix
        ? t`${fg(state.localOnly ? theme.green : theme.accent)(queryPrefix)}`
        : "";
    const remaining = Math.max(0, safeWidth - queryPrefixWidth);

    if (state.status) {
        const text = truncate(
            ` ${sanitizeRemoteText(state.status.text)}`,
            remaining,
        );
        const styled =
            state.status.tone === "ok"
                ? fg(theme.green)(text)
                : state.status.tone === "warn"
                  ? fg(theme.yellow)(text)
                  : state.status.tone === "error"
                    ? fg(theme.red)(text)
                    : styleMuted(text, theme);
        return {
            showInput: false,
            prefix,
            status: t`${styled}`,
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

    const fitBadges = (budget: number): { text: string; width: number } => {
        let text = "";
        let used = 0;
        const sizeLabel = formatDiskUsage(selected.diskUsageKb);
        if (sizeLabel.length > 0) {
            const tag = ` · ${sizeLabel}`;
            if (used + tag.length <= budget) {
                text += tag;
                used += tag.length;
            }
        }
        if (selected.isArchived) {
            const tag = " [archived]";
            if (used + tag.length <= budget) {
                text += tag;
                used += tag.length;
            }
        }
        if (selected.isPrivate) {
            const tag = " [private]";
            if (used + tag.length <= budget) {
                text += tag;
                used += tag.length;
            }
        }
        return { text, width: used };
    };

    const githubUrl = tryGetGitHubRepoUrl(selected);
    const githubAction = githubUrl
        ? link(githubUrl)(fg(theme.accent)("[o] github"))
        : fg(theme.accent)("[o] github");

    const localPath = state.localRepos.get(selected.fullName);
    if (localPath) {
        const rawPath = ` ● ${shortenPath(localPath)}`;
        const editorAction = `  [e] ${editorLabel}`;
        const deleteAction = "  [↵] delete";
        const githubHint = "  [o] github";
        const fullWidth =
            Bun.stringWidth(editorAction + githubHint + deleteAction) | 0;
        const noGithubWidth = Bun.stringWidth(editorAction + deleteAction) | 0;
        const editorOnlyWidth = Bun.stringWidth(editorAction) | 0;

        if (remaining >= fullWidth + MIN_PROMPT_PREFIX_WIDTH) {
            const available = remaining - fullWidth;
            const badges = fitBadges(
                Math.max(0, available - MIN_PROMPT_PREFIX_WIDTH),
            );
            const pathLabel = truncate(rawPath, available - badges.width);
            return {
                showInput: false,
                prefix,
                status: t`${fg(theme.green)(pathLabel)}${styleMuted(badges.text, theme)}  ${bold(fg(theme.accent)(`[e] ${editorLabel}`))}  ${githubAction}  ${styleMuted("[↵] delete", theme)}`,
                placeholder: "",
            };
        }
        if (remaining >= noGithubWidth + 8) {
            const available = remaining - noGithubWidth;
            const badges = fitBadges(
                Math.max(0, available - MIN_PROMPT_PREFIX_WIDTH),
            );
            const pathLabel = truncate(rawPath, available - badges.width);
            return {
                showInput: false,
                prefix,
                status: t`${fg(theme.green)(pathLabel)}${styleMuted(badges.text, theme)}  ${bold(fg(theme.accent)(`[e] ${editorLabel}`))}  ${styleMuted("[↵] delete", theme)}`,
                placeholder: "",
            };
        }
        if (remaining >= editorOnlyWidth + 6) {
            const pathLabel = truncate(rawPath, remaining - editorOnlyWidth);
            return {
                showInput: false,
                prefix,
                status: t`${fg(theme.green)(pathLabel)}  ${bold(fg(theme.accent)(`[e] ${editorLabel}`))}`,
                placeholder: "",
            };
        }
        return {
            showInput: false,
            prefix,
            status: t`${fg(theme.green)(truncate(rawPath, remaining))}`,
            placeholder: "",
        };
    }

    const target = tryGetRepoPath(state.config.cloneDir, selected);
    if (!target) {
        return {
            showInput: false,
            prefix,
            status: t`${fg(theme.red)(truncate(` invalid repository path: ${selected.fullName}`, remaining))}`,
            placeholder: "",
        };
    }

    const rawCloneHint = ` [↵] clone → ${shortenPath(target)}`;
    const githubHint = "  [o] github";
    const githubHintWidth = Bun.stringWidth(githubHint) | 0;
    if (remaining >= githubHintWidth + 8) {
        const available = remaining - githubHintWidth;
        const badges = fitBadges(
            Math.max(0, available - MIN_PROMPT_PREFIX_WIDTH),
        );
        const cloneHint = truncate(rawCloneHint, available - badges.width);
        return {
            showInput: false,
            prefix,
            status: t`${styleMuted(cloneHint + badges.text, theme)}  ${githubAction}`,
            placeholder: "",
        };
    }
    return {
        showInput: false,
        prefix,
        status: t`${styleMuted(truncate(rawCloneHint, remaining), theme)}`,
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
