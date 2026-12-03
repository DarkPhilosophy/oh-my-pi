/**
 * The composer in the terminal (`col` nodes with role `omp.editor` and
 * `omp.editor.<state>`): its text field inside the chrome of the composer's
 * shape, the completion popup under it.
 *
 * The field (`line` row → `editor`) is painted at the wrap width the shape
 * leaves, plus the padding cell an end-of-row caret may take; each of its
 * rows goes through the shape's row renderer with its padding and gutter.
 * The status bar facts, mode chip and send/stop controls are native-only: the
 * terminal shows them in the status line. `term.faint` dims every cell (the
 * keys are away at an ask above).
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, type Cell, defineRolePainter, EMPTY_BLOCK, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { sgrPair } from "@oh-my-pi/pi-tui/text/ansi";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { fgSgr } from "@oh-my-pi/pi-tui/theme/color";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import type { PopupTerm } from "./popup";
import { type ComposerChromeContext, type ComposerStatus, caretOverflow, composerShape } from "./shapes";

/** Terminal-only facts of the composer node (its `term` prop). */
export type ComposerTerm = {
	/** Registered shape id (`box` when unknown). */
	readonly shape?: string;
	/** Padding inside the side chrome (the shape's default otherwise). */
	readonly paddingX?: number;
	/** Status content for shapes that show one in their top chrome. */
	readonly status?: ComposerStatus;
	/** The border's color: a theme color key or a `#rrggbb` hex (a session accent). */
	readonly border?: string;
	/** Dim the border (the view is proxied at a focused subagent). */
	readonly borderFaint?: boolean;
	/** Dim every cell. */
	readonly faint?: boolean;
	/** Move the box bottom border to its own row while the hardware cursor is active (macOS IME preedit). */
	readonly imeSafeCursor?: boolean;
};

