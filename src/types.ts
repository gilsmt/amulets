export interface StarredRepo {
    readonly fullName: string;
    readonly owner: string;
    readonly name: string;
    readonly description: string;
    readonly language: string;
    readonly stars: number;
    readonly isPrivate: boolean;
    readonly isFork: boolean;
    readonly isArchived: boolean;
    readonly pushedAt: string;
    readonly starredAt: string;
    readonly cloneUrl: string;
    readonly sshUrl: string;
}

export type AuthSource = "env" | "gh" | "keychain";

export interface AuthSession {
    readonly token: string;
    readonly login: string;
    readonly source: AuthSource;
}

export interface AppConfig {
    cloneDir: string;
    protocol: "https" | "ssh";
    shallow: boolean;
    clientId?: string;
}

export interface StarCache {
    readonly version: 1;
    readonly login: string;
    readonly fetchedAt: string;
    readonly totalCount: number;
    readonly repos: StarredRepo[];
}

export interface DeviceCode {
    readonly deviceCode: string;
    readonly userCode: string;
    readonly verificationUri: string;
    readonly expiresIn: number;
    readonly interval: number;
}

export type HistoryAction = "cloned" | "opened" | "browser" | "deleted";

export interface HistoryEntry {
    readonly repo: string;
    readonly action: HistoryAction;
    readonly at: string;
    readonly path?: string;
}
