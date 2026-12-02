/**
 * The composer's completion popup in the terminal (`overlay` with role
 * `omp.autocomplete` → `col omp.select` → `list` of `item`s), drawn under
 * the field as a select list:
 *
 * - the selected row in the accent, the others indented; when any item has a
 *   type glyph, every label starts after the widest glyph and a space;
 * - wider than 40 cells, a description column (muted) after a primary
 *   column sized to the widest label (`term.columns` bounds it), wrapped to
 *   `term.descriptionRows` rows when set, else cut to one;
 * - at most `max.lines` rows, a window centred on the selection, with a
 *   scrollbar in the last column while items are hidden (accent thumb, muted
 *   track).
 */
import type { TspText } from "@oh-my-pi/pi-wire";
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, EMPTY_BLOCK, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { boxRows } from "@oh-my-pi/pi-tui/term/painters/card";
import { truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import { composerSurface } from "./frame";

/** Terminal-only layout facts of the popup (its `term` prop). */
export type PopupTerm = {
	/** Bounds of the primary column's width. */
	readonly columns?: readonly [min: number, max: number];
	/** Wrap descriptions to this many rows (one cut row otherwise). */
	readonly descriptionRows?: number;
	readonly floating?: boolean;
	readonly fill?: boolean;
	readonly reference?: {
		readonly token: string;
		readonly style: "compact" | "stacked";
		readonly title?: () => string | undefined;
	};
};

/** Kept apart from the native label, which may already include the fallback glyph. */
export type PopupItemTerm = { readonly glyph?: string; readonly label: string; readonly detail: string };

const PRIMARY_GAP = 2;
const MIN_DESCRIPTION = 10;
const DEFAULT_COLUMN = 32;

function plain(text: TspText | undefined): string {
	if (text === undefined) return "";
	return typeof text === "string" ? text : text.map(span => span.t).join("");
}

interface Entry {
	readonly key: string;
	readonly glyph: string;
	readonly glyphWidth: number;
	readonly label: string;
	readonly detail: string;
}

/** The rows of one item at `width`. */
function itemRows(
	cx: PaintContext,
	entry: Entry,
	selected: boolean,
	width: number,
	column: number,
	iconColumn: number,
	term: PopupTerm,
): string[] {
	const theme = cx.theme;
	let prefix = selected ? "❯ " : "  ";
	let prefixWidth = 2;
	if (iconColumn > 0) {
		const cell =
			entry.glyphWidth <= iconColumn
				? entry.glyph + " ".repeat(iconColumn - entry.glyphWidth + 1)
				: `${truncate(entry.glyph, iconColumn, "", true)} `;
		prefix += selected ? cell : theme.fg("muted", cell);
		prefixWidth += iconColumn + 1;
	}
	if (entry.detail && width > 40) {
		const effective = Math.max(1, Math.min(column, width - prefixWidth - 4));
		const label = truncate(entry.label, Math.max(1, effective - PRIMARY_GAP), "");
		const labelWidth = visibleWidth(label);
		const spacing = " ".repeat(Math.max(1, effective - labelWidth));
		const start = prefixWidth + labelWidth + spacing.length;
		const room = width - start - 2;
		if (room > MIN_DESCRIPTION) {
			let lines: string[];
			if (term.descriptionRows !== undefined) {
				lines = wrap(entry.detail, room);
				if (lines.length > term.descriptionRows) {
					lines = lines.slice(0, term.descriptionRows);
					const last = lines.length - 1;
					lines[last] = truncate(`${lines[last]} …`, room);
				}
			} else lines = [truncate(entry.detail, room, "")];
			const indent = " ".repeat(start);
			if (selected) {
				return [
					theme.fg("accent", `${prefix}${label}${spacing}${lines[0] ?? ""}`),
					...lines.slice(1).map(line => theme.fg("accent", `${indent}${line}`)),
				];
			}
			return [
				`${prefix}${label}${theme.fg("muted", `${spacing}${lines[0] ?? ""}`)}`,
				...lines.slice(1).map(line => theme.fg("muted", `${indent}${line}`)),
			];
		}
	}
	const label = truncate(entry.label, Math.max(0, width - prefixWidth - 2), "");
	return [selected ? theme.fg("accent", `${prefix}${label}`) : `${prefix}${label}`];
}

function paintPopup(node: UiNode, cx: PaintContext): Block {
	const term = ((node.props() as { term?: PopupTerm }).term ?? {}) as PopupTerm;
	const list = node
		.children()
		.flatMap(child => (child.kind === "list" ? [child] : child.children()))
		.find(child => child.kind === "list");
	if (!list) return EMPTY_BLOCK;
	const listProps = list.props() as { selected?: string; max?: { lines?: number } };
	const entries: Entry[] = list.children().map(item => {
		const p = item.props() as { label?: TspText; detail?: TspText; term?: PopupItemTerm };
		const glyph = p.term?.glyph ?? "";
		return {
			key: item.key() ?? "",
			label: p.term?.label ?? plain(p.label),
			detail: p.term?.detail ?? plain(p.detail),
			glyph,
			glyphWidth: glyph ? visibleWidth(glyph) : 0,
		};
	});
	if (entries.length === 0) return EMPTY_BLOCK;
	const selected = Math.max(
		0,
		entries.findIndex(entry => entry.key === listProps.selected),
	);
	if (cx.height === 0) return EMPTY_BLOCK;
	const framed = term.floating && cx.width >= 4 && (cx.height === undefined || cx.height >= 3);
	const budget = (cx.height ?? Infinity) - (framed ? 2 : 0);
	const padding = term.reference ? 0 : 1;
	const inner = framed ? cx.width - 2 - padding * 2 : cx.width;
	const finish = (rows: string[]): Block => {
		const boxed = framed
			? boxRows(cx.theme, rows, cx.width, term.reference ? { centered: "GITHUB" } : "", "accent", padding)
			: rows;
		return {
			rows:
				term.fill && term.floating
					? boxed.map(row =>
							composerSurface(cx.theme, row + " ".repeat(Math.max(0, cx.width - visibleWidth(row)))),
						)
					: boxed,
		};
	};
	if (term.reference) {
		const choices = entries.map((entry, i) => {
			const label = `${i === selected ? "❯" : " "} ${entry.label}`;
			return i === selected ? cx.theme.fg("accent", label) : label;
		});
		const compact = `  ${choices.join(" | ")}`;
		const oneLine = term.reference.style === "compact" && visibleWidth(compact) <= inner;
		const rows = oneLine ? [compact] : choices.map(choice => truncate(choice, inner));
		const title = term.reference.title?.();
		if (title && inner > 5) {
			const [first = "", ...rest] = wrap(`>${title}`, inner - 3);
			rows.push(cx.theme.fg("muted", `  ${first}`));
			if (rest.length)
				rows.push(...wrap(rest.join(" "), inner - 5).map(line => cx.theme.fg("muted", `    ${line}`)));
		}
		return finish(!oneLine && budget === 1 ? [rows[selected]!] : rows.slice(0, budget));
	}
	const visible = Math.max(1, Math.min(budget, listProps.max?.lines ?? 10));
	const overflow = entries.length > visible;
	const rowWidth = Math.max(0, inner - (overflow ? 1 : 0));
	const [min, max] = term.columns ?? [DEFAULT_COLUMN, DEFAULT_COLUMN];
	let widest = 0;
	let widestGlyph = 0;
	for (const entry of entries) {
		widest = Math.max(widest, visibleWidth(entry.label) + PRIMARY_GAP);
		widestGlyph = Math.max(widestGlyph, entry.glyphWidth);
	}
	// Even on a narrow screen leave space for the cursor, gap, a label cell and the end margin.
	const iconColumn = Math.min(widestGlyph, Math.max(0, rowWidth - 6));
	const column = Math.max(min, Math.min(max, widest));

	const start = overflow ? Math.max(0, Math.min(selected - Math.floor(visible / 2), entries.length - visible)) : 0;
	const end = Math.min(entries.length, start + visible);
	const rows: string[] = [];
	for (let i = start; i < end && rows.length < visible; i++) {
		const limit = visible - Math.max(0, selected - i);
		for (const row of itemRows(cx, entries[i]!, i === selected, rowWidth, column, iconColumn, term)) {
			if (rows.length >= limit) break;
			rows.push(row);
		}
	}
	if (!overflow) return finish(rows);

	const thumb = Math.max(1, Math.floor((visible * visible) / entries.length));
	const span = entries.length - visible;
	const at = span > 0 ? Math.round((start / span) * (rows.length - thumb)) : 0;
	return finish(
		rows.map((row, i) => {
			const pad = " ".repeat(Math.max(0, rowWidth - visibleWidth(row)));
			const bar = i >= at && i < at + thumb ? cx.theme.fg("accent", "█") : cx.theme.fg("muted", "│");
			return `${row}${pad}${bar}`;
		}),
	);
}

defineRolePainter("overlay", "omp.autocomplete", paintPopup);
