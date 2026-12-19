import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { Message } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { journalCompletion } from "@oh-my-pi/pi-coding-agent/session/model-usage-journal";
import type { SessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import type { TranscriptBlock } from "../src/ui/shell";
import type { TranscriptEntryLike } from "@oh-my-pi/pi-coding-agent/session/transcript/transcript-entry";
import { renderRows } from "./helpers/mode-terminal";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { STEP_SUMMARY_PURPOSE } from "@oh-my-pi/pi-coding-agent/step-summary/step-summarizer";
import { STEP_SUMMARY_MARKER } from "@oh-my-pi/pi-coding-agent/utils/caption";
import { DEFAULT_USAGE_ITEMS, USAGE_ITEMS } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/usage-row";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";

// 4242 → "4.2K": distinctive enough not to collide with a read group's render.
const USAGE_INPUT = 4242;
const USAGE_LABEL = "4.2K";
// Fixed local wall-clock time so the rendered stamp is deterministic across time zones.
// Single-digit month/day/hour/minute/second exercise the formatter's zero-padding.
const USAGE_TS = new Date(2026, 0, 2, 3, 4, 5).getTime();
const USAGE_TS_LABEL = "2026-01-02 03:04:05";
const SECOND_USAGE_TS = new Date(2026, 0, 2, 3, 4, 6).getTime();
const SECOND_USAGE_TS_LABEL = "2026-01-02 03:04:06";

type Assistant = Extract<AgentMessage, { role: "assistant" }>;

/** Whether `text` holds a request usage row: the turn footer also counts tokens, so its line is skipped. */
function hasUsageRow(text: string): boolean {
	return text.split("\n").some(line => line.includes(USAGE_LABEL) && !line.includes("this turn"));
}

function assistant(content: Assistant["content"], input = USAGE_INPUT, timestamp = USAGE_TS): Assistant {
	const message = createAssistantMessage("done");
	return { ...message, content, timestamp, usage: { ...message.usage, input, output: 7, totalTokens: input + 7 } };
}

function readTurn(id = "r1", path = "src/foo.ts", input = USAGE_INPUT, timestamp = USAGE_TS): AgentMessage[] {
	return [
		assistant([{ type: "toolCall", id, name: "read", arguments: { path } }], input, timestamp),
		{
			role: "toolResult",
			toolCallId: id,
			toolName: "read",
			content: [{ type: "text", text: "line1\nline2" }],
			timestamp,
			isError: false,
		},
	];
}

function makeHarness(showTokenUsage = true) {
	const ctx = createInteractiveModeContext({
		settings: Settings.isolated({
			"display.usage.items": showTokenUsage ? [...USAGE_ITEMS] : [...DEFAULT_USAGE_ITEMS],
		}),
	});
	const helpers = new UiHelpers(ctx);
	ctx.addMessageToChat = message => helpers.addMessageToChat(message);
	return { ctx, helpers };
}

function replay(messages: AgentMessage[], showTokenUsage = true) {
	const { ctx, helpers } = makeHarness(showTokenUsage);
	helpers.renderSessionContext({ messages } as SessionContext);
	return blockTexts(ctx.shell.transcript.blocks());
}

/** The transcript's blocks, each painted on its own as plain rows. */
function blockTexts(blocks: readonly TranscriptBlock[]): string[] {
	return blocks.map(block => renderRows(() => block.node).join("\n"));
}

function entries(messages: readonly AgentMessage[]): TranscriptEntryLike[] {
	return messages.map((message, index) => ({
		type: "message",
		id: `m${index}`,
		parentId: index === 0 ? null : `m${index - 1}`,
		timestamp: new Date(0).toISOString(),
		message,
	}));
}

describe("UiHelpers.renderSessionContext token-usage row placement", () => {
	it("interleaves consecutive read-only turns with their paths in one group", () => {
		const blocks = replay([...readTurn(), ...readTurn("r2", "src/bar.ts", 2121, SECOND_USAGE_TS)]);
		const groups = blocks.filter(text => text.includes("src/foo.ts"));
		expect(groups).toHaveLength(1);
		expect(blocks.filter(hasUsageRow)).toEqual(groups);
		const lines = groups[0]!.split("\n");
		const fooIndex = lines.findIndex(line => line.includes("src/foo.ts"));
		const firstUsageIndex = lines.findIndex(line => line.includes(USAGE_TS_LABEL));
		const barIndex = lines.findIndex(line => line.includes("src/bar.ts"));
		const secondUsageIndex = lines.findIndex(line => line.includes(SECOND_USAGE_TS_LABEL));
		expect(fooIndex).toBeLessThan(firstUsageIndex);
		expect(firstUsageIndex).toBeLessThan(barIndex);
		expect(barIndex).toBeLessThan(secondUsageIndex);
	});

	it("renders no usage row when showTokenUsage is off", () => {
		const blocks = replay(readTurn(), false);
		expect(blocks.some(hasUsageRow)).toBe(false);
		// Last block is the read group, not a usage row.
		expect(blocks.at(-1)).toContain("src/foo.ts");
	});

	it("keeps a standalone usage row, with the turn's local timestamp, below a non-read turn", () => {
		const blocks = replay([assistant([{ type: "text", text: "done" }])]);
		expect(blocks[0]).toContain("done");
		expect(blocks.at(-1)).toContain(USAGE_TS_LABEL);
		expect(hasUsageRow(blocks.at(-1) ?? "")).toBe(true);
		expect(blocks.at(-1)).not.toContain("done");
	});
});

describe("replayed transcript selection", () => {
	it("anchors a tool-only turn to the first visible block containing its plain command", () => {
		const { ctx } = makeHarness(false);
		const [template] = readTurn();
		if (template?.role !== "assistant") throw new Error("expected an assistant turn");
		const replica = ctx.createTranscriptReplica(
			entries([
				{
					...template,
					content: [{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "echo ok" } }],
					stopReason: "toolUse",
				},
			]),
			false,
		);
		try {
			const [turn] = replica.turns;
			expect(turn?.turnId).toBe("m0");
			expect(replica.visible(turn!)).toBe(true);
			const anchor = blockTexts(turn!.blocks).find(Boolean);
			expect(anchor).toBe(blockTexts(replica.blocks()).find(Boolean));
			expect(anchor).toContain("$ echo ok");
		} finally {
			replica.dispose();
		}
	});

	it("keeps both read-turn timestamps and usage on their shared group in a transcript replica", () => {
		const { ctx } = makeHarness(true);
		const replica = ctx.createTranscriptReplica(
			entries([...readTurn(), ...readTurn("r2", "src/bar.ts", 2121, SECOND_USAGE_TS)]),
			false,
		);
		try {
			const blocks = blockTexts(replica.blocks());
			const groups = blocks.filter(text => text.includes(USAGE_LABEL));
			expect(groups).toHaveLength(1);
			const [group] = groups;
			expect(group).toContain("src/foo.ts");
			expect(group).toContain("src/bar.ts");
			expect(group).toContain(USAGE_TS_LABEL);
			expect(group).toContain(SECOND_USAGE_TS_LABEL);
		} finally {
			replica.dispose();
		}
	});
});

