/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import * as os from "node:os";
import { RunTrace, Shell } from "@oh-my-pi/pi-natives";
import { createRoot, resolveChildren, signal, type UiNode } from "@oh-my-pi/pi-tui";
import { bubbleEvent, bubbleKey, pathTo } from "@oh-my-pi/pi-tui/dispatch";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { isShellTrace } from "@oh-my-pi/pi-wire";
import type { ShellStream } from "../../../../src/tools/shell-steps";
import { attachShellTrace } from "../../../../src/tools/shell-viz";
import { nativeShell } from "../../../helpers/native-shell";
import {
	type JobsPanelDetail,
	JobsPanel,
	type JobsPanelJob,
	type JobsPanelSnapshot,
	type JobsPanelSource,
} from "../../../../src/ui/overlays/pickers/jobs-panel";
import type { JobWidgetView } from "../../../../src/tools/details/job-widget";
import { type Driver, keyFromRaw, nodeAtKeypath, pickerSuite } from "./harness";

// The capture's own clock (its cases ran in order: `jobs` moved it 1.5s for the rest).
const NOW = 1_900_000_000_000;

const modelEval: JobWidgetView = {
	title: "eval · tests passed per model",
	headline: { text: "71/90", label: "passed" },
	blocks: [
		{
			kind: "bars",
			label: "tests passed",
			max: 30,
			items: [
				{ label: "opus-4.5", value: 26, text: "26/30", tone: "success" },
				{ label: "gpt-5.1", value: 24, text: "24/30" },
				{ label: "gemini-3-pro", value: 21, text: "21/30", tone: "warning" },
			],
		},
	],
	state: "live",
	updatedAt: 1_700_000_001_000,
};

const JOBS: JobsPanelSnapshot = {
	rootId: "root",
	running: [
		{
			id: "task-1",
			type: "task",
			status: "running",
			label: "Audit credits",
			agentId: "CreditAudit",
			startTime: NOW - 5_000,
			ownerId: "root",
			intent: "Audit the credit ledger for drift",
			caption: "Reads every ledger row and compares totals; ends when all match.",
		},
		{ id: "bash-1", type: "bash", status: "running", label: "cargo test --workspace", startTime: NOW - 2_000 },
		{
			id: "bash-sub",
			type: "bash",
			status: "running",
			label: "ls -la /very/long/path/ünïcödé",
			startTime: NOW - 2_000,
			ownerId: "CreditAudit",
		},
	],
	recent: [
		{ id: "bash-2", type: "bash", status: "failed", label: "bun lint", startTime: NOW - 9_000, endTime: NOW - 8_000 },
		{
			id: "bash-3",
			type: "bash",
			status: "completed",
			label: "echo hi",
			startTime: NOW - 99_000,
			endTime: NOW - 98_000,
		},
	],
	agents: [{ id: "CreditAudit", parentId: "root" }],
};

const GROUPED_JOBS: JobsPanelSnapshot = {
	rootId: "root",
	agents: [
		{ id: "Verify", parentId: "root" },
		{ id: "Audit", parentId: "root" },
	],
	running: [
		{ id: "main", type: "bash", status: "running", label: "run suite", startTime: NOW - 10_000, ownerId: "root" },
		{ id: "verify", type: "bash", status: "running", label: "check diff", startTime: NOW - 7_000, ownerId: "Verify" },
		{
			id: "audit-1",
			type: "bash",
			status: "running",
			label: "read ledger",
			startTime: NOW - 2_000,
			ownerId: "Audit",
		},
		{
			id: "audit-2",
			type: "bash",
			status: "running",
			label: "sort ledger",
			startTime: NOW - 1_000,
			ownerId: "Audit",
		},
	],
	recent: [],
};

const LIST_PATH = "split/master/jobs";

function withGroupedJobs(check: (root: UiNode, list: () => UiNode, cancelled: string[]) => void): void {
	createRoot(dispose => {
		try {
			const cancelled: string[] = [];
			const source: JobsPanelSource = {
				load: () => GROUPED_JOBS,
				inspect: () => undefined,
				cancel: id => void cancelled.push(id),
				close() {},
			};
			const [root] = resolveChildren(<JobsPanel source={source} selected="audit-2" now={() => NOW} />)();
			if (!root) throw new Error("missing jobs panel");
			const list = (): UiNode => {
				const node = nodeAtKeypath(root, LIST_PATH);
				if (!node) throw new Error("missing jobs list");
				return node;
			};
			check(root, list, cancelled);
		} finally {
			dispose();
		}
	});
}

