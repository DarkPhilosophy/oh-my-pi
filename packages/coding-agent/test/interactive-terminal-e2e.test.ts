import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolResultMessage, Usage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { getCurrentThemeName, initTheme, previewTheme, setTheme, stopThemeWatcher } from "../src/ui/theme/service";
import { HostedTerminal } from "../src/session-daemon/terminal-bridge";
import { createModeTerminal, type ModeTerminal, type ModeTerminalOptions } from "./helpers/mode-terminal";

function dump(label: string, rows: readonly string[]): void {
	console.log(`==== ${label} ====`);
	for (const [i, row] of rows.entries()) console.log(String(i).padStart(3), JSON.stringify(row));
}

const BLACK_BACKGROUND = "\x1b]11;rgb:0/0/0\x07";
const WHITE_BACKGROUND = "\x1b]11;rgb:f/f/f\x07";
const DA1 = "\x1b[?62c";

describe("libkitty end-to-end", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession;
	let mode: InteractiveMode;
	let term: ModeTerminal;
	let terminalEnv: Record<string, string>;
	let answer: string | null | undefined;

	/** The real interactive mode on a `columns`×`rows` in-memory terminal (kitty's VT engine). */
	function start(columns: number, rows: number, terminal?: ModeTerminalOptions["terminal"]): void {
		term = createModeTerminal({ columns, rows, settings: session.settings, terminal });
		mode = new InteractiveMode(session, "test", () => { }, undefined, undefined, undefined, term.frame);
	}
	/** Scrollback, then the viewport. */
	const buffer = (): string[] => [...term.scrollback(), ...term.screen()];
	const viewport = (): string[] => term.screen();

	beforeAll(() => {
		initTheme();
	});

	beforeEach(async () => {
		resetSettingsForTest();
		tempDir = TempDir.createSync("@pi-libkitty-e2e-");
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
		terminalEnv = {};
		answer = undefined;
		start(120, 32, { env: terminalEnv, answerBackground: () => answer });
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		mode?.stop();
		await mode?.shell.stop();
		term?.dispose();
		await session?.dispose();
		authStorage?.close();
		tempDir?.removeSync();
		resetSettingsForTest();
	});

	it("paints the submitted user message before any model reply", async () => {
		await mode.init({ suppressWelcomeIntro: true });
		const pending = mode.getUserInput();
		await term.settle();

		term.type("hi there omp");
		await term.settle();
		term.press("enter");
		const input = await pending;
		expect(input.text).toBe("hi there omp");

		// The optimistic user-message block must be on the physical screen now,
		// before any assistant output exists.
		await term.waitFor(() => viewport().some(row => row.includes("hi there omp")));
		const rows = viewport();
		const hits = rows.filter(row => row.includes("hi there omp"));
		if (hits.length !== 1) dump("viewport after submit", rows);
		expect(hits.length).toBe(1);
	});

	it("displays closing before a pending confirmation answers", async () => {
		await mode.init({ suppressWelcomeIntro: true });
		const decision = Promise.withResolvers<boolean>();
		vi.spyOn(session, "confirmClose").mockImplementation(() => decision.promise);
		const close = mode.shutdown();
		try {
			expect(viewport().some(row => row.includes("Closing session"))).toBe(true);
		} finally {
			decision.resolve(false);
			await close;
		}
	});

	it("holds a hosted terminal submission until transcript replay finishes", async () => {
		mode.stop();
		const hosted = new HostedTerminal({
			columns: 120,
			rows: 32,
			rawInput: true,
			kittyProtocolActive: false,
			kittyEnableSequence: null,
		});
		hosted.setOutput(data => {
			term.engine.write(data);
			let replies = "";
			for (const _query of data.matchAll(/\x1b\[c/g)) replies += "\x1b[?62c";
			if (data.includes("\x1b[6n")) replies += "\x1b[1;1R";
			if (replies) queueMicrotask(() => hosted.input(replies));
		});
		mode = new InteractiveMode(session, "test", undefined, undefined, undefined, undefined, {
			terminal: hosted,
			onDetach: () => hosted.setOutput(undefined),
		});
		await mode.init({ suppressWelcomeIntro: true });
		const pending = mode.getUserInput();
		hosted.input("\x1b[200~EARLY_SUBMISSION\x1b[201~\r");
		expect(mode.composer.text()).toBe("");
		await mode.renderInitialMessages({ preserveExistingChat: true });
		expect(mode.composer.text()).toBe("");
		mode.releaseHostedStartupInput();
		expect((await pending).text).toBe("EARLY_SUBMISSION");
		await term.waitFor(rows => rows.some(row => row.includes("EARLY_SUBMISSION")));
		expect(buffer().filter(row => row.includes("EARLY_SUBMISSION"))).toHaveLength(1);
	});

	describe("theme and terminal scrollback", () => {
		const clears = () => term.memory.output.join("").split("\x1b[3J").length - 1;
		const historyLine = "history retains the same message after a palette change";

		async function paletteTerminal(env?: Record<string, string>): Promise<void> {
			Object.assign(terminalEnv, env);
			answer = BLACK_BACKGROUND;
			initTheme({ dark: "dark", light: "light", watch: false });
			await mode.init({ suppressWelcomeIntro: true });
			const content = [historyLine, ...Array.from({ length: 36 }, (_, i) => `later transcript line ${i}`)].join("\n");
			mode.addMessageToChat({ role: "user", content: [{ type: "text", text: content }], timestamp: 1 });
			await term.waitFor(() => term.scrollback().some(row => row.includes(historyLine)), 2000);
			await term.settle();
		}

		afterEach(() => {
			stopThemeWatcher();
		});

		it("keeps automatic appearance and previews in the viewport but replays a committed theme", async () => {
			await paletteTerminal();
			const before = clears();
			term.feed(WHITE_BACKGROUND);
			await term.waitFor(() => getCurrentThemeName() === "light");
			await term.settle();
			expect(clears()).toBe(before);
			expect(await previewTheme("dark")).toEqual({ success: true });
			await term.settle();
			expect(clears()).toBe(before);
			expect(await setTheme("dark")).toEqual({ success: true });
			await term.waitFor(() => clears() === before + 1, 2000);
			expect(term.text().split(historyLine)).toHaveLength(2);
		});

		it("replays immediately, without letting a preview or a prior automatic probe consume the response", async () => {
			await paletteTerminal();
			const before = clears();
			const queries = () => term.memory.output.join("").split("\x1b]11;?").length - 1;
			const sent = queries();
			answer = null;
			term.feed("\x1b[?997;1n"); // Start an automatic probe and hold both of its replies.
			await term.waitFor(() => queries() === sent + 1);
			term.press("alt+l");
			await term.waitFor(() => clears() === before + 1);
			expect(queries()).toBe(sent + 1);
			await previewTheme("light");
			await term.settle();
			expect(clears()).toBe(before + 1);
			term.feed(WHITE_BACKGROUND + DA1); // The automatic reply finds the new palette first.
			await term.waitFor(() => queries() === sent + 2 && getCurrentThemeName() === "light");
			await term.settle();
			expect(clears()).toBe(before + 1);
			term.feed(WHITE_BACKGROUND + DA1); // Same appearance, but this reply belongs to Alt+L.
			await term.waitFor(() => clears() === before + 2);
			await term.settle();
			expect(clears()).toBe(before + 2);
			expect(term.text().split(historyLine)).toHaveLength(2);
		});

		for (const unchanged of [true, false]) {
			it(`does not grant a later automatic change the authority of ${unchanged ? "an unchanged" : "a missing"} reply`, async () => {
				await paletteTerminal();
				const before = clears();
				if (!unchanged) answer = undefined; // Only the fence answers: OSC 11 is unsupported.
				term.press("alt+l");
				await term.waitFor(() => clears() === before + 1);
				term.feed(WHITE_BACKGROUND);
				await term.waitFor(() => getCurrentThemeName() === "light");
				await term.settle();
				expect(clears()).toBe(before + 1);
			});
		}

		it("replays the display again when the explicit answer itself changes the palette", async () => {
			await paletteTerminal();
			const before = clears();
			answer = null;
			term.press("alt+l");
			await term.waitFor(() => clears() === before + 1);
			term.feed(WHITE_BACKGROUND + DA1);
			await term.waitFor(() => getCurrentThemeName() === "light" && clears() === before + 2);
			expect(term.text().split(historyLine)).toHaveLength(2);
		});

		it("keeps a committed theme in the viewport of the attached client's multiplexer", async () => {
			await paletteTerminal({ TERM: "tmux-256color" });
			const before = clears();
			expect(await setTheme("light")).toEqual({ success: true });
			await term.settle();
			expect(clears()).toBe(before);
			expect(term.text().split(historyLine)).toHaveLength(2);
		});
	});

	it("preserves history and one submitted message across real Enter and acknowledgement", async () => {
		await mode.init({ suppressWelcomeIntro: true });
		mode.addMessageToChat({
			role: "user",
			content: [{ type: "text", text: "STABLE_HISTORY_SENTINEL" }],
			timestamp: 1,
		});
		const pending = mode.getUserInput();
		await term.waitFor(rows => rows.some(row => row.includes("STABLE_HISTORY_SENTINEL")));
		term.type("ACKNOWLEDGED_SUBMISSION");
		await term.waitFor(rows => rows.some(row => row.includes("ACKNOWLEDGED_SUBMISSION")));
		term.press("enter");
		const input = await pending;
		await term.waitFor(rows => rows.some(row => row.includes("ACKNOWLEDGED_SUBMISSION")));
		const before = buffer();
		expect(before.filter(row => row.includes("ACKNOWLEDGED_SUBMISSION"))).toHaveLength(1);
		expect(before.filter(row => row.includes("STABLE_HISTORY_SENTINEL"))).toHaveLength(1);
		const writtenBeforeAck = term.memory.output.length;
		await mode.eventController.handleEvent({
			type: "message_start",
			message: {
				role: "user",
				content: [{ type: "text", text: input.text }],
				attribution: "user",
				timestamp: Date.now(),
			},
		});
		await term.settle();
		const after = buffer();
		expect(after.filter(row => row.includes("ACKNOWLEDGED_SUBMISSION"))).toHaveLength(1);
		expect(after.filter(row => row.includes("STABLE_HISTORY_SENTINEL"))).toHaveLength(1);
		const bytes = term.memory.output.slice(writtenBeforeAck).join("");
		expect(bytes).not.toContain("\x1b[3J");
		expect(bytes).not.toContain("STABLE_HISTORY_SENTINEL");
	});

	it("does not clear or replay retired history when the profiling command completes", async () => {
		await mode.init({ suppressWelcomeIntro: true });
		for (let index = 0; index < 50; index++) {
			mode.addMessageToChat({
				role: "user",
				content: [{ type: "text", text: `TOOL_HISTORY_${index}_SENTINEL` }],
				timestamp: index,
			});
		}
		await mode.eventController.handleEvent({
			type: "tool_execution_start",
			toolCallId: "profiling-command",
			toolName: "bash",
			args: { command: "bun test packages/coding-agent/test/history-profile.test.ts" },
		});
		await term.waitFor(() => term.scrollback().some(row => row.includes("TOOL_HISTORY_0_SENTINEL")));
		expect(term.scrollback().filter(row => row.includes("TOOL_HISTORY_0_SENTINEL"))).toHaveLength(1);
		const writtenBeforeResult = term.memory.output.length;
		await mode.eventController.handleEvent({
			type: "tool_execution_end",
			toolCallId: "profiling-command",
			toolName: "bash",
			result: {
				content: [{ type: "text", text: "1 pass\n0 fail\n15 expect() calls\nRan 1 test across 1 file." }],
				details: {},
			},
			isError: false,
		});
		await term.waitFor(rows => rows.some(row => row.includes("15 expect() calls")));
		const after = buffer();
		const markers = after.flatMap(row => row.match(/TOOL_HISTORY_\d+_SENTINEL/g) ?? []);
		expect(markers).toEqual(Array.from({ length: 50 }, (_, index) => `TOOL_HISTORY_${index}_SENTINEL`));
		const bytes = term.memory.output.slice(writtenBeforeResult).join("");
		expect(bytes.includes("\x1b[3J")).toBe(false);
		expect(bytes.includes("TOOL_HISTORY_0_SENTINEL")).toBe(false);
	});

	it("keeps the whole buffer clean across non-overflowing width resizes", async () => {
		term.resize(140, 40);
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await term.settle();
		term.type("MARKER_DRAFT");
		await term.waitFor(() => viewport().some(row => row.includes("MARKER_DRAFT")));

		term.resize(120, 40);
		await Bun.sleep(300);
		await term.settle();
		term.resize(110, 40);
		await Bun.sleep(300);
		await term.settle();

		// Content always fit the screen, so the terminal never pushed live rows
		// into scrollback: the entire buffer must hold exactly one copy.
		const rows = buffer();
		const drafts = rows.filter(row => row.includes("MARKER_DRAFT"));
		if (drafts.length !== 1) dump("scroll buffer after resizes", rows);
		expect(drafts.length).toBe(1);
		const welcomes = rows.filter(row => row.includes("vtest"));
		expect(welcomes.length).toBe(1);
	});

	it("keeps the screen exact through an overflowing shrink", async () => {
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await term.settle();
		term.type("MARKER_DRAFT");
		await term.waitFor(() => viewport().some(row => row.includes("MARKER_DRAFT")));

		// Width+height shrink: the live viewport rewraps taller than the new
		// screen, so the terminal itself pushes stale top rows into scrollback.
		// Those pushed rows are unreachable to an inline app; the contract is an
		// exact screen and no duplicate of the bottom-anchored rows anywhere.
		term.resize(88, 26);
		await Bun.sleep(300);
		await term.settle();

		const rows = viewport();
		const editors = rows.filter(row => row.includes("MARKER_DRAFT"));
		if (editors.length !== 1) dump("viewport after overflowing shrink", rows);
		expect(editors.length).toBe(1);
		expect(rows.filter(row => row.includes("vtest")).length).toBeLessThanOrEqual(1);
		expect(buffer().filter(row => row.includes("MARKER_DRAFT")).length).toBe(1);
	});

	it("keeps one editor through a drag storm, shrink, and grow", async () => {
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await term.settle();
		term.type("MARKER_DRAFT");
		await term.waitFor(() => viewport().some(row => row.includes("MARKER_DRAFT")));

		// `tui.resizeScrollback` defaults to "rebuild".
		// Drag storm: several unsettled steps inside one settle window.
		term.resize(112, 30);
		await Bun.sleep(30);
		term.resize(104, 28);
		await Bun.sleep(30);
		term.resize(96, 24);
		await Bun.sleep(300);
		await term.settle();
		// Height-only shrink, then a combined grow back out.
		term.resize(96, 18);
		await Bun.sleep(300);
		await term.settle();

		// Observe only paints after the final resize begins: the initial frame
		// used this same size and must not satisfy the completion condition.
		let rebuiltSize: string | undefined;
		const removePaintListener = mode.shell.host!.onFrame(frame => {
			if (frame.reset && !frame.alt) rebuiltSize = `${frame.columns}x${frame.rows}`;
		});
		try {
			term.resize(120, 32);
			await term.waitFor(() => rebuiltSize === "120x32");
			// The polling helper times out without throwing. Require the actual
			// normal-buffer replay before checking for duplicate transcript rows.
			expect(rebuiltSize).toBe("120x32");

			const rows = buffer();
			const drafts = rows.filter(row => row.includes("MARKER_DRAFT"));
			if (drafts.length !== 1) dump("scroll buffer after drag storm", rows);
			expect(drafts.length).toBe(1);
			expect(viewport().filter(row => row.includes("vtest")).length).toBeLessThanOrEqual(1);

			// The editor is still live: typing paints into the one surviving editor.
			term.type("X");
			await term.waitFor(() => viewport().some(row => row.includes("MARKER_DRAFTX")));
			expect(viewport().filter(row => row.includes("MARKER_DRAFTX")).length).toBe(1);
		} finally {
			removePaintListener();
		}
	});

	it("hides thinking already retired to native scrollback when Ctrl+T toggles", async () => {
		const usage: Usage = {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		const assistantText = (text: string): AssistantMessage => ({
			role: "assistant",
			content: [{ type: "text", text }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet",
			usage,
			stopReason: "stop",
			timestamp: 1,
		});
		const THINK = "RETIRED_REASONING_MARKER";
		const thinkingMessage: AssistantMessage = {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: THINK },
				{ type: "text", text: "First visible answer." },
			],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet",
			usage,
			stopReason: "stop",
			timestamp: 1,
		};

		// A short viewport forces the oldest finalized blocks into immutable
		// terminal history, which is where the regression hid (a plain viewport
		// repaint leaves retired rows untouched).
		mode.stop();
		term.dispose();
		start(120, 10);
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await term.settle();

		// Observed reasoning content unlocks Ctrl+T and renders the block visible.
		mode.noteDisplayableThinkingContent(thinkingMessage);
		mode.addMessageToChat(thinkingMessage);
		for (let i = 0; i < 12; i++) {
			mode.addMessageToChat(assistantText(`Filler answer number ${i} occupying a transcript row.`));
		}

		// Retirement offers one finalized batch per frame under capacity pressure;
		// drive frames until the thinking turn commits to native scrollback.
		const committedRows = () => term.scrollback();
		for (let i = 0; i < 20 && !committedRows().some(row => row.includes(THINK)); i++) {
			await term.settle();
		}
		expect(committedRows().some(row => row.includes(THINK))).toBe(true);

		// A live editor draft must survive the toggle's history rebuild.
		term.type("LIVE_EDITOR_DRAFT");
		await term.waitFor(() => viewport().some(row => row.includes("LIVE_EDITOR_DRAFT")));

		// Ctrl+T (0x14): the real keybinding path toggles thinking hidden.
		term.press("ctrl+t");
		await term.waitFor(() => !buffer().some(row => row.includes(THINK)));

		// The retired history was cleared and replayed hidden — the marker is gone
		// from scrollback and viewport alike — while the live editor stays mounted.
		expect(buffer().some(row => row.includes(THINK))).toBe(false);
		expect(viewport().some(row => row.includes("LIVE_EDITOR_DRAFT"))).toBe(true);
	});
	it("hides tool activity already retired to native scrollback when the real shortcut toggles", async () => {
		const usage: Usage = {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		const TOOL_MARKER = "RETIRED_TOOL_ACTIVITY_MARKER";
		const callId = "retired-tool-call";
		const toolCall: AssistantMessage = {
			role: "assistant",
			content: [{ type: "toolCall", id: callId, name: "bash", arguments: { command: `printf ${TOOL_MARKER}` } }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet",
			usage,
			stopReason: "toolUse",
			timestamp: 1,
		};
		const toolResult: ToolResultMessage = {
			role: "toolResult",
			toolCallId: callId,
			toolName: "bash",
			content: [{ type: "text", text: TOOL_MARKER }],
			isError: false,
			timestamp: 2,
		};
		const assistantText = (text: string): AssistantMessage => ({
			role: "assistant",
			content: [{ type: "text", text }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet",
			usage,
			stopReason: "stop",
			timestamp: 3,
		});

		mode.stop();
		term.dispose();
		start(120, 10);
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await term.settle();

		// Tool visibility is a global input-controller action; it reads the live keybindings.
		mode.keybindings.setUserBindings({ "app.tools.toggleVisibility": "alt+o" });
		mode.renderSessionContext({
			messages: [
				toolCall,
				toolResult,
				...Array.from({ length: 12 }, (_, i) =>
					assistantText(`Filler answer number ${i} occupying a transcript row.`),
				),
			],
			models: {},
			injectedTtsrRules: [],
			mode: "none",
		});

		const committedRows = () => term.scrollback();
		for (let i = 0; i < 20 && !committedRows().some(row => row.includes(TOOL_MARKER)); i++) {
			await term.settle();
		}
		expect(committedRows().some(row => row.includes(TOOL_MARKER))).toBe(true);

		term.type("LIVE_EDITOR_DRAFT");
		await term.waitFor(() => viewport().some(row => row.includes("LIVE_EDITOR_DRAFT")));

		// Alt+O is the configured app.tools.toggleVisibility binding from this test's keybinding manager.
		term.press("alt+o");
		await term.waitFor(() => !buffer().some(row => row.includes(TOOL_MARKER)));
		expect(mode.hideToolActivity).toBe(true);
		expect(buffer().some(row => row.includes(TOOL_MARKER))).toBe(false);
		expect(viewport().some(row => row.includes("LIVE_EDITOR_DRAFT"))).toBe(true);
	});
});
