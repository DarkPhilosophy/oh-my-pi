/**
 * Markdown → terminal rows at a width under a theme.
 *
 * Blocks are separated by one blank row (none inside list items); paragraphs
 * keep the source's line breaks; code fences keep their fence lines; lists
 * hang wrapped rows under the item text; quotes draw a border and the quote
 * style; tables are fitted grids; display math is typeset in rows. With
 * `textSizing`, a top-level H1 that fits draws at double size (OSC 66) over
 * its row and the blank row reserved below it.
 */
import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import { listMayContinueAt } from "@oh-my-pi/pi-utils/marked-list";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { type Theme, themeCacheId } from "../../theme/contract";
import { highlightCode, highlightCompletedLines } from "../highlight";
import { type LatexOptions, latexToUnicode } from "../latex";
import { latexToBlock } from "../latex-block";
import { hyperlink, textSized } from "../osc";
import { stripControl } from "../sanitize";
import { tokens as ansiTokens } from "../ansi";
import { padTo, pieces, spaces, truncate, visibleWidth, widthEpoch, wrap, wrapChars } from "../width";
import { closedFenceEnd, fenceDelimiter, FenceSource, normalizeMarkdownSource } from "./fence-source";
import { FORMATTING_TAGS, type InlineContext, type InlineEnvironment, PLAIN_CONTEXT, renderInline } from "./inline";
import {
	lexInline,
	lexMarkdown,
	lexWithPriorDefinitions,
	type MathToken,
	type RuleToken,
	type Token,
	type Tokens,
	type TokensList,
} from "./lexer";
import { EXTENSION_LINK_ID, extensionLinkTest } from "./links";
import { mermaidRows } from "./mermaid";
import { markdownLook } from "./look";
import { type MarkdownStyles, markdownStyles, stylePrefix } from "./styles";
import { growingTableCell, repairOrphanClosingFence, speculativeStreamingSource } from "./stream";
import { finishedTableRows, renderTable, tableAnchor, type TableStreamFrame } from "./table";
import { TREE_BRANCH_GLYPH, wrapProse } from "./tree-wrap";

/** How a document is drawn. */
export interface MarkdownOptions {
	readonly theme: Theme;
	/** Blank columns left and right of the text (default 0). */
	readonly paddingX?: number;
	/** Blank rows above and below the text (default 0). */
	readonly paddingY?: number;
	/** Palette hues for headings, emphasis, inline code and table headers (default: the host's {@link markdownLook}). */
	readonly colorful?: boolean;
	/** Wrap links in OSC 8 hyperlinks (default false). */
	readonly hyperlinks?: boolean;
	/** Dotted underline for host-routed links, when the attached terminal supports it. */
	readonly styledUnderlines?: boolean;
	/**
	 * Draw ` (href)` after a link label that is not the href itself (default:
	 * the host's {@link markdownLook}). Only honored with `hyperlinks`: an
	 * unlinked label alone would lose the destination.
	 */
	readonly linkUrls?: boolean;
	/**
	 * Draw top-level H1 headings at double size with OSC 66 text sizing, over
	 * their row and one reserved blank row (default false: the terminal must
	 * draw OSC 66).
	 */
	readonly textSizing?: boolean;
	/** Draw ```mermaid fences as diagrams (default: the host's {@link markdownLook}). */
	readonly mermaid?: boolean;
	/** TSP span tokens every prose run is drawn with (`"muted em"` for thinking traces). */
	readonly textStyle?: string;
	/** The hyperlink target of an href; the href itself when undefined. */
	readonly linkTarget?: (href: string) => string | undefined;
	/**
	 * Link schemes the host routes itself (lowercase, without `:`): such a
	 * link draws its label alone, underlined in `mdExtensionLink`, inside an
	 * extension link marker (`./links`) the host takes out of the rows.
	 */
	readonly linkSchemes?: readonly string[];
	/** Literal runs drawn as these spans wherever they occur in prose. */
	readonly marks?: readonly TspSpan[];
	/**
	 * The source is a prefix of a document still arriving: an open link or
	 * math span in the last block renders closed, and the row being written
	 * at the end of a table keeps the table's layout and height.
	 */
	readonly stream?: boolean;
	/** Offer finished list items and wrapped prose or fence lines to terminal history. */
	readonly streamProseRows?: boolean;
	/** Retained by each terminal Markdown node; only acknowledged table rows can pin column widths. */
	readonly tableLayout?: MarkdownTableLayout;
	/**
	 * Columns code fence bodies are indented by (default 2). 0 draws them and
	 * their ``` fence rows literally: at the row's column 0 whatever quote,
	 * list or padding holds them, wrapped by cells, so copying the rows yields
	 * the code and copying the whole block yields its markdown (with
	 * {@link codeFrame} on, the copied fence rows are hairlines instead).
	 */
	readonly codeIndent?: number;
	/**
	 * Draw code blocks, fenced and indented, as a dashed hairline carrying the
	 * language above the code and a bare one below, in place of the literal ```
	 * rows (default: the host's {@link markdownLook}). The frame adds no
	 * characters to the body rows, so copying them yields the same text;
	 * copying the whole block yields the hairlines, not the fence markdown.
	 */
	readonly codeFrame?: boolean;
	/** Draw closed fences as compact themed boxes and indented code without delimiters. */
	readonly boxedCode?: boolean;
	/** Optional terminal hyperlink target for the original source of a closed fence. */
	readonly codeCopyTarget?: (body: string) => string | undefined;
	/** Replace one language's top-level fences with live rows; undefined keeps the normal code. */
	readonly codeFigure?: {
		readonly language: string;
		rows(body: string, width: number): readonly string[] | undefined;
	};
}

/** A code row drawn at column 0 of the full width, outside every container. */
interface LiteralRow {
	readonly literal: string;
}

/** A content row: styled text placed by its containers, or a literal code row. */
type Row = string | LiteralRow;

/** `rows` with `first` before the first text row and `rest` before the others; literal rows pass through. */
function prefixRows(rows: readonly Row[], first: string, rest: string): Row[] {
	return rows.map((row, i) => (typeof row === "string" ? (i === 0 ? first : rest) + row : row));
}

/** Widest a horizontal rule draws. */
const MAX_RULE = 80;
/** Cells a nested list is indented by under its item. */
const NESTED_LIST_INDENT = 2;

interface Renderer {
	readonly options: MarkdownOptions;
	readonly styles: MarkdownStyles;
	readonly inline: InlineEnvironment;
	/** Context of top-level prose. */
	readonly prose: InlineContext;
	/** Context of table header cells: the prose style without its color when headers take a hue. */
	readonly header: InlineContext;
	/** The table whose last row is still being written, and its open cell. */
	readonly growing?: { readonly table: Tokens.Table; readonly cell: number };
	/** Last leaf of the live tail, when it may be a growing code fence. */
	readonly openCode?: Token;
	/** The full row width literal code rows wrap at. */
	readonly fullWidth: number;
	/** Original fence bodies in the top-level block currently drawing. */
	fenceBodies?: ReadonlyMap<Token, string>;
	/** A top-level table's local publication bookkeeping, never available to nested tables. */
	tableStream?: TableStreamFrame;
}

interface LockedTable {
	readonly anchor: string;
	readonly widths: Map<number, readonly number[]>;
}