test("describes subagents without task jobs as plain headings in tree order", () => {
	withGroupedJobs((_root, list) => {
		const theme = currentTheme();
		const branch = theme.symbols.symbol("tree.branch");
		const last = theme.symbols.symbol("tree.last");
		expect(describeTree(list(), staticEnvironment(theme))).toEqual({
			k: "list",
			key: "jobs",
			p: { selected: "audit-2", max: { lines: 12 }, actions: { click: "select", dblclick: "activate" } },
			c: [
				{
					k: "text",
					key: expect.any(String),
					p: { role: "omp.jobs.group", spans: [{ t: "Audit" }], wrap: "none" },
				},
				expect.objectContaining({
					k: "item",
					key: "audit-1",
					p: expect.objectContaining({
						label: [
							{ t: `${branch} `, s: "mono dim" },
							{ t: "read ledger", s: "mono" },
						],
					}),
				}),
				expect.objectContaining({ k: "item", key: "audit-2" }),
				{
					k: "text",
					key: expect.any(String),
					p: { role: "omp.jobs.group", spans: [{ t: "Verify" }], wrap: "none" },
				},
				expect.objectContaining({
					k: "item",
					key: "verify",
					p: expect.objectContaining({
						label: [
							{ t: `${last} `, s: "mono dim" },
							{ t: "check diff", s: "mono" },
						],
					}),
				}),
				expect.objectContaining({ k: "item", key: "main" }),
			],
		});
	});
});

test("moves selection across a painted heading and keeps row actions keyed by job", () => {
	withGroupedJobs((root, list, cancelled) => {
		const theme = currentTheme();
		const env = staticEnvironment(theme);
		const last = theme.symbols.symbol("tree.last");
		const groupRows = () =>
			paintNode(env, root, 80)
				.rows.slice(4, 8)
				.map(row => stripEscapes(row).slice(2, -2).trimEnd());
		expect(groupRows()).toEqual([
			`> ${last} running  bash 1.0s  sort ledger`,
			"  Verify",
			`  ${last} running  bash 7.0s  check diff`,
			"  running  bash 10.0s  run suite",
		]);

		bubbleKey([root], keyFromRaw("\x1b[B"));
		expect(groupRows()).toEqual([
			`  ${last} running  bash 1.0s  sort ledger`,
			"  Verify",
			`> ${last} running  bash 7.0s  check diff`,
			"  running  bash 10.0s  run suite",
		]);

		expect(bubbleEvent(pathTo([root], list()), { type: "activate", key: LIST_PATH, item: "main" })).toBe(true);
		expect(groupRows()[3]).toBe("> running  bash 10.0s  run suite");
		bubbleKey([root], keyFromRaw("x"));
		expect(cancelled).toEqual(["main"]);
	});
});

test("follows the log a running command redirects into until its own output takes over or the user picks it", () => {
	createRoot(dispose => {
		try {
			const clock = signal(NOW);
			let own = { text: "", modified: undefined as number | undefined };
			let logModified = NOW - 100;
			const job: JobsPanelJob = {
				id: "e2e",
				type: "bash",
				status: "running",
				label: "just e2e >/tmp/e2e.log 2>&1",
				startTime: NOW - 5_000,
			};
			const log = (): ShellStream => ({
				id: "file:1",
				kind: "file",
				producer: "just e2e >/tmp/e2e.log 2>&1",
				consumer: "/tmp/e2e.log",
				node: "1:0:15",
				bytes: 14,
				open: true,
				modified: logModified,
				tail: () => "e2e: 3 passed\n",
			});
			const source: JobsPanelSource = {
				load: () => ({ running: [job], recent: [] }),
				inspect: () => ({
					command: job.label,
					pids: [7],
					output: own.text,
					outputModified: own.modified,
					streams: [log()],
				}),
				close() {},
			};
			const [root] = resolveChildren(<JobsPanel source={source} refresh={clock} now={() => clock()} />)();
			if (!root) throw new Error("missing jobs panel");
			const env = staticEnvironment(currentTheme());
			const painted = () => paintNode(env, root, 80).rows.join("\n");

			expect(painted()).toContain("e2e: 3 passed");

			// The run's own output flows: it leads until the log is written after it.
			own = { text: "rebuilding\n", modified: NOW + 1_000 };
			clock.set(NOW + 1_200);
			expect(painted()).toContain("rebuilding");
			expect(painted()).not.toContain("e2e: 3 passed");

			logModified = NOW + 2_000;
			clock.set(NOW + 3_000);
			expect(painted()).toContain("e2e: 3 passed");

			// Picking Output from the source menu holds it while the log keeps flowing.
			bubbleEvent([root], { type: "action", key: "", act: "source:out", mods: [] });
			logModified = NOW + 4_000;
			clock.set(NOW + 4_500);
			expect(painted()).toContain("rebuilding");
			expect(painted()).not.toContain("e2e: 3 passed");
		} finally {
			dispose();
		}
	});
});

