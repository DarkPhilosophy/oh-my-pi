/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import { rasterizeSvg } from "@oh-my-pi/pi-natives";
import { setNativeRenderingForTest, signal } from "@oh-my-pi/pi-tui";
import { replaysPromptMarks } from "@oh-my-pi/pi-tui/driver/caps/identity";
import { createTerminalDriver } from "@oh-my-pi/pi-tui/driver/index";
import { createSurface, settle } from "@oh-my-pi/pi-tui/surface";
import { TerminalImages } from "@oh-my-pi/pi-tui/driver/images/store";
import { driverImages, TermBackend } from "@oh-my-pi/pi-tui/term/backend";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import { type MemoryTerminalInit, memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { hyperlinkTarget } from "@oh-my-pi/pi-tui/text/osc";
import { PLAIN_THEME } from "@oh-my-pi/pi-tui/theme/plain";
import { legacyTextToRichText } from "../../../../src/atoms";
import { setImageBlobWriter } from "../../../../src/ui/transcript/image-links";
import { UserMessage, type UserMessageModel } from "../../../../src/ui/transcript/messages/user-message";
import { setCopyChipHandlerReady } from "../../../../src/utils/copy-chip";
import { resolveCopyBlock } from "../../../../src/utils/copy-store";
import { createModeTerminal } from "../../../helpers/mode-terminal";
import { nativeShell } from "../../../helpers/native-shell";
import { KITTY } from "../figures/harness";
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
		richText: legacyTextToRichText(inputs.text, { skillPath: name => o.skillPath?.[name] }),
		images: o.images?.map(image => ({
			...image,
			data: image.data === "1x1 png" ? PNG_1X1 : image.data,
		})),
		imageLinks: o.imageLinks,
		timestamp: o.timestamp,
		liveSteered: o.liveSteered,
		synthetic: o.synthetic,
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

test("a sent image in a Herdr pane keeps its openable frame under the raster instead of bare image cells", async () => {
	const svg = new TextEncoder().encode(
		'<svg width="160" height="160"><rect width="160" height="160" fill="blue"/></svg>',
	);
	const png = Buffer.from(await rasterizeSvg(svg, 160, 160)).toString("base64");
	const capabilities = () => ({ ...KITTY, hyperlinks: true });
	// A Herdr pane draws Kitty images as Unicode placeholders; Tabby behind it shows no pixels.
	const images = new TerminalImages({ capabilities, placeholders: () => true });
	const env = staticEnvironment(PLAIN_THEME, { hyperlinks: true, images: driverImages(images, capabilities) });
	const restore = setImageBlobWriter((_bytes, { hash }) => ({ displayPath: `/tmp/omp-prompt-${hash}.png` }));
	const node = single(
		<UserMessage
			model={{
				richText: ["Prompt ", { type: "image", n: 1 }],
				images: [{ type: "image", mimeType: "image/png", data: png }],
				showImages: true,
			}}
		/>,
	);
	try {
		paintNode(env, node, 80);
		await images.whenEncoded();
		const output = paintNode(env, node, 80).rows.join("\n");
		expect(output).not.toContain("\u{10eeee}");
		expect(output).toMatch(/\x1b_Ga=p/);
		expect(stripEscapes(output)).toMatch(/╭─+╮[\s\S]*(Click To Open|▧)[\s\S]*╰─+╯/);
		expect(
			hyperlinkTarget(output.split("\n").find(row => stripEscapes(row).includes("Click To Open")) ?? ""),
		).toContain("omp-prompt-");
	} finally {
		restore();
	}
});

test("offers the unformatted user message only after the terminal copy handler is available", () => {
	const source = "# A heading\n\n`inline code`\n\tsecond [Image #1, 20x20]";
	const node = single(<UserMessage model={{ richText: [source], liveSteered: true, reaction: "👍" }} />);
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
		expect(rows.join("\n")).not.toContain("\x1b]133;");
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
	const promptStartsSince = (mark: number) =>
		terminal.memory.output.slice(mark).join("").split(promptStart).length - 1;
	try {
		await terminal.start();
		const host = shell.host!;
		for (const text of [run, follow])
			shell.transcript.append(() => <UserMessage model={{ richText: [text], promptZones: zones }} />);
		await terminal.waitFor(screen => screen.some(row => row.includes(follow)));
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
		expect(
			terminal
				.screen()
				.map(row => row.trim())
				.filter(row => row === run || row === follow),
		).toEqual([run, follow]);
		const restored = terminal.memory.output.length;
		zones.set(true);
		host.renderNow();
		expect(promptStartsSince(restored)).toBe(0);
		host.renderNow();
		expect(promptStartsSince(restored)).toBe(0);
	} finally {
		await shell.stop();
		terminal.dispose();
	}
});

test("keeps agent-attributed synthetic prose ordinary and sends no native prompt actions", async () => {
	await using ui = await nativeShell();
	const text = "one\ntwo\n\n```ts\nconst three = 3;\n```";
	ui.shell.transcript.append(() => (
		<UserMessage model={{ richText: [text], synthetic: true, actions: true, timestamp: 1 }} />
	));
	const prompt = ui.node("card");
	const markdown = ui.children(prompt).find(node => node.k === "md");
	expect(markdown?.p.text).toBe(text);
	expect(markdown?.p.breaks).toBeUndefined();
	expect(prompt.p.actions).toBeUndefined();
	expect(ui.children(prompt).map(node => node.k)).toEqual(["md"]);
});

const ED3 = "\x1b[3J";

const zones = (text: string) =>
	Array.from(text.matchAll(/\x1b]133;A\x07\x1b]133;B\x07(.*?)\x1b]133;C\x07\x1b]133;D;0\x07/g), match =>
		Bun.stripANSI(match[1]!).trim(),
	);

