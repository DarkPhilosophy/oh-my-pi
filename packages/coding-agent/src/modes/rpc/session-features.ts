import { COMPUTER_PRELUDE } from "../../eval/mentionable-preludes";
import type { AgentSession } from "../../session/agent-session";
import { cfgExtendedContext } from "../../session/context-settings";
import { isDictationAvailable } from "../../stt/stt-controller";
import type { RpcSessionState } from "./rpc-types";

/** The mode, advisor and loop facts of `get_state` that every host projects the same way from its session. */
export type RpcSessionFeatures = Pick<
	RpcSessionState,
	| "planModeEnabled"
	| "fastModeSupported"
	| "extendedContextEnabled"
	| "computerActive"
	| "dictationAvailable"
	| "advisorEnabled"
	| "advisors"
	| "loop"
>;

/** What the features read; a host with a narrower session (the daemon's) reports whatever it lacks as off. */
export type FeatureSession = Partial<
	Pick<
		AgentSession,
		| "getAdvisorStatusOverview"
		| "getPlanModeState"
		| "isFastModeSupported"
		| "getEvalPreludes"
		| "settings"
		| "modelRegistry"
		| "model"
	>
>;

export function sessionFeatures(session: FeatureSession): RpcSessionFeatures {
	const { settings, modelRegistry } = session;
	const advisorOverview = session.getAdvisorStatusOverview?.();
	return {
		planModeEnabled: session.getPlanModeState?.()?.enabled === true,
		fastModeSupported: session.isFastModeSupported?.(),
		extendedContextEnabled: settings ? cfgExtendedContext.get(settings) : false,
		computerActive: session.getEvalPreludes?.().some(prelude => prelude.name === COMPUTER_PRELUDE.name) ?? false,
		dictationAvailable:
			settings && modelRegistry ? isDictationAvailable(settings, modelRegistry, session.model?.provider) : false,
		advisorEnabled: advisorOverview?.configured === true,
		// Stopping the runtime keeps the last statuses for the status line; a disabled advisor reports no roster.
		advisors: advisorOverview?.configured
			? advisorOverview.advisors.map(({ name, status, model }) => ({ name, status, model }))
			: [],
		// Loops run in the host, not the session: one with a loop controller reports its own state over this.
		loop: null,
	};
}

/** What a host without a session reports: every mode off, no advisors. */
export const NO_SESSION_FEATURES: RpcSessionFeatures = sessionFeatures({});
