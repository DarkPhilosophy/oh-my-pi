import { afterEach, expect, test } from "bun:test";
import { createRoot, isUiNode, signal } from "@oh-my-pi/pi-tui";
import { corpusEnvironment, describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import "../../../src/ui/styles/tools/irc";
import { IrcMessageCard } from "../../../src/ui/tools/irc";
import { toolText } from "../../helpers/tool-text";

const originalTheme = currentTheme();
afterEach(() => setCurrentTheme(originalTheme));

test("IRC message cards use the active preset's directional glyphs in native and terminal headings", () => {
	const theme = loadThemeSync("dark", { symbolPreset: "nerd" });
	setCurrentTheme(theme);
	const env = staticEnvironment(theme);
	createRoot(dispose => {
		try {
			const node = IrcMessageCard({ message: { kind: "relay", from: "Anna", to: "Ben" } });
			if (!isUiNode(node)) throw new Error("Expected an IRC message card");
			expect(describeTree(node, env)).toMatchObject({
				k: "card",
				p: { role: "omp.irc.relay", head: [{ s: "toolTitle strong", t: "IRC Anna  Ben" }] },
			});
			const ascii = staticEnvironment(loadThemeSync("dark", { symbolPreset: "ascii" }));
			expect(paintNode(ascii, node, 100).rows.map(row => Bun.stripANSI(row))).toEqual(["# IRC Anna -> Ben"]);
		} finally {
			dispose();
		}
	});
});

test("shows the task result body and merge summary rather than IRC transport tags", () => {
	createRoot(dispose => {
		try {
			const body =
				'<task-result status="completed"><output>\n{"summary":"Applied change"}\n</output>\n<merge-summary>Branch merged</merge-summary>\n</task-result>';
			const node = IrcMessageCard({ message: { kind: "incoming", body }, expanded: () => true });
			if (!isUiNode(node)) throw new Error("expected a coordination card");
			const text = paintNode(corpusEnvironment("dark"), node, 100).rows.map(Bun.stripANSI).join("\n");
			expect(text).toContain("Applied change");
			expect(text).toContain("Branch merged");
			expect(text).not.toContain("<task-result");
		} finally {
			dispose();
		}
	});
});

test("expands incoming IRC messages without truncating long lines or dropping their ANSI style", () => {
	const body = [
		`\x1b[31m${"red ".repeat(40).trimEnd()}\x1b[0m`,
		...Array.from({ length: 30 }, (_, i) => `Entry ${i}`),
	].join("\n");
	createRoot(dispose => {
		try {
			const expanded = signal(false);
			const node = IrcMessageCard({ message: { kind: "incoming", body }, expanded });
			if (!isUiNode(node)) throw new Error("expected an IRC card");
			const env = corpusEnvironment("dark");
			const collapsed = Bun.stripANSI(paintNode(env, node, 65).rows.join("\n"));
			expect(collapsed).toContain("+28 more lines");
			expect(collapsed).toContain("Expand");
			expect(collapsed).not.toContain("Entry 29");
			expanded.set(true);
			const rows = paintNode(env, node, 65).rows;
			const wrapped = rows.filter(row => Bun.stripANSI(row).includes("red"));
			expect(wrapped.length).toBeGreaterThan(1);
			for (const row of wrapped) expect(row).toContain("\x1b[31m");
			const text = Bun.stripANSI(rows.join("\n"));
			expect(text.match(/\bred\b/g)).toHaveLength(40);
			expect(text.match(/Entry \d+/g)).toHaveLength(30);
			expect(text).not.toContain("more lines");
		} finally {
			dispose();
		}
	});
});

test("wraps an expanded outgoing agent write in full", () => {
	const content = Array.from({ length: 20 }, (_, i) => `${"word ".repeat(30)}END-${i}`).join("\n");
	const text = toolText({ name: "write", args: { path: "agent://peer", content }, expanded: true, width: 120 });
	expect(text.match(/END-\d+/g)).toHaveLength(20);
	expect(text).toContain("END-19");
	expect(text).not.toContain("more lines");
});
