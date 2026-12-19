import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { jsx } from "@oh-my-pi/pi-tui/jsx-runtime";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as advisorFiles from "../src/advisor";
import { CombinedAutocompleteProvider } from "../src/autocomplete/autocomplete";
import { ModelRegistry } from "../src/config/model-registry";
import { resetSettingsForTest, Settings } from "../src/config/settings";
import { presentUsageRow } from "../src/modes/controllers/event-blocks";
import { InteractiveMode } from "../src/modes/interactive-mode";
import { USAGE_ITEMS } from "../src/modes/view-model/overlays/usage-row";
import { AgentSession } from "../src/session/agent-session";
import { SessionManager } from "../src/session/session-manager";
import type { EvalToolDetails } from "../src/tools/details/eval";
import { ToolBlock, ToolCall } from "../src/ui/transcript/tool-block";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { createModeTerminal, type ModeTerminal } from "./helpers/mode-terminal";

const prior = Array.from({ length: 40 }, (_, index) => `PRIOR_CARD_ROW_${index}`);
const bashTail = Array.from({ length: 10 }, (_, index) => `BASH_OUT_${index + 41}`);

let temp: TempDir;
let session: AgentSession;
let mode: InteractiveMode;
let terminal: ModeTerminal;

beforeEach(async () => {
	resetSettingsForTest();
	temp = await TempDir.create("command-entry-frames-");
	await Settings.init({ inMemory: true, cwd: temp.path(), agentDir: temp.path() });
	const settings = Settings.isolated({ "display.commandSuggestionsPopup": true, "startup.quiet": true });
	const modelRegistry = new ModelRegistry(createInMemoryAuthStorage());
	const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected the bundled test model");
	session = new AgentSession({
		agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
		sessionManager: SessionManager.inMemory(temp.path()),
		settings,
		modelRegistry,
	});
	vi.spyOn(session, "prompt").mockImplementation(async () => {
		throw new Error("Command-entry tests must not invoke a model");
	});
	vi.spyOn(advisorFiles, "resolveAdvisorConfigEditPath").mockImplementation(async scope =>
		temp.join(scope, "WATCHDOG.yml"),
	);
	vi.spyOn(advisorFiles, "loadWatchdogConfigFile").mockResolvedValue({ advisors: [{ name: "Preview reviewer" }] });
	vi.spyOn(advisorFiles, "saveWatchdogConfigFile").mockImplementation(async () => {
		throw new Error("Opening and closing the advisor editor must not save configuration");
	});
	terminal = createModeTerminal({ columns: 120, rows: 32, settings });
	mode = new InteractiveMode(session, "test", undefined, undefined, undefined, undefined, terminal.frame);
	await mode.init({ suppressWelcomeIntro: true });
	void mode.getUserInput();
});

afterEach(async () => {
	mode?.stop();
	await mode?.shell.stop();
	terminal?.dispose();
	if (session) Reflect.deleteProperty(session, "isStreaming");
	await session?.dispose();
	await temp?.remove();
	vi.restoreAllMocks();
	resetSettingsForTest();
});

function mountSettled(call: ToolCall): void {
	const { transcript } = mode.shell;
	transcript.settle(transcript.append(() => ToolBlock({ call })));
}

async function mountCompletedFrames(): Promise<void> {
	const { transcript } = mode.shell;
	transcript.settle(transcript.append(() => jsx("rows", { lines: prior })));
	const code = Array.from({ length: 26 }, (_, index) => `const EVAL_CODE_${index} = ${index};`).join("\n");
	const evaluation = new ToolCall({ name: "eval", id: "command-eval", args: { language: "js", code } });
	const details: EvalToolDetails = {
		language: "js",
		languages: ["js"],
		cells: [{ index: 0, code, language: "js", output: "EVAL_RESULT_COMPLETE", status: "complete", statusEvents: [] }],
	};
	evaluation.updateResult({ content: [{ type: "text", text: "EVAL_RESULT_COMPLETE" }], details }, false);
	mountSettled(evaluation);
	const bash = new ToolCall({ name: "bash", id: "command-bash", args: { command: "echo BASH_COMMAND_ANCHOR" } });
	const text = Array.from({ length: 51 }, (_, index) => `BASH_OUT_${index}`).join("\n");
	bash.updateResult({ content: [{ type: "text", text }], details: { exitCode: 0 } }, false);
	mountSettled(bash);
	presentUsageRow(mode, {
		usage: { input: 11, output: 7, cacheRead: 0, cacheWrite: 0 },
		durationMs: 1000,
		items: new Set(USAGE_ITEMS),
	});
	await terminal.waitFor(rows => rows.some(row => row.includes("7.0/s")));
	expect(terminal.scrollback()).toContain(prior[0]!);
	Object.defineProperty(session, "isStreaming", { configurable: true, get: () => true });
}

