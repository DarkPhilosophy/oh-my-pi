/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import { signal } from "@oh-my-pi/pi-tui";
import { paintNode } from "@oh-my-pi/pi-tui/term/paint";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { hyperlinkTarget } from "@oh-my-pi/pi-tui/text/osc";
import { UserMessage, type UserMessageModel } from "../../../../src/ui/transcript/messages/user-message";
import { setCopyChipHandlerReady } from "../../../../src/utils/copy-chip";
import { resolveCopyBlock } from "../../../../src/utils/copy-store";
import { createModeTerminal } from "../../../helpers/mode-terminal";
import { nativeShell } from "../../../helpers/native-shell";
import { screenSuite, single } from "./harness";

interface UserInputs {
	text: string;
	options: {
		images?: { type: "image"; mimeType: string; data: string }[];
		imageLinks?: string[];
		timestamp?: number;
		liveSteered?: boolean;
		synthetic?: boolean;
		skillPath?: Record<string, string>;
	};
	transcriptActions: boolean;
}

/** The 1×1 PNG the capture attached (`"1x1 png"` in the inputs). */
const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

screenSuite("user-message", corpusCase => {
	const inputs = corpusCase.inputs as UserInputs;
	const o = inputs.options;
	const reaction = signal<string | undefined>(undefined);
	const zones = signal(true);
	const height = signal<number | undefined>(undefined);
	const model: UserMessageModel = {
		text: inputs.text,
		images: o.images?.map(image => ({
			...image,
			data: image.data === "1x1 png" ? PNG_1X1 : image.data,
		})),
		imageLinks: o.imageLinks,
		timestamp: o.timestamp,
		liveSteered: o.liveSteered,
		synthetic: o.synthetic,
		skillPath: o.skillPath ? name => o.skillPath?.[name] : undefined,
		reaction,
		actions: inputs.transcriptActions,
		promptZones: zones,
	};
	return {
		node: single(<UserMessage model={model} />),
		height: height,
		apply(label) {
			if (label.startsWith("reaction ")) reaction.set(label.slice("reaction ".length));
			else if (label === "allocation 1 row") height.set(1);
			else if (label === "allocation 2 rows") height.set(2);
			else if (label === "allocation unlimited") height.set(undefined);
			else if (label === "prompt zones off") zones.set(false);
			else if (label === "prompt zones on") zones.set(true);
			else throw new Error(`unknown stage ${label}`);
		},
	};
});

test("offers the unformatted user message only after the terminal copy handler is available", () => {
	const source = "# A heading\n\n`inline code`\n\tsecond [Image #1, 20x20]";
	const node = single(<UserMessage model={{ text: source, liveSteered: true, reaction: "👍" }} />);
	const environment = { ...corpusEnvironment("dark"), hyperlinks: () => true };
	const links = (env = environment) => paintNode(env, node, 72).rows.flatMap(row => hyperlinkTarget(row) ?? []);
	setCopyChipHandlerReady(false);
	try {
		expect(links()).toEqual([]);
		const withoutChip = paintNode(environment, node, 72).rows;
		setCopyChipHandlerReady(true);
		expect(links().map(resolveCopyBlock)).toEqual([source]);
		const rows = paintNode(environment, node, 72).rows;
		expect(rows).toHaveLength(withoutChip.length);
		expect(rows[0]).toContain("👍");
		expect(hyperlinkTarget(rows[0]!)).toBeUndefined();
		expect(resolveCopyBlock(hyperlinkTarget(rows.at(-1)!)!)).toBe(source);
		expect(stripEscapes(rows.at(-1)!)).toBe(`${" ".repeat(65)}[copy] `);
		expect(rows.at(-1)!.endsWith("\x1b]133;B\x07\x1b]133;C\x07\x1b]133;D;0\x07")).toBe(true);
		expect(links({ ...environment, hyperlinks: () => false })).toEqual([]);
	} finally {
		setCopyChipHandlerReady(false);
	}
});

test("repaints and reflows visible user messages without starting prompt zones while they are suppressed", async () => {
	const terminal = createModeTerminal({ columns: 80, rows: 22, reportPhysicalCursor: true });
	const zones = signal(true);
	const promptStart = "\x1b]133;A\x07";
	const run = "Run a long command";
	const follow = "and then?";
	const { shell } = terminal.frame;
	const promptStartsSince = (mark: number) => terminal.memory.output.slice(mark).join("").split(promptStart).length - 1;
	try {
		await terminal.start();
		const host = shell.host!;
		const mark = terminal.memory.output.length;
		for (const text of [run, follow]) shell.transcript.append(() => <UserMessage model={{ text, promptZones: zones }} />);
		await terminal.waitFor(screen => screen.some(row => row.includes(follow)));
		expect(promptStartsSince(mark)).toBe(2);
		zones.set(false);
		host.renderNow();
		const suppressed = terminal.memory.output.length;
		for (let i = 0; i < 3; i++) {
			host.replayHistory();
			host.renderNow();
		}
		const beforeResize = terminal.memory.output.length;
		terminal.resize(70, 22);
		await terminal.waitFor(() => terminal.memory.output.slice(beforeResize).join("").includes("\x1b[3J"));
		expect(promptStartsSince(suppressed)).toBe(0);
		expect(terminal.screen().map(row => row.trim()).filter(row => row === run || row === follow)).toEqual([run, follow]);
		const restored = terminal.memory.output.length;
		zones.set(true);
		host.renderNow();
		expect(promptStartsSince(restored)).toBe(2);
		host.renderNow();
		expect(promptStartsSince(restored)).toBe(2);
	} finally {
		await shell.stop();
		terminal.dispose();
	}
});

test("keeps agent-attributed synthetic prose ordinary and sends no native prompt actions", async () => {
	await using ui = await nativeShell();
	const text = "one\ntwo\n\n```ts\nconst three = 3;\n```";
	ui.shell.transcript.append(() => <UserMessage model={{ text, synthetic: true, actions: true, timestamp: 1 }} />);
	const prompt = ui.node("card");
	const markdown = ui.children(prompt).find(node => node.k === "md");
	expect(markdown?.p.text).toBe(text);
	expect(markdown?.p.breaks).toBeUndefined();
	expect(prompt.p.actions).toBeUndefined();
	expect(ui.children(prompt).map(node => node.k)).toEqual(["md"]);
});
