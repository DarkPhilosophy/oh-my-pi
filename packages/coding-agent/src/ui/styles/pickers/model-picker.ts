/**
 * The model switcher's terminal look (`term.look = "omp.model-picker"`): a
 * framed sheet titled "Switch Model" (red frame and "Switch Task Model" in
 * task mode) over a status row (what a pick does, or the catalog error, then
 * the highlighted model's thinking level in its color), the model list
 * (`styles/pickers/model-browser`), and the mode's key hints.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import type { Hit, PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { definePickerLook, type PickerTerm, sheetHit } from "@oh-my-pi/pi-tui/term/painters/picker";
import { padTo, truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import type { ModelBrowserState } from "../../overlays/pickers/model-browser-state";
import { composerSurface } from "../composer/frame";
import { MODEL_LIST_TOP, modelBrowserDetails, modelBrowserListRows, modelBrowserRows } from "./model-browser";

/** The switcher's term facts. */
export type ModelPickerLookTerm = PickerTerm & {
	readonly look: "omp.model-picker";
	readonly browser: ModelBrowserState;
	readonly heading: string;
	readonly fill?: boolean;
	readonly inline?: boolean;
	/** Frame and title color (task mode: `error`); absent: the border and accent colors. */
	readonly tone?: string;
	/** The status row: its text and color. */
	readonly status: { readonly text: string; readonly tone: string };
	/** The thinking level after the status: its label and color, or frozen. */
	readonly thinking?: { readonly label: string; readonly color: string } | "frozen";
	readonly footer: string;
};

/** `╭─ title ───╮` in `tone` (default: border frame, bold accent title). */
export function frameTop(theme: Theme, width: number, title: string, tone?: string): string {
	const box = theme.symbols.box;
	const inner = Math.max(0, width - 2);
	const shown = truncate(` ${title} `, Math.max(0, inner - 2), theme.symbols.ellipsis);
	const fill = Math.max(0, inner - 1 - visibleWidth(shown));
	return `${theme.style(tone ?? "border", `${box.topLeft}${box.horizontal}`)}${theme.style(`strong ${tone ?? "accent"}`, shown)}${theme.style(tone ?? "border", `${box.horizontal.repeat(fill)}${box.topRight}`)}`;
}

/** `│ content │`: content cut with an ellipsis and padded to `width - 4`. */
export function frameRow(theme: Theme, width: number, content: string, tone?: string): string {
	const v = theme.style(tone ?? "border", theme.symbols.box.vertical);
	const inner = width - 4;
	return `${v} ${inner > 0 ? padTo(truncate(content, inner, theme.symbols.ellipsis), inner) : ""} ${v}`;
}

/** `╰───╯` in `tone`. */
export function frameBottom(theme: Theme, width: number, tone?: string): string {
	const box = theme.symbols.box;
	return theme.style(
		tone ?? "border",
		`${box.bottomLeft}${box.horizontal.repeat(Math.max(0, width - 2))}${box.bottomRight}`,
	);
}

function paintModelPicker(node: UiNode, cx: PaintContext) {
	const theme = cx.theme;
	const width = cx.width;
	// The look is selected by `term.look`, which only `ModelPicker` sets with these facts.
	const props = node.props() as { term: ModelPickerLookTerm };
	const term = props.term;
	const status = pickerStatus(theme, term);
	if (term.inline) return paintInlinePicker(node, cx, term, status);
	const view = term.browser.view(key => theme.symbols.symbol(key));
	const rows = [frameTop(theme, width, term.heading, term.tone), frameRow(theme, width, status, term.tone)];
	const body = modelBrowserRows(theme, view, Math.max(1, width - 4));
	for (const line of body) rows.push(frameRow(theme, width, line, term.tone));
	rows.push(frameRow(theme, width, theme.style("dim", term.footer), term.tone), frameBottom(theme, width, term.tone));
	return { rows, hits: pickerHits(node, width, rows.length, 2 + MODEL_LIST_TOP, view.rows) };
}

function pickerStatus(theme: Theme, term: ModelPickerLookTerm): string {
	let status = theme.style(term.status.tone, ` ${term.status.text}`);
	if (term.thinking === "frozen") status += theme.style("dim", " · no thinking");
	else if (term.thinking)
		status += `${theme.style("muted", " · thinking ")}${theme.fg(term.thinking.color, term.thinking.label)}`;
	return status;
}

/** Always leave at least one result row inside the anchor's actual available space. */
function paintInlinePicker(node: UiNode, cx: PaintContext, term: ModelPickerLookTerm, status: string) {
	const { theme, width } = cx;
	const height = cx.height ?? term.browser.maxVisible + 6;
	const frame = width >= 6 && height >= 3;
	const full = frame && height >= 6;
	const details = full && height >= 8;
	const chrome = full ? (details ? 6 : 4) : frame ? 2 : 0;
	const limit = Math.max(1, height - chrome);
	const view = term.browser.view(key => theme.symbols.symbol(key), limit);
	const inner = frame ? width - 4 : width;
	const body = modelBrowserListRows(theme, view, inner);
	const title = full ? term.heading : `${term.heading} · ${term.status.text}`;
	const rows = frame ? [frameTop(theme, width, title, term.tone)] : [];
	const top = rows.length;
	for (const line of body) rows.push(frame ? frameRow(theme, width, line, term.tone) : padTo(line, width));
	if (details)
		for (const line of modelBrowserDetails(theme, view.detail, inner)) rows.push(frameRow(theme, width, line, term.tone));
	if (full)
		rows.push(frameRow(theme, width, status, term.tone), frameRow(theme, width, theme.style("dim", term.footer), term.tone));
	if (frame) rows.push(frameBottom(theme, width, term.tone));
	return {
		rows: term.fill ? rows.map(row => composerSurface(theme, row)) : rows,
		hits: pickerHits(node, width, rows.length, top, view.rows),
	};
}

function pickerHits(
	node: UiNode,
	width: number,
	height: number,
	top: number,
	items: readonly ({ readonly selector: string } | null)[],
): Hit[] {
	const hits: Hit[] = [sheetHit(node, width, height)];
	items.forEach((item, index) => {
		if (item) hits.push({ row: top + index, col: 0, width, height: 1, node, item: item.selector });
	});
	return hits;
}

definePickerLook("omp.model-picker", paintModelPicker);
