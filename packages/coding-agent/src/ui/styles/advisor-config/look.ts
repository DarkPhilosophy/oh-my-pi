/**
 * The advisor-configuration overlay's terminal look, drawn for its `prefs`
 * node (`term.role = "omp.advisor-config"`; natively the node stays a plain
 * settings page): two scoped rosters beside the highlighted entry's page, over
 * a dim key-hint footer.
 *
 * The page is one view for reading and editing: the advisor's fields, its
 * instructions in full, and its usage. Focusing a field marks it; editing it
 * opens in place (a text cell, an option list or the model browser under the
 * field, the instructions as an editable block) instead of replacing the page.
 *
 * The program precomputes the facts (`AdvisorLookTerm`); the painter lays
 * them out and maps visible rows back to their scoped pointer actions.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, type Hit, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { inputLine, selectList, windowStart } from "@oh-my-pi/pi-tui/term/painters/prefs";
import { defineRoleWidget, nodeState } from "@oh-my-pi/pi-tui/term/widgets";
import { padTo, sliceColumns, truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { segmentGraphemes } from "@oh-my-pi/pi-utils/graphemes";
import type { AdvisorConfigScope } from "../../../advisor/advisor-config-types";

export const ADVISOR_CONFIG_ROLE = "omp.advisor-config";

/** The pointer action the look's widget emits. */
export const ADVISOR_POINTER_ACT = "pointer";

/** One note line: `label` (dim) before `text`; `wrap` soft-wraps `text` to the pane. */
export interface AdvisorPreviewLine {
	readonly text: string;
	readonly style?: string;
	readonly label?: string;
	readonly wrap?: boolean;
}

/** One option of a roster or of a field's option list. */
export interface AdvisorListOption {
	readonly label: string;
	readonly detail?: string;
}

/** One row of the model browser: a model, or the rule between the recent and the other models. */
export type AdvisorModelRow =
	| { readonly sep: true }
	| {
			readonly sep?: false;
			readonly id: string;
			readonly providerLabel: string;
			readonly name: string;
			readonly ctx: string;
			readonly price: string;
	  };

/** The model browser, open under the Model field. */
export interface AdvisorModelsLook {
	readonly k: "models";
	readonly query: string;
	readonly cursor: number;
	readonly rows: readonly AdvisorModelRow[];
	/** Selected model id (`provider/id`). */
	readonly selected: string | undefined;
	readonly warning?: string;
	readonly detail: string;
}

/** The editor open on the focused field. */
export type AdvisorFieldEditor =
	| { readonly k: "input"; readonly text: string; readonly cursor: number }
	| { readonly k: "options"; readonly options: readonly AdvisorListOption[]; readonly cursor: number }
	| AdvisorModelsLook
	| { readonly k: "text"; readonly text: string; readonly cursor: number };

/** One field of a page. */
export interface AdvisorPageField {
	/** The setting it edits; its rows click as `field:<id>`. */
	readonly id: string;
	/** Glyph before the label (an icon or a status mark). */
	readonly glyph: string;
	readonly label: string;
	readonly value?: string;
	/** Theme color of the glyph and value (an action's label); unset values read as plain text. */
	readonly tone?: string;
	/** Text shown in full under the label (the instructions); "" reads as none. */
	readonly block?: string;
	/** An action, set apart below the fields: no value column. */
	readonly action?: boolean;
}

/** What the right pane shows. */
export type AdvisorScreenLook =
	| { readonly k: "info"; readonly lines: readonly AdvisorPreviewLine[] }
	| {
			readonly k: "page";
			/** Problems with the file, pinned above the fields. */
			readonly notices: readonly AdvisorPreviewLine[];
			readonly fields: readonly AdvisorPageField[];
			/** The field the keys act on; unset while the roster holds the keys. */
			readonly focus?: string;
			/** The editor open on `focus`. */
			readonly editor?: AdvisorFieldEditor;
			/** Usage and quota after the fields. */
			readonly footnotes: readonly AdvisorPreviewLine[];
	  };

/** The look's term facts. */
export type AdvisorLookTerm = {
	readonly role: typeof ADVISOR_CONFIG_ROLE;
	readonly title: string;
	readonly heading: string;
	readonly rosters: readonly {
		readonly scope: AdvisorConfigScope;
		readonly label: string;
		readonly active: boolean;
		readonly cursor: number;
		readonly options: readonly AdvisorListOption[];
		readonly state: "ready" | "loading" | "failed";
	}[];
	readonly footer: string;
	/** The entry the page shows; its scroll position is kept per entry. */
	readonly previewKey: string;
	readonly screen: AdvisorScreenLook;
};

