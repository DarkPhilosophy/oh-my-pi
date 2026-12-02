/**
 * The status line's data (see {@link StatusLineModel}): one {@link StatusFacts}
 * snapshot, recomputed when the viewed session emits an event, when the app
 * moves a mode or a badge, when a background read (git, usage quota, pull
 * request) lands, and on the wall clock while a segment shows time.
 *
 * Session state is not reactive, so the session's events bump a revision the
 * snapshot reads; {@link SessionStatusLine.refresh} does the same for changes
 * that emit no event (a model switch through the API, a settings edit).
 */
import * as os from "node:os";
import * as path from "node:path";
import type { UsageReport } from "@oh-my-pi/pi-ai";
import { getNextTimeBasedPricingTransition, getTimeBasedPricingPeriod } from "@oh-my-pi/pi-catalog/models";
import type { ModelCost } from "@oh-my-pi/pi-catalog/types";
import type { VcsGitRepo, VcsRepo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { type Accessor, computed, type Signal, signal } from "@oh-my-pi/pi-tui";
import { getActiveProfile } from "@oh-my-pi/pi-utils";
import type { Settings } from "../../config/settings";
import type { AgentViewSession } from "../../session/agent-session-handle";
import { latestJobWidget } from "../../tools/details/job-widget";
import { BRAND_FADE_MS, type StatusFacts, type StatusLineSettings, statusModel } from "../../ui/status/facts";
import type { CollabStatus, StatusLineModel } from "../types";
import { createStatusLineHost, type StatusLineHostSession } from "../status-line-host";
import type { StatusLineHost } from "../view-model/status-line/host";
import type { LoopConditionConfig, LoopLimitRuntime } from "../view-model/status-line/loop";
import {
	type CodexResetFireworksEvent,
	type CodexResetUsageSnapshot,
	detectCodexResetFireworks,
} from "../view-model/overlays/codex-reset-fireworks";
import { codexResetSnapshot, quotaFromReports } from "./status-quota";

/** Active Git counts, Jujutsu facts, and watcher fallback are bounded to this cadence. */
const VCS_STATUS_TTL_MS = 5_000;
const VCS_READ_TIMEOUT_MS = 5_000;
/** Usage reports are fetched at most this often. */
const USAGE_TTL_MS = 5 * 60_000;
/** First usage fetch waits this long so startup paints first. */
const USAGE_START_DELAY_MS = 1_500;
const USAGE_TIMEOUT_MS = 2_000;
/** A streaming reply's deltas refresh the facts at most this often (tokens and rate move with it). */
const STREAM_REFRESH_MS = 100;
/** A pull request lookup is repeated at most this often per branch. */
const PR_TTL_MS = 60_000;

/** Project and worktree directory names of a linked git worktree (the project from its primary checkout). */
function linkedWorktreeNames(
	linked: { readonly root: string; readonly primaryRoot: string } | null | undefined,
): { projectName: string; worktreeName: string } | undefined {
	if (!linked) return undefined;
	const base = path.basename(linked.primaryRoot);
	const projectName = base.endsWith(".git") ? base.slice(0, -4) : base;
	return projectName ? { projectName, worktreeName: path.basename(linked.root) } : undefined;
}

/** Short machine name, resolved once (`os.hostname()` is a syscall). */
let shortHostname: string | undefined;

/** Session members the facts read beyond {@link AgentViewSession}; optional so collab replicas still draw. */
interface StatusSessionExtras {
	readonly isStreaming?: boolean;
	getPromptCacheStatus?(nowMs: number, nextTokens?: number): StatusFacts["promptCache"];
}

type StatusSession = AgentViewSession & StatusSessionExtras;

/** One viewed session's active-processing meter. */
interface ActiveMeter {
	/** Completed active windows since the last reset. */
	activeMs: number;
	/** The open window's start; undefined while idle. */
	since: number | undefined;
	/** The session file the meter counts for. */
	file: string | undefined;
}

/** Modes and badges the interactive mode pushes. */
export interface StatusModes {
	plan?: { enabled: boolean; paused: boolean };
	goal?: { enabled: boolean; paused: boolean };
	vibe?: boolean;
	loop?: { state: "waiting" | "running" | "paused"; limit?: LoopLimitRuntime; condition?: LoopConditionConfig };
	vim?: StatusFacts["vim"];
	stream?: { viewers: number };
	recording?: boolean;
	pinned?: boolean;
	subagentTreeCost?: number;
	vibeWorkerTokenRate?: () => number | null;
}

interface VcsSnapshot {
	branch: string | null;
	status: { staged: number; unstaged: number; untracked: number } | null;
	pr: { number: number; url: string } | null;
	worktree?: { projectName: string; worktreeName: string };
	activeRepoRoot?: string;
}

interface VcsCheckout {
	readonly directory: string;
	readonly repo: VcsRepo;
	readonly git: VcsGitRepo | null;
	readonly metadata: Pick<VcsSnapshot, "worktree" | "activeRepoRoot">;
}

/** Everything owned by one visible status-line checkout, including its negative discovery cache. */
interface VcsScope {
	readonly cwd: string;
	readonly snapshot: Signal<VcsSnapshot | undefined>;
	checkout?: VcsCheckout;
	unwatch?: () => void;
	request?: AbortController;
	timer?: NodeJS.Timeout;
	wakeAt?: number;
	fetchedAt: number;
	dirty: boolean;
	wasStreaming: boolean;
	statusDue: boolean;
	wantsPr: boolean;
	prBranch: string | null;
	prRequest?: AbortController;
}

async function gitBranch(git: VcsGitRepo, signal: AbortSignal): Promise<string | null> {
	const head = await git.head(signal).catch(() => undefined);
	return head?.kind === "ref" ? (head.branch ?? head.refName ?? "HEAD") : head ? "detached" : null;
}

/** See the module docs. */
export class SessionStatusLine implements StatusLineModel {
	readonly #revision = signal(0);
	/** Wall clock, advanced once a second while a segment shows time. */
	readonly #clock = signal(Date.now());
	readonly #saved: Signal<StatusLineSettings>;
	readonly #host: StatusLineHost<StatusLineHostSession>;
	readonly #preview = signal<Partial<StatusLineSettings> | undefined>(undefined);
	readonly #hooks = signal<ReadonlyMap<string, string>>(new Map());
	readonly #awaiting = signal(false);
	readonly #collab = signal<CollabStatus | null>(null);
	/** The running subagents the agents badge counts. */
	readonly #subagents = signal<ReadonlySet<string>>(new Set());
	readonly #modes = signal<StatusModes>({});
	readonly #autoCompact = signal(true);
	readonly #quota = signal<StatusFacts["quota"]>(undefined);

	#session: StatusSession;
	#focusedAgentId: string | undefined;
	#unsubscribe: (() => void) | undefined;
	#bumpQueued = false;
	#streamBump: NodeJS.Timeout | undefined;
	#clockTimer: NodeJS.Timeout | undefined;
	/**
	 * Active-processing time per viewed session (a focused subagent's turns never feed main's): the
	 * completed windows since the last reset and the open one's start. A session whose file changed in
	 * place (`/resume`, `/move`, a fork) starts a fresh meter.
	 */
	readonly #meters = new WeakMap<AgentViewSession, ActiveMeter>();
	/** The active model's next tariff change, and the wakeup repainting the cost at it. */
	#pricingTimer: NodeJS.Timeout | undefined;
	#pricingAt: number | undefined;
	/** When the working state last changed (the brand's color fades across it). */
	#brandEdgeAt: number | undefined;
	/** Drops {@link #brandEdgeAt} once its fade is over. */
	#brandFade: NodeJS.Timeout | undefined;
	#vcsScope: VcsScope | undefined;
	readonly #defaultBranches = new Map<string, string>();
	/** Pull request lookups by `cwd\0branch`, each kept for {@link PR_TTL_MS}. */
	readonly #prs = new Map<string, { at: number; pr: { number: number; url: string } | null }>();
	#usageKey = "";
	#usageFetchedAt = 0;
	#usageInFlight = false;
	#usageTimer: NodeJS.Timeout | undefined;
	/** Bumped per usage fetch. */
	#usageSequence = 0;
	/** The newest fetch whose answer applied: an older fetch's late answer is dropped. */
	#usageApplied = 0;
	#onResetExpiryNotice: ((notice: string) => void) | undefined;
	/** The last Codex weekly/saved-reset snapshot per account (provider + identity, not model). */
	readonly #codexResetSnapshots = new Map<string, CodexResetUsageSnapshot>();
	#onCodexResetFireworks: ((event: CodexResetFireworksEvent) => void) | undefined;
	#onPullRequest: ((pr: { number: number; url: string } | undefined) => void) | undefined;
	#lastPr: { number: number; url: string } | undefined;
	#disposed = false;

	readonly settings: Accessor<StatusLineSettings> = computed(() => ({ ...this.#saved(), ...this.#preview() }));

	readonly facts: Accessor<StatusFacts> = computed(() => this.#build());

	constructor(session: AgentViewSession, settings: Settings = session.settings) {
		this.#session = session;
		this.#host = createStatusLineHost(settings);
		this.#saved = signal(this.#host.getSettings());
		this.#attach(session);
	}

	/** Called with the first PR the active branch resolves to (terminal title). */
	set onPullRequest(handler: ((pr: { number: number; url: string } | undefined) => void) | undefined) {
		this.#onPullRequest = handler;
	}

	/** Called with a warning about saved usage resets about to expire. */
	set onResetExpiryNotice(handler: ((notice: string) => void) | undefined) {
		this.#onResetExpiryNotice = handler;
	}

	/** Called when a Codex usage refresh shows a weekly reset arriving early or a saved reset banked. */
	set onCodexResetFireworks(handler: ((event: CodexResetFireworksEvent) => void) | undefined) {
		this.#onCodexResetFireworks = handler;
	}

	refresh(): void {
		this.#revision.set(this.#revision.peek() + 1);
	}

	/** Zero the viewed session's active time; a running window is dropped too (its end then finds the meter idle). */
	resetActiveTime(): void {
		const meter = this.#meter();
		if (meter.activeMs === 0 && meter.since === undefined) return;
		meter.activeMs = 0;
		meter.since = undefined;
		this.#syncClock();
		this.refresh();
	}

	markActivityStart(): void {
		const meter = this.#meter();
		if (meter.since !== undefined) return;
		meter.since = Date.now();
		this.#setBrandEdge(meter.since);
		this.#syncClock();
		this.refresh();
	}

	markActivityEnd(): void {
		const meter = this.#meter();
		if (meter.since === undefined) return;
		meter.activeMs += Math.max(0, Date.now() - meter.since);
		meter.since = undefined;
		this.#setBrandEdge(Date.now());
		this.#syncClock();
		this.refresh();
	}

	/**
	 * Mark the working-state edge and forget it once its fade is over. While a
	 * stale edge stands the bar keeps reading the terminal clock to ease the
	 * brand's color, which makes the renderer tick and repaint every frame for
	 * the rest of the session; dropping it after {@link BRAND_FADE_MS} leaves
	 * the same final color and stops the idle repaints.
	 */
	#setBrandEdge(at: number): void {
		this.#brandEdgeAt = at;
		clearTimeout(this.#brandFade);
		this.#brandFade = setTimeout(() => {
			this.#brandFade = undefined;
			if (this.#disposed) return;
			this.#brandEdgeAt = undefined;
			this.refresh();
		}, BRAND_FADE_MS);
		this.#brandFade.unref?.();
	}

	/** The viewed session's active time at `now`, the open window included. */
	activeMs(now = Date.now()): number {
		const meter = this.#meter();
		return meter.activeMs + (meter.since === undefined ? 0 : Math.max(0, now - meter.since));
	}

	#meter(): ActiveMeter {
		const session = this.#session;
		const file = session.sessionFile;
		let meter = this.#meters.get(session);
		if (meter && file !== undefined && meter.file !== undefined && meter.file !== file) meter = undefined;
		if (!meter) {
			meter = { activeMs: 0, since: undefined, file };
			this.#meters.set(session, meter);
		}
		meter.file = file;
		return meter;
	}

	setHookStatus(key: string, text: string | undefined): void {
		const next = new Map(this.#hooks.peek());
		if (text === undefined) next.delete(key);
		else next.set(key, text);
		this.#hooks.set(next);
	}

	setAwaitingAnswer(awaiting: boolean): void {
		this.#awaiting.set(awaiting);
	}

	setCollabStatus(status: CollabStatus | null): void {
		this.#collab.set(status);
	}

	setRunningSubagents(agentIds: readonly string[]): boolean {
		const current = this.#subagents.peek();
		if (current.size === agentIds.length && agentIds.every(id => current.has(id))) return false;
		this.#subagents.set(new Set(agentIds));
		return true;
	}

	/** Running subagents the badge counts. */
	get subagentCount(): number {
		return this.#subagents.peek().size;
	}

	setSession(session: AgentViewSession, focusedAgentId?: string): void {
		this.#focusedAgentId = focusedAgentId;
		if (session !== this.#session) {
			const cwdChanged = session.sessionManager.getCwd() !== this.#session.sessionManager.getCwd();
			this.#session = session;
			this.#attach(session);
			if (cwdChanged) {
				this.applyCwdChange();
				return;
			}
		}
		this.refresh();
	}

	previewSettings(settings: Partial<StatusLineSettings> | undefined): void {
		this.#preview.set(settings);
		if (settings === undefined) this.#saved.set(this.#host.getSettings());
		this.#syncClock();
	}

	/** Re-read the saved `statusLine.*` settings (after a settings change). */
	reloadSettings(): void {
		this.#saved.set(this.#host.getSettings());
		this.#syncClock();
	}

	/** Merge mode and badge facts the app owns. */
	setModes(update: Partial<StatusModes>): void {
		this.#modes.set({ ...this.#modes.peek(), ...update });
	}

	setAutoCompactEnabled(enabled: boolean): void {
		this.#autoCompact.set(enabled);
	}

	/** The cwd moved: drop VCS state for the old checkout. */
	applyCwdChange(): void {
		this.#stopVcs();
		this.#notifyPr(null);
		this.refresh();
	}

	/** Context tokens and window as the bar shows them (the collab host broadcasts these). */
	contextBreakdown(): { usedTokens: number; contextWindow: number } {
		const usage = this.#session.getContextUsage();
		return {
			usedTokens: usage?.tokens ?? 0,
			contextWindow: usage?.contextWindow ?? this.#session.model?.contextWindow ?? 0,
		};
	}

	dispose(): void {
		this.#disposed = true;
		this.#unsubscribe?.();
		this.#unsubscribe = undefined;
		clearTimeout(this.#streamBump);
		clearInterval(this.#clockTimer);
		clearTimeout(this.#usageTimer);
		clearTimeout(this.#pricingTimer);
		clearTimeout(this.#brandFade);
		this.#stopVcs();
	}

	/** Wake at the shown cost's next time-based tariff change (peak/off-peak), idle or not, to repaint it. */
	#syncPricingTimer(cost: ModelCost | undefined, now: number): void {
		const at = cost?.timeBased && !this.#disposed ? getNextTimeBasedPricingTransition(cost, now) : undefined;
		if (at === this.#pricingAt) return;
		clearTimeout(this.#pricingTimer);
		this.#pricingTimer = undefined;
		this.#pricingAt = at;
		if (at === undefined) return;
		this.#pricingTimer = setTimeout(
			() => {
				this.#pricingTimer = undefined;
				this.#pricingAt = undefined;
				if (!this.#disposed) this.#clock.set(Date.now());
			},
			Math.max(0, at - now),
		);
		this.#pricingTimer.unref?.();
	}

	#attach(session: AgentViewSession): void {
		this.#unsubscribe?.();
		this.#unsubscribe = session.subscribe(event => {
			// Every delta would rebuild the facts (account, context usage, compaction) hundreds of times a second.
			if (event.type === "message_update") this.#queueStreamBump();
			else this.#queueBump();
		});
		this.#quota.set(undefined);
		this.#usageKey = "";
	}

	/** Coalesce a burst of session events (streaming deltas) into one recompute. */
	#queueBump(): void {
		if (this.#bumpQueued) return;
		this.#bumpQueued = true;
		queueMicrotask(() => {
			this.#bumpQueued = false;
			if (!this.#disposed) this.refresh();
		});
	}

	/** Refresh once {@link STREAM_REFRESH_MS} after a streaming delta, whatever arrives meanwhile. */
	#queueStreamBump(): void {
		if (this.#streamBump) return;
		this.#streamBump = setTimeout(() => {
			this.#streamBump = undefined;
			this.#queueBump();
		}, STREAM_REFRESH_MS);
		this.#streamBump.unref?.();
	}

	/** Tick the wall clock once a second while a segment shows time or a turn's active window is open. */
	#syncClock(): void {
		const settings = this.settings();
		const segments = [...(settings.leftSegments ?? []), ...(settings.rightSegments ?? [])];
		const needs =
			segments.includes("time") ||
			(segments.includes("time_spent") && this.#meter().since !== undefined) ||
			this.#modes.peek().loop?.limit?.kind === "duration";
		if (needs && !this.#clockTimer) {
			this.#clockTimer = setInterval(() => this.#clock.set(Date.now()), 1_000);
			this.#clockTimer.unref?.();
		} else if (!needs && this.#clockTimer) {
			clearInterval(this.#clockTimer);
			this.#clockTimer = undefined;
		}
	}

	#build(): StatusFacts {
		this.#revision();
		const now = this.#clock();
		const session = this.#session;
		const settings = this.settings();
		const modes = this.#modes();
		const model = session.state.model ?? session.model;
		const segments = [...(settings.leftSegments ?? []), ...(settings.rightSegments ?? [])];
		const stats = session.sessionManager.getUsageStatistics();

		const usage = session.getContextUsage();
		let contextWindow = usage?.contextWindow ?? model?.contextWindow ?? 0;
		let tokens = usage?.tokens ?? 0;
		let percent: number | null =
			usage?.percent === null || contextWindow === 0 ? null : (tokens / contextWindow) * 100;
		const collab = this.#collab();
		const override = collab?.stateOverride?.contextUsage;
		if (override) {
			contextWindow = override.contextWindow || contextWindow;
			tokens = override.tokens ?? tokens;
			percent = override.percent ?? percent;
		}
		const autoCompact = this.#autoCompact();
		const boundaries =
			autoCompact && contextWindow > 0
				? this.#host.computeCompactionBoundaries(session, contextWindow, model)
				: null;

		const advisorOverview = session.getAdvisorStatusOverview?.();
		const advisors = advisorOverview?.configured ? advisorOverview.advisors : undefined;
		const advisorCost = session.getAdvisorCost();
		const sessionManager = session.sessionManager;
		// The paint can run outside the session's project scope, especially for hosted panes.
		const cwd = sessionManager.getCwd();
		const vcsFacts = this.#vcsFacts(cwd, segments);
		const goal = modes.goal ? session.getGoalModeState()?.goal : undefined;
		const thinkingLevel = session.state.thinkingLevel;
		// A task job whose subagent the agents badge already shows is not counted again.
		const subagents = this.#subagents();
		const jobs =
			session
				.getAsyncJobSnapshot()
				?.running.filter(job => job.type !== "task" || job.agentId === undefined || !subagents.has(job.agentId))
				.length ?? 0;
		const turnStartedAt = this.#meter().since;
		const activeMs = this.activeMs(now);
		this.#syncPricingTimer(segments.includes("cost") ? model?.cost : undefined, now);
		this.#syncUsage(model?.provider, model?.id);

		return {
			...(model ? { model: statusModel(model) } : {}),
			...(thinkingLevel ? { thinkingLevel } : {}),
			...(session.isAutoThinking ? { autoThinking: true } : {}),
			...(session.isAutoThinking && session.autoResolvedThinkingLevel()
				? { autoResolvedLevel: session.autoResolvedThinkingLevel() }
				: {}),
			...(session.isFastModeActive() ? { fastMode: true } : {}),
			...(session.getAnthropicSlowModeLabel() ? { slowModeLabel: session.getAnthropicSlowModeLabel() } : {}),
			advisors,
			...(sessionManager.getSessionName() ? { sessionName: sessionManager.getSessionName() } : {}),
			sessionId: sessionManager.getSessionId(),
			...(modes.pinned ? { pinned: true } : {}),
			...(this.#focusedAgentId ? { focusedAgentId: this.#focusedAgentId } : {}),
			...(getActiveProfile() ? { profile: getActiveProfile() } : {}),
			usage: {
				input: stats.input,
				output: stats.output,
				cacheRead: stats.cacheRead,
				cacheWrite: stats.cacheWrite,
				orchestrationInput: stats.orchestrationInput,
				orchestrationOutput: stats.orchestrationOutput,
				premiumRequests: stats.premiumRequests,
				cost: stats.cost,
				subagentCost: stats.subagentCost,
			},
			usingSubscription: model ? session.modelRegistry.isUsingSubscription(model) : false,
			...(this.#focusedAgentId === undefined && modes.subagentTreeCost
				? { subagentTreeCost: modes.subagentTreeCost }
				: {}),
			...(advisorCost
				? { advisorCost: { cost: advisorCost, usingSubscription: session.isAdvisorUsingSubscription() } }
				: {}),
			...(model?.cost ? { pricingPeriod: getTimeBasedPricingPeriod(model.cost, now) } : {}),
			tokensPerSecond: this.#tokensPerSecond(modes),
			context: { tokens, window: contextWindow, percent },
			autoCompact,
			...(boundaries ? { compaction: boundaries } : {}),
			speculation: session.compactionSpeculation,
			cwd,
			home: os.homedir(),
			...vcsFacts,
			...(segments.includes("hostname") ? { hostname: (shortHostname ??= os.hostname().split(".")[0]) } : {}),
			now,
			...(modes.plan ? { plan: modes.plan } : {}),
			...(session.getPrewalkState() ? { prewalk: true } : {}),
			...(modes.goal
				? {
						goal: {
							...modes.goal,
							...(goal ? { status: goal.status, tokensUsed: goal.tokensUsed } : {}),
							...(goal?.tokenBudget !== undefined ? { tokenBudget: goal.tokenBudget } : {}),
							showBudget: this.#host.goalStatusInFooter(session),
						},
					}
				: {}),
			...(modes.vibe ? { vibe: true } : {}),
			...(modes.loop ? { loop: modes.loop } : {}),
			...(modes.vim ? { vim: modes.vim } : {}),
			...(collab ? { collab: { role: collab.role, participantCount: collab.participantCount } } : {}),
			...(modes.stream ? { stream: modes.stream } : {}),
			...(modes.recording ? { recording: true } : {}),
			subagents: subagents.size,
			jobs,
			...(jobs > 0 ? withJobGlance(session) : {}),
			activeMs,
			...(turnStartedAt !== undefined ? { turnStartedAt } : {}),
			...(this.#brandEdgeAt !== undefined ? { brandEdgeAt: this.#brandEdgeAt } : {}),
			...(this.#awaiting() ? { awaitingAnswer: true } : {}),
			...(this.#focusedAgentId === undefined ? { treePosition: this.#treePosition() } : {}),
			...(this.#quota() ? { quota: this.#quota() } : {}),
			...(segments.includes("cache") ? { promptCache: session.getPromptCacheStatus?.(now, tokens) } : {}),
			hooks: [...this.#hooks()].sort(([a], [b]) => a.localeCompare(b)).map(([, text]) => text),
		};
	}

	/** The `tree` segment's position; only the main session's tree has one. */
	#treePosition(): StatusFacts["treePosition"] {
		const manager = this.#session.sessionManager as { getTreePosition?(): StatusFacts["treePosition"] };
		return manager.getTreePosition?.();
	}

	#tokensPerSecond(modes: StatusModes): number | null {
		const vibe = modes.vibe ? modes.vibeWorkerTokenRate?.() : null;
		if (vibe !== null && vibe !== undefined) return vibe;
		return this.#host.calculateTokensPerSecond(this.#session.messages, this.#session.isStreaming === true);
	}

	// ─── VCS ────────────────────────────────────────────────────────────────

	/** Track a checkout only while at least one configured segment reads its facts. */
	#vcsFacts(cwd: string, segments: readonly string[]): Pick<StatusFacts, "git" | "worktree" | "activeRepoRoot"> {
		const wantsPr = segments.includes("pr");
		const wantsGit = wantsPr || segments.includes("git");
		if (!this.#host.gitEnabled() || (!wantsGit && !segments.includes("path"))) {
			this.#stopVcs();
			this.#notifyPr(null);
			return {};
		}
		if (this.#disposed) return {};
		if (this.#vcsScope?.cwd !== cwd) {
			this.#stopVcs();
			this.#notifyPr(null);
			this.#vcsScope = {
				cwd,
				snapshot: signal<VcsSnapshot | undefined>(undefined),
				fetchedAt: 0,
				dirty: true,
				wasStreaming: false,
				statusDue: true,
				wantsPr,
				prBranch: null,
			};
		}
		const scope = this.#vcsScope;
		const streaming = this.#session.isStreaming === true;
		// Latch the falling edge even if a pending working-tree read still owns the slot.
		scope.statusDue ||= scope.wasStreaming && !streaming;
		scope.wasStreaming = streaming;
		if (scope.wantsPr !== wantsPr) {
			scope.wantsPr = wantsPr;
			scope.dirty ||= wantsPr;
			if (!wantsPr) {
				this.#cancelPr(scope);
				this.#notifyPr(null);
			}
		}

		this.#syncVcs(scope, streaming);
		const snapshot = scope.snapshot();
		if (!snapshot) return {};
		return {
			...(wantsGit
				? { git: { branch: snapshot.branch, status: snapshot.status, pr: wantsPr ? snapshot.pr : null } }
				: {}),
			...(snapshot.worktree ? { worktree: snapshot.worktree } : {}),
			...(snapshot.activeRepoRoot ? { activeRepoRoot: snapshot.activeRepoRoot } : {}),
		};
	}

	#syncVcs(scope: VcsScope, streaming: boolean): void {
		if (scope.request) return;
		const checkout = scope.checkout;
		const pollJj = checkout?.git === null;
		const pollHead = pollJj || !scope.unwatch;
		const nextPoll = scope.fetchedAt + VCS_STATUS_TTL_MS;
		const now = Date.now();
		const readHead = scope.dirty || (pollHead && now >= nextPoll);
		const readStatus = scope.statusDue || ((streaming || pollJj) && now >= nextPoll);
		const prKey =
			scope.wantsPr && scope.prBranch && checkout && scope.prBranch !== this.#defaultBranches.get(checkout.directory)
				? `${checkout.directory}\0${scope.prBranch}`
				: undefined;
		const pr = prKey ? this.#prs.get(prKey) : undefined;
		const nextPr = pr ? pr.at + PR_TTL_MS : Infinity;
		const retryPr = !scope.prRequest && now >= nextPr;

		if (readHead || readStatus || retryPr) {
			this.#clearVcsTimer(scope);
			const request = new AbortController();
			scope.request = request;
			scope.dirty = false;
			scope.statusDue = false;
			void this.#refreshVcs(scope, request, readHead, readStatus);
			return;
		}
		const wake = Math.min(pollHead || streaming ? nextPoll : Infinity, scope.prRequest ? Infinity : nextPr);
		if (scope.wakeAt === wake) return;
		this.#clearVcsTimer(scope);
		if (wake !== Infinity) {
			scope.wakeAt = wake;
			scope.timer = setTimeout(
				() => {
					scope.timer = undefined;
					scope.wakeAt = undefined;
					if (this.#vcsScope === scope) this.refresh();
				},
				Math.max(0, wake - now),
			);
			scope.timer.unref?.();
		}
	}

	async #refreshVcs(scope: VcsScope, request: AbortController, readHead: boolean, readStatus: boolean): Promise<void> {
		// Start outside the paint computation so independently arriving facts can invalidate it.
		await Promise.resolve();
		const owns = () => scope.request === request && !request.signal.aborted;
		const signal = AbortSignal.any([request.signal, AbortSignal.timeout(VCS_READ_TIMEOUT_MS)]);
		try {
			const initial = !scope.checkout;
			if (!owns()) return;
			const checkout = (scope.checkout ??= this.#discoverVcs(scope.cwd));
			if (!checkout) return;
			if (!scope.unwatch) this.#watch(scope, checkout.repo);
			if (!scope.snapshot.peek()) this.#publishVcs(scope, checkout.metadata);
			const { repo, git, directory } = checkout;
			const refreshBranch = async () => {
				const branch = git ? await gitBranch(git, signal) : ((await repo.label(signal).catch(() => null)) ?? null);
				if (!owns()) return;
				// Colocated jj owns the displayed label; only the underlying Git HEAD can own a PR.
				const prGit = scope.wantsPr ? (git ?? vcs.repo(directory)?.asGit()) : undefined;
				if (prGit && !git) this.#publishVcs(scope, { branch });
				const prBranch = prGit && !git ? await gitBranch(prGit, signal) : prGit ? branch : null;
				if (!owns()) return;
				const changed = scope.prBranch !== prBranch;
				if (changed) {
					this.#cancelPr(scope);
					scope.prBranch = prBranch;
				}
				this.#publishVcs(scope, { branch, ...(changed ? { pr: null } : {}) });
				if (changed) this.#notifyPr(null);
				if (prGit) void this.#refreshPr(scope, prGit, directory);
			};
			const refreshCounts = async () => {
				const status = await repo.statusSummary(git ? request.signal : signal).catch(() => null);
				if (owns()) this.#publishVcs(scope, { status });
			};
			if (!readHead && scope.wantsPr && scope.prBranch) {
				const prGit = git ?? vcs.repo(directory)?.asGit();
				if (prGit) void this.#refreshPr(scope, prGit, directory);
			}
			await Promise.allSettled([readHead && refreshBranch(), (readStatus || initial) && refreshCounts()]);
		} catch {
			// A checkout can disappear during discovery. The scope will retry on its bounded wakeup.
		} finally {
			if (owns()) {
				scope.request = undefined;
				if (readHead || readStatus) scope.fetchedAt = Date.now();
				this.refresh();
			}
		}
	}

	#discoverVcs(cwd: string): VcsCheckout | undefined {
		const active = this.#host.resolveActiveRepo(cwd);
		const directory = active?.repoRoot ?? cwd;
		const repo = vcs.repoForDisplay(directory) ?? vcs.repo(directory);
		if (!repo) return undefined;
		const git = repo.asGit();
		return {
			directory,
			repo,
			git,
			metadata: { worktree: linkedWorktreeNames(git?.linkedWorktree()), activeRepoRoot: active?.relativeRepoRoot },
		};
	}

	#publishVcs(scope: VcsScope, patch: Partial<VcsSnapshot>): void {
		const previous = scope.snapshot.peek();
		const next = { ...(previous ?? { branch: null, status: null, pr: null }), ...patch };
		if (JSON.stringify(previous) !== JSON.stringify(next)) scope.snapshot.set(next);
	}

	async #refreshPr(scope: VcsScope, git: VcsGitRepo, directory: string): Promise<void> {
		const branch = scope.prBranch;
		if (!scope.wantsPr || !branch || branch === "detached" || scope.prRequest) return;
		const key = `${directory}\0${branch}`;
		const cached = this.#prs.get(key);
		if (cached && Date.now() - cached.at < PR_TTL_MS) {
			this.#publishVcs(scope, { pr: cached.pr });
			this.#notifyPr(cached.pr);
			return;
		}
		const request = new AbortController();
		scope.prRequest = request;
		try {
			let defaultBranch = this.#defaultBranches.get(directory);
			if (defaultBranch === undefined) {
				defaultBranch = (await git.defaultBranch(request.signal).catch(() => undefined)) ?? "main";
				if (request.signal.aborted) return;
				this.#defaultBranches.set(directory, defaultBranch);
			}
			const pr = branch === defaultBranch ? null : await this.#lookupPr(directory, request.signal);
			if (request.signal.aborted) return;
			this.#prs.set(key, { at: Date.now(), pr });
			this.#publishVcs(scope, { pr });
			this.#notifyPr(pr);
		} finally {
			if (scope.prRequest === request) {
				scope.prRequest = undefined;
				this.refresh();
			}
		}
	}

	async #lookupPr(cwd: string, signal: AbortSignal): Promise<VcsSnapshot["pr"]> {
		try {
			const result = await this.#host.lookupPullRequest(cwd, signal);
			if (result.exitCode !== 0) return null;
			const parsed = JSON.parse(result.stdout) as { number?: unknown; url?: unknown };
			return typeof parsed.number === "number" && typeof parsed.url === "string"
				? { number: parsed.number, url: parsed.url }
				: null;
		} catch {
			return null;
		}
	}

	#notifyPr(pr: VcsSnapshot["pr"]): void {
		if (pr?.url === this.#lastPr?.url) return;
		this.#lastPr = pr ?? undefined;
		this.#onPullRequest?.(this.#lastPr);
	}

	#watch(scope: VcsScope, repo: VcsRepo): void {
		try {
			const unwatch = vcs.watch(repo, () => {
				if (this.#vcsScope !== scope || scope.unwatch !== unwatch) return;
				scope.request?.abort();
				scope.request = undefined;
				this.#cancelPr(scope);
				scope.dirty = true;
				scope.statusDue = true;
				this.refresh();
			});
			scope.unwatch = unwatch;
		} catch {
			// The paint's bounded fallback covers a missing or unwatchable HEAD.
		}
	}

	#cancelPr(scope: VcsScope): void {
		scope.prRequest?.abort();
		scope.prRequest = undefined;
	}

	#clearVcsTimer(scope: VcsScope): void {
		clearTimeout(scope.timer);
		scope.timer = undefined;
		scope.wakeAt = undefined;
	}

	#stopVcs(): void {
		const scope = this.#vcsScope;
		if (!scope) return;
		this.#vcsScope = undefined;
		this.#clearVcsTimer(scope);
		scope.unwatch?.();
		scope.request?.abort();
		this.#cancelPr(scope);
	}

	// ─── Usage quota ────────────────────────────────────────────────────────

	/** Compare the account's Codex snapshot with the previous refresh's; a celebration-worthy change fires the handler. */
	#noteCodexResets(reports: readonly UsageReport[], context: Parameters<typeof quotaFromReports>[1]): void {
		const snapshot = codexResetSnapshot(reports, context.identity);
		if (!snapshot) return;
		const account = `${context.provider}\0${JSON.stringify(context.identity ?? {})}`;
		const previous = this.#codexResetSnapshots.get(account);
		this.#codexResetSnapshots.set(account, snapshot);
		if (!previous || !this.#host.codexResetFireworksEnabled()) return;
		const event = detectCodexResetFireworks(previous, snapshot);
		if (event) this.#onCodexResetFireworks?.(event);
	}

	#syncUsage(provider: string | undefined, modelId: string | undefined): void {
		const session = this.#session;
		if (this.#disposed || !provider || !this.#host.canFetchUsageReports(session)) return;
		const identity = this.#host.activeAccount(session, provider);
		const key = [provider, modelId ?? "", JSON.stringify(identity ?? {})].join("\0");
		if (key !== this.#usageKey) {
			this.#usageKey = key;
			this.#usageFetchedAt = 0;
			if (this.#quota.peek() !== undefined) queueMicrotask(() => this.#quota.set(undefined));
		}
		if (this.#usageInFlight || (this.#usageFetchedAt > 0 && Date.now() - this.#usageFetchedAt < USAGE_TTL_MS)) return;
		this.#usageInFlight = true;
		this.#usageTimer = setTimeout(
			() => void this.#fetchUsage(session, key, { provider, modelId, identity }),
			USAGE_START_DELAY_MS,
		);
		this.#usageTimer.unref?.();
	}

	async #fetchUsage(
		session: StatusSession,
		key: string,
		context: Parameters<typeof quotaFromReports>[1],
	): Promise<void> {
		const sequence = ++this.#usageSequence;
		const controller = new AbortController();
		// At the deadline the next refresh may run; a late answer still applies unless a newer one did.
		const release = (): void => {
			if (this.#usageSequence !== sequence || !this.#usageInFlight) return;
			this.#usageInFlight = false;
			this.#usageFetchedAt = Date.now();
		};
		const deadline = setTimeout(() => {
			controller.abort();
			release();
		}, USAGE_TIMEOUT_MS);
		deadline.unref?.();
		try {
			const reports = await this.#host.fetchUsageReports(session, controller.signal);
			if (this.#disposed || this.#session !== session || this.#usageKey !== key) return;
			if (sequence < this.#usageApplied) return;
			this.#usageApplied = sequence;
			this.#quota.set(quotaFromReports(reports, context, this.#host, Date.now()));
			if (this.#focusedAgentId === undefined && Array.isArray(reports) && this.#onResetExpiryNotice) {
				const notice = this.#host.resetExpiryNotice?.(session, reports, Date.now());
				if (notice) this.#onResetExpiryNotice(notice);
			}
			if (context.provider === "openai-codex" && Array.isArray(reports)) this.#noteCodexResets(reports, context);
		} catch {
			// A failed fetch keeps the last quota; the TTL retries.
		} finally {
			clearTimeout(deadline);
			release();
		}
	}
}

/** The freshest live job widget among the running jobs, which the jobs badge glances at. */
function withJobGlance(session: StatusSession): Pick<StatusFacts, "jobGlance"> {
	const view = latestJobWidget(session.getRunningJobWidgets?.() ?? [])?.view;
	return view ? { jobGlance: view } : {};
}
