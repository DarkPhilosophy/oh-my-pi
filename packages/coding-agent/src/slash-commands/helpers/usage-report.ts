import {
	type AccountLabel,
	type AccountMasker,
	createAccountMasker,
	createUsageTextMasker,
	formatAccountQualifier,
	usageIdentityKey,
} from "../../modes/view-model/overlays/usage-mask";
import { cfgUsageMaskAccountLabels, cfgUsageMaskOrganizationNames } from "../../commands/settings";
import type { UsageLimit, UsageReport } from "@oh-my-pi/pi-ai";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { type AiuTotals, formatAiuCredits } from "../../session/aiu-billing";
import {
	collapseSharedUsageReports,
	formatAllowance,
	formatLimitTitle,
	formatModelShares,
	shownWindowLabel,
	summarizeUsageCredits,
	summarizeUsageResetCredits,
	usageUnavailable,
} from "../../session/usage-display";
import type { SlashCommandRuntime } from "../types";
import {
	type ActiveAccountIdentity,
	formatCodexUsageReportLabel,
	limitMatchesActiveAccount,
	sessionActiveAccount,
} from "./active-oauth-account";
import { providerDisplayName } from "@oh-my-pi/pi-catalog/compat/auth";
import { formatCoarseDuration, renderAsciiBar } from "../../modes/view-model/chrome/format";
import { formatRemainingOnlyTotal } from "./usage-amounts";
import type { Settings } from "../../config/settings";
import { usageRefreshIntervalMs } from "../../config/model-settings";
import type { AuthStorage } from "../../session/auth-storage";

/**
 * Usage reports for a user who asked for them (`/usage`, the dashboard's refresh). With
 * `usage.refreshInterval` off, cached reports are dropped first so the read reaches the endpoint.
 */
export async function requestUsageReports(session: {
	settings: Settings;
	modelRegistry: { authStorage: AuthStorage };
	fetchUsageReports(): Promise<UsageReport[] | null>;
}): Promise<UsageReport[] | null> {
	if (usageRefreshIntervalMs(session.settings) === null) await session.modelRegistry.authStorage.usage.invalidate();
	return session.fetchUsageReports();
}

function formatWindowSuffix(label: string, windowLabel: string | undefined): string {
	const shown = shownWindowLabel(label, windowLabel);
	return shown ? ` — ${shown}` : "";
}

function formatUsageAmount(limit: UsageLimit): string {
	const balance = formatRemainingOnlyTotal([limit]);
	if (balance !== undefined) return balance;
	const amount = limit.amount;
	const used = amount.used ?? (amount.usedFraction !== undefined ? amount.usedFraction * 100 : undefined);
	const remainingFraction =
		amount.remainingFraction ??
		(amount.usedFraction !== undefined ? Math.max(0, 1 - amount.usedFraction) : undefined);
	const unit = amount.unit === "percent" ? "%" : ` ${amount.unit}`;
	const usedText = used === undefined ? "unknown used" : `${used.toFixed(2)}${unit} used`;
	const remainingText = remainingFraction === undefined ? "" : ` (${(remainingFraction * 100).toFixed(1)}% left)`;
	return `${usedText}${remainingText}`;
}

/** A non-empty string metadata field of `report`. */
function metadataString(report: UsageReport, key: string): string | undefined {
	const value = report.metadata?.[key];
	return typeof value === "string" && value ? value : undefined;
}

function formatUsageReportAccount(
	report: UsageReport,
	limit: UsageLimit | undefined,
	index: number,
	peers: readonly UsageReport[],
): AccountLabel {
	const scope = limit?.scope ?? report.limits[0]?.scope;
	const accountId = scope?.accountId || metadataString(report, "accountId");
	const projectId = scope?.projectId || metadataString(report, "projectId");
	const organizationId = metadataString(report, "orgId");
	const codex = report.provider === "openai-codex";
	const organizationName = codex ? undefined : metadataString(report, "orgName");
	const organization = organizationName ?? organizationId;
	const member = metadataString(report, "email") ?? accountId;
	const identity = member || projectId || (limit ? `account ${index + 1}` : "account");
	const qualifier = !member
		? undefined
		: codex
			? formatCodexUsageReportLabel(report, peers, identity).slice(identity.length)
			: organization && organization !== identity
				? ` (${organization})`
				: undefined;
	return {
		identity,
		qualifier,
		organizationName,
		organizationId,
		accountKey: usageIdentityKey(accountId, projectId, scope, organizationId),
		placeholder: !member && !projectId,
		provider: report.provider,
	};
}