/** Table ordinal within the Markdown node; distinct documents or tables never share their history geometry. */
export type MarkdownTableLayout = Map<number, LockedTable>;

interface TablePart {
	readonly layout: MarkdownTableLayout;
	index: number;
	candidate?: {
		readonly start: number;
		readonly stable: number;
		readonly lock: () => void;
	};
}

const ATTRIBUTE_TOKENS: Readonly<Record<string, true>> = {
	strong: true,
	em: true,
	underline: true,
	strike: true,
	faint: true,
	inverse: true,
};

function proseContext(theme: Theme, tokens: string | undefined): InlineContext {
	if (!tokens) return PLAIN_CONTEXT;
	const text = (value: string): string => theme.style(tokens, value);
	return { text, restore: stylePrefix(text) };
}

/** Tokens that draw nothing and take no separator. */
function isBlank(token: Token): boolean {
	if (token.type === "space" || token.type === "checkbox") return true;
	if (token.type === "html") return /^\s*(?:<!--[\s\S]*?-->\s*)+$/.test((token as Tokens.HTML).raw);
	return false;
}

/** Rows of a block list: blocks separated by a blank row, or stacked when `tight`. */
function renderBlocks(r: Renderer, tokens: readonly Token[], width: number, ctx: InlineContext, tight: boolean): Row[] {
	const out: Row[] = [];
	let previous: Token | undefined;
	for (const token of tokens) {
		if (isBlank(token)) {
			previous = token;
			continue;
		}
		// A reference definition draws nothing but still ends the block before it with a blank row.
		const rows = token.type === "def" ? [] : renderBlock(r, token, width, ctx);
		if (rows.length === 0 && token.type !== "def") continue;
		// A list that interrupts a paragraph (no blank source line between them) follows it directly.
		const interrupts = previous?.type === "paragraph" && token.type === "list";
		if (!tight && out.length > 0 && !interrupts) out.push("");
		out.push(...rows);
		previous = token;
	}
	return out;
}

function renderBlock(r: Renderer, token: Token, width: number, ctx: InlineContext): Row[] {
	switch (token.type) {
		case "paragraph":
		case "text": {
			const prose = token as Tokens.Paragraph | Tokens.Text;
			const display = prose.tokens && soleDisplayMath(prose.tokens);
			if (display) return renderDisplayMath(r, display.text, width, ctx);
			return wrapProse(prose.tokens ? renderInline(r.inline, prose.tokens, ctx) : ctx.text(prose.text), width);
		}
		case "heading":
			return wrap(renderHeading(r, token as Tokens.Heading, ctx), width);
		case "code":
			return renderCode(r, token as Tokens.Code, width);
		case "blockquote":
			return renderQuote(r, token as Tokens.Blockquote, width);
		case "list":
			return renderList(r, token as Tokens.List, width, ctx);
		case "table":
			return renderTable(
				{
					cellText: (cell, header) =>
						renderInline(r.inline, cell.tokens, header ? (ctx === r.prose ? r.header : ctx) : ctx),
					tableHeader: r.styles.tableHeader,
					box: r.options.theme.symbols.sharp,
				},
				token as Tokens.Table,
				width,
				r.growing?.table === token ? r.growing.cell : -1,
				r.tableStream,
			);
		case "hr":
			return [renderRule(r, (token as unknown as RuleToken).char, width)];
		case "html":
			return renderHtmlBlock(r, (token as Tokens.HTML).raw.replace(/\n+$/, ""), width, ctx);
		case "math":
			return renderDisplayMath(r, (token as unknown as MathToken).text, width, ctx);
		default:
			return token.raw.trim() ? wrap(ctx.text(token.raw.replace(/\n+$/, "")), width) : [];
	}
}

const HTML_TAG = /<\/?([a-z][a-z0-9]*)\b[^>]*>/gi;

/**
 * An HTML block: built only from formatting tags (lists, paragraphs, breaks,
 * code, rules, quotes) it is drawn as that structure; anything else shows as
 * written.
 */
function renderHtmlBlock(r: Renderer, raw: string, width: number, ctx: InlineContext): Row[] {
	// The lexer can run an HTML block on past a blank line; what follows it is Markdown again.
	const blank = /\n[ \t]*\n/.exec(raw);
	if (blank) {
		const head = renderHtmlBlock(r, raw.slice(0, blank.index), width, ctx);
		const rest = renderBlocks(r, lexMarkdown(raw.slice(blank.index + blank[0].length)), width, ctx, false);
		return head.length > 0 && rest.length > 0 ? [...head, "", ...rest] : [...head, ...rest];
	}
	for (const match of raw.matchAll(HTML_TAG)) {
		if (!FORMATTING_TAGS[match[1]!.toLowerCase()]) return wrap(ctx.text(raw), width);
	}
	const trimmed = raw.trim();
	if (/^<hr\s*\/?>$/i.test(trimmed)) return [renderRule(r, undefined, width)];
	const quote = /^<blockquote\b[^>]*>([\s\S]*)<\/blockquote>$/i.exec(trimmed);
	if (quote) {
		const { styles, options } = r;
		const border = styles.quoteBorder(`${options.theme.symbols.symbol("md.quoteBorder") || "▏"} `);
		const inner = renderInline(r.inline, lexInline(quote[1]!.trim()), {
			text: text => text,
			restore: stylePrefix(styles.quote),
		});
		return wrap(inner, Math.max(1, width - visibleWidth(border))).map(row => border + styles.quote(row));
	}
	return wrap(renderInline(r.inline, lexInline(trimmed), ctx), width);
}

function renderHeading(r: Renderer, token: Tokens.Heading, ctx: InlineContext): string {
	const { styles } = r;
	const color = (text: string): string => styles.heading(token.depth, text);
	const inner = renderInline(r.inline, token.tokens, ctx);
	if (token.depth === 1) return color(styles.bold(styles.underline(inner)));
	if (token.depth === 2) return color(styles.bold(inner));
	return color(styles.bold(`${"#".repeat(token.depth)} ${inner}`));
}

/** Scale of a sized H1: rows tall, and cells per cell of its text. */
const HEADING_SCALE = 2;
const PRINTABLE_ASCII = /^[\x20-\x7e]+$/;

/**
 * A top-level H1 as one OSC 66 row (its text plain, styled as the heading),
 * or undefined when it draws normally: sizing is off, the heading is empty,
 * too wide at scale, or holds an extension link (sized text is plain, so the
 * link's marker would be lost). Links draw their label alone, still linked
 * when hyperlinks are on. ASCII runs share one span; every other grapheme
 * gets its own with an explicit cell count, so the terminal places it in the
 * cells this width accounting gives it.
 */
