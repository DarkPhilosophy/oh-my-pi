import { afterEach, describe, expect, it, type Mock, vi } from "bun:test";
import { TodoCommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/todo-command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { TodoPhase } from "@oh-my-pi/pi-coding-agent/tools/details/todo";
import { TempDir } from "@oh-my-pi/pi-utils";

const WORK: TodoPhase[] = [{ name: "Work", tasks: [{ content: "Ship it", status: "pending" }] }];

const dirs: TempDir[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) await dir.remove();
});

/** A controller over `phases` whose session cwd is a fresh temp dir. */
function setup(phases: TodoPhase[] = []) {
	const dir = TempDir.createSync("@omp-todo-");
	dirs.push(dir);
	const ctx = {
		agent: { appendMessage: vi.fn() },
		session: { getTodoPhases: () => phases, commitTodoPhases: vi.fn() },
		sessionManager: { appendMessage: vi.fn(), getBranch: () => [], getCwd: () => dir.path() },
		setTodos: vi.fn(),
		setTodoExpanded: vi.fn(),
		showError: vi.fn(),
		showStatus: vi.fn(),
		showWarning: vi.fn(),
	} as unknown as InteractiveModeContext;
	const run = (args: string) => new TodoCommandController(ctx).handleTodoCommand(args);
	/** The reminder text the command appended for the model. */
	const reminder = () => {
		const appendMessage = ctx.agent.appendMessage as unknown as Mock<(message: unknown) => void>;
		expect(appendMessage).toHaveBeenCalledTimes(1);
		return (appendMessage.mock.calls[0][0] as { content: Array<{ text: string }> }).content[0].text;
	};
	return { ctx, dir, run, reminder };
}

