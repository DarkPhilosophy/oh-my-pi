/**
 * Shared pieces of the `omp.tool.*` terminal looks: the rounded frame with a
 * head in its top edge, labelled section dividers and a footer in its bottom
 * edge; status glyphs (spinner while running); the expand hints collapsed
 * bodies end with; the bounds of JSON bodies.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import type { PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import type { JsonLimits } from "@oh-my-pi/pi-tui/term/painters/json";
import { spinnerFrame } from "@oh-my-pi/pi-tui/term/painters/spinner";
import { padTo, replaceTabs, truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { pluralize, sanitizeText } from "@oh-my-pi/pi-utils";
import { expandKeyLabel } from "../../keys/hints";
import type { RunState } from "../../tools/run";
import { type ToolProps, toolProps } from "./look";

/** The run of rule glyphs before a head, a section label or a footer. */
const LEAD = 3;

/** Cells a framed row gives its content (`│ ` … ` │`). */
export function frameInner(width: number): number {
	return Math.max(0, width - 4);
}

interface FrameTone {
	readonly border?: string;
	readonly bg?: string;
}

/** One part of a frame: a divider (with `label`, or plain when `separator`) above its lines. */
export interface FrameSection {
	readonly label?: string;
	/** Optional right-aligned link or action; omitted if it cannot fit whole. */
	readonly action?: string;
	/** Draw a plain divider above an unlabelled section (never above the first). */
	readonly separator?: boolean;
	readonly lines: readonly string[];
	/** A tag per line (in step with `lines`): the rows it draws carry it (see {@link frameRows}). */
	readonly tags?: readonly (string | undefined)[];
	/** Override the frame colors from this section's divider through its body. */
	readonly tone?: FrameTone;
}

export interface StageWidths {
	readonly sourceWidth?: number;
	readonly liveWidth?: number;
	/** A source already in scrollback cannot expand to straighten the output divider. */
	readonly keepSourceWidth?: boolean;
}

/** What a frame draws (all styled strings). */
export interface FrameSpec {
	/** Text in the top edge. */
	readonly head?: string;
	readonly sections: readonly FrameSection[];
	/** Text in the bottom edge (wrapped above it when it does not fit). */
	readonly foot?: string;
	readonly footAction?: string;
	readonly footTone?: FrameTone;
	/** Size the source (the first section) independently of the changing result below it. */
	readonly stage?: StageWidths;
	/** Use a compact frame when the complete one-stage card is comfortably narrower than the row. */
	readonly fitToContent?: boolean;
	/** Border color key (default `dim`). */
	readonly border?: string;
	/** Background key filling every row. */
	readonly bg?: string;
	/** The tag whose rows draw on the hover band (`selectedBg`) instead of `bg`. */
	readonly band?: string;
}

/** Fit a caption and an optional complete action between the frame's glyphs. */
function edgeWidth(text: string | undefined, action?: string, hasLeft = true): number {
	return LEAD + (hasLeft ? 2 : 1) + (text ? visibleWidth(text) + 2 : 0) + (action ? visibleWidth(action) + 3 : 0);
}

function bodyWidth(sections: readonly FrameSection[]): number {
	let width = 4;
	for (const section of sections)
		for (const line of section.lines)
			for (const part of line.split("\n")) width = Math.max(width, visibleWidth(part.trimEnd()) + 4);
	return width;
}

/** An edge row: `left───` + ` text ` (cut to fit) + rule fill + `right`. */
export function edgeRow(
	theme: Theme,
	width: number,
	left: string,
	right: string,
	text: string | undefined,
	border = "dim",
	action?: string,
): string {
	const line = theme.symbols.box.horizontal;
	const lead = `${left}${line.repeat(Math.min(LEAD, Math.max(0, width - visibleWidth(left) - visibleWidth(right))))}`;
	const leadWidth = visibleWidth(lead);
	const rightWidth = visibleWidth(right);
	const room = Math.max(0, width - leadWidth - rightWidth);
	const label = text ? truncate(` ${text} `, room) : "";
	const chip = action ? ` ${action} ${line}` : "";
	const leftOver = room - visibleWidth(label);
	const actionWidth = visibleWidth(chip);
	const shown = actionWidth <= leftOver ? chip : "";
	const fill = Math.max(0, leftOver - (shown ? actionWidth : 0));
	return `${theme.fg(border, lead)}${label}${theme.fg(border, line.repeat(fill))}${shown ? ` ${action} ${theme.fg(border, line)}` : ""}${theme.fg(border, right)}`;
}

