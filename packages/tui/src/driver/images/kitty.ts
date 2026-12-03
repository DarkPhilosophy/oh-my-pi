/**
 * Kitty graphics protocol encoders.
 *
 * Images are transmitted once under an id (`a=t`) and placed any number of
 * times by id (`a=p`); `a=d,d=I` frees them. Two placement styles exist:
 *
 * - Direct placement: an `a=p` written at the cursor. Each image row carries
 *   its own placement of the matching source band, so every row is
 *   self-contained (a viewport diff may rewrite any subset of them, and a
 *   row clipped off the top of the screen costs nothing).
 * - Unicode placeholders (`U=1`): a virtual placement plus cells of
 *   U+10EEEE whose foreground color names the image, underline color the
 *   placement and diacritics the row/column. The image then lives in the
 *   text itself and follows reflow, scrolling and multiplexer panes. Only
 *   some terminals implement it, see {@link kittyPlaceholdersSupported}.
 *
 * Every command is quiet (`q=2`) and passes through tmux when it must.
 */
import type { TerminalCapabilities } from "../contract";
import { canUseHerdrKittyGraphics, hasMultiplexerSession, insideMultiplexer, isDirectHerdrPane } from "../mux/detect";
import { PLACEHOLDER_DIACRITICS } from "./diacritics";
import { wrapPassthrough } from "../mux/tmux";

type Multiplexer = TerminalCapabilities["multiplexer"];

/** Base64 bytes per transmission chunk (the protocol's limit). */
export const KITTY_CHUNK_SIZE = 4096;

/** The placeholder base character. */
export const KITTY_PLACEHOLDER = "\u{10EEEE}";

/** Most rows or columns a placeholder grid can number. */
export const KITTY_PLACEHOLDER_MAX_CELLS = PLACEHOLDER_DIACRITICS.length;

/** Largest image or placement id a placeholder cell can name (24-bit color). */
export const KITTY_MAX_ID = 0xff_ffff;

/** Below explicit cell backgrounds, so opaque popup cells can cover the graphic. */
export const KITTY_BACKGROUND_LAYER = -2147483648;
/** Raster covers the linked text/QR underneath it without discarding the link cells. */
export const KITTY_UNDERLAY_LAYER = 1;

// Only direct bands produced by kittyPlacementRows: a quiet cursor placement with explicit source pixels.
const DIRECT_BAND =
	/(\x1bPtmux;\x1b|\x1bP)?(\x1b_Ga=p,q=2,C=1,i=(\d+),p=)(\d+)(,x=\d+,y=\d+,w=\d+,h=\d+,c=(\d+),r=1,z=)(-?\d+)((?:\x1b)?\x1b\\(?:\x1b\\)?)/g;

/** Assign fresh physical placement ids when a row is written, not when it is painted. */
export function placeKittyBands(row: string, allocate: () => number): { row: string; remove: string } | undefined {
	if (!row.includes("\x1b_Ga=p,")) return undefined;
	let remove = "";
	const output = row.replace(
		DIRECT_BAND,
		(
			_match: string,
			wrapper: string | undefined,
			head: string,
			id: string,
			_old: string,
			geometry: string,
			_columns: string,
			layer: string,
			end: string,
		) => {
			const placement = allocate();
			remove += kittyDeletePlacement(
				Number(id),
				placement,
				wrapper === "\x1bP" ? "screen" : wrapper ? "tmux" : null,
			);
			return `${wrapper ?? ""}${head}${placement}${geometry}${layer}${end}`;
		},
	);
	return remove ? { row: output, remove } : undefined;
}

/** Separate one driver-owned direct band from the cells around it. */
export function splitKittyBand(row: string):
	| {
			readonly before: string;
			readonly after: string;
			readonly sequence: string;
			readonly columns: number;
			readonly underlay: boolean;
	  }
	| undefined {
	if (!row.includes("\x1b_Ga=p,")) return undefined;
	const bands = row.matchAll(DIRECT_BAND);
	const match = bands.next().value;
	if (!match || !bands.next().done) return undefined;
	const underlay = Number(match[7]) === KITTY_UNDERLAY_LAYER;
	return {
		before: row.slice(0, match.index),
		after: row.slice(match.index + match[0].length),
		sequence: underlay
			? `${match[0].slice(0, -match[7]!.length - match[8]!.length)}${KITTY_BACKGROUND_LAYER}${match[8]}`
			: match[0],
		columns: Number(match[6]),
		underlay,
	};
}

function apc(control: string, payload?: string): string {
	return payload === undefined ? `\x1b_G${control}\x1b\\` : `\x1b_G${control};${payload}\x1b\\`;
}

