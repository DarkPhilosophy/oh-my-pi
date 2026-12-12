import { afterEach, expect, it } from "bun:test";
import * as path from "node:path";
import { jsx } from "@oh-my-pi/pi-tui/jsx-runtime";
import { registerBlob } from "@oh-my-pi/pi-tui/native/blobs";
import { TempDir } from "@oh-my-pi/pi-utils";
import { CELL_U32, decodeColor } from "kitty-vt-wasm";
import type { AutocompleteProvider, SlashCommand } from "../src/autocomplete/autocomplete";
import { FilesMentionSource, MATCH_TIER, type MentionItem, UnifiedMentionEngine } from "../src/autocomplete/mentions";
import type { ModelMentionCandidateSource } from "../src/autocomplete/model-mention";
import { createPromptActionAutocompleteProvider } from "../src/autocomplete/prompt-actions";
import { KeybindingsManager } from "../src/config/keybindings/keybindings";
import type { Composer } from "../src/ui/composer";
import { AnsiText } from "../src/ui/transcript/ansi-text";
import { createModeTerminal, type ModeTerminal, type ModeTerminalOptions } from "./helpers/mode-terminal";
import { getTestModel } from "./helpers/model-fixtures";

let activeTerminal: ModeTerminal | undefined;
async function closeTerminal(): Promise<void> {
	const old = activeTerminal;
	activeTerminal = undefined;
	if (!old) return;
	await old.frame.shell.stop();
	old.dispose();
}
afterEach(closeTerminal);

const WIDTH = 120;

async function openComposer(options: {
	contextual: boolean;
	width?: number;
	rows?: number;
	commands?: SlashCommand[];
	fill?: boolean;
	suggestions?: boolean;
	commandPopups?: boolean;
	showBelowComposer?: boolean;
	settledChat?: boolean;
	terminal?: ModeTerminalOptions["terminal"];
	style?: "compact" | "stacked";
	titles?: Record<string, string>;
	keybindings?: KeybindingsManager;
	basePath?: string;
	modelMentions?: ModelMentionCandidateSource;
	unifiedMentions?: UnifiedMentionEngine;
	wrapAutocomplete?: (provider: AutocompleteProvider) => AutocompleteProvider;
}): Promise<{
	terminal: ModeTerminal;
	editor: Composer;
	paint: () => Promise<void>;
}> {
	await closeTerminal();
	const terminal = createModeTerminal({
		columns: options.width ?? WIDTH,
		rows: options.rows ?? 16,
		terminal: options.terminal,
	});
	activeTerminal = terminal;
	const { composer, shell } = terminal.frame;
	if (options.showBelowComposer) shell.dock.slot("widgetsBelow").set(() => jsx("text", { text: "BELOW_EDITOR" }));
	const chat = shell.transcript.append(() =>
		jsx(AnsiText, { text: Array.from({ length: 30 }, (_, i) => `CHAT_${i + 1}`).join("\n") }),
	);
	if (options.settledChat) shell.transcript.settle(chat);
	const titles = options.titles;
	composer.setPopupSettings({
		commands: options.commandPopups ?? true,
		suggestions: options.suggestions ?? false,
		contextual: options.contextual,
		referenceStyle: options.style ?? "compact",
		fill: options.fill ?? false,
		lookupReference: titles === undefined ? undefined : (kind, number) => titles[`${kind}:${number}`],
	});
	const provider = createPromptActionAutocompleteProvider({
		commands: options.commands ?? [],
		basePath: options.basePath ?? "/tmp",
		modelMentions: options.modelMentions,
		keybindings: options.keybindings ?? KeybindingsManager.inMemory(),
		unifiedMentions: options.unifiedMentions,
		copyCurrentLine: () => {},
		copyPrompt: () => {},
		undo: () => {},
		moveCursorToMessageEnd: () => {},
		moveCursorToMessageStart: () => {},
		moveCursorToLineStart: () => {},
		moveCursorToLineEnd: () => {},
	});
	composer.setAutocomplete(options.wrapAutocomplete?.(provider) ?? provider);
	await terminal.start();
	shell.surface.focus(composer.field);
	await terminal.settle();
	return { terminal, editor: composer, paint: terminal.settle };
}

/** First viewport row containing `needle`, with the 0-based visible column where it starts. */
function locate(rows: readonly string[], needle: string): { row: number; col: number } | undefined {
	for (let row = 0; row < rows.length; row++) {
		const col = rows[row]!.indexOf(needle);
		if (col !== -1) return { row, col };
	}
	return undefined;
}

/** Last viewport row containing `needle`: the composer input sits below any popup that repeats the token. */
function locateLast(rows: readonly string[], needle: string): { row: number; col: number } | undefined {
	for (let row = rows.length - 1; row >= 0; row--) {
		const col = rows[row]!.lastIndexOf(needle);
		if (col !== -1) return { row, col };
	}
	return undefined;
}

