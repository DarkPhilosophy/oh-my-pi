import { SgrState, stripEscapes } from "../ansi";
import { padTo, visibleWidth, wrap } from "../width";

const CONTINUATION: Readonly<Record<string, string>> = { "├": "│", "┣": "┃", "╠": "║" };
const BRANCH = /[├┣╠└┗╚╰][─━═]/u;
const GUIDE = /^(?:(?:\x1b\[[0-9;:]*m)*[│┃║├┣╠└┗╚╰─━═ ])+/u;
const MIN_NODE_WIDTH = 8;

/** A paragraph may need a different wrap once one of its tree nodes grows. */
export const TREE_BRANCH_GLYPH = /[├┣╠└┗╚╰]/u;

function guidePrefix(line: string, width: number): string {
	if (visibleWidth(line) <= width) return "";
	const prefix = GUIDE.exec(line)?.[0];
	if (!prefix || prefix.length === line.length || !BRANCH.test(stripEscapes(prefix))) return "";
	return width - visibleWidth(prefix) >= MIN_NODE_WIDTH ? prefix : "";
}

/** Wrap tree-shaped prose under its node text, keeping the correct open ancestor rails. */
export function wrapProse(text: string, width: number): string[] {
	if (width < MIN_NODE_WIDTH || !TREE_BRANCH_GLYPH.test(text)) return wrap(text, width);
	const lines = text.split("\n");
	const prefixes = lines.map(line => guidePrefix(line, width));
	if (!prefixes.some(Boolean)) return wrap(text, width);

	const out: string[] = [];
	const carry = new SgrState();
	for (const [i, line] of lines.entries()) {
		const prior = carry.open();
		const prefix = prefixes[i]!;
		if (prefix === "") out.push(...wrap(prior + line, width));
		else {
			const guidesWidth = visibleWidth(prefix);
			const active = carry.feed(prefix).open();
			const body = wrap(active + line.slice(prefix.length), width - guidesWidth);
			const first = body[0] ?? "";
			out.push(prior + prefix + (first.startsWith(active) ? first.slice(active.length) : first));
			if (body.length > 1) {
				const guides = prefix.replace(/[├┣╠└┗╚╰─━═]/gu, glyph => CONTINUATION[glyph] ?? " ");
				const rail = prior + padTo(guides, guidesWidth) + (active ? "\x1b[0m" : "");
				for (const row of body.slice(1)) out.push(rail + row);
			}
		}
		// Use source escapes, not resets added by the wrapper at visual row seams.
		carry.feed(line.slice(prefix.length));
	}
	return out;
}
