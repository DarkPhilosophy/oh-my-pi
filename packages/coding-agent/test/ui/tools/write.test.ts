import { expect, spyOn, test } from "bun:test";
import { createRoot, isUiNode } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { cellRow } from "@oh-my-pi/pi-tui/testing/cells";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { Highlighter } from "@oh-my-pi/pi-tui/text/highlight";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import "../../../src/ui/styles/tools/write";
import { writePresenter } from "../../../src/ui/tools/write";
import { ToolBlock, ToolCall } from "../../../src/ui/transcript/tool-block";
import { createModeTerminal } from "../../helpers/mode-terminal";
import { toolCall } from "../../helpers/tool-text";
import { plainToolRows } from "./screens";

test.each([
	{ name: "write", path: "shader.comp" },
	{ name: "read", path: "shader.GLSL" },
])("$name colors GLSL source in $path", ({ name, path }) => {
	const source = "void main() { float glow = 1.0; }";
	const call = toolCall({
		name,
		args: { path, ...(name === "write" ? { content: source } : {}) },
		result: { content: name === "read" ? [{ type: "text", text: source }] : [] },
	});
	const theme = loadThemeSync("dark");
	const terminal = createTestTerminal(() => ({ main: ToolBlock({ call }) }), { theme });
	try {
		const row = terminal.rows().find(line => Bun.stripANSI(line).includes(source));
		if (!row) throw new Error(`Missing shader source: ${path}`);
		const offset = Bun.stripANSI(row).indexOf(source);
		expect(cellRow(row)[offset]?.fg).toBe(cellRow(theme.fg("syntaxKeyword", "void"))[0]?.fg);
	} finally {
		terminal.dispose();
	}
});

test("the collapsed streaming write budgets wrapped rows behind its line-number gutter", () => {
	createRoot(dispose => {
		try {
			const content = Array.from({ length: 14 }, (_, i) => `part${i + 1} ${"long ".repeat(12)}`).join("\n");
			const call = new ToolCall({
				id: "stream",
				name: "write",
				args: { path: "note.txt", content },
				presenter: writePresenter,
			});
			const node = ToolBlock({ call });
			if (!isUiNode(node)) throw new Error("expected a write card");
			const rows = paintNode(corpusEnvironment("dark"), node, 28).rows.map(Bun.stripANSI);
			expect(rows.join("\n")).toContain("part14");
			expect(rows.join("\n")).not.toContain("part9");
			expect(rows.filter(row => row.includes("long")).length).toBeLessThanOrEqual(12);
		} finally {
			dispose();
		}
	});
});

test("reuses completed write highlighting across appends and restarts on a replaced prefix", () => {
	createRoot(dispose => {
		const push = spyOn(Highlighter.prototype, "push");
		try {
			const env = corpusEnvironment("dark");
			const path = "stream.ts";
			const call = new ToolCall({ id: "syntax", name: "write", args: { path }, presenter: writePresenter });
			call.setExpanded(true);
			const node = ToolBlock({ call });
			if (!isUiNode(node)) throw new Error("expected a write card");
			const paint = (content: string) => {
				call.updateArgs({ path, content });
				return paintNode(env, node, 100).rows;
			};
			const head = "const writeFixtureOld = 1;";
			const second = "const writeFixtureSecond = 2;";
			const last = "const writeFixtureTail = 3;";
			expect(paint(`${head}\r`)).toEqual(paint(head));
			expect(push).not.toHaveBeenCalled();
			paint(`${head}\r\n${second}`);
			paint(`${head}\r\n${second}\n${last}`);
			expect(push.mock.calls.map(([chunk]) => chunk)).toEqual([`${head}\n`, `${second}\n`]);
			const renamed = head.replace("Old", "New");
			const raw = paint(`${renamed}\n${second}\n${last}`);
			expect(push.mock.calls.at(-1)?.[0]).toBe(`${renamed}\n${second}\n`);
			const plain = raw.map(Bun.stripANSI).join("\n");
			expect(plain).toContain(renamed);
			expect(plain).not.toContain(head);
			expect(plain).toContain(last);
			call.setArgsComplete();
			const final = paintNode(env, node, 100).rows;
			const line = (rows: readonly string[], label: string) => rows.find(row => row.includes(label));
			expect(line(final, "writeFixtureTail")).not.toBe(line(raw, "writeFixtureTail"));
			expect(Bun.stripANSI(line(final, "writeFixtureTail")!)).toContain(last);
		} finally {
			push.mockRestore();
			dispose();
		}
	});
});

