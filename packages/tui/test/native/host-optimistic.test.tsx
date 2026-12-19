/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * `startHost` in a Tern pane (`TERM_PROGRAM=tern`): the surface opens natively
 * right after the driver starts, before the `hello` reply (a loaded machine
 * reads it late), adopts the reply when it comes, and falls back to rows when
 * the terminal never confirms it.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import {
	createSurface,
	type Host,
	type HostOptions,
	nativeRendering,
	type Surface,
	signal,
	startHost,
	type UiNode,
} from "@oh-my-pi/pi-tui";
import { encodeTspJson } from "@oh-my-pi/pi-tui/native/apc";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { memoryTerminal } from "../../src/testing/memory-terminal";
import { FakeTern } from "./fake-tern";

class Stdin extends EventEmitter {
	readonly isTTY = true;
	isRaw = false;
	setRawMode(mode: boolean): this {
		this.isRaw = mode;
		return this;
	}
	resume(): this {
		return this;
	}
	pause(): this {
		return this;
	}
}

const DA1 = "\x1b[?62c";
const HELLO_REPLY = encodeTspJson("r", { r: "hello", v: 1, term: "tern", kinds: ["col", "text"], hour12: true });

/** `output` without its APC strings (TSP messages): what the terminal shows as rows. */
const rows = (output: string) => output.replace(/\x1b_[\s\S]*?\x1b\\/g, "");

const running: { host: Host; surface: Surface }[] = [];
afterEach(async () => {
	for (const { host, surface } of running.splice(0)) {
		await host.stop();
		surface.dispose();
	}
});

/** Starts a host on in-memory streams whose terminal answers nothing until the test feeds `stdin`. */
async function launch(
	surface: Surface,
	stdin: Stdin,
	options: { env?: Record<string, string>; probeTimeoutMs?: number; write?: (data: string) => void } & Pick<
		HostOptions,
		"screen"
	> = {},
	beforeReady?: () => void,
): Promise<Host> {
	const { env = {}, probeTimeoutMs = 1, write = () => {}, screen } = options;
	const starting = startHost({
		surface,
		...(screen ? { screen } : {}),
		theme: () => loadThemeSync("dark"),
		driver: {
			env,
			platform: "darwin",
			conpty: false,
			tmux: () => null,
			probeTimeoutMs,
			sink: { write, flush: () => Promise.resolve() },
			stdin,
			stdout: Object.assign(new EventEmitter(), { columns: 40, rows: 10 }),
			events: new EventEmitter(),
		},
	});
	beforeReady?.();
	const host = await starting;
	running.push({ host, surface });
	return host;
}

async function start(env: Record<string, string>, screen?: HostOptions["screen"]) {
	const stdin = new Stdin();
	const writes: string[] = [];
	const surface = createSurface(() => ({ main: <text>hello there</text> }));
	const host = await launch(surface, stdin, { env, screen, write: data => void writes.push(data) });
	let changes = 0;
	host.onChange(() => changes++);
	const out = () => writes.join("");
	return {
		host,
		out,
		/** TSP messages of `verb` written so far. */
		sent: (verb: string) => out().split(`\x1b_tsp;${verb};`).length - 1,
		feed: (data: string) => stdin.emit("data", Buffer.from(data)),
		raw: () => stdin.isRaw,
		changes: () => changes,
	};
}

const TERN = { TERM_PROGRAM: "tern" };

