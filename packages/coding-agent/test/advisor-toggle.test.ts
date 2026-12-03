import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, type AgentMessage, type StreamFn } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import { type AssistantMessage, AuthStorage, type Model } from "@oh-my-pi/pi-ai";
import { resolveApiKeyOnce } from "@oh-my-pi/pi-ai/auth-retry";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import * as advisorConfig from "@oh-my-pi/pi-coding-agent/advisor/config";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	cfgAdvisorCurator,
	cfgAdvisorEnabled,
	cfgAdvisorMaxNotesPerUpdate,
} from "@oh-my-pi/pi-coding-agent/advisor/settings";
import { loadAdvisorTranscriptCosts } from "@oh-my-pi/pi-coding-agent/advisor/transcript-recorder";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import * as judgment from "@oh-my-pi/pi-coding-agent/judgment";
import { SessionStatusLine } from "@oh-my-pi/pi-coding-agent/modes/interactive/status-line";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionConfig } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { cfgCompactionKeepRecentTokens } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TurnRecovery } from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import { createRoot, effect } from "@oh-my-pi/pi-tui";
import { __resetDirsFromEnvForTests, getProjectAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import * as advisorModule from "../src/advisor";
import { SessionProviderBoundary } from "../src/session/session-provider-boundary";
import { createInMemoryAuthStorage, fixedAdvisorTools } from "./helpers/agent-session-setup";
import { lineText } from "./helpers/session-status-line";

const ENV_KEYS = ["PI_CODING_AGENT_DIR", "PI_PROFILE", "OMP_PROFILE"] as const;
const originalEnv = ENV_KEYS.map(key => process.env[key]);

function restoreEnv(): void {
	ENV_KEYS.forEach((key, index) => {
		const value = originalEnv[index];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	});
	__resetDirsFromEnvForTests();
}

describe("AgentSession advisor toggle", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let model: Model;
	let replacementModel: Model;
	let advisorRole: string;
	let replacementRole: string;
	let tempDir: TempDir;
	let session: AgentSession;
	let sessionManager: SessionManager;
	let extraSessions: AgentSession[] = [];

	beforeAll(() => {
		authStorage = createInMemoryAuthStorage();
		for (const provider of ["anthropic", "openai", "openrouter"]) authStorage.keys.setRuntime(provider, "test-key");
		modelRegistry = new ModelRegistry(authStorage);
		model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		replacementModel = getBundledModel("openai", "gpt-4o-mini")!;
		advisorRole = `${model.provider}/${model.id}`;
		replacementRole = `${replacementModel.provider}/${replacementModel.id}`;
	});

	afterAll(() => {
		authStorage.close();
		restoreEnv();
	});

	/** A session over a fresh primary agent; disposed after the test. */
	function newSession(
		config: Partial<AgentSessionConfig> & { settings?: Settings; streamFn?: StreamFn } = {},
	): AgentSession {
		const { streamFn, ...rest } = config;
		const created = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] }, streamFn }),
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry,
			...rest,
		});
		extraSessions.push(created);
		return created;
	}

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-advisor-toggle-");
		const testAgentDir = path.join(tempDir.path(), "agent");
		await fs.mkdir(testAgentDir, { recursive: true });
		setAgentDir(testAgentDir);
		sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
		session = newSession();
		extraSessions = [];
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		try {
			for (const extra of extraSessions) await extra.dispose();
			await session?.dispose();
		} finally {
			restoreEnv();
			await tempDir?.remove().catch(() => { });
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
		target.settings.setModelRole("advisor", advisorRole);
		target.toggleAdvisorEnabled();
		const advisor = target.getAdvisorAgent();
		if (!advisor) throw new Error("Expected advisor agent to exist");
		return advisor;
	}

	const advisorModelOf = (target: AgentSession = session) => {
		const live = target.getAdvisorAgent()?.state.model;
		return live && `${live.provider}/${live.id}`;
	};
	const advisorNames = () => session.getAdvisorStats().advisors.map(advisor => advisor.name);
	const advisorPrompt = () => session.getAdvisorAgent()?.state.systemPrompt.join("\n");
	const transcriptCost = async (file: string) => (await loadAdvisorTranscriptCosts(file)).get("");

	function requireSessionFile(): string {
		const file = session.sessionFile;
		if (!file) throw new Error("Expected the session to be persisted");
		return file;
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

	it("toggles the advisor and its runtime on and off", () => {
		session.settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
		expect(session.toggleAdvisorEnabled()).toBe(true);
		expect(session.isAdvisorActive()).toBe(true);
		expect(session.isAdvisorEnabled()).toBe(true);
		expect(session.formatAdvisorStatus()).toContain("Advisor is enabled (anthropic/claude-sonnet-4-5)");

		expect(session.toggleAdvisorEnabled()).toBe(false);
		expect(session.isAdvisorActive()).toBe(false);
		expect(session.isAdvisorEnabled()).toBe(false);
	});

	it("uses current WATCHDOG.yml imports after /advisor off and on", async () => {
		const cwd = tempDir.path();
		const agentDir = tempDir.join("watchdog-agent");
		const config = path.join(agentDir, "WATCHDOG.yml");
		const rule = path.join(agentDir, "rule.md");
		const settings = Settings.isolated({ "advisor.enabled": true, "async.enabled": false });
		settings.setModelRole("advisor", advisorRole);
		await Bun.write(config, "instructions: '@./rule.md'\nadvisors:\n  - name: Reviewer\n");
		await Bun.write(rule, "Original shared watchdog rule.");

		const { session: watchdogSession } = await createAgentSession({
			cwd,
			agentDir,
			sessionManager: SessionManager.inMemory(cwd),
			authStorage,
			modelRegistry,
			settings,
			model,
			disableExtensionDiscovery: true,
			contextFiles: [],
			skills: [],
			enableMCP: false,
			enableLsp: false,
		});
		extraSessions.push(watchdogSession);
		let output = "";
		const runtime = {
			session: watchdogSession,
			sessionManager: watchdogSession.sessionManager,
			settings,
			cwd,
			output: (text: string) => {
				output = text;
			},
			refreshCommands: () => { },
			reloadPlugins: async () => { },
		};
		await executeAcpBuiltinSlashCommand("/advisor dump raw", runtime);
		expect(output).toContain("Original shared watchdog rule.");

		await executeAcpBuiltinSlashCommand("/advisor off", runtime);
		await Bun.write(rule, "Updated shared watchdog rule.");
		await Bun.write(path.join(agentDir, "specialization.md"), "New advisor-specific rule.");
		await Bun.write(
			config,
			"instructions: '@./rule.md'\nadvisors:\n  - name: Reviewer\n    instructions: '@./specialization.md'\n",
		);
		await executeAcpBuiltinSlashCommand("/advisor on", runtime);
		await executeAcpBuiltinSlashCommand("/advisor dump raw", runtime);
		expect(output).toContain("Updated shared watchdog rule.");
		expect(output).toContain("New advisor-specific rule.");
		expect(output).not.toContain("Original shared watchdog rule.");
	});

	it("rebuilds the live advisor when the advisor role changes, on explicit enable or by itself", async () => {
		session.settings.setModelRole("advisor", advisorRole);
		expect(session.setAdvisorEnabled(true)).toBe(true);
		expect(advisorModelOf()).toBe(advisorRole);

		session.settings.setModelRole("advisor", replacementRole);
		expect(session.setAdvisorEnabled(true)).toBe(true);
		expect(advisorModelOf()).toBe(replacementRole);

		session.settings.setModelRole("advisor", advisorRole);
		// Role listeners run on the next microtask.
		await Promise.resolve();
		expect(advisorModelOf()).toBe(advisorRole);
	});

	it("refreshes the live advisor when only the advisor route changes", async () => {
		const routing = () =>
			(session.getAdvisorAgent()?.state.model.compat as { openRouterRouting?: { only?: string[] } } | undefined)
				?.openRouterRouting?.only;
		session.settings.setModelRole("advisor", "openrouter/z-ai/glm-4.7@cerebras");
		expect(session.setAdvisorEnabled(true)).toBe(true);
		expect(advisorModelOf()).toBe("openrouter/z-ai/glm-4.7");
		expect(routing()).toEqual(["cerebras"]);

		session.settings.setModelRole("advisor", "openrouter/z-ai/glm-4.7@fireworks");
		await Promise.resolve();
		expect(advisorModelOf()).toBe("openrouter/z-ai/glm-4.7");
		expect(routing()).toEqual(["fireworks"]);
	});

	it("rebuilds a running advisor on budget edits without overriding a session-only disable", async () => {
		session.settings.setModelRole("advisor", advisorRole);
		cfgAdvisorEnabled.set(session.settings, true);
		await Promise.resolve();
		expect(session.isAdvisorActive()).toBe(true);

		cfgAdvisorMaxNotesPerUpdate.set(session.settings, 3);
		await Promise.resolve();
		expect(advisorPrompt()).toContain("max 3 non-blockers + 1 `blocker`/update");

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
		for (const [project, role] of [
			[projectA, advisorRole],
			[projectB, replacementRole],
		]) {
			await Bun.write(
				path.join(getProjectAgentDir(project), "settings.json"),
				JSON.stringify({ modelRoles: { advisor: role } }),
			);
		}
		const settings = await Settings.loadIsolated({
			cwd: projectA,
			agentDir: path.join(tempDir.path(), "agent"),
			overrides: { "compaction.enabled": false },
		});
		const customSession = newSession({ settings });
		try {
			expect(customSession.setAdvisorEnabled(true)).toBe(true);
			expect(advisorModelOf(customSession)).toBe(advisorRole);
			await settings.reloadForCwd(projectB);
			expect(advisorModelOf(customSession)).toBe(replacementRole);
		} finally {
			await customSession.dispose();
			AgentStorage.close();
		}
	});

	it("keeps explicit enable idempotent when the advisor config is unchanged", () => {
		session.settings.setModelRole("advisor", advisorRole);
		expect(session.setAdvisorEnabled(true)).toBe(true);
		const advisor = session.getAdvisorAgent()!;
		const historyMessage: AgentMessage = { role: "user", content: "prior advisor context", timestamp: 1 };
		advisor.state.messages.push(historyMessage);

		expect(session.setAdvisorEnabled(true)).toBe(true);

		expect(session.getAdvisorAgent()).toBe(advisor);
		expect(advisor.state.messages).toEqual([historyMessage]);
	});

	it("enables per session only, even when sessions share a default-off Settings", () => {
		const shared = Settings.isolated({ "compaction.enabled": false });
		shared.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
		cfgAdvisorEnabled.override(shared, false);
		const sessionA = newSession({ agent: session.agent, settings: shared });
		const sessionB = newSession({ agent: session.agent, settings: shared });
		expect(sessionA.isAdvisorEnabled()).toBe(false);

		expect(sessionA.setAdvisorEnabled(true)).toBe(true);
		expect(sessionA.isAdvisorActive()).toBe(true);
		expect(cfgAdvisorEnabled.get(shared)).toBe(false);
		expect(sessionB.isAdvisorActive()).toBe(false);
		expect(sessionB.formatAdvisorStatus()).toBe("Advisor is disabled.");

		expect(sessionB.toggleAdvisorEnabled()).toBe(true);
		sessionA.setAdvisorEnabled(false);
		expect(sessionA.isAdvisorActive()).toBe(false);
		expect(sessionB.isAdvisorEnabled()).toBe(true);
		expect(sessionB.isAdvisorActive()).toBe(true);
	});

	it("reports an unresolvable advisor role as enabled but inactive, yielded even mid-turn", () => {
		// An unset role falls back to the `slow` chain; only an unresolvable model has no runtime.
		session.settings.setModelRole("advisor", "nonexistent/advisor-model");
		expect(session.setAdvisorEnabled(true)).toBe(false);
		expect(session.isAdvisorActive()).toBe(false);
		expect(session.isAdvisorEnabled()).toBe(true);
		expect(session.formatAdvisorStatus()).toBe(
			"Advisor setting is enabled, but no model is assigned to the 'advisor' role.",
		);
		// A runtime-less advisor can never review: the streaming mask must not reopen its eye.
		session.agent.state.isStreaming = true;
		expect(session.getAdvisorStatusOverview().advisors[0]?.yielded).toBe(true);
		session.agent.state.isStreaming = false;
	});

	it.each([false, true])("names the unavailable WATCHDOG model in /advisor status (multi=%s)", async multi => {
		const cwd = tempDir.path();
		const selector = "missing-provider/missing-model:high";
		const config = path.join(cwd, "WATCHDOG.yml");
		await Bun.write(
			config,
			`advisors:\n  - name: Reviewer\n    model: ${selector}\n${multi ? "  - name: Default\n" : ""}`,
		);
		const settings = Settings.isolated({ "advisor.enabled": true, "async.enabled": false });
		settings.setModelRole("advisor", advisorRole);
		const { session: target } = await createAgentSession({
			cwd,
			agentDir: tempDir.join("agent"),
			sessionManager: SessionManager.inMemory(cwd),
			authStorage,
			modelRegistry,
			settings,
			model,
			disableExtensionDiscovery: true,
			contextFiles: [],
			skills: [],
			enableMCP: false,
			enableLsp: false,
		});
		extraSessions.push(target);
		const output: string[] = [];
		await executeAcpBuiltinSlashCommand("/advisor status", {
			session: target,
			sessionManager: target.sessionManager,
			settings,
			cwd,
			output: text => {
				output.push(text);
			},
			refreshCommands: () => { },
			reloadPlugins: async () => { },
		});
		const status = output.join("\n");
		expect(status).toMatch(new RegExp(`Reviewer[^\\n]*${selector}[^\\n]*unavailable`));
		expect(status).not.toContain("no model is assigned");
	});

	it("activates the default advisor when discovery starts after session construction", async () => {
		const settings = Settings.isolated({ "compaction.enabled": false, "advisor.enabled": true });
		settings.setModelRole("advisor", replacementRole);
		const registry = new ModelRegistry(authStorage);
		const fullCatalog = registry.getAvailable();
		const withoutAdvisorModel = fullCatalog.filter(m => `${m.provider}/${m.id}` !== replacementRole);
		let discovered = false;
		vi.spyOn(registry, "getAvailable").mockImplementation(() => (discovered ? fullCatalog : withoutAdvisorModel));
		const { promise: refreshSettled, resolve: settleRefresh } = Promise.withResolvers<void>();
		vi.spyOn(registry, "refresh").mockImplementation(() => refreshSettled);

		const raceSession = newSession({ settings, modelRegistry: registry });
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
			expect(advisorModelOf(raceSession)).toBe(replacementRole);
		} finally {
			settleRefresh();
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

	it("exposes provider sessionId on live advisor stats", () => {
		enableAdvisor();
		const [stats] = session.getAdvisorStats().advisors;
		// Full UUIDv7 — must not contain the display-label "-advisor" suffix
		expect(stats?.sessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
	});

	it.each(["off", "strict", "held"] as const)("shows review activity with advisor dispatch %s", async dispatch => {
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"advisor.syncBacklog": dispatch === "held" ? "off" : dispatch,
			"advisor.reviewInterval": dispatch === "held" ? 2 : 1,
		});
		settings.setModelRole("advisor", advisorRole);
		const reviewSession = newSession({
			sessionManager: SessionManager.inMemory(),
			settings,
			streamFn: createMockModel({ responses: [{ content: ["primary complete"] }] }).stream,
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
		// #10131: with the runtime gone, isUsingSubscription() reads the attribution
		// captured as spend accrued, not a per-render getAvailable() scan.
		vi.spyOn(modelRegistry, "isUsingSubscription").mockReturnValue(true);
		const advisor = enableAdvisor();
		appendAdvisorCost(advisor, 0.5, 1);
		session.setAdvisorEnabled(false);
		expect(session.getAdvisorCost()).toBeCloseTo(0.5, 8);

		const scanSpy = vi.spyOn(modelRegistry, "getAvailable");
		expect(session.isAdvisorUsingSubscription()).toBe(true);
		expect(scanSpy).not.toHaveBeenCalled();
	});

	it("does not attribute paid spend to a subscription after a zero-cost subscription turn", () => {
		let usingSubscription = false;
		vi.spyOn(modelRegistry, "isUsingSubscription").mockImplementation(() => usingSubscription);
		const advisor = enableAdvisor();
		appendAdvisorCost(advisor, 0.5, 1);
		usingSubscription = true;
		appendAdvisorCost(advisor, 0, 2);
		session.setAdvisorEnabled(false);

		expect(session.getAdvisorCost()).toBeCloseTo(0.5, 8);
		expect(session.isAdvisorUsingSubscription()).toBe(false);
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

	it.each([true, false])(
		"attributes restored advisor spend to a subscription only with subscription credentials (%p), without a catalog scan",
		hasSubscription => {
			vi.spyOn(authStorage.credentials, "hasSubscription").mockImplementation(
				provider => hasSubscription && provider === "anthropic",
			);
			const scanSpy = vi.spyOn(modelRegistry, "getAvailable");
			session.restoreInitialAdvisorCosts(new Map([["", 0.5]]), new Map(), new Map([["", new Set(["anthropic"])]]));
			expect(session.getAdvisorCost()).toBeCloseTo(0.5, 8);
			expect(session.isAdvisorUsingSubscription()).toBe(hasSubscription);
			expect(scanSpy).not.toHaveBeenCalled();
		},
	);

	it("retains cumulative advisor cost across roster changes, history rewrites and reloads", async () => {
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
		expect(await session.dropImages()).toMatchObject({ removed: 1 });
		expect(advisor.state.messages).toHaveLength(0);
		expect(session.getAdvisorStats().cost).toBeCloseTo(0.5, 8);

		expect(session.applyAdvisorConfigs([{ name: "Security" }], undefined)).toBe(1);
		expect(session.formatAdvisorStatus()).toContain("$0.5000");

		await session.reload();
		expect(session.getAdvisorCost()).toBeCloseTo(0.5, 8);
	});

	it("applies a replacement roster to the live status and a roster saved while disabled on enable", () => {
		session.settings.setModelRole("advisor", advisorRole);
		const roster = [
			{ name: "Architecture", instructions: "Review module boundaries." },
			{ name: "Testing", instructions: "Require regression coverage." },
		];
		// Saved while disabled: nothing is live yet.
		expect(session.applyAdvisorConfigs([roster[0]!], "Keep advice concrete.")).toBe(0);
		expect(session.setAdvisorEnabled(true)).toBe(true);
		expect(advisorNames()).toEqual(["Architecture"]);
		expect(advisorPrompt()).toContain("Keep advice concrete.");
		expect(advisorPrompt()).toContain("Review module boundaries.");

		expect(session.applyAdvisorConfigs([{ name: "Security" }], undefined)).toBe(1);
		expect(advisorNames()).toEqual(["Security"]);
		expect(session.applyAdvisorConfigs(roster, "Keep advice concrete.")).toBe(2);
		expect(advisorNames()).toEqual(["Architecture", "Testing"]);
	});

	it.each([
		{
			name: "a session switch fails before reset",
			arrange: () => {
				const setSessionFile = sessionManager.setSessionFile.bind(sessionManager);
				vi.spyOn(sessionManager, "setSessionFile").mockImplementation(async file => {
					await setSessionFile(file);
					throw new Error("switch failed before advisor reset");
				});
			},
			act: () => session.switchSession(SessionManager.createEmptySessionFile(tempDir.path())),
		},
		{
			name: "a new session fails before commit",
			arrange: () => vi.spyOn(sessionManager, "newSession").mockRejectedValue(new Error("new session failed")),
			act: () => session.newSession(),
		},
		{
			name: "a fork fails",
			arrange: () => vi.spyOn(sessionManager, "fork").mockRejectedValue(new Error("fork failed")),
			act: () => session.fork(),
		},
	])("restores advisor recording when $name", async ({ arrange, act }) => {
		const advisor = enableAdvisor();
		const previousSessionFile = requireSessionFile();
		appendAdvisorCost(advisor, 0.5, 1);
		arrange();

		await expect(act()).rejects.toThrow();

		expect(sessionManager.getSessionFile()).toBe(previousSessionFile);
		expect(session.getAdvisorCost()).toBeCloseTo(0.5, 8);
		appendAdvisorCost(advisor, 0.25, 2);
		expect(session.getAdvisorCost()).toBeCloseTo(0.75, 8);
		await session.dispose();
		expect(await transcriptCost(previousSessionFile)).toBeCloseTo(0.75, 8);
	});

	it("adopts only the target session's recorded advisor cost after a switch", async () => {
		const advisor = enableAdvisor();
		appendAdvisorCost(advisor, 0.5, 1);
		const targetSessionFile = await createTempEmptySessionFile();
		await writeAdvisorTranscript(targetSessionFile, "__advisor.jsonl", [0.25]);
		const setSessionFile = sessionManager.setSessionFile.bind(sessionManager);
		vi.spyOn(sessionManager, "setSessionFile").mockImplementation(async file => {
			await setSessionFile(file);
			// An old advisor finishing after the target file became active.
			appendAdvisorCost(advisor, 9, 2);
		});

		expect(await session.switchSession(targetSessionFile)).toBe(true);
		expect(session.getAdvisorCost()).toBeCloseTo(0.25, 8);
		await session.dispose();
		expect(await transcriptCost(targetSessionFile)).toBeCloseTo(0.25, 8);
	});

	it("hydrates persisted advisor cost during SDK session startup", async () => {
		const sessionFile = await createTempEmptySessionFile();
		await writeAdvisorTranscript(sessionFile, "__advisor.jsonl", [0.5]);
		// A subagent advisor's spend, one directory deeper, belongs to that subagent.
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
		settings.setModelRole("advisor", advisorRole);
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
			workspaceTree: { rootPath: tempDir.path(), rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
		});
		extraSessions.push(result.session);
		// The scan runs off the critical path (issue #9553): await its backfill signal.
		await result.session.advisorCostRestore;
		expect(result.session.getAdvisorCost()).toBeCloseTo(0.5, 8);
	});

	/** Hold the initial cost scan at `restore`, passing its options to `onLoad`. */
	function holdCostRestore(
		onLoad: (options: advisorModule.LoadAdvisorTranscriptCostsOptions | undefined) => Promise<void> | void = () => { },
	) {
		const restore = Promise.withResolvers<Map<string, number>>();
		vi.spyOn(advisorModule, "loadAdvisorTranscriptCosts").mockImplementation(async (_file, options) => {
			await onLoad(options);
			options?.onSnapshot?.();
			return restore.promise;
		});
		return restore;
	}

	it("adds a turn billed while the resume scan is running to persisted spend", async () => {
		const restore = holdCostRestore(async options => {
			await options?.beforeSnapshot;
		});
		const events: string[] = [];
		session.subscribe(event => events.push(event.type));
		const advisor = enableAdvisor();
		session.beginInitialAdvisorCostRestore();
		appendAdvisorCost(advisor, 0.25, 1);
		restore.resolve(new Map([["", 0.5]]));
		await session.advisorCostRestore;

		expect(session.getAdvisorCost()).toBeCloseTo(0.75, 8);
		expect(events).toContain("advisor_cost_changed");
	});

	it("cancels an initial cost restore when the session is disposed", async () => {
		let shouldContinue: (() => boolean) | undefined;
		const restore = holdCostRestore(options => {
			shouldContinue = options?.shouldContinue;
		});
		session.beginInitialAdvisorCostRestore();
		await Promise.resolve();
		expect(shouldContinue?.()).toBe(true);
		session.beginDispose();
		expect(shouldContinue?.()).toBe(false);
		restore.resolve(new Map([["", 0.5]]));
		await session.advisorCostRestore;
		expect(session.getAdvisorCost()).toBe(0);
	});

	it("ignores an initial cost restore after the active session changes", async () => {
		const restore = holdCostRestore();
		session.beginInitialAdvisorCostRestore();
		await session.newSession();
		restore.resolve(new Map([["", 0.5]]));
		await session.advisorCostRestore;
		expect(session.getAdvisorCost()).toBe(0);
	});

	it("starts a new session with only post-transition advisor cost", async () => {
		const advisor = enableAdvisor();
		appendAdvisorCost(advisor, 0.5, 1);
		const newSessionImpl = sessionManager.newSession.bind(sessionManager);
		vi.spyOn(sessionManager, "newSession").mockImplementation(async options => {
			const result = await newSessionImpl(options);
			appendAdvisorCost(advisor, 9, 2);
			return result;
		});

		await session.newSession();
		sessionManager.appendMessage({ role: "user", content: "start replacement session", timestamp: 3 });
		await sessionManager.flush();
		const replacementSessionFile = requireSessionFile();
		appendAdvisorCost(advisor, 0.25, 3);
		expect(session.getAdvisorCost()).toBeCloseTo(0.25, 8);
		await session.dispose();
		expect(await transcriptCost(replacementSessionFile)).toBeCloseTo(0.25, 8);
	});

	it("records an advisor completion that races abort onto the previous session", async () => {
		const advisor = enableAdvisor();
		const previousSessionFile = requireSessionFile();
		appendAdvisorCost(advisor, 0.5, 1);
		const abort = advisor.abort.bind(advisor);
		let injected = false;
		vi.spyOn(advisor, "abort").mockImplementation((reason?: unknown) => {
			// Provider completes with billed usage while we stop the advisor for /new.
			if (!injected) appendAdvisorCost(advisor, 0.41, 2);
			injected = true;
			return abort(reason);
		});

		await session.newSession();
		const replacementSessionFile = requireSessionFile();
		expect(session.getAdvisorCost()).toBe(0);
		await session.dispose();

		expect(await transcriptCost(previousSessionFile)).toBeCloseTo(0.91, 8);
		expect(await transcriptCost(replacementSessionFile)).toBeUndefined();
	});

	it("does not record a late advisor turn into a branched session", async () => {
		const advisor = enableAdvisor();
		sessionManager.appendMessage({ role: "user", content: "ancestor", timestamp: 1 });
		sessionManager.appendMessage({ role: "user", content: "branch point", timestamp: 2 });
		const entryId = sessionManager.getLeafId()!;
		const createBranchedSession = sessionManager.createBranchedSession.bind(sessionManager);
		vi.spyOn(sessionManager, "createBranchedSession").mockImplementation(parentId => {
			const result = createBranchedSession(parentId);
			queueMicrotask(() => appendAdvisorCost(advisor, 9, 3));
			return result;
		});

		await expect(session.branch(entryId)).resolves.toMatchObject({ cancelled: false });
		const replacementSessionFile = requireSessionFile();
		appendAdvisorCost(advisor, 0.25, 4);
		expect(session.getAdvisorCost()).toBeCloseTo(0.25, 8);
		await session.dispose();
		expect(await transcriptCost(replacementSessionFile)).toBeCloseTo(0.25, 8);
	});

	it("keeps advisor cost across a fork of the same conversation", async () => {
		const advisor = enableAdvisor();
		sessionManager.appendMessage({ role: "user", content: "keep me", timestamp: 1 });
		appendAdvisorCost(advisor, 0.5, 1);
		const previousSessionFile = sessionManager.getSessionFile();
		const fork = sessionManager.fork.bind(sessionManager);
		vi.spyOn(sessionManager, "fork").mockImplementation(async () => {
			const result = await fork();
			// The outgoing advisor finalizing after the fork selected its file.
			appendAdvisorCost(advisor, 9, 2);
			return result;
		});

		expect(await session.fork()).toBe(true);

		// A fork keeps the conversation under a new file; its spend continues with it.
		expect(sessionManager.getSessionFile()).not.toBe(previousSessionFile);
		expect(session.getAdvisorCost()).toBeCloseTo(0.5, 8);
		expect(advisor.state.messages).toContainEqual(advisorMessage(0.5, 1));
		const forkedSessionFile = requireSessionFile();
		await session.dispose();
		expect(await transcriptCost(forkedSessionFile)).toBeCloseTo(0.5, 8);
	});

	it("commits a handoff on the same branch while an advisor is attached", async () => {
		vi.spyOn(compactionModule, "generateHandoffFromContext").mockResolvedValue("## Goal\nContinue from here");
		const advisor = enableAdvisor();
		sessionManager.appendMessage({ role: "user", content: "work to hand off", timestamp: 1 });
		sessionManager.appendMessage({ ...advisorMessage(0, 2), content: [{ type: "text", text: "done" }] });
		session.agent.replaceMessages(sessionManager.buildSessionContext().messages);
		appendAdvisorCost(advisor, 0.5, 1);
		cfgCompactionKeepRecentTokens.set(session.settings, 1);
		const sessionFile = session.sessionFile;

		await session.compact(undefined, { mode: "handoff" });
		expect(session.sessionFile).toBe(sessionFile);
		const compaction = sessionManager.getBranch().at(-1);
		expect(compaction?.type === "compaction" && compaction.summary).toContain("Continue from here");
	});

	/** A session with its own persisted manager and `extensionRunner`, one branchable entry and $0.50 advisor spend. */
	async function branchableSession(extensionRunner: object) {
		const branchDir = TempDir.createSync("@pi-advisor-branch-");
		const branchManager = SessionManager.create(branchDir.path(), branchDir.path());
		const branchSession = newSession({
			sessionManager: branchManager,
			extensionRunner: extensionRunner as unknown as ExtensionRunner,
		});
		const advisor = enableAdvisor(branchSession);
		branchManager.appendMessage({ role: "user", content: "branch point", timestamp: 1 });
		const entryId = branchManager.getLeafId()!;
		return { branchDir, branchManager, branchSession, advisor, entryId };
	}

	it("clears advisor cost when a branch skips conversation restore", async () => {
		const { branchDir, branchManager, branchSession, advisor, entryId } = await branchableSession({
			hasHandlers: (eventType: string) => eventType === "session_before_branch",
			emit: async () => ({ skipConversationRestore: true }),
		});
		try {
			branchManager.appendMessage({ role: "user", content: "after the branch point", timestamp: 2 });
			branchSession.agent.replaceMessages(branchManager.buildSessionContext().messages);
			await branchManager.flush();
			appendAdvisorCost(advisor, 0.5, 1);

			expect(await branchSession.branch(entryId)).toMatchObject({ cancelled: false });

			// The extension owns the rewind, so both messages stay; only the spend must not follow.
			expect(branchSession.messages).toHaveLength(2);
			expect(branchSession.getAdvisorCost()).toBe(0);
		} finally {
			await branchSession.dispose();
			await branchDir.remove().catch(() => { });
		}
	});

	it("clears advisor cost when a branch hook throws after the session changed", async () => {
		const failure = new Error("session_branch handler failed");
		const { branchDir, branchManager, branchSession, advisor, entryId } = await branchableSession({
			hasHandlers: () => false,
			emit: async (event: { type: string }) => {
				if (event.type === "session_branch") throw failure;
				return undefined;
			},
		});
		try {
			const previousSessionFile = branchManager.getSessionFile();
			await branchManager.flush();
			appendAdvisorCost(advisor, 0.5, 1);

			await expect(branchSession.branch(entryId)).rejects.toThrow(failure);

			// The branch already took over the transcript; the abandoned spend stays behind.
			expect(branchManager.getSessionFile()).not.toBe(previousSessionFile);
			expect(branchSession.getAdvisorCost()).toBe(0);
			appendAdvisorCost(advisor, 0.25, 2);
			expect(branchSession.getAdvisorCost()).toBeCloseTo(0.25, 8);
		} finally {
			await branchSession.dispose();
			await branchDir.remove().catch(() => { });
		}
	});

	/** An in-memory session whose primary plays `responses`, with an advisor whose prompt fails on quota first. */
	function quotaSession(responses: MockResponse[], overrides: Record<string, unknown> = {}) {
		const mock = createMockModel({ responses });
		const settings = Settings.isolated({ "compaction.enabled": false, ...overrides });
		settings.setModelRole("advisor", advisorRole);
		const live = newSession({ sessionManager: SessionManager.inMemory(), settings, streamFn: mock.stream });
		expect(live.setAdvisorEnabled(true)).toBe(true);
		const advisorAgent = live.getAdvisorAgent()!;
		const quotaError = () =>
			new AIError.ProviderHttpError("Generic provider failure", 429, { code: "insufficient_quota" });
		const yielded = Promise.withResolvers<void>();
		live.subscribe(event => {
			if (event.type === "advisor_yielded") yielded.resolve();
		});
		return { live, mock, advisorAgent, quotaError, yielded: yielded.promise };
	}

	it("retries an advisor after a short authoritative usage-limit block", async () => {
		const { live, advisorAgent, quotaError, yielded } = quotaSession([{ content: ["primary complete"] }], {
			"retry.enabled": true,
			"retry.baseDelayMs": 0,
			"retry.maxDelayMs": 100,
			"retry.maxRetries": 1,
			"retry.modelFallback": false,
		});
		const prompt = vi.spyOn(advisorAgent, "prompt").mockRejectedValueOnce(quotaError()).mockResolvedValue(undefined);
		const markUsageLimitReached = vi.spyOn(authStorage.limits, "markReached").mockImplementation(async () => {
			const deadline = Date.now() + 20;
			return {
				switched: false,
				blockedUntilMs: deadline,
				requestedBlockedUntilMs: deadline,
				reportResetAtMs: deadline,
			};
		});

		await live.prompt("Trigger advisor");
		await live.waitForIdle();
		await yielded;

		expect(markUsageLimitReached).toHaveBeenCalledTimes(1);
		expect(prompt).toHaveBeenCalledTimes(2);
		expect(live.getAdvisorStatusOverview().advisors[0]).toMatchObject({ status: "running", yielded: true });
	});

	it("marks structurally classified advisor usage limits", async () => {
		const note = "The final result still needs a regression test.";
		const { live, mock, advisorAgent, quotaError, yielded } = quotaSession([
			{ content: ["primary complete"] },
			{
				content: [{ type: "toolCall", id: "continuing-turn", name: "missing-tool", arguments: {} }],
				stopReason: "toolUse",
			},
			{ content: ["primary still complete"] },
		]);
		vi.spyOn(advisorAgent, "prompt").mockRejectedValue(quotaError());
		const markUsageLimitReached = vi.spyOn(authStorage.limits, "markReached").mockResolvedValue({ switched: false });

		await live.prompt("Trigger advisor");
		await live.waitForIdle();

		expect(markUsageLimitReached).toHaveBeenCalledTimes(1);
		expect(markUsageLimitReached.mock.calls[0]?.[0]).toBe(model.provider);
		const quotaStatus = live.getAdvisorStatusOverview().advisors[0];
		expect(quotaStatus).toMatchObject({ yielded: true });
		expect(quotaStatus?.backlog).toBeGreaterThan(0);
		// A quota-paused runtime cannot accept work: the streaming mask must not reopen its eye.
		live.agent.state.isStreaming = true;
		expect(live.getAdvisorStatusOverview().advisors[0]?.yielded).toBe(true);
		live.agent.state.isStreaming = false;
		// Repaint contract: advisor_yielded fires even though the failed batch stays requeued.
		await yielded;

		const adviseTool = advisorAgent.state.tools.find(tool => tool.name === "advise");
		if (!(adviseTool instanceof advisorModule.AdviseTool)) throw new Error("Expected advisor advise tool");
		adviseTool.beginUpdate(true);
		const deferred = await adviseTool.execute("deferred-before-quota", { note, severity: "nit" });
		expect(deferred.content.length).toBeGreaterThan(0);
		// A note deferred behind an in-progress turn holds only a reservation:
		// out of the primary transcript until the terminal-boundary flush.
		const mentions = (messages: readonly unknown[]) =>
			messages.some(message => JSON.stringify(message).includes(note));
		expect(mentions(live.messages)).toBe(false);

		// The tool boundary keeps the note out of the continuing model request;
		// terminal completion then releases it into the primary transcript.
		await live.prompt("Complete another primary turn");
		await live.waitForIdle();
		expect(mentions(mock.calls[2]!.context.messages)).toBe(false);
		expect(
			live.messages.some(
				message =>
					message.role === "custom" && typeof message.content === "string" && message.content.includes(note),
			),
		).toBe(true);
	});

	it("marks advisor quota when only the canonical HTTP outcome classifies the failure", async () => {
		const { live, advisorAgent } = quotaSession([{ content: ["primary complete"] }]);
		// An opaque string status is not a structural AIError flag; the canonical outcome recognizes HTTP 402.
		const thrown = Object.assign(new Error(""), { statusCode: "402" });
		expect(AIError.isUsageLimit(thrown)).toBe(false);
		vi.spyOn(advisorAgent, "prompt").mockRejectedValue(thrown);
		const mark = vi.spyOn(authStorage.limits, "markReached").mockResolvedValue({ switched: false });
		await live.prompt("Trigger advisor");
		await live.waitForIdle();
		expect(mark.mock.calls.map(([provider]) => provider)).toEqual([model.provider]);
	});

	function nextAdvisorYield(live: AgentSession): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>();
		const unsubscribe = live.subscribe(event => {
			if (event.type !== "advisor_yielded") return;
			unsubscribe();
			resolve();
		});
		return promise;
	}

	async function latchedAdvisor(auth: AuthStorage, quotaError: string) {
		auth.keys.setRuntime(model.provider, "primary-key");
		await auth.credentials.upsert(replacementModel.provider, { type: "api_key", key: "old-key", source: "login" });
		const reviewer = createMockModel({
			provider: replacementModel.provider,
			id: replacementModel.id,
			responses: [
				{ content: ["Prior advisor review"] },
				{ stopReason: "error", errorMessage: quotaError },
				{ content: ["Resumed advisor review"] },
			],
		});
		const primary = createMockModel({ handler: { content: ["Primary response"] } });
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": false,
			"advisor.syncBacklog": "off",
		});
		settings.setModelRole("advisor", replacementRole);
		const live = newSession({
			sessionManager: SessionManager.inMemory(tempDir.path()),
			modelRegistry: new ModelRegistry(auth, tempDir.join("models.yml"), {
				cacheDbPath: tempDir.join("models.db"),
			}),
			settings,
			streamFn: primary.stream,
			advisorStreamFn: reviewer.stream,
		});
		expect(live.setAdvisorEnabled(true)).toBe(true);

		let yielded = nextAdvisorYield(live);
		await live.prompt("Already reviewed work");
		await yielded;
		yielded = nextAdvisorYield(live);
		await live.prompt("Review queued by quota failure");
		await yielded;
		expect(live.getAdvisorStatusOverview().advisors[0]).toMatchObject({ status: "quota_exhausted", backlog: 1 });
		return { live, reviewer };
	}

	it("replays the failed advisor review with a new usable credential, not an unrelated or still-blocked change", async () => {
		const authPath = tempDir.join("quota-auth.db");
		const auth = await AuthStorage.create(authPath);
		const peer = await AuthStorage.create(authPath);
		try {
			const { live, reviewer } = await latchedAdvisor(auth, "429 insufficient_quota: monthly quota exhausted");
			const provider = replacementModel.provider;
			await auth.credentials.upsert("openrouter", { type: "api_key", key: "unrelated-key", source: "login" });
			await peer.credentials.upsert(provider, { type: "api_key", key: "blocked-key", source: "login" });
			const blocked = peer.credentials
				.list(provider)
				.find(({ credential }) => credential.type === "api_key" && credential.key === "blocked-key")!;
			peer.blocks.upsert({
				credentialId: blocked.id,
				providerKey: `${provider}:api_key`,
				blockScope: "",
				blockedUntilMs: Date.now() + 24 * 60 * 60_000,
			});
			await auth.credentials.poll();
			expect(live.getAdvisorStatusOverview().advisors[0]).toMatchObject({ status: "quota_exhausted", backlog: 1 });
			expect(reviewer.calls).toHaveLength(2);

			const yielded = nextAdvisorYield(live);
			await auth.credentials.upsert(provider, { type: "api_key", key: "new-key", source: "login" });
			await yielded;
			expect(await Promise.all(reviewer.calls.map(call => resolveApiKeyOnce(call.options?.apiKey)))).toEqual([
				"old-key",
				"old-key",
				"new-key",
			]);
			const resumed = JSON.stringify(reviewer.calls[2]?.context.messages);
			expect(resumed).toContain("Prior advisor review");
			expect(resumed).toContain("Review queued by quota failure");
			expect(resumed).not.toContain("monthly quota exhausted");
			expect(live.getAdvisorStatusOverview().advisors[0]).toMatchObject({ status: "running", backlog: 0 });
			await live.dispose();
		} finally {
			peer.close();
			auth.close();
		}
	});

	function quotaClock() {
		const cooldownMs = 60 * 60_000;
		const now = Date.now();
		const alarm = Promise.withResolvers<() => void>();
		const schedule = globalThis.setTimeout;
		// Freeze wall time and drive only the quota alarm: the session itself
		// still needs its real event-loop timers for prompting and disposal.
		setSystemTime(now);
		vi.spyOn(globalThis, "setTimeout").mockImplementation(((
			callback: (...args: unknown[]) => void,
			delay?: number,
			...args: unknown[]
		) => {
			if (delay === cooldownMs) alarm.resolve(() => callback(...args));
			return schedule(callback, delay, ...args);
		}) as typeof globalThis.setTimeout);
		return { alarm: alarm.promise, cooldownMs, deadline: now + cooldownMs };
	}

	it("retries a latched review when its recorded usage block expires, without a credential change", async () => {
		const auth = createInMemoryAuthStorage();
		const { alarm, cooldownMs, deadline } = quotaClock();
		try {
			const { live, reviewer } = await latchedAdvisor(auth, `429 insufficient_quota: retry-after-ms=${cooldownMs}`);
			const yielded = nextAdvisorYield(live);

			const expire = await alarm;
			setSystemTime(deadline - 1);
			expect(live.getAdvisorStatusOverview().advisors[0]).toMatchObject({ status: "quota_exhausted", backlog: 1 });
			expect(reviewer.calls).toHaveLength(2);
			setSystemTime(deadline);
			expire();
			await yielded;
			expect(reviewer.calls).toHaveLength(3);
			expect(await resolveApiKeyOnce(reviewer.calls[2]!.options?.apiKey)).toBe("old-key");
			expect(live.getAdvisorStatusOverview().advisors[0]).toMatchObject({ status: "running", backlog: 0 });
			await live.dispose();
		} finally {
			setSystemTime();
			auth.close();
		}
	});

	it("does not retry a disposed advisor's queued review on a credential change or unblock", async () => {
		const auth = createInMemoryAuthStorage();
		const { alarm, cooldownMs, deadline } = quotaClock();
		try {
			const { live, reviewer } = await latchedAdvisor(auth, `429 insufficient_quota: retry-after-ms=${cooldownMs}`);
			const expire = await alarm;
			expect(live.setAdvisorEnabled(false)).toBe(false);
			expect(live.setAdvisorEnabled(true)).toBe(true);
			await auth.credentials.upsert(replacementModel.provider, { type: "api_key", key: "new-key", source: "login" });
			setSystemTime(deadline);
			expire();
			await Promise.resolve();
			expect(reviewer.calls).toHaveLength(2);
			expect(live.getAdvisorStatusOverview().advisors[0]).toMatchObject({ status: "running", backlog: 0 });
			await live.dispose();
		} finally {
			setSystemTime();
			auth.close();
		}
	});

	it("enforces budget precedence through advisor calls: per-advisor > shared WATCHDOG.yml > settings > default", async () => {
		const exerciseBudget = async (prefix: string, budget: number): Promise<void> => {
			const tool = session.getAdvisorAgent()?.state.tools?.find(candidate => candidate.name === "advise");
			if (!(tool instanceof advisorModule.AdviseTool)) throw new Error("Expected advise tool");
			// The model-visible prompt carries the same resolved budget.
			expect(advisorPrompt()).toContain(`max ${budget} non-blockers + 1 \`blocker\`/update`);
			tool.beginUpdate(true);
			for (let i = 1; i <= budget + 1; i++) {
				const result = await tool.execute(`${prefix}-${i}`, { note: `${prefix} note ${i}`, severity: "concern" });
				expect(JSON.stringify(result.content)).toContain(i > budget ? "budget is spent" : "Delivered.");
			}
		};

		session.settings.setModelRole("advisor", advisorRole);
		expect(session.setAdvisorEnabled(true)).toBe(true);
		await exerciseBudget("default", 4);
		cfgAdvisorMaxNotesPerUpdate.set(session.settings, 2);
		expect(session.applyAdvisorConfigs([{ name: "Specific", maxNotesPerUpdate: 5 }], undefined, 3)).toBe(1);
		await exerciseBudget("specific", 5);
		expect(session.applyAdvisorConfigs([{ name: "Inheriting" }], undefined, 3)).toBe(1);
		await exerciseBudget("inheriting", 3);
		expect(session.applyAdvisorConfigs([{ name: "SettingsOnly" }], undefined, undefined)).toBe(1);
		await exerciseBudget("settings", 2);
	});

	it("filters WATCHDOG.yml advisors by scope (main vs subagent vs all)", () => {
		session.settings.setModelRole("advisor", advisorRole);
		expect(session.setAdvisorEnabled(true)).toBe(true);
		const roster = [
			{ name: "Main Guard", scope: "main" as const },
			{ name: "Subagent Verifier", scope: "subagent" as const, includeReasoning: false },
			{ name: "Universal Guard", scope: "all" as const },
		];

		expect(session.applyAdvisorConfigs(roster, undefined)).toBe(2);
		expect(advisorNames()).toEqual(["Main Guard", "Universal Guard"]);

		const subSettings = Settings.isolated({ "compaction.enabled": false, "advisor.enabled": true });
		subSettings.setModelRole("advisor", advisorRole);
		const subSession = newSession({ settings: subSettings, agentKind: "sub", advisorConfigs: roster });
		expect(subSession.getAdvisorStats().advisors.map(a => a.name)).toEqual(["Subagent Verifier", "Universal Guard"]);
	});
});
