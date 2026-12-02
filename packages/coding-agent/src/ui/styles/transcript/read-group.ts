/**
 * `read-group`: a run of reads. No read yet: ` • Read`. One row: ` ✔ Read
 * src/a.ts:1-20` (status glyph, accent path) with its usage indented under
 * it. Several: ` • Read (2)` over a branch tree of rows (dim directory, file
 * name in the file color, muted selectors, a status glyph unless it
 * succeeded) with each request's usage under its last row. Content previews
 * precede the mutable summary. The terminal may publish a leading run of
 * finished previews, but never the summary or the usage rows with them.
 * Reads {@link ReadGroupTerm}.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import type { Block, PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { languageFromPath } from "@oh-my-pi/pi-tui/text/lang";
import { renderMarkdown } from "@oh-my-pi/pi-tui/text/markdown/index";
import { truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import {
	READ_PREVIEW_LINES,
	type ReadGroupTerm,
	type ReadStatus,
	type ReadTermPreview,
	type ReadTermRow,
} from "../../transcript/read-group";
import { codeCellRows, markdownCellRows } from "../tools/code-cell";
import { fileLink, webLink } from "../tools/file-common";
import { frameInner, hangingWrap, statusIcon, viewportBodyRows } from "../tools/frame";
import { defineToolLook, toolProps } from "../tools/look";
import { pathText } from "../tools/search";

function bold(text: string): string {
	return `\x1b[1m${text}\x1b[22m`;
}

function glyph(cx: PaintContext, status: ReadStatus): string {
	return statusIcon(cx, status === "success" ? "success" : status);
}

/** A row's path linked to its file (at its first selected line) or web URL. */
function link(cx: PaintContext, row: ReadTermRow, text: string): string {
	if (row.link?.file) return fileLink(cx, text, row.link.file, row.link.line);
	return webLink(cx, text, row.link?.url);
}

/** A head path: accent path and selectors, then the dim correction and the conflict warning. */
function headPath(cx: PaintContext, row: ReadTermRow): string {
	const theme = cx.theme;
	let out = row.path ? link(cx, row, theme.fg("accent", row.path)) : theme.fg("toolOutput", "…");
	if (row.selectors) out += theme.fg("accent", row.selectors);
	return out + notes(cx, row);
}

/** A tree row's path: dim directory, the name in the file color (a URL whole), muted selectors. */
function rowPath(cx: PaintContext, row: ReadTermRow): string {
	const theme = cx.theme;
	let out = row.path
		? link(cx, row, row.url ? theme.fg("customMessageLabel", row.path) : pathText(theme, row.path))
		: theme.fg("toolOutput", "…");
	if (row.selectors) out += theme.fg("muted", row.selectors);
	return out + notes(cx, row);
}

function notes(cx: PaintContext, row: ReadTermRow): string {
	const theme = cx.theme;
	let out = "";
	if (row.correctedFrom) out += theme.fg("dim", ` (corrected from ${row.correctedFrom})`);
	if (row.conflicts)
		out += ` ${theme.fg("warning", `(⚠ ${row.conflicts} conflict${row.conflicts === 1 ? "" : "s"})`)}`;
	return out;
}

function title(cx: PaintContext): string {
	return cx.theme.fg("toolTitle", bold("Read"));
}

/** Frame, title and elision hint space reserved for each folded preview. */
const PREVIEW_CHROME_ROWS = 4;

function previewRows(cx: PaintContext, preview: ReadTermPreview, width: number, budget: number): string[] {
	const theme = cx.theme;
	const head = preview.head.path ? `Read ${headPath(cx, preview.head)}` : "Read";
	const status = preview.status === "success" ? "complete" : preview.status;
	budget = preview.budget ?? budget;
	return preview.markdown
		? markdownCellRows(
				cx,
				{
					rendered: preview.text.trim() ? renderMarkdown(preview.text, frameInner(width), { theme }) : [],
					title: head,
					status,
					expanded: preview.expanded,
					contentMaxLines: budget,
				},
				width,
			)
		: codeCellRows(
				cx,
				{
					code: preview.text,
					language: languageFromPath(preview.path),
					title: head,
					status,
					expanded: preview.expanded,
					...(preview.expanded ? {} : { codeMaxLines: budget }),
					...(preview.startLine !== undefined ? { codeStartLine: preview.startLine } : {}),
					...(preview.lineNumbers ? { codeLineNumbers: preview.lineNumbers } : {}),
				},
				width,
			);
}

