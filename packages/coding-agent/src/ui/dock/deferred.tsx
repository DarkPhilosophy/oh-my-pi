/** @jsxImportSource @oh-my-pi/pi-tui */
import type { Accessor, JSXNode } from "@oh-my-pi/pi-tui";

/** One dim row for command output that still waits for the current response to end. */
export function DeferredCommand(props: { readonly count: Accessor<number> }): JSXNode {
	return () => {
		const count = props.count();
		if (count <= 0) return undefined;
		const noun = count === 1 ? "command output" : "command outputs";
		return (
			<text
				role="omp.hud.deferred"
				spans={[{ t: `${count} ${noun} queued — printed when this response ends`, s: "dim" }]}
				lines={1}
				wrap="none"
				truncate="end"
			/>
		);
	};
}