describe("UiHelpers.renderSessionContext step captions", () => {
	const bashTurn: Message[] = [
		assistant([{ type: "toolCall", id: "b1", name: "bash", arguments: { command: "bun check" } }]),
		{
			role: "toolResult",
			toolCallId: "b1",
			toolName: "bash",
			content: [{ type: "text", text: "ok" }],
			timestamp: USAGE_TS,
			isError: false,
		},
	];

	const CAPTION = "Ran the build checks";

	/** A session holding a prompt, then `bashTurn`, with the step's caption saved. */
	function sessionWithCaption(): SessionManager {
		const sessionManager = SessionManager.inMemory(process.cwd());
		sessionManager.appendMessage({ role: "user", content: "run the checks", timestamp: 1 });
		for (const message of bashTurn) sessionManager.appendMessage(message);
		journalCompletion(sessionManager, { purpose: STEP_SUMMARY_PURPOSE, role: "tiny" })?.(
			createAssistantMessage(CAPTION),
		);
		return sessionManager;
	}

	/** The usage row of `bashTurn` as rebuilt from `sessionManager`'s selected branch. */
	function rebuiltUsageRow(sessionManager: SessionManager, stepSummaries: boolean): string | undefined {
		const ctx = createInteractiveModeContext({
			sessionManager,
			settings: Settings.isolated({
				"display.usage.items": [...USAGE_ITEMS],
				"display.stepSummaries": stepSummaries,
			}),
		});
		const helpers = new UiHelpers(ctx);
		ctx.addMessageToChat = message => helpers.addMessageToChat(message);
		helpers.renderSessionContext({ messages: bashTurn } as SessionContext);
		return blockTexts(ctx.shell.transcript.blocks()).find(hasUsageRow);
	}

	it("shows the caption saved for a step on its rebuilt usage row", () => {
		const row = rebuiltUsageRow(sessionWithCaption(), true);
		expect(row).toContain(`${STEP_SUMMARY_MARKER} ${CAPTION}`);
		expect(row).toContain(USAGE_TS_LABEL);
	});

	it("leaves the usage row bare while display.stepSummaries is off", () => {
		const row = rebuiltUsageRow(sessionWithCaption(), false);
		expect(row).toContain(USAGE_TS_LABEL);
		expect(row).not.toContain(CAPTION);
	});
});
