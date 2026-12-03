/**
 * Formatting shared by the status line and the footer: context usage levels,
 * billing summaries, the displayed working directory.
 */
import * as os from "node:os";
import * as path from "node:path";
import { truncateStart } from "@oh-my-pi/pi-tui/text/width";
import type { SymbolSet } from "@oh-my-pi/pi-tui/theme/contract";
import {
	formatNumber,
	normalizePathForComparison,
	normalizePremiumRequests,
	relativePathWithinNormalizedRoot,
} from "@oh-my-pi/pi-utils";
import type { TspTone } from "@oh-my-pi/pi-wire";
import { shortenPath } from "../../utils/render-utils";
import { type AiuTotals, formatAiuCredits } from "../../session/aiu-billing";
import type { SessionSpend } from "../../session/session-entries";
import type { StatusContext } from "./facts";

/** How full the context window reads. */
export type ContextLevel = "normal" | "warning" | "purple" | "error";

/** Level thresholds: a level starts at its percent or its token count, whichever comes first. */
const CONTEXT_LEVELS: readonly { level: ContextLevel; percent: number; tokens: number }[] = [
	{ level: "error", percent: 90, tokens: 500_000 },
	{ level: "purple", percent: 70, tokens: 270_000 },
	{ level: "warning", percent: 50, tokens: 150_000 },
];

export function contextLevel(percent: number, window: number): ContextLevel {
	if (!Number.isFinite(percent) || percent <= 0) return "normal";
	for (const { level, percent: atPercent, tokens } of CONTEXT_LEVELS) {
		const start = Number.isFinite(window) && window > 0 ? Math.min(atPercent, (tokens / window) * 100) : atPercent;
		if (percent >= start) return level;
	}
	return "normal";
}

/** Theme color of a context level. */
export function contextColor(level: ContextLevel): string {
	switch (level) {
		case "error":
			return "error";
		case "purple":
			return "thinkingHigh";
		case "warning":
			return "warning";
		default:
			return "statusLineContext";
	}
}

/** Chrome tone of a context level; undefined while normal. */
export function contextTone(level: ContextLevel): TspTone | undefined {
	if (level === "error") return "error";
	return level === "normal" ? undefined : "warning";
}

/** `25.0%/200K`; `<tokens>/?` when the window is unknown (`?` percent while usage is unknown). */
export function formatContextUsage(percent: number | null, window: number, tokens: number): string {
	if (!Number.isFinite(window) || window <= 0) return `${formatNumber(tokens)}/?`;
	return `${percent === null ? "?" : `${percent.toFixed(1)}%`}/${formatNumber(window)}`;
}

/** ` ×2` after the context window (`1M ×2`): the active branch was compacted twice; empty before the first. */
export function compactionMark(context: StatusContext): string {
	return context.compactions ? ` ×${context.compactions}` : "";
}

/** What a billing summary covers. */
export interface Billing {
	readonly cost: number;
	readonly usingSubscription: boolean;
	readonly premiumRequests: number;
	/** Decimals of the amounts (status line 2, footer 3). */
	readonly digits: number;
	readonly pricingPeriod?: "peak" | "off-peak";
	/** Subagent-tree spend, shown `(+…)` after the session's own. */
	readonly subagentCost?: number;
	readonly advisor?: { readonly cost: number; readonly usingSubscription: boolean };
	/** Server-reported AI credits of the session and its tree, a separate meter from `cost`; `+` marks a lower bound. */
	readonly aiu?: AiuTotals;
	/** What the session held when it was forked, shown `[…]` after the spend since. */
	readonly forkBaseline?: SessionSpend;
}

/**
 * `$0.42`, `$1.234 ★ 3`, `S1.20 (+0.30) 4.56+ cr`, `(sub)`…: the session's spend with
 * its unit printed once, subagent spend, the pricing period, premium requests,
 * AI credits and advisor spend. Undefined when there is nothing to bill.
 */
