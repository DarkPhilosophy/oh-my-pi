/**
 * The overlay stack: pickers, dialogs, sheets and toasts in the layer region.
 *
 * Opening an overlay moves keyboard focus into it (unless it opts out);
 * closing it gives focus back to whatever held it before, if that node is
 * still mounted, else to the shell's default focus (the composer).
 */
import { type Accessor, batch, createRoot, type JSXNode, structuralEffect, type UiNode, untrack } from "@oh-my-pi/pi-tui";
import type { MouseTracking } from "@oh-my-pi/pi-tui/driver/io";
import { mountNode, type ViewEntry, ViewList } from "./views";

/** Options of {@link Overlays.show}. */
export interface OverlayOptions {
	/**
	 * Take keyboard focus: the overlay (default), a node inside it, or none (toasts).
	 * A selector follows replacements of its focused target without taking focus from another view.
	 */
	readonly focus?: boolean | ((root: UiNode) => UiNode);
	/** Defer terminal focus requests from views this fullscreen overlay hides until it closes. */
	readonly blockUnderlyingFocus?: boolean;
	/**
	 * Mouse reporting while this screen is on top; omitted overlays inherit the underlying setting.
	 * Read-only text screens that take no pointer input pass `off`: the terminal then selects
	 * their text itself (fullscreen mode's drag tracking would swallow the drag) and its
	 * alternate-scroll wheel arrives as arrow keys.
	 */
	readonly mouse?: MouseTracking;
	/** Runs once when the overlay closes, however it closes. */
	readonly onClose?: () => void;
}

/** An open overlay. */
export interface OverlayHandle {
	readonly node: UiNode;
	readonly closed: boolean;
	/** Close it (idempotent). */
	close(): void;
}

/** The focus operations the stack needs from the surface. */
export interface FocusHost {
	readonly focused: Accessor<UiNode | null>;
	focus(node: UiNode | null): void;
	/** Where focus goes when the node that held it is gone. */
	fallback(): UiNode | null;
}

interface OverlayEntry extends ViewEntry {
	readonly mouse: MouseTracking | undefined;
	readonly takesFocus: boolean;
	readonly blockUnderlyingFocus: boolean;
	previous: UiNode | null;
	readonly handle: OverlayHandle;
	lastFocus: UiNode;
	preferredFocus?: UiNode;
}

/** See the module docs. */
export class Overlays {
	readonly #list = new ViewList<OverlayEntry>();
	readonly #focus: FocusHost;

	/** The layer region's nodes, bottom to top (reactive). */
	readonly nodes: Accessor<readonly UiNode[]> = this.#list.nodes;

	/** Mouse reporting requested by the foremost screen with an override (reactive). */
	readonly mouse: Accessor<MouseTracking | undefined> = () =>
		this.#list.entries().findLast(entry => entry.mouse !== undefined)?.mouse;

	/** Whether a screen that owns the keyboard is open (reactive); toasts don't block shortcuts. */
	readonly open: Accessor<boolean> = () => this.#list.entries().some(entry => entry.takesFocus);

	constructor(focus: FocusHost) {
		this.#focus = focus;
	}

	/** Move focus, or remember the request under the first overlay covering the target. */
	focusTerminal(node: UiNode | null): void {
		const entries = this.#list.peek();
		const first = entries.findIndex(entry => entry.blockUnderlyingFocus);
		let cover: OverlayEntry | undefined;
		for (let i = entries.length - 1; first >= 0 && i >= first; i--) {
			const entry = entries[i]!;
			if (node && (node === entry.node || within(node, entry.node))) break;
			if (entry.blockUnderlyingFocus) cover = entry;
		}
		if (cover) cover.previous = node;
		else this.#focus.focus(node);
	}

