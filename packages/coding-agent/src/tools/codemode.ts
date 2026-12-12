import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import { toolWireSchema } from "@oh-my-pi/pi-ai";
import { countNewlines, formatCount, isRecord } from "@oh-my-pi/pi-utils";
import { INTENT_FIELD, toolIntentLabel } from "@oh-my-pi/pi-wire";
import { resolveCodeMode, scriptCallable } from "../code-mode/policy";
import { executeCode } from "../code-mode/runtime";
import { bridgeValueFromToolResult, runSessionTool } from "../eval/js/tool-bridge";
import { withEvalBridgeToolCall } from "../eval/tool-bridge-policy";
import description from "../prompts/tools/codemode.md" with { type: "text" };
import { Semaphore } from "../task/parallel";
import { cardLine, PREVIEW_LIMITS, TRUNCATE_LENGTHS } from "../utils/render-utils";
import { earlierCalls, OBSERVED_BY } from "./earlier-calls";
import { type CodeModeCall, type CodeModeDetails, codeModePreview } from "./details/codemode";
import { getEditInputPaths } from "./details/edit";
import { globSearchPath } from "./details/glob";
import type { ToolSession } from "./registry";
import { cfgToolsMaxTimeout } from "./settings";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_COLUMN, truncateHeadBytes, truncateMiddle } from "./streaming-output";
import type { ToolCommandDispatch } from "./tool-commands";
import { ToolError, throwIfAborted } from "./tool-errors";
import { clampTimeout } from "./tool-timeouts";

const parameters = type({
	code: type("string").describe("Async JavaScript function body."),
	"timeout?": type("number").describe("Wall time in seconds, including tool calls (1–300)."),
});

export type { CodeModeCall, CodeModeDetails } from "./details/codemode";

/** Project only identifying arguments. Never copy env, write contents, patch bodies or arbitrary MCP payloads. */
function operationTarget(name: string, input: unknown): string | undefined {
	const args = isRecord(input) ? input : {};
	const path = typeof args.path === "string" ? args.path : undefined;
	switch (name) {
		case "bash":
			return typeof args.command === "string" ? args.command : undefined;
		case "glob":
			return globSearchPath(args);
		case "read":
		case "write":
			return path;
		case "edit": {
			const patch = typeof input === "string" ? input : args.input;
			return path ?? (typeof patch === "string" ? getEditInputPaths(patch).join(", ") : undefined);
		}
		case "grep":
		case "ast_grep":
		case "find": {
			const query = name === "find" ? args.query : args.pattern;
			return typeof query === "string" ? [query, path].filter(Boolean).join(" in ") : path;
		}
		case "lsp":
			return [args.action, path, args.symbol].filter(value => typeof value === "string").join(" ");
	}
}

function operationSummary(name: string, details: Record<string, unknown>, text: string): string | undefined {
	if (name === "bash" && typeof details.exitCode === "number") return `exit ${details.exitCode}`;
	if (name === "grep" && typeof details.matchCount === "number") return formatCount("match", details.matchCount);
	if (name === "glob" && typeof details.fileCount === "number") return formatCount("file", details.fileCount);
	if (name === "read" && text) return formatCount("line", countNewlines(text) + (text.endsWith("\n") ? 0 : 1));
}

/** Never parse a renderer's text to recover structured fields. */
function scriptResult(name: string, args: unknown, result: AgentToolResult) {
	const value = bridgeValueFromToolResult(name, args, result);
	const text = typeof value === "string" ? value : value.text;
	const details = isRecord(result.details) ? result.details : {};
	if (typeof value !== "string" && value.hasError) throw new ToolError(text || `${name} failed`);
	const meta = isRecord(details.meta) ? details.meta : {};
	const truncation = isRecord(meta.truncation) ? meta.truncation : undefined;
	return {
		...(typeof value === "string" ? { text } : value),
		truncated: Boolean(details.truncated || truncation || details.truncation || details.summary),
		nextOffset: truncation?.nextOffset,
		...(name === "glob" && { paths: details.files ?? [] }),
		...(name === "grep" && { matches: details.matches ?? [] }),
		...(name === "bash" && { exitCode: details.exitCode }),
	};
}

