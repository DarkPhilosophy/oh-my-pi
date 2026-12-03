/**
 * The jobs sheet in the terminal (`term.role = "omp.jobs.sheet"`): a heading
 * with the running count, the job tree (`>` marks the selected job), then
 * the selected job's caption or command, its facts on one line, its widget
 * and the tail of the output it shows.
 */
import { type Block, defineRolePainter, EMPTY_BLOCK } from "@oh-my-pi/pi-tui/term/paint";
import { replaceTabs, truncate, wrap } from "@oh-my-pi/pi-tui/text/width";
import { jobTreeGuide, type JobTreePlace } from "../../../modes/view-model/overlays/job-tree";
import type { JobWidgetView } from "../../../tools/details/job-widget";
import { jobWidgetRows } from "../tools/jobs/widget";
import { bindingGlyph, boxRows, selectNavGlyphs, termOf } from "../panels/common";

/** A job or subagent heading in the job tree. */
export type JobsTermRow = {
	readonly place: JobTreePlace;
	readonly label: string;
} & (
		| { readonly kind: "agent" }
		| { readonly kind: "job"; readonly status: string; readonly type: string; readonly age: string }
	);

/** The selected job's facts. */
export interface JobsTermDetail {
	/** The model's summary of what the selected job does. */
	readonly caption?: string;
	readonly command?: string;
	/** `cwd … · pid … · exit … · local://….log`. */
	readonly facts: string;
	readonly widget?: JobWidgetView;
	readonly outputNote?: string;
	/** The shown output's text. */
	readonly output?: string;
}

/** The sheet's term facts. */
export type JobsSheetTerm = {
	readonly role: "omp.jobs.sheet";
	readonly running: number;
	readonly rows: readonly JobsTermRow[];
	/** Index of the selected job, not counting headings (-1: none). */
	readonly selected: number;
	readonly cancellable: boolean;
	readonly detail?: JobsTermDetail;
};

/** Command lines shown before the count of the rest. */
const COMMAND_LINES = 12;
/** Output lines shown from its end. */
const OUTPUT_TAIL_LINES = 8;
/** Detail rows are indented under the list. */
const DETAIL_INDENT = "   ";
/** The widget never draws wider. */
const WIDGET_MAX_WIDTH = 80;

defineRolePainter("col", "omp.jobs.sheet", (node, cx): Block => {
	const term = termOf<JobsSheetTerm>(node);
	if (cx.width < 5) return EMPTY_BLOCK;
	const width = cx.width - 4;
	const theme = cx.theme;
	const entries = term.rows ?? [];
	const rows: string[] = [""];
	if (entries.length === 0) rows.push(theme.fg("muted", "No background jobs"));
	let jobIndex = 0;
	for (const entry of entries) {
		const guide = jobTreeGuide(entry.place, theme.symbols);
		if (entry.kind === "agent") {
			rows.push(truncate(`  ${guide}${entry.label}`, width));
			continue;
		}
		const marker = jobIndex++ === term.selected ? "> " : "  ";
		rows.push(truncate(`${marker}${guide}${entry.status}  ${entry.type} ${entry.age}  ${entry.label}`, width));
	}
	const detail = term.detail;
	if (detail) {
		const inner = Math.max(1, width - DETAIL_INDENT.length);
		const indent = (line: string): string => truncate(`${DETAIL_INDENT}${line}`, width);
		if (detail.caption)
			for (const line of wrap(replaceTabs(detail.caption), inner)) rows.push(indent(theme.fg("muted", line)));
		if (detail.command !== undefined) {
			const lines = wrap(replaceTabs(detail.command), inner);
			for (const line of lines.slice(0, COMMAND_LINES)) rows.push(indent(line));
			if (lines.length > COMMAND_LINES) rows.push(indent(`… ${lines.length - COMMAND_LINES} more command lines`));
		}
		if (detail.facts) rows.push(indent(detail.facts));
		if (detail.widget)
			for (const line of jobWidgetRows(theme, detail.widget, Math.min(inner, WIDGET_MAX_WIDTH)))
				rows.push(indent(line));
		if (detail.outputNote) rows.push(indent(theme.fg("muted", detail.outputNote)));
		const output = (detail.output ?? "").replace(/\n+$/, "");
		if (output) for (const line of output.split("\n").slice(-OUTPUT_TAIL_LINES)) rows.push(indent(replaceTabs(line)));
	}
	const controls = [
		...(jobIndex > 0 ? [`${selectNavGlyphs()} select`] : []),
		...(term.cancellable ? ["x cancel"] : []),
		`${bindingGlyph("tui.select.cancel", "escape")} close`,
	];
	rows.push("", ...wrap(theme.fg("muted", controls.join(" · ")), width));
	return { rows: boxRows(theme, `Background jobs · ${term.running ?? 0} running`, rows, cx.width) };
});