/**
 * Width of the contextual card for a `#N` token: compact is frame, inset, both cursor cells and the divider around
 * both labels; stacked is the list's cursor cell and margin plus frame around the widest label. Hosts that supply
 * titles raise either to the width a wrapped title needs.
 */
function cardWidth(token: string, style: "compact" | "stacked" = "compact", hasTitles = false): number {
	const floor = style === "compact" ? 8 + `PR ${token} | Issue ${token}`.length : 6 + `Issue ${token}`.length;
	return hasTitles ? Math.max(46, floor) : floor;
}

it("renders rebound prompt-action shortcuts above the editor with generic suggestion popups off", async () => {
	const { terminal } = await openComposer({
		contextual: false,
		keybindings: KeybindingsManager.inMemory({
			"app.clipboard.copyLine": "f10",
			"app.clipboard.copyPrompt": ["f11", "f12"],
		}),
	});
	terminal.type("draft #copy");
	await terminal.waitFor(rows => rows.some(row => /Copy whole prompt.*F11.*F12/.test(row)));
	const screen = terminal.screen();
	const prompt = locateLast(screen, "draft #copy")!;
	const line = locate(screen, "Copy current line")!;
	const whole = locate(screen, "Copy whole prompt")!;
	expect(line.row).toBeLessThan(prompt.row);
	expect(whole.row).toBeLessThan(prompt.row);
	expect(screen[line.row]).toMatch(/Copy current line.*F10/);
});

it.each([true, false])("places legacy file, model and emoji suggestions with overlay=%s", async floating => {
	using directory = TempDir.createSync("omp-composer-popup-");
	const filename = "above-composer-file.txt";
	await Bun.write(path.join(directory.path(), filename), "fixture");
	const model = getTestModel("anthropic");
	const selector = `${model.provider}/${model.id}`;
	const { terminal, editor } = await openComposer({
		contextual: false,
		commandPopups: false,
		suggestions: floating,
		basePath: directory.path(),
		modelMentions: query =>
			selector.includes(query) ? [{ model, selector, id: model.id, provider: model.provider }] : [],
	});
	for (const { token, label, inserted } of [
		{ token: "@abo", label: filename, inserted: `@${filename} ` },
		{ token: `^${model.id.slice(0, 4)}`, label: selector, inserted: `^${selector} ` },
		{ token: ":rocke", label: ":rocket:", inserted: "🚀" },
	]) {
		const draft = `draft ${token}`;
		terminal.type(draft);
		await terminal.waitFor(rows => locate(rows, label) !== undefined);
		const rows = terminal.screen();
		expect(locate(rows, label)!.row < locateLast(rows, draft)!.row).toBe(floating);
		expect(terminal.scrollback().some(row => row.includes(label))).toBe(false);
		terminal.press("tab");
		expect(editor.text()).toBe(`draft ${inserted}`);
		editor.clearDraft({ recall: false });
		await terminal.waitFor(rows => locate(rows, label) === undefined);
	}
});

it.each([true, false])("places all unified mention scopes with overlay=%s", async floating => {
	using directory = TempDir.createSync("omp-mention-popup-");
	const getBasePath = () => directory.path();
	const filename = "mention-popup-fixture.txt";
	await Bun.write(path.join(getBasePath(), filename), "fixture");
	const fixtures = [
		["vcs", "Git", "@git:pr:", "Fixture pull request", "pr://42"],
		["models", "Models", "^fix", "Fixture model", "^test/fixture"],
		["models", "Models", "@m:fix", "Fixture model", "^test/fixture"],
		["chat", "Chat", "@chat:fix", "Fixture chat", "@chat:fixture"],
		["integrations", "Integrations", "@int:fix", "Fixture MCP resource", "mcp://fixture"],
		["ssh", "SSH", "@ssh:fix", "Fixture SSH host", "@ssh:fixture"],
	] as const;
	const { terminal, editor } = await openComposer({
		contextual: false,
		commands: [],
		commandPopups: false,
		suggestions: floating,
		showBelowComposer: true,
		settledChat: true,
		unifiedMentions: new UnifiedMentionEngine({
			getBasePath,
			sources: [
				new FilesMentionSource({ getBasePath }),
				...fixtures
					.filter(([, , token]) => !token.startsWith("@m:"))
					.map(([category, label, , detail, value]) => {
						const item: MentionItem = {
							category,
							tier: MATCH_TIER.Exact,
							value,
							insertText: value,
							label: detail,
							appendSpace: true,
							pickerItem: { id: value, label: detail },
						};
						return {
							id: category,
							label,
							querySync: () => ({ category, items: [item], bestTier: item.tier, total: 1, available: true }),
						};
					}),
			],
		}),
	});
	const history = terminal.scrollback();
	for (const [scope, token, label, inserted] of [
		...fixtures.map(([, scope, token, label, inserted]) => [scope, token, label, inserted]),
		["Files", "@", filename, `@${filename}`],
	]) {
		const draft = `draft ${token}`;
		terminal.type(draft);
		await terminal.waitFor(rows => locate(rows, label) !== undefined);
		const screen = terminal.screen();
		const inputRow = locateLast(screen, draft)!.row;
		const itemRow = locate(screen, label)!.row;
		expect(itemRow < inputRow).toBe(floating);
		expect(locate(screen, scope)!.row).toBeLessThan(itemRow);
		expect(locate(screen, "BELOW_EDITOR")!.row).toBeGreaterThan(inputRow);
		// Bare @ and an empty Git scope use Tab to switch scopes; choosing a row makes it a completion.
		terminal.press("down");
		terminal.press("tab");
		expect(editor.expandedText().trimEnd()).toBe(`draft ${inserted}`);
		editor.clearDraft({ recall: false });
		await terminal.waitFor(rows => locate(rows, label) === undefined);
	}
	expect(terminal.scrollback()).toEqual(history);
});

