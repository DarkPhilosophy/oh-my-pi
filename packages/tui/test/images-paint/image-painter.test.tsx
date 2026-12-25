/** @jsxImportSource @oh-my-pi/pi-tui */
import { describe, expect, test } from "bun:test";
import { encodeSixelAsync } from "@oh-my-pi/pi-natives";
import { createRoot, createSurface, isUiNode, type JSXNode, settle, signal, type UiNode } from "@oh-my-pi/pi-tui";
import type { FramePlan, TerminalCapabilities, TerminalDriver } from "@oh-my-pi/pi-tui/driver/contract";
import { RESERVED_ROW } from "@oh-my-pi/pi-tui/driver/images/anchor";
import { itermImage } from "@oh-my-pi/pi-tui/driver/images/iterm";
import { KITTY_PLACEHOLDER, kittyPlacementRows, kittyTransmit } from "@oh-my-pi/pi-tui/driver/images/kitty";
import { TerminalImages, type TerminalImagesOptions } from "@oh-my-pi/pi-tui/driver/images/store";
import { registerBlob } from "@oh-my-pi/pi-tui/native/blobs";
import { driverImages, TermBackend } from "@oh-my-pi/pi-tui/term/backend";
import { type PaintEnvironment, paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import "@oh-my-pi/pi-tui/term/painters/index";
import { startProcessDriver } from "@oh-my-pi/pi-tui/testing/process-driver";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { Vt } from "../driver-output/vt";

import { PNG_1PX, terminalCapabilities } from "../helpers/Utui1";

const theme = loadThemeSync("dark");
const PNG_BYTES = Buffer.from(PNG_1PX, "base64");
const BLOB = registerBlob(PNG_BYTES, "image/png");

function store(overrides: Partial<TerminalCapabilities> = {}, options: Partial<TerminalImagesOptions> = {}) {
	const caps = signal(
		terminalCapabilities({
			images: "kitty",
			kittyKeyboard: true,
			hyperlinks: false,
			cell: { w: 10, h: 20 },
			...overrides,
		}),
	);
	const images = new TerminalImages({ capabilities: caps, ...options });
	return { images, caps, seam: driverImages(images, caps) };
}

function one(jsx: JSXNode): UiNode {
	if (!isUiNode(jsx)) throw new Error("expected one node");
	return jsx;
}

/** Paint inside a root (images are referenced by the painting computation); returns the rows and a disposer. */
function paint(env: PaintEnvironment, node: UiNode, width: number, height?: number): readonly string[] {
	return paintNode(env, node, width, height).rows;
}

describe("image painter", () => {
	test("without terminal images: the muted alt, cut to the width", () => {
		createRoot(dispose => {
			const env = staticEnvironment(theme);
			const node = one(<image blob={BLOB} w={100} h={100} alt="[Image: shot.png]" />);
			expect(paint(env, node, 40)).toEqual([theme.fg("muted", "[Image: shot.png]")]);
			expect(paint(env, node, 8).map(stripEscapes)).toEqual(["[Image:…"]);
			dispose();
		});
	});

	test("kitty: per-row placements at the fitted box; the frame transmits the blob once", () => {
		createRoot(dispose => {
			const { images, seam } = store();
			const env = staticEnvironment(theme, { images: seam });
			// 100×100 px on 10×20 cells, capped at 4 columns: 4×2 cells.
			const node = one(<image blob={BLOB} w={100} h={100} alt="a" max={{ w: "4ch" }} />);
			const rows = paint(env, node, 40);
			expect(images.settle()).toBe(false);
			const { uploads, commands } = images.takeSequences("main", rows);
			const sequences = uploads + commands;
			const id = Number(/i=(\d+)/.exec(sequences)?.[1]);
			expect(sequences).toBe(kittyTransmit(PNG_1PX, id));
			expect(rows).toEqual(kittyPlacementRows({ id, widthPx: 100, heightPx: 100 }, 4, 2, 1));
			// A parent fixing one row caps the box.
			expect(paint(env, node, 40, 1)).toHaveLength(1);
			dispose();
		});
	});

	test("iTerm2: the inline file anchored to the box's last row", () => {
		createRoot(dispose => {
			const env = staticEnvironment(theme, { images: store({ images: "iterm" }).seam });
			const node = one(<image blob={BLOB} w={100} h={100} max={{ w: "4ch", h: "2lines" }} />);
			expect(paint(env, node, 40)).toEqual([RESERVED_ROW, `\x1b7\x1b[1A${itermImage(PNG_1PX, 4, 2)}\x1b8`]);
			dispose();
		});
	});

	test("SIXEL: reserved rows while encoding, then the encoded image", async () => {
		const { images, seam } = store(
			{ images: "sixel" },
			{ encodeSixel: async (bytes, w, h) => `\x1bPq${bytes.length}:${w}x${h}\x1b\\` },
		);
		const env = staticEnvironment(theme, { images: seam });
		const node = createRoot(() => one(<image blob={BLOB} w={40} h={40} />));
		expect(paint(env, node, 40).map(stripEscapes)).toEqual(["", ""]);
		await images.whenEncoded();
		expect(paint(env, node, 40)).toEqual([RESERVED_ROW, `\x1b7\x1b[1A\x1bPq${PNG_BYTES.length}:40x40\x1b\\\x1b8`]);
	});

	test("budget: the older image falls back to its label in the rows it took", () => {
		createRoot(dispose => {
			const { images, seam } = store({}, { budget: 1 });
			const env = staticEnvironment(theme, { images: seam });
			const other = registerBlob(Buffer.concat([PNG_BYTES, Buffer.from([0])]), "image/png");
			const older = one(<image blob={BLOB} w={100} h={100} alt="older" max={{ w: "4ch" }} />);
			const newer = one(<image blob={other} w={100} h={100} alt="newer" max={{ w: "4ch" }} />);
			paint(env, older, 40);
			paint(env, newer, 40);
			expect(images.settle()).toBe(true);
			// The label is cut to the image box (4 columns).
			const fallback = paint(env, older, 40);
			expect(fallback.map(stripEscapes)).toEqual(["old…", ""]);
			expect(fallback[1]).toBe(RESERVED_ROW);
			expect(paint(env, newer, 40)[0]).toContain("\x1b_Ga=p");
			dispose();
		});
	});

	test("an unknown blob falls back to the label", () => {
		createRoot(dispose => {
			const env = staticEnvironment(theme, { images: store().seam });
			expect(paint(env, one(<image blob="feed" w={10} h={10} alt="gone" />), 40)).toEqual([
				theme.fg("muted", "gone"),
			]);
			dispose();
		});
	});
});

class StubDriver implements TerminalDriver {
	get columns(): number {
		return this.vt?.writer.columns ?? 40;
	}
	get rows(): number {
		return this.vt?.writer.rows ?? 10;
	}
	readonly capabilities: TerminalCapabilities;
	#replay: (() => void) | undefined;
	last: FramePlan = { viewport: [], cursor: null };
	constructor(
		readonly images: TerminalImages,
		readonly vt?: Vt,
		caps = terminalCapabilities({ images: "kitty" }),
	) {
		this.capabilities = caps;
	}
	async start(): Promise<void> {}
	async stop(): Promise<void> {}
	present(frame: FramePlan): number | undefined {
		this.last = frame;
		return this.vt ? this.vt.present(frame) : frame.history?.id;
	}
	writeRaw(): void {}
	onInput(): () => void {
		return () => {};
	}
	onResize(): () => void {
		return () => {};
	}
	onCapabilities(): () => void {
		return () => {};
	}
	onReplay(listener: () => void): () => void {
		this.#replay = listener;
		return () => {
			this.#replay = undefined;
		};
	}
	resetDisplay(): void {
		this.vt?.writer.resetDisplay();
		this.#replay?.();
	}
	setTitle(): void {}
}

test("the first Ghostty history write includes images from above the viewport (#20523)", async () => {
	const term = await startProcessDriver({ env: { TERM_PROGRAM: "ghostty" } });
	const tail = Array.from({ length: term.driver.rows + 1 }, (_, i) => `later row ${i}`);
	const surface = createSurface(() => ({
		main: [
			<rows key="caption" lines={["restored image"]} />,
			<image key="image" blob={BLOB} w={100} h={100} max={{ w: "4ch" }} />,
			<rows key="tail" lines={tail} />,
		],
	}));
	const backend = new TermBackend({
		surface,
		driver: term.driver,
		theme: () => theme,
		images: driverImages(term.driver.images, () => term.driver.capabilities),
	});
	try {
		term.output.length = 0;
		backend.start();
		const bytes = term.output.join("");
		expect(bytes).toContain("restored image");
		expect(bytes).toMatch(/\x1b_Ga=t,[^;]*\bi=(\d+);[\s\S]*\x1b_Ga=p,[^\x1b]*\bi=\1,/);
	} finally {
		backend.stop();
		surface.dispose();
		await term.driver.stop();
	}
});

test("the backend paints images through its supplied image store", async () => {
	const term = await startProcessDriver();
	const surface = createSurface(() => ({
		dock: <image blob={BLOB} w={100} h={100} alt="dock" max={{ w: "4ch" }} />,
	}));
	const backend = new TermBackend({
		surface,
		driver: term.driver,
		theme: () => theme,
		images: store().seam,
		frameInterval: 0,
	});
	try {
		term.output.length = 0;
		backend.start();
		expect(term.output.join("").match(/\x1b_Ga=p/g)).toHaveLength(2);
	} finally {
		backend.stop();
		surface.dispose();
		await term.driver.stop();
	}
});

test("a settled block waits for its kitty PNG conversion before going to in-place history (#21150)", async () => {
	const term = await startProcessDriver({
		env: { PI_FORCE_IMAGE_PROTOCOL: "kitty", PI_KITTY_PLACEHOLDERS: "1" },
		inPlaceResize: true,
	});
	const jpeg = registerBlob(await new Bun.Image(PNG_BYTES).jpeg().bytes(), "image/jpeg");
	const tail = Array.from({ length: term.driver.rows + 1 }, (_, i) => `later row ${i}`);
	const surface = createSurface(() => ({
		main: [<image key="image" blob={jpeg} w={100} h={100} max={{ w: "4ch" }} />, <rows key="tail" lines={tail} />],
	}));
	for (const node of surface.main()) settle(node);
	const backend = new TermBackend({
		surface,
		driver: term.driver,
		theme: () => theme,
		images: driverImages(term.driver.images, () => term.driver.capabilities),
		frameInterval: 0,
	});
	try {
		term.output.length = 0;
		backend.start();
		await term.driver.images.whenEncoded();
		backend.renderNow();
		const bytes = term.output.join("");
		expect(bytes).toContain("later row 0");
		expect(bytes).toMatch(/\x1b_Ga=p,U=1,/);
		expect(bytes).toContain(String.fromCodePoint(0x10eeee));
	} finally {
		backend.stop();
		surface.dispose();
		await term.driver.stop();
	}
});

describe("terminal backend image seam", () => {
	test("publishes budget fallbacks instead of stale placements in a retiring batch", () => {
		const { images, seam } = store({}, { budget: 1 });
		const vt = new Vt({ columns: 40, rows: 10, images });
		const driver = new StubDriver(images, vt);
		const blobs = [BLOB, ...[1, 2].map(n => registerBlob(Buffer.concat([PNG_BYTES, Buffer.from([n])]), "image/png"))];
		const surface = createSurface(() => ({
			main: [
				<col key="retiring">
					{blobs.map((blob, index) => (
						<image key={blob} blob={blob} w={10} h={20} alt={`image-${index}`} />
					))}
				</col>,
				<rows key="live" lines={Array.from({ length: 10 }, (_, index) => `live ${index}`)} />,
			],
		}));
		settle(surface.main()[0]!);
		const backend = new TermBackend({ surface, driver, theme: () => theme, images: seam });
		try {
			backend.start();
			const published = driver.last.history?.rows ?? [];
			expect(published.map(stripEscapes)).toEqual(["image-0", "image-1", ""]);
			const placements = published.filter(row => row.includes("\x1b_Ga=p"));
			expect(placements).toHaveLength(1);
			const id = Number(/i=(\d+)/.exec(placements[0]!)?.[1]);
			const writes = vt.since(0);
			const transmission = kittyTransmit(Buffer.concat([PNG_BYTES, Buffer.from([2])]).toString("base64"), id);
			expect(writes).toContain(transmission);
			const placement = writes.search(new RegExp(`\\x1b_Ga=p,[^;\\x1b]*\\bi=${id}(?:,|;)`));
			expect(placement).toBeGreaterThan(writes.indexOf(transmission));
			backend.renderNow();
			expect(driver.last.history).toBeUndefined();
		} finally {
			backend.stop();
			surface.dispose();
		}
	});

	test("keeps the newest transcript images on the first frame despite reverse measurement", () => {
		const { images, seam } = store({}, { budget: 2 });
		const vt = new Vt({ columns: 40, rows: 10, images });
		const driver = new StubDriver(images, vt);
		const names = ["oldest", "middle", "newest"];
		const surface = createSurface(() => ({
			main: [
				<rows lines={["prompt"]} />,
				...names.map((name, i) => (
					<image
						blob={registerBlob(Buffer.concat([PNG_BYTES, Buffer.from([i])]), "image/png")}
						w={10}
						h={20}
						alt={`${name}.png`}
					/>
				)),
			],
		}));
		const backend = new TermBackend({ surface, driver, theme: () => theme, images: seam, separator: () => 0 });
		try {
			backend.start();
			expect(vt.screen().filter(row => row.includes(".png"))).toEqual(["oldest.png"]);
			expect(vt.term.graphicsPlacements()).toHaveLength(2);
		} finally {
			backend.stop();
			surface.dispose();
		}
	});

	test("keeps a non-fullscreen layer's images within one budget while the transcript updates beneath it", () => {
		const { images, seam } = store({}, { budget: 2 });
		const vt = new Vt({ columns: 40, rows: 10, images });
		const driver = new StubDriver(images, vt);
		const blobs = [0, 1, 2, 3, 4].map(n => registerBlob(Buffer.concat([PNG_BYTES, Buffer.from([n])]), "image/png"));
		const draw = (n: number) => <image key={`${n}`} blob={blobs[n]} w={10} h={20} alt={`fallback ${n}`} />;
		const main = signal([0, 1]);
		const open = signal(false);
		const surface = createSurface(() => ({
			main: () => main().map(draw),
			layer: () =>
				open() ? (
					<overlay anchor="bottom">
						{draw(2)}
						{draw(3)}
					</overlay>
				) : null,
		}));
		const backend = new TermBackend({ surface, driver, theme: () => theme, images: seam, separator: () => 0 });
		const placedIds = () =>
			vt.term
				.graphicsPlacements()
				.map(p => p.imageId)
				.sort((a, b) => a - b);
		try {
			backend.start();
			const normalIds = placedIds();
			expect(normalIds).toHaveLength(2);
			const mark = vt.writes.length;
			open.set(true);
			backend.renderNow();
			const layerIds = placedIds();
			expect(layerIds).toHaveLength(2);
			expect(layerIds.filter(id => normalIds.includes(id))).toEqual([]);
			main.set([0, 1, 4]);
			backend.renderNow();
			backend.renderNow();
			expect(placedIds()).toEqual(layerIds);
			expect(vt.since(mark)).not.toContain("\x1b[?1049h");
			open.set(false);
			backend.renderNow();
			expect(placedIds()).toHaveLength(2);
			expect(placedIds().some(id => layerIds.includes(id))).toBe(false);
			expect(vt.screen().filter(row => row.includes("fallback"))).toEqual(["fallback 0"]);
			expect(vt.since(mark)).not.toContain("\x1b[3J");
		} finally {
			backend.stop();
			surface.dispose();
		}
	});

	test.each(["close", "flush"] as const)("preserves normal Kitty images across an over-budget fullscreen %s", exit => {
		const { images, seam } = store({}, { budget: 2 });
		const vt = new Vt({ columns: 40, rows: 10, images });
		const driver = new StubDriver(images, vt);
		const blobs = [
			BLOB,
			...[1, 2, 3].map(n => registerBlob(Buffer.concat([PNG_BYTES, Buffer.from([n])]), "image/png")),
		];
		const [normal, shared, modalFirst, modalLast] = blobs;
		const open = signal(false);
		const surface = createSurface(() => ({
			main: [
				<image key="normal" blob={normal} w={10} h={20} alt="normal hidden" />,
				<image key="shared" blob={shared} w={10} h={20} alt="shared hidden" />,
			],
			layer: () =>
				open() ? (
					<overlay size="full">
						<image blob={shared} w={10} h={20} alt="shared hidden" />
						<image blob={modalFirst} w={10} h={20} alt="modal first hidden" />
						<image blob={modalLast} w={10} h={20} alt="modal last hidden" />
					</overlay>
				) : null,
		}));
		const backend = new TermBackend({ surface, driver, theme: () => theme, images: seam, separator: () => 0 });
		const placedIds = () =>
			vt.term
				.graphicsPlacements()
				.map(p => p.imageId)
				.sort((a, b) => a - b);
		try {
			backend.start();
			const normalIds = placedIds();
			expect(normalIds).toHaveLength(2);
			const mark = vt.writes.length;
			open.set(true);
			backend.renderNow();
			const alternate = placedIds();
			expect(alternate).toHaveLength(2);
			expect(alternate.filter(id => normalIds.includes(id))).toEqual([]);
			expect(vt.screen().some(row => row.includes("shared hidden"))).toBe(true);
			if (exit === "flush") backend.flush();
			else {
				open.set(false);
				backend.renderNow();
			}
			expect(placedIds()).toEqual(normalIds);
			for (const id of normalIds) {
				expect(vt.since(mark)).not.toContain(`a=d,d=I,i=${id},`);
				expect(vt.since(mark)).not.toMatch(new RegExp(`a=t,[^;]*i=${id}(?:,|;)`));
			}
		} finally {
			backend.stop();
			surface.dispose();
		}
	});

	test("loads the normal screen's visible images into the alternate screen borrowed for resize", async () => {
		const { images, seam } = store({}, { budget: 1 });
		const vt = new Vt({ columns: 40, rows: 10, images });
		const driver = new StubDriver(images, vt);
		const surface = createSurface(() => ({
			main: <image blob={BLOB} w={10} h={20} alt="image lost during resize" />,
		}));
		const backend = new TermBackend({ surface, driver, theme: () => theme, images: seam });
		try {
			backend.start();
			const [before] = vt.term.graphicsPlacements();
			if (!before) throw new Error("Missing normal placement");
			const mark = vt.writes.length;
			vt.resize(42, 10);
			backend.renderNow();
			expect(vt.since(mark)).toContain("\x1b[?1049h");
			expect(vt.term.graphicsPlacements().map(p => p.imageId)).toEqual([before.imageId]);
			const bytes = vt.since(mark);
			expect(bytes.indexOf("\x1b[?1049h")).toBeLessThan(bytes.indexOf(kittyTransmit(PNG_1PX, before.imageId)));
			await vt.settle();
			backend.renderNow();
			expect(vt.since(mark)).toContain("\x1b[?1049l");
			expect(vt.term.graphicsPlacements().map(p => p.imageId)).toEqual([before.imageId]);
		} finally {
			backend.stop();
			surface.dispose();
		}
	});

	test("clears retained and retired Kitty placeholders only when the replay can draw inline", () => {
		const { images, seam } = store({}, { budget: 3, placeholders: () => true });
		const vt = new Vt({ columns: 40, rows: 10, images });
		const driver = new StubDriver(images, vt);
		const gone = registerBlob(Buffer.concat([PNG_BYTES, Buffer.from([1])]), "image/png");
		const open = signal(false);
		const keepBoth = signal(true);
		const surface = createSurface(() => ({
			main: () => [
				keepBoth() ? <image key="gone" blob={gone} w={10} h={20} /> : null,
				<image key="kept" blob={BLOB} w={10} h={20} />,
			],
			layer: () =>
				open() ? (
					<overlay size="full">
						<rows lines={["foreground"]} />
					</overlay>
				) : null,
		}));
		const backend = new TermBackend({ surface, driver, theme: () => theme, images: seam, separator: () => 0 });
		try {
			backend.start();
			const [goneId, keptId] = [...vt.since(0).matchAll(/\x1b_Ga=t,[^;]*i=(\d+)/g)].map(match => Number(match[1]));
			expect(new Set([goneId, keptId]).size).toBe(2);
			expect(vt.screen().filter(row => row.includes(KITTY_PLACEHOLDER))).toHaveLength(2);
			open.set(true);
			backend.renderNow();
			const mark = vt.writes.length;
			keepBoth.set(false);
			driver.resetDisplay();
			backend.renderNow();
			expect(vt.screen().some(row => row.includes("foreground"))).toBe(true);
			expect(vt.since(mark)).not.toMatch(/\x1b\[3J|\x1b_Ga=d/);
			open.set(false);
			backend.renderNow();
			const replay = vt.since(mark);
			const erase = replay.indexOf("\x1b[3J");
			const deleteAll = replay.indexOf("a=d,d=A");
			const deleted = [...replay.matchAll(/a=d,d=I,i=(\d+)/g)].map(match => Number(match[1]));
			expect(erase).toBeGreaterThanOrEqual(0);
			expect(deleteAll).toBeGreaterThan(erase);
			expect(deleted).toEqual([goneId, keptId]);
			const upload = replay.indexOf(kittyTransmit(PNG_1PX, keptId!));
			expect(upload).toBeGreaterThan(replay.indexOf(`a=d,d=I,i=${keptId}`));
			expect(replay.indexOf("U=1", upload)).toBeGreaterThan(upload);
			expect(vt.screen().filter(row => row.includes(KITTY_PLACEHOLDER))).toHaveLength(1);
		} finally {
			backend.stop();
			surface.dispose();
		}
	});

	test.each([
		{ pressure: 10, shape: "whole" },
		{ pressure: 7, shape: "straddling" },
		{ pressure: 0, shape: "shutdown" },
	])("publishes a $shape SIXEL block once even when pressure precedes encoding", async ({ pressure }) => {
		const released = Promise.withResolvers<void>();
		let requests = 0;
		const { images, seam } = store(
			{ images: "sixel" },
			{
				encodeSixel: async (bytes, width, height, background) => {
					requests++;
					await released.promise;
					return encodeSixelAsync(bytes, width, height, background);
				},
			},
		);
		const vt = new Vt({ columns: 40, rows: 10, images });
		const driver = new StubDriver(images, vt, terminalCapabilities({ images: "sixel" }));
		const tails = signal(["after 0"]);
		const surface = createSurface(() => ({
			main: [
				<col key="image">
					<rows lines={["before image"]} />
					<image blob={BLOB} w={40} h={80} alt="missing image" />
					<rows lines={["after image"]} />
				</col>,
				<rows key="tail" lines={tails} />,
			],
		}));
		settle(surface.main()[0]!);
		const backend = new TermBackend({ surface, driver, theme: () => theme, images: seam, separator: () => 0 });
		const sequences = () => [...vt.writes.join("").matchAll(/\x1bP[0-?]*q/g)].length;
		try {
			backend.start();
			expect(requests).toBe(1);
			expect(sequences()).toBe(0);
			const rest = Array.from({ length: Math.max(1, pressure) }, (_, i) => `after ${i}`);
			if (pressure === 0) {
				backend.flush();
				expect(sequences()).toBe(1);
			} else {
				tails.set(rest);
				backend.renderNow();
				expect(requests).toBe(1);
				expect(sequences()).toBe(0);
				expect(vt.scrollback()).not.toContain("after image");
			}
			released.resolve();
			await images.whenEncoded();
			backend.renderNow();
			if (pressure > 0) {
				expect(driver.last.history?.rows.join("\n")).toMatch(/\x1bP[0-?]*q/);
				expect(vt.scrollback()).toContain("before image");
				expect(sequences()).toBe(1);
			}
			backend.flush();
			expect(sequences()).toBe(1);
			expect(vt.transcript().filter(Boolean)).toEqual(["before image", "after image", ...rest]);
		} finally {
			released.resolve();
			backend.stop();
			surface.dispose();
		}
	});

	test("fuses a display reset with the replay after the SIXEL background is ready", async () => {
		const released = Promise.withResolvers<void>();
		const { images, caps, seam } = store(
			{ images: "sixel" },
			{
				encodeSixel: async (bytes, width, height, background) => {
					if (background !== 0) await released.promise;
					return encodeSixelAsync(bytes, width, height, background);
				},
			},
		);
		const vt = new Vt({ columns: 40, rows: 10, images });
		const driver = new StubDriver(images, vt, caps());
		const tail = Array.from({ length: 10 }, (_, i) => `retained ${i}`);
		const surface = createSurface(() => ({
			main: [
				<col key="image">
					<rows lines={["retained lead"]} />
					<image blob={BLOB} w={40} h={80} />
				</col>,
				<rows key="tail" lines={tail} />,
			],
		}));
		settle(surface.main()[0]!);
		const backend = new TermBackend({ surface, driver, theme: () => theme, images: seam, separator: () => 0 });
		try {
			backend.start();
			await images.whenEncoded();
			backend.renderNow();
			expect(vt.transcript().filter(Boolean)).toEqual(["retained lead", ...tail]);
			const mark = vt.writes.length;
			caps.set({ ...caps(), background: { r: 255, g: 255, b: 255 } });
			driver.resetDisplay();
			backend.renderNow();
			expect(vt.since(mark)).not.toContain("\x1b[3J");
			expect(vt.transcript().filter(Boolean)).toEqual(["retained lead", ...tail]);
			released.resolve();
			await images.whenEncoded();
			backend.renderNow();
			const replay = vt.since(mark);
			expect(replay.match(/\x1b\[3J/g)).toHaveLength(1);
			expect(replay.match(/\x1bP[0-?]*q/g)).toHaveLength(1);
			expect(vt.transcript().filter(Boolean)).toEqual(["retained lead", ...tail]);
		} finally {
			released.resolve();
			backend.stop();
			surface.dispose();
		}
	});
});
