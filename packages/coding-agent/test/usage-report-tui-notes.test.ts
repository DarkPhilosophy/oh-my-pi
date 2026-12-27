import { describe, expect, it } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import type { UsageReport } from "@oh-my-pi/pi-ai";
import { renderUsageReports } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { renderFractionBar } from "../src/modes/view-model/overlays/usage-bar";

const HOUR = 3_600_000;
const NOW = Date.parse("2026-01-01T00:00:00Z");

const theme = loadThemeSync("dark");

function limit(label: string, windowId: string, durationMs: number, frac: number, notes?: string[]) {
	return {
		id: windowId,
		label,
		scope: { provider: "github-copilot", windowId },
		window: { id: windowId, label, durationMs },
		amount: { unit: "percent", usedFraction: frac },
		status: frac >= 0.8 ? "warning" : "ok",
		...(notes ? { notes } : {}),
	} satisfies UsageReport["limits"][number];
}

function report(provider: string, email: string, limits: UsageReport["limits"], notes?: string[]) {
	return {
		provider,
		fetchedAt: NOW,
		limits,
		...(notes ? { notes } : {}),
		metadata: { email },
	} satisfies UsageReport;
}

function render(
	reports: UsageReport[],
	width = 120,
	active?: Parameters<typeof renderUsageReports>[4],
	models?: readonly string[],
): string {
	return stripVTControlCharacters(
		renderUsageReports(reports, theme, NOW, width, active, { usageModelSelectors: models }),
	);
}

describe("renderUsageReports (#3268 TUI aggregate)", () => {
	it("deduplicates provider and limit notes across accounts sharing a quota", () => {
		const providerNote = "Usage data can be delayed by up to five minutes.";
		const limitNote = "Overage requests: 5";
		const text = render(
			[0.8, 0.9].map((fraction, i) =>
				report(
					"github-copilot",
					`acct-${i}@example.test`,
					[limit("Copilot", "monthly", 30 * 24 * HOUR, fraction, [limitNote])],
					[providerNote],
				),
			),
		);
		for (const note of [providerNote, limitNote]) expect(text.split(note)).toHaveLength(2);
	});

	it("lists every model mapped to the provider's live usage data", () => {
		const reports = [
			report("github-copilot", "acct@example.test", [limit("Copilot", "monthly", 30 * 24 * HOUR, 0.4)]),
		];
		const models = ["github-copilot/gpt-5.6", "github-copilot/claude-sonnet-4.6"];
		const text = render(reports, 120, undefined, models);
		expect(text).toContain("Models with usage data");
		expect(text).toContain(models[0]);
		expect(text).toContain(models[1]);
	});

	it("preserves organization suffixes when wide account columns can fit them", () => {
		const accountLimit = () => ({
			...limit("5 Hour limit", "rolling-5h", 5 * HOUR, 0.3),
			window: {
				id: "rolling-5h",
				label: "5 Hour limit",
				durationMs: 5 * HOUR,
				resetsAt: NOW + 2.5 * HOUR,
			},
		});
		const reports: UsageReport[] = [
			{
				...report("anthropic", "rae@example.com", [accountLimit()]),
				metadata: { email: "rae@example.com", orgId: "team-org", orgName: "Team Org" },
			},
			report("anthropic", "rae@example.com", [accountLimit()]),
		];

		const text = render(reports, 160);

		expect(text).toContain("rae@example.com (Team Org)");
	});

	it.each([false, true])("renders used-only spending without replacing capped group status (mixed: %s)", mixed => {
		const bucket = {
			id: "anthropic:extra",
			label: "Claude Extra Usage",
			scope: { provider: "anthropic", windowId: "extra" },
		};
		const spend = report("anthropic", "spend@example.test", [{ ...bucket, amount: { used: 123.45, unit: "usd" } }]);
		const capped = report("anthropic", "capped@example.test", [
			{
				...bucket,
				amount: { used: 50, unit: "usd", limit: 100, remaining: 50, usedFraction: 0.5, remainingFraction: 0.5 },
				status: "ok",
			},
		]);
		const text = render(mixed ? [capped, spend] : [spend], 160);
		const symbols = theme.symbols;
		expect(text).toContain("$123.45 used");
		expect(text).toContain(symbols.symbol(mixed ? "status.success" : "status.info"));
		if (mixed) expect(text).toContain("2 accts");
		else {
			expect(text).not.toContain("1 accts");
			expect(text).not.toContain(symbols.symbol("status.pending"));
		}
	});

	it("keeps distinct buckets that share a label and window as separate rows (#16790)", () => {
		const bucket = (id: string, frac: number) => ({
			id,
			label: "Gemini",
			scope: { provider: "google", windowId: "weekly" },
			window: { id: "weekly", label: "Weekly", durationMs: 7 * 24 * HOUR, resetsAt: NOW + HOUR },
			amount: { unit: "percent" as const, usedFraction: frac, remainingFraction: 1 - frac },
			status: frac >= 1 ? ("exhausted" as const) : ("ok" as const),
		});
		const reports: UsageReport[] = [
			report("google", "user@example.test", [
				bucket("google:google:default:gemini-weekly", 0.0),
				bucket("google:google:default:gemini-argon-wtu-weekly", 1.0),
			]),
		];

		const text = render(reports);

		const geminiRows = text.split("\n").filter(line => /\bGemini \(Weekly\)$/.test(line));
		expect(geminiRows).toHaveLength(2);
		expect(text).toContain("0% free");
		expect(text).toContain("100% free");
		expect(text).not.toContain("50% free");
	});
});

