/**
 * `bash`: a shell call as one rounded frame.
 *
 * The command (dim `$ cd … && ENV=…` prefix, highlighted command) on top,
 * an `Output` section (named for the pipe or redirected file it shows instead,
 * `term.source`) with the cards of the tool commands the run invoked
 * and then the output's tail, and the facts in the bottom
 * edge: the live clock while running, then wall time / timeout, job and
 * service state, exit code. The running glyph is confined to the Output divider;
 * the command frame stays neutral while the result and status change.
 *
 * Reads the run box (`code#input`, `ansi#output`) and {@link BashTerm}.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import type { Block, PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { ansiLines } from "@oh-my-pi/pi-tui/term/painters/ansi";
import { offsetBlock, stack } from "@oh-my-pi/pi-tui/term/painters/layout";
import { highlightCode } from "@oh-my-pi/pi-tui/text/highlight";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import type { ShellVizPresentation } from "@oh-my-pi/pi-wire";
import { renderCopyChip } from "../../../utils/copy-chip";
import type { BashStat, BashTerm } from "../../tools/bash";
import { resultPictures, withoutDrawnPlaceholders, wrapLines } from "./file-common";
import {
	bracketed,
	capCommandLines,
	frameInner,
	type FrameSpec,
	outputStageLabel,
	paintFrame,
	PREVIEW_WINDOW_ROWS,
	runningMs,
	type StageWidths,
	type StatusLine,
	statusLine,
	statusIcon,
	tailRows,
	viewportPreviewRows,
} from "./frame";
import { defineToolLook, isExpanded, toolProps } from "./look";
import { shellVizRows } from "./shell-viz";
import { toolCommandBlock } from "./tool-command";

/** A child of `node` by key, searched depth-first. */
export function findChild(node: UiNode, key: string): UiNode | undefined {
	for (const child of node.children()) {
		if (child.key() === key) return child;
		const nested = findChild(child, key);
		if (nested) return nested;
	}
	return undefined;
}

/** The text prop of a node. */
export function nodeText(node: UiNode | undefined): string {
	return ((node?.props() as { text?: string } | undefined)?.text ?? "") as string;
}

/** `1.5s`, `4s`: a clock reading (whole seconds above a second). */
function clockText(ms: number): string {
	if (ms < 1000) return `${Math.floor(ms)}ms`;
	if (ms < 60_000) return `${(Math.round(ms / 100) / 10).toFixed(1)}s`;
	const mins = Math.floor(ms / 60_000);
	const secs = Math.floor((ms % 60_000) / 1000);
	return secs > 0 ? `${mins}m${secs}s` : `${mins}m`;
}

/** Command rows: the dim `$ prefix` ahead of the highlighted first line. */
export function commandLines(theme: Theme, command: string, prefix: string, lang = "bash"): string[] {
	const lead = theme.fg("dim", prefix ? `$ ${prefix} ` : "$ ");
	const lines = highlightCode(command, lang, theme);
	if (lines.length === 0) return [lead.trimEnd()];
	return lines.map((line, i) => (i === 0 ? `${lead}${line}` : line));
}

function statText(theme: Theme, stat: BashStat): string {
	const icon = stat.icon ? (stat.icon.includes(".") ? theme.symbols.symbol(stat.icon) : stat.icon) : "";
	const text = icon ? `${icon}${stat.iconSeparator ?? " "}${stat.text}` : stat.text;
	return theme.fg(stat.color ?? "dim", text);
}

function paintBash(node: UiNode, cx: PaintContext): Block {
	return bashFrame(node, cx) ?? { rows: [] };
}

const shellFrameWidths = new WeakMap<UiNode, { columns: number; expanded: boolean; widths: StageWidths }>();