function oneLineNote(note: string): string {
	return sanitizeText(note.replace(/[\r\n]+/g, " ").replace(/\t/g, "  "));
}

/** The purchased credits an account holds or needs, when worth showing. */
function formatCreditLine(report: UsageReport, label: string): string[] {
	const credits = summarizeUsageCredits(report);
	return credits ? [`- ${label}: ${credits.text}`] : [];
}

/** The saved rate-limit resets an account has banked, when it has any, with the masked label of the limit rows. */
function formatResetLines(report: UsageReport, label: string, nowMs: number): string[] {
	const resets = summarizeUsageResetCredits(report.resetCredits, nowMs);
	if (!resets || resets.bankedCount === 0) return [];
	const availability =
		resets.redeemableCount === resets.bankedCount ? "available" : `${resets.redeemableCount} usable now`;
	const lines = [
		`- ${label}: ${resets.bankedCount} saved rate-limit reset${resets.bankedCount === 1 ? "" : "s"} — ${availability} — /usage reset to spend`,
	];
	const expiryLine = (expiry: string, soonest = false) => {
		const remaining = Date.parse(expiry) - nowMs;
		if (!Number.isFinite(remaining)) return;
		const day = expiry.slice(0, 10);
		lines.push(
			remaining > 0
				? `  ${soonest ? "soonest " : ""}expires in ${formatCoarseDuration(remaining)} (${day})`
				: `  expired (${day})`,
		);
	};
	if (resets.soonestExpiry) expiryLine(resets.soonestExpiry, true);
	if (resets.redeemableCount === 0 && resets.unavailableReason) {
		lines.push(`  unavailable: ${oneLineNote(resets.unavailableReason)}`);
	}
	for (const { expiresAt } of report.resetCredits?.credits ?? []) {
		if (expiresAt && expiresAt !== resets.soonestExpiry) expiryLine(expiresAt);
	}
	return lines;
}

function renderUsageReports(
	reports: UsageReport[],
	nowMs: number,
	resolveActiveAccount?: (provider: string) => ActiveAccountIdentity | undefined,
	usageModelSelectors: readonly string[] = [],
	maskAccountLabels = false,
	maskOrganizationNames = false,
): string {
	const grouped = Map.groupBy(collapseSharedUsageReports(reports), report => report.provider);
	const identityMask = createUsageTextMasker(reports, maskAccountLabels);
	const maskText = createUsageTextMasker(reports, maskAccountLabels, [], undefined, { maskOrganizationNames });
	const normalize = (label: AccountLabel): AccountLabel => ({
		...label,
		qualifier: label.organizationName
			? formatAccountQualifier(label, maskOrganizationNames)
			: label.qualifier
				? identityMask(label.qualifier)
				: undefined,
	});
	const accountMasker = createAccountMasker(
		Array.from(grouped.values())
			.flatMap(peers =>
				peers.flatMap((report, index) => [
					formatUsageReportAccount(report, undefined, index, peers),
					...report.limits.map(limit => formatUsageReportAccount(report, limit, index, peers)),
				]),
			)
			.map(normalize),
		maskAccountLabels,
		maskOrganizationNames,
	);
	const displayAccount: AccountMasker = label => accountMasker(normalize(label));
	const latestFetchedAt = Math.max(...reports.map(report => report.fetchedAt ?? 0));
	const lines = [`Usage${latestFetchedAt ? ` (${formatCoarseDuration(nowMs - latestFetchedAt)} ago)` : ""}`];
	for (const provider of [...grouped.keys()].sort((left, right) => left.localeCompare(right))) {
		const providerReports = grouped.get(provider)!;
		lines.push("", providerDisplayName(provider));
		const reportingModels = usageModelSelectors.filter(selector => selector.startsWith(`${provider}/`));
		if (reportingModels.length > 0) {
			lines.push("  Models with usage data", ...reportingModels.map(selector => `    ${sanitizeText(selector)}`));
		}
		const activeAccount = resolveActiveAccount?.(provider);
		// Provider-wide disclaimers render once per provider, not per limit.
		for (const note of new Set(providerReports.flatMap(report => report.notes ?? []))) {
			lines.push(`  ${oneLineNote(note)}`);
		}
		for (const [index, report] of providerReports.entries()) {
			const reportLabel = displayAccount(formatUsageReportAccount(report, undefined, index, providerReports));
			lines.push(...formatCreditLine(report, reportLabel));
			lines.push(...formatResetLines(report, reportLabel, nowMs));
			if (report.limits.length === 0) {
				lines.push(`- ${reportLabel}: no limits reported`);
				continue;
			}
			for (const limit of report.limits) {
				const window = limit.window?.label ?? limit.scope.windowId;
				const allowance = formatAllowance(limit);
				const title = formatLimitTitle(limit);
				lines.push(
					`- ${oneLineNote(title + formatWindowSuffix(title, window))}`,
					`  ${displayAccount(formatUsageReportAccount(report, limit, index, providerReports))}: ${allowance ?? formatUsageAmount(limit)}${limitMatchesActiveAccount(report, limit, activeAccount) ? "  ← in use by this session" : ""}`,
					`  ${renderAsciiBar(limit.amount.usedFraction, { showPercent: !allowance })}`,
				);
				if (limit.window?.resetsAt && limit.window.resetsAt > nowMs) {
					lines.push(
						`  ${oneLineNote(limit.window.resetLabel ?? "resets")} in ${formatCoarseDuration(limit.window.resetsAt - nowMs)}`,
					);
				}
				for (const line of formatModelShares(limit)) lines.push(`  ${line}`);
				if (limit.notes && limit.notes.length > 0) lines.push(`  ${limit.notes.map(oneLineNote).join(" • ")}`);
			}
		}
	}
	return maskText(["```", ...lines, "```"].join("\n"));
}

