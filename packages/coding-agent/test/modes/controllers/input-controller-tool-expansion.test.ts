import { describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { KeybindingsManager } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { cfgDisplayHideToolActivity } from "@oh-my-pi/pi-coding-agent/modes/settings";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { jsx } from "@oh-my-pi/pi-tui";
import { ExecRun, ExecRunBlock } from "../../../src/ui/transcript/exec-run";
import { createInteractiveModeContext, renderTranscript } from "../../helpers/interactive-mode-context";
import { renderRows } from "../../helpers/mode-terminal";

describe("InputController tool output expansion", () => {
	it("expands and collapses the queued shell run and each card behind a live frontier without reordering them", () => {
		const ctx = createInteractiveModeContext();
		const controller = new InputController(ctx);
		const frontier = ctx.present(() => jsx("text", { text: "LIVE_FRONTIER" }), { live: true });
		const output = (marker: string) => [marker, ...Array.from({ length: 20 }, (_, i) => `row-${i}`)].join("\n");
		const card = (id: string, marker: string, settled: boolean) => {
			const tool = ctx.presentToolCall({
				name: "bash",
				id,
				cwd: "/",
				tool: undefined,
				args: { command: `echo ${id}` },
			});
			tool.updateResult({ content: [{ type: "text", text: output(marker) }], details: {} }, !settled, id);
			return tool.block;
		};
		const first = card("first", "FIRST_EARLY_OUTPUT", true);
		const second = card("second", "SECOND_EARLY_OUTPUT", true);
		const live = card("live", "LIVE_EARLY_OUTPUT", false);
		const run = new ExecRun({ kind: "bash", source: "echo keyword", excluded: false });
		run.appendOutput(output("QUEUED_EARLY_OUTPUT"));
		ctx.presentExecRun(run, { deferred: true });
		const queued = () => renderRows(() => jsx(ExecRunBlock, { run }), 100).join("\n");
		const markers = ["FIRST_EARLY_OUTPUT", "SECOND_EARLY_OUTPUT", "LIVE_EARLY_OUTPUT"];
		const order = [frontier, first, second, live];
		expect(renderTranscript(ctx).filter(row => markers.some(marker => row.includes(marker)))).toEqual([]);
		expect(queued()).not.toContain("QUEUED_EARLY_OUTPUT");

		controller.toggleToolOutputExpansion();
		const expanded = renderTranscript(ctx).join("\n");
		expect([...expanded.matchAll(/(?:FIRST|SECOND|LIVE)_EARLY_OUTPUT/g)].map(match => match[0])).toEqual(markers);
		expect(queued()).toContain("QUEUED_EARLY_OUTPUT");
		expect(ctx.shell.transcript.blocks()).toEqual(order);

		controller.toggleToolOutputExpansion();
		expect(renderTranscript(ctx).filter(row => markers.some(marker => row.includes(marker)))).toEqual([]);
		expect(queued()).not.toContain("QUEUED_EARLY_OUTPUT");
		expect(ctx.shell.transcript.blocks()).toEqual(order);
		ctx.clearPendingExecRuns();
	});

	it("does not expand hidden tool activity and explains why", () => {
		const showStatus = vi.fn();
		const ctx = {
			hideToolActivity: true,
			toolOutputExpanded: false,
			keybindings: KeybindingsManager.inMemory(),
			showStatus,
		} as unknown as InteractiveModeContext;

		new InputController(ctx).toggleToolOutputExpansion();

		expect(ctx.toolOutputExpanded).toBe(false);
		expect(showStatus).toHaveBeenCalledWith(expect.stringContaining("/settings"));
	});
});

describe("InputController tool activity visibility", () => {
	it("persists the toggle, rebuilds scrollback, and reveals tools collapsed", () => {
		const settings = Settings.isolated();
		const replayHistory = vi.fn();
		const showStatus = vi.fn();
		const ctx = {
			hideToolActivity: false,
			toolOutputExpanded: true,
			settings,
			shell: { host: { replayHistory } },
			showStatus,
		} as unknown as InteractiveModeContext;
		const controller = new InputController(ctx);

		controller.toggleToolActivityVisibility();

		expect(ctx.hideToolActivity).toBe(true);
		expect(cfgDisplayHideToolActivity.get(settings)).toBe(true);
		expect(replayHistory).toHaveBeenCalledTimes(1);
		expect(showStatus).toHaveBeenLastCalledWith("Tool activity: hidden");

		controller.toggleToolActivityVisibility();

		expect(ctx.hideToolActivity).toBe(false);
		expect(ctx.toolOutputExpanded).toBe(false);
		expect(cfgDisplayHideToolActivity.get(settings)).toBe(false);
		expect(replayHistory).toHaveBeenCalledTimes(2);
		expect(showStatus).toHaveBeenLastCalledWith("Tool activity: visible");
	});
});
