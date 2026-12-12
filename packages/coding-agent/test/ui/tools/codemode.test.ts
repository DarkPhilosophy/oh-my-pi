import { expect, it } from "bun:test";
import { codeModePreview } from "../../../src/tools/details/codemode";
import { toolCall, toolCallText } from "../../helpers/tool-text";

it("keeps older Code Mode cards readable and their script folded until expansion", () => {
	const call = toolCall({
		name: "codemode",
		args: { code: "const selected = 42; return selected" },
		result: {
			content: [{ type: "text", text: "selected-result" }],
			details: {
				toolCommands: [
					{ tool: "grep", durationMs: 21, status: "ok" },
					{ tool: "grep", durationMs: 24, status: "ok" },
					{ tool: "write", durationMs: 3, status: "error" },
				],
			},
		},
	});
	const compact = toolCallText(call);
	expect(compact).toContain("grep ×2");
	expect(compact).toContain("write");
	expect(compact).toContain("selected-result");
	expect(compact).not.toContain("const selected");
	call.setExpanded(true);
	const expanded = toolCallText(call);
	expect(expanded).toContain("const selected");
	expect(expanded).toContain("3. Write · error");
});

it("keeps the task and actual command visible while Bash runs and after it settles", () => {
	const command = "printf 'ready\\n'";
	const step = { tool: "bash", target: command, durationMs: 0, status: "running" };
	const call = toolCall({
		name: "codemode",
		args: { i: "Check readiness", code: "return await probe()" },
		result: { content: [], details: { toolCommands: [step] } },
		partial: true,
	});
	const live = toolCallText(call, 38);
	expect(live).toContain("Check readiness");
	expect(live).toContain(command);
	call.updateResult(
		{
			content: [{ type: "text", text: "ready" }],
			details: { toolCommands: [{ ...step, status: "ok", durationMs: 31 }] },
		},
		false,
	);
	const done = toolCallText(call, 38);
	expect(done).toContain(command);
	expect(done).toContain("ready");
	expect(done).not.toContain("probe()");
});

it("links each operation to its target and preserves both ends of a long script result", () => {
	const call = toolCall({
		name: "codemode",
		args: { i: "Trace retries", code: "return await report()" },
		result: {
			content: [
				{
					type: "text",
					text: ["first", ...Array(14).fill("a row that wraps on a narrow terminal with more data"), "last"].join(
						"\n",
					),
				},
			],
			details: {
				toolCommands: [
					{
						tool: "read",
						target: "src/a.ts:3-36",
						status: "ok",
						durationMs: 5,
						[codeModePreview]: "  },\n  );\n\nconst limit = 3;\nnext();\n  }",
					},
					{ tool: "grep", target: "retry in src", summary: "2 matches", status: "ok", durationMs: 6 },
				],
			},
		},
	});
	const folded = toolCallText(call, 44);
	expect(folded).toContain("src/a.ts:3-36");
	expect(folded).toContain("const limit = 3;");
	expect(folded).toContain("retry in src");
	expect(folded).toContain("2 matches");
	expect(folded).toContain("first");
	expect(folded).toContain("last");
	call.setExpanded(true);
	expect(toolCallText(call, 44).match(/a row that wraps/g)).toHaveLength(14);
});