it("replaces a floating command menu with inline paths when the command takes no arguments", async () => {
	using directory = TempDir.createSync("omp-popup-provenance-");
	await Bun.write(path.join(directory.path(), "candidate.txt"), "");
	const { terminal, editor } = await openComposer({
		contextual: false,
		basePath: directory.path(),
		commands: [
			{ name: "quit", allowArgs: false, description: "Close this session" },
			{ name: "read", allowArgs: true, description: "Read a file" },
		],
	});

	terminal.type("/qui");
	await terminal.waitFor(rows => locate(rows, "Close this session") !== undefined);
	terminal.type("t ./cand");
	await terminal.waitFor(rows => locate(rows, "candidate.txt") !== undefined);
	const inline = terminal.screen();
	expect(locate(inline, "Close this session")).toBeUndefined();
	expect(locate(inline, "candidate.txt")!.row).toBeGreaterThan(locate(inline, "/quit ./cand")!.row);
	terminal.press("tab");
	expect(editor.text()).toBe("/quit ./candidate.txt");

	editor.clearDraft({ recall: false });
	terminal.type("/read ./cand");
	await terminal.waitFor(
		rows => locate(rows, "candidate.txt") !== undefined && locate(rows, "/read ./cand") !== undefined,
	);
	const floating = terminal.screen();
	expect(locate(floating, "candidate.txt")!.row).toBeLessThan(locate(floating, "/read ./cand")!.row);
});

it("replaces a floating slash menu with an inline absolute path without moving the caret off the draft", async () => {
	using directory = TempDir.createSync("omp-popup-absolute-");
	await Bun.write(path.join(directory.path(), "file.txt"), "");
	const { terminal } = await openComposer({
		contextual: false,
		basePath: directory.path(),
		commands: [{ name: "help", description: "Show help" }],
	});
	terminal.type("/");
	await terminal.waitFor(rows => locate(rows, "Show help") !== undefined);
	const draft = path.join(directory.path(), "fil");
	terminal.type(draft.slice(1));
	await terminal.waitFor(rows => locate(rows, "file.txt") !== undefined);
	const rows = terminal.screen();
	const prompt = locate(rows, draft)!;
	expect(locate(rows, "Show help")).toBeUndefined();
	expect(locate(rows, "file.txt")!.row).toBeGreaterThan(prompt.row);
	expect(terminal.engine.cursor).toMatchObject({ y: prompt.row, x: prompt.col + draft.length });
});

it("keeps a short command popup bounded and wraps indented command descriptions to two rows", async () => {
	const commands = [
		{ name: "command0", description: "Detail start with enough words to fill both rows before the hidden detail" },
		...Array.from({ length: 28 }, (_, i) => ({ name: `command${i + 1}` })),
	];
	const { terminal, editor } = await openComposer({ contextual: false, width: 52, rows: 8, commands });
	for (const draft of ["/", "  /"]) {
		editor.clearDraft({ recall: false });
		terminal.type(draft);
		await terminal.waitFor(
			rows =>
				locate(rows, "Detail start") !== undefined &&
				rows[terminal.engine.cursor.y]?.slice(0, terminal.engine.cursor.x).endsWith(draft),
			1_500,
		);
		const rows = terminal.screen();
		const first = locate(rows, "Detail start")!;
		expect(first.row).toBeLessThan(terminal.engine.cursor.y);
		expect(rows[first.row + 1]).toContain("…");
		expect(rows.join("\n")).not.toContain("hidden detail");
		expect(rows.slice(0, terminal.engine.cursor.y).some(row => /^╭─+╮$/.test(row))).toBe(true);
		expect(rows.slice(0, terminal.engine.cursor.y).some(row => /^╰─+╯$/.test(row))).toBe(true);
		expect(terminal.scrollback().some(row => row.includes("Detail start"))).toBe(false);
	}
});