test("keeps the collapsed logical line-number window and its omitted count as a file grows", () => {
	createRoot(dispose => {
		try {
			const path = "steps.txt";
			const call = new ToolCall({ id: "numbers", name: "write", args: { path }, presenter: writePresenter });
			const node = ToolBlock({ call });
			if (!isUiNode(node)) throw new Error("expected a write card");
			const env = corpusEnvironment("dark");
			const text = Array.from({ length: 40 }, (_, i) => `write-row-${i + 1}`);
			for (const [count, trailing] of [
				[5, false],
				[12, false],
				[13, false],
				[25, true],
				[40, false],
			] as const) {
				call.updateArgs({ path, content: text.slice(0, count).join("\r\n") + (trailing ? "\r\n" : "") });
				const rows = paintNode(env, node, 100).rows.map(Bun.stripANSI);
				const total = count + Number(trailing);
				const omit = Math.max(0, total - 12);
				const shown = rows.flatMap(row => {
					const match = /(\d+)\s+write-row-(\d+)/.exec(row);
					return match ? [[Number(match[1]), Number(match[2])]] : [];
				});
				expect(shown).toEqual(text.slice(omit, count).map((_, i) => [omit + i + 1, omit + i + 1]));
				const label = rows.find(row => row.includes("earlier line"));
				if (omit) expect(label).toContain(`${omit} earlier line${omit === 1 ? "" : "s"}, showing 12 of ${total}`);
				else expect(label).toBeUndefined();
				if (trailing) expect(rows.some(row => new RegExp(`\\b${total}\\s+│$`).test(row))).toBe(true);
			}
		} finally {
			dispose();
		}
	});
});

test.each([
	{ count: 12, expanded: false, painted: true },
	{ count: 20, expanded: true, painted: true },
	{ count: 20, expanded: false, painted: false },
] as const)("shows the first write progress without a scrollback clear ($count/$expanded/$painted)", async seed => {
	const term = createModeTerminal({ columns: 100, rows: 35 });
	const { shell } = term.frame;
	const content = Array.from({ length: seed.count }, (_, i) => `PROGRESS_WRITE_${i}`);
	const call = new ToolCall({
		id: "progress",
		name: "write",
		args: { path: "progress.txt", content: content.join("\n") },
		presenter: writePresenter,
	});
	const expected = seed.expanded ? content : content.slice(-12);
	const visible = () => [...term.text().matchAll(/PROGRESS_WRITE_\d+/g)].map(match => match[0]);
	try {
		shell.transcript.append(() => ToolBlock({ call }));
		call.setExpanded(seed.expanded);
		let mark = 0;
		if (seed.painted) {
			await term.start();
			expect(visible()).toEqual(expected);
			mark = term.memory.output.length;
		}
		call.setExecutionStarted();
		call.updateResult({ content: [{ type: "text", text: "Writing progress.txt…" }] }, true);
		if (!seed.painted) await term.start();
		shell.host?.renderNow();
		expect(visible()).toEqual(expected);
		expect(term.screen().join("\n")).toContain("Writing progress.txt");
		expect(term.memory.output.slice(mark).join("")).not.toContain("\x1b[3J");
	} finally {
		await shell.stop();
		shell.surface.dispose();
		term.dispose();
	}
});

test("IRC writes paint the preset's direction arrow, receipt badge and error separator", () => {
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "nerd" }));
	const call = new ToolCall({
		id: "irc-1",
		name: "write",
		presenter: writePresenter,
		args: { path: "agent://Reviewer", content: "Take a look" },
	});
	call.setExecutionStarted();
	call.updateResult(
		{
			content: [],
			details: {
				message: { to: "Reviewer", receipts: [{ to: "Reviewer", outcome: "failed", error: "not running" }] },
			},
		},
		false,
	);
	const rows = plainToolRows(call, env);
	expect(rows).toContain(" IRC  Reviewer failed");
	expect(rows).toContain("  └─ Reviewer ⟨failed⟩ – not running");
});

test("default-preset broadcasts run the quote rail into the receipt branches", () => {
	const env = staticEnvironment(loadThemeSync("dark"));
	const call = new ToolCall({
		id: "irc-all",
		name: "write",
		presenter: writePresenter,
		args: { path: "agent://all", content: "Toolchain bug\nKeep proofs admitted" },
	});
	call.setExecutionStarted();
	const receipts = Array.from({ length: 9 }, (_, index) => ({ to: `Fixer${index}`, outcome: "injected" }));
	call.updateResult({ content: [], details: { message: { to: "all", receipts } } }, false);
	const rows = plainToolRows(call, env);
	const row = (text: string): string => rows.find(line => line.includes(text)) ?? "";

	const spine = row("Fixer0").indexOf("├─");
	expect(spine).not.toBe(-1);
	expect(row("Toolchain bug")[spine]).toBe("│");
	expect(row("Keep proofs admitted")[spine]).toBe("│");
	expect(row("1 more recipients").indexOf("└─")).toBe(spine);
});

test("default-preset messages without receipt branches keep the quote border", () => {
	const env = staticEnvironment(loadThemeSync("dark"));
	const call = new ToolCall({
		id: "irc-one",
		name: "write",
		presenter: writePresenter,
		args: { path: "agent://Reviewer", content: "Take a look" },
	});
	call.setExecutionStarted();
	call.updateResult(
		{ content: [], details: { message: { to: "Reviewer", receipts: [{ to: "Reviewer", outcome: "injected" }] } } },
		false,
	);
	expect(plainToolRows(call, env)).toContain("  ▏ Take a look");
});
