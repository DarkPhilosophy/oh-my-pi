import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage, type UsageReport } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgUsageMaskAccountLabels, cfgUsageMergeAccounts } from "@oh-my-pi/pi-coding-agent/commands/settings";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import { buildUsageReportText } from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/usage-report";
import * as activityClient from "@oh-my-pi/pi-coding-agent/stats/activity-client";
import { signal, type UiNode } from "@oh-my-pi/pi-tui";
import { renderBlock } from "@oh-my-pi/pi-tui/term/render";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { TSP_KINDS } from "@oh-my-pi/pi-wire";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { SessionInfo } from "../src/ui/overlays/panels/session-info";
import { Overlays } from "../src/ui/shell/overlays";
import { initTheme } from "../src/ui/theme/service";
import { nativeShell } from "./helpers/native-shell";

const email = "private@example.test";
const reports: UsageReport[] = [
	{
		provider: "anthropic",
		fetchedAt: 1,
		metadata: { email, orgName: "Team" },
		notes: [`Account ${email}`],
		resetCredits: { availableCount: 2 },
		limits: [
			{
				id: "weekly",
				label: "Weekly",
				scope: { provider: "anthropic", accountId: "sensitive-account" },
				amount: { usedFraction: 0.5, unit: "percent" },
				notes: [`Quota for ${email}`],
			},
		],
	},
];
beforeAll(async () => {
	await initTheme();
});
afterEach(() => {
	vi.restoreAllMocks();
});

function usageSelector(settings: Settings, authStorage: AuthStorage, shell: Pick<InteractiveModeContext["shell"], "overlays" | "focus" | "size" | "native">) {
	return new SelectorController({
		settings,
		session: { modelRegistry: { authStorage }, getUsageReportingModelSelectors: () => [] },
		shell,
	} as unknown as InteractiveModeContext);
}

function terminalUsage(settings: Settings, authStorage: AuthStorage) {
	const focused = signal<UiNode | null>(null);
	const focus = (node: UiNode | null) => focused.set(node);
	const overlays = new Overlays({ focused, focus, fallback: () => null });
	const size = () => ({ columns: 120, rows: 40 });
	const selector = usageSelector(settings, authStorage, { overlays, focus, size, native: () => false });
	return {
		selector,
		press(id: string) {
			overlays.top()?.node.handlers.onKey?.({ id, raw: id === "escape" ? "\x1b" : id, kind: "press" });
		},
		render() {
			const node = overlays.top()?.node;
			if (!node) throw new Error("Usage overlay is not mounted");
			return Bun.stripANSI(renderBlock(node, 120, { theme: currentTheme(), height: 40 }).rows.join("\n"));
		},
		close: () => overlays.closeAll(),
	};
}

describe("usage setting side effects", () => {
	it("loads global privacy into the overlay and text report without persisting temporary toggles", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "usage-privacy-"));
		const agentDir = path.join(root, "agent");
		const cwd = path.join(root, "project");
		await fs.mkdir(agentDir);
		await fs.mkdir(cwd);
		const config = "usage:\n  maskAccountLabels: true\n  mergeAccounts: false\n";
		await Bun.write(path.join(agentDir, "config.yml"), config);
		const authStorage = await AuthStorage.create(":memory:");
		try {
			const settings = await Settings.loadReadOnly({ agentDir, cwd });
			vi.spyOn(activityClient, "loadDailyActivity").mockImplementation(async push => {
				push([]);
			});
			const view = terminalUsage(settings, authStorage);
			try {
				view.selector.showUsageDashboard(reports);
				expect(view.render()).not.toContain(email);
				view.press("p");
				expect(view.render()).toContain(email);
				view.press("escape");
				expect(cfgUsageMaskAccountLabels.get(settings)).toBe(true);
				expect(await Bun.file(path.join(agentDir, "config.yml")).text()).toBe(config);
				view.selector.showUsageDashboard(reports);
				expect(view.render()).not.toContain(email);
				const text = await buildUsageReportText({
					settings,
					session: { model: undefined, fetchUsageReports: async () => reports },
				} as never);
				expect(text).not.toContain(email);
				expect(text).toContain("Account pri***");
				expect(text).toContain("saved rate-limit resets");
			} finally {
				view.close();
			}
		} finally {
			authStorage.close();
			await fs.rm(root, { recursive: true, force: true });
		}
	});
	it("lets one session mask usage without changing another session or the default report", async () => {
		const normal = Settings.isolated({ "usage.maskAccountLabels": false });
		const masked = Settings.isolated({ "usage.maskAccountLabels": true });
		const render = (settings: Settings) =>
			buildUsageReportText({
				settings,
				session: { model: undefined, fetchUsageReports: async () => reports },
			} as never);
		expect(await render(normal)).toContain(email);
		expect(await render(masked)).not.toContain(email);
		expect(await render(normal)).toContain(email);
	});
});