it.each([undefined, "Team Org"])("shows the active org suffix only when present (#5691, org: %s)", orgName => {
	const email = "dev@example.test";
	const reports = [report("anthropic", email, [limit("Claude 7 Day", "weekly", 7 * 24 * HOUR, 0.4)])];
	const text = render(reports, 120, () => ({ email, orgId: orgName ? "uuid-A" : undefined, orgName }));
	const marker = text.split("\n").find(line => line.includes("in use by this session"));
	expect(marker?.trim()).toBe(`in use by this session: ${email}${orgName ? ` (${orgName})` : ""}`);
});

describe("renderUsageReports account privacy", () => {
	it("masks email identities across account rows and the active-session marker", () => {
		const email = "aiforall@ghostit.dev";
		const reports: UsageReport[] = [
			{
				...report("anthropic", email, [limit("Claude 7 Day", "weekly", 7 * 24 * HOUR, 0.4)]),
				metadata: { email, orgId: "uuid-A", orgName: "Team Org" },
			},
		];
		const rendered = renderUsageReports(
			reports,
			theme,
			Date.now(),
			120,
			provider => (provider === "anthropic" ? { email, orgId: "uuid-A", orgName: "Team Org" } : undefined),
			{ maskAccountLabels: true },
		);
		const text = stripVTControlCharacters(rendered);

		expect(text).toContain("aif*** (Team Org)");
		expect(text).not.toContain(email);
		expect(text.split("\n").find(line => line.includes("in use by this session"))).toContain("aif*** (Team Org)");
		expect(rendered).toContain(theme.fg("warning", "***"));
	});

	it("shows the full email when masking is disabled", () => {
		const email = "aiforall@ghostit.dev";
		const reports = [report("anthropic", email, [limit("Claude 7 Day", "weekly", 7 * 24 * HOUR, 0.4)])];

		const text = stripVTControlCharacters(
			renderUsageReports(reports, theme, Date.now(), 120, undefined, { maskAccountLabels: false }),
		);

		expect(text).toContain(email);
		expect(text).not.toContain("aif***");
	});
});