function expectCompletedFrames(): void {
	const tape = terminal.text();
	const rows = tape.split("\n");
	expect(Array.from(tape.matchAll(/\bPRIOR_CARD_ROW_\d+\b/g), match => match[0])).toEqual(prior);
	expect(Array.from(tape.matchAll(/\bBASH_OUT_\d+\b/g), match => match[0])).toEqual(bashTail);
	const lastOutput = rows.findIndex(row => row.includes("BASH_OUT_50"));
	const usage = rows.findIndex(row => row.includes("7.0/s"));
	expect(usage).toBeGreaterThan(lastOutput);
	expect(rows.slice(lastOutput + 1, usage).some(row => /^[╰└]/u.test(row))).toBe(true);
	const evalResult = rows.findIndex(row => row.includes("EVAL_RESULT_COMPLETE"));
	const bashCommand = rows.findIndex(row => row.includes("BASH_COMMAND_ANCHOR"));
	expect(evalResult).toBeGreaterThanOrEqual(0);
	expect(bashCommand).toBeGreaterThan(evalResult);
	expect(rows.slice(evalResult + 1, bashCommand).some(row => /^[╰└]/u.test(row))).toBe(true);
	expect(rows.filter(row => row.includes("EVAL_RESULT_COMPLETE"))).toHaveLength(1);
}

describe("command entry preserves completed tool frames", () => {
	it.each(["/advisor configure", "/adisor configure"])(
		"keeps both completed frames after clearing %s",
		async command => {
			await mountCompletedFrames();
			mode.composer.setAutocomplete(new CombinedAutocompleteProvider([{ name: "advisor" }, { name: "other" }]));
			expectCompletedFrames();
			const mark = terminal.memory.output.length;
			terminal.type("/");
			await terminal.waitFor(rows => rows.some(row => /│\s+❯ advisor\s+│/u.test(row)), 2000);
			terminal.type(command.slice(1));
			await terminal.waitFor(rows => rows.some(row => row.includes(command)), 2000);
			terminal.press("ctrl+u");
			await terminal.waitFor(rows => rows.every(row => !row.includes(command)), 2000);
			expectCompletedFrames();
			expect(terminal.memory.output.slice(mark).join("")).not.toContain("\x1b[3J");
			expect(session.prompt).not.toHaveBeenCalled();
		},
	);

	it("closes the live advisor overlay without cropping completed frames", async () => {
		await mountCompletedFrames();
		const mark = terminal.memory.output.length;
		terminal.type("/advisor configure");
		await terminal.waitFor(rows => rows.some(row => row.includes("/advisor configure")));
		terminal.press("enter");
		await terminal.waitFor(rows => rows.some(row => row.includes("Global")));
		terminal.press("esc");
		await terminal.waitFor(rows => rows.every(row => !row.includes("Global")));
		expectCompletedFrames();
		expect(terminal.memory.output.slice(mark).join("")).not.toContain("\x1b[3J");
		expect(advisorFiles.saveWatchdogConfigFile).not.toHaveBeenCalled();
		expect(session.prompt).not.toHaveBeenCalled();
	});

	it("replaces a tall edit preview with both short error lines and a closed frame", async () => {
		const { transcript } = mode.shell;
		transcript.settle(transcript.append(() => jsx("rows", { lines: prior })));
		const path = "fixture.ts";
		const call = new ToolCall({ name: "edit", id: "failed-edit", args: { path } });
		call.setRenderContext({ editMode: "hashline" });
		const block = transcript.append(() => ToolBlock({ call }));
		call.setArgsComplete();
		call.setExecutionStarted();
		const diff = Array.from({ length: 40 }, (_, index) => `+${index + 1}|preview_${index}`).join("\n");
		call.updateStreamPreview({ generation: 1, streaming: false, files: [{ path, diff }] });
		await terminal.waitFor(rows => rows.some(row => row.includes("preview_39")));
		const mark = terminal.memory.output.length;
		call.updateResult(
			{ content: [{ type: "text", text: "EDIT_ERROR_FIRST\nEDIT_ERROR_SECOND" }], isError: true },
			false,
		);
		transcript.settle(block);
		await terminal.waitFor(rows => rows.some(row => row.includes("EDIT_ERROR_SECOND")));
		const rows = terminal.screen();
		const first = rows.findIndex(row => row.includes("EDIT_ERROR_FIRST"));
		const second = rows.findIndex(row => row.includes("EDIT_ERROR_SECOND"));
		expect(first).toBeGreaterThanOrEqual(0);
		expect(second).toBe(first + 1);
		expect(rows[second + 1]).toMatch(/^[╰└]/u);
		expect(terminal.text()).not.toMatch(/preview_\d+/);
		expect(terminal.memory.output.slice(mark).join("")).not.toContain("\x1b[3J");
	});
});
