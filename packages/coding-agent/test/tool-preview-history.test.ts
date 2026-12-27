import { expect, it } from "bun:test";
import "../src/ui/styles";
import "../src/ui/tools";
import { ToolBlock, ToolCall } from "../src/ui/transcript/tool-block";
import { createModeTerminal } from "./helpers/mode-terminal";

it.each(["write", "edit", "read"] as const)(
	"keeps changing %s previews out of history and commits completed cards once",
	async kind => {
		const term = createModeTerminal({ columns: 80, rows: 12 });
		const { shell } = term.frame;
		const markers = (text: string) => Array.from(text.matchAll(/CARD_\d+_ROW_\d+/g), match => match[0]);
		const expected: string[] = [];
		const paint = () => shell.host?.renderNow();
		try {
			await term.start();
			term.type("INPUT");
			await term.waitFor(rows => rows.some(row => row.includes("INPUT")));
			const start = term.memory.output.length;
			for (let index = 1; index <= 3; index++) {
				const path = `preview-${index}.txt`;
				const call = new ToolCall({ name: kind, id: path, args: { path } });
				if (kind === "edit") call.setRenderContext({ editMode: "replace" });
				const block = shell.transcript.append(() => ToolBlock({ call }));
				call.setExpanded(true);
				let content = "";
				let diff = "";
				for (let count = 5; count <= 40; count += 5) {
					content = Array.from({ length: count }, (_, row) => `CARD_${index}_ROW_${row + 1}`).join("\n");
					diff = content
						.split("\n")
						.map((row, i) => `+${i + 1}|${row}`)
						.join("\n");
					if (kind === "write") call.updateArgs({ path, content });
					else if (kind === "edit")
						call.updateStreamPreview({
							generation: count,
							streaming: true,
							files: [{ path, diff, firstChangedLine: 1 }],
						});
					else call.updateResult({ content: [{ type: "text", text: content }] }, true);
					paint();
					expect(shell.transcript.retired(block)).toBe(false);
					expect(term.scrollback().join("\n")).not.toContain(`CARD_${index}_ROW_`);
				}
				call.setArgsComplete();
				call.setExecutionStarted();
				call.updateResult(
					{
						content: [{ type: "text", text: kind === "read" ? content : `Saved ${path}` }],
						...(kind === "edit" ? { details: { diff, firstChangedLine: 1 } } : {}),
					},
					false,
				);
				shell.transcript.settle(block);
				expected.push(...markers(content));
				paint();
				await term.waitFor(rows => rows.some(row => row.includes("INPUT")));
				expect(markers(term.text())).toEqual(expected);
			}
			expect(term.memory.output.slice(start).join("")).not.toMatch(/\x1b\[(?:2|3)J/u);
		} finally {
			await shell.stop();
			term.dispose();
		}
	},
);