describe("renderUsageReports terminal width", () => {
	it("keeps every rendered line within the available width for many accounts", () => {
		const reports = Array.from({ length: 24 }, (_, index) =>
			report("github-copilot", `account-${index + 1}@example.test`, [
				limit("Copilot", "monthly", 30 * 24 * HOUR, (index + 1) / 25),
			]),
		);
		const availableWidth = 40;
		const text = stripVTControlCharacters(renderUsageReports(reports, theme, Date.now(), availableWidth));

		for (const line of text.split("\n")) {
			expect(Bun.stringWidth(line)).toBeLessThanOrEqual(availableWidth);
		}
	});

	it("keeps colliding masked accounts distinct at width 20 with reset suffixes", () => {
		const now = Date.now();
		const reports = ["mailone@example.test", "mailtwo@example.test"].map((email, index) => {
			const accountLimit: UsageReport["limits"][number] = limit(
				"Copilot",
				"monthly",
				30 * 24 * HOUR,
				0.4 + index * 0.1,
			);
			accountLimit.window!.resetsAt = now + 30 * 24 * HOUR;
			return report("github-copilot", email, [accountLimit]);
		});
		const text = stripVTControlCharacters(
			renderUsageReports(reports, theme, now, 20, undefined, { maskAccountLabels: true }),
		);
		const accountHeaders = text.split("\n").filter(line => line.includes("mai") || line.includes("(2)"));

		expect(accountHeaders).toHaveLength(2);
		expect(accountHeaders.some(line => line.includes("(2)"))).toBe(true);
		expect(new Set(accountHeaders).size).toBe(2);
		for (const line of text.split("\n")) {
			expect(Bun.stringWidth(line)).toBeLessThanOrEqual(20);
		}
	});

	it("does not stretch account blocks across surplus terminal width", () => {
		const now = Date.now();
		const reports: UsageReport[] = [
			report("anthropic", "aiforall@ghostit.dev", [limit("Claude 7 Day", "weekly", 7 * 24 * HOUR, 0.4)]),
			report("anthropic", "ualexen92@gmail.com", [limit("Claude 7 Day", "weekly", 7 * 24 * HOUR, 0.2)]),
		];

		const compact = stripVTControlCharacters(renderUsageReports(reports, theme, now, 80));
		const wide = stripVTControlCharacters(renderUsageReports(reports, theme, now, 160));

		expect(wide).toBe(compact);
	});
	it("embeds each account's remaining usage in its bar and keeps the combined total on that row", () => {
		const reports: UsageReport[] = [
			report("anthropic", "aiforall@ghostit.dev", [limit("Claude 7 Day", "weekly", 7 * 24 * HOUR, 0.52)]),
			report("anthropic", "ualexen92@gmail.com", [limit("Claude 7 Day", "weekly", 7 * 24 * HOUR, 0)]),
		];

		const text = stripVTControlCharacters(renderUsageReports(reports, theme, Date.now(), 160));
		const usageLine = text.split("\n").find(line => line.includes("48% free"));

		expect(usageLine).toContain("100% free");
		expect(usageLine).toContain("combined 74% free");
		expect(usageLine).toMatch(/[█▓▒░].*48% free/);
	});

	it("moves the embedded percentage toward the end as remaining usage grows", () => {
		const barLine = (usedFraction: number) => {
			const reports = [
				report("anthropic", "account@example.test", [limit("Claude 7 Day", "weekly", 7 * 24 * HOUR, usedFraction)]),
			];
			return stripVTControlCharacters(renderUsageReports(reports, theme, Date.now(), 80))
				.split("\n")
				.find(line => line.includes("% free"));
		};

		expect(barLine(0.2)?.indexOf("80% free")).toBeGreaterThan(barLine(0.8)?.indexOf("20% free") ?? Number.MAX_VALUE);
	});

	it("uses a gradual red-to-green fill and lets the boundary cross the label only near exhaustion", () => {
		const truecolorTheme = loadThemeSync("dark", { depth: "truecolor" });
		const renderBarLine = (usedFraction: number) => {
			const reports = [
				report("anthropic", "account@example.test", [limit("Claude 7 Day", "weekly", 7 * 24 * HOUR, usedFraction)]),
			];
			return renderUsageReports(reports, truecolorTheme, Date.now(), 80)
				.split("\n")
				.find(line => line.includes("% free"));
		};
		const low = renderBarLine(0.9);
		const mid = renderBarLine(0.5);
		const high = renderBarLine(0.1);
		const rgb = (line: string | undefined) => {
			const match = line?.match(/\x1b\[(?:30;)?(?:38|48);2;(\d+);(\d+);(\d+)m/);
			return match ? match.slice(1).map(Number) : [];
		};
		const [lowRed = 0, lowGreen = 0] = rgb(low);
		const [midRed = 0, midGreen = 0, midBlue = 0] = rgb(mid);
		const [highRed = 0, highGreen = 0] = rgb(high);

		expect(lowRed).toBeGreaterThan(lowGreen);
		expect(midRed).toBeGreaterThan(midGreen);
		expect(midGreen).toBeGreaterThan(midBlue);
		expect(highGreen).toBeGreaterThan(highRed);
		expect(mid).toMatch(/\x1b\[38;2;\d+;\d+;\d+m/);
		expect(mid).toMatch(/\x1b\[48;2;\d+;\d+;\d+m50% free\x1b\[39;49m/);
	});

	it("can anchor the embedded percentage at the right edge while the fill crosses through it", () => {
		const reports = [
			report("anthropic", "account@example.test", [limit("Claude 7 Day", "weekly", 7 * 24 * HOUR, 0.5)]),
		];
		const line = renderUsageReports(reports, theme, Date.now(), 80, undefined, { labelPlacement: "right" })
			.split("\n")
			.find(candidate => candidate.includes("% free"));
		expect(Bun.stripANSI(line ?? "")).toMatch(/50% free$/);
	});

	it("keeps a fully free narrow bar within its requested width", () => {
		for (const width of [1, 2, 9, 10, 12]) {
			const rendered = renderFractionBar(1, width, theme);
			expect(Bun.stringWidth(Bun.stripANSI(rendered))).toBe(width);
		}
	});
	it("uses ANSI-256 escapes for both bar foreground and inverse background", () => {
		const ansi256Theme = loadThemeSync("dark", { depth: "256" });
		const rendered = renderFractionBar(0.5, 20, ansi256Theme);
		expect(rendered).toMatch(/\x1b\[38;5;\d+m/);
		expect(rendered).toMatch(/\x1b\[48;5;\d+m/);
		expect(rendered).not.toMatch(/\x1b\[(?:38|48);2;/);
	});
});
it("masks identities in reset credits, unavailable accounts and deduplicated notes", () => {
	const email = "private@example.test";
	const reports: UsageReport[] = [
		{
			...report(
				"anthropic",
				email,
				[limit("Weekly", "weekly", 7 * 24 * HOUR, 0.5, [`Quota for ${email}`])],
				[`Account ${email}`],
			),
			resetCredits: { availableCount: 2 },
		},
	];
	const output = Bun.stripANSI(
		renderUsageReports(reports, theme, Date.now(), 140, () => ({ email }), {
			maskAccountLabels: true,
			unavailableAccounts: [{ provider: "anthropic", label: "unavailable@example.test" }],
		}),
	);
	expect(output).not.toContain(email);
	expect(output).not.toContain("unavailable@example.test");
	expect(output).toContain("saved resets");
	expect(output).toContain("Account pri***");
	expect(output).toContain("Quota for pri***");
});

it("independently masks organizations in account headers, reset rows and deduplicated notes", () => {
	const organizations = ["Acme North", "Acme South"];
	const reports: UsageReport[] = organizations.map((orgName, index) => ({
		...report(
			"anthropic",
			"visible@example.test",
			[limit("Weekly", "weekly", HOUR, 0.5, [`Limit for ${orgName}`])],
			[`Notes for ${orgName}`],
		),
		metadata: { email: "visible@example.test", orgId: `org-${index}`, orgName },
		resetCredits: { availableCount: 1 },
	}));
	const masked = Bun.stripANSI(
		renderUsageReports(reports, theme, 1, 180, undefined, { maskAccountLabels: false, maskOrganizationNames: true }),
	);
	for (const name of organizations) expect(masked).not.toContain(name);
	expect(masked).toContain("visible@example.test");
	const aliases = [...new Set(masked.match(/Org-[a-f0-9]{16}/g))];
	expect(aliases).toHaveLength(2);
	for (const alias of aliases) {
		expect(masked).toContain(`Notes for ${alias}`);
		expect(masked).toContain(`Limit for ${alias}`);
		expect(masked).toContain(`(${alias}): 1 saved reset`);
	}
	const visible = Bun.stripANSI(
		renderUsageReports(reports, theme, 1, 180, undefined, { maskAccountLabels: true, maskOrganizationNames: false }),
	);
	for (const name of organizations) expect(visible).toContain(name);
	expect(visible).not.toContain("visible@example.test");
	for (const maskAccountLabels of [false, true]) {
		for (const maskOrganizationNames of [false, true]) {
			const output = Bun.stripANSI(
				renderUsageReports(reports, theme, 1, 180, undefined, { maskAccountLabels, maskOrganizationNames }),
			);
			expect(output.includes("visible@example.test")).toBe(!maskAccountLabels);
			for (const name of organizations) expect(output.includes(name)).toBe(!maskOrganizationNames);
		}
	}
});