it("keeps the selected row visible when a short command popup cannot fit a preceding description", async () => {
	const { terminal, editor } = await openComposer({
		contextual: false,
		width: 54,
		rows: 6,
		commands: [
			{ name: "first", description: "Description first line and a long second line for a narrow viewport" },
			{ name: "second", description: "Picked row" },
			{ name: "third" },
		],
	});
	terminal.type("/");
	await terminal.waitFor(rows => locate(rows, "❯ first") !== undefined, 1_500);
	terminal.press("down");
	await terminal.waitFor(rows => locate(rows, "❯ second") !== undefined, 1_500);
	terminal.press("tab");
	expect(editor.text()).toBe("/second ");
});

it("keeps bracketed pasted paths separate without adding a second space", async () => {
	const { terminal, editor } = await openComposer({ contextual: false });
	terminal.type("inspect");
	for (const value of ["/tmp/file", "~/project", ".env", " /already-spaced", "/화.txt"]) terminal.paste(value);
	expect(editor.text()).toBe("inspect /tmp/file ~/project .env /already-spaced /화.txt");
});

it.each([
	{ commandPopups: true, suggestions: false },
	{ commandPopups: true, suggestions: true },
	{ commandPopups: false, suggestions: true },
])("keeps a contextual card narrow beside retained text and generic bands wide (%j)", async options => {
	using directory = TempDir.createSync("omp-popup-coexist-");
	await Bun.write(path.join(directory.path(), "candidate.txt"), "");
	const { terminal, editor } = await openComposer({ contextual: true, basePath: directory.path(), ...options });
	const cases: [string, string][] = [
		["see #12", "PR #12"],
		["@cand", "candidate.txt"],
	];
	if (options.suggestions) cases.push(["draft :rocke", ":rocket:"]);
	for (const [draft, text] of cases) {
		editor.clearDraft({ recall: false });
		terminal.type(draft);
		await terminal.waitFor(rows => locate(rows, text) !== undefined && locateLast(rows, draft) !== undefined, 1_500);
		const rows = terminal.screen();
		const input = locateLast(rows, draft)!;
		const label = locate(rows, text)!;
		expect(label.row).toBeLessThan(input.row);
		const row = rows[label.row]!;
		if (draft === "see #12") {
			const col = input.col + "see ".length;
			expect(row.indexOf("│")).toBe(col);
			expect(row.slice(0, col)).toMatch(/^CHAT/);
			expect(row.length).toBe(col + cardWidth("#12"));
		} else {
			expect(row.indexOf("│")).toBe(0);
			expect(row.length).toBe(WIDTH);
		}
	}
});

