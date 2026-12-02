import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import * as advisorConfig from "@oh-my-pi/pi-coding-agent/advisor/config";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { loadAdvisorTranscriptCosts } from "@oh-my-pi/pi-coding-agent/advisor/transcript-recorder";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import * as judgment from "@oh-my-pi/pi-coding-agent/judgment";
import { SessionStatusLine } from "@oh-my-pi/pi-coding-agent/modes/interactive/status-line";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createRoot, effect } from "@oh-my-pi/pi-tui";
import { SessionProviderBoundary } from "../src/session/session-provider-boundary";
import { __resetDirsFromEnvForTests, getProjectAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";

function restoreEnv(key: string, value: string | undefined): void {
	if (value === undefined) {
		delete process.env[key];
	} else {
		process.env[key] = value;
	}
}
import * as advisorModule from "../src/advisor";
import { createInMemoryAuthStorage, fixedAdvisorTools } from "./helpers/agent-session-setup";
import { lineText } from "./helpers/session-status-line";

import {
	cfgAdvisorCurator,
	cfgAdvisorEnabled,
	cfgAdvisorMaxNotesPerUpdate,
	cfgAdvisorReviewInterval,
	cfgAdvisorReviewMode,
} from "@oh-my-pi/pi-coding-agent/advisor/settings";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { cfgCompactionKeepRecentTokens } from "@oh-my-pi/pi-coding-agent/session/context-settings";

describe("AgentSession advisor toggle", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let model: Model;
	let replacementModel: Model;

	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
	const originalPiProfile = process.env.PI_PROFILE;
	const originalOmpProfile = process.env.OMP_PROFILE;

	beforeAll(() => {
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		authStorage.keys.setRuntime("openai", "test-key");
		authStorage.keys.setRuntime("openrouter", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
		const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
		const replacement = getBundledModel("openai", "gpt-4o-mini");
		if (!bundled) throw new Error("Expected built-in anthropic model to exist");
		if (!replacement) throw new Error("Expected built-in OpenAI model to exist");
		model = bundled;
		replacementModel = replacement;
	});

	afterAll(() => {
		authStorage.close();
		restoreEnv("PI_CODING_AGENT_DIR", originalAgentDir);
		restoreEnv("PI_PROFILE", originalPiProfile);
		restoreEnv("OMP_PROFILE", originalOmpProfile);
		__resetDirsFromEnvForTests();
	});

	let tempDir: TempDir;
	let session: AgentSession;
	let sessionManager: SessionManager;

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-advisor-toggle-");
		const testAgentDir = path.join(tempDir.path(), "agent");
		await fs.mkdir(testAgentDir, { recursive: true });
		setAgentDir(testAgentDir);
		sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
		const agent = new Agent({
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
		});
		const settings = Settings.isolated({ "compaction.enabled": false });
		session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
		});
	});

	afterEach(async () => {
		try {
			await session?.dispose();
		} finally {
			restoreEnv("PI_CODING_AGENT_DIR", originalAgentDir);
			restoreEnv("PI_PROFILE", originalPiProfile);
			restoreEnv("OMP_PROFILE", originalOmpProfile);
			__resetDirsFromEnvForTests();
			try {
				await tempDir?.remove();
			} catch {}
		}
	});

	async function createTempEmptySessionFile(): Promise<string> {
		const manager = SessionManager.create(tempDir.path(), tempDir.path());
		await manager.ensureOnDisk();
		const file = manager.getSessionFile();
		if (!file) throw new Error("Expected a persisted temporary session");
		await manager.close();
		return file;
	}

	function advisorMessage(cost: number, timestamp: number): AssistantMessage {
		return {
			role: "assistant",
			content: [{ type: "text", text: "reviewed" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: cost, cacheRead: 0, cacheWrite: 0, total: cost },
			},
			stopReason: "stop",
			timestamp,
		};
	}

	function appendAdvisorCost(advisor: Agent, cost: number, timestamp: number): void {
		advisor.emitExternalEvent({ type: "message_end", message: advisorMessage(cost, timestamp) });
	}

	function enableAdvisor(target: AgentSession = session): Agent {
		target.settings.setModelRole("advisor", `${model.provider}/${model.id}`);
		target.toggleAdvisorEnabled();
		const advisor = target.getAdvisorAgent();
		if (!advisor) throw new Error("Expected advisor agent to exist");
		return advisor;
	}

	/**
	 * Persist advisor turns beside a session file the same way the recorder does,
	 * so the fixture stays valid if the transcript format ever moves.
	 */
	async function writeAdvisorTranscript(sessionFile: string, filename: string, costs: number[]): Promise<void> {
		const dir = sessionFile.slice(0, -".jsonl".length);
		await fs.mkdir(dir, { recursive: true });
		const manager = await SessionManager.open(path.join(dir, filename), undefined, undefined, {
			initialCwd: dir,
			suppressBreadcrumb: true,
		});
		try {
			for (const [index, cost] of costs.entries()) manager.appendMessage(advisorMessage(cost, index + 1));
		} finally {
			await manager.close();
		}
	}

	function prepareHandoffConversation(advisor: Agent): void {
		sessionManager.appendMessage({ role: "user", content: "work to hand off", timestamp: 1 });
		sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "done" }],
			api: "anthropic-messages",
			provider: model.provider,
			model: model.id,
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 2,
		});
		session.agent.replaceMessages(sessionManager.buildSessionContext().messages);
		appendAdvisorCost(advisor, 0.5, 1);
	}

	it("toggle enables the advisor and runtime", () => {
		session.settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
		const active = session.toggleAdvisorEnabled();
		expect(active).toBe(true);
		expect(session.isAdvisorActive()).toBe(true);
		expect(session.isAdvisorEnabled()).toBe(true);
		expect(session.formatAdvisorStatus()).toContain("Advisor is enabled (anthropic/claude-sonnet-4-5)");
	});

	it("explicit enable rebuilds the runtime when the advisor role changes", () => {
		session.settings.setModelRole("advisor", `${model.provider}/${model.id}`);
		expect(session.setAdvisorEnabled(true)).toBe(true);
		expect(session.getAdvisorAgent()?.state.model.provider).toBe(model.provider);
		expect(session.getAdvisorAgent()?.state.model.id).toBe(model.id);

		session.settings.setModelRole("advisor", `${replacementModel.provider}/${replacementModel.id}`);
		expect(session.setAdvisorEnabled(true)).toBe(true);

		expect(session.getAdvisorAgent()?.state.model.provider).toBe(replacementModel.provider);
		expect(session.getAdvisorAgent()?.state.model.id).toBe(replacementModel.id);
	});

	it("refreshes the live advisor when the advisor role setting changes", async () => {
		session.settings.setModelRole("advisor", `${model.provider}/${model.id}`);
		expect(session.setAdvisorEnabled(true)).toBe(true);
		expect(session.getAdvisorAgent()?.state.model.provider).toBe(model.provider);
		expect(session.getAdvisorAgent()?.state.model.id).toBe(model.id);

		session.settings.setModelRole("advisor", `${replacementModel.provider}/${replacementModel.id}`);
		// Role listeners run on the next microtask.
		await Promise.resolve();

		expect(session.getAdvisorAgent()?.state.model.provider).toBe(replacementModel.provider);
		expect(session.getAdvisorAgent()?.state.model.id).toBe(replacementModel.id);
	});

	it("refreshes the live advisor when only the advisor route changes", async () => {
		session.settings.setModelRole("advisor", "openrouter/z-ai/glm-4.7@cerebras");
		expect(session.setAdvisorEnabled(true)).toBe(true);
		expect(session.getAdvisorAgent()?.state.model.provider).toBe("openrouter");
		expect(session.getAdvisorAgent()?.state.model.id).toBe("z-ai/glm-4.7");
		expect(
			(session.getAdvisorAgent()?.state.model.compat as { openRouterRouting?: { only?: string[] } } | undefined)
				?.openRouterRouting?.only,
		).toEqual(["cerebras"]);

		session.settings.setModelRole("advisor", "openrouter/z-ai/glm-4.7@fireworks");
		await Promise.resolve();

		expect(session.getAdvisorAgent()?.state.model.provider).toBe("openrouter");
		expect(session.getAdvisorAgent()?.state.model.id).toBe("z-ai/glm-4.7");
		expect(
			(session.getAdvisorAgent()?.state.model.compat as { openRouterRouting?: { only?: string[] } } | undefined)
				?.openRouterRouting?.only,
		).toEqual(["fireworks"]);
	});

	it("rebuilds a running advisor on budget edits without overriding a session-only disable", async () => {
		session.settings.setModelRole("advisor", `${model.provider}/${model.id}`);
		cfgAdvisorEnabled.set(session.settings, true);
		await Promise.resolve();
		expect(session.isAdvisorActive()).toBe(true);

		cfgAdvisorMaxNotesPerUpdate.set(session.settings, 3);
		await Promise.resolve();
		expect(session.getAdvisorAgent()?.state.systemPrompt.join("\n")).toContain(
			"max 3 non-blockers + 1 `blocker`/update",
		);

		// `/advisor` off is session-only: a later budget edit must not bring it back.
		session.setAdvisorEnabled(false);
		cfgAdvisorMaxNotesPerUpdate.set(session.settings, 2);
		await Promise.resolve();
		expect(session.isAdvisorEnabled()).toBe(false);
		expect(session.isAdvisorActive()).toBe(false);
	});

	it("refreshes the live advisor after project model-role reloads", async () => {
		const projectA = path.join(tempDir.path(), "project-a");
		const projectB = path.join(tempDir.path(), "project-b");
		const agentDir = path.join(tempDir.path(), "agent");
		await fs.mkdir(agentDir, { recursive: true });
		await Bun.write(
			path.join(getProjectAgentDir(projectA), "settings.json"),
			JSON.stringify({ modelRoles: { advisor: `${model.provider}/${model.id}` } }),
		);
		await Bun.write(
			path.join(getProjectAgentDir(projectB), "settings.json"),
			JSON.stringify({ modelRoles: { advisor: `${replacementModel.provider}/${replacementModel.id}` } }),
		);

		const settings = await Settings.loadIsolated({
			cwd: projectA,
			agentDir,
			overrides: { "compaction.enabled": false },
		});
		const customSession = new AgentSession({
			agent: new Agent({
				initialState: {
					model,
					systemPrompt: ["Test"],
					tools: [],
					messages: [],
				},
			}),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings,
			modelRegistry,
		});

		try {
			expect(customSession.setAdvisorEnabled(true)).toBe(true);
			expect(customSession.getAdvisorAgent()?.state.model.provider).toBe(model.provider);
			expect(customSession.getAdvisorAgent()?.state.model.id).toBe(model.id);

			await settings.reloadForCwd(projectB);

			expect(customSession.getAdvisorAgent()?.state.model.provider).toBe(replacementModel.provider);
			expect(customSession.getAdvisorAgent()?.state.model.id).toBe(replacementModel.id);
		} finally {
			await customSession.dispose();
			AgentStorage.close();
		}
	});

	it("keeps explicit enable idempotent when the advisor config is unchanged", () => {
		session.settings.setModelRole("advisor", `${model.provider}/${model.id}`);
		expect(session.setAdvisorEnabled(true)).toBe(true);
		const advisor = session.getAdvisorAgent();
		if (!advisor) throw new Error("Expected advisor agent to be live");
		const historyMessage: AgentMessage = { role: "user", content: "prior advisor context", timestamp: 1 };
		advisor.state.messages.push(historyMessage);

		expect(session.setAdvisorEnabled(true)).toBe(true);

		expect(session.getAdvisorAgent()).toBe(advisor);
		expect(session.getAdvisorAgent()?.state.messages).toEqual([historyMessage]);
	});

	it("explicit enable overrides default-off setting for the session only", () => {
		session.settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
		cfgAdvisorEnabled.override(session.settings, false);
		const customSession = new AgentSession({
			agent: session.agent,
			sessionManager,
			settings: session.settings,
			modelRegistry,
		});
		expect(customSession.isAdvisorEnabled()).toBe(false);

		const active = customSession.setAdvisorEnabled(true);

		expect(active).toBe(true);
		expect(customSession.isAdvisorActive()).toBe(true);
		expect(customSession.isAdvisorEnabled()).toBe(true);
		expect(cfgAdvisorEnabled.get(customSession.settings)).toBe(false);
	});

	it("toggle disables the advisor and runtime", () => {
		session.settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
		session.toggleAdvisorEnabled();
		const active = session.toggleAdvisorEnabled();
		expect(active).toBe(false);
		expect(session.isAdvisorActive()).toBe(false);
		expect(session.isAdvisorEnabled()).toBe(false);
	});

	it("setAdvisorEnabled reports inactive when the advisor role resolves to no model", () => {
		// The advisor role falls back to the `slow` priority chain when unset, so an
		// unset role still resolves a model. The inactive-but-enabled path is only
		// reached when the configured advisor model cannot be resolved at all.
		session.settings.setModelRole("advisor", "nonexistent/advisor-model");
		const active = session.setAdvisorEnabled(true);
		expect(active).toBe(false);
		expect(session.isAdvisorActive()).toBe(false);
		expect(session.isAdvisorEnabled()).toBe(true);
		expect(session.formatAdvisorStatus()).toBe(
			"Advisor setting is enabled, but no model is assigned to the 'advisor' role.",
		);
	});
	it("keeps advisors without a live runtime yielded during a primary turn", () => {
		// A configured advisor with no resolvable model has no runtime and can
		// never review — the streaming mask must not reopen its eye mid-turn.
		session.settings.setModelRole("advisor", "nonexistent/advisor-model");
		expect(session.setAdvisorEnabled(true)).toBe(false);

		const yielded = () => session.getAdvisorStatusOverview().advisors[0]?.yielded;
		expect(yielded()).toBe(true);
		session.agent.state.isStreaming = true;
		expect(yielded()).toBe(true);
		session.agent.state.isStreaming = false;
	});

	it("activates the default advisor when discovery starts after session construction", async () => {
		const advisorSelector = `${replacementModel.provider}/${replacementModel.id}`;
		const settings = Settings.isolated({ "compaction.enabled": false, "advisor.enabled": true });
		settings.setModelRole("advisor", advisorSelector);
		const registry = new ModelRegistry(authStorage);
		const fullCatalog = registry.getAvailable();
		const withoutAdvisorModel = fullCatalog.filter(
			m => !(m.provider === replacementModel.provider && m.id === replacementModel.id),
		);
		let discovered = false;
		vi.spyOn(registry, "getAvailable").mockImplementation(() => (discovered ? fullCatalog : withoutAdvisorModel));
		const { promise: refreshSettled, resolve: settleRefresh } = Promise.withResolvers<void>();
		vi.spyOn(registry, "refresh").mockImplementation(() => refreshSettled);

		const raceSession = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager,
			settings,
			modelRegistry: registry,
		});
		try {
			expect(raceSession.isAdvisorEnabled()).toBe(true);
			expect(raceSession.isAdvisorActive()).toBe(false);
			await registry.awaitBackgroundRefresh();
			await Promise.resolve();
			expect(raceSession.isAdvisorActive()).toBe(false);

			registry.refreshInBackground();
			await Promise.resolve();
			expect(raceSession.isAdvisorActive()).toBe(false);
			discovered = true;
			settleRefresh();
			await registry.awaitBackgroundRefresh();
			expect(raceSession.getAdvisorAgent()?.state.model.id).toBe(replacementModel.id);
			expect(raceSession.isAdvisorActive()).toBe(true);
		} finally {
			settleRefresh();
			vi.restoreAllMocks();
			await raceSession.dispose();
		}
	});

	it("keeps sessions isolated when sharing a Settings instance", async () => {
		const sharedSettings = Settings.isolated({ "compaction.enabled": false });
		sharedSettings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
		expect(cfgAdvisorEnabled.get(sharedSettings)).toBe(false);

		const sessionA = new AgentSession({
			agent: session.agent,
			sessionManager,
			settings: sharedSettings,
			modelRegistry,
		});
		const sessionB = new AgentSession({
			agent: session.agent,
			sessionManager,
			settings: sharedSettings,
			modelRegistry,
		});

		expect(sessionA.isAdvisorEnabled()).toBe(false);
		expect(sessionB.isAdvisorEnabled()).toBe(false);

		const activeA = sessionA.setAdvisorEnabled(true);
		expect(activeA).toBe(true);
		expect(sessionA.isAdvisorEnabled()).toBe(true);
		expect(sessionA.isAdvisorActive()).toBe(true);

		expect(sessionB.isAdvisorEnabled()).toBe(false);
		expect(sessionB.isAdvisorActive()).toBe(false);
		expect(sessionB.formatAdvisorStatus()).toBe("Advisor is disabled.");

		const activeB = sessionB.toggleAdvisorEnabled();
		expect(activeB).toBe(true);
		expect(sessionB.isAdvisorEnabled()).toBe(true);

		sessionA.setAdvisorEnabled(false);
		expect(sessionA.isAdvisorEnabled()).toBe(false);
		expect(sessionA.isAdvisorActive()).toBe(false);

		expect(sessionB.isAdvisorEnabled()).toBe(true);
		expect(sessionB.isAdvisorActive()).toBe(true);
	});
	it("applies explicit parent off to live, new and restored opted-in descendants only", async () => {
		const children: AgentSession[] = [];
		const { promise: reviewStarted, resolve: signalReviewStarted } = Promise.withResolvers<AbortSignal>();
		const advisorMock = createMockModel({
			handler: (_context, options) => {
				if (!options?.signal) throw new Error("Expected cancellable advisor request");
				signalReviewStarted(options.signal);
				return { delayMs: 60_000, content: ["late advice"] };
			},
		});
		const makeChild = (parent?: AgentSession, enabled = true): AgentSession => {
			const child = new AgentSession({
				agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
				sessionManager: SessionManager.inMemory(),
				settings: Settings.isolated({
					"advisor.enabled": enabled,
					modelRoles: { advisor: `${model.provider}/${model.id}` },
				}),
				modelRegistry,
				advisorTools: fixedAdvisorTools(),
				advisorStreamFn: advisorMock.stream,
				advisorScope: parent?.advisorScope,
			});
			children.push(child);
			return child;
		};
		try {
			const live = makeChild(session);
			const nested = makeChild(live);
			const unrelated = makeChild();
			expect(live.isAdvisorActive()).toBe(true);
			const reviewing = live.getAdvisorAgent()!.prompt("review the current task");
			const reviewSignal = await reviewStarted;
			session.setAdvisorEnabled(false);
			expect(reviewSignal.aborted).toBe(true);
			await reviewing;
			expect(live.isAdvisorActive()).toBe(false);
			expect(nested.isAdvisorActive()).toBe(false);
			expect(live.getAdvisorStatusOverview()).toMatchObject({
				configured: false,
				advisors: [{ status: "paused" }],
			});
			expect(live.formatAdvisorStatus()).toBe('Advisor "default" is paused.');
			expect(unrelated.isAdvisorActive()).toBe(true);
			expect(live.setAdvisorEnabled(true)).toBe(false);
			expect(live.isAdvisorSuppressedByParent()).toBe(true);
			expect(nested.isAdvisorSuppressedByParent()).toBe(true);
			expect(unrelated.isAdvisorSuppressedByParent()).toBe(false);
			const fresh = makeChild(session);
			expect(fresh.isAdvisorActive()).toBe(false);
			await live.dispose();
			const restored = makeChild(session);
			expect(restored.isAdvisorActive()).toBe(false);
			const optedOut = makeChild(session, false);
			const explicitlyOff = makeChild(session);
			explicitlyOff.setAdvisorEnabled(false);
			const toggledOff = makeChild(session);
			expect(toggledOff.toggleAdvisorEnabled()).toBe(false);
			session.setAdvisorEnabled(true);
			expect(fresh.isAdvisorActive()).toBe(true);
			expect(fresh.isAdvisorSuppressedByParent()).toBe(false);
			expect(restored.isAdvisorActive()).toBe(true);
			expect(nested.isAdvisorActive()).toBe(true);
			expect(live.isAdvisorActive()).toBe(false);
			expect(live.getAdvisorStatusOverview()).toMatchObject({
				configured: true,
				advisors: [{ status: "paused" }],
			});
			expect(live.formatAdvisorStatus()).toBe('Advisor "default" is paused.');
			expect(optedOut.isAdvisorActive()).toBe(false);
			expect(explicitlyOff.isAdvisorActive()).toBe(false);
			expect(toggledOff.isAdvisorActive()).toBe(false);
			expect(toggledOff.toggleAdvisorEnabled()).toBe(true);
			expect(toggledOff.isAdvisorActive()).toBe(true);
			expect(cfgAdvisorEnabled.get(session.settings)).toBe(false);
		} finally {
			await Promise.all(children.map(child => child.dispose()));
		}
	});
	it.each([false, true])("cancels inherited advice awaiting normalization (streaming=%s)", async streaming => {
		session.setAdvisorEnabled(true);
		const child = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({
				"advisor.enabled": true,
				modelRoles: { advisor: `${model.provider}/${model.id}` },
			}),
			modelRegistry,
			advisorTools: fixedAdvisorTools(),
			advisorScope: session.advisorScope,
		});
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const normalization = vi
			.spyOn(SessionProviderBoundary.prototype, "normalizeAgentMessageImages")
			.mockImplementation(async message => {
				entered.resolve();
				await release.promise;
				return message;
			});
		const send = child.sendCustomMessage.bind(child);
		let delivery: Promise<boolean> | undefined;
		const sendSpy = vi.spyOn(child, "sendCustomMessage").mockImplementation((message, options) => {
			delivery = send(message, options);
			return delivery;
		});
		try {
			child.agent.state.isStreaming = streaming;
			const tool = child.getAdvisorAgent()?.state.tools.find(tool => tool.name === "advise");
			if (!(tool instanceof advisorModule.AdviseTool)) throw new Error("Missing advise tool");
			await tool.execute("scope-race", {
				note: "The asynchronous delivery can resurrect cancelled work.",
				severity: "blocker",
			});
			await entered.promise;
			session.setAdvisorEnabled(false);
			session.setAdvisorEnabled(true);
			release.resolve();
			await delivery;
			expect(child.agent.peekSteeringQueue()).toEqual([]);
			expect(child.agent.state.messages).toEqual([]);
			expect(child.agent.state.isStreaming).toBe(streaming);
		} finally {
			release.resolve();
			normalization.mockRestore();
			sendSpy.mockRestore();
			child.agent.state.isStreaming = false;
			await child.dispose();
		}
	});
	it("does not start an advisor turn when suppression lands during the usage preflight", async () => {
		session.setAdvisorEnabled(true);
		const child = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({
				"advisor.enabled": true,
				modelRoles: { advisor: `${model.provider}/${model.id}` },
			}),
			modelRegistry,
			advisorTools: fixedAdvisorTools(),
			advisorScope: session.advisorScope,
		});
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const preflight = vi
			.spyOn(TurnRecovery.prototype, "maybeApplyUsageAwareFallback")
			.mockImplementation(async () => {
				entered.resolve();
				await release.promise;
				return false;
			});
		const prompt = vi.spyOn(child.agent, "prompt");
		const send = child.sendCustomMessage.bind(child);
		let delivery: Promise<boolean> | undefined;
		const sendSpy = vi.spyOn(child, "sendCustomMessage").mockImplementation((message, options) => {
			delivery = send(message, options);
			return delivery;
		});
		try {
			const tool = child.getAdvisorAgent()?.state.tools.find(tool => tool.name === "advise");
			if (!(tool instanceof advisorModule.AdviseTool)) throw new Error("Missing advise tool");
			await tool.execute("preflight-race", {
				note: "A turn started after the preflight resurrects cancelled work.",
				severity: "blocker",
			});
			await entered.promise;
			session.setAdvisorEnabled(false);
			session.setAdvisorEnabled(true);
			release.resolve();
			await delivery;
			expect(prompt).not.toHaveBeenCalled();
			expect(child.agent.state.messages).toEqual([]);
		} finally {
			release.resolve();
			preflight.mockRestore();
			prompt.mockRestore();
			sendSpy.mockRestore();
			await child.dispose();
		}
	});
	it("removes inherited advisor queue entries while retaining user steering", async () => {
		session.setAdvisorEnabled(true);
		const child = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({
				"advisor.enabled": true,
				modelRoles: { advisor: `${model.provider}/${model.id}` },
			}),
			modelRegistry,
			advisorTools: fixedAdvisorTools(),
			advisorScope: session.advisorScope,
		});
		try {
			const advice = {
				role: "custom",
				customType: "advisor",
				content: "queued concern",
				display: true,
				timestamp: 1,
			} as AgentMessage;
			const userSteer: AgentMessage = { role: "user", content: "queued user request", timestamp: 2 };
			const userFollowUp: AgentMessage = { role: "user", content: "next user request", timestamp: 3 };
			child.agent.steer(advice);
			child.agent.steer(userSteer);
			child.agent.followUp(advice);
			child.agent.followUp(userFollowUp);
			expect(child.agent.peekSteeringQueue()).toEqual([advice, userSteer]);
			expect(child.agent.peekFollowUpQueue()).toEqual([advice, userFollowUp]);
			session.setAdvisorEnabled(false);
			expect(child.agent.peekSteeringQueue()).toEqual([userSteer]);
			expect(child.agent.peekFollowUpQueue()).toEqual([userFollowUp]);
		} finally {
			await child.dispose();
		}
	});
	it("forwards an inherited advisor scope through SDK session construction", async () => {
		const settings = Settings.isolated({
			"async.enabled": false,
			"advisor.enabled": true,
			"compaction.enabled": false,
		});
		settings.setModelRole("advisor", `${model.provider}/${model.id}`);
		const result = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			sessionManager: SessionManager.inMemory(tempDir.path()),
			authStorage,
			modelRegistry,
			settings,
			model,
			advisorScope: session.advisorScope,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			workspaceTree: {
				rootPath: tempDir.path(),
				rendered: "",
				truncated: false,
				totalLines: 0,
				agentsMdFiles: [],
			},
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
		});
		try {
			expect(result.session.isAdvisorActive()).toBe(true);
			session.setAdvisorEnabled(false);
			expect(result.session.isAdvisorActive()).toBe(false);
		} finally {
			await result.session.dispose();
		}
	});

	it("applies explicit parent off to live, new and restored opted-in descendants only", async () => {
		const children: AgentSession[] = [];
		const { promise: reviewStarted, resolve: signalReviewStarted } = Promise.withResolvers<AbortSignal>();
		const advisorMock = createMockModel({
			handler: (_context, options) => {
				if (!options?.signal) throw new Error("Expected cancellable advisor request");
				signalReviewStarted(options.signal);
				return { delayMs: 60_000, content: ["late advice"] };
			},
		});
		const makeChild = (parent?: AgentSession, enabled = true): AgentSession => {
			const child = new AgentSession({
				agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
				sessionManager: SessionManager.inMemory(),
				settings: Settings.isolated({
					"advisor.enabled": enabled,
					modelRoles: { advisor: `${model.provider}/${model.id}` },
				}),
				modelRegistry,
				advisorTools: fixedAdvisorTools(),
				advisorStreamFn: advisorMock.stream,
				advisorScope: parent?.advisorScope,
			});
			children.push(child);
			return child;
		};
		try {
			const live = makeChild(session);
			const nested = makeChild(live);
			const unrelated = makeChild();
			expect(live.isAdvisorActive()).toBe(true);
			const reviewing = live.getAdvisorAgent()!.prompt("review the current task");
			const reviewSignal = await reviewStarted;
			session.setAdvisorEnabled(false);
			expect(reviewSignal.aborted).toBe(true);
			await reviewing;
			expect(live.isAdvisorActive()).toBe(false);
			expect(nested.isAdvisorActive()).toBe(false);
			expect(unrelated.isAdvisorActive()).toBe(true);
			expect(live.setAdvisorEnabled(true)).toBe(false);
			const fresh = makeChild(session);
			expect(fresh.isAdvisorActive()).toBe(false);
			await live.dispose();
			const restored = makeChild(session);
			expect(restored.isAdvisorActive()).toBe(false);
			const optedOut = makeChild(session, false);
			const explicitlyOff = makeChild(session);
			explicitlyOff.setAdvisorEnabled(false);
			session.setAdvisorEnabled(true);
			expect(fresh.isAdvisorActive()).toBe(true);
			expect(restored.isAdvisorActive()).toBe(true);
			expect(nested.isAdvisorActive()).toBe(true);
			expect(optedOut.isAdvisorActive()).toBe(false);
			expect(explicitlyOff.isAdvisorActive()).toBe(false);
			expect(cfgAdvisorEnabled.get(session.settings)).toBe(false);
		} finally {
			await Promise.all(children.map(child => child.dispose()));
		}
	});

	it("exposes provider sessionId on live advisor stats", () => {
		session.settings.setModelRole("advisor", `${model.provider}/${model.id}`);
		session.toggleAdvisorEnabled();

		const stats = session.getAdvisorStats();
		expect(stats.advisors).toHaveLength(1);
		const sid = stats.advisors[0].sessionId!;
		// Full UUIDv7 — must not contain the display-label "-advisor" suffix
		expect(sid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
		expect(sid).not.toContain("-advisor");
	});
	it.each(["off", "strict", "held"] as const)("shows review activity with advisor dispatch %s", async dispatch => {
		// Review feedback on #10463: `yielded` must mean "finished reviewing, no
		// more comments" — not merely "no queued work". A fresh runtime that has
		// never reviewed anything stays open at rest, mid-turn repaints stay open
		// while the primary streams, and only after a completed advisor review
		// does the eye close.
		const mock = createMockModel({ responses: [{ content: ["primary complete"] }] });
		const primaryAgent = new Agent({
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			streamFn: mock.stream,
		});
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"advisor.syncBacklog": dispatch === "held" ? "off" : dispatch,
			"advisor.reviewInterval": dispatch === "held" ? 2 : 1,
		});
		settings.setModelRole("advisor", `${model.provider}/${model.id}`);
		const reviewSession = new AgentSession({
			agent: primaryAgent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
		});
		const line = new SessionStatusLine(reviewSession);
		line.previewSettings({ preset: "custom", leftSegments: ["session_name"], rightSegments: [] });
		await reviewSession.sessionManager.setSessionName("Advisor activity fixture");
		let painted = "";
		const unmount = createRoot(dispose => {
			effect(() => {
				painted = lineText(line);
			});
			return dispose;
		});

		try {
			expect(reviewSession.setAdvisorEnabled(true)).toBe(true);
			const advisorAgent = reviewSession.getAdvisorAgent();
			if (!advisorAgent) throw new Error("Expected advisor agent to exist");
			const reviewStarted = Promise.withResolvers<void>();
			const finishReview = Promise.withResolvers<void>();
			// Deterministically complete the advisor review: append an assistant
			// message so the runtime's turn-error check sees a finished turn.
			vi.spyOn(advisorAgent, "prompt").mockImplementation(async () => {
				reviewStarted.resolve();
				await finishReview.promise;
				advisorAgent.state.messages.push(advisorMessage(0.1, 1));
			});

			const overview = () => reviewSession.getAdvisorStatusOverview().advisors[0];

			// Fresh runtime, nothing reviewed yet — the eye stays open at rest.
			expect(overview()).toMatchObject({ yielded: false, reviewing: false });
			expect(painted).toContain("Advisor activity fixture");

			// Mid-turn — masked open even with an empty backlog.
			reviewSession.agent.state.isStreaming = true;
			expect(overview()).toMatchObject({ yielded: false, reviewing: false });
			reviewSession.agent.state.isStreaming = false;

			const turn = reviewSession.agent.prompt("do work");
			try {
				if (dispatch === "held") {
					await turn;
					expect(painted).toContain("Advisor activity fixture");
					// Drain while the primary is already idle; no unrelated primary event can repaint it.
					reviewSession.prepareForHeadlessAdvisorDrain();
				}
				await reviewStarted.promise;
				expect(overview()).toMatchObject({ yielded: false, reviewing: true });
				expect(painted).toContain("reviewing");
				expect(painted).not.toContain("Advisor activity fixture");
			} finally {
				finishReview.resolve();
				await turn;
				await reviewSession.waitForAdvisorCatchup(2000);
			}
			expect(overview()).toMatchObject({ yielded: true, reviewing: false });
			await Promise.resolve();
			expect(painted).toContain("Advisor activity fixture");
			expect(painted).not.toContain("reviewing");
		} finally {
			unmount();
			line.dispose();
			await reviewSession.dispose();
		}
	});
	it("attributes advisor subscription spend after teardown without rescanning the catalog", () => {
		// #10131: with the runtime gone, isUsingSubscription() must read the
		// attribution captured as spend accrued, not fall back to a per-render
		// getAvailable() catalog scan (which reads credential files per provider).
		const subscriptionSpy = vi.spyOn(modelRegistry, "isUsingSubscription").mockReturnValue(true);
		try {
			const advisor = enableAdvisor();
			appendAdvisorCost(advisor, 0.5, 1);
			session.setAdvisorEnabled(false);
			expect(session.isAdvisorActive()).toBe(false);
			expect(session.getAdvisorCost()).toBeCloseTo(0.5, 8);

			const scanSpy = vi.spyOn(modelRegistry, "getAvailable");
			expect(session.isAdvisorUsingSubscription()).toBe(true);
			expect(scanSpy).not.toHaveBeenCalled();
			scanSpy.mockRestore();
		} finally {
			subscriptionSpy.mockRestore();
		}
	});
	it("does not attribute paid spend to a subscription after a zero-cost subscription turn", () => {
		let usingSubscription = false;
		const subscriptionSpy = vi
			.spyOn(modelRegistry, "isUsingSubscription")
			.mockImplementation(() => usingSubscription);
		try {
			const advisor = enableAdvisor();
			appendAdvisorCost(advisor, 0.5, 1);
			usingSubscription = true;
			appendAdvisorCost(advisor, 0, 2);
			session.setAdvisorEnabled(false);

			expect(session.getAdvisorCost()).toBeCloseTo(0.5, 8);
			expect(session.isAdvisorUsingSubscription()).toBe(false);
		} finally {
			subscriptionSpy.mockRestore();
		}
	});
	it("retains total advisor cost after the live roster changes", () => {
		const advisor = enableAdvisor();
		appendAdvisorCost(advisor, 0.5, 1);

		expect(session.applyAdvisorConfigs([{ name: "Security" }], undefined)).toBe(1);
		expect(session.getAdvisorCost()).toBeCloseTo(0.5, 8);
		expect(session.formatAdvisorStatus()).toContain("$0.5000");
	});
	it("applies a replacement advisor roster to the live status", () => {
		enableAdvisor();

		// Apply first roster.
		expect(session.applyAdvisorConfigs([{ name: "Security" }], undefined)).toBe(1);
		expect(session.getAdvisorStats().advisors.map(advisor => advisor.name)).toEqual(["Security"]);

		// Apply a second, different roster over the live one.
		expect(
			session.applyAdvisorConfigs(
				[
					{ name: "Architecture", instructions: "Review module boundaries." },
					{ name: "Testing", instructions: "Require regression coverage." },
				],
				"Keep advice concrete.",
			),
		).toBe(2);
		expect(session.getAdvisorStats().advisors.map(advisor => advisor.name)).toEqual(["Architecture", "Testing"]);
		const advisor = session.getAdvisorAgent();
		if (!advisor) throw new Error("Expected Architecture advisor");
		const advisorPrompt = advisor.state.systemPrompt.join("\n");
		expect(advisorPrompt).toContain("Keep advice concrete.");
		expect(advisorPrompt).toContain("Review module boundaries.");
	});
	it("keeps the live roster when WATCHDOG.yml changes on disk until an apply", async () => {
		enableAdvisor();
		expect(session.applyAdvisorConfigs([{ name: "Before" }], undefined)).toBe(1);

		// Another omp, an editor or an agent rewrites the file. Nothing watches it, so this
		// session (and every other open one) keeps its advisors until `Save & apply` runs.
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "watchdog-live-"));
		try {
			await Bun.write(path.join(dir, "WATCHDOG.yml"), "advisors:\n  - name: After\n");
			// A negative contract has no event to await; give a would-be watcher (300 ms debounce
			// when one existed) time to fire and change the roster.
			await Bun.sleep(600);
			expect(session.getAdvisorStats().advisors.map(advisor => advisor.name)).toEqual(["Before"]);

			const found = await advisorConfig.discoverAdvisorConfigs(dir, dir);
			expect(session.applyAdvisorConfigs(found.advisors, found.sharedInstructions)).toBe(1);
			expect(session.getAdvisorStats().advisors.map(advisor => advisor.name)).toEqual(["After"]);
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
	it("restarts only the advisor whose configuration changed", () => {
		enableAdvisor();
		const roster = [{ name: "Security" }, { name: "Testing", instructions: "Require regression coverage." }];
		expect(session.applyAdvisorConfigs(roster, undefined)).toBe(2);
		const before = session.getAdvisorAgentsByName();

		expect(
			session.applyAdvisorConfigs(
				[roster[0]!, { name: "Testing", instructions: "Require regression coverage and a failing test first." }],
				undefined,
			),
		).toBe(2);
		const after = session.getAdvisorAgentsByName();

		expect(after.get("Security")).toBe(before.get("Security"));
		expect(after.get("Testing")).not.toBe(before.get("Testing"));
		expect(after.get("Testing")?.state.systemPrompt.join("\n")).toContain("a failing test first");
	});
	it("keeps every advisor when the roster is applied unchanged or only reordered", () => {
		enableAdvisor();
		expect(session.applyAdvisorConfigs([{ name: "Security" }, { name: "Testing" }], undefined)).toBe(2);
		const before = session.getAdvisorAgentsByName();

		expect(session.applyAdvisorConfigs([{ name: "Security" }, { name: "Testing" }], undefined)).toBe(2);
		expect(session.getAdvisorAgentsByName().get("Security")).toBe(before.get("Security"));
		expect(session.getAdvisorAgentsByName().get("Testing")).toBe(before.get("Testing"));

		expect(session.applyAdvisorConfigs([{ name: "Testing" }, { name: "Security" }], undefined)).toBe(2);
		expect(session.getAdvisorAgentsByName().get("Security")).toBe(before.get("Security"));
		expect(session.getAdvisorAgentsByName().get("Testing")).toBe(before.get("Testing"));
	});
	it("restarts every advisor when the shared instructions change, since they feed each prompt", () => {
		enableAdvisor();
		expect(session.applyAdvisorConfigs([{ name: "Security" }, { name: "Testing" }], "Be brief.")).toBe(2);
		const before = session.getAdvisorAgentsByName();

		expect(session.applyAdvisorConfigs([{ name: "Security" }, { name: "Testing" }], "Be thorough.")).toBe(2);
		const after = session.getAdvisorAgentsByName();

		expect(after.get("Security")).not.toBe(before.get("Security"));
		expect(after.get("Testing")).not.toBe(before.get("Testing"));
		expect(after.get("Security")?.state.systemPrompt.join("\n")).toContain("Be thorough.");
	});
	it("stops only the advisor removed from the roster and keeps the rest running", () => {
		enableAdvisor();
		expect(session.applyAdvisorConfigs([{ name: "Security" }, { name: "Testing" }], undefined)).toBe(2);
		const before = session.getAdvisorAgentsByName();

		expect(session.applyAdvisorConfigs([{ name: "Testing" }], undefined)).toBe(1);
		const after = session.getAdvisorAgentsByName();

		expect([...after.keys()]).toEqual(["Testing"]);
		expect(after.get("Testing")).toBe(before.get("Testing"));
	});
	it("does not hand a surviving slug to a different advisor when names collide", () => {
		enableAdvisor();
		// "A B" and "A-B" both slugify to "a-b"; the second is suffixed, so the slug follows roster order.
		expect(
			session.applyAdvisorConfigs(
				[
					{ name: "A B", instructions: "first" },
					{ name: "A-B", instructions: "second" },
				],
				undefined,
			),
		).toBe(2);
		const before = session.getAdvisorAgentsByName();

		// Dropping the first moves "A-B" onto the slug "a-b" that "A B" held. It is a different
		// advisor, so it must not inherit the old runtime just because the slug matches.
		expect(session.applyAdvisorConfigs([{ name: "A-B", instructions: "second" }], undefined)).toBe(1);
		const after = session.getAdvisorAgentsByName();

		expect([...after.keys()]).toEqual(["A-B"]);
		expect(after.get("A-B")).not.toBe(before.get("A B"));
		expect(after.get("A-B")?.state.systemPrompt.join("\n")).toContain("second");
		expect(after.get("A-B")?.state.systemPrompt.join("\n")).not.toContain("first");
	});
	it("keeps a surviving advisor's queued note when another advisor restarts or is removed", async () => {
		cfgAdvisorCurator.set(session.settings, "off");
		enableAdvisor();
		expect(session.applyAdvisorConfigs([{ name: "Security" }, { name: "Testing" }], undefined)).toBe(2);

		const tool = session
			.getAdvisorAgentsByName()
			.get("Security")
			?.state.tools.find(candidate => candidate.name === "advise");
		if (!(tool instanceof advisorModule.AdviseTool)) throw new Error("Missing advise tool");
		// While the primary streams, a nit is queued on the shared yield queue as an aside.
		session.agent.state.isStreaming = true;
		try {
			await tool.execute("kept-advisor", { note: "Check the retry budget before merging.", severity: "nit" });
		} finally {
			session.agent.state.isStreaming = false;
		}

		// Unsubscribing the shared consumer rejects and drops every queued advisor entry, so a partial
		// stop that tears it down would lose the note this still-running advisor already raised.
		expect(
			session.applyAdvisorConfigs([{ name: "Security" }, { name: "Testing", instructions: "changed" }], undefined),
		).toBe(2);
		expect(session.applyAdvisorConfigs([{ name: "Security" }], undefined)).toBe(1);

		const cards = session.yieldQueue
			.drainLazy()
			.map(build => build())
			.filter(message => message?.role === "custom" && message.customType === "advisor");
		expect(cards.filter(card => JSON.stringify(card).includes("Check the retry budget"))).toHaveLength(1);
	});
	describe("live aside curation", () => {
		afterEach(() => {
			// Full-suite safety: never leave the judge resolver patched for later files.
			vi.restoreAllMocks();
		});

		async function waitForQueuedAdvisorNotes(count: number): Promise<string[]> {
			// The coalescing window is a real timer inside the session, so there is no event to await;
			// poll the queue with a bounded budget (documented exception to the no-timers rule).
			const seen: string[] = [];
			for (let attempt = 0; attempt < 80 && seen.length < count; attempt++) {
				await Bun.sleep(25);
				for (const build of session.yieldQueue.drainLazy()) {
					const card = build();
					if (card?.role === "custom" && card.customType === "advisor") seen.push(JSON.stringify(card));
				}
			}
			return seen;
		}

		function adviseToolOf(name: string): advisorModule.AdviseTool {
			const tool = session
				.getAdvisorAgentsByName()
				.get(name)
				?.state.tools.find(candidate => candidate.name === "advise");
			if (!(tool instanceof advisorModule.AdviseTool)) throw new Error(`Missing advise tool for ${name}`);
			return tool;
		}

		it("delivers a lone streaming note after the coalescing window with the curator at its default", async () => {
			enableAdvisor();
			expect(session.applyAdvisorConfigs([{ name: "Security" }], undefined)).toBe(1);
			session.agent.state.isStreaming = true;
			try {
				await adviseToolOf("Security").execute("lone", { note: "Guard the retry budget.", severity: "nit" });
			} finally {
				session.agent.state.isStreaming = false;
			}
			const delivered = await waitForQueuedAdvisorNotes(1);
			expect(delivered.filter(card => card.includes("Guard the retry budget"))).toHaveLength(1);
		});

		it("keeps the turn counter in the card details for the UI but never in the text the agent reads", async () => {
			enableAdvisor();
			expect(session.applyAdvisorConfigs([{ name: "Security" }], undefined)).toBe(1);
			session.agent.state.isStreaming = true;
			try {
				await adviseToolOf("Security").execute("t1", { note: "Guard the retry budget.", severity: "nit" });
			} finally {
				session.agent.state.isStreaming = false;
			}
			const [card] = await waitForQueuedAdvisorNotes(1);
			const message = JSON.parse(card) as { content: string; details: { notes: { turn?: number }[] } };

			// The chat card shows how stale a note is from its stamped turn.
			expect(message.details.notes[0]?.turn).toBeTypeOf("number");
			// The advisory text the primary reads carries the note, not the internal counter.
			expect(message.content).toContain("Guard the retry budget");
			expect(message.content).not.toMatch(/\bturn\b/);
		});

		it("drops a note held in the coalescing window when the advisor is turned off and back on", async () => {
			enableAdvisor();
			expect(session.applyAdvisorConfigs([{ name: "Security" }], undefined)).toBe(1);
			session.agent.state.isStreaming = true;
			try {
				await adviseToolOf("Security").execute("held", {
					note: "Stale finding held in the window.",
					severity: "nit",
				});
			} finally {
				session.agent.state.isStreaming = false;
			}

			// Off then on inside the 250ms window: the note belonged to a run the user switched off.
			session.setAdvisorEnabled(false);
			session.setAdvisorEnabled(true);

			const delivered = await waitForQueuedAdvisorNotes(1);
			expect(delivered.join("\n")).not.toContain("Stale finding held in the window");
		});

		it("does not deliver the result of a judgment that was in flight when the advisor was turned off", async () => {
			const judging = Promise.withResolvers<{ answers: Record<string, unknown> }>();
			const entered = Promise.withResolvers<void>();
			let judgeSignal: AbortSignal | undefined;
			vi.spyOn(judgment, "resolveJudge").mockReturnValue({
				judge: async (_request: unknown, options?: { signal?: AbortSignal }) => {
					judgeSignal = options?.signal;
					entered.resolve();
					return judging.promise;
				},
			} as unknown as judgment.ChainJudge);

			enableAdvisor();
			expect(session.applyAdvisorConfigs([{ name: "Security" }, { name: "Testing" }], undefined)).toBe(2);
			session.agent.state.isStreaming = true;
			try {
				await adviseToolOf("Security").execute("j1", { note: "In-flight finding one.", severity: "nit" });
				await adviseToolOf("Testing").execute("j2", { note: "In-flight finding two.", severity: "nit" });
			} finally {
				session.agent.state.isStreaming = false;
			}
			await entered.promise;

			expect(judgeSignal?.aborted).toBe(false);
			session.setAdvisorEnabled(false);
			// The request itself is cancelled, not only its result ignored: it is billed until it answers.
			expect(judgeSignal?.aborted).toBe(true);
			judging.resolve({ answers: {} });
			session.setAdvisorEnabled(true);

			const delivered = await waitForQueuedAdvisorNotes(1);
			expect(delivered.join("\n")).not.toContain("In-flight finding");
		});

		it("holds nits for the coalescing window so parallel advisors can be curated together", async () => {
			let judgeCalls = 0;
			vi.spyOn(judgment, "resolveJudge").mockReturnValue({
				judge: async () => {
					judgeCalls++;
					return { answers: {} };
				},
			} as unknown as judgment.ChainJudge);

			enableAdvisor();
			expect(session.applyAdvisorConfigs([{ name: "Security" }, { name: "Testing" }], undefined)).toBe(2);
			vi.useFakeTimers();
			try {
				session.agent.state.isStreaming = true;
				try {
					await adviseToolOf("Security").execute("w1", { note: "Window finding one.", severity: "nit" });
					await adviseToolOf("Testing").execute("w2", { note: "Window finding two.", severity: "nit" });
				} finally {
					session.agent.state.isStreaming = false;
				}

				// Hold the clock inside the window even if the test process is busy.
				vi.advanceTimersByTime(40);
				expect(judgeCalls).toBe(0);
				expect(session.yieldQueue.drainLazy()).toHaveLength(0);

				// After the window the pair is judged together and both notes are delivered.
				vi.advanceTimersByTime(250);
				vi.useRealTimers();
				const delivered = (await waitForQueuedAdvisorNotes(2)).join("\n");
				expect(judgeCalls).toBe(1);
				expect(delivered).toContain("Window finding one");
				expect(delivered).toContain("Window finding two");
			} finally {
				vi.useRealTimers();
			}
		});

		it("delivers both groups when a second batch starts while the first is still being judged", async () => {
			const first = Promise.withResolvers<{ answers: Record<string, unknown> }>();
			let judgeCalls = 0;
			vi.spyOn(judgment, "resolveJudge").mockReturnValue({
				judge: async () => {
					judgeCalls++;
					// The first group's judgment stays open until the test releases it, after the second
					// group has already started; later groups resolve immediately.
					return judgeCalls === 1 ? first.promise : { answers: {} };
				},
			} as unknown as judgment.ChainJudge);

			enableAdvisor();
			expect(session.applyAdvisorConfigs([{ name: "Security" }, { name: "Testing" }], undefined)).toBe(2);
			session.agent.state.isStreaming = true;
			try {
				await adviseToolOf("Security").execute("g1a", { note: "Alpha finding one.", severity: "nit" });
				await adviseToolOf("Testing").execute("g1b", { note: "Alpha finding two.", severity: "nit" });
				// Let the first group's window elapse so its judgment is in flight.
				for (let attempt = 0; attempt < 200 && judgeCalls < 1; attempt++) await Bun.sleep(25);
				expect(judgeCalls).toBe(1);
				await adviseToolOf("Security").execute("g2a", { note: "Beta finding one.", severity: "nit" });
				await adviseToolOf("Testing").execute("g2b", { note: "Beta finding two.", severity: "nit" });
				for (let attempt = 0; attempt < 200 && judgeCalls < 2; attempt++) await Bun.sleep(25);
				expect(judgeCalls).toBe(2);
			} finally {
				session.agent.state.isStreaming = false;
			}
			first.resolve({ answers: {} });

			const delivered = (await waitForQueuedAdvisorNotes(4)).join("\n");
			expect(delivered).toContain("Alpha finding one");
			expect(delivered).toContain("Alpha finding two");
			expect(delivered).toContain("Beta finding one");
			expect(delivered).toContain("Beta finding two");
		});
	});
	it("keeps a running advisor's own status through a roster apply that restarts another", () => {
		enableAdvisor();
		expect(session.applyAdvisorConfigs([{ name: "Security" }, { name: "Testing" }], undefined)).toBe(2);
		expect(
			session.applyAdvisorConfigs([{ name: "Security" }, { name: "Testing", instructions: "changed" }], undefined),
		).toBe(2);

		const overview = session.getAdvisorStatusOverview();
		expect(overview.advisors.map(advisor => [advisor.name, advisor.status])).toEqual([
			["Security", "running"],
			["Testing", "running"],
		]);
	});
	it("uses a roster saved while the advisor is disabled once it is enabled", () => {
		session.settings.setModelRole("advisor", `${model.provider}/${model.id}`);
		expect(session.isAdvisorEnabled()).toBe(false);

		expect(
			session.applyAdvisorConfigs(
				[{ name: "Architecture", instructions: "Review module boundaries." }],
				"Keep advice concrete.",
			),
		).toBe(0);
		expect(session.setAdvisorEnabled(true)).toBe(true);

		expect(session.getAdvisorStats().advisors.map(advisor => advisor.name)).toEqual(["Architecture"]);
		const advisorPrompt = session.getAdvisorAgent()?.state.systemPrompt.join("\n");
		expect(advisorPrompt).toContain("Keep advice concrete.");
		expect(advisorPrompt).toContain("Review module boundaries.");
	});
	it("retains cumulative advisor cost after an in-session history rewrite", async () => {
		const advisor = enableAdvisor();
		appendAdvisorCost(advisor, 0.5, 1);
		sessionManager.appendMessage({
			role: "user",
			content: [
				{ type: "text", text: "look" },
				{ type: "image", data: "iVBORw0KGgo", mimeType: "image/png" },
			],
			timestamp: 2,
		});

		expect(session.getAdvisorCost()).toBeCloseTo(0.5, 8);
		expect(await session.dropImages()).toMatchObject({ removed: 1 });
		expect(advisor.state.messages).toHaveLength(0);
		expect(session.getAdvisorCost()).toBeCloseTo(0.5, 8);
		expect(session.getAdvisorStats().cost).toBeCloseTo(0.5, 8);
		expect(session.formatAdvisorStatus()).toContain("$0.5000");
	});
	it("retains cumulative advisor cost when reloading the same session", async () => {
		const advisor = enableAdvisor();
		appendAdvisorCost(advisor, 0.5, 1);

		await session.reload();

		expect(session.getAdvisorCost()).toBeCloseTo(0.5, 8);
	});
	it("restores advisor recording when a session switch fails before reset", async () => {
		const advisor = enableAdvisor();
		appendAdvisorCost(advisor, 0.5, 1);
		const previousSessionFile = sessionManager.getSessionFile();
		const targetSessionFile = await createTempEmptySessionFile();
		const failure = new Error("switch failed before advisor reset");
		const setSessionFile = sessionManager.setSessionFile.bind(sessionManager);
		vi.spyOn(sessionManager, "setSessionFile").mockImplementation(async file => {
			await setSessionFile(file);
			throw failure;
		});

		await expect(session.switchSession(targetSessionFile)).rejects.toThrow(failure);

		expect(sessionManager.getSessionFile()).toBe(previousSessionFile);
		expect(session.getAdvisorCost()).toBeCloseTo(0.5, 8);
		if (!previousSessionFile) throw new Error("Expected the previous session to be persisted");
		appendAdvisorCost(advisor, 0.25, 2);
		expect(session.getAdvisorCost()).toBeCloseTo(0.75, 8);
		await session.dispose();
		expect((await loadAdvisorTranscriptCosts(previousSessionFile)).get("")).toBeCloseTo(0.75, 8);
	});
	it("adopts only the target session's recorded advisor cost after a switch", async () => {
		const advisor = enableAdvisor();
		appendAdvisorCost(advisor, 0.5, 1);
		const targetSessionFile = await createTempEmptySessionFile();
		await writeAdvisorTranscript(targetSessionFile, "__advisor.jsonl", [0.25]);
		const setSessionFile = sessionManager.setSessionFile.bind(sessionManager);
		vi.spyOn(sessionManager, "setSessionFile").mockImplementation(async file => {
			await setSessionFile(file);
			// Reproduce an old advisor finishing after the target file became active.
			appendAdvisorCost(advisor, 9, 2);
		});

		expect(await session.switchSession(targetSessionFile)).toBe(true);
		expect(session.getAdvisorCost()).toBeCloseTo(0.25, 8);
		await session.dispose();
		expect((await loadAdvisorTranscriptCosts(targetSessionFile)).get("")).toBeCloseTo(0.25, 8);
	});
	it("hydrates persisted advisor cost during SDK session startup", async () => {
		const sessionFile = await createTempEmptySessionFile();
		await writeAdvisorTranscript(sessionFile, "__advisor.jsonl", [0.5]);
		// A subagent advisor writes one directory deeper; its spend belongs to that
		// subagent and must not inflate the resumed primary conversation.
		await writeAdvisorTranscript(
			path.join(sessionFile.slice(0, -".jsonl".length), "SubAgent.jsonl"),
			"__advisor.jsonl",
			[9],
		);
		const settings = Settings.isolated({
			"async.enabled": false,
			"advisor.enabled": true,
			"compaction.enabled": false,
		});
		settings.setModelRole("advisor", `${model.provider}/${model.id}`);
		const result = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			sessionManager: await SessionManager.open(sessionFile),
			authStorage,
			modelRegistry,
			settings,
			model,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			workspaceTree: {
				rootPath: tempDir.path(),
				rendered: "",
				truncated: false,
				totalLines: 0,
				agentsMdFiles: [],
			},
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
		});
		try {
			// The scan runs off the critical path now (issue #9553), so await the
			// backfill signal the session exposes rather than a wall-clock guess.
			await result.session.advisorCostRestore;
			expect(result.session.getAdvisorCost()).toBeCloseTo(0.5, 8);
		} finally {
			await result.session.dispose();
		}
	});
	it("seeds persisted advisor spend when no turn has been billed yet", () => {
		enableAdvisor();
		session.restoreInitialAdvisorCosts(new Map([["", 0.5]]));
		expect(session.getAdvisorCost()).toBeCloseTo(0.5, 8);
	});
	it("attributes restored advisor spend to a subscription without a catalog scan", () => {
		// #10131 follow-up: with no live runtime, subscription attribution comes
		// from the providers that billed the restored spend, re-derived via the
		// current subscription credentials — never a per-render getAvailable() scan.
		const subscriptionSpy = vi
			.spyOn(authStorage.credentials, "hasSubscription")
			.mockImplementation(provider => provider === "anthropic");
		const scanSpy = vi.spyOn(modelRegistry, "getAvailable");
		try {
			session.restoreInitialAdvisorCosts(new Map([["", 0.5]]), new Map(), new Map([["", new Set(["anthropic"])]]));
			expect(session.isAdvisorActive()).toBe(false);
			expect(session.getAdvisorCost()).toBeCloseTo(0.5, 8);
			expect(session.isAdvisorUsingSubscription()).toBe(true);
			expect(scanSpy).not.toHaveBeenCalled();
		} finally {
			scanSpy.mockRestore();
			subscriptionSpy.mockRestore();
		}
	});
	it("does not attribute restored advisor spend to a subscription without subscription credentials", () => {
		const subscriptionSpy = vi.spyOn(authStorage.credentials, "hasSubscription").mockReturnValue(false);
		try {
			session.restoreInitialAdvisorCosts(new Map([["", 0.5]]), new Map(), new Map([["", new Set(["anthropic"])]]));
			expect(session.getAdvisorCost()).toBeCloseTo(0.5, 8);
			expect(session.isAdvisorUsingSubscription()).toBe(false);
		} finally {
			subscriptionSpy.mockRestore();
		}
	});
	it("adds a turn billed while the resume scan is running to persisted spend", async () => {
		const restore = Promise.withResolvers<Map<string, number>>();
		const events: string[] = [];
		const unsubscribe = session.subscribe(event => events.push(event.type));
		const load = vi.spyOn(advisorModule, "loadAdvisorTranscriptCosts").mockImplementation(async (_file, options) => {
			await options?.beforeSnapshot;
			options?.onSnapshot?.();
			return restore.promise;
		});
		try {
			const advisor = enableAdvisor();
			session.beginInitialAdvisorCostRestore();
			appendAdvisorCost(advisor, 0.25, 1);
			restore.resolve(new Map([["", 0.5]]));
			await session.advisorCostRestore;

			expect(session.getAdvisorCost()).toBeCloseTo(0.75, 8);
			expect(events).toContain("advisor_cost_changed");
		} finally {
			unsubscribe();
			load.mockRestore();
		}
	});
	it("cancels an initial cost restore when the session is disposed", async () => {
		const restore = Promise.withResolvers<Map<string, number>>();
		let shouldContinue: (() => boolean) | undefined;
		const load = vi.spyOn(advisorModule, "loadAdvisorTranscriptCosts").mockImplementation((_file, options) => {
			shouldContinue = options?.shouldContinue;
			options?.onSnapshot?.();
			return restore.promise;
		});
		try {
			session.beginInitialAdvisorCostRestore();
			expect(shouldContinue?.()).toBe(true);
			session.beginDispose();
			expect(shouldContinue?.()).toBe(false);
			restore.resolve(new Map([["", 0.5]]));
			await session.advisorCostRestore;

			expect(session.getAdvisorCost()).toBe(0);
		} finally {
			load.mockRestore();
		}
	});
	it("ignores an initial cost restore after the active session changes", async () => {
		const restore = Promise.withResolvers<Map<string, number>>();
		const load = vi.spyOn(advisorModule, "loadAdvisorTranscriptCosts").mockImplementation((_file, options) => {
			options?.onSnapshot?.();
			return restore.promise;
		});
		try {
			session.beginInitialAdvisorCostRestore();
			await session.newSession();
			restore.resolve(new Map([["", 0.5]]));
			await session.advisorCostRestore;

			expect(session.getAdvisorCost()).toBe(0);
		} finally {
			load.mockRestore();
		}
	});
	it("starts a new session with only post-transition advisor cost", async () => {
		const advisor = enableAdvisor();
		appendAdvisorCost(advisor, 0.5, 1);
		const newSession = sessionManager.newSession.bind(sessionManager);
		vi.spyOn(sessionManager, "newSession").mockImplementation(async options => {
			const result = await newSession(options);
			appendAdvisorCost(advisor, 9, 2);
			return result;
		});

		await session.newSession();
		const replacementSessionFile = session.sessionFile;
		if (!replacementSessionFile) throw new Error("Expected the replacement session to be persisted");
		sessionManager.appendMessage({ role: "user", content: "start replacement session", timestamp: 3 });
		await sessionManager.flush();
		appendAdvisorCost(advisor, 0.25, 3);
		expect(session.getAdvisorCost()).toBeCloseTo(0.25, 8);
		await session.dispose();
		expect((await loadAdvisorTranscriptCosts(replacementSessionFile)).get("")).toBeCloseTo(0.25, 8);
	});
	it("records an advisor completion that races abort onto the previous session", async () => {
		const advisor = enableAdvisor();
		const previousSessionFile = session.sessionFile;
		if (!previousSessionFile) throw new Error("Expected the previous session to be persisted");
		appendAdvisorCost(advisor, 0.5, 1);

		let injected = false;
		const abort = advisor.abort.bind(advisor);
		vi.spyOn(advisor, "abort").mockImplementation((reason?: unknown) => {
			if (!injected) {
				injected = true;
				// Provider completes with billed usage while we stop the advisor for /new.
				appendAdvisorCost(advisor, 0.41, 2);
			}
			return abort(reason);
		});

		await session.newSession();
		const replacementSessionFile = session.sessionFile;
		if (!replacementSessionFile) throw new Error("Expected the replacement session to be persisted");
		expect(session.getAdvisorCost()).toBe(0);
		await session.dispose();

		expect((await loadAdvisorTranscriptCosts(previousSessionFile)).get("")).toBeCloseTo(0.91, 8);
		expect((await loadAdvisorTranscriptCosts(replacementSessionFile)).get("")).toBeUndefined();
	});
	it("restores advisor recording when a new session fails before commit", async () => {
		const advisor = enableAdvisor();
		const previousSessionFile = session.sessionFile;
		if (!previousSessionFile) throw new Error("Expected the previous session to be persisted");
		appendAdvisorCost(advisor, 0.5, 1);
		const failure = new Error("new session failed");
		vi.spyOn(sessionManager, "newSession").mockRejectedValue(failure);

		await expect(session.newSession()).rejects.toThrow(failure);

		expect(advisor.state.messages).toHaveLength(1);
		appendAdvisorCost(advisor, 0.25, 4);
		expect(session.getAdvisorCost()).toBeCloseTo(0.75, 8);
		await session.dispose();

		expect((await loadAdvisorTranscriptCosts(previousSessionFile)).get("")).toBeCloseTo(0.75, 8);
	});
	it("does not record a late advisor turn into a branched session", async () => {
		const advisor = enableAdvisor();
		sessionManager.appendMessage({ role: "user", content: "ancestor", timestamp: 1 });
		sessionManager.appendMessage({ role: "user", content: "branch point", timestamp: 2 });
		const entryId = sessionManager.getLeafId();
		if (!entryId) throw new Error("Expected a branchable entry");
		const createBranchedSession = sessionManager.createBranchedSession.bind(sessionManager);
		vi.spyOn(sessionManager, "createBranchedSession").mockImplementation(parentId => {
			const result = createBranchedSession(parentId);
			queueMicrotask(() => appendAdvisorCost(advisor, 9, 3));
			return result;
		});

		await expect(session.branch(entryId)).resolves.toMatchObject({ cancelled: false });
		const replacementSessionFile = session.sessionFile;
		if (!replacementSessionFile) throw new Error("Expected the replacement session to be persisted");
		appendAdvisorCost(advisor, 0.25, 4);
		expect(session.getAdvisorCost()).toBeCloseTo(0.25, 8);
		await session.dispose();

		expect((await loadAdvisorTranscriptCosts(replacementSessionFile)).get("")).toBeCloseTo(0.25, 8);
	});
	it("keeps advisor cost across a fork of the same conversation", async () => {
		const advisor = enableAdvisor();
		sessionManager.appendMessage({ role: "user", content: "keep me", timestamp: 1 });
		appendAdvisorCost(advisor, 0.5, 1);
		const previousSessionFile = sessionManager.getSessionFile();
		const fork = sessionManager.fork.bind(sessionManager);
		vi.spyOn(sessionManager, "fork").mockImplementation(async () => {
			const result = await fork();
			// Reproduce the outgoing advisor finalizing after the fork selected its file.
			appendAdvisorCost(advisor, 9, 2);
			return result;
		});

		expect(await session.fork()).toBe(true);

		// A fork copies the entries and artifacts and keeps the messages, so the
		// conversation continues under a new file and its spend continues with it.
		expect(sessionManager.getSessionFile()).not.toBe(previousSessionFile);
		expect(session.getAdvisorCost()).toBeCloseTo(0.5, 8);
		expect(advisor.state.messages).toContainEqual(advisorMessage(0.5, 1));
		const forkedSessionFile = sessionManager.getSessionFile();
		if (!forkedSessionFile) throw new Error("Expected the forked session to be persisted");
		await session.dispose();
		expect((await loadAdvisorTranscriptCosts(forkedSessionFile)).get("")).toBeCloseTo(0.5, 8);
	});
	it("restores advisor recording when a fork fails", async () => {
		const advisor = enableAdvisor();
		appendAdvisorCost(advisor, 0.5, 1);
		const previousSessionFile = sessionManager.getSessionFile();
		if (!previousSessionFile) throw new Error("Expected the previous session to be persisted");
		const failure = new Error("fork failed");
		vi.spyOn(sessionManager, "fork").mockRejectedValue(failure);

		await expect(session.fork()).rejects.toThrow(failure);

		expect(sessionManager.getSessionFile()).toBe(previousSessionFile);
		expect(session.getAdvisorCost()).toBeCloseTo(0.5, 8);
		appendAdvisorCost(advisor, 0.25, 2);
		expect(session.getAdvisorCost()).toBeCloseTo(0.75, 8);
		await session.dispose();
		expect((await loadAdvisorTranscriptCosts(previousSessionFile)).get("")).toBeCloseTo(0.75, 8);
	});
	it("commits a handoff on the same branch while an advisor is attached", async () => {
		const generate = vi.spyOn(compactionModule, "generateHandoffFromContext");
		generate.mockResolvedValue("## Goal\nContinue from here");
		try {
			const advisor = enableAdvisor();
			prepareHandoffConversation(advisor);
			cfgCompactionKeepRecentTokens.set(session.settings, 1);
			const sessionFile = session.sessionFile;

			await session.compact(undefined, { mode: "handoff" });
			expect(session.sessionFile).toBe(sessionFile);
			const compaction = sessionManager.getBranch().at(-1);
			if (compaction?.type !== "compaction") throw new Error("Expected handoff compaction entry");
			expect(compaction.summary).toContain("Continue from here");
		} finally {
			generate.mockRestore();
		}
	});
	it("clears advisor cost when a branch skips conversation restore", async () => {
		const extensionRunner = {
			hasHandlers: (eventType: string) => eventType === "session_before_branch",
			emit: async () => ({ skipConversationRestore: true }),
		} as unknown as ExtensionRunner;
		const branchDir = TempDir.createSync("@pi-advisor-branch-");
		const branchManager = SessionManager.create(branchDir.path(), branchDir.path());
		const branchSession = new AgentSession({
			agent: new Agent({
				initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			}),
			sessionManager: branchManager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry,
			extensionRunner,
		});
		try {
			const advisor = enableAdvisor(branchSession);
			const branchPoint = { role: "user" as const, content: "branch point", timestamp: 1 };
			branchManager.appendMessage(branchPoint);
			const entryId = branchManager.getLeafId();
			if (!entryId) throw new Error("Expected a branchable entry");
			branchManager.appendMessage({ role: "user", content: "after the branch point", timestamp: 2 });
			branchSession.agent.replaceMessages(branchManager.buildSessionContext().messages);
			await branchManager.flush();
			appendAdvisorCost(advisor, 0.5, 1);

			expect(await branchSession.branch(entryId)).toMatchObject({ cancelled: false });

			// Restoring would rewind to the branch point; the extension owns that, so both
			// messages stay. Only the spend of the conversation we left must not follow.
			expect(branchSession.messages).toHaveLength(2);
			expect(branchSession.getAdvisorCost()).toBe(0);
		} finally {
			await branchSession.dispose();
			await branchDir.remove().catch(() => {});
		}
	});
	it("clears advisor cost when a branch hook throws after the session changed", async () => {
		const failure = new Error("session_branch handler failed");
		const extensionRunner = {
			hasHandlers: () => false,
			emit: async (event: { type: string }) => {
				if (event.type === "session_branch") throw failure;
				return undefined;
			},
		} as unknown as ExtensionRunner;
		const branchDir = TempDir.createSync("@pi-advisor-branch-fail-");
		const branchManager = SessionManager.create(branchDir.path(), branchDir.path());
		const branchSession = new AgentSession({
			agent: new Agent({
				initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			}),
			sessionManager: branchManager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry,
			extensionRunner,
		});
		try {
			const advisor = enableAdvisor(branchSession);
			branchManager.appendMessage({ role: "user", content: "branch point", timestamp: 1 });
			const entryId = branchManager.getLeafId();
			if (!entryId) throw new Error("Expected a branchable entry");
			const previousSessionFile = branchManager.getSessionFile();
			await branchManager.flush();
			appendAdvisorCost(advisor, 0.5, 1);

			await expect(branchSession.branch(entryId)).rejects.toThrow(failure);

			// The hook failed only after the branch had already taken over the transcript,
			// so the abandoned conversation's spend must not be billed to the new one.
			expect(branchManager.getSessionFile()).not.toBe(previousSessionFile);
			expect(branchSession.getAdvisorCost()).toBe(0);
			appendAdvisorCost(advisor, 0.25, 2);
			expect(branchSession.getAdvisorCost()).toBeCloseTo(0.25, 8);
		} finally {
			await branchSession.dispose();
			await branchDir.remove().catch(() => {});
		}
	});
	it("retries an advisor after a short authoritative usage-limit block", async () => {
		const mock = createMockModel({ responses: [{ content: ["primary complete"] }] });
		const primaryAgent = new Agent({
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			streamFn: mock.stream,
		});
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": true,
			"retry.baseDelayMs": 0,
			"retry.maxDelayMs": 100,
			"retry.maxRetries": 1,
			"retry.modelFallback": false,
		});
		settings.setModelRole("advisor", `${model.provider}/${model.id}`);
		const quotaSession = new AgentSession({
			agent: primaryAgent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
		});

		try {
			expect(quotaSession.setAdvisorEnabled(true)).toBe(true);
			const advisorAgent = quotaSession.getAdvisorAgent();
			if (!advisorAgent) throw new Error("Expected advisor agent to exist");
			const prompt = vi
				.spyOn(advisorAgent, "prompt")
				.mockRejectedValueOnce(
					new AIError.ProviderHttpError("Generic provider failure", 429, {
						code: "insufficient_quota",
					}),
				)
				.mockResolvedValue(undefined);
			const markUsageLimitReached = vi.spyOn(authStorage.limits, "markReached").mockImplementation(async () => {
				const deadline = Date.now() + 20;
				return {
					switched: false,
					blockedUntilMs: deadline,
					requestedBlockedUntilMs: deadline,
					reportResetAtMs: deadline,
				};
			});
			const advisorYielded = Promise.withResolvers<void>();
			const unsubscribe = quotaSession.subscribe(event => {
				if (event.type === "advisor_yielded") advisorYielded.resolve();
			});

			await quotaSession.prompt("Trigger advisor");
			await quotaSession.waitForIdle();
			await advisorYielded.promise;
			unsubscribe();

			expect(markUsageLimitReached).toHaveBeenCalledTimes(1);
			expect(prompt).toHaveBeenCalledTimes(2);
			expect(quotaSession.getAdvisorStatusOverview().advisors[0]).toMatchObject({
				status: "running",
				yielded: true,
			});
		} finally {
			await quotaSession.dispose();
			vi.restoreAllMocks();
		}
	});
	it("marks structurally classified advisor usage limits", async () => {
		const mock = createMockModel({
			responses: [
				{ content: ["primary complete"] },
				{
					content: [{ type: "toolCall", id: "continuing-turn", name: "missing-tool", arguments: {} }],
					stopReason: "toolUse",
				},
				{ content: ["primary still complete"] },
			],
		});
		const primaryAgent = new Agent({
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			streamFn: mock.stream,
		});
		const settings = Settings.isolated({ "compaction.enabled": false });
		settings.setModelRole("advisor", `${model.provider}/${model.id}`);
		const quotaSession = new AgentSession({
			agent: primaryAgent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
		});

		try {
			expect(quotaSession.setAdvisorEnabled(true)).toBe(true);
			const advisorAgent = quotaSession.getAdvisorAgent();
			if (!advisorAgent) throw new Error("Expected advisor agent to exist");
			vi.spyOn(advisorAgent, "prompt").mockRejectedValue(
				new AIError.ProviderHttpError("Generic provider failure", 429, { code: "insufficient_quota" }),
			);
			const markUsageLimitReached = vi
				.spyOn(authStorage.limits, "markReached")
				.mockResolvedValue({ switched: false });
			const advisorYielded = Promise.withResolvers<void>();
			const unsubscribe = quotaSession.subscribe(event => {
				if (event.type === "advisor_yielded") advisorYielded.resolve();
			});

			await quotaSession.prompt("Trigger advisor");
			await quotaSession.waitForIdle();

			expect(markUsageLimitReached).toHaveBeenCalledTimes(1);
			expect(markUsageLimitReached.mock.calls[0]?.[0]).toBe(model.provider);
			const quotaStatus = quotaSession.getAdvisorStatusOverview().advisors[0];
			expect(quotaStatus).toMatchObject({ yielded: true });
			expect(quotaStatus?.backlog).toBeGreaterThan(0);
			// A quota-paused runtime cannot accept work either — the streaming
			// mask must not reopen its eye mid-turn.
			quotaSession.agent.state.isStreaming = true;
			expect(quotaSession.getAdvisorStatusOverview().advisors[0]?.yielded).toBe(true);
			quotaSession.agent.state.isStreaming = false;

			// Repaint contract: advisor_yielded must have fired even though the
			// failed batch stays requeued (the quota latch makes yielded true).
			await advisorYielded.promise;
			unsubscribe();

			const adviseTool = advisorAgent.state.tools.find(tool => tool.name === "advise");
			if (!(adviseTool instanceof advisorModule.AdviseTool)) throw new Error("Expected advisor advise tool");
			adviseTool.beginUpdate(true);
			const deferred = await adviseTool.execute("deferred-before-quota", {
				note: "The final result still needs a regression test.",
				severity: "nit",
			});
			if (deferred.content.length === 0) throw new Error("Expected the advise tool to acknowledge the call");
			// Behavior, not wording: a note deferred behind an in-progress turn
			// holds only a reservation — it must stay out of the primary
			// transcript until the terminal-boundary flush below releases it.
			expect(
				quotaSession.messages.some(message =>
					JSON.stringify(message).includes("The final result still needs a regression test."),
				),
			).toBe(false);

			// The quota latch prevents another advisor dispatch. The tool boundary
			// must keep the note out of the continuing model request; terminal
			// completion may then release it into the primary transcript.
			await quotaSession.prompt("Complete another primary turn");
			await quotaSession.waitForIdle();
			const continuingCall = mock.calls[2];
			if (!continuingCall) throw new Error("Expected primary continuation call");
			expect(
				continuingCall.context.messages.some(message =>
					JSON.stringify(message).includes("The final result still needs a regression test."),
				),
			).toBe(false);
			expect(
				quotaSession.messages.some(
					message =>
						message.role === "custom" &&
						typeof message.content === "string" &&
						message.content.includes("The final result still needs a regression test."),
				),
			).toBe(true);
		} finally {
			await quotaSession.dispose();
			vi.restoreAllMocks();
		}
	});
	it("marks thrown usage limits classified only by canonical status (402/opaque)", async () => {
		const mock = createMockModel({ responses: [{ content: ["primary complete"] }] });
		const primaryAgent = new Agent({
			initialState: {
				model,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
			streamFn: mock.stream,
		});
		const settings = Settings.isolated({ "compaction.enabled": false });
		settings.setModelRole("advisor", `${model.provider}/${model.id}`);
		const quotaSession = new AgentSession({
			agent: primaryAgent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
			advisorTools: fixedAdvisorTools(),
		});

		try {
			expect(quotaSession.setAdvisorEnabled(true)).toBe(true);
			const advisorAgent = quotaSession.getAdvisorAgent();
			if (!advisorAgent) throw new Error("Expected advisor agent to exist");
			// Isolate the canonical-outcome fallback: a string statusCode is
			// invisible to AIError's structural classifier (numeric props only),
			// and the empty message parses to nothing — only
			// extractHttpStatusFromError + isUsageLimitOutcome (opaque 402 =
			// out of credits) recognize this shape.
			const thrown = Object.assign(new Error(""), { statusCode: "402" });
			expect(AIError.isUsageLimit(thrown)).toBe(false);
			vi.spyOn(advisorAgent, "prompt").mockRejectedValue(thrown);
			const markUsageLimitReached = vi
				.spyOn(authStorage.limits, "markReached")
				.mockResolvedValue({ switched: false });

			await quotaSession.prompt("Trigger advisor");
			await quotaSession.waitForIdle();

			expect(markUsageLimitReached).toHaveBeenCalledTimes(1);
			expect(markUsageLimitReached.mock.calls[0]?.[0]).toBe(model.provider);
		} finally {
			await quotaSession.dispose();
			vi.restoreAllMocks();
		}
	});

	it("propagates the resolved budget into the advisor model-visible system prompt", () => {
		// Contract: SessionAdvisors must render the resolved budget into the
		// prompt the advisor model actually receives. If the runtime stopped
		// supplying it, the template falls back to 4 and this fails.
		expect(session.setAdvisorEnabled(true)).toBe(true);
		session.applyAdvisorConfigs([{ name: "Strict", maxNotesPerUpdate: 1 }], undefined);
		let advisor = session.getAdvisorAgent();
		if (!advisor) throw new Error("Expected advisor agent");
		expect(advisor.state.systemPrompt.join("\n")).toContain("max 1 non-blockers + 1 `blocker`/update");

		cfgAdvisorMaxNotesPerUpdate.set(session.settings, 3);
		session.applyAdvisorConfigs([{ name: "Lenient" }], undefined, undefined);
		expect(session.setAdvisorEnabled(true)).toBe(true);
		advisor = session.getAdvisorAgent();
		if (!advisor) throw new Error("Expected advisor agent");
		expect(advisor.state.systemPrompt.join("\n")).toContain("max 3 non-blockers + 1 `blocker`/update");
	});

	it("enforces budget precedence through advisor calls: per-advisor > shared WATCHDOG.yml > settings > default", async () => {
		const exerciseBudget = async (prefix: string, budget: number): Promise<void> => {
			const advisor = session.getAdvisorAgent();
			if (!advisor) throw new Error("Expected advisor agent");
			const tool = advisor.state.tools?.find(candidate => candidate.name === "advise");
			if (!(tool instanceof advisorModule.AdviseTool)) throw new Error("Expected advise tool");

			tool.beginUpdate(true);
			for (let i = 1; i <= budget; i++) {
				const result = await tool.execute(`${prefix}-${i}`, {
					note: `${prefix} note ${i}`,
					severity: "concern",
				});
				// A concern raised mid-update is delivered live now; only the
				// admission budget still gates it.
				expect(JSON.stringify(result.content)).toContain("Delivered.");
			}
			const rejected = await tool.execute(`${prefix}-${budget + 1}`, {
				note: `${prefix} note ${budget + 1}`,
				severity: "concern",
			});
			expect(JSON.stringify(rejected.content)).toContain("budget is spent");
		};

		cfgAdvisorMaxNotesPerUpdate.set(session.settings, 2);
		expect(session.setAdvisorEnabled(true)).toBe(true);

		// Per-advisor (5) overrides shared (3) and settings (2).
		expect(session.applyAdvisorConfigs([{ name: "Specific", maxNotesPerUpdate: 5 }], undefined, 3)).toBe(1);
		await exerciseBudget("specific", 5);

		// Shared (3) overrides settings (2) when per-advisor is undefined.
		expect(session.applyAdvisorConfigs([{ name: "Inheriting" }], undefined, 3)).toBe(1);
		await exerciseBudget("inheriting", 3);

		// Settings (2) overrides the default (4) when shared and per-advisor are undefined.
		expect(session.applyAdvisorConfigs([{ name: "SettingsOnly" }], undefined, undefined)).toBe(1);
		await exerciseBudget("settings", 2);
	});

	it("filters WATCHDOG.yml advisors by scope (main vs subagent vs all)", () => {
		session.settings.setModelRole("advisor", `${model.provider}/${model.id}`);
		expect(session.setAdvisorEnabled(true)).toBe(true);
		const roster = [
			{ name: "Main Guard", scope: "main" as const },
			{ name: "Subagent Verifier", scope: "subagent" as const, includeReasoning: false },
			{ name: "Universal Guard", scope: "all" as const },
		];

		// Top-level main session builds main + all (2 advisors)
		expect(session.applyAdvisorConfigs(roster, undefined)).toBe(2);
		expect(session.getAdvisorStats().advisors.map(a => a.name)).toEqual(["Main Guard", "Universal Guard"]);

		// Subagent session builds subagent + all (2 advisors)
		const subAgent = new Agent({
			initialState: {
				model,
				systemPrompt: ["Subagent"],
				tools: [],
				messages: [],
			},
		});
		const subSettings = Settings.isolated({ "compaction.enabled": false, "advisor.enabled": true });
		subSettings.setModelRole("advisor", `${model.provider}/${model.id}`);
		const subSession = new AgentSession({
			agent: subAgent,
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings: subSettings,
			modelRegistry,
			agentKind: "sub",
			advisorConfigs: roster,
		});
		expect(subSession.getAdvisorStats().advisors.map(a => a.name)).toEqual(["Subagent Verifier", "Universal Guard"]);
	});
});
