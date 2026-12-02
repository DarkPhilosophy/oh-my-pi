import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { jsx } from "@oh-my-pi/pi-tui";
import { TempDir } from "@oh-my-pi/pi-utils";
import { initTheme } from "../src/ui/theme/service";
import { createModeTerminal, type ModeTerminal } from "./helpers/mode-terminal";

const ROWS = 32;

/** The viewport row showing `text` (blocks are indented), or -1. */
function rowOf(screen: string[], text: string): number {
	return screen.findIndex(row => row.trim() === text);
}

describe("text-mode command reports on a real terminal core", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession;
	let mode: InteractiveMode;
	let term: ModeTerminal;

	let firstWrite: number;
	beforeAll(() => {
		initTheme();
	});

	beforeEach(async () => {
		resetSettingsForTest();
		tempDir = TempDir.createSync("@pi-command-report-");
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
		term = createModeTerminal({ columns: 120, rows: ROWS });
		mode = new InteractiveMode(session, "test", () => {}, undefined, undefined, undefined, term.frame);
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

	async function mountTranscript(rows: number): Promise<string> {
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await term.settle();
		for (let i = 0; i < rows; i++) mode.present(() => jsx("text", { text: `TRANSCRIPT ${i}` }));
		const last = `TRANSCRIPT ${rows - 1}`;
		await term.waitFor(screen => rowOf(screen, last) !== -1);
		await term.settle();
		firstWrite = term.memory.output.length;
		return last;
	}

	async function runCommand(command: string, shown: string): Promise<void> {
		term.type(command);
		await term.waitFor(screen => screen.some(row => row.includes(command)));
		term.press("enter");
		await term.waitFor(screen => screen.some(row => row.includes(shown)));
	}

	async function closeReport(title: string): Promise<void> {
		term.press("escape");
		await term.waitFor(screen => !screen.some(row => row.includes(title)));
		await term.settle();
	}

	function expectTranscript(rows: number): void {
		const buffer = [...term.scrollback(), ...term.screen()].map(row => row.trim());
		expect(buffer.filter(row => /^TRANSCRIPT \d+$/.test(row))).toEqual(
			Array.from({ length: rows }, (_, index) => `TRANSCRIPT ${index}`),
		);
		expect(term.memory.output.slice(firstWrite).join("")).not.toContain("\x1b[3J");
	}

	it.each([5, 40])(
		"opens `/changelog full` as a scrollable full-screen page and Esc preserves the conversation (%i transcript rows)",
		async rows => {
			const last = await mountTranscript(rows);
			const before = rowOf(term.screen(), last);
			await runCommand("/changelog full", "Full Changelog");
			expect(term.engine.isMainScreen).toBe(false);
			expect(term.screen().some(row => row.includes("PgUp/PgDn scroll"))).toBe(true);
			expect(rowOf(term.screen(), last)).toBe(-1);
			const page = term.screen().join("\n");
			term.press("pagedown");
			await term.waitFor(screen => screen.join("\n") !== page);
			expect(term.screen().some(row => row.includes("Full Changelog"))).toBe(true);

			await closeReport("Full Changelog");
			expect(term.engine.isMainScreen).toBe(true);
			expect(rowOf(term.screen(), last)).toBe(before);
			expectTranscript(rows);
			// Nothing of the page reached the main screen, and no transcript row was duplicated.
			const buffer = [...term.scrollback(), ...term.screen()];
			expect(buffer.filter(row => row.trim() === last)).toHaveLength(1);
			expect(buffer.some(row => row.includes("Full Changelog"))).toBe(false);
		},
	);

	it("shows a fitting report as an overlay and Esc restores the conversation", async () => {
		const last = await mountTranscript(40);
		const before = rowOf(term.screen(), last);
		await runCommand("/tools", "Available Tools");
		expect(term.screen().some(row => row.includes("to close"))).toBe(true);
		expect(term.engine.isMainScreen).toBe(true);
		expect(term.scrollback().some(row => row.includes("Available Tools"))).toBe(false);

		await closeReport("Available Tools");
		expect(mode.shell.overlays.open()).toBe(false);
		expect(rowOf(term.screen(), last)).toBe(before);
		expectTranscript(40);
	});

	it.each([
		["/jobs", "Background jobs"],
		["/tools", "Available Tools"],
		["/mcp help", "MCP Server Management"],
	])("keeps streaming and HUD geometry intact while %s is open", async (command, title) => {
		await mountTranscript(40);
		vi.spyOn(session, "getAsyncJobTree").mockReturnValue({ running: [], recent: [], agents: [] });
		const { dock } = mode.shell;
		dock.slot("todo").set(() => jsx("text", { text: "TODO_HUD" }));
		dock.slot("status").set(() => jsx("text", { text: "JOB_HUD" }));
		const message: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "STREAM_RUNNING" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "fixture",
			stopReason: "stop",
			timestamp: 1,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		};
		await mode.eventController.handleEvent({ type: "message_start", message });
		await mode.eventController.handleEvent({
			type: "message_update",
			message,
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "STREAM_RUNNING", partial: message },
		});
		await term.waitFor(screen => rowOf(screen, "STREAM_RUNNING") >= 0);
		const before = term.screen();
		const history = term.scrollback();
		await executeBuiltinSlashCommand(command, { ctx: mode });
		await term.waitFor(screen => screen.some(row => row.includes(title)));
		expect(mode.shell.overlays.open()).toBe(true);
		expect(dock.slot("report").occupied()).toBe(false);
		const partial: AssistantMessage = { ...message, content: [{ type: "text", text: "STREAM_RUNNING_UPDATED" }] };
		await mode.eventController.handleEvent({
			type: "message_update",
			message: partial,
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "_UPDATED", partial },
		});
		await closeReport(title);
		await term.waitFor(screen => rowOf(screen, "STREAM_RUNNING_UPDATED") >= 0);
		for (const marker of ["TODO_HUD", "JOB_HUD"]) {
			expect(rowOf(before, marker)).toBeGreaterThanOrEqual(0);
			expect(rowOf(term.screen(), marker)).toBe(rowOf(before, marker));
		}
		expect(rowOf(term.screen(), "STREAM_RUNNING_UPDATED")).toBe(rowOf(before, "STREAM_RUNNING"));
		expect(term.scrollback()).toEqual(history);
		expect(term.scrollback().join("\n")).not.toContain(title);
		expectTranscript(40);
		await mode.eventController.handleEvent({ type: "message_end", message: partial });
	});

	it.each([3, 40])("restores every visible row after opening SSH help over %i transcript rows", async rows => {
		await mountTranscript(rows);
		const before = term.screen();
		const history = term.scrollback();
		await executeBuiltinSlashCommand("/ssh help", { ctx: mode });
		await term.waitFor(screen => screen.some(row => row.includes("SSH Host Management")));
		expect(mode.shell.overlays.open()).toBe(true);
		expect(mode.shell.dock.slot("report").occupied()).toBe(false);
		await closeReport("SSH Host Management");
		expect(term.screen()).toEqual(before);
		expect(term.scrollback()).toEqual(history);
		expectTranscript(rows);
	});

	it.each([
		["/mcp help", "MCP Server Management"],
		["/mcp list", "MCP Servers"],
		["/ssh help", "SSH Host Management"],
		["/ssh list", "SSH Hosts"],
	])("`%s` reports outside the transcript and Esc takes it away", async (command, title) => {
		const last = await mountTranscript(40);
		const lastRow = rowOf(term.screen(), last);
		const blocks = mode.shell.transcript.blocks().length;
		await runCommand(command, title);
		expect(mode.shell.transcript.blocks()).toHaveLength(blocks);

		await closeReport(title);
		expect(rowOf(term.screen(), last)).toBe(lastRow);
		expectTranscript(40);
		const buffer = [...term.scrollback(), ...term.screen()];
		expect(buffer.some(row => row.includes(title))).toBe(false);
	});
});