function sizedHeading(r: Renderer, token: Tokens.Heading, width: number): string | undefined {
	if (token.depth !== 1 || !r.options.textSizing) return undefined;
	const drawn = renderInline({ ...r.inline, linkUrls: false }, token.tokens, PLAIN_CONTEXT);
	if (drawn.includes(EXTENSION_LINK_ID)) return undefined;
	const drawnWidth = visibleWidth(drawn);
	if (drawnWidth === 0 || drawnWidth * HEADING_SCALE > width) return undefined;
	let sized = "";
	let ascii = "";
	const flush = (): void => {
		if (ascii !== "") sized += textSized(ascii, { scale: HEADING_SCALE });
		ascii = "";
	};
	for (const part of ansiTokens(drawn)) {
		if (part.escape) {
			// Hyperlinks stay around the spans of their label; styles give way to the heading's.
			if (part.text.startsWith("\x1b]8;")) {
				flush();
				sized += part.text;
			}
			continue;
		}
		for (const piece of pieces(part.text)) {
			if (PRINTABLE_ASCII.test(piece.text)) {
				ascii += piece.text;
				continue;
			}
			flush();
			sized += textSized(piece.text, { scale: HEADING_SCALE, widthCells: piece.width });
		}
	}
	flush();
	const { styles } = r;
	return styles.heading(1, styles.bold(styles.underline(sized)));
}

/** Padded rows of top-level `token`: a sized H1 over its reserved rows, or the block as `renderBlock` draws it. */
function renderTopBlock(r: Renderer, token: Token, contentWidth: number, width: number, paddingX: number): string[] {
	const figure = r.options.codeFigure;
	const figureRows =
		figure && isFigureFence(token, figure.language) ? figure.rows(token.text, contentWidth) : undefined;
	if (figureRows !== undefined) return padRows(figureRows, width, paddingX);
	const sized = token.type === "heading" ? sizedHeading(r, token as Tokens.Heading, contentWidth) : undefined;
	if (sized === undefined) return padRows(renderBlock(r, token, contentWidth, r.prose), width, paddingX);
	const rows = [sized];
	for (let i = 1; i < HEADING_SCALE; i++) rows.push("");
	return padRows(rows, width, paddingX);
}

function ruleChar(theme: Theme, source: string | undefined): string {
	const ascii = theme.symbols.preset === "ascii";
	switch (source) {
		case "=":
			return "=";
		case "═":
			return ascii ? "=" : "═";
		case "━":
		case "─":
		case "–":
		case "—":
			return ascii ? "-" : source;
		default:
			return theme.symbols.symbol("md.hrChar") || "─";
	}
}

function renderRule(r: Renderer, source: string | undefined, width: number): string {
	return r.styles.rule(ruleChar(r.options.theme, source).repeat(Math.max(1, Math.min(width, MAX_RULE))));
}

function fenceLanguage(token: Tokens.Code): string | undefined {
	const lang = token.lang?.trim().split(/\s+/)[0];
	return lang ? lang : undefined;
}

/** A bounded, sanitized code hairline, optionally carrying the language. */
function frameBar(theme: Theme, width: number, lang?: string): string {
	const dash = theme.symbols.preset === "ascii" ? "-" : "╌";
	const text = lang === undefined ? "" : stripControl(lang);
	const room = width - 5;
	if (!text || room < 1) return dash.repeat(width);
	const label = truncate(text, room, "…");
	return `${dash.repeat(2)} ${label} ${dash.repeat(width - 4 - visibleWidth(label))}`;
}

function isFigureFence(token: Token, language: string): token is Tokens.Code {
	return (
		token.type === "code" &&
		(token as Tokens.Code).codeBlockStyle !== "indented" &&
		fenceLanguage(token as Tokens.Code)?.toLowerCase() === language
	);
}

interface FenceProgress {
	lines: number;
	rows: number;
}

function completeFenceLines(raw: string, lines: number): number {
	// Marked removes the terminal body break from token.text; raw still has it.
	return raw.endsWith("\n") && raw.lastIndexOf("\n") > raw.indexOf("\n") ? lines : lines - 1;
}

function renderCode(r: Renderer, token: Tokens.Code, width: number, progress?: FenceProgress): Row[] {
	const { options } = r;
	const lang = stripControl(fenceLanguage(token) ?? "") || undefined;
	if (lang === "mermaid" && options.mermaid !== false) {
		const art = mermaidRows(token.text, width, options.theme);
		if (art) return art.map(row => (visibleWidth(row) > width ? truncate(row, width, "") : row));
	}
	const closed = isClosedFence(token);
	let lines: string[];
	if (r.openCode === token && !closed && token.codeBlockStyle !== "indented") {
		const plain = token.text.split("\n");
		const complete = completeFenceLines(token.raw, plain.length);
		if (progress) progress.lines = complete;
		lines = highlightCompletedLines(plain, complete, lang, options.theme);
	} else lines = highlightCode(token.text, lang, options.theme);
	const linked = options.hyperlinks && token.text.includes("://") ? lines.map(linkUrls) : lines;
	const body = r.fenceBodies?.get(token);
	if (options.boxedCode && closed) return boxedCode(r, lang, linked, width, body);
	const delimiter = fenceDelimiter(token) ?? (options.boxedCode ? undefined : "```");
	return unboxedCode(r, delimiter, lang, linked, width, body, progress);
}

function unboxedCode(
	r: Renderer,
	delimiter: string | undefined,
	lang: string | undefined,
	lines: readonly string[],
	width: number,
	body?: string,
	complete?: FenceProgress,
): Row[] {
	const { styles, options } = r;
	const framed = !options.boxedCode && options.codeFrame === true;
	const indent = options.codeIndent ?? 2;
	const borderWidth = indent > 0 ? width : r.fullWidth;
	const barWidth = Math.min(borderWidth, MAX_RULE);
	const border = (text: string): Row[] => {
		const rows = wrap(text, borderWidth);
		return indent > 0 ? rows : rows.map(literal => ({ literal }));
	};
	const open = framed ? frameBar(options.theme, barWidth, lang) : delimiter ? `${delimiter}${lang ?? ""}` : "";
	const out: Row[] = open ? border(styles.codeBorder(open)) : [];
	for (const [index, line] of lines.entries()) {
		if (complete && index === complete.lines) complete.rows = out.length;
		if (indent > 0) out.push(...wrap(spaces(indent) + line, width));
		else if (line === "") out.push({ literal: "" });
		else for (const literal of wrap(line, r.fullWidth)) out.push({ literal });
	}
	if (complete && complete.lines === lines.length) complete.rows = out.length;
	else if (complete && options.streamProseRows) {
		// A provider may stream a whole screen before the next newline. Keep the
		// unfinished word and its wrap seam live, just as for a streaming paragraph.
		complete.rows = Math.max(complete.rows, out.length - 2);
	}
	if (!delimiter) return out;
	const chipWidth = COPY_CHIP.length + 1;
	const target =
		body !== undefined && borderWidth >= chipWidth + (framed ? 1 : delimiter.length)
			? options.codeCopyTarget?.(body)
			: undefined;
	const footer = framed ? frameBar(options.theme, Math.min(barWidth, borderWidth - (target ? chipWidth : 0))) : delimiter;
	const close = styles.codeBorder(footer);
	out.push(...border(target ? `${close} ${hyperlink(styles.codeBorder(COPY_CHIP), target)}` : close));
	return out;
}

const COPY_CHIP = "[copy]";

