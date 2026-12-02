import { describe, expect, test, vi } from "bun:test";
import * as os from "node:os";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { thinkingLevelGlyph } from "../../../src/ui/tools/agent-common";
import { NestedTaskResults } from "../../../src/ui/tools/task";
import { isFeedModelBadgeEnabled, setFeedModelBadgeEnabled } from "../../../src/utils/render-utils";
import type { AgentProgress, SingleResult, TaskToolDetails } from "../../../src/task/task-details";
import "../../../src/ui/styles";
import "../../../src/ui/tools";
import { ToolBlock, ToolCall } from "../../../src/ui/transcript/tool-block";

function progress(overrides?: Partial<AgentProgress>): AgentProgress {
	return {
		index: 0,
		id: "Worker",
		agent: "task",
		agentSource: "bundled",
		status: "running",
		task: "check output",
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

function result(overrides?: Partial<SingleResult>): SingleResult {
	return {
		index: 0,
		id: "Worker",
		agent: "task",
		agentSource: "bundled",
		task: "check output",
		exitCode: 0,
		output: "done",
		stderr: "",
		truncated: false,
		durationMs: 1,
		tokens: 0,
		requests: 1,
		...overrides,
	};
}

function snapshot(overrides: Partial<TaskToolDetails>): TaskToolDetails {
	return { projectAgentsDir: null, results: [], totalDurationMs: 1, ...overrides };
}

const theme = corpusEnvironment("dark").theme();
const symbol = (key: string) => theme.symbols.symbol(key);
const badge = (text: string) => `${symbol("format.bracketLeft")}${text}${symbol("format.bracketRight")}`;

function mount(columns: number, rows: number) {
	const call = new ToolCall({
		id: "task",
		name: "task",
		now: () => 10_000,
		args: { agent: "scout", task: "# Target\nRetain the task brief." },
	});
	call.setExecutionStarted();
	const term = createTestTerminal(() => ({ main: ToolBlock({ call }) }), { columns, rows, theme });
	return {
		term,
		call,
		update(details: TaskToolDetails | undefined, partial = true, text = "Task result", isError = false): string[] {
			call.updateResult({ content: [{ type: "text", text }], details, isError }, partial);
			term.render();
			return term.screen().filter(row => row.trim());
		},
	};
}

function output(count: number, extras: string[] = []): AgentProgress {
	return progress({
		recentOutput: [...Array.from({ length: count }, (_, i) => `row-${i + 1};`), ...extras].reverse(),
	});
}

const shownOutput = (rows: readonly string[]): string[] => rows.flatMap(row => row.match(/row-\d+;/g) ?? []);

describe("terminal task card progress", () => {
	test("reuses the same card across height-only resizes and keeps the newest lines", () => {
		const { call, term, update } = mount(120, 40);
		try {
			call.setExpanded(true);
			const tall = update(snapshot({ progress: [output(8)] }));
			expect(shownOutput(tall)).toEqual(Array.from({ length: 8 }, (_, i) => `row-${i + 1};`));
			expect(tall.join("\n")).not.toContain("earlier");
			term.resize(120, 24);
			const short = term.screen();
			expect(shownOutput(short)).toEqual(["row-4;", "row-5;", "row-6;", "row-7;", "row-8;"]);
			expect(short.join("\n")).toContain("… (3 earlier lines, showing 5 of 8)");
			term.resize(120, 40);
			expect(shownOutput(term.screen())).toEqual(shownOutput(tall));
		} finally {
			term.dispose();
		}
	});

	test.each([30, 40, 120])("keeps the counter on one row at %i columns as digits grow", width => {
		const { call, term, update } = mount(width, 24);
		try {
			call.setExpanded(true);
			const small = update(snapshot({ progress: [output(40)] }));
			const large = update(snapshot({ progress: [output(4_000)] }));
			expect(small.filter(row => row.includes("earlier"))).toHaveLength(1);
			expect(large.filter(row => row.includes("earlier"))).toHaveLength(1);
			expect(large).toHaveLength(small.length);
			expect(shownOutput(large)).toEqual(["row-3996;", "row-3997;", "row-3998;", "row-3999;", "row-4000;"]);
		} finally {
			term.dispose();
		}
	});

	test("filters trailing runner notices and sanitizes live and settled output", () => {
		const { call, term, update } = mount(100, 40);
		try {
			const frame = snapshot({
				progress: [
					output(4, [
						"raw\rprompt",
						"safe after \x1b[2Kclear",
						"Wall time: 0.03 seconds",
						"[raw output: local://123.log]",
						"Command exited with code 0",
					]),
				],
			});
			expect(shownOutput(update(frame))).toEqual([]);
			call.setExpanded(true);
			const live = update(frame).join("\n");
			expect(live).toContain("rawprompt");
			expect(live).toContain("safe after clear");
			expect(live).not.toMatch(/Wall time|raw output:|Command exited/);
			const settled = update(
				snapshot({
					results: [
						result({
							id: "Final\x1b[2KAgent",
							description: "description\rtext",
							aborted: true,
							abortReason: "aborted \x1b[2Kreason",
							output: JSON.stringify({ "\x1b[2Kkey": "safe value" }),
						}),
					],
				}),
				false,
			).join("\n");
			for (const marker of ["FinalAgent", "descriptiontext", "aborted reason", "key", "safe value"])
				expect(settled).toContain(marker);
		} finally {
			term.dispose();
		}
	});

	test("retains the routing note when an async progress row completes", () => {
		const { term, update } = mount(100, 40);
		try {
			const rows = update(
				snapshot({
					async: { state: "running", jobId: "task-job", type: "task" },
					progress: [progress({ status: "completed", resolvedModelRoute: "test pool (quota)" })],
				}),
			);
			expect(rows.join("\n")).toContain("routed: test pool (quota)");
		} finally {
			term.dispose();
		}
	});

	test.each(["in flight", "settled"] as const)("expands all nested agents after showing the %s shortlist", kind => {
		const { call, term, update } = mount(120, 60);
		try {
			const ids = Array.from({ length: 6 }, (_, i) => `Child${i + 1}`);
			const frame =
				kind === "in flight"
					? snapshot({
							progress: [
								progress({
									inflightTaskDetails: snapshot({ progress: ids.map((id, index) => progress({ id, index })) }),
								}),
							],
						})
					: snapshot({
							results: [
								result({
									extractedToolData: {
										task: [
											snapshot({
												results: ids.map((id, index) =>
													result({ id, index, durationMs: index + 1, exitCode: index === 5 ? 1 : 0 }),
												),
											}),
										],
									},
								}),
							],
						});
			const folded = update(frame, kind === "in flight").join("\n");
			const visible = ids.filter(id => folded.includes(id));
			expect(folded).toContain("2 more agents");
			if (kind === "in flight") expect(visible).toEqual(ids.slice(2));
			else {
				expect(visible).toHaveLength(4);
				expect(visible).toContain("Child6");
			}
			call.setExpanded(true);
			term.render();
			const expanded = term.screen().join("\n");
			expect(ids.filter(id => expanded.includes(id))).toEqual(ids);
			expect(expanded).not.toContain("more agents");
		} finally {
			term.dispose();
		}
	});
});

describe("task card headings and task details", () => {
	test("shortens paths without rewriting grep patterns, and never shows the prior call's intent", () => {
		const home = vi.spyOn(os, "homedir").mockReturnValue("/home/test");
		const { term, update } = mount(120, 45);
		try {
			const path = `${os.homedir()}/private/file`;
			const displays: [Partial<AgentProgress>, string][] = [
				[{ currentTool: "read", currentToolArgs: path, currentToolArgsKey: "file_path" }, "read: ~/private/file"],
				[{ recentTools: [{ tool: "read", args: path, argsKey: "path", endMs: 1 }] }, "read: ~/private/file"],
				[
					{ currentTool: "bash", currentToolArgs: `cat <${path}`, currentToolArgsKey: "command" },
					"bash: cat <~/private/file",
				],
				[{ currentTool: "grep", currentToolArgs: path, currentToolArgsKey: "pattern" }, `grep: ${path}`],
				[{ currentTool: "read", currentToolArgs: path }, "read: ~/private/file"],
			];
			for (const [frame, label] of displays) {
				const rows = update(snapshot({ progress: [progress(frame)] })).join("\n");
				expect(rows).toContain(label);
				if (!label.includes(path)) expect(rows).not.toContain(path);
			}
			const recentTools = [{ tool: "read", args: path, intent: `Reading ${path}`, endMs: 1 }];
			const idle = update(snapshot({ progress: [progress({ recentTools })] })).join("\n");
			expect(idle).toContain("read: Reading ~/private/file");
			const running = update(
				snapshot({
					progress: [
						progress({
							recentTools,
							currentTool: "grep",
							currentToolArgs: "needle",
							currentToolIntent: "Searching current input",
						}),
					],
				}),
			).join("\n");
			expect(running).toContain("grep: Searching current input");
			expect(running).not.toContain("Reading ~/private/file");
		} finally {
			home.mockRestore();
			term.dispose();
		}
	});

	test("keeps the dispatch and worker glyphs still while changing actual worker state", () => {
		const { call, term, update } = mount(120, 40);
		try {
			const id = "StaticWorker";
			const current = progress({
				id,
				agent: "sonic",
				description: "Inspect\tboundaries",
				stage: "checking\t\u001b[31moutput",
			});
			const pending = update(snapshot({ progress: [{ ...current, status: "pending" }] }));
			expect(pending.find(row => row.includes(id))).toContain(`${symbol("status.pending")} ${id}`);
			expect(pending.join("\n")).not.toContain("checking");
			const running = update(snapshot({ progress: [current, progress({ id: "PlainWorker", index: 1 })] }));
			expect(running[0]).toContain(`${symbol("tool.task")} Task 2 agents`);
			expect(running[0]).not.toMatch(/sonic|scout/);
			const row = running.find(line => line.includes(id));
			expect(row).toContain(`${symbol("status.running")} ${id}`);
			expect(row).toContain(badge("sonic"));
			expect(row).toMatch(/Inspect +boundaries/);
			expect(running.find(line => line.includes("PlainWorker"))).not.toContain(badge("task"));
			expect(running.find(line => line.includes("checking"))).toMatch(/checking +output/);
			const beforeTick = term.rows().slice();
			const description = row?.match(/Inspect +boundaries/)?.[0] ?? "";
			expect(beforeTick.find(line => line.includes(id))).toContain(theme.style("accent", description));
			term.tick(700);
			expect(term.rows()).toEqual(beforeTick);
			call.setRenderContext({ frozen: true });
			term.render();
			const frozen = term.rows().find(line => line.includes(id));
			expect(frozen).toContain(theme.style("dim", symbol("status.running")));
			call.setRenderContext({ frozen: false });
			const completed = update(snapshot({ progress: [{ ...current, status: "completed" }] }));
			expect(completed.find(line => line.includes(id))).toContain(`${symbol("status.success")} ${id}`);
			expect(completed.join("\n")).not.toContain("checking");
			expect(term.rows().find(line => line.includes(id))).not.toContain(theme.style("accent", description));
			expect(completed.join("\n")).toContain("Retain the task brief.");
			const settled = update(snapshot({ results: [result({ id, agent: "sonic" })] }), false);
			expect(settled.find(line => line.includes(id))).toContain(badge("sonic"));
			expect(settled.join("\n")).toContain("Retain the task brief.");
		} finally {
			term.dispose();
		}
	});

	test("retains required identities, status and descriptions across width changes and badge settings", () => {
		const previous = isFeedModelBadgeEnabled();
		const { term, update } = mount(160, 45);
		try {
			const id = "ArchitectureScout";
			const description = "Inspect rendering boundaries and retain the final section";
			const meta = {
				id,
				agent: "scout",
				description,
				requests: 3,
				cost: 0.25,
				resolvedModel: "custom/model:high",
				resolvedModelIdentity: "custom/model",
				resolvedThinkingLevel: ThinkingLevel.High,
				advisor: true,
			};
			const thinking = thinkingLevelGlyph(symbol, "high");
			const advisor = symbol("icon.advisor");
			const frames = [
				{ details: snapshot({ progress: [progress(meta)] }), status: "", settled: false },
				{
					details: snapshot({ progress: [progress({ ...meta, status: "completed" })] }),
					status: "",
					settled: false,
				},
				{
					details: snapshot({ progress: [progress({ ...meta, status: "failed" })] }),
					status: "failed",
					settled: false,
				},
				{ details: snapshot({ results: [result({ ...meta, advisor: false })] }), status: "done", settled: true },
				{ details: snapshot({ results: [result({ ...meta, exitCode: 1 })] }), status: "failed", settled: true },
			];
			setFeedModelBadgeEnabled(true);
			for (const { details, status, settled } of frames) {
				update(details, !settled);
				for (const width of [160, 40, 160]) {
					term.resize(width, 45);
					const rows = term.screen();
					const first = rows.find(row => row.includes(id));
					expect(first).toContain(id);
					expect(first).toContain(badge("scout"));
					if (status) expect(first).toContain(badge(status));
					expect(rows.map(row => row.replaceAll(theme.symbols.box.vertical, "").trim()).join(" ")).toContain(
						description,
					);
					expect(rows.every(row => visibleWidth(row) <= width)).toBe(true);
					if (width === 160) {
						const model = `${thinking} custom/model${status === "done" ? "" : ` ${advisor}`} ${id}`;
						expect(first).toContain(model);
						expect(first).not.toContain(":high");
						if (status === "done") expect(first).not.toContain(advisor);
						if (!status) expect(first?.indexOf("3 req")).toBeGreaterThan(first!.indexOf(id));
					}
				}
			}
			for (const settled of [false, true]) {
				const render = (metadata: Partial<AgentProgress> & Partial<SingleResult>) =>
					update(
						settled ? snapshot({ results: [result(metadata)] }) : snapshot({ progress: [progress(metadata)] }),
						!settled,
					).find(row => row.includes(id));
				setFeedModelBadgeEnabled(false);
				const hidden = render(meta);
				expect(hidden).not.toContain("custom/model");
				expect(hidden).not.toContain(advisor);
				setFeedModelBadgeEnabled(true);
				const legacy = render({ id, resolvedModel: "custom/model:high" });
				expect(legacy).toContain(`custom/model:high ${id}`);
				expect(legacy).not.toContain(thinking);
				term.resize(40, 45);
				const longId = `LongWorker${"界".repeat(30)}`;
				const narrow = render({
					...meta,
					id: longId,
					agent: `custom-role-${"extended-".repeat(10)}`,
					status: "failed",
					exitCode: 1,
					description,
				});
				expect(narrow ?? term.screen().find(row => row.includes("LongWorker"))).toContain(badge("failed"));
				expect(
					term
						.screen()
						.map(row => row.replaceAll(theme.symbols.box.vertical, "").trim())
						.join(" "),
				).toContain(description);
				term.resize(160, 45);
			}
		} finally {
			setFeedModelBadgeEnabled(previous);
			term.dispose();
		}
	});

	test("keeps the live edge while folded and prioritizes settled failures over slow successes", () => {
		const { call, term, update } = mount(120, 60);
		try {
			const finished = ["FastFailure", "QuickDone", "SlowDone"];
			const live = ["LiveA", "LiveB", "QueuedA", "QueuedB"];
			const frame = snapshot({
				progress: [
					progress({ id: finished[2], index: 2, durationMs: 9000, status: "completed" }),
					progress({ id: finished[0], index: 0, durationMs: 1000, status: "failed" }),
					progress({ id: finished[1], index: 1, durationMs: 2000, status: "completed" }),
					...live.map((id, i) => progress({ id, index: i + 3, status: i < 2 ? "running" : "pending" })),
				],
			});
			const ids = (rows: string[]) =>
				rows.flatMap(row => row.match(/FastFailure|QuickDone|SlowDone|Live[AB]|Queued[AB]/g) ?? []);
			const folded = update(frame);
			expect(folded.findIndex(row => row.includes("3 more agents"))).toBeLessThan(
				folded.findIndex(row => row.includes(live[0]!)),
			);
			expect(folded.join("\n")).toContain("2 done");
			expect(folded.join("\n")).toContain("1 failed");
			expect(ids(folded)).toEqual(live);
			call.setExpanded(true);
			term.render();
			expect(ids(term.screen())).toEqual([...finished, ...live]);
			call.setExpanded(false);
			const results = [...finished, ...live].map((id, index) =>
				result({
					id,
					index,
					durationMs: index === 0 ? 20_000 : index * 1000,
					exitCode: index ? 0 : 1,
				}),
			);
			const settled = update(snapshot({ results }), false);
			expect(ids(settled)).toEqual(["QuickDone", "SlowDone", "LiveA", "FastFailure"]);
			expect(settled.join("\n")).toContain("3 more agents");
			expect(settled.join("\n")).toContain("6 succeeded");
			expect(settled.join("\n")).toContain("1 failed");
			call.setExpanded(true);
			term.render();
			expect(ids(term.screen())).toEqual([...finished.slice(1), ...live, "FastFailure"]);
		} finally {
			term.dispose();
		}
	});

	test("keeps a failed child visibly identifiable in a standalone subprocess result", () => {
		const snapshots = [
			snapshot({
				results: [result({ id: "SubprocessWorker", agent: "scout", exitCode: 1 })],
			}),
		];
		const term = createTestTerminal(() => ({ main: NestedTaskResults({ snapshots, expanded: false }) }), {
			columns: 120,
			rows: 24,
			theme,
		});
		try {
			const row = term.screen().find(line => line.includes("SubprocessWorker"));
			expect(row).toContain(badge("scout"));
			expect(row).toContain(badge("failed"));
		} finally {
			term.dispose();
		}
	});

	test("presents a validation failure distinctly from a detail-less success", () => {
		const { term, update } = mount(120, 40);
		try {
			const failed = update(undefined, false, "Validation failed: invalid task input", true);
			expect(failed[0]).toContain(`${symbol("status.error")} Task`);
			expect(failed[0]).not.toContain(symbol("status.success"));
			expect(failed.join("\n")).toContain("Validation failed: invalid task input");
			const done = update(undefined, false, "Delivered the report");
			expect(done[0]).toContain(`${symbol("status.success")} Task`);
			expect(done[0]).not.toContain(symbol("status.error"));
			expect(done.join("\n")).toContain("Delivered the report");
		} finally {
			term.dispose();
		}
	});
});
