/**
 * Inline images for the terminal renderer.
 *
 * One {@link TerminalImages} per terminal. Painters call {@link TerminalImages.rows}
 * to get the rows of an image at a size: rows carrying placements
 * (kitty), placeholder cells (kitty `U=1`), an anchored SIXEL/iTerm2
 * sequence, reserved rows while a SIXEL encode runs, or text fallback rows.
 * The writer emits {@link TerminalImages.takeSequences} (transmits, virtual
 * placements, deletes) before the frame's rows.
 *
 * Frame protocol, per frame:
 * 1. paint (painters call `rows`; each call references the image until the
 *    painting computation reruns or is disposed);
 * 2. `settle()`; when it returns true the budget demoted or restored images:
 *    paint again (only the affected blocks recompute) and settle again;
 * 3. write `takeSequences()`, then the rows.
 *
 * Kitty specifics: kitty draws PNG only, so other formats are converted
 * off the JavaScript thread first (their rows stay reserved meanwhile).
 * kitty and Ghostty keep one image store per screen and start the
 * alternate screen's empty on every switch, so transmits are tracked per
 * screen; an erase of the main screen frees every image without a
 * placement, so a display reset transmits everything again after it.
 *
 * Budget: each screen draws at most `budget` images, the most recently
 * added ones. Older references keep their rows as text fallback. Inactive
 * screen placements are untouched; retired Kitty data on the active screen
 * is freed oldest first when space is needed.
 * iTerm2 images stay in the text grid and are not budgeted.
 */
import { encodeSixel, encodeSixelAsync } from "@oh-my-pi/pi-natives";
import { logger } from "@oh-my-pi/pi-utils";
import type { Screen, TerminalCapabilities } from "../contract";
import { type Accessor, batch, getOwner, nextRetainedOrder, onCleanup, type Signal, signal } from "../../reactive";
import { truncate, visibleWidth } from "../../text/width";
import { anchoredRows, PENDING_SIXEL_ROW, RESERVED_ROW, reservedRows } from "./anchor";
import { DEFAULT_CELL, fitImage, type ImageBounds, type ImageBox, layoutCell } from "./fit";
import { itermImage } from "./iterm";
import {
	KITTY_MAX_ID,
	KITTY_UNDERLAY_LAYER,
	kittyDelete,
	kittyDeleteAll,
	kittyPlacementRows,
	kittyPlaceholderRows,
	kittyPlaceholdersFit,
	kittyTransmit,
	kittyVirtualPlace,
} from "./kitty";
import { ensureSixelRasterWidth, type SixelEncoder, sixelBackground } from "./sixel";

/** Images drawn at once unless configured otherwise. */
export const DEFAULT_IMAGE_BUDGET = 8;

/** An image file to draw. */
export interface ImageSource {
	/** Identity of the picture: equal keys share one terminal image (kitty transmits it once). */
	readonly key: string;
	/** The file, base64. */
	readonly data: string;
	/** `image/png`, `image/jpeg`, `image/gif`, `image/webp`. Kitty draws PNG only. */
	readonly mime: string;
	/** Intrinsic size. */
	readonly widthPx: number;
	readonly heightPx: number;
}

/** How to draw an image: cell caps plus the text shown when it cannot be drawn. */
export interface ImageRequest extends ImageBounds {
	/** Fallback label (already styled), cut to `maxColumns`. */
	readonly fallback: string;
	/** Creation order of the retained occurrence, when known. */
	readonly order?: number;
	/** This occurrence belongs to a transient layer in front of the screen's base content. */
	readonly overlay?: boolean;
	/** Optional clickable text image, drawn under Kitty pixels or in their place. */
	readonly underlay?: (columns: number, rows: number) => readonly string[];

	/**
	 * Draw only as cells of text (kitty Unicode placeholders), which other text may share a row
	 * with (a thumbnail inside a border). A terminal that draws images any other way gets the
	 * one-row fallback, and the image is neither held nor transmitted.
	 */
	readonly cells?: boolean;
}

/** What the rows show. */
export type ImageRowsState = "image" | "pending" | "fallback";

