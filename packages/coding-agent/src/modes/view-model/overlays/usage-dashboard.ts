import { truncate, truncateMiddle, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { AccountLabel } from "./usage-mask";

/** A connected account whose usage lookup produced no attributable report. */
export interface UnavailableUsageAccount {
	provider: string;
	label: string;
	identity?: string;
	organizationName?: string;
	organizationId?: string;
	placeholder?: boolean;
}

export function formatUnavailableAccountLabel(account: UnavailableUsageAccount): AccountLabel {
	return {
		identity: account.identity ?? account.label,
		qualifier:
			account.identity && account.label.startsWith(account.identity)
				? account.label.slice(account.identity.length)
				: undefined,
		organizationName: account.organizationName,
		organizationId: account.organizationId,
		placeholder: account.placeholder,
		provider: account.provider,
	};
}

/** Fit a masked label while keeping its collision ordinal and organization recognizable. */
export function fitAccountLabel(label: string, width: number, qualifier = ""): string {
	if (width <= 0) return "";
	if (!qualifier || !label.endsWith(qualifier)) return truncate(label, width);
	const rawBase = label.slice(0, -qualifier.length);
	const match = /^(.*) (\(\d+\))$/.exec(rawBase);
	const base = match?.[1] ?? rawBase;
	const ordinal = match?.[2];
	const suffix = `${ordinal ? ` ${ordinal}` : ""}${qualifier}`;
	const needed = visibleWidth(suffix);
	if (needed < width) return truncate(base, width - needed) + suffix;
	const prefix = ordinal ? `${ordinal} ` : "";
	const room = width - visibleWidth(prefix);
	return room < 3 ? truncate(prefix || qualifier, width) : prefix + truncateMiddle(qualifier, room);
}
