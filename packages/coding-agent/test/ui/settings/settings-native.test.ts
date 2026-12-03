import { describe, expect, it } from "bun:test";
import { jsx } from "@oh-my-pi/pi-tui/jsx-runtime";
import { TSP_KINDS, type TspPrefsProps, type TspRowsProps } from "@oh-my-pi/pi-wire";
import { Shell } from "../../../src/ui/shell/shell";
import type { SettingsDisplayEntry, SettingsHost } from "../../../src/config/settings-defs";
import { SettingsWindow } from "../../../src/ui/overlays/settings/settings";
import { nativeShell } from "../../helpers/native-shell";
import { settingsScreen, setupSettingsWindow } from "../../helpers/settings-window";

const entries: readonly SettingsDisplayEntry[] = [
	{
		path: "theme.dark",
		type: "string",
		defaultValue: "dark",
		ui: { tab: "appearance", group: "Theme", label: "Dark theme", description: "Theme on dark", options: "runtime" },
	},
	{
		path: "display.colorBlind",
		type: "boolean",
		defaultValue: false,
		ui: { tab: "appearance", group: "Theme", label: "Color-blind mode", description: "Blue additions" },
	},
	{
		path: "display.risky",
		type: "boolean",
		defaultValue: false,
		ui: {
			tab: "appearance",
			group: "Status Line",
			label: "Risky",
			description: "Risk setting",
			warning: "May restrict access",
		},
	},
	{
		path: "todo.backend",
		type: "string",
		defaultValue: "native",
		ui: { tab: "tools", label: "Backend", description: "Where the list goes", options: "runtime" },
	},
	{
		path: "compaction.thresholdPercent",
		type: "number",
		defaultValue: -1,
		ui: {
			tab: "context",
			label: "Threshold",
			description: "When to compact",
			options: [
				{ value: "default", label: "Default" },
				{ value: "50", label: "50%" },
				{ value: "80", label: "80%" },
			],
		},
	},
	{ path: "shell.path", type: "string", defaultValue: "", ui: { tab: "shell", label: "Shell path", description: "" } },
	{
		path: "edit.mode",
		type: "enum",
		enumValues: ["hashline", "sloppy"],
		defaultValue: "hashline",
		ui: { tab: "files", label: "Edit mode", description: "" },
	},
	{
		path: "providers.order",
		type: "array",
		defaultValue: ["a", "b"],
		ui: {
			tab: "providers",
			label: "Order",
			description: "",
			ordered: true,
			options: [
				{ value: "a", label: "A" },
				{ value: "b", label: "B" },
				{ value: "c", label: "C" },
			],
		},
	},
	{
		path: "providers.example",
		type: "array",
		defaultValue: [],
		credential: true,
		ui: { tab: "providers", label: "Example", description: "", editor: "json" },
	},
];

const runtimeOptions = new Map([
	[
		"todo.backend",
		[
			{ value: "native", label: "Native" },
			{ value: "ext", label: "Ext\x1b[31m Backend\x1b]0;title\x07", description: "first\nsecond\x1b[2J line" },
		],
	],
]);

function settingsFixture(initial: Record<string, unknown> = {}) {
	const values = new Map(entries.map(entry => [entry.path, entry.defaultValue]));
	for (const [id, value] of Object.entries(initial)) values.set(id, value);
	const settings: SettingsHost = {
		entries,
		get: id => values.get(id),
		set: (id, value) => void values.set(id, value),
		unset: id => void values.set(id, entries.find(entry => entry.path === id)?.defaultValue),
		normalizeProviderLimits: () => ({}),
		validateProviderLimits: () => ({}),
	};
	return {
		settings,
		values,
		runtimeOptions,
		providers: [],
		availableThinkingLevels: [],
		availableThemes: ["dark", "light", "titanium"],
	};
}

async function openSettings(initial: Record<string, unknown> = {}) {
	const ui = await nativeShell();
	const context = settingsFixture(initial);
	const changes: [string, unknown][] = [];
	const previews: string[] = [];
	const overlay = ui.shell.overlays.show(() =>
		SettingsWindow({
			context,
			callbacks: {
				onChange: (id, value) => changes.push([id, value]),
				onCancel: () => { },
				onThemePreview: name => void previews.push(name),
				describeStatusLinePreview: () => jsx("text", { text: "STATUS_SAMPLE" }),
			},
		}),
	);
	const id = ui.node("prefs").id;
	const prefs = () => ui.node("prefs").p as unknown as TspPrefsProps;
	return {
		...ui,
		...context,
		changes,
		previews,
		prefs,
		row(name: string) {
			const row = prefs()
				.sections.flatMap(section => section.rows)
				.find(row => row.id === name);
			if (!row) throw new Error(`Missing prefs row ${name}`);
			return row;
		},
		page(idValue: string) {
			ui.send({ ev: "action", sf: ui.sf, id, act: "page", value: idValue });
		},
		activate(item: string) {
			ui.send({ ev: "activate", sf: ui.sf, id, item });
		},
		select(item: string) {
			ui.send({ ev: "select", sf: ui.sf, id, item });
		},
		change(item: string, value: string | number | boolean | string[] | null) {
			ui.send({ ev: "change", sf: ui.sf, id, item, value });
		},
		close(value: string) {
			ui.send({ ev: "action", sf: ui.sf, id, act: "close", value });
		},
		preview() {
			return ui.children(ui.node("prefs")).find(node => node.p.role === "omp.prefs.preview.status");
		},
		async [Symbol.asyncDispose]() {
			overlay.close();
			await ui[Symbol.asyncDispose]();
		},
	};
}

