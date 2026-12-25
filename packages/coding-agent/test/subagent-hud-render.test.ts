/**
 * Contract: the anchored subagent HUD (rendered above the editor, next to the
 * Todos block) lists exactly the running *detached* subagents as paired ID and
 * activity rows and yields no output once nothing qualifies, so the block
 * self-clears. Sync task spawns and eval `agent()` spawns are excluded:
 * their progress is already rendered inline (tool block / eval cell).
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import {
	isSettingsInitialized,
	resetSettingsForTest,
	Settings,
	settings,
} from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import {
	cfgDisplayPinnedAgents,
	cfgDisplaySubagentLivePreview,
	cfgTuiMouse,
} from "@oh-my-pi/pi-coding-agent/modes/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	type SubagentLifecyclePayload,
	type SubagentProgressPayload,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
} from "@oh-my-pi/pi-coding-agent/task";
import {
	type ObservableSession,
	SessionObserverRegistry,
} from "@oh-my-pi/pi-coding-agent/task/session-observer-registry";
import { cfgTaskShowResolvedModelBadge } from "@oh-my-pi/pi-coding-agent/task/settings";
import type { AgentProgress } from "@oh-my-pi/pi-coding-agent/task/task-details";
import type { TodoPhase } from "@oh-my-pi/pi-coding-agent/tools/details/todo";
import { cfgTasksTodoClearDelay } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { createRoot, resolveChildren, type UiNode } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { createTestTerminal, type TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { loadTheme } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { TempDir } from "@oh-my-pi/pi-utils";
import { StatusHud, SubagentHud, SubagentHudModel, subagentEntries, TodoHud } from "../src/ui/dock";
import { thinkingLevelGlyph } from "../src/ui/tools/agent-common";
import { setActiveTodoDescriptions } from "../src/ui/tools/todo";
import { initTheme } from "../src/ui/theme/service";
import { createModeTerminal, type ModeTerminal, renderRows } from "./helpers/mode-terminal";

function makeProgress(overrides: Partial<AgentProgress> & { id: string }): AgentProgress {
	return {
		index: 0,
		agent: "task",
		agentSource: "bundled",
		status: "running",
		task: "",
		recentTools: [],
		recentOutput: [],
		toolCount: 0,
		requests: 0,
		tokens: 0,
		cost: 0,
		durationMs: 0,
		...overrides,
	};
}

/** A running detached subagent session `id`, its progress built from `progress` when given. */
function agent(
	id: string,
	progress?: Partial<AgentProgress>,
	extra: Partial<ObservableSession> = {},
): ObservableSession {
	return {
		kind: "subagent",
		label: id,
		status: "active",
		detached: true,
		lastUpdate: Date.now(),
		id,
		...(progress && { progress: makeProgress({ id, ...progress }) }),
		...extra,
	};
}

const makeSession = ({ id, ...extra }: Partial<ObservableSession> & { id: string }): ObservableSession =>
	agent(id, undefined, extra);

const described = (id: string, description: string, extra: Partial<ObservableSession> = {}) =>
	agent(id, undefined, { description, ...extra });

function makeLifecycle(id: string, index: number, description: string, detached?: boolean): SubagentLifecyclePayload {
	return {
		id,
		index,
		agent: "task",
		agentSource: "bundled",
		description,
		status: "started",
		parentToolCallId: "tool-call",
		detached,
	};
}

function makeProgressPayload(
	id: string,
	index: number,
	description: string,
	detached?: boolean,
): SubagentProgressPayload {
	return {
		index,
		agent: "task",
		agentSource: "bundled",
		task: description,
		parentToolCallId: "tool-call",
		detached,
		progress: makeProgress({ id, index, description, task: description }),
	};
}

/** A node as the native backend describes it. */
interface DescribedNode {
	readonly k: string;
	readonly p?: Readonly<Record<string, unknown>>;
	readonly c?: readonly DescribedNode[];
}

function describeNode(node: () => UiNode | undefined): DescribedNode | undefined {
	return createRoot(dispose => {
		try {
			const built = node();
			return built ? (describeTree(built, staticEnvironment(currentTheme())) as DescribedNode) : undefined;
		} finally {
			dispose();
		}
	});
}

/** The active theme's glyph for `key`. */
const symbol = (key: string): string => currentTheme().symbols.symbol(key);

/** The HUD model the interactive mode feeds for `sessions` (resolved-model badges per `task.showResolvedModelBadge`). */
function hudModel(
	sessions: ObservableSession[],
	options: { livePreview?: boolean; expanded?: boolean; modelBadge?: boolean } = {},
) {
	const model = new SubagentHudModel();
	const badge = options.modelBadge ?? (isSettingsInitialized() && cfgTaskShowResolvedModelBadge.get(settings));
	model.entries.set(subagentEntries(sessions, badge));
	model.livePreview.set(options.livePreview ?? false);
	model.expanded.set(options.expanded ?? false);
	return model;
}

/** The HUD on a test terminal `columns` wide, its clock at the wall clock. */
function hudTerminal(model: SubagentHudModel, columns = 120): TestTerminal {
	return createTestTerminal(() => ({ main: SubagentHud({ model }) }), {
		columns,
		rows: 200,
		theme: currentTheme(),
		now: Date.now(),
	});
}

function screenOf(model: SubagentHudModel, columns = 120): string[] {
	const term = hudTerminal(model, columns);
	try {
		return term.screen();
	} finally {
		term.dispose();
	}
}

/** The HUD's rows (escapes kept) for `sessions`. */
function renderRaw(
	sessions: ObservableSession[],
	columns = 120,
	options: { livePreview?: boolean; expanded?: boolean; modelBadge?: boolean } = {},
): string[] {
	const term = hudTerminal(hudModel(sessions, options), columns);
	try {
		const rows = [...term.rows()];
		while (rows.length > 0 && Bun.stripANSI(rows.at(-1)!).trim() === "") rows.pop();
		return rows;
	} finally {
		term.dispose();
	}
}

function render(sessions: ObservableSession[], columns = 120, livePreview = false): string {
	return renderRaw(sessions, columns, { livePreview })
		.map(row => Bun.stripANSI(row).trimEnd())
		.join("\n");
}