/** Split base64 data into protocol chunks, each wrapped separately; `first` holds the leading command's keys. */
function chunked(first: string, data: string, multiplexer: Multiplexer): string {
	if (data.length <= KITTY_CHUNK_SIZE) return wrapPassthrough(apc(first, data), multiplexer);
	let out = "";
	for (let offset = 0; offset < data.length; offset += KITTY_CHUNK_SIZE) {
		const more = offset + KITTY_CHUNK_SIZE < data.length ? 1 : 0;
		const control = offset === 0 ? `${first},m=${more}` : `q=2,m=${more}`;
		out += wrapPassthrough(apc(control, data.slice(offset, offset + KITTY_CHUNK_SIZE)), multiplexer);
	}
	return out;
}

/** Transmit PNG data (base64) under `id` without displaying it. */
export function kittyTransmit(data: string, id: number, multiplexer: Multiplexer = null): string {
	return chunked(`a=t,f=100,q=2,i=${id}`, data, multiplexer);
}

/**
 * Transmit and display PNG data at the cursor in one command, without an id
 * (the terminal keeps one anonymous copy per call). The cursor does not move.
 */
export function kittyTransmitAndDisplay(
	data: string,
	columns: number,
	rows: number,
	multiplexer: Multiplexer = null,
): string {
	return chunked(`a=T,f=100,q=2,C=1,c=${columns},r=${rows}`, data, multiplexer);
}

/** A source rectangle in image pixels. */
export interface KittySourceRect {
	readonly x: number;
	readonly y: number;
	readonly w: number;
	readonly h: number;
}

/** A placement of a transmitted image. */
export interface KittyPlacement {
	readonly id: number;
	/** Placement id: placing again under the same id moves the placement instead of adding one. */
	readonly placement?: number;
	readonly columns: number;
	readonly rows: number;
	/** The part of the image shown; the whole image when absent. */
	readonly source?: KittySourceRect;
	/** Layer of a direct placement; omitted for virtual placements. */
	readonly zIndex?: number;
}

/** Place a transmitted image at the cursor, scaled into `columns`×`rows` cells; the cursor does not move. */
export function kittyPlace(place: KittyPlacement, multiplexer: Multiplexer = null): string {
	let control = `a=p,q=2,C=1,i=${place.id}`;
	if (place.placement !== undefined) control += `,p=${place.placement}`;
	const src = place.source;
	if (src) control += `,x=${src.x},y=${src.y},w=${src.w},h=${src.h}`;
	control += `,c=${place.columns},r=${place.rows}`;
	control += `,z=${place.zIndex ?? KITTY_BACKGROUND_LAYER}`;
	return wrapPassthrough(apc(control), multiplexer);
}

/** Create the virtual placement Unicode placeholder cells of `place.placement` refer to. */
export function kittyVirtualPlace(place: KittyPlacement, multiplexer: Multiplexer = null): string {
	let control = `a=p,U=1,q=2,i=${place.id}`;
	if (place.placement !== undefined) control += `,p=${place.placement}`;
	control += `,c=${place.columns},r=${place.rows}`;
	return wrapPassthrough(apc(control), multiplexer);
}

/** Free image `id`: its data and every placement (scrollback included). */
export function kittyDelete(id: number, multiplexer: Multiplexer = null): string {
	return wrapPassthrough(apc(`a=d,d=I,i=${id},q=2`), multiplexer);
}

/** Remove one placement of image `id`, keeping its data. */
export function kittyDeletePlacement(id: number, placement: number, multiplexer: Multiplexer = null): string {
	return wrapPassthrough(apc(`a=d,d=i,i=${id},p=${placement},q=2`), multiplexer);
}

/**
 * Rows of direct placements: row `i` places the `i`-th horizontal band of
 * the image (its share of `heightPx`) into `columns`×1 cells, under
 * placement id `firstPlacement + i`. The rows carry no text and measure 0
 * cells; the cursor never moves.
 */
export function kittyPlacementRows(
	image: { readonly id: number; readonly widthPx: number; readonly heightPx: number },
	columns: number,
	rows: number,
	firstPlacement: number,
	multiplexer: Multiplexer = null,
	zIndex?: number,
): string[] {
	const out: string[] = [];
	const w = Math.max(1, Math.round(image.widthPx));
	const h = Math.max(1, Math.round(image.heightPx));
	for (let row = 0; row < rows; row++) {
		const top = Math.floor((h * row) / rows);
		const bottom = Math.floor((h * (row + 1)) / rows);
		// More rows than pixel rows: repeat the nearest pixel row rather than placing an empty band.
		const y = bottom > top ? top : Math.min(top, h - 1);
		const band = Math.max(1, bottom - top);
		out.push(
			kittyPlace(
				{
					id: image.id,
					placement: firstPlacement + row,
					columns,
					rows: 1,
					source: { x: 0, y, w, h: band },
					zIndex,
				},
				multiplexer,
			),
		);
	}
	return out;
}

