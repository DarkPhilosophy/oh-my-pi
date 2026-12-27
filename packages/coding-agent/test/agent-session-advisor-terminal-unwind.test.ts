import { afterEach, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockModelOptions, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { AdviseTool } from "../src/advisor/advise-tool";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as judgment from "@oh-my-pi/pi-coding-agent/judgment";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { fixedAdvisorTools } from "./helpers/agent-session-setup";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createTestRegistry, disposeTestSessions, onDispose, sonnet } from "./helpers/t-agent-session-7";

afterEach(async () => {
	await disposeTestSessions();
	vi.restoreAllMocks();
});

/** A provider call that parks until `release()`, then answers `response`; `reached` resolves once it parks. */
function hold(response: MockResponse) {
	const reached = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	onDispose(() => gate.resolve());
	const respond = async () => {
		reached.resolve();
		await gate.promise;
		return response;
	};
	return { reached: reached.promise, release: () => gate.resolve(), respond };
}

interface AdvisorSessionOptions {
	primary: MockModelOptions;
	advisor: MockModelOptions;
	settings: Record<string, unknown>;
	/** Runs once, after the session's own hook, at the first primary turn end that will not continue. */
	onTerminalTurnEnd: () => Promise<unknown>;
}

function advisorSession(options: AdvisorSessionOptions) {
	const primaryMock = createMockModel(options.primary);
	const advisorMock = createMockModel(options.advisor);
	const step = {
		name: "step",
		label: "step",
		description: "step",
		parameters: type({}),
		execute: async () => ({ content: [] }),
	};
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model: sonnet(), systemPrompt: ["terminal unwind regression"], tools: [step] },
		convertToLlm,
		streamFn: primaryMock.stream,
	});
	// Wrap before the session installs its hook in the constructor.
	let terminalSeen = false;
	const setOnTurnEnd = agent.setOnTurnEnd.bind(agent);
	agent.setOnTurnEnd = callback =>
		setOnTurnEnd(async (messages, signal, context) => {
			await callback?.(messages, signal, context);
			if (context?.willContinue !== false || terminalSeen) return;
			terminalSeen = true;
			await options.onTerminalTurnEnd();
		});
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"retry.enabled": false,
		"advisor.syncBacklog": "off",
		...options.settings,
	});
	settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
	const session = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(),
		settings,
		modelRegistry: createTestRegistry().modelRegistry,
		advisorStreamFn: advisorMock.stream,
	});
	onDispose(() => session.dispose());
	expect(session.setAdvisorEnabled(true)).toBe(true);
	const advise = session.getAdvisorAgent()?.state.tools.find(tool => tool.name === "advise");
	if (!(advise instanceof AdviseTool)) throw new Error("Expected advise tool");
	// Resolves with whether the primary loop was still streaming when the first advice was accepted.
	const adviceAccepted = Promise.withResolvers<boolean>();
	onDispose(() => adviceAccepted.resolve(false));
	const execute = advise.execute.bind(advise);
	advise.execute = async (...args) => {
		const result = await execute(...args);
		adviceAccepted.resolve(agent.state.isStreaming);
		return result;
	};
	const contexts = () => primaryMock.calls.map(call => JSON.stringify(call.context.messages));
	return { session, agent, advise, contexts, advisorMock, adviceAccepted: adviceAccepted.promise };
}

type Severity = "nit" | "concern" | "blocker";
/** [late terminal severity, settings, live severity during the same-run continuation (none: no continuation), stop it] */
type Case = [Severity, Record<string, unknown>, Severity | undefined, boolean];
const cases: Case[] = [
	["concern", { "advisor.continueSeverity": "blocker" }, undefined, false],
	["nit", {}, undefined, false],
	["concern", {}, "nit", false],
	...[{}, { "advisor.immuneTurns": 0 }].flatMap(settings =>
		(["concern", "nit", "blocker"] as const).map((live): Case => ["blocker", settings, live, false]),
	),
	["blocker", {}, "concern", true],
];

