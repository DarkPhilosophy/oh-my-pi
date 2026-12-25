/** `legacy`: the rows a tool's render hooks draw (`term.parts`), padded inside the custom-tool box. */
import { isUiNode, type UiNode } from "@oh-my-pi/pi-tui";
import type { Block, PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { offsetBlock, stack, styledText } from "@oh-my-pi/pi-tui/term/painters/layout";
import { truncate } from "@oh-my-pi/pi-tui/text/width";
import { paintRows } from "../../extensions/render-output";
import type { LegacyTerm, ToolRenderPart } from "../../tools/legacy";
import { tint, tintRow } from "./default";
import { wrapLines } from "./file-common";
import { frameInner, frameRows } from "./frame";
import { defineToolLook, type ToolProps, toolProps } from "./look";

/** Stack hook output without losing interactive nodes' hit regions. */
export function paintLegacyParts(cx: PaintContext, parts: readonly ToolRenderPart[], width: number): Block {
	return stack(
		parts.map(part => (isUiNode(part) ? cx.paint(part, width) : { rows: paintRows(part, width) })),
		0,
	);
}

/** The tool's own name, over output whose hooks draw no title. */
function fallbackTitle(cx: PaintContext, props: ToolProps): string {
	return cx.theme.style("toolTitle strong", styledText(cx.theme, props.title));
}

function paintLegacy(node: UiNode, cx: PaintContext): Block {
	const props = toolProps(node);
	const term = props.term as Partial<LegacyTerm> | undefined;
	const width = cx.width;
	const inner = term?.boxed ? Math.max(1, width - 2) : width;
	const parts = paintLegacyParts(cx, term?.parts ?? [], inner);
	const block = term?.fallbackTitle ? stack([{ rows: [truncate(fallbackTitle(cx, props), inner)] }, parts], 0) : parts;
	if (!term?.boxed || block.rows.length === 0) return block;
	const key = tint(props);
	const rows = ["", ...block.rows.map(line => ` ${line}`), ""].map(row => tintRow(cx.theme, key, row, width));
	return { rows, ...offsetBlock(block, 1, 1) };
}

defineToolLook("legacy", {
	paint: paintLegacy,
	viewport(node, cx) {
		const room = cx.height ?? 0;
		const width = frameInner(cx.width);
		const props = toolProps(node);
		const term = props.term as Partial<LegacyTerm> | undefined;
		if (room < 3 || width < 1 || !term?.boxed || !term.parts?.length) return undefined;
		const lines = wrapLines(paintLegacyParts(cx, term.parts, width).rows, width);
		if (lines.length <= room - 2) return undefined;
		return {
			rows: frameRows(cx.theme, cx.width, {
				head: term.fallbackTitle ? fallbackTitle(cx, props) : undefined,
				bg: tint(props),
				sections: [{ lines: lines.slice(2 - room) }],
			}),
		};
	},
});
