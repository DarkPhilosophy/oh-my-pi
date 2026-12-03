import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import { evalToolSandbox, PYTHON_INTEGRATION } from "../helpers/codingagen-11";

const sandbox = evalToolSandbox("eval-shell-helper");

const CELLS = {
	js: [
		// oxlint-disable-next-line no-template-curly-in-string -- literal shell/JS text under test
		"const quoted = await sh`sleep 0.2; printf '%s|' ${['a b', \"c'd\"]} ${'$HOME'}`;",
		"await sh('cd sub');",
		"const cwd = (await sh('pwd -P')).trim();",
		"let failure;",
		"try { await sh('echo boom; exit 3'); } catch (error) { failure = { name: error.name, code: error.exitCode, output: error.output }; }",
		"print('RESULT ' + JSON.stringify({ quoted, cwd, failure }));",
	].join("\n"),
	py: [
		"import json",
		"quoted = sh(\"sleep 0.2; printf '%s|' 'a b' $(echo nested)\")",
		'sh("cd sub")',
		'cwd = sh("pwd -P").strip()',
		"try:",
		'    sh("echo boom; exit 3")',
		"except ShellError as error:",
		'    failure = {"name": type(error).__name__, "code": error.exit_code, "output": error.output}',
		'print("RESULT " + json.dumps({"quoted": quoted, "cwd": cwd, "failure": failure}))',
	].join("\n"),
};

/** Runs the cell in a session whose `bash` tool would auto-background anything slower than 10 ms; `sh` must not. */
async function runCell(language: "js" | "py"): Promise<Record<string, unknown>> {
	await fs.mkdir(path.join(sandbox.dir(), "sub"));
	const session = sandbox.session({ "bash.autoBackground.enabled": true, "bash.autoBackground.thresholdMs": 10 });
	const result = await new EvalTool(session).execute("call", { language, code: CELLS[language], timeout: 60 });
	const text = result.content.map(part => (part.type === "text" ? part.text : "")).join("");
	const line = text.split("\n").find(entry => entry.startsWith("RESULT "));
	if (!line) throw new Error(`no RESULT line in eval output:\n${text}`);
	return JSON.parse(line.slice("RESULT ".length));
}

const QUOTED = { js: "a b|c'd|$HOME|", py: "a b|nested|" };

describe("eval sh helper", () => {
	it("returns the dedicated-tool rejection as a ShellError even when Bash forwarding is enabled", async () => {
		await Bun.write(path.join(sandbox.dir(), "input.txt"), "would appear if the command ran");
		const session = sandbox.session(
			{
				"bashInterceptor.enabled": true,
				"bashInterceptor.forwardSimpleCommands": true,
				"bashInterceptor.patterns": [{ pattern: "^cat ", tool: "read", message: "Use the read tool." }],
			},
			{ getToolContext: () => ({ toolNames: ["read"] }) as unknown as AgentToolContext },
		);
		const result = await new EvalTool(session).execute("call", {
			language: "js",
			code: "try { await sh('cat input.txt'); } catch (error) { print(error.name + ':' + error.exitCode + ':' + error.output); }",
		});
		const output = result.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("");
		expect(output).toContain("ShellError:1:Blocked: Use the read tool.");
		expect(output).not.toContain("would appear if the command ran");
	});

	for (const language of ["js", "py"] as const) {
		it.skipIf(language === "py" && !PYTHON_INTEGRATION)(
			`${language}: quotes arguments, starts each command in the session cwd, and throws ShellError without backgrounding`,
			async () => {
				expect(await runCell(language)).toEqual({
					quoted: QUOTED[language],
					cwd: await fs.realpath(sandbox.dir()),
					failure: { name: "ShellError", code: 3, output: "boom\n" },
				});
			},
		);
	}
});
