import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { cfgDisplayCollapseCompacted, cfgStartupQuiet } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { HistoryStorage } from "@oh-my-pi/pi-coding-agent/session/history-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { type JSXNode, jsx, type UiNode } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { TempDir } from "@oh-my-pi/pi-utils";
import { initTheme } from "../src/ui/theme/service";
import { createModeTerminal, type ModeTerminal, transcriptText } from "./helpers/mode-terminal";

function line(text: string): () => JSXNode {
	return () => jsx("text", { text });
}

function within(root: UiNode, node: UiNode | null): boolean {
	return node !== null && (root === node || root.children().some(child => within(child, node)));
}

interface Described {
	readonly k: string;
	readonly p?: Readonly<Record<string, unknown>>;
	readonly scroll?: unknown;
	readonly c?: readonly Described[];
}

function find(root: Described | undefined, matches: (node: Described) => boolean): Described | undefined {
	if (!root || matches(root)) return root;
	for (const child of root.c ?? []) {
		const found = find(child, matches);
		if (found) return found;
	}
	return undefined;
}

function assistant(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		stopReason,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	};
}

interface ToolFlow {
	readonly id: string;
	/** Final before the report appears or only in the rebuilt history, respectively. */
	readonly settled?: "already" | "replayed";
}

const REPORT = "Deferred command report";
const COMPACTED_PREFIX = "Prefix discarded by compaction";
const NOTICE = "command output queued";
const toolCommand = (id: string) => `printf ${id}`;

/** Assert the terminal-painted body contains each anchor exactly once and in the supplied order. */
function expectOrder(text: string, ...anchors: string[]): void {
	let previous = -1;
	for (const anchor of anchors) {
		const at = text.indexOf(anchor);
		expect(at).toBeGreaterThan(previous);
		expect(text.lastIndexOf(anchor)).toBe(at);
		previous = at;
	}
}

function resultFor(id: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName: "bash",
		content: [{ type: "text", text: "" }],
		isError: false,
		timestamp: Date.now(),
	};
}

