import { describe, expect, test } from "bun:test";
import { editDiffString } from "@oh-my-pi/pi-natives";
import { jsx } from "@oh-my-pi/pi-tui/jsx-runtime";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { EventController } from "../src/modes/controllers/event-controller";
import { usageRowBlock } from "../src/modes/controllers/event-blocks";
import { USAGE_ITEMS } from "../src/modes/view-model/overlays/usage-row";
import "../src/ui/styles";
import "../src/ui/tools";
import { defaultPresenter } from "../src/ui/tools/default";
import { legacyPresenter } from "../src/ui/tools/legacy";
import { ToolBlock, ToolCall } from "../src/ui/transcript/tool-block";
import { attachTerminal, createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { createModeTerminal } from "./helpers/mode-terminal";

const path = "example.ts";

function editCall(): ToolCall {
	const call = new ToolCall({ id: "edit", name: "edit", args: { path } });
	call.setRenderContext({ editMode: "replace" });
	return call;
}

function updatePreview(call: ToolCall, oldText: string, newText: string, generation: number, streaming: boolean): void {
	call.updateArgs({ path, old_string: oldText, new_string: newText });
	const { diff, firstChangedLine } = editDiffString(oldText, newText, path);
	call.updateStreamPreview({ generation, streaming, files: [{ path, diff, firstChangedLine }] });
}

function bodyRows(rows: readonly string[]): string[] {
	return rows.flatMap(row => (row.startsWith("│") && row.endsWith("│") ? [row.slice(1, -1).trim()] : []));
}

describe("streaming edit previews", () => {
	test("keeps the first usable preview when the empty terminal batch arrives before the card mounts", async () => {
		const ctx = createInteractiveModeContext();
		const controller = new EventController(ctx);
		const toolCallId = "early-edit";
		const name = "edit";
		for (const update of [
			{ generation: 1, streaming: true, files: [{ path, diff: "+1|computed-before-mount" }] },
			{ generation: 2, streaming: false, files: [] },
			{ generation: 1, streaming: true, files: [{ path, diff: "+1|stale-before-mount" }] },
		]) {
			await controller.handleEvent({ type: "tool_stream_update", toolCallId, toolName: name, update });
		}
		await controller.handleEvent({ type: "tool_execution_start", toolCallId, toolName: name, args: { path } });
		const term = attachTerminal(ctx);
		try {
			const text = term.screen().join("\n");
			expect(text).toContain("computed-before-mount");
			expect(text).not.toContain("stale-before-mount");
		} finally {
			term.dispose();
		}
	});

	test("keeps a full, steady tail as recomputed diff hunks change", () => {
		const duplicate = Array.from({ length: 24 }, () => "\tstep();").join("\n");
		const original = `function gen() {\n${duplicate}\n\treturn out;\n}`;
		const replacement = [
			"function gen() {",
			...Array.from({ length: 24 }, (_, i) => `\tconst k${i} = ${i};`),
			"\treturn out;",
			"}",
		];
		const call = editCall();
		const term = createTestTerminal(() => ({ main: ToolBlock({ call }) }), { columns: 100, rows: 50 });
		try {
			const heights: number[] = [];
			for (let i = 1; i < replacement.length; i++) {
				updatePreview(call, original, replacement.slice(0, i + 1).join("\n"), i, true);
				term.render();
				const body = bodyRows(term.screen());
				expect(body.every(Boolean)).toBe(true);
				heights.push(body.length);
			}
			expect(new Set(heights)).toEqual(new Set([13])); // twelve real rows and one overflow marker
			call.setArgsComplete();
			call.setExpanded(true);
			updatePreview(call, original, replacement.join("\n"), replacement.length, false);
			term.resize(100, 72);
			term.render();
			const final = bodyRows(term.screen()).join("\n");
			expect(final).toContain("const k0");
			expect(final).toContain("const k23");
			expect(final).not.toContain("earlier lines");
		} finally {
			term.dispose();
		}
	});

	test("replaces a resized live preview with one finalized diff in the real terminal", async () => {
		const previewPrefix = "PREVIEW_ONLY_STREAM_";
		const finalSentinel = "FINAL_RESULT_committed_edit";
		const original = "function sample() {\n  const old = 1;\n  return old;\n}";
		const term = createModeTerminal({ columns: 80, rows: 10 });
		const { shell } = term.frame;
		const call = editCall();
		try {
			await term.start();
			const block = shell.transcript.append(() => ToolBlock({ call }));
			for (let i = 0; i < 12; i++) {
				const tail = `${previewPrefix}${i}_tail`;
				const replacement = [
					"function sample() {",
					...Array.from({ length: 10 + (i % 5) }, (_, j) => `  const p${j} = "${previewPrefix}${i}_${j}";`),
					`  return "${tail}";`,
					"}",
				].join("\n");
				call.setExpanded(i % 4 === 1 || i % 4 === 2);
				if (i % 5 === 2) term.resize(68, 9);
				if (i % 5 === 4) term.resize(72, 10);
				updatePreview(call, original, replacement, i, true);
				await term.waitFor(rows => rows.some(row => row.includes(tail)), 2_500);
				expect(term.screen().some(row => row.startsWith("╭") && row.includes(path))).toBe(true);
				expect(shell.transcript.retired(block)).toBe(false);
			}
			call.setArgsComplete();
			updatePreview(call, original, `return "${previewPrefix}final_preview";`, 12, false);
			await term.waitFor(rows => rows.some(row => row.includes(`${previewPrefix}final_preview`)), 2_500);
			call.setExecutionStarted();
			call.updateResult(
				{ content: [{ type: "text", text: "Updated example.ts" }], details: { diff: `+1|${finalSentinel}`, path } },
				false,
			);
			shell.transcript.settle(block);
			term.resize(70, 11);
			await term.waitFor(rows => rows.some(row => row.includes(finalSentinel)), 2_500);
			await term.settle();
			const transcript = [...term.scrollback(), ...term.screen()];
			expect(transcript.filter(row => row.includes(finalSentinel))).toHaveLength(1);
			const committed = transcript.findIndex(row => row.includes(finalSentinel));
			expect(transcript.slice(committed).join("\n")).not.toContain(previewPrefix);
			expect(term.screen().join("\n")).not.toContain(previewPrefix);
		} finally {
			await shell.stop();
			term.dispose();
		}
	}, 15_000);

	test("keeps the newest file's diff colors and the following text when the terminal shrinks", async () => {
		const term = createModeTerminal({ columns: 100, rows: 60 });
		const { shell } = term.frame;
		const call = editCall();
		const latest = "TARGET_19";
		const following = "FOLLOWING_TEXT";
		const cells = (rows: readonly string[], text: string) => {
			const row = rows.findLastIndex(line => line.includes(text));
			expect(row).toBeGreaterThanOrEqual(0);
			const col = visibleWidth(rows[row]!.slice(0, rows[row]!.indexOf(text)));
			return Array.from({ length: text.length }, (_, i) => {
				const cell = term.engine.cell(col + i, row)!;
				return { fg: cell.fg, bg: cell.bg, dim: cell.dim };
			});
		};
		try {
			await term.start();
			shell.transcript.append(() => ToolBlock({ call }));
			shell.transcript.append(() => jsx("text", { text: following }));
			call.updateStreamPreview({
				generation: 1,
				streaming: true,
				files: ["first.ts", "second.ts"].map(path => ({
					path,
					diff: Array.from({ length: 20 }, (_, i) => `+${i + 1}|const TARGET_${i} = ${i};`).join("\n"),
					firstChangedLine: 1,
				})),
			});
			await term.waitFor(rows => rows.some(row => row.includes(following)));
			const roomy = term.screen();
			expect(roomy.filter(row => row.includes(latest))).toHaveLength(2);
			const baseline = cells(roomy, latest);
			const plain = cells(roomy, following);
			expect(baseline[0]?.bg).not.toEqual(plain[0]?.bg);
			for (const height of [14, 11]) {
				term.resize(100, height);
				await term.settle();
				await term.waitFor(
					rows =>
						rows.filter(row => row.includes(latest)).length === 1 &&
						rows.some(row => row.includes("second.ts")) &&
						rows.some(row => row.includes(following)),
					1500,
				);
				const screen = term.screen();
				expect(screen.filter(row => row.includes(latest))).toHaveLength(1);
				expect(screen.join("\n")).toContain("second.ts");
				expect(screen.some(row => row.includes("TARGET_0 ="))).toBe(false);
				expect(cells(screen, latest)).toEqual(baseline);
				const followingCells = cells(screen, following);
				expect(followingCells).toEqual(plain);
				expect(followingCells.every(cell => !cell.dim)).toBe(true);
			}
		} finally {
			await shell.stop();
			term.dispose();
		}
	});

	test("uses a readable edit summary below three rows and fits a one-line diff in three", () => {
		const call = editCall();
		const diff = Array.from({ length: 15 }, (_, i) => `+${i + 1}|const change${i} = ${i};`).join("\n");
		call.updateStreamPreview({ generation: 1, streaming: true, files: [{ path, diff }] });
		const term = createTestTerminal(() => ({ main: ToolBlock({ call }) }), { columns: 80, rows: 4 });
		try {
			const clipped = term.screen();
			expect(clipped[0]).toStartWith("╭");
			expect(clipped.at(-1)).toStartWith("╰");
			expect(clipped.join("\n")).toContain("14 earlier lines, showing 1 of 15");
			expect(clipped.join("\n")).toContain("const change14 = 14;");
			for (const height of [2, 1]) {
				term.resize(80, height);
				const rows = term.screen();
				expect(rows.join("\n")).toContain("Edit");
				expect(rows.some(row => /^(?:╭|╰)/.test(row))).toBe(false);
			}
			term.resize(80, 3);
			const literal = 'print("… (5 earlier lines, showing 10 of 15)")';
			call.updateStreamPreview({ generation: 2, streaming: true, files: [{ path, diff: `+1|${literal}` }] });
			term.render();
			const [top, body, bottom] = term.screen();
			expect(top).toStartWith("╭");
			expect(body).toContain(literal);
			expect(bottom).toStartWith("╰");
		} finally {
			term.dispose();
		}
	});

	test.each(["call", "result"] as const)(
		"retains a custom %s renderer's tail and title convention when clipped",
		phase => {
			const name = "custom_preview";
			const label = "Custom preview label";
			const render = () => ({ render: () => Array.from({ length: 20 }, (_, i) => `CUSTOM_${i}`) });
			const call = new ToolCall({
				id: name,
				name,
				label,
				presenter: legacyPresenter(
					phase === "call" ? { renderCall: render } : { renderResult: render },
					defaultPresenter,
				),
			});
			if (phase === "result") call.updateResult({ content: [{ type: "text", text: "partial" }] }, true);
			const term = createTestTerminal(() => ({ main: ToolBlock({ call }) }), { columns: 80, rows: 35 });
			try {
				const assertTitle = (rows: readonly string[]) =>
					expect(rows.some(row => row.includes(label))).toBe(phase === "result");
				const tall = term.screen();
				expect(tall.join("\n")).toContain("CUSTOM_0");
				assertTitle(tall);
				term.resize(80, 5);
				const rows = term.screen();
				expect(rows[0]).toStartWith("╭");
				expect(rows.at(-1)).toStartWith("╰");
				expect(rows.join("\n").match(/CUSTOM_\d+/g)).toEqual(["CUSTOM_17", "CUSTOM_18", "CUSTOM_19"]);
				assertTitle(rows);
				term.resize(80, 35);
				expect(term.screen()).toEqual(tall);
			} finally {
				term.dispose();
			}
		},
	);
});

function pendingTool(name: "bash" | "eval", args: unknown, rows = 50) {
	const call = new ToolCall({ id: name, name, args });
	return createTestTerminal(() => ({ main: ToolBlock({ call }) }), { columns: 80, rows });
}

const commandLines = Array.from({ length: 21 }, (_, i) => `echo preview_${i};`);
const codeLines = Array.from({ length: 21 }, (_, i) => `const preview_${i} = 1;`);

describe("pending command and code previews", () => {
	test.each(["bash", "eval"] as const)("animates a one-row %s preview only after execution starts", name => {
		const args =
			name === "bash" ? { command: commandLines.join("\n") } : { language: "js", code: codeLines.join("\n") };
		let now = 0;
		const call = new ToolCall({ id: name, name, args, now: () => now });
		const term = createTestTerminal(() => ({ main: ToolBlock({ call }) }), {
			columns: 80,
			rows: 1,
			spinnerInterval: () => 80,
		});
		try {
			const waiting = term.screen();
			expect(waiting[0]).toMatch(/Bash|Eval/i);
			term.tick(80);
			now += 80;
			expect(term.screen()).toEqual(waiting);
			call.setExecutionStarted();
			term.render();
			const active = term.screen()[0]!;
			term.tick(80);
			expect(term.screen()[0]?.slice(0, 1)).not.toBe(active.slice(0, 1));
			expect(term.screen()[0]?.slice(1)).toBe(active.slice(1));
		} finally {
			term.dispose();
		}
	});

	test("draws the Bash frame at the full tool width", () => {
		const term = pendingTool("bash", { command: "echo hi" });
		try {
			const top = term.screen().find(row => row.startsWith("╭"));
			expect(top?.endsWith("╮")).toBe(true);
			expect(visibleWidth(top ?? "")).toBe(80);
		} finally {
			term.dispose();
		}
	});

	test("keeps a single source marker while a live Bash command is squeezed and expanded", async () => {
		const term = createModeTerminal({ columns: 90, rows: 11 });
		const { shell } = term.frame;
		const command = Array.from({ length: 60 }, (_, i) => `echo COMMAND_ROW_${i};`).join("\n");
		const call = new ToolCall({ name: "bash", id: "squeezed-bash", args: { command } });
		try {
			await term.start();
			shell.transcript.append(() => ToolBlock({ call }));
			await term.waitFor(rows => rows.some(row => row.includes("COMMAND_ROW_59")), 800);
			const squeezed = term.screen().join("\n");
			const counts = [...squeezed.matchAll(/(\d+) earlier lines, showing (\d+) of 60/g)];
			expect(counts).toHaveLength(1);
			expect(Number(counts[0]![1]) + Number(counts[0]![2])).toBe(60);
			expect(squeezed.match(/COMMAND_ROW_\d+\b/g)).toHaveLength(Number(counts[0]![2]));
			expect(squeezed).toMatch(/COMMAND_ROW_0\b/);
			expect(squeezed).not.toContain("COMMAND_ROW_15");
			call.setExpanded(true);
			term.resize(90, 75);
			await term.waitFor(rows => rows.some(row => row.includes("COMMAND_ROW_15")));
			const expanded = term.screen().join("\n");
			expect(expanded.match(/COMMAND_ROW_\d+\b/g)).toHaveLength(60);
			expect(expanded).not.toContain("earlier lines");
		} finally {
			await shell.stop();
			term.dispose();
		}
	});

	test("keeps the active Bash Output divider and newest rows when the viewport clips its output", async () => {
		const term = createModeTerminal({ columns: 90, rows: 14 });
		const { shell } = term.frame;
		const call = new ToolCall({ name: "bash", id: "squeezed-output", args: { command: "echo running" } });
		try {
			await term.start();
			shell.transcript.append(() => ToolBlock({ call }));
			call.setArgsComplete();
			call.setExecutionStarted();
			const output = Array.from({ length: 30 }, (_, i) => `OUTPUT_${i};`).join("\n");
			call.updateResult({ content: [{ type: "text", text: output }] }, true);
			await term.waitFor(rows => rows.some(row => /Output.*Running/.test(row)), 800);
			await term.settle();
			const screen = term.screen();
			expect(screen.some(row => row.startsWith("├") && /Output.*Running/.test(row))).toBe(true);
			expect(screen.join("\n")).toContain("OUTPUT_29;");
			expect(screen.join("\n")).not.toContain("OUTPUT_0;");
			expect(screen.join("\n").match(/earlier lines/g)).toHaveLength(1);
			expect(screen.some(row => row.startsWith("╰"))).toBe(true);

			call.setExpanded(true);
			call.updateResult(
				{
					content: [{ type: "text", text: output }],
					details: {
						meta: {
							truncation: {
								direction: "tail",
								truncatedBy: "lines",
								totalLines: 100,
								totalBytes: 1200,
								outputLines: 30,
								outputBytes: output.length,
								shownRange: { start: 71, end: 100 },
							},
						},
					},
				},
				true,
			);
			term.resize(90, 11);
			await term.settle();
			const expanded = term.screen();
			expect(expanded.length).toBeLessThanOrEqual(11);
			expect(expanded.some(row => row.startsWith("├") && /Output.*Running/.test(row))).toBe(true);
			expect(expanded.join("\n")).toContain("OUTPUT_29;");
			expect(expanded.join("\n")).toMatch(/71.\s*100/);
			expect(expanded.some(row => row.startsWith("╰"))).toBe(true);
			term.resize(90, 50);
			await term.waitFor(rows => rows.some(row => row.includes("OUTPUT_0;")), 1500);
			expect(
				term
					.screen()
					.join("\n")
					.match(/OUTPUT_\d+;/g),
			).toHaveLength(30);
		} finally {
			await shell.stop();
			term.dispose();
		}
	});

	test("keeps the first and newest Bash command rows around a counted, one-row marker", () => {
		const term = pendingTool("bash", { command: commandLines.join("\n") });
		try {
			const body = bodyRows(term.screen());
			expect(body).toHaveLength(16);
			expect(body[0]).toContain("preview_0");
			expect(body[1]).toContain("6 earlier lines, showing 15 of 21");
			expect(body[2]).toContain("preview_7");
			expect(body.at(-1)).toContain("preview_20");
			term.resize(80, 31);
			const smaller = bodyRows(term.screen());
			expect(smaller).toHaveLength(11);
			expect(smaller[0]).toContain("preview_0");
			expect(smaller[1]).toContain("11 earlier lines, showing 10 of 21");
			expect(smaller[2]).toContain("preview_12");
			expect(smaller.at(-1)).toContain("preview_20");
		} finally {
			term.dispose();
		}
	});

	test("keeps the newest Eval source lines with the counted marker above the code window", () => {
		const term = pendingTool("eval", { language: "js", title: "preview", code: codeLines.join("\n") });
		try {
			const body = bodyRows(term.screen());
			expect(body[0]).toContain("5 earlier lines, showing 16 of 21");
			expect(body.slice(1)).toEqual(codeLines.slice(-16));
		} finally {
			term.dispose();
		}
	});
});

test("keeps a blank row either side of request statistics when a live Edit squeezes Bash", async () => {
	const term = createModeTerminal({ columns: 90, rows: 35 });
	const { shell } = term.frame;
	const bash = new ToolCall({ name: "bash", id: "waiting", args: { command: "echo waiting" } });
	const edit = editCall();
	const usageText = "419.0/s";
	const assertSpacing = (rows: readonly string[]) => {
		const at = rows.findIndex(row => row.includes(usageText));
		expect(at).toBeGreaterThan(0);
		expect(rows[at - 1]).toBe("");
		expect(rows[at + 1]).toBe("");
	};
	try {
		await term.start();
		const first = shell.transcript.append(() => ToolBlock({ call: bash }));
		bash.setArgsComplete();
		bash.setExecutionStarted();
		const usage = shell.transcript.append(() =>
			usageRowBlock({
				usage: { input: 627, output: 419, cacheRead: 0, cacheWrite: 0 },
				durationMs: 1000,
				items: new Set(USAGE_ITEMS),
			}),
		);
		shell.transcript.settle(usage);
		const last = shell.transcript.append(() => ToolBlock({ call: edit }));
		const lines = Array.from({ length: 60 }, (_, i) => `+${i + 1}|edit-line-${i}`).join("\n");
		edit.updateStreamPreview({ generation: 1, streaming: true, files: [{ path, diff: lines }] });
		await term.waitFor(rows => rows.some(row => row.includes("edit-line-59")), 1500);
		assertSpacing(term.screen());
		term.resize(90, 15);
		await term.settle();
		expect(term.screen().join("\n")).toContain("edit-line-59");
		assertSpacing(term.screen());
		bash.updateResult({ content: [{ type: "text", text: "done" }] }, false);
		edit.updateResult({ content: [{ type: "text", text: "edited" }], details: { diff: lines } }, false);
		shell.transcript.settle(first);
		shell.transcript.settle(last);
		await term.settle();
		const all = term.text().split("\n");
		expect(all.filter(row => row.includes(usageText))).toHaveLength(1);
		assertSpacing(all);
	} finally {
		await shell.stop();
		term.dispose();
	}
});