it.each(cases)("routes late %s advice (%j), then live %p advice, stop %p", async (severity, settings, live, stop) => {
	const terminalCalls = live === undefined ? 2 : stop ? 3 : 4;
	const marker = `LIVE_${live}_MARKER`;
	const review = hold({
		content: [{ type: "toolCall", id: "late-1", name: "advise", arguments: { note: "LATE", severity } }],
	});
	const continuationCall = hold({ content: ["continuation answer"] });
	const nextCall = hold({ content: ["next answer"] });
	const { session, agent, advise, contexts, adviceAccepted } = advisorSession({
		settings,
		primary: {
			responses: [
				{ content: [{ type: "toolCall", id: "step-1", name: "step", arguments: {} }] },
				{ content: ["terminal answer"] },
				...(live ? [continuationCall.respond] : []),
				...(live && !stop ? [{ content: ["continuation answer"] }] : []),
				nextCall.respond,
			],
			handler: { content: ["next answer"] },
		},
		advisor: { responses: [review.respond], handler: { content: ["advisor quiet"] } },
		// The late advice lands after the terminal turn's boundary, while the loop still streams.
		onTerminalTurnEnd: async () => {
			review.release();
			await adviceAccepted;
		},
	});
	let agentStarts = 0;
	let turnStarts = 0;
	session.subscribe(event => {
		if (event.type === "agent_start") agentStarts++;
		if (event.type === "turn_start") turnStarts++;
	});

	const run = session.prompt("run a step then finish");
	expect(await adviceAccepted).toBe(true);
	if (live) {
		await continuationCall.reached;
		// The continuation is the run's third provider request, not a new run.
		expect([agent.state.isStreaming, agentStarts, contexts().length]).toEqual([true, 1, 3]);
		expect(turnStarts).toBe(3);
		if (stop) {
			const aborted = session.abort({ reason: USER_INTERRUPT_LABEL });
			continuationCall.release();
			await aborted;
		}
		// Treat this injected finding as a separate review, not a second blocker in the first.
		advise.beginUpdate(false);
		await advise.execute("live-continuation", { note: marker, severity: live });
		continuationCall.release();
	}
	await run;
	await session.waitForIdle();
	expect(agentStarts).toBe(1);
	const advisorMessages = session.getAdvisorAgent()!.state.messages;
	expect(advisorMessages.map(m => m.role === "toolResult" && m.toolCallId)).toContain("late-1");
	// Live continuation advice rides in exactly the request after the one it arrived during.
	const markerCounts = contexts().map(context => context.split(marker).length - 1);
	expect(markerCounts).toEqual(live && !stop ? [0, 0, 0, 1] : Array(terminalCalls).fill(0));
	if (!live) {
		const cards = agent.state.messages.filter(m => m.role === "custom" && m.customType === "advisor");
		expect(cards.map(card => JSON.stringify(card))).toEqual([expect.stringContaining("LATE")]);
	}

	// A new user run also consumes live advice at its next provider request.
	const nextRun = session.prompt("NEXT_USER_CONTEXT_MARKER");
	await nextCall.reached;
	advise.beginUpdate(false);
	await advise.execute("live-next", { note: "live next-turn concern", severity: "concern" });
	nextCall.release();
	await nextRun;
	await session.waitForIdle();
	const [nextContext, adviceContext, ...extra] = contexts().slice(terminalCalls);
	expect(extra).toHaveLength(0);
	expect(nextContext).toContain("NEXT_USER_CONTEXT_MARKER");
	expect(adviceContext.split("live next-turn concern")).toHaveLength(2);
	if (stop) expect(nextContext.split(marker)).toHaveLength(2);
});

// Regression: a qualifying `nit` that lands after the boundary window closed, while the loop still
// streams, must take the latched continuation, not an aside the advisor would then review again.
it("continues once on a late nit at advisor.continueSeverity=nit without re-reviewing the continuation", async () => {
	const { session, advise, contexts, advisorMock, adviceAccepted } = advisorSession({
		settings: { "advisor.continueSeverity": "nit" },
		primary: { responses: [{ content: ["terminal answer"] }, { content: ["continuation answer"] }] },
		advisor: { handler: { content: ["advisor quiet"] } },
		onTerminalTurnEnd: () => advise.execute("late-nit", { note: "LATE_NIT_MARKER", severity: "nit" }),
	});

	await session.prompt("answer in one line");
	await session.waitForIdle();
	expect(await session.waitForAdvisorCatchup(2_000)).toBe(true);

	expect(await adviceAccepted).toBe(true);
	expect(contexts()).toEqual([expect.any(String), expect.stringContaining("LATE_NIT_MARKER")]);
	// Only the user-started turn is reviewed; the advisor-started continuation is not.
	expect(advisorMock.calls.filter(call => call.context.messages.at(-1)?.role === "user")).toHaveLength(1);
});

