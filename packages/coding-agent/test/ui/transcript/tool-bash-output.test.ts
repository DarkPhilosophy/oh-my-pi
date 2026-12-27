/** Shell run output and framing, as Tern receives it and as the terminal paints it. */
import { expect, test } from "bun:test";
import { RunTrace, Shell } from "@oh-my-pi/pi-natives";
import { createRoot, isUiNode, jsx, type UiNode } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { cellGrid } from "@oh-my-pi/pi-tui/testing/cells";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { hyperlinkTarget } from "@oh-my-pi/pi-tui/text/osc";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { ShellTrace } from "@oh-my-pi/pi-wire";
import "../../../src/ui/styles";
import { bashPresenter } from "../../../src/ui/tools/bash";
import { ToolBlock, ToolCall } from "../../../src/ui/transcript/tool-block";
import { setCopyChipHandlerReady } from "../../../src/utils/copy-chip";
import { resolveCopyBlock } from "../../../src/utils/copy-store";
import { createModeTerminal } from "../../helpers/mode-terminal";
import { single } from "./messages/harness";

test("the shell presentation carries the run's output verbatim", () => {
	createRoot(dispose => {
		try {
			const call = new ToolCall({
				id: "call1",
				name: "bash",
				args: { command: "printf 'alpha\\nbeta\\n'" },
				presenter: bashPresenter,
			});
			call.setArgsComplete();
			call.setExecutionStarted();
			call.updateResult({ content: [{ type: "text", text: "alpha\nbeta\n" }] }, false);
			const tree = ToolBlock({ call });
			if (!isUiNode(tree)) throw new Error("ToolBlock must build one node");
			const find = (at: UiNode): UiNode | undefined =>
				at.kind === "shell"
					? at
					: at
							.children()
							.map(find)
							.find(found => found !== undefined);
			const shell = find(tree);
			if (!shell) throw new Error("the bash card must hold a shell node");
			expect((shell.props() as { presentation?: { output?: string } }).presentation?.output).toBe("alpha\nbeta\n");
		} finally {
			dispose();
		}
	});
});

test("keeps a closed Bash command's frame unchanged while the output grows, streams, and finishes", () => {
	const command = "echo STAGE_MARKER";
	const call = new ToolCall({
		id: "staged-shell",
		name: "bash",
		args: { command },
		presenter: bashPresenter,
		shellVisualization: false,
	});
	const theme = corpusEnvironment("dark").theme();
	setCopyChipHandlerReady(true);
	createRoot(dispose => {
		try {
			const node = single(ToolBlock({ call }));
			const env = staticEnvironment(theme, { hyperlinks: true });
			const draw = () => paintNode(env, node, 85).rows.filter(row => Bun.stripANSI(row).trim());
			call.setArgsComplete();
			const waiting = draw();
			const width = visibleWidth(waiting[0]!);
			expect(width).toBeLessThan(30);
			expect(visibleWidth(waiting.at(-1)!)).toBe(width);
			expect(waiting.join("\n")).not.toContain("Output");
			const commandStage = waiting.slice(0, -1);
			call.setExecutionStarted();
			const executing = draw();
			expect(executing.slice(0, commandStage.length)).toEqual(commandStage);
			expect(Bun.stripANSI(executing[commandStage.length]!)).toMatch(/Output.*Running/);

			// A wide output row grows the lower box, never the command above it.
			const wide = `wide-${"x".repeat(57)}`;
			call.updateResult({ content: [{ type: "text", text: wide }] }, true);
			const partial = draw();
			const connector = Bun.stripANSI(partial[commandStage.length]!);
			expect(connector[width - 1]).toBe("┴");
			expect(connector.endsWith("╮")).toBe(true);
			expect(partial.slice(0, commandStage.length)).toEqual(commandStage);
			const output = Array.from({ length: 40 }, (_, i) => `row\t${i}`).join("\n");
			call.updateResult({ content: [{ type: "text", text: output }] }, true);
			const updated = draw();
			expect(visibleWidth(updated.at(-1)!)).toBe(visibleWidth(partial.at(-1)!));
			expect(updated.join("\n")).not.toContain(wide);
			expect(updated.slice(0, commandStage.length)).toEqual(commandStage);

			call.updateResult(
				{
					content: [{ type: "text", text: output }],
					details: { timedOut: true, timeoutSeconds: 90 },
					isError: true,
				},
				false,
			);
			const final = draw();
			expect(final.slice(0, commandStage.length)).toEqual(commandStage);
			expect(Bun.stripANSI(final[commandStage.length]!)).toMatch(/Output.*timed out/);
			expect(Bun.stripANSI(final.at(-1)!)).toMatch(/1m30s.*\[copy output\]/);
			expect(
				final.flatMap(row => {
					const target = hyperlinkTarget(row);
					return target?.startsWith("omp-copy:") ? [resolveCopyBlock(target)] : [];
				}),
			).toEqual([command, output]);
			const cells = cellGrid(final);
			expect(cells[0]![0]!.bg).toBeTruthy();
			const edgeColor = (color: "accent" | "warning") => cellGrid([theme.fg(color, "x")])[0]![0]!.fg;
			expect(cellGrid(partial)[commandStage.length]![0]!.fg).toBe(edgeColor("accent"));
			expect(cells[commandStage.length]![0]!.fg).toBe(edgeColor("warning"));
			expect(cells.at(-1)![0]!.fg).toBe(edgeColor("warning"));
			expect(new Set(cells.map(row => row[0]!.bg))).toEqual(new Set([cells[0]![0]!.bg]));
			expect(final.some(row => /row\s+0\b/.test(Bun.stripANSI(row)))).toBe(false);
		} finally {
			dispose();
			setCopyChipHandlerReady(false);
		}
	});
});