const LONG_COMMAND = Array.from({ length: 40 }, (_, i) => `echo step ${i} && sleep 1`).join("\n");
const DETAILS: Record<string, JobsPanelDetail> = {
	"task-1": { cwd: "/work", pids: [], widget: modelEval },
	"bash-1": {
		command: LONG_COMMAND,
		cwd: "/work",
		pids: [41, 42],
		output: `${Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n")}\n\n`,
	},
	"bash-2": { command: "bun lint", cwd: "/work", pids: [], exitCode: 1, output: "1 error\n", artifactId: "77" },
	"bash-3": { command: "echo hi", pids: [], exitCode: 0, output: "" },
	"bash-sub": { command: "ls\t-la", pids: [], output: "\x1b[31mred\x1b[0m\n" },
};

pickerSuite({
	dir: "overlays/jobs-panel",
	mount(caseName) {
		const clock = signal(caseName === "jobs" ? NOW : NOW + 1_500);
		const refresh = signal(0);
		let evicted = false;
		const load = (): JobsPanelSnapshot =>
			caseName === "empty" ? { running: [], recent: [] } : evicted ? { ...JOBS, recent: [] } : JOBS;
		const source: JobsPanelSource = {
			load,
			inspect: id => DETAILS[id],
			...(caseName === "read-only-selected" ? {} : { cancel() {} }),
			close() {},
		};
		const selected =
			caseName === "read-only-selected" ? "bash-sub" : caseName === "evicted-held" ? "bash-2" : undefined;
		const action =
			(act: string, key = "") =>
			(d: Driver) =>
				void d.emit({ type: "action", key, act, mods: [] });
		return {
			view: () => <JobsPanel source={source} selected={selected} refresh={refresh} now={() => clock()} />,
			focus: d => d.root,
			steps: {
				"select bash-2": d => void d.emit({ type: "select", key: "split/master/jobs", item: "bash-2" }),
				"time +1.5s": () => {
					clock.set(clock() + 1_500);
				},
				follow: action("follow"),
				"source pick": action("source:output"),
				"select bash-1": d => void d.emit({ type: "activate", key: "split/master/jobs", item: "bash-1" }),
				cancel: action("cancel"),
				"command event": action("view:steps"),
				evict: () => {
					evicted = true;
					refresh.set(refresh() + 1);
				},
				down: d => d.press("\x1b[B"),
			},
		};
	},
});

test("terminal jobs sheet frames its output and only advertises cancellation for a cancellable selection", () => {
	const env = staticEnvironment(loadThemeSync("dark"), { now: NOW });
	for (const [selected, expected] of [
		["bash-1", true],
		["bash-2", false],
	] as const) {
		createRoot(dispose => {
			try {
				const source: JobsPanelSource = { load: () => JOBS, inspect: id => DETAILS[id], cancel() {}, close() {} };
				const [node] = resolveChildren(<JobsPanel source={source} selected={selected} now={() => NOW} />)();
				const rows = paintNode(env, node!, 90).rows.map(stripEscapes);
				expect(rows[0]).toContain("Background jobs · 3 running");
				expect(rows.at(-2)).toContain("close");
				expect(rows.at(-2)?.includes("x cancel")).toBe(expected);
				expect(rows.at(-1)).toEndWith(env.theme().symbols.box.bottomRight);
			} finally {
				dispose();
			}
		});
	}
});