/** The rows of an image. */
export interface ImageRows {
	readonly rows: readonly string[];
	/** Cells the content spans horizontally (rows themselves may measure 0: placements are zero-width). */
	readonly columns: number;
	readonly state: ImageRowsState;
}

/** Configuration of a {@link TerminalImages}. */
export interface TerminalImagesOptions {
	/** The terminal's capabilities (protocol, cell size, background, multiplexer); read reactively. */
	readonly capabilities: Accessor<TerminalCapabilities>;
	/** Kitty Unicode placeholders usable (see `kittyPlaceholdersSupported`); read reactively. Default off. */
	readonly placeholders?: Accessor<boolean>;
	/** Images drawn at once; 0 or less: unlimited. Default {@link DEFAULT_IMAGE_BUDGET}. */
	readonly budget?: number;
	/** SIXEL encoder. Default: `@oh-my-pi/pi-natives` off-thread encoder. */
	readonly encodeSixel?: SixelEncoder;
	/** Converts image bytes to PNG (base64) for kitty. Default: `Bun.Image`. */
	readonly convertPng?: PngConverter;
	/**
	 * Kitty may draw now; while false, kitty images keep their rows reserved
	 * (Ghostty drops graphics commands sent right after it starts). Read reactively. Default: always.
	 */
	readonly kittyReady?: Accessor<boolean>;
	/**
	 * Rows of the screen, read reactively. SIXEL and iTerm2 images are fitted within them: they are
	 * drawn from their first row, which must still be on screen (see `anchor.ts`). Default: unbounded.
	 */
	readonly screenRows?: Accessor<number>;
}

/** Converts image bytes (any format the runtime decodes) to base64 PNG. */
export type PngConverter = (bytes: Uint8Array) => Promise<string>;

const bunPng: PngConverter = bytes => new Bun.Image(bytes).png().toBase64();

/** A SIXEL encode: undefined while running, null when it failed. */
type SixelResult = Signal<string | null | undefined>;

interface ScreenUse {
	order: number;
	refs: number;
	overlayRefs: number;
	readonly live: Signal<boolean>;
}

interface Entry {
	readonly key: string;
	readonly id: number;
	readonly uses: Partial<Record<Screen, ScreenUse>>;
	source: ImageSource;
	/** Kitty placement-id slots by cell box (`CxR`); a slot owns a range of placement ids. */
	readonly slots: Map<string, number>;
	/** Kitty: the PNG conversion of a non-PNG source (undefined while running, null when it failed). */
	png: Signal<string | null | undefined> | undefined;
	/** SIXEL encodes by `WxH@background`, oldest first. */
	readonly sixel: Map<string, SixelResult>;
}

/** Placement ids one slot spans (one per image row in direct mode). */
const SLOT_SPAN = 4096;
/** SIXEL encodes kept per image (sizes × backgrounds). */
const MAX_SIXEL_ENCODES = 4;
/** Ids handed out by one store before wrapping (keeps ids clear of the 24-bit limit). */
const ID_RANGE = 0x10_0000;

/** Inline images of one terminal: rows for painters, transmit/delete sequences for the writer, the budget. */
export class TerminalImages {
	readonly #capabilities: Accessor<TerminalCapabilities>;
	readonly #placeholders: Accessor<boolean>;
	readonly #encodeSixel: SixelEncoder;
	#budget: number;
	readonly #entries = new Map<string, Entry>();
	/** Kitty's known residents and their sent virtual slots, in transmission order per physical screen. */
	readonly #resident: Record<Screen, Map<Entry, Set<number>>> = { main: new Map(), alternate: new Map() };
	readonly #idBase: number;
	#idNext = 0;
	/** Reference counts changed since the last settle on this screen. */
	readonly #dirty: Record<Screen, boolean> = { main: false, alternate: false };
	/** Deletes decided by settle/reset, per screen, written with that screen's next sequences. */
	#queued: Record<Screen, string> = { main: "", alternate: "" };
	readonly #convertPng: PngConverter;
	readonly #kittyReady: Accessor<boolean>;
	readonly #screenRows: Accessor<number>;
	readonly #encoding = new Set<Promise<unknown>>();
	readonly #historyFlush = signal(false);
	/** `#encoding`'s size, reactive (see {@link pending}). */
	readonly #encodingCount = signal(0);

