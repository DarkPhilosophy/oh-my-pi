import { signal } from "@oh-my-pi/pi-tui";
import type { PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { hyperlink } from "@oh-my-pi/pi-tui/text/osc";
import { copyUrlTarget } from "./copy-store";

const handlerReady = signal(false);
const target = (text: string): string | undefined => copyUrlTarget(text, true);

/** Reflect a verified local handler; rendering never registers one. */
export function setCopyChipHandlerReady(ready: boolean): void {
	handlerReady.set(ready);
}

/** Target factory for terminal surfaces that support OSC 8 and have a local handler. */
export function getCopyChipTarget(cx: Pick<PaintContext, "hyperlinks">): typeof target | undefined {
	return cx.hyperlinks && handlerReady() ? target : undefined;
}

/** Render a copy control for the original text, not its colored or cropped preview. */
export function renderCopyChip(
	source: string,
	cx: Pick<PaintContext, "hyperlinks" | "theme">,
	subject?: "input" | "output",
): string | undefined {
	const resolve = getCopyChipTarget(cx);
	if (!resolve) return undefined;
	const text = Bun.stripANSI(source);
	if (!text.trim()) return undefined;
	const href = resolve(text);
	const label = subject === undefined ? "copy" : `copy ${subject}`;
	return href ? hyperlink(cx.theme.fg("dim", `[${label}]`), href) : undefined;
}
