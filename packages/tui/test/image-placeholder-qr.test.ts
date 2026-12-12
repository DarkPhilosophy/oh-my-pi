/** @jsxImportSource @oh-my-pi/pi-tui */
import { describe, expect, it } from "bun:test";
import { type Accessor, jsx, signal } from "@oh-my-pi/pi-tui";
import type { TerminalCapabilities, TerminalDriver } from "@oh-my-pi/pi-tui/driver/contract";
import { TerminalImages } from "@oh-my-pi/pi-tui/driver/images/store";
import { registerBlob } from "@oh-my-pi/pi-tui/native/blobs";
import { createSurface, settle } from "@oh-my-pi/pi-tui/surface";
import { driverImages, TermBackend } from "@oh-my-pi/pi-tui/term/backend";
import { defineRolePainter } from "@oh-my-pi/pi-tui/term/paint";
import { paintOpenableImage } from "@oh-my-pi/pi-tui/term/painters/image";
import { hyperlinkTarget } from "@oh-my-pi/pi-tui/text/osc";
import { CONSERVATIVE_EMOJI } from "@oh-my-pi/pi-tui/theme/contract";
import { PLAIN_THEME } from "@oh-my-pi/pi-tui/theme/plain";
import { CELL_U32, CellFlags } from "kitty-vt-wasm";
import { QrCode, renderQrHalfBlocks } from "../src/chrome/qrcode";
import { Vt } from "./driver-output/vt";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==";
const FILE = "file:///preview.png";
const CAPABILITIES: TerminalCapabilities = {
	truecolor: true,
	colors: 16_777_216,
	synchronizedOutput: true,
	hyperlinks: true,
	images: null,
	kittyKeyboard: false,
	bracketedPaste: true,
	background: null,
	dark: true,
	cell: { w: 10, h: 10 },
	cellAspect: null,
	emoji: CONSERVATIVE_EMOJI,
	styledUnderlines: false,
	italics: true,
	glyphs: false,
	multiplexer: null,
	textSizing: false,
	tsp: false,
};

defineRolePainter("image", "test.qr-image", (node, cx) => {
	const props = node.props() as { alt?: string; href?: string };
	return paintOpenableImage(node, cx, props.alt ?? "[Image]", { uri: props.href, key: node.key() });
});
defineRolePainter("rows", "test.qr-popup", node => ({
	rows: ["AFTER"],
	...((node.props() as { term?: { popup: boolean } }).term?.popup
		? { popup: { rows: ["\x1b[44mMENU\x1b[0m", "\x1b[44mCONTROL\x1b[0m"], col: 5, start: 0, end: 1 } }
		: {}),
}));

async function setup(options: {
	width: number;
	height: number;
	columns?: number;
	rows?: number;
	uri?: string;
	protocol?: TerminalCapabilities["images"];
	role?: string;
	alt?: string;
	kittyReady?: Accessor<boolean>;
	older?: readonly string[];
}) {
	const columns = options.columns ?? options.width + 2;
	const rows = options.rows ?? options.height + 2;
	const capabilities = { ...CAPABILITIES, images: options.protocol ?? null };
	const images = new TerminalImages({
		capabilities: () => capabilities,
		placeholders: () => true,
		kittyReady: options.kittyReady,
	});
	const vt = new Vt({ columns, rows, images });
	const driver: TerminalDriver = {
		columns,
		rows,
		capabilities,
		images,
		start: async () => {},
		stop: async () => {},
		present: frame => vt.present(frame),
		writeRaw: data => vt.writer.writeRaw(data),
		onInput: () => () => {},
		onResize: () => () => {},
		onCapabilities: () => () => {},
		onReplay: () => () => {},
		resetDisplay: () => vt.writer.resetDisplay(),
		setTitle: () => {},
	};
	const bytes = Buffer.from(PNG, "base64");
	const w = options.width * 10;
	const h = options.height * 10;
	const blob = registerBlob(
		capabilities.images === "kitty"
			? await new Bun.Image(bytes).resize(w, h, { fit: "fill" }).png().toBuffer()
			: bytes,
		"image/png",
	);
	const role = options.role ?? "test.qr-image";
	const occurrence = signal("read:first:0");
	const popup = signal(false);
	const hyperlinks = signal(true);
	const surface = createSurface(() => ({
		main: () => [
			options.older && jsx("rows", { lines: options.older }, "older"),
			jsx("image", { blob, w, h, role, alt: options.alt, href: options.uri ?? FILE }, occurrence()),
		],
		dock: jsx("rows", { role: "test.qr-popup", term: () => ({ popup: popup() }) }),
	}));
	if (options.older) for (const node of surface.main()) settle(node);
	const backend = new TermBackend({
		surface,
		driver,
		theme: () => PLAIN_THEME,
		hyperlinks,
		images: driverImages(images, () => capabilities),
	});
	backend.start();
	return {
		vt,
		popup,
		hyperlinks,
		occurrence,
		repaint: () => backend.renderNow(),
		close() {
			backend.stop();
			vt.writer.stop();
		},
	};
}

