/**
 * `edit` (and apply_patch): per file a rounded card without inner padding
 * (the diff gutter pads), headed `✎ Edit: icon path (+N more)`, with
 * the preview label or change stats in the footer. The live preview
 * keeps the newest rows in view; a collapsed result keeps its changes
 * with a little context and an overflow note. Multiple result cards
 * stack without a blank row between files.
 *
 * Everything comes from the presenter's `term.edit` (see `EditTerm`).
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import type { Block, PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { renderDiff, wrapDiffRow } from "@oh-my-pi/pi-tui/text/diff";
import { languageFromPath } from "@oh-my-pi/pi-tui/text/lang";
import { shortenHome } from "@oh-my-pi/pi-tui/text/sanitize";
import { padTo, replaceTabs, truncate, truncateMiddle, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { countNewlines, sanitizeText } from "@oh-my-pi/pi-utils";
import type { PerFileDiffPreview } from "../../../tools/details/edit";
import type { EditBodyPart, EditCard, EditTerm } from "../../tools/edit";
import { displayPath } from "../../tools/file-common";
import { shortenEmbeddedPaths } from "../../../utils/render-utils";
import { diagnosticsRows, fileLink } from "./file-common";
import { edgeRow, expandHint, formatEarlierLines, spinnerGlyph, viewportBodyRows, viewportPreviewRows } from "./frame";
import { defineToolLook, toolProps } from "./look";

/** Changed hunks a collapsed diff keeps. */
const COLLAPSED_HUNKS = 8;
/** Finished diffs show at least this many rows, more on tall terminals. */
const COLLAPSED_LINES = 40;
const STREAM_ROWS = 12;
/** Replacement-text lines a call previews, and the cells each keeps. */
const TEXT_LINES = 6;
const TEXT_WIDTH = 80;

// ─── Collapsed diff ─────────────────────────────────────────────────────────

interface Segment {
	readonly lines: string[];
	readonly change: boolean;
	readonly gap: boolean;
}

/** Runs of changed rows, context rows and gaps (blank or `...` rows). */
function segments(lines: readonly string[]): Segment[] {
	const out: Segment[] = [];
	let current: Segment | undefined;
	for (const line of lines) {
		const change = line.startsWith("+") || line.startsWith("-");
		if (line.trimStart().startsWith("...") || line.trim().length === 0) {
			if (current) out.push(current);
			out.push({ lines: [line], change: false, gap: true });
			current = undefined;
		} else if (!current || current.change !== change) {
			if (current) out.push(current);
			current = { lines: [line], change, gap: false };
		} else current.lines.push(line);
	}
	if (current) out.push(current);
	return out;
}

/** Changed runs of a diff (a run is a maximal block of `+`/`-` rows). */
function changeRuns(lines: readonly string[]): number {
	let runs = 0;
	let inRun = false;
	for (const line of lines) {
		const change = line.startsWith("+") || line.startsWith("-");
		if (change && !inRun) runs++;
		inRun = change;
	}
	return runs;
}

/**
 * A diff cut to `maxHunks` changed runs and about `maxLines` rows: every
 * changed row kept while they fit, the context between them shared out in
 * proportion (a long run keeps its ends around a blank gap, or the rows
 * next to the change).
 */
