/**
 * A run of reads with a shared path style and an indented summary tree.
 * Code and Markdown previews precede the mutable summary. Finished
 * previews may enter history; usage stays with the summary until settled.
 * Reads {@link ReadGroupTerm}.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import type { Block, PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { languageFromPath } from "@oh-my-pi/pi-tui/text/lang";
import { renderMarkdown } from "@oh-my-pi/pi-tui/text/markdown/index";
import { truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import { styledText } from "@oh-my-pi/pi-tui/term/painters/layout";
import { terminalPaddingX } from "../terminal-padding";
import {
	READ_PREVIEW_LINES,
	type ReadGroupTerm,
	type ReadStatus,
	type ReadTermPreview,
	type ReadTermRow,
} from "../../transcript/read-group";
import { paintPresenterRows } from "../figures/presented";
import { recentActivityRow } from "../pickers/agent-hub";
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

/** A read's path: dim directory, the name in the file color (a URL whole), muted selectors, then the notes. */
function readPath(cx: PaintContext, row: ReadTermRow): string {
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
		out += ` ${theme.fg("warning", `(${theme.symbols.symbol("status.warning")} ${row.conflicts} conflict${row.conflicts === 1 ? "" : "s"})`)}`;
	return out;
}

function title(cx: PaintContext): string {
	return cx.theme.fg("toolTitle", bold("Read"));
}

/** Frame, title and elision hint space reserved for each folded preview. */
const PREVIEW_CHROME_ROWS = 4;

function previewRows(cx: PaintContext, preview: ReadTermPreview, width: number, budget: number): string[] {
	const theme = cx.theme;
	const head = preview.head.path ? `Read ${readPath(cx, preview.head)}` : "Read";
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
		if (compact.activityLine) return { rows: [recentActivityRow(theme, compact.activityLine, width)] };
		const mark = compact.status === "success" ? theme.fg("dim", "•") : glyph(cx, compact.status);
		const label =
			compact.label !== undefined
				? styledText(theme, compact.label)
				: `${title(cx)}${compact.path ? theme.fg("muted", ` ${compact.path}`) : ""}`;
		return { rows: [truncate(`${mark} ${label}`, width), ...paintPresenterRows(compact.rows, cx)] };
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
	const pad = " ".repeat(terminalPaddingX());
	const indent = `${pad}  `;
	const summary: string[] = [];
	const summaryLine = (prefix: string, text: string) =>
		summary.push(...hangingWrap(prefix, " ".repeat(visibleWidth(prefix)), text, width));
	if (!term.count) summaryLine(`${pad}${bullet} `, title(cx));
	else if (term.single) {
		const single = term.single;
		summaryLine(`${pad}${glyph(cx, single.status)} `, `${title(cx)} ${readPath(cx, single)}`.trimEnd());
		for (const usage of single.usage) summaryLine(indent, theme.fg("dim", usage));
	} else if (term.count > 1 || (term.tree?.length ?? 0) > 0) {
		summaryLine(`${pad}${bullet} `, `${title(cx)}${theme.fg("dim", ` (${term.count})`)}`);
		appendTree(summary, cx, term.tree ?? [], indent);
	}
	const usageIndent = " ".repeat(terminalPaddingX(3));
	for (const usage of term.previewUsage ?? []) {
		summary.push(
			"",
			...wrap(theme.fg("dim", usage), Math.max(1, width - 2 * usageIndent.length)).map(row => usageIndent + row),
		);
	}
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

function appendTree(rows: string[], cx: PaintContext, tree: readonly ReadTermRow[], indent: string): void {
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
				`${indent}${theme.fg("dim", connector)} `,
				`${indent}${continuation} `,
				`${status}${readPath(cx, row)}`,
				width,
			),
		);
		const usagePrefix = theme.fg("dim", `${indent}${continuation} `);
		for (const usage of row.usage) rows.push(...hangingWrap(usagePrefix, usagePrefix, theme.fg("dim", usage), width));
	});
}

defineToolLook("read-group", { paint: paintReadGroup, viewport: paintReadGroup, animated: true });