it("organization privacy seeds both reports and temporary overlay controls without hiding email or saving toggles", async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "usage-org-privacy-"));
	const agentDir = path.join(root, "agent");
	const cwd = path.join(root, "project");
	await fs.mkdir(agentDir);
	await fs.mkdir(cwd);
	const config = "usage:\n  maskAccountLabels: false\n  maskOrganizationNames: true\n  mergeAccounts: false\n";
	await Bun.write(path.join(agentDir, "config.yml"), config);
	const authStorage = await AuthStorage.create(":memory:");
	try {
		const settings = await Settings.loadReadOnly({ agentDir, cwd });
		vi.spyOn(activityClient, "loadDailyActivity").mockImplementation(async push => {
			push([]);
		});
		await using ui = await nativeShell();
		const selector = usageSelector(settings, authStorage, ui.shell);
		const screen = () => JSON.stringify(ui.tree(ui.node("overlay").id));
		selector.showUsageDashboard(reports);
		expect(screen()).not.toContain("Team");
		expect(screen()).toContain(email);
		ui.send({ ev: "select", sf: ui.sf, id: ui.node("tabs", "tabs").id, item: "detail" });
		expect(screen()).not.toContain("Team");
		ui.click("button", "organization-privacy");
		expect(screen()).toContain("Team");
		ui.type("o");
		expect(screen()).not.toContain("Team");
		ui.click("button", "organization-privacy");
		ui.click("button", "close");
		selector.showUsageDashboard(reports);
		expect(screen()).not.toContain("Team");
		const text = await buildUsageReportText({
			settings,
			session: { model: undefined, fetchUsageReports: async () => reports },
		} as never);
		expect(text).not.toContain("Team");
		expect(text).toContain(email);
		expect(await Bun.file(path.join(agentDir, "config.yml")).text()).toBe(config);
	} finally {
		authStorage.close();
		await fs.rm(root, { recursive: true, force: true });
	}
});

describe("selector setting side effects", () => {
	it("keeps account labels masked when only the active session enables masking", async () => {
		vi.spyOn(activityClient, "loadDailyActivity").mockImplementation(async push => push([]));
		const normal = Settings.isolated({ "usage.maskAccountLabels": false });
		const authStorage = await AuthStorage.create(":memory:");
		const scoped = Settings.isolated();
		cfgUsageMaskAccountLabels.override(scoped, true);
		cfgUsageMergeAccounts.override(scoped, false);
		const view = terminalUsage(scoped, authStorage);
		try {
			view.selector.showUsageDashboard(reports);
			expect(view.render()).not.toContain(email);
			view.press("p");
			expect(view.render()).toContain(email);
			expect(cfgUsageMaskAccountLabels.get(normal)).toBe(false);
		} finally {
			view.close();
			authStorage.close();
		}
	});
});

it("preserves quota labels and activity on a native peer without meters or charts", async () => {
	vi.spyOn(activityClient, "loadDailyActivity").mockImplementation(async push => {
		const today = new Date();
		const day = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
		push([{ day, cost: 0.13, requests: 2, totalTokens: 200 }]);
	});
	const authStorage = await AuthStorage.create(":memory:");
	try {
		await using ui = await nativeShell(undefined, { kinds: TSP_KINDS.filter(kind => kind !== "meter" && kind !== "chart") });
		const settings = Settings.isolated({ "usage.labelPlacement": "moving" });
		usageSelector(settings, authStorage, ui.shell).showUsageDashboard(reports);
		expect(ui.node("progress").p).toMatchObject({ value: 0.5, label: [{ t: "50% left" }] });
		const table = ui.node("table", "table");
		expect(JSON.stringify(table.p.rows)).toContain("■");
		expect(JSON.stringify(ui.tree(table.parent!))).toContain("$0.13 · 2 requests");
		expect(() => ui.node("chart")).toThrow();
		expect(() => ui.node("meter")).toThrow();
	} finally {
		authStorage.close();
	}
});

it("keeps the session context measurement on native peers without meters", async () => {
	await using ui = await nativeShell(undefined, { kinds: TSP_KINDS.filter(kind => kind !== "meter") });
	const theme = currentTheme();
	ui.shell.overlays.show(() =>
		SessionInfo({
			report: `${theme.fg("dim", "ID:")} test-session`,
			theme,
			rows: () => ui.shell.size().rows,
			context: { tokens: 41_200, contextWindow: 200_000, percent: 20.6 },
			onClose: () => { },
		}),
	);
	expect(ui.node("progress", "meter").p).toMatchObject({
		value: expect.closeTo(0.206, 6),
		title: "41,200 of 200,000 tokens",
	});
});
