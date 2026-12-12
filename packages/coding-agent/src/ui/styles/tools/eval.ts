/**
 * `eval`: each cell a framed code cell headed by its language icon, status,
 * `[i/n]` and title (with its run time), the source's last 20 rows
 * collapsed, an `Output` section with the output's tail (json views as a
 * tree, Markdown rendered), a `Status` tree of helper events, and `agent()`
 * progress as a tree under the cell. Call-level notes (timeout, notice,
 * background job, truncation) follow the cells. Execution status lives on
 * the Output divider, leaving the source heading stable. Without cells, `>>> …`.
 *
 * Reads {@link EvalTerm}.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import type { Block, PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { jsonRows } from "@oh-my-pi/pi-tui/term/painters/json";
import { renderMarkdown } from "@oh-my-pi/pi-tui/text/markdown/index";
import { replaceTabs, truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { formatDuration, formatNumber, sanitizeText } from "@oh-my-pi/pi-utils";
import { splitAroundViews } from "@oh-my-pi/pi-utils/view-split";
import { formatChangesOmitted } from "../../../tools/details/bash";
import type { EvalStatusEvent } from "../../../tools/details/eval";
import { formatEvalCodeForDisplay } from "../../../tools/eval-format";
import { formatArtifactErrorNotice, formatTruncationMetaNotice } from "../../../tools/output-meta-format";
import { renderCopyChip } from "../../../utils/copy-chip";
import { FEED_MODEL_BADGE_WIDTH, isFeedModelBadgeEnabled } from "../../../utils/render-utils";
import { expandKeyLabel } from "../../keys/hints";
import { feedModel } from "../../tools/agent-common";
import { type EvalTerm, type EvalTermCell, highlightLanguage } from "../../tools/eval";
import { type StatusInk, statusFace } from "../../tools/eval-status";
import type { RunState } from "../../tools/run";
import { styledModelBadge } from "./agent-common";
import { type CodeCell, paintCodeCell } from "./code-cell";
import { resultPictures, withoutDrawnPlaceholders } from "./file-common";
import {
	bracketed,
	COLLAPSED_JSON,
	EXPANDED_JSON,
	formatEarlierLines,
	frameInner,
	PREVIEW_WINDOW_ROWS,
	statusIcon,
	viewportPreviewRows,
	type StageWidths,
} from "./frame";
import { defineToolLook, isExpanded, toolProps } from "./look";

/** Status lines a collapsed cell shows. */
const COLLAPSED_STATUS = 3;
const AGENT_DETAIL_WIDTH = 48;
/** Names and preview lines an expanded status line lists. */
const STATUS_ITEMS = 5;
const STATUS_PREVIEW_ROWS = 3;

/** Theme color of each status ink: calls in the syntax colors. */
const INK_COLOR: Readonly<Record<StatusInk, string>> = {
	text: "toolOutput",
	muted: "dim",
	path: "toolOutput",
	code: "toolOutput",
	chip: "mdCode",
	string: "syntaxString",
	number: "syntaxNumber",
	fn: "syntaxFunction",
	punct: "syntaxPunctuation",
};

/**
 * A status event as its line (icon, verb, target, failure, ` · `-joined
 * facts), plus, expanded, the names it listed and the start of the text it
 * returned.
 */
function statusEventLines(theme: Theme, event: EvalStatusEvent, expanded: boolean): string[] {
	const face = statusFace(event);
	const glyph = theme.symbols.icon(face.icon) || theme.symbols.icon("icon.extensionTool");
	let line = `${theme.fg(face.failed ? "error" : "muted", glyph)} ${theme.fg(face.heading ? "accent" : face.failed ? "warning" : "muted", face.verb)}`;
	const target = face.target.map(run => theme.fg(INK_COLOR[run.ink], run.t)).join("");
	if (target) line += ` ${target}`;
	if (face.error) line += `${theme.fg("dim", ":")} ${theme.fg("error", face.error)}`;
	const dot = theme.fg("dim", " · ");
	if (face.facts.length > 0) line += `${dot}${face.facts.map(fact => theme.fg(fact.tone ?? "dim", fact.t)).join(dot)}`;
	const lines = [line];
	if (!expanded) return lines;
	const items = face.items?.names ?? [];
	for (const name of items.slice(0, STATUS_ITEMS)) lines.push(`   ${theme.fg("dim", replaceTabs(name))}`);
	const more = (face.items?.more ?? 0) + Math.max(0, items.length - STATUS_ITEMS);
	if (more > 0) lines.push(`   ${theme.fg("dim", `… ${more} more`)}`);
	if (face.preview) {
		const all = face.preview.text.trimEnd().split("\n");
		for (const row of all.slice(0, STATUS_PREVIEW_ROWS))
			lines.push(`   ${theme.fg("toolOutput", truncate(replaceTabs(sanitizeText(row)), 80))}`);
		if (all.length > STATUS_PREVIEW_ROWS)
			lines.push(`   ${theme.fg("dim", `… ${all.length - STATUS_PREVIEW_ROWS} more lines`)}`);
	}
	return lines;
}

