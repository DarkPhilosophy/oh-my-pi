import { describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import type { InteractiveModeContext, PendingTool } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { AgentProgress, SingleResult, TaskToolDetails } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { jsx } from "@oh-my-pi/pi-tui";
import type { TranscriptBlock } from "../../../src/ui/shell";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { createModeTerminal, type ModeTerminal } from "../../helpers/mode-terminal";
import { nativeShell } from "../../helpers/native-shell";

function progressEntry(description: string): AgentProgress {
	return {
		index: 0,
		id: "Anna",
		agent: "scout",
		agentSource: "bundled",
		status: "running",
		task: "investigate the auth flow",
		description,
		recentTools: [],
		recentOutput: [],
		toolCount: 0,
		requests: 0,
		tokens: 0,
		cost: 0,
		durationMs: 0,
	};
}

interface TaskFrame {
	content: Array<{ type: "text"; text: string }>;
	details: TaskToolDetails;
}

function asyncSnapshot(description: string): TaskFrame {
	return {
		content: [{ type: "text", text: "Background job started" }],
		details: {
			projectAgentsDir: null,
			results: [],
			totalDurationMs: 0,
			progress: [progressEntry(description)],
			async: { state: "running", jobId: "job-1", type: "task" },
		},
	};
}

function finalSnapshot(output: string, background = true): TaskFrame {
	const result: SingleResult = {
		index: 0,
		id: "Anna",
		agent: "scout",
		agentSource: "bundled",
		task: "investigate the auth flow",
		exitCode: 0,
		output,
		stderr: "",
		truncated: false,
		durationMs: 1234,
		tokens: 10,
		requests: 1,
	};
	return {
		content: [{ type: "text", text: output }],
		details: {
			projectAgentsDir: null,
			results: [result],
			totalDurationMs: 1234,
			...(background ? { async: { state: "completed", jobId: "job-1", type: "task" } } : {}),
		},
	};
}

const callId = "task-1";
const args = { agent: "scout", name: "Anna", task: "investigate the auth flow" };

function taskEvents(ctx: InteractiveModeContext): TaskEvents {
	const controller = new EventController(ctx);
	return {
		start: async () => {
			await controller.handleEvent({ type: "tool_execution_start", toolCallId: callId, toolName: "task", args });
			const task = ctx.pendingTools.get(callId);
			if (!task) throw new Error("task start did not mount a card");
			return task;
		},
		update: result =>
			controller.handleEvent({
				type: "tool_execution_update",
				toolCallId: callId,
				toolName: "task",
				args,
				partialResult: result,
			}),
		end: result =>
			controller.handleEvent({
				type: "tool_execution_end",
				toolCallId: callId,
				toolName: "task",
				result,
				isError: false,
			}),
	};
}

interface TaskEvents {
	start(): Promise<PendingTool>;
	update(result: TaskFrame): Promise<void>;
	end(result: TaskFrame): Promise<void>;
}

async function withTaskTerminal(run: (fixture: TaskTerminal) => Promise<void>): Promise<void> {
	const settings = Settings.isolated();
	const term = createModeTerminal({ columns: 100, rows: 22, settings });
	const ctx = createInteractiveModeContext({ settings }, term.frame);
	const { shell } = ctx;
	try {
		await term.start();
		const paint = () => shell.host?.renderNow();
		await run({
			term,
			ctx,
			paint,
			pressure: () => {
				const block = shell.transcript.append(() =>
					jsx("text", {
						children: Array.from({ length: 28 }, (_, index) => `later transcript line ${index}`).join("\n"),
					}),
				);
				shell.transcript.settle(block);
				paint();
				return block;
			},
			...taskEvents(ctx),
		});
	} finally {
		await shell.stop();
		term.dispose();
	}
}

interface TaskTerminal extends TaskEvents {
	readonly term: ModeTerminal;
	readonly ctx: InteractiveModeContext;
	paint(): void;
	pressure(): TranscriptBlock;
}

describe("task tool card detached lifecycle", () => {
	it.each(["job frame", "call result"] as const)(
		"keeps the retired receipt unchanged on replay and places the %s in a new card",
		async final => {
			await withTaskTerminal(async ({ term, ctx, start, end, update, pressure, paint }) => {
				const task = await start();
				await end(asyncSnapshot("first running snapshot"));
				await update(asyncSnapshot("latest before retirement"));
				paint();
				expect(ctx.shell.transcript.retired(task.block)).toBe(false);
				expect(term.text()).toContain("latest before retirement");
				expect(term.text()).not.toContain("first running snapshot");

				pressure();
				expect(ctx.shell.transcript.retired(task.block)).toBe(true);
				const before = term.scrollback();
				expect(before.join("\n")).toContain("latest before retirement");
				await update(asyncSnapshot("late shape-changing progress"));
				ctx.toolOutputExpanded = true;
				ctx.shell.host?.replayHistory();
				paint();
				expect(term.scrollback()).toEqual(before);
				expect(term.text()).not.toContain("late shape-changing progress");

				const result = finalSnapshot("worker delivered the final report");
				await (final === "job frame" ? update(result) : end(result));
				ctx.shell.host?.replayHistory();
				paint();
				expect(term.scrollback().slice(0, before.length)).toEqual(before);
				expect(term.text().match(/worker delivered the final report/g)).toHaveLength(1);
				expect(ctx.pendingTools.has(callId)).toBe(false);
			});
		},
	);

	it("does not publish a parked card before its first running snapshot", async () => {
		await withTaskTerminal(async ({ term, ctx, pressure, paint }) => {
			const task = ctx.presentToolCall({ name: "task", args, id: callId, cwd: process.cwd(), tool: undefined });
			task.setExecutionStarted(callId);
			task.parkAsBackground();
			pressure();
			expect(ctx.shell.transcript.retired(task.block)).toBe(false);
			expect(term.scrollback().join("\n")).not.toContain("investigate the auth flow");
			task.updateResult(asyncSnapshot("first running progress"), true, callId);
			paint();
			expect(ctx.shell.transcript.retired(task.block)).toBe(true);
			expect(term.scrollback().join("\n")).toContain("first running progress");
		});
	});

	it("keeps a streaming argument preview mutable until a synchronous outcome is published", async () => {
		await withTaskTerminal(async ({ term, ctx, pressure, paint }) => {
			const task = ctx.presentToolCall({
				name: "task",
				args: { ...args, task: "initial partial argument" },
				id: callId,
				cwd: process.cwd(),
				tool: undefined,
			});
			const later = pressure();
			expect(ctx.shell.transcript.retired(task.block)).toBe(false);
			expect(term.scrollback().join("\n")).not.toContain("initial partial argument");
			ctx.shell.transcript.remove(later);
			task.updateArgs({ ...args, task: "complete argument" }, callId);
			task.setArgsComplete(callId);
			task.setExecutionStarted(callId);
			paint();
			expect(term.text()).toContain("complete argument");
			pressure();
			task.updateResult(finalSnapshot("canonical synchronous outcome", false), false, callId);
			paint();
			expect(term.scrollback().join("\n")).toContain("canonical synchronous outcome");
			expect(term.text()).not.toContain("initial partial argument");
		});
	});

	it("puts a final job frame in the same card while its receipt is still mutable", async () => {
		await withTaskTerminal(async ({ term, ctx, start, end, update, paint }) => {
			const task = await start();
			await end(asyncSnapshot("live progress"));
			paint();
			expect(term.text()).toContain("live progress");
			expect(ctx.shell.transcript.retired(task.block)).toBe(false);
			await update(finalSnapshot("finished while visible"));
			paint();
			expect(term.text()).toContain("finished while visible");
			expect(term.text()).not.toContain("live progress");
			expect(ctx.shell.transcript.blocks().filter(block => ctx.transcriptEntry(block)?.kind === "tool")).toEqual([
				task.block,
			]);
		});
	});

	it("updates a native peer's card in place after the task parks", async () => {
		const ctx = createInteractiveModeContext({ settings: Settings.isolated() });
		await using peer = await nativeShell(ctx.shell);
		const { start, end, update } = taskEvents(ctx);
		const task = await start();
		await end(asyncSnapshot("native first snapshot"));
		const visible = () => {
			ctx.shell.host?.renderNow();
			return peer.node("agent", "Anna");
		};
		const first = visible();
		expect(first.p.task).toBe("native first snapshot");
		await update(asyncSnapshot("native later snapshot"));
		expect(visible()).toMatchObject({ id: first.id, p: { task: "native later snapshot" } });
		await update(finalSnapshot("native final report"));
		expect(visible()).toMatchObject({ id: first.id, p: { status: "done" } });
		expect(JSON.stringify(peer.tree(first.id))).toContain("native final report");
		expect(ctx.shell.transcript.blocks().filter(block => ctx.transcriptEntry(block)?.kind === "tool")).toEqual([
			task.block,
		]);
	});
});
