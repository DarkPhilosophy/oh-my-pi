import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { createRoot } from "@oh-my-pi/pi-tui";
import { paintNode } from "@oh-my-pi/pi-tui/term/paint";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import { hyperlinkTarget } from "@oh-my-pi/pi-tui/text/osc";
import { AssistantMessageBlock } from "../../../src/ui/transcript/messages/assistant-message";
import { setCopyChipHandlerReady } from "../../../src/utils/copy-chip";
import { copyUrlTarget, resolveCopyBlock, supportsCopyUrlHandler } from "../../../src/utils/copy-store";
import { single } from "../../ui/transcript/messages/harness";

const environment = { ...corpusEnvironment("dark"), hyperlinks: () => true };

function render(source: string, width = 80, stream = false): readonly string[] {
	const message = {
		role: "assistant",
		content: [{ type: "text", text: source }],
		stopReason: "stop",
		provider: "openai",
		model: "test",
		api: "openai-responses",
		timestamp: 0,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	} satisfies AssistantMessage;
	return createRoot(dispose => {
		try {
			const node = single(AssistantMessageBlock({ model: { message, transient: stream, finalized: !stream } }));
			return paintNode(environment, node, width).rows;
		} finally {
			dispose();
		}
	});
}

function copyTarget(row: string): string | undefined {
	const target = hyperlinkTarget(row);
	return target?.startsWith("omp-copy:") ? target : undefined;
}

function copied(rows: readonly string[]): (string | undefined)[] {
	return rows.flatMap(row => {
		const target = copyTarget(row);
		return target ? [resolveCopyBlock(target)] : [];
	});
}

beforeEach(() => setCopyChipHandlerReady(true));
afterEach(() => setCopyChipHandlerReady(false));