describe("startHost optimistic native start in a Tern pane", () => {
	it("does not consult terminal fullscreen preferences or emit terminal controls for transcript actions on Tern", async () => {
		const h = await start(TERN, () => {
			throw new Error("terminal option read on Tern");
		});
		h.feed(HELLO_REPLY + DA1.repeat(3));
		await Bun.sleep(5);
		const before = h.out();
		expect([h.host.openSearch(), h.host.copySelection(), h.host.scroll("previous-prompt")]).toEqual([
			false,
			false,
			false,
		]);
		expect(h.out()).toBe(before);
		expect(before).not.toContain("\x1b[?1049h");
	});

	it("renders natively before the hello reply and stays native once it arrives", async () => {
		const h = await start(TERN);
		// Nothing answered yet: the surface is already open and drawn natively.
		expect([h.host.native, nativeRendering(), h.host.hour12, h.sent("o")]).toEqual([true, true, undefined, 1]);
		await Bun.sleep(5);
		expect(h.sent("f")).toBeGreaterThanOrEqual(1);
		// Drawn by the terminal from the frame, not painted as rows.
		expect(rows(h.out())).not.toContain("hello there");

		// The reply, then the DA1 sentinels of the startup probes, in order.
		h.feed(HELLO_REPLY);
		h.feed(DA1 + DA1 + DA1);
		expect([h.host.native, h.host.hour12, h.changes()]).toEqual([true, true, 1]);
		// Past the confirm deadline: still native, the surface never reopened.
		await Bun.sleep(1100);
		expect([h.host.native, h.sent("o"), h.sent("x")]).toEqual([true, 1, 0]);
	});

	it("closes before lending the tty to a child, reopens on return, and drains again on normal exit", async () => {
		const h = await start(TERN);
		h.feed(HELLO_REPLY + DA1.repeat(3));
		const suspended = h.host.suspend(async () => {
			expect(h.sent("x")).toBe(1);
			expect(h.raw()).toBe(false);
		});
		expect(h.sent("x")).toBe(1);
		expect(h.raw()).toBe(true);
		h.feed(DA1);
		await suspended;
		expect(h.sent("o")).toBe(2);
		expect(h.raw()).toBe(true);
		h.feed(HELLO_REPLY + DA1.repeat(3));
		const stopped = h.host.stop();
		expect(h.sent("x")).toBe(2);
		expect(h.out().endsWith("\x1b[c")).toBe(true);
		h.feed(DA1);
		await stopped;
		expect(h.raw()).toBe(false);
	});

	it("falls back to rows when DA1 answers before any hello reply", async () => {
		const h = await start(TERN);
		expect(h.host.native).toBe(true);
		h.feed(DA1 + DA1 + DA1);
		expect([h.host.native, nativeRendering(), h.changes()]).toEqual([false, false, 1]);
		expect(h.out()).toContain('\x1b_tsp;x;{"id"');
		await Bun.sleep(40);
		expect(rows(h.out())).toContain("hello there");
	});

	it("never opens the surface when DA1 answers the hello batch while the driver starts", async () => {
		// A terminal that inherited TERM_PROGRAM=tern from a Tern shell; xterm.js prints APC bodies holding non-ASCII.
		const stdin = new Stdin();
		const writes: string[] = [];
		const surface = createSurface(() => ({ main: <text>hello there</text> }));
		const host = await launch(
			surface,
			stdin,
			{ env: TERN, probeTimeoutMs: 50, write: data => void writes.push(data) },
			() => stdin.emit("data", Buffer.from(DA1 + DA1 + DA1)),
		);
		expect(host.native).toBe(false);
		expect(writes.join("")).not.toContain("\x1b_tsp;o;");
	});

	it("falls back to rows when the terminal answers an unsupported version", async () => {
		const h = await start(TERN);
		h.feed(encodeTspJson("r", { r: "hello", v: 2, term: "tern", kinds: [] }));
		expect(h.host.native).toBe(false);
	});

	it("falls back to rows when no reply comes within the confirm deadline", async () => {
		const h = await start(TERN);
		await Bun.sleep(900);
		expect(h.host.native).toBe(true);
		await Bun.sleep(300);
		expect(h.host.native).toBe(false);
	});

	it.each([
		["outside Tern", {}],
		["in a Tern pane whose multiplexer swallows the hello", { ...TERN, HERDR_ENV: "1" }],
	])("renders rows %s", async (_, env) => {
		const h = await start(env);
		expect(h.host.native).toBe(false);
		expect(h.sent("o")).toBe(0);
	});
});