/** Height when the parent leaves it open (a fullscreen overlay gets the terminal's). */
const DEFAULT_HEIGHT = 40;
/** The sidebar's share of the width, and its bounds. */
const SIDEBAR_RATIO = 0.34;
const SIDEBAR_MIN = 22;
const SIDEBAR_MAX = 42;
/** Model rows the browser shows. */
const MODEL_ROWS = 10;
/** Rows above the browser's list (search, blank). */
const MODEL_LIST_TOP = 2;
/** Rows an option list shows before it scrolls. */
const OPTION_ROWS = 8;
const PAGE_SCROLL = "omp.advisor-config.preview";

/** The wheel's scroll of the page: `seq` counts wheel turns, so a paint tells them from its own clamping. */
interface PageScroll {
	readonly key: string;
	readonly offset: number;
	readonly seq: number;
}

/** What the last paint showed: the wheel scrolls from there, and the focus is only chased when it moves. */
const painted = new WeakMap<UiNode, { key: string; offset: number; focus: number; seq: number }>();

/** The look's facts (the program always sets them on a node with this role). */
function lookTerm(node: UiNode): AdvisorLookTerm {
	const props = node.props() as { term: AdvisorLookTerm };
	return props.term;
}

function pageScroll(node: UiNode) {
	return nodeState<PageScroll>(node, PAGE_SCROLL, () => ({ key: "", offset: 0, seq: 0 }));
}

/** The sidebar width at `width`, as the two-pane split sizes it. */
function sidebarWidth(width: number): number {
	const available = Math.max(0, width - 7);
	return Math.max(0, Math.min(SIDEBAR_MAX, available, Math.max(SIDEBAR_MIN, Math.floor(width * SIDEBAR_RATIO))));
}

function arrows(theme: Theme): { up: string; down: string } {
	return theme.symbols.preset === "ascii" ? { up: "^", down: "v" } : { up: "↑", down: "↓" };
}

// ─── Frame ──────────────────────────────────────────────────────────────────

function border(theme: Theme, text: string): string {
	return theme.fg("border", text);
}

function titled(theme: Theme, title: string, room: number): { shown: string; width: number } {
	const shown = truncate(` ${title} `, Math.max(0, room));
	return { shown: theme.style("strong", theme.fg("accent", shown)), width: visibleWidth(shown) };
}

function topRule(theme: Theme, width: number, title: string, split: number): string {
	const box = theme.symbols.box;
	const leftLen = split + 2;
	const rightLen = Math.max(0, width - 2 - (split + 3));
	const head = titled(theme, title, leftLen - 1);
	return (
		border(theme, box.topLeft + box.horizontal) +
		head.shown +
		border(
			theme,
			box.horizontal.repeat(Math.max(0, leftLen - 1 - head.width)) +
				box.teeDown +
				box.horizontal.repeat(rightLen) +
				box.topRight,
		)
	);
}

function midRule(theme: Theme, width: number, split: number): string {
	const box = theme.symbols.box;
	const leftLen = split + 2;
	const rightLen = Math.max(0, width - 2 - (split + 3));
	return border(
		theme,
		box.teeRight + box.horizontal.repeat(leftLen) + box.teeUp + box.horizontal.repeat(rightLen) + box.teeLeft,
	);
}

function frameRow(theme: Theme, content: string, width: number): string {
	const bar = border(theme, theme.symbols.box.vertical);
	return `${bar} ${width > 4 ? padTo(content, width - 4) : ""} ${bar}`;
}

// ─── Notes ──────────────────────────────────────────────────────────────────

function previewLines(theme: Theme, lines: readonly AdvisorPreviewLine[], width: number): string[] {
	const out: string[] = [];
	const style = (line: AdvisorPreviewLine, text: string): string =>
		line.style ? theme.style(line.style, text) : text;
	for (const line of lines) {
		if (line.wrap) {
			const wrapped = line.text ? Bun.wrapAnsi(line.text, Math.max(1, width), { trim: false }).split("\n") : [""];
			for (const part of wrapped) out.push(truncate(style(line, part), width));
			continue;
		}
		const text =
			line.label === undefined ? style(line, line.text) : `${theme.fg("dim", line.label)} ${style(line, line.text)}`;
		out.push(truncate(text, width));
	}
	return out;
}

