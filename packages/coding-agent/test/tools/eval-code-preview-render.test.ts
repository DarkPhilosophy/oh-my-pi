import { afterEach, describe, expect, it } from "bun:test";
import { createRoot, jsx } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { cellGrid } from "@oh-my-pi/pi-tui/testing/cells";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { hyperlinkTarget } from "@oh-my-pi/pi-tui/text/osc";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { usageRowBlock } from "../../src/modes/controllers/event-blocks";
import { USAGE_ITEMS } from "../../src/modes/view-model/overlays/usage-row";
import type { EvalCellResult } from "../../src/tools/details/eval";
import "../../src/ui/styles";
import "../../src/ui/tools";
import { ToolBlock, ToolCall } from "../../src/ui/transcript/tool-block";
import { setCopyChipHandlerReady } from "../../src/utils/copy-chip";
import { resolveCopyBlock } from "../../src/utils/copy-store";
import { createModeTerminal } from "../helpers/mode-terminal";
import { single } from "../ui/transcript/messages/harness";

function painted(call: ToolCall, width = 100, hyperlinks = true): readonly string[] {
	return createRoot(dispose => {
		try {
			return paintNode(
				{ ...staticEnvironment(currentTheme(), { hyperlinks }), viewportRows: () => 24 },
				single(ToolBlock({ call })),
				width,
			).rows;
		} finally {
			dispose();
		}
	});
}

const text = (call: ToolCall) => painted(call).map(row => Bun.stripANSI(row));
const frame = (cells: readonly EvalCellResult[]) => ({ content: [], details: { cells } });

function cell(code: string, extra?: Partial<EvalCellResult>): EvalCellResult {
	return { index: 0, code, language: "js", output: "", status: "complete", ...extra };
}

function copied(call: ToolCall, width?: number, hyperlinks?: boolean): { row: string; source: string | undefined }[] {
	return painted(call, width, hyperlinks).flatMap(row => {
		const target = hyperlinkTarget(row);
		return target?.startsWith("omp-copy:") ? [{ row: Bun.stripANSI(row), source: resolveCopyBlock(target) }] : [];
	});
}

afterEach(() => setCopyChipHandlerReady(false));

function expectBorderColor(row: string): void {
	const [cells] = cellGrid([row]);
	const borders = cells!.filter(cell => /[├┤┴╮─]/u.test(cell.ch));
	expect(borders[0]?.fg).toBeTruthy();
	expect(new Set(borders.map(cell => cell.fg))).toEqual(new Set([borders[0]?.fg]));
}