it("waits for tmux's relayed hello past the direct-terminal deadline", async () => {
	const queries = Promise.withResolvers<void>();
	const surface = createSurface(() => ({ main: <text>native through tmux</text> }));
	const terminal = memoryTerminal({
		columns: 48,
		rows: 20,
		env: { TERM_PROGRAM: "tmux", TMUX: "fake,0,0", TMUX_PANE: "%3" },
		driver: { tmux: args => (args.at(-1) === "@tern-tsp" ? "1" : null) },
		onWrite: data => {
			if (data.includes("\x1b_tsp;q;")) queries.resolve();
		},
	});
	const starting = startHost({ surface, theme: () => loadThemeSync("dark"), driver: terminal.options });
	try {
		await queries.promise;
		expect(await Promise.race([starting.then(() => "started"), Bun.sleep(350).then(() => "waiting")])).toBe(
			"waiting",
		);
		terminal.feed(HELLO_REPLY);
		const host = await starting;
		expect(host.native).toBe(true);
		expect(host.terminalRows).toBe(false);
		expect(terminal.output.join("")).toContain("\x1b_tsp;o;");
	} finally {
		await (await starting).stop();
		surface.dispose();
	}
});

describe("startHost behind a Herdr relay", () => {
	it("keeps classic rows during negotiation and both views through raw and native edits", async () => {
		const text = signal("");
		const document = signal("native document");
		let field: UiNode | undefined;
		const peer = new FakeTern({ reply: false });
		const surface = createSurface(() => ({
			main: <text>{document}</text>,
			dock: (
				<editor
					ref={node => (field = node)}
					text={text}
					onEdit={edit => {
						if (edit.type === "edit") text.set(text().slice(0, edit.from) + edit.text + text().slice(edit.to));
					}}
				/>
			),
		}));
		const classic = createSurface(() => ({ main: <text>classic document</text> }));
		surface.focus(field!);
		const terminal = memoryTerminal({
			columns: 48,
			rows: 20,
			env: { HERDR_PANE_ID: "old-pane", HERDR_NATIVE_TRANSPORT: "1" },
			driver: { probeTimeoutMs: 1 },
			answerBackground: () => null,
			onWrite(data) {
				peer.writeRaw(data);
				queueMicrotask(() => peer.pump());
			},
		});
		const off = peer.onInput(event => {
			if (event.type === "tsp" && event.verb === "e") terminal.feed(encodeTspJson("e", JSON.parse(event.body)));
		});
		let host: Host | undefined;
		const visible = () => Bun.stripANSI(rows(terminal.output.join("")));
		try {
			host = await startHost({
				surface,
				terminalSurface: { ...surface, main: classic.main },
				theme: () => loadThemeSync("dark"),
				driver: terminal.options,
			});
			expect(host.native).toBe(false);
			expect(host.terminalRows).toBe(true);
			expect(visible()).toContain("classic document");
			expect(peer.docs.size).toBe(0);
			const before = visible();
			const promoted = Promise.withResolvers<void>();
			host.onChange(() => promoted.resolve());
			terminal.feed(
				encodeTspJson("r", {
					r: "hello",
					v: 1,
					term: "tern",
					kinds: ["col", "text", "editor"],
					hour12: true,
				}) + DA1,
			);
			await promoted.promise;
			expect(host.native).toBe(true);
			expect(host.hour12).toBe(true);
			expect(host.terminalRows).toBe(true);
			expect(visible()).toBe(before);
			const id = [...peer.docs.keys()][0]!;
			expect(peer.doc(id).tree("main/0").p).toEqual({ text: "native document" });

			terminal.feed("x");
			host.renderNow();
			expect(text()).toBe("x");
			expect(peer.doc(id).tree("dock/0").p).toMatchObject({ text: "x" });
			terminal.feed(
				encodeTspJson("e", {
					ev: "edit",
					sf: id,
					id: "dock/0",
					from: 1,
					to: 1,
					text: "y",
					cursor: 2,
					len: 1,
				}),
			);
			host.renderNow();
			expect(text()).toBe("xy");
			expect(peer.doc(id).tree("dock/0").p).toMatchObject({ text: "xy" });
			expect(visible()).toContain("xy");
			expect(visible()).not.toContain("native document");
			expect(terminal.output.filter(chunk => chunk.includes("\x1b_tsp;f;")).every(chunk => rows(chunk) === "")).toBe(
				true,
			);
			const stable = terminal.output.length;
			host.renderNow();
			expect(terminal.output).toHaveLength(stable);
			// A status change immediately before shutdown still reaches the
			// native transcript before the keep-close.
			document.set("closing");
			await host.stop();
			expect(peer.sent("x")).toEqual([{ id, keep: true }]);
			expect(peer.doc(id).tree("main/0").p).toEqual({ text: "closing" });
			expect(visible()).toContain("classic document");
			expect(peer.errors).toEqual([]);
		} finally {
			off();
			await host?.stop();
			classic.dispose();
			surface.dispose();
		}
	});

	it.each([true, false])("with dual rendering disabled selects just one backend (hello=%s)", async confirmed => {
		const surface = createSurface(() => ({ main: <text>native document</text> }));
		const classic = createSurface(() => ({ main: <text>classic document</text> }));
		const peer = new FakeTern({ reply: false });
		const terminal = memoryTerminal({
			columns: 48,
			rows: 20,
			env: { HERDR_PANE_ID: "old-pane", HERDR_NATIVE_TRANSPORT: "1", PI_TUI_DUAL: "0" },
			driver: { probeTimeoutMs: 1 },
			answerBackground: () => null,
			onWrite(data) {
				peer.writeRaw(data);
				if (data.includes("\x1b_tsp;q;")) queueMicrotask(() => terminal.feed((confirmed ? HELLO_REPLY : "") + DA1));
			},
		});
		const host = await startHost({
			surface,
			terminalSurface: { ...surface, main: classic.main },
			theme: () => loadThemeSync("dark"),
			driver: terminal.options,
		});
		try {
			peer.pump();
			expect(host.native).toBe(confirmed);
			expect(host.terminalRows).toBe(!confirmed);
			const visible = Bun.stripANSI(rows(terminal.output.join("")));
			if (confirmed) {
				const id = [...peer.docs.keys()][0]!;
				expect(peer.doc(id).tree("main/0").p).toEqual({ text: "native document" });
				expect(visible).not.toContain("classic document");
			} else {
				expect(peer.docs.size).toBe(0);
				expect(visible).toContain("classic document");
			}
		} finally {
			await host.stop();
			classic.dispose();
			surface.dispose();
		}
	});

	it("does not start a surface after a silent relay's host stopped", async () => {
		const surface = createSurface(() => ({ main: <text>classic fallback</text> }));
		const terminal = memoryTerminal({
			columns: 40,
			rows: 16,
			env: { HERDR_PANE_ID: "old-pane", HERDR_NATIVE_TRANSPORT: "1" },
			driver: { probeTimeoutMs: 1 },
			answerBackground: () => null,
		});
		const host = await startHost({ surface, theme: () => loadThemeSync("dark"), driver: terminal.options });
		try {
			expect(terminal.output.join("")).toContain("classic fallback");
			const closing = host.stop();
			terminal.feed(HELLO_REPLY + DA1);
			await closing;
			expect(host.native).toBe(false);
			expect(terminal.output.join("")).not.toContain("\x1b_tsp;o;");
		} finally {
			await host.stop();
			surface.dispose();
		}
	});
});

describe("startHost in a plain terminal", () => {
	it("keeps keys typed while the terminal is probed for the focused editor", async () => {
		// A user typing as soon as omp starts: the keys arrive before any renderer listens.
		const stdin = new Stdin();
		const text = signal("");
		let field!: UiNode;
		const surface = createSurface(() => ({
			dock: (
				<editor
					ref={node => (field = node)}
					text={text}
					onEdit={edit => {
						if (edit.type === "edit") text.set(text().slice(0, edit.from) + edit.text + text().slice(edit.to));
					}}
				/>
			),
		}));
		surface.focus(field);
		const host = await launch(surface, stdin, { probeTimeoutMs: 50 }, () => {
			stdin.emit("data", Buffer.from("hi"));
			stdin.emit("data", Buffer.from(DA1 + DA1 + DA1));
		});
		expect(host.native).toBe(false);
		expect(text()).toBe("hi");
	});
});