function overflowMarker(theme: Theme, remaining: number): string {
	return theme.fg("dim", remaining > 0 ? `  ${arrows(theme).down} ${remaining} more` : "  (end)");
}

// ─── Model browser ──────────────────────────────────────────────────────────

function modelRows(
	theme: Theme,
	screen: AdvisorModelsLook,
	width: number,
	height: number,
): { rows: string[]; ids: (string | undefined)[] } {
	const rows: string[] = [];
	const ids: (string | undefined)[] = [];
	const search = " 🔍 > ";
	rows.push(
		` ${theme.fg("accent", "🔍")} > ${inputLine(screen.query, screen.cursor, Math.max(1, width - visibleWidth(search)), "")}`,
	);
	rows.push(screen.warning ? truncate(theme.fg("warning", `  ${screen.warning}`), width) : "");
	ids.push(undefined, undefined);
	const budget = Math.max(1, Math.min(MODEL_ROWS, height - MODEL_LIST_TOP));
	const selectedAt = screen.rows.findIndex(row => !row.sep && row.id === screen.selected);
	const start = Math.max(0, Math.min(selectedAt - budget + 1, screen.rows.length - budget));
	const shown = screen.rows.slice(start, start + budget);
	let ctxWidth = 0;
	let priceWidth = 0;
	for (const row of screen.rows) {
		if (row.sep) continue;
		ctxWidth = Math.max(ctxWidth, visibleWidth(row.ctx));
		priceWidth = Math.max(priceWidth, visibleWidth(row.price));
	}
	const factsWidth = ctxWidth + 2 + 2 + priceWidth + 1;
	const labelWidth = Math.max(1, width - 2 - 1 - factsWidth);
	for (const row of shown) {
		if (row.sep) {
			rows.push(`  ${theme.fg("muted", theme.symbols.box.horizontal.repeat(Math.max(0, width - 5)))}   `);
			ids.push(undefined);
			continue;
		}
		const selected = row.id === screen.selected;
		const label = `${theme.fg("dim", `${row.providerLabel}/`)}${selected ? theme.fg("accent", row.name) : row.name}`;
		const facts = `${theme.fg("dim", `${row.ctx.padStart(ctxWidth)} ◫`)}  ${theme.fg("dim", row.price.padEnd(priceWidth))} `;
		const line = `  ${padTo(truncate(label, labelWidth), labelWidth)} ${facts}`;
		rows.push(selected ? theme.bg("selectedBg", line) : line);
		ids.push(row.id);
	}
	while (rows.length < MODEL_LIST_TOP + budget) {
		rows.push("");
		ids.push(undefined);
	}
	rows.push("", truncate(theme.fg("muted", `  ${screen.detail}`), width));
	return { rows, ids };
}

// ─── Text block ─────────────────────────────────────────────────────────────

/** One visual row of a text block: `[start, textEnd)` drawn; the next row starts at `end`. */
interface TextRow {
	readonly start: number;
	readonly textEnd: number;
	readonly end: number;
	readonly last: boolean;
}

/**
 * Word-wrap `text` to `width` cells. Blanks and every wide (CJK) grapheme are
 * break opportunities; blanks at a break vanish into it; a word wider than a
 * row breaks between graphemes.
 */
function layoutText(text: string, width: number): TextRow[] {
	const rows: TextRow[] = [];
	let offset = 0;
	const lines = text.split("\n");
	for (let l = 0; l < lines.length; l++) {
		const line = lines[l]!;
		// Runs of blanks, runs of narrow non-blanks, and each wide grapheme alone.
		const tokens: { start: number; end: number; width: number; blank: boolean; wide: boolean }[] = [];
		for (const { segment, index } of segmentGraphemes(line)) {
			const cells = Bun.stringWidth(segment);
			const blank = /^\s+$/.test(segment);
			const wide = !blank && cells >= 2;
			const previous = tokens[tokens.length - 1];
			if (previous && !wide && !previous.wide && previous.blank === blank) {
				previous.end = index + segment.length;
				previous.width += cells;
			} else {
				tokens.push({ start: index, end: index + segment.length, width: cells, blank, wide });
			}
		}
		let start = 0;
		let rowWidth = 0;
		let textEnd = 0;
		const close = (end: number, next: number): void => {
			rows.push({ start: offset + start, textEnd: offset + end, end: offset + next, last: false });
			start = next;
			rowWidth = 0;
			textEnd = next;
		};
		for (const token of tokens) {
			if (token.blank) {
				if (rowWidth + token.width <= width) rowWidth += token.width;
				else close(textEnd, token.end);
				continue;
			}
			if (rowWidth + token.width <= width) {
				rowWidth += token.width;
				textEnd = token.end;
				continue;
			}
			if (token.width <= width) {
				if (rowWidth > 0) close(textEnd, token.start);
				rowWidth = token.width;
				textEnd = token.end;
				continue;
			}
			for (const { segment, index } of segmentGraphemes(line.slice(token.start, token.end))) {
				const cells = Bun.stringWidth(segment);
				const at = token.start + index;
				if (rowWidth + cells > width && rowWidth > 0) close(at === token.start ? textEnd : at, at);
				rowWidth += cells;
				textEnd = at + segment.length;
			}
		}
		rows.push({
			start: offset + start,
			textEnd: offset + Math.max(textEnd, start),
			end: offset + line.length,
			last: true,
		});
		offset += line.length + 1;
	}
	return rows;
}

