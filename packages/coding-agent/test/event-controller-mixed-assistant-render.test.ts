import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolCall, ToolResultMessage, Usage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { initTheme } from "../src/ui/theme/service";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AssistantView, InteractiveModeContext, PendingTool } from "@oh-my-pi/pi-coding-agent/modes/types";
import { isSettled, type UiNode } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { cfgReadGroupAcrossStreams } from "../src/tools/settings";
import { ToolBlock, ToolCall as MountedToolCall } from "../src/ui/transcript/tool-block";
import { createModeTerminal, type ModeTerminal } from "./helpers/mode-terminal";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";
import { blockText, transcriptText } from "./helpers/transcript-text";

import { cfgTerminalShowImages } from "@oh-my-pi/pi-coding-agent/modes/settings";

const TOOL_CALL_A_ID = "toolu_mixed_text_order_a";
const TOOL_CALL_B_ID = "toolu_mixed_text_order_b";
const INTRO_MARKER = "INTRO TEXT BEFORE FIRST TOOL";
const TOOL_RESULT_A_MARKER = "TOOL RESULT FROM FIRST TOOL";
const MIDDLE_MARKER = "MIDDLE TEXT BETWEEN TOOL CALLS";
const TOOL_RESULT_B_MARKER = "TOOL RESULT FROM SECOND TOOL";
const FINAL_MARKER = "FINAL ANSWER AFTER SECOND TOOL";
const HIDDEN_BASH_COMMAND_MARKER = "HIDDEN BASH COMMAND MARKER";
const HIDDEN_BASH_FAILURE_MARKER = "HIDDEN BASH FAILURE MARKER";
const HIDDEN_READ_PATH_MARKER = "hidden-tool-activity.ts";

function zeroUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function assistantMessage(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "cursor",
		provider: "cursor",
		model: "cursor-model",
		stopReason: "stop",
		usage: zeroUsage(),
		timestamp: 1,
	};
}

function lineContaining(lines: string[], marker: string): number {
	const index = lines.findIndex(line => line.includes(marker));
	if (index === -1) {
		throw new Error(`Rendered transcript did not contain ${marker}:\n${lines.join("\n")}`);
	}
	return index;
}

function replay(helpers: UiHelpers, messages: readonly (AssistantMessage | ToolResultMessage)[]): void {
	helpers.renderSessionContext({ messages: [...messages], models: {}, injectedTtsrRules: [], mode: "none" });
}

function transcriptLines(ctx: InteractiveModeContext): string[] {
	return transcriptText(ctx.shell, 120).split("\n");
}

/** What the transcript's blocks show, in order. */
function entries(ctx: InteractiveModeContext) {
	return ctx.shell.transcript.blocks().map(block => ctx.transcriptEntry(block));
}

function readGroups(ctx: InteractiveModeContext): PendingTool[] {
	return entries(ctx).flatMap(entry => (entry?.kind === "tool" && entry.tool.group ? [entry.tool] : []));
}

function toolCards(ctx: InteractiveModeContext): PendingTool[] {
	return entries(ctx).flatMap(entry => (entry?.kind === "tool" && entry.tool.call ? [entry.tool] : []));
}

function assistantViews(ctx: InteractiveModeContext): AssistantView[] {
	return entries(ctx).flatMap(entry => (entry?.kind === "assistant" ? [entry.view] : []));
}

interface MixedFixtureOptions {
	readonly hideToolActivity?: boolean;
	readonly toolByName?: (name: string) => AgentTool | undefined;
	readonly hasBuiltInTool?: (name: string) => boolean;
	readonly streaming?: boolean;
	readonly terminal?: ModeTerminal;
	readonly previewReads?: boolean;
}

function createFixture(options: MixedFixtureOptions = {}) {
	let hasDisplayableThinkingContent = false;
	const ctx = createInteractiveModeContext(
		{
			session: {
				getToolByName: options.toolByName ?? (() => undefined),
				hasBuiltInTool: options.hasBuiltInTool ?? (() => true),
				isStreaming: options.streaming ?? false,
			},
			...(options.previewReads
				? { settings: Settings.isolated({ "display.smoothStreaming": false, "read.toolResultPreview": true }) }
				: {}),
			noteDisplayableThinkingContent: vi.fn((message: AssistantMessage) => {
				const hasThinking = message.content.some(
					content => content.type === "thinking" && content.thinking.trim() !== "",
				);
				if (!hasThinking || hasDisplayableThinkingContent) return false;
				hasDisplayableThinkingContent = true;
				return true;
			}),
			lastAssistantUsage: zeroUsage(),
		},
		options.terminal?.frame,
	);
	ctx.hideToolActivity = options.hideToolActivity ?? false;
	const controller = new EventController(ctx);
	ctx.eventController = controller;
	const helpers = new UiHelpers(ctx);
	ctx.addMessageToChat = helpers.addMessageToChat.bind(helpers);
	return { controller, ctx, helpers };
}

