import { afterAll, afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { logger, TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";

type RetryStart = Extract<AgentSessionEvent, { type: "auto_retry_start" }>;
type RetryEnd = Extract<AgentSessionEvent, { type: "auto_retry_end" }>;

const activeSessions: AgentSession[] = [];
const sharedDir = TempDir.createSync("pi-empty-stop-guard-shared-");
const sharedAuthStorage = await AuthStorage.create(path.join(sharedDir.path(), "auth.db"));
const sharedModelRegistry = new ModelRegistry(sharedAuthStorage, path.join(sharedDir.path(), "models.yml"));

afterAll(() => {
	sharedAuthStorage.close();
	sharedDir.removeSync();
});

/** Narrowing guard for an `empty-stop attempt discarded` log payload. */
function isEmptyStopDiagnosticRow(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && "dropSeq" in value;
}

afterEach(async () => {
	for (const session of activeSessions.splice(0)) await session.dispose();
	vi.restoreAllMocks();
});

const recordToolSchema = type({ value: "string" });

const RETRY = { "retry.enabled": true, "retry.baseDelayMs": 5, "retry.maxDelayMs": 5_000, "retry.maxRetries": 2 };
const overloaded: MockResponse = { throw: "503 service unavailable: overloaded_error" };
const reply = (text: string): MockResponse => ({ content: [text] });
const recordCall: MockResponse = { content: [{ type: "toolCall", name: "record", arguments: { value: "x" } }] };
const signedThinkingOnlyStop = () =>
	thinkingStop("", {
		content: [{ type: "thinking", thinking: "", thinkingSignature: "reasoning_content" }],
	});
const emptyStop = (usage: MockResponse["usage"] = { output: 0, cacheRead: 100 }): MockResponse => ({
	content: [],
	stopReason: "stop",
	usage,
});
const thinkingStop = (thinking: string, extra: MockResponse = {}): MockResponse => ({
	content: [{ type: "thinking", thinking }],
	stopReason: "stop",
	usage: { output: 1, cacheRead: 100 },
	...extra,
});
const orphanedToolUseStop = () => thinkingStop("I should call a tool next.", { stopReason: "toolUse" });
const thinkingOnlyStop = () => thinkingStop("I should inspect the next file.");
const emptyProviderResponse = (): MockResponse => ({
	content: [{ type: "thinking", thinking: "I finished reasoning but omitted the final answer." }],
	stopReason: "error",
	errorMessage: "Gemini API returned a thought-only response without final output",
});
const times = (count: number, make: () => MockResponse): MockResponse[] => Array.from({ length: count }, make);

async function createHarness(
	responses: MockResponse[],
	options: {
		settings?: Record<string, unknown>;
		extensionRunner?: ExtensionRunner;
		model?: { provider: string; id: string };
		ownedAsyncJobManager?: AsyncJobManager;
	} = {},
) {
	const mock = createMockModel({ ...options.model, responses });
	sharedAuthStorage.keys.setRuntime(mock.provider, "test-key");
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"retry.enabled": false,
		"todo.enabled": false,
		"todo.eager": "default",
		"todo.reminders": false,
		...options.settings,
	});
	settings.setModelRole("default", `${mock.provider}/${mock.id}`);
	const executions: string[] = [];
	const recordTool: AgentTool<typeof recordToolSchema, { value: string }> = {
		name: "record",
		label: "Record",
		description: "Record a value",
		parameters: recordToolSchema,
		async execute(_toolCallId, params) {
			executions.push(params.value);
			return { content: [{ type: "text", text: `recorded:${params.value}` }], details: { value: params.value } };
		},
	};
	const tools = [recordTool as AgentTool];
	const session = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model: mock, systemPrompt: ["Test"], tools, messages: [] },
			convertToLlm,
			streamFn: mock.stream,
		}),
		sessionManager: SessionManager.inMemory(sharedDir.path()),
		settings,
		modelRegistry: sharedModelRegistry,
		toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
		extensionRunner: options.extensionRunner,
		agentId: options.ownedAsyncJobManager ? "Main" : undefined,
		ownedAsyncJobManager: options.ownedAsyncJobManager,
	});
	activeSessions.push(session);
	const retryStarts: RetryStart[] = [];
	const retryEnds: RetryEnd[] = [];
	session.subscribe(event => {
		if (event.type === "auto_retry_start") retryStarts.push(event);
		if (event.type === "auto_retry_end") retryEnds.push(event);
	});
	return {
		session,
		mock,
		executions,
		retryStarts,
		retryEnds,
		messages: () => session.agent.state.messages,
		/** Hidden retry reminders are the only developer messages these sessions produce. */
		reminderCount: () => session.agent.state.messages.filter(message => message.role === "developer").length,
		async run(prompt: string): Promise<void> {
			await withTimeout(session.prompt(prompt), 1_000, "Expected session prompt to settle");
			await session.waitForIdle();
		},
	};
}