/** Fit a closed fence to its container without splitting code graphemes or dropping indentation. */
function boxedCode(
	r: Renderer,
	lang: string | undefined,
	lines: readonly string[],
	width: number,
	body?: string,
): Row[] {
	const { theme } = r.options;
	const { box, sharp, preset } = theme.symbols;
	const border = r.styles.codeBorder;
	if (width < 6) {
		const edge = border(box.vertical);
		return lines.flatMap(line =>
			wrapChars(line, Math.max(1, width - 2)).map(row => {
				if (visibleWidth(row) + 2 <= width) return `${edge}${row}${edge}`;
				return truncate(row, width, "");
			}),
		);
	}

	const icon = lang && preset !== "ascii" ? theme.symbols.langIcon(lang) : "";
	const badge = icon && icon !== lang && lang ? (theme.langIconStyled?.(lang) ?? theme.fg("muted", icon)) : "";
	const title = lang ? ` [${lang}] ` : "";
	const withBadge = badge ? ` [${badge} ${lang}] ` : title;
	const badgeWidth = visibleWidth(withBadge);
	const digits = String(lines.length).length;
	const gutterWidth = digits + (preset === "ascii" ? 3 : 4);
	const widths = lines.map(visibleWidth);
	const contentWidth = widths.reduce((max, cells) => Math.max(max, cells), 0);
	const inner = Math.min(width - 2, Math.max(contentWidth + gutterWidth + 2, badgeWidth + 1, COPY_CHIP.length + 1));
	const bodyWidth = inner - 2;
	const side = border(box.vertical);
	const rows: Row[] = [];
	for (const [index, line] of lines.entries()) {
		const lineWidth = widths[index]!;
		const widest =
			lineWidth <= bodyWidth - gutterWidth
				? lineWidth
				: pieces(line).reduce((max, part) => Math.max(max, part.width), 0);
		if (widest > bodyWidth)
			return lines.flatMap(source => wrapChars(source, width).map(row => truncate(row, width, "")));
		const gutter = Math.min(gutterWidth, bodyWidth - Math.max(1, widest));
		const codeWidth = bodyWidth - gutter;
		const last = index === lines.length - 1 && lineWidth <= codeWidth;
		const mark = preset === "ascii" ? box.vertical : `${last ? sharp.bottomLeft : sharp.teeRight}${sharp.horizontal}`;
		const number = String(index + 1).padStart(digits);
		const lead = border(truncate(`${number} ${mark} `, gutter, ""));
		const continuation = border(truncate(`${spaces(digits + 1)}${box.vertical}`, gutter, "", true));
		const wrapped = lineWidth > codeWidth ? wrapChars(line, codeWidth) : [line];
		for (const [i, row] of wrapped.entries()) {
			rows.push(`${side} ${i === 0 ? lead : continuation}${padTo(row, codeWidth)} ${side}`);
		}
	}
	const rule = (length: number): string => box.horizontal.repeat(length);
	const fitted = badgeWidth <= inner - 1 ? withBadge : truncate(title, inner - 1, "");
	const header = `${border(box.topLeft + box.horizontal)}${border(fitted)}${border(rule(inner - 1 - visibleWidth(fitted)) + box.topRight)}`;
	let footer = border(box.bottomLeft + rule(inner) + box.bottomRight);
	if (inner >= COPY_CHIP.length + 1) {
		const label = border(COPY_CHIP);
		const target = body === undefined ? undefined : r.options.codeCopyTarget?.(body);
		footer = `${border(box.bottomLeft + rule(inner - COPY_CHIP.length - 1))}${target ? hyperlink(label, target) : label}${border(box.horizontal + box.bottomRight)}`;
	}
	return [header, ...rows, footer];
}