test("keeps a selected evicted job's ancestry and last output, but does not let the root cancel another agent's job", () => {
	const root = { id: "root-job", type: "bash", status: "running", label: "root process", startTime: NOW } as const;
	const child = {
		id: "child-job",
		type: "bash",
		status: "running",
		label: "worker process",
		ownerId: "Worker",
		startTime: NOW,
	} as const;
	const agents = [{ id: "Worker", parentId: "root" }];
	const state = signal<JobsPanelSnapshot>({ rootId: "root", running: [root, child], recent: [], agents });
	const cancelled: string[] = [];
	let output = "first child output";
	const source: JobsPanelSource = {
		load: state,
		inspect: id => (id === child.id && state().agents?.length ? { pids: [], output } : undefined),
		cancel: id => cancelled.push(id),
		close() {},
	};
	const term = createTestTerminal(
		() => ({ main: <JobsPanel source={source} selected={child.id} now={() => NOW} /> }),
		{ columns: 120, rows: 30, theme: loadThemeSync("dark") },
	);
	try {
		term.focus(term.surface.main()[0]!);
		let rows = term.screen();
		expect(rows.some(row => /Worker +│$/.test(row))).toBe(true);
		expect(rows.find(row => row.includes("worker process"))).toMatch(/> └─ running/);
		expect(rows.join("\n")).toContain("first child output");
		expect(rows.join("\n")).not.toContain("x cancel");
		term.press("x");
		expect(cancelled).toEqual([]);
		output = "final child output";
		state.set({ rootId: "root", running: [root], recent: [{ ...child, status: "completed", endTime: NOW }], agents });
		term.render();
		expect(term.screen().join("\n")).toContain("final child output");
		state.set({ rootId: "root", running: [root], recent: [], agents: [] });
		term.render();
		rows = term.screen();
		expect(rows.some(row => /Worker +│$/.test(row))).toBe(true);
		expect(rows.find(row => row.includes("worker process"))).toMatch(/> └─ completed/);
		expect(rows.join("\n")).toContain("final child output");
		term.press("down");
		expect(term.screen().join("\n")).not.toMatch(/worker process|final child output/);
		term.press("x");
		expect(cancelled).toEqual([root.id]);
	} finally {
		term.dispose();
	}
});

test("frames sanitized intent and captions, preserves the widget before output, and wraps the bounded full command", () => {
	const home = os.homedir();
	const track = {
		id: "track",
		type: "bash",
		status: "completed",
		label: "trigger",
		startTime: NOW - 1_000,
		endTime: NOW,
		intent: `Follow ${home}/logs/app.log\tfor new lines\nuntil cancelled`,
		caption: `Tails ${home}/logs/app.log until cancelled`,
	} as const;
	const run = { id: "run", type: "eval", status: "running", label: "run model checks", startTime: NOW } as const;
	const details = {
		track: {
			command: `printf 'FIRST ${home}/logs/app.log\\n'\n${Array.from({ length: 20 }, (_, i) => `command-${i} ${"long term ".repeat(9)}end`).join("\n")}`,
			pids: [],
			exitCode: 0,
			output: "tail of track\n",
		},
		run: { pids: [], widget: modelEval, output: "running 12 tests\n" },
	};
	const source: JobsPanelSource = {
		load: () => ({ running: [run], recent: [track] }),
		inspect: id => (id === track.id ? details.track : details.run),
		close() {},
	};
	const term = createTestTerminal(
		() => ({ main: <JobsPanel source={source} selected={track.id} now={() => NOW} /> }),
		{ columns: 70, rows: 40, theme: loadThemeSync("dark") },
	);
	try {
		term.focus(term.surface.main()[0]!);
		let rows = term.screen();
		expect(rows.find(row => row.includes("Follow"))).toMatch(/Follow ~\/logs\/app\.log for new lines until/);
		expect(rows.find(row => row.includes("Tails"))).toMatch(/^│ {4}Tails ~\/logs\/app\.log until cancelled +│$/);
		expect(rows.join("\n")).not.toContain(home);
		const head = rows.findIndex(row => row.includes("FIRST"));
		const remainder = rows.findIndex(row => row.includes("more command lines"));
		const facts = rows.findIndex(row => row.includes("exit 0"));
		expect(head).toBeGreaterThan(-1);
		expect(remainder).toBeGreaterThan(head);
		expect(facts).toBeGreaterThan(remainder);
		expect(rows[facts + 1]).toContain("tail of track");
		term.press("up");
		rows = term.screen();
		const widget = rows.findIndex(row => row.includes("eval · tests passed per model"));
		expect(widget).toBeGreaterThan(-1);
		expect(rows[widget + 2]?.replace(/^│ /, "").replace(/ *│$/, "")).toMatch(/^ {5}opus-4\.5 +█+░* +26\/30$/);
		expect(rows.findIndex(row => row.includes("running 12 tests"))).toBeGreaterThan(widget + 2);
	} finally {
		term.dispose();
	}
});

