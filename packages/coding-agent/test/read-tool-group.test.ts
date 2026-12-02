import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import * as url from "node:url";
import { resetSettingsForTest, Settings, settings } from "@oh-my-pi/pi-coding-agent/config/settings";
// Installs the scheme router that decides which reads collapse into the group.
import "@oh-my-pi/pi-coding-agent/internal-urls/router";

import { readArgsCollapseIntoGroup } from "@oh-my-pi/pi-coding-agent/session/transcript/read-tool-group";
import { createRoot, isUiNode, jsx, signal } from "@oh-my-pi/pi-tui";
import { paintNode } from "@oh-my-pi/pi-tui/term/paint";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import * as highlighting from "@oh-my-pi/pi-tui/text/highlight";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import "../src/ui/styles/tools";
import "../src/ui/styles/transcript/read-group";
import { cfgTuiHyperlinks } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { cfgReadToolResultPreview } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { printRows } from "../src/ui/print-rows";
import {
	ReadGroup,
	ReadGroupBlock,
	type ReadGroupOptions,
	type ReadResult,
	type ReadUsage,
} from "../src/ui/transcript/read-group";
import { createModeTerminal } from "./helpers/mode-terminal";

function extractLinkUris(text: string): string[] {
	return [...text.matchAll(/\x1b\]8;[^;]*;([^\x1b]+)\x1b\\/g)].map(match => match[1]!);
}

function extractLinkTexts(text: string): string[] {
	return [...text.matchAll(/\x1b\]8;[^;]*;[^\x1b]+\x1b\\([\s\S]*?)\x1b\]8;;\x1b\\/g)].map(match =>
		Bun.stripANSI(match[1]!),
	);
}

/** A transcript read group, painted the way the terminal draws it. */
class ReadToolGroupComponent {
	readonly group: ReadGroup;

	constructor(options?: ReadGroupOptions) {
		this.group = new ReadGroup(options);
	}

	updateArgs(args: { path?: unknown; file_path?: unknown; raw?: unknown }, id: string): void {
		this.group.updateArgs(args, id);
	}

	updateResult(
		result: { content: { type: string; text?: string }[]; details?: unknown },
		partial: boolean,
		id: string,
	) {
		this.group.updateResult(result as ReadResult, partial, id);
	}

	attachUsage(ids: readonly string[], usage: ReadUsage, durationMs?: number, ttftMs?: number, timestamp?: number) {
		this.group.attachUsage(ids, usage, durationMs, ttftMs, timestamp);
	}

	render(width: number): string[] {
		return printRows(() => ReadGroupBlock({ group: this.group })(), width, {
			hyperlinks: cfgTuiHyperlinks.get(settings) === "always",
		});
	}
}

const sym = (key: string) => currentTheme().symbols.symbol(key);