it.each(["", "  "])(
	"restores transcript cells and history after a filtered slash popup with prefix %j",
	async prefix => {
		const commands = Array.from({ length: 12 }, (_, i) => ({ name: `command${i}extra` }));
		const { terminal, editor } = await openComposer({ contextual: false, width: 60, commands });
		const history = terminal.scrollback();
		const before = terminal.screen();
		const mark = terminal.memory.output.length;
		terminal.type(`${prefix}/`);
		await terminal.waitFor(rows => locate(rows, "command0extra") !== undefined, 1_500);
		terminal.type("command1");
		await terminal.waitFor(
			rows => locate(rows, "command1extra") !== undefined && !locate(rows, "command0extra"),
			1_500,
		);
		expect(terminal.scrollback()).toEqual(history);
		terminal.press("backspace");
		terminal.press("escape");
		editor.clearDraft({ recall: false });
		await terminal.waitFor(rows => rows.length === before.length && rows.every((row, i) => row === before[i]), 1_500);
		expect(terminal.scrollback()).toEqual(history);
		expect(terminal.memory.output.slice(mark).join("")).not.toMatch(/\x1b\[(?:2|3)J|\x1b\[\?1049h|\x1b\[\?1003h/);
	},
);

it.each([
	{ reset: false, settled: false },
	{ reset: false, settled: true },
	{ reset: true, settled: true },
])(
	"replays a floating popup out of scrollback after height shrink (reset pending=$reset, history=$settled)",
	async ({ reset, settled }) => {
		const replayed = (terminal: ModeTerminal, mark: number) =>
			terminal.memory.output.slice(mark).join("").includes("\x1b[3J");
		const { terminal, editor } = await openComposer({
			contextual: false,
			width: 50,
			rows: 12,
			settledChat: settled,
			commands: Array.from({ length: 12 }, (_, i) => ({ name: `menu${i}item` })),
		});
		const chat = Array.from({ length: 30 }, (_, i) => `CHAT_${i + 1}`);
		const visibleChat = () => [...(terminal.text().match(/CHAT_\d+/g) ?? [])];
		if (settled) expect(visibleChat()).toEqual(chat);
		else expect(terminal.scrollback()).toEqual([]);
		terminal.type("/");
		await terminal.waitFor(rows => locate(rows, "menu0item") !== undefined, 1_500);
		const shrink = terminal.memory.output.length;
		terminal.resize(50, 4);
		if (reset) {
			const transcript = terminal.frame.shell.transcript;
			transcript.stage();
			transcript.commit({ history: true, preserve: true });
		}
		await terminal.waitFor(rows => replayed(terminal, shrink) && rows.length <= 4, 1_500);
		expect(terminal.scrollback().some(row => /\bmenu\d+item\b/.test(row))).toBe(false);
		terminal.press("escape");
		editor.clearDraft({ recall: false });
		terminal.resize(50, 12);
		await terminal.waitFor(
			rows =>
				(settled ? visibleChat().length === chat.length : Boolean(locate(rows, "CHAT_30"))) &&
				!rows.some(row => /\bmenu\d+item\b/.test(row)),
			1_500,
		);
		expect([...terminal.scrollback(), ...terminal.screen()].filter(row => /\bmenu\d+item\b/.test(row))).toEqual([]);
		if (settled) expect(visibleChat()).toEqual(chat);
	},
);

it.each([
	{ command: "advisor", values: ["on", "off", "status", "dump", "configure"], filter: "o", selected: "on" },
	{ command: "move", values: ["/tmp/one/", "/tmp/two/"], filter: "/tmp/", selected: "/tmp/one/" },
])("filters $command arguments above the input while leaving the dock tail below", async row => {
	const { terminal, editor } = await openComposer({
		contextual: false,
		width: 70,
		showBelowComposer: true,
		commands: [
			{
				name: row.command,
				getArgumentCompletions: text =>
					row.values
						.filter(value => value.startsWith(text))
						.map(value => ({ value, label: value, description: `Select ${value}` })),
			},
		],
	});
	const history = terminal.scrollback();
	terminal.type(`/${row.command} `);
	await terminal.waitFor(rows => locate(rows, `Select ${row.selected}`) !== undefined, 1_500);
	terminal.type(row.filter);
	await terminal.waitFor(rows => locateLast(rows, `/${row.command} ${row.filter}`) !== undefined, 1_500);
	const rows = terminal.screen();
	const input = locateLast(rows, `/${row.command} ${row.filter}`)!;
	expect(locate(rows, `Select ${row.selected}`)!.row).toBeLessThan(input.row);
	expect(locate(rows, "BELOW_EDITOR")!.row).toBeGreaterThan(input.row);
	terminal.press("tab");
	expect(editor.text().trimEnd()).toBe(`/${row.command} ${row.selected}`);
	expect(terminal.scrollback()).toEqual(history);
});

it.each([false, true])(
	"paints a floating command's background only with fill=%s and retains Kitty bands",
	async fill => {
		const { terminal, editor } = await openComposer({
			contextual: false,
			width: 52,
			fill,
			terminal: { env: { TERM: "xterm-kitty", PI_FORCE_IMAGE_PROTOCOL: "kitty" } },
			commands: Array.from({ length: 10 }, (_, i) => ({ name: `menu${i}` })),
		});
		const png = Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==",
			"base64",
		);
		const blob = registerBlob(
			await new Bun.Image(png).resize(300, 80, { fit: "fill" }).png().toBuffer(),
			"image/png",
		);
		terminal.frame.shell.transcript.append(() => jsx("image", { blob, w: 300, h: 80 }));
		const geometry = () =>
			terminal.engine
				.graphicsPlacements()
				.map(({ imageId, row, col, numCols, numRows, zIndex }) => ({ imageId, row, col, numCols, numRows, zIndex }))
				.sort((a, b) => a.row - b.row);
		await terminal.waitFor(() => geometry().length > 1, 1_500);
		const original = geometry();
		const before = terminal.screen();
		const history = terminal.scrollback();
		const scopedWrites = terminal.memory.output.length;

		terminal.type("/");
		await terminal.waitFor(rows => locate(rows, "menu0") !== undefined, 1_500);
		for (const { row } of original) {
			const cells = terminal.engine.viewportLineCells(row);
			expect(cells).not.toBeNull();
			expect(Array.from({ length: 52 }, (_, col) => decodeColor(cells![col * CELL_U32 + 4]!) !== null)).toEqual(
				Array(52).fill(fill),
			);
		}
		expect(geometry()).toEqual(original);
		terminal.press("escape");
		editor.clearDraft({ recall: false });
		await terminal.waitFor(rows => rows.length === before.length && rows.every((row, i) => row === before[i]), 1_500);
		expect(geometry()).toEqual(original);
		expect(terminal.scrollback()).toEqual(history);
		// Physical placement ids can be swapped row by row, but the original pixels stay resident.
		expect(terminal.memory.output.slice(scopedWrites).join("")).not.toMatch(/\x1b_G(?:a=t,|a=d,[^;]*d=I)|\x1b\[3J/);
	},
);

it("starts the #N popup box exactly at the token column and leaves the chat text beside it", async () => {
	const { terminal, paint } = await openComposer({ contextual: true });
	const lead = "please review the pull request ";
	terminal.type(lead);
	for (const ch of "#12") terminal.type(ch);
	await paint();

	const rows = terminal.screen();
	const input = locate(rows, `${lead}#12`);
	const label = locate(rows, "PR #12");
	expect(input).toBeDefined();
	expect(label).toBeDefined();
	const tokenCol = input!.col + lead.length;

	// The box's left border sits on the token's column, above the input row.
	const boxRow = rows[label!.row]!;
	expect(label!.row).toBeLessThan(input!.row);
	expect(boxRow.indexOf("│")).toBe(tokenCol);
	// The chat text on that row is preserved to the left of the box.
	expect(boxRow.slice(0, tokenCol)).toMatch(/^CHAT_\d+\s*$/);
	// The card is as wide as its content, not a full-width band and not a fixed width.
	expect(boxRow.trimEnd().length).toBe(tokenCol + cardWidth("#12"));
});

it("follows the token when it moves right instead of staying at a fixed column", async () => {
	const { terminal, editor, paint } = await openComposer({ contextual: true });
	terminal.type("see #3");
	await paint();
	const early = locate(terminal.screen(), "PR #3");
	editor.setText("");
	terminal.type(`${"words ".repeat(8)}#3`);
	await paint();
	const late = locate(terminal.screen(), "PR #3");

	expect(early).toBeDefined();
	expect(late).toBeDefined();
	// The anchor is derived from the typed token position, so a later token yields a later box.
	expect(late!.col).toBeGreaterThan(early!.col);
});

it("pulls the box left of a token near the right edge so the whole card stays on screen", async () => {
	const { terminal, paint } = await openComposer({ contextual: true });
	terminal.type(`${"x".repeat(WIDTH - 12)} #7`);
	await paint();

	const rows = terminal.screen();
	const input = locateLast(rows, "#7");
	const label = locate(rows, "PR #7");
	expect(input).toBeDefined();
	expect(label).toBeDefined();
	const boxRow = rows[label!.row]!;
	expect(label!.row).toBeLessThan(input!.row);
	// Clamped to the last column that still fits the card: its right border is the terminal's last cell.
	expect(boxRow.indexOf("│")).toBe(WIDTH - cardWidth("#7"));
	expect(boxRow.trimEnd().length).toBe(WIDTH);
});

it("anchors to the token's own column when the text wrapped onto a second row", async () => {
	const { terminal, paint } = await openComposer({ contextual: true });
	// Enough words to fill the first row so the sentence wraps; the short tail puts `#12` early on the
	// wrapped row, left of the column where the right-edge clamp would take over.
	const words = Array.from({ length: 22 }, (_, i) => `word${i}`).join(" ");
	terminal.type(`${words} see #12`);
	await paint();

	const rows = terminal.screen();
	const input = locateLast(rows, "#12");
	const label = locate(rows, "PR #12");
	expect(input).toBeDefined();
	expect(label).toBeDefined();
	// The token really is on a wrapped row, not on the row the sentence began on.
	const firstRow = locate(rows, "word0");
	expect(firstRow).toBeDefined();
	expect(input!.row).toBeGreaterThan(firstRow!.row);
	// The box opens above the input at the wrapped token's own column, not at the column-0 fallback.
	expect(label!.row).toBeLessThan(input!.row);
	expect(rows[label!.row]!.indexOf("│")).toBe(input!.col);
});

it("keeps the existing #N list under the editor when the setting is off", async () => {
	const { terminal, paint } = await openComposer({ contextual: false });
	terminal.type("see ");
	for (const ch of "#12") terminal.type(ch);
	await paint();

	const rows = terminal.screen();
	const input = locate(rows, "see #12");
	const label = locate(rows, "PR #12");
	expect(input).toBeDefined();
	expect(label).toBeDefined();
	expect(label!.row).toBeGreaterThan(input!.row);
});

it("keeps short references at one fixed width and only grows the card for a long number", async () => {
	const widthOf = async (typed: string, token: string, style: "compact" | "stacked"): Promise<number> => {
		const { terminal, paint } = await openComposer({ contextual: true, style });
		terminal.type(typed);
		await paint();
		const rows = terminal.screen();
		const label = locate(rows, `PR ${token}`);
		expect(label).toBeDefined();
		const boxRow = rows[label!.row]!;
		return boxRow.trimEnd().length - boxRow.indexOf("│");
	};
	for (const style of ["stacked", "compact"] as const) {
		const one = await widthOf("see #1", "#1", style);
		const twelve = await widthOf("see #12", "#12", style);
		const long = await widthOf("see #12345678901234567890", "#12345678901234567890", style);

		// Without a title source the card is sized by its content: no wide padding for hosts that cannot show titles.
		expect(one).toBe(cardWidth("#1", style));
		expect(long).toBe(cardWidth("#12345678901234567890", style));
		expect(long).toBeGreaterThan(twelve);
		expect(twelve).toBeGreaterThan(one);
	}
});

/** Rows of the viewport that still show a #12 suggestion. */
function suggestionRows(terminal: ModeTerminal): string[] {
	return terminal.screen().filter(row => row.includes("PR #12") || row.includes("Issue #12"));
}

it("dismisses the #N suggestions when the draft is cleared, as Ctrl+C does", async () => {
	const { terminal, editor, paint } = await openComposer({ contextual: true });
	terminal.type("see ");
	for (const ch of "#12") terminal.type(ch);
	await paint();
	expect(suggestionRows(terminal).length).toBeGreaterThan(0);

	editor.clearDraft();
	await paint();

	// The buffer is empty, so no suggestion may survive on screen or in the editor's state.
	expect(editor.text()).toBe("");
	expect(editor.completing()).toBe(false);
	expect(suggestionRows(terminal)).toEqual([]);
});

it("dismisses the #N list below the editor when the draft is cleared with the popup setting off", async () => {
	const { terminal, editor, paint } = await openComposer({ contextual: false });
	terminal.type("see ");
	for (const ch of "#12") terminal.type(ch);
	await paint();
	expect(suggestionRows(terminal).length).toBeGreaterThan(0);

	editor.setText("");
	await paint();

	expect(editor.completing()).toBe(false);
	expect(suggestionRows(terminal)).toEqual([]);
});

/** Viewport rows from the card's top border to its bottom border, ANSI stripped. */
function cardRows(terminal: ModeTerminal): string[] {
	const rows = terminal.screen();
	const top = rows.findIndex(row => row.includes("╭") && row.includes("GITHUB"));
	expect(top).toBeGreaterThanOrEqual(0);
	const start = rows[top]!.indexOf("╭");
	const bottom = rows.findIndex((row, i) => i > top && row.includes("╰"));
	expect(bottom).toBeGreaterThan(top);
	return rows.slice(top, bottom + 1).map(row => row.slice(start).trimEnd());
}

const TITLES = {
	"pr:12": "Fix the resize replay when the popup covers the input",
	"issue:12": "Popup covers the input",
};

it("stacks PR and Issue on separate rows with the wrapped title of the selection beneath, under a GITHUB heading", async () => {
	const { terminal, paint } = await openComposer({ contextual: true, style: "stacked", titles: TITLES });
	terminal.type("see #12");
	await paint();

	const card = cardRows(terminal);
	const heading = /^╭(─+) GITHUB (─+)╮$/.exec(card[0]!);
	expect(heading).not.toBeNull();
	expect(Math.abs(heading![1]!.length - heading![2]!.length)).toBeLessThanOrEqual(1);
	expect(card.at(-1)).toMatch(/^╰─+╯$/);
	// Drawing: the list's cursor sits flush at the frame, the unselected row is indented under it.
	expect(card[1]).toMatch(/^│❯ PR #12 *│$/);
	expect(card[2]).toMatch(/^│ {2}Issue #12 *│$/);
	// The 53-character PR title does not fit one row at the card width, so it wraps beneath the options.
	const title = card.slice(3, -1).map(row => row.slice(1, -1));
	expect(title[0]).toMatch(/^ {2}>Fix the resize/);
	expect(title.length).toBeGreaterThanOrEqual(2);
	expect(title.join(" ")).toContain("input");

	terminal.press("down");
	await paint();
	const after = cardRows(terminal);
	expect(after[2]).toMatch(/^│❯ Issue #12 *│$/);
	expect(after.join("\n")).toContain(">Popup covers the input");
	expect(after.join("\n")).not.toContain("Fix the resize");
});

it("puts both options on one row in the compact layout and moves the selection with Up/Down", async () => {
	const { terminal, paint } = await openComposer({ contextual: true, style: "compact", titles: TITLES });
	terminal.type("see #12");
	await paint();

	const card = cardRows(terminal);
	expect(card[0]).toMatch(/^╭─+ GITHUB ─+╮$/);
	// Drawing: `│  ❯ PR #12 |   Issue #12`, then `│  >title`, both two cells in from the frame.
	expect(card[1]).toMatch(/^│ {2}❯ PR #12 \| {3}Issue #12 *│$/);
	expect(card[2]).toMatch(/^│ {2}>Fix the resize/);

	terminal.press("down");
	await paint();
	const after = cardRows(terminal);
	expect(after[1]).toMatch(/^│ {4}PR #12 \| ❯ Issue #12 *│$/);
	expect(after.join("\n")).toContain(">Popup covers the input");
	expect(after.join("\n")).not.toContain("Fix the resize");

	// Sized by content alone, without a title source, the row must still show both options in full.
	const bare = await openComposer({ contextual: true, style: "compact" });
	bare.terminal.type("see #12");
	await bare.paint();
	expect(cardRows(bare.terminal)[1]).toMatch(/^│ {2}❯ PR #12 \| {3}Issue #12│$/);
});

it("shows only the options when no title is cached and keeps the same card width when one appears", async () => {
	const titled = await openComposer({ contextual: true, style: "compact", titles: TITLES });
	titled.terminal.type("see #12");
	await titled.paint();
	// Read from this terminal now: the next openComposer replaces the active composer.
	const withTitle = cardRows(titled.terminal);

	const cold = await openComposer({ contextual: true, style: "compact", titles: {} });
	cold.terminal.type("see #12");
	await cold.paint();
	const withoutTitle = cardRows(cold.terminal);

	expect(withoutTitle.join("\n")).not.toContain(">");
	expect(withoutTitle[0]!.length).toBe(withTitle[0]!.length);
});

it("moves between PR and Issue with Left/Right in the compact card, without wrapping or accepting", async () => {
	const { terminal, editor, paint } = await openComposer({ contextual: true, style: "compact", titles: TITLES });
	terminal.type("see #12");
	await paint();
	expect(cardRows(terminal)[1]).toMatch(/^│ {2}❯ PR #12 /);

	terminal.press("right");
	await paint();
	let card = cardRows(terminal);
	expect(card[1]).toMatch(/^│ {4}PR #12 \| ❯ Issue #12 *│$/);
	expect(card.join("\n")).toContain(">Popup covers the input");

	// Right on the last option neither wraps nor accepts: the draft stays exactly as typed.
	terminal.press("right");
	await paint();
	expect(cardRows(terminal)[1]).toMatch(/❯ Issue #12/);
	expect(editor.text()).toBe("see #12");

	terminal.press("left");
	await paint();
	card = cardRows(terminal);
	expect(card[1]).toMatch(/^│ {2}❯ PR #12 /);
	expect(card.join("\n")).toContain(">Fix the resize");

	terminal.press("left");
	await paint();
	expect(cardRows(terminal)[1]).toMatch(/^│ {2}❯ PR #12 /);
	expect(editor.text()).toBe("see #12");
});

it("still accepts the option chosen with Left/Right by Tab in the compact card", async () => {
	const { terminal, editor, paint } = await openComposer({ contextual: true, style: "compact", titles: TITLES });
	terminal.type("see #12");
	await paint();
	terminal.press("right");
	await paint();
	terminal.press("tab");
	await paint();

	// The draft shows a chip; the model must receive the selected issue, not the PR.
	expect(editor.text()).not.toBe("see #12");
	expect(editor.expandedText().trimEnd()).toBe("see issue://12");
});

it("keeps Right as accept in the stacked card, where the options are vertical", async () => {
	const { terminal, editor, paint } = await openComposer({ contextual: true, style: "stacked", titles: TITLES });
	terminal.type("see #12");
	await paint();
	terminal.press("right");
	await paint();

	expect(editor.text()).not.toBe("see #12");
});

for (const style of ["compact", "stacked"] as const) {
	it(`keeps every ${style} option in step when the typed number gets shorter`, async () => {
		const { terminal, paint } = await openComposer({ contextual: true, style, titles: TITLES });
		terminal.type("see #1234");
		await paint();
		expect(cardRows(terminal).join("\n")).toContain("PR #1234");

		// Drive an actual edit and wait for the next screen containing the selected token.
		terminal.press("backspace");
		await terminal.waitFor(rows => rows.some(row => /PR #123(?!\d)/.test(row)));
		const card = cardRows(terminal).join("\n");
		expect(card).toMatch(/PR #123(?!\d)/);
		expect(card).toMatch(/Issue #123(?!\d)/);
		expect(card).not.toContain("#1234");
	});
}

it("keeps the reference number and choice current while a delayed provider refreshes", async () => {
	const refreshStarted = Promise.withResolvers<void>();
	const refresh = Promise.withResolvers<void>();
	const { terminal, editor } = await openComposer({
		contextual: true,
		wrapAutocomplete: provider => ({
			async getSuggestions(lines, line, col, signal, partial) {
				if (lines[line]?.slice(0, col) === "see #123") {
					refreshStarted.resolve();
					await refresh.promise;
				}
				return provider.getSuggestions(lines, line, col, signal, partial);
			},
			applyCompletion: provider.applyCompletion.bind(provider),
		}),
	});
	try {
		terminal.type("see #12");
		await terminal.waitFor(rows => locate(rows, "PR #12") !== undefined);
		terminal.press("right");
		terminal.type("3");
		await refreshStarted.promise;
		await terminal.waitFor(rows => rows.some(row => /PR #123 \| ❯ Issue #123/.test(row)), 500);
		expect(cardRows(terminal).join("\n")).not.toMatch(/#12(?!\d)/);

		terminal.press("tab");
		expect(editor.text()).toBe("see #123");
	} finally {
		refresh.resolve();
	}
	terminal.press("backspace");
	await terminal.waitFor(rows => rows.some(row => /PR #12(?!\d)/.test(row)));
	terminal.press("right");
	terminal.type("3");
	await terminal.waitFor(rows => rows.some(row => /PR #123 \| ❯ Issue #123/.test(row)));
	await terminal.settle();
	terminal.press("tab");
	expect(editor.expandedText()).toBe("see issue://123 ");
});
