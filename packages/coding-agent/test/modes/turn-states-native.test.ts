/**
 * A turn's states as Tern holds them (settled blocks that change after all: a
 * display toggle, a background job's frames; the composer's Stop and mode
 * chip; the todo reminder's place in `main`) and as terminal rows draw them.
 */
import { describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { type AssistantMessage, Effort } from "@oh-my-pi/pi-ai";
import type { TranscriptEvent } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { submitInteractiveInput } from "@oh-my-pi/pi-coding-agent/main";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { cfgComposerTokenRate, cfgStatusLineCompactThinkingLevel } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	cfgCompactionIdleEnabled,
	cfgCompactionIdleMethodOrder,
	cfgCompactionIdleThresholdTokens,
	cfgCompactionSpotlightTargetTokens,
} from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { cfgHideThinkingBlock } from "@oh-my-pi/pi-coding-agent/session/settings";
import { STTController, type SttState, type SttTarget } from "@oh-my-pi/pi-coding-agent/stt";
import { cfgSttEnabled } from "@oh-my-pi/pi-coding-agent/stt/settings";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";

import { nativeShell } from "../helpers/native-shell";
import { useModeHarness } from "../helpers/tcodingagen19";
import { createModeTerminal } from "../helpers/mode-terminal";

const USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** The wire id of the node holding `node` (every node below a region has one). */
function parentOf(node: { readonly id: string; readonly parent: string | null }): string {
	if (node.parent === null) throw new Error(`${node.id} has no parent`);
	return node.parent;
}

const message: AssistantMessage = {
	role: "assistant",
	content: [
		{ type: "thinking", thinking: "Considering the request carefully." },
		{ type: "text", text: "Answer after thinking." },
	],
	api: "anthropic-messages",
	provider: "anthropic",
	model: "claude-sonnet-4-5",
	stopReason: "stop",
	usage: USAGE,
	timestamp: 10,
};

const reminder: TranscriptEvent = {
	type: "todo_reminder",
	todos: [{ content: "Add tests", status: "in_progress" }],
	attempt: 1,
	maxAttempts: 3,
};

