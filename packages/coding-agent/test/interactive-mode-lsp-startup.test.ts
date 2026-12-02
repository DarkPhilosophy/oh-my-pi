import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { HostedTerminal } from "@oh-my-pi/pi-coding-agent/session-daemon/terminal-bridge";
import { LSP_STARTUP_EVENT_CHANNEL, type LspStartupEvent } from "@oh-my-pi/pi-coding-agent/lsp/startup-events";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { DaemonConnectionSnapshot } from "@oh-my-pi/pi-coding-agent/session-daemon/status";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { LspStartupServerInfo } from "@oh-my-pi/pi-coding-agent/tools";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { postmortem, TempDir } from "@oh-my-pi/pi-utils";

import { cfgStartupQuiet, cfgTuiTitleState } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { initTheme } from "../src/ui/theme/service";
import { createModeTerminal, type ModeTerminal } from "./helpers/mode-terminal";

describe("InteractiveMode LSP startup events", () => {
	let authStorage: AuthStorage;
	let eventBus: EventBus;
	let lspServers: LspStartupServerInfo[];
	let mode: InteractiveMode;
	let session: AgentSession;
	let tempDir: TempDir;
	let term: ModeTerminal;

	beforeAll(() => {
		initTheme();
	});

	beforeEach(async () => {
		// The driver writes into a private terminal, not the test runner's tty.
		term = createModeTerminal({ columns: 120, rows: 40 });
		await term.start();

		resetSettingsForTest();
		tempDir = TempDir.createSync("@pi-interactive-mode-lsp-startup-");
		const isolatedSettings = await Settings.loadIsolated({ inMemory: true, cwd: tempDir.path() });
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		const modelRegistry = new ModelRegistry(authStorage);
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) {
			throw new Error("Expected claude-sonnet-4-5 to exist in registry");
		}

		session = new AgentSession({
			agent: new Agent({
				initialState: {
					model,
					systemPrompt: ["Test"],
					tools: [],
					messages: [],
				},
			}),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings: isolatedSettings,
			modelRegistry,
		});
		eventBus = new EventBus();
		lspServers = [
			{
				name: "rust-analyzer",
				status: "connecting",
				fileTypes: [".rs"],
			},
		];
		mode = new InteractiveMode(session, "test", () => {}, lspServers, undefined, eventBus, term.frame);
		// This test exercises the LSP startup banner, not git branch watching.
		// Starting a real fs.watch on the repo HEAD in a parallel Bun worker is
		// enough to trigger a Bun SIGTRAP in unrelated workers during the
		// 4-worker suite reproducer, so keep the watcher out of this contract.
		vi.spyOn(vcs, "watch").mockImplementation(() => () => {});
	});

	afterEach(async () => {
		mode?.stop();
		await mode?.shell.stop();
		term?.dispose();
		vi.restoreAllMocks();
		await session?.dispose();
		authStorage?.close();
		tempDir?.removeSync();
		resetSettingsForTest();
	});

	it("renders a hosted session without initializing global settings", async () => {
		await mode.init({ suppressWelcomeIntro: true });

		await mode.renderInitialMessages({ preserveExistingChat: true, clearTerminalHistory: true });
		await term.waitFor(rows => rows.some(row => row.includes("rust-analyzer")));
	});

	it("updates the welcome banner when startup warmup completes", async () => {
		const findServerLine = () => term.screen().find(line => line.includes("rust-analyzer")) ?? "";
		await mode.init({ suppressWelcomeIntro: true });
		const symbol = (name: "status.pending" | "status.enabled") => currentTheme().symbols.symbol(name);
		await term.waitFor(() => findServerLine().includes(symbol("status.pending")));

		const showStatusSpy = vi.spyOn(mode, "showStatus");
		showStatusSpy.mockClear();

		lspServers[0].status = "ready";
		const event: LspStartupEvent = {
			type: "completed",
			servers: [
				{
					name: "rust-analyzer",
					status: "ready",
					fileTypes: [".rs"],
				},
			],
		};

		eventBus.emit(LSP_STARTUP_EVENT_CHANNEL, event);

		expect(showStatusSpy).not.toHaveBeenCalled();
		await term.waitFor(() => findServerLine().includes(symbol("status.enabled")));
		expect(findServerLine()).not.toContain(symbol("status.pending"));
	});

	it("retains daemon status received before the welcome component is initialized", async () => {
		const snapshot: DaemonConnectionSnapshot = {
			state: "connected",
			shard: { profile: "work" },
			daemonId: "2947c11e-ea0e-4b5f-86aa-2d9852e94448",
			sessionId: "019f6362-7273-7ec0-afba-4c729add7c12",
			serverVersion: "1.2.3",
			protocolVersion: 1,
			sessionCount: 2,
		};
		mode.setDaemonSnapshot(snapshot);

		await mode.init({ suppressWelcomeIntro: true });

		await term.waitFor(rows => rows.some(row => row.includes("daemon 2947c11e · v1.2.3")));
		const rendered = term.screen().join("\n");
		expect(rendered).toContain("019f6362 · work");
		expect(rendered).not.toContain("direct mode");
	});

	async function startHosted(onDetach: (reason: string) => void = () => {}): Promise<string[]> {
		mode.stop();
		await mode.shell.stop();
		const terminal = new HostedTerminal({
			columns: 120,
			rows: 40,
			rawInput: true,
			kittyProtocolActive: false,
			kittyEnableSequence: null,
		});
		const output: string[] = [];
		terminal.setOutput(data => {
			output.push(data);
			// A real attached terminal replies to the hosted driver's probes.
			let replies = "";
			for (const _query of data.matchAll(/\x1b\[c/g)) replies += "\x1b[?62c";
			if (data.includes("\x1b[6n")) replies += "\x1b[1;1R";
			if (replies) queueMicrotask(() => terminal.input(replies));
		});
		mode = new InteractiveMode(session, "test", () => {}, lspServers, undefined, eventBus, { terminal, onDetach });
		await mode.init({ suppressWelcomeIntro: true });
		return output;
	}

	it("forwards working and idle title states through a hosted daemon terminal", async () => {
		cfgTuiTitleState.set(session.settings, true);
		const output = await startHosted();

		output.length = 0;
		mode.setTerminalTitleState("working");
		await Promise.resolve();
		expect(output.join("")).toMatch(/\x1b\]0;π [\u2800-\u28ff] /);

		output.length = 0;
		mode.setTerminalTitleState("idle");
		await Promise.resolve();
		expect(output.join("")).toContain("\x1b]0;π > ");
	});

	it("finishes graceful session teardown before closing a hosted terminal", async () => {
		const detachReasons: string[] = [];
		const output = await startHosted(reason => detachReasons.push(reason));
		const releaseDispose = Promise.withResolvers<void>();
		const disposeStarted = Promise.withResolvers<void>();
		const disposeSpy = vi.spyOn(session, "dispose").mockImplementation(async () => {
			disposeStarted.resolve();
			await releaseDispose.promise;
		});
		const showStatusSpy = vi.spyOn(mode, "showStatus");
		const processQuitSpy = vi.spyOn(postmortem, "quit").mockResolvedValue(undefined as never);

		const shutdown = mode.shutdown();
		try {
			await disposeStarted.promise;
			expect(showStatusSpy).toHaveBeenCalledWith("Closing session…");
			expect(Bun.stripANSI(output.join(""))).toContain("Closing session…");
			expect(disposeSpy).toHaveBeenCalledTimes(1);
			expect(detachReasons).toEqual([]);
		} finally {
			releaseDispose.resolve();
			await shutdown;
		}
		expect(detachReasons).toEqual(["exit"]);
		expect(processQuitSpy).not.toHaveBeenCalled();
	});

	it("does not render LSP startup warnings when startup.quiet is enabled", () => {
		cfgStartupQuiet.set(session.settings, true);
		const showWarningSpy = vi.spyOn(mode, "showWarning").mockImplementation(() => {});
		eventBus.emit(LSP_STARTUP_EVENT_CHANNEL, {
			type: "failed",
			error: "rust-analyzer timed out",
		} satisfies LspStartupEvent);
		expect(showWarningSpy).not.toHaveBeenCalled();
	});

	it("surfaces a sanitized warning when session persistence fails", async () => {
		await mode.init();
		await session.sessionManager.ensureOnDisk();
		const showWarning = vi.spyOn(mode, "showWarning").mockImplementation(() => {});
		const writeFailure = vi.spyOn(fs, "writeSync").mockImplementation(() => {
			throw Object.assign(new Error("ENOSPC:\tdisk full\n\u001b[31mretry later\u001b[0m"), { code: "ENOSPC" });
		});
		session.sessionManager.appendCustomEntry("persistence-failure-probe", {});

		expect(showWarning).toHaveBeenCalledTimes(1);
		const warning = showWarning.mock.calls[0]?.[0] ?? "";
		expect(warning).toContain("Session persistence failed: ENOSPC:");
		expect(warning).toContain("Unsaved entries remain in memory");
		expect(warning).not.toContain("\t");
		expect(warning).not.toContain("\n");
		expect(warning).not.toContain("\u001b");
		writeFailure.mockRestore();
		session.sessionManager.appendCustomEntry("persistence-recovery-probe", {});
	});
});