function assistantTexts(messages: AgentMessage[]): string[] {
	return messages.flatMap(message =>
		message.role === "assistant" ? message.content.flatMap(block => (block.type === "text" ? [block.text] : [])) : [],
	);
}

/** Assistant turns with neither visible text nor a tool call: what the guard must discard. */
function blankTurns(messages: AgentMessage[]): AgentMessage[] {
	return messages.filter(
		message =>
			message.role === "assistant" &&
			!message.content.some(block => (block.type === "text" ? block.text.trim() : block.type === "toolCall")),
	);
}

function branchMessages(session: AgentSession): AgentMessage[] {
	return session.sessionManager.getBranch().flatMap(entry => (entry.type === "message" ? [entry.message] : []));
}

/** No blank turn survives in live state, the active branch, or the physical journal (reload rebuilds from its last entry). */
function expectNoBlankTurns(session: AgentSession): void {
	const journal = session.sessionManager
		.getEntries()
		.flatMap(entry => (entry.type === "message" ? [entry.message] : []));
	for (const messages of [session.agent.state.messages, branchMessages(session), journal]) {
		expect(blankTurns(messages)).toEqual([]);
	}
}

const discardMarker = { type: "branch_summary", summary: "", details: { kind: "discarded-entry-branch" } };

describe("AgentSession empty stop guard", () => {
	it.each([
		["an empty assistant stop", () => emptyStop()],
		["a tool-use stop that has no tool call or text", orphanedToolUseStop],
		["a stop that only contains thinking", thinkingOnlyStop],
		["a stop that only contains signed thinking", signedThinkingOnlyStop],
		["a provider empty (thought-only error) response", emptyProviderResponse],
	])("retries %s after a tool result and removes it durably", async (_, blankStop) => {
		const h = await createHarness([recordCall, blankStop(), reply("finished after retry")]);

		await h.run("record alpha");

		expect(h.mock.calls).toHaveLength(3);
		expect(h.executions).toEqual(["x"]);
		expect(assistantTexts(h.messages())).toEqual(["finished after retry"]);
		expect(h.reminderCount()).toBe(1);
		expectNoBlankTurns(h.session);
	});

	it.each([
		// Billed like a real turn: a surviving stop would anchor the next context estimate at 172k tokens.
		[
			"empty",
			() => emptyStop({ input: 172_000, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 172_001 }),
			"empty stop",
		],
		["orphaned tool-use", orphanedToolUseStop, "reasoning-only stop"],
		["provider-empty", emptyProviderResponse, "no final output"],
	])("caps %s retries at three, durably discarding the final turn", async (_, blankStop, finalError) => {
		// Generic retries stay enabled: the cap must not consume them.
		mockSchedulerWaitWithClock();
		const h = await createHarness([recordCall, ...times(4, blankStop)], { settings: RETRY });

		await h.run("record beta");

		expect(h.mock.calls).toHaveLength(5);
		expect(h.reminderCount()).toBe(3);
		expectNoBlankTurns(h.session);
		// The marker durably selects the discarded turn's parent, so reload cannot reactivate it.
		expect(h.session.sessionManager.getEntries().at(-1)).toMatchObject(discardMarker);
		expect(h.session.getContextUsage()?.tokens).toBeLessThan(10_000);
		expect(h.retryStarts).toEqual([]);
		expect(h.retryEnds).toEqual([expect.objectContaining({ success: false, attempt: 3 })]);
		expect(h.retryEnds[0]?.finalError).toContain(finalError);
		expect([h.session.isRetrying, h.session.retryAttempt]).toEqual([false, 0]);

		h.mock.push(reply("fresh final answer"));
		await h.run("continue");

		expect(h.mock.calls).toHaveLength(6);
		expect(h.retryEnds).toHaveLength(1);
		expect(assistantTexts(h.messages())).toContain("fresh final answer");
	});

	it("does not revive capped empty responses through pending todo reminders", async () => {
		const h = await createHarness([...times(4, emptyStop), reply("Which task should I resume?")], {
			settings: { "todo.enabled": true, "todo.reminders": true, "todo.remindersMax": 3 },
		});
		h.session.setTodoPhases([
			{ name: "Work", tasks: [{ content: "Finish the pending change", status: "in_progress" }] },
		]);
		const todoReminders: AgentSessionEvent[] = [];
		h.session.subscribe(event => {
			if (event.type === "todo_reminder") todoReminders.push(event);
		});

		await h.run("continue the pending task");

		expect(h.mock.calls).toHaveLength(4);
		expect(h.retryEnds).toEqual([expect.objectContaining({ success: false, attempt: 3 })]);
		expect(todoReminders).toEqual([]);

		await h.run("I am ready to resume");
		expect(h.mock.calls).toHaveLength(5);
	});

	it("discards the capped empty stop durably without waiting on a stalled message_end hook", async () => {
		const releaseMessageEnd = Promise.withResolvers<void>();
		const finalMessageEndEntered = Promise.withResolvers<void>();
		let assistantMessageEnds = 0;
		const extensionRunner = {
			hasHandlers: vi.fn((eventType: string) => eventType === "message_end"),
			emitBeforeAgentStart: vi.fn(async () => undefined),
			emit: vi.fn(async (event: { type: string; message?: AgentMessage }) => {
				if (event.type === "message_end" && event.message?.role === "assistant" && ++assistantMessageEnds === 4) {
					finalMessageEndEntered.resolve();
					await releaseMessageEnd.promise;
				}
			}),
		} as unknown as ExtensionRunner;
		const { session } = await createHarness(times(4, emptyStop), { extensionRunner });

		// Persistence and the capped-stop cleanup run in emission order and must not be owned by extension
		// listeners: a held message_end hook cannot stall the prompt, and the discard already waited for persistence.
		const prompt = session.prompt("answer while the final hook is held");
		await finalMessageEndEntered.promise;
		await withTimeout(prompt, 2_000, "Prompt stalled behind a held message_end hook");
		expect(blankTurns(branchMessages(session))).toEqual([]);
		expect(session.sessionManager.getEntries().at(-1)).toMatchObject(discardMarker);

		releaseMessageEnd.resolve();
		await session.waitForIdle();
		expect(blankTurns(branchMessages(session))).toEqual([]);
	});

	it("retries an empty stop when a background job wakes the session after the retry cap", async () => {
		const manager = new AsyncJobManager({});
		const h = await createHarness([...times(5, emptyStop), reply("recovered after async wake")], {
			ownedAsyncJobManager: manager,
		});

		await h.run("answer without tools");
		expect(h.mock.calls).toHaveLength(4);
		expect(h.retryEnds).toEqual([expect.objectContaining({ success: false, attempt: 3 })]);

		// Owner-routed delivery starts a new turn without submitting a user prompt.
		manager.register("task", "background work", async () => "job completed", { ownerId: "Main" });
		await manager.waitForOwnerJobs("Main");
		await manager.drainDeliveries({ filter: { ownerId: "Main" } });
		await h.session.waitForRunEnd();

		expect(h.retryEnds).toHaveLength(1);
		expect(h.mock.calls).toHaveLength(6);
		expect(assistantTexts(h.messages())).toContain("recovered after async wake");
	});

	it.each([
		["unknown reasoning usage", 126, undefined, "the reasoning/output split is unknown", true],
		["partial reasoning usage", 126, 42, "42 of them reasoning", true],
		["reasoning-only usage", 126, 126, "126 of them reasoning", false],
		["no billed output", 0, undefined, "the reasoning/output split is unknown", false],
	] as const)("diagnoses capped empty stops with %s", async (_, output, reasoningTokens, split, mayHaveDropped) => {
		const h = await createHarness(times(4, () => emptyStop({ output, cacheRead: 100, reasoningTokens })));
		await h.run("answer without tools");

		expect(h.mock.calls).toHaveLength(4);
		expect(h.retryEnds).toEqual([expect.objectContaining({ success: false, attempt: 3 })]);
		const diagnostic = h.retryEnds[0]?.finalError ?? "";
		expect(diagnostic).toContain("no content blocks at all");
		expect(diagnostic).toContain(`${output} output tokens billed`);
		expect(diagnostic).toContain(split);
		expect(diagnostic.includes("content may have been generated and dropped")).toBe(mayHaveDropped);
		expect(diagnostic).not.toMatch(/\/shake images|content filter/i);
	});

	it("reports content made solely of thinking as reasoning-only without suggesting image cleanup", async () => {
		const h = await createHarness(times(4, thinkingOnlyStop));
		await h.run("think without answering");

		expect(h.mock.calls).toHaveLength(4);
		expect(h.retryEnds).toEqual([expect.objectContaining({ success: false, attempt: 3 })]);
		expect(h.retryEnds[0]?.finalError).toContain("reasoning-only stop");
		expect(h.retryEnds[0]?.finalError).toContain("1 output token billed");
		expect(h.retryEnds[0]?.finalError).not.toContain("/shake images");
	});

	it("ends auto-retry state when empty stop retries hit the cap, then grants a fresh retry budget", async () => {
		mockSchedulerWaitWithClock();
		const h = await createHarness([overloaded, ...times(4, emptyStop)], { settings: RETRY });
		const expectIdleRetryState = () => expect([h.session.isRetrying, h.session.retryAttempt]).toEqual([false, 0]);

		await h.run("recover from transient error");

		expect(h.mock.calls).toHaveLength(5);
		expectIdleRetryState();
		expect(h.retryStarts.map(event => event.attempt)).toEqual([1]);
		expect(h.retryEnds).toEqual([expect.objectContaining({ success: false, attempt: 1 })]);
		expect(h.retryEnds[0]?.finalError).toContain("empty stop");

		h.mock.push(overloaded);
		h.mock.push(reply("fresh retry success"));
		await h.run("recover with fresh retry budget");

		expect(h.mock.calls).toHaveLength(7);
		expect(h.retryStarts.map(event => event.attempt)).toEqual([1, 1]);
		expect(h.retryEnds[1]).toMatchObject({ success: true, attempt: 1 });
		expect(h.retryEnds).toHaveLength(2);
		expectIdleRetryState();
	});

	it("preserves auto-retry budget across empty stop continuations", async () => {
		mockSchedulerWaitWithClock();
		const h = await createHarness([overloaded, emptyStop(), overloaded, overloaded], { settings: RETRY });

		await h.run("recover without replenishing retries");

		expect(h.mock.calls).toHaveLength(4);
		expect(h.retryEnds).toEqual([expect.objectContaining({ success: false, attempt: 2 })]);
		expect(h.session.isRetrying).toBe(false);
		expect(h.reminderCount()).toBe(1);
	});

	it("preserves Codex commentary when discarding a colliding empty final stop", async () => {
		vi.spyOn(Date, "now").mockReturnValue(1_725_287_000_000);
		const commentary = "Codex commentary before the empty final answer.";
		const recovered = "Recovered after the empty final-answer retry.";
		const h = await createHarness([reply(commentary), emptyStop(), reply(recovered)], {
			model: { provider: "openai-codex", id: "gpt-5.5-codex" },
		});

		await h.run("produce commentary");
		// Persisted identity must win regardless of branch enumeration order. The coarse matcher
		// otherwise selects the commentary when it is encountered first.
		const getBranchView = h.session.sessionManager.getBranchView.bind(h.session.sessionManager);
		const branchSpy = vi
			.spyOn(h.session.sessionManager, "getBranchView")
			.mockImplementation(() => getBranchView().slice().reverse());
		await h.session.followUp("continue after commentary");
		await h.session.waitForIdle();
		branchSpy.mockRestore();

		expect(h.mock.calls).toHaveLength(3);
		for (const messages of [h.messages(), branchMessages(h.session)]) {
			expect(assistantTexts(messages)).toEqual([commentary, recovered]);
			expect(blankTurns(messages)).toEqual([]);
		}
	});

	it.each([
		["a normal stop", [reply("already done")], ["already done"]],
		["a tool-use turn", [recordCall, reply("tool path complete")], ["tool path complete"]],
	])("does not retry or discard %s", async (_, responses, texts) => {
		const h = await createHarness([...responses, reply("must not be requested")], {
			settings: { "features.unexpectedStopDetection": "none" },
		});

		await h.run("go");

		expect(h.mock.calls).toHaveLength(responses.length);
		if (responses[0] === recordCall) {
			expect(h.executions).toEqual(["x"]);
			const [call] = h
				.messages()
				.flatMap(message =>
					message.role === "assistant" ? message.content.filter(block => block.type === "toolCall") : [],
				);
			expect(
				h
					.messages()
					.filter(message => message.role === "toolResult")
					.map(result => result.toolCallId),
			).toEqual([call?.id]);
		}
		expect(h.reminderCount()).toBe(0);
		expect(h.messages().at(-1)?.role).toBe("assistant");
		expect(assistantTexts(h.messages())).toEqual(texts);
	});
});