// ─── Page ───────────────────────────────────────────────────────────────────

/** The right pane's rows, each row's pointer item, and the row the keys act on (-1: none). */
interface PaneLayout {
	readonly rows: string[];
	readonly items: (string | undefined)[];
	focus: number;
}

function pageLayout(theme: Theme, page: Extract<AdvisorScreenLook, { k: "page" }>, width: number): PaneLayout {
	const layout: PaneLayout = { rows: [], items: [], focus: -1 };
	const push = (text: string, item?: string, focused = false): void => {
		if (focused) layout.focus = layout.rows.length;
		layout.rows.push(focused ? theme.bg("selectedBg", padTo(truncate(text, width), width)) : truncate(text, width));
		layout.items.push(item);
	};
	for (const line of previewLines(theme, page.notices, width)) push(line);
	if (page.notices.length > 0) push("");

	const cursor = theme.symbols.symbol("nav.cursor") || ">";
	const markerWidth = visibleWidth(cursor);
	const blank = " ".repeat(markerWidth);
	const glyphWidth = Math.max(0, ...page.fields.map(field => visibleWidth(field.glyph)));
	const labelWidth = Math.max(
		0,
		...page.fields.filter(field => !field.action).map(field => visibleWidth(field.label)),
	);
	// The value column; option lists and the model browser open under it.
	const valueAt = Math.min(markerWidth + 1 + glyphWidth + 1 + labelWidth + 2, Math.floor(width / 2));
	const indent = " ".repeat(Math.max(0, valueAt - markerWidth - 1));

	for (const field of page.fields) {
		const focused = field.id === page.focus;
		const editor = focused ? page.editor : undefined;
		const item = `field:${field.id}`;
		// An option list, the model browser and the text block carry the marker on their own active row.
		const marked = focused && (editor === undefined || editor.k === "input");
		if (field.action || field.block !== undefined) push("");
		const glyph = theme.fg(focused ? "accent" : (field.tone ?? "dim"), padTo(field.glyph, glyphWidth));
		const label = focused
			? theme.style("strong", theme.fg("accent", field.label))
			: theme.fg(field.action ? (field.tone ?? "muted") : "muted", field.label);
		const head = `${marked ? theme.fg("accent", cursor) : blank} ${glyph} ${label}`;
		let value = "";
		if (editor?.k === "input") value = inputLine(editor.text, editor.cursor, Math.max(1, width - valueAt), "");
		else if (field.value) value = field.tone ? theme.fg(field.tone, field.value) : field.value;
		push(value ? `${padTo(truncate(head, valueAt - 1), valueAt)}${value}` : head, item, marked);

		if (editor?.k === "options") {
			const { options } = editor;
			const budget = Math.min(OPTION_ROWS, options.length);
			const first = windowStart(options.length, editor.cursor, budget);
			if (first > 0) push(theme.fg("dim", `${indent}${blank} ${arrows(theme).up} ${first} more`));
			for (let i = first; i < first + budget; i++) {
				const option = options[i]!;
				const active = i === editor.cursor;
				const detail = option.detail ? theme.fg("dim", `  ${option.detail}`) : "";
				const text = active ? theme.fg("accent", option.label) : option.label;
				push(`${indent}${active ? theme.fg("accent", cursor) : blank} ${text}${detail}`, `row:${i}`, active);
			}
			const rest = options.length - first - budget;
			if (rest > 0) push(theme.fg("dim", `${indent}${blank} ${arrows(theme).down} ${rest} more`));
		} else if (editor?.k === "models") {
			const models = modelRows(theme, editor, Math.max(1, width - 2), MODEL_LIST_TOP + MODEL_ROWS);
			const selected = models.ids.indexOf(editor.selected);
			for (const [r, row] of models.rows.entries()) {
				if (r === Math.max(0, selected)) layout.focus = layout.rows.length;
				const id = models.ids[r];
				push(`  ${row}`, id === undefined ? undefined : `model:${id}`);
			}
		}

		if (field.block === undefined) continue;
		const editing = editor?.k === "text" ? editor : undefined;
		const text = editing ? editing.text : field.block;
		const bar = theme.fg(editing ? "accent" : "borderMuted", theme.symbols.symbol("md.quoteBorder") || "|");
		const lead = `${blank} ${" ".repeat(glyphWidth)}${bar} `;
		if (!text && !editing) {
			push(`${lead}${theme.fg("muted", "(none)")}`, item);
			continue;
		}
		for (const row of layoutText(text, Math.max(1, width - visibleWidth(lead)))) {
			let shown = text.slice(row.start, row.textEnd);
			const caret =
				editing !== undefined &&
				editing.cursor >= row.start &&
				(editing.cursor < row.end || (editing.cursor === row.end && row.last));
			if (caret) {
				// The caret inverts the cell it sits on (a blank past the row's end), like a text field's.
				const at = Math.min(editing.cursor, row.textEnd) - row.start;
				const under = [...segmentGraphemes(shown.slice(at))][0]?.segment ?? "";
				shown = `${shown.slice(0, at)}${theme.style("inverse", under || " ")}${shown.slice(at + under.length)}`;
				layout.focus = layout.rows.length;
			}
			push(`${lead}${shown}`, item);
		}
	}

	if (page.footnotes.length > 0) {
		push("");
		for (const line of previewLines(theme, page.footnotes, width)) push(line);
	}
	return layout;
}