function trimDiff(
	diff: string,
	maxHunks: number,
	maxLines: number,
): { text: string; hiddenHunks: number; hiddenLines: number } {
	const lines = diff ? diff.split("\n") : [];
	const hunks = changeRuns(lines);
	if (lines.length <= maxLines && hunks <= maxHunks) return { text: diff, hiddenHunks: 0, hiddenLines: 0 };
	const segs = segments(lines);
	const changed = segs.filter(seg => seg.change).reduce((sum, seg) => sum + seg.lines.length, 0);
	const kept: string[] = [];
	let keptHunks = 0;
	if (changed > maxLines) {
		for (const seg of segs) {
			if (kept.length >= maxLines) break;
			if (seg.change) {
				if (keptHunks >= maxHunks) break;
				keptHunks++;
			}
			kept.push(...seg.lines.slice(0, maxLines - kept.length));
		}
		return {
			text: kept.join("\n"),
			hiddenHunks: Math.max(0, hunks - keptHunks),
			hiddenLines: Math.max(0, lines.length - kept.length),
		};
	}
	const budget = maxLines - changed;
	const context = segs.filter(seg => !seg.change).reduce((sum, seg) => sum + seg.lines.length, 0);
	let source = 0;
	if (context <= budget) {
		for (const seg of segs) {
			if (seg.change) {
				if (keptHunks >= maxHunks) break;
				keptHunks++;
			}
			kept.push(...seg.lines);
			source += seg.lines.length;
		}
	} else {
		const ratio = context > 0 ? budget / context : 0;
		let remaining = budget;
		for (let i = 0; i < segs.length; i++) {
			const seg = segs[i]!;
			if (seg.change) {
				if (keptHunks >= maxHunks) break;
				keptHunks++;
				kept.push(...seg.lines);
				source += seg.lines.length;
				continue;
			}
			if (remaining <= 0) continue;
			const allowed = Math.min(remaining, Math.max(1, Math.floor(seg.lines.length * ratio)));
			const start = kept.length;
			let added: number;
			if (seg.gap || seg.lines.length <= allowed) {
				for (let j = 0; j < allowed; j++) kept.push(seg.lines[j]!);
				added = allowed;
			} else {
				const before = segs[i + 1]?.change;
				const after = segs[i - 1]?.change;
				if (before && after) {
					if (allowed >= 3) {
						const shown = allowed - 1;
						const head = Math.ceil(shown / 2);
						kept.push(...seg.lines.slice(0, head), "");
						if (shown - head > 0) kept.push(...seg.lines.slice(-(shown - head)));
						added = shown;
					} else {
						const head = Math.ceil(allowed / 2);
						kept.push(...seg.lines.slice(0, head));
						if (allowed - head > 0) kept.push(...seg.lines.slice(-(allowed - head)));
						added = allowed;
					}
				} else if (before) {
					kept.push(...seg.lines.slice(-allowed));
					added = allowed;
				} else if (after) {
					kept.push(...seg.lines.slice(0, allowed));
					added = allowed;
				} else {
					added = Math.min(allowed, 2);
					kept.push(...seg.lines.slice(0, added));
				}
			}
			source += added;
			remaining -= kept.length - start;
		}
	}
	return {
		text: kept.join("\n"),
		hiddenHunks: Math.max(0, hunks - keptHunks),
		hiddenLines: Math.max(0, lines.length - source),
	};
}

/** A result's diff rows: whole when expanded, else trimmed to the collapsed budget. */
function diffRows(
	theme: Theme,
	diff: string,
	path: string,
	expanded: boolean,
	inner: number,
	budget: number,
): string[] {
	if (expanded) return renderDiff(diff, { theme, path }).flatMap(row => wrapDiffRow(row, inner));
	const trimmed = trimDiff(diff, COLLAPSED_HUNKS, budget);
	const rendered = renderDiff(trimmed.text, { theme, path });
	const rows: string[] = [];
	let complete = 0;
	for (const line of rendered) {
		const wrapped = wrapDiffRow(line, inner);
		const room = budget - rows.length;
		if (wrapped.length <= room) {
			rows.push(...wrapped);
			complete++;
			continue;
		}
		if (room > 0) rows.push(...wrapped.slice(0, room));
		break;
	}
	const hiddenLines = trimmed.hiddenLines + rendered.length - complete;
	if (trimmed.hiddenHunks > 0 || hiddenLines > 0) {
		const remainder = [
			trimmed.hiddenHunks > 0 ? `${trimmed.hiddenHunks} more hunks` : undefined,
			hiddenLines > 0 ? `${hiddenLines} more lines` : undefined,
		].filter(Boolean);
		// The old renderer opened its color on the row before, so the note itself reads plain.
		rows.push(`… (${remainder.join(", ")}) ${expandHint(theme)}`);
	}
	return rows;
}

// ─── Streamed previews ──────────────────────────────────────────────────────

const NUMBERED = /^([+\-\s]\s*(\d+)[|│])(.*)$/s;
const NUMBERED_LEGACY = /^([+\-\s]\s*(\d+)\s)(.*)$/s;

/** Rows a raw diff line takes once drawn with its gutter at `inner` cells. */
function streamLineRows(line: string, inner: number): number {
	const numbered = NUMBERED.exec(line) ?? NUMBERED_LEGACY.exec(line);
	if (!numbered) return Math.max(1, wrap(replaceTabs(line), inner).length);
	const gutter = Math.max(visibleWidth(numbered[1]!), Math.max(3, numbered[2]!.length) + 2);
	return Math.max(1, wrap(replaceTabs(numbered[3] ?? ""), Math.max(1, inner - gutter)).length);
}

