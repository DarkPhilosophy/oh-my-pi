/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The interactive app's screen before and after a session exists: the
 * {@link Shell}, the {@link Composer} in the `composer` slot (with the status
 * line in its chrome once a session binds one), the welcome card at the top
 * of the transcript, and every dock HUD's view mounted in its slot over its
 * model.
 *
 * The CLI may build and start one early (prepaint), so the first frame shows
 * while the session loads; the interactive mode adopts it. Otherwise the mode
 * builds its own.
 */
import { type Accessor, computed, type JSXNode, type Signal, signal, type UiNode } from "@oh-my-pi/pi-tui";
import type { ResizeScrollback, TerminalDriverOptions } from "@oh-my-pi/pi-tui/driver/index";
import { nativeRendering, nativeSupports } from "@oh-my-pi/pi-tui/host";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { renderBlock } from "@oh-my-pi/pi-tui/term/render";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { setSymbolPreset } from "../../ui/theme/service";
import type { Keybinding } from "../../config/keybindings/app-keybindings";
import { getKeybindings } from "../../config/keybindings/keybindings";
import { DEFAULT_SPINNER_INTERVAL_MS } from "../../config/spinner-interval";
import { sanitizeDisplayLine } from "../../extensibility/inventory/display-text";
import { MAIN_AGENT_ID } from "../../registry/agent-registry";
import { formatDaemonWelcomeStatus } from "../../session-daemon/status";
import { Composer, ComposerChips } from "../../ui/composer";
import {
	DeferredCommand,
	EditorGap,
	HookWidgets,
	HookWidgetsModel,
	HudPills,
	HudPillsModel,
	ModelCycleModel,
	ModelCycleTrack,
	PendingShellRuns,
	ProgressHud,
	ProgressHudModel,
	QueuedMessages,
	QueueModel,
	StatusHud,
	StatusHudModel,
	SubagentHud,
	SubagentHudModel,
	TodoHud,
	TodoHudModel,
	Tray,
	TrayModel,
} from "../../ui/dock";
import { actionKey, actionKeyId, activeKeyStyle, formatTooltipKey } from "../../ui/keys/hints";
import { holdSettle, type Shell, Shell as ShellClass, type TranscriptBlock, ViewList } from "../../ui/shell";
import { type ComposerBarAction, type ComposerBarRoutes, composerFacts } from "../../ui/status/composer-facts";
import { createStatusLine, shapePlacement } from "../../ui/status/status-line";
import { composerShape, type StatusAttachment } from "../../ui/styles/composer/shapes";
import { welcomeTip } from "../../ui/welcome/tips";
import { Welcome, WelcomeModel } from "../../ui/welcome/welcome";
import type { DockModels, StatusLineView } from "../types";

/** How the frame starts. */
export interface AppFrameOptions {
	readonly version: string;
	/** Composer shape id (`composer.shape`). */
	readonly shape: string;
	/** `startup.quiet`: no welcome card. */
	readonly quiet?: boolean;
	/**
	 * The welcome intro is due: the interactive mode plays it ({@link AppFrame.playWelcomeIntro})
	 * or skips it, and the card stays live until then.
	 */
	readonly intro?: boolean;
	readonly vim?: boolean;
	readonly autocompleteMaxVisible?: number;
	/** `showHardwareCursor`: the terminal's cursor marks the caret (else the composer draws one). */
	readonly hardwareCursor?: boolean;
	/**
	 * The terminal the frame starts on, whoever starts it (headless hosts and tests hand the
	 * interactive mode an unstarted frame on in-memory streams); {@link AppFrameStartOptions} add to it.
	 */
	readonly terminal?: {
		readonly driver?: TerminalDriverOptions;
		readonly native?: boolean;
		/** The terminal clock painters read (scripted replays); default the wall clock. */
		readonly clock?: Accessor<number>;
	};
}

/** How {@link AppFrame.start} starts the shell. */
export interface AppFrameStartOptions {
	/** The native surface's title (Tern). */
	readonly title?: string;
	readonly clearHistory?: boolean;
	/** `tui.resizeScrollback`. */
	readonly resizeScrollback: ResizeScrollback;
	/** Driver options (test streams). */
	readonly driver?: TerminalDriverOptions;
	/** Render natively when the terminal speaks TSP (default true; headless renders pass false). */
	readonly native?: boolean;
}

/** Native composer action prefix for the viewing header's navigation. */
export const COMPOSER_FOCUS_ACTION = "focus:";

