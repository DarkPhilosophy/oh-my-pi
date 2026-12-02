import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { Extension } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { cfgExtensionAssistantTextRenderers } from "@oh-my-pi/pi-coding-agent/extensibility/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentRegistry, type AgentRef } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "@oh-my-pi/pi-coding-agent/task";
import type { AgentProgress } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { jsx, type KeyEvent, signal } from "@oh-my-pi/pi-tui";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	cfgComposerShape,
	cfgDisplayInlineModelPicker,
	cfgDisplayPopupFill,
	cfgStartupQuiet,
	cfgTuiMouse,
} from "@oh-my-pi/pi-coding-agent/modes/settings";
import { PromptActionAutocompleteProvider } from "../src/autocomplete/prompt-actions";
import { PINNED_HUD_TOGGLE_ID } from "@oh-my-pi/pi-coding-agent/task/output-manager";
import { initTheme } from "../src/ui/theme/service";
import { createModeTerminal, type ModeTerminal, transcriptText } from "./helpers/mode-terminal";

describe("inline click-to-focus geometry", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession;
	let mode: InteractiveMode;
	let term: ModeTerminal;
	let eventBus: EventBus;
	/** Whether the shell renders natively (Tern took the screen). */
	const native = signal(false);
	let modelRegistry: ModelRegistry;
	const pointerAgents: AgentRef[] = [];

	beforeAll(() => {
		initTheme();
	});

	beforeEach(async () => {
		resetSettingsForTest();
		tempDir = TempDir.createSync("@pi-click-focus-e2e-");
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		modelRegistry = new ModelRegistry(authStorage);
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 to exist in registry");
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings: Settings.isolated(),
			modelRegistry,
		});
		term = createModeTerminal({ columns: 120, rows: 32 });
		eventBus = new EventBus();
		native.set(false);
		mode = new InteractiveMode(session, "test", () => {}, undefined, undefined, eventBus, term.frame);
		vi.spyOn(mode.shell, "native").mockImplementation(() => native());
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		mode?.stop();
		await mode?.shell.stop();
		for (const agent of pointerAgents.splice(0)) AgentRegistry.global().unregister(agent.id, agent);
		term?.dispose();
		await session?.dispose();
		authStorage?.close();
		tempDir?.removeSync();
		resetSettingsForTest();
	});

	function registerPointerAgent(id: string, status: AgentRef["status"]): void {
		pointerAgents.push(AgentRegistry.global().register({ id, displayName: id, kind: "sub", session: null, status }));
	}

	/** Mount a live task with optional nested frames and wait for its own row. */
	async function showLiveTask(id: string, overrides?: Partial<AgentProgress>): Promise<void> {
		// The built-in `task` card (the fixture session registers no tools).
		vi.spyOn(session, "hasBuiltInTool").mockImplementation(name => name === "task");
		const card = mode.presentToolCall({ name: "task", args: {}, tool: undefined, id: "task-1", cwd: tempDir.path() });
		const progress: AgentProgress = {
			index: 0,
			id,
			agent: "task",
			agentSource: "bundled",
			status: "running",
			task: "do clickable work",
			recentTools: [],
			recentOutput: [],
			toolCount: 1,
			requests: 1,
			tokens: 0,
			cost: 0,
			durationMs: 0,
			...overrides,
		};
		card.updateResult(
			{
				content: [{ type: "text", text: "Running 1 agent..." }],
				details: { projectAgentsDir: null, results: [], totalDurationMs: 1, progress: [progress] },
			},
			true,
			"task-1",
		);
		await term.waitFor(() => term.screen().some(row => row.includes(id)));
	}

	function startDetached(id: string, index = 0, description = `job ${index}`): void {
		eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
			id,
			index,
			agent: "task",
			agentSource: "bundled",
			description,
			status: "started",
			parentToolCallId: "tool-call",
			detached: true,
		});
	}

	async function clickRow(marker: string): Promise<void> {
		await term.waitFor(rows => rows.some(row => row.includes(marker)));
		const row = term.screen().findIndex(line => line.includes(marker));
		term.feed(`\x1b[<0;5;${row + 1}M`);
	}

	it("focuses the agent whose live task row is clicked in the transcript", async () => {
		cfgTuiMouse.set(session.settings, true);
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await term.settle();
		const focus = vi.spyOn(mode, "focusAgentSession").mockResolvedValue();
		registerPointerAgent("ClickWorker", "running");
		await showLiveTask("ClickWorker");

		const row = term.screen().findIndex(line => line.includes("ClickWorker"));
		term.mouse({ x: 5, y: row });
		await term.waitFor(() => focus.mock.calls.length > 0);
		expect(focus.mock.calls).toEqual([["ClickWorker"]]);

		// Chrome rows have no task target.
		focus.mockClear();
		term.mouse({ x: 5, y: term.screen().length - 1 });
		await term.settle();
		expect(focus).not.toHaveBeenCalled();
	});

	it("routes nested task rows to their own available workers and never revives a stopped row", async () => {
		cfgTuiMouse.set(session.settings, true);
		await mode.init({ suppressWelcomeIntro: true });
		const focus = vi.spyOn(mode, "focusAgentSession").mockResolvedValue();
		registerPointerAgent("ChildDone", "idle");
		registerPointerAgent("ChildLive", "running");
		registerPointerAgent("ChildStopped", "aborted");
		registerPointerAgent("ParentWorker", "running");
		const child = (id: string, index: number, exitCode: number) => ({
			id,
			index,
			exitCode,
			agent: "task",
			agentSource: "bundled" as const,
			task: "check nested input",
			output: `${id} overview`,
			stderr: "",
			truncated: false,
			durationMs: index + 1,
			tokens: 0,
			requests: 1,
		});
		await showLiveTask("ParentWorker", {
			extractedToolData: {
				task: [
					{
						projectAgentsDir: null,
						totalDurationMs: 2,
						results: [child("ChildDone", 0, 0), child("ChildStopped", 1, 1)],
					},
				],
			},
			inflightTaskDetails: {
				projectAgentsDir: null,
				totalDurationMs: 1,
				results: [],
				progress: [
					{
						index: 0,
						id: "ChildLive",
						agent: "task",
						agentSource: "bundled",
						status: "running",
						task: "check live input",
						recentTools: [],
						recentOutput: [],
						toolCount: 0,
						requests: 0,
						tokens: 0,
						cost: 0,
						durationMs: 0,
					},
				],
			},
		});
		await clickRow("ChildDone overview");
		await term.waitFor(() => focus.mock.calls.length > 0);
		expect(focus.mock.calls).toEqual([["ChildDone"]]);
		await clickRow("ChildStopped overview");
		await term.waitFor(rows => rows.some(row => row.includes("That subagent is gone")));
		expect(focus.mock.calls).toEqual([["ChildDone"]]);
		await clickRow("ChildLive");
		await term.waitFor(() => focus.mock.calls.length > 1);
		expect(focus.mock.calls).toEqual([["ChildDone"], ["ChildLive"]]);
		await clickRow("ParentWorker");
		await term.waitFor(() => focus.mock.calls.length > 2);
		expect(focus.mock.calls).toEqual([["ChildDone"], ["ChildLive"], ["ParentWorker"]]);
	});

	it("bands the hovered live task row and clears it off-target", async () => {
		cfgTuiMouse.set(session.settings, true);
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await term.settle();
		await showLiveTask("HoverWorker");
		const workerRow = () => term.screen().findIndex(line => line.includes("HoverWorker"));
		const workerBg = (): string => {
			const row = workerRow();
			return JSON.stringify(Array.from({ length: 20 }, (_, x) => term.engine.cell(x, row)?.bg));
		};
		const before = workerBg();

		term.mouse({ x: 5, y: workerRow(), button: "none", action: "move" });
		await term.waitFor(() => workerBg() !== before);
		expect(workerBg()).not.toBe(before);

		// Moving onto the status line restores the row's colors.
		term.mouse({ x: 5, y: term.screen().length - 1, button: "none", action: "move" });
		await term.waitFor(() => workerBg() === before);
		expect(workerBg()).toBe(before);

		// Turning mouse capture off mid-hover drops the band; back on, motion bands the row again.
		term.mouse({ x: 5, y: workerRow(), button: "none", action: "move" });
		await term.waitFor(() => workerBg() !== before);
		cfgTuiMouse.set(session.settings, false);
		await term.waitFor(() => workerBg() === before);
		expect(workerBg()).toBe(before);
		cfgTuiMouse.set(session.settings, true);
		await term.settle();
		term.mouse({ x: 5, y: workerRow(), button: "none", action: "move" });
		await term.waitFor(() => workerBg() !== before);
		expect(workerBg()).not.toBe(before);
	});

	it("routes surviving dock rows to their own targets when the dock is top-clipped", async () => {
		cfgTuiMouse.set(session.settings, true);
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		const hits: string[] = [];
		mode.shell.dock
			.slot("widgetsAbove")
			.set(() =>
				Array.from({ length: 10 }, (_, index) =>
					jsx(
						"button",
						{
							text: `Dock target ${index}`,
							actions: { click: `row:${index}` },
							onAction: (act: string) => hits.push(act),
						},
						`row:${index}`,
					),
				),
			);
		await term.waitFor(rows => rows.some(row => row.includes("Dock target 0")), 1_500);
		const resizing = term.memory.output.length;
		term.resize(120, 8);
		await term.waitFor(
			rows =>
				term.memory.output.slice(resizing).join("").includes("\x1b[?1049l") &&
				rows.some(row => row.includes("Dock target 9")),
			1_500,
		);
		await term.settle();
		const targets = term
			.screen()
			.map((line, row) => ({ row, id: /Dock target (\d+)/.exec(line)?.[1] }))
			.filter(({ id }) => id !== undefined);
		expect(targets.length).toBeGreaterThan(1);
		expect(targets[0]?.id).not.toBe("0");
		expect(targets.at(-1)?.id).toBe("9");
		for (const { row } of targets) {
			term.mouse({ x: 5, y: row });
			term.mouse({ x: 5, y: row, action: "release" });
		}
		expect(hits).toEqual(targets.map(({ id }) => `row:${id}`));
	});

	it("expands and collapses the pinned jump list through SGR clicks", async () => {
		cfgTuiMouse.set(session.settings, true);
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await term.settle();

		for (let index = 0; index < 10; index++) startDetached(`ToggleAgent${index}`, index);
		for (const [id, detached] of [
			["InlineWorker", false],
			["EvalWorker", undefined],
		] as const) {
			eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
				id,
				agent: "task",
				agentSource: "bundled",
				description: "already shown with its tool call",
				status: "started",
				parentToolCallId: "tool-call",
				detached,
			});
		}

		// The collapsed jump list keeps the first eight agents visible.
		await term.waitFor(() => term.screen().some(row => row.includes("2 more — expand")));
		expect(term.screen().some(row => row.includes("ToggleAgent7"))).toBe(true);
		expect(term.screen().some(row => row.includes("ToggleAgent8"))).toBe(false);

		await clickRow("more — expand");
		await term.waitFor(() => term.screen().some(row => row.includes("show less")));
		expect(term.screen().some(row => row.includes("ToggleAgent9"))).toBe(true);
		expect(term.screen().some(row => /InlineWorker|EvalWorker/.test(row))).toBe(false);
		await clickRow("show less");
		await term.waitFor(() => term.screen().some(row => row.includes("2 more — expand")));
		expect(term.screen().some(row => row.includes("ToggleAgent8"))).toBe(false);
	});

	it("routes an agent id equal to the old expander sentinel without confusing it with the expander", async () => {
		cfgTuiMouse.set(session.settings, true);
		await mode.init({ suppressWelcomeIntro: true });
		const focus = vi.spyOn(mode, "focusAgentSession").mockResolvedValue();
		startDetached(PINNED_HUD_TOGGLE_ID, 0, "sentinel job");
		await clickRow("sentinel job");
		await term.waitFor(() => focus.mock.calls.length > 0);
		expect(focus.mock.calls).toEqual([[PINNED_HUD_TOGGLE_ID]]);
		expect(mode.hud.subagents.expanded()).toBe(false);
	});

	it("keeps background agent clicks inert while the inline model picker holds focus", async () => {
		cfgTuiMouse.set(session.settings, true);
		cfgDisplayInlineModelPicker.set(session.settings, true);
		cfgStartupQuiet.set(session.settings, true);
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		const focus = vi.spyOn(mode, "focusAgentSession").mockResolvedValue();
		registerPointerAgent("BackgroundAgent", "running");
		await showLiveTask("BackgroundAgent");
		for (let index = 0; index < 9; index++) startDetached(`DockWorker${index}`, index);
		mode.hud.widgets.set("picker-backing", Array<string>(10).fill("Backing rows"), "aboveEditor");
		await term.waitFor(rows => rows.some(row => row.includes("1 more — expand")));
		term.press("alt+p");
		await term.waitFor(() => mode.shell.focused()?.key() === "model-query");
		await term.settle();
		await clickRow("BackgroundAgent");
		await clickRow("DockWorker0");
		await clickRow("1 more — expand");
		await term.settle();
		expect(focus).not.toHaveBeenCalled();
		expect(mode.hud.subagents.expanded()).toBe(false);
		expect(mode.shell.focused()?.key()).toBe("model-query");

		term.press("esc");
		await term.waitFor(() => mode.shell.focused() === mode.composer.field);
		await clickRow("BackgroundAgent");
		await term.waitFor(() => focus.mock.calls.length > 0);
		expect(focus.mock.calls).toEqual([["BackgroundAgent"]]);
	});

	it.each([
		{ rows: 24, below: 1, lines: 1, paste: false },
		{ rows: 24, below: 10, lines: 18, paste: true },
		{ rows: 8, below: 1, lines: 1, paste: true },
		{ rows: 5, below: 1, lines: 1, paste: false },
	])("keeps the inline model search actionable in $rows rows with $below extension rows, $lines draft lines", async ({ rows, below, lines, paste }) => {
		cfgDisplayInlineModelPicker.set(session.settings, true);
		if (rows === 8) cfgTuiMouse.set(session.settings, true);
		cfgStartupQuiet.set(session.settings, true);
		const active = session.model!;
		const choices = ["choice-alpha", "choice-beta"].map(id => ({ ...active, id, name: id }));
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue(choices);
		vi.spyOn(modelRegistry, "refreshIfStale").mockResolvedValue(false);
		const apply = vi.spyOn(session, "setModelTemporary").mockResolvedValue(undefined);
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		term.resize(100, rows);
		for (let index = 0; index < 25; index++)
			mode.present(() => jsx("text", { text: `Settled chat ${index}` }));
		mode.hud.widgets.set("below", Array<string>(below).fill("EXTENSION BELOW INPUT"), "belowEditor");
		const draft = Array.from({ length: lines }, (_, index) => `Retained draft ${index}`).join("\n");
		mode.composer.setText(draft);
		await term.waitFor(screen => screen.some(line => line.includes("EXTENSION BELOW INPUT")));
		await term.waitFor(() => term.scrollback().some(line => line.includes("Settled chat 0")), 1_500);
		await term.settle();
		const before = term.screen();
		const scrollback = term.scrollback();
		const output = term.memory.output.length;
		term.press("alt+p");
		await term.waitFor(screen => screen.some(line => line.includes("Search model")), 1_500);
		if (paste) term.paste("choice-beta");
		else term.type("choice-beta");
		await term.waitFor(screen => screen.filter(line => line.includes("choice-beta")).length >= 2, 1_500);
		const open = term.screen();
		expect(open.filter(line => line.includes("EXTENSION BELOW INPUT"))).toHaveLength(below);
		expect(open.findIndex(line => line.includes("EXTENSION BELOW INPUT"))).toBe(
			before.findIndex(line => line.includes("EXTENSION BELOW INPUT")),
		);
		expect(term.scrollback()).toEqual(scrollback);
		expect(mode.composer.text()).toBe(draft);
		if (lines > 1) {
			term.press("esc");
			await term.waitFor(screen => screen.some(line => line.includes("Search model")), 1_000);
			term.press("esc");
		} else if (rows === 8) {
			const queryRow = term.engine.cursor.y;
			const itemRow = open.findIndex((line, index) => index !== queryRow && line.includes("choice-beta"));
			expect(itemRow).toBeGreaterThanOrEqual(0);
			term.feed(`\x1b[<0;5;${itemRow + 1}M`);
		} else term.press("enter");
		await term.waitFor(() => mode.shell.focused() === mode.composer.field, 1_500);
		await term.settle();
		expect(apply.mock.calls.map(([model]) => model.id)).toEqual(lines > 1 ? [] : ["choice-beta"]);
		expect(mode.composer.text()).toBe(draft);
		if (lines > 1) {
			expect(term.screen()).toEqual(before);
			expect(term.scrollback()).toEqual(scrollback);
		} else {
			expect(term.screen().some(line => line.includes("Retained draft 0"))).toBe(true);
		}
		expect(term.memory.output.slice(output).join("")).not.toMatch(/\x1b\[(?:2|3)J|\x1b\[\?1049h/);
	});

	it.each(["box", "pi", "claude"])("keeps %s composer chrome and the query caret when replacing completions", async shape => {
		cfgDisplayInlineModelPicker.set(session.settings, true);
		cfgComposerShape.set(session.settings, shape);
		cfgStartupQuiet.set(session.settings, true);
		cfgDisplayPopupFill.set(session.settings, false);
		const active = session.model!;
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([{ ...active, id: "picker-choice", name: "picker-choice" }]);
		vi.spyOn(modelRegistry, "refreshIfStale").mockResolvedValue(false);
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		for (let index = 0; index < 24; index++)
			mode.present(() => jsx("text", { text: `Settle picker backing ${index}` }));
		mode.composer.setAutocomplete(new PromptActionAutocompleteProvider(
			[{ name: "completion-only", description: "Only in autocomplete" }],
			tempDir.path(),
			[],
		));
		mode.hud.widgets.set("below", ["EXTENSION BELOW INPUT"], "belowEditor");
		term.type("/com");
		await term.waitFor(() => term.scrollback().some(line => line.includes("Settle picker backing 0")), 1_500);
		await term.waitFor(lines => lines.some(line => line.includes("completion-only")), 1_500);
		const before = term.screen();
		const draftRow = before.findIndex(line => line.includes("/com") && !line.includes("completion-only"));
		expect(draftRow).toBeGreaterThan(0);
		term.press("alt+p");
		await term.waitFor(lines => lines.some(line => line.includes("Search model")), 1_500);
		const open = term.screen();
		const searchRow = open.findIndex(line => line.includes("Search model"));
		expect(searchRow).toBeGreaterThan(0);
		expect(open[searchRow - 1]).toBe(before[draftRow - 1]);
		if (shape !== "box") expect(open[searchRow + 1]).toBe(before[draftRow + 1]);
		expect(open.findIndex(line => line.includes("EXTENSION BELOW INPUT")) - searchRow)
			.toBe(shape === "box" ? 1 : 3);
		expect(open.join("\n")).not.toContain("completion-only");
		const modelRow = open.findIndex(line => line.includes("picker-choice"));
		expect(modelRow).toBeGreaterThanOrEqual(0);
		const noFill = term.engine.cell(100, modelRow)?.bg;
		mode.composer.setCaret("terminal");
		term.type("picker");
		term.press("ctrl+a");
		await term.waitFor(lines => lines[searchRow]?.includes("picker") === true, 1_500);
		const queryCol = term.screen()[searchRow]!.indexOf("picker");
		expect(term.engine.cursor.y).toBe(searchRow);
		expect(term.engine.cursor.x).toBe(queryCol);
		expect(term.engine.cell(queryCol, searchRow)?.reverse).not.toBe(true);
		mode.composer.setCaret("drawn");
		await term.waitFor(() => term.engine.cell(queryCol, searchRow)?.reverse === true, 1_500);
		expect(mode.composer.text()).toBe("/com");
		term.press("esc");
		await term.waitFor(lines => lines[searchRow]?.includes("Search model") === true, 1_500);
		term.press("esc");
		await term.waitFor(() => mode.shell.focused() === mode.composer.field, 1_500);
		await term.waitFor(lines => lines.some(line => line.includes("/com")), 1_500);
		if (shape === "box") {
			cfgDisplayPopupFill.set(session.settings, true);
			term.press("alt+p");
			await term.waitFor(lines => lines.some(line => line.includes("Search model")), 1_500);
			const painted = term.screen().findIndex(line => line.includes("picker-choice"));
			expect(painted).toBeGreaterThanOrEqual(0);
			expect(term.engine.cell(100, painted)?.bg).not.toEqual(noFill);
		}
	});

	it("does not turn wheel reports into task clicks and relinquishes pointer capture when disabled", async () => {
		cfgTuiMouse.set(session.settings, true);
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		const focus = vi.spyOn(mode, "focusAgentSession").mockResolvedValue();
		await showLiveTask("WheelWorker");
		await term.settle();
		const row = term.screen().findIndex(line => line.includes("WheelWorker")) + 1;
		const before = term.text();
		expect(term.memory.output.join("")).toContain("\x1b[?1003h\x1b[?1006h");
		term.feed(`\x1b[<64;5;${row}M\x1b[<65;5;${row}M`);
		await term.settle();
		expect(focus).not.toHaveBeenCalled();
		expect(term.text()).toBe(before);
		expect(mode.composer.text()).toBe("");

		const start = term.memory.output.length;
		cfgTuiMouse.set(session.settings, false);
		await term.settle();
		expect(term.memory.output.slice(start).join("")).toContain("\x1b[?1003l\x1b[?1006l");
	});

	/**
	 * Install a runner whose one extension claims `schemes` (`demo:` by default) and records each
	 * `link_activate` URL.
	 */
	function installDemoLinkExtension(schemes: string[] = ["demo"]): {
		activated: string[];
		firstActivation: Promise<void>;
		extension: Extension;
		runner: ExtensionRunner;
	} {
		const activated: string[] = [];
		const first = Promise.withResolvers<void>();
		const handlers: Extension["handlers"] = new Map();
		handlers.set("link_activate", [
			async (...args: unknown[]) => {
				const [event] = args;
				if (event && typeof event === "object" && "url" in event && typeof event.url === "string") {
					activated.push(event.url);
				}
				first.resolve();
			},
		]);
		const extension: Extension = {
			path: "/test/links.ts",
			resolvedPath: "/test/links.ts",
			handlers,
			tools: new Map(),
			assistantThinkingRenderers: [],
			assistantTextRenderers: [],
			transcriptPresenters: [],
			linkSchemes: schemes,
			fileWriteFallbackHandlers: [],
			fileDeleteFallbackHandlers: [],
			messageRenderers: new Map(),
			composerShapes: new Map(),
			commands: new Map(),
			flags: new Map(),
			shortcuts: new Map(),
		};
		const runner = new ExtensionRunner(
			[extension],
			new ExtensionRuntime(),
			tempDir.path(),
			session.sessionManager,
			modelRegistry,
			undefined,
			mode.settings,
		);
		Object.defineProperty(session, "extensionRunner", { configurable: true, get: () => runner });
		return { activated, firstActivation: first.promise, extension, runner };
	}

	function appendReply(text: string, timestamp = 1): void {
		session.sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			stopReason: "stop",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp,
		});
	}

	/** A one-line panel that records the text (or id) of every key it takes. */
	function keyCatcher(text: string, keys: string[]) {
		return jsx("col", {
			children: [jsx("text", { text })],
			onKey: (key: KeyEvent) => {
				keys.push(key.text ?? key.id);
				return true;
			},
		});
	}

	/** Whether a hint tag (drawn in reverse video) covers the first cell of `label` on screen. */
	function tagDrawnOver(label: string): boolean {
		const rows = term.screen();
		const row = rows.findIndex(line => line.includes(label));
		return row >= 0 && term.engine.cell(rows[row]!.indexOf(label), row)?.reverse === true;
	}

	/** Draw one assistant reply with `text` and wait until `visible` shows on screen. */
	async function showReply(text: string, visible: string): Promise<void> {
		appendReply(text);
		await mode.renderInitialMessages();
		await term.waitFor(() => term.screen().some(row => row.includes(visible)));
	}

	it("leaves a link change before the startup replay to that replay, drawing the transcript once", async () => {
		cfgExtensionAssistantTextRenderers.set(mode.settings, true);
		const { extension } = installDemoLinkExtension([]);
		appendReply("Open [the details](demo:open/7) now.");
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await term.settle();
		// A startup notice (MCP, LSP) lands in the chat before the replay; then a scheme is claimed.
		mode.showWarning("early notice");
		extension.linkSchemes.push("demo");
		mode.syncExtensionLinks();
		// Any rebuild the change queued runs as a microtask, before this continuation.
		await Promise.resolve();
		await mode.renderInitialMessages({ preserveExistingChat: true });
		const chat = transcriptText(mode.shell);
		expect(chat.split("Open the details now.").length - 1).toBe(1);
		expect(chat.split("early notice").length - 1).toBe(1);
	});

	it("hands a click on an extension-owned link to its extension with tui.mouse on, other links unchanged", async () => {
		cfgExtensionAssistantTextRenderers.set(mode.settings, true);
		cfgTuiMouse.set(mode.settings, true);
		const { activated, firstActivation } = installDemoLinkExtension();
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await term.settle();

		const from = term.memory.output.length;
		const written = () => term.memory.output.slice(from);
		await showReply("Open [the details](demo:open/7) or read [the docs](https://example.com/docs).", "the details");
		// The terminal never receives the extension URL, so it has no hyperlink of its own to open.
		expect(written().join("")).not.toContain("demo:open/7");
		expect(written().join("")).toContain("https://example.com/docs");
		const viewport = term.screen();
		const screenRow = viewport.findIndex(row => row.includes("the details"));
		// The extension link draws without its URL; the web link keeps the suffix.
		expect(viewport[screenRow]).not.toContain("demo:open/7");
		expect(viewport[screenRow]).toContain("the docs (https://example.com/docs)");

		const click = (label: string) =>
			term.feed(`\x1b[<0;${viewport[screenRow]!.indexOf(label) + 2};${screenRow + 1}M`);
		// A click on the web link raises nothing; the extension link's click reaches its extension.
		click("the docs");
		click("the details");
		await firstActivation;
		expect(activated).toEqual(["demo:open/7"]);
	});

	it("picks an extension link by its hint tag with tui.mouse off; Esc cancels without picking", async () => {
		cfgExtensionAssistantTextRenderers.set(mode.settings, true);
		const { activated, firstActivation } = installDemoLinkExtension();
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await term.settle();
		// A user rebinding of the hint key is honored.
		mode.keybindings.setUserBindings({ "app.links.hint": "alt+k" });
		expect(cfgTuiMouse.get(mode.settings)).toBe(false);
		expect(session.extensionRunner?.getUIContext()?.getLinkClicksAvailable()).toBe(true);

		await showReply("Open [the details](demo:open/7) or read [the docs](https://example.com/docs).", "the details");
		// The hint key opens the link browser, every extension link tagged: the tag is the letter it covers, `t`.
		const tagged = () => tagDrawnOver("the details");
		const browsing = () => term.screen().some(row => row.includes("Extension links"));
		const hintKey = "\x1bk";

		// Esc leaves without any pick, and the next letter types into the editor again.
		term.feed(hintKey);
		await term.waitFor(() => browsing() && tagged());
		term.feed("\x1b");
		await term.waitFor(() => !browsing());
		term.feed("a");
		await term.waitFor(() => mode.composer.text() === "a");
		expect(activated).toEqual([]);

		// The tag drawn over the label picks it, closing the browser.
		term.feed(hintKey);
		await term.waitFor(() => browsing() && tagged());
		term.feed("t");
		await firstActivation;
		expect(activated).toEqual(["demo:open/7"]);
		await term.waitFor(() => !browsing());
		expect(mode.composer.text()).toBe("a");
		expect(mode.shell.focused()).toBe(mode.composer.field);

		// An overlay opening over the browser (e.g. an extension's custom UI) gets the keys; no link is picked.
		term.feed(hintKey);
		await term.waitFor(() => browsing() && tagged());
		const overlayInput: string[] = [];
		const overlay = mode.shell.overlays.show(() => keyCatcher("overlay", overlayInput));
		term.feed("a");
		await term.waitFor(() => overlayInput.length > 0);
		expect(overlayInput).toEqual(["a"]);
		expect(activated).toEqual(["demo:open/7"]);
		overlay.close();
		term.feed("\x1b");
		await term.waitFor(() => !browsing());

		// The hint key does nothing while a dialog in the editor area (ask, selectors) has focus: it takes the key.
		const dialogInput: string[] = [];
		const dialog = mode.showEditorAreaDialog(() => keyCatcher("dialog", dialogInput));
		term.feed(hintKey);
		await term.waitFor(() => dialogInput.length > 0);
		expect(browsing()).toBe(false);
		dialog.close();
		expect(activated).toEqual(["demo:open/7"]);
	});

	it("reports links as unavailable with the hint key unbound until tui.mouse turns on", async () => {
		cfgExtensionAssistantTextRenderers.set(mode.settings, true);
		installDemoLinkExtension();
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await term.settle();
		const ui = session.extensionRunner?.getUIContext();
		expect(ui?.getLinkClicksAvailable()).toBe(true);
		mode.keybindings.setUserBindings({ "app.links.hint": [] });
		expect(ui?.getLinkClicksAvailable()).toBe(false);
		cfgTuiMouse.set(mode.settings, true);
		// The mode picks the change up from its settings listener, after `set` returns.
		await term.waitFor(() => ui?.getLinkClicksAvailable() === true);
		expect(ui?.getLinkClicksAvailable()).toBe(true);
	});

	it("redraws a focused subagent's reply when its extension handles a click on its link", async () => {
		cfgExtensionAssistantTextRenderers.set(mode.settings, true);
		cfgTuiMouse.set(mode.settings, true);
		const extension = (handlers: Extension["handlers"], renderers: Extension["assistantTextRenderers"]) => ({
			path: "/test/links.ts",
			resolvedPath: "/test/links.ts",
			handlers,
			tools: new Map(),
			assistantThinkingRenderers: [],
			assistantTextRenderers: renderers,
			transcriptPresenters: [],
			linkSchemes: ["demo"],
			fileWriteFallbackHandlers: [],
			fileDeleteFallbackHandlers: [],
			messageRenderers: new Map(),
			composerShapes: new Map(),
			commands: new Map(),
			flags: new Map(),
			shortcuts: new Map(),
		});
		const runner = (ext: Extension) =>
			new ExtensionRunner(
				[ext],
				new ExtensionRuntime(),
				tempDir.path(),
				session.sessionManager,
				modelRegistry,
				undefined,
				mode.settings,
			);
		// The main session's copy of the extension: interactive UI, never sees the click.
		const mainRunner = runner(extension(new Map(), []));
		// The subagent's own copy: a headless runner, as the task executor builds it.
		let opened = false;
		const handled = Promise.withResolvers<void>();
		const childHandlers: Extension["handlers"] = new Map();
		childHandlers.set("link_activate", [
			async (...args: unknown[]) => {
				opened = true;
				const ctx = args[1] as { ui: { rerenderMessage(timestamp: number): void } };
				ctx.ui.rerenderMessage(1);
				handled.resolve();
			},
		]);
		const childRunner = runner(
			extension(childHandlers, [
				({ text }) => (opened ? text.replace("[the details](demo:toggle)", "OPENED") : undefined),
			]),
		);
		Object.defineProperty(session, "extensionRunner", { configurable: true, get: () => mainRunner });
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await term.settle();
		// Focus the subagent: its transcript, renderers and link schemes come from its runner.
		const focused = new Proxy(session, {
			get: (target, property) => {
				if (property === "extensionRunner") return childRunner;
				const value = Reflect.get(target, property, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		Object.defineProperty(mode, "viewSession", { configurable: true, get: () => focused });
		session.sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "Open [the details](demo:toggle) now." }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			stopReason: "stop",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: 1,
		});
		await mode.renderInitialMessages();
		await term.waitFor(() => term.screen().some(row => row.includes("the details")));
		// The subagent's runner has no UI of its own, yet its links are picked here: it says so too.
		expect(mainRunner.getUIContext()?.getLinkClicksAvailable()).toBe(true);
		expect(childRunner.hasUI()).toBe(false);
		expect(childRunner.getUIContext()?.getLinkClicksAvailable()).toBe(true);
		const viewport = term.screen();
		const screenRow = viewport.findIndex(row => row.includes("the details"));
		term.feed(`\x1b[<0;${viewport[screenRow]!.indexOf("the details") + 2};${screenRow + 1}M`);
		await handled.promise;
		await term.waitFor(() => term.screen().some(row => row.includes("OPENED")));
		expect(term.screen().some(row => row.includes("Open OPENED now."))).toBe(true);

		// Disabling the extension live suspends only the main copy; the subagent's copy stops drawing too.
		mainRunner.setSuspendedExtensions(() => true);
		await Promise.resolve();
		const chat = transcriptText(mode.shell);
		expect(chat).toContain("Open the details (demo:toggle) now.");
		expect(await childRunner.emitLinkActivate("demo:toggle")).toBe(false);
	});

	it("re-runs assistant text renderers when Tern's native view takes the screen and hands it back", async () => {
		cfgExtensionAssistantTextRenderers.set(mode.settings, true);
		const { extension, runner } = installDemoLinkExtension();
		// Draws the link only while it can be picked here, its target inline otherwise.
		extension.assistantTextRenderers.push(({ text }) =>
			runner.getUIContext()?.getLinkClicksAvailable()
				? undefined
				: text.replace("[the details](demo:open/7)", "INLINE"),
		);
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await term.settle();
		await showReply("Open [the details](demo:open/7) now.", "the details");
		const chat = () => transcriptText(mode.shell);
		expect(chat()).toContain("Open the details now.");
		try {
			native.set(true);
			// The redraw's rebuild runs as a microtask, before this continuation.
			await Promise.resolve();
			expect(chat()).toContain("Open INLINE now.");
		} finally {
			native.set(false);
		}
		await Promise.resolve();
		expect(chat()).toContain("Open the details now.");
	});

	it("drops a suspended extension's link scheme and renderers from the transcript, and restores them on resume", async () => {
		cfgExtensionAssistantTextRenderers.set(mode.settings, true);
		const { extension, runner } = installDemoLinkExtension();
		extension.assistantTextRenderers.push(({ text }) => text.replace("now", "NOW"));
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await term.settle();
		await showReply("Open [the details](demo:open/7) now.", "the details");
		const chat = () => transcriptText(mode.shell);
		expect(chat()).toContain("Open the details NOW.");

		// A live `disabledExtensions` edit suspends it: its scheme is no longer claimed, its renderer gone.
		runner.setSuspendedExtensions(() => true);
		expect(runner.getLinkSchemes()).toEqual([]);
		await Promise.resolve();
		expect(chat()).toContain("Open the details (demo:open/7) now.");

		runner.setSuspendedExtensions(() => false);
		await Promise.resolve();
		expect(chat()).toContain("Open the details NOW.");
	});

	it("browses to a link scrolled off the screen, picks it by tag, and redraws its reply", async () => {
		cfgExtensionAssistantTextRenderers.set(mode.settings, true);
		const { activated, extension } = installDemoLinkExtension();
		// Opening the early link expands its reply; the handler asks omp to redraw it.
		let expanded = false;
		extension.assistantTextRenderers.push(({ text, message }) =>
			expanded && message.timestamp === 1
				? text.replace("here.", "here.\n\nEXPANDED one.\n\nEXPANDED two.")
				: undefined,
		);
		const handled = Promise.withResolvers<void>();
		extension.handlers.get("link_activate")!.push(async (...args: unknown[]) => {
			expanded = true;
			// The runner hands every link_activate handler its ExtensionContext as the second argument.
			const ctx = args[1] as { ui: { rerenderMessage(timestamp: number): void } };
			ctx.ui.rerenderMessage(1);
			handled.resolve();
		});
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await term.settle();
		expect(cfgTuiMouse.get(mode.settings)).toBe(false);

		appendReply("Early [the early link](demo:early) here.", 1);
		for (let index = 0; index < 40; index++) appendReply(`Filler paragraph ${index}.`, 10 + index);
		appendReply("Late [the late link](demo:late) here.", 2);
		await mode.renderInitialMessages();
		await term.waitFor(() => term.screen().some(row => row.includes("the late link")));
		// The early link has scrolled into terminal scrollback, where no tag can reach it.
		expect(term.screen().some(row => row.includes("the early link"))).toBe(false);

		const resets = vi.spyOn(mode.shell.host!, "replayHistory");
		const hintKey = "\x1bo";
		const screen = () => term.screen();
		// The hint key opens the browser, at the bottom, every link tagged.
		term.feed(hintKey);
		await term.waitFor(() => screen().some(row => row.includes("Extension links")));
		expect(screen().some(row => row.includes("Extension links"))).toBe(true);
		expect(tagDrawnOver("the late link")).toBe(true);
		expect(screen().some(row => row.includes("Early"))).toBe(false);

		// Scrolled to the top, the early link is tagged; typing its tag raises link_activate for it.
		term.feed("\x1b[H");
		await term.waitFor(() => tagDrawnOver("the early link"));
		expect(tagDrawnOver("the early link")).toBe(true);
		term.feed("t");
		await handled.promise;
		expect(activated).toEqual(["demo:early"]);

		// The pick closes the browser; the reply redrawn by the handler (in scrollback) replays history once.
		await term.waitFor(() => !screen().some(row => row.includes("Extension links")));
		expect(transcriptText(mode.shell)).toContain("EXPANDED two.");
		await term.settle();
		expect(resets).toHaveBeenCalledTimes(1);
		expect(mode.shell.focused()).toBe(mode.composer.field);
	});

	it("opens the link browser from the hint key when no extension link is on screen", async () => {
		const statuses: string[] = [];
		const showStatus = mode.showStatus.bind(mode);
		vi.spyOn(mode, "showStatus").mockImplementation((message, options) => {
			statuses.push(message);
			showStatus(message, options);
		});
		cfgExtensionAssistantTextRenderers.set(mode.settings, true);
		installDemoLinkExtension();
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await term.settle();
		const screen = () => term.screen();

		// Nothing in the transcript draws a link: the status says so and nothing opens.
		await showReply("Nothing to pick in this reply.", "Nothing to pick");
		term.feed("\x1bo");
		await term.waitFor(() => statuses.includes("No extension links in the transcript"));
		expect(statuses).toContain("No extension links in the transcript");
		expect(mode.shell.overlays.open()).toBe(false);

		appendReply("Early [the early link](demo:early) here.", 1);
		for (let index = 0; index < 40; index++) appendReply(`Filler paragraph ${index}.`, 10 + index);
		await mode.renderInitialMessages();
		await term.waitFor(() => screen().some(row => row.includes("Filler paragraph 39.")));
		expect(screen().some(row => row.includes("the early link"))).toBe(false);
		term.feed("\x1bo");
		await term.waitFor(() => screen().some(row => row.includes("Extension links")));
		expect(screen().some(row => row.includes("Extension links"))).toBe(true);
	});

	it("finds a link an assistant text renderer draws into a reply, once the reply is redrawn with it", async () => {
		const statuses: string[] = [];
		const showStatus = mode.showStatus.bind(mode);
		vi.spyOn(mode, "showStatus").mockImplementation((message, options) => {
			statuses.push(message);
			showStatus(message, options);
		});
		cfgExtensionAssistantTextRenderers.set(mode.settings, true);
		const { extension } = installDemoLinkExtension();
		let linked = false;
		extension.assistantTextRenderers.push(({ text, message }) =>
			linked && message.timestamp === 1
				? text.replace("Early reply", "Early [the early link](demo:early)")
				: undefined,
		);
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await term.settle();
		const screen = () => term.screen();
		appendReply("Early reply here.", 1);
		for (let index = 0; index < 20; index++) appendReply(`Filler paragraph ${index}.`, 10 + index);
		await mode.renderInitialMessages();
		await term.waitFor(() => screen().some(row => row.includes("Filler paragraph 19.")));

		// No reply draws a link yet: the hint key says so and opens nothing.
		term.feed("\x1bo");
		await term.waitFor(() => statuses.includes("No extension links in the transcript"));
		expect(mode.shell.overlays.open()).toBe(false);

		// The extension redraws the early reply, now with a link (in scrollback): the key finds it.
		linked = true;
		session.extensionRunner!.getUIContext().rerenderMessage(1);
		term.feed("\x1bo");
		await term.waitFor(() => screen().some(row => row.includes("Extension links")));
		expect(statuses.filter(status => status === "No extension links in the transcript")).toHaveLength(1);
	});

	it("closes the link browser when extension renderers are turned off or the extension is suspended", async () => {
		cfgExtensionAssistantTextRenderers.set(mode.settings, true);
		const { runner } = installDemoLinkExtension();
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await term.settle();
		const screen = () => term.screen();
		await showReply("See [the late link](demo:late) here.", "the late link");
		const openBrowser = async () => {
			term.feed("\x1bo");
			await term.waitFor(() => tagDrawnOver("the late link"));
			term.feed("\x1bo");
			await term.waitFor(() => screen().some(row => row.includes("Extension links")));
			expect(mode.shell.overlays.open()).toBe(true);
		};
		const expectClosed = async () => {
			await term.waitFor(() => !screen().some(row => row.includes("Extension links")));
			expect(screen().some(row => row.includes("Extension links"))).toBe(false);
			expect(mode.shell.overlays.open()).toBe(false);
			expect(mode.shell.focused()).toBe(mode.composer.field);
		};

		// Suspended live, its renderers and scheme are gone: the browser's copy would draw with them.
		await openBrowser();
		runner.setSuspendedExtensions(() => true);
		await expectClosed();
		runner.setSuspendedExtensions(() => false);
		// Resumed, the reply is rebuilt with its link drawn as a label again.
		await term.waitFor(() => screen().some(row => row.includes("See the late link here.")));

		await openBrowser();
		cfgExtensionAssistantTextRenderers.set(mode.settings, false);
		await expectClosed();
	});

	it("leaves the keys with an overlay drawn over the link browser when the browser closes under it", async () => {
		cfgExtensionAssistantTextRenderers.set(mode.settings, true);
		const { runner } = installDemoLinkExtension();
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await term.settle();
		const screen = () => term.screen();
		await showReply("See [the late link](demo:late) here.", "the late link");
		term.feed("\x1bo");
		await term.waitFor(() => tagDrawnOver("the late link"));
		term.feed("\x1bo");
		await term.waitFor(() => screen().some(row => row.includes("Extension links")));
		// A link handler's `ctx.ui.custom(…, { overlay: true })` draws over the browser and takes the keys.
		const keys: string[] = [];
		const handle = mode.shell.overlays.show(() => keyCatcher("Handler panel", keys));
		const panel = handle.node;
		expect(mode.shell.focused()).toBe(panel);

		runner.setSuspendedExtensions(() => true);
		await term.waitFor(() => !screen().some(row => row.includes("Extension links")));
		expect(mode.shell.focused()).toBe(panel);
		term.feed("x");
		await term.settle();
		expect(keys).toEqual(["x"]);
		handle.close();
		expect(mode.shell.focused()).toBe(mode.composer.field);
	});

	it("closes the link browser when a picked link's handler opens a dialog, so the dialog gets the keys", async () => {
		cfgExtensionAssistantTextRenderers.set(mode.settings, true);
		const { extension } = installDemoLinkExtension();
		const answered = Promise.withResolvers<boolean>();
		extension.handlers.get("link_activate")!.push(async (...args: unknown[]) => {
			const ctx = args[1] as { ui: { confirm(title: string, message: string): Promise<boolean> } };
			answered.resolve(await ctx.ui.confirm("Open the link?", "It goes somewhere."));
		});
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		await term.settle();
		const screen = () => term.screen();
		await showReply("See [the late link](demo:late) here.", "the late link");

		term.feed("\x1bo");
		await term.waitFor(() => tagDrawnOver("the late link"));
		term.feed("\x1bo");
		await term.waitFor(() => screen().some(row => row.includes("Extension links")));
		term.feed("t");
		await term.waitFor(() => screen().some(row => row.includes("Open the link?")));
		expect(screen().some(row => row.includes("Extension links"))).toBe(false);
		expect(mode.shell.overlays.open()).toBe(false);
		// The keys reach the dialog: Enter takes its first choice.
		term.feed("\r");
		expect(await answered.promise).toBe(true);
	});

	it("keeps a fullscreen overlay's owned keys while an approval replaces the editor underneath it", async () => {
		await term.start();
		const overlayKeys: string[] = [];
		const approvalKeys: string[] = [];
		const overlay = mode.shell.overlays.show(
			() => jsx("overlay", { size: "full", children: keyCatcher("FOCUSED_SETTINGS", overlayKeys) }),
			{ focus: root => root.children()[0]! },
		);
		await term.waitFor(rows => rows.some(row => row.includes("FOCUSED_SETTINGS")));
		const approval = mode.showEditorAreaDialog(() => keyCatcher("PENDING_APPROVAL", approvalKeys));
		mode.shell.focus(approval.node); // Explicit requests from a hidden surface cannot steal the keys either.
		term.press("x");
		expect(overlayKeys).toEqual(["x"]);
		expect(approvalKeys).toEqual([]);
		expect(mode.shell.focused()).toBe(overlay.node.children()[0]!);

		overlay.close();
		await term.waitFor(rows => rows.some(row => row.includes("PENDING_APPROVAL")));
		term.press("down");
		term.press("enter");
		await term.waitFor(() => approvalKeys.length === 2);
		expect(approvalKeys).toEqual(["down", "enter"]);
		expect(mode.shell.focused()).toBe(approval.node);
		expect(mode.composer.text()).toBe("");
		approval.close();
		term.press("a");
		expect(mode.composer.text()).toBe("a");
	});

	it("raises a menu with its keyboard ownership and restores the covered menu's last focused child", async () => {
		await term.start();
		const aKeys: string[] = [];
		const bKeys: string[] = [];
		const a = mode.shell.overlays.show(
			() => jsx("overlay", { size: "full", children: keyCatcher("MENU_A", aKeys) }),
			{ focus: root => root.children()[0]! },
		);
		const b = mode.shell.overlays.show(
			() =>
				jsx("overlay", {
					size: "full",
					children: [keyCatcher("MENU_B_FIRST", []), keyCatcher("MENU_B_SECOND", bKeys)],
				}),
			{ focus: root => root.children()[0]! },
		);
		mode.shell.focus(b.node.children()[1]!);
		const toast = mode.shell.overlays.show(() => jsx("text", { text: "PASSIVE_TOAST" }), { focus: false });
		await term.waitFor(rows => rows.some(row => row.includes("MENU_B_SECOND")));
		mode.shell.overlays.raise(a);
		mode.shell.overlays.raise(toast);
		await term.waitFor(rows => rows.some(row => row.includes("MENU_A")));
		term.press("x");
		expect(aKeys).toEqual(["x"]);
		expect(bKeys).toEqual([]);

		a.close();
		await term.waitFor(rows => rows.some(row => row.includes("MENU_B_SECOND")));
		toast.close();
		term.press("y");
		expect(bKeys).toEqual(["y"]);
		b.close();
		term.press("z");
		expect(mode.composer.text()).toBe("z");
	});
});