/**
 * Build the `/usage` ACP-mode text. Prefers provider-reported limits when the
 * session exposes `fetchUsageReports`; otherwise falls back to the local
 * session-manager tallies.
 */
export async function buildUsageReportText(runtime: SlashCommandRuntime): Promise<string> {
	const sessionAiuLines = formatSessionAiuLines(runtime.session.getSessionStats().aiu);
	const provider = runtime.session as SlashCommandRuntime["session"] & {
		fetchUsageReports?: () => Promise<UsageReport[] | null>;
		getUsageReportingModelSelectors?: (reports: readonly UsageReport[]) => string[];
	};
	if (provider.fetchUsageReports) {
		const reports = await requestUsageReports({
			settings: runtime.session.settings,
			modelRegistry: runtime.session.modelRegistry,
			fetchUsageReports: provider.fetchUsageReports.bind(provider),
		});
		const currentProvider = runtime.session.model?.provider;
		const unavailable =
			currentProvider === "google-ai-ultra" && !reports?.some(report => report.provider === currentProvider)
				? `${providerDisplayName(currentProvider)}: ${usageUnavailable(currentProvider)}`
				: undefined;
		if (reports && reports.length > 0) {
			const activeAccount = currentProvider
				? sessionActiveAccount(
						runtime.session.modelRegistry.authStorage,
						currentProvider,
						runtime.session.sessionId,
					)
				: undefined;
			const usageModelSelectors = provider.getUsageReportingModelSelectors?.(reports) ?? [];
			const report = renderUsageReports(
				reports,
				Date.now(),
				providerId => (providerId === currentProvider ? activeAccount : undefined),
				usageModelSelectors,
				cfgUsageMaskAccountLabels.get(runtime.settings),
				cfgUsageMaskOrganizationNames.get(runtime.settings),
			);
			const text = unavailable ? `${report}\n\n${unavailable}` : report;
			return sessionAiuLines.length > 0 ? `${text}\n\nSession spend\n${sessionAiuLines.join("\n")}` : text;
		}
		if (unavailable) return unavailable;
	}

	const stats = runtime.session.sessionManager.getUsageStatistics();
	const orchestrationTokens = stats.orchestrationInput + stats.orchestrationOutput + stats.orchestrationCacheRead;
	return [
		"Usage",
		`Input tokens: ${stats.input}`,
		`Output tokens: ${stats.output}`,
		`Cache read tokens: ${stats.cacheRead}`,
		`Cache write tokens: ${stats.cacheWrite}`,
		`Total tokens: ${stats.totalTokens}`,
		...(orchestrationTokens > 0 ? [`Orchestration tokens: ${orchestrationTokens}`] : []),
		`Premium requests: ${stats.premiumRequests}`,
		...sessionAiuLines,
		`Cost: $${stats.cost.toFixed(6)}`,
	].join("\n");
}

/** The session's AI credits (own calls plus subagent tree), when any call reported or missed a charge. */
function formatSessionAiuLines(aiu: AiuTotals | undefined): string[] {
	if (!aiu) return [];
	return [
		`AI credits (reported): ${formatAiuCredits(aiu, 4)}`,
		...(aiu.unknownCalls > 0 ? [`Calls without billing frame: ${aiu.unknownCalls.toLocaleString()}`] : []),
	];
}
