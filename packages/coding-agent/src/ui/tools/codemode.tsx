/** @jsxImportSource @oh-my-pi/pi-tui */
import { truncateMiddle } from "@oh-my-pi/pi-tui/text/width";
import { formatCount, formatDuration, sanitizeText } from "@oh-my-pi/pi-utils";
import { INTENT_FIELD, toolIntentLabel, type TspSpan } from "@oh-my-pi/pi-wire";
import { type CodeModeCall, type CodeModeDetails, codeModePreview } from "../../tools/details/codemode";
import {
	cardLine,
	formatMoreItems,
	PREVIEW_LIMITS,
	shortenEmbeddedPaths,
	TRUNCATE_LENGTHS,
} from "../../utils/render-utils";
import { replaceTabs } from "../../utils/text-width";
import { providerDisplayText } from "../transcript/provider-text";
import type { ToolPresenter, ToolViewState } from "./contract";
import { resultText } from "./default";
import { operationIcon } from "./eval-status";
import { registerToolPresenter } from "./registry";

function clean(text: string): string {
	return shortenEmbeddedPaths(replaceTabs(sanitizeText(text)));
}

type CodeArgs = { code?: string; [INTENT_FIELD]?: string };

function purpose(args: CodeArgs | undefined): string | undefined {
	const intent = args?.[INTENT_FIELD];
	return typeof intent === "string" ? cardLine(toolIntentLabel(intent), TRUNCATE_LENGTHS.CONTENT) : undefined;
}

/** One useful sample per step, skipping source punctuation, blank lines and search headers. */
function excerpt(text: string, tool: string): string {
	const rows = text.split("\n");
	if (tool === "grep" || tool === "ast_grep") {
		const match = rows.find(row => row.trimStart().startsWith("*"));
		if (match) return match.trim();
	}
	return (rows.find(row => /[\p{L}\p{N}]/u.test(row)) ?? rows[0] ?? "").trim();
}

function stepTarget(call: CodeModeCall, expanded: boolean): string {
	if (!call.target) return "";
	const target = clean(call.target);
	if (expanded) return target;
	if (call.commandLine) return clean(call.commandLine);
	if (call.tool === "bash") return cardLine(target, TRUNCATE_LENGTHS.TITLE);
	return truncateMiddle(target, TRUNCATE_LENGTHS.TITLE);
}

function steps(calls: CodeModeCall[], state: ToolViewState, output: string) {
	const limit = PREVIEW_LIMITS.COLLAPSED_ITEMS;
	// Reserve room for work still in flight and failures, then show the latest completed calls in order.
	const visible = new Set<number>();
	if (!state.expanded && calls.length > limit) {
		for (const status of ["running", "error", "cancelled", "ok"]) {
			for (let i = calls.length - 1; i >= 0 && visible.size < limit; i--) {
				if (calls[i]!.status === status) visible.add(i);
			}
		}
	}
	const rows = [];
	let hidden = 0;
	for (const [index, call] of calls.entries()) {
		if (visible.size && !visible.has(index)) {
			hidden++;
			continue;
		}
		if (hidden) {
			rows.push(<text key={`gap-${index}`} spans={[{ t: formatMoreItems(hidden, "operation"), s: "dim" }]} />);
			hidden = 0;
		}
		const status = call.status === "running" && state.cancelled ? "cancelled" : call.status;
		const failed = status === "error" || status === "cancelled";
		const spans: TspSpan[] = [
			{ t: `${index + 1}. `, s: "dim" },
			{ t: clean(call.tool.charAt(0).toUpperCase() + call.tool.slice(1)), s: failed ? "error" : "accent" },
		];
		if (call.intent) spans.push({ t: `  ${clean(call.intent)}`, s: "strong" });
		const target = stepTarget(call, state.expanded);
		if (target && (!call.intent || state.expanded || call.tool !== "bash" || !call.commandLine))
			spans.push({ t: `  ${target}`, s: call.intent ? "muted" : "text" });
		if (failed || (status === "running" && calls.length > 1) || state.expanded)
			spans.push({ t: ` · ${status}`, s: failed ? "error" : "muted" });
		if (call.summary) spans.push({ t: ` · ${clean(call.summary)}`, s: "muted" });
		if (state.expanded && status !== "running") spans.push({ t: ` · ${formatDuration(call.durationMs)}`, s: "dim" });
		rows.push(
			<text
				role={`omp.tool.codemode.step.${operationIcon(call.tool)}`}
				key={`step-${index}`}
				spans={spans}
				wrap="word"
				lines={state.expanded ? undefined : PREVIEW_LIMITS.COLLAPSED_LINES}
			/>,
		);
		const raw = call[codeModePreview];
		if (!raw || (!state.expanded && calls.length > PREVIEW_LIMITS.COLLAPSED_LINES && !failed && status !== "running"))
			continue;
		const preview = clean(providerDisplayText(raw, undefined, status === "running")).trimEnd();
		if (!preview || preview === output || (!state.expanded && output.startsWith(`${preview}\n`))) continue;
		const shown =
			state.expanded || calls.length === 1 || failed || status === "running" ? preview : excerpt(preview, call.tool);
		rows.push(
			<text
				key={`preview-${index}`}
				spans={[{ t: `   │ ${shown.replaceAll("\n", "\n   │ ")}`, s: failed ? "error" : "muted" }]}
				lines={state.expanded ? undefined : PREVIEW_LIMITS.OUTPUT_COLLAPSED}
				wrap={state.expanded ? "word" : "none"}
				truncate="end"
			/>,
		);
	}
	if (hidden) rows.push(<text key="gap-end" spans={[{ t: formatMoreItems(hidden, "operation"), s: "dim" }]} />);
	return rows;
}

