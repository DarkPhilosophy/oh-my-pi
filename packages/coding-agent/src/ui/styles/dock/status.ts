/** Activity line (`row` `omp.hud.activity`): the status rows, and the idle trailer docked right. */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, EMPTY_BLOCK, type PaintContext, roleOf } from "@oh-my-pi/pi-tui/term/paint";
import { truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { StatusHudModel } from "../../dock/status";
import { termOf } from "../messages/fill";

function paintActivity(node: UiNode, cx: PaintContext): Block {
	const model = termOf<{ status: StatusHudModel }>(node).status;
	if (!model) return EMPTY_BLOCK;
	const status = node.children().find(child => roleOf(child) === "omp.hud.status");
	const block = status ? cx.paint(status, cx.width) : EMPTY_BLOCK;
	if (block.rows.length > 0) return block;
	const trailer = model.idleTrailer();
	if (!trailer) return EMPTY_BLOCK;
	return {
		rows: ["", `${" ".repeat(Math.max(0, cx.width - visibleWidth(trailer)))}${truncate(trailer, cx.width)}`],
	};
}

defineRolePainter("row", "omp.hud.activity", paintActivity);
