import type { RecentSessionInfo } from "../../../session/session-listing";

/**
 * Background self-update activity shown after the welcome banner's version
 * label: `updating` while a newer `version` downloads (`fraction` once bytes
 * are counted) or installs, `ready` once the next launch starts it, `failed`
 * when the attempt stopped.
 */
export type VersionUpdate =
	| { phase: "updating"; version: string; fraction?: number }
	| { phase: "ready"; version: string }
	| { phase: "failed"; version: string };

/** Project metadata the welcome painter shows below the lockup. */
export interface WelcomeModelIdentity {
	readonly modelName: string;
	readonly providerName: string;
}

export interface WelcomeLspServerInfo {
	readonly name: string;
	readonly status: "ready" | "error" | "connecting" | "available";
	readonly fileTypes: readonly string[];
}

/** The welcome screen never needs the path used by the session picker. */
export type WelcomeRecentSession = Pick<RecentSessionInfo, "name" | "timeAgo">;

/** Metadata rows reserved below the welcome lockup for each section. */
export const WELCOME_METADATA_LIMIT = 4;
