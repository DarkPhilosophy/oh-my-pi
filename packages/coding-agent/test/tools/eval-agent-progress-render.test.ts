import { describe, expect, it } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { createRoot } from "@oh-my-pi/pi-tui";
import { paintNode } from "@oh-my-pi/pi-tui/term/paint";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { EvalStatusEvent, EvalToolDetails } from "../../src/tools/details/eval";
import { thinkingLevelGlyph } from "../../src/ui/tools/agent-common";
import { ToolBlock } from "../../src/ui/transcript/tool-block";
import { isFeedModelBadgeEnabled, setFeedModelBadgeEnabled } from "../../src/utils/render-utils";
import { toolCall } from "../helpers/tool-text";
import { single } from "../ui/transcript/messages/harness";

interface CellRows {
	inside: string;
	below: readonly string[];
	advisor: string;
	thinking(level: string): string;
}

/** A mounted Eval cell: repaint the same card at each requested width. */
function withCell(
	events: EvalStatusEvent[],
	options: { badges: boolean; complete?: boolean },
	check: (paint: (width?: number) => CellRows, update: (next: EvalStatusEvent[]) => void) => void,
): void {
	const previous = isFeedModelBadgeEnabled();
	setFeedModelBadgeEnabled(options.badges);
	try {
		const code = "results = parallel(jobs)";
		const details: EvalToolDetails = {
			language: "python",
			cells: [
				{
					index: 0,
					title: "Investigate",
					code,
					language: "python",
					output: "observed output",
					status: options.complete ? "complete" : "running",
					statusEvents: events,
				},
			],
		};
		const call = toolCall({
			name: "eval",
			args: { code, language: "python" },
			partial: !options.complete,
			result: { content: [], details },
		});
		const env = corpusEnvironment("dark");
		const symbol = (key: string) => env.theme().symbols.symbol(key);
		createRoot(dispose => {
			try {
				const node = single(ToolBlock({ call }));
				check(
					(width = 120) => {
						const rows = paintNode(env, node, width).rows.map(Bun.stripANSI);
						// The staged divider has a right corner too; only the terminal edge starts with the left corner.
						const bottom = rows.findIndex(row => row.startsWith(env.theme().symbols.box.bottomLeft));
						if (bottom < 0) throw new Error("Eval cell is missing its closing edge");
						return {
							inside: rows.slice(0, bottom + 1).join("\n"),
							below: rows.slice(bottom + 1),
							advisor: symbol("icon.advisor"),
							thinking: level => thinkingLevelGlyph(symbol, level),
						};
					},
					next =>
						call.updateResult(
							{
								content: [],
								details: { ...details, cells: [{ ...details.cells![0]!, statusEvents: next }] },
							},
							!options.complete,
						),
				);
			} finally {
				dispose();
			}
		});
	} finally {
		setFeedModelBadgeEnabled(previous);
	}
}

const active: EvalStatusEvent = {
	op: "agent",
	id: "Scout",
	status: "running",
	agent: "task",
	currentTool: "read",
	currentToolArgs: "config.ts",
	lastIntent: "Reading config",
	taskPreview: "investigate the bug",
	resolvedModelIdentity: "p/model:high",
	resolvedModel: "p/model:high:high",
	resolvedThinkingLevel: ThinkingLevel.High,
	advisor: true,
};

const completed: EvalStatusEvent = {
	op: "agent",
	id: "Scout",
	status: "completed",
	toolCount: 7,
	contextTokens: 8_000,
	contextWindow: 200_000,
	cost: 0.06,
	durationMs: 1_500,
	model: "p/model:low:high",
	resolvedModelIdentity: "p/model:low",
	resolvedThinkingLevel: ThinkingLevel.High,
	advisor: false,
};

