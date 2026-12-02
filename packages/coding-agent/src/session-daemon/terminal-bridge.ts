import { EventEmitter } from "node:events";
import { StringDecoder } from "node:string_decoder";
import type { TerminalDriverOptions } from "@oh-my-pi/pi-tui/driver/index";
import type { TtyInput, TtyOutput } from "@oh-my-pi/pi-tui/driver/process/index";
import type { StreamSink } from "@oh-my-pi/pi-tui/driver/output/index";

/**
 * Env that identifies the CLIENT terminal (multiplexer pane, terminal program,
 * remote link). Hosted sessions run extensions in the daemon process, whose
 * own env belongs to whichever client spawned it first — integrations like
 * herdr need the env of the terminal actually attached to THIS session.
 * Deliberately minimal: exact keys plus a few well-known multiplexer families;
 * never forward the full client env (keys/secrets) to the daemon.
 */
const CLIENT_TERMINAL_ENV_KEYS: Record<string, true> = {
	TERM: true,
	COLORTERM: true,
	FORCE_COLOR: true,
	NO_COLOR: true,
	TERM_PROGRAM: true,
	TERM_PROGRAM_VERSION: true,
	TERM_FEATURES: true,
	WT_SESSION: true,
	COLORFGBG: true,
	STY: true,
	DISPLAY: true,
	WAYLAND_DISPLAY: true,
	SSH_TTY: true,
	SSH_CONNECTION: true,
	TMUX: true,
	TMUX_PANE: true,
	HERDR_ENV: true,
	HERDR_SOCKET_PATH: true,
	HERDR_PANE_ID: true,
	HERDR_OMP_IDLE_DEBOUNCE_MS: true,
	HERDR_OMP_RETRY_GRACE_MS: true,
};
const CLIENT_TERMINAL_ENV_PREFIXES = ["KITTY_", "WEZTERM_", "ZELLIJ", "VSCODE_"] as const;

/** Snapshot the terminal-identity subset of an environment for a hosted session. */
export function clientTerminalEnvSnapshot(
	env: Record<string, string | undefined> = process.env,
): Record<string, string> {
	const snapshot: Record<string, string> = {};
	for (const key in env) {
		const value = env[key];
		if (typeof value !== "string") continue;
		if (CLIENT_TERMINAL_ENV_KEYS[key] || CLIENT_TERMINAL_ENV_PREFIXES.some(prefix => key.startsWith(prefix))) {
			snapshot[key] = value;
		}
	}
	return snapshot;
}

export type HostedTerminalDescriptor = {
	columns: number;
	rows: number;
	/** This client forwards terminal control replies as bytes to the hosted driver. */
	rawInput?: boolean;
	kittyProtocolActive: boolean;
	kittyEnableSequence: string | null;
	keyboardEnhancementEnterSequence?: string | null;
	keyboardEnhancementExitSequence?: string | null;
	appearance?: "dark" | "light";
	/** Whether the attached terminal was focused when the descriptor was captured. */
	focused?: boolean;
	/** Terminal-identity env of the attached client (see {@link clientTerminalEnvSnapshot}). */
	clientEnv?: Record<string, string>;
};

export type HostedTerminalSize = Pick<HostedTerminalDescriptor, "columns" | "rows">;

class HostedInput extends EventEmitter implements TtyInput {
	readonly isTTY = true;
	resume(): void {}
	pause(): void {}
}

class HostedOutput extends EventEmitter implements TtyOutput {
	constructor(
		public columns: number,
		public rows: number,
	) {
		super();
	}
}

/** Daemon-side byte transport for the normal terminal driver. */
export class HostedTerminal {
	readonly rawInput: boolean;
	readonly driverOptions: TerminalDriverOptions;
	readonly #stdin = new HostedInput();
	readonly #stdout: HostedOutput;
	#appearance: "dark" | "light" | undefined;
	#focused: boolean;
	#output: ((data: string) => void) | undefined;
	#pendingOutput: string[] = [];
	#outputFlushQueued = false;
	#pendingOutputBytes = 0;
	#drainTimer: Timer | undefined;
	readonly #transportPendingBytes: () => number;

	constructor(descriptor: HostedTerminalDescriptor, transportPendingBytes: () => number = () => 0) {
		this.#transportPendingBytes = transportPendingBytes;
		this.rawInput = descriptor.rawInput === true;
		this.#stdout = new HostedOutput(descriptor.columns, descriptor.rows);
		this.#appearance = descriptor.appearance;
		this.#focused = descriptor.focused ?? true;
		const sink: StreamSink = {
			write: data => this.write(data),
			flush: async () => this.#flushOutput(),
			pending: () => this.pendingOutputBytes,
			onDrain: callback => this.#waitForDrain(callback),
		};
		this.driverOptions = {
			stdin: this.#stdin,
			stdout: this.#stdout,
			events: new EventEmitter(),
			env: descriptor.clientEnv ?? {},
			initialDark: descriptor.appearance === undefined ? undefined : descriptor.appearance === "dark",
			sink,
			nativeWindowsConsole: false,
			...(this.rawInput ? {} : { probeTimeoutMs: 200 }),
		};
	}

