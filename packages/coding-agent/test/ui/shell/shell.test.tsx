/** @jsxImportSource @oh-my-pi/pi-tui */
import { describe, expect, it } from "bun:test";
import { createRoot, isSettled, signal, type UiNode } from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { InputEvent } from "@oh-my-pi/pi-tui/driver/index";
import { Overlays, Shell, Transcript, type TranscriptBlock } from "@oh-my-pi/pi-coding-agent/ui/shell/index";
import { createModeTerminal } from "../../helpers/mode-terminal";
import { nativeShell } from "../../helpers/native-shell";

/** The node Tern receives for a single-node block. */
const content = (block: TranscriptBlock): UiNode => block.native()[0]!;

describe("Transcript", () => {
	it("wraps runs of compact blocks for Tern and packs them in the terminal", () => {
		const transcript = new Transcript();
		const a = transcript.append(() => <text text="a" />);
		const c1 = transcript.append(() => <text text="c1" />, { compact: () => true });
		const c2 = transcript.append(() => <text text="c2" />, { compact: () => true });
		createRoot(() => {
			const nodes = transcript.nativeNodes();
			expect(nodes).toHaveLength(2);
			// Tern gets each block's content, not the terminal's edge-trimming wrapper.
			expect(nodes[0]).toBe(content(a));
			expect(nodes[0]!.kind).toBe("text");
			const run = nodes[1]!;
			expect(run.kind).toBe("col");
			expect(run.props()).toMatchObject({ role: "omp.compact", gap: "none" });
			expect(run.children()).toEqual([content(c1), content(c2)]);

			// A run keeps its wrapper while it grows, even after all current members settle.
			const c3 = transcript.append(() => <text text="c3" />, { compact: () => true });
			const grown = transcript.nativeNodes();
			expect(grown[1]).toBe(run);
			expect(run.children()).toEqual([content(c1), content(c2), content(c3)]);
			for (const block of [c1, c2, c3]) transcript.settle(block);
			transcript.nativeNodes();
			expect(isSettled(run)).toBe(false);
			const c4 = transcript.append(() => <text text="c4" />, { compact: () => true });
			expect(transcript.nativeNodes()[1]).toBe(run);
			expect(run.children()).toEqual([content(c1), content(c2), content(c3), content(c4)]);
		});
		expect(transcript.separator(c1.node, c2.node)).toBe(0);
		expect(transcript.separator(a.node, c1.node)).toBe(1);
	});

	it("puts an inline block's children in Tern's main region themselves", () => {
		const transcript = new Transcript();
		transcript.append(
			() => (
				<col role="omp.welcome.block">
					<spacer size="sm" />
					<card role="omp.welcome" />
					<spacer size="sm" />
				</col>
			),
			{ spacedBelow: true, inline: true },
		);
		createRoot(() => {
			expect(transcript.nativeNodes().map(node => node.kind)).toEqual(["spacer", "card", "spacer"]);
		});
	});

	it("leaves a lone compact block bare and follows compactness changes", () => {
		const transcript = new Transcript();
		const compact = signal(false);
		const b1 = transcript.append(() => <text text="b1" />, { compact: () => true });
		const b2 = transcript.append(() => <text text="b2" />, { compact });
		createRoot(() => {
			expect(transcript.nativeNodes()).toEqual([content(b1), content(b2)]);
			compact.set(true);
			const [run] = transcript.nativeNodes();
			expect(run!.children()).toEqual([content(b1), content(b2)]);
			compact.set(false);
			expect(transcript.nativeNodes()).toEqual([content(b1), content(b2)]);
			expect(run!.disposed).toBe(true);
		});
	});

	it("rebuilds scrollback once when removed blocks had rows there", () => {
		const transcript = new Transcript();
		const retired = new Set<UiNode>();
		let replays = 0;
		transcript.attach({ retired: node => retired.has(node), replayHistory: () => replays++, redescribe: () => {} });
		const blocks = ["a", "b", "c"].map(t => transcript.append(() => <text text={t} />));
		retired.add(blocks[1]!.node);

		expect(transcript.truncate(blocks[2]!)).toBe(true);
		expect(replays).toBe(0);
		expect(transcript.truncate(blocks[0]!, { replay: false })).toBe(false);
		expect(transcript.length).toBe(2);
		expect(transcript.truncate(blocks[0]!)).toBe(true);
		expect(replays).toBe(1);
		expect(transcript.length).toBe(0);
		expect(blocks[0]!.node.disposed).toBe(true);
	});
});