const CODE_URL = /\b(?:https?|ftp):\/\/[^\s<>"'`]+/g;
const CLOSERS: Readonly<Record<string, string>> = { ")": "(", "]": "[", "}": "{" };

/** `url` without trailing punctuation and closing brackets it did not open. */
function trimUrl(url: string): string {
	let end = url.length;
	for (; ;) {
		const last = url[end - 1]!;
		if (/[.,;:!?'"]/.test(last)) {
			end--;
			continue;
		}
		const opener = CLOSERS[last];
		if (opener === undefined) break;
		const body = url.slice(0, end);
		if (body.split(opener).length >= body.split(last).length) break;
		end--;
	}
	return url.slice(0, end);
}

/** A styled code line with every URL in it wrapped in an OSC 8 hyperlink, across its style changes. */
function linkUrls(line: string): string {
	if (!line.includes(":")) return line;
	const parts = pieces(line);
	let visible = "";
	const offsets: number[] = [];
	parts.forEach((part, index) => {
		if (part.escape) return;
		for (let i = 0; i < part.text.length; i++) offsets.push(index);
		visible += part.text;
	});
	const opens = new Map<number, string>();
	const closes = new Set<number>();
	for (const match of visible.matchAll(CODE_URL)) {
		const url = trimUrl(match[0]);
		if (!url.includes("://") || url.endsWith("://")) continue;
		opens.set(offsets[match.index]!, url);
		closes.add(offsets[match.index + url.length - 1]!);
	}
	if (opens.size === 0) return line;
	let out = "";
	parts.forEach((part, index) => {
		const url = opens.get(index);
		if (url !== undefined) out += `\x1b]8;;${url}\x07`;
		out += part.text;
		if (closes.has(index)) out += "\x1b]8;;\x07";
	});
	return out;
}

function renderQuote(r: Renderer, token: Tokens.Blockquote, width: number): Row[] {
	const { styles, options } = r;
	const border = styles.quoteBorder(`${options.theme.symbols.symbol("md.quoteBorder") || "▏"} `);
	const borderWidth = visibleWidth(border);
	const ctx: InlineContext = { text: text => text, restore: stylePrefix(styles.quote) };
	const inner = renderBlocks(r, token.tokens, Math.max(1, width - borderWidth), ctx, false);
	return inner.map(row => (typeof row === "string" ? border + styles.quote(row) : row));
}

/** Display spans on their own draw as blocks; in a sentence they stay inline. */
function soleDisplayMath(tokens: readonly Token[]): MathToken | undefined {
	let display: MathToken | undefined;
	for (const token of tokens) {
		if (token.type === "text" && token.raw.trim() === "") continue;
		if (display || token.type !== "math") return undefined;
		const math = token as unknown as MathToken;
		if (!math.display) return undefined;
		display = math;
	}
	return display;
}

function renderDisplayMath(r: Renderer, latex: string, width: number, ctx: InlineContext): string[] {
	const rows = latexToBlock(latex, r.inline.latex);
	if (rows.length === 0) return wrap(ctx.text(latexToUnicode(latex, r.inline.latex)), width);
	return rows.flatMap(row => wrap(row, width));
}

function listMarker(token: Tokens.List, index: number): string {
	if (!token.ordered) return "- ";
	const start = token.start === "" ? 1 : token.start;
	return `${start + index}. `;
}

function renderList(
	r: Renderer,
	token: Tokens.List,
	width: number,
	ctx: InlineContext,
	progress?: { items: number; rows: number },
): Row[] {
	const out: Row[] = [];
	token.items.forEach((item, index) => {
		out.push(...renderListItem(r, item, listMarker(token, index), width, ctx));
		if (progress && index + 1 === progress.items) progress.rows = out.length;
	});
	return out;
}

function renderListItem(r: Renderer, item: Tokens.ListItem, marker: string, width: number, ctx: InlineContext): Row[] {
	let markerWidth = visibleWidth(marker);
	const out: Row[] = [];
	let lead = r.styles.bullet(marker);
	if (markerWidth >= width) {
		// The marker alone fills the row: it gets a row of its own and the content goes under it.
		out.push(truncate(lead, width, ""));
		lead = "";
		markerWidth = 0;
	}
	const indent = spaces(markerWidth);
	const checkbox = item.task ? `[${item.checked ? "x" : " "}] ` : "";
	let first = true;
	for (const child of item.tokens) {
		if (isBlank(child)) continue;
		let rows: Row[];
		if (child.type === "list") {
			const nested = renderList(r, child as Tokens.List, Math.max(1, width - NESTED_LIST_INDENT), ctx);
			const pad = spaces(NESTED_LIST_INDENT);
			rows = prefixRows(nested, first ? lead + spaces(Math.max(0, NESTED_LIST_INDENT - markerWidth)) : pad, pad);
		} else if (first && checkbox && (child.type === "text" || child.type === "paragraph")) {
			const hang = markerWidth + checkbox.length;
			rows = prefixRows(renderBlock(r, child, Math.max(1, width - hang), ctx), lead + checkbox, spaces(hang));
		} else {
			const content = renderBlock(r, child, Math.max(1, width - markerWidth), ctx);
			rows = prefixRows(content, first ? lead : indent, indent);
		}
		if (rows.length === 0) continue;
		out.push(...rows);
		first = false;
	}
	if (first) out.push(lead + checkbox);
	return out;
}

/** The innermost last block of a document (the last item's last block, a quote's last block). */
function lastLeaf(tokens: readonly Token[]): Token | undefined {
	for (let i = tokens.length - 1; i >= 0; i--) {
		const token = tokens[i]!;
		if (isBlank(token)) continue;
		if (token.type === "list") {
			const item = (token as Tokens.List).items.at(-1);
			return item ? (lastLeaf(item.tokens) ?? token) : token;
		}
		if (token.type === "blockquote") return lastLeaf((token as Tokens.Blockquote).tokens) ?? token;
		return token;
	}
	return undefined;
}

/** The renderer of top-level `tokens` (a whole document, or a part of one) under `options`. */
function createRenderer(tokens: readonly Token[], fullWidth: number, options: MarkdownOptions, open = false): Renderer {
	const colorful = options.colorful ?? true;
	const styles = markdownStyles(options.theme, colorful);
	const prose = proseContext(options.theme, options.textStyle);
	const leaf = options.stream ? lastLeaf(tokens) : undefined;
	const latex: LatexOptions = { trueColor: options.theme.depth === "truecolor", italics: options.theme.italics };
	return {
		options,
		styles,
		inline: {
			styles,
			hyperlinks: options.hyperlinks ?? false,
			linkUrls: drawsLinkUrls(options),
			linkTarget: options.linkTarget,
			extensionLink: extensionLinkTest(options.linkSchemes ?? []),
			styledUnderlines: options.styledUnderlines,
			marks: options.marks,
			latex,
		},
		prose,
		header:
			colorful && options.textStyle
				? proseContext(
					options.theme,
					options.textStyle
						.split(" ")
						.filter(token => ATTRIBUTE_TOKENS[token])
						.join(" "),
				)
				: prose,
		growing: growingTable(leaf),
		openCode: open ? leaf : undefined,
		fullWidth,
	};
}

/**
 * Padded rows of top-level blocks of a streaming document, by the block's
 * source under a {@link blockKey}: a block renders the same wherever it sits
 * (the table still being written aside), so each frame of a growing answer
 * only renders the blocks that changed. Bounded by count and total size.
 */
const blockRows = new LRUCache<string, readonly string[]>({
	max: 2048,
	maxSize: 8 * 1024 * 1024,
	sizeCalculation: (rows, key) => {
		let size = key.length;
		for (const row of rows) size += row.length;
		return Math.max(1, size);
	},
});

/**
 * Rows of top-level `tokens` (a whole document, or the settled head or the
 * tail after it), padded to the full width: `renderBlocks` + `padRows`.
 * With a `key` each block's rows come through {@link blockRows}, except the
 * last one when the part is `open` (the block being written changes every
 * frame: caching it would only evict blocks that recur).
 */
function renderPart(
	tokens: readonly Token[],
	inner: number,
	width: number,
	options: MarkdownOptions,
	key: string | undefined | readonly (string | undefined)[],
	open: boolean,
	copy?: FenceSource,
	tables?: TablePart,
): string[] {
	const r = createRenderer(tokens, width, options, open);
	const paddingX = options.paddingX ?? 0;
	const contentWidth = Math.max(1, inner);
	// The table still being written is part of the last block: its rows are not the source's alone.
	let uncachedAt = r.growing || open ? tokens.length - 1 : -1;
	while (uncachedAt >= 0 && isBlank(tokens[uncachedAt]!)) uncachedAt--;
	const out: string[] = [];
	let blank: string | undefined;
	let previous: Token | undefined;
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i]!;
		if (isBlank(token)) {
			previous = token;
			continue;
		}
		r.fenceBodies = copy?.readBlock(token);
		const figure = options.codeFigure;
		const cacheKey = typeof key === "object" ? key[i] : key;
		const table = tables && token.type === "table" ? (token as Tokens.Table) : undefined;
		const tableIndex = table ? tables!.index++ : -1;
		const existing = tables?.layout.get(tableIndex);
		const known = existing && token.raw.startsWith(existing.anchor) &&
			(token.raw.length === existing.anchor.length || token.raw[existing.anchor.length] === "\n") ? existing : undefined;
		const anchor = table && open && out.length === 0 && i === uncachedAt ? tableAnchor(table.raw) : undefined;
		r.tableStream = table && (known || anchor !== undefined)
			? { locked: known?.widths.get(contentWidth), finished: anchor === undefined ? 0 : finishedTableRows(table) }
			: undefined;
		// A reference definition draws nothing but still ends the block before it with a blank row.
		let rows: readonly string[];
		if (token.type === "def") rows = [];
		else if (
			r.tableStream ||
			r.fenceBodies ||
			(figure && isFigureFence(token, figure.language)) ||
			cacheKey === undefined ||
			i === uncachedAt
		) {
			rows = renderTopBlock(r, token, contentWidth, width, paddingX);
		} else {
			const blockKey = `${cacheKey}\0${token.raw}`;
			let cached = blockRows.get(blockKey);
			if (!cached) {
				cached = renderTopBlock(r, token, contentWidth, width, paddingX);
				blockRows.set(blockKey, cached);
			}
			rows = cached;
		}
		if (rows.length === 0 && token.type !== "def") continue;
		// A list that interrupts a paragraph (no blank source line between them) follows it directly.
		const interrupts = previous?.type === "paragraph" && token.type === "list";
		if (out.length > 0 && !interrupts) out.push((blank ??= padRows([""], width, paddingX)[0]!));
		const columns = r.tableStream?.columns;
		const stable = r.tableStream?.stable;
		if (tables && anchor !== undefined && columns && stable) {
			tables.candidate = {
				start: out.length,
				stable: out.length + stable,
				lock() {
					const current = tables.layout.get(tableIndex);
					const entry = current?.anchor === anchor ? current : { anchor, widths: new Map<number, readonly number[]>() };
					if (!entry.widths.has(contentWidth)) entry.widths.set(contentWidth, columns);
					if (entry !== current) tables.layout.set(tableIndex, entry);
				},
			};
		}
		for (const row of rows) out.push(row);
		previous = token;
	}
	return out;
}

