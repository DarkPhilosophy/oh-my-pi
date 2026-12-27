import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "@oh-my-pi/pi-coding-agent/task";
import type { TodoPhase, TodoStatus } from "@oh-my-pi/pi-coding-agent/tools/details/todo";
import { cfgTasksTodoClearDelay } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { getLatestTodoPhasesFromEntries, TodoTool } from "@oh-my-pi/pi-coding-agent/tools/todo";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { ThemeSymbols } from "@oh-my-pi/pi-tui/theme/symbols";
import { StatusHud, TodoHud } from "../src/ui/dock";
import { getCurrentThemeName, setTheme } from "../src/ui/theme/service";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { createModeTerminal, renderRows } from "./helpers/mode-terminal";
import { useModeHarness } from "./helpers/tcodingagen19";

import { jsx } from "@oh-my-pi/pi-tui";

/** One phase whose tasks map content → status. */
function todos(name: string, tasks: Record<string, TodoStatus>): TodoPhase[] {
	return [{ name, tasks: Object.entries(tasks).map(([content, status]) => ({ content, status })) }];
}

function todoRows(mode: InteractiveMode, columns = 120): string[] {
	return renderRows(() => TodoHud({ model: mode.hud.todo }), columns);
}

/** The status row's last line, plain. */
function statusLine(mode: InteractiveMode, columns = 100): string {
	return Bun.stripANSI(renderRows(() => StatusHud({ model: mode.hud.status }), columns).at(-1) ?? "");
}

