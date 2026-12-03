import { describe, expect, it } from "bun:test";
import { shimmerText, type ShimmerTiers } from "@oh-my-pi/pi-tui/text/shimmer";

const CREST = "\x1b[38;2;12;34;56m";
const tiers: ShimmerTiers = {
	low: text => `\x1b[90m${text}\x1b[39m`,
	mid: text => `\x1b[36m${text}\x1b[39m`,
	high: text => `${CREST}${text}\x1b[39m`,
};

describe("terminal shimmer", () => {
	it.each(["\x07", "\x1b\\"])("keeps hyperlink and SGR boundaries outside the sweep (%j)", end => {
		const open = `\x1b]8;;https://link.example${end}`;
		const close = `\x1b]8;;${end}`;
		const link = `${open}a😀b${close}`;
		const italic = "\x1b[3mtilt\x1b[23m";
		const drawn = shimmerText(`${link} ${italic}`, 525, "classic", tiers);
		expect(drawn).toContain(`${open}${CREST}a😀b\x1b[39m${close}`);
		const start = drawn.indexOf("\x1b[3m");
		const stop = drawn.indexOf("\x1b[23m", start + 1);
		expect(start).toBeGreaterThan(0);
		expect(stop).toBeGreaterThan(start);
		expect(Bun.stripANSI(drawn.slice(start, stop))).toBe("tilt");
		expect(Bun.stripANSI(drawn)).toBe("a😀b tilt");
	});

	it("coalesces a muted tail and keeps a grapheme across the band boundary whole", () => {
		const grapheme = "👩‍🔬";
		const tail = "abcdefghijklmnop";
		const text = `......${grapheme}${tail}`;
		const drawn = shimmerText(text, 525, "classic", tiers);
		expect(drawn).toContain(`${CREST}...\x1b[39m`);
		expect(drawn).toContain(`\x1b[90m.${grapheme}${tail}\x1b[39m`);
		expect(Bun.stripANSI(drawn)).toBe(text);
	});

	it("keeps a single KITT head bright at the start and after many cycles", () => {
		for (const now of [0, 1_234_567]) {
			expect(shimmerText("😀", now, "kitt", tiers)).toBe(`${CREST}😀\x1b[39m`);
		}
		expect(shimmerText("", 0, "kitt", tiers)).toBe("");
	});

	it("does not introduce cursor controls into a text-only animation", () => {
		const drawn = shimmerText("left\x1b[3Jright", 333, "classic", tiers);
		expect(drawn).not.toContain("\x1b[3J");
		expect(Bun.stripANSI(drawn)).toBe("leftright");
	});
});
