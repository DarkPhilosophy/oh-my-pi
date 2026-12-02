/** @jsxImportSource @oh-my-pi/pi-tui */
import { describe, expect, it } from "bun:test";
import { signal } from "@oh-my-pi/pi-tui";
import { Settings } from "../../../src/config/settings";
import type { InteractiveModeContext } from "../../../src/modes/types";
import type { EditToolDetails } from "../../../src/tools/details/edit";
import { Shell } from "../../../src/ui/shell/shell";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { createModeTerminal } from "../../helpers/mode-terminal";
import { nativeShell } from "../../helpers/native-shell";

function fileCall(ctx: InteractiveModeContext, name: "edit" | "apply_patch" | "write", id: string, files = [id]) {
	const args = name === "write" ? { path: `${id}.txt`, content: `contents of ${id}` } : { path: `${id}.txt` };
	const tool = ctx.presentToolCall({ name, id, args, tool: undefined, cwd: "/" });
	const diff = "@@ -1 +1 @@\n-before\n+after";
	const details: EditToolDetails | undefined = name === "write" ? undefined : {
		diff,
		...(files.length > 1 ? { perFileResults: files.map(file => ({ path: `${file}.txt`, diff })) } : {}),
	};
	tool.setArgsComplete(id);
	tool.setExecutionStarted(id);
	tool.updateResult({ content: [{ type: "text", text: `finished ${id}` }], details }, false, id);
	return tool;
}

const isolated = () => Settings.isolated({ "display.smoothStreaming": false });