describe("Eval cell terminal preview", () => {
	it("fits the source independently, continuing the same edge into equal-width or wider output", () => {
		const source = "const source = 1;";
		const call = new ToolCall({ name: "eval", id: "eval", args: { language: "js", code: source } });
		const mounted = createRoot(dispose => ({ node: single(ToolBlock({ call })), dispose }));
		const env = { ...staticEnvironment(currentTheme(), { hyperlinks: true }), viewportRows: () => 24 };
		const draw = () => paintNode(env, mounted.node, 100).rows;
		try {
			call.setArgsComplete();
			const pending = draw();
			const header = pending.find(row => Bun.stripANSI(row).startsWith("╭"))!;
			const edge = visibleWidth(header) - 1;
			expect(edge).toBeLessThan(30);
			call.setExecutionStarted();
			const withoutOutput = draw().map(row => Bun.stripANSI(row));
			expect(withoutOutput.find(row => row.startsWith("├"))).toContain("Running");
			const output = "x".repeat(75);
			call.updateResult(frame([cell(source, { output, status: "running" })]), true);
			const running = draw();
			const divider = running.map(row => Bun.stripANSI(row)).find(row => row.startsWith("├"))!;
			expect(divider[edge]).toBe("┴");
			expect(divider.endsWith("╮")).toBe(true);
			expect(divider).toContain("Running");
			expectBorderColor(running.find(row => Bun.stripANSI(row) === divider)!);
			expect(running.slice(0, pending.length - 2)).toEqual(pending.slice(0, pending.length - 2));
			call.updateResult(frame([cell(source, { output: "done", durationMs: 1_234 })]), false);
			const finished = draw();
			const finalDivider = finished.map(row => Bun.stripANSI(row)).find(row => row.startsWith("├"))!;
			expect(finalDivider[edge]).toBe("┴");
			expect(finalDivider).toContain("1.2s");
			// Finishing with a short status/result must not collapse a live output box that was wider.
			expect(visibleWidth(finalDivider)).toBe(visibleWidth(divider));
			expect(finished.slice(0, pending.length - 2)).toEqual(pending.slice(0, pending.length - 2));
			for (const width of [1, 2, 8, 30]) {
				expect(painted(call, width).every(row => visibleWidth(row) <= width)).toBe(true);
			}

			const wideSource = `const marker = "${"x".repeat(60)}";`;
			const wide = new ToolCall({ name: "eval", id: "eval-wide", args: { language: "js", code: wideSource } });
			wide.updateResult(frame([cell(wideSource, { output: "error", status: "error" })]), false);
			const wideRows = painted(wide);
			const rows = wideRows.map(Bun.stripANSI);
			const equalHeader = rows.find(row => row.startsWith("╭"))!;
			const equalDivider = rows.find(row => row.startsWith("├"))!;
			expect(equalDivider).toContain("failed");
			expect(equalDivider.endsWith("┤")).toBe(true);
			expect(equalDivider).not.toContain("┴");
			expect(visibleWidth(equalDivider)).toBe(visibleWidth(equalHeader));
			expectBorderColor(wideRows.find(row => Bun.stripANSI(row) === equalDivider)!);
		} finally {
			mounted.dispose();
		}
	});

	it.each(["structured", "output-only", "expanded"] as const)(
		"physically publishes a sealed single-cell source and keeps it through the %s transition",
		async final => {
			const term = createModeTerminal({ columns: 85, rows: 15 });
			const { shell } = term.frame;
			const source = Array.from({ length: 10 }, (_, n) => `const CELL_LINE_${n} = ${n};`).join("\n");
			const call = new ToolCall({ name: "eval", id: "physical-eval", args: { language: "js", code: source } });
			const marker = "CELL_LINE_4";
			try {
				await term.start();
				const block = shell.transcript.append(() => ToolBlock({ call }));
				await term.waitFor(rows => rows.some(row => row.includes(marker)));
				expect(term.scrollback().some(row => row.includes(marker))).toBe(false);
				call.setArgsComplete();
				call.setExecutionStarted();
				const output = Array.from({ length: 20 }, (_, n) => `live output ${n}: ${"x".repeat(42)}`).join("\n");
				call.updateResult(frame([cell(source, { output, status: "running" })]), true);
				await term.waitFor(() => term.scrollback().some(row => row.includes(marker)), 900);
				const published = term.scrollback().find(row => row.includes(marker));
				expect(term.scrollback().some(row => row.includes("live output"))).toBe(false);
				expect(term.screen().some(row => row.includes("live output 19"))).toBe(true);
				const clearCount = () => term.memory.output.join("").match(/\x1b\[3J/g)?.length ?? 0;
				const clears = clearCount();
				term.resize(85, 32);
				if (final === "expanded") {
					// Opening the full source is an explicit reflow; unlike a result update or
					// height-only resize, it must rebuild the already-published tail in order.
					call.setExpanded(true);
					await term.waitFor(() => clearCount() > clears && term.text().includes("CELL_LINE_0"));
					const sourceRows = term
						.text()
						.split("\n")
						.filter(row => row.includes("CELL_LINE_"));
					expect(sourceRows.map(row => /CELL_LINE_(\d+)/u.exec(row)?.[1])).toEqual(
						Array.from({ length: 10 }, (_, n) => String(n)),
					);
					return;
				}
				call.updateResult(
					final === "structured"
						? frame([cell(source, { output: "SEALED_EVAL_RESULT", durationMs: 1_234 })])
						: { content: [{ type: "text", text: "SEALED_EVAL_RESULT" }], isError: true },
					false,
				);
				shell.transcript.settle(block);
				await term.waitFor(rows => rows.some(row => row.includes("SEALED_EVAL_RESULT")));
				expect(term.scrollback().find(row => row.includes(marker))).toBe(published);
				expect(
					term
						.text()
						.split("\n")
						.filter(row => row.includes(marker)),
				).toHaveLength(1);
				expect(clearCount()).toBe(clears);
			} finally {
				await shell.stop();
				term.dispose();
			}
		},
	);

	it.each([0, 50])(
		"keeps every finished Eval frame and usage row in order with %i earlier history blocks",
		async prefill => {
			const term = createModeTerminal({ columns: 100, rows: 30 });
			const { shell } = term.frame;
			const historyLine = (index: number) => `PRIOR_EVAL_${String(index).padStart(2, "0")}`;
			try {
				await term.start();
				for (let i = 0; i < prefill; i++) {
					const block = shell.transcript.append(() => jsx("text", { text: historyLine(i) }));
					shell.transcript.settle(block);
				}
				if (prefill) await term.waitFor(() => term.scrollback().some(row => row.includes(historyLine(0))));
				const start = term.memory.output.length;
				const table = Array.from({ length: 20 }, (_, i) => `output table row ${i + 1}`).join("\n");
				const completed: { title: string; tail: string }[] = [];
				for (const [i, output] of ["first result", table, "third result", "final result"].entries()) {
					const title = `EVAL_TURN_${i}`;
					const code = `print("result for turn ${i}")`;
					const call = new ToolCall({ name: "eval", id: title, args: { language: "python", title, code } });
					const block = shell.transcript.append(() => ToolBlock({ call }));
					await term.waitFor(() => term.text().includes(title));
					call.setArgsComplete();
					const usage = shell.transcript.append(() =>
						usageRowBlock({
							usage: { input: 627, output: 419, cacheRead: 0, cacheWrite: 0 },
							durationMs: 1000,
							items: new Set(USAGE_ITEMS),
						}),
					);
					shell.transcript.settle(usage);
					call.setExecutionStarted();
					call.updateResult(frame([cell(code, { language: "python", title, status: "running" })]), true);
					await term.waitFor(() => /Output.*Running/.test(term.text()));
					const tail = output.split("\n").at(-1)!;
					call.updateResult(frame([cell(code, { language: "python", title, output, durationMs: 287 })]), false);
					shell.transcript.settle(block);
					await term.waitFor(() => term.text().includes(tail));
					completed.push({ title, tail });
					const rows = term.text().split("\n");
					for (const item of completed) {
						const head = rows.findIndex(row => row.startsWith("╭") && row.includes(item.title));
						const end = rows.findIndex(row => row.includes(item.tail));
						const foot = rows.findIndex((row, at) => at > end && row.startsWith("╰"));
						expect(head).toBeGreaterThanOrEqual(0);
						expect(end).toBeGreaterThan(head);
						expect(foot).toBeGreaterThan(end);
						expect(rows[foot + 2]).toContain("627");
						expect(rows.filter(row => row.includes(item.tail))).toHaveLength(1);
					}
				}
				expect(term.memory.output.slice(start).join("")).not.toContain("\x1b[3J");
				const kept = Array.from(term.text().matchAll(/PRIOR_EVAL_\d+/g), match => match[0]);
				expect(kept).toEqual(Array.from({ length: prefill }, (_, i) => historyLine(i)));
			} finally {
				await shell.stop();
				term.dispose();
			}
		},
	);

	it("keeps the same bounded source tail before and after the result, until expanded", () => {
		const code = Array.from({ length: 60 }, (_, i) => `const value_${i} = ${i};`).join("\n");
		const call = new ToolCall({ name: "eval", id: "eval", args: { language: "js", code } });
		const assertTail = () => {
			const rows = text(call).join("\n");
			expect(rows).toContain("value_59 = 59");
			expect(rows).toMatch(/\d+ earlier lines, showing \d+ of 60/u);
			expect(rows).not.toContain("value_0 = 0");
			return rows.match(/\d+ earlier lines, showing \d+ of 60/u)?.[0];
		};
		const pending = assertTail();
		const sourceStage = () => {
			const rows = painted(call);
			const end = rows.findIndex(row => Bun.stripANSI(row).includes("value_59 = 59"));
			return rows.slice(0, end + 1);
		};
		const pendingBytes = sourceStage();
		call.setExecutionStarted();
		call.updateResult(frame([cell(code)]), false);
		expect(assertTail()).toBe(pending);
		expect(sourceStage()).toEqual(pendingBytes);
		call.setExpanded(true);
		const expanded = text(call).join("\n");
		expect(expanded).toContain("value_0 = 0");
		expect(expanded).toContain("value_59 = 59");
		expect(expanded).not.toContain("earlier lines");
	});

	it("hides only an unfinished identifier at the end of streamed source", () => {
		const args = { language: "js", code: "const value = 1;\nc" };
		const call = new ToolCall({ name: "eval", id: "eval", args });
		const hasLastLine = () => text(call).some(row => /^│ c;?\s/u.test(row));
		expect(text(call).join("\n")).toContain("const value = 1;");
		expect(hasLastLine()).toBe(false);
		call.setArgsComplete();
		expect(hasLastLine()).toBe(true);
	});

	it("preserves a later cell's title while its source has not streamed yet", () => {
		const call = new ToolCall({
			name: "eval",
			id: "eval",
			args: {
				cells: [
					{ language: "js", title: "first cell", code: "const ready = 1;" },
					{ language: "js", title: "second cell" },
				],
			},
		});
		const rows = text(call).join("\n");
		expect(rows.indexOf("const ready = 1;")).toBeGreaterThan(rows.indexOf("first cell"));
		expect(rows.indexOf("second cell")).toBeGreaterThan(rows.indexOf("const ready = 1;"));
	});

	it("keeps structured display previews between the Output divider and the closing edge", () => {
		const call = new ToolCall({ name: "eval", id: "eval", args: {} });
		const output = '{"preview":{"ok":true}}';
		call.updateResult(
			frame([
				cell("print(r)", {
					output,
					views: [{ text: output, view: { kind: "json", value: { preview: { ok: true } } } }],
				}),
			]),
			false,
		);
		const rows = text(call);
		const preview = rows.findIndex(row => row.includes("preview"));
		expect(preview).toBeGreaterThan(rows.findIndex(row => row.startsWith("├") && row.includes("Output")));
		expect(preview).toBeLessThan(rows.findIndex(row => row.startsWith("╰")));
	});

	it("offers each cell's exact input on the divider and exact output on its settled footer", () => {
		const source = "\tprint(  1  )\r\n\r\n";
		const other = "print(2)\n";
		const output = "first\tline\r\n \n";
		const otherOutput = "second\n";
		const call = new ToolCall({ name: "eval", id: "eval", args: { language: "js", code: source } });
		setCopyChipHandlerReady(true);
		expect(copied(call)).toEqual([]);
		call.setExecutionStarted();
		expect(copied(call)).toEqual([{ row: expect.stringMatching(/^├.*Output.*\[copy input\]/u), source }]);
		call.updateResult(frame([cell(source, { output, status: "running" })]), true);
		expect(copied(call).map(link => link.source)).toEqual([source]);
		call.updateResult(frame([cell(source, { output }), cell(other, { index: 1, output: otherOutput })]), false);
		expect(copied(call)).toEqual([
			{ row: expect.stringMatching(/^├.*Output.*\[copy input\]/u), source },
			{ row: expect.stringMatching(/^╰.*\[copy output\]/u), source: output },
			{ row: expect.stringMatching(/^├.*Output.*\[copy input\]/u), source: other },
			{ row: expect.stringMatching(/^╰.*\[copy output\]/u), source: otherOutput },
		]);
		expect(copied(call, 12)).toEqual([]);
		expect(copied(call, 100, false)).toEqual([]);
		setCopyChipHandlerReady(false);
		expect(copied(call)).toEqual([]);
	});
});
