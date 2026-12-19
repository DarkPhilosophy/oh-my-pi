import { expect, test } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { AdvisorConfigScope, WatchdogConfigDoc } from "../../../src/advisor/advisor-config-types";
import { resolveModelOverride } from "../../../src/config/model-resolver";
import {
	AdvisorConfigOverlay,
	type AdvisorConfigCallbacks,
	type AdvisorConfigDeps,
} from "../../../src/ui/overlays/advisor-config";
import { type LayerTerminal, mountLayer } from "../../helpers/layer-terminal";

function mount(
	doc: WatchdogConfigDoc,
	options: { deps?: Partial<AdvisorConfigDeps>; effects?: Partial<AdvisorConfigCallbacks>; rows?: number } = {},
) {
	const saved: { scope: AdvisorConfigScope; doc: WatchdogConfigDoc }[] = [];
	const notices: string[] = [];
	const layer = mountLayer(
		() =>
			AdvisorConfigOverlay({
				scope: "project",
				doc,
				deps: {
					getAvailableModels: () => [],
					resolveModel: selector =>
						resolveModelOverride([selector], {
							getAvailable: options.deps?.getAvailableModels ?? (() => []),
						}).model,
					mruOrder: [],
					defaultToolNames: new Set(["read", "grep", "glob"]),
					scopedModels: [],
					availableToolNames: ["read", "grep", "glob", "web_search"],
					...options.deps,
				},
				callbacks: {
					loadDoc: async () => ({ advisors: [] }),
					save: async (scope, value) => void saved.push({ scope, doc: structuredClone(value) }),
					close: () => {},
					notify: message => notices.push(message),
					...options.effects,
				},
			}),
		{ columns: 120, rows: options.rows, fullscreen: true, focusKind: "prefs" },
	);
	return { ...layer, saved, notices, [Symbol.dispose]: () => layer.dispose() };
}

function point(ui: LayerTerminal, label: string, side: "roster" | "editor" = "roster", occurrence = 0): void {
	const matching = ui.lines().flatMap((line, i) => {
		const text = side === "roster" ? line.slice(0, 40) : line.slice(45);
		return text.includes(label) ? [i] : [];
	});
	const row = matching[occurrence];
	if (row === undefined) throw new Error(`Not on screen: ${label}\n${ui.text()}`);
	ui.handleInput(`\x1b[<0;${side === "roster" ? 5 : 65};${row + 1}M`);
}

function routedModel(id: string, reasoning = false) {
	return buildModel({
		id,
		name: id,
		api: "openai-completions",
		provider: "openrouter",
		baseUrl: "https://example.com",
		reasoning,
		thinking: reasoning ? { efforts: [Effort.Low, Effort.High], mode: "effort" } : undefined,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 1024,
	});
}

test.each([false, true])(
	"keeps the literal model with a shared selector prefix (explicit effort: %s)",
	async reasoning => {
		const selector = `openrouter/route:free${reasoning ? ":high" : ""}`;
		using ui = mount(
			{ advisors: [{ name: "Architecture", model: selector }] },
			{
				deps: { getAvailableModels: () => [routedModel("route"), routedModel("route:free", reasoning)] },
			},
		);
		point(ui, "Architecture");
		point(ui, "Model", "editor");
		ui.press("enter");
		if (reasoning) ui.press("enter");
		ui.press("escape");
		point(ui, "Save & apply");
		await Promise.resolve();
		expect(ui.saved[0]?.doc.advisors[0]?.model).toBe(selector);
	},
);

test("moves a single selection marker from the active roster to the advisor's fields and edits them in place", async () => {
	using ui = mount(
		{ advisors: [{ name: "Architecture", reviewInterval: 7 }] },
		{ effects: { loadDoc: async () => ({ advisors: [{ name: "Global reviewer" }] }) } },
	);
	await Promise.resolve();
	await Promise.resolve();
	const cursor = currentTheme().symbols.symbol("nav.cursor") || ">";
	const focused = (): string[] =>
		ui
			.lines()
			.flatMap(line => line.split(currentTheme().symbols.box.vertical))
			.filter(pane => pane.trimStart().startsWith(`${cursor} `));
	expect(ui.text()).toContain("Global reviewer");
	expect(focused()).toEqual([expect.stringContaining("Architecture")]);
	ui.press("enter");
	expect(focused()).toEqual([expect.stringMatching(/Enabled\s+on/)]);
	expect(ui.text()).toMatch(/Review interval\s+7/);
	ui.press("down");
	expect(focused()).toEqual([expect.stringContaining("Name")]);
	// The name is edited in its own row: the marker stays on it and the rest of the page stays drawn.
	ui.press("enter");
	expect(focused()).toEqual([expect.stringContaining("Name")]);
	expect(ui.text()).toMatch(/Review interval\s+7/);
	ui.press("escape");
	expect(focused()).toEqual([expect.stringContaining("Name")]);
	ui.press("escape");
	expect(focused()).toEqual([expect.stringContaining("Architecture")]);
});

