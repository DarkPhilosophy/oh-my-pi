import type { StatusLineHost, StatusLineSession } from "./view-model/status-line/host";
import type { Settings } from "../config/settings";
import type { AgentSession } from "../session/agent-session";
import { getSessionCompactionBoundaries } from "../session/context-usage-runtime";
import { claimResetExpiryNotice, classifyResetExpiry } from "../session/reset-expiry";
import { limitMatchesActiveAccount, sessionActiveAccount } from "../slash-commands/helpers/active-oauth-account";
import { resolveActiveRepoContextSync } from "../utils/active-repo-context";
import { GH_COMMAND_TIMEOUT_MS, github } from "../utils/github";
import { calculateTokensPerSecond } from "../utils/token-rate";

import {
	cfgGitEnabled,
	cfgGitChildRepoDiscovery,
	cfgStatusLineCompactThinkingLevel,
	cfgStatusLineContextLine,
	cfgStatusLineLeftSegments,
	cfgStatusLinePreset,
	cfgStatusLineRightSegments,
	cfgStatusLineSegmentOptions,
	cfgStatusLineSeparator,
	cfgStatusLineSessionAccent,
	cfgStatusLineShowHookStatus,
	cfgStatusLineTransparent,
	cfgTuiCodexResetFireworks,
} from "./settings";
import { cfgGoalStatusInFooter } from "../goals/settings";
import { usageRefreshIntervalMs } from "../config/model-settings";

/**
 * Session capabilities the host consults beyond the display subset. Every
 * field is optional so display-only sessions (collab guest replicas, test
 * fixtures) still render; a live `AgentSession` satisfies it structurally.
 */
export type StatusLineHostSession = StatusLineSession &
	Partial<Pick<AgentSession, "settings" | "modelRegistry" | "sessionId" | "fetchUsageReports">>;

/** Application policy and runtime services consumed by the portable status renderer. */
export function createStatusLineHost(source: Settings): StatusLineHost<StatusLineHostSession> {
	return {
		getSettings: () => ({
			preset: cfgStatusLinePreset.get(source),
			leftSegments: cfgStatusLineLeftSegments.get(source),
			rightSegments: cfgStatusLineRightSegments.get(source),
			separator: cfgStatusLineSeparator.get(source),
			showHookStatus: cfgStatusLineShowHookStatus.get(source),
			segmentOptions: cfgStatusLineSegmentOptions.get(source),
			sessionAccent: cfgStatusLineSessionAccent.get(source),
			transparent: cfgStatusLineTransparent.get(source),
			compactThinkingLevel: cfgStatusLineCompactThinkingLevel.get(source),
			contextLine: cfgStatusLineContextLine.get(source),
		}),
		gitEnabled: () => cfgGitEnabled.get(source),
		codexResetFireworksEnabled: () => cfgTuiCodexResetFireworks.get(source),
		// Read per frame: skip the `settings` proxy trap and hit the instance getter directly.
		getSettingsRevision: () => source.revision,
		getSessionSettingsIdentity: session => session.settings,
		getSessionSettingsRevision: session => session.settings?.revision ?? 0,
		goalStatusInFooter: session => cfgGoalStatusInFooter.get(session.settings ?? source),
		activeAccount: (session, provider) =>
			sessionActiveAccount(session.modelRegistry?.authStorage, provider, session.sessionId),
		usageRefreshIntervalMs: () => usageRefreshIntervalMs(source),
		canFetchUsageReports: session => typeof session.fetchUsageReports === "function",
		fetchUsageReports: (session, signal, background) =>
			session.fetchUsageReports?.(signal, background) ?? Promise.resolve(null),
		resolveActiveRepo: cwd => (cfgGitChildRepoDiscovery.get(source) ? resolveActiveRepoContextSync(cwd) : null),
		lookupPullRequest: (cwd, signal) =>
			github.run(
				cwd,
				["pr", "view", "--json", "number,url"],
				AbortSignal.any([signal, AbortSignal.timeout(GH_COMMAND_TIMEOUT_MS)]),
			),
		calculateTokensPerSecond,
		limitMatchesActiveAccount,
		classifyResetExpiry,
		resetExpiryNotice: (session, reports, nowMs) => {
			// Persist claims across processes; without storage, avoid repeating warnings.
			const storage = (session.settings ?? source).getStorage();
			return storage
				? claimResetExpiryNotice(reports, nowMs, (key, expiresAtMs) => storage.claimNotice(key, expiresAtMs))
				: undefined;
		},
		computeCompactionBoundaries: (session, contextWindow, model) =>
			getSessionCompactionBoundaries(session.settings ?? source, contextWindow, model),
	};
}