describe("Markdown copy link", () => {
	it("renders the copy chip as an OSC 8 hyperlink carrying the original code", () => {
		const rows = render("```ts\nconst value = 1;\n```");
		expect(copied(rows)).toEqual(["const value = 1;"]);
		expect(rows.at(-1)).toContain("[copy]");
	});

	it("invalidates cached Markdown when copy-handler readiness changes", () => {
		const source = "```ts\nconst cached = true;\n```";
		const renderFooter = () => render(source, 80, true).at(-1) ?? "";
		setCopyChipHandlerReady(false);
		expect(copyTarget(renderFooter())).toBeUndefined();
		setCopyChipHandlerReady(true);
		expect(copyTarget(renderFooter())).toBeDefined();
		setCopyChipHandlerReady(false);
		expect(copyTarget(renderFooter())).toBeUndefined();
	});

	it("copies the parsed body when a list consumes part of a tab", () => {
		expect(copied(render("- ```js\n\tx\n  ```"))).toEqual([" x"]);
	});

	it("preserves a tab when a two-digit list uses its full continuation indent", () => {
		expect(copied(render("10. ```js\n    \tfoo\n    ```"))).toEqual(["\tfoo"]);
	});

	it("preserves tabs after an outer list resumes below its child", () => {
		const source = "10. outer\n    - child\n    back in outer\n    ```js\n    \tfoo\n    ```";
		expect(copied(render(source))).toEqual(["\tfoo"]);
	});

	it("keeps quoted ordered-list code paired with its own raw source", () => {
		const source = "> 10. item\n>     ```make\n>     \tfoo\n>     ```\n\n```make\nlater\n```";
		expect(copied(render(source))).toEqual(["\tfoo", "later"]);
	});

	it("skips container-prefixed comment leaves before a later fenced copy", () => {
		const source = "- <!--\n  ```js\n     right\n  ```\n  -->\n- ```js\n  \tright\n  ```";
		expect(copied(render(source))).toEqual(["\tright"]);
	});

	it("round-trips an empty fenced body through the copy URL", () => {
		const target = copyUrlTarget("", true);
		expect(target).toBe("omp-copy:0.");
		expect(resolveCopyBlock(target!)).toBe("");
	});

	it("recovers the visible CRLF fence after a hidden comment fence", () => {
		const source = "<!--\r\n```js\r\nwrong\r\n```\r\n-->\r\n\r\n```js\r\nright\r\n```";
		expect(copied(render(source))).toEqual(["right"]);
	});

	it("recovers a lone-CR tabbed fence after a hidden earlier fence", () => {
		const source = "<!--\r```js\rwrong\r```\r-->\r\r```js\r\tfoo\r```";
		expect(copied(render(source))).toEqual(["\tfoo"]);
	});

	it("uses the earliest normalized OSC source before a later exact BEL match", () => {
		const st = "\x1b]8;;https://example.test\x1b\\link\x1b]8;;\x1b\\";
		const bel = st.replaceAll("\x1b\\", "\x07");
		const source = `\`\`\`txt\n${st}\n\`\`\`\n\n\`\`\`txt\n${bel}\n\`\`\``;
		expect(copied(render(source))).toEqual([st, bel]);
	});

	it("strips every quote prefix while preserving lone-CR body line endings", () => {
		expect(copied(render("> ```js\r> a\r> b\r> ```"))).toEqual(["a\rb"]);
	});

	it("does not copy an open fence while a shorter same-character fence is in its body", () => {
		const open = "````txt\n\tx\n```\ny";
		expect(copied(render(open, 80, true))).toEqual([]);
		expect(copied(render(`${open}\n\`\`\`\`\n\nWriting further`, 80, true))).toEqual(["\tx\n```\ny"]);
	});

	it.each(["\u00a0```", "```\u00a0"])("keeps a non-ASCII fence-shaped code row unfinished: %j", closer => {
		const rows = render(`\`\`\`text\nbody\n${closer}\nlast code row`, 60, true);
		const shown = rows.map(row => Bun.stripANSI(row)).join("\n");
		expect(shown).toContain("```text");
		expect(shown).toContain(closer);
		expect(shown).toContain("last code row");
		expect(copied(rows)).toEqual([]);
	});

	it("does not mistake indented code or fence-like prose for a compound container fence", () => {
		const source = [
			"    ```js",
			"    wrong",
			"    ```",
			"",
			"> mention ```js here",
			">",
			"> - ```js",
			">  right",
			">   ```",
			"",
			"10. item",
			"    > ```txt",
			"    > \tmore",
			"    > ```",
		].join("\n");
		expect(copied(render(source, 60, true))).toEqual(["right", "\tmore"]);
	});

	it("does not share normalized copy targets between different streaming sources", () => {
		const tail = "\n```\n\nWriting further";
		expect(copied(render(`\`\`\`\n\tx${tail}`, 24, true))).toEqual(["\tx"]);
		expect(copied(render(`\`\`\`\n   x${tail}`, 24, true))).toEqual(["   x"]);
		expect(copied(render(`\`\`\`\r\n\tx\r\n y\r\n${tail.slice(1)}`, 24, true))).toEqual(["\tx\r\n y"]);
	});

	it("resolves exact nested fence bytes after multiple OSC contractions in a cached streaming prefix", () => {
		const open = "\x1b]8;;https://example.test\x1b\\";
		const close = "\x1b]8;;\x1b\\";
		const prefix = `${open.repeat(16)}intro${close}\n\n\`\`\`txt\nfirst\n\`\`\`\n\n`;
		const suffix = "> 10. A list\n>     ```txt\n>     \tlater\n>     ```\n\nFinishing";
		expect(copied(render(prefix, 60, true))).toEqual(["first"]);
		expect(copied(render(prefix + suffix, 60, true))).toEqual(["first", "\tlater"]);
		expect(copied(render(`${prefix.replaceAll("\x1b\\", "\x07")}${suffix.replace("\t", "   ")}`, 60, true))).toEqual([
			"first",
			"   later",
		]);
	});

	it("emits clickable copy targets only on platforms with an installed handler path", () => {
		expect(supportsCopyUrlHandler("linux", {}, "/usr/bin/xdg-mime")).toBe(true);
		expect(supportsCopyUrlHandler("darwin")).toBe(false);
		expect(supportsCopyUrlHandler("win32")).toBe(false);
	});
});
