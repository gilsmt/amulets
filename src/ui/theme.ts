import { RGBA, type ColorInput, type TerminalColors } from "@opentui/core";

export interface ThemePalette {
    readonly text: RGBA;
    readonly muted: RGBA;
    readonly accent: RGBA;
    readonly green: RGBA;
    readonly yellow: RGBA;
    readonly red: RGBA;
    readonly chromeBg: ColorInput;
    readonly rowBg: ColorInput;
    readonly selectedBg: ColorInput;
    readonly hasSurfaceTint: boolean;
}

type Rgb = readonly [number, number, number];

const HEX_COLOR_RE = /^[0-9a-fA-F]{6}$/;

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

function mixRgb(a: Rgb, b: Rgb, weightB: number): RGBA {
    const weightA = 1 - weightB;
    return RGBA.fromInts(
        Math.round(a[0] * weightA + b[0] * weightB),
        Math.round(a[1] * weightA + b[1] * weightB),
        Math.round(a[2] * weightA + b[2] * weightB),
    );
}

function channelLuminance(c: number): number {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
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

function pickSelectedBg(
    bgRgb: Rgb,
    fgRgb: Rgb,
    highlightHex: string | null | undefined,
): RGBA {
    const highlightRgb = parseHexRgb(highlightHex);
    if (
        highlightRgb &&
        contrastRatio(highlightRgb, fgRgb) >= 4.5 &&
        contrastRatio(highlightRgb, bgRgb) >= 1.15
    ) {
        return RGBA.fromInts(highlightRgb[0], highlightRgb[1], highlightRgb[2]);
    }
    return mixRgb(bgRgb, fgRgb, 0.13);
}

export function isNoColorEnabled(
    env: NodeJS.ProcessEnv = process.env,
): boolean {
    const value = env.NO_COLOR;
    return value !== undefined && value !== "";
}

/**
 * Uses ANSI indexed slots (SGR 38;5;n) and the terminal default foreground
 * (SGR 39) so colors match light and dark themes on the first frame.
 * When the terminal reports OSC 4/10/11/17 colors, derives chrome and
 * selection tints from its foreground and background.
 */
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
            chromeBg: "transparent",
            rowBg: "transparent",
            selectedBg: "transparent",
            hasSurfaceTint: false,
        };
    }

    const palette = colors?.palette ?? [];
    const fgHex = colors?.defaultForeground ?? undefined;
    const bgHex = colors?.defaultBackground ?? undefined;
    const fgRgb = parseHexRgb(fgHex);
    const bgRgb = parseHexRgb(bgHex);

    const text = RGBA.defaultForeground(fgHex);
    const accent = RGBA.fromIndex(6, palette[6] ?? undefined);
    const green = RGBA.fromIndex(2, palette[2] ?? undefined);
    const yellow = RGBA.fromIndex(3, palette[3] ?? undefined);
    const red = RGBA.fromIndex(1, palette[1] ?? undefined);

    if (fgRgb && bgRgb) {
        return {
            text,
            muted: mixRgb(fgRgb, bgRgb, 0.45),
            accent,
            green,
            yellow,
            red,
            chromeBg: mixRgb(bgRgb, fgRgb, 0.06),
            rowBg: "transparent",
            selectedBg: pickSelectedBg(
                bgRgb,
                fgRgb,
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
        chromeBg: "transparent",
        rowBg: "transparent",
        selectedBg: "transparent",
        hasSurfaceTint: false,
    };
}
