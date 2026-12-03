import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult, ToolApprovalDecision } from "@oh-my-pi/pi-agent-core";
import { Tokenizer } from "@oh-my-pi/pi-agent-core/tokenizer";
import { prompt } from "@oh-my-pi/pi-utils";
import contextNotesTextDescription from "../prompts/tools/context-notes-text.md" with { type: "text" };
import {
	CONTEXT_NOTES_ENTRY_TYPE,
	checkContextRolloverGrowth,
	type ContextNotesEntry,
	getContextNotes,
} from "../session/context-notes";
import contextNotesDescription from "../prompts/tools/context-notes.md" with { type: "text" };
import newContextDescription from "../prompts/tools/new-context.md" with { type: "text" };
import newContextRefusedPrompt from "../prompts/tools/new-context-refused.md" with { type: "text" };
import type { ToolSession } from ".";
import { ToolError, throwIfAborted } from "./tool-errors";

import {
	cfgCompactionContextNotesMaxBytes,
	cfgCompactionExperimentalContextManagement,
	cfgCompactionKeepRecentTokens,
} from "../session/context-settings";
import { resolveSpeculationLeadTokens } from "../session/speculation-lead";

const contextNotesSchema = type({ "text?": type("string") });

/** Parameter schema of `context_notes`; its description carries the session's live size limit. */
export type ContextNotesSchema = typeof contextNotesSchema;

function createContextNotesSchema(maxBytes: number): ContextNotesSchema {
	return type({
		"text?": type("string").describe(prompt.render(contextNotesTextDescription, { maxBytes })),
	});
}

const newContextSchema = type({});

export type ContextNotesParams = ContextNotesSchema["infer"];
export type NewContextParams = typeof newContextSchema.infer;

export interface ContextNotesToolDetails {
	entryId?: string;
	text: string;
	bytes?: number;
}

export interface NewContextToolDetails {
	requested: boolean;
	reason?: "recent-rollover";
	freshTokens?: number;
	minimumNewTokens?: number;
}

type ExperimentalContextSessionManager = NonNullable<ToolSession["sessionManager"]>;

/** The session journal when experimental context management may use it, else why not. */
function resolveExperimentalContextSession(session: ToolSession): ExperimentalContextSessionManager | string {
	if (cfgCompactionExperimentalContextManagement.get(session.settings) !== true) {
		return "Experimental context management is disabled.";
	}
	if (session.isDisposed?.()) {
		return "Experimental context management is unavailable because this session is disposed.";
	}
	const manager = session.sessionManager;
	const ownerId = session.getSessionId?.();
	if (!manager || !ownerId || manager.getSessionId?.() !== ownerId) {
		return "Experimental context management is unavailable for this session.";
	}
	return manager;
}

/**
 * Resolves the live session journal only when experimental context management is enabled and owned
 * by this ToolSession; the identity check keeps advisor tools out of the parent agent's notebook and history.
 */
export function getExperimentalContextSession(session: ToolSession): ExperimentalContextSessionManager {
	const manager = resolveExperimentalContextSession(session);
	if (typeof manager === "string") throw new ToolError(manager);
	return manager;
}

/** Reads or replaces the current branch's durable experimental notebook. */
export class ContextNotesTool implements AgentTool<ContextNotesSchema, ContextNotesToolDetails> {
	readonly name = "context_notes";
	readonly approval = (args: unknown): ToolApprovalDecision =>
		args !== null && typeof args === "object" && Object.hasOwn(args, "text") ? "write" : "read";
	readonly label = "Context Notes";
	#rendered: { maxBytes: number; description: string; parameters: ContextNotesSchema } | undefined;
	// Strict-mode providers mark every property required, so an optional `text`
	// would force models to send `""` (a clear) just to read. Stay non-strict
	// so omitted `text` keeps meaning "read" while an explicit empty string clears.
	readonly strict = false;
	readonly loadMode = "essential" as const;
	readonly summary = "Read or replace persistent experimental context notes";

	constructor(private readonly session: ToolSession) {}

