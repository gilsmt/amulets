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

export interface DeviceCodeResponse {
    readonly device_code: string;
    readonly user_code: string;
    readonly verification_uri: string;
    readonly expires_in: number;
    readonly interval: number;
}