/** Start of the newest logical lines that are likely to fit, without allocating rows for the prefix. */
function streamStart(diff: string, first: number, end: number, inner: number, budget: number): number {
	let start = end;
	let rows = 0;
	while (start > first && rows < budget) {
		const next = Math.max(first, diff.lastIndexOf("\n", start - 1) + 1);
		rows += streamLineRows(diff.slice(next, start), inner);
		if (next === first || rows >= budget) return next;
		start = next - 1;
	}
	return first;
}

function streamRows(state: PaintState, diff: string, path: string, inner: number, room = Infinity): string[] {
	if (room <= 0) return [];
	let end = diff.length;
	while (end > 0 && diff.charCodeAt(end - 1) === 10) end--;
	let first = 0;
	while (first < end && diff.charCodeAt(first) === 10) first++;
	if (first === end) return [];
	const theme = state.cx.theme;
	const budget = Math.min(state.streamBudget, room);
	const start = Number.isFinite(budget) ? streamStart(diff, first, end, inner, budget) : first;
	const lines = renderDiff(diff.slice(start, end), { theme, path });
	let hidden = start === first ? 0 : countNewlines(diff.slice(first, start));
	const rows: string[] = [];
	let shown = 0;
	for (let i = lines.length - 1; i >= 0; i--) {
		const wrapped = wrapDiffRow(lines[i]!, inner);
		// In a real allocation the marker uses one row, unless that would displace the whole diff.
		const marker = room > 1 && (hidden > 0 || i > 0) ? 1 : 0;
		const available = Math.min(budget, room - marker) - rows.length;
		if (available <= 0 || (wrapped.length > available && shown > 0)) {
			hidden += i + 1;
			break;
		}
		for (let j = wrapped.length - 1, start = Math.max(0, wrapped.length - available); j >= start; j--)
			rows.push(wrapped[j]!);
		shown++;
	}
	rows.reverse();
	if (hidden > 0 && rows.length < room) {
		const marker = `${formatEarlierLines(hidden, shown)}${state.expanded ? "" : ` ${expandHint(theme)}`}`;
		rows.unshift(theme.fg("dim", truncate(marker, inner)));
	}
	return rows;
}

function filePreviewRows(
	state: PaintState,
	files: readonly PerFileDiffPreview[],
	inner: number,
	room: number,
): string[] {
	const theme = state.cx.theme;
	const heading = (path: string, index = 0) =>
		theme.fg("dim", truncate(`── ${headPath(path)}${index > 0 ? ` · +${index} earlier` : ""} ──`, inner));
	const body = (file: PerFileDiffPreview, budget = Infinity) => {
		const message = file.error || file.notice;
		return message
			? wrap(
					theme.fg(file.error ? "error" : "dim", shortenEmbeddedPaths(replaceTabs(sanitizeText(message)))),
					inner,
				).slice(-budget)
			: streamRows(state, file.diff ?? "", file.path, inner, budget);
	};
	const hasBody = (file: PerFileDiffPreview): boolean => Boolean(file.diff || file.error || file.notice);
	const rows: string[] = [];
	for (const file of files) {
		if (!hasBody(file)) continue;
		rows.push(heading(file.path), ...body(file));
		if (rows.length > room) {
			const index = files.findLastIndex(hasBody);
			const latest = files[index]!;
			return room <= 1 ? [heading(latest.path, index)] : [heading(latest.path, index), ...body(latest, room - 1)];
		}
	}
	return rows;
}

/** Replacement text: its first lines, each cut to {@link TEXT_WIDTH} cells, then `… N more lines`; trailing blank lines dropped. */
function textRows(theme: Theme, text: string): string[] {
	const lines = sanitizeText(text).split("\n");
	const rows = ["", ""];
	for (const line of lines.slice(0, TEXT_LINES))
		rows.push(theme.fg("toolOutput", truncate(replaceTabs(line), TEXT_WIDTH)));
	if (lines.length > TEXT_LINES) rows.push(theme.fg("dim", `… ${lines.length - TEXT_LINES} more lines`));
	while (rows.length > 0 && visibleWidth(rows[rows.length - 1]!) === 0) rows.pop();
	return rows;
}

// ─── Cards ──────────────────────────────────────────────────────────────────