test("animates the Bash Output divider only while execution can still produce output", () => {
	const call = new ToolCall({
		id: "quiet-shell",
		name: "bash",
		args: { command: "echo ready" },
		presenter: bashPresenter,
		shellVisualization: false,
	});
	const term = createTestTerminal(() => ({ main: ToolBlock({ call }) }), {
		columns: 75,
		rows: 24,
		spinnerInterval: () => 80,
	});
	const separator = () => term.screen().find(row => row.startsWith("├") && row.includes("Output"));
	try {
		expect(separator()).toBeUndefined();
		call.setExecutionStarted();
		term.render();
		const opening = separator();
		expect(opening).toContain("Running");
		term.tick(80);
		expect(separator()).not.toBe(opening);
		call.updateResult({ content: [{ type: "text", text: "partial" }] }, true);
		term.render();
		const withOutput = separator();
		term.tick(80);
		expect(separator()).not.toBe(withOutput);
		call.updateResult({ content: [], details: { async: { state: "running", jobId: "bg_frame" } } }, false);
		term.render();
		const detached = separator();
		expect(detached).toContain("Backgrounded");
		expect(term.screen().some(row => row.includes("bg_frame"))).toBe(true);
		term.tick(80);
		expect(separator()).toBe(detached);
	} finally {
		term.dispose();
	}
});

test("keeps the Bash junction under the source rail when a long state needs its own row", () => {
	const call = new ToolCall({
		id: "narrow-detached",
		name: "bash",
		args: { command: "echo narrow-command" },
		presenter: bashPresenter,
		shellVisualization: false,
	});
	call.setExecutionStarted();
	call.updateResult({ content: [], details: { async: { state: "running", jobId: "bg_narrow" } } }, false);
	const term = createTestTerminal(() => ({ main: ToolBlock({ call }) }), { columns: 32, rows: 24 });
	try {
		const rows = term.screen();
		const source = rows.find(row => row.includes("narrow-command"))!;
		const divider = rows.findIndex(row => row.startsWith("├"));
		expect(rows[divider]?.[visibleWidth(source) - 1]).toBe("┴");
		expect(rows[divider]?.endsWith("╮")).toBe(true);
		expect(rows[divider + 1]).toMatch(/^│ Output.*Backgrounded\s+│$/);
		expect(rows.every(row => visibleWidth(row) <= 32)).toBe(true);
	} finally {
		term.dispose();
	}
});