/** A content row: `│ ` + row padded to the inner width + ` │`. */
export function frameRow(theme: Theme, width: number, row: string, border = "dim"): string {
	const v = theme.fg(border, theme.symbols.box.vertical);
	return `${v} ${padTo(row, frameInner(width))} ${v}`;
}

/** A row as wide as its frame, filled with a background that survives the row's own resets. */
function fillRow(theme: Theme, key: string | undefined, row: string): string {
	if (!key) return row;
	const fill = (theme as { bgFill?: (color: string, text: string) => string }).bgFill;
	return fill ? fill.call(theme, key, row) : theme.bg(key, row);
}

/** The rows of a rounded frame: lines wrap at the inner width. */
export function frameRows(theme: Theme, width: number, spec: FrameSpec, rowTags?: (string | undefined)[]): string[] {
	return paintFrame(theme, width, spec, rowTags).rows;
}

/** Render the frame and identify the prefix before its output divider. */
export function paintFrame(
	theme: Theme,
	width: number,
	spec: FrameSpec,
	rowTags?: (string | undefined)[],
): { rows: string[]; sourceRows: number; sourceWidth: number; liveWidth: number } {
	const box = theme.symbols.box;
	const baseBorder = spec.border ?? "dim";
	const split = spec.stage ? spec.sections[1] : undefined;
	let sourceWidth = width;
	if (spec.stage) {
		const source = spec.sections[0];
		sourceWidth = Math.min(
			width,
			Math.max(source ? bodyWidth([source]) : 0, edgeWidth(spec.head), spec.stage.sourceWidth ?? 0),
		);
	} else if (spec.fitToContent) {
		let natural = Math.max(bodyWidth(spec.sections), edgeWidth(spec.head), edgeWidth(spec.foot, spec.footAction));
		for (const section of spec.sections) natural = Math.max(natural, edgeWidth(section.label, section.action));
		if (natural < width * 0.6) sourceWidth = natural;
	}
	let liveWidth = 0;
	let labelOnLeft = false;
	let actionOnLeft = false;
	let dividerInBody = false;
	if (split) {
		const { label, action } = split;
		const fullEdge = edgeWidth(label, action);
		labelOnLeft = edgeWidth(label) <= sourceWidth;
		actionOnLeft = labelOnLeft && fullEdge <= sourceWidth;
		const needsRight = (!labelOnLeft && label) || (!actionOnLeft && action);
		const rightWidth = needsRight
			? edgeWidth(labelOnLeft ? undefined : label, actionOnLeft ? undefined : action, false)
			: 0;
		dividerInBody = sourceWidth + rightWidth > width;
		liveWidth = Math.min(
			width,
			Math.max(
				sourceWidth + (dividerInBody ? 0 : rightWidth),
				fullEdge,
				edgeWidth(spec.foot, spec.footAction),
				bodyWidth(spec.sections.slice(1)),
				spec.stage?.liveWidth ?? 0,
			),
		);
		// If there is no room for a proper step beside the source, prefer one straight
		// divider carrying the caption and copy link. Decide at the first split, not
		// when the output eventually fills the last column.
		if (
			action &&
			!spec.stage?.keepSourceWidth &&
			sourceWidth + edgeWidth(labelOnLeft ? undefined : label, action, false) > width &&
			fullEdge <= width
		) {
			sourceWidth = width;
			liveWidth = width;
		}
	}
	let rowWidth = sourceWidth;
	let sourceRows = 0;
	const rows: string[] = [];
	let border = baseBorder;
	let bg = spec.bg;
	// Content rows are padded to the inner width between one-cell rules: from 4 columns on they
	// take exactly their row's width and need no cutting or padding below.
	const narrowRule = visibleWidth(box.vertical) === 1;
	const contentExact = (): boolean => rowWidth >= 4 && narrowRule;
	let tag: string | undefined;
	const push = (row: string, fits = false): void => {
		const key = spec.band !== undefined && tag === spec.band ? "selectedBg" : bg;
		rows.push(fillRow(theme, key, fits ? row : padTo(truncate(row, rowWidth, ""), rowWidth)));
		rowTags?.push(tag);
	};
	const tone = (value: FrameTone | undefined): void => {
		border = value?.border ?? baseBorder;
		bg = value ? value.bg : spec.bg;
	};
	push(edgeRow(theme, rowWidth, box.topLeft, box.topRight, spec.head, border));
	const content = (line: string): void => {
		const wrapped = wrap(line.trimEnd(), Math.max(1, frameInner(rowWidth)));
		for (const part of wrapped.length > 0 ? wrapped : [""])
			push(frameRow(theme, rowWidth, part, border), contentExact());
	};
	spec.sections.forEach((section, index) => {
		tag = undefined;
		tone(section.tone);
		if (split && index === 1) {
			sourceRows = rows.length;
			rowWidth = liveWidth;
			if (liveWidth === sourceWidth) {
				push(edgeRow(theme, rowWidth, box.teeRight, box.teeLeft, section.label, border, section.action));
			} else {
				const left = edgeRow(
					theme,
					sourceWidth,
					box.teeRight,
					box.teeUp,
					labelOnLeft ? section.label : undefined,
					border,
					actionOnLeft ? section.action : undefined,
				);
				const right = edgeRow(
					theme,
					liveWidth - sourceWidth,
					"",
					box.topRight,
					dividerInBody || labelOnLeft ? undefined : section.label,
					border,
					dividerInBody || actionOnLeft ? undefined : section.action,
				);
				push(left + right);
				if (dividerInBody) {
					const label = labelOnLeft ? undefined : section.label;
					const action = actionOnLeft ? undefined : section.action;
					const gap = frameInner(rowWidth) - visibleWidth(label ?? "") - visibleWidth(action ?? "");
					if (action && gap >= (label ? 1 : 0)) content(`${label ?? ""}${" ".repeat(gap)}${action}`);
					else if (label) content(label);
				}
			}
		} else if (section.label) {
			push(edgeRow(theme, rowWidth, box.teeRight, box.teeLeft, section.label, border, section.action));
		} else if (section.separator && index > 0) {
			push(edgeRow(theme, rowWidth, box.teeRight, box.teeLeft, undefined, border));
		}
		section.lines.forEach((line, at) => {
			tag = section.tags?.[at];
			for (const part of line.split("\n")) content(part);
		});
		tag = undefined;
	});
	if (!split) sourceRows = rows.length;
	const foot = spec.foot;
	tone(spec.footTone);
	const footFits = foot === undefined || edgeWidth(foot) <= rowWidth;
	if (foot !== undefined && !footFits)
		for (const wrapped of wrap(foot, Math.max(1, frameInner(rowWidth))))
			push(frameRow(theme, rowWidth, wrapped, border), contentExact());
	push(
		edgeRow(theme, rowWidth, box.bottomLeft, box.bottomRight, footFits ? foot : undefined, border, spec.footAction),
	);
	return { rows, sourceRows, sourceWidth, liveWidth };
}