describe("InteractiveMode todo HUD", () => {
	// Run the shell on a resizable terminal to exercise the dock at different heights.
	const harness = useModeHarness({ eventBus: true, terminal: { columns: 120, rows: 24 } });
	let session: AgentSession;
	let mode: InteractiveMode;
	const cleanupReopened: Array<() => Promise<void>> = [];

	beforeEach(() => {
		({ mode, session } = harness);
	});

	afterEach(async () => {
		vi.useRealTimers();
		for (const cleanup of cleanupReopened.splice(0)) await cleanup();
	});

	const render = () => todoRows(mode).join("\n");
	const setDelay = (delay: number) => cfgTasksTodoClearDelay.override(session.settings, delay);
	const newSession = (sessionManager: SessionManager) =>
		new AgentSession({
			agent: new Agent({ initialState: { model: harness.model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager,
			settings: Settings.isolated(),
			modelRegistry: harness.modelRegistry,
		});

	/** A canonical `user_todo_edit`, applied to the session and the HUD. */
	function commit(phases: TodoPhase[]): string {
		const id = session.sessionManager.appendCustomEntry("user_todo_edit", { phases });
		session.setTodoPhases(phases);
		mode.setTodos(phases);
		return id;
	}

	async function settle(): Promise<void> {
		await session.settleInFlightMessagePersistence();
		await session.sessionManager.flush();
	}

	const customEntries = (customType?: string) =>
		session.sessionManager
			.getBranch()
			.filter(entry => entry.type === "custom" && (customType === undefined || entry.customType === customType))
			.map(entry => entry.id);

	/** Rebuilds session and mode from the persisted session file. */
	async function reopen(): Promise<void> {
		await session.sessionManager.flush();
		session = newSession(await SessionManager.open(session.sessionManager.getSessionFile()!));
		const terminal = createModeTerminal({ settings: session.settings });
		mode = new InteractiveMode(session, "test", undefined, undefined, undefined, undefined, terminal.frame);
		const reopened = mode;
		cleanupReopened.push(async () => {
			reopened.stop();
			await reopened.shell.stop();
			terminal.dispose();
			await reopened.session.dispose();
		});
		await mode.reloadTodos();
	}

	it.each([
		[0, false],
		[-1, true],
	])(
		"with clear delay %d, a settled plan remains discoverable (%p) and history stays untouched",
		async (delay, visible) => {
			vi.useFakeTimers();
			setDelay(delay);
			const phases = todos("Implementation", { "done task": "completed", "abandoned task": "abandoned" });
			commit(phases);
			vi.advanceTimersByTime(0);
			await settle();
			expect(render().includes("Implementation")).toBe(visible);
			if (visible) {
				expect(render()).not.toContain("done task");
				await mode.handleTodoCommand("expand");
				expect(render()).toContain("done task");
				expect(render()).toContain("abandoned task");
			}
			expect(session.getTodoPhases()).toEqual(phases);
		},
	);

	// Auto-clear on an unsettled list deleted a mid-plan's finished tasks from the HUD:
	// the counter reset and the stage renumbered. It may only fire on a settled list.
	it.each([1, 0])("keeps an unfinished plan's progress with clear delay %d", delay => {
		vi.useFakeTimers();
		setDelay(delay);
		mode.setTodos(
			todos("Implementation", { done: "completed", abandoned: "abandoned", "current task": "in_progress" }),
		);
		vi.advanceTimersByTime(60_000);
		// Abandoned counts: the walking viewport hides closed tasks, so the counter is their only trace.
		expect(render()).toContain("2/3");
		expect(render()).toContain("current task");
	});

	it("does not revive completed phases when agent append changes a dismissed plan snapshot", async () => {
		vi.useFakeTimers();
		setDelay(0);
		const finished: TodoPhase[] = [
			{ name: "Finished request", tasks: [{ content: "Old task", status: "completed" }] },
		];
		commit(finished);
		vi.advanceTimersByTime(0);
		await settle();
		expect(render()).toBe("");
		const tool = new TodoTool({
			cwd: harness.dir,
			hasUI: false,
			settings: session.settings,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getTodoPhases: () => session.getTodoPhases(),
			setTodoPhases: phases => session.setTodoPhases(phases),
		});
		const result = await tool.execute("next-request", { op: "append", phase: "New request", items: ["New task"] });
		session.sessionManager.appendMessage({
			role: "toolResult",
			toolName: "todo",
			toolCallId: "next-request",
			content: result.content,
			details: result.details,
			isError: false,
			timestamp: Date.now(),
		});
		await session.sessionManager.flush();
		await mode.reloadTodos(session);
		expect(render()).toContain("New task");
		expect(render()).not.toContain("Finished request");
		expect(session.getTodoPhases().map(phase => phase.name)).toEqual(["New request"]);
		expect(getLatestTodoPhasesFromEntries(session.sessionManager.getBranch())).toEqual(session.getTodoPhases());
		expect(finished).toEqual([{ name: "Finished request", tasks: [{ content: "Old task", status: "completed" }] }]);
	});

	it("reloads the visible HUD from the explicitly attached session", async () => {
		setDelay(-1);
		const focused = newSession(SessionManager.inMemory(harness.dir));
		commit(todos("Main plan", { "stale main task": "in_progress" }));
		focused.setTodoPhases(todos("Worker plan", { finished: "completed", "current worker task": "in_progress" }));

		await mode.reloadTodos(focused);
		await focused.dispose();
		expect(render()).toContain("Worker plan");
		expect(render()).toContain("1/2");
		expect(render()).toContain("current worker task");
		expect(render()).not.toContain("stale main task");
	});

	it("keeps a matching todo open and the plan visible when its subagent completes", async () => {
		setDelay(0);
		const phases = todos("Implementation", { "Fix review comments": "pending" });
		const planEntryId = commit(phases);
		await mode.init({ suppressWelcomeIntro: true });
		vi.useFakeTimers();
		try {
			harness.eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
				id: "ReviewFixer",
				index: 0,
				agent: "task",
				description: "Fix review comments",
				status: "completed",
				detached: true,
			});
			vi.advanceTimersByTime(100);
		} finally {
			vi.useRealTimers();
		}
		await settle();
		// A finished subagent is not a `todo done`: nothing to dismiss, nothing persisted.
		expect(session.getTodoPhases()).toEqual(phases);
		expect(customEntries()).toEqual([planEntryId]);
		expect(render()).toContain("Fix review comments");
	});

	it("keeps focused worker todos open without overwriting the main session", async () => {
		const mainPhases: TodoPhase[] = [
			{ name: "Main plan", tasks: [{ content: "orchestrate the main work", status: "in_progress" }] },
		];
		session.setTodoPhases(mainPhases);
		mode.setTodos(session.getTodoPhases());
		await mode.init({ suppressWelcomeIntro: true });

		using focusedDir = TempDir.createSync("pi-focused-reconcile-");
		const focusedSession = newSession(SessionManager.create(focusedDir.path(), focusedDir.path()));
		focusedSession.setTodoPhases([
			{
				name: "Worker plan",
				tasks: [
					{ content: "apply nested review fixes", status: "pending" },
					{ content: "verify worker changes", status: "in_progress" },
				],
			},
		]);
		const registry = AgentRegistry.global();
		// Registration schedules a coalesced observer UI flush; own that timer so the
		// lifecycle event below gets its own flush window.
		vi.useFakeTimers();
		const agentId = "FocusedTodoParent";
		const ref = registry.register({
			id: agentId,
			displayName: agentId,
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: focusedSession,
			status: "running",
		});
		try {
			await mode.focusAgentSession(agentId);
			expect(render()).toContain("apply nested review fixes");
			vi.advanceTimersByTime(100);

			harness.eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
				id: `${agentId}/NestedFixer`,
				index: 0,
				agent: "task",
				description: "apply nested review fixes",
				status: "completed",
				detached: true,
			});
			vi.advanceTimersByTime(100);

			expect(focusedSession.getTodoPhases()[0]?.tasks[0]?.status).toBe("pending");
			expect(session.getTodoPhases()).toEqual(mainPhases);
			expect(render()).toContain("0/2");

			await mode.unfocusSession();
			expect(render()).toContain("orchestrate the main work");
			expect(render()).not.toContain("apply nested review fixes");
		} finally {
			vi.useRealTimers();
			if (mode.focusedAgentId) await mode.unfocusSession();
			registry.unregister(agentId, ref);
			await focusedSession.dispose();
		}
	});

	it("keeps the owning snapshot unchanged when a subagent completes after the view moved on", async () => {
		// The HUD belongs to the worker while viewSession is still the main session.
		// A lifecycle event must not complete either session's canonical tasks.
		const mainPhases: TodoPhase[] = [
			{ name: "Main plan", tasks: [{ content: "orchestrate the main work", status: "in_progress" }] },
		];
		session.setTodoPhases(mainPhases);
		mode.setTodos(session.getTodoPhases());
		await mode.init({ suppressWelcomeIntro: true });

		using workerDir = TempDir.createSync("pi-owner-reconcile-");
		const workerSession = newSession(SessionManager.create(workerDir.path(), workerDir.path()));
		workerSession.setTodoPhases([
			{ name: "Worker plan", tasks: [{ content: "run the delegated fix", status: "in_progress" }] },
		]);
		try {
			// Owner := worker, viewSession still := main.
			await mode.reloadTodos(workerSession);
			expect(render()).toContain("run the delegated fix");

			vi.useFakeTimers();
			harness.eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
				id: "DelegatedFixer",
				index: 0,
				agent: "task",
				description: "run the delegated fix",
				status: "completed",
				detached: true,
			});
			vi.advanceTimersByTime(100);

			expect(workerSession.getTodoPhases()[0]?.tasks[0]?.status).toBe("in_progress");
			expect(session.getTodoPhases()).toEqual(mainPhases);
			expect(render()).toContain("0/1");
		} finally {
			vi.useRealTimers();
			await workerSession.dispose();
		}
	});

	it("does not persist a stale reveal after the owning snapshot changes", async () => {
		vi.useFakeTimers();
		const settled = Promise.withResolvers<void>();
		vi.spyOn(session, "settleInFlightMessagePersistence").mockReturnValue(settled.promise);
		mode.setTodos(todos("Old", { old: "completed" }));
		mode.setTodoExpanded(true);
		mode.setTodos(todos("New", { new: "in_progress" }));
		settled.resolve();
		await Promise.resolve();
		expect(customEntries("todo_hud_state")).toEqual([]);
		expect(render()).toContain("new");
	});

	it("keeps a newer canonical TODO edit after an older result finishes persisting", async () => {
		const settled = Promise.withResolvers<void>();
		vi.spyOn(session, "settleInFlightMessagePersistence").mockReturnValue(settled.promise);
		const older = todos("Old", { "old task": "in_progress" });
		const newer = todos("New", { "new task": "in_progress" });
		session.setTodoPhases(older);
		mode.setTodos(older);
		const pending = mode.eventController.handleEvent({
			type: "message_end",
			message: {
				role: "toolResult",
				toolName: "todo",
				toolCallId: "old-todo",
				content: [],
				isError: false,
				timestamp: Date.now(),
				details: { phases: older },
			},
		});
		commit(newer);
		settled.resolve();
		await pending;
		expect(session.getTodoPhases()).toEqual(newer);
		expect(render()).toContain("new task");
		expect(render()).not.toContain("old task");
	});

	it("cancels an old dismissal timer when a replacement plan becomes visible", async () => {
		vi.useFakeTimers();
		setDelay(1);
		const completed = todos("Old", { old: "completed" });
		session.sessionManager.appendCustomEntry("user_todo_edit", { phases: completed });
		mode.setTodos(completed);
		vi.advanceTimersByTime(500);
		mode.setTodos(todos("New", { new: "in_progress" }));
		vi.advanceTimersByTime(1000);
		await Promise.resolve();
		expect(render()).toContain("new");
		expect(render()).not.toContain("old");
	});

	it("releases the two task rows while a finished header waits for auto-clear", async () => {
		vi.useFakeTimers();
		setDelay(60);
		const screen = () =>
			renderRows(() =>
				jsx("col", { children: [TodoHud({ model: mode.hud.todo }), jsx("text", { text: "PROMPT" })] }),
			);
		commit(todos("Tasks", { check: "completed", build: "in_progress", ship: "pending" }));
		expect(screen().findIndex(row => row.includes("PROMPT"))).toBe(3);
		commit(todos("Tasks", { check: "completed", build: "completed", ship: "completed" }));
		vi.advanceTimersByTime(59_999);
		const rows = screen();
		expect(rows[0]).toMatch(/TODO.*Tasks.*3\/3/);
		expect(rows[1]).toContain("PROMPT");
		vi.advanceTimersByTime(1);
		await settle();
		expect(screen()[0]).toContain("PROMPT");
	});

	it("dismisses closed todos only once the delay elapses, treating identical edits as new snapshots", async () => {
		vi.useFakeTimers();
		setDelay(1);
		const phases = todos("Done", { "same task": "completed" });
		const ids: string[] = [];
		for (let i = 0; i < 2; i++) {
			ids.push(commit(phases));
			vi.advanceTimersByTime(999);
			expect(render()).toMatch(/Done.*1\/1/);
			vi.advanceTimersByTime(1);
			await settle();
			expect(render()).toBe("");
		}
		expect(ids[1]).not.toBe(ids[0]);
		expect(session.getTodoPhases()).toEqual(phases);
		expect(customEntries("user_todo_edit")).toEqual(ids);
	});

	it("does not carry a pending dismissal into a new session with identical todos", async () => {
		vi.useFakeTimers();
		setDelay(1);
		const settled = Promise.withResolvers<void>();
		vi.spyOn(session, "settleInFlightMessagePersistence").mockReturnValue(settled.promise);
		const phases = todos("Done", { "same task": "completed" });
		commit(phases);
		const oldSessionId = session.sessionManager.getSessionId();
		vi.advanceTimersByTime(1000);

		await session.sessionManager.newSession();
		const newEntryId = commit(phases);
		expect(session.sessionManager.getSessionId()).not.toBe(oldSessionId);
		settled.resolve();
		await Promise.resolve();
		await session.sessionManager.flush();
		await Promise.resolve();
		expect(render()).toMatch(/Done.*1\/1/);
		expect(session.getTodoPhases()).toEqual(phases);
		expect(session.sessionManager.getBranch().map(entry => entry.id)).toEqual([newEntryId]);
	});

	it("persists dismissal and explicit reveal across fresh session loads without losing tasks", async () => {
		vi.useFakeTimers();
		setDelay(0);
		const phases = todos("Done", { ship: "completed" });
		session.sessionManager.appendMessage(createAssistantMessage("Finished the plan."));
		commit(phases);
		vi.advanceTimersByTime(0);
		await settle();
		expect(render()).toBe("");

		await reopen();
		expect(render()).toBe("");
		expect(session.getTodoPhases()).toEqual(phases);
		mode.todoExpanded = true;
		await mode.handleTodoCommand("expand");
		expect(render()).toContain("ship");

		await reopen();
		expect(render()).toMatch(/Done.*1\/1/);
		expect(session.getTodoPhases()).toEqual(phases);
	});

	it("keeps collapsed Todo to three rows with only the current and next task", () => {
		mode.setTodos([
			...todos("Volume ready", {
				finished: "completed",
				"finished earlier": "completed",
				current: "in_progress",
				"next check": "pending",
				"hidden deploy": "pending",
			}),
			...todos("Publish", { upload: "pending" }),
		]);
		const lines = todoRows(mode, 80).filter(row => row.trim());
		expect(lines).toHaveLength(3);
		expect(lines[0]).toMatch(/TODO.*I\. Volume ready.*2\/5/);
		expect(lines[1]).toContain("current");
		const symbols = new ThemeSymbols({ preset: currentTheme().symbols.preset });
		const running = symbols.symbol("status.running");
		expect(lines[1]).toContain(running);
		expect(lines[2]).not.toContain(running);
		expect(lines[2]).toMatch(/^\s*\+1\s+.*next check/);
		expect(lines.join("\n")).not.toMatch(/finished|hidden deploy|hidden build|Publish/);
		const narrow = todoRows(mode, 20).filter(row => row.trim());
		expect(narrow).toHaveLength(3);
		expect(narrow[2]).toContain("+1");
		mode.setTodos([]);
		expect(todoRows(mode, 80)).toHaveLength(0);
	});

	it("previews just the next stage on the third row, then rolls into it", () => {
		const later = [
			...todos("Publish", { upload: "pending", verify: "pending" }),
			...todos("Next", { monitor: "pending" }),
		];
		mode.setTodos([...todos("Volume ready", { first: "completed", "last check": "in_progress" }), ...later]);
		const before = todoRows(mode, 80).filter(row => row.trim());
		expect(before).toHaveLength(3);
		expect(before[1]).toContain("last check");
		expect(before[2]).toMatch(/II\. Publish.*0\/2/);
		expect(before.join("\n")).not.toMatch(/upload|verify|III\. Next/);

		mode.setTodos([...todos("Volume ready", { first: "completed", "last check": "completed" }), ...later]);
		const after = todoRows(mode, 80).filter(row => row.trim());
		expect(after[0]).toMatch(/TODO.*II\. Publish.*0\/2/);
		expect(after[1]).toContain("upload");
		expect(after[2]).toContain("verify");
		expect(after[2]).not.toMatch(/\+\d/);
	});

	it("follows a task started out of order instead of an earlier pending stage", () => {
		mode.setTodos([
			...todos("Preparation", { "unstarted setup": "pending" }),
			...todos("Publish", { upload: "in_progress", verify: "pending" }),
		]);
		const lines = todoRows(mode, 80).filter(row => row.trim());
		expect(lines[0]).toMatch(/TODO.*II\. Publish/);
		expect(lines[1]).toContain("upload");
		expect(lines[2]).toContain("verify");
		expect(lines.join("\n")).not.toContain("unstarted setup");
	});

	it("wraps expanded rows beneath their own content instead of the panel edge", () => {
		mode.setTodoExpanded(true);
		mode.setTodos(
			todos("A stage whose name is far too long to fit on one sixty column row, stage-end", {
				finished: "completed",
				"a branch task described at such length that it has to wrap, branch-end": "in_progress",
				"the last task, also described at such length that it wraps, last-end": "pending",
			}),
		);
		const term = createTestTerminal(() => ({ main: TodoHud({ model: mode.hud.todo }) }), {
			columns: 60,
			rows: 200,
			theme: currentTheme(),
		});
		const styled = [...term.rows()];
		term.dispose();
		while (styled.length > 0 && Bun.stripANSI(styled.at(-1)!).trim() === "") styled.pop();
		const rows = styled.map(row => Bun.stripANSI(row).trimEnd());
		const indexOf = (part: string) => rows.findIndex(row => row.includes(part));
		const pad = " ".repeat(rows.find(row => row.trim() === "TODO")!.indexOf("TODO"));
		const symbols = currentTheme().symbols;
		const [branch, last, vertical] = (["tree.branch", "tree.last", "tree.vertical"] as const).map(name =>
			symbols.symbol(name),
		);
		const spine = `${pad} ${vertical}  `;
		/** Every continuation row of the logical row from `head` to `end` starts with `prefix`. */
		const expectHanging = (head: string, end: string, prefix: string) => {
			const continuations = rows.slice(indexOf(head) + 1, indexOf(end) + 1);
			expect(continuations.length).toBeGreaterThan(0);
			for (const row of continuations) expect(row).toMatch(new RegExp(`^${prefix}\\S`));
		};

		// A stage name hangs beneath itself beside the spine, which keeps the connector's
		// style instead of inheriting the bold name's weight.
		expectHanging("A stage whose", "stage-end", spine);
		const stageRow = indexOf("A stage whose");
		expect(styled[stageRow + 1]!.split(vertical)[0]).toBe(styled[stageRow]!.split(branch)[0]!);
		// A task hangs beneath its checkbox; the last task's rail ends while the spine continues.
		expect(rows[indexOf("a branch task")]).toStartWith(`${spine}${branch} `);
		expectHanging("a branch task", "branch-end", `${spine}${vertical}  `);
		expect(rows[indexOf("the last task")]).toStartWith(`${spine}${last} `);
		expectHanging("the last task", "last-end", `${spine}   `);
	});

	it("keeps a wrapped task hanging when a theme switch re-renders the panel", async () => {
		mode.setTodoExpanded(true);
		const long =
			"a task described at such length that it cannot fit on one row of the panel even at 120 columns, so it wraps";
		mode.setTodos(todos("Stage", { [long]: "in_progress", short: "pending" }));
		const before = todoRows(mode);
		const original = getCurrentThemeName() ?? "dark";
		try {
			await setTheme(original === "light" ? "dark" : "light");
			expect(todoRows(mode)).toEqual(before);
		} finally {
			await setTheme(original);
		}
	});

	it("expands and collapses the complete todo HUD through /todo", async () => {
		const tasks: Record<string, TodoStatus> = {};
		for (let i = 1; i <= 8; i++) tasks[`Task ${i}`] = i === 1 ? "in_progress" : "pending";
		mode.setTodos(todos("Implementation", tasks));

		await mode.handleTodoCommand("expand");
		await mode.handleTodoCommand("expand");
		expect(render()).toContain("Task 8");
		expect(render()).not.toContain("more todo");

		await mode.handleTodoCommand("collapse");
		await mode.handleTodoCommand("collapse");
		expect(render()).not.toContain("Task 8");
		expect(render()).toContain("+6");
	});

	it("keeps three Todo rows separate from status when the terminal shrinks", async () => {
		harness.term.start();
		mode.setTodos(todos("Plan", { Setup: "completed", "Inspect server": "in_progress", "Deploy fix": "pending" }));
		mode.ensureWorkingRow();
		mode.setWorkingMessage("Reading src/index.ts (esc to interrupt)");
		harness.term.resize(120, 14);
		await harness.term.waitFor(() => mode.shell.size().rows === 14);
		const preview = todoRows(mode, 100).filter(row => row.trim());
		expect(preview).toHaveLength(3);
		expect(preview[1]).toContain("Inspect server");
		expect(preview[2]).toContain("Deploy fix");
		expect(statusLine(mode)).toContain("Reading src/index.ts");
		expect(statusLine(mode)).not.toContain("TODO");
		await mode.handleTodoCommand("expand");
		expect(todoRows(mode, 100).join("\n")).toContain("Setup");
	});
});