/** Background and text color over `text`, reopened after the resets inside it. */
export function composerSurface(theme: Theme, text: string): string {
	const [bg] = sgrPair(inner => theme.bg("userMessageBg", inner));
	const [fg] = sgrPair(inner => theme.fgResolved("text", inner));
	const body = text.replace(/\x1b\[(0|39|49)?m/g, reset =>
		reset === "\x1b[39m" ? `${reset}${fg}` : reset === "\x1b[49m" ? `${reset}${bg}` : `${reset}${bg}${fg}`,
	);
	return `${bg}${fg}${body}\x1b[39m\x1b[49m`;
}

/** Dim a row, reopening faint after every reset that ends it. */
function faint(row: string): string {
	return `\x1b[2m${row.replace(/\x1b\[(?:0|22)?m/g, reset => `${reset}\x1b[2m`)}\x1b[22m`;
}

/** The composer's field node (`line` row → `editor`). */
export function composerField(node: UiNode): UiNode | undefined {
	const line = node.children().find(child => child.key() === "line");
	return line?.children().find(child => child.kind === "editor" || child.kind === "input");
}

function referenceCardWidth({ token, style, title }: NonNullable<PopupTerm["reference"]>): number {
	const floor =
		style === "compact" ? 8 + visibleWidth(`PR ${token} | Issue ${token}`) : 6 + visibleWidth(`Issue ${token}`);
	return title ? Math.max(46, floor) : floor;
}

function paintComposer(node: UiNode, cx: PaintContext, search?: { field: UiNode; picker: UiNode }): Block {
	const term = ((node.props() as { term?: ComposerTerm }).term ?? {}) as ComposerTerm;
	const theme = cx.theme;
	const shape = composerShape(term.shape);
	const paddingX = term.paddingX ?? shape.paddingX;
	const side = shape.sideWidth(paddingX);
	const gutterWidth = shape.gutter ? Math.min(visibleWidth(shape.gutter), Math.max(0, cx.width - 2 * side)) : 0;
	const contentWidth = Math.max(0, cx.width - 2 * side - gutterWidth);
	// A side-bordered shape without padding keeps a column for the end-of-row caret.
	const reserve = shape.sideBorders && paddingX === 0 ? 1 : 0;
	const wrapWidth = Math.max(1, contentWidth - reserve);
	const field = composerField(node);
	const fieldWidth = wrapWidth + caretOverflow(shape, paddingX);
	const draft = field ? cx.paint(field, fieldWidth) : EMPTY_BLOCK;
	const block = search ? cx.paint(search.field, fieldWidth) : draft;

	// A status source draws for the shape's attachment at the cells inside its side chrome.
	const status =
		typeof term.status === "function"
			? shape.statusAttachment && term.status(cx, shape.statusAttachment, Math.max(0, cx.width - 2 * side))
			: term.status;
	const chrome: ComposerChromeContext = {
		width: cx.width,
		paddingX,
		theme,
		border: text => {
			const color = term.border ?? "borderMuted";
			const drawn = color.startsWith("#") ? `${fgSgr(color, theme.depth)}${text}\x1b[39m` : theme.fg(color, text);
			return term.borderFaint ? `\x1b[2m${drawn}\x1b[22m` : drawn;
		},
		accent: text => theme.fg("accent", text),
		surface: text => composerSurface(theme, text),
		box: theme.symbols.box,
		...(status ? { status } : {}),
	};
	const gutter = shape.gutter ? shape.gutter.slice(0, gutterWidth) : "";
	// Reserve the draft's rows without drawing its text. Results may use this
	// padding above the one-line field without moving the viewport or the dock.
	const padding = search ? Math.max(0, draft.rows.length - 1) : 0;
	const rows: string[] = Array<string>(padding).fill("");
	const top = shape.top?.(chrome);
	if (top !== undefined) rows.push(top);
	let cursor: Cell | undefined;
	const fieldRows = block.rows.length > 0 ? block.rows : [""];
	const imeSafeCursorTail = term.imeSafeCursor === true && shape.sideBorders;
	for (let i = 0; i < fieldRows.length; i++) {
		const text = fieldRows[i]!;
		const width = visibleWidth(text);
		const rendered = shape.row({
			...chrome,
			text,
			pad: " ".repeat(Math.max(0, contentWidth - width)),
			gutter: i === 0 ? gutter : " ".repeat(gutterWidth),
			first: i === 0,
			last: i === fieldRows.length - 1,
			imeSafeCursorTail: i === fieldRows.length - 1 && imeSafeCursorTail,
			overflow: Math.max(0, width - contentWidth),
		});
		const textFirst = Array.isArray(rendered);
		if (block.cursor?.row === i) {
			cursor = {
				row: rows.length + (textFirst ? 0 : rendered.textRow),
				col: side + gutterWidth + block.cursor.col,
			};
		}
		rows.push(...(textFirst ? rendered : rendered.rows));
	}
	const bottom = shape.bottom?.(chrome);
	if (bottom !== undefined) rows.push(bottom);

	if (search) {
		const card = cx.paint(search.picker, cx.width);
		return {
			rows: term.faint ? rows.map(faint) : rows,
			cursor,
			popup: {
				...card,
				col: 0,
				start: padding,
				end: rows.length,
				fit: { node: search.picker, width: cx.width },
			},
		};
	}

	const completion = node.children().find(child => {
		if (child.kind === "overlay") return true;
		if (child.kind !== "picker") return false;
		const props = child.props();
		return "modal" in props && props.modal === false;
	});
	const popupTerm = (completion?.props() as { term?: PopupTerm } | undefined)?.term;
	const contextual = popupTerm?.reference;
	const width = contextual ? Math.min(cx.width, referenceCardWidth(contextual)) : cx.width;
	const card = completion && (popupTerm?.floating !== true || cursor) ? cx.paint(completion, width) : undefined;
	const suggestions = card?.rows ?? [];
	let popup: Block["popup"];
	if (completion && card && suggestions.length > 0) {
		if (popupTerm?.floating && cursor) {
			const col = contextual
				? Math.max(0, Math.min(cursor.col - visibleWidth(contextual.token), cx.width - width))
				: 0;
			popup = { ...card, col, start: 0, end: rows.length, fit: { node: completion, width } };
		} else {
			rows.push(...suggestions);
		}
	}
	return {
		rows: term.faint ? rows.map(faint) : rows,
		...(popup ? { popup } : {}),
		...(!popup && suggestions.length > 0 ? { covering: suggestions.length } : {}),
		...(cursor ? { cursor } : {}),
	};
}

defineRolePainter("col", "omp.editor-substitute", (node, cx) => {
	const [composer, picker] = node.children();
	const field = picker?.children().find(child => child.kind === "input");
	return composer && picker && field ? paintComposer(composer, cx, { field, picker }) : EMPTY_BLOCK;
});

defineRolePainter("col", "omp.editor", paintComposer);
defineRolePainter("col", "omp.editor", paintComposer, { prefix: true });