function paintReadGroup(node: UiNode, cx: PaintContext): Block {
	const term = toolProps(node).term as unknown as ReadGroupTerm;
	const theme = cx.theme;
	const width = cx.width;
	if (term.presented) {
		const compact = term.presented;
		const mark = compact.status === "success" ? theme.fg("dim", "•") : glyph(cx, compact.status);
		const label = compact.label ?? `${title(cx)}${compact.path ? theme.fg("muted", ` ${compact.path}`) : ""}`;
		return {
			rows: [truncate(`${mark} ${label}`, width), ...compact.rows.map(row => truncate(`  ${row}`, width))],
		};
	}
	const bullet = theme.symbols.symbol("format.bullet");
	const previews = term.previews ?? [];
	const folded = previews.reduce((count, entry) => count + (entry.expanded ? 0 : 1), 0);
	const budget =
		folded > 0 && cx.viewportRows !== undefined
			? Math.max(READ_PREVIEW_LINES, Math.floor(viewportBodyRows(cx) / folded) - PREVIEW_CHROME_ROWS)
			: READ_PREVIEW_LINES;
	const rows: string[] = [];
	const publishable: { readonly start: number; readonly preview: ReadTermPreview }[] = [];
	let stable = 0;
	for (const [index, preview] of previews.entries()) {
		const start = rows.length;
		rows.push(...previewRows(cx, preview, width, budget));
		if (index >= (term.stablePreviews ?? 0)) continue;
		stable = rows.length;
		if (preview.budget === undefined && rows.length > start) publishable.push({ start, preview });
	}
	const summary: string[] = [];
	if (!term.count) summary.push(...wrap(` ${bullet} ${title(cx)}`, width));
	else if (term.single) {
		const single = term.single;
		summary.push(...wrap(` ${glyph(cx, single.status)} ${title(cx)} ${headPath(cx, single)}`.trimEnd(), width));
		for (const usage of single.usage) summary.push(...wrap(theme.fg("dim", `   ${usage}`), width));
	} else if (term.count > 1 || (term.tree?.length ?? 0) > 0) {
		summary.push(...wrap(` ${bullet} ${title(cx)}${theme.fg("dim", ` (${term.count})`)}`, width));
		appendTree(summary, cx, term.tree ?? []);
	}
	for (const usage of term.previewUsage ?? [])
		summary.push("", ...wrap(theme.fg("dim", usage), Math.max(1, width - 6)).map(row => `   ${row}`));
	// With no stable head already in history, an allocated view keeps the group header and
	// recent summary rows rather than replacing an oversized group with a generic tool label.
	const allocation = cx.height;
	if (
		allocation !== undefined &&
		term.count !== undefined &&
		term.count > 1 &&
		rows.length + summary.length > allocation
	) {
		const head = summary[0];
		if (!head || allocation <= 0) return { rows: [] };
		const keep = Math.max(0, allocation - 2);
		const tail = keep > 0 ? summary.slice(-keep) : [];
		const hidden = summary.length - tail.length - 1;
		if (hidden <= 0) return { rows: summary };
		const hint = theme.fg("dim", `… ${hidden} more ${hidden === 1 ? "line" : "lines"}`);
		return { rows: allocation === 1 ? [head] : [head, truncate(hint, width), ...tail] };
	}
	return {
		rows: [...rows, ...summary],
		...(stable > 0 ? { stable } : {}),
		...(term.publish && publishable.length > 0
			? {
					onPublish: (count: number) => {
						const written = publishable.filter(item => item.start < count).map(item => item.preview);
						if (written.length > 0) term.publish?.(written, budget);
					},
				}
			: {}),
	};
}

function appendTree(rows: string[], cx: PaintContext, tree: readonly ReadTermRow[]): void {
	const theme = cx.theme;
	const width = cx.width;
	const branch = theme.symbols.symbol("tree.branch");
	const last = theme.symbols.symbol("tree.last");
	const vertical = theme.symbols.symbol("tree.vertical");
	tree.forEach((row, index) => {
		const end = index === tree.length - 1;
		const connector = end ? last : branch;
		const continuation = end
			? " ".repeat(visibleWidth(connector))
			: `${vertical}${" ".repeat(Math.max(0, visibleWidth(connector) - visibleWidth(vertical)))}`;
		const status = row.status === "success" ? "" : `${glyph(cx, row.status)} `;
		rows.push(
			...hangingWrap(
				`   ${theme.fg("dim", connector)} `,
				`   ${continuation} `,
				`${status}${rowPath(cx, row)}`,
				width,
			),
		);
		for (const usage of row.usage) rows.push(...wrap(theme.fg("dim", `   ${continuation} ${usage}`), width));
	});
}

defineToolLook("read-group", { paint: paintReadGroup, viewport: paintReadGroup, animated: true });