/** One live-preview agent `Worker` with `progress`, its rows. */
const preview = (progress: Partial<AgentProgress>, columns = 120) =>
	render([agent("Worker", progress)], columns, true).split("\n");

function expectFits(rows: string[], columns: number): void {
	for (const row of rows) expect(Bun.stringWidth(row)).toBeLessThanOrEqual(columns);
}

/** Click each row of the HUD for `model` and record what it asks for: an agent id, `toggle`, or nothing. */
function clickTargets(model: SubagentHudModel, columns = 120): { rows: string[]; targets: (string | undefined)[] } {
	const term = hudTerminal(model, columns);
	try {
		const rows = term.screen();
		const targets = rows.map((_, row) => {
			let target: string | undefined;
			model.onFocus = id => {
				target = id;
			};
			model.onToggle = () => {
				target = "toggle";
			};
			term.mouse({ row, col: 2, button: "left", action: "press", mods: [] });
			term.mouse({ row, col: 2, button: "left", action: "release", mods: [] });
			return target;
		});
		return { rows, targets };
	} finally {
		term.dispose();
	}
}

/** The fork's tool-row assertions run with the live preview enabled. */
function renderWithPreview(sessions: ObservableSession[], columns = 120): string {
	return render(sessions, columns, true);
}

function expectSameRow(output: string, ...contents: string[]): void {
	expect(output.split("\n").some(line => contents.every(content => line.includes(content)))).toBe(true);
}

function expectDescriptionNotEchoed(output: string, id: string, description: string): void {
	const row = output.split("\n").find(line => line.includes(id));
	expect(row).toBeDefined();
	const normalized = row!.toLowerCase();
	const needle = description.toLowerCase();
	expect(normalized.split(needle)).toHaveLength(2);
}

function busRegistry() {
	const eventBus = new EventBus();
	const registry = new SessionObserverRegistry();
	registry.subscribeToEventBus(eventBus, eventBus);
	return { eventBus, registry };
}

beforeAll(() => {
	initTheme();
});

