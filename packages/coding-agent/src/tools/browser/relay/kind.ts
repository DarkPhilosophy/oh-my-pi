/**
 * Browser relay mode: drive the user's own Chrome tabs through the local CDP
 * relay (sibling `server.ts`/`bridge.ts`), which the omp extension's native
 * host serves while Chrome runs (`native-relay.ts`; installed via
 * `omp browser-relay install`). The relay impersonates Chrome's CDP discovery
 * endpoint, so beyond kind resolution the entire connected-browser machinery
 * (registry, tab supervisor, tab workers) applies unchanged.
 * Firefox-family browsers connect directly to an existing WebDriver BiDi endpoint.
 */
import type { RelayBrowserPreference } from "../settings";
import { discoverRelayEndpoints } from "./discovery";
import { parseFlag } from "@oh-my-pi/pi-utils";
import { DEFAULT_FIREFOX_BIDI_URL, validateFirefoxWebSocketUrl } from "./firefox";

export type RelayBrowser = RelayBrowserPreference | "firefox";

/** Browser kind selecting the Chromium extension relay. */
export interface RelayKind {
	kind: "relay";
	cdpUrl: string;
	windowsInstance?: string;
}

/** Browser kind selecting a Firefox-family WebDriver BiDi endpoint. */
export interface FirefoxRelayKind {
	kind: "firefox-relay";
	webSocketUrl: string;
}

/** Default endpoint of the `omp-browser-relay` CLI. */
export const DEFAULT_RELAY_URL = "http://127.0.0.1:9224";
/** Whether `cdpUrl` names this machine; a browser behind any other endpoint may be on another OS. */
export function isLoopbackRelayUrl(cdpUrl: string): boolean {
	try {
		const { hostname } = new URL(cdpUrl);
		return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]" || hostname === "::1";
	} catch {
		return false;
	}
}

/**
 * Whether the relay is the session's only browser (`PI_BROWSER_RELAY=only`), as for a session the
 * extension's native host started from Chrome's side panel: every open, a subagent's included, drives the
 * user's Chrome, and no `app` other than `"relay"` is accepted.
 */
export function isRelayOnly(env: Record<string, string | undefined> = process.env): boolean {
	return env.PI_BROWSER_RELAY?.trim().toLowerCase() === "only";
}

export interface ResolveRelayKindOptions {
	/** `browser.relay` setting; `PI_BROWSER_RELAY=0|1|only` overrides it. */
	settingEnabled?: boolean;
	/** Selected relay browser; omitted preserves Chromium behavior. */
	browser?: RelayBrowser;
	/** Optional relay URL: HTTP for Chromium (otherwise discovered), WebSocket for Firefox. */
	url?: string;
}

/**
 * Select the relay without probing the filesystem, or return null when disabled.
 * Mirrors `resolveCmuxKind`: the setting opts in, the env var is the final
 * override in both directions.
 */
export function selectRelayKind(
	options?: ResolveRelayKindOptions | null,
	env: Record<string, string | undefined> = process.env,
): RelayKind | FirefoxRelayKind | null {
	if (!isRelayOnly(env) && !parseFlag(env.PI_BROWSER_RELAY, options?.settingEnabled ?? false)) {
		return null;
	}
	const url = options?.url?.trim();
	if (!isRelayOnly(env) && options?.browser === "firefox") {
		return { kind: "firefox-relay", webSocketUrl: validateFirefoxWebSocketUrl(url || DEFAULT_FIREFOX_BIDI_URL) };
	}
	return { kind: "relay", cdpUrl: url ?? "" };
}

/** Resolve a selected Chromium relay's endpoint when an operation needs it. */
export async function resolveRelayEndpoint(kind: RelayKind): Promise<RelayKind> {
	const url = kind.cdpUrl || (await discoverRelayEndpoints())[0] || "";
	return { ...kind, cdpUrl: url.replace(/\/+$/, "") };
}

export async function resolveRelayKind(
	options?: ResolveRelayKindOptions | null,
	env: Record<string, string | undefined> = process.env,
): Promise<RelayKind | FirefoxRelayKind | null> {
	const kind = selectRelayKind(options, env);
	return kind?.kind === "relay" ? resolveRelayEndpoint(kind) : kind;
}