/** Filled steps of the fallback native effort meter; unresolved Auto has no known value. */
const EFFORT_STEPS: Readonly<Partial<Record<string, number>>> = {
	off: 0,
	minimal: 1,
	low: 1,
	medium: 2,
	high: 3,
	xhigh: 4,
	max: 4,
};

/** See the module docs. */
export class AppFrame {
	readonly shell: Shell = new ShellClass();
	readonly composer: Composer;
	readonly welcome: WelcomeModel;
	readonly hud: DockModels;
	/** `!`/`$` runs waiting for the turn to end (the `pendingShell` slot's stack). */
	readonly pendingShellRuns = new ViewList();
	/** The welcome card's block, while shown. */
	welcomeBlock: TranscriptBlock | undefined;
	/** A dialog shown in the composer's place (extension prompts, approvals); the composer while undefined. */
	readonly editorArea: Signal<UiNode | undefined> = signal(undefined);
	readonly #statusLine: Signal<StatusLineView | undefined> = signal(undefined);
	#barRoutes: ReadonlyMap<string, (value?: string) => void> | undefined;
	/** Shortest gap between terminal frames, ms (`1000 / tui.maxFps`). */
	readonly frameInterval: Signal<number> = signal(16);
	/** Effective spinner interval for the attached terminal. */
	readonly spinnerInterval: Signal<number> = signal(DEFAULT_SPINNER_INTERVAL_MS);
	/** `tui.hyperlinks` as an override of the terminal's capability (`undefined` under `auto`). */
	readonly hyperlinks: Signal<boolean | undefined> = signal(undefined);
	/** `tui.textSizing`: sized headings where the terminal supports them. */
	readonly textSizing: Signal<boolean> = signal(false);
	readonly #shape: Signal<string>;
	readonly #quiet: Signal<boolean>;
	/** Tip rolls, latched when the frame is built so the tip stays put for the session. */
	readonly #rolls: { readonly nag: number; readonly tip: number };

	readonly #terminal: AppFrameOptions["terminal"];

	constructor(options: AppFrameOptions) {
		this.#terminal = options.terminal;
		this.#rolls = { nag: Math.random(), tip: Math.random() };
		this.#shape = signal(options.shape);
		this.#quiet = signal(options.quiet === true);
		this.composer = new Composer({
			shape: options.shape,
			vim: options.vim === true,
			caret: options.hardwareCursor === false ? "drawn" : "terminal",
			dictating: () => {
				const state = this.dictation();
				return state === "recording" || state === "transcribing";
			},
			...(options.autocompleteMaxVisible !== undefined
				? { autocompleteMaxVisible: options.autocompleteMaxVisible }
				: {}),
			symbol: key => currentTheme().symbols.symbol(key),
		});
		this.composer.addActionHandler((act, value) => {
			const route = this.#barRoutes?.get(act);
			if (!route) return false;
			if (act === "dictation.toggle" && !canToggleDictation(this.dictation.peek())) return true;
			route(value);
			return true;
		});
		this.welcome = new WelcomeModel(options.version, { intro: options.intro === true });
		const todo = new TodoHudModel();
		const status = new StatusHudModel(todo);
		this.hud = {
			status,
			todo,
			subagents: new SubagentHudModel(),
			queue: new QueueModel(),
			modelCycle: new ModelCycleModel(),
			widgets: new HookWidgetsModel(),
			progress: new ProgressHudModel(status.background, () => status.row() !== undefined),
			deferredCommands: signal(0),
			pills: new HudPillsModel(),
			tray: new TrayModel(),
		};
		this.#mountDock();
		if (!options.quiet) this.showWelcome();
	}

