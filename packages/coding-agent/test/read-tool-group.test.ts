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
import { USAGE_ITEMS } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/usage-row";

const ALL_USAGE = new Set(USAGE_ITEMS);
import "../src/ui/styles/tools";
import "../src/ui/styles/transcript/read-group";
import { cfgTuiHyperlinks } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { printRows } from "../src/ui/print-rows";
import { ReadGroup, ReadGroupBlock } from "../src/ui/transcript/read-group";
import { createModeTerminal } from "./helpers/mode-terminal";

function extractLinkUris(text: string): string[] {
	return [...text.matchAll(/\x1b\]8;[^;]*;([^\x1b]+)\x1b\\/g)].map(match => match[1]!);
}

function extractLinkTexts(text: string): string[] {
	return [...text.matchAll(/\x1b\]8;[^;]*;[^\x1b]+\x1b\\([\s\S]*?)\x1b\]8;;\x1b\\/g)].map(match =>
		Bun.stripANSI(match[1]!),
	);
}

function addRead(
	group: ReadGroup,
	path: string,
	{
		id = "read",
		text = "contents",
		details,
		raw,
	}: {
		id?: string;
		text?: string;
		details?: unknown;
		raw?: boolean;
	} = {},
) {
	group.updateArgs({ path, raw }, id);
	group.updateResult({ content: [{ type: "text", text }], details }, false, id);
}

function paint(group: ReadGroup) {
	const rendered = printRows(() => ReadGroupBlock({ group })(), 120, {
		hyperlinks: cfgTuiHyperlinks.get(settings) === "always",
	}).join("\n");
	return { rendered, plain: Bun.stripANSI(rendered) };
}

