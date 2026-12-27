/**
 * Managed timers for extensions.
 *
 * Extensions scheduling their own background work through raw `setInterval` /
 * `setTimeout` used to be able to take down the whole session: a throw inside
 * the callback runs on a fresh stack outside the handler-dispatch try/catch,
 * surfaces as a process-level `uncaughtException`, and the global postmortem
 * handler treats that as fatal (issue #5664).
 *
 * {@link ManagedTimers} backs the sanctioned `ctx.setInterval` /
 * `ctx.setTimeout` helpers. Each callback runs inside the same isolation the
 * runner already applies to handler dispatch — a synchronous throw or a
 * rejected promise is reported through `onError` and swallowed — and every
 * outstanding handle is `unref`'d (never keeps the process alive) and cleared
 * on session teardown via {@link clearAll}. A timer scheduled through
 * {@link forOwner} is also cleared when that owner alone goes away.
 */
import { logger } from "@oh-my-pi/pi-utils";

/** Callback invoked when a managed timer's callback throws or rejects. */
export type ManagedTimerErrorHandler = (event: string, error: string, stack?: string) => void;

/** The scheduling half of {@link ManagedTimers}, as handed to extension contexts. */
export type TimerScheduler = Pick<ManagedTimers, "setInterval" | "setTimeout">;

export class ManagedTimers {
	/** Outstanding timers and the extension each belongs to, when known. */
	readonly #timers = new Map<Timer, object | undefined>();
	readonly #retired = new WeakSet<object>();

	constructor(private readonly onError: ManagedTimerErrorHandler) {}

	/** Schedule a repeating callback whose throws are contained. */
	setInterval(callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]): Timer {
		return this.#startInterval(undefined, callback, ms, args);
	}

	/** Schedule a one-shot callback whose throws are contained. Deregisters after it fires. */
	setTimeout(callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]): Timer {
		return this.#startTimeout(undefined, callback, ms, args);
	}

	/** Schedulers whose timers {@link retireOwner} clears together. */
	forOwner(owner: object): TimerScheduler {
		return {
			setInterval: (callback, ms, ...args) => this.#startInterval(owner, callback, ms, args),
			setTimeout: (callback, ms, ...args) => this.#startTimeout(owner, callback, ms, args),
		};
	}

	/** Clear every timer scheduled through {@link forOwner} for `owner`; what it schedules later never fires. */
	retireOwner(owner: object): void {
		this.#retired.add(owner);
		for (const [timer, timerOwner] of this.#timers) if (timerOwner === owner) this.clear(timer);
	}

	#startInterval(
		owner: object | undefined,
		callback: (...args: unknown[]) => void,
		ms: number | undefined,
		args: unknown[],
	): Timer {
		const timer = setInterval(() => this.#run("interval", callback, args), ms, ...args);
		return this.#hold(timer, owner);
	}

	#startTimeout(
		owner: object | undefined,
		callback: (...args: unknown[]) => void,
		ms: number | undefined,
		args: unknown[],
	): Timer {
		const timer = setTimeout(
			() => {
				this.#timers.delete(timer);
				this.#run("timeout", callback, args);
			},
			ms,
			...args,
		);
		return this.#hold(timer, owner);
	}

	/** Clear one managed timer. Accepts an interval or timeout handle. */
	clear(timer: Timer): void {
		if (!this.#timers.delete(timer)) return;
		clearInterval(timer);
		clearTimeout(timer);
	}

	/** Clear every outstanding managed timer. Called on session teardown. */
	clearAll(): void {
		for (const timer of this.#timers.keys()) {
			clearInterval(timer);
			clearTimeout(timer);
		}
		this.#timers.clear();
	}

	#hold(timer: Timer, owner: object | undefined): Timer {
		timer.unref?.();
		this.#timers.set(timer, owner);
		if (owner && this.#retired.has(owner)) this.clear(timer);
		return timer;
	}

	#run(kind: "interval" | "timeout", callback: (...args: unknown[]) => void, args: unknown[]): void {
		try {
			const result = callback(...args) as unknown;
			if (result instanceof Promise) {
				result.catch((err: unknown) => this.#report(kind, err));
			}
		} catch (err) {
			this.#report(kind, err);
		}
	}

	#report(kind: "interval" | "timeout", err: unknown): void {
		const message = err instanceof Error ? err.message : String(err);
		const stack = err instanceof Error ? err.stack : undefined;
		logger.warn("Extension timer callback threw", { event: `${kind}_callback`, error: message });
		this.onError(`${kind}_callback`, message, stack);
	}
}