export function billingSummary(billing: Billing, symbols: SymbolSet): string | undefined {
	const premium = normalizePremiumRequests(billing.premiumRequests);
	const advisorCost = billing.advisor?.cost ?? 0;
	const subagentCost = billing.subagentCost ?? 0;
	if (
		!billing.cost &&
		!subagentCost &&
		!advisorCost &&
		!billing.usingSubscription &&
		!premium &&
		!billing.aiu &&
		!billing.pricingPeriod &&
		!billing.forkBaseline
	) {
		return undefined;
	}
	const parts: string[] = [];
	const subscription = symbols.icon("subscription");
	const subscriptionUnit = symbols.preset === "nerd" && subscription ? `${subscription} ` : "S";
	let shown: boolean | undefined;
	const unit = billing.usingSubscription ? subscriptionUnit : "$";
	if (billing.cost || billing.pricingPeriod || subagentCost || billing.forkBaseline) {
		parts.push(`${unit}${billing.cost.toFixed(billing.digits)}`);
		shown = billing.usingSubscription;
	} else if (billing.usingSubscription) {
		parts.push(subscription || "(sub)");
		shown = true;
	}
	if (subagentCost) parts.push(`(+${subagentCost.toFixed(billing.digits)})`);
	if (billing.pricingPeriod) parts.push(billing.pricingPeriod === "peak" ? "↑" : "↓");
	if (premium) parts.push(`★ ${formatNumber(premium)}`);
	if (billing.aiu) parts.push(`${formatAiuCredits(billing.aiu, billing.digits)} cr`);
	const before = billing.forkBaseline;
	if (before) {
		const held = before.own + before.subagents;
		const inner = [
			held ? `${unit}${held.toFixed(billing.digits)}` : "",
			before.aiu ? `${formatAiuCredits(before.aiu, billing.digits)} cr` : "",
		].filter(Boolean);
		if (inner.length > 0) parts.push(`[${inner.join(" ")}]`);
	}
	if (advisorCost && billing.advisor) {
		const usingSubscription = billing.advisor.usingSubscription;
		const unit = shown === usingSubscription ? "" : usingSubscription ? subscriptionUnit : "$";
		const amount = `${unit}${advisorCost.toFixed(billing.digits)}`;
		const advisor = symbols.icon("advisor") || "(adv)";
		const labelled = advisor === "(adv)" ? `${amount} ${advisor}` : `${advisor} ${amount}`;
		parts.push(parts.length > 0 ? `+ ${labelled}` : labelled);
	}
	return parts.length > 0 ? parts.join(" ") : undefined;
}

/** Canonical roots classify aliases for display only; links keep the session's cwd spelling. */
function pathDisplayRoots(home: string): { home: string; scratch: string[]; projects: string[] } {
	const scratch = [os.tmpdir(), path.join(home, "tmp")];
	if (process.platform === "win32") {
		const { TEMP, TMP, SystemRoot } = Bun.env;
		if (TEMP) scratch.push(TEMP);
		if (TMP) scratch.push(TMP);
		if (SystemRoot) scratch.push(path.join(SystemRoot, "Temp"));
	} else {
		scratch.push("/tmp", "/var/tmp");
	}
	return {
		home,
		scratch: [...new Set(scratch.map(normalizePathForComparison))],
		projects: [path.join(home, "Projects"), path.join(home, "repos"), "/work"].map(normalizePathForComparison),
	};
}

interface CwdDisplay {
	readonly text: string;
	readonly scratch: boolean;
}

let displayRoots: { home: string; scratch: string[]; projects: string[] } | undefined;
let lastCwd: { cwd: string; home: string; display: CwdDisplay } | undefined;

/** Repeated paints reuse the resolution; switching directories resolves any retargeted alias. */
function strippedCwd(cwd: string, home: string): CwdDisplay {
	if (lastCwd?.cwd === cwd && lastCwd.home === home) return lastCwd.display;
	if (displayRoots?.home !== home) displayRoots = pathDisplayRoots(home);
	const dir = normalizePathForComparison(cwd);
	let display = { text: cwd, scratch: false };
	for (const root of displayRoots.scratch) {
		const relative = relativePathWithinNormalizedRoot(root, dir);
		if (relative === null) continue;
		display = { text: relative || cwd, scratch: true };
		break;
	}
	if (!display.scratch) {
		for (const root of displayRoots.projects) {
			const relative = relativePathWithinNormalizedRoot(root, dir);
			if (!relative) continue;
			display = { text: relative, scratch: false };
			break;
		}
	}
	lastCwd = { cwd, home, display };
	return display;
}

/**
 * The working directory as the path segment shows it: relative to a scratch
 * root (flagged `scratch`) or to a project root (`~/Projects`, `~/repos`,
 * `/work`) when `strip`, then `~`-shortened when `abbreviate`.
 */
export function displayCwd(cwd: string, options: { home?: string; strip: boolean; abbreviate: boolean }): CwdDisplay {
	const home = options.home ?? os.homedir();
	const shown = options.strip ? strippedCwd(cwd, home) : { text: cwd, scratch: false };
	return options.abbreviate ? { text: shortenPath(shown.text, home), scratch: shown.scratch } : shown;
}

/** The path tail kept to `max` columns, led by `…` when cut. */
export function clampStart(text: string, max: number): string {
	return truncateStart(text, max);
}
