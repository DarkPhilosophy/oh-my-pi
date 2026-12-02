import type { StatusAdvisor } from "./facts";

/** A stable label for actual review work, not for advisors that merely have an open eye. */
export function advisorReviewLabel(
	advisors: readonly Pick<StatusAdvisor, "name" | "status" | "reviewing">[] | undefined,
): string | undefined {
	let count = 0;
	let name: string | undefined;
	for (const advisor of advisors ?? []) {
		if (advisor.status !== "running" || !advisor.reviewing) continue;
		if (count++ === 0) name = advisor.name;
	}
	if (count === 0) return undefined;
	return count === 1 ? `${name || "advisor"} reviewing` : `${count} advisors reviewing`;
}

/** A short, width-preserving blink; the closed-eye badge has a separate meaning. */
export function advisorActivityIcon(glyph: string, now: number): string {
	return glyph && now % 3_200 >= 2_980 ? " ".repeat(Math.max(1, Bun.stringWidth(glyph))) : glyph;
}