	/**
	 * Start rendering on the process terminal, focus resting on the composer; `clearHistory`
	 * clears the terminal's scrollback first (a fresh screen for the session).
	 */
	async start(options: AppFrameStartOptions): Promise<void> {
		// Before the host starts: keys typed while it probes the terminal are delivered to the focused node.
		this.shell.setHome(this.composer.field);
		await this.shell.start({
			theme: currentTheme,
			// Tern draws omp's session (its composer, omp roles) for this role.
			role: "omp.session",
			...(options.title ? { title: options.title } : {}),
			version: this.welcome.version.peek(),
			driver: { resizeScrollback: options.resizeScrollback, ...this.#terminal?.driver, ...options.driver },
			...((options.native ?? this.#terminal?.native) === undefined
				? {}
				: { native: options.native ?? this.#terminal?.native }),
			frameInterval: this.frameInterval,
			spinnerInterval: this.spinnerInterval,
			hyperlinks: this.hyperlinks,
			textSizing: this.textSizing,
			...(this.#terminal?.clock ? { clock: this.#terminal.clock } : {}),
		});
		if (options.clearHistory) this.shell.host?.replayHistory();
		// Tern draws omp's icons with its own Nerd Font: a native surface always uses those symbols.
		if (this.shell.native()) await setSymbolPreset("nerd");
	}

	/** The composer shape (`composer.shape`, or an extension's). */
	setShape(id: string): void {
		this.#shape.set(id);
		this.composer.setShape(id);
	}

	/** Draw the bar. A startup prediction has no session routes, so it advertises no click actions. */
	setStatusLine(
		statusLine: StatusLineView | undefined,
		live: {
			readonly actions: ComposerBarRoutes;
			readonly rate?: Accessor<number | undefined>;
			readonly viewing?: Accessor<readonly string[] | undefined>;
		} | null,
	): void {
		this.#barRoutes = statusLine && live ? new Map(Object.entries(live.actions)) : undefined;
		this.#statusLine.set(statusLine);
		if (!statusLine) {
			this.composer.setStatus(undefined);
			this.composer.setSlots({});
			return;
		}
		const nerd = () => currentTheme().symbols.preset === "nerd";
		const placement = computed(() => shapePlacement(composerShape(this.#shape()), this.composer.completing()));
		const line = createStatusLine({ settings: statusLine.settings, facts: statusLine.facts, placement, nerd });
		this.composer.setStatus(line.chrome.composerStatus);
		this.#statusPreview = line.preview;
		this.#statusPanel.set(line.panel);
		const click = (action: ComposerBarAction) => (live ? { click: action } : undefined);
		const facts = composerFacts({ settings: statusLine.settings, facts: statusLine.facts, click });
		const effortGlyph = () => !nativeRendering() || nativeSupports("effort");
		const compactEffort = () => statusLine.settings().compactThinkingLevel && effortGlyph();
		this.composer.setSlots({
			context: [() => (nativeRendering() ? viewingHeader(live?.viewing?.()) : undefined), facts.context],
			chips: <ComposerChips composer={this.composer} />,
			// The model chip. With `statusLine.compactThinkingLevel` the effort ring stands in for its icon
			// (it keeps its own tooltip and click); otherwise the level gets a chip of its own.
			model: (
				<row
					key="model"
					role="omp.composer.model"
					align="center"
					gap="xs"
					tone={facts.modelTone}
					title={live ? () => keyedTitle("Switch model", "app.model.selectTemporary") : undefined}
					actions={click("status.model")}
				>
					{() => {
						const level = facts.effort();
						return level !== undefined && compactEffort() ? (
							<effort
								key="effort"
								level={level}
								role="omp.composer.model.effort"
								title={keyedTitle(`Thinking effort: ${level}`, "app.thinking.cycle")}
								actions={click("thinking.cycle")}
							/>
						) : (
							<icon key="icon" name="model" />
						);
					}}
					<text key="name" spans={facts.model} wrap="none" />
					{live && <icon key="chev" name="chev" />}
				</row>
			),
			effort: () => {
				const level = facts.effort();
				if (level === undefined || compactEffort()) return undefined;
				const steps = EFFORT_STEPS[level];
				return (
					<row
						key="effort"
						role="omp.composer.effort"
						align="center"
						gap="xs"
						title={keyedTitle("Thinking effort", "app.thinking.cycle")}
						actions={click("thinking.cycle")}
					>
						{effortGlyph() ? (
							<effort key="glyph" level={level} />
						) : nativeSupports("meter") ? (
							<meter key="meter" value={steps === undefined ? null : steps / 4} style="blocks" steps={4} />
						) : null}
						<text key="level" text={level} wrap="none" />
					</row>
				);
			},
			rate: () => {
				const value = live?.rate?.();
				return value === undefined ? undefined : (
					<rate key="rate" role="omp.composer.rate" value={value} unit="tok/s" title="Generation rate" />
				);
			},
			extras: facts.extras,
			usage: facts.usage,
			dictation: () => {
				const state = this.dictation();
				if (state === undefined) return undefined;
				const busy = state === "starting" || state === "transcribing";
				return (
					<row
						key="dictation"
						role="omp.composer.dictation"
						align="center"
						gap="xs"
						tone={state === "recording" ? "error" : busy ? "pending" : undefined}
						title={DICTATION_TITLES[state]}
						// A start stays cancellable: the model can take a while to load on first use.
						actions={canToggleDictation(state) ? click("dictation.toggle") : undefined}
					>
						{busy ? (
							<spinner key="pending" label={state === "starting" ? "Starting…" : "Transcribing…"} />
						) : (
							[
								<icon key="icon" name={state === "recording" ? "stop" : "mic"} />,
								state === "recording" && <text key="label" text="Recording · Stop" wrap="none" />,
							]
						)}
					</row>
				);
			},
		});
	}

	readonly #statusPanel = signal<JSXNode>(undefined);
	/**
	 * The composer's dictation control while speech-to-text is on; undefined when it is off (no
	 * control). The interactive mode follows its speech-to-text state here.
	 */
	readonly dictation: Signal<DictationState | undefined> = signal(undefined);
	/** The prepaint's emergency key handler, held from adoption until the mode's own keys exist. */
	#startupKeys: (() => void) | undefined;

	/** Keep the prepaint's emergency keys (Ctrl+C / Ctrl+D exit) until {@link releaseStartupKeys}. */
	holdStartupKeys(release: () => void): void {
		this.#startupKeys = release;
	}

	/** Drop the prepaint's emergency keys (the interactive mode's key handlers took over). */
	releaseStartupKeys(): void {
		this.#startupKeys?.();
		this.#startupKeys = undefined;
	}
	#statusPreview: ((attachment: StatusAttachment | undefined) => UiNode) | undefined;

	/**
	 * The status line as the composer's shape draws it on a `columns`-wide terminal (its top chrome's
	 * status at the cells inside the side chrome, or the standalone bar): the settings screen's preview row.
	 */
	statusPreviewRow(columns: number): string | undefined {
		const preview = this.#statusPreview;
		if (!preview) return undefined;
		const shape = composerShape(this.#shape.peek());
		const width = shape.statusAttachment ? Math.max(0, columns - 2 * shape.sideWidth(shape.paddingX)) : columns;
		return renderBlock(preview(shape.statusAttachment), width, { env: staticEnvironment(currentTheme()) }).rows[0];
	}

	/** The welcome card at the top of the transcript (no-op when shown or quiet). */
	showWelcome(): void {
		if (this.welcomeBlock || this.#quiet()) return;
		// The card sits between blank rows, apart from the screen's top and from what follows.
		this.welcomeBlock = this.shell.transcript.append(
			() => {
				// The intro repaints the card on the terminal clock: it settles once the intro is over.
				holdSettle(this.welcome.live);
				return (
					<col role="omp.welcome.block">
						<spacer size="sm" />
						<Welcome
							version={this.welcome.version}
							update={this.welcome.update}
							tip={() => {
								return welcomeTip({
									nagRoll: this.#rolls.nag,
									tipRoll: this.#rolls.tip,
									preset: currentTheme().symbols.preset,
									tern: this.shell.native(),
								});
							}}
							keys={() => ({
								...activeKeyStyle(),
								action: (action: string) => actionKey(action as Keybinding) || undefined,
							})}
							introStart={this.welcome.introStart}
							metadata={() => ({
								model: this.welcome.model(),
								daemon: this.welcome.daemon(),
								lsp: this.welcome.lsp(),
								recent: this.welcome.recent(),
							})}
						/>
						<spacer size="sm" />
					</col>
				);
			},
			{ spacedBelow: true, head: true, inline: true },
		);
		// Final once its intro is over: it may retire into scrollback once the transcript outgrows the screen.
		this.shell.transcript.settle(this.welcomeBlock);
	}

	/** Play the welcome intro: the logo's gradient sweep in a terminal; Tern animates its own mark. */
	playWelcomeIntro(): void {
		if (this.shell.native()) this.welcome.skipIntro();
		else this.welcome.playIntro();
	}

	/** `startup.quiet` resolved: the welcome card goes, or comes back when it was never shown. */
	setQuiet(quiet: boolean): void {
		this.#quiet.set(quiet);
		if (quiet) this.hideWelcome();
		else this.showWelcome();
	}

	/** Remove the welcome card (a `/clear`, a session switch with a quiet startup). */
	hideWelcome(): void {
		if (!this.welcomeBlock) return;
		this.shell.transcript.remove(this.welcomeBlock);
		this.welcomeBlock = undefined;
	}

	#mountDock(): void {
		const { dock } = this.shell;
		const hud = this.hud;
		dock.slot("pendingShell").set(() => <PendingShellRuns runs={this.pendingShellRuns} />);
		dock.slot("pendingMessages").set(() => <QueuedMessages model={hud.queue} />);
		dock.slot("todo").set(() => <TodoHud model={hud.todo} />);
		dock.slot("subagents").set(() => <SubagentHud model={hud.subagents} />);
		dock.slot("modelCycle").set(() => <ModelCycleTrack model={hud.modelCycle} />);
		dock.slot("deferredCommand").set(() => <DeferredCommand count={hud.deferredCommands} />);
		dock.slot("progress").set(() => <ProgressHud model={hud.progress} />);
		dock.slot("daemonStatus").set(() => () => {
			const daemon = this.welcome.daemon();
			if (!daemon || daemon.state === "direct" || daemon.state === "connected") return undefined;
			return (
				<text text={() => formatDaemonWelcomeStatus(daemon, this.shell.size().columns)[0]} wrap="none" truncate="end" />
			);
		});
		dock.slot("status").set(() => <StatusHud model={hud.status} />);
		dock.slot("attachments").set(() => <ComposerChips composer={this.composer} />);
		dock
			.slot("editorGap")
			.set(() => (
				<EditorGap
					widgets={hud.widgets}
					statusOccupied={hud.status.occupied}
					band={() => composerShape(this.#shape()).id === "band"}
				/>
			));
		dock.slot("widgetsAbove").set(() => <HookWidgets model={hud.widgets} placement="aboveEditor" />);
		dock.slot("widgetsBelow").set(() => <HookWidgets model={hud.widgets} placement="belowEditor" />);
		dock.slot("composer").set(() => (
			<col key="composer">
				{/* A waiting tool approval shares the composer's column, over the editor that takes its typing. */}
				{dock.slot("approval").view}
				{() => this.editorArea() ?? this.composer.node}
			</col>
		));
		dock.slot("statusBar").set(() => this.#statusPanel);
		dock.slot("pills").set(() => <HudPills model={hud.pills} />);
		dock.slot("tray").set(() => <Tray model={hud.tray} />);
	}
}

/** Above the native draft: where messages go and how to return to an ancestor or Main. */
function viewingHeader(lineage: readonly string[] | undefined): JSXNode {
	const id = lineage?.at(-1);
	if (lineage === undefined || id === undefined) return undefined;
	const name = sanitizeDisplayLine(id);
	const key = actionKeyId("app.interrupt", "escape");
	return (
		<row
			key="focus"
			role="omp.composer.focus"
			gap="xs"
			align="center"
			title={`Viewing subagent ${name}: what you send goes to it`}
		>
			<icon key="icon" name="eye" />
			<text key="label" text="Viewing" wrap="none" />
			{lineage.slice(0, -1).map(ancestor => {
				const label = sanitizeDisplayLine(ancestor);
				return (
					<text
						key={`crumb:${ancestor}`}
						role="omp.composer.crumb"
						text={label}
						wrap="none"
						title={`View ${label}`}
						actions={{ click: `${COMPOSER_FOCUS_ACTION}${ancestor}` }}
					/>
				);
			})}
			<text key="agent" role="omp.composer.agent" text={name} wrap="none" />
			<row
				key="exit"
				role="omp.composer.exit"
				gap="xs"
				align="center"
				title={`Back to the main session  ${formatTooltipKey(key)}`}
				actions={{ click: `${COMPOSER_FOCUS_ACTION}${MAIN_AGENT_ID}` }}
			>
				<kbd key="key" keys={[key]} />
				<text key="label" text="main" wrap="none" />
			</row>
		</row>
	);
}

/** `label`, then the key bound to `action` after two spaces (the hover title of a control). */
function keyedTitle(label: string, action: Keybinding): string {
	const [key] = getKeybindings().keysFor(action);
	return key === undefined ? label : `${label}  ${formatTooltipKey(key)}`;
}

/** Where speech-to-text dictation into the composer stands. */
export type DictationState = "idle" | "starting" | "recording" | "transcribing";

/** Whether the current microphone state accepts a native click, including a delayed one. */
function canToggleDictation(state: DictationState | undefined): boolean {
	return state !== undefined && state !== "transcribing";
}

/** The dictation control's tooltip per state. */
const DICTATION_TITLES: Record<DictationState, string> = {
	idle: "Start dictation",
	starting: "Cancel dictation",
	recording: "Stop recording and transcribe",
	transcribing: "Transcribing dictation",
};