/**
 * The first shown row: where the wheel left it, else where the last paint did; a moved focus
 * (keys, caret, option cursor) scrolls just enough to show it. A new entry starts at the top.
 */
function paneOffset(node: UiNode, key: string, layout: PaneLayout, capacity: number): number {
	const scroll = pageScroll(node)();
	const last = painted.get(node);
	const same = last?.key === key;
	let offset = 0;
	if (scroll.key === key && (!same || scroll.seq !== last.seq)) offset = scroll.offset;
	else if (same) offset = last.offset;
	if (layout.focus >= 0 && (!same || last.focus !== layout.focus)) {
		if (layout.focus < offset) offset = layout.focus;
		else if (layout.focus >= offset + capacity) offset = layout.focus - capacity + 1;
	}
	offset = Math.max(0, Math.min(offset, layout.rows.length - capacity));
	painted.set(node, { key, offset, focus: layout.focus, seq: scroll.seq });
	return offset;
}

// ─── Painter ────────────────────────────────────────────────────────────────

function advisorList(
	theme: Theme,
	options: readonly AdvisorListOption[],
	cursor: number,
	width: number,
	height: number,
	active: boolean,
): { rows: string[]; first: number; count: number } {
	const overflow = options.length > height && height > 1;
	const budget = overflow ? height - 1 : height;
	if (budget <= 0) return { rows: [], first: 0, count: 0 };
	const first = windowStart(options.length, cursor, budget);
	const visible = options.slice(first, first + budget);
	const rowWidth = Math.max(0, width - (options.length > budget ? 1 : 0));
	const rows = selectList(theme, visible, active ? cursor - first : -1, rowWidth, budget).rows;
	rows.length = Math.min(rows.length, height);
	if (overflow) rows[budget] = overflowMarker(theme, options.length - first - budget);
	return { rows, first, count: visible.length };
}