test("selects the first newly listed job in an open native sheet and routes only its advertised controls", async () => {
	const state = signal<JobsPanelSnapshot>({ running: [], recent: [] });
	const cancelled: string[] = [];
	const root = { id: "owned", type: "bash", status: "running", label: "root process", startTime: NOW } as const;
	const child = { ...root, id: "unowned", label: "child process", ownerId: "Worker" };
	const source: JobsPanelSource = {
		load: state,
		inspect: id => ({ pids: [], output: `output of ${id}` }),
		cancel: id => cancelled.push(id),
		close() {},
	};
	await using ui = await nativeShell();
	const handle = ui.shell.overlays.show(() => (
		<JobsPanel source={{ ...source, close: () => handle.close() }} now={() => NOW} />
	));
	const doc = () => JSON.stringify(ui.tree(ui.surface().layer[0]!.id));
	expect(doc()).toContain("No background jobs");
	expect(doc()).not.toContain("Cancel job");
	state.set({ rootId: "root", running: [root, child], recent: [], agents: [{ id: "Worker", parentId: "root" }] });
	ui.shell.host?.renderNow();
	const list = ui.node("list", "jobs");
	expect(list.p.selected).toBe(ui.node("item", child.id).id);
	expect(ui.node("ansi").p.text).toBe("output of unowned");
	expect(ui.children(list)[0]).toMatchObject({ k: "text", p: { role: "omp.jobs.group" } });
	expect(doc()).not.toContain("Cancel job");
	ui.send({ ev: "action", sf: ui.sf, id: list.id, act: "cancel" });
	expect(cancelled).toEqual([]);
	ui.send({ ev: "select", sf: ui.sf, id: list.id, item: ui.node("item", root.id).id });
	expect(ui.node("ansi").p.text).toBe("output of owned");
	ui.click("button", "cancel");
	expect(cancelled).toEqual([root.id]);
	ui.click("button", "close");
	expect(ui.surface().layer).toHaveLength(0);
});