it("defers overflowing settled images and their preceding prose until startup graphics are ready", async () => {
	const ready = signal(false);
	const older = ["overflow-a", "overflow-b", "overflow-c", "overflow-d"];
	const rig = await setup({ columns: 64, rows: 8, width: 60, height: 8, protocol: "kitty", older, kittyReady: ready });
	try {
		expect(rig.vt.screen()).toContain("AFTER");
		expect(rig.vt.writes.join("")).not.toMatch(/overflow-|a=t,f=100/);
		ready.set(true);
		rig.repaint();
		expect(rig.vt.transcript().filter(row => row.startsWith("overflow-"))).toEqual(older);
		expect(rig.vt.term.graphicsPlacements()).toHaveLength(8);
		expect(rig.vt.screen().at(-1)).toBe("AFTER");
	} finally {
		rig.close();
	}
});

function findTiles(plain: readonly string[], tile: readonly string[]): { x: number; y: number }[] {
	const placements: { x: number; y: number }[] = [];
	const width = tile[0]!.length;
	for (let y = 1; y + tile.length < plain.length; y++) {
		let x = plain[y + 2]!.indexOf(tile[2]!, 1);
		while (x >= 0) {
			if (x + width < plain[y]!.length && tile.every((row, i) => plain[y + i]!.slice(x, x + width) === row)) {
				placements.push({ x, y });
			}
			x = plain[y + 2]!.indexOf(tile[2]!, x + 1);
		}
	}
	return placements;
}

function tileFor(uri: string): string[] {
	return renderQrHalfBlocks(QrCode.encodeText(uri, "M")).map(row => Bun.stripANSI(row));
}

