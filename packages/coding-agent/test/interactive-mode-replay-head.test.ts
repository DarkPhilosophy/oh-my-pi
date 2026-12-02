import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import * as path from "node:path";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { jsx } from "@oh-my-pi/pi-tui";
import { createModeTerminal, type ModeTerminal } from "./helpers/mode-terminal";
import { assistantMsg } from "./utilities";

/**
 * A rewind (or `/tree` jump) replays the transcript and clears terminal history. The welcome card
 * and the header lines under it are not session messages, so the replay must keep them on top
 * instead of dropping them with the old transcript.
 */
describe("InteractiveMode transcript replay", () => {
	let authStorage: AuthStorage;
	let mode: InteractiveMode;
	let session: AgentSession;
	let tempDir: TempDir;
	let term: ModeTerminal;

	beforeEach(async () => {
		resetSettingsForTest();
		tempDir = TempDir.createSync("@pi-interactive-mode-replay-head-");
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		const modelRegistry = new ModelRegistry(authStorage);
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 to exist in registry");
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings: Settings.isolated(),
			modelRegistry,
		});
		session.configWarnings.push("theme.dark names a missing theme");
		term = createModeTerminal({
			rows: 60,
			version: "9.9.9",
			settings: Settings.isolated({ "startup.quiet": false }),
		});
		mode = new InteractiveMode(session, "9.9.9", undefined, undefined, undefined, undefined, term.frame);
		vi.spyOn(vcs, "watch").mockImplementation(() => () => {});
	});

	afterEach(async () => {
		mode?.stop();
		vi.restoreAllMocks();
		await session?.dispose();
		authStorage?.close();
		tempDir?.removeSync();
		resetSettingsForTest();
	});

	it("keeps the welcome card and config warnings above a history-clearing replay", async () => {
		await mode.init();
		session.sessionManager.appendMessage({ role: "user", content: "kept prompt", timestamp: Date.now() });
		await mode.renderInitialMessages({ clearTerminalHistory: true });
		await term.settle();

		const shown = term.text();
		const welcome = shown.indexOf("v9.9.9");
		const warning = shown.indexOf("Warning: theme.dark names a missing theme");
		const prompt = shown.indexOf("kept prompt");
		expect(welcome).toBeGreaterThanOrEqual(0);
		expect(warning).toBeGreaterThan(welcome);
		expect(prompt).toBeGreaterThan(warning);
	});

	it("rebuilds with a buffered Bash result and a live Eval, then publishes each final result once in order", async () => {
		await mode.init({ suppressWelcomeIntro: true });
		term.resize(100, 19);
		let streaming = true;
		Object.defineProperty(session, "isStreaming", { configurable: true, get: () => streaming });
		vi.spyOn(session, "hasBuiltInTool").mockReturnValue(true);
		const bash = { id: "buffered-bash", name: "bash", arguments: { command: "printf synthetic" } };
		const evaluation = { id: "live-eval", name: "eval", arguments: { language: "js", code: "calculate()" } };
		const message = {
			...assistantMsg(""),
			content: [{ type: "toolCall" as const, ...bash }, { type: "toolCall" as const, ...evaluation }],
		};
		const events = mode.eventController;
		for (const { id, name, arguments: args } of [bash, evaluation]) {
			await events.handleEvent({ type: "tool_execution_start", toolCallId: id, toolName: name, args });
		}
		await events.handleEvent({
			type: "tool_execution_update",
			toolCallId: evaluation.id,
			toolName: evaluation.name,
			args: evaluation.arguments,
			partialResult: { content: [{ type: "text", text: "EVAL_LIVE_PREVIEW" }], details: {} },
		});
		await term.waitFor(lines => lines.some(line => line.includes("EVAL_LIVE_PREVIEW")), 1200);
		const result: ToolResultMessage = {
			role: "toolResult",
			toolCallId: bash.id,
			toolName: bash.name,
			content: [{ type: "text", text: "BASH_BUFFERED_RESULT" }],
			details: {},
			isError: false,
			timestamp: Date.now(),
		};
		vi.spyOn(session.agent, "getPendingToolResults").mockReturnValue([result]);
		mode.rebuildChatFromMessages({
			reuseSettledComponents: true,
			sessionContext: { ...mode.buildLiveTranscriptContext(), messages: [message] },
		});
		await term.waitFor(() => term.text().includes("BASH_BUFFERED_RESULT") && term.text().includes("EVAL_LIVE_PREVIEW"), 1200);
		await events.handleEvent({
			type: "tool_execution_end",
			toolCallId: bash.id,
			toolName: bash.name,
			result: { content: result.content, details: result.details },
			isError: false,
		});
		await events.handleEvent({
			type: "tool_execution_end",
			toolCallId: evaluation.id,
			toolName: evaluation.name,
			result: { content: [{ type: "text", text: "EVAL_FINAL_RESULT" }], details: {} },
			isError: false,
		});
		streaming = false;
		await events.handleEvent({ type: "agent_end", messages: [message, result] });
		const lines = Array.from({ length: 28 }, (_, i) => `later replay row ${i}`).join("\n");
		const tail = mode.shell.transcript.append(() => jsx("text", { text: lines }));
		mode.shell.transcript.settle(tail);
		await term.waitFor(() => term.scrollback().some(line => line.includes("EVAL_FINAL_RESULT")), 1200);
		const shown = term.text();
		expect(shown.match(/BASH_BUFFERED_RESULT|EVAL_FINAL_RESULT/g)).toEqual(["BASH_BUFFERED_RESULT", "EVAL_FINAL_RESULT"]);
		expect(shown).not.toContain("EVAL_LIVE_PREVIEW");
	});

	it("releases the history frontier when the run ends before message_end", async () => {
		await mode.init({ suppressWelcomeIntro: true });
		const events = mode.eventController;
		const message = {
			...assistantMsg(""),
			content: [{ type: "thinking" as const, thinking: "THOUGHT_INTERRUPTED" }],
		};
		await events.handleEvent({ type: "message_start", message: { ...message, content: [] } });
		await events.handleEvent({
			type: "message_update",
			message,
			assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "THOUGHT_INTERRUPTED", partial: message },
		});
		await term.waitFor(lines => lines.some(line => line.includes("THOUGHT_INTERRUPTED")), 1200);
		await events.handleEvent({ type: "agent_end", messages: [] });
		term.resize(100, 19);
		const lines = Array.from({ length: 28 }, (_, i) => `later thought row ${i}`).join("\n");
		const tail = mode.shell.transcript.append(() => jsx("text", { text: lines }));
		mode.shell.transcript.settle(tail);
		await term.waitFor(() => term.scrollback().some(line => line.includes("later thought row 0")), 1200);
		expect([...term.text().matchAll(/later thought row \d+/g)].map(match => match[0])).toEqual(lines.split("\n"));
	});
});
