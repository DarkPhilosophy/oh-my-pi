import { afterEach, describe, expect, it } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { hyperlinkTarget } from "@oh-my-pi/pi-tui/text/osc";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { formatBackgroundNotice, type BashToolDetails } from "../../src/tools/details/bash";
import { printRows } from "../../src/ui/print-rows";
import "../../src/ui/styles";
import { paintFrame } from "../../src/ui/styles/tools/frame";
import "../../src/ui/tools";
import { ToolBlock, ToolCall } from "../../src/ui/transcript/tool-block";
import { setCopyChipHandlerReady } from "../../src/utils/copy-chip";
import { resolveCopyBlock } from "../../src/utils/copy-store";

import { nativeShell } from "../helpers/native-shell";
function bash(args: unknown, shellVisualization = false): ToolCall {
	return new ToolCall({ name: "bash", id: "bash", args, shellVisualization });
}

function frame(output: string, details?: Partial<BashToolDetails>, isError = false) {
	return { content: [{ type: "text" as const, text: output }], details, isError };
}

function result(call: ToolCall, output: string, details?: Partial<BashToolDetails>, isError = false): void {
	call.setExecutionStarted();
	call.updateResult(frame(output, details, isError), false);
}

function render(call: ToolCall, width = 120, hyperlinks = false): string[] {
	return printRows(() => ToolBlock({ call }), width, { hyperlinks, now: 0 });
}

const plain = (call: ToolCall, width?: number): string[] => render(call, width).map(line => Bun.stripANSI(line));
const text = (call: ToolCall, width?: number): string => plain(call, width).join("\n");
const footer = (call: ToolCall): string => plain(call).find(line => line.startsWith("╰")) ?? "";

function commandPane(call: ToolCall, width: number): string[] {
	const rows = plain(call, width);
	const top = rows.findIndex(row => row.startsWith("╭"));
	const next = rows.findIndex((row, i) => i > top && /^[├╰]/u.test(row));
	return rows.slice(top + 1, next);
}

function copies(call: ToolCall): { row: string; source: string | undefined }[] {
	return render(call, 120, true).flatMap(row => {
		const target = hyperlinkTarget(row);
		return target?.startsWith("omp-copy:") ? [{ row: Bun.stripANSI(row), source: resolveCopyBlock(target) }] : [];
	});
}

afterEach(() => setCopyChipHandlerReady(false));