describe("terminal transcript packing", () => {
	it("keeps a wrapped, partially retired compact block flush across a width replay", async () => {
		const term = createModeTerminal({ columns: 34, rows: 3 });
		const shell = new Shell();
		const { transcript } = shell;
		const words = Array.from({ length: 20 }, (_, i) => `w${String(i).padStart(2, "0")}`);
		const attach = (text: string) => transcript.settle(transcript.append(() => <text text={text} />, { compact: () => true }));
		try {
			await shell.start({ theme: currentTheme, driver: { ...term.memory.options, resizeScrollback: "rebuild" }, native: false });
			attach("before");
			attach(words.join(" "));
			transcript.settle(transcript.append(() => <col />));
			attach("after");
			shell.host?.renderNow();
			await term.settle();
			expect(term.scrollback().map(row => row.trim())).toEqual(["before", "w00 w01 w02 w03 w04 w05 w06 w07"]);
			expect(term.screen().map(row => row.trim())).toEqual([
				"w08 w09 w10 w11 w12 w13 w14 w15", "w16 w17 w18 w19", "after",
			]);
			const beforeResize = term.memory.output.length;
			term.resize(22, 3);
			// A width replay must keep the original logical boundaries, not reinsert a seam.
			await term.waitFor(() => term.memory.output.slice(beforeResize).some(bytes => bytes.includes("\x1b[3J")));
			expect(term.text().split("\n").map(row => row.trim())).toEqual([
				"before", "w00 w01 w02 w03 w04", "w05 w06 w07 w08 w09",
				"w10 w11 w12 w13 w14", "w15 w16 w17 w18 w19", "after",
			]);
		} finally {
			await shell.stop();
			shell.surface.dispose();
			term.frame.shell.surface.dispose();
			term.dispose();
		}
	});

	it("prints an owed gap at the history edge only once when a live neighbour stops packing", async () => {
		const term = createModeTerminal({ columns: 48, rows: 3 });
		const shell = new Shell();
		const { transcript } = shell;
		const packed = signal(true);
		try {
			await shell.start({ theme: currentTheme, driver: { ...term.memory.options, resizeScrollback: "rebuild" }, native: false });
			const dock = shell.dock.slot("attachments");
			dock.set(() => <text text="temporary dock row" />);
			for (const text of ["first", "middle", "last"]) {
				const block = transcript.append(() => <text text={text} />, { compact: text === "middle" ? packed : () => true });
				transcript.settle(block);
			}
			shell.host?.renderNow();
			await term.settle();
			expect(term.scrollback().map(row => row.trim())).toEqual(["first"]);
			packed.set(false);
			dock.clear();
			shell.host?.renderNow();
			await term.settle();
			expect(term.scrollback().map(row => row.trim())).toEqual(["first", ""]);
			expect(term.screen().map(row => row.trim())).toEqual(["middle", "", "last"]);
			const beforeRepack = term.memory.output.length;
			packed.set(true);
			shell.host?.renderNow();
			await term.settle();
			expect(term.text().split("\n").map(row => row.trim())).toEqual(["first", "", "middle", "last"]);
			expect(term.memory.output.slice(beforeRepack).join("")).not.toContain("\x1b[3J");
		} finally {
			await shell.stop();
			shell.surface.dispose();
			term.frame.shell.surface.dispose();
			term.dispose();
		}
	});
});

