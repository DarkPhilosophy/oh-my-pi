/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The jobs pill's sheet: the background jobs of the viewed agent and its
 * subagents as a tree (a task job heads the jobs its subagent started) beside
 * the selected job's detail, and a Close action.
 *
 * The detail leads with a status line (pill, live elapsed, type · id, Cancel
 * job while it runs and the sheet may cancel), then what the job is for (a
 * task's intent and caption) or the command it runs, its facts, its live
 * widget, and its output: the run's own output, or — for a traced command —
 * the output of a step the user picked in the command's step view or a pipe
 * or file it writes, chosen from the source menu.
 *
 * The sheet reads the session through {@link JobsPanelSource} whenever
 * `refresh` changes (the host ticks it while the sheet is open). A selected
 * job the session evicts stays listed until the selection moves.
 *
 * The terminal draws the list and the selected job's facts as plain rows
 * (look `omp.jobs.sheet`, `src/ui/styles/pickers/jobs.ts`).
 */
import {
	type Accessor,
	computed,
	type JSXNode,
	type KeyEvent,
	nativeSupports,
	read,
	type Reactive,
	signal,
	type Signal,
	type UiEvent,
} from "@oh-my-pi/pi-tui";
import { flattenLine } from "@oh-my-pi/pi-tui/text/sanitize";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { formatDuration, sanitizeText, spillUrl } from "@oh-my-pi/pi-utils";
import type {
	ShellTrace,
	ShellVizPreferences,
	ShellVizPresentation,
	TspKvProps,
	TspMenuProps,
	TspSpan,
	TspTone,
} from "@oh-my-pi/pi-wire";
import { jobDisplayLabel } from "../../../async/job-label";
import { shortenEmbeddedPaths } from "../../../utils/render-utils";
import { applyShellVizAction, shellVizEventAction } from "../../apps/shell-visualizer/model";
import type { JobWidgetView } from "../../../tools/details/job-widget";
import { ShellSteps, type ShellStepView, type ShellStream } from "../../../tools/shell-steps";
import { defaultShellVizPreferences, isShellVizNode, readShellPresentation, shellVisualization } from "../../../tools/shell-viz";
import { sanitizeDisplaySingleLine } from "../../../extensibility/inventory/display-text";
import { buildJobTree, type JobTreeAgent, type JobTreeRow, jobTreeGuide } from "../../../modes/view-model/overlays/job-tree";
import "../../styles/pickers/jobs";
import type { JobsSheetTerm, JobsTermDetail, JobsTermRow } from "../../styles/pickers/jobs";
import { JobWidget } from "../../tools/jobs/widget";
import { stableKey } from "./format";
import type { SheetAttributes } from "../sheet";
import { matchesSelectCancel, selectKeyId } from "../../../config/keybindings/matchers";
import { ActionButton, QuietButton } from "../panels/common";

/** One async job as the session snapshots it. */
export interface JobsPanelJob {
	readonly id: string;
	readonly type: string;
	readonly status: "running" | "completed" | "failed" | "cancelled";
	readonly label: string;
	/** What the job is for, in the model's words. */
	readonly intent?: string;
	/** One line on what a command does and when it ends. */
	readonly caption?: string;
	readonly startTime: number;
	readonly endTime?: number;
	/** Registry id of the agent that owns the job. */
	readonly ownerId?: string;
	/** Registry id of the subagent a task job runs. */
	readonly agentId?: string;
}

/** Running and recently settled jobs of an agent and its subagents. */
export interface JobsPanelSnapshot {
	readonly running: readonly JobsPanelJob[];
	readonly recent: readonly JobsPanelJob[];
	/** The agent the sheet is for: its jobs sit at the top level. */
	readonly rootId?: string;
	/** Subagents owning listed jobs, with the ancestors linking them to the root. */
	readonly agents?: readonly JobTreeAgent[];
}

/** What the sheet shows about the selected job beyond its row. */
export interface JobsPanelDetail {
	readonly command?: string;
	readonly cwd?: string;
	readonly pids: readonly number[];
	readonly exitCode?: number;
	/** Output tail while running; the final text once settled. */
	readonly output?: string;
	/** Milliseconds since the UNIX epoch the command last wrote `output`. */
	readonly outputModified?: number;
	/** Artifact holding the full output when `output` is cut. */
	readonly artifactId?: string;
	readonly widget?: JobWidgetView;
	/** The command's shell trace: the command is drawn as its steps, the running one marked. */
	readonly trace?: ShellTrace;
	/** Where the command writes besides its own output (pipes, redirected files), oldest first. */
	readonly streams?: readonly ShellStream[];
}

/** The session behind the sheet. */
export interface JobsPanelSource {
	load(): JobsPanelSnapshot;
	/** The job's detail; undefined once the job is gone. */
	inspect(id: string): JobsPanelDetail | undefined;
	/** Cancel a running job; omitted by a read-only sheet. */
	cancel?(id: string): void;
	close(): void;
}

export interface JobsPanelProps {
	readonly source: JobsPanelSource;
	/** The job selected at open (when listed). */
	readonly selected?: string;
	/** Read the session again whenever this changes. */
	readonly refresh?: Accessor<unknown>;
	/** Draw a traced command as shell steps; false keeps its source text. */
	readonly shellVisualization?: Reactive<boolean>;
	/** Wall clock (ms); default `Date.now`. */
	readonly now?: () => number;
}

const STATUS_LABEL: Record<JobsPanelJob["status"], string> = {
	running: "Running",
	completed: "Done",
	failed: "Failed",
	cancelled: "Cancelled",
};

const STATUS_TONE: Record<JobsPanelJob["status"], TspTone> = {
	running: "pending",
	completed: "success",
	failed: "error",
	cancelled: "muted",
};

const STATUS_GLYPH: Record<JobsPanelJob["status"], TspSpan> = {
	running: { t: "●", fx: "pulse" },
	completed: { t: "✓" },
	failed: { t: "✕" },
	cancelled: { t: "⊘" },
};

const TYPE_ICON: Record<string, string> = { bash: "bash", task: "agent" };

/** Lines of the command shown before Expand. */
const COMMAND_PREVIEW_LINES = 6;
const SOURCE_ACT = "source:";
/** Key of the job list; its events arrive at this keypath. */
const LIST_KEY = "jobs";
const STEP_ACT = "select:";

/** How long the job ran (running: so far). */
function jobAge(job: JobsPanelJob, now: number): number {
	return Math.max(0, (job.status === "running" ? now : (job.endTime ?? now)) - job.startTime);
}

function jobTitle(job: JobsPanelJob): string {
	return flattenLine(shortenEmbeddedPaths(sanitizeText(jobDisplayLabel(job))));
}

/** The tree in display order and the jobs that can be selected. */
interface JobsView {
	readonly tree: readonly JobTreeRow<JobsPanelJob>[];
	readonly jobs: readonly JobsPanelJob[];
	readonly selected?: JobsPanelJob;
	readonly rootId?: string;
	readonly running: number;
	readonly recent: number;
}

/** Tern's sheet: a large centered one titled Background jobs. */
export const JOBS_SHEET: SheetAttributes = {
	role: "omp.overlay.jobs",
	size: "lg",
	anchor: "center",
	head: "Background jobs",
};

/** The jobs sheet. */
export function JobsPanel(props: JobsPanelProps): JSXNode {
	const { source } = props;
	const now = props.now ?? Date.now;
	const selection = signal({ id: props.selected });
	/** An evicted settled selection retains its detail and place in the tree until the selection moves. */
	let held: { job: JobsPanelJob; agents: readonly JobTreeAgent[]; detail?: JobsPanelDetail } | undefined;
	let shellState: { job: string; steps: ShellSteps; preferences: Signal<ShellVizPreferences> } | undefined;
	const outputVersion = signal(0);

	const snapshot = computed(() => {
		props.refresh?.();
		return { jobs: source.load(), now: now() };
	});

	const view = computed((): JobsView => {
		const { jobs } = snapshot();
		const requested = selection().id;
		const id = held?.job.id ?? requested;
		const { running, rootId } = jobs;
		let { recent, agents = [] } = jobs;
		const listed = running.some(job => job.id === id) || recent.some(job => job.id === id);
		const evicted = !listed && held?.job.status !== "running" ? held : undefined;
		if (evicted) {
			recent = [...recent, evicted.job];
			const known = new Set(agents.map(agent => agent.id));
			agents = [...agents, ...evicted.agents.filter(agent => !known.has(agent.id))];
		}
		const tree = buildJobTree([...running, ...recent], agents, rootId);
		const selectable = tree.flatMap(row => (row.kind === "job" ? [row.job] : []));
		const selected = selectable.find(job => job.id === id) ?? selectable[0];
		if (!evicted)
			held = selected
				? { job: selected, agents, detail: held?.job.id === selected.id ? held.detail : undefined }
				: undefined;
		return {
			tree,
			jobs: selectable,
			selected,
			rootId,
			running: running.length,
			recent: recent.length,
		};
	});

	const selectedJob = () => view().selected;
	const stepsFor = (job: string) => {
		if (shellState?.job !== job)
			shellState = { job, steps: new ShellSteps(), preferences: signal(defaultShellVizPreferences()) };
		return shellState;
	};

	const detail = computed(() => {
		snapshot();
		const job = selectedJob();
		if (!job) return undefined;
		const inspected = source.inspect(job.id);
		if (held?.job.id !== job.id) return inspected;
		if (inspected) held.detail = inspected;
		return held.detail;
	});

	const select = (id: string | undefined): void => {
		if (id === undefined || id === selectedJob()?.id) return;
		if (!view().jobs.some(job => job.id === id)) return;
		held = undefined;
		selection.set({ id });
	};

	const move = (delta: number): void => {
		const jobs = view().jobs;
		const at = jobs.findIndex(job => job.id === selectedJob()?.id);
		select(jobs[Math.max(0, Math.min(jobs.length - 1, at + delta))]?.id);
	};

	const cancellable = computed(() => {
		const job = selectedJob();
		return (
			job?.status === "running" &&
			source.cancel !== undefined &&
			(job.ownerId === undefined || job.ownerId === view().rootId)
		);
	});
	const cancel = (): void => {
		const job = selectedJob();
		if (job && cancellable()) source.cancel?.(job.id);
	};

	const refreshOutput = (): void => outputVersion.set(outputVersion.peek() + 1);
	const onAction = (act: string): void => {
		if (act === "close") return source.close();
		if (act === "cancel") return cancel();
		const job = selectedJob();
		if (!job) return;
		const { steps } = stepsFor(job.id);
		if (act === "follow") steps.follow();
		else if (act.startsWith(SOURCE_ACT)) steps.pick(act.slice(SOURCE_ACT.length));
		else return;
		refreshOutput();
	};
	const onShellEvent = (event: UiEvent): void => {
		const job = selectedJob();
		if (!job) return;
		const { steps, preferences } = stepsFor(job.id);
		const action = shellVizEventAction(event, preferences.peek());
		if (action?.startsWith(STEP_ACT)) {
			const node = action.slice(STEP_ACT.length);
			if (isShellVizNode(node)) {
				steps.select(node);
				refreshOutput();
			}
		} else if (action && /^(?:view|layer|expand):|^split$/.test(action)) {
			preferences.set(applyShellVizAction(preferences.peek(), action, 0));
		}
	};

	const onKey = (key: KeyEvent): boolean => {
		if (matchesSelectCancel(key)) {
			source.close();
			return true;
		}
		switch (selectKeyId(key)) {
			case "up":
				move(-1);
				return true;
			case "down":
				move(1);
				return true;
			case "x":
				cancel();
				return true;
		}
		return false;
	};

	const term = computed((): JobsSheetTerm => {
		const { now: at } = snapshot();
		const { tree, jobs, running } = view();
		const selected = selectedJob();
		const termRows = tree.map((entry): JobsTermRow => {
			if (entry.kind === "agent")
				return { kind: "agent", place: entry, label: sanitizeDisplaySingleLine(entry.agent.id) };
			const { job } = entry;
			const title = jobTitle(job);
			return {
				kind: "job",
				place: entry,
				status: job.status,
				type: job.type,
				age: formatDuration(jobAge(job, at)),
				label: job.agentId !== undefined ? `${sanitizeDisplaySingleLine(job.agentId)}: ${title}` : title,
			};
		});
		return {
			role: "omp.jobs.sheet",
			running,
			rows: termRows,
			selected: selected ? jobs.indexOf(selected) : -1,
			cancellable: cancellable(),
			detail: selected ? termDetail(selected, detail(), shown()) : undefined,
		};
	});

	const presentation = computed(() => {
		if (!nativeSupports("shell") || (props.shellVisualization !== undefined && !read(props.shellVisualization)))
			return undefined;
		const job = selectedJob();
		const trace = detail()?.trace;
		return job && trace ? stepPresentation(trace, stepsFor(job.id).preferences()) : undefined;
	});
	const shown = computed((): ShellStepView | undefined => {
		outputVersion();
		const job = selectedJob();
		if (!job) return undefined;
		const inspected = detail();
		return stepsFor(job.id).steps.show({
			trace: inspected?.trace,
			presentation: presentation(),
			streams: inspected?.streams ?? [],
			output: inspected?.output ?? "",
			outputModified: inspected?.outputModified,
			settled: job.status !== "running",
			now: snapshot().now,
		});
	});

	return (
		<col
			term={term}
			onKey={onKey}
			onAction={onAction}
			onSelect={(item, event) => {
				if (event.key.endsWith(LIST_KEY)) select(item);
			}}
			onActivate={(item, event) => {
				if (event.key.endsWith(LIST_KEY)) select(item);
			}}
		>
			{() =>
				view().jobs.length === 0 ? (
					<col key="empty" role="omp.jobs.empty" align="center">
						<icon name="jobs" />
						<text role="omp.jobs.empty.title" text="No background jobs" />
						<text
							role="omp.jobs.empty.note"
							text="Commands and subagent tasks started in the background show up here while they run."
							wrap="word"
						/>
					</col>
				) : (
					<row key="split" role="omp.jobs.split">
						<col key="master" role="omp.jobs.master">
							<list
								key={LIST_KEY}
								selected={() => selectedJob()?.id}
								max={{ lines: 12 }}
								actions={{ click: "select", dblclick: "activate" }}
							>
								{() => view().tree.map(entry => <JobListRow entry={entry} now={snapshot().now} />)}
							</list>
						</col>
						{() => {
							const job = selectedJob();
							const output = shown();
							if (!job || !output) return null;
							return (
								<JobDetail
									job={job}
									detail={detail()}
									now={snapshot().now}
									cancellable={cancellable()}
									shown={output}
									presentation={presentation()}
									onShellEvent={onShellEvent}
								/>
							);
						}}
					</row>
				)
			}
			<row key="actions" role="omp.actions" gap="sm" align="center">
				{() =>
					view().jobs.length > 0 && (
						<text
							key="summary"
							role="omp.jobs.summary"
							text={`${view().running} running · ${view().recent} recent`}
							wrap="none"
						/>
					)
				}
				<spacer grow={1} />
				<ActionButton id="close" label="Close" title="Close  esc" keys={["escape"]} />
			</row>
		</col>
	);
}

function JobListRow(props: { entry: JobTreeRow<JobsPanelJob>; now: number }): JSXNode {
	const { entry } = props;
	const guide = jobTreeGuide(entry, currentTheme().symbols);
	const label: TspSpan[] = [];
	if (guide) label.push({ t: guide, s: "mono dim" });
	if (entry.kind === "agent") {
		label.push({ t: sanitizeDisplaySingleLine(entry.agent.id) });
		return <text key={`agent-${stableKey(entry.agent.id)}`} role="omp.jobs.group" spans={label} wrap="none" />;
	}
	const { job } = entry;
	const age = formatDuration(jobAge(job, props.now));
	const title = jobTitle(job);
	const state = job.status === "completed" ? "done" : job.status;
	if (job.agentId !== undefined) label.push({ t: `${sanitizeDisplaySingleLine(job.agentId)} `, s: "strong" }, { t: title });
	else label.push({ t: title, s: "mono" });
	const tooltip = [
		title,
		job.caption,
		job.intent !== undefined && job.intent !== job.label ? job.label : undefined,
		`${STATUS_LABEL[job.status]} · ${job.type} · ${job.id}`,
	].filter(line => line !== undefined);
	return (
		<item
			key={job.id}
			icon={TYPE_ICON[job.type] ?? "jobs"}
			label={label}
			value={[{ t: age, s: "mono" }]}
			tone={STATUS_TONE[job.status]}
			aria={`${title}, ${state}, ${age}`}
			title={tooltip.join("\n")}
		/>
	);
}

/** Facts of the selected job as a `kv` row. */
function jobFacts(job: JobsPanelJob, detail: JobsPanelDetail | undefined): TspKvProps["items"] {
	const items: TspKvProps["items"][number][] = [];
	if (job.agentId !== undefined) items.push({ k: "Agent", v: [{ t: job.agentId, s: "mono" }] });
	if (detail?.cwd) items.push({ k: "Directory", v: [{ t: detail.cwd, s: "path" }] });
	if (detail && detail.pids.length > 0) items.push({ k: "PIDs", v: [{ t: detail.pids.join(", "), s: "num" }] });
	if (detail?.exitCode !== undefined)
		items.push({
			k: "Exit code",
			v: [{ t: String(detail.exitCode), s: detail.exitCode === 0 ? "success" : "error" }],
		});
	if (detail?.artifactId) items.push({ k: "Full output", v: [{ t: spillUrl(detail.artifactId), s: "mono" }] });
	return items;
}

/** Traces already carry their native visualization owner or its cached restored form. */
function stepPresentation(trace: ShellTrace, preferences: ShellVizPreferences): ShellVizPresentation | undefined {
	const visualization = shellVisualization(trace);
	return visualization ? readShellPresentation(visualization, preferences, trace) : undefined;
}

function visibleWidget(detail: JobsPanelDetail | undefined): JobWidgetView | undefined {
	const widget = detail?.widget;
	return widget && (widget.blocks.length > 0 || widget.headline !== undefined || widget.stage) ? widget : undefined;
}

function JobDetail(props: {
	job: JobsPanelJob;
	detail: JobsPanelDetail | undefined;
	now: number;
	cancellable: boolean;
	shown: ShellStepView;
	presentation: ShellVizPresentation | undefined;
	onShellEvent(event: UiEvent): void;
}): JSXNode {
	const { job, detail, shown } = props;
	const running = job.status === "running";
	const age = Math.round(jobAge(job, props.now));
	const command = detail?.command ?? (job.type === "task" ? undefined : job.label);
	const facts = jobFacts(job, detail);
	const { presentation } = props;
	const caption = jobCaption(job);
	const widget = visibleWidget(detail);
	return (
		<col key={stableKey(job.id)} role="omp.jobs.detail">
			<row role="omp.jobs.status" gap="sm" align="center">
				<text
					role="omp.jobs.state"
					spans={[STATUS_GLYPH[job.status], { t: ` ${STATUS_LABEL[job.status]}` }]}
					tone={STATUS_TONE[job.status]}
					wrap="none"
				/>
				<elapsed
					role="omp.jobs.age"
					age={age}
					format="short"
					title={running ? "Running for" : "Ran for"}
					stopped={running ? undefined : age}
				/>
				<text role="omp.jobs.id" spans={[{ t: `${job.type} · ${job.id}`, s: "mono" }]} wrap="none" truncate="end" />
				<spacer grow={1} />
				{running && props.cancellable && (
					<ActionButton id="cancel" label="Cancel job" title="Cancel job  x" tone="error" keys={["x"]} />
				)}
			</row>
			{(job.type === "task" || job.intent || caption) && (
				<col key="about" role="omp.jobs.about" gap="xs">
					<text role="omp.jobs.title" text={jobTitle(job)} title={jobTitle(job)} wrap="word" />
					{caption && (
						<text role="omp.jobs.caption" spans={[{ t: caption, s: "muted" }]} title={caption} wrap="word" />
					)}
				</col>
			)}
			{presentation ? (
				<shell
					key="command"
					role="omp.jobs.command"
					presentation={presentation}
					lang="bash"
					preview={{ lines: COMMAND_PREVIEW_LINES }}
					steps
					focus={shown.focus}
					onEvent={props.onShellEvent}
				/>
			) : (
				command !== undefined && (
					<code
						role="omp.jobs.command"
						text={command}
						lang="bash"
						wrap
						preview={{ lines: COMMAND_PREVIEW_LINES }}
					/>
				)
			)}
			{facts.length > 0 && <kv role="omp.jobs.facts" layout="inline" items={facts} />}
			{widget && (
				<col key="widget" role="omp.jobs.widget">
					<JobWidget view={widget} />
				</col>
			)}
			<JobOutput shown={shown} running={running} />
		</col>
	);
}

function JobOutput(props: { shown: ShellStepView; running: boolean }): JSXNode {
	const { shown, running } = props;
	const menu: TspMenuProps | undefined =
		shown.sources.length > 1
			? {
				text: shown.label,
				trigger: "quiet",
				align: "start",
				items: shown.sources.map(entry => ({
					id: `${SOURCE_ACT}${entry.id}`,
					label: entry.label,
					...(entry.detail ? { detail: entry.detail } : {}),
					radio: "source",
					checked: entry.id === shown.id,
				})),
			}
			: undefined;
	const note =
		shown.text === undefined
			? "Binary data"
			: shown.text === ""
				? shown.open
					? "No output yet"
					: "No output"
				: undefined;
	return (
		<col key="out" role="omp.jobs.out" gap="sm">
			<row key="source" role="omp.jobs.source" gap="sm" align="center">
				{menu ? (
					<menu key="sources" title="Output source" {...menu} />
				) : (
					<text role="omp.jobs.label" text={shown.label} />
				)}
				{shown.note && (
					<text
						key="stream"
						role="omp.jobs.stream"
						spans={[{ t: shown.note, s: "mono" }]}
						wrap="none"
						truncate="end"
					/>
				)}
				<spacer grow={1} />
				{shown.pinned ? (
					<QuietButton label="Follow live" act="follow" title="Show what the command writes now">
						<row
							key="follow"
							role="omp.btn"
							gap="xs"
							align="center"
							title="Show what the command writes now"
							actions={{ click: "follow" }}
						>
							<text text="Follow live" />
						</row>
					</QuietButton>
				) : (
					running && (
						<text
							key="follow"
							role="omp.jobs.follow"
							text="Following"
							title="Shows what the command writes now; click a step of the command to show its output"
							wrap="none"
							tone={shown.flowing ? "pending" : undefined}
						/>
					)
				)}
			</row>
			{note !== undefined ? (
				<text key="empty" role="omp.jobs.nooutput" text={note} />
			) : (
				<ansi
					key={`text-${stableKey(shown.id)}`}
					role="omp.jobs.output"
					text={shown.text ?? ""}
					follow={shown.open}
					max={{ h: "16lines" }}
				/>
			)}
		</col>
	);
}

function jobCaption(job: JobsPanelJob): string | undefined {
	return job.caption ? shortenEmbeddedPaths(sanitizeText(job.caption)) : undefined;
}

/** The selected job's terminal facts. */
function termDetail(
	job: JobsPanelJob,
	detail: JobsPanelDetail | undefined,
	shown: ShellStepView | undefined,
): JobsTermDetail {
	const facts: string[] = [];
	if (detail?.cwd) facts.push(`cwd ${detail.cwd}`);
	if (detail && detail.pids.length > 0) facts.push(`pid ${detail.pids.join(", ")}`);
	if (detail?.exitCode !== undefined) facts.push(`exit ${detail.exitCode}`);
	if (detail?.artifactId) facts.push(spillUrl(detail.artifactId));
	const command = detail?.command ?? (job.type === "task" ? undefined : job.label);
	return {
		caption: jobCaption(job),
		command: command === undefined ? undefined : shortenEmbeddedPaths(sanitizeText(command)),
		facts: facts.join(" · "),
		widget: visibleWidget(detail),
		outputNote: shown?.note ? `→ ${shown.label} · ${shown.note}` : undefined,
		output: shown?.text,
	};
}