describe("Eval agent progress below the closing cell edge", () => {
	it("keeps the active agent's detail row between tool calls", () => {
		withCell([active], { badges: false }, (paint, update) => {
			const rows = paint().below;
			const detail = rows.findIndex(row => row.includes("read: Reading config"));
			expect(detail).toBeGreaterThan(0);
			const { currentTool, lastIntent, ...idle } = active;
			update([idle]);
			const waiting = paint().below;
			expect(waiting).toHaveLength(rows.length);
			expect(waiting[detail]).toContain("…");
			expect(waiting[detail]).not.toContain("Reading config");
			update([{ ...idle, currentTool: "grep", lastIntent: "Searching definitions" }]);
			expect(paint().below[detail]).toContain("grep: Searching definitions");
		});
	});

	it("keeps discrete ops inside the cell and live agent intent with its actual active tool below", () => {
		const events = [{ op: "read", path: "/tmp/local-fixture.ts", chars: 1_200 }, active];
		withCell(events, { badges: true }, paint => {
			const { inside, below, advisor, thinking } = paint();
			expect(inside).toContain("observed output");
			expect(inside).toContain("local-fixture.ts");
			expect(inside).not.toMatch(/Scout|Reading config/);
			const progress = below.join("\n");
			expect(progress).toContain(`${thinking("high")} p/model:high ${advisor} Scout`);
			expect(progress.match(/p\/model:high/g)).toHaveLength(1);
			expect(progress).not.toContain("p/model:high:high");
			expect(progress).toContain("read: Reading config");
			expect(progress).not.toContain("local-fixture.ts");
		});
	});

	it("retains completed tool, usage, cost and timing stats without restoring a raw selector", () => {
		withCell([completed], { badges: true, complete: true }, paint => {
			const { below, advisor, thinking } = paint();
			const text = below.join("\n");
			expect(text).toContain(`${thinking("high")} p/model:low Scout`);
			expect(text.match(/p\/model:low/g)).toHaveLength(1);
			expect(text).not.toContain("p/model:low:high");
			expect(text).not.toContain(advisor);
			expect(text).toMatch(/· 7\s/);
			expect(text).toMatch(/4\.0%\/200k/i);
			expect(text).toContain("$0.06");
			expect(text).toContain("1.5s");
		});
	});

	it("supports both legacy model fields without inferring thinking from their suffixes", () => {
		withCell(
			[
				{ op: "agent", id: "LegacyModel", status: "running", model: "p/model:high", resolvedModel: "p/unused:max" },
				{ op: "agent", id: "LegacyResolved", status: "completed", resolvedModel: "p/model:max" },
				{ op: "agent", id: "LiteralAuto", status: "completed", resolvedModelIdentity: "p/model:auto" },
			],
			{ badges: true },
			paint => {
				const { below, thinking } = paint();
				const text = below.join("\n");
				expect(text).toContain("p/model:high LegacyModel");
				expect(text).toContain("p/model:max LegacyResolved");
				expect(text).toContain("p/model:auto LiteralAuto");
				expect(text).not.toContain("p/unused");
				expect(text).not.toContain(thinking("high"));
				expect(text).not.toContain(thinking("max"));
			},
		);
	});

	it("retains live activity and failure badges for oversized ids with model badges off", () => {
		withCell(
			[active, { ...completed, id: `LongWorker${"界".repeat(100)}`, status: "failed" }],
			{ badges: false },
			paint => {
				const { below, advisor, thinking } = paint();
				const text = below.join("\n");
				expect(text).toContain("Scout");
				expect(text).toContain("read: Reading config");
				expect(below.find(row => row.includes("LongWorker"))).toContain("failed");
				expect(text).not.toContain("p/model");
				expect(text).not.toContain(advisor);
				expect(text).not.toContain(thinking("high"));
				for (const row of below) expect(visibleWidth(row)).toBeLessThanOrEqual(120);
			},
		);
	});

	it("reserves worker identities and outcomes across narrow-wide-narrow reflow", () => {
		const model = "provider/renderer-model";
		const intent = "Reading renderer and framework boundaries";
		const events: EvalStatusEvent[] = [
			{ ...completed, id: "ArchitectureScout", status: "failed", resolvedModelIdentity: model, advisor: true },
			{ ...active, id: "ResearchScout", resolvedModelIdentity: model, lastIntent: intent },
			{
				op: "agent",
				id: "CancelledScout",
				status: "aborted",
				resolvedModelIdentity: `${model}/${"extended-".repeat(12)}end`,
				cost: 0.09,
			},
		];
		withCell(events, { badges: true }, paint => {
			const narrow = paint(40).below;
			const wide = paint(120).below;
			for (const [width, rows] of [
				[40, narrow],
				[120, wide],
			] as const) {
				const text = rows.join("\n");
				for (const row of rows) expect(visibleWidth(row)).toBeLessThanOrEqual(width);
				expect(rows[0]).toMatch(/ArchitectureScout.*failed/);
				expect(text).toContain("ResearchScout");
				expect(text).toContain("read:");
				expect(text).toMatch(/CancelledScout.*aborted/);
			}
			const text = wide.join("\n");
			for (const fact of [model, "$0.06", "$0.09", intent]) expect(text).toContain(fact);
			expect(text).toMatch(/provider\/.*….*end CancelledScout.*aborted/);
			expect(paint(40).below).toEqual(narrow);
		});
	});
});