/**
 * A transcript on a terminal kept in memory, rendered the way the host renders it. Its first prompt
 * can retire, and a rebuild remounts it next to an unmarked prompt and a new one.
 */
async function zoneSession(init: MemoryTerminalInit) {
	const term = memoryTerminal(init);
	const driver = createTerminalDriver(term.options);
	const rebuilt = signal(false);
	const dock = signal<readonly string[]>([]);
	const first = { richText: ["first prompt"], promptZoneKey: {} };
	const surface = createSurface(() => ({
		main: () =>
			rebuilt() ? (
				[
					<UserMessage key="rebuilt" model={first} />,
					<UserMessage key="suppressed" model={{ richText: ["unmarked prompt"], promptZones: false }} />,
					<UserMessage key="new" model={{ richText: ["next prompt"] }} />,
				]
			) : (
				<UserMessage key="original" model={first} />
			),
		dock: <rows lines={dock} />,
	}));
	const backend = new TermBackend({
		surface,
		driver,
		theme: () => PLAIN_THEME,
		replayHistoryMarks: () => replaysPromptMarks(driver.identity),
	});
	await driver.start();
	backend.start();
	const output = () => term.output.join("");
	return {
		term,
		backend,
		dock,
		rebuilt,
		output,
		/** What the terminal holds now: a replay clears history before writing it again. */
		sinceClear: () => output().slice(Math.max(0, output().lastIndexOf(ED3))),
		reset: () => {
			driver.resetDisplay();
			backend.renderNow();
		},
		/** Moves the top two rows of the first bubble into history; its bottom padding stays live. */
		retireFirst: () => {
			settle(surface.main()[0]!);
			dock.set(["1", "2", "3", "4", "5", "6", "7"]);
			backend.renderNow();
		},
		async dispose() {
			backend.stop();
			await driver.stop();
			surface.dispose();
		},
	};
}

test("emits one OSC 133 zone per prompt in terminal history, and marks it again when history is replayed", async () => {
	const session = await zoneSession({ columns: 40, rows: 8 });
	const { output, sinceClear, reset } = session;
	try {
		for (let i = 0; i < 5; i++) reset();
		expect(output()).toContain("first prompt");
		expect(output()).not.toContain("\x1b]133;");

		session.retireFirst();
		expect(zones(output())).toEqual(["first prompt"]);
		session.dock.set(["1", "2", "3", "4", "5", "6", "7", "8"]);
		session.backend.renderNow(); // A viewport repaint leaves the zone already in history alone.
		expect(zones(output())).toEqual(["first prompt"]);

		reset(); // Clears history and writes the first bubble again.
		expect(zones(sinceClear())).toEqual(["first prompt"]);
		session.rebuilt.set(true); // A transcript rebuild can also remount the same message.
		reset();
		session.backend.flush();
		const held = sinceClear();
		expect(held).toContain("unmarked prompt");
		expect(zones(held)).toEqual(["first prompt", "next prompt"]);
		expect(held.match(/\x1b]133;[ABCD]/g)).toHaveLength(8);
	} finally {
		await session.dispose();
	}
});

