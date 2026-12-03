/**
 * The status bar a fresh session will most likely show, kept in the startup cache so
 * the next launch's first frame draws the real bar before any session exists.
 *
 * The next session's persisted model configuration and last matching fresh-session context
 * seed the first frame; usage, git, quota and jobs do not. The live bar replaces this
 * prediction once the session attaches.
 */
import * as os from "node:os";
import type { Model } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import { pickDefaultAvailableModel, resolveModelRoleValue } from "../../config/model-resolver";
import {
	CONTEXT_LINE_MODE_VALUES,
	STATUS_LINE_PRESET_VALUES,
	STATUS_LINE_SEGMENT_IDS,
	STATUS_LINE_SEPARATOR_VALUES,
} from "../../config/status-line-schema";
import type { AgentSession } from "../../session/agent-session";
import { getSessionCompactionBoundaries } from "../../session/context-usage-runtime";
import { cfgDefaultThinkingLevel } from "../../session/settings";
import {
	AUTO_THINKING,
	newSessionThinkingLevel,
	parseConfiguredThinkingLevel,
	resolveConfiguredThinkingLevel,
} from "../../thinking/levels";
import {
	type StatusContext,
	type StatusFacts,
	type StatusLineSettings,
	type StatusModel,
	statusModel,
} from "../../ui/status/facts";
import type { StatusLineView } from "../types";

/** The facts a fresh session's bar shows before the session reports anything. */
export type PredictedStatusFacts = Pick<
	StatusFacts,
	| "model"
	| "thinkingLevel"
	| "autoThinking"
	| "fastTier"
	| "usingSubscription"
	| "autoCompact"
	| "compaction"
	| "profile"
	| "context"
>;

/** What the next launch's first frame draws in the status bar. */
export interface StatusPrediction {
	readonly settings: StatusLineSettings;
	readonly facts: PredictedStatusFacts;
}

export interface DefaultStatusPrediction {
	readonly model: Model;
	readonly facts: Omit<PredictedStatusFacts, "context" | "profile">;
}

/** Resolve the persisted default, without CLI options or the current session's model controls. */
export function predictDefaultStatus(session: AgentSession): DefaultStatusPrediction | undefined {
	const { settings, modelRegistry } = session;
	const roleLookup = {
		getModelRole: (role: string) => settings.getProjectModelRole(role) ?? settings.getGlobalModelRole(role),
	};
	const value = roleLookup.getModelRole("default");
	const available = modelRegistry.getAvailable();
	const resolved = value ? resolveModelRoleValue(value, available, { settings, roleLookup }) : undefined;
	const model = resolved
		? resolved.model
		: pickDefaultAvailableModel(available, provider => modelRegistry.hasConcreteAuth(provider));
	if (!model) return undefined; // Keep any prior prediction when the default cannot currently be resolved.
	const thinking = newSessionThinkingLevel(
		model,
		resolved?.explicitThinkingLevel ? resolved.thinkingLevel : undefined,
		parseConfiguredThinkingLevel(cfgDefaultThinkingLevel.get(settings)),
	);
	const autoCompact = session.autoCompactionEnabled;
	const compaction = autoCompact ? getSessionCompactionBoundaries(settings, model.contextWindow ?? 0, model) : null;
	return {
		model,
		facts: {
			model: statusModel(model),
			thinkingLevel: resolveConfiguredThinkingLevel(model, thinking),
			autoThinking: thinking === AUTO_THINKING,
			usingSubscription: modelRegistry.isUsingSubscription(model),
			fastTier: session.configuredFastTier(model),
			autoCompact,
			...(compaction ? { compaction } : {}),
		},
	};
}

/** The predicted bar for `cwd`, as the composer chrome draws a status line. */
export function predictedStatusLine(prediction: StatusPrediction, cwd: string): StatusLineView {
	const facts: StatusFacts = {
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, premiumRequests: 0, cost: 0 },
		subagents: 0,
		jobs: 0,
		activeMs: 0,
		hooks: [],
		cwd,
		home: os.homedir(),
		now: Date.now(),
		...prediction.facts,
	};
	return { facts: () => facts, settings: () => prediction.settings };
}

function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
	return values.some(entry => entry === value);
}

function isOptional<T>(value: unknown, check: (value: unknown) => value is T): value is T | undefined {
	return value === undefined || check(value);
}

const isBoolean = (value: unknown): value is boolean => typeof value === "boolean";
const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isString = (value: unknown): value is string => typeof value === "string";

function isSegments(value: unknown): value is StatusLineSettings["leftSegments"] {
	return Array.isArray(value) && value.every(id => isOneOf(STATUS_LINE_SEGMENT_IDS, id));
}

function isSettings(value: unknown): value is StatusLineSettings {
	return (
		isRecord(value) &&
		isOptional(value.preset, (preset): preset is StatusLineSettings["preset"] =>
			isOneOf(STATUS_LINE_PRESET_VALUES, preset),
		) &&
		isOptional(value.leftSegments, isSegments) &&
		isOptional(value.rightSegments, isSegments) &&
		isOptional(value.separator, (separator): separator is StatusLineSettings["separator"] =>
			isOneOf(STATUS_LINE_SEPARATOR_VALUES, separator),
		) &&
		isOptional(value.segmentOptions, isRecord) &&
		isOptional(value.showHookStatus, isBoolean) &&
		isOptional(value.sessionAccent, isBoolean) &&
		isOptional(value.transparent, isBoolean) &&
		isOptional(value.compactThinkingLevel, isBoolean) &&
		isOptional(value.contextLine, (mode): mode is StatusLineSettings["contextLine"] =>
			isOneOf(CONTEXT_LINE_MODE_VALUES, mode),
		)
	);
}

function isModel(value: unknown): value is StatusModel {
	return (
		isRecord(value) &&
		isString(value.id) &&
		isBoolean(value.thinking) &&
		isOptional(value.name, isString) &&
		isOptional(value.provider, isString) &&
		isOptional(value.contextWindow, isNumber)
	);
}

function isContext(value: unknown): value is StatusContext {
	return (
		isRecord(value) &&
		isNumber(value.tokens) &&
		isNumber(value.window) &&
		(value.percent === null || isNumber(value.percent))
	);
}

function isCompaction(value: unknown): value is StatusFacts["compaction"] {
	return (
		isRecord(value) &&
		isNumber(value.thresholdPercent) &&
		(value.speculationPercent === null || isNumber(value.speculationPercent))
	);
}

function isFacts(value: unknown): value is PredictedStatusFacts {
	return (
		isRecord(value) &&
		isOptional(value.model, isModel) &&
		isOptional(value.thinkingLevel, isString) &&
		isOptional(value.autoThinking, isBoolean) &&
		(value.fastTier === undefined || value.fastTier === "priority" || value.fastTier === "ultrafast") &&
		isOptional(value.compaction, isCompaction) &&
		isOptional(value.profile, isString) &&
		isBoolean(value.usingSubscription) &&
		isBoolean(value.autoCompact) &&
		isContext(value.context)
	);
}

/** A cached prediction, or undefined when `value` is not one (an older format, a damaged row). */
export function parseStatusPrediction(value: unknown): StatusPrediction | undefined {
	if (!isRecord(value) || !isSettings(value.settings) || !isFacts(value.facts)) return undefined;
	return { settings: value.settings, facts: value.facts };
}