function bashFrame(node: UiNode, cx: PaintContext, height?: number): Block | undefined {
	const props = toolProps(node);
	const term = (props.term ?? {}) as Partial<BashTerm>;
	const theme = cx.theme;
	const width = cx.width;
	const expanded = isExpanded(props);
	const input = findChild(node, "input");
	const commandPrefix = term.prefix ?? "";
	let lines: string[];
	if (input?.kind === "shell" && (term.result || props.status !== "cancelled")) {
		// The engine's reading of the command; its working directory and env lead on their own row.
		const presentation = (input.props() as { presentation: ShellVizPresentation }).presentation;
		lines = [
			...(commandPrefix ? [theme.fg("dim", `$ ${commandPrefix} `)] : []),
			...shellVizRows(presentation, theme, frameInner(width), false),
		];
	} else {
		// A sealed call without a result has no executed trace; show its recorded command, not speculative steps.
		const command = props.command ?? nodeText(input);
		const body =
			commandPrefix && command.startsWith(`${commandPrefix} `) ? command.slice(commandPrefix.length + 1) : command;
		lines = commandLines(theme, body, commandPrefix);
	}
	const inputRows =
		height !== undefined || expanded
			? lines
			: capCommandLines(theme, lines, viewportPreviewRows(cx), frameInner(width));
	const stage = term.result
		? term.stage
		: props.status === "running"
			? "running"
			: props.status === "cancelled" && props.term?.startedAt !== undefined
				? "cancelled"
				: undefined;
	const title = typeof props.title === "string" ? props.title : "";
	let header: string | undefined;
	if (term.header) {
		const glyph =
			stage === "failed"
				? statusIcon(cx, "error")
				: stage === "timed-out"
					? statusIcon(cx, "warning")
					: stage === "cancelled"
						? statusIcon(cx, "aborted")
						: theme.fg("accent", theme.symbols.symbol("tool.bash"));
		const line: StatusLine = { glyph, title, ...(term.intent ? { description: term.intent } : {}) };
		header = statusLine(theme, line);
	} else if (term.intent) header = statusLine(theme, { title: term.intent, titleColor: "muted" });
	const copyInput = stage && term.copyInput ? renderCopyChip(term.copyInput, cx, "input") : undefined;

	const elapsed =
		(!term.result || term.liveClock) && stage === "running"
			? runningMs(props, cx)
			: stage === "cancelled"
				? props.took
				: undefined;
	const clock =
		elapsed === undefined || elapsed < 1000
			? undefined
			: theme.fg("dim", `elapsed ${clockText(Math.floor(elapsed / 1000) * 1000)}`);
	const outputLabel = outputStageLabel(cx, stage, term.source);
	// Keep the command and result on the same neutral fill. Only the result's
	// rails carry the upstream outcome colors; never recolor the command.
	const bg = "toolSuccessBg";
	const border =
		stage === "failed"
			? "error"
			: stage === "timed-out"
				? "warning"
				: stage === "running" || stage === "background" || stage === "cancelled"
					? "accent"
					: "dim";
	const tone = { border, bg };
	const warning = term.warning ? theme.fg("warning", bracketed(theme, term.warning)) : undefined;
	/** Section tag of each painted row: `command` rows head an untitled block, `nested` starts the tool cards. */
	let tags: (string | undefined)[] = [];
	// Allocate raw source and output once; existing styled marker rows are never parsed and clipped again.
	const render = (spec: FrameSpec, output?: readonly string[], compactStage = true): Block | undefined => {
		const previous = shellFrameWidths.get(node);
		const widths = previous?.columns === width && previous.expanded === expanded ? previous.widths : undefined;
		// Incomplete arguments retain the full-width editing surface. Once sealed, neither
		// output nor its changing status may resize the command. Nested frames already
		// paint against the whole available width and stay on that separate path.
		const stageWidths = compactStage && term.copyInput !== undefined ? (widths ?? {}) : undefined;
		const framed = { ...spec, bg, stage: stageWidths };
		const paint = (frame: FrameSpec): Block & { sourceWidth: number; liveWidth: number } => {
			tags = [];
			const sections = frame.sections.map((section, index) =>
				index === 0 ? { ...section, tags: section.lines.map(() => "command") } : section,
			);
			const { rows, sourceWidth, liveWidth } = paintFrame(theme, width, { ...frame, sections }, tags);
			const heading = header === undefined ? Math.max(1, tags.lastIndexOf("command") + 1) : 1;
			return { rows, heading, sourceWidth, liveWidth };
		};
		if (height === undefined) {
			const { sourceWidth, liveWidth, ...painted } = paint(framed);
			if (stageWidths) shellFrameWidths.set(node, { columns: width, expanded, widths: { sourceWidth, liveWidth } });
			return painted;
		}
		const chrome = paintFrame(theme, width, {
			...framed,
			sections: spec.sections.map(section => ({ ...section, lines: [] })),
		});
		const sourceInner = Math.max(1, frameInner(chrome.sourceWidth));
		const inner = Math.max(1, frameInner(chrome.liveWidth || width));
		const notes = warning === undefined ? [] : wrapLines([warning], inner);
		const room = height - chrome.rows.length - notes.length;
		if (room < (output?.length ? 1 : 0)) return undefined;
		const source = wrapLines(lines, sourceInner);
		const visual = output?.length ? wrapLines(output, inner) : [];
		// If both do not fit, prefer the moving output while retaining up to three command rows.
		const inputLimit = visual.length && source.length + visual.length > room ? Math.min(room - 1, 3) : room;
		const input =
			inputLimit === 0
				? []
				: inputLimit === 1
					? source.slice(-1)
					: capCommandLines(theme, source, inputLimit, sourceInner);
		const available = room - input.length;
		const shown =
			visual.length <= available
				? visual
				: available > 1
					? tailRows(theme, visual, available - 1, inner)
					: visual.slice(-1);
		const sections = spec.sections.map((section, index) => ({
			...section,
			lines: index === 0 ? input : [...shown, ...notes],
		}));
		return paint({ ...framed, sections });
	};
	if (!term.result) {
		// Once execution starts, the divider exists even before there is output.
		return render({
			head: header,
			sections: [
				{ lines: inputRows },
				...(stage ? [{ label: outputLabel, lines: [], action: copyInput, tone }] : []),
			],
			foot: clock,
			footTone: tone,
		});
	}

	const run = node.children()[0];
	// The output section: tool commands the run invoked lead what it printed.
	const commands: Block[] = [];
	for (const child of run?.children() ?? []) {
		if ((child.props() as { role?: string }).role !== "omp.tool.bash.command-tool") continue;
		commands.push(toolCommandBlock(child, cx, frameInner(width), expanded));
	}
	// Preserve the separate native placements and nested cards; the generic allocation fits
	// the intact block or uses its compact status row instead of slicing through either.
	const pictures = resultPictures(node, cx).length;
	if (height !== undefined && (commands.length > 0 || pictures > 0)) return undefined;
	const nested = stack(commands, 0);
	// Images the block draws as pictures under the card leave their placeholders out of the output.
	const printed = nodeText(findChild(node, "output"));
	const output = withoutDrawnPlaceholders(printed, props.term?.imageLinks, pictures);
	const outputLines = output.trim().length > 0 ? ansiLines(output).map(line => theme.fg("toolOutput", line)) : [];
	const limit = Math.min(term.previewLines ?? PREVIEW_WINDOW_ROWS, PREVIEW_WINDOW_ROWS);
	const shown = [...nested.rows];
	if (commands.length > 0 && outputLines.length > 0) shown.push("");
	shown.push(
		...(height !== undefined || expanded ? outputLines : tailRows(theme, outputLines, limit, frameInner(width))),
	);
	const outputRows = warning === undefined ? shown : [...shown, warning];
	const copyOutput =
		term.copyOutput && stage !== "running" && stage !== "background"
			? renderCopyChip(term.copyOutput, cx, "output")
			: undefined;
	const showOutput = outputRows.length > 0 || copyInput !== undefined || !(term.sole || pictures > 0);
	const stats = (term.stats ?? []).map(stat => statText(theme, stat));
	if (clock) stats.unshift(clock);
	const block = render(
		{
			head: header,
			sections: [
				{ lines: inputRows },
				...(showOutput
					? [{ label: outputLabel, lines: outputRows, action: copyInput, tone, tags: ["nested"] }]
					: []),
			],
			foot: stats.length > 0 ? stats.join(theme.fg("dim", theme.symbols.symbol("sep.dot"))) : undefined,
			footAction: copyOutput,
			footTone: tone,
		},
		outputLines,
		commands.length === 0 && pictures === 0,
	);
	if (!block || !nested.hits) return block;
	// The nested cards' rows, painted at the inner width, take one framed row each, after the `│ ` rule.
	return { ...block, ...offsetBlock(nested, tags.indexOf("nested"), 2) };
}

defineToolLook("bash", {
	paint: paintBash,
	viewport: (node, cx) => (cx.height !== undefined && cx.height >= 3 ? bashFrame(node, cx, cx.height) : undefined),
	margin: true,
	animated: true,
	spinAfterExecutionStarts: true,
});
