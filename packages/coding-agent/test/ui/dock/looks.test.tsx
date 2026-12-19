/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Dock HUD looks and behaviour the app corpus does not reach: overflowing
 * lists, click targets, maintenance rows, the folded todo, widget limits,
 * the editor gap, progress rows and the deferred-output notice.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createRoot, type JSXNode, resolveChildren, signal, type UiNode } from "@oh-my-pi/pi-tui";
import { type Block, paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { setKeyHintPlatform } from "@oh-my-pi/pi-tui/theme/keys";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { formatDuration } from "@oh-my-pi/pi-utils";
import type { DownloadActivity } from "../../../src/downloads/activity";
import type { ObservableSession } from "../../../src/task/session-observer-registry";
import type { JobWidgetView } from "../../../src/tools/details/job-widget";
import {
	BackgroundCompactionModel,
	DeferredCommand,
	DeferredCommandModel,
	EditorGap,
	HookWidgets,
	HookWidgetsModel,
	JobLines,
	type JobLineSource,
	type JobLinesAbove,
	JobLinesModel,
	jobLines,
	jobLinesLayout,
	ProgressHud,
	ProgressHudModel,
	QueuedMessages,
	QueueModel,
	StatusHud,
	StatusHudModel,
	type SubagentEntry,
	SubagentHud,
	SubagentHudModel,
	subagentEntries,
	WorkingRow,
	workingLabel,
	workingMessage,
} from "../../../src/ui/dock";
import { KeybindingsManager } from "../../../src/config/keybindings/keybindings";
import { keyLabel } from "../../../src/ui/keys/hints";

const NOW = 1_700_000_000_000;
const env = staticEnvironment(loadThemeSync("dark"), { now: NOW });

// Key hints draw macOS modifier glyphs (`⌥↑`) here on every host; Linux spells them out (`Alt+↑`).
beforeAll(() => setKeyHintPlatform("darwin"));
afterAll(() => setKeyHintPlatform(undefined));

/** Paint what `factory` builds at `width`; plain rows (trailing blanks trimmed) and the block. */
function paint(factory: () => JSXNode, width = 80): { rows: string[]; block: Block } {
	return createRoot(dispose => {
		try {
			const nodes = resolveChildren(factory())();
			const root: UiNode | undefined = nodes[0];
			const block = root ? paintNode(env, root, width) : { rows: [] };
			return { rows: block.rows.map(row => stripEscapes(row).trimEnd()), block };
		} finally {
			dispose();
		}
	});
}

describe("subagents HUD", () => {
	const entry = (id: string, extra: Partial<SubagentEntry> = {}): SubagentEntry => ({
		id,
		description: `Work on ${id}`,
		...extra,
	});
	const observed = (
		id: string,
		options: {
			status?: ObservableSession["status"];
			description?: string;
			assignment?: string;
			currentTool?: string;
		} = {},
	): ObservableSession => {
		const status = options.status ?? "active";
		return {
			id,
			kind: "subagent",
			label: id,
			...(options.description !== undefined ? { description: options.description } : {}),
			status,
			lastUpdate: NOW,
			...(status === "active"
				? {
						progress: {
							index: 0,
							id,
							agent: "task",
							agentSource: "bundled",
							status: "running" as const,
							task: id,
							...(options.assignment ? { assignment: options.assignment } : {}),
							recentTools: [],
							recentOutput: [],
							toolCount: 1,
							requests: 1,
							tokens: 0,
							cost: 0,
							durationMs: 1000,
							...(options.currentTool
								? { currentTool: options.currentTool, currentToolStartMs: NOW - 6200 }
								: {}),
						},
					}
				: {}),
		};
	};

	test("nested agents keep parent order and raw focus IDs across collapse and expansion", () => {
		const model = new SubagentHudModel();
		model.livePreview.set(true);
		model.entries.set(
			subagentEntries([
				observed("Lead.Worker.Check", {
					description: "Check the current implementation",
					currentTool: "bash",
				}),
				observed("Other.Reader", { description: "Read the alternate branch" }),
				observed("Lead.Reader", { description: "Read the main docs" }),
				observed("Lead", { description: "Coordinate the main tasks" }),
				observed("Lead.Worker", { description: "Inspect the implementation" }),
				observed("Lead.Writer", { description: "Write the result" }),
				observed("Other", { description: "Coordinate the alternate tasks" }),
			]),
		);

		const collapsed = paint(() => <SubagentHud model={model} />);
		expect(collapsed.rows[1]).toContain("7 running");
		const collapsedCheck = collapsed.rows.findIndex(row => row.includes("Check: Check the current implementation"));
		expect(collapsedCheck).toBe(4);
		expect(collapsed.rows[collapsedCheck + 1]).toContain("bash");
		expect(collapsed.block.hits?.map(hit => [hit.row, hit.height, hit.act])).toEqual([
			[2, 1, "subagents.focus=Lead"],
			[3, 1, "subagents.focus=Lead.Worker"],
			[4, 2, "subagents.focus=Lead.Worker.Check"],
			[6, 1, "subagents.toggle"],
		]);

		model.expanded.set(true);
		const expanded = paint(() => <SubagentHud model={model} />);
		const lead = expanded.rows.findIndex(row => row.includes("Lead: Coordinate the main tasks"));
		const worker = expanded.rows.findIndex(row => row.includes("Worker: Inspect the implementation"));
		const check = expanded.rows.findIndex(row => row.includes("Check: Check the current implementation"));
		const reader = expanded.rows.findIndex(row => row.includes("Reader: Read the main docs"));
		const writer = expanded.rows.findIndex(row => row.includes("Writer: Write the result"));
		const other = expanded.rows.findIndex(row => row.includes("Other: Coordinate the alternate tasks"));
		expect([lead, worker, check, reader, writer, other]).toEqual([2, 3, 4, 6, 7, 8]);
		expect(expanded.rows[lead]).toContain("├─");
		expect(expanded.rows[other]).toContain("└─");
		expect(expanded.block.hits?.map(hit => [hit.row, hit.height, hit.act])).toEqual([
			[2, 1, "subagents.focus=Lead"],
			[3, 1, "subagents.focus=Lead.Worker"],
			[4, 2, "subagents.focus=Lead.Worker.Check"],
			[6, 1, "subagents.focus=Lead.Reader"],
			[7, 1, "subagents.focus=Lead.Writer"],
			[8, 1, "subagents.focus=Other"],
			[9, 1, "subagents.focus=Other.Reader"],
			[10, 1, "subagents.toggle"],
		]);
		expect(expanded.rows[check + 1]).toBe("  │  │     └ bash · 6.2s");
		expect(expanded.rows[check]).not.toContain("Lead");
		expect(expanded.rows[check].split("│")).toHaveLength(3);
	});

	test("completed ancestors are one muted placeholder, not running or focusable", () => {
		const model = new SubagentHudModel();
		model.entries.set(
			subagentEntries([
				observed("Lead", { status: "completed" }),
				observed("Lead.Alpha", { description: "First child task" }),
				observed("Lead.Beta", { description: "Second child task" }),
			]),
		);
		const { rows, block } = paint(() => <SubagentHud model={model} />);
		const theme = loadThemeSync("dark");
		const pending = theme.symbols.symbol("status.pending");
		expect(rows[1]).toContain("2 running");
		expect(rows.filter(row => row.includes("Lead"))).toHaveLength(1);
		expect(rows[2]).toContain(pending);
		expect(block.rows[2]).toContain(theme.fg("dim", pending));
		expect(block.rows[2]).toContain(theme.fg("dim", "Lead"));
		expect(block.hits?.map(hit => [hit.row, hit.act])).toEqual([
			[3, "subagents.focus=Lead.Alpha"],
			[4, "subagents.focus=Lead.Beta"],
		]);
	});

	test("narrow Unicode assignment previews stay within width and retain the full focus ID", () => {
		const id = "Lead.分析Agent";
		const model = new SubagentHudModel();
		model.entries.set(
			subagentEntries([
				observed(id, {
					assignment: "检查宽字符分析界面，并在窄终端中验证长预览会安全裁剪且点击仍指向原任务",
				}),
			]),
		);
		const width = 42;
		const { rows, block } = paint(() => <SubagentHud model={model} />, width);
		expect(block.rows.every(row => visibleWidth(row) <= width)).toBe(true);
		expect(rows[3]).toContain("分析Agent");
		expect(rows[3]).toContain("检查宽字符");
		expect(block.hits?.map(hit => [hit.row, hit.width, hit.height, hit.act])).toEqual([
			[3, width, 1, "subagents.focus=Lead.分析Agent"],
		]);
	});

	test("collapsed jump list shows eight agents and puts the expander below their click targets", () => {
		const model = new SubagentHudModel();
		const ids = "abcdefghi".split("");
		model.entries.set(ids.map(id => entry(id)));
		const { rows, block } = paint(() => <SubagentHud model={model} />);
		expect(rows[1]).toBe(" Subagents · 9 running");
		expect(rows.slice(9)).toEqual(["  └─ ⟳ h: Work on h", "  … 1 more — expand"]);
		expect(block.hits?.map(hit => [hit.row, hit.height, hit.act])).toEqual([
			...ids.slice(0, 8).map((id, i) => [i + 2, 1, `subagents.focus=${id}`]),
			[10, 1, "subagents.toggle"],
		]);
		model.expanded.set(true);
		expect(paint(() => <SubagentHud model={model} />).rows.slice(-2)).toEqual([
			"  └─ ⟳ i: Work on i",
			"  … show less",
		]);
	});

	test("an agent that only waits on its own agents gets a muted mark, one at work an accent one", () => {
		const session = (id: string, currentTool: string): ObservableSession => ({
			id,
			kind: "subagent",
			label: id,
			description: `Work on ${id}`,
			status: "active",
			detached: true,
			lastUpdate: NOW,
			progress: {
				index: 0,
				id,
				agent: "task",
				agentSource: "bundled",
				status: "running",
				task: id,
				recentTools: [],
				recentOutput: [],
				toolCount: 1,
				requests: 1,
				tokens: 0,
				cost: 0,
				durationMs: 1000,
				currentTool,
			},
		});
		const entries = subagentEntries([session("w", "wait"), session("b", "bash")]);
		expect(entries.map(e => [e.id, e.waiting])).toEqual([
			["w", true],
			["b", undefined],
		]);
		const model = new SubagentHudModel();
		model.entries.set(entries);
		const { block } = paint(() => <SubagentHud model={model} />);
		const theme = loadThemeSync("dark");
		const mark = theme.symbols.symbol("status.running");
		expect(block.rows[2]).toContain(theme.fg("muted", mark));
		expect(block.rows[3]).toContain(theme.fg("accent", mark));
	});

	test("live preview: badge, assignment preview, finished call, elapsed marker", () => {
		const model = new SubagentHudModel();
		model.livePreview.set(true);
		model.entries.set([
			entry("a", { agent: "explore", call: { tool: "read", detail: "src/a.ts", live: false, error: true } }),
			{
				id: "b",
				preview: "Fix the parser",
				call: { tool: "bash", detail: "bun test", live: true, startedAt: NOW - 6200 },
			},
		]);
		const { rows, block } = paint(() => <SubagentHud model={model} />);
		expect(rows.slice(2)).toEqual([
			"  ├─ ⟳ a ⟦explore⟧: Work on a",
			"  │  └ ✘ read: src/a.ts",
			"  └─ ⟳ b: Fix the parser",
			"     └ bash: bun test · 6.2s",
		]);
		expect(block.hits?.map(hit => [hit.row, hit.height])).toEqual([
			[2, 2],
			[4, 2],
		]);
	});
});

describe("job lines", () => {
	const job = (id: string, extra: Partial<JobLineSource> = {}): JobLineSource => ({
		id,
		label: id,
		startTime: NOW - 1000,
		...extra,
	});
	const noWidget = (): undefined => undefined;
	const model = (above: JobLinesAbove, sources: readonly JobLineSource[]): JobLinesModel => {
		const built = new JobLinesModel(() => above);
		built.lines.set(jobLines(sources, noWidget));
		return built;
	};

	test("a line names the job by its intent and tails what its terminal would show last", () => {
		const widget: JobWidgetView = {
			title: "loadtest",
			headline: { label: "decode", text: "186 tok/s" },
			blocks: [],
			state: "live",
			updatedAt: 1,
		};
		const lines = jobLines(
			[
				job("late", { label: "bun run dev", holdsRun: false, progressText: "10%\r20%\r30%" }),
				job("early", {
					startTime: NOW - 9000,
					label: "cargo check",
					intent: "Final pi gates",
					progressText: "Compiling\n\x1b[32m✓ No type errors\x1b[0m\r\n\n",
				}),
				job("figure", { startTime: NOW - 5000, progressText: "noise" }),
				job("waiting", { startTime: NOW - 500, queued: true, progressText: "never shown" }),
			],
			source => (source.id === "figure" ? widget : undefined),
		);
		expect(lines.map(line => [line.id, line.name, line.tail, line.queued, line.holds])).toEqual([
			["early", "Final pi gates", "✓ No type errors", false, true],
			["figure", "figure", "decode 186 tok/s", false, true],
			["late", "bun run dev", "30%", false, false],
			["waiting", "waiting", "queued", true, true],
		]);
		// The name's tooltip holds what the job runs, whole: under its intent, or past where the name is cut.
		expect(lines[0]!.label).toBe("cargo check");
		const long = `cargo nextest run ${"--features gpu ".repeat(6)}--release`;
		const [cut] = jobLines([job("long", { label: long })], noWidget);
		expect([cut!.name.length < long.length, cut!.label]).toEqual([true, long]);
	});

	test("over the cap the jobs the turn waits on win, then the newest; the rest are counted", () => {
		const lines = jobLines(
			[
				job("server", { startTime: NOW - 9000, holdsRun: false }),
				job("tests", { startTime: NOW - 5000 }),
				job("watch", { startTime: NOW - 3000, holdsRun: false }),
				job("lint", { startTime: NOW - 1000 }),
			],
			noWidget,
		);
		const ids = (picked: readonly { readonly id: string }[]): string[] => picked.map(line => line.id);
		expect(jobLinesLayout(lines.slice(0, 2))).toEqual({ shown: lines.slice(0, 2), more: 0 });
		const waited = jobLinesLayout(lines);
		expect([ids(waited.shown), waited.more]).toEqual([["tests", "lint"], 2]);
		// One job waited on: the newest observed one takes the other line, and start order holds.
		const observed = jobLinesLayout(lines.filter(line => line.id !== "tests"));
		expect([ids(observed.shown), observed.more]).toEqual([["watch", "lint"], 1]);
	});

	test("under a working row the jobs hang as a tree, clocks at the right; a click opens a job's sheet", () => {
		const built = model("working", [
			job("bg_1", { startTime: NOW - 47_300, intent: "Final pi gates", progressText: "No type errors" }),
			job("bg_2", { queued: true }),
			job("bg_3", { startTime: NOW - 720_000, holdsRun: false }),
		]);
		const { rows, block } = paint(() => <JobLines model={built} />);
		expect(rows).toHaveLength(3);
		expect(rows[0]).toMatch(/^ {2}├─ ⟳ Final pi gates ▸ No type errors {2,}47\.3s$/);
		expect(rows[1]).toMatch(/^ {2}├─ ⏳ bg_2 ▸ queued {2,}1\.0s$/);
		expect(rows[2]).toBe("  └─ +1 more");
		// Both clocks end in the same cell.
		expect(visibleWidth(rows[0]!)).toBe(visibleWidth(rows[1]!));
		expect(block.hits?.map(hit => [hit.row, hit.act])).toEqual([
			[0, "jobs.open=bg_1"],
			[1, "jobs.open=bg_2"],
			[2, "jobs.open"],
		]);
		const opened: (string | undefined)[] = [];
		built.onOpen = id => opened.push(id);
		createRoot(dispose => {
			const [root] = resolveChildren(<JobLines model={built} />)();
			const click = (act: string, value?: string): void =>
				root?.handlers.onAction?.(act, { type: "action", key: "", act, value, mods: [] });
			// A terminal folds the job into the act; Tern sends it as the act's value.
			click("jobs.open=bg_1");
			click("jobs.open", "bg_2");
			click("jobs.open");
			dispose();
		});
		expect(opened).toEqual(["bg_1", "bg_2", undefined]);
	});

	test("without a working row above the tree goes; with nothing above a blank row leads", () => {
		const sources = [job("bg_1", { progressText: "ok" })];
		expect(paint(() => <JobLines model={model("other", sources)} />).rows).toEqual([
			expect.stringMatching(/^ {2}⟳ bg_1 ▸ ok {2,}1\.0s$/),
		]);
		expect(paint(() => <JobLines model={model("none", sources)} />).rows).toEqual([
			"",
			expect.stringMatching(/^ {2}⟳ bg_1 ▸ ok {2,}1\.0s$/),
		]);
	});

	test("a narrow terminal drops the tail before it cuts the name, and keeps the clock", () => {
		const built = model("working", [
			job("bg_1", { startTime: NOW - 47_300, intent: "Final pi gates", progressText: "No type errors" }),
		]);
		const [row] = paint(() => <JobLines model={built} />, 24).rows;
		expect(row).toMatch(/^ {2}└─ ⟳ Final pi…\s+47\.3s$/);
		expect(visibleWidth(row!)).toBeLessThanOrEqual(24);
	});

	test("another agent's chat in view shows none of the main session's jobs", () => {
		const built = model("working", [job("bg_1")]);
		built.inView.set(false);
		expect(paint(() => <JobLines model={built} />).rows).toEqual([]);
	});
});

describe("status row", () => {
	test("maintenance rows: spinner, muted line, cancel hint; retry counts down", () => {
		const compaction = paint(() => (
			<WorkingRow
				spec={{
					label: "Compacting context…",
					startedAt: NOW,
					variant: { kind: "compaction" },
					interruptKey: "escape",
				}}
			/>
		)).rows;
		expect(compaction[0]).toBe("");
		expect(compaction[1]).toMatch(/^ \S Compacting context… \(⎋ to cancel\)$/);
		const spec = {
			label: "",
			startedAt: NOW,
			variant: { kind: "retry", attempt: 1, max: 3, delayMs: 4000, reason: "529 Overloaded" },
			interruptKey: "escape",
		} as const;
		expect(workingMessage(spec, NOW + 2000, key => (key === "escape" ? "⎋" : key))).toBe(
			"Retrying (1/3) in 2.0s · 529 Overloaded (⎋ to cancel)",
		);
	});

	test("a usage limit's reset counts down with the retry", () => {
		const spec = {
			label: "",
			startedAt: NOW,
			variant: {
				kind: "retry",
				attempt: 1,
				max: 3,
				delayMs: 4000,
				reason: "Account usage limit reached",
				resetAt: NOW + 60_000,
			},
		} as const;
		const at = (ms: number) =>
			`Retrying · attempt 1 of 3 · Account usage limit reached; resets in ${formatDuration(ms)}`;
		expect(workingLabel(spec, NOW)).toBe(at(60_000));
		expect(workingLabel(spec, NOW + 30_000)).toBe(at(30_000));
		expect(workingLabel(spec, NOW + 90_000)).toBe(at(0));
	});

	test("a trailer docks right; a live label is re-read", () => {
		let n = 0;
		const rows = paint(() => (
			<WorkingRow
				spec={{
					label: () => `Step ${++n}\nsecond line`,
					startedAt: NOW,
					interruptKey: "escape",
					shimmer: "disabled",
					trailer: () => "⚡ 41.2 tok/s",
				}}
			/>
		)).rows;
		expect(rows[1]).toMatch(/^ {2}⎋ Step \d+ +⚡ 41\.2 tok\/s$/);
		expect(visibleWidth(rows[1]!)).toBe(80);
	});

	test("maintenance glyphs follow the shared clock, even when the retry countdown keeps ticking", () => {
		const interval = signal(250);
		let step = "prepare";
		const terminal = createTestTerminal(
			() => ({
				dock: [
					<spinner label="shared" />,
					<WorkingRow
						spec={{
							label: () => `Compacting ${step}`,
							startedAt: 0,
							variant: { kind: "compaction" },
						}}
					/>,
					<WorkingRow
						spec={{
							label: "",
							startedAt: 0,
							variant: { kind: "retry", attempt: 1, max: 3, delayMs: 4000 },
						}}
					/>,
				],
			}),
			{ columns: 60, rows: 9, spinnerInterval: interval, capabilities: { synchronizedOutput: false } },
		);
		const glyphs = () =>
			terminal
				.screen()
				.filter(row => /shared|Compacting|Retrying/.test(row))
				.map(row => row.trimStart().split(" ")[0]);
		try {
			const start = glyphs();
			expect(start).toHaveLength(3);
			terminal.tick(249);
			expect(glyphs()).toEqual(start);
			terminal.tick(1);
			const next = glyphs();
			expect(next).not.toEqual(start);
			expect(next).toEqual([next[0], next[0], next[0]]);

			interval.set(0);
			terminal.render();
			step = "copy";
			terminal.tick(1750);
			expect(glyphs()).toEqual(start);
			expect(terminal.screen().join("\n")).toContain("Compacting copy");
			expect(terminal.screen().join("\n")).toContain("Retrying (1/3) in 2.0s");
		} finally {
			terminal.dispose();
		}
	});

	test("re-docks a live styled trailer in terminal cells and stops reading when the row is detached", () => {
		const mounted = signal(true);
		const accent = signal({ main: "#ff0000", dim: "#880000" });
		let phase = "界 e\u0301";
		let trailer = "\x1b[3m界!\x1b[23m";
		let reads = 0;
		const terminal = createTestTerminal(
			() => ({
				dock: () =>
					mounted() ? (
						<WorkingRow
							spec={{
								label: () => {
									reads++;
									return `${phase}\nignored`;
								},
								startedAt: 0,
								shimmer: "disabled",
								accent,
								trailer: () => trailer,
							}}
						/>
					) : null,
			}),
			{ columns: 12, rows: 5, capabilities: { synchronizedOutput: false } },
		);
		try {
			expect(terminal.screen().at(-1)).toBe(`  界 e\u0301   界!`);
			expect(terminal.rows().at(-1)).toContain(`\x1b[38;2;255;0;0m${phase}\x1b[39m`);
			expect(terminal.rows().at(-1)).toEndWith(trailer);
			phase = "界界越";
			accent.set({ main: "#00ff00", dim: "#008800" });
			trailer = "T?";
			terminal.tick(80);
			expect(terminal.screen().at(-1)).toBe("  界界越  T?");
			expect(terminal.rows().at(-1)).toContain(`\x1b[38;2;0;255;0m${phase}\x1b[39m`);
			terminal.resize(11, 5);
			expect(terminal.screen().at(-1)).toBe("  界界越");
			terminal.resize(1, 5);
			expect(terminal.rows().every(row => visibleWidth(row) <= 1)).toBe(true);

			mounted.set(false);
			terminal.render();
			const afterDetach = reads;
			terminal.tick(2000);
			expect(reads).toBe(afterDetach);
			expect(terminal.screen().join("")).not.toContain("界");
		} finally {
			terminal.dispose();
		}
	});

	test("the idle trailer keeps the styling it arrives with (the band title's faint italics)", () => {
		const status = new StatusHudModel();
		const title = "\x1b[2;3mParity session\x1b[23;22m";
		status.idleTrailer.set(title);
		expect(paint(() => <StatusHud model={status} />).block.rows).toEqual(["", `${" ".repeat(66)}${title}`]);
	});

	test("idle trailer and background compaction stand in for the working row", () => {
		const status = new StatusHudModel();
		status.idleTrailer.set("⚡ 12.0 tok/s");
		expect(paint(() => <StatusHud model={status} />).rows).toEqual(["", `${" ".repeat(67)}⚡ 12.0 tok/s`]);
		status.background.run.set({
			label: "Compacting context in the background",
			startedAt: NOW,
			interruptKey: "escape",
		});
		expect(paint(() => <StatusHud model={status} />).rows[1]).toMatch(
			/Compacting context in the background… \(⎋ to cancel\)$/,
		);
		status.background.inView.set(false);
		expect(paint(() => <StatusHud model={status} />).rows[1]).toContain("tok/s");
	});
});

describe("widgets and the editor gap", () => {
	test("line widgets stop at ten lines; rows and nodes draw as given", () => {
		const widgets = new HookWidgetsModel();
		widgets.set(
			"long",
			Array.from({ length: 12 }, (_, i) => `line ${i + 1}`),
		);
		widgets.set("rows", { render: width => [`rows at ${width}`] });
		widgets.set("node", () => <text text="a node" />, "belowEditor");
		const above = paint(() => <HookWidgets model={widgets} placement="aboveEditor" />).rows;
		expect(above).toEqual([
			...Array.from({ length: 10 }, (_, i) => ` line ${i + 1}`),
			" ... (widget truncated)",
			"rows at 80",
		]);
		expect(paint(() => <HookWidgets model={widgets} placement="belowEditor" />).rows).toEqual(["a node"]);
		widgets.set("long", ["replaced"]);
		expect(paint(() => <HookWidgets model={widgets} placement="aboveEditor" />).rows).toEqual([
			" replaced",
			"rows at 80",
		]);
	});

	test("the gap closes under a drawn status row in a band composer, never over widgets", () => {
		const widgets = new HookWidgetsModel();
		const occupied = signal(false);
		const band = signal(true);
		const gap = () => <EditorGap widgets={widgets} statusOccupied={occupied} band={band} />;
		expect(paint(gap).rows).toEqual([""]);
		occupied.set(true);
		expect(paint(gap).rows).toEqual([]);
		band.set(false);
		expect(paint(gap).rows).toEqual([""]);
		band.set(true);
		widgets.set("w", ["x"]);
		expect(paint(gap).rows).toEqual([""]);
	});
});

test("keeps a labelled queue box per message in order and one edit hint", () => {
	const queue = new QueueModel();
	queue.groups.set([
		{ kind: "steering", messages: ["/skill:test-skill arg1 arg2"] },
		{ kind: "follow-up", messages: ["inspect types", "run tests", "summarize"] },
	]);
	const { rows } = paint(() => <QueuedMessages model={queue} />, 68);
	expect(
		rows.filter(row => row.includes(" Steer ") || row.includes(" Follow-up ")).map(row => row.trim().split(" ")[1]),
	).toEqual(["Steer", "Follow-up", "Follow-up", "Follow-up"]);
	expect(rows.filter(row => row.includes("└─")).map(row => row.split("└─ ")[1]!.split(" ╎")[0]!.trimEnd())).toEqual([
		"/skill:test-skill arg1 arg2",
		"inspect types",
		"run tests",
		"summarize",
	]);
	expect(rows.filter(row => row.includes("to edit"))).toHaveLength(1);
	expect(rows.at(-1)).toContain(`${keyLabel(env.theme(), "alt+up")} (or Up) to edit`);
});

test("queue previews use their independent shortcut and show hidden lines when expanded", () => {
	const keybindings = new KeybindingsManager();
	const [toggleKey] = keybindings.keysFor("app.message.expandQueue");
	expect(toggleKey).toBeDefined();
	expect(keybindings.keysFor("app.links.hint")).not.toContain(toggleKey!);
	const queue = new QueueModel();
	queue.groups.set([{ kind: "steering", messages: ["one\ntwo\nthree\nfour\nfive"] }]);
	queue.preview.set({ rows: 5, expanded: false, toggleKey: toggleKey! });
	const view = () => <QueuedMessages model={queue} />;
	const collapsed = paint(view).rows;
	expect(collapsed).toHaveLength(6); // Dock spacer plus five rows including both box rules.
	expect(collapsed.at(-2)).toContain("├─ three");
	expect(collapsed.at(-1)).toContain("+2 rows · 8 chars");
	expect(collapsed.at(-1)).toContain(`${keyLabel(env.theme(), toggleKey!)} to expand`);
	expect(collapsed.join("\n")).not.toMatch(/four|five/);
	queue.preview.set({ rows: 5, expanded: true, toggleKey: toggleKey! });
	const expanded = paint(view).rows;
	expect(expanded.at(-2)).toContain("└─ five");
	expect(expanded.at(-1)).toContain(`${keyLabel(env.theme(), toggleKey!)} to collapse`);
	expect(expanded).toHaveLength(8);
	expect(expanded.at(-1)).not.toContain("chars");
});

test("computes collapsed queue counts from wrapped visual cells at the actual width", () => {
	const queue = new QueueModel();
	queue.groups.set([{ kind: "steering", messages: ["wrapped ".repeat(8).trim()] }]);
	queue.preview.set({ rows: 3, expanded: false, toggleKey: "alt+o" });
	const view = () => <QueuedMessages model={queue} />;
	const narrow = paint(view, 60).rows;
	expect(narrow.at(-1)).toContain("+1 rows · 15 chars");
	expect(narrow.at(-1)).toContain("to expand");
	expect(narrow.every(row => visibleWidth(row) <= 60)).toBe(true);
	const wide = paint(view, 80).rows;
	expect(wide.at(-2)).toContain("└─ wrapped");
	expect(wide.at(-1)).not.toContain("to expand");
	queue.preview.set({ rows: 3, expanded: false, toggleKey: "" });
	expect(paint(view, 60).rows.at(-1)).not.toContain("to expand");
});

test("progress rows dock right with a bar", () => {
	const model = new ProgressHudModel(new BackgroundCompactionModel(), () => false);
	model.judgments.update({
		id: "b",
		intent: "Grade answers",
		done: 3,
		total: 10,
		failed: 1,
		cost: 0.0312,
		running: true,
	});
	const [row] = paint(() => <ProgressHud model={model} />, 60).rows;
	expect(row).toBe(`${" ".repeat(3)}Grade answers ━━━━━───────────── 3/10 · $0.031 · 1 failed`);
});

describe("download rows", () => {
	const activity = (overrides: Partial<DownloadActivity>): DownloadActivity => ({
		id: 1,
		label: "SmolLM2-135M",
		state: "running",
		...overrides,
	});
	const rows = (model: ProgressHudModel, width = 100): string =>
		paint(() => <ProgressHud model={model} />, width).rows.join("\n");
	const hud = (): ProgressHudModel => new ProgressHudModel(new BackgroundCompactionModel(), () => false);

	test("a download that finishes inside the reveal window never shows; one that outlasts it shows bytes", () => {
		const model = hud();
		model.downloads.update(activity({ loaded: 0, total: 100 }), NOW);
		model.downloads.update(activity({ state: "done" }), NOW + 50);
		expect(rows(model)).toBe("");
		const file = { id: 2, total: 271_165_812, detail: "model.safetensors" };
		model.downloads.update(activity({ ...file, loaded: 0 }), NOW);
		expect(rows(model)).toBe("");
		model.downloads.update(activity({ ...file, loaded: 135_582_906 }), NOW + 200);
		expect(rows(model)).toContain("SmolLM2-135M · model.safetensors");
		expect(rows(model)).toMatch(/129\.\d+MB \/ 258\.\d+MB$/);
		model.downloads.dispose();
	});

	test.each([
		[
			"a failure stays with its reason",
			{ label: "Chromium", total: 150_000_000, loaded: 1 },
			{ label: "Chromium", state: "failed", error: "GET https://storage.googleapis.com: 403" },
			"Chromium failed: GET https://storage.googleapis.com: 403",
			undefined,
		],
		[
			"step progress shows counts, not byte sizes",
			{ label: "Optimizing skills", unit: "steps", loaded: 0, total: 12 },
			{ label: "Optimizing skills", unit: "steps", loaded: 3, total: 12 },
			" 3/12",
			"MB",
		],
		[
			"a lone step shows under its label without calling it a download",
			{ label: "Optimizing MCP: github", unit: "steps" },
			{ label: "Optimizing MCP: github", unit: "steps" },
			"Optimizing MCP: github",
			"downloading",
		],
	] as const)("%s", (_name, first, second, shown, hidden) => {
		const model = hud();
		model.downloads.update(activity(first), NOW);
		model.downloads.update(activity(second), NOW + 200);
		const row = rows(model, 120);
		expect(row).toContain(shown);
		if (hidden) expect(row).not.toContain(hidden);
		model.downloads.dispose();
	});
});

test("the deferred notice takes just one row in a narrow terminal", () => {
	const model = new DeferredCommandModel();
	model.commands.set(2);
	const { rows } = paint(() => <DeferredCommand model={model} />, 28);
	expect(rows).toHaveLength(1);
	expect(rows[0]).toContain("2 command outputs queued");
	expect(visibleWidth(rows[0]!)).toBeLessThanOrEqual(28);
});

test("deferred preview cuts long output", () => {
	const model = new DeferredCommandModel(() => 6);
	model.commands.set(1);
	model.panels.set([
		() => (
			<col>
				{Array.from({ length: 9 }, (_, i) => (
					<text text={`usage ${i}`} />
				))}
			</col>
		),
	]);
	expect(paint(() => <DeferredCommand model={model} />).rows).toEqual([
		"",
		"usage 0",
		"usage 1",
		"usage 2",
		"usage 3",
		"usage 4",
		"… 4 more rows — 1 command output shown in full when the agent pauses · ⎋ to hide",
	]);
});