describe("subagent HUD lines", () => {
	describe("model badges", () => {
		beforeEach(async () => {
			resetSettingsForTest();
			await Settings.init({ inMemory: true, overrides: { "task.showResolvedModelBadge": true } });
		});

		afterEach(() => {
			resetSettingsForTest();
		});

		const badged = {
			resolvedModel: "openai/gpt-5:high",
			resolvedModelIdentity: "openai/gpt-5",
			resolvedThinkingLevel: ThinkingLevel.High,
			advisor: true,
		};

		it("places thinking, model and optional advisor before the detached agent name", () => {
			const session = agent("BadgeWorker", badged, { agent: "scout", description: "Inspect rendering" });
			const out = render([session]);
			expect(out).toContain(
				`${thinkingLevelGlyph(symbol, "high")} openai/gpt-5 ${symbol("icon.advisor")} BadgeWorker`,
			);
			expect(out).toContain(`BadgeWorker ${symbol("format.bracketLeft")}scout${symbol("format.bracketRight")}`);
			expect(out).toContain(": Inspect rendering");

			session.progress = makeProgress({ id: "BadgeWorker", ...badged, advisor: false });
			const withoutAdvisor = render([session]);
			expect(withoutAdvisor).toContain("openai/gpt-5 BadgeWorker");
			expect(withoutAdvisor).not.toContain(symbol("icon.advisor"));
		});

		it("keeps metadata hidden when disabled or settings have not initialized", () => {
			const sessions = [agent("HiddenBadge", badged, { description: "Inspect rendering" })];
			cfgTaskShowResolvedModelBadge.override(Settings.instance, false);
			const disabled = render(sessions);
			expect(disabled).toContain(`${symbol("status.running")} HiddenBadge: Inspect rendering`);
			expect(disabled).not.toContain("openai/gpt-5");
			expect(disabled).not.toContain(symbol("icon.advisor"));

			resetSettingsForTest();
			expect(render(sessions)).toBe(disabled);
		});

		it("preserves model identity and the agent name while fitting descriptions and task previews", () => {
			const metadata = {
				...badged,
				resolvedModel: `provider/${"shared-prefix-".repeat(8)}variant-z:high`,
				resolvedModelIdentity: `provider/${"shared-prefix-".repeat(8)}variant-z`,
			};
			const lines = render(
				[
					agent("Description", metadata, { description: "Inspect rendering ".repeat(20) }),
					agent("TaskPreview", { task: "Inspect rendering ".repeat(20), ...metadata }),
				],
				60,
			).split("\n");
			for (const id of ["Description", "TaskPreview"]) {
				const row = lines.find(line => line.includes(id))!;
				expect(row).toContain(`variant-z ${symbol("icon.advisor")} ${id}`);
				expect(row).not.toContain(":high");
			}
			expectFits(lines, 60);
		});

		it("reserves custom tree prefixes, outer indent and roles before optional details", () => {
			const symbols = currentTheme().symbols;
			const glyph = symbols.symbol.bind(symbols);
			const tree: Record<string, string> = { "tree.branch": "界├", "tree.last": "界界└", "tree.vertical": "界界│" };
			vi.spyOn(symbols, "symbol").mockImplementation(key => tree[key] ?? glyph(key));
			try {
				const sessions = [
					agent(`LongWorker${"界".repeat(30)}`, undefined, {
						agent: `custom-role-${"extended-".repeat(10)}`,
						description: "Every available column ".repeat(10),
						progress: makeProgress({ id: "LongWorker", resolvedModelIdentity: "provider/model", advisor: true }),
					}),
					described("ShortWorker", "Every available column ".repeat(10), { agent: "scout" }),
				];
				for (const enabled of [true, false]) {
					cfgTaskShowResolvedModelBadge.override(Settings.instance, enabled);
					for (const width of [40, 120]) {
						const rows = render(sessions, width).split("\n");
						expect(rows.find(row => row.includes("LongWorker"))).toStartWith("  界├ ");
						expect(rows.find(row => row.includes("ShortWorker"))).toStartWith("  界界└ ");
						expect(rows.find(row => row.includes("ShortWorker"))).toContain(
							`${glyph("format.bracketLeft")}scout${glyph("format.bracketRight")}`,
						);
						expectFits(rows, width);
					}
				}
			} finally {
				vi.restoreAllMocks();
			}
		});

		it("preserves a legacy selector without inventing a thinking glyph", () => {
			const out = render([agent("LegacyWorker", { resolvedModel: "custom/model:high" })]);
			expect(out).toContain(`${symbol("status.running")} custom/model:high LegacyWorker`);
			expect(out).not.toContain(thinkingLevelGlyph(symbol, "high"));
		});
	});

	it("keeps the last finished tool visible until the next tool starts", () => {
		const active = makeSession({
			id: "Reader",
			description: "Inspecting renderer behavior",
			progress: makeProgress({
				id: "Reader",
				resolvedModel: "openai/gpt-5.6-sol",
				lastIntent: "Inspecting renderer behavior",
				currentTool: "read",
				currentToolArgs: "packages/coding-agent/src/modes/interactive-mode.ts",
			}),
		});
		const withoutModel = renderWithPreview([active], 40);
		expect(withoutModel).not.toContain("openai/gpt-5.6-sol");
		const activeLines = renderRaw([active], 40, { livePreview: true, modelBadge: true });
		const activeText = Bun.stripANSI(activeLines.join("\n"));
		expectSameRow(
			Bun.stripANSI(renderRaw([active], 120, { livePreview: true, modelBadge: true }).join("\n")),
			"Reader",
			"openai/gpt-5.6-sol",
			"Inspecting renderer behavior",
		);
		expectSameRow(activeText, "read: packages/");
		for (const row of activeLines.flatMap(line => line.split("\n")))
			expect(Bun.stringWidth(Bun.stripANSI(row))).toBeLessThanOrEqual(40);
		const settled = makeSession({
			...active,
			progress: makeProgress({
				id: "Reader",
				lastIntent: "Inspecting renderer behavior",
				recentTools: [{ tool: "read", args: "package.json", endMs: Date.now() }],
			}),
		});
		expectSameRow(renderWithPreview([settled], 40), symbol("status.success"), "read: package.json");
		const next = makeSession({
			...settled,
			progress: makeProgress({
				id: "Reader",
				currentTool: "grep",
				currentToolArgs: "symbol",
				recentTools: settled.progress!.recentTools,
			}),
		});
		const nextText = renderWithPreview([next]);
		expect(nextText).toContain("grep: symbol");
		expect(nextText).not.toContain("read:");
	});

	it("retains failure status and path privacy in the completed tool row", () => {
		const homePath = path.join(process.env.HOME!, "private-project", "missing.ts");
		const text = renderWithPreview([
			makeSession({
				id: "Reader",
				progress: makeProgress({
					id: "Reader",
					recentTools: [{ tool: "read", args: homePath, argsKey: "path", isError: true, endMs: 1 }],
				}),
			}),
		]);
		expectSameRow(text, symbol("status.error"), "read: ~/private-project/missing.ts");
		expect(text).not.toContain(homePath);
	});

	it("formats selected tool arguments by semantic key without changing raw command text", () => {
		const homePath = path.join(process.env.HOME!, "private-project", "secret.ts");
		const readOut = renderWithPreview([
			makeSession({
				id: "Reader",
				progress: makeProgress({
					id: "Reader",
					currentTool: "ast_grep",
					currentToolArgs: homePath,
					currentToolArgsKey: "path",
				}),
			}),
		]);
		expect(readOut).toContain("ast_grep: ~/private-project/secret.ts");
		const patternOut = renderWithPreview([
			makeSession({
				id: "Searcher",
				progress: makeProgress({
					id: "Searcher",
					currentTool: "grep",
					currentToolArgs: homePath,
					currentToolArgsKey: "pattern",
				}),
			}),
		]);
		expect(patternOut).toContain(`grep: ${homePath}`);
		const command = `MODE=check cat "${homePath}"`;
		const bashOut = renderWithPreview([
			makeSession({
				id: "Runner",
				progress: makeProgress({
					id: "Runner",
					currentTool: "bash",
					currentToolArgs: command,
					currentToolArgsKey: "command",
				}),
			}),
		]);
		expect(bashOut).toContain('bash: MODE=check cat "~/private-project/');
		expect(bashOut).not.toContain(homePath);
	});

	it("uses configured status glyphs for completed edits without hiding file locations", async () => {
		const previousTheme = currentTheme();
		try {
			for (const preset of ["ascii", "nerd"] as const) {
				setCurrentTheme(await loadTheme("dark", { symbolPreset: preset }));
				for (const isError of [false, true]) {
					const text = renderWithPreview([
						makeSession({
							id: "Editor",
							progress: makeProgress({
								id: "Editor",
								recentTools: [
									{ tool: "edit", args: "src/one.ts, src/two.ts", argsKey: "path", isError, endMs: 1 },
								],
							}),
						}),
					]);
					expectSameRow(text, symbol(isError ? "status.error" : "status.success"), "edit: src/one.ts, src/two.ts");
				}
			}
		} finally {
			setCurrentTheme(previousTheme);
		}
	});

	it("shortens compound path tokens without rewriting unrelated absolute paths", () => {
		const home = process.env.HOME!;
		const args = `src/**/*.ts; ${home}/private/*.ts; /mnt${home}/keep.ts`;
		const text = renderWithPreview(
			[
				makeSession({
					id: "Locator",
					progress: makeProgress({
						id: "Locator",
						currentTool: "glob",
						currentToolArgs: args,
						currentToolArgsKey: "path",
					}),
				}),
			],
			240,
		);
		// The preview truncates a long detail; the visible prefix shows the home path shortened and the
		// unrelated absolute path left alone.
		expect(text).toContain("glob: src/**/*.ts; ~/private/*.ts; /mnt/");
	});

	it("shortens a home-directory entry in colon-separated command paths", () => {
		const text = renderWithPreview([
			makeSession({
				id: "Runner",
				progress: makeProgress({
					id: "Runner",
					currentTool: "bash",
					currentToolArgs: `PYTHONPATH=${process.env.HOME!}:/opt/lib python`,
					currentToolArgsKey: "command",
				}),
			}),
		]);
		expect(text).toContain("PYTHONPATH=~:/opt/lib python");
	});

	it("shortens home paths adjoining shell redirections", () => {
		const text = renderWithPreview(
			[
				makeSession({
					id: "Runner",
					progress: makeProgress({
						id: "Runner",
						currentTool: "bash",
						currentToolArgsKey: "command",
						currentToolArgs: `cat <${process.env.HOME!}/in >>${process.env.HOME!}/out`,
					}),
				}),
			],
			240,
		);
		expect(text).toContain("cat <~/in >>~/out");
		expect(text).not.toContain(process.env.HOME!);
	});

	it("preserves model revision and effort in a roomy HUD badge", () => {
		const selector = "anthropic/claude-sonnet-4-20250514:high";
		const text = Bun.stripANSI(
			renderRaw(
				[
					makeSession({
						id: "Worker",
						progress: makeProgress({ id: "Worker", resolvedModel: selector }),
					}),
				],
				160,
				{ modelBadge: true },
			).join("\n"),
		);
		expect(text).toContain("anthropic/");
		expect(text).toContain("20250514:high");
	});

	it("shortens home paths in live activity labels", () => {
		const homePath = path.join(process.env.HOME!, "private-project", "source.ts");
		const text = renderWithPreview([
			makeSession({
				id: "Reader",
				progress: makeProgress({ id: "Reader", lastIntent: `${homePath} checking imports` }),
			}),
		]);
		expect(text).toContain("~/private-project/source.ts checking imports");
		expect(text).not.toContain(homePath);
	});

	it("counts running agents and previews the raw assignment, not the rendered prompt", () => {
		const assignment = "Run the 512-rule corpus against the native build and report every mismatch";
		const out = render([
			agent("Corpus", { task: `Complete assignment thoroughly:\n\n${assignment}`, assignment }),
			described("Bench", "Benchmark the shared build"),
		]);
		expect(out).toContain("Subagents · 2 running");
		expectSameRow(out, "Corpus", assignment);
		expect(out).toContain("Bench: Benchmark the shared build");
		expect(out).not.toContain("Complete assignment thoroughly");
	});

	it("strips terminal control sequences from the assignment preview", () => {
		const assignment = "\x1b]0;pwned\x07\x1b[2JAudit the corpus";
		const raw = renderRaw([agent("Corpus", { task: assignment, assignment })]).join("\n");
		expect(Bun.stripANSI(raw)).toContain("Audit the corpus");
		expect(raw).not.toContain("\x1b]0;");
		expect(raw).not.toContain("\x1b[2J");
	});

	it.each([
		["AuthLoader", "scout", "Refactor the auth flow", true],
		["AuthLoader", "scout", "AuthLoader", false],
		["AuthLoader-3", "scout", "AuthLoader", false],
		["AuthLoader-3", "scout", "authloader", false],
	])("shows %s's %s badge, description %s shown: %p", (id, role, description, shown) => {
		const out = render([described(id, description, { agent: role })]);
		expect(out).toMatch(new RegExp(`${id}.*${role}`));
		expect(out.includes(`: ${description}`)).toBe(shown);
		if (!shown) expectDescriptionNotEchoed(out, id, description);
	});

	it("hides the default task role badge", () => {
		const out = render([described("SchemaMigrator", "Migrate users", { agent: "task" })]);
		expect(out).toContain("SchemaMigrator: Migrate users");
		expect(out).not.toMatch(/SchemaMigrator.*task/);
	});

	it("only shows active subagents and clears once everything finished", () => {
		const sessions: ObservableSession[] = [
			{ id: "main", kind: "main", label: "Main Session", status: "active", lastUpdate: Date.now() },
			...(["completed", "failed", "aborted"] as const).map(status =>
				described(`Done-${status}`, "old work", { status }),
			),
		];
		expect(render(sessions)).toBe("");

		const out = render([...sessions, described("StillRunning", "live work")]);
		expect(out).toContain("StillRunning: live work");
		expect(out).not.toContain("Done-");
		expect(out).not.toContain("Main Session");
	});

	it("falls back to the description and task carried by progress snapshots", () => {
		const fromProgressDesc = render([
			makeSession({ id: "Worker", progress: makeProgress({ id: "Worker", description: "From progress" }) }),
		]);
		expectSameRow(fromProgressDesc, "Worker", "From progress");

		const fromTask = render([
			makeSession({ id: "Worker", progress: makeProgress({ id: "Worker", task: "Investigate flaky CI on macOS" }) }),
		]);
		expectSameRow(fromTask, "Worker", "Investigate flaky CI on macOS");

		const generatedOverWrappedTask = render([
			makeSession({
				id: "Worker",
				description: "Generated activity label",
				progress: makeProgress({
					id: "Worker",
					description: "Generated progress label",
					assignment: "Inspect HUD precedence",
					task: "Complete assignment thoroughly:\n\n# Target\nHUD",
				}),
			}),
		]);
		expectSameRow(generatedOverWrappedTask, "Worker", "Generated progress label");
		expect(generatedOverWrappedTask).not.toContain("Complete assignment thoroughly");

		const assignmentAfterHandleEcho = render([
			makeSession({
				id: "Worker",
				progress: makeProgress({
					id: "Worker",
					lastIntent: "Worker",
					description: "worker",
					assignment: "Inspect HUD fallback",
					task: "Complete assignment thoroughly",
				}),
			}),
		]);
		expectSameRow(assignmentAfterHandleEcho, "Worker", "Inspect HUD fallback");
		expect(assignmentAfterHandleEcho).not.toContain("Complete assignment thoroughly");

		const multiLineTask = render([
			makeSession({
				id: "ReviewShell",
				agent: "scout",
				progress: makeProgress({
					id: "ReviewShell",
					agent: "scout",
					task: "Complete assignment thoroughly:\n\n# Target\nFiles: src/foo.ts",
				}),
			}),
		]);
		expect(multiLineTask).toContain("ReviewShell");
		expectSameRow(multiLineTask, "ReviewShell", "Complete assignment thoroughly:", "# Target");
		expect(multiLineTask).not.toContain("\n# Target");

		const multiLineDesc = render([
			makeSession({
				id: "ReviewShell",
				agent: "scout",
				description: "First line\n\nSecond line",
			}),
		]);
		expect(multiLineDesc).toContain("ReviewShell");
		expectSameRow(multiLineDesc, "ReviewShell", "First line", "Second line");
		expect(multiLineDesc).not.toContain("\nSecond line");
	});
	it("hides non-detached spawns: sync task calls and eval agent() helpers", () => {
		const sessions = [
			makeSession({ id: "SyncSpawn", description: "inline task work", detached: false }),
			makeSession({ id: "EvalSpawn", description: "eval cell work", detached: undefined }),
		];
		expect(renderRaw(sessions)).toEqual([]);

		const all = [...sessions, makeSession({ id: "BackgroundSpawn", description: "detached work" })];
		const { rows, targets } = clickTargets(hudModel(all));
		expectSameRow(rows.join("\n"), "BackgroundSpawn", "detached work");
		expect(rows.join("\n")).not.toMatch(/SyncSpawn|EvalSpawn/);
		expect(targets).toEqual([undefined, undefined, "BackgroundSpawn"]);
	});

	it("threads the detached flag from lifecycle and progress payloads", () => {
		const { eventBus, registry } = busRegistry();
		eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, makeLifecycle("Detached", 0, "background work", true));
		eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, makeLifecycle("Inline", 1, "sync work"));
		eventBus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, makeProgressPayload("FromProgress", 2, "background work", true));

		const out = render(registry.getSessions());
		expectSameRow(out, "Detached", "background work");
		expectSameRow(out, "FromProgress", "background work");
		expect(out).not.toContain("Inline");
	});

	it("renders a nested id under its parent and truncates long descriptions to the viewport", () => {
		const out = render([described("Anna.Bob", `start ${"x".repeat(300)} end`)], 60);
		const rows = out.split("\n");
		const parent = rows.findIndex(row => row.includes("Anna"));
		expect(parent).toBeGreaterThan(-1);
		expect(rows[parent + 1]).toContain("Bob:");
		expect(out).not.toContain("Anna>Bob");
		expectSameRow(out, "Bob", "start");
		expect(out).not.toContain("end");
		expectFits(out.split("\n"), 60);
	});

	it("dedupes frames dual-published on the session bus and the shared bus", () => {
		const { eventBus, registry } = busRegistry();
		const kinds: string[] = [];
		registry.onChange(kind => kinds.push(kind));
		const payload = makeLifecycle("DualPublished", 0, "dual-published frame");
		eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, payload);
		eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, payload);
		expect(kinds).toEqual(["lifecycle"]);
		expect(registry.getActiveSubagentCount()).toBe(1);
		registry.dispose();
	});

	it("keeps subagent registry order stable while progress arrives out of order", () => {
		const { eventBus, registry } = busRegistry();
		const activeIds = () =>
			registry
				.getSessions()
				.filter(session => session.kind === "subagent" && session.status === "active")
				.map(session => session.id);
		const order = ["SelectorSurfaces", "BlastRadius", "VariantsSurvey"];
		for (const index of [1, 0, 2])
			eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, makeLifecycle(order[index]!, index, "job"));
		expect(activeIds()).toEqual(order);

		for (const index of [2, 1])
			eventBus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, makeProgressPayload(order[index]!, index, "job"));
		expect(activeIds()).toEqual(order);
	});

	it("collapses to eight agents with an expander and renders every agent when expanded", () => {
		const active = Array.from({ length: 10 }, (_, index) => described(`Worker${index}`, `job ${index}`));

		const collapsed = render(active);
		for (const { id, description } of active.slice(0, 8)) expectSameRow(collapsed, id, description!);
		expect(collapsed).not.toContain("Worker8: job 8");
		expect(collapsed).not.toContain("Worker9: job 9");
		expect(collapsed).toContain("2 more — expand");

		const expanded = screenOf(hudModel(active, { expanded: true })).join("\n");
		for (const session of active) expect(expanded).toContain(`${session.id}: ${session.description}`);
		expect(expanded).not.toContain("more — expand");
		expect(expanded).toContain("show less");
	});

	it("does not reserve a toggle row when all eight agents already fit", () => {
		const sessions = Array.from({ length: 8 }, (_, i) => described(`Worker${i}`, `job ${i}`));
		const collapsed = render(sessions);
		expect(collapsed).toContain("Worker7: job 7");
		expect(collapsed).not.toContain("more — expand");
		expect(screenOf(hudModel(sessions, { expanded: true })).join("\n")).not.toContain("show less");
	});

	it("maps item rows to session ids, chrome rows nowhere and the expander to the toggle", () => {
		const { rows, targets } = clickTargets(hudModel([agent("Alpha"), agent("Beta")]));
		expect(rows[2]).toContain("Alpha");
		expect(targets).toEqual([undefined, undefined, "Alpha", "Beta"]);

		const more = clickTargets(hudModel(Array.from({ length: 9 }, (_, i) => agent(`Worker${i}`))));
		const expander = more.rows.findIndex(row => row.includes("more — expand"));
		expect(more.targets.slice(expander - 1, expander + 1)).toEqual(["Worker7", "toggle"]);
	});
	describe("live preview", () => {
		afterEach(() => {
			vi.restoreAllMocks();
		});

		it("shows the current tool call only when enabled, else the most recent finished one", () => {
			const sessions = [
				agent(
					"AuthLoader",
					{ currentTool: "read", currentToolArgs: "src/auth.ts:50-100" },
					{ description: "Refactoring the auth flow" },
				),
			];
			expect(render(sessions)).not.toContain("read: src/auth.ts:50-100");
			const out = render(sessions, 120, true);
			expect(out).toContain("AuthLoader: Refactoring the auth flow");
			expect(out).toContain("read: src/auth.ts:50-100");

			expect(
				preview({ recentTools: [{ tool: "grep", args: "renderSubagentHudLines", endMs: Date.now() }] }).join("\n"),
			).toContain("grep: renderSubagentHudLines");
		});

		it("follows the call the model is still writing until it runs, over the last finished one", () => {
			const writing = { kind: "call", tool: "write", args: "tests/test_norm.py", argsKey: "path" } as const;
			const row = (overrides: Partial<AgentProgress>) =>
				preview({
					recentTools: [{ tool: "edit", args: "src/norm.py", argsKey: "path", endMs: 1 }],
					...overrides,
				}).at(-1);
			// Not yet run, so not marked with how it ended.
			expect(row({ streaming: writing })).toEndWith(`${symbol("tree.hook")} write: tests/test_norm.py`);
			expect(row({ streaming: { ...writing, intent: "Write the norm test" } })).toContain(
				"write: Write the norm test",
			);
			expect(row({ currentTool: "bash", currentToolArgs: "bun test", streaming: writing })).toContain(
				"bash: bun test",
			);
			// Reasoning and prose are not calls: the row keeps the last one.
			expect(row({ streaming: { kind: "thinking" } })).toContain(`${symbol("status.success")} edit: src/norm.py`);
		});

		it.each([
			["a long-running call", { currentTool: "bash", currentToolArgs: "npm test" }, 120, "bash: npm test"],
			["a long detail", { currentTool: "read", currentToolArgs: "x".repeat(300) }, 60, "read: xxxxxxxx"],
			[
				"a very long tool name",
				{ currentTool: `mcp__tool_${"x".repeat(120)}`, currentToolArgs: "some detail" },
				40,
				"mcp__tool_",
			],
		])("keeps the elapsed marker for %s within the viewport", (_name, progress, columns, shown) => {
			const rows = preview({ ...progress, currentToolStartMs: Date.now() - 10_000 }, columns);
			expect(rows.find(line => line.includes(shown))).toMatch(/\d+s$/);
			expectFits(rows, columns);
		});

		it("shortens home paths in details and by path key, but keeps a literal search pattern as written", () => {
			// A fixed home: the detail is capped at 40 columns, which would cut the pattern under a long HOME.
			vi.spyOn(os, "homedir").mockReturnValue(path.join(path.sep, "home", "tester"));
			const homeFile = `${os.homedir()}/.ssh/config`;
			const out = preview({ currentTool: "read", currentToolArgs: `cat ${homeFile}` }).join("\n");
			expect(out).toContain("cat ~/.ssh/config");
			expect(out).not.toContain(os.homedir());

			const keyed = (currentToolArgsKey: string) =>
				render(
					[agent("Reader", { currentTool: "grep", currentToolArgs: homeFile, currentToolArgsKey })],
					200,
					true,
				);
			expect(keyed("path")).toContain("~/.ssh/config");
			expect(keyed("path")).not.toContain(os.homedir());
			expect(keyed("pattern")).toContain(homeFile);
		});

		it("marks the last completed call with how it ended while idle between calls", () => {
			const rowFor = (isError: boolean) =>
				preview({
					recentTools: [{ tool: "read", args: "a.ts", argsKey: "path", isError, endMs: Date.now() }],
				}).find(line => line.includes("read: a.ts"));
			expect(rowFor(false)).toContain(`${symbol("status.success")} read: a.ts`);
			expect(rowFor(true)).toContain(`${symbol("status.error")} read: a.ts`);
			expect(rowFor(false)).not.toContain(symbol("status.error"));
		});

		it("routes clicks on a preview row to its agent and keeps later rows and the expander aligned", () => {
			const sessions = ["Alpha", "Beta", "Gamma", "Delta", "E5", "F6", "G7", "H8", "I9"].map(id =>
				agent(id, { currentTool: "read", currentToolArgs: `${id}.ts` }),
			);
			const { rows, targets } = clickTargets(hudModel(sessions, { livePreview: true }));
			const targetOf = (text: string) => targets[rows.findIndex(row => row.includes(text))];
			expect(targetOf("Alpha.ts")).toBe("Alpha");
			expect(targetOf("Beta")).toBe("Beta");
			expect(targetOf("Gamma.ts")).toBe("Gamma");
			expect(targetOf("more — expand")).toBe("toggle");
		});

		it("labels a call with its own intent, never an earlier call's", () => {
			const out = render(
				[
					agent("Worker", {
						lastIntent: "Reading auth config",
						currentTool: "mcp__db_query",
						currentToolArgs: "SELECT 1",
						recentTools: [{ tool: "read", args: "auth.ts", intent: "Reading auth config", endMs: 1 }],
					}),
					agent("Between", {
						lastIntent: "Reading auth config",
						recentTools: [{ tool: "mcp__db_query", args: "SELECT 2", endMs: 2 }],
					}),
					agent("Intentful", {
						currentTool: "read",
						currentToolArgs: "auth.ts",
						currentToolIntent: "Checking the session cookie",
					}),
				],
				120,
				true,
			);
			expect(out).toContain("mcp__db_query: SELECT 1");
			expect(out).toContain("mcp__db_query: SELECT 2");
			expect(out).toContain("read: Checking the session cookie");
			expectSameRow(out, "Intentful:", "Checking the session cookie");
			expect(out).not.toContain("Reading auth config");
		});

		it("keeps the header and agent rows within the padded HUD width", () => {
			const sessions = [described(`Worker${"W".repeat(80)}`, "Every available column ".repeat(10))];
			for (const columns of [40, 60]) {
				// No wrapping: exactly the blank row, the header and one agent row.
				const rows = renderRaw(sessions, columns, { livePreview: true }).map(row => Bun.stripANSI(row));
				expect(rows).toHaveLength(3);
				expectFits(rows, columns);
			}
		});
	});
});