describe("EventController mixed assistant text/tool rendering", () => {
	beforeAll(async () => {
		initTheme();
	});

	beforeEach(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, overrides: { "display.smoothStreaming": false } });
	});

	afterEach(() => {
		vi.restoreAllMocks();
		resetSettingsForTest();
	});

	it("keeps finalized thinking distinct from the user-message background", () => {
		const { ctx } = createFixture();
		const view = ctx.presentAssistant(assistantMessage([{ type: "thinking", thinking: "REASONING BLOCK" }]));
		view.finalized.set(true);
		ctx.shell.transcript.settle(view.block);
		const env = staticEnvironment(loadThemeSync("dark"), { now: 0 });
		const rendered = paintNode(env, view.block.node, 120).rows.join("\n");
		expect(rendered).toContain("REASONING BLOCK");
		expect(rendered).not.toContain("\x1b[48;");
	});

	it("finalizes and removes an orphaned streaming component on the next message_start", async () => {
		// Regression: a stream that died between message_start and message_end
		// (transport drop, hook throw) left its component live in the transcript.
		// One unfinalized block at the retirement frontier blocks history commits
		// for everything after it, so the whole transcript tail stayed in the
		// mutable viewport in pressure mode (no separators, compacted blocks).
		const { controller, ctx } = createFixture();

		await controller.handleEvent({ type: "message_start", message: assistantMessage([]) } as Extract<
			AgentSessionEvent,
			{ type: "message_start" }
		>);
		await controller.handleEvent({
			type: "message_update",
			message: assistantMessage([{ type: "thinking", thinking: "**dead attempt**" }]),
		} as Extract<AgentSessionEvent, { type: "message_update" }>);
		const orphan = ctx.streaming!;
		expect(orphan.finalized.peek()).toBe(false);

		// Retry attempt streams a fresh message without the dead one ever ending.
		await controller.handleEvent({ type: "message_start", message: assistantMessage([]) } as Extract<
			AgentSessionEvent,
			{ type: "message_start" }
		>);

		expect(ctx.shell.transcript.blocks()).not.toContain(orphan.block);
		expect(orphan.finalized.peek()).toBe(true);
	});

	it.each([
		{ path: "live", crossStream: false },
		{ path: "rebuild", crossStream: false },
		{ path: "native", crossStream: false },
		{ path: "live", crossStream: true },
		{ path: "rebuild", crossStream: true },
		{ path: "native", crossStream: true },
	] as const)("honors cross-stream grouping $crossStream on the $path path", async ({ path, crossStream }) => {
		const { controller, ctx, helpers } = createFixture({ streaming: true });
		cfgReadGroupAcrossStreams.override(ctx.settings, crossStream);
		const calls = Array.from({ length: 5 }, (_, response) =>
			Array.from({ length: response === 0 ? 4 : 1 }, (_, index): ToolCall => ({
				type: "toolCall",
				id: `response-${response}-read-${index}`,
				name: "read",
				arguments: { path: `response-${response}-${index}.txt` },
			})),
		);
		const messages = calls.map((content, response): AssistantMessage => ({
			...assistantMessage(content),
			usage: { ...zeroUsage(), input: response + 1, output: 1, totalTokens: response + 2 },
			timestamp: new Date(2026, 9, 3, 1, response, 0).getTime(),
		}));
		const persisted: Array<AssistantMessage | ToolResultMessage> = [];
		const resultFor = (call: ToolCall): ToolResultMessage => ({
			role: "toolResult",
			toolCallId: call.id,
			toolName: "read",
			content: [{ type: "text", text: `RESULT_${call.id}` }],
			isError: false,
			timestamp: 2,
		});
		for (const [response, message] of messages.entries()) {
			persisted.push(message);
			if (path === "live") {
				await controller.handleEvent({ type: "message_start", message: assistantMessage([]) });
				await controller.handleEvent({
					type: "message_update",
					message,
					assistantMessageEvent: {
						type: "toolcall_end",
						contentIndex: message.content.length - 1,
						toolCall: calls[response]!.at(-1)!,
						partial: message,
					},
				});
				await controller.handleEvent({ type: "message_end", message });
			}
			for (const call of calls[response]!) {
				if (response === 0 && call === calls[0]!.at(-1)) continue;
				const result = resultFor(call);
				persisted.push(result);
				if (path === "live")
					await controller.handleEvent({
						type: "tool_execution_end",
						toolCallId: call.id,
						toolName: "read",
						result,
						isError: false,
					});
			}
		}
		const lateCall = calls[0]!.at(-1)!;
		const lateResult = resultFor(lateCall);
		persisted.push(lateResult);
		if (path === "live") {
			await controller.handleEvent({
				type: "tool_execution_end",
				toolCallId: lateCall.id,
				toolName: "read",
				result: lateResult,
				isError: false,
			});
		} else if (path === "rebuild") {
			replay(helpers, persisted);
		} else {
			const replica = ctx.createTranscriptReplica(
				persisted.map((message, index) => ({
					type: "message",
					id: `entry-${index}`,
					parentId: index ? `entry-${index - 1}` : null,
					timestamp: new Date(message.timestamp).toISOString(),
					message,
				})),
			);
			try {
				const paths = (node: UiNode): string[] => {
					const props = node.props();
					const own = [
						"target" in props ? props.target : undefined,
						"spans" in props ? props.spans : undefined,
					].flatMap(value =>
						[...(JSON.stringify(value) ?? "").matchAll(/response-\d+-\d+\.txt/g)].map(match => match[0]),
					);
					return [...own, ...node.children().flatMap(paths)];
				};
				const draws = replica
					.blocks()
					.map(block => block.native().flatMap(paths))
					.filter(group => group.length > 0);
				expect(draws.map(group => [...new Set(group)])).toEqual(
					(crossStream ? [calls.flat()] : calls).map(group => group.map(call => String(call.arguments.path))),
				);
			} finally {
				replica.dispose();
			}
			return;
		}
		const groups = readGroups(ctx);
		expect(groups.map(tool => tool.group?.entries().map(read => [read.id, read.status]))).toEqual(
			(crossStream ? [calls.flat()] : calls).map(group => group.map(call => [call.id, "success"])),
		);
		const rendered = transcriptText(ctx.shell);
		expect(rendered.match(crossStream ? /Read \(8\)/g : /Read \(4\)/g)).toHaveLength(1);
		expect(rendered).not.toContain(crossStream ? "Read (4)" : "Read (8)");
	});

	it("applies grouping changes to the next response without losing existing pending reads", async () => {
		const { controller, ctx } = createFixture({ streaming: true });
		const previous = cfgReadGroupAcrossStreams.get(ctx.settings);
		try {
			for (const [response, crossStream] of [true, false, true].entries()) {
				cfgReadGroupAcrossStreams.override(ctx.settings, crossStream);
				const calls: ToolCall[] = [0, 1].map(index => ({
					type: "toolCall",
					id: `switch-${response}-${index}`,
					name: "read",
					arguments: { path: `switch-${response}-${index}.txt` },
				}));
				const message = assistantMessage(calls);
				await controller.handleEvent({ type: "message_start", message: assistantMessage([]) });
				await controller.handleEvent({
					type: "message_update",
					message,
					assistantMessageEvent: { type: "toolcall_end", contentIndex: 1, toolCall: calls[1]!, partial: message },
				});
				await controller.handleEvent({ type: "message_end", message });
			}
			const groups = readGroups(ctx);
			expect(groups).toHaveLength(3);
			for (const [response, group] of groups.entries()) {
				expect(ctx.pendingTools.get(`switch-${response}-0`)).toBe(group);
				expect(ctx.pendingTools.get(`switch-${response}-1`)).toBe(group);
			}
			for (const [callId] of Array.from(ctx.pendingTools)) {
				await controller.handleEvent({
					type: "tool_execution_end",
					toolCallId: callId,
					toolName: "read",
					result: { content: [{ type: "text", text: `RESULT_${callId}` }] },
					isError: false,
				});
			}
			expect(ctx.pendingTools.size).toBe(0);
			expect(transcriptText(ctx.shell).match(/Read \(2\)/g)).toHaveLength(3);
		} finally {
			cfgReadGroupAcrossStreams.override(ctx.settings, previous);
		}
	});

	it.each([
		"plain",
		"after-fence",
		"thinking",
		"burst",
		"hard-wrap",
		"identifiers",
		"identifier-paragraphs",
		"newline",
		"setext",
		"tiny",
		"with-tool",
		"thinking-with-tool",
		"thinking-with-two-tools",
		"thinking-with-settled-tool",
	] as const)("keeps every completed visible row accessible during a %s text stream", async kind => {
		const identifiers = kind === "identifiers" || kind === "identifier-paragraphs";
		const terminal = createModeTerminal({
			columns: 80,
			rows: kind === "tiny" ? 2 : 14,
			...(kind === "tiny"
				? { settings: Settings.isolated({ "composer.shape": "borderless", "startup.quiet": true }) }
				: {}),
		});
		const { controller, ctx } = createFixture({ streaming: true, terminal });

		let body = kind === "after-fence" ? "Introduction.\n\n```text\nalpha\nbeta\n```\n\n" : "";
		const expected: string[] = [];
		let liveTool: MountedToolCall | undefined;
		const message = () =>
			assistantMessage(
				kind.startsWith("thinking") ? [{ type: "thinking", thinking: body }] : [{ type: "text", text: body }],
			);
		const markers = () =>
			Array.from(
				[...terminal.scrollback(), ...terminal.screen()]
					.map(row => row.trim())
					.join("")
					.matchAll(/ROW_?\d{3}/g),
				match => match[0],
			);
		try {
			await terminal.start();
			await controller.handleEvent({ type: "message_start", message: assistantMessage([]) });
			const steps = kind === "burst" ? 1 : identifiers ? 8 : 80;
			for (let step = 0; step < steps; step++) {
				const count = kind === "burst" ? 80 : 1;
				let delta = "";
				for (let item = 0; item < count; item++) {
					const marker = `ROW${identifiers ? "_" : ""}${String(expected.length).padStart(3, "0")}`;
					expected.push(marker);
					delta += identifiers
						? `${marker} ${"wrapped content ".repeat(90)}${kind === "identifier-paragraphs" ? "\n\n" : ""}`
						: kind === "hard-wrap"
							? marker + "A".repeat(94)
							: `${marker} ordinary streamed words.${kind === "burst" ? "\n\n" : kind === "newline" || kind === "tiny" ? "\n" : " "}`;
				}
				if (kind === "setext" && step === 50) delta += "\n---\n\nFollowing section.\n\n";
				body += delta;
				const partial = message();
				await controller.handleEvent({
					type: "message_update",
					message: partial,
					assistantMessageEvent: {
						type: kind.startsWith("thinking") ? "thinking_delta" : "text_delta",
						contentIndex: 0,
						delta,
						partial,
					},
				});
				if (kind.includes("tool") && step === 0) {
					if (kind === "thinking-with-two-tools") {
						const earlier = new MountedToolCall({
							name: "bash",
							id: "earlier",
							args: { command: "wait-for-result" },
						});
						ctx.present(() => ToolBlock({ call: earlier }), { live: true });
					}
					liveTool = new MountedToolCall({ name: "edit", id: "preview", args: { path: "mod.ts" } });
					liveTool.setRenderContext({ editMode: "replace" });
					liveTool.updateStreamPreview({
						generation: 1,
						streaming: true,
						files: [
							{
								path: "mod.ts",
								diff: Array.from(
									{ length: 50 },
									(_, index) => `+${index + 1}|const value${index} = ${index};`,
								).join("\n"),
								firstChangedLine: 1,
							},
						],
					});
					const edit = liveTool;
					ctx.present(() => ToolBlock({ call: edit }), { live: kind !== "thinking-with-settled-tool" });
				}
				ctx.shell.host?.renderNow();
				expect(markers()).toEqual(expected);
				if (identifiers && step === 0)
					expect(terminal.scrollback().some(row => row.includes(expected[0]!))).toBe(true);
				if (liveTool) expect(terminal.screen().join("\n")).toContain("const value49 = 49;");
				if (step === 40) {
					const beforeResize = terminal.memory.output.length;
					terminal.resize(65, 12);
					await terminal.waitFor(() =>
						terminal.memory.output.slice(beforeResize).some(bytes => bytes.includes("\x1b[3J")),
					);
					expect(markers()).toEqual(expected);
				}
			}
			await controller.handleEvent({ type: "message_end", message: message() });

			ctx.shell.host?.renderNow();
			expect(markers()).toEqual(expected);
		} finally {
			await terminal.frame.shell.stop();
			terminal.dispose();
		}
	});

	it("replays published highlighted fence rows exactly once when the live fence closes", async () => {
		const terminal = createModeTerminal({ rows: 14, columns: 60 });
		const { controller, ctx } = createFixture({ streaming: true, terminal });
		const marker = (n: number) => `fence_${String(n).padStart(3, "0")}`;
		const count = 36;
		let source = "";
		const message = () => assistantMessage([{ type: "text", text: source }]);
		const append = async (delta: string) => {
			source += delta;
			const partial = message();
			await controller.handleEvent({
				type: "message_update",
				message: partial,
				assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta, partial },
			});
			ctx.shell.host?.renderNow();
		};
		try {
			await terminal.start();
			await controller.handleEvent({ type: "message_start", message: assistantMessage([]) });
			await append(
				`\`\`\`\`ts\n${Array.from({ length: count }, (_, n) => `const ${marker(n)} = ${n};\n`).join("")}`,
			);
			await append("const STILL_EDITING");
			const history = terminal.scrollback().join("\n");
			expect(history).toContain(marker(0));
			expect(history).not.toContain("STILL_EDITING");
			expect(terminal.text()).toContain("STILL_EDITING");
			const beforeClose = terminal.memory.output.length;
			await append(" = 0;\n````\n\nSettled answer.");
			await controller.handleEvent({ type: "message_end", message: message() });
			ctx.shell.host?.renderNow();
			await terminal.waitFor(rows => rows.some(row => row.includes("Settled answer.")));
			const final = terminal.text();
			expect(Array.from(final.matchAll(/fence_\d{3}/g), match => match[0])).toEqual(
				Array.from({ length: count }, (_, n) => marker(n)),
			);
			expect(final).not.toContain("````ts");
			expect(terminal.memory.output.slice(beforeClose).some(bytes => bytes.includes("\x1b[3J"))).toBe(true);
		} finally {
			await terminal.frame.shell.stop();
			terminal.dispose();
		}
	});

	it("renders assistant text segments in order around two tool results from one mixed message", async () => {
		const { controller, ctx } = createFixture();
		const toolCallA: ToolCall = {
			type: "toolCall",
			id: TOOL_CALL_A_ID,
			name: "contract_probe_a",
			arguments: { value: "a" },
		};
		const toolCallB: ToolCall = {
			type: "toolCall",
			id: TOOL_CALL_B_ID,
			name: "contract_probe_b",
			arguments: { value: "b" },
		};
		const started = assistantMessage([]);
		const withFirstToolCall = assistantMessage([{ type: "text", text: INTRO_MARKER }, toolCallA]);
		const withSecondToolCall = assistantMessage([
			{ type: "text", text: INTRO_MARKER },
			toolCallA,
			{ type: "text", text: MIDDLE_MARKER },
			toolCallB,
		]);
		const completed = assistantMessage([
			{ type: "text", text: INTRO_MARKER },
			toolCallA,
			{ type: "text", text: MIDDLE_MARKER },
			toolCallB,
			{ type: "text", text: FINAL_MARKER },
		]);

		await controller.handleEvent({ type: "message_start", message: started } as Extract<
			AgentSessionEvent,
			{ type: "message_start" }
		>);
		await controller.handleEvent({
			type: "message_update",
			message: withFirstToolCall,
			assistantMessageEvent: {
				type: "toolcall_end",
				contentIndex: 1,
				toolCall: toolCallA,
				partial: withFirstToolCall,
			},
		} as Extract<AgentSessionEvent, { type: "message_update" }>);
		await controller.handleEvent({
			type: "message_update",
			message: withSecondToolCall,
			assistantMessageEvent: {
				type: "toolcall_end",
				contentIndex: 3,
				toolCall: toolCallB,
				partial: withSecondToolCall,
			},
		} as Extract<AgentSessionEvent, { type: "message_update" }>);
		const liveLines = transcriptLines(ctx);
		expect(lineContaining(liveLines, INTRO_MARKER)).toBeLessThan(lineContaining(liveLines, MIDDLE_MARKER));
		await controller.handleEvent({
			type: "tool_execution_start",
			toolCallId: TOOL_CALL_A_ID,
			toolName: "contract_probe_a",
			args: { value: "a" },
		} as Extract<AgentSessionEvent, { type: "tool_execution_start" }>);
		await controller.handleEvent({
			type: "tool_execution_end",
			toolCallId: TOOL_CALL_A_ID,
			toolName: "contract_probe_a",
			result: { content: [{ type: "text", text: TOOL_RESULT_A_MARKER }] },
			isError: false,
		} as Extract<AgentSessionEvent, { type: "tool_execution_end" }>);
		await controller.handleEvent({
			type: "tool_execution_start",
			toolCallId: TOOL_CALL_B_ID,
			toolName: "contract_probe_b",
			args: { value: "b" },
		} as Extract<AgentSessionEvent, { type: "tool_execution_start" }>);
		await controller.handleEvent({
			type: "tool_execution_end",
			toolCallId: TOOL_CALL_B_ID,
			toolName: "contract_probe_b",
			result: { content: [{ type: "text", text: TOOL_RESULT_B_MARKER }] },
			isError: false,
		} as Extract<AgentSessionEvent, { type: "tool_execution_end" }>);

		await controller.handleEvent({ type: "message_end", message: completed } as Extract<
			AgentSessionEvent,
			{ type: "message_end" }
		>);

		const lines = transcriptLines(ctx);
		const introLine = lineContaining(lines, INTRO_MARKER);
		const toolResultALine = lineContaining(lines, TOOL_RESULT_A_MARKER);
		const middleLine = lineContaining(lines, MIDDLE_MARKER);
		const toolResultBLine = lineContaining(lines, TOOL_RESULT_B_MARKER);
		const finalLine = lineContaining(lines, FINAL_MARKER);

		expect(introLine).toBeLessThan(toolResultALine);
		expect(toolResultALine).toBeLessThan(middleLine);
		expect(lines.filter(line => line.includes(MIDDLE_MARKER))).toHaveLength(1);
		expect(middleLine).toBeLessThan(toolResultBLine);
		expect(toolResultBLine).toBeLessThan(finalLine);
	});
	it.each(["aborted", "error"] as const)(
		"preserves a delivered Eval result after a %s streaming cutoff",
		async stopReason => {
			const terminal = createModeTerminal({ columns: 100, rows: 30 });
			const { controller, ctx } = createFixture({ streaming: true, terminal });

			const call: ToolCall = {
				type: "toolCall",
				id: "cutoff-eval",
				name: "eval",
				arguments: {
					language: "js",
					title: "CUTOFF_EVAL",
					code: Array.from({ length: 80 }, (_, row) => "// CODE_ROW_" + row).join("\n"),
				},
			};
			try {
				await terminal.start();
				await controller.handleEvent({ type: "message_start", message: assistantMessage([]) });
				const partial = assistantMessage([call]);
				await controller.handleEvent({
					type: "message_update",
					message: partial,
					assistantMessageEvent: { type: "toolcall_end", contentIndex: 0, toolCall: call, partial },
				});
				await controller.handleEvent({
					type: "tool_execution_start",
					toolCallId: call.id,
					toolName: call.name,
					args: call.arguments,
				});
				await controller.handleEvent({
					type: "tool_execution_update",
					toolCallId: call.id,
					toolName: call.name,
					args: call.arguments,
					partialResult: { content: [{ type: "text", text: "EVAL_BEFORE_CUTOFF" }] },
				});

				ctx.shell.host?.renderNow();
				const failed = { ...partial, stopReason, errorMessage: "TRANSPORT_CUTOFF" };
				await controller.handleEvent({ type: "message_end", message: failed });
				await controller.handleEvent({
					type: "tool_execution_end",
					toolCallId: call.id,
					toolName: call.name,
					result: { content: [{ type: "text", text: "EVAL_DELIVERED_FINAL_RESULT" }] },
					isError: true,
				});

				ctx.shell.host?.renderNow();
				const tape = [...terminal.scrollback(), ...terminal.screen()].map(row => Bun.stripANSI(row)).join("\n");
				expect(tape.match(/EVAL_DELIVERED_FINAL_RESULT/g)).toHaveLength(1);
				expect(ctx.pendingTools.has(call.id)).toBeFalse();
			} finally {
				await terminal.frame.shell.stop();
				terminal.dispose();
			}
		},
	);

	it("places late grouped read images in a new block without mutating the published assistant", async () => {
		const terminal = createModeTerminal({ columns: 120, rows: 14 });
		const { controller, ctx } = createFixture({ terminal });
		try {
			await terminal.start();
			const calls: ToolCall[] = [0, 1, 2].map(index => ({
				type: "toolCall",
				id: `late-image-${index}`,
				name: "read",
				arguments: { path: `image-${index}.png` },
			}));
			await controller.handleEvent({ type: "message_start", message: assistantMessage([]) });
			const message = assistantMessage([{ type: "text", text: "ORIGINAL ASSISTANT BEFORE LATE IMAGES" }, ...calls]);
			await controller.handleEvent({
				type: "message_update",
				message,
				assistantMessageEvent: { type: "toolcall_end", contentIndex: 3, toolCall: calls[2]!, partial: message },
			});
			await controller.handleEvent({ type: "message_end", message });
			const owner = assistantViews(ctx)[0]!;
			for (let row = 0; row < 20; row++) ctx.present(() => `PRESSURE_${row}`);
			ctx.shell.host?.renderNow();
			expect(terminal.scrollback().join("\n")).toContain("ORIGINAL ASSISTANT BEFORE LATE IMAGES");
			const published = blockText(owner.block);
			for (const call of calls) {
				await controller.handleEvent({
					type: "tool_execution_end",
					toolCallId: call.id,
					toolName: "read",
					isError: false,
					result: {
						content: [
							{
								type: "image",
								mimeType: "image/png",
								data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
							},
						],
					},
				});
			}
			ctx.shell.host?.renderNow();
			expect(blockText(owner.block)).toEqual(published);
			const continuations = assistantViews(ctx).filter(view => view !== owner);
			expect(continuations).toHaveLength(1);
			expect(blockText(continuations[0]!.block).match(/\[Image:/g)).toHaveLength(3);
			expect(terminal.text().match(/ORIGINAL ASSISTANT BEFORE LATE IMAGES/g)).toHaveLength(1);
		} finally {
			await ctx.shell.stop();
			terminal.dispose();
		}
	});

	it.each(["write", "edit", "edit-multi"] as const)(
		"keeps four closed %s previews out of history until each result finishes its card",
		async kind => {
			const toolName = kind === "write" ? "write" : "edit";
			const terminal = createModeTerminal({ columns: 120, rows: 14 });
			const editTool: AgentTool & { mode: "hashline" } = {
				name: "edit",
				label: "Edit",
				description: "Edit fixture",
				mode: "hashline",
				parameters: type({ input: "string" }),
				execute: async () => ({ content: [] }),
			};
			const { controller, ctx } = createFixture({
				streaming: true,
				terminal,
				toolByName: name => (name === "edit" ? editTool : undefined),
			});
			ctx.toolOutputExpanded = true;
			const content: AssistantMessage["content"] = [{ type: "text", text: INTRO_MARKER }];

			try {
				await terminal.start();
				await controller.handleEvent({ type: "message_start", message: assistantMessage([]) });
				for (let index = 0; index < 4; index++) {
					const rows = Array.from(
						{ length: 40 },
						(_, row) => `CLOSED_PREVIEW_${index}_${String(row).padStart(2, "0")}`,
					);
					const file = `preview-${index}.txt`;
					const previewFiles =
						kind === "edit-multi"
							? [
									{ path: `preview-${index}-a.txt`, rows: rows.slice(0, 20) },
									{ path: `preview-${index}-b.txt`, rows: rows.slice(20) },
								]
							: [{ path: file, rows }];
					const call: ToolCall = {
						type: "toolCall",
						id: `closed-${toolName}-${index}`,
						name: toolName,
						arguments:
							toolName === "write"
								? { path: file, content: rows.join("\n") }
								: {
										input: previewFiles
											.map(
												preview =>
													`[${preview.path}#ABCD]\nPUT 1.=1:\n${preview.rows.map(row => `+${row}`).join("\n")}`,
											)
											.join("\n"),
									},
					};
					content.push(call);
					const partial = assistantMessage([...content]);
					await controller.handleEvent({
						type: "message_update",
						message: partial,
						assistantMessageEvent: {
							type: "toolcall_end",
							contentIndex: content.length - 1,
							toolCall: call,
							partial,
						},
					});
					if (toolName === "edit") {
						const update = {
							files: previewFiles.map(preview => ({
								path: preview.path,
								diff: preview.rows.map((row, line) => `+${line + 1} ${row}`).join("\n"),
								firstChangedLine: 1,
							})),
						};
						await controller.handleEvent({
							type: "tool_stream_update",
							toolCallId: call.id,
							toolName,
							update: { ...update, streaming: true },
						});
						ctx.shell.host?.renderNow();
						// Closing JSON alone must not archive a diff that is still being prepared.
						expect(isSettled(ctx.pendingTools.get(call.id)!.block.node)).toBeFalse();
						expect([...terminal.scrollback(), ...terminal.screen()].join("\n")).not.toContain(rows[0]!);
						await controller.handleEvent({
							type: "tool_stream_update",
							toolCallId: call.id,
							toolName,
							update: { files: index % 2 === 0 ? update.files : [], streaming: false },
						});
					}

					ctx.shell.host?.renderNow();
					// An unfinished card never reaches history: rows pushed above the viewport are
					// clipped while it waits, not committed in their pending state.
					const history = terminal.scrollback().join("\n");
					expect(history).not.toMatch(/CLOSED_PREVIEW_\d_\d{2}/);
					expect(ctx.pendingTools.has(call.id)).toBeTrue();
				}
				await controller.handleEvent({
					type: "message_end",
					message: { ...assistantMessage([...content]), stopReason: "toolUse" },
				});
				for (const [index, call] of content
					.filter((block): block is ToolCall => block.type === "toolCall")
					.entries()) {
					const immutable = terminal.scrollback();
					await controller.handleEvent({
						type: "tool_execution_start",
						toolCallId: call.id,
						toolName,
						args: call.arguments,
					});
					const marker = `EXECUTION_OUTCOME_${index}`;
					const isError = index % 2 === 0;
					await controller.handleEvent({
						type: "tool_execution_end",
						toolCallId: call.id,
						toolName,
						isError,
						result: {
							content: [{ type: "text", text: marker }],
							...(toolName === "edit" && !isError
								? {
										details:
											kind === "edit-multi"
												? {
														diff: "",
														perFileResults: ["a", "b"].map(part => ({
															path: `preview-${index}-${part}.txt`,
															diff: `+1 ${marker}_${part}`,
															firstChangedLine: 1,
														})),
													}
												: { diff: `+1 ${marker}`, firstChangedLine: 1 },
									}
								: {}),
						},
					});
					ctx.shell.host?.renderNow();
					const after = [...terminal.scrollback(), ...terminal.screen()];
					expect(after.slice(0, immutable.length)).toEqual(immutable);
					if (isError || toolName === "edit") expect(after.join("\n")).toContain(marker);
					if (kind === "edit-multi" && !isError) {
						for (const part of ["a", "b"]) {
							expect(after.join("\n").match(new RegExp(`${marker}_${part}`, "g"))).toHaveLength(1);
						}
					}
					expect(ctx.pendingTools.has(call.id)).toBeFalse();
					// The finished card is the only copy: none of its preview rows repeat.
					const tape = after.join("\n");
					for (const row of new Set(tape.match(new RegExp(`CLOSED_PREVIEW_${index}_\\d{2}`, "g")) ?? [])) {
						expect({ row, count: tape.split(row).length - 1 }).toEqual({ row, count: 1 });
					}
				}
			} finally {
				await terminal.frame.shell.stop();
				terminal.dispose();
			}
		},
	);

	it("finishes an on-screen write preview in place when a later call follows it in the same message", async () => {
		const terminal = createModeTerminal({ columns: 120, rows: 40 });
		const { controller, ctx } = createFixture({ streaming: true, terminal });

		const rows = Array.from({ length: 20 }, (_, row) => `SINGLE_CARD_${row}`);
		const tail = rows.slice(-12);
		const painted = () => terminal.screen().flatMap(line => line.match(/SINGLE_CARD_\d+/g) ?? []);
		const write: ToolCall = {
			type: "toolCall",
			id: "single-write",
			name: "write",
			arguments: { path: "single.txt", content: rows.join("\n") },
		};
		const bash: ToolCall = { type: "toolCall", id: "later-bash", name: "bash", arguments: { command: "true" } };
		try {
			await terminal.start();
			await controller.handleEvent({ type: "message_start", message: assistantMessage([]) });
			const content: AssistantMessage["content"] = [];
			for (const call of [write, bash]) {
				content.push(call);
				const partial = assistantMessage([...content]);
				await controller.handleEvent({
					type: "message_update",
					message: partial,
					assistantMessageEvent: {
						type: "toolcall_end",
						contentIndex: content.length - 1,
						toolCall: call,
						partial,
					},
				});

				ctx.shell.host?.renderNow();
			}
			const preview = ctx.pendingTools.get(write.id);
			if (!preview?.call) throw new Error("Expected write preview card");
			expect(painted()).toEqual(tail);
			expect(terminal.screen().join("\n")).toContain("8 earlier lines, showing 12 of 20");
			const mark = terminal.memory.output.length;
			await controller.handleEvent({
				type: "message_end",
				message: { ...assistantMessage([...content]), stopReason: "toolUse" },
			});
			await controller.handleEvent({
				type: "tool_execution_start",
				toolCallId: write.id,
				toolName: "write",
				args: write.arguments,
			});
			await controller.handleEvent({
				type: "tool_execution_end",
				toolCallId: write.id,
				toolName: "write",
				isError: false,
				result: { content: [{ type: "text", text: "WRITE_DONE" }] },
			});

			ctx.shell.host?.renderNow();

			// The result lands on the preview card itself: no second card repeats its body.
			const writeCards = toolCards(ctx).filter(card => blockText(card.block).includes(tail[0]!));
			expect(writeCards).toEqual([preview]);
			const seen = [...terminal.text().matchAll(/SINGLE_CARD_\d+/g)].map(match => match[0]);
			expect(seen).toEqual(tail);
			expect(terminal.screen().join("\n")).toContain("8 earlier lines, showing 12 of 20");
			expect(terminal.memory.output.slice(mark).join("")).not.toContain("\x1b[3J");
		} finally {
			await terminal.frame.shell.stop();
			terminal.dispose();
		}
	});

	it("commits writes that overflow the screen only as finished cards, once each", async () => {
		const terminal = createModeTerminal({ columns: 100, rows: 22 });
		const { controller, ctx } = createFixture({ streaming: true, terminal });

		const writes = Array.from({ length: 8 }, (_, row) => row + 1);
		const calls: ToolCall[] = writes.map(n => ({
			type: "toolCall",
			id: `w${n}`,
			name: "write",
			arguments: {
				path: `f${n}.txt`,
				content: Array.from({ length: 10 }, (_, r) => `W${n}_ROW_${r + 1}`).join("\n"),
			},
		}));
		try {
			await terminal.start();
			await controller.handleEvent({ type: "message_start", message: assistantMessage([]) });
			const content: AssistantMessage["content"] = [];
			for (const call of calls) {
				content.push(call);
				const partial = assistantMessage([...content]);
				await controller.handleEvent({
					type: "message_update",
					message: partial,
					assistantMessageEvent: {
						type: "toolcall_end",
						contentIndex: content.length - 1,
						toolCall: call,
						partial,
					},
				});

				ctx.shell.host?.renderNow();
			}
			await controller.handleEvent({
				type: "message_end",
				message: { ...assistantMessage([...content]), stopReason: "toolUse" },
			});
			for (const call of calls) {
				await controller.handleEvent({
					type: "tool_execution_start",
					toolCallId: call.id,
					toolName: "write",
					args: call.arguments,
				});
				await controller.handleEvent({
					type: "tool_execution_end",
					toolCallId: call.id,
					toolName: "write",
					isError: false,
					result: { content: [{ type: "text", text: "ok" }] },
				});

				ctx.shell.host?.renderNow();
			}
			const tape = [...terminal.scrollback(), ...terminal.screen()].map(row => Bun.stripANSI(row).trimEnd());
			for (const n of writes) {
				// One card per write, drawn finished: its header carries the done glyph and its
				// bottom border the line count; no pending copy was committed before the result.
				expect(tape.filter(row => row.includes(`W${n}_ROW_10`))).toHaveLength(1);
				const headers = tape.filter(row => row.includes(`Write:`) && row.includes(`f${n}.txt`));
				expect(headers).toHaveLength(1);
				expect(headers[0]).toContain("✎");
			}
			expect(tape.filter(row => row.startsWith("╰") && row.includes("10 lines"))).toHaveLength(writes.length);
		} finally {
			await terminal.frame.shell.stop();
			terminal.dispose();
		}
	});

	it.each(["read", "write", "edit"] as const)(
		"publishes each of four sequential %s results before the assistant message ends",
		async toolName => {
			const terminal = createModeTerminal({ columns: 120, rows: 14 });
			const { controller, ctx } = createFixture({ streaming: true, terminal, previewReads: true });
			ctx.toolOutputExpanded = true;
			const content: AssistantMessage["content"] = [{ type: "text", text: INTRO_MARKER }];
			const expected: string[] = [];

			try {
				await terminal.start();
				await controller.handleEvent({ type: "message_start", message: assistantMessage([]) });
				for (let index = 0; index < 4; index++) {
					const rows = Array.from(
						{ length: 40 },
						(_, row) => `SEQUENTIAL_DONE_${index}_${String(row).padStart(2, "0")}`,
					);
					const call: ToolCall = {
						type: "toolCall",
						id: `sequential-${toolName}-${index}`,
						name: toolName,
						arguments: { path: `sequential-${index}.txt`, content: rows.join("\n"), input: "PATCH" },
					};
					content.push(call);
					const partial = assistantMessage([...content]);
					await controller.handleEvent({
						type: "message_update",
						message: partial,
						assistantMessageEvent: {
							type: "toolcall_end",
							contentIndex: content.length - 1,
							toolCall: call,
							partial,
						},
					});
					await controller.handleEvent({
						type: "tool_execution_start",
						toolCallId: call.id,
						toolName,
						args: call.arguments,
					});
					ctx.shell.host?.renderNow();
					expect(isSettled(ctx.pendingTools.get(call.id)!.block.node)).toBeFalse();
					await controller.handleEvent({
						type: "tool_execution_end",
						toolCallId: call.id,
						toolName,
						result: {
							content: [{ type: "text", text: rows.join("\n") }],
							...(toolName === "edit"
								? {
										details: {
											diff: rows.map((row, line) => `+${line + 1} ${row}`).join("\n"),
											firstChangedLine: 1,
										},
									}
								: {}),
						},
						isError: false,
					});
					content.push({ type: "text", text: `Still streaming after call ${index}` });
					const continuing = assistantMessage([...content]);
					await controller.handleEvent({
						type: "message_update",
						message: continuing,
						assistantMessageEvent: {
							type: "text_delta",
							contentIndex: content.length - 1,
							delta: `Still streaming after call ${index}`,
							partial: continuing,
						},
					});

					ctx.shell.host?.renderNow();
					expected.push(...rows);
					const tape = [...terminal.scrollback(), ...terminal.screen()];
					expect(Array.from(tape.join("\n").matchAll(/SEQUENTIAL_DONE_\d_\d{2}/g), match => match[0])).toEqual(
						expected,
					);
					expect(ctx.pendingTools.has(call.id)).toBeFalse();
					expect(terminal.screen().join("\n")).toContain(`Still streaming after call ${index}`);
				}
				await controller.handleEvent({ type: "message_end", message: assistantMessage(content) });

				ctx.shell.host?.renderNow();
				expect(
					Array.from(
						[...terminal.scrollback(), ...terminal.screen()].join("\n").matchAll(/SEQUENTIAL_DONE_\d_\d{2}/g),
						match => match[0],
					),
				).toEqual(expected);
			} finally {
				await terminal.frame.shell.stop();
				terminal.dispose();
			}
		},
	);

	it("commits finished calls from a mixed batch before the assistant stream and later calls finish", async () => {
		const terminal = createModeTerminal({ columns: 120, rows: 14 });
		const { controller, ctx, helpers } = createFixture({ streaming: true, terminal, previewReads: true });
		ctx.toolOutputExpanded = true;
		const calls: ToolCall[] = [
			{ type: "toolCall", id: "mixed-bash", name: "bash", arguments: { command: "printf mixed" } },
			...[0, 1, 2].map(index => ({
				type: "toolCall" as const,
				id: `mixed-read-${index}`,
				name: "read",
				arguments: { path: `mixed-${index}.txt` },
			})),
			...[0, 1].map(index => ({
				type: "toolCall" as const,
				id: `mixed-eval-${index}`,
				name: "eval",
				arguments: { language: "js", code: "display(1)" },
			})),
		];

		try {
			await terminal.start();
			await controller.handleEvent({ type: "message_start", message: assistantMessage([]) });
			const partial = assistantMessage([{ type: "text", text: INTRO_MARKER }, ...calls]);
			await controller.handleEvent({
				type: "message_update",
				message: partial,
				assistantMessageEvent: {
					type: "toolcall_end",
					contentIndex: calls.length,
					toolCall: calls.at(-1)!,
					partial,
				},
			});
			for (const call of calls)
				await controller.handleEvent({
					type: "tool_execution_start",
					toolCallId: call.id,
					toolName: call.name,
					args: call.arguments,
				});
			const finished: ToolResultMessage[] = [];
			for (const [index, call] of calls.slice(0, 2).entries()) {
				const text = Array.from(
					{ length: 40 },
					(_, row) => `MIXED_DONE_${index}_${String(row).padStart(2, "0")}`,
				).join("\n");
				finished.push({
					role: "toolResult",
					toolCallId: call.id,
					toolName: call.name,
					content: [{ type: "text", text }],
					isError: false,
					timestamp: index + 2,
				});
				await controller.handleEvent({
					type: "tool_execution_end",
					toolCallId: call.id,
					toolName: call.name,
					result: { content: [{ type: "text", text }] },
					isError: false,
				});
			}

			ctx.shell.host?.renderNow();
			const tapeRows = [...terminal.scrollback(), ...terminal.screen()];
			const history = tapeRows.join("\n");
			const outputs = Array.from(history.matchAll(/MIXED_DONE_[01]_\d{2}/g), match => match[0]);
			expect(outputs).toEqual(
				[0, 1].flatMap(index =>
					Array.from({ length: 40 }, (_, row) => `MIXED_DONE_${index}_${String(row).padStart(2, "0")}`),
				),
			);
			expect([...ctx.pendingTools.keys()]).toEqual(calls.slice(2).map(call => call.id));
			for (const pending of new Set(ctx.pendingTools.values())) expect(isSettled(pending.block.node)).toBeFalse();
			const tail = assistantMessage([...partial.content, { type: "text", text: "ASSISTANT STILL STREAMING" }]);
			await controller.handleEvent({
				type: "message_update",
				message: tail,
				assistantMessageEvent: {
					type: "text_delta",
					contentIndex: tail.content.length - 1,
					delta: "ASSISTANT STILL STREAMING",
					partial: tail,
				},
			});

			ctx.shell.host?.renderNow();
			expect(
				Array.from(
					[...terminal.scrollback(), ...terminal.screen()].join("\n").matchAll(/MIXED_DONE_[01]_\d{2}/g),
					match => match[0],
				),
			).toEqual(outputs);
			ctx.shell.transcript.stage();
			replay(helpers, [partial, ...finished]);
			ctx.shell.transcript.commit();
			ctx.shell.host?.renderNow();
			await terminal.waitFor(() => terminal.scrollback().some(row => row.includes("MIXED_DONE_1_39")));
			expect(
				Array.from(
					[...terminal.scrollback(), ...terminal.screen()].join("\n").matchAll(/MIXED_DONE_[01]_\d{2}/g),
					match => match[0],
				),
			).toEqual(outputs);
			for (const pending of new Set(ctx.pendingTools.values())) expect(isSettled(pending.block.node)).toBeFalse();
			for (const [index, call] of calls.slice(2).entries()) {
				const text = Array.from(
					{ length: 40 },
					(_, row) => `MIXED_DONE_${index + 2}_${String(row).padStart(2, "0")}`,
				).join("\n");
				await controller.handleEvent({
					type: "tool_execution_end",
					toolCallId: call.id,
					toolName: call.name,
					result: { content: [{ type: "text", text }] },
					isError: false,
				});
			}

			ctx.shell.host?.renderNow();
			expect(
				Array.from(
					[...terminal.scrollback(), ...terminal.screen()].join("\n").matchAll(/MIXED_DONE_[0-5]_\d{2}/g),
					match => match[0],
				),
			).toEqual(
				calls.flatMap((_, index) =>
					Array.from({ length: 40 }, (_, row) => `MIXED_DONE_${index}_${String(row).padStart(2, "0")}`),
				),
			);
		} finally {
			await terminal.frame.shell.stop();
			terminal.dispose();
		}
	});

	it.each([12, 20, 30])("keeps the failed edit exactly once across a new streamed message at %s rows", async rows => {
		const terminal = createModeTerminal({ columns: 100, rows: rows });
		const { controller, ctx } = createFixture({ streaming: true, terminal });
		for (let row = 0; row < 40; row++) ctx.present(() => `PRE_EDIT_${row}`);

		try {
			await terminal.start();
			const call: ToolCall = { type: "toolCall", id: "failed-edit", name: "edit", arguments: { input: "PATCH" } };
			const errorLines = Array.from(
				{ length: 18 },
				(_, row) =>
					`FAILED_EDIT_ROW_${String(row).padStart(2, "0")}: Verify the source anchor before applying this patch; the requested range was not displayed.`,
			);
			const message = assistantMessage([{ type: "text", text: "Editing" }, call]);
			await controller.handleEvent({ type: "message_start", message: assistantMessage([]) });
			await controller.handleEvent({
				type: "message_update",
				message,
				assistantMessageEvent: { type: "toolcall_end", contentIndex: 1, toolCall: call, partial: message },
			});
			await controller.handleEvent({
				type: "tool_execution_start",
				toolCallId: call.id,
				toolName: call.name,
				args: call.arguments,
			});
			const pending = ctx.pendingTools.get(call.id);
			if (!pending?.call) throw new Error("Expected edit card");
			pending.updateStreamPreview({
				files: [
					{
						path: "sample.ts",
						diff: Array.from({ length: 40 }, (_, row) => "+" + (row + 1) + "| const value = 1;").join("\n"),
					},
				],
				streaming: false,
			});

			ctx.shell.host?.renderNow();
			await controller.handleEvent({
				type: "tool_execution_end",
				toolCallId: call.id,
				toolName: call.name,
				result: { content: [{ type: "text", text: errorLines.join("\n") }] },
				isError: true,
			});
			await controller.handleEvent({ type: "message_end", message });

			ctx.shell.host?.renderNow();
			await controller.handleEvent({ type: "message_start", message: assistantMessage([]) });
			const lines = Array.from({ length: 50 }, (_, row) => "AFTER_FAILED_EDIT_" + String(row).padStart(2, "0"));
			for (let count = 1; count <= lines.length; count++) {
				const text = lines.slice(0, count).join("\n\n");
				const continuation = assistantMessage([{ type: "text", text }]);
				await controller.handleEvent({
					type: "message_update",
					message: continuation,
					assistantMessageEvent: {
						type: "text_delta",
						contentIndex: 0,
						delta: lines[count - 1]!,
						partial: continuation,
					},
				});

				ctx.shell.host?.renderNow();
				const current = [...terminal.scrollback(), ...terminal.screen()].map(row => Bun.stripANSI(row)).join("\n");
				expect(Array.from(current.matchAll(/PRE_EDIT_\d+/g), match => match[0])).toEqual(
					Array.from({ length: 40 }, (_, row) => "PRE_EDIT_" + row),
				);
				expect(Array.from(current.matchAll(/FAILED_EDIT_ROW_\d{2}/g), match => match[0])).toEqual(
					errorLines.map((_, row) => `FAILED_EDIT_ROW_${String(row).padStart(2, "0")}`),
				);
				expect(Array.from(current.matchAll(/AFTER_FAILED_EDIT_\d{2}/g), match => match[0])).toEqual(
					lines.slice(0, count),
				);
			}
			const tape = [...terminal.scrollback(), ...terminal.screen()].map(row => Bun.stripANSI(row)).join("\n");
			expect(Array.from(tape.matchAll(/PRE_EDIT_\d+/g), match => match[0])).toEqual(
				Array.from({ length: 40 }, (_, row) => "PRE_EDIT_" + row),
			);
			expect(Array.from(tape.matchAll(/FAILED_EDIT_ROW_\d{2}/g), match => match[0])).toEqual(
				errorLines.map((_, row) => `FAILED_EDIT_ROW_${String(row).padStart(2, "0")}`),
			);
			expect(Array.from(tape.matchAll(/AFTER_FAILED_EDIT_\d{2}/g), match => match[0])).toEqual(
				Array.from({ length: 50 }, (_, row) => "AFTER_FAILED_EDIT_" + String(row).padStart(2, "0")),
			);
		} finally {
			await terminal.frame.shell.stop();
			terminal.dispose();
		}
	});

	it("commits arbitrary extension results while later calls and assistant text still stream", async () => {
		const terminal = createModeTerminal({ columns: 100, rows: 12 });
		const customTool: AgentTool = {
			name: "extension_contract_tool",
			label: "Custom",
			description: "History contract test",
			parameters: type({}),
			execute: async () => ({ content: [] }),
			renderResult: result => ({
				render: () => result.content.flatMap(block => (block.type === "text" ? block.text.split("\n") : [])),
			}),
		};
		const { controller, ctx } = createFixture({
			streaming: true,
			terminal,
			toolByName: name => (name === customTool.name ? customTool : undefined),
			hasBuiltInTool: name => name !== customTool.name,
		});
		const calls: ToolCall[] = ["earlier", "later", "active"].map(id => ({
			type: "toolCall",
			id,
			name: customTool.name,
			arguments: {},
		}));
		const markers = (text: string) =>
			Array.from(text.matchAll(/EXTENSION_(earlier|later)_\d{2}/g), match => match[0]);
		const expected = calls
			.slice(0, 2)
			.flatMap(call =>
				Array.from({ length: 40 }, (_, row) => "EXTENSION_" + call.id + "_" + String(row).padStart(2, "0")),
			);

		try {
			await terminal.start();
			await controller.handleEvent({ type: "message_start", message: assistantMessage([]) });
			const partial = assistantMessage([{ type: "text", text: INTRO_MARKER }, ...calls]);
			await controller.handleEvent({
				type: "message_update",
				message: partial,
				assistantMessageEvent: { type: "toolcall_end", contentIndex: 3, toolCall: calls[2]!, partial },
			});
			for (const call of calls)
				await controller.handleEvent({
					type: "tool_execution_start",
					toolCallId: call.id,
					toolName: call.name,
					args: call.arguments,
				});
			await controller.handleEvent({
				type: "tool_execution_update",
				toolCallId: calls[2]!.id,
				toolName: calls[2]!.name,
				args: calls[2]!.arguments,
				partialResult: {
					content: [
						{ type: "text", text: Array.from({ length: 24 }, (_, row) => `EXTENSION_ACTIVE_${row}`).join("\n") },
					],
				},
			});
			for (const index of [1, 0]) {
				const call = calls[index]!;
				await controller.handleEvent({
					type: "tool_execution_end",
					toolCallId: call.id,
					toolName: call.name,
					result: { content: [{ type: "text", text: expected.slice(index * 40, (index + 1) * 40).join("\n") }] },
					isError: false,
				});

				ctx.shell.host?.renderNow();
				const history = markers(terminal.scrollback().join("\n"));
				if (index === 1) expect(history).toEqual([]);
				else {
					expect(history.slice(0, 40)).toEqual(expected.slice(0, 40));
					expect(markers(terminal.text())).toEqual(expected);
				}
			}
			const prose = Array.from({ length: 20 }, (_, row) => `Still streaming extension prose ${row}`).join("\n\n");
			const continuing = assistantMessage([...partial.content, { type: "text", text: prose }]);
			await controller.handleEvent({
				type: "message_update",
				message: continuing,
				assistantMessageEvent: { type: "text_delta", contentIndex: 4, delta: prose, partial: continuing },
			});
			ctx.shell.host?.renderNow();
			expect(markers(terminal.scrollback().join("\n"))).toEqual(expected);
			expect(markers(terminal.text())).toEqual(expected);
			expect(ctx.pendingTools.has("active")).toBeTrue();
			expect(isSettled(ctx.pendingTools.get("active")!.block.node)).toBeFalse();
		} finally {
			await terminal.frame.shell.stop();
			terminal.dispose();
		}
	});

	it("publishes completed tools in call order after a streamed id changes without leaving an active duplicate segment", async () => {
		const terminal = createModeTerminal({ columns: 120, rows: 12 });
		const { controller, ctx } = createFixture({ streaming: true, terminal });

		try {
			await terminal.start();
			const first: ToolCall = {
				type: "toolCall",
				id: "temporary-a",
				name: "contract_probe_a",
				arguments: { value: "a" },
			};
			const second: ToolCall = {
				type: "toolCall",
				id: TOOL_CALL_B_ID,
				name: "contract_probe_b",
				arguments: { value: "b" },
			};
			const last: ToolCall = { type: "toolCall", id: "still-streaming-c", name: "contract_probe_c", arguments: {} };
			await controller.handleEvent({ type: "message_start", message: assistantMessage([]) });
			const firstPartial = assistantMessage([
				{ type: "text", text: INTRO_MARKER },
				first,
				{ type: "text", text: MIDDLE_MARKER },
			]);
			await controller.handleEvent({
				type: "message_update",
				message: firstPartial,
				assistantMessageEvent: { type: "text_delta", contentIndex: 2, delta: MIDDLE_MARKER, partial: firstPartial },
			});
			await controller.handleEvent({
				type: "tool_execution_start",
				toolCallId: first.id,
				toolName: first.name,
				args: first.arguments,
			});
			await controller.handleEvent({
				type: "tool_execution_end",
				toolCallId: first.id,
				toolName: first.name,
				result: { content: [{ type: "text", text: TOOL_RESULT_A_MARKER }] },
				isError: false,
			});
			const renamed = { ...first, id: TOOL_CALL_A_ID };
			const secondPartial = assistantMessage([
				{ type: "text", text: INTRO_MARKER },
				renamed,
				{ type: "text", text: MIDDLE_MARKER },
				second,
			]);
			await controller.handleEvent({
				type: "message_update",
				message: secondPartial,
				assistantMessageEvent: { type: "toolcall_end", contentIndex: 3, toolCall: second, partial: secondPartial },
			});
			await controller.handleEvent({
				type: "tool_execution_start",
				toolCallId: second.id,
				toolName: second.name,
				args: second.arguments,
			});
			await controller.handleEvent({
				type: "tool_execution_end",
				toolCallId: second.id,
				toolName: second.name,
				result: { content: [{ type: "text", text: TOOL_RESULT_B_MARKER }] },
				isError: false,
			});
			const lastPartial = assistantMessage([
				...secondPartial.content,
				{ type: "text", text: "CONTINUING BETWEEN SECOND AND THIRD" },
				last,
			]);
			await controller.handleEvent({
				type: "message_update",
				message: lastPartial,
				assistantMessageEvent: {
					type: "toolcall_start",
					contentIndex: 5,
					partial: lastPartial,
				},
			});
			await controller.handleEvent({
				type: "tool_execution_start",
				toolCallId: last.id,
				toolName: last.name,
				args: last.arguments,
			});
			await controller.handleEvent({
				type: "tool_execution_update",
				toolCallId: last.id,
				toolName: last.name,
				args: last.arguments,
				partialResult: {
					content: [
						{ type: "text", text: Array.from({ length: 40 }, (_, index) => `ACTIVE_LAST_${index}`).join("\n") },
					],
				},
			});

			ctx.shell.host?.renderNow();
			const history = terminal.scrollback().map(row => Bun.stripANSI(row));
			expect(history.filter(row => row.includes(TOOL_RESULT_A_MARKER))).toHaveLength(1);
			expect(history.filter(row => row.includes(TOOL_RESULT_B_MARKER))).toHaveLength(1);
			expect(history.filter(row => row.includes(MIDDLE_MARKER))).toHaveLength(1);
			expect(lineContaining(history, TOOL_RESULT_A_MARKER)).toBeLessThan(
				lineContaining(history, TOOL_RESULT_B_MARKER),
			);
			ctx.shell.host?.replayHistory();

			ctx.shell.host?.renderNow();
			const resized = [...terminal.scrollback(), ...terminal.screen()].map(row => Bun.stripANSI(row));
			expect(resized.filter(row => row.includes(TOOL_RESULT_A_MARKER))).toHaveLength(1);
			expect(resized.filter(row => row.includes(TOOL_RESULT_B_MARKER))).toHaveLength(1);
			expect(resized.filter(row => row.includes(MIDDLE_MARKER))).toHaveLength(1);
			const pending = ctx.pendingTools.get(last.id);
			expect(pending?.call).toBeDefined();
			expect(isSettled(pending!.block.node)).toBeFalse();
		} finally {
			await terminal.frame.shell.stop();
			terminal.dispose();
		}
	});

	it("settles a completion buffered under the old streamed id before later tools can be pinned", async () => {
		const terminal = createModeTerminal({ columns: 100, rows: 12 });
		const { controller, ctx } = createFixture({ streaming: true, terminal, previewReads: true });
		ctx.toolOutputExpanded = true;
		try {
			await terminal.start();
			const oldCall: ToolCall = { type: "toolCall", id: "unresolved-read-id", name: "read", arguments: {} };
			const unresolved = assistantMessage([{ type: "text", text: INTRO_MARKER }, oldCall]);
			await controller.handleEvent({ type: "message_start", message: assistantMessage([]) });
			await controller.handleEvent({
				type: "message_update",
				message: unresolved,
				assistantMessageEvent: { type: "toolcall_start", contentIndex: 1, partial: unresolved },
			});
			await controller.handleEvent({
				type: "tool_execution_end",
				toolCallId: oldCall.id,
				toolName: "read",
				result: { content: [{ type: "text", text: TOOL_RESULT_A_MARKER }] },
				isError: false,
			});
			const resolvedCall: ToolCall = {
				...oldCall,
				id: "resolved-read-id",
				arguments: { path: "resolved-source.txt" },
			};
			const resolved = assistantMessage([{ type: "text", text: INTRO_MARKER }, resolvedCall]);
			await controller.handleEvent({
				type: "message_update",
				message: resolved,
				assistantMessageEvent: { type: "toolcall_end", contentIndex: 1, toolCall: resolvedCall, partial: resolved },
			});
			expect(ctx.pendingTools.has(resolvedCall.id)).toBeFalse();
			const laterCall: ToolCall = {
				type: "toolCall",
				id: "later-still-streaming",
				name: "contract_probe_b",
				arguments: {},
			};
			const laterPartial = assistantMessage([...resolved.content, { type: "text", text: MIDDLE_MARKER }, laterCall]);
			await controller.handleEvent({
				type: "message_update",
				message: laterPartial,
				assistantMessageEvent: { type: "toolcall_start", contentIndex: 3, partial: laterPartial },
			});
			ctx.shell.host?.renderNow();
			expect(readGroups(ctx).map(group => isSettled(group.block.node))).toEqual([true]);
			expect(terminal.text().match(new RegExp(TOOL_RESULT_A_MARKER, "g"))).toHaveLength(1);
		} finally {
			await ctx.shell.stop();
			terminal.dispose();
		}
	});

	it("uses the canonical mounted-tool renderer live and after transcript rebuild", async () => {
		const githubTool: AgentTool = {
			name: "github",
			label: "GitHub",
			description: "GitHub test tool",
			parameters: type({}),
			execute: async () => ({ content: [] }),
		};
		const toolByName = (name: string) => (name === "github" ? githubTool : undefined);
		const toolCall: ToolCall = {
			type: "toolCall",
			id: "toolu_mounted_github",
			name: "github",
			arguments: { op: "repo_view", repo: "can1357/oh-my-pi" },
		};
		const streaming = assistantMessage([toolCall]);

		const live = createFixture({ toolByName });
		await live.controller.handleEvent({ type: "message_start", message: assistantMessage([]) } as Extract<
			AgentSessionEvent,
			{ type: "message_start" }
		>);
		await live.controller.handleEvent({
			type: "message_update",
			message: streaming,
			assistantMessageEvent: {
				type: "toolcall_end",
				contentIndex: 0,
				toolCall,
				partial: streaming,
			},
		} as Extract<AgentSessionEvent, { type: "message_update" }>);
		expect(transcriptText(live.ctx.shell, 120)).toContain("GitHub Repo can1357/oh-my-pi");

		const executionOnly = createFixture({ toolByName });
		await executionOnly.controller.handleEvent({
			type: "tool_execution_start",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
		} as Extract<AgentSessionEvent, { type: "tool_execution_start" }>);
		expect(transcriptText(executionOnly.ctx.shell, 120)).toContain("GitHub Repo can1357/oh-my-pi");

		const rebuilt = createFixture({ toolByName });
		const rebuiltHelpers = new UiHelpers(rebuilt.ctx);
		rebuilt.ctx.addMessageToChat = (message, options) => rebuiltHelpers.addMessageToChat(message, options);
		rebuiltHelpers.renderSessionContext({
			messages: [streaming],
			models: {},
			injectedTtsrRules: [],
			mode: "none",
		});
		expect(transcriptText(rebuilt.ctx.shell, 120)).toContain("GitHub Repo can1357/oh-my-pi");

		// Presentation resolves the renderer by name; the tool call itself is untouched.
		expect(toolCall.name).toBe("github");
	});

	it("keeps assistant text streaming while hiding bash failures and grouped read activity", async () => {
		const { controller, ctx } = createFixture({ hideToolActivity: true });
		const bashCall: ToolCall = {
			type: "toolCall",
			id: TOOL_CALL_A_ID,
			name: "bash",
			arguments: { command: `printf '${HIDDEN_BASH_COMMAND_MARKER}'` },
		};
		const readCall: ToolCall = {
			type: "toolCall",
			id: TOOL_CALL_B_ID,
			name: "read",
			arguments: { path: HIDDEN_READ_PATH_MARKER },
		};
		const started = assistantMessage([]);
		const streaming = assistantMessage([
			{ type: "text", text: INTRO_MARKER },
			bashCall,
			{ type: "text", text: MIDDLE_MARKER },
			readCall,
			{ type: "text", text: FINAL_MARKER },
		]);

		await controller.handleEvent({ type: "message_start", message: started } as Extract<
			AgentSessionEvent,
			{ type: "message_start" }
		>);
		await controller.handleEvent({
			type: "message_update",
			message: streaming,
			assistantMessageEvent: {
				type: "toolcall_end",
				contentIndex: 3,
				toolCall: readCall,
				partial: streaming,
			},
		} as Extract<AgentSessionEvent, { type: "message_update" }>);
		await controller.handleEvent({
			type: "tool_execution_start",
			toolCallId: TOOL_CALL_A_ID,
			toolName: "bash",
			args: bashCall.arguments,
		} as Extract<AgentSessionEvent, { type: "tool_execution_start" }>);
		await controller.handleEvent({
			type: "tool_execution_end",
			toolCallId: TOOL_CALL_A_ID,
			toolName: "bash",
			result: { content: [{ type: "text", text: HIDDEN_BASH_FAILURE_MARKER }] },
			isError: true,
		} as Extract<AgentSessionEvent, { type: "tool_execution_end" }>);
		await controller.handleEvent({
			type: "tool_execution_start",
			toolCallId: TOOL_CALL_B_ID,
			toolName: "read",
			args: readCall.arguments,
		} as Extract<AgentSessionEvent, { type: "tool_execution_start" }>);
		await controller.handleEvent({
			type: "tool_execution_end",
			toolCallId: TOOL_CALL_B_ID,
			toolName: "read",
			result: { content: [{ type: "text", text: "read result must stay hidden" }] },
			isError: false,
		} as Extract<AgentSessionEvent, { type: "tool_execution_end" }>);
		await controller.handleEvent({ type: "message_end", message: streaming } as Extract<
			AgentSessionEvent,
			{ type: "message_end" }
		>);

		const rendered = transcriptText(ctx.shell, 120);
		expect(rendered).toContain(INTRO_MARKER);
		expect(rendered).toContain(MIDDLE_MARKER);
		expect(rendered).toContain(FINAL_MARKER);
		expect(rendered).not.toContain(HIDDEN_BASH_COMMAND_MARKER);
		expect(rendered).not.toContain(HIDDEN_BASH_FAILURE_MARKER);
		expect(rendered).not.toContain(HIDDEN_READ_PATH_MARKER);
	});

	it("does not recreate a completed grouped read when later thinking arrives", async () => {
		const { controller, ctx } = createFixture();
		const readCall: ToolCall = {
			type: "toolCall",
			id: "read-completed-stable",
			name: "read",
			arguments: { path: "stable-completed-read.ts" },
		};
		const withRead = assistantMessage([{ type: "thinking", thinking: "planning the read" }, readCall]);
		const withLaterThinking = assistantMessage([
			{ type: "thinking", thinking: "planning the read" },
			readCall,
			{ type: "thinking", thinking: "more reasoning after the read finished" },
		]);

		await controller.handleEvent({ type: "message_start", message: assistantMessage([]) } as Extract<
			AgentSessionEvent,
			{ type: "message_start" }
		>);
		await controller.handleEvent({
			type: "message_update",
			message: withRead,
			assistantMessageEvent: { type: "toolcall_end", contentIndex: 1, toolCall: readCall, partial: withRead },
		} as Extract<AgentSessionEvent, { type: "message_update" }>);
		await controller.handleEvent({
			type: "tool_execution_end",
			toolCallId: readCall.id,
			toolName: "read",
			result: { content: [{ type: "text", text: "file contents" }] },
			isError: false,
		} as Extract<AgentSessionEvent, { type: "tool_execution_end" }>);
		expect(ctx.pendingTools.size).toBe(0);
		expect(readGroups(ctx)).toHaveLength(1);

		await controller.handleEvent({
			type: "message_update",
			message: withLaterThinking,
			assistantMessageEvent: { type: "thinking_delta", delta: "more", contentIndex: 2, partial: withLaterThinking },
		} as Extract<AgentSessionEvent, { type: "message_update" }>);

		const groups = readGroups(ctx);
		expect(groups).toHaveLength(1);
		expect(ctx.pendingTools.size).toBe(0);
		expect(transcriptText(ctx.shell, 120)).toContain("stable-completed-read.ts");
	});

	it("settles a grouped read whose result arrives before the streamed card", async () => {
		const { controller, ctx } = createFixture();
		const readCall: ToolCall = {
			type: "toolCall",
			id: "read-result-before-card",
			name: "read",
			arguments: { path: "result-before-card.ts" },
		};
		const streaming = assistantMessage([readCall]);

		await controller.handleEvent({ type: "message_start", message: assistantMessage([]) } as Extract<
			AgentSessionEvent,
			{ type: "message_start" }
		>);
		await controller.handleEvent({
			type: "tool_execution_end",
			toolCallId: readCall.id,
			toolName: "read",
			result: { content: [{ type: "text", text: "held read body" }] },
			isError: false,
		} as Extract<AgentSessionEvent, { type: "tool_execution_end" }>);
		expect(readGroups(ctx)).toHaveLength(0);
		expect(ctx.pendingTools.size).toBe(0);

		await controller.handleEvent({
			type: "message_update",
			message: streaming,
			assistantMessageEvent: { type: "toolcall_end", contentIndex: 0, toolCall: readCall, partial: streaming },
		} as Extract<AgentSessionEvent, { type: "message_update" }>);

		const groups = readGroups(ctx);
		expect(groups).toHaveLength(1);
		expect(ctx.pendingTools.size).toBe(0);
		expect(blockText(groups[0]!.block, 120)).toContain("result-before-card.ts");
	});

	it("finalizes closed inter-tool reasoning so multiple completed greps can retire", async () => {
		const terminal = createModeTerminal({ columns: 100, rows: 12 });
		const { controller, ctx } = createFixture({ streaming: true, terminal });
		const greps = [1, 2, 3].map(n => ({
			call: {
				type: "toolCall" as const,
				id: `grep-mixed-${n}`,
				name: "grep",
				arguments: { pattern: `pattern-${n}` },
			},
			result: `GREP_RESULT_${n}_UNIQUE`,
			thinking: [
				`REASONING_AFTER_GREP_${n}`,
				...Array.from({ length: 10 }, (_, row) => `Reasoning paragraph ${row}`),
			].join("\n\n"),
		}));

		try {
			await terminal.start();
			await controller.handleEvent({ type: "message_start", message: assistantMessage([]) });

			const content: AssistantMessage["content"] = [{ type: "thinking", thinking: "REASONING_BEFORE_TOOLS" }];
			for (const grep of greps) {
				content.push(grep.call);
				const withTool = assistantMessage([...content]);
				await controller.handleEvent({
					type: "message_update",
					message: withTool,
					assistantMessageEvent: {
						type: "toolcall_end",
						contentIndex: content.length - 1,
						toolCall: grep.call,
						partial: withTool,
					},
				});
				await controller.handleEvent({
					type: "tool_execution_end",
					toolCallId: grep.call.id,
					toolName: "grep",
					result: { content: [{ type: "text", text: grep.result }] },
					isError: false,
				});
				content.push({ type: "thinking", thinking: grep.thinking });
				const withThinking = assistantMessage([...content]);
				await controller.handleEvent({
					type: "message_update",
					message: withThinking,
					assistantMessageEvent: {
						type: "thinking_delta",
						delta: grep.thinking,
						contentIndex: content.length - 1,
						partial: withThinking,
					},
				});
			}

			expect(ctx.pendingTools.size).toBe(0);
			const assistants = assistantViews(ctx);
			const tools = toolCards(ctx);
			expect(tools).toHaveLength(3);
			for (const tool of tools) {
				expect(isSettled(tool.block.node)).toBe(true);
			}
			expect(assistants.length).toBeGreaterThanOrEqual(3);
			for (const assistant of assistants.slice(0, -1)) {
				expect(assistant.finalized.peek()).toBe(true);
			}
			expect(assistants.at(-1)!.finalized.peek()).toBe(false);

			ctx.shell.host?.renderNow();
			const history = terminal.scrollback().join("\n");
			expect([...history.matchAll(/GREP_RESULT_\d_UNIQUE/g)].map(match => match[0])).toEqual(
				greps.map(grep => grep.result),
			);
			expect(terminal.screen().join("\n")).toContain("Reasoning paragraph 9");
		} finally {
			await ctx.shell.stop();
			terminal.dispose();
		}
	});

	for (const arrival of ["early", "buffered"] as const) {
		it(`renders inline images from ${arrival} held read results`, async () => {
			{
				const { controller, ctx } = createFixture();
				cfgTerminalShowImages.set(ctx.settings, true);
				const readCall: ToolCall = {
					type: "toolCall",
					id: `read-image-${arrival}`,
					name: "read",
					arguments: { path: "pixel.png" },
				};
				const result: ToolResultMessage = {
					role: "toolResult",
					toolCallId: readCall.id,
					toolName: "read",
					content: [
						{
							type: "image",
							mimeType: "image/png",
							data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
						},
					],
					isError: false,
					timestamp: 1,
				};
				if (arrival === "buffered") {
					ctx.session.agent.getPendingToolResults = () => [result];
					controller.resetTranscriptAnchors();
				}
				await controller.handleEvent({ type: "message_start", message: assistantMessage([]) });
				if (arrival === "early") {
					await controller.handleEvent({
						type: "tool_execution_end",
						toolCallId: readCall.id,
						toolName: "read",
						result,
						isError: false,
					});
				}
				const message = assistantMessage([{ type: "text", text: "Inspecting the sample image." }, readCall]);
				const update: Extract<AgentSessionEvent, { type: "message_update" }> = {
					type: "message_update",
					message,
					assistantMessageEvent: { type: "toolcall_end", contentIndex: 1, toolCall: readCall, partial: message },
				};
				await controller.handleEvent(update);
				await controller.handleEvent(update);
				const rendered = transcriptText(ctx.shell, 120);
				expect(rendered.match(/\[Image: image\/png\]/g)).toHaveLength(1);
				expect(ctx.pendingTools.size).toBe(0);
			}
		});
	}
});
