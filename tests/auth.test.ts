import { describe, expect, test } from "bun:test";
import { readEnvToken } from "../src/auth.ts";

describe("readEnvToken", () => {
    test("falls back to GH_TOKEN when GITHUB_TOKEN is blank", () => {
        expect(
            readEnvToken({
                GITHUB_TOKEN: "   ",
                GH_TOKEN: "gh-fallback-token",
            }),
        ).toBe("gh-fallback-token");
    });

    test("prefers GITHUB_TOKEN when both are non-empty", () => {
        expect(
            readEnvToken({
                GITHUB_TOKEN: "primary-token",
                GH_TOKEN: "secondary-token",
            }),
        ).toBe("primary-token");
    });

    test("returns null when both are blank or unset", () => {
        expect(readEnvToken({ GITHUB_TOKEN: "", GH_TOKEN: "  " })).toBeNull();
        expect(readEnvToken({})).toBeNull();
    });
});