describe("TodoCommandController", () => {
	it.each([
		["the default TODO.md under the session cwd", "TODO.md", ""],
		["a quoted path with spaces", "todo file.md", "quoted"],
	])("exports to %s", async (_name, file, quoted) => {
		const { ctx, dir, run } = setup(WORK);
		const target = dir.join(file);
		await run(quoted ? `export "${target}"` : "export");
		expect(await Bun.file(target).text()).toBe("# Work\n- [ ] Ship it\n");
		expect(ctx.showStatus).toHaveBeenCalledWith(`Wrote todos to ${target}`);
		expect(ctx.showError).not.toHaveBeenCalled();
	});

	it("imports multiline tasks from an unchanged export", async () => {
		const phases: TodoPhase[] = [
			{
				name: "Work",
				tasks: [
					{ content: "Run tests\nCheck logs", status: "in_progress" },
					{ content: "Record results  \n\n# Output\n  - [x] Example\n\\- Literal backslash", status: "pending" },
				],
			},
			{ name: "Cleanup", tasks: [{ content: "Remove test files", status: "pending" }] },
		];
		const { ctx, run } = setup(phases);
		await run("export");
		await run("import");
		expect(ctx.showError).not.toHaveBeenCalled();
		expect(ctx.session.commitTodoPhases).toHaveBeenCalledWith(phases);
	});

	it.each([
		["the default TODO.md under the session cwd", "TODO.md", ""],
		["a quoted path with spaces", "todo file.md", "quoted"],
	])("imports %s", async (_name, file, quoted) => {
		const { ctx, dir, run } = setup();
		const target = dir.join(file);
		await Bun.write(target, "# Imported\n- [ ] From cwd\n");
		await run(quoted ? `import "${target}"` : "import");

		const expected: TodoPhase[] = [{ name: "Imported", tasks: [{ content: "From cwd", status: "in_progress" }] }];
		expect(ctx.session.commitTodoPhases).toHaveBeenCalledWith(expected);
		expect(ctx.setTodos).toHaveBeenCalledWith(expected);
		expect(ctx.agent.appendMessage).toHaveBeenCalledWith(expect.objectContaining({ role: "developer" }));
		expect(ctx.sessionManager.appendMessage).toHaveBeenCalledWith(expect.objectContaining({ role: "developer" }));
		expect(ctx.showStatus).toHaveBeenCalledWith(`Imported 1 phase(s), 1 task(s) from ${target}.`);
		expect(ctx.showError).not.toHaveBeenCalled();
	});

	it.each([
		["import parse errors", "import", "Could not parse ", "TODO.md:"],
		["invalid internal-scheme import paths", "import agent://todo", "Failed to read todos:", "internal scheme"],
		["invalid internal-scheme export paths", "export agent://todo", "Failed to write todos:", "internal scheme"],
	])("reports %s without committing", async (_name, command, prefix, detail) => {
		const { ctx, dir, run } = setup(WORK);
		await Bun.write(dir.join("TODO.md"), "# Imported\n- [ ] Valid task\nnot a todo\n");
		await run(command);
		expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining(prefix));
		expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining(detail));
		expect(ctx.session.commitTodoPhases).not.toHaveBeenCalled();
		expect(ctx.setTodos).not.toHaveBeenCalled();
	});

	it.each([
		["rm", [/intentionally cleared the todo list/, /Do NOT recreate/i]],
		["rm Auth", [/Do NOT re-add them/i]],
	])("tells the model not to bring back what /todo %s removed", async (command, patterns) => {
		const { run, reminder } = setup([
			{ name: "Foundation", tasks: [{ content: "Scaffold crate", status: "in_progress" }] },
			{ name: "Auth", tasks: [{ content: "Port credential store", status: "pending" }] },
		]);
		await run(command);
		for (const pattern of patterns) expect(reminder()).toMatch(pattern);
	});

	it("keeps status-mutation reminders neutral (no do-not-recreate directive)", async () => {
		const { run, reminder } = setup([
			{ name: "Foundation", tasks: [{ content: "Scaffold crate", status: "in_progress" }] },
		]);
		await run("done");
		expect(reminder()).not.toMatch(/Do NOT/i);
	});

	describe("explicit all target", () => {
		// A task or phase whose text contains "all" is the trap: `all` must mean
		// the whole list, never a fuzzy match that silently edits one task while
		// reporting success.
		function manyPhases(): TodoPhase[] {
			return Array.from({ length: 4 }, (_, i) => ({
				name: `Install all ${i + 1}`,
				tasks: [{ content: `Wire all ${i + 1}`, status: i < 3 ? ("completed" as const) : ("pending" as const) }],
			}));
		}

		function committed(ctx: InteractiveModeContext): TodoPhase[] {
			const set = ctx.session.commitTodoPhases as unknown as Mock<(phases: TodoPhase[]) => void>;
			return set.mock.calls.at(-1)![0];
		}

		it("clears the whole list for /todo rm all even when tasks contain the word all", async () => {
			tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "pi-tui-todo-rm-all-keyword-"));
			const ctx = createContext(tempRoot, manyPhases());
			await new TodoCommandController(ctx).handleTodoCommand("rm all");
			expect(committed(ctx)).toEqual([]);
			expect(ctx.showStatus).toHaveBeenCalledWith("Cleared all todos.");
			expect(reminderTextFrom(ctx)).toMatch(/Do NOT recreate/i);
		});

		it("treats /todo rm ALL case-insensitively with surrounding whitespace", async () => {
			tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "pi-tui-todo-rm-all-case-"));
			const ctx = createContext(tempRoot, manyPhases());
			await new TodoCommandController(ctx).handleTodoCommand("rm   ALL  ");
			expect(committed(ctx)).toEqual([]);
		});

		it("completes every task for /todo done all instead of one fuzzy match", async () => {
			tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "pi-tui-todo-done-all-"));
			const ctx = createContext(tempRoot, manyPhases());
			await new TodoCommandController(ctx).handleTodoCommand("done all");
			expect(
				committed(ctx)
					.flatMap(phase => phase.tasks)
					.map(task => task.status),
			).toEqual(["completed", "completed", "completed", "completed"]);
			expect(ctx.showStatus).toHaveBeenCalledWith("Marked all tasks completed.");
		});

		it("abandons every task for /todo drop all", async () => {
			tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "pi-tui-todo-drop-all-"));
			const ctx = createContext(tempRoot, manyPhases());
			await new TodoCommandController(ctx).handleTodoCommand("drop all");
			expect(
				committed(ctx)
					.flatMap(phase => phase.tasks)
					.every(task => task.status === "abandoned"),
			).toBe(true);
		});

		it("still targets a single task when all is only part of a longer name", async () => {
			tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "pi-tui-todo-rm-partial-all-"));
			const ctx = createContext(tempRoot, manyPhases());
			await new TodoCommandController(ctx).handleTodoCommand("rm Wire all 4");
			expect(
				committed(ctx)
					.flatMap(phase => phase.tasks)
					.map(task => task.content),
			).toEqual(["Wire all 1", "Wire all 2", "Wire all 3"]);
		});
	});
});
