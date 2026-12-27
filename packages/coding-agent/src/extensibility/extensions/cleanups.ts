/**
 * What one extension holds in a running session outside its own registrations: event-bus
 * subscriptions, input listeners, status texts and widgets. Reloading an extension releases them,
 * so the version being replaced leaves nothing behind.
 */
import { logger } from "@oh-my-pi/pi-utils";
import type { EventBus } from "../../utils/event-bus";
import type {
	AutocompleteProviderFactory,
	ExtensionComposerHooks,
	ExtensionUIContext,
	ExtensionWidgetContent,
	ExtensionWidgetOptions,
} from "./types";

/** Host side of the UI context: what the runner needs beyond the API extensions see. */
export interface ExtensionHostUIContext extends ExtensionUIContext {
	/** Set an editor widget attributed to a resolved extension entry path. */
	setOwnedWidget?(owner: string, key: string, content: ExtensionWidgetContent, options?: ExtensionWidgetOptions): void;
	/** Take back a factory passed to `addAutocompleteProvider`. */
	removeAutocompleteProvider?(factory: AutocompleteProviderFactory): void;
}

export class ExtensionCleanups {
	/** Named slots the extension fills and empties itself (a status text, a widget). */
	readonly #slots = new Map<string, () => void>();
	readonly #subscriptions = new Set<() => unknown>();
	#released = false;

	/** Whether the extension was replaced: what a late callback of it still asks for is ignored. */
	get released(): boolean {
		return this.#released;
	}

	/** Record how to empty `slot`, or forget it once the extension emptied it. */
	setSlot(slot: string, clear: (() => void) | undefined): void {
		if (clear) this.#slots.set(slot, clear);
		else this.#slots.delete(slot);
	}

	/** Own `unsubscribe` until the extension calls the returned function itself. */
	track<T>(unsubscribe: () => T): () => T {
		const tracked = () => {
			this.#subscriptions.delete(tracked);
			return unsubscribe();
		};
		if (this.#released) unsubscribe();
		else this.#subscriptions.add(tracked);
		return tracked;
	}

	/** Undo everything still held, for good. One failing cleanup never stops the others. */
	release(): void {
		this.#released = true;
		const held = [...this.#subscriptions, ...this.#slots.values()];
		this.#subscriptions.clear();
		this.#slots.clear();
		for (const cleanup of held) {
			try {
				cleanup();
			} catch (error) {
				logger.warn("Extension cleanup failed", { error: error instanceof Error ? error.message : String(error) });
			}
		}
	}
}

/** `bus` as one extension sees it: the same channels, with its subscriptions owned by `cleanups`. */
export function ownedEventBus(bus: EventBus, cleanups: ExtensionCleanups): EventBus {
	const on: EventBus["on"] = (channel, handler) => cleanups.track(bus.on(channel, handler));
	return Object.create(bus, { on: { value: on, enumerable: true } });
}

/** Who installed the composer's one submit transform, so releasing an extension keeps another's. */
const submitTransformOwners = new WeakMap<ExtensionComposerHooks, ExtensionCleanups>();

function ownedComposer(composer: ExtensionComposerHooks, cleanups: ExtensionCleanups): ExtensionComposerHooks {
	return {
		addKeyHandler: handler => cleanups.track(composer.addKeyHandler(handler)),
		addDecorator: decorator => cleanups.track(composer.addDecorator(decorator)),
		setSubmitTransform: transform => {
			if (cleanups.released) return;
			submitTransformOwners.set(composer, cleanups);
			cleanups.setSlot(
				"submitTransform",
				transform &&
					(() => {
						if (submitTransformOwners.get(composer) === cleanups) composer.setSubmitTransform(undefined);
					}),
			);
			composer.setSubmitTransform(transform);
		},
		setShape: (id, paddingX) => {
			if (cleanups.released) return;
			cleanups.setSlot("shape", id === undefined ? undefined : () => composer.setShape(undefined));
			composer.setShape(id, paddingX);
		},
		vimState: () => composer.vimState(),
		onVimChange: listener => cleanups.track(composer.onVimChange(listener)),
	};
}

/**
 * `ui` as the extension at `owner` sees it: its widgets are attributed to it, and everything it
 * subscribes to or puts on screen is owned by `cleanups`.
 */
export function ownedUi(ui: ExtensionHostUIContext, owner: string, cleanups: ExtensionCleanups): ExtensionUIContext {
	const { composer } = ui;
	const setWidget: ExtensionUIContext["setWidget"] = (key, content, options) =>
		ui.setOwnedWidget ? ui.setOwnedWidget(owner, key, content, options) : ui.setWidget(key, content, options);
	const overrides: Partial<ExtensionUIContext> = {
		setWidget: (key, content, options) => {
			if (cleanups.released) return;
			cleanups.setSlot(`widget:${key}`, content === undefined ? undefined : () => setWidget(key, undefined));
			setWidget(key, content, options);
		},
		setStatus: (key, text) => {
			if (cleanups.released) return;
			cleanups.setSlot(`status:${key}`, text === undefined ? undefined : () => ui.setStatus(key, undefined));
			ui.setStatus(key, text);
		},
		onTerminalInput: handler => cleanups.track(ui.onTerminalInput(handler)),
		addAutocompleteProvider: factory => {
			ui.addAutocompleteProvider(factory);
			cleanups.track(() => ui.removeAutocompleteProvider?.(factory));
		},
	};
	if (ui.onTerminalFocusChange) {
		const subscribe = ui.onTerminalFocusChange.bind(ui);
		overrides.onTerminalFocusChange = handler => cleanups.track(subscribe(handler));
	}
	if (composer) Object.assign(overrides, { composer: ownedComposer(composer, cleanups) });
	const methods = new Map<PropertyKey, unknown>();
	return new Proxy(ui, {
		get(target, property) {
			if (Object.hasOwn(overrides, property)) return Reflect.get(overrides, property);
			const known = methods.get(property);
			if (known) return known;
			// Hosts may keep private state, so their methods run on the host object itself.
			const value: unknown = Reflect.get(target, property, target);
			if (typeof value !== "function") return value;
			const method: unknown = value.bind(target);
			methods.set(property, method);
			return method;
		},
	});
}