/** JSON body of a collapsed tool: one level of wide containers open, six rows. */
export const COLLAPSED_JSON: JsonLimits = { open: 1, rows: 6, scalar: 60 };
/** JSON body of an expanded tool, and a tool's args. */
export const EXPANDED_JSON: JsonLimits = { open: 5, rows: 200, scalar: 2000 };

/** The bracketed hint to expand tool output, dim. */
export function expandHint(theme: Theme): string {
	return theme.fg("dim", bracketed(theme, `${expandKeyLabel(theme)}: Expand`));
}

/** A hidden line count followed by the tool expansion hint, dim. */
export function moreLinesHint(theme: Theme, hidden: number): string {
	return `${theme.fg("dim", `… ${hidden} more lines `)}${expandHint(theme)}`;
}

/** A standalone failure with an error glyph and exactly one `Error:` prefix. */
export function standaloneErrorRows(cx: PaintContext, message: string): string[] {
	const theme = cx.theme;
	const cleaned =
		replaceTabs(sanitizeText(message))
			.trim()
			.replace(/^(?:Error:\s*)+/, "") || "Unknown error";
	return wrap(
		`${theme.fg("error", theme.symbols.symbol("status.error"))} ${theme.fg("error", `Error: ${cleaned}`)}`,
		cx.width,
	);
}

/** The status spinner frame at the terminal clock; still spinners draw the pending glyph. */
export function spinnerGlyph(cx: PaintContext): string {
	const theme = cx.theme;
	const frame = cx.reduceMotion || cx.spinnerInterval === 0 ? "" : spinnerFrame(cx);
	return frame || theme.fg("muted", theme.symbols.symbol("status.pending"));
}

