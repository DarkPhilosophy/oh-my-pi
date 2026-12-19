/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, it } from "bun:test";
import type { UsageLimit, UsageReport } from "@oh-my-pi/pi-ai";
import { createSurface, signal } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { renderBlock } from "@oh-my-pi/pi-tui/term/render";
import { CORPUS_NOW, describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { PLAIN_THEME } from "@oh-my-pi/pi-tui/theme/plain";
import {
	type DailyActivityPoint,
	UsageDashboardModel,
	type UsageDashboardOptions,
} from "../../../../src/ui/overlays/panels/usage-dashboard-model";
import { UsageDashboard } from "../../../../src/ui/overlays/panels/usage-dashboard";
import { UsageRow, type UsageRowProps } from "../../../../src/ui/overlays/panels/usage-row";
import { USAGE_ITEMS } from "../../../../src/modes/view-model/overlays/usage-row";
import { type Driver, type Mounted, nodeAtKeypath, panelSuite } from "./harness";

process.env.TZ = "UTC";

const NOW = CORPUS_NOW;
const DAY = 86_400_000;

const limit = (
	provider: string,
	windowId: string,
	label: string,
	usedFraction: number | undefined,
	status: UsageLimit["status"],
	resetIn?: number,
): UsageLimit =>
	({
		id: `${provider}:${windowId}:${label}`,
		label,
		scope: { provider, windowId },
		window: { id: windowId, label: windowId, ...(resetIn ? { resetsAt: NOW + resetIn } : {}) },
		amount: usedFraction === undefined ? { used: 12.34, unit: "usd" } : { usedFraction, unit: "percent" },
		status,
	}) as UsageLimit;

const report = (provider: string, email: string, limits: UsageLimit[], extra: Partial<UsageReport> = {}) =>
	({ provider, fetchedAt: NOW - 90_000, limits, metadata: { email }, ...extra }) as UsageReport;

const reports = (): UsageReport[] => [
	report("anthropic", "a@test", [
		limit("anthropic", "5h", "Claude 5h", 0.9, "warning", 3_600_000),
		limit("anthropic", "7d", "Claude Weekly with a very long label that wraps", 1.4, "exhausted", DAY * 3),
		limit("anthropic", "7d", "Claude 7 Day (Fable)", 0.16, "ok"),
		limit("anthropic", "30d", "Monthly", 0.05, "ok"),
		limit("anthropic", "90d", "Quarter", 0.01, "ok"),
	]),
	report("anthropic", "b@test", [limit("anthropic", "5h", "Claude 5h", 0.3, "ok", 1_800_000)]),
	report("openai", "o@test", [
		limit("openai", "5h", "Codex 5h", 0.4, "ok"),
		limit("openai", "spend", "Spend", undefined, "ok"),
	]),
	report("google", "g@test", [limit("google", "5h", "Gemini 5h", 0, "ok")]),
	report("kimi", "k@test", [], { notes: ["no quota API"] }),
];

const isoDay = (back: number) => {
	const d = new Date(NOW - back * DAY);
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const activity: DailyActivityPoint[] = [0, 1, 2, 5, 9, 40, 120, 300].map((back, i) => ({
	day: isoDay(back),
	cost: i % 3 === 0 ? 0 : i * 3.7,
	requests: i * 11,
}));

type Options = Omit<UsageDashboardOptions, "terminalRows" | "now" | "onClose">;
const missing = [
	{ provider: "openai", label: "x@test" },
	{ provider: "zai", label: "z@test" },
];
const DASHBOARDS: Record<string, Partial<Options>> = {
	full: {
		refresh: async () => ({ reports: reports().slice(0, 2), unavailableAccounts: missing }),
		unavailableAccounts: missing,
	},
	loading: { loadActivity: () => new Promise(() => {}) },
	empty: { reports: [], loadActivity: async push => push([]) },
	failed: { loadActivity: () => Promise.reject(new Error(`database locked at ${process.env.HOME}/x.db.`)) },
	stale: {
		loadActivity: async push => {
			push(activity);
			throw new Error("busy");
		},
	},
	"refresh-null": { refresh: async () => null },
	"refresh-error": { refresh: () => Promise.reject(new Error("net\ndown")) },
};

const ALL_USAGE = new Set(USAGE_ITEMS);
const ROWS: Record<string, UsageRowProps> = {};
{
	const usage = (input: number, output: number, cacheRead = 0, cacheWrite = 0) => ({
		input,
		output,
		cacheRead,
		cacheWrite,
	});
	const stamp = new Date(2026, 0, 1, 18, 5, 9).getTime();
	ROWS["row-bare"] = { usage: usage(0, 0), items: ALL_USAGE };
	ROWS["row-fast"] = { usage: usage(100, 500), durationMs: 50, items: ALL_USAGE };
	ROWS["row-full"] = {
		usage: usage(123_456, 7_890, 12_000, 4_000),
		durationMs: 2000,
		ttftMs: 900,
		timestamp: stamp,
		turnElapsedMs: 6_200,
		items: ALL_USAGE,
	};
	ROWS["row-no-throughput"] = {
		usage: usage(1, 0, 5),
		durationMs: 2000,
		ttftMs: 0,
		timestamp: stamp,
		items: ALL_USAGE,
	};
	ROWS["row-elapsed-only"] = { usage: usage(10, 10), turnElapsedMs: 347.2838, items: ALL_USAGE };
}

const settle = () => Bun.sleep(1);

function mountRow(props: UsageRowProps): Mounted {
	return {
		view: () => <UsageRow {...props} />,
		// The recording described with its own clock both times (the steps' contexts never reached it).
		steps: { "hour12 true": () => {}, "hour12 false": () => {} },
	};
}

function mountDashboard(options: Partial<Options>): Mounted {
	const model = new UsageDashboardModel({
		reports: reports(),
		renderDetail: (width, data) => `Detail ${width} ${data.reports.length}\n${"row\n".repeat(40)}end`,
		loadActivity: async push => push(activity),
		onClose: () => {},
		terminalRows: () => 30,
		now: () => NOW,
		...options,
	});
	const emit = (event: Parameters<Driver["emit"]>[0]) => (driver: Driver) => void driver.emit(event);
	return {
		view: () => <UsageDashboard model={model} />,
		ready: settle(),
		steps: {
			settle,
			"tab native detail": emit({ type: "select", key: "head/tabs", item: "detail" }),
			"tab native overview": emit({ type: "activate", key: "tabs", item: "overview" }),
			refresh: async driver => {
				driver.emit({ type: "action", key: "head/refresh", act: "refresh", mods: [] });
				await settle();
			},
			"r key": async driver => {
				driver.press("r");
				await settle();
			},
			r: async driver => {
				driver.press("r");
				await settle();
			},
			"refresh fail": driver => driver.press("r"),
		},
	};
}

panelSuite({
	dir: "overlays/usage-dashboard",
	mount(caseName) {
		const row = ROWS[caseName];
		if (row) return mountRow(row);
		const options = DASHBOARDS[caseName];
		if (!options) throw new Error(`unknown case ${caseName}`);
		return mountDashboard(options);
	},
});

it("returns the mounted terminal Details view to its first row on Home", async () => {
	const model = new UsageDashboardModel({
		reports: [],
		renderDetail: () => Array.from({ length: 40 }, (_, index) => `report row ${index}`).join("\n"),
		loadActivity: async push => push([]),
		onClose: () => {},
		terminalRows: () => 20,
	});
	const surface = createSurface(() => ({ main: <UsageDashboard model={model} /> }));
	const node = () => surface.main()[0]!;
	const key = (id: string) => node().handlers.onKey?.({ id, kind: "press", raw: id });
	const terminal = () => Bun.stripANSI(renderBlock(node(), 80, { theme: PLAIN_THEME, height: 20 }).rows.join("\n"));
	try {
		await model.loaded;
		key("tab");
		key("end");
		expect(terminal()).not.toContain("report row 0");
		expect(key("home")).toBe(true);
		expect(terminal()).toContain("report row 0");
	} finally {
		model.close();
		surface.dispose();
	}
});

it("masks accounts and organizations in both native overview and details", async () => {
	const emails = ["abc-one@example.test", "abc-two@example.test"];
	const org = "Example Internal Organization";
	const source = emails.map((email, index) =>
		report("anthropic", email, [limit("anthropic", "5h", "Claude 5h", 0.4, "ok")], {
			metadata: { email, orgName: org, orgId: "test-org", accountId: `account-${index}`, daybreak: true },
			notes: [`Provider note about ${email} and ${org}`],
		}),
	);
	const model = new UsageDashboardModel({
		reports: source,
		maskAccountLabels: true,
		maskOrganizationNames: true,
		mergeAccounts: false,
		renderDetail: () => "",
		loadActivity: async push => push([]),
		onClose: () => {},
		terminalRows: () => 30,
		now: () => NOW,
	});
	const surface = createSurface(() => ({ main: <UsageDashboard model={model} /> }));
	const env = staticEnvironment(PLAIN_THEME);
	const screen = () => JSON.stringify(surface.main().map(node => describeTree(node, env)));
	try {
		await model.loaded;
		const overview = screen();
		expect(overview).toContain("abc***");
		expect(overview).toContain("abc*** (2)");
		for (const identity of [...emails, org]) expect(overview).not.toContain(identity);
		model.setView("detail");
		const details = screen();
		expect(details).toContain("Provider note about abc***");
		expect(details).toContain("Org-");
		for (const identity of [...emails, org]) expect(details).not.toContain(identity);
	} finally {
		model.close();
	}
});

it("keeps scoped quotas separate and uses the same opaque aliases in Overview and Details", async () => {
	const org = "Synthetic Organization";
	const email = "shared@example.test";
	const weekly = limit("anthropic", "7d", "Weekly", 0.4, "ok");
	const scoped = (accountId: string, projectId: string, fraction: number): UsageLimit => ({
		...weekly,
		scope: { ...weekly.scope, accountId, projectId },
		amount: { usedFraction: fraction, unit: "percent" },
	});
	const metadata = { email, orgName: org, orgId: "private-routing-org" };
	const source = [
		report("anthropic", email, [scoped("private-routing-A", "p-a", 0.2), scoped("private-routing-A", "p-b", 0.4)], {
			metadata,
			resetCredits: { availableCount: 2 },
		}),
		report("anthropic", email, [scoped("private-routing-B", "p-a", 0.7)], { metadata }),
		report(
			"anthropic",
			email,
			[{ ...scoped("private-routing-A", "p-a", 0.3), id: "another-quota", label: "Daily" }],
			{
				metadata,
			},
		),
	];
	const dashboard = new UsageDashboardModel({
		reports: source,
		refresh: async () => ({
			reports: source.map((entry, index) =>
				index === 0
					? { ...entry, metadata: { ...metadata, accountId: "private-routing-A", projectId: "p-b" } }
					: entry,
			),
		}),
		maskAccountLabels: true,
		maskOrganizationNames: true,
		mergeAccounts: false,
		renderDetail: () => "",
		loadActivity: async push => push([]),
		onClose: () => {},
		terminalRows: () => 30,
		now: () => NOW,
	});
	const surface = createSurface(() => ({ main: <UsageDashboard model={dashboard} /> }));
	const env = staticEnvironment(PLAIN_THEME);
	const screen = () => JSON.stringify(surface.main().map(node => describeTree(node, env)));
	try {
		await dashboard.loaded;
		const overview = screen();
		expect(overview).toContain("sha*** (3) (Org-");
		expect(overview).not.toContain("sha*** (4) (Org-");
		expect(overview).not.toContain("2 resets banked");
		dashboard.key("m");
		expect(screen().match(/"t":"2 resets banked"/g)).toHaveLength(1);
		dashboard.setView("detail");
		const details = screen();
		for (const value of [overview, details]) {
			for (const identity of [email, org, "private-routing-"]) expect(value).not.toContain(identity);
			expect(value).toContain("sha*** (2) (Org-");
			expect(value).toContain("sha*** (3) (Org-");
		}
		expect(details).toContain("Daily");
		expect(details).toContain("Report resets");
		expect(details).toContain("2 saved resets");
		await dashboard.refresh();
		expect(screen()).not.toContain("Report resets");
		expect(screen()).toContain("Resets · sha*** (2) (Org-");
		dashboard.setView("overview");
		dashboard.key("m");
		const quotas = nodeAtKeypath(surface.main()[0]!, "overview/quotas");
		const cardWithResets = quotas
			?.children()
			.map(node => JSON.stringify(describeTree(node, env)))
			.find(node => node.includes("2 resets banked"));
		expect(cardWithResets).toContain("sha*** (2) (Org-");
	} finally {
		dashboard.close();
	}
});

it("applies temporary privacy and merge controls to the live mounted dashboard without modifying settings", async () => {
	const options: UsageDashboardOptions = {
		reports: [
			report("anthropic", "first@example.test", [limit("anthropic", "5h", "Short quota", 0.4, "ok")], {
				metadata: { email: "first@example.test", orgName: "Synthetic Team", orgId: "org-one" },
				notes: ["first@example.test · Synthetic Team"],
			}),
			report("anthropic", "second@example.test", [limit("anthropic", "5h", "Short quota", 0.8, "ok")]),
		],
		maskAccountLabels: true,
		maskOrganizationNames: true,
		mergeAccounts: true,
		renderDetail: (_width, _reports, display) =>
			`${display.maskAccountLabels ? "fir***" : "first@example.test"} · ${display.maskOrganizationNames ? "Org-hidden" : "Synthetic Team"}`,
		loadActivity: async () => {},
		onClose: () => {},
		terminalRows: () => 30,
		now: () => NOW,
	};
	const model = new UsageDashboardModel(options);
	const surface = createSurface(() => ({ main: <UsageDashboard model={model} /> }));
	const env = staticEnvironment(PLAIN_THEME);
	const node = () => surface.main()[0]!;
	const screen = () => JSON.stringify(describeTree(node(), env));
	const key = (id: string) => node().handlers.onKey?.({ id, kind: "press", raw: id });
	try {
		await model.loaded;
		expect(screen()).toContain("2 accounts");
		key("m");
		expect(screen()).not.toContain("2 accounts");
		expect(screen()).toContain("fir***");
		key("d");
		expect(model.detailLines(80)[0]).toBe("fir*** · Org-hidden");
		key("p");
		expect(model.detailLines(80)[0]).toBe("first@example.test · Org-hidden");
		expect(screen()).toContain("first@example.test");
		expect(screen()).not.toContain("Synthetic Team");
		key("o");
		expect(model.detailLines(80)[0]).toBe("first@example.test · Synthetic Team");
		expect(screen()).toContain("Synthetic Team");
		expect(key("m")).toBe(false);
		expect(options).toMatchObject({ maskAccountLabels: true, maskOrganizationNames: true, mergeAccounts: true });
	} finally {
		model.close();
	}
});

it.each(["moving", "right"] as const)("places the percentage once per quota with %s labels", async labelPlacement => {
	const dashboard = new UsageDashboardModel({
		reports: [report("anthropic", "one@example.test", [limit("anthropic", "5h", "Short quota", 0.5, "ok")])],
		labelPlacement,
		renderDetail: () => "",
		loadActivity: async push => push([]),
		onClose: () => {},
		terminalRows: () => 30,
		now: () => NOW,
	});
	const surface = createSurface(() => ({ main: <UsageDashboard model={dashboard} /> }));
	const env = staticEnvironment(PLAIN_THEME);
	try {
		await dashboard.loaded;
		const tree = JSON.stringify(surface.main().map(node => describeTree(node, env)));
		if (labelPlacement === "moving") {
			expect(tree).toContain('"label":[{"t":"50% left"}]');
			expect(tree).not.toContain("omp.usage.pct");
		} else {
			expect(tree).not.toContain('"label":[{"t":"50% left"}]');
			expect(tree.match(/omp\.usage\.pct/g)).toHaveLength(1);
		}
	} finally {
		dashboard.close();
	}
});

it("preserves distinguishing narrow account headings and organization aliases across a refresh", async () => {
	const who = ["abc-first@example.test", "abc-second@example.test", "abc-last@example.test"];
	const source = who.map((email, index) =>
		report("anthropic", email, [limit("anthropic", "5h", "Short quota", 0.4 + index / 10, "ok")], {
			metadata: { email, orgName: "Original Example Team", orgId: index === 2 ? "two" : "one" },
		}),
	);
	const model = new UsageDashboardModel({
		reports: source,
		maskAccountLabels: true,
		maskOrganizationNames: true,
		mergeAccounts: false,
		renderDetail: () => "",
		refresh: async () => ({
			reports: source.map(r => ({ ...r, metadata: { ...r.metadata, orgName: "Renamed Example Team" } })),
		}),
		loadActivity: async push => push([]),
		onClose: () => {},
		terminalRows: () => 30,
		now: () => NOW,
	});
	const surface = createSurface(() => ({ main: <UsageDashboard model={model} /> }));
	const env = staticEnvironment(PLAIN_THEME);
	const root = () => surface.main()[0]!;
	const aliases = () => [...new Set(JSON.stringify(describeTree(root(), env)).match(/Org-[0-9a-f]{16}/g))].sort();
	try {
		await model.loaded;
		const before = aliases();
		expect(before).toHaveLength(2);
		const terminal = Bun.stripANSI(renderBlock(root(), 112, { theme: PLAIN_THEME, height: 30 }).rows.join("\n"));
		expect(terminal).toMatch(/\(2\) \(Org-/);
		expect(terminal).not.toContain("Original Example Team");
		await model.refresh();
		expect(aliases()).toEqual(before);
		expect(JSON.stringify(describeTree(root(), env))).not.toContain("Renamed Example Team");
	} finally {
		model.close();
	}
});

it("updates the native request clock without synthesizing throughput for a fast request", () => {
	const hour12 = signal(false);
	const timestamp = new Date(2026, 0, 1, 18, 5, 9);
	const usage = { input: 100, output: 500, cacheRead: 0, cacheWrite: 0 };
	const surface = createSurface(() => ({
		main: [
			<UsageRow usage={usage} durationMs={50} items={ALL_USAGE} />,
			<UsageRow usage={usage} durationMs={2000} timestamp={timestamp.getTime()} hour12={hour12} items={ALL_USAGE} />,
		],
	}));
	const env = staticEnvironment(PLAIN_THEME);
	const views = () => surface.main().map(node => JSON.stringify(describeTree(node, env)));
	expect(views()[0]).not.toContain("tok/s");
	expect(views()[1]).toContain("250.0 tok/s");
	expect(views()[1]).toContain("2026-01-01 18:05:09");
	hour12.set(true);
	const localized = timestamp.toLocaleTimeString([], {
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
		hour12: true,
	});
	expect(views()[1]).toContain(`2026-01-01 ${localized}`);
	hour12.set(false);
	expect(views()[1]).toContain("2026-01-01 18:05:09");
});