describe("settings over the negotiated native protocol", () => {
	const mountSettingsWindow = setupSettingsWindow();

	it("keeps settings usable in a generic card when a native peer has no prefs kind", async () => {
		await using ui = await nativeShell(new Shell(), { kinds: TSP_KINDS.filter(kind => kind !== "prefs") });
		const context = settingsFixture();
		const overlay = ui.shell.overlays.show(() =>
			SettingsWindow({
				context,
				viewportRows: () => ui.shell.size().rows,
				callbacks: { onChange: () => { }, onCancel: () => { } },
			}),
		);
		const screen = () =>
			ui
				.children(ui.node("card", "settings-fallback"))
				.flatMap(node => (node.p as unknown as TspRowsProps).lines)
				.map(row => Bun.stripANSI(row))
				.join("\n");
		expect(ui.shell.focused()).toBe(overlay.node);
		expect(screen()).toContain("Dark theme");
		ui.type("\x1b[B");
		ui.type("\r");
		expect(context.values.get("display.colorBlind")).toBe(true);
		ui.type("shell path");
		ui.type("\r");
		for (const ch of "/bin/fish") ui.type(ch);
		ui.type("\r");
		expect(context.values.get("shell.path")).toBe("/bin/fish");
		expect(screen()).toContain("/bin/fish");
	});

	it("publishes Appearance's status preview as a child, not an editable row, and removes it when leaving Appearance", async () => {
		await using ui = await openSettings({ "display.colorBlind": true, "compaction.thresholdPercent": 80 });
		const preview = ui.preview()!;
		expect(ui.children(preview).map(node => node.p.text)).toEqual(["STATUS_SAMPLE"]);
		expect(ui.prefs().sections.map(section => section.id)).toEqual(["theme", "status-line"]);
		expect(
			ui
				.prefs()
				.sections.flatMap(section => section.rows)
				.some(row => row.id === "status-preview"),
		).toBe(false);
		expect(
			ui
				.prefs()
				.pages.filter(page => page.changed)
				.map(({ id, changed }) => [id, changed]),
		).toEqual([
			["appearance", 1],
			["context", 1],
		]);
		expect(ui.row("display.risky").warning).toBe("May restrict access");
		ui.page("shell");
		expect(ui.prefs().page).toBe("shell");
		expect(ui.preview()).toBeUndefined();
	});

	it("sanitizes runtime labels and stale values without changing the saved option identity", async () => {
		const junk = "stale\x1b]0;title\x07\x1b[2J";
		await using ui = await openSettings({ "todo.backend": junk });
		ui.page("tools");
		expect(ui.row("todo.backend").control).toMatchObject({
			k: "choice",
			value: "stale",
			options: [
				{ value: "native", label: "Native" },
				{ value: "ext", label: "Ext Backend", detail: "first second line" },
			],
		});
		expect(ui.values.get("todo.backend")).toBe(junk);
		ui.change("todo.backend", "ext");
		expect(ui.changes).toEqual([["todo.backend", "ext"]]);
		expect(ui.values.get("todo.backend")).toBe("ext");
	});

	it("maps native stepper numbers to stored numbers, including the default step", async () => {
		await using ui = await openSettings();
		ui.page("context");
		expect(ui.row("compaction.thresholdPercent").control).toEqual({
			k: "number",
			value: -1,
			labels: { "-1": "Default", "50": "50%", "80": "80%" },
		});
		ui.change("compaction.thresholdPercent", 50);
		expect(ui.values.get("compaction.thresholdPercent")).toBe(50);
		ui.change("compaction.thresholdPercent", -1);
		expect(ui.values.get("compaction.thresholdPercent")).toBe(-1);
		expect(ui.prefs().editing).toBeUndefined();
	});

	it("clears the reset badge and follows native keyboard focus and grouped search", async () => {
		await using ui = await openSettings({ "display.colorBlind": true });
		ui.type("\x1b[B");
		expect(ui.prefs().focus).toBe("display.colorBlind");
		expect(ui.row("display.colorBlind")).toMatchObject({
			changed: true,
			defaultLabel: "Off",
			control: { k: "switch", on: true },
		});
		ui.change("display.colorBlind", null);
		expect(ui.row("display.colorBlind")).toMatchObject({ control: { k: "switch", on: false } });
		expect(ui.prefs().pages.find(page => page.id === "appearance")?.changed).toBeUndefined();
		ui.type("th");
		expect(ui.prefs().query).toBe("th");
		expect(ui.prefs().sections.map(section => section.id)).toContain("appearance/theme");
		expect(ui.prefs().sections.every(section => section.page !== undefined)).toBe(true);
		ui.page("context");
		expect(ui.prefs().query).toBeUndefined();
		expect(ui.prefs().page).toBe("context");
	});

	it("reverts a theme hover on dismissal but applies an explicit native menu choice", async () => {
		await using ui = await openSettings();
		expect(ui.row("theme.dark").control).toMatchObject({ k: "choice", value: "dark", style: "menu", mono: true });
		ui.activate("theme.dark");
		ui.select("theme.dark=titanium");
		expect(ui.prefs().editing).toEqual({ row: "theme.dark", option: "titanium" });
		expect(ui.previews).toEqual(["titanium"]);
		ui.close("theme.dark");
		expect(ui.prefs().editing).toBeUndefined();
		expect(ui.previews).toEqual(["titanium", "dark"]);
		expect(ui.values.get("theme.dark")).toBe("dark");
		ui.change("theme.dark", "light");
		expect(ui.values.get("theme.dark")).toBe("light");
		ui.page("files");
		ui.activate("edit.mode");
		expect(ui.prefs().editing).toEqual({ row: "edit.mode", option: "hashline" });
		ui.select("edit.mode=sloppy");
		expect(ui.prefs().editing).toEqual({ row: "edit.mode", option: "sloppy" });
		ui.change("edit.mode", "sloppy");
		expect(ui.values.get("edit.mode")).toBe("sloppy");
		expect(ui.prefs().editing).toBeUndefined();
	});

	it("echoes nonsecret drafts and cursor, and saves through both keyboard and native pointer submission", async () => {
		await using ui = await openSettings();
		ui.page("shell");
		ui.activate("shell.path");
		for (const ch of "/bin/zsh") ui.type(ch);
		expect(ui.prefs().editing).toEqual({ row: "shell.path", draft: "/bin/zsh", cursor: 8 });
		ui.type("\r");
		expect(ui.values.get("shell.path")).toBe("/bin/zsh");
		ui.change("shell.path", "/bin/fish");
		expect(ui.values.get("shell.path")).toBe("/bin/fish");
		expect(ui.prefs().editing).toBeUndefined();
	});

	it("masks credential arrays in wire rows, drafts and terminal output without saving the mask", async () => {
		const original = "SYNTHETIC_OLD_VALUE";
		const replacement = "SYNTHETIC_NEW_VALUE";
		const initial = { "providers.example": [original] };
		await using ui = await openSettings(initial);
		ui.page("providers");
		expect(JSON.stringify(ui.row("providers.example").control)).not.toContain(original);
		ui.activate("providers.example");
		expect(ui.prefs().editing?.draft).toMatch(/^•+$/);
		ui.type("\x01");
		ui.type("\x0b");
		for (const ch of JSON.stringify([replacement])) ui.type(ch);
		expect(ui.prefs().editing?.draft).toMatch(/^•+$/);
		ui.type("\r");
		expect(ui.values.get("providers.example")).toEqual([replacement]);

		const context = settingsFixture(initial);
		const term = mountSettingsWindow({ context });
		try {
			term.type("providers.example");
			term.press("enter");
			const rows = settingsScreen(term);
			expect(rows).toContain("••••");
			expect(rows).not.toContain(original);
		} finally {
			term.dispose();
		}
	});

	it("updates the ordered-chip row and page badge without closing the active editor", async () => {
		await using ui = await openSettings();
		ui.page("providers");
		expect(ui.row("providers.order").control).toMatchObject({ k: "multi", values: ["a", "b"], ordered: true });
		ui.change("providers.order", ["c", "a"]);
		expect(ui.row("providers.order").control).toMatchObject({ values: ["c", "a"] });
		expect(ui.values.get("providers.order")).toEqual(["c", "a"]);
		ui.change("providers.order", null);
		ui.activate("providers.order");
		ui.change("providers.order", ["a", "c"]);
		expect(ui.row("providers.order")).toMatchObject({ changed: true, control: { values: ["a", "c"] } });
		expect(ui.prefs().pages.find(page => page.id === "providers")?.changed).toBe(1);
		expect(ui.prefs().editing?.row).toBe("providers.order");
	});
});