function paintAdvisorConfig(node: UiNode, cx: PaintContext): Block {
	const { theme, width } = cx;
	const term = lookTerm(node);
	const height = Math.max(4, cx.height ?? DEFAULT_HEIGHT);
	const body = height - 4;
	const sidebar = sidebarWidth(width);
	const at = sidebar + 5;
	const pane = Math.max(0, width - sidebar - 7);
	const screen = term.screen;
	// The roster holds the keys until a field of the page has them.
	const rosterKeys = screen.k === "info" || screen.focus === undefined;
	const left: string[] = [];
	const hits: Hit[] = [];
	for (const [i, roster] of term.rosters.entries()) {
		const start = left.length;
		const size = i === 0 ? Math.ceil(body / 2) : body - start;
		if (size === 0) continue;
		const keys = roster.active && rosterKeys;
		left.push(theme.fg(keys ? "accent" : "dim", ` ${roster.label}`));
		if (size > 1 && roster.state !== "ready") {
			left.push(theme.fg("dim", roster.state === "loading" ? "  Loading…" : "  Unable to load configuration"));
		} else if (roster.state === "ready") {
			const list = advisorList(theme, roster.options, roster.cursor, sidebar, size - 1, keys);
			hits.push({ row: start + 1, col: 2, width: sidebar, height: size, node, item: `roster-pane:${roster.scope}` });
			for (let r = 0; r < list.count; r++) {
				hits.push({
					row: start + 2 + r,
					col: 2,
					width: sidebar,
					height: 1,
					node,
					item: `roster-row:${roster.scope}:${list.first + r}`,
				});
			}
			left.push(...list.rows);
		}
		while (left.length < start + size) left.push("");
	}

	const room = Math.max(0, body - 1);
	const right: string[] = [theme.style("strong", term.heading)];
	if (room > 0) {
		hits.push({ row: 1, col: at, width: pane, height: body, node, item: "page" });
		const layout: PaneLayout =
			screen.k === "page"
				? pageLayout(theme, screen, pane)
				: { rows: previewLines(theme, screen.lines, pane), items: [], focus: -1 };
		const overflow = layout.rows.length > room && room > 1;
		const capacity = overflow ? room - 1 : room;
		const offset = paneOffset(node, term.previewKey, layout, capacity);
		for (let r = 0; r < capacity && offset + r < layout.rows.length; r++) {
			right.push(layout.rows[offset + r]!);
			const item = layout.items[offset + r];
			if (item) hits.push({ row: 2 + r, col: at, width: pane, height: 1, node, item });
		}
		if (overflow) {
			while (right.length <= capacity) right.push("");
			right.push(overflowMarker(theme, layout.rows.length - offset - capacity));
		}
	}

	const box = theme.symbols.box;
	const bar = border(theme, box.vertical);
	const rows: string[] = [topRule(theme, width, term.title, sidebar)];
	const fit = (text: string, cells: number): string => padTo(truncate(text, cells), cells);
	for (let r = 0; r < body; r++) {
		rows.push(`${bar} ${fit(left[r] ?? "", sidebar)} ${bar} ${fit(right[r] ?? "", pane)} ${bar}`);
	}
	rows.push(midRule(theme, width, sidebar));
	rows.push(frameRow(theme, truncate(theme.fg("dim", term.footer), Math.max(0, width - 4)), width));
	rows.push(border(theme, box.bottomLeft + box.horizontal.repeat(Math.max(0, width - 2)) + box.bottomRight));
	return { rows: rows.map(row => (visibleWidth(row) > width ? sliceColumns(row, 0, width) : row)), hits };
}

defineRolePainter("prefs", ADVISOR_CONFIG_ROLE, paintAdvisorConfig);

defineRoleWidget("prefs", ADVISOR_CONFIG_ROLE, {
	mouse(node, mouse, _at, cx, hit) {
		const item = hit.item ?? "";
		const wheel = mouse.button === "wheel-up" ? -1 : mouse.button === "wheel-down" ? 1 : 0;
		const emit = (value: string): void =>
			cx.emit({ type: "action", key: cx.keypath, act: ADVISOR_POINTER_ACT, value, mods: [] });
		const roster = /^roster-(?:row|pane):(project|user)(?::(\d+))?$/.exec(item);
		if (roster) {
			if (wheel !== 0) emit(`roster-wheel:${roster[1]}:${wheel}`);
			else if (roster[2] !== undefined && mouse.action === "press" && mouse.button === "left") {
				emit(`roster:${roster[1]}:${roster[2]}`);
			}
			return true;
		}
		// The wheel scrolls the page from where it shows now.
		if (wheel !== 0) {
			const key = lookTerm(node).previewKey;
			const state = pageScroll(node);
			const last = painted.get(node);
			const base = last?.key === key ? last.offset : 0;
			state.set({ key, offset: Math.max(0, base + wheel), seq: state().seq + 1 });
			return true;
		}
		if (mouse.action !== "press" || mouse.button !== "left") return true;
		if (item === "page") emit("detail:");
		else if (item.startsWith("field:")) emit(item);
		else if (item.startsWith("row:")) emit(`click:${item.slice(4)}`);
		else if (item.startsWith("model:")) emit(`pick:${item.slice(6)}`);
		return true;
	},
});
