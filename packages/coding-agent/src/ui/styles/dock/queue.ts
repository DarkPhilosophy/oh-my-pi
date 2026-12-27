/** Terminal queue: one dashed box per message, with a shared edit/expand hint. */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, EMPTY_BLOCK, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { padTo, truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import { keyLabel } from "../../keys/hints";
import type { QueuedMessageGroup, QueuePreview } from "../../dock/queue";
import { termOf } from "../messages/fill";
import { flattenRichText } from "@oh-my-pi/pi-wire";
import { richTextToSpans } from "../../../atoms";
import { formatVisionMarker } from "../../../modes/view-model/prompt/composer-attachments";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import { sanitizeText } from "@oh-my-pi/pi-utils";

function paintQueue(node: UiNode, cx: PaintContext): Block {
	const { groups, key, preview } = termOf<{
		groups: readonly QueuedMessageGroup[];
		key: string;
		preview?: QueuePreview;
	}>(node);
	if (!groups?.length || cx.width <= 0) return EMPTY_BLOCK;
	const { theme, width } = cx;
	const symbols = theme.symbols;
	const box = symbols.box;
	const ascii = symbols.preset === "ascii";
	const rule = ascii ? box.horizontal : "╌";
	const side = ascii ? box.vertical : "╎";
	const branch = `${symbols.symbol("tree.branch")} `;
	const last = `${symbols.symbol("tree.last")} `;
	const gutterWidth = visibleWidth(branch);
	const continuation = padTo(symbols.symbol("tree.vertical"), gutterWidth);
	const contentWidth = Math.max(1, width - 4 - gutterWidth);
	const bodyLimit = preview ? Math.max(0, preview.rows - 2) : Infinity;
	const border = (text: string) => theme.fg("border", text);
	const edge = (left: string, right: string, label: string, title = false): string => {
		const room = Math.max(0, width - 3);
		const shown = label ? truncate(` ${label} `, room) : "";
		return truncate(
			border(left + rule) +
				(title ? theme.style("strong", theme.fg("accent", shown)) : theme.fg("muted", shown)) +
				border(rule.repeat(room - visibleWidth(shown)) + right),
			width,
			"",
		);
	};
	const rows = [""];
	let canToggle = false;
	let count = "";
	for (const { kind, messages } of groups) {
		const title = kind === "steering" ? "Steer" : "Follow-up";
		for (const message of messages) {
			if (rows.length > 1) rows.push(edge(box.bottomLeft, box.bottomRight, count));
			rows.push(edge(box.topLeft, box.topRight, title, true));
			const lines = sanitizeText(
				replaceTabs(
					richTextToSpans(
						flattenRichText(message).map(part =>
							typeof part !== "string" && (part.type === "image" || part.type === "video")
								? formatVisionMarker(
										part.type,
										part.ref ?? part.n,
										part.dims && { width: part.dims.w, height: part.dims.h },
									)
								: part,
						),
					)
						.map(span => span.t)
						.join(""),
				).replace(/\r\n?/g, "\n"),
			).split("\n");
			let visual = 0;
			let hidden = 0;
			let hiddenCells = 0;
			for (let logical = 0; logical < lines.length; logical++) {
				const chunks = wrap(lines[logical]!, contentWidth);
				if (chunks.length === 0) chunks.push("");
				for (let i = 0; i < chunks.length; i++) {
					const text = chunks[i]!;
					const pastLimit = visual++ >= bodyLimit;
					canToggle ||= pastLimit;
					if (pastLimit && !preview?.expanded) {
						hidden++;
						hiddenCells += visibleWidth(text);
						continue;
					}
					const gutter =
						i > 0 ? continuation : logical === lines.length - 1 && chunks.length === 1 ? last : branch;
					rows.push(
						truncate(
							`${border(side)} ${theme.fg("muted", gutter)}${padTo(truncate(text, contentWidth, ""), contentWidth)} ${border(side)}`,
							width,
							"",
						),
					);
				}
			}
			count = hidden > 0 ? `+${hidden} rows · ${hiddenCells} chars` : "";
		}
	}
	if (rows.length === 1) return EMPTY_BLOCK;
	const toggle =
		preview?.toggleKey && canToggle
			? `${keyLabel(theme, preview.toggleKey)} to ${preview.expanded ? "collapse" : "expand"}`
			: "";
	const room = Math.max(0, width - 5 - (count ? visibleWidth(count) + 3 : 0));
	const recall = keyLabel(theme, key ?? "alt+up");
	const actions = toggle && `, ${toggle}`;
	const fullHint = `${recall} (or Up) to edit${actions}`;
	const plainHint = `${recall} to edit${actions}`;
	const hint =
		visibleWidth(fullHint) <= room ? fullHint : visibleWidth(plainHint) <= room ? plainHint : toggle || plainHint;
	const start = truncate(hint, room);
	const footer = count && start ? `${start} · ${count}` : count || start;
	rows.push(edge(box.bottomLeft, box.bottomRight, footer));
	return { rows };
}

defineRolePainter("col", "omp.queue", paintQueue);