/** A path as edit heads show it, middle-cut to `max` cells. */
function headPath(path: string, max?: number): string {
	const shown = replaceTabs(shortenHome(displayPath(sanitizeText(path))));
	return max === undefined ? shown : truncateMiddle(shown, Math.max(0, Math.floor(max)));
}

interface PaintState {
	readonly cx: PaintContext;
	readonly expanded: boolean;
	readonly spinning: boolean;
	readonly streamBudget: number;
	readonly resultBudget: number;
}

function headGlyph(state: PaintState, icon: EditCard["icon"]): string {
	const theme = state.cx.theme;
	const symbol = (key: string, color: string): string => theme.fg(color, theme.symbols.symbol(key));
	switch (icon) {
		case "spin":
			return state.spinning && state.cx.spinnerInterval > 0 ? spinnerGlyph(state.cx) : "";
		case "pending":
			return symbol("status.pending", "muted");
		case "error":
			return symbol("status.error", "error");
		case "success":
			return symbol("status.success", "success");
		case "edit":
			return symbol("tool.edit", "accent");
		case "delete":
			return symbol("tool.delete", "accent");
		case "move":
			return symbol("tool.move", "accent");
	}
}

/** `glyph Title: icon path → rename` plus a file-count suffix, with middle-cut paths. */
function headRow(state: PaintState, card: EditCard, width: number): string {
	const theme = state.cx.theme;
	const glyph = headGlyph(state, card.icon);
	const suffix = card.more ? theme.fg("dim", ` (+${card.more} more)`) : "";
	const build = (max?: number): { text: string; pathWidth: number } => {
		const icon = theme.fg("muted", theme.symbols.langIcon(languageFromPath(card.path) ?? "text"));
		const primary = card.path ? headPath(card.path, max) : "…";
		let paths = card.path
			? fileLink(state.cx, theme.fg("accent", primary), card.link?.path, card.link?.line)
			: theme.fg("toolOutput", primary);
		let pathWidth = visibleWidth(primary);
		if (card.rename !== undefined) {
			const rename = headPath(card.rename, max);
			paths += ` ${theme.fg("dim", "→")} ${fileLink(state.cx, theme.fg("accent", rename), card.link?.rename)}`;
			pathWidth += visibleWidth(rename);
		}
		const title = `${theme.fg("accent", card.title)}: ${theme.fg("muted", `${icon} ${paths}`)}`;
		return { text: `${glyph ? `${glyph} ` : ""}${title}${suffix}`, pathWidth };
	};
	const head = build();
	// The top edge leaves `╭─── ` and ` ╮`.
	const overflow = visibleWidth(head.text) - Math.max(0, width - 7);
	if (overflow <= 0 || head.pathWidth <= 1) return head.text;
	const count = Math.max(1, (card.path ? 1 : 0) + (card.rename !== undefined ? 1 : 0));
	return build(Math.max(1, Math.floor((head.pathWidth - overflow) / count))).text;
}

function partRows(state: PaintState, part: EditBodyPart, inner: number, width: number, room: number): string[] {
	const theme = state.cx.theme;
	switch (part.k) {
		case "stream":
			return streamRows(state, part.diff, part.path, inner, room);
		case "files":
			return filePreviewRows(state, part.files, inner, room);
		case "text":
			return textRows(theme, part.text);
		case "raw":
			return part.text.split("\n");
		case "diff":
			return diffRows(theme, part.diff, part.path, state.expanded, inner, state.resultBudget);
		case "error":
			// Only the first line takes the error color (the old renderer colored the text before splitting it).
			return shortenEmbeddedPaths(replaceTabs(part.text))
				.split("\n")
				.map((line, index) => (index === 0 ? theme.fg("error", line) : line));
		case "patchError":
			return [theme.fg("error", truncate(shortenEmbeddedPaths(replaceTabs(part.text)), Math.max(1, width - 2)))];
		case "note":
			return [theme.fg("dim", part.text)];
		case "diagnostics":
			return [
				"",
				...diagnosticsRows(theme, part.diagnostics, state.expanded, file =>
					theme.symbols.langIcon(languageFromPath(file)),
				),
			];
	}
}

/** A row as wide as its card, filled with a background that survives the row's own resets. */
function fillRow(theme: Theme, key: string, row: string): string {
	const fill = (theme as { bgFill?: (color: string, text: string) => string }).bgFill;
	return fill ? fill.call(theme, key, row) : theme.bg(key, row);
}