describe("transcript file runs", () => {
	it("joins edit and patch across invisible replies but not across a visible write, and keeps each tool's wire identity", async () => {
		const ctx = createInteractiveModeContext({ settings: isolated() });
		const { transcript } = ctx.shell;
		fileCall(ctx, "edit", "first-edit");
		await using peer = await nativeShell(ctx.shell);
		const first = peer.node("tool");
		ctx.presentAssistant();
		transcript.append(() => <text text="not laid out" hidden />);
		fileCall(ctx, "apply_patch", "second-patch");
		fileCall(ctx, "write", "one-write");
		fileCall(ctx, "edit", "last-edit");
		ctx.shell.host?.renderNow();
		const [run, write, last] = peer.surface().main;
		expect(run?.p).toMatchObject({ role: "omp.joined", gap: "none" });
		const children = peer.children(run!);
		expect(children.map(node => node.p.role ?? node.p.text)).toEqual([
			"omp.tool.edit", "omp.assistant", "not laid out", "omp.tool.apply_patch",
		]);
		expect(children[0]?.id).toBe(first.id);
		expect(children[2]?.p.hidden).toBe(true);
		expect([write?.p.role, last?.p.role]).toEqual(["omp.tool.write", "omp.tool.edit"]);
		const patch = children[3]!;
		peer.send({ ev: "toggle", sf: peer.sf, id: patch.id, collapsed: false });
		expect(peer.get(patch.id).p.collapsed).toBe(false);
		expect(peer.get(first.id).p.collapsed).toBe(true);
	});

	it("keeps compact members and their trailers on the wire when splitting and growing a run", async () => {
		const shell = new Shell();
		const first = shell.transcript.append(() => [<text text="first" />, <text text="trailer" />], { compact: () => true });
		const hidden = signal(true);
		const separator = shell.transcript.append(() => <text text="separator" hidden={hidden} />);
		const toggles: boolean[] = [];
		const add = (title: string) => shell.transcript.append(() => <card title={title} collapsible onToggle={value => toggles.push(value)} />, { compact: () => true });
		add("middle");
		add("last");
		await using peer = await nativeShell(shell);
		const [run] = peer.surface().main;
		expect(run?.p).toMatchObject({ role: "omp.compact", gap: "none" });
		const ids = [...run!.c];
		expect(peer.children(run!).map(node => node.p.text ?? node.p.title)).toEqual(["first", "trailer", "separator", "middle", "last"]);
		add("new");
		shell.host?.renderNow();
		expect(peer.surface().main[0]?.id).toBe(run!.id);
		expect(peer.get(run!.id).c.slice(0, -1)).toEqual(ids);
		const beforeSplit = peer.frames.length;
		hidden.set(false);
		shell.host?.renderNow();
		const [text, trailer, visible, tail] = peer.surface().main;
		expect([text?.id, trailer?.id, visible?.id, ...tail!.c.slice(0, 2)]).toEqual(ids);
		const splitOps = peer.frames.slice(beforeSplit).flatMap(frame => frame.ops);
		expect(splitOps.filter(op => (op[0] === "add" || op[0] === "del") && ids.includes(op[1]))).toEqual([]);
		expect(splitOps).toContainEqual(["move", ids[3], tail!.id, ids[4]]);
		peer.send({ ev: "toggle", sf: peer.sf, id: ids[3]!, collapsed: true });
		expect(toggles).toEqual([true]);
		shell.transcript.moveBefore(separator, first);
		shell.host?.renderNow();
		expect(peer.surface().main.map(node => node.p.text ?? node.p.role)).toEqual(["separator", "omp.compact"]);
	});

	it("counts files under gapless edit cards and never extends a total already printed into Kitty history", async () => {
		const settings = isolated();
		const term = createModeTerminal({ columns: 90, rows: 24, settings });
		const ctx = createInteractiveModeContext({ settings }, term.frame);
		const totals = () => term.text().split("\n").filter(row => /[•*] (?:Edit|Write) \(\d+\)/.test(row)).map(row => row.trim());
		try {
			await term.start();
			fileCall(ctx, "edit", "first", ["file-a", "file-b"]);
			ctx.shell.host?.renderNow();
			await term.waitFor(lines => lines.some(row => /Edit \(2\)/.test(row)));
			const multi = term.screen();
			const fileA = multi.findIndex(row => row.includes("file-a.txt"));
			const fileB = multi.findIndex(row => row.includes("file-b.txt"));
			expect(fileA).toBeGreaterThanOrEqual(0);
			expect(fileB).toBeGreaterThan(fileA);
			expect(multi.slice(fileA, fileB)).not.toContain("");
			ctx.presentAssistant().finalized.set(true);
			fileCall(ctx, "apply_patch", "second");
			ctx.shell.host?.renderNow();
			await term.waitFor(rows => rows.some(row => /Edit \(3\)/.test(row)));
			const rows = term.screen();
			const start = rows.findIndex(row => row.includes("file-b.txt"));
			const end = rows.findIndex(row => row.includes("second.txt"));
			expect(start).toBeGreaterThanOrEqual(0);
			expect(end).toBeGreaterThan(start);
			expect(rows.slice(start, end).every(row => row.trim().length > 0)).toBe(true);
			for (let i = 0; i < 10; i++) fileCall(ctx, "edit", `pressure-${i}`);
			ctx.shell.host?.renderNow();
			await term.settle();
			expect(term.scrollback().some(row => /pressure-0\.txt/.test(row))).toBe(true);
			expect(totals()).toEqual(["• Edit (13)"]);
			// With the footer committed, another same-kind call starts a separate run.
			const cover = ctx.shell.dock.slot("attachments");
			cover.set(() => <text text={Array(24).fill("viewport pressure").join("\n")} />);
			ctx.shell.host?.renderNow();
			await term.settle();
			expect(term.scrollback().some(row => /Edit \(13\)/.test(row))).toBe(true);
			const beforeAppend = term.memory.output.length;
			fileCall(ctx, "edit", "new-one");
			fileCall(ctx, "edit", "new-two");
			cover.clear();
			ctx.shell.host?.renderNow();
			await term.settle();
			expect(totals()).toEqual(["• Edit (13)", "• Edit (2)"]);
			const lines = term.text().split("\n");
			const closed = lines.findIndex(row => row.includes("Edit (13)"));
			expect(lines[closed + 1]).toBe("");
			expect(lines[closed + 2]).toContain("new-one.txt");
			expect(term.memory.output.slice(beforeAppend).join("")).not.toContain("\x1b[3J");
		} finally {
			await ctx.shell.stop();
			ctx.shell.surface.dispose();
			term.dispose();
		}
	});

	it("stacks consecutive writes but leaves normal spacing around another tool", async () => {
		const settings = isolated();
		const term = createModeTerminal({ columns: 90, rows: 35, settings });
		const ctx = createInteractiveModeContext({ settings }, term.frame);
		try {
			await term.start();
			fileCall(ctx, "write", "write-one");
			fileCall(ctx, "write", "write-two");
			const bash = ctx.presentToolCall({
				name: "bash", id: "middle", args: { command: "printf middle-marker" }, tool: undefined, cwd: "/",
			});
			bash.setArgsComplete("middle");
			bash.updateResult({ content: [{ type: "text", text: "middle-output" }] }, false, "middle");
			fileCall(ctx, "write", "write-tail");
			ctx.shell.host?.renderNow();
			await term.waitFor(rows => rows.some(row => row.includes("write-tail.txt")));
			const rows = term.screen();
			const first = rows.findIndex(row => row.includes("write-one.txt"));
			const second = rows.findIndex(row => row.includes("write-two.txt"));
			const total = rows.findIndex(row => row.includes("Write (2)"));
			const tail = rows.findIndex(row => row.includes("write-tail.txt"));
			expect(first).toBeGreaterThanOrEqual(0);
			expect(second).toBeGreaterThan(first);
			expect(rows.slice(first, second)).not.toContain("");
			expect(total).toBeGreaterThan(second);
			expect(rows[total + 1]).toBe("");
			expect(rows.slice(total + 2, tail).some(row => row.includes("middle-marker"))).toBe(true);
			expect(rows[tail - 1]).toBe("");
			expect(rows.filter(row => /Write \(\d+\)/.test(row))).toEqual([rows[total]]);
		} finally {
			await ctx.shell.stop();
			ctx.shell.surface.dispose();
			term.dispose();
		}
	});

	it("keeps a waiting write intact when it fits and retains the newer Eval head under pressure", async () => {
		const settings = isolated();
		const term = createModeTerminal({ columns: 90, rows: 70, settings });
		const ctx = createInteractiveModeContext({ settings }, term.frame);
		try {
			await term.start();
			const content = Array.from({ length: 12 }, (_, i) => `write sample ${i + 1}`).join("\n");
			const write = ctx.presentToolCall({
				name: "write", id: "waiting", args: { path: "waiting.txt", content }, tool: undefined, cwd: "/",
			});
			write.setArgsComplete("waiting");
			write.setExecutionStarted("waiting");
			ctx.shell.host?.renderNow();
			await term.waitFor(rows => rows.some(row => row.includes("write sample 12")), 1500);
			const primary = term.screen();
			const writeStart = primary.findIndex(row => row.includes("waiting.txt"));
			const writeEnd = primary.findIndex(row => row.includes("write sample 12"));
			expect(writeStart).toBeGreaterThanOrEqual(0);
			expect(writeEnd).toBeGreaterThan(writeStart);

			// While the first call still runs, mount a second much taller call.
			const code = Array.from({ length: 40 }, (_, i) => `// eval sample ${i + 1}`).join("\n");
			const evalCall = ctx.presentToolCall({
				name: "eval", id: "newest", args: { language: "js", code }, tool: undefined, cwd: "/",
			});
			evalCall.setArgsComplete("newest");
			evalCall.setExecutionStarted("newest");
			ctx.shell.host?.renderNow();
			await term.waitFor(rows => rows.some(row => row.includes("eval sample 40")), 1500);
			const roomy = term.screen();
			expect(roomy.slice(writeStart, writeEnd + 1)).toEqual(primary.slice(writeStart, writeEnd + 1));
			const evalHeader = roomy.slice(writeEnd + 1).find(row => row.startsWith("╭"));
			expect(evalHeader).toBeDefined();

			term.resize(90, 15);
			await term.waitFor(rows => rows.length <= 15 && rows.some(row => row.includes("earlier lines, showing")), 1500);
			const squeezed = term.screen();
			const evalHead = squeezed.indexOf(evalHeader!);
			expect(evalHead).toBeGreaterThanOrEqual(0);
			expect(squeezed.slice(evalHead + 1).some(row => row.includes("eval sample 40"))).toBe(true);
			expect(squeezed.slice(evalHead + 1).some(row => /Output.*Running/.test(row))).toBe(true);
		} finally {
			await ctx.shell.stop();
			ctx.shell.surface.dispose();
			term.dispose();
		}
	});
});