test("paints full-height roster and preview without leaking control sequences from names", () => {
	const hostile = "Sec\turity\x1b[31m\nreview";
	using ui = mount({ advisors: [{ name: hostile }, { name: "No tools", tools: [] }] }, { rows: 24 });
	const initial = ui.render();
	expect(initial).toHaveLength(24);
	expect(initial.join("\n")).not.toMatch(/\x1b\[31m|\t/);
	expect(ui.text()).toContain("Sec urity review");
	expect(ui.text()).toContain("read, grep, glob (default)");
	ui.handleInput("\x1b[<65;80;3M");
	ui.press("down");
	expect(ui.text()).toContain("no tools");
	expect(ui.text()).not.toContain("read, grep, glob (default)");
	point(ui, "Sec urity review");
	point(ui, "Instructions", "editor");
	// The instructions open in place under the sanitized advisor's heading, beside its other fields.
	expect(ui.lines()[1]?.slice(45)).toContain("Sec urity review");
	expect(ui.text()).toContain("external editor");
	expect(ui.text()).toMatch(/Tools\s+read, grep, glob \(default\)/);
	expect(ui.render().join("\n")).not.toContain("\x1b[31m");
});

test("edits a previewed advisor's field with one click and keeps its full instructions on screen while editing them", async () => {
	const instructions = Array.from({ length: 6 }, (_, i) => `Rule ${i + 1}: stay quiet unless it matters.`).join("\n");
	using ui = mount({ advisors: [{ name: "Reviewer", instructions }] });
	// Straight from the roster's preview: no separate edit screen to open first.
	point(ui, "Review interval", "editor");
	ui.press("backspace");
	ui.handleInput("3");
	ui.press("enter");
	expect(ui.text()).toMatch(/Review interval\s+3/);
	point(ui, "Instructions", "editor");
	for (let rule = 1; rule <= 6; rule++) expect(ui.text()).toContain(`Rule ${rule}:`);
	ui.press("escape", "escape");
	point(ui, "Save & apply");
	await Promise.resolve();
	expect(ui.saved[0]?.doc.advisors).toEqual([{ name: "Reviewer", instructions, reviewInterval: 3 }]);
});

test("uses ASCII enabled and disabled marks and ASCII key hints", () => {
	const old = currentTheme();
	setCurrentTheme(loadThemeSync("dark", { symbolPreset: "ascii" }));
	try {
		using ui = mount({ advisors: [{ name: "Active" }, { name: "Disabled", enabled: false }] });
		expect(ui.text()).toContain("[x] Active");
		expect(ui.text()).toContain("[ ] Disabled");
		expect(ui.text()).toMatch(/\[x\]\s+Enabled\s+on/);
		expect(ui.lines().at(-2)).not.toMatch(/[^\x20-\x7e]/);
		point(ui, "Active");
		expect(ui.lines().at(-2)).not.toMatch(/[^\x20-\x7e]/);
	} finally {
		setCurrentTheme(old);
	}
});

test("keeps deeply selected tools visible and routes clicks to the rendered item after scrolling", async () => {
	const tools = Array.from({ length: 30 }, (_, i) => `tool${i}`);
	using ui = mount({ advisors: [{ name: "Reviewer", tools: [] }] }, { deps: { availableToolNames: tools }, rows: 16 });
	point(ui, "Reviewer");
	point(ui, "Tools", "editor");
	ui.press("up");
	expect(ui.text()).toContain("Done");
	ui.press(...Array(21).fill("down"));
	point(ui, "[ ] tool20", "editor");
	expect(ui.text()).toContain("[x] tool20");
	ui.press("escape", "escape");
	point(ui, "Save & apply");
	await Promise.resolve();
	expect(ui.saved[0]?.doc.advisors[0]?.tools).toEqual(["tool20"]);
});

test("serializes writes across both scopes without losing edits made during a save", async () => {
	const first = Promise.withResolvers<void>();
	const attempts: { scope: AdvisorConfigScope; doc: WatchdogConfigDoc }[] = [];
	let loads = 0;
	using ui = mount(
		{ advisors: [{ name: "First" }] },
		{
			effects: {
				loadDoc: async () => {
					loads++;
					return { advisors: [{ name: "Global reviewer" }] };
				},
				save: async (scope, doc) => {
					attempts.push({ scope, doc });
					if (attempts.length === 1) await first.promise;
				},
			},
		},
	);
	await Promise.resolve();
	point(ui, "Save & apply");
	point(ui, "Save & apply");
	point(ui, "Save & apply", "roster", 1);
	expect(attempts).toHaveLength(1);
	const loadsBeforeSave = loads;
	point(ui, "First");
	point(ui, "Enabled", "editor");
	ui.press("escape");
	first.resolve();
	await first.promise;
	await Promise.resolve(); // Let the overlay's save continuation release the write guard.
	expect(loads).toBe(loadsBeforeSave);
	expect(attempts[0]).toEqual({ scope: "project", doc: { advisors: [{ name: "First" }] } });
	expect(ui.text()).toContain("unsaved");
	point(ui, "Save & apply");
	await Promise.resolve();
	expect(attempts[1]).toEqual({ scope: "project", doc: { advisors: [{ name: "First", enabled: false }] } });
	point(ui, "Save & apply", "roster", 1);
	expect(attempts[2]).toEqual({ scope: "user", doc: { advisors: [{ name: "Global reviewer" }] } });
});

test("keeps the loading global roster read-only without blocking project work", async () => {
	const load = Promise.withResolvers<WatchdogConfigDoc>();
	using ui = mount(
		{ advisors: [{ name: "Local" }] },
		{
			deps: { projectName: "bad\tname\ninjected\x1b[31m" },
			effects: { loadDoc: () => load.promise },
		},
	);
	const screen = ui.text();
	expect(screen).toContain("Project · bad name injected");
	expect(screen).toContain("Loading");
	expect(ui.render().join("\n")).not.toContain("\x1b[31m");
	// Click inside the global pane and type while it has no editable rows.
	ui.handleInput("\x1b[<0;5;22M");
	ui.handleInput("Discarded draft");
	expect(ui.text()).not.toContain("Discarded draft");
	point(ui, "Save & apply");
	expect(ui.saved.map(entry => entry.scope)).toEqual(["project"]);
	load.resolve({ advisors: [{ name: "Global reviewer" }], warnings: ["Malformed entry dropped"] });
	await load.promise;
	point(ui, "Global reviewer");
	expect(ui.text()).toContain("Global reviewer · Global");
	ui.press("escape");
	expect(ui.text()).toContain("Malformed entry dropped");
	expect(ui.notices).toEqual(["WATCHDOG.yml: Malformed entry dropped"]);
	point(ui, "Save & apply", "roster", 1);
	await Promise.resolve();
	expect(ui.saved.map(entry => entry.scope)).toEqual(["project", "user"]);
	expect(ui.text()).not.toContain("Malformed entry dropped");
});

test("leaves an unreadable global file read-only after load failure", async () => {
	using ui = mount(
		{ advisors: [{ name: "Local" }] },
		{
			effects: {
				loadDoc: async () => {
					throw new Error("permission denied");
				},
			},
		},
	);
	await Promise.resolve();
	expect(ui.text()).toContain("Unable to load configuration");
	ui.handleInput("\x1b[<0;5;22M");
	ui.press("up", "enter");
	expect(ui.saved.map(entry => entry.scope)).toEqual(["project"]);
	expect(ui.notices).toEqual(["Advisor config: permission denied"]);
});

test("retains a name draft through hover and a roster click, and Esc backs out before closing", async () => {
	let closed = 0;
	using ui = mount(
		{ advisors: [{ name: "Architecture" }, { name: "Security" }] },
		{
			effects: {
				close: () => {
					closed++;
				},
			},
		},
	);
	const securityRow = ui.lines().findIndex(line => line.slice(0, 40).includes("Security")) + 1;
	point(ui, "Architecture");
	point(ui, "Name", "editor");
	ui.handleInput(" draft");
	ui.handleInput(`\x1b[<35;5;${securityRow}M`);
	point(ui, "Security");
	expect(ui.text()).toContain("Architecture draft");
	ui.press("enter", "escape");
	expect(closed).toBe(0);
	point(ui, "Save & apply");
	expect(ui.saved[0]?.doc.advisors).toEqual([{ name: "Architecture draft" }, { name: "Security" }]);
	ui.press("escape");
	expect(closed).toBe(1);
});

test("keeps interval caret input active, and rebinds a reopened editor to the selected advisor", async () => {
	using ui = mount({
		advisors: [{ name: "First", reviewMode: "agent-end", reviewInterval: 7 }, { name: "Second" }],
	});
	point(ui, "First");
	point(ui, "Review interval", "editor");
	ui.press("left");
	ui.handleInput("1");
	ui.press("enter");
	point(ui, "Review mode", "editor");
	expect(ui.text()).toContain("agent-end (current)");
	ui.press("left", "down");
	ui.handleInput("\x1b[<0;65;10M");
	expect(ui.text()).toContain("Second · Project");
	expect(ui.text()).not.toContain("agent-end (current)");
	ui.press("escape");
	point(ui, "Save & apply");
	expect(ui.saved[0]?.doc.advisors).toEqual([
		{ name: "First", reviewMode: "agent-end", reviewInterval: 17 },
		{ name: "Second" },
	]);
});

test.each([
	[[], []],
	[[{ name: "default" }], []],
	[[{ name: "default", instructions: "custom" }], [{ name: "default", instructions: "custom" }]],
	[[{ name: "default", includeReasoning: false }], [{ name: "default", includeReasoning: false }]],
	[[{ name: "default", scope: "subagent" }], [{ name: "default", scope: "subagent" }]],
] satisfies [WatchdogConfigDoc["advisors"], WatchdogConfigDoc["advisors"]][])(
	"preserves file metadata and strips only a synthetic default (%j)",
	(advisors, expected) => {
		using ui = mount({ advisors, maxNotesPerUpdate: 3, instructions: "baseline rules" });
		point(ui, "Save & apply");
		expect(ui.saved[0]).toEqual({
			scope: "project",
			doc: { advisors: expected, maxNotesPerUpdate: 3, instructions: "baseline rules" },
		});
	},
);

test("keeps the dirty scope and its warnings after a failed save, then allows a retry", async () => {
	const attempted: WatchdogConfigDoc[] = [];
	using ui = mount(
		{ advisors: [{ name: "Reviewer" }], warnings: ["Bad entry dropped"] },
		{
			effects: {
				save: async (_scope, doc) => {
					attempted.push(doc);
					if (attempted.length === 1) throw new Error("disk full");
				},
			},
		},
	);
	point(ui, "Reviewer");
	point(ui, "Enabled", "editor");
	ui.press("escape");
	point(ui, "Save & apply");
	await Promise.resolve();
	await Promise.resolve();
	expect(ui.notices).toEqual(["Advisor config: disk full"]);
	expect(ui.text()).toContain("unsaved");
	expect(ui.text()).toContain("Bad entry dropped");
	point(ui, "Save & apply");
	await Promise.resolve();
	expect(attempted).toHaveLength(2);
	expect(attempted[1]).toEqual(attempted[0]);
	expect(attempted[1]?.advisors).toEqual([{ name: "Reviewer", enabled: false }]);
	expect(ui.text()).not.toContain("unsaved");
	expect(ui.text()).not.toContain("Bad entry dropped");
});

test("crosses the two rosters in keyboard order without changing a different advisor", async () => {
	using ui = mount(
		{ advisors: [{ name: "Local" }] },
		{
			effects: { loadDoc: async () => ({ advisors: [{ name: "Global check" }] }) },
		},
	);
	await Promise.resolve();
	ui.press("up", "enter"); // From first Project row to last Global row.
	expect(ui.saved.map(entry => entry.scope)).toEqual(["user"]);
	await Promise.resolve();
	ui.press("down", "down", "down", "down", "down");
	expect(ui.lines()[1]?.slice(45)).toMatch(/Global/);
	ui.press("enter");
	expect(ui.text()).toContain("Global check · Global");
	point(ui, "Enabled", "editor");
	ui.press("left");
	point(ui, "Save & apply");
	await Promise.resolve();
	point(ui, "Save & apply", "roster", 1);
	expect(ui.saved.map(entry => [entry.scope, entry.doc.advisors])).toEqual([
		["user", [{ name: "Global check" }]],
		["project", [{ name: "Local" }]],
		["user", [{ name: "Global check", enabled: false }]],
	]);
});
