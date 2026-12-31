import { RGBA, type TerminalColors } from "@opentui/core";

export interface ThemePalette {
    readonly text: RGBA;
    readonly muted: RGBA;
    readonly accent: RGBA;
    readonly green: RGBA;
    readonly yellow: RGBA;
    readonly red: RGBA;
    readonly chromeBg: RGBA;
    readonly rowBg: RGBA;
    readonly selectedBg: RGBA;
    readonly hasSurfaceTint: boolean;
}

type Rgb = readonly [number, number, number];

const HEX_COLOR_RE = /^[0-9a-fA-F]{6}$/;
const TRANSPARENT = RGBA.fromInts(0, 0, 0, 0);

function parseHexRgb(hex: string | null | undefined): Rgb | null {
    if (!hex) return null;
    const clean = hex.startsWith("#") ? hex.slice(1) : hex;
    if (!HEX_COLOR_RE.test(clean)) return null;
    return [
        Number.parseInt(clean.slice(0, 2), 16),
        Number.parseInt(clean.slice(2, 4), 16),
        Number.parseInt(clean.slice(4, 6), 16),
    ];
}

function toRgba(rgb: Rgb): RGBA {
    return RGBA.fromInts(rgb[0], rgb[1], rgb[2]);
}

function indexedColor(slot: number, hex: string | null | undefined): RGBA {
    const rgb = parseHexRgb(hex);
    return RGBA.fromIndex(slot, rgb ? toRgba(rgb) : undefined);
}

function mixRgb(a: Rgb, b: Rgb, weightB: number): Rgb {
    const weightA = 1 - weightB;
    return [
        Math.round(a[0] * weightA + b[0] * weightB),
        Math.round(a[1] * weightA + b[1] * weightB),
        Math.round(a[2] * weightA + b[2] * weightB),
    ];
}

function channelLuminance(c: number): number {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(rgb: Rgb): number {
    return (
        0.2126 * channelLuminance(rgb[0]) +
        0.7152 * channelLuminance(rgb[1]) +
        0.0722 * channelLuminance(rgb[2])
    );
}

function contrastRatio(a: Rgb, b: Rgb): number {
    const la = relativeLuminance(a);
    const lb = relativeLuminance(b);
    const lighter = Math.max(la, lb);
    const darker = Math.min(la, lb);
    return (lighter + 0.05) / (darker + 0.05);
}

function pickMutedRgb(fgRgb: Rgb, bgRgb: Rgb, chromeRgb: Rgb): Rgb {
    const maxWeight = 0.45;
    const minContrast = 3;
    const candidate = mixRgb(fgRgb, bgRgb, maxWeight);
    if (contrastRatio(candidate, chromeRgb) >= minContrast) {
        return candidate;
    }
    let lo = 0;
    let hi = maxWeight;
    for (let i = 0; i < 6; i++) {
        const mid = (lo + hi) / 2;
        if (
            contrastRatio(mixRgb(fgRgb, bgRgb, mid), chromeRgb) >= minContrast
        ) {
            lo = mid;
        } else {
            hi = mid;
        }
    }
    return mixRgb(fgRgb, bgRgb, lo);
}

function pickSelectedBg(
    bgRgb: Rgb,
    fgRgb: Rgb,
    mutedRgb: Rgb,
    highlightHex: string | null | undefined,
): RGBA {
    const highlightRgb = parseHexRgb(highlightHex);
    if (
        highlightRgb &&
        contrastRatio(highlightRgb, fgRgb) >= 4.5 &&
        contrastRatio(highlightRgb, mutedRgb) >= 2.5 &&
        contrastRatio(highlightRgb, bgRgb) >= 1.15
    ) {
        return toRgba(highlightRgb);
    }
    return toRgba(mixRgb(bgRgb, fgRgb, 0.13));
}

export function isNoColorEnabled(
    env: NodeJS.ProcessEnv = process.env,
): boolean {
    const noColor = env.NO_COLOR;
    if (noColor !== undefined && noColor !== "") {
        return true;
    }
    return env.FORCE_COLOR === "0";
}

// Use ANSI indexed slots (SGR 38;5;n) and default foreground (SGR 39) so colors match light and dark themes on the first frame.
export function buildThemePalette(
    colors?: Partial<TerminalColors> | null,
    env: NodeJS.ProcessEnv = process.env,
): ThemePalette {
    if (isNoColorEnabled(env)) {
        const text = RGBA.defaultForeground();
        return {
            text,
            muted: text,
            accent: text,
            green: text,
            yellow: text,
            red: text,
            chromeBg: TRANSPARENT,
            rowBg: TRANSPARENT,
            selectedBg: TRANSPARENT,
            hasSurfaceTint: false,
        };
    }

    const palette = colors?.palette ?? [];
    const fgRgb = parseHexRgb(colors?.defaultForeground);
    const bgRgb = parseHexRgb(colors?.defaultBackground);

    const text = RGBA.defaultForeground(fgRgb ? toRgba(fgRgb) : undefined);
    const accent = indexedColor(6, palette[6]);
    const green = indexedColor(2, palette[2]);
    const yellow = indexedColor(3, palette[3]);
    const red = indexedColor(1, palette[1]);

    if (fgRgb && bgRgb && contrastRatio(fgRgb, bgRgb) >= 2) {
        const chromeRgb = mixRgb(bgRgb, fgRgb, 0.06);
        const mutedRgb = pickMutedRgb(fgRgb, bgRgb, chromeRgb);
        return {
            text,
            muted: toRgba(mutedRgb),
            accent,
            green,
            yellow,
            red,
            chromeBg: toRgba(chromeRgb),
            rowBg: TRANSPARENT,
            selectedBg: pickSelectedBg(
                bgRgb,
                fgRgb,
                mutedRgb,
                colors?.highlightBackground,
            ),
            hasSurfaceTint: true,
        };
    }

    return {
        text,
        muted: text,
        accent,
        green,
        yellow,
        red,
        chromeBg: TRANSPARENT,
        rowBg: TRANSPARENT,
        selectedBg: TRANSPARENT,
        hasSurfaceTint: false,
    };
}