/** Whether the tool is still working (its head animates). */
export function isActive(props: ToolProps): boolean {
	return props.status === "pending" || props.status === "running";
}

/** The head glyph of a tool: spinner while active, else a status glyph in its color. */
export function statusGlyph(node: UiNode, cx: PaintContext): string {
	const props = toolProps(node);
	const theme = cx.theme;
	if (isActive(props)) return spinnerGlyph(cx);
	if (props.tone === "info") return theme.fg("accent", theme.symbols.symbol("status.info"));
	switch (props.status) {
		case "error":
			return theme.fg("error", theme.symbols.symbol("status.error"));
		case "cancelled":
			return theme.fg("muted", theme.symbols.symbol("status.pending"));
		default:
			return theme.fg("success", theme.symbols.symbol("status.success"));
	}
}

/** Ms a running tool has been running at the terminal clock (its `age` when no start time is known). */
export function runningMs(props: ToolProps, cx: PaintContext): number {
	if (!isActive(props)) return props.took ?? 0;
	const startedAt = props.term?.startedAt;
	return startedAt === undefined ? (props.age ?? 0) : Math.max(0, cx.now() - startedAt);
}

/** A one-row status header: glyph, title, `: description`, `⟦badge⟧`, dim ` · `-joined meta. */
export interface StatusLine {
	readonly glyph?: string;
	readonly title: string;
	/** Title color (default `accent`). */
	readonly titleColor?: string;
	readonly description?: string;
	readonly badge?: { readonly label: string; readonly color: string };
	readonly meta?: readonly string[];
}

/** Newlines flattened so a header stays one row. */
function headerText(text: string): string {
	return text.replace(/\r\n?|\n/g, " ");
}

/** The styled status header row. */
export function statusLine(theme: Theme, line: StatusLine): string {
	const title = theme.fg(line.titleColor ?? "accent", headerText(line.title));
	let out = line.glyph ? `${line.glyph} ${title}` : title;
	if (line.description) out += `: ${theme.fg("muted", headerText(line.description))}`;
	if (line.badge) out += ` ${theme.fg(line.badge.color, bracketed(theme, headerText(line.badge.label)))}`;
	const meta = (line.meta ?? []).map(headerText).filter(part => part.trim().length > 0);
	if (meta.length > 0) out += ` ${theme.fg("dim", meta.join(theme.symbols.symbol("sep.dot")))}`;
	return out;
}

/** The glyph of theme icon `name` (e.g. from `opIcon`), the extension tool icon when the preset has none. */
export function toolIcon(theme: Theme, name: string): string {
	return theme.symbols.icon(name) || theme.symbols.icon("icon.extensionTool");
}

/** A status glyph by name, styled as tool headers draw it (`running` is the spinner). */
export function statusIcon(
	cx: PaintContext,
	icon: "success" | "error" | "warning" | "info" | "pending" | "running" | "aborted",
): string {
	const theme = cx.theme;
	const symbol = (key: string, color: string): string => theme.fg(color, theme.symbols.symbol(key));
	switch (icon) {
		case "success":
			return symbol("status.success", "success");
		case "error":
			return symbol("status.error", "error");
		case "warning":
			return symbol("status.warning", "warning");
		case "info":
			return symbol("status.info", "accent");
		case "pending":
			return symbol("status.pending", "muted");
		case "aborted":
			return symbol("status.aborted", "error");
		case "running":
			// A still spinner draws the running glyph.
			return cx.spinnerInterval === 0 ? symbol("status.running", "accent") : spinnerGlyph(cx);
	}
}

/**
 * A stable Output divider, named for the pipe or file the section shows instead (`source`); only the
 * running stage follows the spinner clock.
 */
export function outputStageLabel(cx: PaintContext, stage?: RunState, source = "Output"): string {
	const theme = cx.theme;
	const output = theme.fg("toolTitle", source);
	if (!stage) return output;
	const dot = theme.symbols.symbol("sep.dot");
	switch (stage) {
		case "running":
			return `${output}${dot}${statusIcon(cx, "running")} Running`;
		case "background":
			return `${output}${dot}${theme.fg("muted", "Backgrounded")}`;
		case "done":
			return `${output}${dot}${statusIcon(cx, "success")}`;
		case "failed":
			return `${output}${dot}${statusIcon(cx, "error")} failed`;
		case "timed-out":
			return `${output}${dot}${statusIcon(cx, "warning")} timed out`;
		case "cancelled":
			return `${output}${dot}${statusIcon(cx, "aborted")} Cancelled`;
	}
}