describe("issue #4806 command output during streaming", () => {
	let authStorage: AuthStorage;
	let mode: InteractiveMode;
	let session: AgentSession;
	let streaming: boolean;
	let tempDir: TempDir;
	let term: ModeTerminal;

	beforeAll(() => initTheme());

	beforeEach(async () => {
		resetSettingsForTest();
		tempDir = TempDir.createSync("@pi-issue-4806-");
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		const modelRegistry = new ModelRegistry(authStorage);
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 test model");
		const settings = Settings.isolated();
		cfgStartupQuiet.set(settings, true);
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings,
			modelRegistry,
		});
		streaming = true;
		Object.defineProperty(session, "isStreaming", { configurable: true, get: () => streaming });
		term = createModeTerminal({ columns: 100, rows: 40 });
		await term.start();
		mode = new InteractiveMode(session, "test", undefined, undefined, undefined, undefined, term.frame);
		mode.isInitialized = true;
	});

	afterEach(async () => {
		mode?.stop();
		await mode?.shell.stop();
		term?.dispose();
		HistoryStorage.close();
		vi.restoreAllMocks();
		await session?.dispose();
		authStorage?.close();
		tempDir?.removeSync();
		resetSettingsForTest();
	});

	const goNative = () => vi.spyOn(mode.shell, "native").mockReturnValue(true);
	const report = () => mode.shell.dock.slot("report");
	const text = () => transcriptText(mode.shell);
	function queueReport() {
		mode.presentCommandOutput(line(REPORT));
	}

	it("opens a tall terminal report as a focused page; Esc leaves the turn and transcript alone", async () => {
		const reply = mode.present(line("Agent is still streaming"), { live: true });
		new InputController(mode).setupKeyHandlers();
		mode.shell.focus(mode.composer.field);
		const abort = vi.spyOn(session, "abort");
		mode.showCommandReport({
			title: "Tall report",
			body: line(Array.from({ length: 60 }, (_, i) => `report row ${i}`).join("\n")),
		});
		await term.waitFor(rows => rows.some(row => row.includes("Tall report")));
		const overlay = mode.shell.overlays.top();
		expect(overlay).toBeDefined();
		expect(within(overlay!.node, mode.shell.focused())).toBe(true);
		expect(report().occupied()).toBe(false);
		expect(mode.shell.transcript.blocks()).toEqual([reply]);
		term.press("escape");
		await term.waitFor(() => !mode.shell.overlays.open());
		expect(mode.shell.focused()).toBe(mode.composer.field);
		expect(abort).not.toHaveBeenCalled();
		expect(mode.shell.transcript.blocks()).toEqual([reply]);
	});

	it("opens native reports as focused sheets, replaces them, and scrolls the long body", async () => {
		goNative();
		streaming = false;
		mode.shell.focus(mode.composer.field);
		const sheet = () => mode.shell.overlays.top();
		const describeSheet = (): Described | undefined => {
			const node = sheet()?.node;
			return node ? (describeTree(node, staticEnvironment(currentTheme())) as Described) : undefined;
		};
		mode.handleToolsCommand();
		expect(describeSheet()).toMatchObject({ k: "overlay", p: { size: "lg", modal: true } });
		expect(within(sheet()!.node, mode.shell.focused())).toBe(true);
		expect(mode.shell.transcript.blocks()).toHaveLength(0);
		expect(report().occupied()).toBe(false);

		const first = sheet();
		await mode.handleChangelogCommand("full");
		expect(first?.closed).toBe(true);
		expect(mode.shell.overlays.nodes()).toHaveLength(1);
		const bodyScroll = () => find(describeSheet(), node => node.scroll !== undefined)?.scroll;
		expect(bodyScroll()).toBeUndefined();
		term.press("pagedown");
		await term.settle();
		expect(bodyScroll()).toEqual({ by: "page-down", n: 1 });
		term.press("pagedown");
		await term.settle();
		expect(bodyScroll()).toEqual({ by: "page-down", n: 2 });
		term.press("escape");
		await term.waitFor(() => !mode.shell.overlays.open());
		expect(mode.shell.focused()).toBe(mode.composer.field);
	});

	it("closes a native report when replacing the transcript", () => {
		goNative();
		streaming = false;
		mode.shell.focus(mode.composer.field);
		mode.handleContextCommand();
		expect(mode.shell.overlays.open()).toBe(true);
		mode.resetTranscript();
		expect(mode.shell.overlays.open()).toBe(false);
		expect(mode.shell.focused()).toBe(mode.composer.field);
	});

	it("mounts a mid-turn command once after the assistant message without a report preview", async () => {
		const reply = assistant([{ type: "text", text: "Assistant reply anchors the report" }], "stop");
		await mode.eventController.handleEvent({ type: "message_start", message: reply });
		queueReport();
		expect(text()).not.toContain(REPORT);
		await term.settle();
		expect(term.text()).not.toContain(REPORT);
		expect(term.text()).not.toContain(NOTICE);
		await mode.eventController.handleEvent({ type: "message_end", message: reply });
		expectOrder(text(), "Assistant reply anchors the report", REPORT);
		streaming = false;
		await mode.eventController.handleEvent({ type: "agent_end", messages: [reply] });
		expectOrder(text(), "Assistant reply anchors the report", REPORT);
	});

	it("waits two seconds before showing one notice, counts commands, and mounts panels in order", async () => {
		await term.settle();
		vi.useFakeTimers();
		try {
			mode.presentCommandOutput(() => [line("First panel")(), line("Second panel")()]);
			vi.advanceTimersByTime(1999);
			mode.shell.host?.renderNow();
			expect(term.text()).not.toContain(NOTICE);
			expect(term.text()).not.toContain("First panel");

			vi.advanceTimersByTime(1);
			mode.shell.host?.renderNow();
			expect(term.screen().filter(row => row.includes(NOTICE))).toHaveLength(1);
			mode.presentCommandOutput(line("Third panel"));
			mode.shell.host?.renderNow();
			expect(term.screen().filter(row => row.includes("2 command outputs queued"))).toHaveLength(1);
			expect(term.text()).not.toMatch(/First panel|Second panel|Third panel/);

			mode.mountQueuedCommandOutput();
			mode.shell.host?.renderNow();
			expect(term.screen().some(row => row.includes("command outputs queued"))).toBe(false);
			expectOrder(term.text(), "First panel", "Second panel", "Third panel");
		} finally {
			vi.useRealTimers();
		}
	});

	it("cancels the delay and discards queued output on a same-session reset", async () => {
		await term.settle();
		vi.useFakeTimers();
		try {
			mode.presentCommandOutput(line("Stale panel"));
			vi.advanceTimersByTime(1900);
			mode.clearTransientSessionUi();
			queueReport();
			vi.advanceTimersByTime(100);
			mode.shell.host?.renderNow();
			expect(term.text()).not.toContain(NOTICE);
			vi.advanceTimersByTime(1900);
			mode.shell.host?.renderNow();
			expect(term.screen().filter(row => row.includes(NOTICE))).toHaveLength(1);
			mode.mountQueuedCommandOutput();
			mode.shell.host?.renderNow();
			expect(term.text()).toContain(REPORT);
			expect(term.text()).not.toContain("Stale panel");
		} finally {
			vi.useRealTimers();
		}
	});

	it.each(["idle", "native"] as const)("mounts output immediately without a notice when %s", async kind => {
		if (kind === "idle") streaming = false;
		else goNative();
		queueReport();
		expect(text()).toContain(REPORT);
		await term.settle();
		expect(term.screen().some(row => row.includes(NOTICE))).toBe(false);
	});

	it("flushes deferred command output at turn end if no assistant boundary occurred", async () => {
		mode.present(line("Live transcript block"), { live: true });
		queueReport();
		expect(text()).not.toContain(REPORT);
		streaming = false;
		await mode.eventController.handleEvent({ type: "agent_end", messages: [] });
		expectOrder(text(), "Live transcript block", REPORT);
	});

	it("keeps mid-turn command output through a rebuild even without a tool anchor", () => {
		queueReport();
		mode.mountQueuedCommandOutput();
		mode.rebuildChatFromMessages();
		expectOrder(text(), REPORT);
	});

	const flows: readonly [description: string, compact: boolean, tools: readonly ToolFlow[]][] = [
		["keeps output after the same live tool", false, [{ id: "live-anchor" }]],
		["keeps output after a completed tool is rebuilt", false, [{ id: "settled-anchor", settled: "replayed" }]],
		[
			"keeps output after the anchor when compaction removes its prefix",
			true,
			[{ id: "compacted-anchor", settled: "replayed" }],
		],
		[
			"keeps a pending tool before its rebuilt sibling after compaction",
			true,
			[{ id: "first-live" }, { id: "later-settled", settled: "already" }],
		],
		[
			"keeps output after the last of two rebuilt tools",
			false,
			[
				{ id: "earlier-settled", settled: "already" },
				{ id: "last-replayed", settled: "replayed" },
			],
		],
	];

	it.each(flows)("%s", (_description, compact, tools) => {
		const manager = session.sessionManager;
		if (compact) {
			cfgDisplayCollapseCompacted.set(session.settings, true);
			manager.appendMessage({
				role: "user",
				content: [{ type: "text", text: COMPACTED_PREFIX }],
				timestamp: Date.now(),
			});
			manager.appendMessage(assistant([{ type: "text", text: "Reply before the compaction boundary" }], "stop"));
			mode.rebuildChatFromMessages();
			expect(text()).toContain(COMPACTED_PREFIX);
		}
		const calls: ToolCall[] = tools.map(({ id }) => ({
			type: "toolCall",
			id,
			name: "bash",
			arguments: { command: toolCommand(id) },
		}));
		const mounted = calls.map((call, index) => {
			const pending = mode.presentToolCall({
				id: call.id,
				name: call.name,
				args: call.arguments,
				tool: undefined,
				cwd: tempDir.path(),
			});
			if (tools[index]!.settled === "already") pending.updateResult(resultFor(call.id), false, call.id);
			else mode.pendingTools.set(call.id, pending);
			return pending;
		});
		queueReport();
		mode.mountQueuedCommandOutput();
		const commands = tools.map(tool => toolCommand(tool.id));
		expectOrder(text(), ...commands, REPORT);

		const firstKept = manager.appendMessage(assistant(calls, "toolUse"));
		for (const tool of tools) if (tool.settled) manager.appendMessage(resultFor(tool.id));
		if (compact) manager.appendCompaction("Compacted prefix", undefined, firstKept, 100);
		session.agent.replaceMessages(manager.buildSessionContext().messages);
		mode.rebuildChatFromMessages();
		const replay = text();
		expectOrder(replay, ...commands, REPORT);
		if (compact) expect(replay).not.toContain(COMPACTED_PREFIX);
		for (const [index, tool] of tools.entries()) {
			if (!tool.settled) expect(mode.pendingTools.get(tool.id)).toBe(mounted[index]);
		}
	});

	it("removes compacted rows already in real scrollback without losing the mounted report", async () => {
		cfgDisplayCollapseCompacted.set(session.settings, true);
		const manager = session.sessionManager;
		for (let i = 0; i < 24; i++) {
			manager.appendMessage({
				role: "user",
				content: [{ type: "text", text: `${COMPACTED_PREFIX} ${i}` }],
				timestamp: Date.now(),
			});
		}
		const kept = "Reply surviving compaction";
		const firstKept = manager.appendMessage(assistant([{ type: "text", text: kept }], "stop"));
		mode.rebuildChatFromMessages();
		queueReport();
		mode.mountQueuedCommandOutput();
		term.resize(100, 19);
		await term.waitFor(() => term.scrollback().some(row => row.includes(COMPACTED_PREFIX)));
		expectOrder(term.text(), kept, REPORT);

		manager.appendCompaction("Compacted prefix", undefined, firstKept, 100);
		session.agent.replaceMessages(manager.buildSessionContext().messages);
		mode.rebuildChatFromMessages();
		await term.waitFor(() => !term.text().includes(COMPACTED_PREFIX));
		expectOrder(term.text(), kept, REPORT);
	});

	it.each([false, true])("drops output from a previous session (already mounted: %s)", async mounted => {
		streaming = true;
		mode.present(line("Previous session reply"), { live: true });
		if (mounted) {
			queueReport();
			mode.mountQueuedCommandOutput();
			await term.waitFor(rows => rows.some(row => row.includes(REPORT)));
		} else {
			vi.useFakeTimers();
			try {
				// Arm the first notice entirely under the test clock.
				queueReport();
				vi.advanceTimersByTime(2000);
				mode.shell.host?.renderNow();
				expect(term.screen().some(row => row.includes(NOTICE))).toBe(true);
			} finally {
				vi.useRealTimers();
			}
		}
		const prior = session.sessionManager.getSessionId();
		await session.newSession();
		expect(session.sessionManager.getSessionId()).not.toBe(prior);
		mode.rebuildChatFromMessages();
		await term.waitFor(() => !term.text().includes(REPORT) && !term.screen().some(row => row.includes(NOTICE)), 1500);
		mode.mountQueuedCommandOutput();
		expect(text()).not.toContain(REPORT);
		expect(text()).not.toContain("Previous session reply");
	});
});
