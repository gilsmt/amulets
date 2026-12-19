import { afterEach, describe, expect, test } from "bun:test";
import { readEnvToken } from "../src/auth.ts";

describe("readEnvToken", () => {
    const prevGithubToken = process.env.GITHUB_TOKEN;
    const prevGhToken = process.env.GH_TOKEN;

    afterEach(() => {
        if (prevGithubToken === undefined) {
            delete process.env.GITHUB_TOKEN;
        } else {
            process.env.GITHUB_TOKEN = prevGithubToken;
        }
        if (prevGhToken === undefined) {
            delete process.env.GH_TOKEN;
        } else {
            process.env.GH_TOKEN = prevGhToken;
        }
    });

    test("falls back to GH_TOKEN when GITHUB_TOKEN is blank", () => {
        process.env.GITHUB_TOKEN = "   ";
        process.env.GH_TOKEN = "gh-fallback-token";
        expect(readEnvToken()).toBe("gh-fallback-token");
    });

    test("prefers GITHUB_TOKEN when both are non-empty", () => {
        process.env.GITHUB_TOKEN = "primary-token";
        process.env.GH_TOKEN = "secondary-token";
        expect(readEnvToken()).toBe("primary-token");
    });

    test("returns null when both are blank or unset", () => {
        process.env.GITHUB_TOKEN = "";
        process.env.GH_TOKEN = "  ";
        expect(readEnvToken()).toBeNull();
    });
});
