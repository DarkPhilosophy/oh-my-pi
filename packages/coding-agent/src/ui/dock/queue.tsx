/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Messages queued while the agent works (`pendingMessages` slot): steering
 * messages (Enter) and those waiting for the turn to yield (Ctrl+Q).
 *
 * - Natively (role `omp.queue`): a stack of pills, one per message: a
 *   `corner-down-right` icon, wrapped message text, the total (`2 queued`)
 *   in the first pill when several wait, and an Edit control
 *   (`omp.queue.edit`) whose click sends `queue.edit` — answered like the
 *   dequeue key (the messages go back into the editor).
 * - In a text terminal (`src/ui/styles/dock/queue.ts`): boxed steering and
 *   follow-up previews with counted collapse and a shared footer hint.
 */
import { computed, type JSXNode, signal } from "@oh-my-pi/pi-tui";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import "../styles/dock";
import { kbdKeys } from "@oh-my-pi/pi-tui/theme/keys";
import { formatTooltipKey } from "../keys/hints";

/** Queued messages under one heading. */
export interface QueuedMessageGroup {
	/** `Steering`, `After yield`. */
	readonly label: string;
	readonly messages: readonly string[];
}

export interface QueuePreview {
	readonly rows: number;
	readonly expanded: boolean;
	readonly toggleKey: string;
}

/** What the band shows; the controller feeds it from the session queue. */
export class QueueModel {
	/** Groups in order; empty groups are skipped. */
	readonly groups = signal<readonly QueuedMessageGroup[]>([]);
	/** The `app.message.dequeue` key. */
	readonly dequeueKey = signal("alt+up");
	/** Terminal-only collapse control; native pills wrap independently. */
	readonly preview = signal<QueuePreview | undefined>(undefined);
	/** The Edit control (natively): the dequeue key's handler. */
	onEdit: (() => void) | undefined;
}

/** See the module docs. */
export function QueuedMessages(props: { readonly model: QueueModel }): JSXNode {
	const model = props.model;
	// Both backends display the same safe lines. Keep the queue's original payload for recall.
	const visibleGroups = computed(() =>
		model
			.groups()
			.flatMap(({ label, messages }) =>
				messages.length
					? [
							{
								label,
								messages: messages.map(message => sanitizeText(replaceTabs(message).replace(/\r\n?/g, "\n"))),
							},
						]
					: [],
			),
	);
	return () => {
		const groups = visibleGroups();
		if (groups.length === 0) return undefined;
		const key = model.dequeueKey();
		const count = groups.reduce((sum, group) => sum + group.messages.length, 0);
		const title = `Edit  ${formatTooltipKey(key)}`;
		const preview = model.preview();
		let first = true;
		const pills: JSXNode[] = [];
		for (const group of groups) {
			group.messages.forEach((message, index) => {
				const lead = first && count > 1;
				first = false;
				pills.push(
					<row key={`${group.label}/${index}`} role="omp.queue.item" align="center" gap="sm" title={group.label}>
						<icon key="icon" name="corner-down-right" />
						<text key="text" text={message} wrap="word" grow={1} />
						{lead && (
							<badge
								key="count"
								text={`${count} queued`}
								title={`${count} messages queued`}
								role="omp.queue.count"
							/>
						)}
						<row
							key="edit"
							role="omp.queue.edit"
							gap="xs"
							align="center"
							title={title}
							actions={{ click: "queue.edit" }}
						>
							<kbd keys={kbdKeys(key)} />
							<text text="Edit" />
						</row>
					</row>,
				);
			});
		}
		return (
			<col
				role="omp.queue"
				gap="xs"
				term={{ groups, key, preview }}
				onAction={act => {
					if (act === "queue.edit") model.onEdit?.();
				}}
			>
				{pills}
			</col>
		);
	};
}