/** Status events as a tree: the newest (3 collapsed, a window expanded) under `… N earlier`. */
function statusRows(theme: Theme, events: readonly EvalStatusEvent[], expanded: boolean, elided = 0): string[] {
	if (events.length === 0 && elided === 0) return [];
	const max = expanded ? Math.max(10, PREVIEW_WINDOW_ROWS) : COLLAPSED_STATUS;
	const from = Math.max(0, events.length - max);
	const hidden = from + elided;
	const visible = from > 0 ? events.slice(from) : events;
	const tree = {
		branch: theme.symbols.symbol("tree.branch"),
		last: theme.symbols.symbol("tree.last"),
		vertical: theme.symbols.symbol("tree.vertical"),
	};
	const rows: string[] = [];
	if (hidden > 0)
		rows.push(
			`${theme.fg("dim", visible.length > 0 ? tree.branch : tree.last)} ${theme.fg("dim", `… ${hidden} earlier`)}`,
		);
	visible.forEach((event, i) => {
		const last = i === visible.length - 1;
		const branch = theme.fg("dim", last ? tree.last : tree.branch);
		const lines = statusEventLines(theme, event, expanded);
		rows.push(`${branch} ${lines[0]}`);
		const cont = theme.fg("dim", last ? "   " : `${tree.vertical}  `);
		for (const line of lines.slice(1)) rows.push(`${cont}${line}`);
	});
	return rows;
}

/** Wrap rows at `width` and keep the last `limit` visual rows; the skipped count. */
function visualTail(lines: readonly string[], limit: number, width: number): { rows: string[]; skipped: number } {
	const rows: string[] = [];
	for (const line of lines) {
		const wrapped = wrap(line, Math.max(1, width));
		rows.push(...(wrapped.length > 0 ? wrapped : [""]));
	}
	if (rows.length <= limit) return { rows, skipped: 0 };
	return {
		rows: rows.slice(rows.length - limit),
		skipped: rows.length - limit,
	};
}

/** A cell's output rows (text in the output or error color, views as trees / Markdown), tail-capped while collapsed. */
function cellOutputRows(
	theme: Theme,
	cell: Pick<EvalTermCell, "output" | "status" | "views">,
	expanded: boolean,
	previewLines: number,
	width: number,
): { rows: string[]; hidden: number } {
	const output = cell.output;
	if (!output) return { rows: [], hidden: 0 };
	const inner = frameInner(width);
	const style = (line: string): string =>
		theme.fg(cell.status === "error" ? "error" : "toolOutput", replaceTabs(line));
	const parts = splitAroundViews(
		output,
		cell.views?.filter(entry => entry.view.kind !== "table"),
	);
	const lines: string[] = [];
	if (parts.some(part => part.kind === "view")) {
		for (const part of parts) {
			if (part.kind === "text") {
				for (const line of part.text.split("\n")) lines.push(style(line));
				continue;
			}
			const view = part.view;
			if (view.kind === "json") {
				const tree = jsonRows(theme, view.value, expanded ? EXPANDED_JSON : COLLAPSED_JSON);
				lines.push(...tree.rows);
				if (tree.cut) lines.push(theme.fg("dim", "…"));
			} else if (view.kind === "markdown") lines.push(...renderMarkdown(view.text, inner, { theme }));
		}
	} else for (const line of output.split("\n")) lines.push(style(line));
	if (expanded) return { rows: lines, hidden: 0 };
	const tail = visualTail(lines, previewLines, inner);
	return { rows: tail.rows, hidden: tail.skipped };
}

/** The terminal stage of a reported cell; snapshots with no live execution are static. */
function cellStage(cell: EvalTermCell, detached: boolean, live: boolean): RunState | "pending" {
	if (cell.status === "complete") return "done";
	if (cell.status === "error") return "failed";
	if (cell.status !== "running") return "pending";
	if (detached) return "background";
	return live ? "running" : "cancelled";
}

