import type { Token, Tokens } from "./lexer";

const TAB = "   ";
const OSC8_ST = /(\x1b\]8;[^\x07\x1b]*)\x1b\\/g;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})[^\n]*(?:\n|$)/;
const FENCE_CLOSE = /\n {0,3}(`{3,}|~{3,})[ \t]*(?:\n[ \t]*)*$/;

/** The display lexer's normalization, also used to align fences with the raw input. */
export function normalizeMarkdownSource(source: string): string {
	const tabbed = source.includes("\t") ? source.replaceAll("\t", TAB) : source;
	return tabbed.includes("\x1b") ? tabbed.replace(OSC8_ST, "$1\x07") : tabbed;
}

/** The original opener, not a synthetic triple-backtick marker for indented code. */
export function fenceDelimiter(token: Token): string | undefined {
	if (token.type !== "code" || (token as Tokens.Code).codeBlockStyle === "indented") return undefined;
	return FENCE_OPEN.exec(token.raw)?.[1];
}

/** Where a genuinely closed fence's body ends in its lexed raw input. */
export function closedFenceEnd(token: Token): number | undefined {
	const opener = fenceDelimiter(token);
	const close = FENCE_CLOSE.exec(token.raw);
	const marker = close?.[1];
	return opener && close && marker && marker[0] === opener[0] && marker.length >= opener.length
		? close.index
		: undefined;
}

interface SourceLine {
	readonly text: string;
	readonly eol: string;
	readonly normalized: string;
}

interface LineSpan {
	readonly start: number;
	readonly end: number;
}

/** The suffix after Marked stripped a quote/list prefix; a tab crossing that boundary becomes spaces. */
function rawSuffix(line: SourceLine, suffix: string): string {
	const prefix = line.normalized.length - suffix.length;
	let column = 0;
	let offset = 0;
	while (column < prefix) column += line.text[offset++] === "\t" ? TAB.length : 1;
	return " ".repeat(column - prefix) + line.text.slice(offset);
}

/**
 * Positional pairing of lexed blocks with their original rows. Child blocks are
 * searched only inside their enclosing token and in source order. The lexer
 * determines which lines belong to a fence (rather than interpreting matching
 * text in HTML comments, prose, or another fence as its opening line).
 */
export class FenceSource {
	#lines: SourceLine[] | undefined;
	#next = 0;

	constructor(readonly source: string) {}

	#sourceLines(): readonly SourceLine[] {
		if (this.#lines) return this.#lines;
		const parts = this.source.split(/(\r\n|\r|\n)/);
		return (this.#lines = parts
			.filter((_, i) => i % 2 === 0)
			.map((text, i) => ({
				text,
				eol: parts[i * 2 + 1] ?? "",
				normalized: normalizeMarkdownSource(text),
			})));
	}

	#locate(raw: string, from: number, to: number, container: boolean): LineSpan | undefined {
		const source = this.#sourceLines();
		const rows = raw.replace(/\n+$/, "").split("\n");
		const matches = (at: number, row: string): boolean => {
			const actual = source[at]!.normalized;
			return container ? actual.endsWith(row) : actual === row;
		};
		for (let start = from; start + rows.length <= to; start++) {
			if (rows.every((row, i) => matches(start + i, row))) return { start, end: start + rows.length };
		}
		return undefined;
	}

	readBlock(token: Token): ReadonlyMap<Token, string> | undefined {
		const lines = this.#sourceLines();
		const span = this.#locate(token.raw, this.#next, lines.length, false);
		if (!span) return undefined;
		this.#next = span.end;
		if (token.type !== "code" && token.type !== "list" && token.type !== "blockquote") return undefined;
		const bodies = new Map<Token, string>();
		this.#visit(token, span, bodies);
		return bodies.size > 0 ? bodies : undefined;
	}

	#visit(token: Token, span: LineSpan, bodies: Map<Token, string>): void {
		if (token.type === "blockquote" || token.type === "list_item") {
			this.#children((token as Tokens.Blockquote | Tokens.ListItem).tokens, span, bodies);
		} else if (token.type === "list") {
			this.#children((token as Tokens.List).items, span, bodies);
		} else if (token.type === "code") {
			const end = closedFenceEnd(token);
			if (end === undefined) return;
			const rows = token.raw.slice(0, end).split("\n").slice(1);
			const lines = this.#sourceLines();
			bodies.set(
				token,
				rows
					.map((row, i) => {
						const line = lines[span.start + i + 1]!;
						return rawSuffix(line, row) + (i < rows.length - 1 ? line.eol : "");
					})
					.join(""),
			);
		}
	}

	#children(tokens: readonly Token[], parent: LineSpan, bodies: Map<Token, string>): void {
		let from = parent.start;
		for (const token of tokens) {
			if (token.raw.trim() === "") continue;
			const span = this.#locate(token.raw, from, parent.end, true);
			if (!span) continue;
			from = span.end;
			this.#visit(token, span, bodies);
		}
	}
}