	constructor(options: TerminalImagesOptions) {
		this.#capabilities = options.capabilities;
		this.#placeholders = options.placeholders ?? (() => false);
		this.#encodeSixel = options.encodeSixel ?? encodeSixelAsync;
		this.#convertPng = options.convertPng ?? bunPng;
		this.#kittyReady = options.kittyReady ?? (() => true);
		this.#screenRows = options.screenRows ?? (() => Number.POSITIVE_INFINITY);
		this.#budget = options.budget ?? DEFAULT_IMAGE_BUDGET;
		// A random base keeps two programs sharing one terminal (tmux panes) off each other's ids.
		this.#idBase = 1 + Math.floor(Math.random() * (KITTY_MAX_ID - ID_RANGE));
	}

	/** Images drawn at once (0 or less: unlimited). */
	get budget(): number {
		return this.#budget;
	}

	readyForHistory(): boolean {
		return this.#capabilities().images !== "kitty" || this.#kittyReady();
	}

	setHistoryFlush(flushing: boolean): void {
		this.#historyFlush.set(flushing);
	}

	/** Change the budget; takes effect at the next settle. */
	setBudget(budget: number): void {
		if (budget === this.#budget) return;
		this.#budget = budget;
		this.#dirty.main = this.#dirty.alternate = true;
	}

	/**
	 * The rows `source` takes under `request`, for the current terminal.
	 * Must run inside a reactive owner (a painter): the image stays
	 * referenced until that computation reruns or is disposed, and the rows
	 * depend on the capabilities, the budget and pending SIXEL encodes.
	 */
	rows(source: ImageSource, request: ImageRequest, screen: Screen = "main"): ImageRows {
		if (!getOwner()) throw new Error("pi-tui: TerminalImages.rows must run inside a painter (a reactive owner)");
		const caps = this.#capabilities();
		const label =
			request.maxColumns === undefined ? request.fallback : truncate(request.fallback, request.maxColumns);
		const protocol = caps.images;
		const underlay = request.underlay;
		const labelFallback = (): ImageRows => ({ rows: [label], columns: visibleWidth(label), state: "fallback" });
		if (protocol === null && (!underlay || request.cells)) return labelFallback();
		const raster = caps.cell ?? DEFAULT_CELL;
		const cell = layoutCell(raster, caps.cellAspect);
		let box = fitImage(source.widthPx, source.heightPx, request, cell, raster);
		if (protocol === "sixel" || protocol === "iterm") {
			// The final row draws from the first; that anchor must fit on this screen.
			const screenRows = this.#screenRows();
			if (box.rows > screenRows) {
				box = fitImage(source.widthPx, source.heightPx, { ...request, maxRows: screenRows }, cell, raster);
			}
		}
		const placeholders =
			!underlay && protocol === "kitty" && this.#placeholders() && kittyPlaceholdersFit(box.columns, box.rows);
		if (request.cells && !placeholders) return labelFallback();
		const textImage = (): ImageRows | undefined =>
			underlay && { rows: underlay(box.columns, box.rows), columns: box.columns, state: "fallback" };
		if (protocol === null) return textImage()!;
		const entry = this.#acquire(source, screen, request);
		const fallback = (): ImageRows =>
			textImage() ?? {
				rows: [label, ...Array.from({ length: box.rows - 1 }, () => RESERVED_ROW)],
				columns: visibleWidth(label),
				state: "fallback",
			};
		if (!entry.uses[screen]!.live()) return fallback();
		switch (protocol) {
			case "kitty": {
				const data = this.#kittyData(entry);
				if (data === null) return fallback();
				if (data === undefined || !this.#kittyReady()) {
					return {
						rows: underlay?.(box.columns, box.rows) ?? reservedRows(box.rows),
						columns: box.columns,
						state: "pending",
					};
				}
				if (placeholders) {
					const slot = this.#slot(entry, box);
					const rows = kittyPlaceholderRows({
						id: entry.id,
						placement: slot + 1,
						columns: box.columns,
						rows: box.rows,
					});
					return { rows, columns: box.columns, state: "image" };
				}
				const rows = kittyPlacementRows(
					{ id: entry.id, widthPx: source.widthPx, heightPx: source.heightPx },
					box.columns,
					Math.min(box.rows, SLOT_SPAN - 1),
					underlay ? 1 : this.#slot(entry, box) * SLOT_SPAN + 1,
					caps.multiplexer,
					underlay ? KITTY_UNDERLAY_LAYER : undefined,
				);
				if (underlay) {
					const text = underlay(box.columns, rows.length);
					for (let i = 0; i < rows.length; i++) rows[i] += text[i] ?? "";
				}
				return { rows, columns: box.columns, state: "image" };
			}
			case "iterm":
				return {
					rows: anchoredRows(itermImage(source.data, box.columns, box.rows, caps.multiplexer), box.rows),
					columns: box.columns,
					state: "image",
				};
			case "sixel": {
				const sequence = this.#sixel(entry, box, sixelBackground(caps))();
				if (sequence === undefined)
					return { rows: reservedRows(box.rows, PENDING_SIXEL_ROW), columns: box.columns, state: "pending" };
				if (sequence === null) return fallback();
				return { rows: anchoredRows(sequence, box.rows), columns: box.columns, state: "image" };
			}
		}
	}

	/**
	 * Apply the budget to the images referenced now: the newest `budget`
	 * are drawn, older ones fall back. Demoted kitty images are freed.
	 * Returns true when an image changed state: paint again before writing.
	 */
	settle(screen: Screen = "main"): boolean {
		if (!this.#dirty[screen]) return false;
		this.#dirty[screen] = false;
		const referenced = this.#ordered(screen).filter(entry => entry.uses[screen]!.refs > 0);
		// iTerm2 images are part of the text grid and leave with the scrollback: nothing to free, so never demote them.
		const budget = this.#capabilities().images === "iterm" ? 0 : this.#budget;
		let changed = false;
		const multiplexer = this.#capabilities().multiplexer;
		batch(() => {
			for (let index = 0; index < referenced.length; index++) {
				const entry = referenced[index]!;
				const use = entry.uses[screen]!;
				const live = budget <= 0 || referenced.length - index <= budget;
				if (use.live.peek() !== live) {
					use.live.set(live);
					changed = true;
				}
				if (!live) this.#free(entry, screen, multiplexer);
			}
		});
		return changed;
	}

	/**
	 * Escape sequences to write before the frame's rows: deletes of freed
	 * images, then (kitty) the data of drawn images the terminal does not
	 * hold yet and the virtual placements their placeholders need. Each
	 * transmit happens once per image until it is freed.
	 */
	takeSequences(screen: Screen = "main", drawnOn: Screen = screen): string {
		let additions = "";
		const caps = this.#capabilities();
		if (caps.images === "kitty" && this.#kittyReady()) {
			const multiplexer = caps.multiplexer;
			const placeholders = this.#placeholders();
			const resident = this.#resident[screen];
			const ordered = this.#ordered(drawnOn);
			for (const entry of ordered) {
				const use = entry.uses[drawnOn]!;
				if (use.refs === 0 || !use.live.peek()) continue;
				const data = this.#kittyData(entry, false);
				if (!data) continue;
				let virtual = resident.get(entry);
				if (!virtual) {
					additions += kittyTransmit(data, entry.id, multiplexer);
					virtual = new Set();
					resident.set(entry, virtual);
				}
				if (!placeholders) continue;
				for (const [box, slot] of entry.slots) {
					if (virtual.has(slot)) continue;
					const [columns, rows] = box.split("x").map(Number) as [number, number];
					if (!kittyPlaceholdersFit(columns, rows)) continue;
					additions += kittyVirtualPlace({ id: entry.id, placement: slot + 1, columns, rows }, multiplexer);
					virtual.add(slot);
				}
			}
			this.#trimResidents(screen, drawnOn, multiplexer);
		}
		const out = this.#queued[screen] + additions;
		this.#queued[screen] = "";
		for (const [key, entry] of this.#entries) {
			const { main, alternate } = entry.uses;
			if (!main?.refs && !alternate?.refs && !this.#resident.main.has(entry) && !this.#resident.alternate.has(entry))
				this.#entries.delete(key);
		}
		return out;
	}

	/** The alternate screen was entered: kitty and Ghostty start it with an empty store. */
	enteredAlternate(): void {
		this.#dropAlternateResidency();
	}

	/** No placements survive the alternate screen's exit. */
	leftAlternate(): void {
		this.#dropAlternateResidency();
	}

	#dropAlternateResidency(): void {
		this.#queued.alternate = "";
		this.#resident.alternate.clear();
	}

	/**
	 * The main screen and its history are being erased (the erase precedes
	 * the next main-screen sequences). The erase frees images left without a
	 * placement, so every image is deleted outright (placements included:
	 * terminals that keep a placement anchored in erased scrollback move it
	 * on screen; virtual placements survive a delete-all, so they go by id)
	 * and transmitted again when drawn.
	 */
	cleared(): void {
		if (this.#capabilities().images !== "kitty") return;
		const multiplexer = this.#capabilities().multiplexer;
		let out = kittyDeleteAll(multiplexer);
		for (const entry of this.#resident.main.keys()) out += kittyDelete(entry.id, multiplexer);
		this.#resident.main.clear();
		this.#queued.main += out;
	}

	/**
	 * The terminal display was reset (history and screen cleared): free every
	 * kitty image now; the next sequences transmit the drawn ones again.
	 */
	reset(): void {
		const multiplexer = this.#capabilities().multiplexer;
		for (const entry of this.#resident.main.keys()) this.#free(entry, "main", multiplexer);
		for (const entry of this.#resident.alternate.keys()) this.#free(entry, "alternate", multiplexer);
	}

	/**
	 * Delete sequences for every image the terminal holds (session cleanup),
	 * plus anything still queued. Scrollback copies disappear with them; skip
	 * this on exit to keep them.
	 */
	purge(screen: Screen = "main"): string {
		this.reset();
		const out = this.#queued[screen];
		this.#queued = { main: "", alternate: "" };
		return out;
	}

	/** Resolves once every SIXEL encode started so far has finished. */
	async whenEncoded(): Promise<void> {
		while (this.#encoding.size > 0) await Promise.allSettled(this.#encoding);
	}

	/**
	 * Whether a kitty PNG conversion or SIXEL encode is running, so rows painted now may show an
	 * image pending (reactive). The terminal backend keeps settled blocks out of history meanwhile:
	 * rows written there are never painted again.
	 */
	pending(): boolean {
		return this.#encodingCount() > 0;
	}

	/** Count `work` as running until it settles (see {@link pending}, {@link whenEncoded}). */
	#track(work: Promise<unknown>): void {
		this.#encoding.add(work);
		this.#encodingCount.set(this.#encoding.size);
		void work.finally(() => {
			this.#encoding.delete(work);
			this.#encodingCount.set(this.#encoding.size);
		});
	}

	#acquire(source: ImageSource, screen: Screen, { order, overlay }: ImageRequest): Entry {
		let entry = this.#entries.get(source.key);
		if (!entry) {
			entry = {
				key: source.key,
				id: this.#allocateId(),
				uses: {},
				source,
				slots: new Map(),
				png: undefined,
				sixel: new Map(),
			};
			this.#entries.set(source.key, entry);
		} else if (entry.source.data !== source.data) {
			// Same key, new pixels: drop what the terminal and the encoder hold for the old ones.
			const multiplexer = this.#capabilities().multiplexer;
			this.#free(entry, "main", multiplexer);
			this.#free(entry, "alternate", multiplexer);
			entry.sixel.clear();
			entry.png = undefined;
		}
		entry.source = source;
		const use = (entry.uses[screen] ??= {
			order: order ?? nextRetainedOrder(),
			refs: 0,
			overlayRefs: 0,
			live: signal(true),
		});
		// Shared pixels retain the age of their first occurrence even if it is painted after a newer twin.
		if (order !== undefined && order < use.order) use.order = order;
		use.refs++;
		if (overlay) use.overlayRefs++;
		this.#dirty[screen] = true;
		onCleanup(() => {
			use.refs--;
			if (overlay) use.overlayRefs--;
			this.#dirty[screen] = true;
		});
		return entry;
	}

	#allocateId(): number {
		const used = new Set<number>();
		for (const entry of this.#entries.values()) used.add(entry.id);
		for (;;) {
			const id = this.#idBase + (this.#idNext++ % ID_RANGE);
			if (!used.has(id)) return id;
		}
	}

	#slot(entry: Entry, box: ImageBox): number {
		const key = `${box.columns}x${box.rows}`;
		let slot = entry.slots.get(key);
		if (slot === undefined) {
			slot = entry.slots.size;
			entry.slots.set(key, slot);
		}
		return slot;
	}

	#sixel(entry: Entry, box: ImageBox, background: number): SixelResult {
		const key = `${box.widthPx}x${box.heightPx}@${background}`;
		const known = entry.sixel.get(key);
		if (known && known.peek() !== undefined) return known;
		const flush = this.#historyFlush();
		if (known && !flush) return known;
		const result = known ?? signal<string | null | undefined>(undefined);
		if (!known) entry.sixel.set(key, result);
		if (!known && entry.sixel.size > MAX_SIXEL_ENCODES) {
			const oldest = entry.sixel.keys().next().value;
			if (oldest !== undefined) entry.sixel.delete(oldest);
		}
		const bytes = Buffer.from(entry.source.data, "base64");
		const finish = (sequence: string): void => {
			if (result.peek() === undefined) result.set(ensureSixelRasterWidth(sequence));
		};
		const fail = (error: unknown): void => {
			if (result.peek() !== undefined) return;
			logger.warn("pi-tui: SIXEL encode failed", { key: entry.key, error: String(error) });
			result.set(null);
		};
		if (flush) {
			// A normal frame waits for the worker. On shutdown there is no future viewport to repaint.
			try {
				finish(encodeSixel(bytes, box.widthPx, box.heightPx, background));
			} catch (error) {
				fail(error);
			}
			return result;
		}
		const encoding = this.#encodeSixel(bytes, box.widthPx, box.heightPx, background).then(finish, fail);
		this.#track(encoding);
		return result;
	}

	#free(entry: Entry, screen: Screen, multiplexer: TerminalCapabilities["multiplexer"]): void {
		if (!this.#resident[screen].delete(entry)) return;
		this.#queued[screen] += kittyDelete(entry.id, multiplexer);
	}

	/**
	 * The PNG data kitty gets for `entry`: the source itself, or its
	 * conversion (undefined while it runs, null when it failed). `track`
	 * makes a painter rerun once the conversion lands.
	 */
	#kittyData(entry: Entry, track = true): string | null | undefined {
		if (entry.source.mime === "image/png") return entry.source.data;
		if (!entry.png) {
			const result = signal<string | null | undefined>(undefined);
			entry.png = result;
			const source = entry.source;
			const converting = this.#convertPng(Buffer.from(source.data, "base64")).then(
				png => result.set(png),
				(error: unknown) => {
					logger.warn("pi-tui: PNG conversion failed", {
						key: entry.key,
						mime: source.mime,
						error: String(error),
					});
					result.set(null);
				},
			);
			this.#track(converting);
		}
		return track ? entry.png() : entry.png.peek();
	}

	#ordered(screen: Screen): Entry[] {
		return [...this.#entries.values()]
			.filter(entry => entry.uses[screen] !== undefined)
			.sort((a, b) => {
				const left = a.uses[screen]!;
				const right = b.uses[screen]!;
				return Number(left.overlayRefs > 0) - Number(right.overlayRefs > 0) || left.order - right.order;
			});
	}

	/** Free the oldest Kitty images not drawn on this screen until the budget fits. */
	#trimResidents(screen: Screen, drawnOn: Screen, multiplexer: TerminalCapabilities["multiplexer"]): void {
		if (this.#budget <= 0) return;
		const resident = this.#resident[screen];
		for (const entry of resident.keys()) {
			if (resident.size <= this.#budget) break;
			const use = entry.uses[drawnOn];
			if (use && use.refs > 0 && use.live.peek()) continue;
			this.#free(entry, screen, multiplexer);
		}
	}
}