/** `agent()` progress rows under a cell. */
function agentRows(cx: PaintContext, events: readonly EvalStatusEvent[], width: number, live: boolean): string[] {
	const theme = cx.theme;
	const symbol = (key: string): string => theme.symbols.symbol(key);
	const rows: string[] = [];
	events.forEach((event, i) => {
		const last = i === events.length - 1;
		const prefix = theme.fg("dim", last ? symbol("tree.last") : symbol("tree.branch"));
		const cont = last ? "   " : `${theme.fg("dim", symbol("tree.vertical"))}  `;
		const raw = typeof event.status === "string" ? event.status : "running";
		const status = ["pending", "running", "completed", "failed", "aborted"].includes(raw) ? raw : "running";
		const text = (key: string): string | undefined => {
			const value = event[key];
			return typeof value === "string" && value.length > 0 ? value : undefined;
		};
		const number = (key: string): number => {
			const value = event[key];
			return typeof value === "number" && Number.isFinite(value) ? value : 0;
		};
		const icon =
			status === "completed"
				? theme.fg("accent", symbol("tool.eval"))
				: status === "running"
					? live
						? statusIcon(cx, "running")
						: theme.fg("accent", symbol("status.running"))
					: status === "failed"
						? theme.fg("error", symbol("status.error"))
						: status === "aborted"
							? theme.fg("error", symbol("status.aborted"))
							: theme.fg("muted", symbol("status.pending"));
		const lead = `${prefix} ${icon} `;
		const failed = status === "failed" || status === "aborted";
		const badge = failed ? ` ${theme.fg("error", bracketed(theme, status))}` : "";
		const id = truncate(
			sanitizeText(text("id") ?? "agent").replace(/\s+/g, " "),
			Math.max(0, width - visibleWidth(lead) - visibleWidth(badge)),
		);
		// The agent's resolved model leads its id (`task.showResolvedModelBadge`), in the room the id leaves.
		const model = isFeedModelBadgeEnabled()
			? feedModel(
					event.resolvedModelIdentity ?? event.model ?? event.resolvedModel,
					event.resolvedThinkingLevel,
					event.advisor,
				)
			: undefined;
		const modelBadge = model
			? styledModelBadge(
					theme,
					model,
					Math.min(FEED_MODEL_BADGE_WIDTH, width - visibleWidth(`${lead}${id}${badge}`) - 1),
				)
			: "";
		let line = `${lead}${modelBadge ? `${modelBadge} ` : ""}${theme.fg("accent", `\x1b[1m${id}\x1b[22m`)}${badge}`;
		const tool = text("currentTool");
		const intent = text("lastIntent");
		const preview = status === "running" && !tool && !intent ? text("taskPreview") : undefined;
		if (preview) line += ` ${theme.fg("muted", truncate(replaceTabs(preview), AGENT_DETAIL_WIDTH))}`;
		const dot = symbol("sep.dot");
		const tools = number("toolCount");
		if (tools > 0) line += `${dot}${theme.fg("dim", `${formatNumber(tools)} ${symbol("icon.extensionTool")}`)}`;
		const contextTokens = number("contextTokens");
		const contextWindow = number("contextWindow");
		if (contextTokens > 0)
			line += `${dot}${theme.fg(
				"dim",
				contextWindow > 0
					? `${((contextTokens / contextWindow) * 100).toFixed(1)}%/${formatNumber(contextWindow)}`
					: formatNumber(contextTokens),
			)}`;
		const cost = number("cost");
		if (cost > 0) line += `${dot}${theme.fg("statusLineCost", `$${cost.toFixed(2)}`)}`;
		const duration = status === "completed" || status === "failed" || status === "aborted" ? number("durationMs") : 0;
		if (duration > 0) line += `${dot}${theme.fg("dim", formatDuration(duration))}`;
		rows.push(truncate(line, width, ""));
		if (status !== "running") return;
		const hook = symbol("tree.hook");
		const detail = intent ?? text("currentToolArgs");
		const summary = tool
			? `${theme.fg("muted", tool)}${detail ? `: ${theme.fg("dim", truncate(replaceTabs(detail), AGENT_DETAIL_WIDTH))}` : ""}`
			: theme.fg("dim", intent ? truncate(replaceTabs(intent), AGENT_DETAIL_WIDTH) : "…");
		// Reserve the same row while a running agent is between tools.
		rows.push(truncate(`${cont}${hook} ${summary}`, width));
	});
	return rows;
}

/**
 * Placeholders of the result's images under the cells, but for those the tool
 * block draws as pictures; the block links them to their images.
 */
function imagePlaceholderRows(node: UiNode, cx: PaintContext): string[] {
	const links = toolProps(node).term?.imageLinks ?? [];
	return links
		.slice(resultPictures(node, cx).length)
		.map(link => truncate(cx.theme.fg("toolOutput", link.text), cx.width));
}

/** Call-level notes: timeout, notice, files changed without a card, background job, truncation warning. */
function callNotes(theme: Theme, term: EvalTerm): string[] {
	const notes: string[] = [];
	if (typeof term.timeout === "number") notes.push(theme.fg("dim", bracketed(theme, `Timeout: ${term.timeout}s`)));
	if (term.notice) notes.push(theme.fg("dim", bracketed(theme, term.notice)));
	if (term.changesOmitted) notes.push(theme.fg("dim", formatChangesOmitted(term.changesOmitted)));
	if (term.jobId) notes.push(theme.fg("dim", bracketed(theme, `Backgrounded: ${term.jobId}`)));
	const meta = term.meta;
	if (meta?.truncation || meta?.artifactError) {
		const parts: string[] = [];
		if (meta.truncation) parts.push(formatTruncationMetaNotice(meta.truncation, meta.source));
		if (meta.artifactError) parts.push(formatArtifactErrorNotice(meta.artifactError));
		notes.push(theme.fg("warning", bracketed(theme, parts.join(". "))));
	}
	return notes;
}

interface EvalSourceFrame extends Pick<CodeCell, "code" | "title" | "language" | "expanded" | "codeMaxLines"> {
	readonly rawCode: string;
}

interface EvalFrameState {
	/** The exact source offered to history, independent of output and height-only resize. */
	source?: EvalSourceFrame;
	widths?: { columns: number; expanded: boolean; cells: StageWidths[] };
}

const evalFrames = new WeakMap<UiNode, EvalFrameState>();

function paintEval(node: UiNode, cx: PaintContext): Block {
	const props = toolProps(node);
	const term = props.term as unknown as EvalTerm;
	const theme = cx.theme;
	const width = cx.width;
	const expanded = term.cellsExpanded ?? isExpanded(props);
	const cells = term.cells;
	const live = props.status === "running";
	const previewLines = Math.min(term.previewLines ?? 10, PREVIEW_WINDOW_ROWS);
	const published = evalFrames.get(node)?.source;
	if (term.phase === "call" && cells.length === 0)
		return { rows: wrap(theme.fg("toolTitle", `\x1b[1m${theme.fg("accent", ">>>")} …\x1b[22m`), width) };
	if (term.phase !== "output" || published) {
		let state = evalFrames.get(node);
		if (!state) evalFrames.set(node, (state = {}));
		const previous = state.widths;
		const sameLayout = previous?.columns === width && previous.expanded === expanded;
		const widths = sameLayout ? previous.cells : [];
		const rows: string[] = [];
		const detached = term.jobId !== undefined;
		let stable = 0;
		let offered: EvalSourceFrame | undefined;
		const framedCells = term.phase === "output" && published ? [published] : cells;
		for (const [i, frame] of framedCells.entries()) {
			const cell = cells[i];
			const source = i === 0 && published ? published : undefined;
			const display: EvalSourceFrame = {
				code:
					term.phase === "call" && !term.argsComplete && /\n[\p{L}_$]$/u.test(frame.rawCode)
						? formatEvalCodeForDisplay(frame.rawCode.slice(0, -1), cell?.language ?? "python")
						: (source?.code ?? frame.code),
				title: source ? source.title : frame.title,
				language: source ? source.language : highlightLanguage(cell?.language),
				rawCode: source?.rawCode ?? frame.rawCode,
				expanded,
				codeMaxLines: source && source.expanded === expanded ? source.codeMaxLines : viewportPreviewRows(cx),
			};
			const lines: string[] = [];
			let stage: CodeCell["outputStage"] = "pending";
			let output: string | undefined;
			if (term.phase === "call") {
				stage = live
					? "running"
					: props.status === "cancelled" && props.took !== undefined
						? "cancelled"
						: "pending";
			} else {
				const status = statusRows(theme, cell?.events ?? term.events ?? [], expanded, cell?.elided ?? term.elided);
				const structured = term.phase === "cells" ? cell : undefined;
				stage = structured
					? cellStage(structured, detached, live)
					: live
						? "running"
						: props.status === "cancelled"
							? "cancelled"
							: props.status === "error"
								? "failed"
								: "done";
				output = structured?.output ?? term.output;
				const preview = cellOutputRows(
					theme,
					structured ?? {
						output: withoutDrawnPlaceholders(
							output ?? "",
							props.term?.imageLinks,
							resultPictures(node, cx).length,
						).trimEnd(),
						status: stage === "failed" ? "error" : undefined,
					},
					expanded,
					previewLines,
					width,
				);
				lines.push(...preview.rows);
				if (!expanded && preview.hidden > 0)
					lines.push(theme.fg("dim", `… ${preview.hidden} more lines (${expandKeyLabel(theme)} to expand)`));
				if (status.length > 0) {
					if (lines.length > 0) lines.push(theme.fg("dim", "Status"));
					lines.push(...status);
				}
			}
			if (i > 0) rows.push("");
			const painted = paintCodeCell(
				cx,
				{
					...display,
					showLanguage: true,
					index: i,
					total: framedCells.length,
					status: stage === "failed" ? "error" : stage === "running" ? "running" : cell?.status,
					duration: cell?.durationMs,
					outputStage: stage,
					outputAction: term.argsComplete ? renderCopyChip(display.rawCode, cx, "input") : undefined,
					footerAction:
						(stage === "done" || stage === "failed") && output ? renderCopyChip(output, cx, "output") : undefined,
					...(lines.length > 0 ? { output: lines.join("\n"), outputMaxLines: lines.length } : {}),
					codeTail: true,
				},
				width,
				published && sameLayout ? { ...widths[i], keepSourceWidth: true } : widths[i],
			);
			// A partial result proves the single cell actually started. Do not publish a
			// guessed or incomplete call preview that an error result could replace.
			if (framedCells.length === 1 && (published || (term.phase === "cells" && live && term.argsComplete))) {
				stable = painted.sourceRows;
				offered = display;
			}
			widths[i] = { sourceWidth: painted.sourceWidth, liveWidth: painted.liveWidth };
			rows.push(...painted.rows);
			if (cell?.agents?.length) rows.push(...agentRows(cx, cell.agents, width, live && !detached));
		}
		if (!sameLayout) state.widths = { columns: width, expanded, cells: widths };
		const sourceState = state;
		return {
			rows: term.phase === "call" ? rows : [...rows, ...imagePlaceholderRows(node, cx), ...callNotes(theme, term)],
			...(stable > 0 ? { stable } : {}),
			...(offered && (!published || published.expanded !== expanded)
				? {
						onPublish: (count: number) => {
							if (count > 0) sourceState.source = offered;
						},
					}
				: {}),
		};
	}
	const notes = callNotes(theme, term);
	const output = withoutDrawnPlaceholders(
		term.output ?? "",
		props.term?.imageLinks,
		resultPictures(node, cx).length,
	).trimEnd();
	const status = statusRows(theme, term.events ?? [], expanded, term.elided);
	const statusBlock = status.length > 0 ? [theme.fg("dim", "Status"), ...status] : [];
	if (!output && status.length === 0) return { rows: notes.length > 0 ? wrap(notes.join("\n"), width) : [] };
	if (!output || expanded) {
		const styled = output ? output.split("\n").map(line => theme.fg("toolOutput", line)) : [];
		return {
			rows: wrap([...styled, ...statusBlock, ...notes].join("\n"), width),
		};
	}
	const styled = output.split("\n").map(line => theme.fg("toolOutput", line));
	const tail = visualTail(["", ...styled], previewLines, width);
	const rows: string[] = [];
	if (tail.skipped > 0) {
		rows.push(
			"",
			truncate(
				theme.fg(
					"dim",
					`${formatEarlierLines(tail.skipped, tail.rows.length)} (${expandKeyLabel(theme)} to expand)`,
				),
				width,
			),
		);
	}
	rows.push(...tail.rows);
	for (const line of [...statusBlock, ...notes]) rows.push(truncate(line, width));
	return { rows };
}

defineToolLook("eval", { paint: paintEval, margin: true, animated: true, spinAfterExecutionStarts: true });