const PHASE_BG: Record<EditCard["phase"], string> = {
	pending: "toolPendingBg",
	partial: "toolPendingBg",
	success: "toolSuccessBg",
	error: "toolErrorBg",
};

function cardRows(state: PaintState, card: EditCard, width: number, room = Infinity): string[] {
	const theme = state.cx.theme;
	const head = headRow(state, card, width);
	if (card.kind === "inline") return [truncate(head, width)];
	const inner = Math.max(1, width - 2);
	const lines: string[] = [];
	for (const part of card.body) lines.push(...partRows(state, part, inner, width, room - 2));
	while (lines.length > 0 && lines[0]!.trim() === "") lines.shift();
	const border = card.phase === "error" ? "error" : "borderMuted";
	const box = theme.symbols.box;
	const v = theme.fg(border, box.vertical);
	const bg = PHASE_BG[card.phase];
	// Body rows are the inner width between one-cell rules: exactly `width`, nothing to cut or pad.
	const bodyExact = width >= 3 && visibleWidth(box.vertical) === 1;
	const edge = (row: string): string => fillRow(theme, bg, padTo(truncate(row, width, ""), width));
	const rows = [edge(edgeRow(theme, width, box.topLeft, box.topRight, head, border))];
	for (const line of lines) {
		for (const row of line === "" ? [""] : wrapDiffRow(line, inner)) {
			const body = `${v}${padTo(truncate(row, inner), inner)}${v}`;
			rows.push(bodyExact ? fillRow(theme, bg, body) : edge(body));
		}
	}
	rows.push(edge(edgeRow(theme, width, box.bottomLeft, box.bottomRight, footerText(theme, card), border)));
	return rows;
}

function footerText(theme: Theme, card: EditCard): string | undefined {
	if (card.footer) return theme.fg("dim", card.footer);
	const stats = card.stats;
	if (!stats || (stats.added === 0 && stats.removed === 0)) return undefined;
	const parts: string[] = [];
	if (stats.added > 0) parts.push(theme.fg("toolDiffAdded", `+${stats.added}`));
	if (stats.removed > 0) parts.push(theme.fg("toolDiffRemoved", `-${stats.removed}`));
	return parts.join(theme.fg("dim", "/"));
}

function paintEdit(node: UiNode, cx: PaintContext, edit: EditTerm, room = Infinity): Block {
	const props = toolProps(node);
	// Native cards open their streaming body by default; only the actual expand state widens its TTY window.
	const expanded = props.term?.expanded === true;
	const available = viewportPreviewRows(cx, Infinity);
	const state: PaintState = {
		cx,
		expanded,
		spinning: props.term?.spinning === true && props.status !== "cancelled",
		streamBudget: expanded ? (edit.previewSettled ? Infinity : available) : Math.min(STREAM_ROWS, available),
		resultBudget: Math.max(COLLAPSED_LINES, viewportBodyRows(cx)),
	};
	const width = cx.width;
	const rows: string[] = [];
	for (const card of edit.cards) rows.push(...cardRows(state, card, width, room));
	const pending = edit.pending ?? 0;
	if (pending > 0) {
		const theme = cx.theme;
		const glyph = state.spinning && cx.spinnerInterval > 0 ? `${spinnerGlyph(cx)} ` : "";
		rows.push(
			truncate(
				`${glyph}${theme.fg("accent", "Edit")}: ${theme.fg("muted", theme.fg("dim", `${pending} more file${pending > 1 ? "s" : ""} pending…`))}`,
				width,
			),
		);
	}
	return { rows };
}

function editTerm(node: UiNode): EditTerm | undefined {
	return toolProps(node).term?.edit as EditTerm | undefined;
}

defineToolLook("edit", {
	paint(node, cx) {
		const edit = editTerm(node);
		return edit ? paintEdit(node, cx, edit) : { rows: [] };
	},
	viewport(node, cx) {
		const edit = editTerm(node);
		const card = edit?.cards[0];
		const part = card?.body[0];
		const room = cx.height ?? 0;
		if (!edit || edit.cards.length !== 1 || card?.body.length !== 1) return undefined;
		if (part?.k !== "stream" && part?.k !== "files") return undefined;
		if (room < 3) {
			const { theme, width } = cx;
			const text = `${theme.fg("accent", card.title)}: ${headPath(card.path)}`;
			return { rows: room > 0 ? [truncate(text, width)] : [] };
		}
		return paintEdit(node, cx, edit, room);
	},
	margin: true,
	animated: true,
});