describe("Bash terminal card", () => {
	it("labels its pending frame without putting the command in the heading", () => {
		const call = bash({ command: "sleep 30" });
		const head = plain(call, 60).find(row => row.startsWith("╭"));
		expect(head).toContain("Bash");
		expect(head).not.toContain("sleep 30");
		expect(commandPane(call, 60).join("\n")).toContain("$ sleep 30");
	});

	it("retains both ends of a collapsed command without opening on settlement", () => {
		const command = Array.from({ length: 60 }, (_, i) => `echo step_${i};`).join("\n");
		const call = bash({ command });
		call.setArgsComplete();
		const pending = commandPane(call, 100);
		const sourceStage = () => {
			const rows = render(call, 100);
			const end = rows.findIndex(row => /^[├╰]/u.test(Bun.stripANSI(row)));
			return rows.slice(0, end);
		};
		const pendingBytes = sourceStage();
		expect(pending.join("\n")).toContain("echo step_0;");
		expect(pending.join("\n")).toContain("echo step_59;");
		expect(pending.join("\n")).toMatch(/\d+ earlier lines, showing \d+ of 60/u);
		expect(pending.join("\n")).not.toContain("echo step_2;");
		call.setExecutionStarted();
		call.updateResult(frame("live output"), true);
		expect(sourceStage()).toEqual(pendingBytes);
		call.updateResult(frame("done output"), false);
		expect(sourceStage()).toEqual(pendingBytes);
		call.setExpanded(true);
		expect(commandPane(call, 100).join("\n")).toContain("echo step_2;");
		expect(commandPane(call, 100).join("\n")).not.toContain("earlier lines");
	});

	it("places the source link on Output and copies only a settled foreground result on the bottom edge", () => {
		const command = "printf\t'hello\\n'";
		const output = "a\tb\r\n \n";
		const call = bash({ command });
		setCopyChipHandlerReady(true);
		call.setArgsComplete();
		expect(copies(call)).toEqual([]);
		call.setExecutionStarted();
		const input = { row: expect.stringMatching(/^├.*Output.*\[copy input\]/u), source: command };
		expect(copies(call)).toEqual([input]);
		call.updateResult(frame(output), true);
		expect(copies(call)).toEqual([input]);
		call.updateResult(frame(output), false);
		expect(copies(call)).toEqual([input, { row: expect.stringMatching(/^╰.*\[copy output\]/u), source: output }]);

		const detached = bash({ command });
		result(detached, output, { async: { state: "running", jobId: "job-1", type: "bash" } });
		expect(copies(detached)).toEqual([input]);
	});

	it("keeps a running divider and its copy action on one border when there is no room for a step", () => {
		const { rows } = paintFrame(currentTheme(), 60, {
			stage: { liveWidth: 60 },
			sections: [
				{ lines: ["x".repeat(52)] },
				{ label: "Output · Running", action: "[copy input]", lines: ["live text"] },
			],
		});
		const plainRows = rows.map(row => Bun.stripANSI(row));
		expect(plainRows[2]).toMatch(/^├.*Output · Running.*\[copy input\].*┤$/u);
		expect(plainRows[3]).toMatch(/^│.*live text.*│$/u);
		expect(plainRows.map(visibleWidth)).toEqual([60, 60, 60, 60, 60]);

		const command = `echo ${"x".repeat(45)}`;
		const call = bash({ command });
		setCopyChipHandlerReady(true);
		call.setArgsComplete();
		call.setExecutionStarted();
		call.updateResult(frame(`live text ${"x".repeat(51)}`), true);
		const rendered = render(call, 60, true);
		const divider = rendered.find(row => Bun.stripANSI(row).startsWith("├"))!;
		expect(Bun.stripANSI(divider)).toMatch(/^├.*Output.*\[copy input\].*┤$/u);
		expect(resolveCopyBlock(hyperlinkTarget(divider)!)).toBe(command);
	});

	it("escapes visible env values and shortens and untabs the command preview", () => {
		const home = os.homedir();
		const call = bash({
			command: "printf\t'%s' \"$TEXT\"",
			cwd: path.join(home, "demo"),
			env: { TEXT: 'a "b"\nc', DEBUG: true },
		});
		const rows = text(call);
		expect(rows).toContain('DEBUG="true" TEXT="a \\"b\\"\\nc"');
		expect(rows).toContain("~/demo");
		expect(rows).not.toContain(home);
		expect(rows).not.toContain("\t");
	});

	it("previews an unfinished env value but stops at the closing env object", () => {
		const call = bash({ command: "ls", __partialJson: '{"env":{"A":"first\\nsecond' });
		expect(text(call)).toContain('A="first\\nsecond"');
		call.updateArgs({ command: "ls", __partialJson: '{"env":{"A":"a","B":"b"},"command":"ls' });
		expect(text(call)).toContain('A="a" B="b"');
		expect(text(call)).not.toContain("command=");
	});

	it("strips only generated notices, keeping matching stdout and reporting the effective timeout", () => {
		const call = bash({ command: "benchmark", timeout: 1200 });
		const line = "Wall time: 0.02 seconds";
		result(call, `${line}\n\n${line}`, { timeoutSeconds: 120, wallTimeMs: 20 });
		for (const expanded of [false, true]) {
			call.setExpanded(expanded);
			expect(text(call).split(line)).toHaveLength(2);
			expect(footer(call)).toContain("20ms/2m");
			expect(footer(call)).not.toContain("/20m");
		}
	});

	it("uses warning instead of error styling for command timeout", () => {
		const call = bash({ command: "sleep 3", timeout: 1 });
		result(call, "[Command timed out after 1 seconds]\n", { timeoutSeconds: 1, timedOut: true }, true);
		const rows = render(call).join("\n");
		const theme = currentTheme();
		expect(rows).toContain(theme.fg("warning", "").replace("\x1b[39m", ""));
		expect(rows).not.toContain(theme.fg("error", "").replace("\x1b[39m", ""));
	});

	it("folds exit, artifact and wall time notices into their footer facts", () => {
		const call = bash({ command: "false" });
		result(
			call,
			"boom\n[raw output: local://13.log]\n\nWall time: 0.02 seconds\n\nCommand exited with code 1",
			{ timeoutSeconds: 300, wallTimeMs: 20, exitCode: 1 },
			true,
		);
		const visible = text(call);
		expect(visible).toContain("boom");
		expect(footer(call)).toContain("20ms/5m");
		expect(footer(call)).toContain("local://13.log");
		expect(footer(call)).toContain(`${currentTheme().symbols.symbol("status.error")} 1`);
		expect(visible).not.toMatch(/\[raw output:|Wall time:|Command exited with code/u);
	});

	it("shows a ready service, its output and PID without a command timeout", () => {
		const call = bash({ command: "bun run dev", name: "web", ready: { log: "READY" } });
		result(call, "web: ready pid=42 ready\nREADY\nlistening", {
			service: { name: "web", state: "ready", ready: true, timedOut: false, pid: 42 },
		});
		expect(text(call)).toContain("listening");
		expect(footer(call)).toContain(`${currentTheme().symbols.symbol("status.success")} ready`);
		expect(footer(call)).toContain("#42");
		expect(footer(call)).not.toContain(currentTheme().symbols.symbol("status.pending"));
	});

	it("strips both legacy and current background notices but keeps the job's receipt", () => {
		for (const notice of [
			"Backgrounded as job bash-42; its output is injected into the conversation as a follow-up the moment it finishes.",
			formatBackgroundNotice("bash-42", 300),
			formatBackgroundNotice("bash-42", undefined),
		]) {
			const call = bash({ command: "sleep 30" });
			result(call, `started\n\n${notice}`, { async: { state: "running", jobId: "bash-42", type: "bash" } });
			const rows = text(call);
			expect(rows).toContain("started");
			expect(rows).toContain("Output");
			expect(footer(call)).toContain("bash-42");
			expect(rows).not.toMatch(/injected into the conversation|Do NOT poll|deadline/u);
		}
	});

	it("keeps the interpreted command when a job returns before its first trace", () => {
		const call = bash({ command: 'cd /elsewhere && for v in a b; do echo "$v" || break; done' }, true);
		call.setArgsComplete();
		const first = commandPane(call, 90);
		expect(first.join("\n")).toContain("for v");
		expect(first.join("\n")).not.toContain("echo");
		result(call, "", { async: { state: "running", jobId: "job-1", type: "bash" }, cwd: "/elsewhere" });
		expect(commandPane(call, 90)).toEqual(first);
	});

	it("wraps an interpreted pipeline argument under its command without breaking the frame", () => {
		const command = `pip3 list 2>/dev/null | grep -i -E "onnx|torch|ultralytics|opencv|numpy|espeak|sounddevice|piper|mediapipe|tflite|tf-|tensorflow"; sw_vers`;
		const call = bash({ command }, true);
		const width = 77;
		const rows = commandPane(call, width);
		for (const row of rows) {
			expect(visibleWidth(row)).toBe(width);
			expect(row).toMatch(/^│.*│$/u);
		}
		const inner = rows.map(row => row.slice(1, -1));
		const indent = (row: string) => row.length - row.trimStart().length;
		const topLevel = inner.find(row => row.includes("sw_vers"));
		const body = inner.filter(row => /onnx|tensorflow/u.test(row));
		expect(topLevel).toBeDefined();
		expect(body.join("").replace(/\s/g, "")).toContain("tflite|tf-|tensorflow");
		for (const row of body) expect(indent(row)).toBeGreaterThan(indent(topLevel!));
	});

	it("preserves syntax colors beyond the first row of a settled multiline command", () => {
		const call = bash({ command: 'for f in a b; do\n\techo "$f"\ndone' });
		result(call, "ok", { exitCode: 0 });
		const rows = render(call);
		const theme = currentTheme();
		for (const needle of ["for f in", 'echo "$f"', "done"]) {
			const row = rows.find(line => Bun.stripANSI(line).includes(needle));
			if (!row) throw new Error(`Missing command row: ${needle}`);
			expect(row.slice(row.indexOf("│") + 1, row.lastIndexOf("│"))).toMatch(
				/\x1b\[(?:38;[25];[\d;]+|[39][0-7])m(?=[a-z"'])/u,
			);
		}
		expect(footer(call)).not.toContain(theme.symbols.symbol("status.error"));
	});

	it("keeps surrounding stdout as text without forwarding device-control sequences", () => {
		const call = bash({ command: "display text" });
		const sixel = "\x1bPqabc\x1b\\";
		result(call, `above\n${sixel}\nbelow`);
		expect(text(call)).toContain("above");
		expect(text(call)).toContain("below");
		expect(render(call).join("\n")).not.toContain(sixel);
	});

	it("shortens and bounds minimizer labels for the terminal and native peer", async () => {
		const call = bash({ command: "lint" });
		const filter = `\x1b[31m${path.join(os.homedir(), "bin", "lint")}\x1b[0m\tbad\u0007\n ${"界".repeat(30)}`;
		result(call, "1 error", { meta: { minimized: { filter, inputBytes: 1960, outputBytes: 27, artifactId: "2" } } });
		const row = footer(call);
		expect(row).toContain("~/bin/lint bad");
		expect(row).toContain("1.9KB → 27B");
		expect(row).toMatch(/界… 1\.9KB/u);
		expect(row).not.toContain(os.homedir());
		expect(render(call).join("\n")).not.toMatch(/\x1b\[31m|\x07|\t/u);
		expect(visibleWidth(row)).toBeLessThanOrEqual(120);

		await using peer = await nativeShell();
		peer.shell.transcript.append(() => ToolBlock({ call }));
		peer.shell.host?.renderNow();
		const tool = peer.node("tool");
		const wire = JSON.stringify(peer.tree(tool.id));
		expect(wire).toContain("Minimized ~/bin/lint bad");
		expect(wire).toContain("界… 1.9KB → 27B");
		expect(wire).not.toContain(os.homedir());
	});
});
