import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { isSettled, jsx, signal } from "@oh-my-pi/pi-tui";
import { ReadGroup, ReadGroupBlock } from "../src/ui/transcript/read-group";
import { PLAIN_THEME } from "@oh-my-pi/pi-tui/theme/plain";
import { createInteractiveModeContext, renderTranscript } from "./helpers/interactive-mode-context";
import { createModeTerminal } from "./helpers/mode-terminal";

function successResult() {
	return { content: [{ type: "text", text: "x" }], isError: false };
}

describe("read group transcript settling", () => {
	beforeAll(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
	});

	afterAll(() => resetSettingsForTest());

	it("repaints a late read result after a sibling block lands below it", () => {
		const ctx = createInteractiveModeContext();
		const reads = ctx.presentReadGroup();
		reads.updateArgs({ path: "/tmp/example.ts:280-345" }, "id1");
		ctx.present(() => jsx("text", { spans: [{ t: "below" }] }), { live: true });

		reads.updateResult(successResult(), false, "id1");

		const out = renderTranscript(ctx).join("\n");
		expect(out).toContain("Read /tmp/example.ts:280-345");
		expect(out).toContain(PLAIN_THEME.symbols.symbol("status.success"));
		expect(out).not.toContain(PLAIN_THEME.symbols.symbol("status.pending"));
	});

	it.each([false, true])("only settles when sealed, even after a read completes: %s", completed => {
		const ctx = createInteractiveModeContext();
		const reads = ctx.presentReadGroup();
		reads.updateArgs({ path: "/tmp/a.ts" }, "id1");
		if (completed) reads.updateResult(successResult(), false, "id1");
		expect(isSettled(reads.block.node)).toBe(false);

		reads.seal();
		expect(isSettled(reads.block.node)).toBe(true);
	});

	it("keeps Read (2) next to the active status when a preceding tall tool shrinks", async () => {
		const term = createModeTerminal({ columns: 80, rows: 22 });
		const { shell } = term.frame;
		const output = signal(Array.from({ length: 22 }, (_, i) => `tool-output-${i}`));
		const group = new ReadGroup({ showContentPreview: true });
		for (const id of ["alpha", "beta"]) group.updateArgs({ path: `${id}.ts` }, id);
		try {
			await term.start();
			shell.dock.slot("status").set(() => jsx("text", { text: "STATUS_MARK" }));
			shell.transcript.append(() => jsx("rows", { lines: output }));
			shell.transcript.append(() => ReadGroupBlock({ group }));
			await term.waitFor(rows => rows.some(row => row.includes("Read (2)")));
			const before = term.screen();
			expect(before).toContain("STATUS_MARK");
			for (const id of ["alpha", "beta"])
				group.updateResult({ content: [{ type: "text", text: `RESULT_${id}` }] }, false, id);
			await term.waitFor(rows => rows.some(row => row.includes("RESULT_beta")));
			const withResults = term.screen();
			expect(withResults.indexOf("STATUS_MARK")).toBe(before.indexOf("STATUS_MARK"));
			output.set(["tool-finished"]);
			await term.waitFor(rows => rows.includes("tool-finished"));
			const after = term.screen();
			const status = after.findIndex(row => row.includes("STATUS_MARK"));
			const reads = after.findIndex(row => row.includes("Read (2)"));
			expect(reads).toBeGreaterThan(after.findIndex(row => row.includes("RESULT_beta")));
			expect(status - reads).toBeWithin(1, 2);
			expect(status).toBeLessThan(before.findIndex(row => row.includes("STATUS_MARK")));
			expect(term.scrollback().some(row => /STATUS_MARK|Read \(2\)/.test(row))).toBe(false);
		} finally {
			await shell.stop();
			term.dispose();
		}
	});

	it("shows finished previews above the pending summary but publishes only a completed prefix in declaration order", async () => {
		const term = createModeTerminal({ rows: 22 });
		const { shell } = term.frame;
		const group = new ReadGroup({ showContentPreview: true });
		group.setExpanded(true);
		for (const id of ["a", "b", "c", "d"]) group.updateArgs({ path: `${id}.txt` }, id);
		group.updateResult({ content: [{ type: "text", text: "LATER_RESULT" }] }, false, "b");
		try {
			await term.start();
			shell.transcript.append(() => ReadGroupBlock({ group }));
			await term.waitFor(rows => rows.some(row => row.includes("LATER_RESULT")));
			const view = term.screen().join("\n");
			expect(view).toContain("Read (4)");
			expect(view.indexOf("LATER_RESULT")).toBeLessThan(view.indexOf("Read (4)"));
			// A later live block makes the read group's stable prefix eligible for retirement.
			shell.transcript.append(() => jsx("text", { text: Array(24).fill("Following output").join("\n") }));
			await term.waitFor(rows => rows.some(row => row.includes("Following output")));
			expect(term.scrollback().some(row => row.includes("LATER_RESULT"))).toBe(false);
			group.updateResult({ content: [{ type: "text", text: "EARLIER_RESULT" }] }, false, "a");
			await term.waitFor(() => term.scrollback().some(row => row.includes("LATER_RESULT")));
			const prefix = term.scrollback().join("\n");
			expect(prefix).toContain("EARLIER_RESULT");
			expect(prefix.indexOf("EARLIER_RESULT")).toBeLessThan(prefix.indexOf("LATER_RESULT"));
			expect(prefix).not.toContain("Read (4)");
			group.renameEntry("a", "renamed-a");
			group.updateArgs({ path: "renamed-a.txt" }, "renamed-a");
			group.updateArgs({ path: "e.txt" }, "e");
			await term.settle();
			expect(term.scrollback().join("\n")).toBe(prefix);
		} finally {
			await shell.stop();
			term.dispose();
		}
	});
});