export class CodeModeTool implements AgentTool<typeof parameters, CodeModeDetails> {
	readonly name = "codemode";
	readonly label = "Code Mode";
	readonly description = description;
	readonly parameters = parameters;
	readonly approval = "exec";
	readonly loadMode = "essential";
	readonly strict = true;

	constructor(private readonly session: ToolSession) {}

	async execute(
		id: string,
		params: typeof parameters.infer,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<CodeModeDetails>,
		ctx?: AgentToolContext,
	): Promise<AgentToolResult<CodeModeDetails>> {
		const session = this.session;
		if (ctx?.programmatic || resolveCodeMode(session.settings, session.getActiveModel?.()) === "off")
			throw new ToolError("Code Mode is not available here");
		const earlier = earlierCalls(ctx, signal, OBSERVED_BY.exec);
		if (earlier) await earlier;
		throwIfAborted(signal);
		const allowed = new Set(session.getEnabledToolNames?.().filter(scriptCallable));
		const changes: ToolCommandDispatch[] = [];
		const calls: CodeModeCall[] = [];
		const slots = new Semaphore(8);
		const details = (): CodeModeDetails => ({ toolCommands: calls.map(call => ({ ...call })) });
		const mask = ctx?.toolSecrets?.sanitizeText ?? session.obfuscate ?? (text => text);
		// Cap bytes, not visible rows: the card folds the excerpt once, after it knows the terminal width.
		const preview = (text: string) =>
			truncateMiddle(mask(text).trimEnd(), {
				maxBytes: PREVIEW_LIMITS.OUTPUT_EXPANDED * DEFAULT_MAX_COLUMN,
			}).content;
		const update = () => onUpdate?.({ content: [], details: details() });
		// The snapshot caps this script's capabilities. Re-resolve on each call so that a
		// disabled tool or a revoked session permission cannot live on in a JS closure.
		const lookup = (name: unknown) => {
			const tool = typeof name === "string" && allowed.has(name) && session.getToolForEvalBridge?.(name);
			if (!tool || tool.name !== name) throw new ToolError(`Unavailable Code Mode tool: ${String(name)}`);
			return tool;
		};
		const invoke = async (name: string, args: unknown, childSignal: AbortSignal) => {
			const call: CodeModeCall = { tool: name, mode: "execute", exitCode: 1, durationMs: 0, status: "running" };
			const builtin = session.hasBuiltInTool?.(name);
			const intent = builtin && isRecord(args) ? args[INTENT_FIELD] : undefined;
			if (typeof intent === "string") call.intent = cardLine(toolIntentLabel(mask(intent)), TRUNCATE_LENGTHS.TITLE);
			const target = builtin && operationTarget(name, args);
			if (target) {
				const safe = mask(target).trim();
				call.target = cardLine(safe, TRUNCATE_LENGTHS.RECAP);
				if (name === "bash" && safe.includes("\n"))
					call.commandLine = `${cardLine(safe.slice(0, safe.indexOf("\n")), TRUNCATE_LENGTHS.TITLE)} …`;
			}
			calls.push(call);
			const start = performance.now();
			update();
			try {
				await slots.acquire(childSignal);
				try {
					childSignal.throwIfAborted();
					const tool = lookup(name);
					if ("mcpReadOnlyHint" in tool && tool.mcpReadOnlyHint === true) call.readOnlyHint = true;
					const executed = await withEvalBridgeToolCall(
						session.toolCommands,
						() =>
							runSessionTool(tool, args, {
								session,
								parentToolCallId: id,
								signal: childSignal,
								onToolUpdate:
									onUpdate && builtin && name === "bash"
										? partial => {
												const output = partial.content.find(block => block.type === "text");
												if (output?.type !== "text" || !output.text) return;
												const next = preview(output.text);
												if (call[codeModePreview] === next) return;
												call[codeModePreview] = next;
												update();
											}
										: undefined,
								onTier: tier => {
									call.tier = tier;
								},
							}),
						allowed,
					);
					childSignal.throwIfAborted();
					const inner = executed.result.details;
					const value = scriptResult(name, executed.args, executed.result);
					const display = builtin && isRecord(inner) ? inner.displayContent : undefined;
					const text =
						typeof display === "string"
							? display
							: isRecord(display) && typeof display.text === "string"
								? display.text
								: value.text;
					call.summary = operationSummary(name, isRecord(inner) ? inner : {}, text);
					if (value.truncated) call.summary = call.summary ? `${call.summary} · truncated` : "truncated";
					if (text) call[codeModePreview] = preview(text);
					if (isRecord(inner)) {
						if (inner.touchesNoFiles === true) call.readOnlyHint = true;
						else if (name === "edit" || name === "write") {
							const args = isRecord(executed.args) ? executed.args : {};
							const path = inner.path ?? inner.resolvedPath ?? args.path;
							if (typeof path === "string") {
								changes.push({
									tool: name,
									mode: "execute",
									exitCode: 0,
									args: { path },
									inner:
										name === "edit"
											? { path, diff: inner.diff, firstChangedLine: inner.firstChangedLine }
											: { resolvedPath: path },
								});
							}
						} else if (name === "bash" && Array.isArray(inner.changes)) {
							changes.push(...inner.changes);
						}
					}
					call.exitCode = 0;
					call.status = "ok";
					return value;
				} finally {
					slots.release();
				}
			} catch (error) {
				if (!childSignal.aborted && error instanceof Error) call[codeModePreview] = preview(error.message);
				throw error;
			} finally {
				call.durationMs = Math.round(performance.now() - start);
				if (call.status === "running") call.status = childSignal.aborted ? "cancelled" : "error";
				if (!childSignal.aborted) update();
			}
		};
		const outcome = await executeCode(params.code, {
			signal,
			timeoutMs: 1000 * clampTimeout("codemode", params.timeout, cfgToolsMaxTimeout.get(session.settings)),
			tools: Array.from(allowed, name => ({ name, execute: (args, { signal }) => invoke(name, args, signal) })),
			globals: [
				{
					name: "schema",
					execute: name => {
						const tool = lookup(name);
						return { description: tool.description, parameters: toolWireSchema(tool) };
					},
				},
				{
					name: "callTool",
					spread: true,
					execute: (input, { signal }) => {
						if (!Array.isArray(input) || typeof input[0] !== "string")
							throw new ToolError("Expected callTool(name, args)");
						return invoke(lookup(input[0]).name, input[1], signal);
					},
				},
			],
		});
		for (const call of calls) if (call.status === "running") call.status = "cancelled";
		const content: AgentToolResult["content"] = [];
		let remaining = DEFAULT_MAX_BYTES;
		let truncated = false;
		const append = (text: string) => {
			const kept = truncateHeadBytes(text, remaining).text;
			remaining -= Buffer.byteLength(kept);
			if (kept) content.push({ type: "text", text: kept });
			if (kept !== text) truncated = true;
		};
		for (const item of outcome.output) {
			if (item.type === "text") append(item.text);
			else content.push(item);
		}
		if (outcome.ok && outcome.value !== undefined)
			append(typeof outcome.value === "string" ? outcome.value : JSON.stringify(outcome.value));
		if (truncated) content.push({ type: "text", text: "[Code Mode output truncated]" });
		if (!outcome.ok)
			content.push({
				type: "text",
				text: `${outcome.error.kind}: ${truncateHeadBytes(outcome.error.message, DEFAULT_MAX_BYTES).text}`,
			});
		if (!content.length) content.push({ type: "text", text: "(no output)" });
		return { content, details: { ...details(), ...(changes.length && { changes }) }, isError: !outcome.ok };
	}
}
