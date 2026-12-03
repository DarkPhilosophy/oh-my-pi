/** A guest snapshot must atomically replace live cards, or freeze the intact cards when staging fails. */
import { afterAll, afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fsp from "node:fs/promises";
import { CollabGuestLink } from "@oh-my-pi/pi-coding-agent/collab/guest";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import type { InteractiveModeContext, PendingTool } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { buildSessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { attachTerminal, createInteractiveModeContext } from "../helpers/interactive-mode-context";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { cleanupCollab, welcomingRoom } from "../helpers/ucodingagen12";
import { installInMemoryRelay } from "./helpers/in-memory-relay";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

beforeEach(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
	installInMemoryRelay();
	spyOn(Bun, "write").mockResolvedValue(0);
	spyOn(fsp, "rename").mockResolvedValue(undefined);
});

afterEach(async () => {
	await cleanupCollab();
	vi.restoreAllMocks();
	resetSettingsForTest();
});

/** Replay through the real staged commit; inject failure at the renderer, not before staging. */
function resyncContext(failReplay = false, beforeLocalRestore?: () => void): InteractiveModeContext {
	let collabGuest: CollabGuestLink | undefined;
	const ctx = createInteractiveModeContext({
		session: {
			switchSession: () => Promise.resolve(true),
			newSession: async () => {
				beforeLocalRestore?.();
				return true;
			},
			agent: { setModel: () => { }, setThinkingLevel: () => { }, setDisableReasoning: () => { } },
			buildTranscriptSessionContext: () => buildSessionContext([]),
		},
		get collabGuest() {
			return collabGuest;
		},
		setCollabGuest: guest => {
			collabGuest = guest;
		},
		resetObserverRegistry: () => { },
		syncRunningSubagentBadge: () => { },
		clearTransientSessionUi: () => ctx.pendingTools.clear(),
		renderSessionContextIncrementally: async () => {
			if (failReplay) {
				failReplay = false;
				throw new Error("staged rebuild boom");
			}
		},
	});
	const helpers = new UiHelpers(ctx);
	ctx.renderInitialMessages = options => helpers.renderInitialMessages(options);
	Object.defineProperty(ctx, "eventController", { value: new EventController(ctx), configurable: true });
	return ctx;
}

/** Drive the real welcome/replica handshake over the in-memory relay. */
async function joinRoom(ctx: InteractiveModeContext, roomId: string, verify?: () => void): Promise<void> {
	const room = await welcomingRoom(roomId);
	const guest = new CollabGuestLink(ctx);
	try {
		await guest.join(room.link);
		verify?.();
	} finally {
		room.socket.close();
		await guest.leave("test cleanup").catch(() => { });
	}
}

async function settleRunningWait(controller: EventController): Promise<void> {
	await controller.handleEvent({
		type: "tool_execution_start",
		toolCallId: "wait-1",
		toolName: "wait",
		args: {},
	} as AgentSessionEvent);
	await controller.handleEvent({
		type: "tool_execution_end",
		toolCallId: "wait-1",
		toolName: "wait",
		isError: false,
		result: {
			content: [{ type: "text", text: "" }],
			details: {
				op: "wait",
				jobs: [{ id: "j0", type: "task", status: "running", label: "job 0", durationMs: 1 }],
			},
		},
	} as AgentSessionEvent);
}

function startEval(ctx: InteractiveModeContext): PendingTool {
	const id = "eval-1";
	const pending = ctx.presentToolCall({
		name: "eval",
		args: { language: "py", code: "import time\ntime.sleep(10)" },
		tool: undefined,
		id,
		cwd: process.cwd(),
	});
	pending.setExecutionStarted(id);
	ctx.pendingTools.set(id, pending);
	return pending;
}

describe("collab guest snapshot replacement", () => {
	it("replaces a live spinning card through staged replay and drops its updates", async () => {
		const ctx = resyncContext();
		const term = attachTerminal(ctx);
		try {
			const pending = startEval(ctx);
			term.render();
			const output = () => term.screen().find(row => row.includes("Output"));
			const before = output();
			expect(before).toContain("Running");
			term.tick(80);
			expect(output()).not.toBe(before);

			await joinRoom(ctx, "resync-replacement", () => {
				expect(ctx.shell.transcript.blocks()).not.toContain(pending.block);
				expect(ctx.pendingTools.size).toBe(0);
				term.render();
				const swapped = term.screen();
				expect(swapped.join("\n")).not.toContain("time.sleep(10)");
				term.tick(80);
				expect(term.screen()).toEqual(swapped);
			});
		} finally {
			term.dispose();
		}
	});

	it("on replay failure, freezes pending and displaceable cards in place without dropping their rows", async () => {
		let verifyRollback: (() => void) | undefined;
		const ctx = resyncContext(true, () => verifyRollback?.());
		ctx.toolOutputExpanded = true;
		const controller = ctx.eventController;
		const pending = startEval(ctx);
		await settleRunningWait(controller);
		// The unfinished job's wait result moved out of pendingTools to the real displaceable tracker.
		expect([...ctx.pendingTools.keys()]).toEqual(["eval-1"]);
		const entry = ctx.shell.transcript
			.blocks()
			.map(block => ctx.transcriptEntry(block))
			.find(entry => entry?.kind === "tool" && entry.tool !== pending);
		if (entry?.kind !== "tool") throw new Error("expected the wait to present a card");
		const wait = entry.tool;
		const seals = [spyOn(pending, "seal"), spyOn(wait, "seal")];
		const term = attachTerminal(ctx);
		try {
			expect(term.screen().join("\n")).toContain("job 0");
			let checked = false;
			verifyRollback = () => {
				for (const seal of seals) expect(seal).toHaveBeenCalledTimes(1);
				expect(controller.takeDisplaceableComponents()).toEqual([]);
				expect(ctx.pendingTools.size).toBe(0);
				expect(ctx.shell.transcript.blocks()).toContain(wait.block);
				expect(ctx.shell.transcript.blocks()).toContain(pending.block);
				term.render();
				const frozen = term.screen();
				expect(frozen.join("\n")).toContain("time.sleep(10)");
				expect(frozen.find(row => row.includes("Output"))).toContain("Cancelled");
				expect(frozen.join("\n")).toContain("job 0");
				term.tick(80);
				expect(term.screen()).toEqual(frozen);
				checked = true;
			};
			await expect(joinRoom(ctx, "resync-rollback")).rejects.toThrow(/^staged rebuild boom$/u);
			expect(checked).toBe(true);
		} finally {
			term.dispose();
		}
	});
});
