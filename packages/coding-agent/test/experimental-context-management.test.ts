import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent, CompactionCancelledError, type AgentOptions } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Model, UserMessage } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { CONTEXT_NOTES_ENTRY_TYPE, getContextNotes } from "@oh-my-pi/pi-coding-agent/session/context-notes";
import {
	cfgCompactionContextReminders,
	cfgCompactionContextReminderGrowthPercent,
} from "../src/session/context-settings";
import {
	createCustomMessage,
	convertToLlm,
	type CustomMessage,
	SKILL_PROMPT_MESSAGE_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import type { CompactionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { isRecord, TempDir } from "@oh-my-pi/pi-utils";
import { computeNonMessageTokens } from "@oh-my-pi/pi-coding-agent/session/context-usage";
import { mnemopiBackend } from "@oh-my-pi/pi-coding-agent/mnemopi/backend";
import type { Tool, ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ContextNotesTool, NewContextTool } from "@oh-my-pi/pi-coding-agent/tools/context-notes";
import { BUILTIN_TOOL_NAMES } from "@oh-my-pi/pi-coding-agent/tools/builtin-names";
import { GrepTool } from "@oh-my-pi/pi-coding-agent/tools/grep";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { dispatchToolCommand, type ToolCommandState } from "@oh-my-pi/pi-coding-agent/tools/tool-commands";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const authStorage = createInMemoryAuthStorage();
authStorage.keys.setRuntime("anthropic", "test-key");
authStorage.keys.setRuntime("mock", "test-key");
const modelRegistry = new ModelRegistry(authStorage);

afterAll(() => {
	authStorage.close();
});

function user(text: string): UserMessage {
	return { role: "user", content: text, timestamp: Date.now() };
}

function assistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		stopReason: "stop",
		usage: {
			input: 100,
			output: 20,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 120,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	};
}

const STREAMING_PARENT_ASSIGNMENT = "ASSIGNMENT_A_STREAMING_PARENT_STEER";
const IDLE_IRC_ASSIGNMENT = "ASSIGNMENT_B_IDLE_IRC";

function appendIdleIrcRolloverScenario(manager: SessionManager, fromParent: boolean): void {
	manager.appendMessage({
		...user(STREAMING_PARENT_ASSIGNMENT),
		attribution: "agent",
		steering: true,
	});
	manager.appendMessage(assistant("Assignment A completed."));
	manager.appendCustomMessageEntry(
		"irc:incoming",
		IDLE_IRC_ASSIGNMENT,
		true,
		{
			id: "idle-irc-b",
			from: fromParent ? "Parent" : "Peer",
			message: IDLE_IRC_ASSIGNMENT,
			...(fromParent ? { fromParent: true } : {}),
		},
		"agent",
	);
	const firstKeptEntryId = manager.appendMessage(assistant("Assignment B work in progress."));
	manager.appendCompaction("Context rollover", undefined, firstKeptEntryId, 100, {
		details: { kind: "experimental-context-rollover", version: 1 },
	});
}

describe("experimental context management", () => {
	let session: AgentSession | undefined;

	beforeEach(() => {
		vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network request"));
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await session?.dispose();
		session = undefined;
	});

	function bundledModel(): Model {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled model");
		return model;
	}

	function history(longResult = 512) {
		return [
			user("first task"),
			assistant("first result ".repeat(longResult)),
			user("second task"),
			assistant("second result"),
		];
	}

	function setup(
		options: {
			model?: Model;
			messages?: (UserMessage | AssistantMessage | CustomMessage)[];
			manager?: SessionManager;
			overrides?: Record<string, unknown>;
			streamFn?: AgentOptions["streamFn"];
			convertToLlm?: AgentOptions["convertToLlm"];
			systemPrompt?: string[];
			extensionRunner?: ExtensionRunner;
		} = {},
	) {
		const { manager = SessionManager.inMemory(), messages = history(), model = bundledModel() } = options;
		for (const message of messages) manager.appendMessage(message);
		const settings = Settings.isolated({
			"compaction.experimentalContextManagement": true,
			"compaction.keepRecentTokens": 1,
			...options.overrides,
		});
		const toolSession: ToolSession = {
			cwd: process.cwd(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionId: () => manager.getSessionId(),
			getSessionSpawns: () => "*",
			sessionManager: manager,
			settings,
			onContextNotesSaved: entryId => session?.noteContextNotesSaved(entryId),
		};
		const readTool = new ReadTool(toolSession);
		const contextNotes = new ContextNotesTool(toolSession);
		const tools: Tool[] = [readTool, new GrepTool(toolSession), contextNotes, new NewContextTool(toolSession)];
		const agent = new Agent({
			initialState: { model, systemPrompt: options.systemPrompt ?? ["test"], tools, messages },
			getApiKey: () => "test-key",
			convertToLlm: options.convertToLlm,
			streamFn: options.streamFn,
		});
		session = new AgentSession({
			agent,
			sessionManager: manager,
			settings,
			modelRegistry,
			builtInToolNames: BUILTIN_TOOL_NAMES,
			toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
			extensionRunner: options.extensionRunner,
		});
		return { session, manager, agent, readTool, contextNotes, tools };
	}

	it("routes a successful save to one hidden provider reminder without leaking it into tool output", async () => {
		const { session, mock } = await createRolloverSession(
			[
				{ content: [{ type: "toolCall", name: "context_notes", arguments: { text: "Current task checkpoint" } }] },
				{ content: [{ type: "toolCall", name: "context_notes", arguments: { text: "Updated task checkpoint" } }] },
				{ content: ["finished"] },
			],
			false,
		);
		// Saving notes must not depend on percentage growth or an existing todo.
		vi.spyOn(session, "getContextUsage").mockReturnValue({ tokens: 10_000, contextWindow: 100_000, percent: 10 });
		await session.prompt("Save the completed work and continue.");
		await session.waitForIdle();
		const reminders = session.messages.filter(
			message => message.role === "custom" && message.customType === "experimental-context-notes-reminder",
		);
		expect(reminders).toHaveLength(1);
		expect(reminders[0]).toMatchObject({ display: false });
		const reminder = reminders[0]!;
		if (reminder.role !== "custom") throw new Error("Expected model-only context reminder");
		expect(mock.calls[1]!.context.messages).toEqual(expect.arrayContaining(convertToLlm([reminder])));
		for (const result of session.messages.filter(message => message.role === "toolResult")) {
			expect(JSON.stringify(result.content)).not.toContain("context-window-reminder");
			expect(JSON.stringify(result.content)).not.toContain("new_context");
		}
		expect(mock.calls).toHaveLength(3);
	});

	it("preserves the saved notebook when the next model turn requests rollover", async () => {
		const { session, manager, mock } = await createRolloverSession(
			[
				{
					content: [
						{
							type: "toolCall",
							name: "context_notes",
							arguments: { text: "Preserve the completed investigation" },
						},
					],
				},
				{ content: [{ type: "toolCall", name: "new_context", arguments: {} }] },
				{ content: ["finished"] },
			],
			false,
		);
		await session.prompt("Save the investigation and move to a fresh context.");
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(3);
		expect(manager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(1);
		expect(getContextNotes(manager.getBranch())?.text).toBe("Preserve the completed investigation");
		// Rollover can retire the aside from the live tail, so inspect the actual
		// pre-rollover provider request rather than requiring it to survive there.
		expect(
			mock.calls[1]!.context.messages.some(
				message => message.role === "developer" && JSON.stringify(message.content).includes("new_context"),
			),
		).toBe(true);
	});

	it.each(["read", "clear", "disabled", "failed"] as const)(
		"does not queue a post-save reminder for %s",
		async kind => {
			const { session, manager, mock } = await createRolloverSession(
				[
					{
						content: [
							{
								type: "toolCall",
								name: "context_notes",
								arguments: kind === "read" ? {} : { text: kind === "clear" ? "" : "Saved notes" },
							},
						],
					},
					{ content: ["finished"] },
				],
				false,
			);
			if (kind === "disabled") cfgCompactionContextReminders.override(session.settings, false);
			if (kind === "failed")
				vi.spyOn(manager, "ensureOnDisk").mockRejectedValue(new Error("Notebook persistence failed"));
			vi.spyOn(session, "getContextUsage").mockReturnValue({ tokens: 10_000, contextWindow: 100_000, percent: 10 });
			await session.prompt("Continue the current work.");
			await session.waitForIdle();
			expect(
				session.messages.filter(
					message => message.role === "custom" && message.customType === "experimental-context-notes-reminder",
				),
			).toHaveLength(0);
			expect(mock.calls).toHaveLength(2);
		},
	);

	it("recognizes a real task completion independently of context growth", async () => {
		const { session, mock } = await createRolloverSession(
			[{ content: [{ type: "toolCall", name: "context_notes", arguments: {} }] }, { content: ["finished"] }],
			false,
		);
		cfgCompactionContextReminderGrowthPercent.override(session.settings, 60);
		session.setTodoPhases([{ name: "Current work", tasks: [{ content: "Investigate", status: "in_progress" }] }]);
		vi.spyOn(session, "getContextUsage").mockReturnValue({ tokens: 45_000, contextWindow: 100_000, percent: 45 });
		const tool = session.agent.state.tools.find(tool => tool.name === "context_notes");
		if (!tool) throw new Error("Expected the real context_notes tool");
		const execute = tool.execute.bind(tool);
		vi.spyOn(tool, "execute").mockImplementation(async (...args) => {
			const result = await execute(...args);
			session.setTodoPhases([{ name: "Current work", tasks: [{ content: "Investigate", status: "completed" }] }]);
			return result;
		});
		await session.prompt("Finish the current investigation.");
		await session.waitForIdle();
		expect(
			session.messages.filter(
				message => message.role === "custom" && message.customType === "experimental-context-notes-reminder",
			),
		).toHaveLength(1);
		expect(mock.calls).toHaveLength(2);
	});

	it("offers one hidden checkpoint without todos or Auto-Compact and never wakes a finished turn", async () => {
		const { session, manager, mock } = await createRolloverSession(
			[
				{ content: [{ type: "toolCall", name: "context_notes", arguments: {} }] },
				{ content: [{ type: "toolCall", name: "context_notes", arguments: {} }] },
				{ content: ["finished"] },
			],
			false,
		);
		vi.spyOn(session, "getContextUsage").mockReturnValue({ tokens: 45_000, contextWindow: 100_000, percent: 45 });
		await session.prompt("Continue the investigation without a todo plan.");
		await session.waitForIdle();
		const checkpoints = session.messages.filter(
			message => message.role === "custom" && message.customType === "experimental-context-notes-reminder",
		);
		expect(checkpoints).toHaveLength(1);
		expect(checkpoints[0]).toMatchObject({ display: false });
		expect(mock.calls).toHaveLength(3);
		expect(manager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(0);
		expect(getContextNotes(manager.getBranch())).toBeUndefined();
	});

	it("still checkpoints new work when an old todo plan is fully completed", async () => {
		const { session, mock } = await createRolloverSession(
			[
				{ content: [{ type: "toolCall", name: "context_notes", arguments: {} }] },
				{ content: ["finished the new request"] },
			],
			false,
		);
		session.setTodoPhases([{ name: "Earlier request", tasks: [{ content: "Old work", status: "completed" }] }]);
		vi.spyOn(session, "getContextUsage").mockReturnValue({ tokens: 45_000, contextWindow: 100_000, percent: 45 });
		await session.prompt("Investigate this new request.");
		await session.waitForIdle();
		expect(
			session.messages.filter(
				message => message.role === "custom" && message.customType === "experimental-context-notes-reminder",
			),
		).toHaveLength(1);
		expect(mock.calls).toHaveLength(2);
	});

	it("does not manufacture a provider turn just to deliver a context reminder", async () => {
		const { session, mock } = await createRolloverSession([{ content: ["finished immediately"] }], false);
		vi.spyOn(session, "getContextUsage").mockReturnValue({ tokens: 90_000, contextWindow: 100_000, percent: 90 });
		await session.prompt("Answer without tools.");
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(1);
		expect(
			session.messages.filter(
				message => message.role === "custom" && message.customType === "experimental-context-notes-reminder",
			),
		).toHaveLength(0);
	});

	it("honors the advisory-reminder switch even while context usage grows", async () => {
		const { session, mock } = await createRolloverSession(
			[{ content: [{ type: "toolCall", name: "context_notes", arguments: {} }] }, { content: ["finished"] }],
			false,
		);
		cfgCompactionContextReminders.override(session.settings, false);
		vi.spyOn(session, "getContextUsage").mockReturnValue({ tokens: 90_000, contextWindow: 100_000, percent: 90 });
		await session.prompt("Continue without checkpoint reminders.");
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(2);
		expect(
			session.messages.filter(
				message => message.role === "custom" && message.customType === "experimental-context-notes-reminder",
			),
		).toHaveLength(0);
	});

	async function compactionHook(
		manager: SessionManager,
		cwd: string,
		callback: (manager: SessionManager) => void | Promise<void>,
	) {
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			pi => {
				pi.on("session_before_compact", async () => {
					await callback(manager);
					return {};
				});
			},
			cwd,
			new EventBus(),
			runtime,
			"experimental-rollover-hook",
		);
		return new ExtensionRunner([extension], runtime, cwd, manager, modelRegistry);
	}

	async function createRolloverSession(
		responses?: MockResponse[],
		autoCompaction = true,
		hook?: { cwd: string; callback: (manager: SessionManager) => void | Promise<void> },
	) {
		const mock = createMockModel({
			responses: responses ?? [
				{
					content: ["Working on the task. ".repeat(100), { type: "toolCall", name: "new_context", arguments: {} }],
				},
				{ content: ["done"] },
			],
		});
		const manager = SessionManager.inMemory();
		const fixture = setup({
			manager,
			model: mock.model,
			streamFn: mock.stream,
			convertToLlm,
			messages: [user("old task"), assistant("old result")],
			overrides: {
				"compaction.keepRecentTokens": 128,
				"compaction.midTurnEnabled": false,
				"compaction.enabled": autoCompaction,
			},
			extensionRunner: hook ? await compactionHook(manager, hook.cwd, hook.callback) : undefined,
		});
		await fixture.session.setActiveToolsByName(fixture.tools.map(tool => tool.name));
		return { ...fixture, mock };
	}

	function boundaries(manager: SessionManager): CompactionEntry[] {
		return manager.getEntries().filter(entry => entry.type === "compaction");
	}

	function observe(session: AgentSession): AgentSessionEvent[] {
		const events: AgentSessionEvent[] = [];
		session.subscribe(event => {
			events.push(event);
		});
		return events;
	}

	function response(content: AssistantMessage["content"], stopReason: "toolUse" | "stop") {
		const message = { ...assistant(""), content, stopReason };
		const stream = new AssistantMessageEventStream();
		queueMicrotask(() => {
			stream.push({ type: "start", partial: message });
			stream.push({ type: "done", reason: stopReason, message });
		});
		return stream;
	}

	it("rolls over on new_context below the threshold and retains the latest request across two boundaries", async () => {
		const { session, manager, mock } = await createRolloverSession();
		const events = observe(session);
		const request = "Implement the task; preserve the public API and do not deploy.";
		await session.prompt(request);
		await session.waitForIdle();
		expect(mock.calls).toHaveLength(2);
		expect(mock.calls[0].context.tools?.some(tool => tool.name === "new_context")).toBe(true);
		expect(boundaries(manager)).toHaveLength(1);
		expect(events.filter(event => event.type === "auto_compaction_start")).toHaveLength(1);
		expect(events.filter(event => event.type === "auto_compaction_end")).toMatchObject([
			{ aborted: false, willRetry: false },
		]);
		const resumed = mock.calls[1].context.messages;
		expect(resumed.some(message => message.role === "user" && message.content === "old task")).toBe(false);
		const progress = assistant("More progress on the same task. ".repeat(100));
		manager.appendMessage(progress);
		session.agent.replaceMessages([...session.agent.state.messages, progress]);
		await session.compact();
		expect(boundaries(manager)).toHaveLength(2);
		expect(mock.calls).toHaveLength(2);
		for (const messages of [resumed, session.agent.state.messages, manager.buildSessionContext().messages]) {
			expect(
				messages.filter(message => message.role === "user" && JSON.stringify(message.content).includes(request)),
			).toHaveLength(1);
		}
	});

	function expectAssignment(manager: SessionManager, fromParent = true): void {
		const rebuilt = JSON.stringify(manager.buildSessionContext().messages);
		expect(rebuilt).toContain(fromParent ? IDLE_IRC_ASSIGNMENT : STREAMING_PARENT_ASSIGNMENT);
		expect(rebuilt).not.toContain(fromParent ? STREAMING_PARENT_ASSIGNMENT : IDLE_IRC_ASSIGNMENT);
	}

	it("does not elevate peer IRC above the latest user request", () => {
		const manager = SessionManager.inMemory();
		appendIdleIrcRolloverScenario(manager, false);
		expectAssignment(manager, false);
	});

	it.each([true, false])(
		"refuses a second early rollover and continues work with automatic compaction %s",
		async enabled => {
			const usage = { input: 5000, cacheRead: 44288, output: 1000, totalTokens: 50288 };
			const { session, manager, mock } = await createRolloverSession(
				[
					{
						content: ["Initial work. ".repeat(300), { type: "toolCall", name: "new_context", arguments: {} }],
						usage,
					},
					{
						content: ["A small additional step.", { type: "toolCall", name: "new_context", arguments: {} }],
						usage: { ...usage, input: 7000, totalTokens: 52288 },
					},
					{ content: ["CONTINUED_WORK_AFTER_REFUSAL"], usage },
				],
				enabled,
			);
			await session.prompt("Complete the synthetic task.");
			await session.waitForIdle();
			const boundaries = manager
				.getEntries()
				.filter((entry): entry is CompactionEntry => entry.type === "compaction");
			const results = manager
				.getEntries()
				.flatMap(entry =>
					entry.type === "message" &&
					entry.message.role === "toolResult" &&
					entry.message.toolName === "new_context"
						? [entry.message]
						: [],
				);
			expect(boundaries).toHaveLength(1);
			expect(boundaries[0]!.tokensBefore).toBeGreaterThan(44000);
			expect(results.map(result => (isRecord(result.details) ? result.details.requested : undefined))).toEqual([
				true,
				false,
			]);
			expect(mock.calls).toHaveLength(3);
			expect(session.messages.at(-1)).toMatchObject({
				role: "assistant",
				content: [{ type: "text", text: "CONTINUED_WORK_AFTER_REFUSAL" }],
			});
		},
	);

	it("rearms explicit rollover after substantial new conversation content", async () => {
		const usage = { input: 5000, cacheRead: 44288, output: 1000, totalTokens: 50288 };
		const { session, manager } = await createRolloverSession(
			[
				{
					content: ["Initial work. ".repeat(300), { type: "toolCall", name: "new_context", arguments: {} }],
					usage,
				},
				{
					content: [
						"Substantial new work. ".repeat(2400),
						{ type: "toolCall", name: "new_context", arguments: {} },
					],
					usage: { ...usage, input: 16000, output: 13000, totalTokens: 73288 },
				},
				{ content: ["done"], usage },
			],
			false,
		);
		await session.prompt("Complete the synthetic task.");
		await session.waitForIdle();
		expect(manager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(2);
		expect(
			manager
				.getEntries()
				.flatMap(entry =>
					entry.type === "message" &&
					entry.message.role === "toolResult" &&
					entry.message.toolName === "new_context"
						? [isRecord(entry.message.details) ? entry.message.details.requested : undefined]
						: [],
				),
		).toEqual([true, true]);
	});

	it("keeps the guard after reload, rearms after growth, and does not poison a sibling branch", async () => {
		const storage = new MemorySessionStorage();
		const manager = SessionManager.create(process.cwd(), "/virtual/context-guard", storage);
		let reloaded: SessionManager | undefined;
		try {
			const oldBranch = manager.appendMessage(user("Original task."));
			const kept = manager.appendMessage(assistant("Recent work."));
			manager.appendCompaction("Rollover", undefined, kept, 57000, {
				details: { kind: "experimental-context-rollover", version: 1 },
			});
			await manager.flush();
			const file = manager.getSessionFile();
			if (!file) throw new Error("Expected persisted memory fixture");
			const resumed = await SessionManager.open(file, "/virtual/context-guard", storage);
			reloaded = resumed;
			const settings = Settings.isolated({
				"compaction.experimentalContextManagement": true,
				"compaction.keepRecentTokens": 128,
			});
			const tool = new NewContextTool({
				cwd: process.cwd(),
				hasUI: false,
				settings,
				sessionManager: resumed,
				getSessionId: () => resumed.getSessionId(),
				getSessionFile: () => resumed.getSessionFile() ?? null,
				getSessionSpawns: () => "*",
			});
			expect((await tool.execute("repeat", {})).details?.requested).toBe(false);
			resumed.appendMessage(user("Substantial new work. ".repeat(2400)));
			expect((await tool.execute("grown", {})).details?.requested).toBe(true);
			resumed.branch(oldBranch);
			expect((await tool.execute("sibling", {})).details?.requested).toBe(true);
		} finally {
			try {
				await reloaded?.close();
			} finally {
				await manager.close();
			}
		}
	});

	it.each([
		{ window: 922000, budget: 32000 },
		{ window: 8000, budget: 2000 },
	])(
		"scales repeat protection for a $window-token model and rearms at its refresh budget",
		async ({ window, budget }) => {
			const manager = SessionManager.inMemory();
			const kept = manager.appendMessage(assistant("Recent work."));
			manager.appendCompaction("Rollover", undefined, kept, 57000, {
				details: { kind: "experimental-context-rollover", version: 1 },
			});
			const settings = Settings.isolated({
				"compaction.experimentalContextManagement": true,
				"compaction.keepRecentTokens": 128,
			});
			const model = { ...createMockModel().model, contextWindow: window };
			const tool = new NewContextTool({
				cwd: process.cwd(),
				hasUI: false,
				settings,
				sessionManager: manager,
				getSessionId: () => manager.getSessionId(),
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
				getActiveModel: () => model,
			});
			expect((await tool.execute("fresh", {})).details).toMatchObject({
				requested: false,
				minimumNewTokens: budget,
			});
			manager.appendMessage(user("x".repeat((budget - 16) * 4)));
			expect((await tool.execute("below-budget", {})).details?.requested).toBe(false);
			manager.appendMessage(user("extra".repeat(20)));
			expect((await tool.execute("rearmed", {})).details?.requested).toBe(true);
		},
	);

	it("keeps the rollover guard in delegated device dispatch and preserves the refusal flag", async () => {
		const manager = SessionManager.inMemory();
		const kept = manager.appendMessage(assistant("Recent work."));
		const settings = Settings.isolated({
			"compaction.experimentalContextManagement": true,
			"compaction.keepRecentTokens": 128,
		});
		const tool = new NewContextTool({
			cwd: process.cwd(),
			hasUI: false,
			settings,
			sessionManager: manager,
			getSessionId: () => manager.getSessionId(),
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
		});
		const state: ToolCommandState = {
			tools: new Map([[tool.name, tool]]),
			mountedNames: new Set(),
			builtInNames: new Set([tool.name]),
			isActive: name => name === tool.name,
		};
		const first = await dispatchToolCommand(state, "new_context", {}, "first");
		expect(first.dispatch.inner).toMatchObject({ requested: true });
		manager.appendCompaction("Rollover", undefined, kept, 57000, {
			details: { kind: "experimental-context-rollover", version: 1 },
		});
		const repeated = await dispatchToolCommand(state, "new_context", {}, "repeat");
		expect(repeated.result.isError).toBeTrue();
		expect(repeated.dispatch.inner).toMatchObject({ requested: false, reason: "recent-rollover" });
	});

	it("does not rearm from context-management bookkeeping or opaque reasoning, but counts new IRC work", async () => {
		const manager = SessionManager.inMemory();
		const kept = manager.appendMessage(assistant("Recent work."));
		manager.appendCompaction("Rollover", undefined, kept, 57000, {
			details: { kind: "experimental-context-rollover", version: 1 },
		});
		const settings = Settings.isolated({
			"compaction.experimentalContextManagement": true,
			"compaction.keepRecentTokens": 128,
		});
		const tool = new NewContextTool({
			cwd: process.cwd(),
			hasUI: false,
			settings,
			sessionManager: manager,
			getSessionId: () => manager.getSessionId(),
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
		});
		for (let index = 0; index < 4; index++) {
			manager.appendMessage({
				...assistant(""),
				content: [{ type: "toolCall", id: "notes-" + index, name: "context_notes", arguments: {} }],
			});
			manager.appendMessage({
				role: "toolResult",
				toolCallId: "notes-" + index,
				toolName: "context_notes",
				content: [{ type: "text", text: "Unchanged context notes. ".repeat(1200) }],
				isError: false,
				timestamp: Date.now(),
			});
		}
		manager.appendMessage({
			...assistant(""),
			content: [{ type: "thinking", thinking: "Planning.", thinkingSignature: "opaque-payload".repeat(8000) }],
		});
		const denied = await tool.execute("repeat", {});
		expect(denied.details).toMatchObject({ requested: false, reason: "recent-rollover" });
		expect(denied.isError).toBeTrue();
		manager.appendCustomMessageEntry("irc:incoming", "New work assignment. ".repeat(2400), true, undefined, "agent");
		expect((await tool.execute("new-work", {})).details?.requested).toBeTrue();
	});

	it("retains the newer parent assignment after repeated rollovers and journal reopening", async () => {
		using tempDir = TempDir.createSync("pi-parent-irc-rollover-");
		const sessionDir = path.join(tempDir.path(), "sessions");
		const manager = SessionManager.create(tempDir.path(), sessionDir);
		try {
			appendIdleIrcRolloverScenario(manager, true);
			expectAssignment(manager);
			const firstKeptEntryId = manager.appendMessage(assistant("More work on assignment B."));
			manager.appendCompaction("Second context rollover", undefined, firstKeptEntryId, 50, {
				details: { kind: "experimental-context-rollover", version: 1 },
			});
			await manager.ensureOnDisk();
			expectAssignment(manager);
			const resumed = await SessionManager.open(manager.getSessionFile()!, sessionDir);
			try {
				expectAssignment(resumed);
			} finally {
				await resumed.close();
			}
		} finally {
			await manager.close();
		}
	});

	it("closes the lifecycle when cancellation occurs during awaited start dispatch", async () => {
		const { session, manager } = await createRolloverSession();
		const events: AgentSessionEvent[] = [];
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		session.subscribe(async event => {
			if (event.type !== "auto_compaction_start" && event.type !== "auto_compaction_end") return;
			events.push(event);
			if (event.type === "auto_compaction_start") {
				started.resolve();
				await release.promise;
			}
		});
		const prompt = session.prompt("continue the task");
		try {
			await started.promise;
			expect(session.isCompacting).toBe(true);
			session.abortCompaction();
		} finally {
			release.resolve();
		}
		await prompt;
		await session.waitForIdle();
		expect(events).toMatchObject([
			{ type: "auto_compaction_start" },
			{ type: "auto_compaction_end", aborted: true, willRetry: false },
		]);
		expect(events).toHaveLength(2);
		expect(boundaries(manager)).toHaveLength(0);
		expect(session.isCompacting).toBe(false);
	});
	it("does not repeatedly roll over a tool loop when fixed context exceeds the recovery band", async () => {
		const mock = createMockModel({
			contextWindow: 200_000,
			responses: [
				{ content: [{ type: "toolCall", name: "context_notes", arguments: {} }], usage: { input: 190_000 } },
				{ content: [{ type: "toolCall", name: "context_notes", arguments: {} }], usage: { input: 190_000 } },
				{ content: [{ type: "toolCall", name: "context_notes", arguments: {} }], usage: { input: 190_000 } },
				{ content: ["done"] },
				{ content: [{ type: "toolCall", name: "context_notes", arguments: {} }], usage: { input: 190_000 } },
				{ content: ["done again"] },
			],
		});
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([mock.model]);
		const fixedPrompt = "fixed context ".repeat(100_000);
		const { session, agent, manager } = setup({
			model: mock.model,
			streamFn: mock.stream,
			convertToLlm,
			messages: [],
			systemPrompt: [fixedPrompt],
			overrides: {
				"compaction.thresholdTokens": 100_000,
				"compaction.midTurnEnabled": true,
				"compaction.autoContinue": false,
			},
		});
		const notices: string[] = [];
		session.subscribe(event => {
			if (event.type === "notice") notices.push(event.message);
		});
		await session.prompt("Continue the assignment across three tool calls.");
		expect(mock.calls).toHaveLength(4);
		expect(boundaries(manager)).toHaveLength(0);
		expect(notices.filter(message => message.includes("cannot create headroom"))).toHaveLength(1);

		const previousSessionId = manager.getSessionId();
		expect(await session.newSession()).toBe(true);
		expect(manager.getSessionId()).not.toBe(previousSessionId);
		agent.setSystemPrompt([fixedPrompt]);
		await session.prompt("Continue the next assignment.");
		expect(mock.calls).toHaveLength(6);
		expect(boundaries(manager)).toHaveLength(0);
		expect(notices.filter(message => message.includes("cannot create headroom"))).toHaveLength(2);
	});

	it("keeps exact earlier requirements and the latest notebook through three real rollover boundaries", async () => {
		const initialRequest = "preserve the release-blocking migration";
		const latest = "Latest durable notebook: retry only after migration backup.";
		const first = [user(initialRequest), assistant("first result"), user("second task"), assistant("second result")];
		const { session, manager, agent, readTool, contextNotes } = setup({ messages: first });
		await session.compact();
		await contextNotes.execute("note-first", { text: "First rollover notebook." });
		for (const [turn, text] of [
			[2, "Second rollover notebook."],
			[3, latest],
		] as const) {
			const added = [user(`task ${turn}a`), assistant("result A"), user(`task ${turn}b`), assistant("result B")];
			for (const message of added) manager.appendMessage(message);
			agent.replaceMessages([...agent.state.messages, ...added]);
			if (turn === 3) await contextNotes.execute(`note-${turn}`, { text });
			await session.compact();
			if (turn === 2) await contextNotes.execute(`note-${turn}`, { text });
		}
		const persisted = boundaries(manager);
		expect(persisted).toHaveLength(3);
		for (const entry of persisted)
			expect(entry.details).toEqual({ kind: "experimental-context-rollover", version: 1 });
		expect(manager.getEntries().filter(entry => entry.type === "message")).toHaveLength(12);

		const history = await readTool.execute("retrieve-earliest-requirement", { path: "history://current/full" });
		const historyText = history.content.find(content => content.type === "text");
		if (historyText?.type !== "text") throw new Error("Expected full history text");
		expect(historyText.text).toContain(initialRequest);

		expect(getContextNotes(manager.getBranch())?.text).toBe(latest);
		const notebook = agent.state.messages.find(
			message => message.role === "custom" && message.customType === CONTEXT_NOTES_ENTRY_TYPE,
		);
		if (notebook?.role !== "custom") throw new Error("Expected persisted context notebook");
		expect(notebook.content).toContain(latest);
	});

	it("consumes a new context request only after every tool result in its batch is journaled", async () => {
		let observedContext = "";
		let providerCalls = 0;
		const { session, manager } = setup({
			overrides: { "compaction.keepRecentTokens": 512 },
			convertToLlm,
			streamFn: (_model, context) => {
				if (++providerCalls === 1)
					return response(
						[
							{
								type: "toolCall",
								id: "batch-notes",
								name: "context_notes",
								arguments: { text: "Notebook saved with the request." },
							},
							{ type: "toolCall", id: "batch-rollover", name: "new_context", arguments: {} },
						],
						"toolUse",
					);
				observedContext = JSON.stringify(context.messages);
				return response([{ type: "text", text: "Rollover completed after the tool batch." }], "stop");
			},
		});

		await session.prompt("save the notebook and roll over");

		const branch = manager.getBranch();
		expect(
			branch.filter(
				entry => entry.type === "message" && entry.message.role === "toolResult" && entry.message.isError,
			),
		).toEqual([]);
		const compactionIndex = branch.findIndex(entry => entry.type === "compaction");
		const batchToolResultIndexes = branch
			.map((entry, index) => ({ entry, index }))
			.filter(
				({ entry }) =>
					entry.type === "message" &&
					entry.message.role === "toolResult" &&
					(entry.message.toolCallId === "batch-notes" || entry.message.toolCallId === "batch-rollover"),
			)
			.map(({ index }) => index);
		expect(providerCalls).toBe(2);
		expect(batchToolResultIndexes).toHaveLength(2);
		expect(compactionIndex).toBeGreaterThan(Math.max(...batchToolResultIndexes));
		expect(getContextNotes(branch)?.text).toBe("Notebook saved with the request.");
		expect(observedContext).toContain("history://current/full");
		expect(observedContext).toContain("Notebook saved with the request.");
	});

	it.each([true, false])("explicit rollover with Auto-Compact disabled (requested=%s)", async requested => {
		let calls = 0;
		const { session, manager } = setup({
			overrides: { "compaction.enabled": false, "compaction.keepRecentTokens": 512 },
			convertToLlm,
			streamFn: () =>
				++calls === 1 && requested
					? response([{ type: "toolCall", id: "rollover-one", name: "new_context", arguments: {} }], "toolUse")
					: response([{ type: "text", text: "Rollover acknowledged." }], "stop"),
		});
		await session.prompt("Ship the audit; keep the interface stable.");
		await session.waitForIdle();
		expect(calls).toBe(requested ? 2 : 1);
		expect(boundaries(manager).map(entry => entry.details)).toEqual(
			requested ? [{ kind: "experimental-context-rollover", version: 1 }] : [],
		);
	});

	it("retains a user-invoked skill prompt across rollover instead of an older ordinary request", async () => {
		const seed = [
			user("plain earlier request"),
			assistant("work in progress ".repeat(512)),
			createCustomMessage(
				SKILL_PROMPT_MESSAGE_TYPE,
				"Run the deployment audit skill and report findings.",
				true,
				undefined,
				new Date().toISOString(),
				"user",
			),
			assistant("skill finished"),
		];
		const { session } = setup({ messages: seed });
		await session.compact();
		const messages = session.agent.state.messages;
		const serialized = JSON.stringify(messages);
		expect(
			messages.filter(
				message =>
					message.role === "custom" &&
					(message as { customType?: string }).customType === SKILL_PROMPT_MESSAGE_TYPE,
			),
		).toHaveLength(1);
		expect(serialized).toContain("Run the deployment audit skill and report findings.");
		expect(serialized).not.toContain("plain earlier request");
	});

	it("counts the injected notebook and retained request in the persisted rollover tokensAfter", async () => {
		const { session, agent, manager, contextNotes } = setup({ messages: history(128) });
		const notebookText = `Durable notebook:\n${"- task state entry line. ".repeat(64)}`;
		await contextNotes.execute("save-notebook", { text: notebookText });
		await session.compact();
		const entry = manager
			.getEntries()
			.find((candidate): candidate is CompactionEntry => candidate.type === "compaction");
		if (!entry) throw new Error("Expected a rollover boundary");
		const expected =
			computeNonMessageTokens(session, agent.tokenizer, session.settings.revision) +
			agent.tokenizer.countMessages(convertToLlm(manager.buildSessionContext().messages));
		expect(entry.tokensAfter).toBe(expected);
		expect(entry.tokensAfter).toBeGreaterThan(agent.tokenizer.countMessages(manager.buildSessionContext().messages));
	});

	it("skips built-in remote memory recall during local rollover while preserving the boundary", async () => {
		const recallSpy = vi.spyOn(mnemopiBackend, "preCompactionContext").mockResolvedValue("recalled context");
		const { session, manager } = setup({ overrides: { "memory.backend": "mnemopi" } });
		await session.compact();
		expect(recallSpy).not.toHaveBeenCalled();
		expect(boundaries(manager)).toHaveLength(1);
	});

	it("commits no boundary when the run aborts mid-rollover while the compaction hook is parked", async () => {
		using tempDir = TempDir.createSync("pi-experimental-abort-");
		const manager = SessionManager.inMemory(tempDir.path());
		const enteredHook = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const extensionRunner = await compactionHook(manager, tempDir.path(), async () => {
			enteredHook.resolve();
			await release.promise;
		});
		const { session } = setup({ manager, extensionRunner });
		const compacted = session.compact();
		await enteredHook.promise;
		session.abort();
		release.resolve();
		await expect(compacted).rejects.toThrow(CompactionCancelledError);
		expect(boundaries(manager)).toHaveLength(0);
	});

	it.each([
		{
			kind: "non-message (#20063)",
			rollsOver: true,
			append: (manager: SessionManager) => {
				manager.appendModeChange("goal", { goal: "racemode" });
			},
		},
		{
			kind: "transcript message",
			rollsOver: false,
			append: (manager: SessionManager) => {
				manager.appendMessage(user("a message that must survive the boundary"));
			},
		},
	])("handles $kind writes during the compaction hook", async ({ rollsOver, append }) => {
		using hookDir = TempDir.createSync("pi-experimental-rollover-hook-");
		const { session, manager } = await createRolloverSession(undefined, true, {
			cwd: hookDir.path(),
			callback: append,
		});
		const events = observe(session);
		await session.prompt("Implement the task.");
		await session.waitForIdle();
		expect(boundaries(manager)).toHaveLength(rollsOver ? 1 : 0);
		if (rollsOver) {
			expect(events.some(event => event.type === "auto_compaction_end" && event.skipped)).toBe(false);
			expect(events.some(event => event.type === "notice")).toBe(false);
		} else {
			expect(events.some(event => event.type === "notice" && event.source === "compaction")).toBe(true);
		}
	});
});