describe("Shell behind Herdr", () => {
	it("lays out the terminal-only chrome independently of the negotiated native dock", async () => {
		const shell = new Shell();
		shell.transcript.append(() => <text text="shared transcript" />);
		shell.dock.slot("attachments").set(() => <text text="classic attachment" />);
		shell.dock.slot("statusBar").set(() => <text text="classic status bar" />);
		shell.dock.slot("pills").set(() => <text text="native pills" />);
		await using peer = await nativeShell(shell, { relay: true });
		expect(shell.native()).toBe(true);
		shell.host?.renderNow();
		const classic = Bun.stripANSI(peer.output.join("").replace(/\x1b_tsp;[\s\S]*?\x1b\\/g, ""));
		expect(classic).toContain("shared transcript");
		expect(classic).toContain("classic attachment");
		expect(classic).toContain("classic status bar");
		expect(classic).not.toContain("native pills");
		const doc = peer.surface();
		expect(doc.dock.map(node => node.p.text)).toEqual(["native pills"]);
		expect(doc.main.map(node => node.p.text)).toEqual(["shared transcript"]);
	});
});

it("routes a focused, reserved dictation chord ahead of listeners but after input gates", async () => {
	const term = createModeTerminal({ columns: 64, rows: 14 });
	const { shell, composer } = term.frame;
	const held: InputEvent[] = [];
	let heard = 0;
	let starts = 0;
	let ends = 0;
	try {
		await term.start();
		composer.setText("unchanged draft");
		composer.setSpaceHold(["ctrl+u"], {
			enabled: () => true,
			onStart: () => starts++,
			onEnd: () => ends++,
		});
		const gate = (event: InputEvent): boolean => {
			if (event.type !== "key" || event.key.id !== "ctrl+u") return false;
			held.push(event);
			return true;
		};
		shell.interceptInput(gate, { gate: true });
		shell.interceptInput(event => {
			if (event.type !== "key" || event.key.id !== "ctrl+u") return false;
			heard++;
			return true;
		});
		for (let i = 0; i < 4; i++) term.press("ctrl+u");
		await term.waitFor(() => held.length === 4 || heard > 0);
		expect(held).toHaveLength(4);
		expect({ starts, heard }).toEqual({ starts: 0, heard: 0 });
		for (const event of held) shell.input(event, { after: gate });
		expect({ starts, heard }).toEqual({ starts: 1, heard: 0 });
		term.type("x");
		await term.waitFor(() => composer.text() === "unchanged draftx");
		expect(ends).toBe(1);
	} finally {
		composer.setSpaceHold([], undefined);
		await shell.stop();
		shell.surface.dispose();
		term.dispose();
	}
});

describe("Overlays", () => {
	function setup() {
		const focused = signal<UiNode | null>(null);
		const home = (<editor />) as UiNode;
		const overlays = new Overlays({ focused, focus: node => focused.set(node), fallback: () => home });
		focused.set(home);
		return { focused, home, overlays };
	}

	it("takes focus on open and gives it back on close", () => {
		const { focused, home, overlays } = setup();
		const first = overlays.show(() => <picker />);
		expect(focused()).toBe(first.node);
		const second = overlays.show(() => <picker />);
		second.close();
		expect(focused()).toBe(first.node);
		first.close();
		expect(focused()).toBe(home);
		expect(overlays.open()).toBe(false);
	});

	it("falls back to home when the previous holder is gone, and toasts never take focus", () => {
		const { focused, home, overlays } = setup();
		const first = overlays.show(() => <picker />);
		const second = overlays.show(
			() => (
				<overlay>
					<input key="field" />
				</overlay>
			),
			{ focus: root => root.children()[0]! },
		);
		const field = second.node.children()[0]!;
		expect(focused()).toBe(field);
		first.close();
		second.close();
		expect(focused()).toBe(home);

		let closed = 0;
		const toast = overlays.show(() => <toast text="hi" />, { focus: false, onClose: () => closed++ });
		expect(focused()).toBe(home);
		toast.close();
		toast.close();
		expect(closed).toBe(1);
	});
});
