import { describe, expect, it } from "bun:test";
import { anchoredRows, RESERVED_ROW } from "../src/driver/images/anchor";
import { kittyPlacementRows, KITTY_UNDERLAY_LAYER } from "../src/driver/images/kitty";
import { hasGraphics } from "../src/driver/output/ansi";
import { compositeRightPanel, compositeRightPanels } from "../src/right-panel";

// A 20-column panel: ┌──┐ / body / └──┘. Plain ASCII so visibleWidth === length.
function panel(lines: number): string[] {
	const top = `┌${"─".repeat(18)}┐`;
	const bottom = `└${"─".repeat(18)}┘`;
	const body = Array.from({ length: Math.max(0, lines - 2) }, (_, i) => `│ row ${String(i).padEnd(11)}│`);
	return [top, ...body, bottom];
}

const WIDTH = 80; // col = 80 - 20 - 1 = 59
const COL = 59;

describe("compositeRightPanel", () => {
	it("returns base lines untouched when the panel is empty", () => {
		const base = ["a", "b", "c"];
		expect(compositeRightPanel(base, [], WIDTH, 40)).toBe(base);
	});

	it("hides (returns base unchanged) when the terminal is too narrow", () => {
		const base = Array.from({ length: 12 }, () => "");
		// width 40 → col = 40 - 20 - 1 = 19 < 30
		expect(compositeRightPanel(base, panel(8), 40, 40)).toEqual(base);
	});

	it("hides when every visible row already reaches the panel column", () => {
		const base = Array.from({ length: 12 }, () => "x".repeat(COL + 1)); // wider than col
		const out = compositeRightPanel(base, panel(8), WIDTH, 40);
		expect(out).toEqual(base);
	});

	it("hides when the only free run is shorter than 6 rows", () => {
		// 4 short rows then a long row breaks the run; nothing else fits.
		const base = ["", "", "", "", "x".repeat(COL + 1)];
		const out = compositeRightPanel(base, panel(8), WIDTH, 40);
		expect(out).toEqual(base);
	});

	it("hides when the visible viewport is below the minimum panel height", () => {
		const base = Array.from({ length: 20 }, () => "");
		const out = compositeRightPanel(base, panel(8), WIDTH, 5);
		expect(out).toEqual(base);
	});

	it("places the panel on a free run without overwriting visible text", () => {
		const base = Array.from({ length: 12 }, () => "hi"); // all width 2 <= col
		const widget = panel(8);
		const out = compositeRightPanel(base, widget, WIDTH, 40);

		expect(out).toHaveLength(base.length);
		for (let k = 0; k < widget.length; k++) {
			// base content preserved on the left, panel appended on the right
			expect(out[k].startsWith("hi")).toBe(true);
			expect(out[k].endsWith(widget[k])).toBe(true);
		}
		// rows past the panel are untouched
		expect(out[widget.length]).toBe("hi");
	});

	it("terminates an in-flight OSC 8 hyperlink before panel text", () => {
		const openLink = "\x1b]8;;https://example.com\x07link";
		const plain = "plain";
		const base = [...Array.from({ length: 4 }, () => openLink), ...Array.from({ length: 4 }, () => plain)];
		const widget = panel(6);
		const out = compositeRightPanel(base, widget, WIDTH, 40);

		for (let k = 0; k < widget.length; k++) {
			expect(out[k].endsWith(widget[k])).toBe(true);
			if (k < 4) {
				// Hyperlink rows close OSC 8 before the gap and panel text.
				const closeAt = out[k].indexOf("\x1b]8;;\x07");
				const panelAt = out[k].indexOf(widget[k]);
				expect(closeAt).toBeGreaterThan(out[k].indexOf("\x1b]8;;https://example.com\x07"));
				expect(closeAt).toBeLessThan(panelAt);
			} else {
				// Plain rows receive the panel but no OSC 8 terminator.
				expect(out[k]).not.toContain("\x1b]8;");
			}
		}
		// Non-hyperlink rows past the panel are untouched.
		expect(out[widget.length]).toBe(plain);
		expect(out[widget.length + 1]).toBe(plain);
	});

	it("normalizes tabs in panel lines before measuring and appending", () => {
		const base = Array.from({ length: 8 }, () => "hi");
		const widget = ["A\tB", "C\tD"];
		const out = compositeRightPanel(base, widget, WIDTH, 40);

		expect(out[0]).toContain("A   B");
		expect(out[1]).toContain("C   D");
		expect(out[0]).not.toContain("\t");
		expect(out[1]).not.toContain("\t");
	});

	it("hides instead of cutting a widget when the free run is shorter than the panel", () => {
		// A run of exactly 8 short rows, then a long row; widget wants 12 rows.
		const base = [...Array.from({ length: 8 }, () => ""), "x".repeat(COL + 1), "", ""];
		const widget = panel(12);
		const out = compositeRightPanel(base, widget, WIDTH, 40);

		expect(out).toEqual(base);
	});

	it("searches only the visible viewport, not scrolled-off history", () => {
		// 100 short rows but a tiny viewport: the panel must land near the bottom.
		const base = Array.from({ length: 100 }, (_, i) => `line ${i}`);
		const widget = panel(8);
		const out = compositeRightPanel(base, widget, WIDTH, 10);
		// Top rows stay clean; the panel is placed within the last ~10 rows.
		expect(out[0]).toBe("line 0");
		const placed = out.findIndex(line => line.endsWith(widget[0]));
		expect(placed).toBeGreaterThanOrEqual(base.length - 10);
	});

	it("never composites over a terminal image block", () => {
		const widget = panel(8);
		const image = anchoredRows("\x1bPq~\x1b\\", 6);
		const base = [...image, ...Array.from({ length: 12 }, () => "hi")];

		// Without image awareness the run swallows the image block (the bug).
		const naive = compositeRightPanel(base, widget, WIDTH, 40);
		expect(naive.some((line, i) => i <= 5 && line.endsWith(widget[0]))).toBe(true);

		// With image awareness the panel lands strictly below the reserved rows.
		const safe = compositeRightPanel(base, widget, WIDTH, 40, hasGraphics, hasGraphics);
		expect(safe.slice(0, 6)).toEqual(image);
		for (let i = 0; i <= 5; i++) expect(safe[i].endsWith(widget[0])).toBe(false);
		expect(safe.findIndex(line => line.endsWith(widget[0]))).toBeGreaterThan(5);
	});

	it("does not occupy a Kitty OSC 66 text-sizing heading row or its reserved blank row", () => {
		// A scale-2 H1 is visually occupied itself and reserves the following
		// blank row for the scaled glyph's lower cells.
		const heading = "\x1b]66;s=2;Hello\x1b\\";
		const base = [heading, "", ...Array.from({ length: 10 }, () => "")];
		const widget = panel(8);
		const isOccupiedLine = (line: string, index: number) =>
			line.includes("\x1b]66;") || (index > 0 && line === "" && base[index - 1]?.includes("\x1b]66;"));

		const out = compositeRightPanel(base, widget, WIDTH, 40, isOccupiedLine);

		expect(out[0]).toBe(heading); // heading row untouched
		expect(out[1]).toBe(""); // structural reservation row untouched
		expect(out.findIndex(line => line.endsWith(widget[0]))).toBe(2); // lands below both
	});

	it("keeps zero-width spacer rows before OSC 66 headings eligible for panels", () => {
		const heading = "\x1b]66;s=2;Hello\x1b\\";
		const base = [...Array.from({ length: 6 }, () => ""), heading, "", "x".repeat(COL + 1)];
		const widget = panel(6);
		const isOccupiedLine = (line: string, index: number) =>
			line.includes("\x1b]66;") || (index > 0 && line === "" && base[index - 1]?.includes("\x1b]66;"));

		const out = compositeRightPanel(base, widget, WIDTH, 40, isOccupiedLine);

		expect(out.findIndex(line => line.endsWith(widget[0]))).toBe(0);
		expect(out[6]).toBe(heading);
		expect(out[7]).toBe("");
	});

	it("keeps panels outside every row of an image with a visible text underlay", () => {
		const widget = panel(3);
		const underlay = ["╭────╮", "│ ▧  │", "│    │", "╰────╯"];
		const image = kittyPlacementRows({ id: 1, widthPx: 700, heightPx: 40 }, 70, 4, 1, null, KITTY_UNDERLAY_LAYER).map(
			(sequence, row) => sequence + underlay[row],
		);
		const base = [...image, ...Array<string>(10).fill("")];
		const result = compositeRightPanel(base, widget, WIDTH, 40, hasGraphics, hasGraphics);
		expect(result.slice(0, 4)).toEqual(base.slice(0, 4));
		expect(result.findIndex(line => line.endsWith(widget[0]))).toBe(4);
	});

	it("backfills only renderer-reserved rows above an image, not plain blank spacers", () => {
		// PR #1632 Codex P2 (r3440329546): the backward walk above a raw image escape must
		// stop at ordinary blank Markdown spacers ("") and only mark the renderer's own
		// reserved rows (RESERVED_ROW, a non-plain zero-width sentinel the driver
		// emits for the cells it reserves). Walking every zero-width row would
		// wrongly occupy an unrelated blank spacer above the image and hide a panel.
		const widget = panel(3);
		const isOccupied = (l: string) => l === "IMGESC";
		const isEscape = (l: string) => l === "IMGESC";

		// Plain "" spacers above the escape are NOT the renderer's reserved rows, so they
		// stay free → the panel can land at row 0.
		const plainSpacers = ["", "", "", "IMGESC", ...Array.from({ length: 10 }, () => "")];
		const out = compositeRightPanel(plainSpacers, widget, WIDTH, 40, isOccupied, isEscape);
		expect(out.findIndex(line => line.endsWith(widget[0]))).toBe(0);
		expect(out[3]).toBe("IMGESC"); // escape row itself untouched

		// Contrast: the driver's reserved image rows backfill as occupied.
		const reserved = [RESERVED_ROW, RESERVED_ROW, "IMGESC", ...Array.from({ length: 10 }, () => "")];
		const outReserved = compositeRightPanel(reserved, widget, WIDTH, 40, isOccupied, isEscape);
		for (let i = 0; i <= 2; i++) expect(outReserved[i].endsWith(widget[0])).toBe(false);
		expect(outReserved.findIndex(line => line.endsWith(widget[0]))).toBeGreaterThan(2);
	});
});