/**
 * What the running agent does with a response: which turns count as an answer.
 * These go through the real `AgentSession` recovery path, not just the
 * diagnostic helper — a predicate test alone cannot show the turn being kept,
 * retried, or discarded.
 */
describe("delivered-output contract", () => {
	it("does not accept whitespace-only text or alternating signed and unsigned reasoning as delivery", async () => {
		const whitespaceOnly = (): MockResponse => ({
			content: [{ type: "text", text: "   \n\t " }],
			stopReason: "stop",
			usage: { output: 40, cacheRead: 100 },
		});
		const h = await createHarness([
			whitespaceOnly(),
			thinkingOnlyStop(),
			signedThinkingOnlyStop(),
			whitespaceOnly(),
			reply("must not be requested"),
		]);

		await h.run("answer with padding");
		expect(h.mock.calls).toHaveLength(4);
		expect(h.reminderCount()).toBe(3);
		expect(h.retryEnds).toEqual([expect.objectContaining({ success: false, attempt: 3 })]);
		expectNoBlankTurns(h.session);
	});

	it("keeps a user-interrupted turn an interruption rather than retrying or discarding it", async () => {
		const h = await createHarness([
			{ content: [{ type: "thinking", thinking: "cut off mid-sen" }], stopReason: "aborted" },
		]);

		await h.run("work until interrupted");
		expect(h.mock.calls).toHaveLength(1);
		expect(h.reminderCount()).toBe(0);
		expect(h.messages().at(-1)).toMatchObject({ role: "assistant", stopReason: "aborted" });
	});

	it("records one correlated evidence row per discarded attempt, including the capped one", async () => {
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
		const debugSpy = vi.spyOn(logger, "debug").mockImplementation(() => undefined);
		try {
			const h = await createHarness(times(4, emptyStop));
			await h.run("answer that never arrives");

			expect(h.mock.calls).toHaveLength(4);
			// Retries log at debug; only the cap reaches warn. The per-attempt
			// sequence is what explains why recovery could not converge, so
			// only-the-last-attempt is not enough.
			const debugRows = debugSpy.mock.calls.map(call => call[1]).filter(isEmptyStopDiagnosticRow);
			const warnRows = warnSpy.mock.calls.map(call => call[1]).filter(isEmptyStopDiagnosticRow);
			const rows = [...debugRows, ...warnRows];

			expect(rows.map(row => row.dropSeq)).toEqual([1, 2, 3, 4]);
			expect(rows.map(row => row.decision)).toEqual([
				"retry-scheduled",
				"retry-scheduled",
				"retry-scheduled",
				"cap-reached",
			]);
			// The cap row carries the finalError text so it survives the drop.
			const capRow = warnRows.find(row => row.decision === "cap-reached");
			expect(capRow?.finalError).toBeDefined();
			for (const row of rows) {
				expect(row.maxRetries).toBe(3);
				expect(row.blockKinds).toEqual([]);
				expect(row.blockLengths).toEqual([]);
				expect(row.deliveredBlocks).toBe(0);
				expect(row.signedThinkingBlocks).toBe(0);
				expect(row.unsignedThinkingBlocks).toBe(0);
				expect(row.redactedThinkingBlocks).toBe(0);
				// Absent usage stays unknown rather than reading as a zero split.
				expect(row.reasoningTokens).toBeNull();
				expect(typeof row.sessionId).toBe("string");
				expect(typeof row.promptGeneration).toBe("number");
				expect(typeof row.model).toBe("string");
				expect(typeof row.provider).toBe("string");
				expect(typeof row.api).toBe("string");
			}
		} finally {
			warnSpy.mockRestore();
			debugSpy.mockRestore();
		}
	});
});