	get pendingOutputBytes(): number {
		return this.#pendingOutputBytes + this.#transportPendingBytes();
	}

	#waitForDrain(callback: () => void): void {
		this.#drainTimer = undefined;
		if (!this.#output || this.pendingOutputBytes === 0) {
			callback();
			return;
		}
		this.#drainTimer = setTimeout(() => this.#waitForDrain(callback), 25);
		this.#drainTimer.unref?.();
	}

	setFocus(focused: boolean): void {
		if (focused === this.#focused) return;
		this.#focused = focused;
		this.input(focused ? "\x1b[I" : "\x1b[O");
	}
	setOutput(output: ((data: string) => void) | undefined): void {
		if (output !== this.#output) this.#flushOutput();
		this.#output = output;
		if (!output) {
			clearTimeout(this.#drainTimer);
			this.#drainTimer = undefined;
		}
	}

	input(data: string): void {
		this.#stdin.emit("data", data);
	}

	resize(size: HostedTerminalSize): void {
		if (size.columns === this.#stdout.columns && size.rows === this.#stdout.rows) return;
		this.#stdout.columns = size.columns;
		this.#stdout.rows = size.rows;
		this.#stdout.emit("resize");
	}

	setAppearance(appearance: "dark" | "light"): void {
		if (appearance === this.#appearance) return;
		this.#appearance = appearance;
		const level = appearance === "light" ? "ffff" : "0000";
		this.input(`\x1b]11;rgb:${level}/${level}/${level}\x1b\\`);
	}

	write(data: string): void {
		if (!this.#output) return;
		this.#pendingOutput.push(data);
		this.#pendingOutputBytes += Buffer.byteLength(data, "utf8");
		if (this.#outputFlushQueued) return;
		this.#outputFlushQueued = true;
		queueMicrotask(() => {
			this.#outputFlushQueued = false;
			this.#flushOutput();
		});
	}

	#flushOutput(): void {
		if (this.#pendingOutput.length === 0) return;
		const data = this.#pendingOutput.join("");
		this.#pendingOutput.length = 0;
		this.#pendingOutputBytes = 0;
		this.#output?.(data);
	}

	setTitle(title: string): void {
		this.write(`\x1b]0;${title}\x07`);
	}

	/** Inject the initial focus after the hosted input starts, including an old client's snapshot. */
	restoreFocus(): void {
		if (!this.#focused) this.input("\x1b[O");
	}
}

export type ClientTerminalBridgeHandlers = {
	onInput(data: string): void;
	onResize(size: HostedTerminalSize): void;
	onDisconnect(): void;
};

interface ClientOutput extends TtyOutput {
	write(data: string): unknown;
}

/** The client handles local raw mode while the hosted driver owns terminal protocol negotiation. */
export class ClientTerminalBridge {
	#started = false;
	#ownsRawMode = false;
	readonly #decoder = new StringDecoder("utf8");

	constructor(
		readonly handlers: ClientTerminalBridgeHandlers,
		readonly stdin: TtyInput = process.stdin,
		readonly stdout: ClientOutput = process.stdout,
	) {}

	get size(): HostedTerminalSize {
		return { columns: this.stdout.columns ?? 80, rows: this.stdout.rows ?? 24 };
	}

	readonly #onData = (chunk: Buffer | string): void => {
		const data = typeof chunk === "string" ? chunk : this.#decoder.write(chunk);
		if (data) this.handlers.onInput(data);
	};
	readonly #onResize = (): void => this.handlers.onResize(this.size);
	readonly #onDisconnect = (): void => this.handlers.onDisconnect();

	start(): void {
		if (this.#started) return;
		this.#ownsRawMode = this.stdin.isTTY === true && !this.stdin.isRaw && this.stdin.setRawMode !== undefined;
		if (this.#ownsRawMode) this.stdin.setRawMode?.(true);
		this.#started = true;
		this.stdin.on("data", this.#onData);
		this.stdin.on("end", this.#onDisconnect);
		this.stdin.on("close", this.#onDisconnect);
		this.stdin.on("error", this.#onDisconnect);
		this.stdout.on("resize", this.#onResize);
		this.stdin.resume();
	}

	output(data: string): void {
		this.stdout.write(data);
	}

	stop(): void {
		if (!this.#started) return;
		this.#started = false;
		this.stdin.off("data", this.#onData);
		this.stdin.off("end", this.#onDisconnect);
		this.stdin.off("close", this.#onDisconnect);
		this.stdin.off("error", this.#onDisconnect);
		this.stdout.off("resize", this.#onResize);
		this.#decoder.end();
		if (this.#ownsRawMode) this.stdin.setRawMode?.(false);
		this.#ownsRawMode = false;
		this.stdin.pause();
	}
}