describe("local image QR placeholder", () => {
	it.each([null, "kitty"] as const)(
		"keeps the centered opening box inside the image footprint (%s)",
		async protocol => {
			const rig = await setup({ width: 60, height: 12, protocol });
			try {
				const visible = rig.vt.screen();
				expect(visible[0]).toBe(`╭${"─".repeat(58)}╮`);
				expect(visible[11]).toBe(`╰${"─".repeat(58)}╯`);
				const center = visible.findIndex(line => line.includes("Click To Open"));
				expect(Math.abs(center - 5.5)).toBeLessThanOrEqual(0.5);
				const left = visible[center]!.indexOf("Click To Open");
				expect(Math.abs(left - (60 - 13) / 2)).toBeLessThanOrEqual(0.5);
				expect(visible[center - 1]!.slice(left - 2, left + 15)).toBe(`╭${"─".repeat(15)}╮`);
				expect(visible[center]!.slice(left - 2, left + 15)).toBe("│ Click To Open │");
				expect(visible[center + 1]!.slice(left - 2, left + 15)).toBe(`╰${"─".repeat(15)}╯`);
				expect(hyperlinkTarget(rig.vt.writes.join(""))).toBe(FILE);
				expect(visible[12]).toBe("AFTER");
				expect(visible.slice(0, 12).join("")).not.toMatch(/[▀▄█]/u);
				for (let y = 1; y < 11; y++) {
					expect(visible[y]!.slice(1, left - 4)).toMatch(/^[\u2801-\u28ff]+$/u);
					expect(visible[y]!.slice(left + 17, 59)).toMatch(/^[\u2801-\u28ff]+$/u);
				}
				expect(visible[center]![left - 3]).toBe(" ");
				expect(visible[center]![left + 15]).toBe(" ");
				if (protocol === "kitty") {
					const bands = rig.vt.term.graphicsPlacements();
					expect(bands.map(band => [band.row, band.numCols, band.numRows, band.zIndex])).toEqual(
						Array.from({ length: 12 }, (_, row) => [row, 60, 1, 1]),
					);
					expect(rig.vt.writes.join("")).not.toContain("U=1");
				}
			} finally {
				rig.close();
			}
		},
	);

	it("tiles complete local-link codes without cutting quiet zones or covering the opening box", async () => {
		const uri = Bun.pathToFileURL("/fixtures/local preview-ș.png").href;
		const rig = await setup({ width: 200, height: 100, uri });
		try {
			const plain = rig.vt.screen().slice(0, 100);
			const tile = tileFor(uri);
			const width = tile[0]!.length;
			const placements = findTiles(plain, tile);
			expect(placements.length).toBeGreaterThan(1);
			const center = plain.findIndex(row => row.includes("Click To Open"));
			const left = plain[center]!.indexOf("Click To Open") - 2;
			for (const { x, y } of placements) {
				expect(x + width <= left || x >= left + 17 || y + tile.length <= center - 1 || y > center + 1).toBe(true);
			}
			const lines = plain.map((_row, y) => rig.vt.term.viewportLineCells(y)?.slice());
			const dim = (y: number, x: number) => Boolean((lines[y]?.[x * CELL_U32 + 6] ?? 0) & CellFlags.DIM);
			const first = placements[0]!;
			expect(dim(first.y + 2, first.x + 4)).toBe(false);
			for (const [y, row] of plain.entries()) {
				for (let x = 1; x < row.length - 1; x++) {
					if (/[▀▄█]/u.test(row[x]!))
						expect(placements.some(p => x >= p.x && x < p.x + width && y >= p.y && y < p.y + tile.length)).toBe(
							true,
						);
					if (/[\u2801-\u28ff]/u.test(row[x]!)) expect(dim(y, x)).toBe(true);
				}
			}
			rig.vt.writer.resetDisplay();
			rig.repaint();
			expect(rig.vt.screen().slice(0, 100)).toEqual(plain);
			rig.occurrence.set("read:second:0");
			rig.repaint();
			expect(rig.vt.screen().slice(0, 100)).not.toEqual(plain);
		} finally {
			rig.close();
		}
	});

	it.each([1, 2])("keeps tiny %i-cell images clickable without adding rows", async size => {
		const rig = await setup({ width: size, height: size, columns: 8 });
		try {
			expect(rig.vt.screen().slice(0, size).join("")).toContain("▧");
			expect(hyperlinkTarget(rig.vt.writes.join(""))).toBe(FILE);
			expect(rig.vt.screen()[size]).toBe("AFTER");
			expect(
				rig.vt
					.screen()
					.slice(0, size)
					.every(row => Bun.stringWidth(row) <= size),
			).toBe(true);
		} finally {
			rig.close();
		}
	});

	it("bounds unlinked metadata without wrapping into the next row", async () => {
		const rig = await setup({
			width: 4,
			height: 4,
			columns: 20,
			role: "image",
			alt: "[Image: " + "long-name-".repeat(20),
		});
		try {
			expect(rig.vt.screen()[0]).toStartWith("[Image:");
			expect(rig.vt.screen()[1]).toBe("AFTER");
		} finally {
			rig.close();
		}
	});

	it("renders one complete QR when only one tile fits beside the opening box", async () => {
		const uri = "file:///qr.png";
		const rig = await setup({ width: 40, height: 34, uri });
		try {
			const plain = rig.vt.screen();
			expect(findTiles(plain, tileFor(uri))).toHaveLength(1);
			expect(plain.join("\n")).toContain("Click To Open");
		} finally {
			rig.close();
		}
	});

	it("retains the opening link when its target exceeds available QR capacity", async () => {
		const uri = Bun.pathToFileURL(`/${"é".repeat(1000)}.png`).href;
		const rig = await setup({ width: 200, height: 100, uri });
		try {
			expect(hyperlinkTarget(rig.vt.writes.join(""))).toBe(uri);
			const plain = rig.vt.screen().slice(0, 100);
			expect(plain.join("")).not.toMatch(/[▀▄█]/u);
			expect(plain.every(row => Bun.stringWidth(row) === 200)).toBe(true);
		} finally {
			rig.close();
		}
	});

	it("clears QR underlays for a cursor popup and restores them without changing image geometry", async () => {
		const rig = await setup({
			width: 60,
			height: 44,
			columns: 80,
			rows: 50,
			protocol: "kitty",
			uri: "file:///qr.png",
		});
		try {
			const before = rig.vt.screen();
			expect(before.join("\n")).toMatch(/[▀▄█]/u);
			const geometry = () =>
				rig.vt.term
					.graphicsPlacements()
					.map(({ col, row, numCols, numRows }) => [col, row, numCols, numRows])
					.sort((a, b) => a[1]! - b[1]!);
			const original = geometry();
			expect(original).toHaveLength(44);
			rig.popup.set(true);
			rig.repaint();
			const showing = rig.vt.screen();
			expect(showing[42]).toBe("     MENU");
			expect(showing[43]).toBe("     CONTROL");
			expect(showing[44]).toBe("AFTER");
			expect(showing.join("\n")).not.toMatch(/[▀▄█]/u);
			expect(geometry()).toEqual(original);
			expect(rig.vt.term.graphicsPlacements().every(band => band.zIndex < 0)).toBe(true);
			rig.popup.set(false);
			rig.repaint();
			expect(rig.vt.screen()).toEqual(before);
			expect(geometry()).toEqual(original);
			expect(rig.vt.term.graphicsPlacements().every(band => band.zIndex === 1)).toBe(true);
		} finally {
			rig.close();
		}
	});

	it("omits QR targets immediately when hyperlinks are disabled without shrinking the frame", async () => {
		const rig = await setup({ width: 70, height: 48 });
		try {
			expect(rig.vt.screen().join("")).toMatch(/[▀▄█]/u);
			const mark = rig.vt.writes.length;
			rig.hyperlinks.set(false);
			rig.repaint();
			expect(hyperlinkTarget(rig.vt.since(mark))).toBeUndefined();
			const screen = rig.vt.screen();
			expect(screen.join("")).not.toMatch(/[▀▄█]/u);
			expect(screen.join("")).toContain("Click To Open");
			expect(screen[48]).toBe("AFTER");
		} finally {
			rig.close();
		}
	});
});
