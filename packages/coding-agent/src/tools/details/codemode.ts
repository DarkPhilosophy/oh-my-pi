import type { FileChangeDetails } from "../file-changes";
import type { ToolCommandDispatch } from "../tool-commands";

/** Like a live shell trace, intermediate output belongs to the local card, not serialized session history. */
export const codeModePreview = Symbol("codemode.preview");

export interface CodeModeCall extends ToolCommandDispatch {
	status: "running" | "ok" | "error" | "cancelled";
	durationMs: number;
	intent?: string;
	target?: string;
	/** First line of a multiline shell command, before flattening the target. */
	commandLine?: string;
	summary?: string;
	[codeModePreview]?: string;
}

export interface CodeModeDetails extends FileChangeDetails {
	toolCommands: CodeModeCall[];
}
