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
	type ObservableSession,
	SessionObserverRegistry,
} from "@oh-my-pi/pi-coding-agent/task/session-observer-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { type AgentProgress } from "@oh-my-pi/pi-coding-agent/task/task-details";
import type { TodoPhase } from "@oh-my-pi/pi-coding-agent/tools/details/todo";
import { cfgTasksTodoClearDelay } from "@oh-my-pi/pi-coding-agent/tools/settings";
import {
	type SubagentLifecyclePayload,
	type SubagentProgressPayload,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
} from "@oh-my-pi/pi-coding-agent/task";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { createRoot, resolveChildren } from "@oh-my-pi/pi-tui";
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

import {
	cfgDisplayPinnedAgents,
	cfgDisplaySubagentLivePreview,
	cfgTuiMouse,
} from "@oh-my-pi/pi-coding-agent/modes/settings";
import { cfgTaskShowResolvedModelBadge } from "@oh-my-pi/pi-coding-agent/task/settings";

function makeSession(overrides: Partial<ObservableSession> & { id: string }): ObservableSession {
	return {
		kind: "subagent",
		label: overrides.id,
		status: "active",
		detached: true,
		lastUpdate: Date.now(),
		...overrides,
	};
}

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

describe("subagent HUD lines", () => {
	beforeAll(() => {
		initTheme();
	});

	describe("model badges", () => {
		beforeEach(async () => {
			resetSettingsForTest();
			await Settings.init({ inMemory: true, overrides: { "task.showResolvedModelBadge": true } });
		});

		afterEach(() => {
			resetSettingsForTest();
		});

		it("places thinking, model and optional advisor before the detached agent name", () => {
			const session = makeSession({
				id: "BadgeWorker",
				agent: "scout",
				description: "Inspect rendering",
				progress: makeProgress({
					id: "BadgeWorker",
					resolvedModel: "openai/gpt-5:high",
					resolvedModelIdentity: "openai/gpt-5",
					resolvedThinkingLevel: ThinkingLevel.High,
					advisor: true,
				}),
			});
			const out = render([session]);
			expect(out).toContain(
				`${thinkingLevelGlyph(symbol, "high")} openai/gpt-5 ${symbol("icon.advisor")} BadgeWorker`,
			);
			expect(out).toContain(`BadgeWorker ${symbol("format.bracketLeft")}scout${symbol("format.bracketRight")}`);
			expect(out).toContain(": Inspect rendering");

			session.progress = makeProgress({
				id: "BadgeWorker",
				resolvedModel: "openai/gpt-5:high",
				resolvedModelIdentity: "openai/gpt-5",
				resolvedThinkingLevel: ThinkingLevel.High,
				advisor: false,
			});
			const withoutAdvisor = render([session]);
			expect(withoutAdvisor).toContain("openai/gpt-5 BadgeWorker");
			expect(withoutAdvisor).not.toContain(symbol("icon.advisor"));
		});

		it("keeps metadata hidden when disabled or settings have not initialized", () => {
			const sessions = [
				makeSession({
					id: "HiddenBadge",
					description: "Inspect rendering",
					progress: makeProgress({
						id: "HiddenBadge",
						resolvedModel: "openai/gpt-5:high",
						resolvedModelIdentity: "openai/gpt-5",
						resolvedThinkingLevel: ThinkingLevel.High,
						advisor: true,
					}),
				}),
			];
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
				resolvedModel: `provider/${"shared-prefix-".repeat(8)}variant-z:high`,
				resolvedModelIdentity: `provider/${"shared-prefix-".repeat(8)}variant-z`,
				resolvedThinkingLevel: ThinkingLevel.High,
				advisor: true,
			};
			const sessions = [
				makeSession({
					id: "Description",
					description: "Inspect rendering ".repeat(20),
					progress: makeProgress({ id: "Description", ...metadata }),
				}),
				makeSession({
					id: "TaskPreview",
					progress: makeProgress({ id: "TaskPreview", task: "Inspect rendering ".repeat(20), ...metadata }),
				}),
			];
			const lines = render(sessions, 60).split("\n");
			for (const id of ["Description", "TaskPreview"]) {
				const row = lines.find(line => line.includes(id))!;
				expect(row).toContain(`variant-z ${symbol("icon.advisor")} ${id}`);
				expect(row.indexOf("variant-z")).toBeLessThan(row.indexOf(id));
				expect(row).not.toContain(":high");
			}
			for (const line of lines) {
				expect(Bun.stringWidth(line)).toBeLessThanOrEqual(60);
			}
		});

		it("reserves custom tree prefixes, outer indent and roles before optional details", () => {
			const symbols = currentTheme().symbols;
			const glyph = symbols.symbol.bind(symbols);
			const tree: Record<string, string> = { "tree.branch": "界├", "tree.last": "界界└", "tree.vertical": "界界│" };
			const custom = vi.spyOn(symbols, "symbol").mockImplementation(key => tree[key] ?? glyph(key));
			try {
				const sessions = [
					makeSession({
						id: `LongWorker${"界".repeat(30)}`,
						agent: `custom-role-${"extended-".repeat(10)}`,
						description: "Every available column ".repeat(10),
						progress: makeProgress({ id: "LongWorker", resolvedModelIdentity: "provider/model", advisor: true }),
					}),
					makeSession({ id: "ShortWorker", agent: "scout", description: "Every available column ".repeat(10) }),
				];
				for (const enabled of [true, false]) {
					cfgTaskShowResolvedModelBadge.override(Settings.instance, enabled);
					for (const width of [40, 120, 40]) {
						const rows = render(sessions, width).split("\n");
						expect(rows.find(row => row.includes("LongWorker"))).toStartWith("  界├ ");
						expect(rows.find(row => row.includes("ShortWorker"))).toStartWith("  界界└ ");
						for (const row of rows) expect(Bun.stringWidth(row)).toBeLessThanOrEqual(width);
						expect(rows.find(row => row.includes("LongWorker"))).toContain("LongWorker");
						expect(rows.find(row => row.includes("ShortWorker"))).toContain(
							`${glyph("format.bracketLeft")}scout${glyph("format.bracketRight")}`,
						);
					}
				}
			} finally {
				custom.mockRestore();
			}
		});

		it("preserves a legacy selector without inventing a thinking glyph", () => {
			const out = render([
				makeSession({
					id: "LegacyWorker",
					progress: makeProgress({ id: "LegacyWorker", resolvedModel: "custom/model:high" }),
				}),
			]);
			expect(out).toContain(`${symbol("status.running")} custom/model:high LegacyWorker`);
			expect(out).not.toContain(thinkingLevelGlyph(symbol, "high"));
		});
	});

	it("renders running subagents as Id: description under a Subagents header", () => {
		const out = render([
			makeSession({ id: "AuthLoader", description: "Refactoring the auth flow" }),
			makeSession({ id: "SchemaMigrator", description: "Migrating the users table" }),
		]);
		expect(out).toContain("Subagents");
		expectSameRow(out, "AuthLoader", "Refactoring the auth flow");
		expectSameRow(out, "SchemaMigrator", "Migrating the users table");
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
			makeSession({
				id: "Corpus",
				progress: makeProgress({
					id: "Corpus",
					task: `Complete assignment thoroughly:\n\n${assignment}`,
					assignment,
				}),
			}),
			makeSession({ id: "Bench", description: "Benchmark the shared build" }),
		]);
		expect(out).toContain("Subagents · 2 running");
		expect(out).toContain(`Corpus: ${assignment}`);
		expect(out).not.toContain("Complete assignment thoroughly");
	});

	it("strips terminal control sequences from the assignment preview", () => {
		const assignment = "\x1b]0;pwned\x07\x1b[2JAudit the corpus";
		const raw = renderRaw([
			makeSession({ id: "Corpus", progress: makeProgress({ id: "Corpus", task: assignment, assignment }) }),
		]).join("\n");
		expect(Bun.stripANSI(raw)).toContain("Audit the corpus");
		expect(raw).not.toContain("\x1b]0;");
		expect(raw).not.toContain("\x1b[2J");
	});

	it("shows a non-default role badge and hides descriptions that only echo the id", () => {
		const withRole = render([
			makeSession({
				id: "AuthLoader",
				agent: "scout",
				description: "Refactor the auth flow",
			}),
		]);
		expect(withRole).toContain("AuthLoader");
		expect(withRole).toMatch(/AuthLoader.*scout/);
		expect(withRole).toContain("Refactor the auth flow");

		const echoed = render([
			makeSession({
				id: "AuthLoader",
				agent: "scout",
				description: "AuthLoader",
			}),
		]);
		expect(echoed).toContain("AuthLoader");
		expect(echoed).toMatch(/AuthLoader.*scout/);
		expectDescriptionNotEchoed(echoed, "AuthLoader", "AuthLoader");

		const collision = render([
			makeSession({
				id: "AuthLoader-3",
				agent: "scout",
				description: "AuthLoader",
			}),
		]);
		expect(collision).toContain("AuthLoader-3");
		expect(collision).toMatch(/AuthLoader-3.*scout/);
		expectDescriptionNotEchoed(collision, "AuthLoader-3", "AuthLoader");

		const mixedCase = render([
			makeSession({
				id: "AuthLoader-3",
				agent: "scout",
				description: "authloader",
			}),
		]);
		expect(mixedCase).toContain("AuthLoader-3");
		expectDescriptionNotEchoed(mixedCase, "AuthLoader-3", "authloader");

		const defaultWorker = render([
			makeSession({ id: "SchemaMigrator", agent: "task", description: "Migrate users" }),
		]);
		expectSameRow(defaultWorker, "SchemaMigrator", "Migrate users");
		expect(defaultWorker).not.toMatch(/SchemaMigrator.*task/);
	});

	it("only shows active subagents and clears once everything finished", () => {
		const finishedStates = ["completed", "failed", "aborted"] as const;
		const sessions: ObservableSession[] = [
			{ id: "main", kind: "main", label: "Main Session", status: "active", lastUpdate: Date.now() },
			...finishedStates.map(status => makeSession({ id: `Done-${status}`, status, description: "old work" })),
		];
		expect(render(sessions)).toBe("");

		const out = render([...sessions, makeSession({ id: "StillRunning", description: "live work" })]);
		expectSameRow(out, "StillRunning", "live work");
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
		const eventBus = new EventBus();
		const registry = new SessionObserverRegistry();
		registry.subscribeToEventBus(eventBus, eventBus);

		eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, makeLifecycle("Detached", 0, "background work", true));
		eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, makeLifecycle("Inline", 1, "sync work"));
		eventBus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, makeProgressPayload("FromProgress", 2, "background work", true));

		const out = render(registry.getSessions());
		expectSameRow(out, "Detached", "background work");
		expectSameRow(out, "FromProgress", "background work");
		expect(out).not.toContain("Inline");
	});

	it("renders nested ids as a breadcrumb and truncates long descriptions to the viewport", () => {
		const out = render([makeSession({ id: "Anna.Bob", description: `start ${"x".repeat(300)} end` })], 60);
		expectSameRow(out, "Anna>Bob", "start");
		expect(out).not.toContain("end");
		for (const line of out.split("\n")) {
			expect(Bun.stringWidth(line)).toBeLessThanOrEqual(60);
		}
	});

	it("dedupes frames dual-published on the session bus and the shared bus", () => {
		const eventBus = new EventBus();
		const registry = new SessionObserverRegistry();
		registry.subscribeToEventBus(eventBus, eventBus);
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
		const eventBus = new EventBus();
		const registry = new SessionObserverRegistry();
		registry.subscribeToEventBus(eventBus, eventBus);
		const activeIds = () =>
			registry
				.getSessions()
				.filter(session => session.kind === "subagent" && session.status === "active")
				.map(session => session.id);

		eventBus.emit(
			TASK_SUBAGENT_LIFECYCLE_CHANNEL,
			makeLifecycle("BlastRadius", 1, "Survey id-keyed downstream consumers"),
		);
		eventBus.emit(
			TASK_SUBAGENT_LIFECYCLE_CHANNEL,
			makeLifecycle("SelectorSurfaces", 0, "Map model-selector resolution surfaces"),
		);
		eventBus.emit(
			TASK_SUBAGENT_LIFECYCLE_CHANNEL,
			makeLifecycle("VariantsSurvey", 2, "Survey tier-variant ids across catalog"),
		);

		expect(activeIds()).toEqual(["SelectorSurfaces", "BlastRadius", "VariantsSurvey"]);

		eventBus.emit(
			TASK_SUBAGENT_PROGRESS_CHANNEL,
			makeProgressPayload("VariantsSurvey", 2, "Survey tier-variant ids across catalog"),
		);
		eventBus.emit(
			TASK_SUBAGENT_PROGRESS_CHANNEL,
			makeProgressPayload("BlastRadius", 1, "Survey id-keyed downstream consumers"),
		);

		expect(activeIds()).toEqual(["SelectorSurfaces", "BlastRadius", "VariantsSurvey"]);
	});

	it("renders every live agent when expanded, with a collapse row", () => {
		const active = Array.from({ length: 10 }, (_, index) =>
			makeSession({
				id: `Worker${index}`,
				description: `job ${index}`,
			}),
		);

		const out = Bun.stripANSI(renderRaw(active, 120, { expanded: true }).join("\n"));

		for (const session of active) {
			expect(out).toContain(`${session.id}: ${session.description}`);
		}
		expect(out).not.toContain("more — expand");
		expect(out).toContain("show less");
	});

	it("renders the first eight active detached subagents and summarizes the rest", () => {
		const active = Array.from({ length: 10 }, (_, index) =>
			makeSession({
				id: `Worker${index}`,
				description: `job ${index}`,
			}),
		);

		const out = render(active, 120);
		for (const session of active.slice(0, 8)) {
			expectSameRow(out, session.id, session.description!);
		}
		for (const session of active.slice(8)) {
			expect(out.split("\n").some(line => line.includes(session.id) && line.includes(session.description!))).toBe(
				false,
			);
		}
		expect(out).toContain("2 more — expand");
	});
	describe("live preview", () => {
		afterEach(() => {
			vi.restoreAllMocks();
		});

		it("shows the current tool call only when enabled", () => {
			const sessions = [
				makeSession({
					id: "AuthLoader",
					description: "Refactoring the auth flow",
					progress: makeProgress({
						id: "AuthLoader",
						currentTool: "read",
						currentToolArgs: "src/auth.ts:50-100",
					}),
				}),
			];
			expect(render(sessions)).not.toContain("read: src/auth.ts:50-100");
			const out = render(sessions, 120, true);
			expect(out).toContain("AuthLoader: Refactoring the auth flow");
			expect(out).toContain("read: src/auth.ts:50-100");
		});

		it("falls back to the most recent tool when idle between calls", () => {
			const out = render(
				[
					makeSession({
						id: "Worker",
						progress: makeProgress({
							id: "Worker",
							recentTools: [{ tool: "grep", args: "renderSubagentHudLines", endMs: Date.now() }],
						}),
					}),
				],
				120,
				true,
			);
			expect(out).toContain("grep: renderSubagentHudLines");
		});

		it("follows the call the model is still writing until it runs, over the last finished one", () => {
			const writing = { kind: "call", tool: "write", args: "tests/test_norm.py", argsKey: "path" } as const;
			const row = (overrides: Partial<AgentProgress>) =>
				render(
					[
						makeSession({
							id: "Writer",
							progress: makeProgress({
								id: "Writer",
								recentTools: [{ tool: "edit", args: "src/norm.py", argsKey: "path", endMs: 1 }],
								...overrides,
							}),
						}),
					],
					120,
					true,
				)
					.split("\n")
					.at(-1);
			const done = symbol("status.success");
			// Not yet run, so not marked with how it ended.
			expect(row({ streaming: writing })).toEndWith(`${symbol("tree.hook")} write: tests/test_norm.py`);
			expect(row({ streaming: { ...writing, intent: "Write the norm test" } })).toContain(
				"write: Write the norm test",
			);
			expect(row({ currentTool: "bash", currentToolArgs: "bun test", streaming: writing })).toContain(
				"bash: bun test",
			);
			// Reasoning and prose are not calls: the row keeps the last one.
			expect(row({ streaming: { kind: "thinking" } })).toContain(`${done} edit: src/norm.py`);
		});

		it("adds an elapsed marker to long-running calls and stays within the viewport", () => {
			const columns = 120;
			const out = render(
				[
					makeSession({
						id: "Builder",
						progress: makeProgress({
							id: "Builder",
							currentTool: "bash",
							currentToolArgs: "npm test",
							currentToolStartMs: Date.now() - 10_000,
						}),
					}),
				],
				columns,
				true,
			);
			const toolRow = out.split("\n").find(line => line.includes("bash: npm test"));
			expect(toolRow).toMatch(/\d+s$/);
			for (const line of out.split("\n")) {
				expect(Bun.stringWidth(line)).toBeLessThanOrEqual(columns);
			}
		});

		it("shortens long tool details to the viewport", () => {
			const columns = 60;
			const out = render(
				[
					makeSession({
						id: "Reader",
						progress: makeProgress({
							id: "Reader",
							currentTool: "read",
							currentToolArgs: "x".repeat(300),
							currentToolStartMs: Date.now() - 10_000,
						}),
					}),
				],
				columns,
				true,
			);
			expect(out).toContain("read: xxxxxxxx");
			for (const line of out.split("\n")) {
				expect(Bun.stringWidth(line)).toBeLessThanOrEqual(columns);
			}
		});
		it("shortens home-directory paths in preview details", () => {
			const homeFile = `${os.homedir()}/.ssh/config`;
			const out = render(
				[
					makeSession({
						id: "Reader",
						progress: makeProgress({
							id: "Reader",
							currentTool: "read",
							currentToolArgs: `cat ${homeFile}`,
						}),
					}),
				],
				120,
				true,
			);
			expect(out).toContain("cat ~/.ssh/config");
			expect(out).not.toContain(os.homedir());
		});

		it("shortens a path argument by its key but keeps a literal search pattern as written", () => {
			// A fixed home: the detail is capped at 40 columns, which would cut the literal pattern under a long HOME.
			vi.spyOn(os, "homedir").mockReturnValue(path.join(path.sep, "home", "tester"));
			const homeFile = `${os.homedir()}/.ssh/config`;
			const preview = (key: string) =>
				render(
					[
						makeSession({
							id: "Reader",
							progress: makeProgress({
								id: "Reader",
								currentTool: "grep",
								currentToolArgs: homeFile,
								currentToolArgsKey: key,
							}),
						}),
					],
					200,
					true,
				);
			expect(preview("path")).toContain("~/.ssh/config");
			expect(preview("path")).not.toContain(os.homedir());
			// A search pattern that names a home path must still show what was searched.
			expect(preview("pattern")).toContain(homeFile);
		});

		it("marks the last completed call with how it ended while idle between calls", () => {
			const rowFor = (isError: boolean) =>
				render(
					[
						makeSession({
							id: "Worker",
							progress: makeProgress({
								id: "Worker",
								recentTools: [{ tool: "read", args: "a.ts", argsKey: "path", isError, endMs: Date.now() }],
							}),
						}),
					],
					120,
					true,
				)
					.split("\n")
					.find(line => line.includes("read: a.ts"));
			const success = symbol("status.success");
			const error = symbol("status.error");
			expect(rowFor(false)).toContain(`${success} read: a.ts`);
			expect(rowFor(true)).toContain(`${error} read: a.ts`);
			expect(rowFor(false)).not.toContain(error);
		});

		it("keeps the elapsed marker with a very long tool name at a narrow width", () => {
			const columns = 40;
			const out = render(
				[
					makeSession({
						id: "Mcp",
						progress: makeProgress({
							id: "Mcp",
							currentTool: `mcp__tool_${"x".repeat(120)}`,
							currentToolArgs: "some detail that cannot fit",
							currentToolStartMs: Date.now() - 20_000,
						}),
					}),
				],
				columns,
				true,
			);
			const toolRow = out.split("\n").find(line => line.includes("mcp__tool_"));
			expect(toolRow).toBeDefined();
			expect(toolRow).toMatch(/\d+s$/);
			for (const line of out.split("\n")) {
				expect(Bun.stringWidth(line)).toBeLessThanOrEqual(columns);
			}
		});

		it("fits every rendered component row within the viewport without wrapping the elapsed marker", () => {
			const sessions = [
				makeSession({
					id: "Builder",
					description: "Narrow build",
					progress: makeProgress({
						id: "Builder",
						currentTool: "bash",
						currentToolArgs: `cat ${os.homedir()}/.ssh/config`,
						currentToolStartMs: Date.now() - 10_000,
					}),
				}),
				makeSession({
					id: "Reader",
					progress: makeProgress({
						id: "Reader",
						currentTool: "read",
						currentToolArgs: "x".repeat(300),
						currentToolStartMs: Date.now() - 12_000,
					}),
				}),
			];
			for (const columns of [60, 120]) {
				const rows = render(sessions, columns, true).split("\n");
				for (const row of rows) {
					expect(Bun.stringWidth(row)).toBeLessThanOrEqual(columns);
				}
				const elapsedRows = rows.filter(row => /\d+s/.test(row));
				expect(elapsedRows.length).toBeGreaterThan(0);
				for (const row of elapsedRows) {
					expect(row).toMatch(/bash|read/);
				}
			}
		});

		it("routes clicks on a preview row to its agent and keeps later rows and the expander aligned", () => {
			const sessions = ["Alpha", "Beta", "Gamma", "Delta", "E5", "F6", "G7", "H8", "I9", "J10"].map(id =>
				makeSession({ id, progress: makeProgress({ id, currentTool: "read", currentToolArgs: `${id}.ts` }) }),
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
					makeSession({
						id: "Worker",
						progress: makeProgress({
							id: "Worker",
							lastIntent: "Reading auth config",
							currentTool: "mcp__db_query",
							currentToolArgs: "SELECT 1",
							recentTools: [{ tool: "read", args: "auth.ts", intent: "Reading auth config", endMs: 1 }],
						}),
					}),
					makeSession({
						id: "Between",
						progress: makeProgress({
							id: "Between",
							lastIntent: "Reading auth config",
							recentTools: [{ tool: "mcp__db_query", args: "SELECT 2", endMs: 2 }],
						}),
					}),
					makeSession({
						id: "Intentful",
						progress: makeProgress({
							id: "Intentful",
							currentTool: "read",
							currentToolArgs: "auth.ts",
							currentToolIntent: "Checking the session cookie",
						}),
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
			const sessions = [
				makeSession({ id: `Worker${"W".repeat(80)}`, description: "Every available column ".repeat(10) }),
			];
			for (const columns of [40, 60]) {
				// No wrapping: exactly the blank row, the header and one agent row.
				const rows = renderRaw(sessions, columns, { livePreview: true });
				expect(rows).toHaveLength(3);
				for (const row of rows) expect(Bun.stringWidth(Bun.stripANSI(row))).toBeLessThanOrEqual(columns);
			}
		});
	});
});

describe("subagent HUD click rows", () => {
	beforeAll(() => {
		initTheme();
	});

	it("maps item rows to session ids and chrome rows nowhere", () => {
		const { rows, targets } = clickTargets(hudModel([makeSession({ id: "Alpha" }), makeSession({ id: "Beta" })]));
		expect(rows[2]).toContain("Alpha");
		expect(rows[3]).toContain("Beta");
		expect(targets).toEqual([undefined, undefined, "Alpha", "Beta"]);
	});

	it("resolves the expander row to the toggle", () => {
		const sessions = Array.from({ length: 9 }, (_, i) => makeSession({ id: `Worker${i}` }));
		const { rows, targets } = clickTargets(hudModel(sessions));
		const expander = rows.findIndex(row => row.includes("more — expand"));
		expect(targets[expander]).toBe("toggle");
		expect(targets[expander - 1]).toBe("Worker7");
	});
});

describe("InteractiveMode subagent observer UI sync", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession;
	let mode: InteractiveMode;
	let terminal: ModeTerminal;
	let eventBus: EventBus;

	beforeAll(() => {
		initTheme();
	});

	beforeEach(async () => {
		resetSettingsForTest();
		tempDir = TempDir.createSync("@pi-subagent-observer-");
		await Settings.init({
			inMemory: true,
			cwd: tempDir.path(),
			overrides: { "startup.quiet": true },
		});
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		const modelRegistry = new ModelRegistry(authStorage);
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 to exist in registry");

		eventBus = new EventBus();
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
			settings: Settings.isolated({ "startup.quiet": true }),
			modelRegistry,
		});
		terminal = createModeTerminal({ columns: 120, rows: 40, settings: session.settings });
		mode = new InteractiveMode(session, "test", undefined, undefined, undefined, eventBus, terminal.frame);
	});

	afterEach(async () => {
		vi.useRealTimers();
		setSystemTime();
		mode?.stop();
		await mode?.shell.stop();
		terminal?.dispose();
		await session?.dispose();
		authStorage?.close();
		tempDir?.removeSync();
		vi.restoreAllMocks();
		setActiveTodoDescriptions([]);
		resetSettingsForTest();
	});

	const todoText = (): string[] => renderRows(() => TodoHud({ model: mode.hud.todo }));
	const hudText = (): string => {
		const term = hudTerminal(mode.hud.subagents);
		try {
			return term.screen().join("\n");
		} finally {
			term.dispose();
		}
	};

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
		await mode.init({ suppressWelcomeIntro: true });
		vi.useFakeTimers();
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

	it("coalesces a burst of progress observer changes into one HUD rebuild", async () => {
		await mode.init({ suppressWelcomeIntro: true });
		const rebuild = vi.spyOn(mode.hud.subagents.entries, "set");
		vi.useFakeTimers();

		for (let index = 0; index < 6; index++) {
			eventBus.emit(
				TASK_SUBAGENT_PROGRESS_CHANNEL,
				makeProgressPayload(`BurstAgent${index}`, index, `Burst job ${index}`, true),
			);
		}

		await Promise.resolve();
		vi.runAllTimers();
		await Promise.resolve();

		const hud = hudText();
		expectSameRow(hud, "BurstAgent0", "Burst job 0");
		expectSameRow(hud, "BurstAgent5", "Burst job 5");
		expect(hud).not.toContain("more — expand");
		expect(rebuild).toHaveBeenCalledTimes(1);
	});

	it("does not repaint unchanged background progress after the HUD settles", async () => {
		await mode.init({ suppressWelcomeIntro: true });
		vi.useFakeTimers();
		const payload = makeProgressPayload("Background", 0, "Compile", true);
		eventBus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, payload);
		await Promise.resolve();
		vi.runAllTimers();
		await Promise.resolve();
		const settled = mode.hud.subagents.entries();
		for (let index = 0; index < 20; index++) {
			eventBus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, {
				...payload,
				progress: { ...payload.progress, durationMs: index + 1 },
			});
			await Promise.resolve();
			vi.runAllTimers();
			await Promise.resolve();
		}
		// Unchanged facts keep the same entries: nothing the HUD draws repaints.
		expect(mode.hud.subagents.entries()).toBe(settled);
		eventBus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, makeProgressPayload("Background", 0, "Link", true));
		await Promise.resolve();
		vi.runAllTimers();
		await Promise.resolve();
		expect(hudText()).toContain("Link");
	});

	it("updates native checklist matches outside the terminal TODO window", async () => {
		cfgDisplayPinnedAgents.override(session.settings, "off");
		await mode.init({ suppressWelcomeIntro: true });
		const checklistStatus = (): unknown => {
			const tree = createRoot(dispose => {
				try {
					const [root] = resolveChildren(StatusHud({ model: mode.hud.status }))();
					return root ? (describeTree(root, staticEnvironment(currentTheme())) as DescribedNode) : undefined;
				} finally {
					dispose();
				}
			});
			const checklist = (tree?.c ?? []).find(child => child.k === "checklist");
			const phases = checklist?.p?.phases as { items: { status: string }[] }[] | undefined;
			return phases?.[5]?.items[0]?.status;
		};
		mode.setTodos(
			[
				"Inspect inputs",
				"Design interface",
				"Implement parser",
				"Check output",
				"Document settings",
				"Verify deployment",
			].map((content, index) => ({
				name: `Phase ${index + 1}`,
				tasks: [{ content, status: "pending" as const }],
			})),
		);
		expect(checklistStatus()).toBe("pending");
		vi.useFakeTimers();
		eventBus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, makeProgressPayload("Reviewer", 0, "Unrelated work", true));
		await Promise.resolve();
		vi.advanceTimersByTime(100);
		const terminalRows = todoText();
		expect(terminalRows.join("\n")).not.toContain("Verify deployment");

		eventBus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, makeProgressPayload("Reviewer", 0, "Verify deployment", true));
		await Promise.resolve();
		vi.advanceTimersByTime(100);
		expect(todoText()).toEqual(terminalRows);
		expect(checklistStatus()).toBe("active");
	});

	it("lights the transcript todo card's matching task after the sticky HUD auto-clears", async () => {
		cfgDisplayPinnedAgents.override(session.settings, "off");
		cfgTasksTodoClearDelay.override(session.settings, 0);
		await mode.init({ suppressWelcomeIntro: true });
		vi.useFakeTimers();
		const target = "Verify transcript repaint";
		const transcriptPhases: TodoPhase[] = [
			{
				name: "Review",
				tasks: [...Array.from({ length: 10 }, (_, index) => `Inspect module ${index}`), target].map(content => ({
					content,
					status: "pending",
				})),
			},
		];
		const closedPhases: TodoPhase[] = transcriptPhases.map(phase => ({
			...phase,
			tasks: phase.tasks.map(task => ({ ...task, status: "completed" })),
		}));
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
				details: { op: "init", phases: transcriptPhases, storage: "session" },
			},
			false,
			"todo-1",
		);
		/** The card's status for the target task. */
		const targetStatus = (): unknown => {
			const tree = createRoot(dispose => {
				try {
					return describeTree(card.block.node, staticEnvironment(currentTheme())) as DescribedNode;
				} finally {
					dispose();
				}
			});
			const all = (node: DescribedNode): DescribedNode[] => [node, ...(node.c ?? []).flatMap(all)];
			const checklist = all(tree).find(node => node.k === "checklist");
			const phases = checklist?.p?.phases as { items: { text: string; status: string }[] }[] | undefined;
			return phases?.flatMap(phase => phase.items).find(item => item.text === target)?.status;
		};
		expect(targetStatus()).toBe("pending");
		eventBus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, makeProgressPayload("Reviewer", 0, "Unrelated work", true));
		await Promise.resolve();
		vi.advanceTimersByTime(100);
		expect(targetStatus()).toBe("pending");

		eventBus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, makeProgressPayload("Reviewer", 0, target, true));
		await Promise.resolve();
		vi.advanceTimersByTime(100);
		expect(targetStatus()).toBe("active");
		expect(todoText()).toEqual([]);
		expect(hudText()).toBe("");

		eventBus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, makeProgressPayload("Reviewer", 0, "Unrelated work", true));
		await Promise.resolve();
		vi.advanceTimersByTime(100);
		expect(targetStatus()).toBe("pending");
	});

	it("rebuilds HUD immediately when badge setting changes", async () => {
		cfgDisplaySubagentLivePreview.override(session.settings, true);
		await mode.init({ suppressWelcomeIntro: true });
		eventBus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, {
			...makeProgressPayload("LongRunner", 0, "Long-running work", true),
			progress: makeProgress({
				id: "LongRunner",
				description: "Long-running work",
				task: "Long-running work",
				resolvedModel: "openai/gpt-5.6-sol",
			}),
		});
		vi.useFakeTimers();
		await Promise.resolve();
		vi.runAllTimers();
		await Promise.resolve();
		expect(hudText()).not.toContain("openai/gpt-5.6-sol");
		cfgTaskShowResolvedModelBadge.override(session.settings, true);
		// Setting listeners coalesce per microtask; the rebuild lands before the next frame.
		await Promise.resolve();
		expect(hudText()).toContain("openai/gpt-5.6-sol");
	});

	it("applies an explicit HUD density change over click expansion", async () => {
		await mode.init({ suppressWelcomeIntro: true });
		vi.useFakeTimers();
		for (let index = 0; index < 9; index++) {
			eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, makeLifecycle(`Override${index}`, index, `job ${index}`, true));
		}
		await Promise.resolve();
		vi.advanceTimersByTime(100);

		// A click on the expander row.
		mode.hud.subagents.onToggle?.();
		expect(hudText()).toContain("Override8");

		mode.applyPinnedAgentsSetting();
		expect(hudText()).not.toContain("Override8");
		expect(hudText()).toContain("more — expand");
	});

	it("advances a quiet call's elapsed marker from the terminal clock, without rebuilding the HUD", async () => {
		cfgDisplaySubagentLivePreview.override(session.settings, true);
		await mode.init({ suppressWelcomeIntro: true });
		vi.useFakeTimers();
		setSystemTime(1_000_000);
		const payload = makeProgressPayload("Sleeper", 0, "Run sleep", true);
		payload.progress = {
			...payload.progress,
			currentTool: "bash",
			currentToolArgs: "sleep 40",
			currentToolStartMs: 1_000_000 - 20_000,
		};
		eventBus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, payload);
		await Promise.resolve();
		vi.advanceTimersByTime(100); // observer UI coalesce window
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
	});

	it("drops the elapsed marker for an identical new call", async () => {
		cfgDisplaySubagentLivePreview.override(session.settings, true);
		await mode.init({ suppressWelcomeIntro: true });
		vi.useFakeTimers();
		setSystemTime(1_000_000);
		const payload = makeProgressPayload("Builder", 0, "Build", true);
		payload.progress = {
			...payload.progress,
			currentTool: "bash",
			currentToolArgs: "build it",
			currentToolStartMs: Date.now(),
		};
		eventBus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, payload);
		await Promise.resolve();
		vi.advanceTimersByTime(100);
		expect(hudText()).toContain("bash: build it");
		expect(hudText()).not.toContain("bash: build it ·");

		vi.advanceTimersByTime(6_000);
		expect(hudText()).toContain("bash: build it ·");
		eventBus.emit(TASK_SUBAGENT_PROGRESS_CHANNEL, {
			...payload,
			progress: { ...payload.progress, currentToolStartMs: Date.now(), toolCount: 2 },
		});
		await Promise.resolve();
		vi.advanceTimersByTime(100);
		expect(hudText()).toContain("bash: build it");
		expect(hudText()).not.toContain("bash: build it ·");
	});
});