/** Whether a `columns`×`rows` grid can be numbered with placeholder diacritics. */
export function kittyPlaceholdersFit(columns: number, rows: number): boolean {
	return columns >= 1 && rows >= 1 && columns <= KITTY_PLACEHOLDER_MAX_CELLS && rows <= KITTY_PLACEHOLDER_MAX_CELLS;
}

function rgb(value: number): [number, number, number] {
	return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
}

/**
 * The placeholder grid of a virtual placement: one row per image row, each
 * exactly `columns` cells wide. Image id in the foreground color, placement
 * id in the underline color, both reset at the end of the row; every cell
 * carries its row and column diacritics so any slice of a row still
 * resolves. Ids must be at most {@link KITTY_MAX_ID}; the grid must fit
 * ({@link kittyPlaceholdersFit}).
 */
export function kittyPlaceholderRows(place: KittyPlacement): string[] {
	const [ir, ig, ib] = rgb(place.id);
	let style = `\x1b[38;2;${ir};${ig};${ib}m`;
	if (place.placement !== undefined) {
		const [pr, pg, pb] = rgb(place.placement);
		style += `\x1b[58:2::${pr}:${pg}:${pb}m`;
	}
	const out: string[] = [];
	for (let row = 0; row < place.rows; row++) {
		const rowMark = String.fromCodePoint(PLACEHOLDER_DIACRITICS[row]!);
		let cells = "";
		for (let col = 0; col < place.columns; col++) {
			cells += KITTY_PLACEHOLDER + rowMark + String.fromCodePoint(PLACEHOLDER_DIACRITICS[col]!);
		}
		out.push(`${style}${cells}\x1b[39;59m`);
	}
	return out;
}

/** Terminals whose kitty implementation renders U+10EEEE virtual placements. */
const PLACEHOLDER_TERMINALS: Record<string, true> = {
	kitty: true,
	ghostty: true,
	rio: true,
	otty: true,
	tern: true,
	monstar: true,
	rex: true,
};

const FLAG_WORDS: Record<string, boolean> = {
	"1": true,
	true: true,
	yes: true,
	on: true,
	"0": false,
	false: false,
	no: false,
	off: false,
};

function flag(value: string | undefined): boolean | undefined {
	const word = value?.trim().toLowerCase();
	return word !== undefined && Object.hasOwn(FLAG_WORDS, word) ? FLAG_WORDS[word] : undefined;
}

/**
 * Whether kitty Unicode placeholders should be used, for a detected
 * terminal (`kitty`, `ghostty`, `wezterm`, …, or `base` when unknown) and
 * the process environment.
 *
 * `PI_NO_KITTY_PLACEHOLDERS` turns them off; `PI_KITTY_PLACEHOLDERS` forces
 * them on or off. Only a direct Herdr pane that advertises Kitty forwarding
 * may use it automatically; the outer emulator's identity is not trusted.
 * Kitty graphics forced through a multiplexer
 * (`PI_FORCE_IMAGE_PROTOCOL=kitty`) use placeholders, since direct
 * placements cannot follow pane reflow; otherwise the terminal must be one
 * known to render them (others draw the placeholder as a literal glyph).
 */
export function kittyPlaceholdersSupported(
	terminal: string,
	env: Readonly<Record<string, string | undefined>>,
	confirmedHerdrGraphics = false,
): boolean {
	if (flag(env.PI_NO_KITTY_PLACEHOLDERS) === true) return false;
	const forced = flag(env.PI_KITTY_PLACEHOLDERS);
	if (forced !== undefined) return forced;
	const forcedKitty = env.PI_FORCE_IMAGE_PROTOCOL?.trim().toLowerCase() === "kitty";
	if (forcedKitty && insideMultiplexer(env)) return true;
	if (hasMultiplexerSession("herdr", env)) {
		return (
			canUseHerdrKittyGraphics(env) || (confirmedHerdrGraphics && isDirectHerdrPane(env) && !env.PASEO_TERMINAL_ID)
		);
	}
	return PLACEHOLDER_TERMINALS[terminal.toLowerCase()] === true;
}

/** Free every image and placement the terminal holds (virtual placements excepted). */
export function kittyDeleteAll(multiplexer: Multiplexer = null): string {
	return wrapPassthrough(apc("a=d,d=A,q=2"), multiplexer);
}