const usage = { input: 1111, output: 11, cacheRead: 0, cacheWrite: 0 };
const time = (second: number) => new Date(2026, 0, 2, 3, 4, second).getTime();
const example = path.resolve("/tmp/example.ts");
const one = path.resolve("/tmp/one.ts");
const two = path.resolve("/tmp/two.ts");
const three = path.resolve("/tmp/three.ts");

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

	it("shows a success row without previewing file contents by default", () => {
		const group = new ReadGroup();
		addRead(group, example, { text: "line 1\nline 2\nline 3\nline 4" });
		const { rendered, plain } = paint(group);
		expect(plain).toContain(`${sym("status.success")} Read ${example}`);
		expect(plain).not.toContain("line 1");
		expect(plain.toLowerCase()).not.toContain("ctrl+o");
		expect(rendered).toContain(currentTheme().fg("success", sym("status.success")));
	});

	it("omits successful child glyphs and places each turn's usage under its last path", () => {
		const group = new ReadGroup();
		addRead(group, one, { id: "one" });
		addRead(group, `${two}:1-2,${three}:1-2`, { id: "two" });
		addRead(group, `${two}:3-4`, { id: "three" });
		group.attachUsage(["one"], { usage, durationMs: 1_000, ttftMs: 500, timestamp: time(5), items: ALL_USAGE });
		group.attachUsage(["two", "three"], {
			usage: { ...usage, input: 2222 },
			durationMs: 2_000,
			ttftMs: 600,
			timestamp: time(6),
			items: ALL_USAGE,
		});

		const { plain } = paint(group);
		expect(plain).toContain("Read (3)");
		expect(plain).toContain(`${sym("tree.branch")} ${one}`);
		expect(plain).toContain(`${sym("tree.last")} ${three}`);
		const lines = plain.split("\n");
		const row = (text: string) => lines.findIndex(line => line.includes(text));
		expect(row("2026-01-02 03:04:05")).toBe(row(one) + 1);
		expect(row(two)).toBeGreaterThan(row("2026-01-02 03:04:05"));
		expect(row(three)).toBeGreaterThan(row(two));
		expect(row("2026-01-02 03:04:06")).toBe(row(three) + 1);
		expect(lines.filter(line => line.includes("2026-01-02 03:04:06"))).toHaveLength(1);
	});

	it("splits one argument with comma and semicolon selectors into child rows", () => {
		const group = new ReadGroup();
		addRead(group, `${one}:1-2,${two}:3-4;${three}:5-6`);
		const { plain } = paint(group);
		expect(plain).toContain("Read (3)");
		expect(plain).toContain(`${sym("tree.branch")} ${one}:1-2`);
		expect(plain).toContain(`${sym("tree.branch")} ${two}:3-4`);
		expect(plain).toContain(`${sym("tree.last")} ${three}:5-6`);
	});

	it.each([
		["5-10,20-30", "5-10,20-30"],
		["20:40,85:100", "20-40,85-100"],
	])("keeps multiple ranges (%s) on one file row", (input, printed) => {
		const group = new ReadGroup();
		addRead(group, `${example}:${input}`);
		const { plain } = paint(group);
		expect(plain).toContain(`Read ${example}:${printed}`);
		expect(plain).not.toContain("Read (2)");
		expect(plain).not.toContain("full file");
	});

	it("merges repeated reads of the same file and truncates long selector lists", () => {
		const group = new ReadGroup();
		addRead(group, `${example}:507-605`, { id: "one" });
		addRead(group, `${example}:1070-1194,1210-1240,1270-1274`, { id: "two" });
		const { plain } = paint(group);
		expect(plain.split(example)).toHaveLength(2);
		expect(plain).toContain(`${example}:507-605,1070-1194,…,1270-1274`);
		expect(plain).not.toContain("1210-1240");
	});

	it("uses recovered targets and links supplied by the grouped result (#12123)", () => {
		cfgTuiHyperlinks.override(settings, "always");
		const group = new ReadGroup();
		addRead(group, "src/one.ts src/two.ts", {
			details: {
				displayReadTargets: ["src/one.ts:1-5", "src/two.ts:9-12"],
				displayReadTargetLinks: [one, two],
			},
		});
		const { plain, rendered } = paint(group);
		expect(plain).toContain("Read (2)");
		expect(plain).toContain(`${sym("tree.branch")} src/one.ts:1-5`);
		expect(plain).toContain(`${sym("tree.last")} src/two.ts:9-12`);
		expect(extractLinkUris(rendered)).toEqual(
			expect.arrayContaining([url.pathToFileURL(one).href, url.pathToFileURL(two).href]),
		);
		expect(extractLinkTexts(rendered)).toEqual(expect.arrayContaining(["src/one.ts", "src/two.ts"]));
	});

	it.each([false, true])("marks suffix-corrected reads as warnings (preview %s)", showContentPreview => {
		const group = new ReadGroup({ showContentPreview });
		const from = path.resolve("/tmp/exampl.ts");
		addRead(group, from, { details: { suffixResolution: { from, to: example } } });
		const { plain } = paint(group);
		expect(plain).toContain(sym("status.warning"));
		expect(plain).not.toContain(sym("status.success"));
		expect(plain).toContain("corrected from");
	});

	it.each([
		{ path: "short.ts", body: "let x = 1;", shown: /let x = 1;/ },
		{ path: "short.md", body: "# Preview\n\nSome **bold** text.", shown: /Some bold text/ },
	])("fits a short $path preview to its rendered content without narrowing wide previews", entry => {
		const preview = (body: string) => {
			const group = new ReadGroup({ showContentPreview: true });
			addRead(group, entry.path, {
				text: body,
				details: entry.path.endsWith(".md") ? { contentType: "text/markdown" } : undefined,
			});
			return printRows(() => ReadGroupBlock({ group })(), 90).map(row => Bun.stripANSI(row));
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
			group.attachUsage(["one", "two"], {
				usage: { input: 1234, output: 7, cacheRead: 0, cacheWrite: 0 },
				timestamp,
				items: new Set(USAGE_ITEMS),
			});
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

	it("passes only visible collapsed code lines to the highlighter", () => {
		const highlightSpy = vi.spyOn(highlighting, "highlightCode");
		const group = new ReadGroup({ showContentPreview: true });
		const text = Array.from({ length: 200 }, (_, index) => `line ${index + 1}`).join("\n");
		addRead(group, example, { text });
		const rendered = paint(group).plain;
		const highlighted = highlightSpy.mock.calls.find(([source]) => source.startsWith("line 1\n"))?.[0];
		expect(highlighted?.split("\n")).toEqual(["line 1", "line 2", "line 3"]);
		expect(rendered).toContain("line 3");
		expect(rendered).not.toContain("line 4");
		expect(rendered).toContain("197 more lines");
		expect(rendered).toContain("Expand");
	});

	it("shows the collapsed preview once, followed by its usage line", () => {
		const group = new ReadGroup({ showContentPreview: true });
		const target = `${example}:L10-L20`;
		addRead(group, target, { text: "line 1\nline 2\nline 3\nline 4\nline 5" });
		group.attachUsage(["read"], { usage, durationMs: 1_000, ttftMs: 500, timestamp: time(5), items: ALL_USAGE });
		const { plain } = paint(group);
		expect(plain.split(`Read ${target}`)).toHaveLength(2);
		expect(plain).toContain("line 1");
		expect(plain).toContain("line 3");
		expect(plain).not.toContain("line 4");
		expect(plain).toContain("2 more lines");
		expect(plain.split("2026-01-02 03:04:05")).toHaveLength(2);
		expect(plain.indexOf("2026-01-02 03:04:05")).toBeGreaterThan(plain.indexOf("line 3"));
		const lines = plain.split("\n");
		const receipt = lines.findIndex(line => line.includes("2026-01-02 03:04:05"));
		expect(lines[receipt - 1]?.trim()).toBe("");
		expect(lines[receipt - 2]).toMatch(/╰/);
	});

	it.each([
		[false, { meta: { source: { type: "path", value: example } } }],
		[true, { resolvedPath: example }],
	] as const)(
		"links to the resolved filesystem path, not its selector (preview %s)",
		(showContentPreview, details) => {
			cfgTuiHyperlinks.override(settings, "always");
			const group = new ReadGroup({ showContentPreview });
			addRead(group, "src/example.ts:7-9", { details });
			const { plain, rendered } = paint(group);
			expect(plain).toContain("Read src/example.ts:7-9");
			expect(extractLinkUris(rendered)).toContain(url.pathToFileURL(example).href);
			expect(extractLinkTexts(rendered)).toContain("src/example.ts");
			expect(extractLinkTexts(rendered)).not.toContain("src/example.ts:7-9");
		},
	);

	it("renders Markdown unless raw source was requested, including late args (#15007)", () => {
		const readme = path.resolve("/tmp/README.md");
		const group = new ReadGroup({ showContentPreview: true });
		const result = { text: "# Title\n\nSome **bold** text.", details: { contentType: "text/markdown" } };
		addRead(group, readme, result);
		expect(paint(group).plain).toContain("Some bold text.");
		expect(paint(group).plain).not.toContain("# Title");

		group.updateArgs({ path: readme, raw: true }, "read");
		expect(paint(group).plain).toContain("Some **bold** text.");
		const withSelector = new ReadGroup({ showContentPreview: true });
		addRead(withSelector, `${readme}:raw`, result);
		expect(paint(withSelector).plain).toContain("# Title");
		expect(paint(withSelector).plain).toContain("Some **bold** text.");
	});
});

describe("readArgsCollapseIntoGroup", () => {
	it.each([
		["skill://my-skill"],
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

	it.each([[path.resolve("/tmp/example.ts")], ["./relative/path.md"], ["https://example.com/file"], ["help://"]])(
		"collapses %s into the read group",
		target => {
			expect(readArgsCollapseIntoGroup({ path: target })).toBe(true);
			expect(readArgsCollapseIntoGroup({ file_path: target })).toBe(true);
		},
	);

	it("returns false for non-record / missing arguments", () => {
		expect(readArgsCollapseIntoGroup(undefined)).toBe(false);
		expect(readArgsCollapseIntoGroup(null)).toBe(false);
		expect(readArgsCollapseIntoGroup("help://x")).toBe(false);
		expect(readArgsCollapseIntoGroup(["help://x"])).toBe(false);
		expect(readArgsCollapseIntoGroup({})).toBe(false);
		expect(readArgsCollapseIntoGroup({ path: 42 })).toBe(false);
	});
});