describe("turn states", () => {
	const harness = useModeHarness({
		eventBus: true,
		setToolUIContext: () => {},
		terminal: { columns: 120, rows: 32 },
		setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
	});

	it("hides and shows a finished reply’s thinking when thinking visibility changes", async () => {
		const { mode } = harness;

		mode.noteDisplayableThinkingContent(message);
		mode.presentAssistant(message);
		await using ui = await nativeShell(mode.shell);
		const reply = parentOf(ui.node("section"));
		const kinds = () => ui.get(reply).c.map(child => ui.get(child).k);
		expect(kinds()).toEqual(["section", "md"]);
		mode.hideThinkingBlock = true;
		expect(kinds()).toEqual(["md"]);
		expect(ui.node("md").p.text).toBe("Answer after thinking.");
		mode.hideThinkingBlock = false;
		expect(kinds()).toEqual(["section", "md"]);
	});

	it("hides thinking from the first reply when the setting is on at startup", async () => {
		const { session, mode: original } = harness;
		original.stop();
		await original.shell.stop();
		harness.term.dispose();
		session.setThinkingLevel(Effort.High);
		cfgHideThinkingBlock.override(session.settings, true);
		const term = createModeTerminal({ columns: 120, rows: 32 });
		const mode = new InteractiveMode(session, "test", () => {}, undefined, undefined, new EventBus(), term.frame);
		try {
			mode.presentAssistant(message);
			await using ui = await nativeShell(mode.shell);
			const reply = parentOf(ui.node("md"));
			expect(ui.get(reply).c.map(child => ui.get(child).k)).toEqual(["md"]);
			expect(ui.node("md").p.text).toBe("Answer after thinking.");
		} finally {
			mode.stop();
			await mode.shell.stop();
			term.dispose();
		}
	});

	it("keeps filling a returned background card with its job’s frames", async () => {
		const { mode } = harness;
		const card = mode.presentToolCall({
			name: "bash",
			args: { command: "sleep 30" },
			tool: undefined,
			id: "job1",
			cwd: "/tmp",
		});
		card.setArgsComplete("job1");
		card.setExecutionStarted("job1");
		card.updateResult({ content: [{ type: "text", text: "started" }] }, true, "job1");
		card.parkAsBackground();
		mode.shell.transcript.settle(card.block);
		await using ui = await nativeShell(mode.shell);
		expect(ui.node("tool").p.status).toBe("running");
		card.updateResult({ content: [{ type: "text", text: "late output" }] }, false, "job1");
		expect(ui.node("tool").p.status).toBe("done");
	});

	it("sends the todo reminder as a checklist of its own in main, hidden with tool activity", async () => {
		const { mode } = harness;
		mode.presentEvent(() => reminder);
		await using ui = await nativeShell(mode.shell);
		const checklist = ui.node("checklist");
		expect(parentOf(checklist).endsWith("main")).toBe(true);
		expect(checklist.p).toMatchObject({ mode: "reminder", note: "reminder 1/3", role: "omp.notice.todo" });
		mode.toolActivity = "hidden";
		expect(ui.node("checklist").p.hidden).toBe(true);
	});

	it("keeps the todo reminder box’s filled padding rows in terminal rows", () => {
		const { mode } = harness;
		const block = mode.presentEvent(() => reminder);
		const rows = paintNode(staticEnvironment(loadThemeSync("dark"), { now: 0 }), block.node, 60).rows;
		// A filled row above the header and one below the list; the blank row above the box is the separator's.
		expect(rows.map(row => stripEscapes(row).trim())).toEqual([
			"",
			expect.stringContaining("1 incomplete todo - reminder 1/3"),
			"",
			expect.stringContaining("Add tests"),
			"",
		]);
		expect(rows.every(row => row.includes("\x1b[7m"))).toBe(true);
	});

	it("offers Send again once a stopped submission has returned", async () => {
		const { mode } = harness;
		await using ui = await nativeShell(mode.shell);
		const input = mode.startPendingSubmission({ text: "stop me" });
		expect(ui.node("text", "stop").p.text).toBe("Stop");
		// The session returned without running the turn (Esc during setup): no `agent_end` follows.
		mode.finishPendingSubmission(input);
		expect(ui.node("kbd", "send").p.role).toBe("omp.composer.send");
		expect(() => ui.node("text", "stop")).toThrow();
	});

	it("clears the optimistic loading animation when prompt returns without a model turn", async () => {
		const { mode, session } = harness;
		vi.spyOn(session, "prompt").mockResolvedValue(true);
		vi.spyOn(mode, "addMessageToChat").mockReturnValue([]);
		const input = mode.startPendingSubmission({ text: "/extension-no-turn" });
		expect(mode.working).toBe("turn");
		expect(mode.optimisticUserMessageSignature).toBe("/extension-no-turn\u00000");

		await submitInteractiveInput(mode, session, input);

		expect(mode.working).toBeUndefined();
		expect(mode.optimisticUserMessageSignature).toBeUndefined();
		expect(mode.locallySubmittedUserSignatures.has("/extension-no-turn\u00000")).toBe(false);
		expect(mode.hud.status.row()).toBeUndefined();
	});

	it("names a `?` draft’s mode on the composer and leads it with the btw chip", async () => {
		const { mode } = harness;
		await using ui = await nativeShell(mode.shell);
		mode.composer.setText("? what is this");
		mode.isBtwMode = true;
		mode.updateEditorBorderColor();
		const editor = ui.node("editor");
		const line = ui.get(parentOf(editor));
		expect(ui.get(parentOf(line)).p.role).toBe("omp.editor.btw-ask");
		const chip = ui.get(line.c[0]!);
		expect(chip.p).toMatchObject({ role: "omp.composer.mode", title: "Asks a /btw side question" });
		expect(ui.get(chip.c[0]!).k).toBe("icon");
		expect(ui.get(chip.c[0]!).p).toMatchObject({ name: "question" });
		// The chip stands in for the sigil; the question stays prose.
		expect(editor.p.decor).toEqual([{ from: 0, to: 2, s: "hide" }]);
		expect(editor.p.lang).toBeUndefined();
		mode.isBtwMode = false;
		mode.updateEditorBorderColor();
		expect(ui.get(parentOf(ui.node("editor"))).c).toHaveLength(1);
		expect(ui.get(parentOf(line)).p.role).toBe("omp.editor");
	});

	it("labels a draft that would skip a mounted ask, without marking commands as skips", async () => {
		const { mode } = harness;
		await using ui = await nativeShell(mode.shell, { features: ["edit", "send"] });
		await mode.init({ suppressWelcomeIntro: true });
		await mode.initHooksAndCustomTools();
		const abort = new AbortController();
		const pending = mode.getToolUIContext()!.askDialog!(
			[{ id: "confirm", question: "Continue?", options: [{ label: "Yes" }, { label: "No" }] }],
			{ signal: abort.signal },
		);
		try {
			const { id } = ui.node("editor");
			const root = () => ui.get(parentOf(ui.get(parentOf(ui.get(id)))));
			const skipControl = () => ui.children(ui.node("row", "bar")).find(node => node.p.role === "omp.composer.skip");
			expect(root().p.folded).toBe(true);
			expect(ui.get(id).p.placeholder).toBe("Answer above, or type here to skip the questions");
			ui.send({ ev: "focus", sf: ui.sf, id });
			expect(root().p.folded).toBeUndefined();
			mode.composer.setText("/model");
			expect(skipControl()).toBeUndefined();

			mode.composer.setText("send this instead");
			const chip = ui.node("row", "mode");
			expect(ui.children(chip)[0]?.p.spans).toEqual([{ s: "warning", t: "skips ask" }]);
			const sent: string[] = [];
			mode.composer.onSubmit = text => {
				sent.push(text);
			};
			const skip = skipControl();
			expect(skip?.p.actions).toEqual({ click: "submit" });
			ui.send({ ev: "action", sf: ui.sf, id: skip!.id, act: "submit" });
			expect(sent).toEqual(["send this instead"]);
			expect(skipControl()).toBeUndefined();
		} finally {
			abort.abort();
			await pending;
		}
	});

	it("keeps excluded Bash and recorded Python drafts distinct, with the original code beneath the sigil chip", async () => {
		const { mode } = harness;
		await using ui = await nativeShell(mode.shell);
		mode.composer.setText("  !! ultrathink ls");
		mode.isBashMode = true;
		mode.updateEditorBorderColor();
		expect(ui.node("editor").p).toMatchObject({
			text: "  !! ultrathink ls",
			lang: "bash",
			decor: [{ from: 0, to: 5, s: "hide" }],
		});
		expect(ui.children(ui.node("row", "mode"))[0]?.p.name).toBe("eye-off");
		mode.isBashMode = false;
		mode.composer.setText("$df.describe()");
		mode.isPythonMode = true;
		mode.updateEditorBorderColor();
		expect(ui.node("editor").p).toMatchObject({ lang: "python", decor: [{ from: 0, to: 1, s: "hide" }] });
		expect(ui.children(ui.node("row", "mode")).map(node => node.p.name)).toEqual(["python"]);
	});

	it("shows the native agent lineage above the draft and uses its advertised ancestor and main actions", async () => {
		const { mode, session, tempDir } = harness;
		await using ui = await nativeShell(mode.shell, { features: ["edit", "send"] });
		await mode.init({ suppressWelcomeIntro: true });
		const registry = AgentRegistry.global();
		const makeWorker = () =>
			new AgentSession({
				agent: new Agent({
					initialState: { model: session.model, systemPrompt: ["Test"], tools: [], messages: [] },
				}),
				sessionManager: SessionManager.inMemory(tempDir.path()),
				settings: session.settings,
				modelRegistry: session.modelRegistry,
			});
		const parent = makeWorker();
		const child = makeWorker();
		const rootId = "ComposerAudit";
		const leafId = "ComposerScout";
		const outer = registry.register({
			id: rootId,
			parentId: MAIN_AGENT_ID,
			displayName: rootId,
			kind: "sub",
			session: parent,
			status: "running",
		});
		const inner = registry.register({
			id: leafId,
			parentId: rootId,
			displayName: leafId,
			kind: "sub",
			session: child,
			status: "running",
		});
		const input = () => ui.node("editor", "input");
		try {
			expect(input().p.placeholder).toBe("What are we cooking?");
			expect(await session.sessionManager.setSessionName("Fix login", "user")).toBe(true);
			mode.updateEditorBorderColor();
			expect(input().p.placeholder).toEqual([{ t: "Fix login", s: "em" }]);
			await mode.focusAgentSession(leafId);
			const header = ui.node("row", "focus");
			const line = ui.node("row", "line");
			expect(parentOf(header)).toBe(parentOf(line));
			const children = ui.get(parentOf(line)).c;
			expect(children.indexOf(header.id)).toBeLessThan(children.indexOf(line.id));
			expect(ui.node("text", "agent").p.text).toBe(leafId);
			expect(input().p.placeholder).toBe(`Message ${leafId}`);
			expect(ui.node("text", `crumb:${rootId}`).p.actions).toEqual({ click: `focus:${rootId}` });
			mode.composer.setPredictions({ choices: () => ["run the tests"], shown: () => {}, accepted: () => {} });
			expect(input().p).toMatchObject({ ghost: "run the tests" });
			expect(input().p.placeholder).toBeUndefined();
			ui.type("run");
			expect(input().p).toMatchObject({ text: "run", ghost: " the tests" });
			mode.composer.setPredictions(undefined);
			mode.composer.setText("");
			const routing = vi.spyOn(mode, "focusAgentSession");
			ui.click("text", `crumb:${rootId}`);
			await routing.mock.results.at(-1)?.value;
			expect(mode.viewSession).toBe(parent);
			expect(ui.node("text", "agent").p.text).toBe(rootId);
			expect(input().p.placeholder).toBe(`Message ${rootId}`);
			ui.click("row", "exit");
			await routing.mock.results.at(-1)?.value;
			expect(mode.viewSession).toBe(session);
			expect(input().p.placeholder).toEqual([{ t: "Fix login", s: "em" }]);
			expect(ui.children(ui.get(parentOf(line))).some(node => node.p.role === "omp.composer.focus")).toBe(false);
		} finally {
			await mode.unfocusSession();
			registry.unregister(leafId, inner);
			registry.unregister(rootId, outer);
			await child.dispose();
			await parent.dispose();
		}
	});

	it("updates only the native rate readout while generation samples change, then removes it on reset", async () => {
		const { mode, session } = harness;
		cfgStatusLineCompactThinkingLevel.override(session.settings, false);
		mode.statusLine.reloadSettings();
		session.setThinkingLevel(Effort.High);
		mode.statusLine.refresh();
		await using ui = await nativeShell(mode.shell, { features: ["edit", "send"] });
		const bar = () => ui.children(ui.node("row", "bar"));
		const roles = () => bar().map(node => node.p.role ?? "gap");
		const initial = roles();
		const effort = initial.indexOf("omp.composer.effort");
		expect(initial).toContain("omp.composer.effort");
		session.tokenRate.seed(318, 10_000);
		mode.statusLine.refresh();
		expect(roles()).toEqual(initial);

		cfgComposerTokenRate.override(session.settings, true);
		await Promise.resolve();
		const withRate = initial.toSpliced(effort + 1, 0, "omp.composer.rate");
		expect(roles()).toEqual(withRate);
		expect(ui.node("rate", "rate").p).toMatchObject({ value: 31.8, unit: "tok/s" });
		const ids = bar().map(node => node.id);
		session.tokenRate.seed(324, 10_000);
		mode.statusLine.refresh();
		expect(ui.node("rate", "rate").p.value).toBe(32.4);
		expect(bar().map(node => node.id)).toEqual(ids);

		session.tokenRate.reset();
		mode.statusLine.refresh();
		expect(roles()).toEqual(initial);
	});

	it("keeps the native mic cancellable during startup and holds dictated words as a draft until Send", async () => {
		const { mode, term, session } = harness;
		await using ui = await nativeShell(mode.shell, { features: ["edit", "send"] });
		await mode.init({ suppressWelcomeIntro: true });
		const input = ui.node("editor", "input").id;
		const send = ui.node("kbd", "send").id;
		const mic = () => ui.node("row", "dictation");
		const submitted: string[] = [];
		mode.composer.onSubmit = text => submitted.push(text);
		mode.composer.setText("existing draft");
		expect(() => mic()).toThrow();

		// Replace only device work; route native actions through the real composer and mode.
		const pending = Promise.withResolvers<void>();
		let state: SttState = "idle";
		let target: SttTarget | undefined;
		const start = vi.spyOn(STTController.prototype, "start").mockImplementation(async function (
			this: STTController,
			draft,
			options,
		) {
			Object.defineProperty(this, "state", { configurable: true, get: () => state });
			expect(options.manualSubmit).toBe(true);
			target = draft;
			if (start.mock.calls.length === 1) return pending.promise;
			term.frame.dictation.set((state = "recording"));
		});
		const stop = vi.spyOn(STTController.prototype, "stop").mockImplementation(async () => {
			if (state === "idle") {
				pending.resolve();
				return;
			}
			term.frame.dictation.set((state = "transcribing"));
		});
		cfgSttEnabled.override(session.settings, true);
		await Promise.resolve();
		const microphone = mic().id;
		const click = () => ui.send({ ev: "action", sf: ui.sf, id: microphone, act: "dictation.toggle" });
		const assertMic = (kind: string, name?: string) => {
			const children = ui.get(parentOf(ui.get(send))).c;
			expect(children[children.indexOf(send) - 1]).toBe(microphone);
			const indicator = ui.children(mic())[0];
			expect(indicator?.k).toBe(kind);
			if (name !== undefined) expect(indicator?.p.name).toBe(name);
		};
		const assertSendBlocked = () => {
			expect(ui.get(send).p.actions).toBeUndefined();
			expect(ui.get(input).p.sendable).toBe(false);
			ui.send({ ev: "action", sf: ui.sf, id: send, act: "submit" });
			ui.send({ ev: "send", sf: ui.sf, id: input, text: "must not replace draft" });
			ui.send({ ev: "focus", sf: ui.sf, id: input });
			ui.type("\r");
			expect(submitted).toEqual([]);
			expect(mode.composer.text()).toBe("existing draft");
		};
		assertMic("icon", "mic");
		mode.shell.surface.focus(null);
		expect(ui.surface().focus).not.toBe(input);
		click();
		assertMic("spinner");
		expect(mic().p.tone).toBe("pending");
		expect(ui.get(input).p.sendable).toBe(true);
		click();
		await pending.promise;
		await start.mock.results[0]?.value;
		await Promise.resolve();
		assertMic("icon", "mic");
		expect(stop).toHaveBeenCalledTimes(1);

		click();
		assertMic("icon", "stop");
		expect(mic().p.tone).toBe("error");
		assertSendBlocked();
		click();
		assertMic("spinner");
		expect(mic().p.actions).toBeUndefined();
		click();
		expect(start).toHaveBeenCalledTimes(2);
		expect(stop).toHaveBeenCalledTimes(2);
		assertSendBlocked();

		target?.commitVolatileText(" dictated words submit");
		term.frame.dictation.set((state = "idle"));
		expect(submitted).toEqual([]);
		expect(ui.get(input).p).toMatchObject({ text: "existing draft dictated words submit", sendable: true });
		ui.click("kbd", "send");
		expect(submitted).toEqual(["existing draft dictated words submit"]);
		expect(mode.composer.text()).toBe("");
		cfgSttEnabled.override(session.settings, false);
		await Promise.resolve();
		expect(() => mic()).toThrow();
		click();
		expect(start).toHaveBeenCalledTimes(2);
	});

	it("keeps a native queued draft on the typed line and marks the actual queue list items", async () => {
		const { mode } = harness;
		await using ui = await nativeShell(mode.shell, { features: ["edit", "send"] });
		await mode.init({ suppressWelcomeIntro: true });
		const input = () => ui.node("editor", "input");
		for (const prefix of ["->", "=>"]) {
			mode.composer.setText("");
			ui.type(`${prefix} add`);
			expect(input().p).toMatchObject({
				text: `${prefix} add`,
				cursor: 6,
				decor: [{ from: 0, to: 2, s: "dim" }],
			});
		}
		const list = "=> \n1. Alpha\n   1. nested prose\n2. Beta\n";
		for (const text of [list, list.replaceAll("\n", "\r\n"), list.replace(" \n", " ")]) {
			mode.composer.setText(text);
			expect(input().p.decor).toEqual([
				{ from: 0, to: 2, s: "dim" },
				{ from: text.indexOf("1."), to: text.indexOf("1.") + 2, s: "accent" },
				{ from: text.indexOf("2."), to: text.indexOf("2.") + 2, s: "accent" },
			]);
		}
		mode.composer.setText(list.replace("2.", "8."));
		expect(input().p.decor).toEqual([{ from: 0, to: 2, s: "dim" }]);
		mode.composer.setText("=> first\n=> prose");
		expect(input().p.decor).toEqual([{ from: 0, to: 2, s: "dim" }]);
	});

	it("expands the terminal queue via its own binding and gives plain Up to the queue only at a blank draft", async () => {
		const { mode, term, session } = harness;
		await mode.init({ suppressWelcomeIntro: true });
		const queued = Array.from({ length: 10 }, (_, index) => `queued line ${index + 1}`).join("\n");
		session.agent.steer({ role: "user", content: queued, timestamp: Date.now() });
		mode.updatePendingMessagesDisplay();
		const paint = () => {
			mode.shell.host?.renderNow();
			return term.screen().join("\n");
		};
		expect(paint()).toContain("to expand");
		expect(paint()).not.toContain("queued line 10");
		const [toggle] = mode.keybindings.keysFor("app.message.expandQueue");
		term.press(toggle!);
		expect(paint()).toContain("queued line 10");
		term.press(toggle!);
		expect(paint()).not.toContain("queued line 10");

		mode.composer.addToHistory("older history");
		mode.composer.setText("keep the first line\nand the next one");
		paint();
		term.press("up");
		expect(mode.composer.text()).toBe("keep the first line\nand the next one");
		expect(mode.composer.cursor()).toBeLessThan("keep the first line\n".length);
		expect(session.getQueuedMessages().steering).toEqual([queued]);

		mode.composer.setText("   ");
		paint();
		term.press("up");
		expect(mode.composer.text()).toBe(queued);
		expect(session.getQueuedMessages().steering).toEqual([]);
		mode.composer.setText("");
		paint();
		term.press("up");
		expect(mode.composer.text()).toBe("older history");
	});

	it("reports manual snapcompaction once, in the token divider", async () => {
		const { mode, session } = harness;
		const manager = session.sessionManager;
		manager.appendMessage({ role: "user", content: "Earlier work", timestamp: 1 });
		manager.appendMessage(message);
		const firstKeptEntryId = manager.appendMessage({ role: "user", content: "Continue", timestamp: 11 });
		vi.spyOn(session, "compact").mockImplementation(async () => {
			const summary = "Earlier work summarized";
			const tokensBefore = 692_000;
			manager.appendCompaction(summary, undefined, firstKeptEntryId, tokensBefore, {
				method: "snapcompact",
				tokensAfter: 98_000,
			});
			session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
			return { summary, firstKeptEntryId, tokensBefore, details: { method: "snapcompact" } };
		});
		await using ui = await nativeShell(mode.shell);
		expect(await mode.handleCompactCommand()).toBe("ok");
		const rows = ui.surface().main.filter(node => JSON.stringify(ui.tree(node.id)).includes("Snapcompacted"));
		expect(rows.map(node => node.p.role)).toEqual(["omp.compaction"]);
	});

	it("marks a cancellable compaction on the context meter on cold resume and model switch, cancelled by Backspace at offset 0 or a click", async () => {
		const { mode, session } = harness;
		session.sessionManager.appendMessage({ role: "user", content: "initial prompt", timestamp: 1 });
		session.sessionManager.appendMessage(message);
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		cfgCompactionIdleEnabled.set(session.settings, true);
		cfgCompactionIdleMethodOrder.set(session.settings, ["shake"]);
		cfgCompactionIdleThresholdTokens.set(session.settings, 1);
		cfgCompactionSpotlightTargetTokens.set(session.settings, 80_000);
		session.modelRegistry.authStorage.keys.setRuntime("openai", "test-key");
		mode.eventController.subscribeToAgent();
		new InputController(mode).setupKeyHandlers();
		mode.syncComposerState();
		await using ui = await nativeShell(mode.shell);

		const meter = () => ui.node("meter", "context");
		const cancelling = expect.objectContaining({ act: "compaction.cancel" });
		// Old resumed session (timestamp: 10) is already marked before any model switch; the draft's line holds no chip.
		expect(session.getPendingColdCompaction()).toMatchObject({
			method: "shake",
			reason: "idle-timeout",
			targetTokens: 80_000,
		});
		expect(meter().p.marks).toContainEqual({
			at: expect.any(Number),
			icon: "context.shrink",
			tone: "accent",
			title: "Shake to <80k tokens on send (cold resume) · ⌫ at start or click to cancel",
			act: "compaction.cancel",
		});
		expect(ui.get(parentOf(ui.node("editor"))).c).toHaveLength(1);

		// Pressing Backspace at offset 0 cancels the pending cold-resume compaction and clears the mark.
		mode.composer.field.handlers.onKey?.({ id: "backspace", kind: "press", raw: "\x7f" });
		expect(session.getPendingColdCompaction()).toBeUndefined();
		expect(meter().p.marks ?? []).not.toContainEqual(cancelling);

		// Switching models afterwards re-arms it as a model-switch compaction; a click on the mark cancels that.
		const other = getBundledModel("openai", "gpt-4o-mini")!;
		await session.setModel(other);
		await Promise.resolve();
		expect(session.getPendingColdCompaction()).toMatchObject({
			method: "shake",
			reason: "model-switch",
			targetTokens: 80_000,
		});
		expect(meter().p.marks).toContainEqual(
			expect.objectContaining({
				title: "Shake to <80k tokens on send (model switch) · ⌫ at start or click to cancel",
				act: "compaction.cancel",
			}),
		);
		ui.send({ ev: "action", sf: ui.sf, id: meter().id, act: "compaction.cancel" });
		expect(session.getPendingColdCompaction()).toBeUndefined();
		expect(meter().p.marks ?? []).not.toContainEqual(cancelling);
	});
});