/**
 * A collapsed shell command: keep its first row and the streaming tail within
 * `max` rows. The omission marker is one row even at a narrow viewport width.
 */
export function capCommandLines(theme: Theme, lines: readonly string[], max: number, width: number): string[] {
	if (lines.length <= max) return [...lines];
	const head = max >= 3 ? lines.slice(0, 1) : [];
	const tail = Math.max(0, max - head.length - 1);
	const shown = head.length + tail;
	return [...head, earlierLinesHint(theme, lines.length - shown, shown, width), ...(tail ? lines.slice(-tail) : [])];
}

/** A collapsed preview: at most `max` rows, the end kept behind one row naming the clipped count. */
export function capLines(theme: Theme, lines: readonly string[], max: number, width = Infinity): string[] {
	if (lines.length <= max) return [...lines];
	const visible = max <= 1 ? [] : lines.slice(lines.length - (max - 1));
	return [earlierLinesHint(theme, lines.length - visible.length, visible.length, width), ...visible];
}

/** Counts for the portion hidden above and kept in a tail preview. */
export function formatEarlierLines(hidden: number, shown: number): string {
	return `… (${hidden} earlier ${pluralize("line", hidden)}, showing ${shown} of ${hidden + shown})`;
}

function earlierLinesHint(theme: Theme, hidden: number, shown: number, width: number): string {
	return truncate(`${theme.fg("dim", formatEarlierLines(hidden, shown))} ${expandHint(theme)}`, Math.max(0, width));
}

/**
 * The tail of an output pane at `width`: lines wrapped, the last `limit`
 * rows kept below the hidden line count and the tool expansion hint.
 */
export function tailRows(theme: Theme, lines: readonly string[], limit: number, width: number): string[] {
	limit = Math.max(0, limit);
	const columns = Math.max(1, width);
	const shown: string[] = [];
	let hidden = 0;
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i]!;
		const remaining = limit - shown.length;
		if (!remaining && visibleWidth(line) <= columns) {
			hidden++;
			continue;
		}

		const wrapped = wrap(line, columns);
		const first = Math.max(0, wrapped.length - remaining);
		hidden += first;
		for (let j = wrapped.length - 1; j >= first; j--) shown.push(wrapped[j]!);
	}
	if (hidden) shown.push(earlierLinesHint(theme, hidden, shown.length, columns));
	return shown.reverse();
}

/** `⟦text⟧` with the theme's brackets. */
export function bracketed(theme: Theme, text: string): string {
	return `${theme.symbols.symbol("format.bracketLeft")}${text}${theme.symbols.symbol("format.bracketRight")}`;
}

/** Collapsed command/code previews show at most this many rows (the viewport tail window). */
export const PREVIEW_WINDOW_ROWS = 20;

/** Room for tool content after the editor, status and other card sections. */
export function viewportBodyRows(cx: PaintContext): number {
	return cx.viewportRows === undefined ? PREVIEW_WINDOW_ROWS : cx.viewportRows - 20;
}

/** Short tail window for mutable command, code and diff previews. */
export function viewportPreviewRows(cx: PaintContext, ceiling = 16): number {
	return Math.min(ceiling, Math.max(6, viewportBodyRows(cx)));
}

/** `content` wrapped beside `prefix` (first row) and `continuation` (later rows). */
export function hangingWrap(prefix: string, continuation: string, content: string, width: number): string[] {
	const lead = Math.max(visibleWidth(prefix), visibleWidth(continuation));
	if (width <= lead) return wrap(prefix + content, width);
	return wrap(content, width - lead).map((row, index) => `${index === 0 ? prefix : continuation}${row}`);
}

/** `lines` capped at `limit` under a dim `… N more lines` row (indented). */
export function capMoreLines(theme: Theme, lines: readonly string[], limit: number, indent: string): string[] {
	if (lines.length <= limit) return [...lines];
	const hidden = lines.length - limit;
	return [
		...lines.slice(0, limit),
		`${indent}${theme.fg("dim", `… ${hidden} more ${hidden === 1 ? "line" : "lines"}`)}`,
	];
}

/** Background of a framed card's tint by outcome. */
export function outcomeBg(outcome: "pending" | "running" | "success" | "warning" | "error"): string {
	return outcome === "success" ? "toolSuccessBg" : outcome === "error" ? "toolErrorBg" : "toolPendingBg";
}
