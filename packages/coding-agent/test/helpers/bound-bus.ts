import type { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";

/**
 * Indexes of the session buses an extension's `pi.events` talks to, in both directions: they hear what
 * it emits, and it hears what they emit.
 */
export function boundBuses(events: EventBus | undefined, buses: readonly EventBus[]): number[] {
	return buses.flatMap((bus, index) => {
		let [toBus, toExtension] = [false, false];
		const unsubscribe = [
			bus.on("probe:to-bus", () => {
				toBus = true;
			}),
			events?.on("probe:to-extension", () => {
				toExtension = true;
			}),
		];
		events?.emit("probe:to-bus", undefined);
		bus.emit("probe:to-extension", undefined);
		for (const stop of unsubscribe) stop?.();
		return toBus && toExtension ? [index] : [];
	});
}