	/** Model-facing description and schema for the live size limit, re-rendered only when it changes. */
	#forLimit(): { description: string; parameters: ContextNotesSchema } {
		const maxBytes = cfgCompactionContextNotesMaxBytes.get(this.session.settings);
		if (this.#rendered?.maxBytes !== maxBytes) {
			this.#rendered = {
				maxBytes,
				description: prompt.render(contextNotesDescription, { maxKiB: Math.floor(maxBytes / 1024) }),
				parameters: createContextNotesSchema(maxBytes),
			};
		}
		return this.#rendered;
	}

	get description(): string {
		return this.#forLimit().description;
	}

	get parameters(): ContextNotesSchema {
		return this.#forLimit().parameters;
	}

	static createIf(session: ToolSession): ContextNotesTool | null {
		return typeof resolveExperimentalContextSession(session) === "string" ? null : new ContextNotesTool(session);
	}

	async execute(
		_id: string,
		params: ContextNotesParams,
		signal?: AbortSignal,
	): Promise<AgentToolResult<ContextNotesToolDetails>> {
		const manager = getExperimentalContextSession(this.session);
		throwIfAborted(signal);
		if (params.text === undefined) {
			const notes = getContextNotes(manager.getBranch());
			return {
				content: [{ type: "text", text: notes?.text ?? "No context notes are stored for this session branch." }],
				details: notes ? { entryId: notes.entryId, text: notes.text } : { entryId: undefined, text: "" },
			};
		}

		if (typeof params.text !== "string") throw new ToolError("context_notes text must be a string.");
		const bytes = Buffer.byteLength(params.text, "utf8");
		// Read live: a Settings change applies to the next save without rebuilding the tool.
		const maxBytes = cfgCompactionContextNotesMaxBytes.get(this.session.settings);
		if (bytes > maxBytes) {
			throw new ToolError(
				`Context notes are ${bytes} bytes; the limit is ${maxBytes} UTF-8 bytes. Shorten the notebook and use history://current/full to recover raw detail.`,
			);
		}

		const ownerId = this.session.getSessionId?.();
		const navigationRevision = manager.branchNavigationRevision;
		if (navigationRevision === undefined) {
			throw new ToolError("Saving experimental context notes requires a journal that tracks branch navigation.");
		}
		const branchLeafId = manager.getBranch().at(-1)?.id;
		await manager.ensureOnDisk();
		throwIfAborted(signal);
		// Re-resolving also rejects a disposed session or a journal that changed owner while saving.
		if (
			getExperimentalContextSession(this.session) !== manager ||
			this.session.getSessionId?.() !== ownerId ||
			manager.branchNavigationRevision !== navigationRevision ||
			(branchLeafId !== undefined && !manager.getBranch().some(entry => entry.id === branchLeafId))
		) {
			throw new ToolError("Experimental context notes were not saved because the session branch changed.");
		}

		const data: ContextNotesEntry = { version: 1, text: params.text };
		const entryId = manager.appendCustomEntry(CONTEXT_NOTES_ENTRY_TYPE, data);
		await manager.flush();
		if (bytes > 0) this.session.onContextNotesSaved?.(entryId);
		return {
			content: [{ type: "text", text: "Context notes saved." }],
			details: { entryId, text: params.text, bytes },
		};
	}
}

/** Requests a fresh context window; the owning lifecycle consumes this turn-local signal. */
export class NewContextTool implements AgentTool<typeof newContextSchema, NewContextToolDetails> {
	readonly name = "new_context";
	readonly approval = "write" as const;
	readonly label = "New Context";
	readonly description = newContextDescription;
	readonly parameters = newContextSchema;
	readonly strict = true;
	readonly loadMode = "essential" as const;
	readonly summary = "Request a fresh context window";

	constructor(private readonly session: ToolSession) {}

	static createIf(session: ToolSession): NewContextTool | null {
		return typeof resolveExperimentalContextSession(session) === "string" ? null : new NewContextTool(session);
	}

	async execute(
		_id: string,
		_params: NewContextParams,
		signal?: AbortSignal,
	): Promise<AgentToolResult<NewContextToolDetails>> {
		const manager = getExperimentalContextSession(this.session);
		throwIfAborted(signal);
		const model = this.session.getActiveModel?.();
		const contextWindow = model?.contextWindow ?? 0;
		const refreshBudget = Math.max(
			cfgCompactionKeepRecentTokens.get(this.session.settings),
			resolveSpeculationLeadTokens(contextWindow),
		);
		// Reuse the bounded refresh band, capped for small windows so the
		// repeat guard can rearm before consuming the entire model window.
		const minimumNewTokens =
			contextWindow > 0 ? Math.max(1, Math.min(refreshBudget, Math.floor(contextWindow / 4))) : refreshBudget;
		const growth = checkContextRolloverGrowth(manager.getBranch(), new Tokenizer(model), minimumNewTokens);
		if (!growth.allowed)
			return {
				content: [{ type: "text", text: prompt.render(newContextRefusedPrompt, growth).trim() }],
				details: {
					requested: false,
					reason: "recent-rollover",
					freshTokens: growth.freshTokens,
					minimumNewTokens: growth.minimumNewTokens,
				},
				isError: true,
			};
		return {
			content: [{ type: "text", text: "New context window requested." }],
			details: { requested: true },
		};
	}
}