test("keeps the collapsed output elision to one row even in a narrow Bash frame", () => {
	const call = new ToolCall({
		id: "narrow-shell",
		name: "bash",
		args: { command: "echo preview" },
		presenter: bashPresenter,
		shellVisualization: false,
	});
	call.setExecutionStarted();
	const output = Array.from({ length: 41 }, (_, i) => `TINY_OUTPUT_${i};`).join("\n");
	call.updateResult({ content: [{ type: "text", text: output }] }, false);
	const term = createTestTerminal(() => ({ main: ToolBlock({ call }) }), { columns: 34, rows: 35 });
	try {
		const rows = term.screen();
		const first = rows.findIndex(row => row.includes("TINY_OUTPUT_31;"));
		expect(first).toBeGreaterThan(0);
		expect(rows[first - 1]).toContain("31 earlier lines");
		expect(rows.filter(row => row.includes("TINY_OUTPUT_"))).toHaveLength(10);
	} finally {
		term.dispose();
	}
});

test("keeps a squeezed Bash command live for late trace replacement, then publishes its complete final frame", async () => {
	const command = "BASH_FRAME_VAR=1; printf BASH_FRAME_OUT";
	const term = createModeTerminal({ columns: 85, rows: 21 });
	const { shell } = term.frame;
	const call = new ToolCall({ id: "trace-frame", name: "bash", args: { command }, presenter: bashPresenter });
	try {
		await term.start();
		const block = shell.transcript.append(() => ToolBlock({ call }));
		call.setExecutionStarted();
		const commandRow = (rows: readonly string[]) => rows.find(row => row.includes("BASH_FRAME_VAR"));
		await term.waitFor(rows => commandRow(rows) !== undefined);
		const before = commandRow(term.screen());
		const trace = new RunTrace(command);
		const run = await new Shell().run({ command, trace, timeoutMs: 5_000 });
		expect(run.exitCode).toBe(0);
		const details = { trace: JSON.parse(trace.snapshot()) as ShellTrace };
		const output = Array.from({ length: 20 }, (_, i) => `TRACE_TEMP_${i}`).join("\n");
		call.updateResult({ content: [{ type: "text", text: output }], details }, true);
		term.resize(85, 11);
		await term.waitFor(rows => rows.some(row => row.includes("TRACE_TEMP_19")));
		expect(term.scrollback().some(row => row.includes("BASH_FRAME_VAR") || row.includes("TRACE_TEMP_"))).toBe(false);
		term.resize(85, 30);
		await term.waitFor(rows => !!commandRow(rows) && commandRow(rows) !== before);
		const interpreted = commandRow(term.screen())!;
		expect(interpreted).toContain("BASH_FRAME_VAR");
		expect(term.screen().some(row => row.startsWith("├") && row.includes("Running"))).toBe(true);
		call.updateResult({ content: [{ type: "text", text: "BASH_FINAL_FRAME" }], details }, false);
		shell.transcript.settle(block);
		const later = shell.transcript.append(() =>
			jsx("text", { text: Array(34).fill("Following shell history").join("\n") }),
		);
		shell.transcript.settle(later);
		await term.waitFor(() => term.scrollback().some(row => row.includes("BASH_FINAL_FRAME")));
		const all = term.text().split("\n");
		const source = all.findIndex(row => row.includes("BASH_FRAME_VAR"));
		const divider = all.findIndex((row, i) => i > source && row.startsWith("├") && row.includes("Output"));
		const end = all.findIndex(row => row.includes("BASH_FINAL_FRAME"));
		expect(all.filter(row => row.includes("BASH_FRAME_VAR"))).toHaveLength(1);
		expect(divider).toBeGreaterThan(source);
		expect(end).toBeGreaterThan(divider);
		expect(all[end + 1]).toMatch(/^╰.*╯$/);
		expect(term.text()).not.toContain("TRACE_TEMP_");
	} finally {
		await shell.stop();
		term.dispose();
	}
});
