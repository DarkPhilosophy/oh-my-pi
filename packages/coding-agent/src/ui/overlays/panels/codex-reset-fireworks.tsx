/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The Codex quota celebration: a weekly usage reset arrived early, or saved
 * resets were banked. Natively a centered card (sparkles, a shimmering title,
 * what happened, Close); the terminal draws a short-lived fireworks toast.
 */
import { type JSXNode, onCleanup } from "@oh-my-pi/pi-tui";
import type { CodexResetFireworksEvent } from "../../../modes/view-model/overlays/codex-reset-fireworks";
import "../../styles/panels/codex-reset-fireworks";
import type { OverlayHandle } from "../../shell/overlays";
import type { Shell } from "../../shell/shell";
import { ActionButton } from "./common";
import { rowsRole, type SheetAttributes } from "../sheet";

/** Tern bursts confetti for this role. Neither surface takes over the editor. */
const FIREWORKS_SHEET: SheetAttributes = { role: "omp.overlay.fireworks", anchor: "center", size: "md", modal: false };
const DISPLAY_MS = 4_000;

export interface CodexResetFireworksProps {
	readonly event: CodexResetFireworksEvent;
	/** When the show started (the terminal animation's clock origin, ms). */
	readonly startedAt: number;
	readonly rows: () => number;
	onClose(): void;
}

/** Title and line of an event. */
export function fireworksText(event: CodexResetFireworksEvent): { title: string; line: string } {
	if (event.kind === "unscheduled-weekly-reset") return { title: "OpenAI reset", line: "Weekly usage cleared early" };
	const banked = event.added === 1 ? "New reset banked" : `${event.added} resets banked`;
	return { title: "Saved reset", line: `${banked} · ${event.available} available` };
}

export function CodexResetFireworks(props: CodexResetFireworksProps): JSXNode {
	const { title, line } = fireworksText(props.event);
	return (
		<col
			role={rowsRole("omp.fireworks")}
			align="center"
			gap="sm"
			term={() => ({ title, line, startedAt: props.startedAt, rows: props.rows() })}
			onAction={act => {
				if (act === "close") props.onClose();
			}}
		>
			<text
				spans={[
					{ s: "accent", t: "✦ ", fx: "pulse" },
					{ s: "mdLink", t: "✧ ", fx: "pulse" },
					{ s: "warning", t: "✦", fx: "pulse" },
				]}
			/>
			<shimmer text={title} palette={{ low: "thinkingXhigh", mid: "warning", high: "text" }} />
			<text spans={[{ s: "mdLink", t: line }]} />
			<row key="actions" role="omp.actions" align="center" gap="sm">
				<spacer grow={1} />
				<ActionButton id="close" label="Close" title="Close  esc" keys={["escape"]} />
			</row>
		</col>
	);
}

/** Mount a passive celebration; its timer belongs to the mounted overlay. */
export function showCodexResetFireworks(
	shell: Pick<Shell, "interceptInput" | "overlays" | "size">,
	event: CodexResetFireworksEvent,
	onClose?: () => void,
): OverlayHandle {
	let handle: OverlayHandle;
	const dismiss = () => handle.close();
	handle = shell.overlays.show(
		() => {
			const timer = setTimeout(dismiss, DISPLAY_MS);
			const stopIntercepting = shell.interceptInput(event => {
				if (event.type !== "key" || event.key.id !== "escape" || shell.overlays.top() !== handle) return false;
				dismiss();
				return true;
			});
			onCleanup(() => {
				clearTimeout(timer);
				stopIntercepting();
			});
			return (
				<overlay {...FIREWORKS_SHEET} term={() => ({ width: Math.min(76, shell.size().columns - 2) })}>
					<CodexResetFireworks
						event={event}
						startedAt={Date.now()}
						rows={() => shell.size().rows}
						onClose={dismiss}
					/>
				</overlay>
			);
		},
		{ focus: false, onClose },
	);
	return handle;
}