describe("compositeRightPanels", () => {
	it("composites multiple blocks independently onto distinct rows", () => {
		const base = Array.from({ length: 12 }, () => "hi"); // all width 2 <= col
		// Distinct content per block (panel() borders are identical and unusable here).
		const a = ["A0", "A1", "A2", "A3"];
		const b = ["B0", "B1", "B2"];
		const out = compositeRightPanels(base, [a, b], WIDTH, 40);

		expect(out).toHaveLength(base.length);
		const aAt = out.findIndex(line => line.endsWith("A0"));
		const bAt = out.findIndex(line => line.endsWith("B0"));
		expect(aAt).toBeGreaterThanOrEqual(0);
		expect(bAt).toBeGreaterThanOrEqual(0);
		// Distinct, non-overlapping placements (a occupies aAt..aAt+3).
		expect(bAt).toBeGreaterThanOrEqual(aAt + a.length);
	});

	it("anchors bottom-aligned blocks at the lower edge", () => {
		const base = Array.from({ length: 12 }, () => "hi");
		const top = ["T0", "T1"];
		const bottom = ["B0", "B1"];
		const out = compositeRightPanels(
			base,
			[
				{ lines: top, alignment: "top" },
				{ lines: bottom, alignment: "bottom" },
			],
			WIDTH,
			40,
		);

		expect(out[0].endsWith("T0")).toBe(true);
		expect(out[1].endsWith("T1")).toBe(true);
		expect(out[10].endsWith("B0")).toBe(true);
		expect(out[11].endsWith("B1")).toBe(true);
	});

	it("drops only the block that does not fit and keeps the rest", () => {
		// 5 free rows then a wall: a 4-row block fits, a 12-row block cannot.
		const base = ["", "", "", "", "", "x".repeat(COL + 1)];
		const small = ["S0", "S1", "S2", "S3"];
		const big = Array.from({ length: 12 }, (_, i) => `B${i}`);
		const out = compositeRightPanels(base, [small, big], WIDTH, 40);

		expect(out.some(line => line.endsWith("S0"))).toBe(true);
		expect(out.some(line => line.endsWith("B0"))).toBe(false);
	});

	it("returns base unchanged when no block fits", () => {
		const base = Array.from({ length: 4 }, () => ""); // only 4 free rows
		const out = compositeRightPanels(base, [panel(8)], WIDTH, 40);
		expect(out).toEqual(base);
	});

	it("places earlier blocks first, claiming space before later ones", () => {
		// Two separate 4-row gaps split by a wall.
		const base = ["", "", "", "", "x".repeat(COL + 1), "", "", "", ""];
		const first = panel(4);
		const second = panel(4);
		const out = compositeRightPanels(base, [first, second], WIDTH, 40);

		expect(out[0].endsWith(first[0])).toBe(true);
		expect(out[5].endsWith(second[0])).toBe(true);
	});

	it("returns base unchanged when there are no blocks", () => {
		const base = ["a", "b", "c"];
		expect(compositeRightPanels(base, [], WIDTH, 40)).toBe(base);
	});
});
