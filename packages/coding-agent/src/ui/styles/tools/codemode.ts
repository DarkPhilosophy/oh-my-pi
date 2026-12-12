import { truncate, visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import { PREVIEW_LIMITS } from "../../../utils/render-utils";
import { expandHint, frameInner, frameRows, type FrameSection } from "./frame";
import { defineToolLook, isExpanded, toolProps } from "./look";
import { statusHead } from "./yield";

const STEP = "omp.tool.codemode.step.";

defineToolLook("codemode", {
	animated: true,
	margin: true,
	paint(node, cx) {
		const props = toolProps(node);
		const width = Math.max(1, frameInner(cx.width));
		const { theme } = cx;
		const head = statusHead(cx, props);
		const short = visibleWidth(head) + 6 <= cx.width;
		let rows: string[] = short ? [] : wrap(head, width);
		const sections: FrameSection[] = [{ lines: rows }];
		const expanded = isExpanded(props);
		const limit = PREVIEW_LIMITS.OUTPUT_COLLAPSED;
		for (const child of node.children()) {
			if (child.kind === "image") continue;
			const role = (child.props() as { role?: string }).role;
			if (role === "omp.tool.codemode.section") {
				const label = cx.paint(child, width).rows[0]?.trimEnd();
				rows = [];
				sections.push({ label, lines: rows });
				continue;
			}
			const icon = role?.startsWith(STEP) ? theme.symbols.symbol(role.slice(STEP.length)) : "";
			const prefix = icon ? `${theme.fg("accent", icon)} ` : "";
			const indent = visibleWidth(prefix);
			const body = cx.paint(child, Math.max(1, width - indent)).rows;
			if (icon) {
				for (const [i, line] of body.entries()) rows.push(`${i ? " ".repeat(indent) : prefix}${line}`);
			} else if (!expanded && role === "omp.tool.codemode.output" && body.length > limit * 2) {
				rows.push(...body.slice(0, limit));
				rows.push(truncate(theme.fg("dim", `  … ${body.length - limit * 2} rows omitted`), width));
				rows.push(...body.slice(-limit));
			} else rows.push(...body);
		}
		return {
			rows: frameRows(theme, cx.width, {
				head: short ? head : undefined,
				sections,
				foot: expanded ? undefined : expandHint(theme),
				bg: "toolSuccessBg",
				border: props.status === "error" ? "error" : props.status === "running" ? "accent" : "dim",
			}),
		};
	},
});