test("follows, pins and releases actual native job output sources without rereading hidden tails", async () => {
	const job = {
		id: "trace-job",
		type: "bash",
		status: "running",
		label: "printf 'suppressed\\n' >/dev/null; printf 'first\\n'; printf 'done\\n'",
		startTime: NOW,
	} as const;
	const run = new RunTrace(job.label);
	await new Shell().run({ command: job.label, trace: run });
	const trace: unknown = JSON.parse(run.snapshot());
	if (!isShellTrace(trace)) throw new Error("The shell returned an invalid trace");
	attachShellTrace(trace, run);
	const redirectOffset = job.label.indexOf("/dev/null");
	const units = trace.units.flatMap((unit, u) => unit.nodes.map((node, n) => ({ node, u, n })));
	const redirect = units.find(({ node }) => node.k === "word" && node.lo === redirectOffset);
	if (!redirect || redirect.node.p === undefined) throw new Error("The trace did not record the redirect");
	const step = (text: string): string => {
		const entry = trace.history?.find(event => event.kind === "Output" && event.text === text);
		if (entry?.u === undefined || entry.n === undefined) throw new Error(`Missing output attribution: ${text}`);
		return `${entry.u}:0:${entry.n}`;
	};
	const fileNode = `${redirect.u}:0:${redirect.node.p}`;
	const redirectNode = `${redirect.u}:0:${redirect.n}`;
	const time = signal(NOW);
	const writes = { a: NOW - 10_000, b: NOW - 100, pipe: NOW - 8_000 };
	const reads = new Map<string, number>();
	const stream = (
		id: string,
		key: keyof typeof writes,
		producer: string,
		consumer: string,
		node: string | undefined,
		text?: string,
	): ShellStream => ({
		id,
		kind: id.startsWith("file:") ? "file" : "pipe",
		producer,
		consumer,
		node,
		bytes: text?.length ?? 4096,
		open: text !== undefined,
		get modified() {
			return writes[key];
		},
		tail() {
			reads.set(id, (reads.get(id) ?? 0) + 1);
			return text;
		},
	});
	const streams = [
		stream("file:1", "a", "bench", `${os.homedir()}/runs/a/run.log`, fileNode, "first file\n"),
		stream("file:2", "b", "bench", `${os.homedir()}/runs/b/run.log`, fileNode, "second file\n"),
		stream("pipe:3", "pipe", "grep count", "LANG=C /usr/bin/head", undefined, "pipe contents\n"),
		stream("pipe:4", "a", "git archive", "tar -x", undefined),
	];
	const source: JobsPanelSource = {
		load: () => ({ running: [job], recent: [] }),
		inspect: () => ({ command: job.label, output: "first\ndone\nunattributed\n", trace, streams, pids: [] }),
		close() {},
	};
	await using ui = await nativeShell();
	const visualization = signal(true);
	ui.shell.overlays.show(() => <JobsPanel source={source} now={time} shellVisualization={visualization} />);
	const menu = () => ui.node("menu", "sources");
	const shown = () => ui.node("ansi").p.text;
	const act = (value: string) =>
		ui.send({ ev: "action", sf: ui.sf, id: ui.node("shell", "command").id, act: "shell-viz", value });
	const command = () => ui.node("shell", "command").p;
	const refresh = () => {
		time.set(time() + 1);
		ui.shell.host?.renderNow();
	};
	expect(shown()).toBe("second file\n");
	expect(reads).toEqual(new Map([["file:2", 1]]));
	expect(menu().p.items).toMatchObject([
		{ id: "source:out", label: "Output" },
		{ id: "source:file:1", label: "a/run.log", detail: "~/runs/a/run.log · 11B" },
		{ id: "source:file:2", label: "b/run.log", checked: true },
		{ id: "source:pipe:3", label: "grep → head" },
		{ id: "source:pipe:4", label: "git → tar" },
	]);
	expect(command()).toMatchObject({ steps: true, presentation: { preferences: { view: "pseudo" } } });
	act("view:raw");
	expect(command()).toMatchObject({ presentation: { preferences: { view: "raw" } } });
	act("reset"); // the jobs sheet owns output selection, not the transcript's playback cursor
	expect(command()).not.toHaveProperty("presentation.preferences.cursor");
	writes.pipe = NOW;
	refresh();
	expect(shown()).toBe("second file\n"); // don't bounce between two still-flowing sources
	expect(reads.get("file:2")).toBe(1);
	writes.b = NOW - 5_000;
	refresh();
	expect(shown()).toBe("pipe contents\n");
	act(`select:${redirectNode}`);
	expect(shown()).toBe("second file\n"); // newest instance of the clicked command's redirection
	act(`select:${redirectNode}`);
	expect(shown()).toBe("pipe contents\n"); // repeating the click resumes the follow
	act(`select:${step("done\n")}`);
	expect(shown()).toBe("done\n"); // the step's own slice, not other steps or unattributed text
	act(`select:${step("first\n")}`);
	expect(shown()).toBe("first\n");
	ui.send({ ev: "action", sf: ui.sf, id: menu().id, act: "source:pipe:4" });
	expect(menu().p.text).toBe("git → tar");
	const screen = JSON.stringify(ui.tree(ui.surface().layer[0]!.id));
	expect(screen).toContain("Binary data");
	expect(screen).not.toContain("unattributed");
	const pending = [ui.surface().layer[0]!];
	let follow = pending.pop();
	while (follow && JSON.stringify(follow.p.actions) !== '{"click":"follow"}') {
		pending.push(...ui.children(follow));
		follow = pending.pop();
	}
	expect(follow?.p.actions).toMatchObject({ click: "follow" });
	ui.send({ ev: "action", sf: ui.sf, id: follow!.id, act: "follow" });
	expect(shown()).toBe("pipe contents\n");
	visualization.set(false);
	ui.shell.host?.renderNow();
	expect(ui.node("code").p.text).toBe(job.label);
	expect(shown()).toBe("pipe contents\n");
});
