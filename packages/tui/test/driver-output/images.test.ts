import { describe, expect, it } from "bun:test";
import { anchoredRows } from "@oh-my-pi/pi-tui/driver/images/anchor";
import { itermImage } from "@oh-my-pi/pi-tui/driver/images/iterm";
import { kittyPlacementRows, kittyTransmit, kittyTransmitAndDisplay } from "@oh-my-pi/pi-tui/driver/images/kitty";
import { FrameWriter, type Screen } from "@oh-my-pi/pi-tui/driver/output/writer";
import { lines, Vt } from "./vt";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==";
const IMAGE = { id: 7, widthPx: 1, heightPx: 1 };
const graphic = kittyPlacementRows(IMAGE, 4, 4, 1);

function kitty(rows = 12): Vt {
	const held = new Set<Screen>();
	return new Vt({
		columns: 40,
		rows,
		images: {
			takeSequences: screen => {
				if (held.has(screen)) return { uploads: "", commands: "" };
				held.add(screen);
				return { uploads: kittyTransmit(PNG, IMAGE.id), commands: "" };
			},
			enteredAlternate: () => {
				held.delete("alternate");
			},
			cleared: () => {
				held.delete("main");
			},
		},
	});
}

function positions(vt: Vt): number[] {
	return vt.term
		.graphicsPlacements()
		.map(placement => placement.row)
		.sort((a, b) => a - b);
}

describe("direct Kitty bands in the frame writer", () => {
	it.each([false, true])("replaces moved rows and removes hidden ones (fullscreen: %s)", fullscreen => {
		const vt = kitty();
		const present = (rows: readonly string[]) =>
			vt.present({ viewport: fullscreen ? [] : rows, ...(fullscreen ? { fullscreen: rows } : {}), cursor: null });
		present(["above", ...graphic]);
		expect(positions(vt)).toEqual([1, 2, 3, 4]);
		expect(vt.term.graphicsPlacements().map(placement => placement.zIndex)).toEqual(Array(4).fill(-2147483648));
		present(["above", "another", ...graphic]);
		expect(positions(vt)).toEqual([2, 3, 4, 5]);
		present(["above", "another", "replacement"]);
		expect(positions(vt)).toEqual([]);
		expect(vt.screen()[2]).toBe("replacement");
	});

	it("keeps a retired copy independently of a live occurrence of the same pixels", () => {
		const vt = kitty();
		vt.present({ viewport: graphic, cursor: null });
		const liveIds = vt.term.graphicsPlacements().map(placement => placement.placementId);
		expect(
			vt.present({
				history: { id: 1, rows: [...graphic, ...lines("prose ", 1, 16)] },
				viewport: ["live"],
				cursor: null,
			}),
		).toBe(1);
		const archived = vt.term.graphicsPlacements();
		expect(archived).toHaveLength(4);
		expect(vt.scrollback().length).toBeGreaterThanOrEqual(4);
		expect(archived.map(placement => placement.placementId)).toEqual(liveIds);
		vt.present({ viewport: graphic, cursor: null });
		expect(positions(vt)).toHaveLength(8);
		vt.present({ viewport: ["replacement"], cursor: null });
		expect(vt.term.graphicsPlacements()).toEqual(archived);
	});

	it("transmits an image only after entering the screen drawing it", () => {
		const vt = kitty();
		vt.present({ viewport: [], fullscreen: graphic, cursor: null });
		expect(positions(vt)).toEqual([0, 1, 2, 3]);
		vt.present({ viewport: graphic, cursor: null });
		expect(positions(vt)).toEqual([0, 1, 2, 3]);
		const bytes = vt.writes.join("");
		const transmit = kittyTransmit(PNG, IMAGE.id);
		expect(bytes.indexOf("\x1b[?1049h")).toBeLessThan(bytes.indexOf(transmit));
		expect(bytes.indexOf("\x1b[?1049l")).toBeLessThan(bytes.lastIndexOf(transmit));
	});

	it("cleans up tmux bands through the same envelope as the placement", () => {
		const writes: string[] = [];
		const writer = new FrameWriter({
			columns: 40,
			rows: 12,
			synchronizedOutput: () => true,
			multiplexer: () => true,
			sink: {
				write: output => {
					writes.push(output);
				},
				flush: async () => {},
			},
		});
		writer.start({ row: 0, col: 0 });
		writer.present({ viewport: kittyPlacementRows(IMAGE, 4, 2, 1, "tmux"), cursor: null });
		const placements = [...writes.join("").matchAll(/a=p,q=2,C=1,i=7,p=(\d+)/g)];
		expect(placements).toHaveLength(2);
		const mark = writes.length;
		writer.present({ viewport: ["replacement"], cursor: null });
		const repaint = writes.slice(mark).join("");
		for (const match of placements) {
			expect(repaint).toContain(`\x1bPtmux;\x1b\x1b_Ga=d,d=i,i=7,p=${match[1]},q=2\x1b\x1b\\\x1b\\`);
		}
	});

	it("keeps replay rows still on screen when the live tail is repainted", () => {
		const vt = kitty();
		vt.present({ history: { id: 1, kind: "replay", rows: graphic }, viewport: graphic, cursor: null });
		expect(positions(vt)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
		vt.present({ viewport: ["replacement"], cursor: null });
		expect(positions(vt)).toEqual([0, 1, 2, 3]);
		expect(vt.screen()[4]).toBe("replacement");
	});

	it("keeps only bands that fit when the viewport clips the top of an image", () => {
		const vt = kitty(4);
		vt.present({ viewport: [...graphic, "following", "also following"], cursor: null });
		expect(positions(vt)).toEqual([0, 1]);
		expect(vt.screen().slice(2)).toEqual(["following", "also following"]);
	});
});

it.each([
	["iTerm", itermImage(PNG, 4, 4), "\x1b]1337;"],
	["anonymous Kitty", kittyTransmitAndDisplay(PNG, 4, 4), "\x1b_Ga=T,"],
])("does not draw a clipped %s placement at the top of the viewport", (_name, sequence, prefix) => {
	const vt = new Vt({ columns: 40, rows: 4, shell: ["preserved"] });
	const viewport = [...anchoredRows(sequence, 4), "following", "also following"];
	vt.present({ viewport, cursor: null });
	expect(vt.writes.join("")).not.toContain(prefix);
	expect(vt.transcript()).toEqual(["preserved", "", "", "following", "also following"]);
});