	/** Mount an overlay on top; `factory` must build exactly one node. */
	show(factory: () => JSXNode, options?: OverlayOptions): OverlayHandle {
		const view = mountNode(factory, "An overlay");
		const previous = this.#focus.focused();
		const previousHome = this.#focus.fallback();
		let closed = false;
		let stopFocus: (() => void) | undefined;
		const handle: OverlayHandle = {
			node: view.node,
			get closed() {
				return closed;
			},
			close: () => {
				if (closed) return;
				closed = true;
				batch(() => {
					const held = ownsFocus(view.node, this.#focus.focused());
					stopFocus?.();
					// A layer that outlives this one inherits its return target, not its disposed focus node.
				for (const other of this.#list.peek()) {
					const target = other.previous;
					if (other !== entry && target && (target === view.node || within(target, view.node))) {
						other.previous = entry.previous;
					}
				}
				this.#list.remove(entry);
					if (held) {
						const owner = this.#keyboardEntry();
						const restore = entry.previous === previousHome ? this.#focus.fallback() : entry.previous;
						if (owner) this.#focus.focus(focusTarget(owner));
						else this.#focus.focus(restore && !restore.disposed ? restore : this.#focus.fallback());
					}
				});
				options?.onClose?.();
			},
		};
		const focus = options?.focus ?? true;
		const entry: OverlayEntry = {
			...view,
			handle,
			mouse: options?.mouse,
			takesFocus: focus !== false,
			blockUnderlyingFocus: options?.blockUnderlyingFocus ?? false,
			previous,
			lastFocus: view.node,
		};
		batch(() => {
			if (focus) this.#rememberFocus();
			this.#list.push(entry);
			if (focus === true) this.#focus.focus(view.node);
			else if (focus) {
				stopFocus = createRoot(dispose => {
					structuralEffect(() => {
						const next = focus(view.node);
						const first = entry.preferredFocus === undefined;
						entry.preferredFocus = next;
						const holder = untrack(this.#focus.focused);
						if (first || (this.#keyboardEntry() === entry && holder?.disposed && holder === entry.lastFocus)) {
							entry.lastFocus = next;
							this.#focus.focus(untrack(() => focusTarget(entry)));
						}
					});
					return dispose;
				});
			}
		});
		return handle;
	}

	/** The topmost open overlay. */
	top(): OverlayHandle | undefined {
		return this.#list.peek().at(-1)?.handle;
	}

	/** Owner of keyboard focus; passive layers over it do not change who may take the keys. */
	keyboardOwner(): UiNode | undefined {
		return this.#keyboardEntry()?.node;
	}

	/** Move the overlay to the top and restore its last focused child. False if it wasn't in this stack. */
	raise(handle: OverlayHandle): boolean {
		const entries = this.#list.peek();
		const entry = entries.find(candidate => candidate.handle === handle);
		if (!entry) return false;
		batch(() => {
			if (entry.takesFocus) this.#rememberFocus();
			if (entries.at(-1) !== entry) this.#list.move(entry);
			if (entry.takesFocus) this.#focus.focus(focusTarget(entry));
		});
		return true;
	}

	#keyboardEntry(): OverlayEntry | undefined {
		return this.#list.peek().findLast(entry => entry.takesFocus);
	}

	#rememberFocus(): void {
		const owner = this.#keyboardEntry();
		const focused = this.#focus.focused();
		if (owner && ownsFocus(owner.node, focused)) owner.lastFocus = focused;
	}

	/** Close every overlay, topmost first. */
	closeAll(): void {
		for (const entry of this.#list.peek().toReversed()) entry.handle.close();
	}
}

function ownsFocus(root: UiNode, target: UiNode | null): target is UiNode {
	return target !== null && !target.disposed && (target === root || within(target, root));
}

function focusTarget(entry: OverlayEntry): UiNode {
	if (ownsFocus(entry.node, entry.lastFocus)) return entry.lastFocus;
	const preferred = entry.preferredFocus ?? null;
	return ownsFocus(entry.node, preferred) ? preferred : entry.node;
}

/** Whether `node` is a descendant of `root` (a node inside an overlay's tree). */
export function within(node: UiNode, root: UiNode): boolean {
	const stack = [...root.children()];
	while (stack.length > 0) {
		const next = stack.pop()!;
		if (next === node) return true;
		stack.push(...next.children());
	}
	return false;
}