test("never marks replayed prompts again in VS Code, which keeps the commands a clear erased", async () => {
	const session = await zoneSession({ columns: 40, rows: 8, env: { TERM_PROGRAM: "vscode" } });
	const { output, sinceClear, reset } = session;
	try {
		session.retireFirst();
		expect(zones(output())).toEqual(["first prompt"]);
		reset();
		expect(sinceClear()).toContain("first prompt");
		expect(zones(sinceClear())).toEqual([]);
		session.rebuilt.set(true);
		reset();
		session.backend.flush();
		expect(zones(sinceClear())).toEqual(["next prompt"]);
		expect(zones(output())).toEqual(["first prompt", "next prompt"]);
	} finally {
		await session.dispose();
	}
});

test("marks the copy an append-mode width change writes below the kept history once", async () => {
	const session = await zoneSession({
		columns: 40,
		rows: 8,
		driver: { resizeScrollback: "append", resizeSettleMs: 1 },
	});
	const { output } = session;
	try {
		session.retireFirst();
		expect(zones(output())).toEqual(["first prompt"]);
		const before = output().length;
		session.term.resize(30, 8);
		// The fork also waits for the terminal's resize anchor probe to settle.
		const deadline = performance.now() + 1_000;
		while (!zones(output().slice(before)).length && performance.now() < deadline) {
			await Bun.sleep(10);
			session.backend.renderNow();
		}
		const appended = output().slice(before);
		expect(appended).not.toContain(ED3);
		expect(zones(appended)).toEqual(["first prompt"]);

		const settled = output().length;
		session.dock.set(["1", "2", "3", "4", "5", "6", "7", "8"]);
		session.backend.renderNow();
		expect(output().slice(settled)).not.toContain("\x1b]133;");
	} finally {
		await session.dispose();
	}
});

// A sent recording used to show only its chip; a host that shows `media` (Tern) plays it in the bubble.
test("UserMessage plays attached recordings where the host shows media, and leaves terminal rows to the chip", () => {
	const model: UserMessageModel = {
		richText: [{ type: "audio", n: 1, duration: 20 }, " whats this"],
		audioFiles: ["/tmp/song.mp3"],
	};
	const players = () => {
		const surface = createSurface(() => ({ main: <UserMessage model={model} /> }));
		try {
			return surface
				.main()[0]!
				.children()
				.flatMap(node => (node.kind === "row" ? node.children().filter(child => child.kind === "media") : []))
				.map(media => media.props());
		} finally {
			surface.dispose();
		}
	};
	expect(players()).toEqual([]);
	setNativeRenderingForTest(true);
	try {
		expect(players()).toEqual([expect.objectContaining({ role: "omp.user.audio", path: "/tmp/song.mp3" })]);
	} finally {
		setNativeRenderingForTest(false);
	}
});

// A sent video showed only its contact sheet; a host that shows `media` (Tern) plays the file in its place.
test("UserMessage plays an attached video in its contact sheet's place where the host shows media", () => {
	const model: UserMessageModel = {
		richText: [{ type: "video", n: 1, dims: { w: 960, h: 468 }, link: "/tmp/clip.mp4" }, " whats this video"],
		images: [{ type: "image", mimeType: "image/png", data: PNG_1X1 }],
	};
	const pictures = () => {
		const surface = createSurface(() => ({ main: <UserMessage model={model} /> }));
		try {
			return surface
				.main()[0]!
				.children()
				.flatMap(node => (node.kind === "row" ? node.children() : []))
				.map(node => {
					const props = node.props();
					return { kind: node.kind, path: "path" in props ? props.path : undefined };
				});
		} finally {
			surface.dispose();
		}
	};
	expect(pictures()).toEqual([{ kind: "image", path: undefined }]);
	setNativeRenderingForTest(true);
	try {
		expect(pictures()).toEqual([{ kind: "media", path: "/tmp/clip.mp4" }]);
	} finally {
		setNativeRenderingForTest(false);
	}
});

test("UserMessage expands temporary unwrapped pastes inline while keeping wrapped attachments as hovercard chips", () => {
	const surface = createSurface(() => ({
		main: (
			<UserMessage
				model={{
					richText: [
						{ type: "paste", n: 1, content: "pasted inline text" },
						" hi ",
						{ type: "paste", n: 2, ref: 1, wrapped: true, content: "attached payload" },
					],
				}}
			/>
		),
	}));
	try {
		const card = surface.main()[0]!;
		const md = card.children().find(node => node.kind === "md")!;
		const props = md.props() as { text?: string; marks?: readonly { t: string; hovercard?: unknown }[] };
		expect(props.text).toContain("pasted inline text hi ");
		const marks = props.marks ?? [];
		expect(marks).toHaveLength(1);
		expect(marks[0]?.t).toContain("#1");
		expect(marks[0]?.hovercard).toMatchObject({ k: "col", c: [{ k: "text" }, { k: "text" }] });
	} finally {
		surface.dispose();
	}
});