describe("InteractiveMode subagent observer UI sync", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession;
	let mode: InteractiveMode;
	let terminal: ModeTerminal;
	let eventBus: EventBus;

	beforeEach(async () => {
		resetSettingsForTest();
		tempDir = TempDir.createSync("pi-subagent-observer-");
		await Settings.init({ inMemory: true, cwd: tempDir.path(), overrides: { "startup.quiet": true } });
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		const modelRegistry = new ModelRegistry(authStorage);
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5")!;
		eventBus = new EventBus();
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings: Settings.isolated({ "startup.quiet": true }),
			modelRegistry,
		});
		terminal = createModeTerminal({ columns: 120, rows: 40, settings: session.settings });
		mode = new InteractiveMode(session, "test", undefined, undefined, undefined, eventBus, terminal.frame);
	});

	afterEach(async () => {
		// The terminal hand-back waits on a real timer.
		vi.useRealTimers();
		mode?.stop();
		await mode?.shell.stop();
		terminal?.dispose();
		await session?.dispose();
		authStorage?.close();
		tempDir?.removeSync();
		setSystemTime();
		vi.restoreAllMocks();
		setActiveTodoDescriptions([]);
		resetSettingsForTest();
	});

	it("routes both mounted title and activity rows to their own agent", async () => {
		cfgDisplaySubagentLivePreview.override(session.settings, true);
		cfgTuiMouse.override(session.settings, true);
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		const focus = vi.spyOn(mode, "focusAgentSession").mockResolvedValue();
		for (const [index, id] of ["Alpha", "Beta"].entries()) {
			const payload = makeProgressPayload(id, index, `Inspect ${id}`, true);
			eventBus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, {
				...payload,
				progress: { ...payload.progress, currentTool: "read", currentToolArgs: `${id}.ts` },
			});
		}
		for (const id of ["Alpha", "Beta"]) {
			const title = `${id}: Inspect ${id}`;
			const activity = `read: ${id}.ts`;
			await terminal.waitFor(rows => rows.some(row => row.includes(activity)));
			const rows = terminal.screen();
			const titleRow = rows.findIndex(row => row.includes(title));
			expect(titleRow).toBeGreaterThanOrEqual(0);
			expect(rows[titleRow + 1]).toContain(activity);
			for (const y of [titleRow, titleRow + 1]) {
				terminal.mouse({ x: 5, y });
				await terminal.waitFor(() => focus.mock.calls.length > 0);
				expect(focus.mock.calls).toEqual([[id]]);
				focus.mockClear();
			}
		}
	});

	it("renders tool lifecycle changes without waiting for the progress debounce", async () => {
		cfgDisplaySubagentLivePreview.override(session.settings, true);
		await start();
		const payload = makeProgressPayload("FastReader", 0, "Inspecting source", true);
		for (const args of ["package.json", "bun.lock"]) {
			eventBus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, {
				...payload,
				progress: { ...payload.progress, currentTool: "read", currentToolArgs: args, currentToolStartMs: 1 },
			});
			await Promise.resolve();
			expect(hudText()).toContain(`read: ${args}`);
		}
		eventBus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, {
			...payload,
			progress: { ...payload.progress, recentTools: [{ tool: "read", args: "bun.lock", endMs: 2 }] },
		});
		await Promise.resolve();
		expectSameRow(hudText(), symbol("status.success"), "read: bun.lock");
	});
	/** Init the mode with fake timers. */
	async function start(): Promise<void> {
		await mode.init({ suppressWelcomeIntro: true });
		vi.useFakeTimers();
	}

	/** Let the observer UI coalesce window elapse. */
	async function settle(): Promise<void> {
		await Promise.resolve();
		vi.advanceTimersByTime(100);
		await Promise.resolve();
	}

	async function emitProgress(payload: SubagentProgressPayload): Promise<void> {
		eventBus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, payload);
		await settle();
	}

	/** The pinned subagents HUD as the terminal draws it, its clock at the wall clock. */
	const hudText = (): string => screenOf(mode.hud.subagents).join("\n");
	const todoText = (): string[] => renderRows(() => TodoHud({ model: mode.hud.todo }));
	const checklistItems = (tree: DescribedNode | undefined) => {
		const all = (node: DescribedNode): DescribedNode[] => [node, ...(node.c ?? []).flatMap(all)];
		const checklist = tree && all(tree).find(node => node.k === "checklist");
		const phases = checklist?.p?.phases as { items: { text: string; status: string }[] }[] | undefined;
		return phases?.flatMap(phase => phase.items) ?? [];
	};

	it("coalesces a burst of progress observer changes into one HUD rebuild", async () => {
		await start();
		const rebuild = vi.spyOn(mode.hud.subagents.entries, "set");

		for (let index = 0; index < 6; index++) {
			eventBus.emit(
				TASK_SUBAGENT_PROGRESS_CHANNEL,
				makeProgressPayload(`BurstAgent${index}`, index, `Burst job ${index}`, true),
			);
		}
		await settle();

		const hud = hudText();
		expectSameRow(hud, "BurstAgent0", "Burst job 0");
		expectSameRow(hud, "BurstAgent5", "Burst job 5");
		expect(hud).not.toContain("more — expand");
		expect(rebuild).toHaveBeenCalledTimes(1);
	});

	it("does not repaint unchanged background progress after the HUD settles", async () => {
		await start();
		const payload = makeProgressPayload("Background", 0, "Compile", true);
		await emitProgress(payload);
		const settled = mode.hud.subagents.entries();
		for (let index = 0; index < 20; index++) {
			await emitProgress({ ...payload, progress: { ...payload.progress, durationMs: index + 1 } });
		}
		// Unchanged facts keep the same entries: nothing the HUD draws repaints.
		expect(mode.hud.subagents.entries()).toBe(settled);
		await emitProgress(makeProgressPayload("Background", 0, "Link", true));
		expect(hudText()).toContain("Link");
	});

	it("updates native checklist matches outside the terminal TODO window", async () => {
		cfgDisplayPinnedAgents.override(session.settings, "off");
		await mode.init({ suppressWelcomeIntro: true });
		const lastStatus = () =>
			checklistItems(describeNode(() => resolveChildren(StatusHud({ model: mode.hud.status }))()[0])).at(-1)?.status;
		const tasks = [
			"Inspect inputs",
			"Design interface",
			"Implement parser",
			"Check output",
			"Document settings",
			"Verify deployment",
		];
		mode.setTodos(
			tasks.map((content, index) => ({
				name: `Phase ${index + 1}`,
				tasks: [{ content, status: "pending" as const }],
			})),
		);
		expect(lastStatus()).toBe("pending");
		vi.useFakeTimers();
		await emitProgress(makeProgressPayload("Reviewer", 0, "Unrelated work", true));
		const terminalRows = todoText();
		expect(terminalRows.join("\n")).not.toContain("Verify deployment");

		await emitProgress(makeProgressPayload("Reviewer", 0, "Verify deployment", true));
		expect(todoText()).toEqual(terminalRows);
		expect(lastStatus()).toBe("active");
	});

	it("lights the transcript todo card's matching task after the sticky HUD auto-clears", async () => {
		cfgDisplayPinnedAgents.override(session.settings, "off");
		cfgTasksTodoClearDelay.override(session.settings, 0);
		await start();
		const target = "Verify transcript repaint";
		const contents = [...Array.from({ length: 10 }, (_, index) => `Inspect module ${index}`), target];
		const phasesWith = (status: "pending" | "completed"): TodoPhase[] => [
			{ name: "Review", tasks: contents.map(content => ({ content, status })) },
		];
		const closedPhases = phasesWith("completed");
		session.sessionManager.appendCustomEntry("user_todo_edit", { phases: closedPhases });
		session.setTodoPhases(closedPhases);
		mode.setTodos(closedPhases);
		vi.advanceTimersByTime(0);
		await session.settleInFlightMessagePersistence();
		await session.sessionManager.flush();
		expect(todoText()).toEqual([]);
		// The built-in todo tool draws the card (this session mounts no tools of its own).
		vi.spyOn(session, "hasBuiltInTool").mockImplementation(name => name === "todo");
		const card = mode.presentToolCall({
			name: "todo",
			args: { op: "init" },
			tool: undefined,
			id: "todo-1",
			cwd: "/",
		});
		card.setArgsComplete("todo-1");
		card.updateResult(
			{
				content: [{ type: "text", text: "ok" }],
				details: { op: "init", phases: phasesWith("pending"), storage: "session" },
			},
			false,
			"todo-1",
		);
		const targetStatus = () =>
			checklistItems(describeNode(() => card.block.node)).find(item => item.text === target)?.status;

		expect(targetStatus()).toBe("pending");
		await emitProgress(makeProgressPayload("Reviewer", 0, "Unrelated work", true));
		expect(targetStatus()).toBe("pending");
		await emitProgress(makeProgressPayload("Reviewer", 0, target, true));
		expect(targetStatus()).toBe("active");
		expect(todoText()).toEqual([]);
		expect(hudText()).toBe("");
		await emitProgress(makeProgressPayload("Reviewer", 0, "Unrelated work", true));
		expect(targetStatus()).toBe("pending");
	});

	it("rebuilds HUD immediately when badge setting changes", async () => {
		cfgDisplaySubagentLivePreview.override(session.settings, true);
		await start();
		await emitProgress({
			...makeProgressPayload("LongRunner", 0, "Long-running work", true),
			progress: makeProgress({
				id: "LongRunner",
				description: "Long-running work",
				task: "Long-running work",
				resolvedModel: "openai/gpt-5.6-sol",
			}),
		});
		expect(hudText()).not.toContain("openai/gpt-5.6-sol");
		cfgTaskShowResolvedModelBadge.override(session.settings, true);
		// Setting listeners coalesce per microtask; the rebuild lands before the next frame.
		await Promise.resolve();
		expect(hudText()).toContain("openai/gpt-5.6-sol");
	});

	it("applies an explicit HUD density change over click expansion", async () => {
		await start();
		for (let index = 0; index < 9; index++) {
			eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, makeLifecycle(`Override${index}`, index, `job ${index}`, true));
		}
		await settle();

		// A click on the expander row.
		mode.hud.subagents.onToggle?.();
		expect(hudText()).toContain("Override8");

		mode.applyPinnedAgentsSetting();
		expect(hudText()).not.toContain("Override8");
		expect(hudText()).toContain("more — expand");
	});

	it("hides a pinned agent's model badge without waiting for another progress update", async () => {
		cfgTaskShowResolvedModelBadge.override(session.settings, true);
		await start();
		const payload = makeProgressPayload("Reviewer", 0, "Review", true);
		await emitProgress({ ...payload, progress: { ...payload.progress, resolvedModelIdentity: "provider/model" } });
		expect(hudText()).toContain("provider/model");

		cfgTaskShowResolvedModelBadge.override(session.settings, false);
		await Promise.resolve();
		expect(hudText()).not.toContain("provider/model");
		expect(hudText()).toContain("Reviewer");
	});

	it("advances a quiet call's elapsed marker from the terminal clock and drops it for an identical new call", async () => {
		cfgDisplaySubagentLivePreview.override(session.settings, true);
		await start();
		setSystemTime(1_000_000);
		const payload = makeProgressPayload("Sleeper", 0, "Run sleep", true);
		const running = { ...payload.progress, currentTool: "bash", currentToolArgs: "sleep 40" };
		await emitProgress({ ...payload, progress: { ...running, currentToolStartMs: Date.now() - 20_000 } });
		const term = hudTerminal(mode.hud.subagents);
		try {
			const entries = mode.hud.subagents.entries();
			expect(term.screen().join("\n")).toContain("bash: sleep 40 · 20.1s");
			term.tick(1_000);
			expect(term.screen().join("\n")).toContain("bash: sleep 40 · 21.1s");
			expect(mode.hud.subagents.entries()).toBe(entries);
		} finally {
			term.dispose();
		}

		await emitProgress({ ...payload, progress: { ...running, currentToolStartMs: Date.now(), toolCount: 2 } });
		expect(hudText()).toContain("bash: sleep 40");
		expect(hudText()).not.toContain("bash: sleep 40 ·");
		vi.advanceTimersByTime(6_000);
		expect(hudText()).toContain("bash: sleep 40 ·");

		cfgDisplaySubagentLivePreview.override(session.settings, false);
		await Promise.resolve();
		expect(hudText()).not.toContain("bash: sleep 40");
		expect(hudText()).toContain("Sleeper");
	});
});