function growingTable(leaf: Token | undefined): Renderer["growing"] {
	if (leaf?.type !== "table") return undefined;
	const table = leaf as Tokens.Table;
	const cell = growingTableCell(table.raw);
	return cell >= 0 ? { table, cell } : undefined;
}

/** Expand tabs and unify OSC 8 terminators, as the lexer must see the source; close open spans while streaming. */
function normalizeSource(source: string, stream: boolean): string {
	const normalized = normalizeMarkdownSource(source);
	return stream ? speculativeStreamingSource(normalized) : normalized;
}

/** Source of a top-level figure fence recognized by the same lexer that paints it. */
export interface MarkdownFigureFence {
	readonly body: string;
	readonly closed: boolean;
}

export function markdownFigureFences(source: string, language: string, stream: boolean): MarkdownFigureFence[] {
	const normalized = normalizeSource(source, stream);
	const tokens = stream ? lexStream(source, normalized).tokens : lexMarkdown(repairOrphanClosingFence(normalized));
	return tokens.flatMap(token =>
		isFigureFence(token, language) ? [{ body: token.text, closed: !stream || isClosedFence(token) }] : [],
	);
}

/** Content rows padded to the full width: `paddingX` blank cells on the left (none for literal rows), spaces to the right edge. */
function padRows(rows: readonly Row[], width: number, paddingX: number): string[] {
	const left = spaces(paddingX);
	return rows.map(row => {
		const line = typeof row === "string" ? left + row : row.literal;
		const free = width - visibleWidth(line);
		return free >= 0 ? line + spaces(free) : truncate(line, width, "");
	});
}

/** Rows of a document still arriving and the prefix eligible for terminal history. */
export interface MarkdownFrame {
	readonly rows: readonly string[];
	/** Leading rows safe to publish; `streamProseRows` also requires checking for structural Markdown rewrites. */
	readonly stable: number;
	/** Pin an open table only when the driver acknowledges at least one of its rows. */
	readonly onPublish?: (count: number) => void;
}

/** Blocks that end on their own line: what follows them directly cannot pull them into another block. */
const SELF_TERMINATING: Readonly<Record<string, true>> = { heading: true, hr: true, math: true };

/**
 * How many leading top-level tokens are settled: everything before the last
 * block, when a blank line (or a block that ends itself) separates them and
 * no list before it could take a continuation item.
 */
function settledCount(tokens: readonly Token[], source: string): number {
	let last = tokens.length - 1;
	while (last >= 0 && tokens[last]!.type === "space") last--;
	if (last <= 0) return 0;
	// The head ends before the block being written, or before a display math opener left open: it pairs
	// with a closer arriving later, across blank lines.
	let cut = last;
	let next = 0;
	for (let i = 0; i < last; i++) {
		const token = tokens[i]!;
		if (token.type !== "math" && token.type !== "code" && OPEN_DISPLAY_MATH.test(token.raw)) {
			cut = i;
			break;
		}
		next += token.raw.length;
	}
	for (; ;) {
		let settled = cut;
		while (settled > 0 && tokens[settled - 1]!.type === "space") settled--;
		if (settled === 0) return 0;
		const before = tokens[settled - 1]!;
		// A fence that interrupts a paragraph ends it as surely as a blank line.
		const separated =
			settled < cut ||
			SELF_TERMINATING[before.type] === true ||
			isClosedFence(before) ||
			(before.type === "paragraph" && opensFence(tokens[settled]));
		if (!separated) return 0;
		// What the block after the head (past the blank lines) may still turn into decides: a block it may
		// still join stays out of the head too.
		if (!joinsAt(before, source, next)) return settled;
		for (let i = settled - 1; i < cut; i++) next -= tokens[i]!.raw.length;
		cut = settled - 1;
	}
}

/**
 * Whether text from `next` on can still join the block `before` it, after
 * blank lines: a same-marker item or an indented line continues a list
 * (`1. a\n\n2`, then `2.`), an indented line continues indented code.
 */
function joinsAt(before: Token, source: string, next: number): boolean {
	if (before.type === "list")
		return !LIST_ENDED.test(source.slice(next, next + 1)) || listMayContinueAt(source, next, before.raw);
	if (before.type === "code" && (before as Tokens.Code).codeBlockStyle === "indented")
		return !INDENT_ENDED.test(source.slice(next, next + 4));
	return false;
}

