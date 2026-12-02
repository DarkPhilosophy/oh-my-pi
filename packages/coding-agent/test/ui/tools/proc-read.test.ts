import { expect, test } from "bun:test";
import { createRoot, isUiNode } from "@oh-my-pi/pi-tui";
import { paintNode } from "@oh-my-pi/pi-tui/term/paint";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import "../../../src/ui/styles/tools";
import { procReadPresenter } from "../../../src/ui/tools/proc-read";
import { ToolBlock, ToolCall } from "../../../src/ui/transcript/tool-block";

test("a collapsed process log explains which tail was kept", () => {
	createRoot(dispose => {
		try {
			const call = new ToolCall({
				id: "process-log",
				name: "read",
				args: { path: "proc://service" },
				presenter: procReadPresenter,
			});
			call.updateResult(
				{
					content: [],
					details: {
						proc: {
							daemon: { name: "service", state: "ready", startedAt: 0 },
							terminalRows: ["discarded", "second", "third", "last"],
						},
					},
				},
				false,
			);
			const node = ToolBlock({ call });
			if (!isUiNode(node)) throw new Error("expected a process read card");
			const paint = () =>
				paintNode(corpusEnvironment("dark"), node, 80)
					.rows.map(row => Bun.stripANSI(row).trim())
					.filter(Boolean);
			expect(paint().slice(-4)).toEqual(["… (1 earlier line, showing 3 of 4)", "second", "third", "last"]);
			call.setExpanded(true);
			expect(paint().slice(-4)).toEqual(["discarded", "second", "third", "last"]);
		} finally {
			dispose();
		}
	});
});