it.each([true, false])("delivers only surviving terminal advice (all dropped: %s)", async allDropped => {
	let primaryCalls = 0;
	let advisorCalls = 0;
	const primary = createMockModel({
		id: "curated-boundary-primary",
		provider: "anthropic",
		handler: async () => {
			primaryCalls++;
			return { content: ["Task completed"] };
		},
	});
	const reviewer = createMockModel({
		id: "curated-boundary-advisor",
		provider: "anthropic",
		handler: async () =>
			++advisorCalls === 1
				? {
						content: [
							{
								type: "toolCall",
								id: "nit-a",
								name: "advise",
								arguments: { note: "Completed check A", severity: "nit" },
							},
							{
								type: "toolCall",
								id: "nit-b",
								name: "advise",
								arguments: { note: "Completed check B", severity: "nit" },
							},
						],
						stopReason: "toolUse",
					}
				: { content: ["Review complete"] },
	});
	const judge = vi.fn(async () => ({
		answers: {
			"addressed:0": { type: "noul", noul: 1 },
			"addressed:1": { type: "noul", noul: allDropped ? 1 : 0 },
		},
	}));
	vi.spyOn(judgment, "resolveJudge").mockReturnValue({ judge } as unknown as judgment.ChainJudge);
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"retry.enabled": false,
		"advisor.syncBacklog": "strict",
		"advisor.curator": "auto",
	});
	settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
	const session = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model: sonnet(), systemPrompt: ["test"], tools: [] },
			streamFn: primary.stream,
		}),
		sessionManager: SessionManager.inMemory(),
		settings,
		modelRegistry: createTestRegistry().modelRegistry,
		advisorTools: fixedAdvisorTools(),
		advisorStreamFn: reviewer.stream,
	});
	onDispose(() => session.dispose());
	expect(session.setAdvisorEnabled(true)).toBe(true);
	const send = vi.spyOn(session, "sendCustomMessage");
	await session.prompt("Complete the task");
	await session.waitForIdle();
	expect(judge).toHaveBeenCalledTimes(1);
	const cards = session.messages.filter(message => message.role === "custom" && message.customType === "advisor");
	expect(cards).toHaveLength(allDropped ? 0 : 1);
	if (!allDropped) {
		const card = cards[0];
		if (card?.role !== "custom") throw new Error("Expected surviving advisor message");
		const content =
			typeof card.content === "string"
				? card.content
				: card.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		expect(content).toContain("<advisory");
		expect(content).toContain("Completed check B");
		expect(content).not.toContain("Completed check A");
		expect(content).toContain('already-addressed="1"');
	}
	expect(send).not.toHaveBeenCalled();
	expect(primaryCalls).toBe(1);
});

it("preserves advice arriving after the final yield poll without starting another turn", async () => {
	const primary = createMockModel({ provider: "anthropic", responses: [{ content: ["finished"] }] });
	const reviewer = createMockModel({ handler: { content: ["review complete"] } });
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model: primary, tools: [], systemPrompt: [] },
		streamFn: primary.stream,
	});
	// This subscriber runs before the session's agent-end maintenance. The
	// final provider/yield poll has already finished when the note arrives.
	agent.subscribe(event => {
		if (event.type === "agent_end") {
			session.yieldQueue.enqueue("advisor", { note: "Unpolled late note", severity: "nit" });
		}
	});
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"retry.enabled": false,
		"advisor.syncBacklog": "off",
		"advisor.continueSeverity": "blocker",
	});
	settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
	const session = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(),
		settings,
		modelRegistry: createTestRegistry().modelRegistry,
		advisorTools: fixedAdvisorTools(),
		advisorStreamFn: reviewer.stream,
	});
	onDispose(() => session.dispose());
	expect(session.setAdvisorEnabled(true)).toBe(true);
	await session.prompt("finish");
	await session.waitForIdle();
	expect(primary.calls).toHaveLength(1);
	const cards = session.messages.filter(message => message.role === "custom" && message.customType === "advisor");
	expect(cards).toHaveLength(1);
	const card = cards[0];
	if (card?.role !== "custom") throw new Error("Expected preserved advisor message");
	expect(JSON.stringify(card.content)).toContain("Unpolled late note");
	expect(session.yieldQueue.drainKind("advisor")).toHaveLength(0);
});