const presenter: ToolPresenter<CodeArgs, CodeModeDetails> = {
	merge: true,
	call(args, state) {
		return {
			head: { title: "Code Mode", target: purpose(args) || "JavaScript" },
			body: state.expanded && args?.code ? <code text={clean(args.code)} lang="js" wrap /> : undefined,
		};
	},
	result(result, state, args) {
		const calls = result.details?.toolCommands ?? [];
		const errors = calls.filter(call => call.status === "error" || call.status === "cancelled").length;
		const output = clean(resultText(result)).trimEnd();
		const intent = purpose(args);
		let target = intent;
		// Older transcripts retained only tool names, not targets or previews.
		const legacy =
			calls.length > 0 && !calls.some(call => call.target || call.intent || call.summary || call[codeModePreview]);
		if (legacy && !target) {
			const counts = new Map<string, number>();
			for (const call of calls) counts.set(call.tool, (counts.get(call.tool) ?? 0) + 1);
			target = cardLine(
				Array.from(counts, ([tool, n]) => (n === 1 ? tool : `${tool} ×${n}`)).join(" · "),
				TRUNCATE_LENGTHS.CONTENT,
			);
		}
		const meta = [];
		if (calls.length > PREVIEW_LIMITS.COLLAPSED_ITEMS && !legacy) meta.push(formatCount("operation", calls.length));
		if (errors) meta.push(`${errors} failed or cancelled`);
		return {
			head: { title: "Code Mode", target, meta },
			tone: result.isError ? "error" : errors ? "warning" : undefined,
			preview: "children",
			body: [
				state.expanded && calls.length > 0 && (
					<text key="steps" role="omp.tool.codemode.section" spans={[{ t: "Steps", s: "accent" }]} />
				),
				(state.expanded || !legacy || intent) && steps(calls, state, output),
				output && calls.length > 0 && (
					<text
						key="label"
						role="omp.tool.codemode.section"
						spans={[{ t: result.isError ? "Error" : "Output", s: result.isError ? "error" : "accent" }]}
					/>
				),
				output && <text key="output" role="omp.tool.codemode.output" text={output} wrap="word" />,
				state.expanded && args?.code && (
					<text key="source-title" role="omp.tool.codemode.section" spans={[{ t: "Script", s: "accent" }]} />
				),
				state.expanded && args?.code && <code key="source" text={clean(args.code)} lang="js" wrap />,
			],
		};
	},
};
registerToolPresenter("codemode", presenter);
