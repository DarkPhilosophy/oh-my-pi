/**
 * History rewinds (esc-esc branch, /tree navigation to an ancestor) drop the
 * rendered transcript tail in place. Covers the fast-path gates
 * in UiHelpers.truncateTranscriptFromMessage.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { PendingTool } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { cfgDisplayCollapseCompacted } from "@oh-my-pi/pi-coding-agent/modes/settings";
import type { SessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

beforeEach(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});

afterEach(() => {
	resetSettingsForTest();
});

const userMessage = (text: string): AgentMessage => ({ role: "user", content: [{ type: "text", text }], timestamp: 0 });
const assistantMessage = (text: string, input: number) =>
	({
		role: "assistant",
		content: [{ type: "text", text }],
		usage: { input, output: 1, cacheRead: 0, cacheWrite: 0 },
		timestamp: 0,
	}) as unknown as AssistantMessage;

/** Transcript user1, assistant1, user2, assistant2; the session was rewound to before user2. */
function createHarness() {
	const user1 = userMessage("first question");
	const assistant1 = assistantMessage("first answer", 42);
	const user2 = userMessage("second question");
	const assistant2 = assistantMessage("second answer", 99);
	// Messages the view session reports AFTER the rewind.
	const remainingMessages: AgentMessage[] = [user1, assistant1];
	const settings = Settings.isolated();
	cfgDisplayCollapseCompacted.override(settings, !cfgDisplayCollapseCompacted.get(Settings.instance));
	const buildTranscript = vi.fn(
		(_options?: { collapseCompactedHistory?: boolean }): SessionContext =>
			({ messages: remainingMessages }) as unknown as SessionContext,
	);
	const ctx = createInteractiveModeContext({
		settings,
		session: {
			buildTranscriptSessionContext: buildTranscript,
		},
	});
	const session = ctx.viewSession as { isStreaming: boolean };
	Object.defineProperty(session, "isStreaming", { value: false, writable: true, configurable: true });
	for (const message of [user1, assistant1, user2, assistant2]) {
		const block = message.role === "assistant" ? ctx.presentAssistant(message).block : ctx.presentMessage(message);
		if (block) ctx.transcriptBlocks.set(message, block);
	}
	return {
		ctx,
		session,
		messages: { user1, assistant1, user2, assistant2 },
		helpers: new UiHelpers(ctx),
		buildTranscript,
	};
}

describe("UiHelpers.truncateTranscriptFromMessage", () => {
	it("falls back while streaming, with in-flight tools, or when the session still holds the cut message", () => {
		const streaming = createHarness();
		streaming.session.isStreaming = true;
		expect(streaming.helpers.truncateTranscriptFromMessage(streaming.messages.user2)).toBe(false);

		const pending = createHarness();
		pending.ctx.pendingTools.set("call-1", {} as PendingTool);
		expect(pending.helpers.truncateTranscriptFromMessage(pending.messages.user2)).toBe(false);
		expect(pending.ctx.shell.transcript.blocks()).toHaveLength(4);

		const kept = createHarness();
		expect(kept.helpers.truncateTranscriptFromMessage(kept.messages.user1)).toBe(false);
	});

	it("drops the rewound tail in place and reseeds the usage baseline from the survivors", () => {
		const { ctx, helpers, messages, buildTranscript } = createHarness();
		expect(helpers.truncateTranscriptFromMessage(messages.user2)).toBe(true);
		const blocks = ctx.shell.transcript.blocks();
		expect(blocks).toHaveLength(2);
		expect(blocks).toContain(ctx.transcriptBlocks.get(messages.assistant1)!);
		expect(ctx.lastAssistantUsage?.input).toBe(42);
		expect(buildTranscript).toHaveBeenLastCalledWith({
			collapseCompactedHistory: cfgDisplayCollapseCompacted.get(ctx.settings),
		});
	});
	it("falls back without dropping blocks when the cut is already in terminal history", async () => {
		const { ctx, helpers, messages } = createHarness();
		const transcript = ctx.shell.transcript;
		for (let i = 0; i < 16; i++) ctx.presentMessage(userMessage(`later ${i}`));
		await Promise.resolve(); // Let the replayed assistant blocks finish settling before retirement.
		const term = createTestTerminal(() => ({ main: transcript.nodes }), { columns: 60, rows: 8 });
		const replayHistory = vi.fn();
		transcript.attach({
			retired: node => term.backend.retired(node),
			contentInHistory: node => term.backend.retired(node),
			replayHistory,
			redescribe: () => {},
			renew: () => {},
		});
		try {
			expect(
				term
					.history()
					.map(row => Bun.stripANSI(row))
					.join("\n"),
			).toContain("second question");
			const before = transcript.blocks();
			expect(helpers.truncateTranscriptFromMessage(messages.user2)).toBe(false);
			expect(transcript.blocks()).toEqual(before);
			expect(replayHistory).not.toHaveBeenCalled();
		} finally {
			transcript.attach(undefined);
			term.dispose();
		}
	});
});

describe("UiHelpers.keepTranscriptPrefix", () => {
	it("drops only the history a fork left out, and keeps a fork of all of it as shown", () => {
		const cut = createHarness();
		const { user1, assistant1, user2, assistant2 } = cut.messages;
		expect(cut.helpers.keepTranscriptPrefix([user1, assistant1, user2, assistant2])).toBe(true);
		expect(cut.ctx.shell.transcript.blocks()).toHaveLength(2);
		expect(cut.ctx.lastAssistantUsage?.input).toBe(42);

		const whole = createHarness();
		expect(whole.helpers.keepTranscriptPrefix([whole.messages.user1, whole.messages.assistant1])).toBe(true);
		expect(whole.ctx.shell.transcript.blocks()).toHaveLength(4);
	});

	it("replays when the forked history is not a prefix of the one shown", () => {
		const { helpers, messages, ctx } = createHarness();
		expect(helpers.keepTranscriptPrefix([messages.user1, messages.user2, messages.assistant2])).toBe(false);
		expect(helpers.keepTranscriptPrefix([messages.user1])).toBe(false);
		expect(ctx.shell.transcript.blocks()).toHaveLength(4);
	});
});