/** A line whose text starts at column 0: appends can continue a list above it only with a marker. */
const LIST_ENDED = /^\S/;
/** A line whose text starts within three columns: appends cannot make it continue indented code. */
const INDENT_ENDED = /^ {0,3}\S/;
/** A display math opener at the start of a line (after quote or list indentation). */
const OPEN_DISPLAY_MATH = /(?:^|\n)[ \t>]*(?:\$\$|\\\[|\\begin\{)/;

function isClosedFence(token: Token): boolean {
	return closedFenceEnd(token) !== undefined;
}

/** Rows of the settled heads of streaming documents, by prefix (see `renderMarkdownFrame`). */
const settledHeads = new LRUCache<string, readonly string[]>({ max: 64 });

/**
 * A cache key for blocks rendered under `options` at `width` with the
 * document's reference definitions `links`; undefined when options hold
 * callbacks.
 */
function blockKey(width: number, options: MarkdownOptions, links: string): string | undefined {
	if (options.linkTarget || options.marks) return undefined;
	return [
		themeCacheId(options.theme),
		width,
		widthEpoch(),
		options.paddingX ?? 0,
		options.colorful ?? true,
		options.hyperlinks ?? false,
		drawsLinkUrls(options),
		options.textSizing ?? false,
		options.mermaid ?? true,
		options.codeFrame ?? false,
		options.textStyle ?? "",
		options.codeIndent ?? 2,
		options.boxedCode ?? false,
		options.linkSchemes?.join(",") ?? "",
		options.linkSchemes?.length ? (options.styledUnderlines ?? false) : false,
		links,
	].join("|");
}

/** Whether named links draw their ` (href)` suffix: always without OSC 8, where the label alone loses the target. */
function drawsLinkUrls(options: MarkdownOptions): boolean {
	return options.linkUrls !== false || options.hyperlinks !== true;
}

/** The reference definitions of a lexed document, as a key part ("" when there are none). */
function linksKey(tokens: TokensList): string {
	for (const _ in tokens.links) return JSON.stringify(tokens.links);
	return "";
}

/**
 * A streaming document's settled head, lexed once: the leading top-level
 * tokens that text appended to the document can no longer change
 * ({@link settledCount}). A later frame whose source extends this frame's
 * lexes only what follows the head; the result equals lexing it whole, since
 * the head's tokens are final and every block tokenizer reads only the text
 * from its own start. Two things read across that boundary and keep a head
 * from being kept: reference definitions (they resolve links document-wide)
 * and display math or bare environments (an opener in the head pairs with a
 * closer arriving later).
 */
interface StreamHead {
	/** Source of the stream's latest frame; the next frame reuses the head only when it extends it. */
	source: string;
	/** Concatenated raws of `tokens`: a prefix of every later frame's normalized source. */
	prefix: string;
	tokens: readonly Token[];
}

/** Recent stream heads, most recent first (one per document streaming at once). */
const streamHeads: StreamHead[] = [];
const STREAM_HEADS = 8;
/** What makes a head's tokens depend on text after it: display math openers, bare environments. */
const CROSS_BLOCK = /\$\$|\\\[|\\begin\{/;

/** Tokens of a streaming frame, through the head of an earlier frame `source` extends. */
function lexStream(source: string, normalized: string): { tokens: Token[]; links: string; head?: StreamHead } {
	for (let i = 0; i < streamHeads.length; i++) {
		const head = streamHeads[i]!;
		if (!source.startsWith(head.source) || !normalized.startsWith(head.prefix)) continue;
		const tail = lexMarkdown(normalized.slice(head.prefix.length));
		if (linksKey(tail) !== "") {
			// A definition resolves links document-wide from now on: this stream lexes whole.
			streamHeads.splice(i, 1);
			break;
		}
		if (i > 0) {
			streamHeads.splice(i, 1);
			streamHeads.unshift(head);
		}
		return { tokens: head.tokens.concat(tail), links: "", head };
	}
	const tokens = lexMarkdown(normalized);
	return { tokens, links: linksKey(tokens) };
}

/**
 * Remember the settled head of a streaming frame for the frames after it.
 * {@link settledCount} can call a head settled that the last block, still
 * being written, joins later: a list it asks about where the blank rows
 * before that block start (`1. a\n\n7`, then `7.`), a list or indented code
 * that an indented line continues (`- a\n\n    `, then `    b`). Such a head
 * is not kept; the frames after it lex from the last head kept.
 */
function keepStreamHead(
	source: string,
	tokens: readonly Token[],
	settled: number,
	links: string,
	head: StreamHead | undefined,
): StreamHead | undefined {
	if (links !== "" || source.includes("\r")) return undefined;
	const kept = head?.tokens.length ?? 0;
	if (settled > kept) {
		let added = "";
		for (let i = kept; i < settled; i++) added += tokens[i]!.raw;
		if (!CROSS_BLOCK.test(added)) {
			const prefix = (head?.prefix ?? "") + added;
			if (head) {
				head.prefix = prefix;
				head.tokens = tokens.slice(0, settled);
			} else {
				head = { source, prefix, tokens: tokens.slice(0, settled) };
				streamHeads.unshift(head);
				if (streamHeads.length > STREAM_HEADS) streamHeads.pop();
			}
		}
	}
	if (head) head.source = source;
	return head;
}

/**
 * Rows of a settled head in a document that defines references: each block resolves them against the
 * definitions before it ({@link lexWithPriorDefinitions}), cached per block under those definitions.
 */
function renderPriorDefinitions(
	blocks: readonly Token[],
	from: number,
	inner: number,
	width: number,
	options: MarkdownOptions,
	open: boolean,
	copy?: FenceSource,
	tables?: TablePart,
): string[] {
	const lexed = lexWithPriorDefinitions(blocks, from);
	const keys = new Map<string, string | undefined>();
	const blockKeys = lexed.keys.map(links => {
		if (!keys.has(links)) keys.set(links, blockKey(width, options, links));
		return keys.get(links);
	});
	return renderPart(lexed.tokens, inner, width, options, blockKeys, open, copy, tables);
}

/** An info-bearing opener cannot become prose or be discarded as an orphan closing fence. */
function opensFence(token: Token | undefined): token is Tokens.Code {
	return (
		token?.type === "code" &&
		(token as Tokens.Code).codeBlockStyle !== "indented" &&
		fenceLanguage(token as Tokens.Code) !== undefined &&
		token.raw.includes("\n")
	);
}

/** An isolated open fence can publish completed lines. Figures stay wholly in the live tail. */
function streamingFence(
	tokens: readonly Token[],
	start: number,
	inner: number,
	width: number,
	options: MarkdownOptions,
): MarkdownFrame | undefined {
	let fence: Tokens.Code | undefined;
	for (let i = start; i < tokens.length; i++) {
		const token = tokens[i]!;
		if (isBlank(token)) continue;
		if (fence || token.type !== "code") return undefined;
		fence = token as Tokens.Code;
	}
	if (!fence || fence.codeBlockStyle === "indented" || isClosedFence(fence)) return undefined;
	if (!fence.raw.includes("\n")) return undefined;
	if (options.codeFigure && isFigureFence(fence, options.codeFigure.language)) return undefined;
	const lang = fenceLanguage(fence);
	// A bare fence can turn out to be an orphan close. Boxed mode retains its prior streaming look.
	if ((!options.boxedCode && !lang) || lang === "svg" || (lang === "mermaid" && options.mermaid !== false))
		return undefined;
	const r = createRenderer([fence], width, options, true);
	const complete = { lines: 0, rows: 0 };
	const rows = renderCode(r, fence, inner, complete);
	return { rows: padRows(rows, width, options.paddingX ?? 0), stable: complete.rows };
}

/** Once a new list item begins, the preceding items can leave the viewport. */
function streamingList(
	tokens: readonly Token[],
	start: number,
	inner: number,
	width: number,
	options: MarkdownOptions,
): MarkdownFrame | undefined {
	let list: Tokens.List | undefined;
	for (let i = start; i < tokens.length; i++) {
		const token = tokens[i]!;
		if (isBlank(token)) continue;
		if (list || token.type !== "list") return undefined;
		list = token as Tokens.List;
	}
	if (!list || list.items.length < 2) return undefined;
	// Publish only simple prose items. Leave nested blocks and constructs
	// that may depend on later input in the mutable tail.
	let items = 0;
	while (items < list.items.length - 1) {
		const item = list.items[items]!;
		if (
			item.raw.includes("[") ||
			CROSS_BLOCK.test(item.raw) ||
			item.tokens.some(token => !isBlank(token) && token.type !== "text" && token.type !== "paragraph")
		)
			break;
		items++;
	}
	if (items === 0) return undefined;
	const r = createRenderer([list], width, options, true);
	const progress = { items, rows: 0 };
	const rows = renderList(r, list, inner, r.prose, progress);
	return { rows: padRows(rows, width, options.paddingX ?? 0), stable: progress.rows };
}

/**
 * Keep the unfinished word and its soft-wrap seam live. A plain paragraph can still become a
 * Setext heading on a later update; the terminal verifies written rows and replays on that change.
 */
function streamingProseRows(tokens: readonly Token[], start: number, inner: number, rows: number): number {
	let paragraph: Token | undefined;
	for (let i = start; i < tokens.length; i++) {
		const token = tokens[i]!;
		if (isBlank(token)) continue;
		if (paragraph || token.type !== "paragraph") return 0;
		paragraph = token;
	}
	// A single intraword underscore (such as in an identifier) cannot open or
	// close emphasis. Other underscores can still pair with text that arrives later.
	if (!paragraph || /[\\`*[\]$<>|\x1b]|(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/u.test(paragraph.raw) ||
		TREE_BRANCH_GLYPH.test(paragraph.raw)) return 0;
	if (paragraph.raw.endsWith("\n")) return rows;
	const unfinished = /\S+$/u.exec(paragraph.raw)?.[0];
	return Math.max(0, rows - (!unfinished || visibleWidth(unfinished) > inner ? 1 : 2));
}

/** Rows of `source` at `width`, padded to the full width. Empty or blank sources have no rows. */
export function renderMarkdown(source: string, width: number, options: MarkdownOptions): string[] {
	return [...renderMarkdownFrame(source, width, options).rows];
}

function publishedTable(
	candidate: TablePart["candidate"],
	offset: number,
	fallback: number,
): Pick<MarkdownFrame, "stable" | "onPublish"> {
	if (!candidate) return { stable: fallback };
	return {
		stable: offset + candidate.stable,
		onPublish(count) {
			if (count > offset + candidate.start) candidate.lock();
		},
	};
}

/** `options` with the host's look where they leave `colorful`, `mermaid`, `linkUrls` or `codeFrame` unset. */
function withHostLook(options: MarkdownOptions): MarkdownOptions {
	if (
		options.colorful !== undefined &&
		options.mermaid !== undefined &&
		options.linkUrls !== undefined &&
		options.codeFrame !== undefined
	)
		return options;
	const look = markdownLook();
	return {
		...options,
		colorful: options.colorful ?? look.colorful,
		mermaid: options.mermaid ?? look.mermaid,
		linkUrls: options.linkUrls ?? look.linkUrls,
		codeFrame: options.codeFrame ?? look.codeFrame,
	};
}

/**
 * Rows of `source` at `width` and the stable prefix among them: the rows of
 * every block before the last one being written (and the blank row after
 * them), plus the top padding, plus finished fence lines, list items, or
 * table rows in the live block when eligible. With `stream` off nothing
 * is stable: the caller owns the whole document.
 */
export function renderMarkdownFrame(source: string, width: number, given: MarkdownOptions): MarkdownFrame {
	if (!source.trim()) return { rows: [], stable: 0 };
	const options = withHostLook(given);
	const stream = options.stream ?? false;
	const normalized = normalizeSource(source, stream);
	const inner = Math.max(1, width - 2 * (options.paddingX ?? 0));
	const paddingY = options.paddingY ?? 0;
	const copy =
		options.hyperlinks && options.codeCopyTarget && /`{3,}|~{3,}/.test(source) ? new FenceSource(source) : undefined;
	const tables: TablePart | undefined = options.tableLayout && normalized.includes("|")
		? { layout: options.tableLayout, index: 0 }
		: undefined;
	if (!stream) {
		const tokens = lexMarkdown(repairOrphanClosingFence(normalized));
		const key = blockKey(width, options, linksKey(tokens));
		const rows = renderPart(tokens, inner, width, options, key, false, copy, tables);
		return { rows: paddingY > 0 ? padVertically(rows, width, paddingY, []) : rows, stable: 0 };
	}
	const lexed = lexStream(source, normalized);
	const tokens = lexed.tokens;
	const lexicallySettled = settledCount(tokens, normalized);
	const head = keepStreamHead(source, tokens, lexicallySettled, lexed.links, lexed.head);
	// A raster may replace a closed fence asynchronously. Only prose ahead of the first figure
	// can enter scrollback before the whole reply settles.
	const figure = options.codeFigure;
	const figureIndex = figure ? tokens.findIndex(token => isFigureFence(token, figure.language)) : -1;
	const settled = figureIndex < 0 ? lexicallySettled : Math.min(lexicallySettled, figureIndex);
	const key = blockKey(width, options, lexed.links);
	// With reference definitions every block resolves them against the ones before it, the open tail
	// too: rows are a function of the source up to them, whatever the settled count is.
	const defined = lexed.links !== "";
	const liveBlock =
		streamingFence(tokens, settled, inner, width, options) ??
		(options.streamProseRows && !defined && figureIndex < 0
			? streamingList(tokens, settled, inner, width, options)
			: undefined);
	if (settled === 0) {
		const rows =
			liveBlock?.rows ??
			(defined
				? renderPriorDefinitions(tokens, 0, inner, width, options, true, copy, tables)
				: renderPart(tokens, inner, width, options, key, true, copy, tables));
		const ready = liveBlock?.stable ?? (options.streamProseRows ? streamingProseRows(tokens, 0, inner, rows.length) : 0);
		const stable = ready > 0 ? paddingY + ready : 0;
		return {
			rows: paddingY > 0 ? padVertically(rows, width, paddingY, []) : rows,
			...publishedTable(figureIndex < 0 ? tables?.candidate : undefined, paddingY, stable),
		};
	}
	// Rows of a settled head are a function of its source alone (each block resolves reference links
	// against the definitions before it), so they never change as the document grows: the terminal may
	// already hold them in history. Drawn once per prefix, options and width.
	let headRows: readonly string[] | undefined;
	// Copy targets depend on the exact bytes (not the normalized prefix key).
	let headTables = 0;
	if (tables) for (let i = 0; i < settled; i++) if (tokens[i]!.type === "table") headTables++;
	const headKey = copy || (headTables > 0 && tables?.layout.size) ? undefined : blockKey(width, options, "");
	let settledKey: string | undefined;
	if (headKey !== undefined) {
		let prefix = head?.tokens.length === settled ? head.prefix : undefined;
		if (prefix === undefined) {
			prefix = "";
			for (let i = 0; i < settled; i++) prefix += tokens[i]!.raw;
		}
		settledKey = `${headKey}|${Bun.hash(prefix).toString(36)}|${prefix.length}`;
		headRows = settledHeads.get(settledKey);
	}
	if (!headRows) {
		const headTokens = tokens.slice(0, settled);
		headRows =
			lexed.links === ""
				? renderPart(headTokens, inner, width, options, key, false, copy, tables)
				: renderPriorDefinitions(headTokens, 0, inner, width, options, false, copy, tables);
		if (settledKey !== undefined) settledHeads.set(settledKey, headRows);
	} else if (tables) tables.index += headTables;
	const tailRows =
		liveBlock?.rows ??
		(defined
			? renderPriorDefinitions(tokens, settled, inner, width, options, true, copy, tables)
			: renderPart(tokens.slice(settled), inner, width, options, key, true, copy, tables));
	const separator = headRows.length > 0 && tailRows.length > 0;
	const rows: string[] = [];
	for (let i = 0; i < paddingY; i++) rows.push(spaces(width));
	for (const row of headRows) rows.push(row);
	const prose =
		options.streamProseRows && figureIndex < 0 ? streamingProseRows(tokens, settled, inner, tailRows.length) : 0;
	const tailStart = rows.length + (separator ? 1 : 0);
	const stable = tailStart + (liveBlock?.stable ?? prose);
	if (separator) rows.push(spaces(width));
	for (const row of tailRows) rows.push(row);
	for (let i = 0; i < paddingY; i++) rows.push(spaces(width));
	return { rows, ...publishedTable(figureIndex < 0 ? tables?.candidate : undefined, tailStart, stable) };
}

/** `rows` between `count` blank rows above and below. */
function padVertically(rows: readonly string[], width: number, count: number, out: string[]): string[] {
	for (let i = 0; i < count; i++) out.push(spaces(width));
	for (const row of rows) out.push(row);
	for (let i = 0; i < count; i++) out.push(spaces(width));
	return out;
}
