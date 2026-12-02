import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent, CompactionCancelledError, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, UserMessage } from "@oh-my-pi/pi-ai";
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

	async function createRolloverSession(
		input?:
			| MockResponse[]
			| {
					/** Runs inside a `session_before_compact` hook, with the live session manager. */
					sessionBeforeCompact?: (manager: SessionManager) => void | Promise<void>;
			  },
		autoCompaction = true,
	) {
		const responses = Array.isArray(input) ? input : undefined;
		const options = Array.isArray(input) ? undefined : input;
		const mock = createMockModel({
			responses: responses ?? [
				{
					content: ["Working on the task. ".repeat(100), { type: "toolCall", name: "new_context", arguments: {} }],
				},
				{ content: ["done"] },
			],
		});
		const manager = SessionManager.inMemory();
		const history = [user("old task"), assistant("old result")];
		for (const message of history) manager.appendMessage(message);
		const settings = Settings.isolated({
			"compaction.experimentalContextManagement": true,
			"compaction.enabled": autoCompaction,
			"compaction.keepRecentTokens": 128,
			"compaction.midTurnEnabled": false,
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
		const tools: Tool[] = [
			new ReadTool(toolSession),
			new GrepTool(toolSession),
			new ContextNotesTool(toolSession),
			new NewContextTool(toolSession),
		];
		const agent = new Agent({
			initialState: { model: mock.model, systemPrompt: ["test"], tools, messages: history },
			getApiKey: () => "test-key",
			convertToLlm,
			streamFn: mock.stream,
		});
		let extensionRunner: ExtensionRunner | undefined;
		let hookTempDir: TempDir | undefined;
		if (options?.sessionBeforeCompact) {
			const hook = options.sessionBeforeCompact;
			hookTempDir = TempDir.createSync("@pi-experimental-rollover-hook-");
			const runtime = new ExtensionRuntime();
			const extension = await loadExtensionFromFactory(
				pi => {
					pi.on("session_before_compact", async () => {
						await hook(manager);
						return {};
					});
				},
				hookTempDir.path(),
				new EventBus(),
				runtime,
				"experimental-rollover-hook",
			);
			extensionRunner = new ExtensionRunner([extension], runtime, hookTempDir.path(), manager, modelRegistry);
		}
		session = new AgentSession({
			agent,
			sessionManager: manager,
			settings,
			modelRegistry,
			toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
			builtInToolNames: BUILTIN_TOOL_NAMES,
			extensionRunner,
		});
		await session.setActiveToolsByName(tools.map(tool => tool.name));
		return { session, manager, mock, hookTempDir };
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

	it("rolls over once on new_context below the automatic threshold", async () => {
		const { session, manager, mock } = await createRolloverSession();
		const events: AgentSessionEvent[] = [];
		session.subscribe(event => {
			events.push(event);
		});
		const request = "Implement the task; preserve the public API and do not deploy.";
		await session.prompt(request);
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(2);
		expect(mock.calls[0].context.tools?.some(tool => tool.name === "new_context")).toBe(true);
		expect(manager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(1);
		expect(events.filter(event => event.type === "auto_compaction_start")).toHaveLength(1);
		expect(events.filter(event => event.type === "auto_compaction_end")).toMatchObject([
			{ aborted: false, willRetry: false },
		]);
		expect(
			mock.calls[1].context.messages.filter(
				message => message.role === "user" && JSON.stringify(message.content).includes(request),
			),
		).toHaveLength(1);
		expect(
			mock.calls[1].context.messages.some(message => message.role === "user" && message.content === "old task"),
		).toBe(false);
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

	it("retains the latest request through successive rollovers and context reconstruction without notes", async () => {
		const { session, manager, mock } = await createRolloverSession();
		const request = "Keep the API compatible; implement this task without deploying.";
		await session.prompt(request);
		await session.waitForIdle();
		const moreWork = assistant("More progress on the same task. ".repeat(100));
		manager.appendMessage(moreWork);
		session.agent.replaceMessages([...session.agent.state.messages, moreWork]);
		await session.compact();
		expect(manager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(2);
		expect(mock.calls).toHaveLength(2);
		expect(
			session.agent.state.messages.filter(
				message => message.role === "user" && JSON.stringify(message.content).includes(request),
			),
		).toHaveLength(1);
		const rebuilt = manager.buildSessionContext().messages;
		expect(
			rebuilt.filter(message => message.role === "user" && JSON.stringify(message.content).includes(request)),
		).toHaveLength(1);
	});

	it("retains a newer idle parent assignment instead of an older streaming parent steer", () => {
		const manager = SessionManager.inMemory();
		appendIdleIrcRolloverScenario(manager, true);

		const rebuilt = JSON.stringify(manager.buildSessionContext().messages);
		expect(rebuilt).toContain(IDLE_IRC_ASSIGNMENT);
		expect(rebuilt).not.toContain(STREAMING_PARENT_ASSIGNMENT);
	});

	it("does not elevate newer peer IRC above the latest user request", () => {
		const manager = SessionManager.inMemory();
		appendIdleIrcRolloverScenario(manager, false);

		const rebuilt = JSON.stringify(manager.buildSessionContext().messages);
		expect(rebuilt).toContain(STREAMING_PARENT_ASSIGNMENT);
		expect(rebuilt).not.toContain(IDLE_IRC_ASSIGNMENT);
	});

	it("retains an idle parent assignment through repeated rollover and resume from the journal", async () => {
		using tempDir = TempDir.createSync("@pi-parent-irc-rollover-");
		const sessionDir = path.join(tempDir.path(), "sessions");
		const manager = SessionManager.create(tempDir.path(), sessionDir);
		appendIdleIrcRolloverScenario(manager, true);
		const nextFirstKeptEntryId = manager.appendMessage(assistant("More work on assignment B."));
		manager.appendCompaction("Second context rollover", undefined, nextFirstKeptEntryId, 50, {
			details: { kind: "experimental-context-rollover", version: 1 },
		});
		await manager.ensureOnDisk();
		const sessionFile = manager.getSessionFile();
		if (!sessionFile) throw new Error("Expected persisted rollover session");

		const repeated = JSON.stringify(manager.buildSessionContext().messages);
		expect(repeated).toContain(IDLE_IRC_ASSIGNMENT);
		expect(repeated).not.toContain(STREAMING_PARENT_ASSIGNMENT);

		const resumed = await SessionManager.open(sessionFile, sessionDir);
		try {
			const rebuilt = JSON.stringify(resumed.buildSessionContext().messages);
			expect(rebuilt).toContain(IDLE_IRC_ASSIGNMENT);
			expect(rebuilt).not.toContain(STREAMING_PARENT_ASSIGNMENT);
		} finally {
			await resumed.close();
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
		expect(manager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(0);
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
		const manager = SessionManager.inMemory();
		const settings = Settings.isolated({
			"compaction.experimentalContextManagement": true,
			"compaction.thresholdTokens": 100_000,
			"compaction.keepRecentTokens": 1,
			"compaction.midTurnEnabled": true,
			"compaction.autoContinue": false,
		});
		const { tools } = createRolloverTools(manager, settings);
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: {
				model: mock.model,
				systemPrompt: [fixedPrompt],
				tools,
				messages: [],
			},
			convertToLlm,
			streamFn: mock.stream,
		});
		session = new AgentSession({
			agent,
			sessionManager: manager,
			settings,
			modelRegistry,
			toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
			builtInToolNames: BUILTIN_TOOL_NAMES,
		});
		const notices: string[] = [];
		session.subscribe(event => {
			if (event.type === "notice") notices.push(event.message);
		});
		await session.prompt("Continue the assignment across three tool calls.");
		expect(mock.calls).toHaveLength(4);
		expect(manager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(0);
		expect(notices.filter(message => message.includes("cannot create headroom"))).toHaveLength(1);

		const previousSessionId = manager.getSessionId();
		expect(await session.newSession()).toBe(true);
		expect(manager.getSessionId()).not.toBe(previousSessionId);
		agent.setSystemPrompt([fixedPrompt]);
		await session.prompt("Continue the next assignment.");
		expect(mock.calls).toHaveLength(6);
		expect(manager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(0);
		expect(notices.filter(message => message.includes("cannot create headroom"))).toHaveLength(2);
	});

	it("keeps exact earlier requirements and the latest notebook through three real rollover boundaries", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled model");
		const manager = SessionManager.inMemory();
		const first = [
			user("earliest requirement: preserve the release-blocking migration."),
			assistant("first result"),
			user("second task"),
			assistant("second result"),
		];
		for (const message of first) manager.appendMessage(message);
		const settings = Settings.isolated({
			"compaction.experimentalContextManagement": true,
			"compaction.keepRecentTokens": 1,
		});
		const toolSession: ToolSession = {
			cwd: process.cwd(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionId: () => manager.getSessionId(),
			getSessionSpawns: () => "*",
			sessionManager: manager,
			settings,
		};
		const notesTool = new ContextNotesTool(toolSession);
		const readTool = new ReadTool(toolSession);
		const tools: Tool[] = [readTool, new GrepTool(toolSession), notesTool, new NewContextTool(toolSession)];
		const toolRegistry = new Map<string, AgentTool>(tools.map(tool => [tool.name, tool]));
		const agent = new Agent({
			initialState: { model, systemPrompt: ["test"], tools, messages: first },
		});
		session = new AgentSession({
			agent,
			sessionManager: manager,
			settings,
			modelRegistry,
			toolRegistry,
			builtInToolNames: BUILTIN_TOOL_NAMES,
		});

		await session.compact();
		await notesTool.execute("notebook-one", { text: "First rollover notebook." });
		const second = [user("third task"), assistant("third result"), user("fourth task"), assistant("fourth result")];
		for (const message of second) manager.appendMessage(message);
		agent.replaceMessages([...agent.state.messages, ...second]);
		await session.compact();
		await notesTool.execute("notebook-two", { text: "Second rollover notebook." });
		const third = [user("fifth task"), assistant("fifth result"), user("sixth task"), assistant("sixth result")];
		for (const message of third) manager.appendMessage(message);
		agent.replaceMessages([...agent.state.messages, ...third]);
		await notesTool.execute("notebook-latest", {
			text: "Latest durable notebook: retry only after migration backup.",
		});
		await session.compact();

		const boundaries = manager.getEntries().filter((entry): entry is CompactionEntry => entry.type === "compaction");
		expect(boundaries.map(entry => entry.details)).toEqual([
			{ kind: "experimental-context-rollover", version: 1 },
			{ kind: "experimental-context-rollover", version: 1 },
			{ kind: "experimental-context-rollover", version: 1 },
		]);
		expect(manager.getEntries().filter(entry => entry.type === "message")).toHaveLength(
			first.length + second.length + third.length,
		);

		const history = await readTool.execute("retrieve-earliest-requirement", { path: "history://current/full" });
		const historyText = history.content.find(content => content.type === "text");
		if (historyText?.type !== "text") throw new Error("Expected full history text");
		expect(historyText.text).toContain("earliest requirement: preserve the release-blocking migration.");

		expect(getContextNotes(manager.getBranch())?.text).toBe(
			"Latest durable notebook: retry only after migration backup.",
		);
		const notebook = agent.state.messages.find(
			message => message.role === "custom" && message.customType === CONTEXT_NOTES_ENTRY_TYPE,
		);
		if (notebook?.role !== "custom") throw new Error("Expected persisted context notebook");
		expect(notebook.content).toContain("Latest durable notebook: retry only after migration backup.");
	});

	it("consumes a new context request only after every tool result in its batch is journaled", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled model");
		const manager = SessionManager.inMemory();
		const seed = [
			user("first task"),
			assistant("first result ".repeat(512)),
			user("second task"),
			assistant("second result"),
		];
		for (const message of seed) manager.appendMessage(message);
		const settings = Settings.isolated({
			"compaction.experimentalContextManagement": true,
			"compaction.keepRecentTokens": 512,
		});
		const toolSession: ToolSession = {
			cwd: process.cwd(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionId: () => manager.getSessionId(),
			getSessionSpawns: () => "*",
			sessionManager: manager,
			settings,
		};
		const contextNotes = new ContextNotesTool(toolSession);
		const newContext = new NewContextTool(toolSession);
		const tools: Tool[] = [new ReadTool(toolSession), new GrepTool(toolSession), contextNotes, newContext];
		const observedContexts: string[] = [];
		let providerCalls = 0;
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["test"], tools, messages: seed },
			convertToLlm,
			streamFn: (_model, context) => {
				providerCalls++;
				if (providerCalls === 2) observedContexts.push(JSON.stringify(context.messages));
				const reason = providerCalls === 1 ? "toolUse" : "stop";
				const message = assistant("Rollover completed after the tool batch.");
				message.stopReason = reason;
				if (reason === "toolUse") {
					message.content = [
						{
							type: "toolCall",
							id: "batch-notes",
							name: "context_notes",
							arguments: { text: "Notebook saved with the request." },
						},
						{ type: "toolCall", id: "batch-rollover", name: "new_context", arguments: {} },
					];
				}
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					stream.push({ type: "start", partial: message });
					stream.push({ type: "done", reason, message });
				});
				return stream;
			},
		});
		session = new AgentSession({
			agent,
			sessionManager: manager,
			settings,
			modelRegistry,
			toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
			builtInToolNames: BUILTIN_TOOL_NAMES,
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
		expect(observedContexts.join("\n")).toContain("history://current/full");
		expect(observedContexts.join("\n")).toContain("Notebook saved with the request.");
	});

	async function createExplicitRolloverSession(settingsOverrides: Record<string, unknown>, withRolloverCall: boolean) {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled model");
		const manager = SessionManager.inMemory();
		const history = [
			user("old task"),
			assistant("old result ".repeat(512)),
			user("middle task"),
			assistant("middle result ".repeat(64)),
		];
		for (const message of history) manager.appendMessage(message);
		const settings = Settings.isolated({
			"compaction.experimentalContextManagement": true,
			"compaction.keepRecentTokens": 512,
			...settingsOverrides,
		});
		const toolSession: ToolSession = {
			cwd: process.cwd(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionId: () => manager.getSessionId(),
			getSessionSpawns: () => "*",
			sessionManager: manager,
			settings,
		};
		const tools: Tool[] = [
			new ReadTool(toolSession),
			new GrepTool(toolSession),
			new ContextNotesTool(toolSession),
			new NewContextTool(toolSession),
		];
		let providerCalls = 0;
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["test"], tools, messages: history },
			convertToLlm,
			streamFn: (_model, _context) => {
				providerCalls++;
				const reason = providerCalls === 1 && withRolloverCall ? "toolUse" : "stop";
				const message = assistant("Rollover acknowledged.");
				message.stopReason = reason;
				if (reason === "toolUse") {
					message.content = [{ type: "toolCall", id: "rollover-one", name: "new_context", arguments: {} }];
				}
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					stream.push({ type: "start", partial: message });
					stream.push({ type: "done", reason, message });
				});
				return stream;
			},
		});
		const rolloverSession = new AgentSession({
			agent,
			sessionManager: manager,
			settings,
			modelRegistry,
			toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
			builtInToolNames: BUILTIN_TOOL_NAMES,
		});
		return { rolloverSession, manager, agent, providerCalls: () => providerCalls };
	}

	it("commits an explicit rollover with Auto-Compact disabled and stays inert without a request", async () => {
		const first = await createExplicitRolloverSession({ "compaction.enabled": false }, true);
		session = first.rolloverSession;
		const request = "Ship the audit; keep the interface stable.";
		await first.rolloverSession.prompt(request);
		await first.rolloverSession.waitForIdle();
		expect(first.providerCalls()).toBe(2);
		const boundaries = first.manager
			.getEntries()
			.filter((entry): entry is CompactionEntry => entry.type === "compaction");
		expect(boundaries).toHaveLength(1);
		expect(boundaries[0]?.details).toEqual({ kind: "experimental-context-rollover", version: 1 });

		await first.rolloverSession.dispose();
		session = undefined;
		const second = await createExplicitRolloverSession({ "compaction.enabled": false }, false);
		session = second.rolloverSession;
		await second.rolloverSession.prompt("Continue without rolling over.");
		await second.rolloverSession.waitForIdle();
		expect(second.providerCalls()).toBe(1);
		expect(second.manager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(0);
	});

	function createRolloverTools(manager: SessionManager, settings: Settings) {
		const toolSession: ToolSession = {
			cwd: process.cwd(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionId: () => manager.getSessionId(),
			getSessionSpawns: () => "*",
			sessionManager: manager,
			settings,
		};
		const contextNotes = new ContextNotesTool(toolSession);
		const tools: Tool[] = [
			new ReadTool(toolSession),
			new GrepTool(toolSession),
			contextNotes,
			new NewContextTool(toolSession),
		];
		return { tools, contextNotes };
	}

	it("retains a user-invoked skill prompt across rollover instead of an older ordinary request", async () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled model");
		const manager = SessionManager.inMemory();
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
		for (const message of seed) manager.appendMessage(message);
		const settings = Settings.isolated({
			"compaction.experimentalContextManagement": true,
			"compaction.keepRecentTokens": 1,
		});
		const { tools } = createRolloverTools(manager, settings);
		const agent = new Agent({ initialState: { model, systemPrompt: ["test"], messages: seed, tools } });
		session = new AgentSession({
			agent,
			sessionManager: manager,
			settings,
			modelRegistry,
			toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
			builtInToolNames: BUILTIN_TOOL_NAMES,
		});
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
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected bundled model");
		const manager = SessionManager.inMemory();
		const seed = [
			user("first task"),
			assistant("first result ".repeat(128)),
			user("second task"),
			assistant("second result"),
		];
		for (const message of seed) manager.appendMessage(message);
		const settings = Settings.isolated({
			"compaction.experimentalContextManagement": true,
			"compaction.keepRecentTokens": 1,
		});
		const { tools, contextNotes } = createRolloverTools(manager, settings);
		const agent = new Agent({
			initialState: { model, systemPrompt: ["test"], messages: seed, tools },
		});
		session = new AgentSession({
			agent,
			sessionManager: manager,
			settings,
			modelRegistry,
			toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
			builtInToolNames: BUILTIN_TOOL_NAMES,
		});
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
		try {
			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected bundled model");
			const manager = SessionManager.inMemory();
			const seed = [
				user("first task"),
				assistant("first result ".repeat(512)),
				user("second task"),
				assistant("second result"),
			];
			for (const message of seed) manager.appendMessage(message);
			const settings = Settings.isolated({
				"compaction.experimentalContextManagement": true,
				"compaction.keepRecentTokens": 1,
				"memory.backend": "mnemopi",
			});
			const { tools } = createRolloverTools(manager, settings);
			const agent = new Agent({ initialState: { model, systemPrompt: ["test"], messages: seed, tools } });
			session = new AgentSession({
				agent,
				sessionManager: manager,
				settings,
				modelRegistry,
				toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
				builtInToolNames: BUILTIN_TOOL_NAMES,
			});
			await session.compact();
			expect(recallSpy).not.toHaveBeenCalled();
			expect(manager.getEntries().filter(candidate => candidate.type === "compaction")).toHaveLength(1);
		} finally {
			recallSpy.mockRestore();
		}
	});

	it("commits no boundary when the run aborts mid-rollover while the compaction hook is parked", async () => {
		const tempDir = TempDir.createSync("@pi-experimental-abort-");
		try {
			const model = getBundledModel("anthropic", "claude-sonnet-4-5");
			if (!model) throw new Error("Expected bundled model");
			const manager = SessionManager.inMemory(tempDir.path());
			const seed = [
				user("first task"),
				assistant("first result ".repeat(512)),
				user("second task"),
				assistant("second result"),
			];
			for (const message of seed) manager.appendMessage(message);
			const settings = Settings.isolated({
				"compaction.experimentalContextManagement": true,
				"compaction.keepRecentTokens": 1,
			});
			const enteredHook = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const runtime = new ExtensionRuntime();
			const extension = await loadExtensionFromFactory(
				pi => {
					pi.on("session_before_compact", async () => {
						enteredHook.resolve();
						await release.promise;
						return {};
					});
				},
				tempDir.path(),
				new EventBus(),
				runtime,
				"experimental-abort",
			);
			const extensionRunner = new ExtensionRunner([extension], runtime, tempDir.path(), manager, modelRegistry);
			const { tools } = createRolloverTools(manager, settings);
			const agent = new Agent({ initialState: { model, systemPrompt: ["test"], messages: seed, tools } });
			session = new AgentSession({
				agent,
				sessionManager: manager,
				settings,
				modelRegistry,
				toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
				builtInToolNames: BUILTIN_TOOL_NAMES,
				extensionRunner,
			});
			const compacted = session.compact();
			await enteredHook.promise;
			session.abort();
			release.resolve();
			await expect(compacted).rejects.toThrow(CompactionCancelledError);
			expect(manager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(0);
		} finally {
			tempDir.removeSync();
		}
	});

	it("commits the explicit rollover when a non-message entry races the leaf guard (#20063)", async () => {
		const {
			session: rolloverSession,
			manager,
			hookTempDir,
		} = await createRolloverSession({
			sessionBeforeCompact: racingManager => {
				// Mirrors the goal runtime's usage bookkeeping: a fire-and-forget
				// non-message append landing between the new_context tool result
				// and the compaction commit.
				racingManager.appendModeChange("goal", { goal: "racemode" });
			},
		});
		try {
			const events: AgentSessionEvent[] = [];
			rolloverSession.subscribe(event => {
				events.push(event);
			});
			await rolloverSession.prompt("Implement the task.");
			await rolloverSession.waitForIdle();

			expect(manager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(1);
			expect(events.filter(event => event.type === "auto_compaction_end" && event.skipped)).toHaveLength(0);
			expect(events.filter(event => event.type === "notice")).toHaveLength(0);
		} finally {
			hookTempDir?.removeSync();
		}
	});

	it("still drops the explicit rollover when a transcript message races the leaf guard", async () => {
		const {
			session: rolloverSession,
			manager,
			hookTempDir,
		} = await createRolloverSession({
			sessionBeforeCompact: racingManager => {
				racingManager.appendMessage(user("a message that must survive the boundary"));
			},
		});
		try {
			const events: AgentSessionEvent[] = [];
			rolloverSession.subscribe(event => {
				events.push(event);
			});
			await rolloverSession.prompt("Implement the task.");
			await rolloverSession.waitForIdle();

			expect(manager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(0);
			expect(events.some(event => event.type === "notice" && event.source === "compaction")).toBe(true);
		} finally {
			hookTempDir?.removeSync();
		}
	});
});
