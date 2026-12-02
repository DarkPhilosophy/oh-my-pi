/**
 * `legacy`: a tool whose render hooks draw its terminal rows (`term.parts`,
 * see `src/ui/tools/legacy.ts`: rows objects and nodes, in order), inside the
 * transcript's custom-tool box: one cell of padding left and right, one blank
 * row above and below; nothing at all when the hooks draw nothing.
 */
import { isUiNode, type UiNode } from "@oh-my-pi/pi-tui";
import type { Block, PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { EMPTY_BLOCK } from "@oh-my-pi/pi-tui/term/paint";
import { styledText } from "@oh-my-pi/pi-tui/term/painters/layout";
import { truncate } from "@oh-my-pi/pi-tui/text/width";
import { paintRows } from "../../extensions/render-output";
import type { LegacyTerm, ToolRenderPart } from "../../tools/legacy";
import { tint, tintRow } from "./default";
import { wrapLines } from "./file-common";
import { frameInner, frameRows } from "./frame";
import { defineToolLook, toolProps } from "./look";

/** The rows of a tool's drawn parts at `width`. */
export function legacyPartRows(cx: PaintContext, parts: readonly ToolRenderPart[], width: number): string[] {
	const lines: string[] = [];
	for (const part of parts) lines.push(...(isUiNode(part) ? cx.paint(part, width).rows : paintRows(part, width)));
	return lines;
}

function paintLegacy(node: UiNode, cx: PaintContext): Block {
	const props = toolProps(node);
	const term = props.term as Partial<LegacyTerm> | undefined;
	const width = cx.width;
	const inner = term?.boxed ? Math.max(1, width - 2) : width;
	const lines = legacyPartRows(cx, term?.parts ?? [], inner);
	if (term?.fallbackTitle)
		lines.unshift(truncate(cx.theme.style("toolTitle strong", styledText(cx.theme, props.title)), inner));
	if (lines.length === 0) return EMPTY_BLOCK;
	if (!term?.boxed) return { rows: lines };
	const key = tint(props);
	return { rows: ["", ...lines.map(line => ` ${line}`), ""].map(row => tintRow(cx.theme, key, row, width)) };
}

defineToolLook("legacy", {
	paint: paintLegacy,
	viewport(node, cx) {
		const room = cx.height ?? 0;
		const width = frameInner(cx.width);
		const props = toolProps(node);
		const term = props.term as Partial<LegacyTerm> | undefined;
		if (room < 3 || width < 1 || !term?.boxed || !term.parts?.length) return undefined;
		const lines = wrapLines(legacyPartRows(cx, term.parts, width), width);
		if (lines.length <= room - 2) return undefined;
		return {
			rows: frameRows(cx.theme, cx.width, {
				head: term.fallbackTitle
					? cx.theme.style("toolTitle strong", styledText(cx.theme, props.title))
					: undefined,
				bg: tint(props),
				sections: [{ lines: lines.slice(2 - room) }],
			}),
		};
	},
});
