import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { HostedTerminal } from "../src/session-daemon/terminal-bridge";
import { getCurrentThemeName, initTheme, previewTheme, setTheme, stopThemeWatcher } from "../src/ui/theme/service";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { interactiveFixture } from "./helpers/ucodingagen25";

function dump(label: string, rows: readonly string[]): void {
	console.log(`==== ${label} ====`);
	for (const [i, row] of rows.entries()) console.log(String(i).padStart(3), JSON.stringify(row));
}

const BLACK_BACKGROUND = "\x1b]11;rgb:0/0/0\x07";
const WHITE_BACKGROUND = "\x1b]11;rgb:f/f/f\x07";
const DA1 = "\x1b[?62c";

describe("libkitty end-to-end", () => {
	const fixture = interactiveFixture("pi-libkitty-e2e-", { columns: 120, rows: 32 });

	const buffer = (): string[] => [...fixture.term.scrollback(), ...fixture.term.screen()];
	const viewport = (): string[] => fixture.term.screen();

	async function draft(text: string) {
		await fixture.mode.init({ suppressWelcomeIntro: true });
		void fixture.mode.getUserInput();
		await fixture.term.settle();
		fixture.term.type(text);
		await fixture.term.waitFor(() => viewport().some(row => row.includes(text)));
	}

	afterEach(() => vi.restoreAllMocks());

	it("paints the submitted user message before any model reply", async () => {
		await fixture.mode.init({ suppressWelcomeIntro: true });
		const pending = fixture.mode.getUserInput();
		await fixture.term.settle();

		fixture.term.type("hi there omp");
		await fixture.term.settle();
		fixture.term.press("enter");
		const input = await pending;
		expect(input.text).toBe("hi there omp");

		// The optimistic user-message block must be on the physical screen now,
		// before any assistant output exists.
		await fixture.term.waitFor(() => viewport().some(row => row.includes("hi there omp")));
		const rows = viewport();
		const hits = rows.filter(row => row.includes("hi there omp"));
		if (hits.length !== 1) dump("viewport after submit", rows);
		expect(hits.length).toBe(1);
	});

	it("displays closing before a pending confirmation answers", async () => {
		const { mode, session, term } = fixture;
		await mode.init({ suppressWelcomeIntro: true });
		const decision = Promise.withResolvers<boolean>();
		vi.spyOn(session, "confirmClose").mockImplementation(() => decision.promise);
		const close = mode.shutdown();
		try {
			await term.waitFor(rows => rows.some(row => row.includes("Closing session")));
		} finally {
			decision.resolve(false);
			await close;
		}
	});

	it("holds a hosted terminal submission until transcript replay finishes", async () => {
		const { session, term } = fixture;
		fixture.mode.stop();
		const output: string[] = [];
		const hosted = new HostedTerminal({
			columns: 120,
			rows: 32,
			rawInput: true,
			kittyProtocolActive: false,
			kittyEnableSequence: null,
		});
		hosted.setOutput(data => {
			output.push(data);
			term.engine.write(data);
			let replies = "";
			for (const _query of data.matchAll(/\x1b\[c/g)) replies += "\x1b[?62c";
			if (data.includes("\x1b[6n")) replies += "\x1b[1;1R";
			if (replies) queueMicrotask(() => hosted.input(replies));
		});
		const mode = new InteractiveMode(session, "test", undefined, undefined, undefined, undefined, {
			terminal: hosted,
			onDetach: () => hosted.setOutput(undefined),
		});
		try {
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
		} finally {
			await mode.detachHosted();
		}
		const bytes = output.join("");
		expect(bytes.match(/\x1b\[(?:22|23);2t/g)).toEqual(["\x1b[22;2t", "\x1b[23;2t"]);
	});

	describe("theme and terminal scrollback", () => {
		let answer: string | null | undefined;
		const clears = () => fixture.term.memory.output.join("").split("\x1b[3J").length - 1;
		const historyLine = "history retains the same message after a palette change";

		async function paletteTerminal(env?: Record<string, string>): Promise<void> {
			answer = BLACK_BACKGROUND;
			fixture.start(undefined, { env, answerBackground: () => answer });
			const { mode, term } = fixture;
			initTheme({ dark: "dark", light: "light", watch: false });
			await mode.init({ suppressWelcomeIntro: true });
			const content = [historyLine, ...Array.from({ length: 36 }, (_, i) => `later transcript line ${i}`)].join(
				"\n",
			);
			mode.addMessageToChat({ role: "user", content: [{ type: "text", text: content }], timestamp: 1 });
			await term.waitFor(() => term.scrollback().some(row => row.includes(historyLine)), 2000);
			await term.settle();
		}

		afterEach(() => {
			stopThemeWatcher();
		});

		it("keeps automatic appearance and previews in the viewport but replays a committed theme", async () => {
			await paletteTerminal();
			const { term } = fixture;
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
			const { term } = fixture;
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
				const { term } = fixture;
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
			const { term } = fixture;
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
			const { term } = fixture;
			const before = clears();
			expect(await setTheme("light")).toEqual({ success: true });
			await term.settle();
			expect(clears()).toBe(before);
			expect(term.text().split(historyLine)).toHaveLength(2);
		});
	});

	it("preserves history and one submitted message across real Enter and acknowledgement", async () => {
		const { mode, term } = fixture;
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
		const { mode, term } = fixture;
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
		fixture.term.resize(140, 40);
		await draft("MARKER_DRAFT");

		fixture.term.resize(120, 40);
		await Bun.sleep(300);
		await fixture.term.settle();
		fixture.term.resize(110, 40);
		await Bun.sleep(300);
		await fixture.term.settle();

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
		await draft("MARKER_DRAFT");

		// Width+height shrink: the live viewport rewraps taller than the new
		// screen, so the terminal itself pushes stale top rows into scrollback.
		// Those pushed rows are unreachable to an inline app; the contract is an
		// exact screen and no duplicate of the bottom-anchored rows anywhere.
		fixture.term.resize(88, 26);
		await Bun.sleep(300);
		await fixture.term.settle();

		const rows = viewport();
		const editors = rows.filter(row => row.includes("MARKER_DRAFT"));
		if (editors.length !== 1) dump("viewport after overflowing shrink", rows);
		expect(editors.length).toBe(1);
		expect(rows.filter(row => row.includes("vtest")).length).toBeLessThanOrEqual(1);
		expect(buffer().filter(row => row.includes("MARKER_DRAFT")).length).toBe(1);
	});

	it("keeps one editor through a drag storm, shrink, and grow", async () => {
		await draft("MARKER_DRAFT");

		// `tui.resizeScrollback` defaults to "rebuild".
		// Drag storm: several unsettled steps inside one settle window.
		fixture.term.resize(112, 30);
		await Bun.sleep(30);
		fixture.term.resize(104, 28);
		await Bun.sleep(30);
		fixture.term.resize(96, 24);
		await Bun.sleep(300);
		await fixture.term.settle();
		// Height-only shrink, then a combined grow back out.
		fixture.term.resize(96, 18);
		await Bun.sleep(300);
		await fixture.term.settle();

		// Observe only paints after the final resize begins: the initial frame
		// used this same size and must not satisfy the completion condition.
		let rebuiltSize: string | undefined;
		const removePaintListener = fixture.mode.shell.host!.onFrame(frame => {
			if (frame.reset && !frame.alt) rebuiltSize = `${frame.columns}x${frame.rows}`;
		});
		try {
			fixture.term.resize(120, 32);
			await fixture.term.waitFor(() => rebuiltSize === "120x32");
			// The polling helper times out without throwing. Require the actual
			// normal-buffer replay before checking for duplicate transcript rows.
			expect(rebuiltSize).toBe("120x32");

			const rows = buffer();
			const drafts = rows.filter(row => row.includes("MARKER_DRAFT"));
			if (drafts.length !== 1) dump("scroll buffer after drag storm", rows);
			expect(drafts.length).toBe(1);
			expect(viewport().filter(row => row.includes("vtest")).length).toBeLessThanOrEqual(1);

			// The editor is still live: typing paints into the one surviving editor.
			fixture.term.type("X");
			await fixture.term.waitFor(() => viewport().some(row => row.includes("MARKER_DRAFTX")));
			expect(viewport().filter(row => row.includes("MARKER_DRAFTX")).length).toBe(1);
		} finally {
			removePaintListener();
		}
	});

	const assistant = (
		content: AssistantMessage["content"],
		stopReason: AssistantMessage["stopReason"] = "stop",
	): AssistantMessage => ({
		...createAssistantMessage(""),
		content,
		stopReason,
		model: "claude-sonnet",
		timestamp: 1,
	});
	const filler = () =>
		Array.from({ length: 12 }, (_, i) => assistant([{ type: "text", text: `Filler answer ${i}.` }]));

	it.each(["thinking", "tool activity"])(
		"hides retired %s through the real shortcut and preserves the draft",
		async kind => {
			fixture.start({ columns: 120, rows: 10 });
			const { mode, term } = fixture;
			await mode.init({ suppressWelcomeIntro: true });
			void mode.getUserInput();
			await term.settle();

			const marker = "RETIRED_CONTENT_MARKER";
			if (kind === "thinking") {
				const first = assistant([
					{ type: "thinking", thinking: marker },
					{ type: "text", text: "First visible answer." },
				]);
				mode.noteDisplayableThinkingContent(first);
				mode.addMessageToChat(first);
				for (const reply of filler()) mode.addMessageToChat(reply);
			} else {
				const id = "retired-tool-call";
				const call = assistant(
					[{ type: "toolCall", id, name: "bash", arguments: { command: `printf ${marker}` } }],
					"toolUse",
				);
				const result: ToolResultMessage = {
					role: "toolResult",
					toolCallId: id,
					toolName: "bash",
					content: [{ type: "text", text: marker }],
					isError: false,
					timestamp: 2,
				};
				mode.keybindings.setUserBindings({ "app.tools.toggleVisibility": "alt+o" });
				mode.renderSessionContext({
					messages: [call, result, ...filler()],
					models: {},
					injectedTtsrRules: [],
					mode: "none",
				});
			}

			// Force the initial content into committed scrollback, not just the live viewport.
			const retired = () => term.scrollback().some(row => row.includes(marker));
			for (let i = 0; i < 20 && !retired(); i++) await term.settle();
			expect(retired()).toBe(true);
			const draft = "LIVE_EDITOR_DRAFT";
			term.type(draft);
			await term.waitFor(() => viewport().some(row => row.includes(draft)));

			if (kind === "thinking") term.press("ctrl+t");
			else {
				term.press("alt+o");
				await term.waitFor(() => mode.toolActivity === "concise");
				term.press("alt+o");
			}
			const hidden = () => !buffer().some(row => row.includes(marker));
			await term.waitFor(hidden);
			expect(hidden()).toBe(true);
			if (kind === "tool activity") expect(mode.toolActivity).toBe("hidden");
			expect(viewport().some(row => row.includes(draft))).toBe(true);
		},
	);

	it("keeps a reply above an open ask form in scrollback or on screen", async () => {
		const markers = Array.from({ length: 30 }, (_, i) => `Reply marker ${i + 1} of 30.`);
		fixture.start({ columns: 100, rows: 30 });
		const { mode, term } = fixture;
		await mode.init({ suppressWelcomeIntro: true });
		void mode.getUserInput();
		mode.addMessageToChat({
			role: "assistant",
			content: [{ type: "text", text: markers.join("\n\n") }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 1,
		});
		await term.waitFor(screen => screen.some(row => row.includes(markers.at(-1)!)));

		// A form taller than the rows the reply leaves free.
		const options = Array.from(
			{ length: 8 },
			(_, i) => `<label><input type="radio" name="q" value="${i}"> Option ${i}</label>`,
		);
		const closed = new AbortController();
		void mode.getToolUIContext()!.formDialog!(
			`<form><p>Pick one?</p>${options.join("")}<textarea name="notes"></textarea></form>`,
			{ signal: closed.signal },
		);
		const misplaced = () => {
			const rows = buffer();
			return markers.filter(marker => rows.filter(row => row.includes(marker)).length !== 1);
		};
		try {
			await term.waitFor(screen => screen.some(row => row.includes("Option 7")));
			for (let i = 0; i < 10 && misplaced().length > 0; i++) await term.settle();
			expect(misplaced()).toEqual([]);
			expect(viewport().some(row => row.includes(markers.at(-1)!))).toBe(true);
		} finally {
			closed.abort();
		}
		await term.waitFor(screen => !screen.some(row => row.includes("Option 7")));
		expect(misplaced()).toEqual([]);
	});
});