describe("read group", () => {
	beforeAll(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
	});

	afterEach(() => {
		cfgTuiHyperlinks.clearOverride(settings);
		vi.restoreAllMocks();
	});

	afterAll(() => {
		resetSettingsForTest();
	});

	it("keeps inline read previews disabled by default", () => {
		expect(cfgReadToolResultPreview.default).toBe(false);

		const component = new ReadToolGroupComponent();
		const examplePath = path.resolve("/tmp/example.ts");
		component.updateArgs({ path: examplePath }, "read-0");
		component.updateResult(
			{
				content: [{ type: "text", text: "line 1\nline 2\nline 3\nline 4" }],
			},
			false,
			"read-0",
		);

		const rendered = Bun.stripANSI(component.render(120).join("\n"));

		expect(rendered).toContain(`Read ${examplePath}`);
		expect(rendered).not.toContain("line 1");
		expect(rendered.toLowerCase()).not.toContain("ctrl+o");
	});

	it("marks a completed read with the green success glyph", () => {
		const component = new ReadToolGroupComponent();
		const examplePath = path.resolve("/tmp/example.ts");
		component.updateArgs({ path: examplePath }, "read-success");
		component.updateResult(
			{
				content: [{ type: "text", text: "line 1" }],
			},
			false,
			"read-success",
		);

		const rendered = component.render(120).join("\n");
		const plain = Bun.stripANSI(rendered);

		expect(plain).toContain(`${sym("status.success")} Read`);
		expect(rendered).toContain(currentTheme().fg("success", sym("status.success")));
	});

	it("omits duplicate success marks from multi-read child rows", () => {
		const component = new ReadToolGroupComponent();
		const onePath = path.resolve("/tmp/one.ts");
		const twoPath = path.resolve("/tmp/two.ts");
		component.updateArgs({ path: onePath }, "read-one");
		component.updateArgs({ path: twoPath }, "read-two");
		component.updateResult({ content: [{ type: "text", text: "one" }] }, false, "read-one");
		component.updateResult({ content: [{ type: "text", text: "two" }] }, false, "read-two");

		const plain = Bun.stripANSI(component.render(120).join("\n"));

		expect(plain).toContain("Read (2)");
		expect(plain).toContain(`${sym("tree.branch")} ${onePath}`);
		expect(plain).toContain(`${sym("tree.last")} ${twoPath}`);
		// Child rows of successful reads carry no success mark of their own.
		expect(plain).not.toContain(`${sym("tree.branch")} ${sym("status.success")}`);
		expect(plain).not.toContain(`${sym("tree.last")} ${sym("status.success")}`);
	});

	it("nests one usage row beneath the last path from each read-only turn", () => {
		const component = new ReadToolGroupComponent();
		const onePath = path.resolve("/tmp/one.ts");
		const twoPath = path.resolve("/tmp/two.ts");
		const threePath = path.resolve("/tmp/three.ts");
		component.updateArgs({ path: onePath }, "read-one");
		component.updateArgs({ path: `${twoPath}:1-2,${threePath}:1-2` }, "read-two");
		component.updateArgs({ path: `${twoPath}:3-4` }, "read-three");
		component.updateResult({ content: [{ type: "text", text: "one" }] }, false, "read-one");
		component.updateResult({ content: [{ type: "text", text: "two" }] }, false, "read-two");
		component.updateResult({ content: [{ type: "text", text: "three" }] }, false, "read-three");

		const firstUsage = {
			input: 1111,
			output: 11,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 1122,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		const parallelUsage = {
			input: 2222,
			output: 22,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2244,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		component.attachUsage(["read-one"], firstUsage, 1000, 500, new Date(2026, 0, 2, 3, 4, 5).getTime());
		component.attachUsage(
			["read-two", "read-three"],
			parallelUsage,
			2000,
			600,
			new Date(2026, 0, 2, 3, 4, 6).getTime(),
		);

		const lines = Bun.stripANSI(component.render(120).join("\n")).split("\n");
		const onePathIndex = lines.findIndex(line => line.includes(onePath));
		const twoPathIndex = lines.findIndex(line => line.includes(twoPath));
		const threePathIndex = lines.findIndex(line => line.includes(threePath));
		const firstUsageIndex = lines.findIndex(line => line.includes("2026-01-02 03:04:05"));
		const parallelUsageIndices = lines
			.map((line, index) => (line.includes("2026-01-02 03:04:06") ? index : -1))
			.filter(index => index >= 0);

		expect(firstUsageIndex).toBe(onePathIndex + 1);
		expect(twoPathIndex).toBeGreaterThan(firstUsageIndex);
		expect(threePathIndex).toBeGreaterThan(twoPathIndex);
		expect(parallelUsageIndices).toEqual([threePathIndex + 1]);
	});

	it("splits a single selector-delimited read argument into child rows", () => {
		const component = new ReadToolGroupComponent();
		const onePath = path.resolve("/tmp/one.ts");
		const twoPath = path.resolve("/tmp/two.ts");
		const threePath = path.resolve("/tmp/three.ts");
		component.updateArgs({ path: `${onePath}:1-2,${twoPath}:3-4;${threePath}:5-6` }, "read-many");
		component.updateResult({ content: [{ type: "text", text: "combined" }] }, false, "read-many");

		const plain = Bun.stripANSI(component.render(120).join("\n"));

		expect(plain).toContain("Read (3)");
		expect(plain).toContain(`${sym("tree.branch")} ${onePath}:1-2`);
		expect(plain).toContain(`${sym("tree.branch")} ${twoPath}:3-4`);
		expect(plain).toContain(`${sym("tree.last")} ${threePath}:5-6`);
	});

	it("merges multi-range selectors into one file row", () => {
		const component = new ReadToolGroupComponent();
		const examplePath = path.resolve("/tmp/example.ts");
		component.updateArgs({ path: `${examplePath}:5-10,20-30` }, "read-ranges");
		component.updateResult({ content: [{ type: "text", text: "ranges" }] }, false, "read-ranges");

		const plain = Bun.stripANSI(component.render(120).join("\n"));

		expect(plain).toContain(`Read ${examplePath}:5-10,20-30`);
		expect(plain).not.toContain("Read (2)");
		expect(plain).not.toContain("full file");
	});

	it("keeps a list written with colon dashes on one file row", () => {
		const component = new ReadToolGroupComponent();
		const examplePath = path.resolve("/tmp/example.ts");
		component.updateArgs({ path: `${examplePath}:20:40,85:100` }, "read-colon-dash");
		component.updateResult({ content: [{ type: "text", text: "ranges" }] }, false, "read-colon-dash");

		const plain = Bun.stripANSI(component.render(120).join("\n"));

		expect(plain).toContain(`Read ${examplePath}:20-40,85-100`);
		expect(plain).not.toContain("Read (2)");
	});

	it("merges repeated same-file ranges and truncates long selector lists", () => {
		const component = new ReadToolGroupComponent();
		const renderPath = path.resolve("/tmp/render.ts");
		component.updateArgs({ path: `${renderPath}:507-605` }, "read-one");
		component.updateArgs({ path: `${renderPath}:1070-1194,1210-1240,1270-1274` }, "read-more");
		component.updateResult({ content: [{ type: "text", text: "one" }] }, false, "read-one");
		component.updateResult({ content: [{ type: "text", text: "more" }] }, false, "read-more");

		const plain = Bun.stripANSI(component.render(120).join("\n"));
		const pathMatches = plain.split(renderPath).length - 1;

		expect(pathMatches).toBe(1);
		expect(plain).toContain(`${renderPath}:507-605,1070-1194,…,1270-1274`);
		expect(plain).not.toContain("1210-1240");
	});

	it("uses result-provided recovered targets for delimited reads", () => {
		const component = new ReadToolGroupComponent();
		const onePath = path.resolve("/tmp/one.ts");
		const twoPath = path.resolve("/tmp/two.ts");
		component.updateArgs({ path: `${onePath} ${twoPath}` }, "read-recovered");
		component.updateResult(
			{
				content: [{ type: "text", text: "combined" }],
				details: { displayReadTargets: [onePath, twoPath] },
			},
			false,
			"read-recovered",
		);

		const plain = Bun.stripANSI(component.render(120).join("\n"));

		expect(plain).toContain("Read (2)");
		expect(plain).toContain(`${sym("tree.branch")} ${onePath}`);
		expect(plain).toContain(`${sym("tree.last")} ${twoPath}`);
	});

	it("links every grouped delimited row from result-provided link paths", () => {
		cfgTuiHyperlinks.override(settings, "always");
		const component = new ReadToolGroupComponent();
		const oneLink = path.resolve("/workspace/src/one.ts");
		const twoLink = path.resolve("/workspace/src/two.ts");
		component.updateArgs({ path: "src/one.ts:1-5, src/two.ts:9-12" }, "read-grouped-link");
		component.updateResult(
			{
				content: [{ type: "text", text: "combined" }],
				details: {
					displayReadTargets: ["src/one.ts:1-5", "src/two.ts:9-12"],
					displayReadTargetLinks: [oneLink, twoLink],
				},
			},
			false,
			"read-grouped-link",
		);

		const rendered = component.render(120).join("\n");

		// Plain file: URIs — the line location must stay out of the query (#12123).
		const oneUri = url.pathToFileURL(oneLink).href;
		const twoUri = url.pathToFileURL(twoLink).href;
		expect(Bun.stripANSI(rendered)).toContain("Read (2)");
		expect(extractLinkUris(rendered)).toEqual(expect.arrayContaining([oneUri, twoUri]));
		expect(extractLinkTexts(rendered)).toEqual(expect.arrayContaining(["src/one.ts", "src/two.ts"]));
	});

	it("renders warning previews with warning styling instead of success styling", () => {
		const component = new ReadToolGroupComponent({ showContentPreview: true });
		const examplePath = path.resolve("/tmp/example.ts");
		component.updateArgs({ path: examplePath }, "read-1");
		component.updateResult(
			{
				content: [{ type: "text", text: "const a = 1;\nconst b = 2;\nconst c = 3;" }],
				details: {
					suffixResolution: {
						from: path.resolve("/tmp/exampl.ts"),
						to: examplePath,
					},
				},
			},
			false,
			"read-1",
		);

		const rendered = Bun.stripANSI(component.render(120).join("\n"));

		expect(rendered).toContain(sym("status.warning"));
		expect(rendered).not.toContain(sym("status.success"));
		expect(rendered).toContain("corrected from");
	});

	it.each([
		{ path: "short.ts", body: "let x = 1;", shown: /let x = 1;/ },
		{ path: "short.md", body: "# Preview\n\nSome **bold** text.", shown: /Some bold text/ },
	])("fits a short $path preview to its rendered content without narrowing wide previews", entry => {
		const preview = (body: string) => {
			const component = new ReadToolGroupComponent({ showContentPreview: true });
			component.updateArgs({ path: entry.path }, "fitted");
			component.updateResult(
				{
					content: [{ type: "text", text: body }],
					details: entry.path.endsWith(".md") ? { contentType: "text/markdown" } : undefined,
				},
				false,
				"fitted",
			);
			return component.render(90).map(row => Bun.stripANSI(row));
		};
		const rows = preview(entry.body);
		const head = rows.find(row => row.startsWith("╭"))!;
		const body = rows.find(row => entry.shown.test(row))!;
		expect(visibleWidth(head)).toBeLessThan(45);
		expect(visibleWidth(body)).toBe(visibleWidth(head));
		const full = preview("Wide content ".repeat(20));
		expect(visibleWidth(full.find(row => row.startsWith("╭"))!)).toBe(90);
	});

	it("resizes a collapsed read preview when only the viewport height changes", () => {
		const group = new ReadGroup({ showContentPreview: true });
		group.updateArgs({ path: "example.ts" }, "read-height");
		group.updateResult(
			{ content: [{ type: "text", text: Array.from({ length: 200 }, (_, i) => `Line #${i + 1};`).join("\n") }] },
			false,
			"read-height",
		);
		const height = signal(100);
		const env = { ...corpusEnvironment("dark"), viewportRows: height };
		createRoot(dispose => {
			try {
				const node = ReadGroupBlock({ group })();
				if (!isUiNode(node)) throw new Error("expected one read tool node");
				const paint = () => Bun.stripANSI(paintNode(env, node, 120).rows.join("\n"));
				const tall = paint();
				expect(tall).toContain("Line #60;");
				expect(tall).not.toContain("Line #200;");
				height.set(30);
				const short = paint();
				expect(short).toContain("Line #3;");
				expect(short).not.toContain("Line #60;");
				expect(short).not.toBe(tall);
				height.set(100);
				expect(paint()).toBe(tall);
			} finally {
				dispose();
			}
		});
	});

	it("keeps a published preview unchanged while later reads and usage continue to update", async () => {
		const term = createModeTerminal({ columns: 100, rows: 24 });
		const group = new ReadGroup({ showContentPreview: true });
		const first = "first-published.txt";
		const second = "second-pending.txt";
		const source = Array.from({ length: 60 }, (_, i) => `First source ${i + 1};`).join("\n");
		group.updateArgs({ path: first }, "one");
		group.updateResult({ content: [{ type: "text", text: source }] }, false, "one");
		group.updateArgs({ path: second }, "two");
		try {
			await term.start();
			const transcript = term.frame.shell.transcript;
			transcript.append(() => ReadGroupBlock({ group }));
			transcript.append(() => jsx("text", { text: Array(16).fill("Following transcript content").join("\n") }));
			await term.waitFor(() => term.scrollback().some(row => row.includes("First source 1;")), 1500);
			expect(term.screen().some(row => row.includes("more lines"))).toBe(true);
			expect(term.text()).not.toContain("First source 60;");
			const timestamp = +new Date(2026, 0, 2, 3, 4, 5);
			const before = term.memory.output.length;
			group.attachUsage(
				["one", "two"],
				{ input: 1234, output: 7, cacheRead: 0, cacheWrite: 0 },
				undefined,
				undefined,
				timestamp,
			);
			group.renameEntry("one", "renamed");
			group.updateArgs({ path: "do-not-rewrite-published-title.txt" }, "renamed");
			group.setExpanded(true);
			group.updateResult({ content: [{ type: "text", text: "Second read result" }] }, false, "two");
			await term.waitFor(() => term.text().includes("Second read result"), 1500);
			expect(term.memory.output.slice(before).join("")).not.toContain("\x1b[3J");
			term.resize(100, 36);
			await term.waitFor(() => term.text().includes("Second read result"), 1500);
			await term.settle();
			const drawn = term.text();
			expect(drawn.match(/First source 1;/g)).toHaveLength(1);
			expect(drawn).toContain(first);
			expect(drawn).not.toContain("do-not-rewrite-published-title.txt");
			expect(drawn).not.toContain("First source 60;");
			expect(drawn.indexOf("First source 1;")).toBeLessThan(drawn.indexOf("Second read result"));
			expect(drawn.match(/2026-01-02 03:04:05/g)).toHaveLength(1);
			expect(drawn.indexOf("2026-01-02 03:04:05")).toBeGreaterThan(drawn.indexOf("Second read result"));
		} finally {
			await term.frame.shell.stop();
			term.dispose();
		}
	});

	it("does not publish a later preview past a pending first read", async () => {
		const term = createModeTerminal({ columns: 100, rows: 20 });
		const group = new ReadGroup({ showContentPreview: true });
		group.updateArgs({ path: "first.txt" }, "one");
		group.updateArgs({ path: "ready.txt" }, "two");
		group.updateResult({ content: [{ type: "text", text: "Ready preview marker" }] }, false, "two");
		try {
			await term.start();
			const transcript = term.frame.shell.transcript;
			const read = transcript.append(() => ReadGroupBlock({ group }));
			transcript.append(() => jsx("text", { text: Array(16).fill("Following transcript content").join("\n") }));
			await term.waitFor(rows => rows.some(row => row.includes("Following transcript content")));
			await term.settle();
			expect(transcript.retired(read)).toBe(false);
			expect(term.scrollback().join("\n")).not.toContain("Ready preview marker");
			group.updateResult({ content: [{ type: "text", text: "First preview now complete" }] }, false, "one");
			await term.waitFor(() => term.scrollback().some(row => row.includes("First preview now complete")), 1500);
			expect(term.text().indexOf("Ready preview marker")).toBeGreaterThan(
				term.text().indexOf("First preview now complete"),
			);
		} finally {
			await term.frame.shell.stop();
			term.dispose();
		}
	});

	it("keeps the count and newest read paths in a short summary", () => {
		const group = new ReadGroup();
		for (let i = 1; i <= 12; i++) group.updateArgs({ path: `queued-${i}.txt` }, `call-${i}`);
		createRoot(dispose => {
			try {
				const node = ReadGroupBlock({ group })();
				if (!isUiNode(node)) throw new Error("expected a grouped read");
				const { rows } = paintNode(corpusEnvironment("dark"), node, 70, 4);
				const plain = rows.map(row => Bun.stripANSI(row));
				expect(plain).toHaveLength(4);
				expect(plain[0]).toContain("Read (12)");
				expect(plain[1]).toContain("10 more lines");
				expect(plain[2]).toContain("queued-11.txt");
				expect(plain[3]).toContain("queued-12.txt");
			} finally {
				dispose();
			}
		});
	});

	it("marks a suffix-corrected read with the warning glyph", () => {
		const component = new ReadToolGroupComponent();
		const examplePath = path.resolve("/tmp/example.ts");
		component.updateArgs({ path: path.resolve("/tmp/exampl.ts") }, "read-corrected");
		component.updateResult(
			{
				content: [{ type: "text", text: "const a = 1;" }],
				details: {
					suffixResolution: {
						from: path.resolve("/tmp/exampl.ts"),
						to: examplePath,
					},
				},
			},
			false,
			"read-corrected",
		);

		const rendered = Bun.stripANSI(component.render(120).join("\n"));

		expect(rendered).toContain(`${sym("status.warning")} Read`);
		expect(rendered).not.toContain(sym("status.success"));
		expect(rendered).toContain("corrected from");
	});

	it("passes only visible collapsed code lines to the highlighter", () => {
		const highlightSpy = vi.spyOn(highlighting, "highlightCode");
		const component = new ReadToolGroupComponent({ showContentPreview: true });
		const examplePath = path.resolve("/tmp/example.ts");
		component.updateArgs({ path: examplePath }, "read-2");
		const text = Array.from({ length: 200 }, (_, index) => `line ${index + 1}`).join("\n");
		component.updateResult({ content: [{ type: "text", text }] }, false, "read-2");

		const rendered = Bun.stripANSI(component.render(120).join("\n"));
		const highlighted = highlightSpy.mock.calls.find(([source]) => source.startsWith("line 1\n"))?.[0];
		expect(highlighted?.split("\n")).toEqual(["line 1", "line 2", "line 3"]);
		expect(rendered).toContain("line 3");
		expect(rendered).not.toContain("line 4");
		expect(rendered).toContain("197 more lines");
		expect(rendered).toContain("Expand");
	});

	it("does not render a duplicate summary row when inline previews are enabled", () => {
		const component = new ReadToolGroupComponent({ showContentPreview: true });
		const examplePath = path.resolve("/tmp/example.ts");
		component.updateArgs({ path: `${examplePath}:L10-L20` }, "read-3");
		component.updateResult(
			{
				content: [{ type: "text", text: "line 1\nline 2\nline 3\nline 4" }],
			},
			false,
			"read-3",
		);

		const rendered = Bun.stripANSI(component.render(120).join("\n"));
		const matches = rendered.split(`Read ${examplePath}:L10-L20`).length - 1;

		expect(matches).toBe(1);
	});

	it("keeps usage below an inline preview when the summary row is suppressed", () => {
		const component = new ReadToolGroupComponent({ showContentPreview: true });
		const examplePath = path.resolve("/tmp/example.ts");
		component.updateArgs({ path: examplePath }, "read-preview");
		component.updateResult({ content: [{ type: "text", text: "line 1\nline 2" }] }, false, "read-preview");
		component.attachUsage(
			["read-preview"],
			{
				input: 1234,
				output: 7,
				cacheRead: 0,
				cacheWrite: 0,
			},
			1000,
			500,
			new Date(2026, 0, 2, 3, 4, 5).getTime(),
		);

		const lines = Bun.stripANSI(component.render(120).join("\n")).split("\n");
		const previewIndex = lines.findIndex(line => line.includes("line 2"));
		const usageIndices = lines
			.map((line, index) => (line.includes("2026-01-02 03:04:05") ? index : -1))
			.filter(index => index >= 0);
		expect(usageIndices).toHaveLength(1);
		expect(usageIndices[0]).toBeGreaterThan(previewIndex);
		// Like a standalone usage block, the metrics row sits one blank row below
		// the card frame instead of touching its bottom border.
		expect(lines[usageIndices[0]! - 1]!.trim()).toBe("");
		expect(lines[usageIndices[0]! - 2]).toMatch(/╰/);
	});

	it("links grouped summary paths to resolved filesystem paths and selector lines", () => {
		cfgTuiHyperlinks.override(settings, "always");
		const component = new ReadToolGroupComponent();
		const examplePath = path.resolve("/workspace/src/example.ts");
		component.updateArgs({ path: "src/example.ts:7-9" }, "read-link");
		component.updateResult(
			{
				content: [{ type: "text", text: "line 7" }],
				details: { meta: { source: { type: "path", value: examplePath } } },
			},
			false,
			"read-link",
		);

		const rendered = component.render(120).join("\n");

		const exampleUri = url.pathToFileURL(path.resolve(examplePath)).href;
		expect(Bun.stripANSI(rendered)).toContain("Read src/example.ts:7-9");
		expect(extractLinkUris(rendered)).toContain(exampleUri);
		expect(extractLinkTexts(rendered)).toContain("src/example.ts");
		expect(extractLinkTexts(rendered)).not.toContain("src/example.ts:7-9");
	});

	it("links inline preview titles when the summary row is suppressed", () => {
		cfgTuiHyperlinks.override(settings, "always");
		const component = new ReadToolGroupComponent({ showContentPreview: true });
		const previewPath = path.resolve("/workspace/src/preview.ts");
		component.updateArgs({ path: "src/preview.ts:20-22" }, "read-preview-link");
		component.updateResult(
			{
				content: [{ type: "text", text: "line 20\nline 21\nline 22" }],
				details: { resolvedPath: previewPath },
			},
			false,
			"read-preview-link",
		);

		const rendered = component.render(120).join("\n");

		const previewUri = url.pathToFileURL(path.resolve(previewPath)).href;
		expect(Bun.stripANSI(rendered)).toContain("Read src/preview.ts:20-22");
		expect(extractLinkUris(rendered)).toContain(previewUri);
		expect(extractLinkTexts(rendered)).toContain("src/preview.ts");
		expect(extractLinkTexts(rendered)).not.toContain("src/preview.ts:20-22");
	});

	// #15007: plain-file reads land in the group, so its preview must honor read.renderMarkdown.
	it("previews Markdown-tagged reads as rendered Markdown unless raw source was requested", () => {
		const markdown = "# Title\n\nSome **bold** text.";
		const preview = (args: { path: string; raw?: boolean }): string => {
			const component = new ReadToolGroupComponent({
				showContentPreview: true,
			});
			component.updateArgs(args, "read-md");
			component.updateResult(
				{
					content: [{ type: "text", text: markdown }],
					details: { contentType: "text/markdown" },
				},
				false,
				"read-md",
			);
			return Bun.stripANSI(component.render(120).join("\n"));
		};
		const readme = path.resolve("/tmp/README.md");

		const rendered = preview({ path: readme });
		expect(rendered).toContain("Some bold text.");
		expect(rendered).not.toContain("# Title");

		for (const args of [{ path: `${readme}:raw` }, { path: readme, raw: true }]) {
			const source = preview(args);
			expect(source).toContain("# Title");
			expect(source).toContain("Some **bold** text.");
		}
	});

	it("switches a Markdown preview back to source when raw args arrive after the result", () => {
		const component = new ReadToolGroupComponent({ showContentPreview: true });
		const readme = path.resolve("/tmp/README.md");
		component.updateArgs({ path: readme }, "read-md");
		component.updateResult(
			{
				content: [{ type: "text", text: "# Title\n\nSome **bold** text." }],
				details: { contentType: "text/markdown" },
			},
			false,
			"read-md",
		);
		expect(Bun.stripANSI(component.render(120).join("\n"))).not.toContain("# Title");

		component.updateArgs({ path: readme, raw: true }, "read-md");
		const raw = Bun.stripANSI(component.render(120).join("\n"));
		expect(raw).toContain("# Title");
		expect(raw).toContain("Some **bold** text.");
	});
});

describe("readArgsCollapseIntoGroup", () => {
	it.each([
		["skill://my-skill"],
		["skill://my-skill/file.md"],
		["omp://docs/tools/read.md"],
		["issue://123"],
		["pr://can1357/oh-my-pi/456"],
		["agent://abc"],
		["memory://root"],
		["rule://name"],
		["mcp://server/resource"],
		["local://PLAN.md"],
	])("keeps %s as a full tool execution (not grouped)", target => {
		expect(readArgsCollapseIntoGroup({ path: target })).toBe(false);
		expect(readArgsCollapseIntoGroup({ file_path: target })).toBe(false);
	});

	it.each([
		[path.resolve("/tmp/example.ts")],
		["./relative/path.md"],
		["https://example.com/file"],
		["help://"],
		["help://eval/helpers"],
	])("collapses %s into the read group", target => {
		expect(readArgsCollapseIntoGroup({ path: target })).toBe(true);
		expect(readArgsCollapseIntoGroup({ file_path: target })).toBe(true);
	});

	it("returns false for non-record / missing arguments", () => {
		expect(readArgsCollapseIntoGroup(undefined)).toBe(false);
		expect(readArgsCollapseIntoGroup(null)).toBe(false);
		expect(readArgsCollapseIntoGroup("help://x")).toBe(false);
		expect(readArgsCollapseIntoGroup(["help://x"])).toBe(false);
		expect(readArgsCollapseIntoGroup({})).toBe(false);
		expect(readArgsCollapseIntoGroup({ path: 42 })).toBe(false);
	});
});
