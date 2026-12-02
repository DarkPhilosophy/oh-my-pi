import { describe, expect, test } from "bun:test";
import { signal } from "@oh-my-pi/pi-tui";
import { paintNode } from "@oh-my-pi/pi-tui/term/paint";
import { createTestTerminal, type TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import "../../src/ui/styles";
import "../../src/ui/tools";
import { defaultPresenter } from "../../src/ui/tools/default";
import { legacyPresenter } from "../../src/ui/tools/legacy";
import { ToolBlock, ToolCall } from "../../src/ui/transcript/tool-block";

const outputRow = (rows: readonly string[]) => rows.findIndex(row => row.includes("Output"));

const tools = [
	{ name: "bash", args: { command: "sleep 600" }, source: "sleep 600" },
	{ name: "eval", args: { language: "py", code: "import time\ntime.sleep(10)" }, source: "time.sleep(10)" },
];

function mount(name: string, args: unknown, now = () => 0) {
	const call = new ToolCall({ id: name, name, args, now, shellVisualization: false });
	const terminal = createTestTerminal(() => ({ main: ToolBlock({ call }) }), { columns: 80, rows: 24 });
	return { call, terminal };
}

describe("terminal execution stages", () => {
	for (const { name, args, source } of tools) {
		test(`${name} animates only the Output separator, and only after execution starts`, () => {
			const { call, terminal } = mount(name, args);
			try {
				call.setArgsComplete();
				terminal.render();
				const pending = terminal.screen();
				expect(outputRow(pending)).toBe(-1);
				terminal.tick(80);
				expect(terminal.screen()).toEqual(pending);

				call.setExecutionStarted();
				terminal.render();
				const first = terminal.screen();
				const at = outputRow(first);
				expect(at).toBeGreaterThan(0);
				expect(first[at]).toContain("Running");
				expect(first.slice(0, at)).toEqual(pending.slice(0, at));
				expect(first.slice(0, at).join("\n")).toContain(source);
				terminal.tick(80);
				const second = terminal.screen();
				expect(second[at]).not.toBe(first[at]);
				expect(second.map((row, i) => (i === at ? first[i] : row))).toEqual(first);
			} finally {
				terminal.dispose();
			}
		});
	}

	test("concurrent Bash and Eval stages follow one configured phase and go still on a live setting change", () => {
		const interval = signal(250);
		const calls = tools.map(
			({ name, args }) => new ToolCall({ id: name, name, args, now: () => 0, shellVisualization: false }),
		);
		for (const call of calls) call.setExecutionStarted();
		const terminal = createTestTerminal(() => ({ main: calls.map(call => ToolBlock({ call })) }), {
			columns: 80,
			rows: 24,
			spinnerInterval: interval,
		});
		const stages = () => terminal.screen().filter(row => row.includes("Output"));
		try {
			const start = stages();
			expect(start).toHaveLength(2);
			expect(start[0]).toBe(start[1]);
			terminal.tick(249);
			expect(stages()).toEqual(start);
			terminal.tick(1);
			const next = stages();
			expect(next[0]).not.toBe(start[0]);
			expect(next[0]).toBe(next[1]);
			interval.set(0);
			terminal.render();
			const still = stages();
			terminal.tick(600);
			expect(stages()).toEqual(still);
			interval.set(50);
			terminal.render();
			const resumed = stages();
			terminal.tick(50);
			expect(stages()[0]).not.toBe(resumed[0]);
		} finally {
			terminal.dispose();
		}
	});

	test("Bash keeps the live separator across first output, advances elapsed time, and freezes when sealed", () => {
		let now = 0;
		const { call, terminal } = mount("bash", { command: "sleep 600" }, () => now);
		try {
			call.setExecutionStarted();
			terminal.render();
			const initial = terminal.screen();
			const at = outputRow(initial);
			expect(at).toBeGreaterThan(0);
			call.updateResult({ content: [{ type: "text", text: "first output" }] }, true);
			terminal.render();
			expect(terminal.screen().slice(0, at + 1)).toEqual(initial.slice(0, at + 1));
			now = 3_000;
			terminal.tick(now);
			expect(terminal.screen().join("\n")).toContain("elapsed 3.0s");
			call.seal();
			terminal.render();
			const sealed = terminal.screen();
			expect(sealed[at]).toContain("Cancelled");
			now += 3_000;
			terminal.tick(3_000);
			expect(terminal.screen()).toEqual(sealed);
		} finally {
			terminal.dispose();
		}
	});

	test("an async Bash job is a static background snapshot even before final delivery", () => {
		const { call, terminal } = mount("bash", { command: "sleep 600", async: true });
		try {
			call.setExecutionStarted();
			call.updateResult(
				{
					content: [{ type: "text", text: "started background job" }],
					details: { command: "sleep 600", async: { state: "running", jobId: "job-1", type: "bash" } },
				},
				true,
			);
			terminal.render();
			const background = terminal.screen();
			expect(background[outputRow(background)]).toContain("Backgrounded");
			expect(background.join("\n")).toContain("job-1");
			terminal.tick(3000);
			expect(terminal.screen()).toEqual(background);
		} finally {
			terminal.dispose();
		}
	});

	test("unstarted GitHub and extension previews remain still", () => {
		const calls = [
			new ToolCall({ id: "github", name: "github", args: { op: "run_watch", run: "12345" } }),
			new ToolCall({
				id: "ext_tool",
				name: "ext_tool",
				label: "Catalog",
				presenter: legacyPresenter({ renderResult: () => undefined }, defaultPresenter),
			}),
		];
		const terminal = createTestTerminal(() => ({ main: calls.map(call => ToolBlock({ call })) }));
		try {
			const pending = terminal.screen();
			expect(pending.join("\n")).toContain("Catalog");
			expect(pending.join("\n")).toContain("12345");
			terminal.tick(500);
			expect(terminal.screen()).toEqual(pending);
		} finally {
			terminal.dispose();
		}
	});
});

function allocated(terminal: TestTerminal, height: number, width = 80): string[] {
	const node = terminal.surface.main()[0]!;
	return paintNode(terminal.backend.environment, node, width, height).rows.map(stripEscapes);
}

describe("tool cards under viewport pressure", () => {
	test("the Bash fallback preserves the label and command in one or two rows, and uses the full card when it fits", () => {
		const { terminal } = mount("bash", { command: "bun test packages/tui" });
		try {
			const full = allocated(terminal, 3);
			expect(full).toHaveLength(3);
			expect(full[1]).toContain("$ bun test packages/tui");
			expect(allocated(terminal, 2)).toHaveLength(2);
			expect(allocated(terminal, 2)[0]).toContain("bun test packages/tui");
			expect(allocated(terminal, 1)).toHaveLength(1);
			expect(allocated(terminal, 1)[0]).toMatch(/bash · bun test packages\/tui/i);
			expect(allocated(terminal, 0)).toEqual([]);
		} finally {
			terminal.dispose();
		}
	});

	test("an extension fallback names its input or elapsed work but no stale time after settlement", () => {
		let now = 0;
		const detail = new ToolCall({
			id: "input",
			name: "ext_tool",
			label: "Catalog",
			args: { input: "processing catalog" },
		});
		const elapsed = new ToolCall({ id: "elapsed", name: "ext_tool", label: "Catalog", now: () => now });
		const call = signal(detail);
		const term = createTestTerminal(() => ({ main: () => ToolBlock({ call: call() }) }));
		try {
			expect(allocated(term, 1, 30)[0]).toContain("Catalog · processing");
			call.set(elapsed);
			elapsed.setExecutionStarted();
			now = 2200;
			term.tick(now);
			const running = allocated(term, 1, 24)[0]!;
			expect(running).toContain("Catalog · running 2s");
			expect(Bun.stringWidth(running)).toBeLessThanOrEqual(24);
			elapsed.updateResult({ content: [{ type: "text", text: "done" }] }, false);
			const settled = allocated(term, 1, 24)[0]!;
			expect(settled).toContain("Catalog");
			expect(settled).not.toMatch(/running|\d+s$/u);
		} finally {
			term.dispose();
		}
	});

	test("a squeezed wait keeps its ordinary render if it fits and folds overflow to a labeled line", () => {
		const { call, terminal } = mount("wait", {});
		try {
			const pending = allocated(terminal, 2);
			expect(pending).toHaveLength(1);
			expect(pending[0]).toContain("Wait");
			expect(pending[0]).not.toContain("╭");
			call.updateResult({ content: [{ type: "text", text: "done" }] }, false);
			expect(allocated(terminal, 2).join("\n")).toContain("done");
			call.updateResult({ content: [{ type: "text", text: "line1\nline2\nline3\nline4" }] }, false);
			const folded = allocated(terminal, 1);
			expect(folded).toHaveLength(1);
			expect(folded[0]).toContain("Wait");
			expect(folded[0]).not.toContain("line4");
		} finally {
			terminal.dispose();
		}
	});
});
