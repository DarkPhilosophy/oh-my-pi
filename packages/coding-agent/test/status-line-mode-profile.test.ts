import { afterEach, describe, expect, it, vi } from "bun:test";
import type { StatusLineSettings } from "@oh-my-pi/pi-coding-agent/modes/view-model/status-line/types";
import type { StatusFacts } from "@oh-my-pi/pi-coding-agent/ui/status/facts";
import { effectiveStatusSettings, segmentView } from "@oh-my-pi/pi-coding-agent/ui/status/segments";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { segmentText, statusFacts, statusText } from "./helpers/session-status-line";

describe("loop mode in the status bar", () => {
	const render = (loop: NonNullable<StatusFacts["loop"]>, now = 0) => segmentText("mode", statusFacts({ loop, now }));

	it("explains that the next prompt repeats and shows the iteration budget", () => {
		expect(render({ state: "waiting", limit: { kind: "iterations", initial: 10, remaining: 10 } })).toBe(
			"Loop: next prompt repeats 10/10",
		);
	});

	it("counts down the running loop and marks the paused state as a warning", () => {
		const limit = { kind: "duration", durationMs: 90_000, deadlineMs: 90_000 } as const;
		expect(render({ state: "running", limit })).toBe("Loop running 1m30s left");
		expect(render({ state: "running", limit }, 60_000)).toBe("Loop running 30s left");
		const paused = segmentView("mode", statusFacts({ loop: { state: "paused" } }), effectiveStatusSettings({}));
		expect(paused?.spans).toEqual([{ t: "Loop paused", s: "warning" }]);
		expect(paused?.look.pieces[0]).toMatchObject({ icon: ["pause", "loop"], s: "warning" });
	});

	it("shows the stop condition with the budget and bounds long commands", () => {
		expect(
			render({
				state: "running",
				limit: { kind: "iterations", initial: 3, remaining: 3 },
				condition: { command: "bun test", until: true },
			}),
		).toBe("Loop running 3/3 until: bun test");
		const long = render({ state: "running", condition: { command: `bun test ${"x".repeat(200)}`, until: false } });
		expect(long).toStartWith("Loop running while: bun test x");
		expect(long?.length).toBeLessThan(60);
	});
});

describe("profile on the status bar brand", () => {
	const base: StatusLineSettings = { preset: "custom", leftSegments: ["pi"], rightSegments: [] };
	const facts = (patch: Partial<StatusFacts> = {}) => statusFacts({ profile: "work", ...patch });
	const native = (settings: StatusLineSettings, data: StatusFacts) =>
		segmentView("pi", data, effectiveStatusSettings(settings))?.spans.map(span => span.t);
	const paint = (settings: StatusLineSettings, data: StatusFacts) => statusText(settings, data).trim();

	afterEach(() => vi.useRealTimers());

	it("tags only a named profile on terminal and native surfaces", () => {
		const unnamed = facts({ profile: undefined });
		const brand = currentTheme().symbols.icon("omp");
		expect(paint(base, unnamed)).toBe(brand);
		expect(paint(base, facts())).toBe(`${brand}-work`);
		expect(native(base, unnamed)).toEqual([]);
		expect(native(base, facts())).toEqual(["work"]);
	});

	it("keeps the profile beside the spinner and swaps in a question mark while awaiting an answer", () => {
		vi.useFakeTimers({ now: 125_000 });
		const symbols = currentTheme().symbols;
		expect(paint(base, facts({ turnStartedAt: 33_000 }))).toBe(`${symbols.activityFrames[0]}-work 1m`);
		expect(paint(base, facts({ turnStartedAt: 0, awaitingAnswer: true }))).toBe(
			`${symbols.symbol("cmd.question") || "?"}-work 2m`,
		);
	});

	it("honors the profile visibility override with or without a running turn", () => {
		vi.useFakeTimers({ now: 92_000 });
		const off = { ...base, segmentOptions: { pi: { showProfile: false } } };
		const symbols = currentTheme().symbols;
		expect(paint(off, facts())).toBe(symbols.icon("omp"));
		expect(paint(off, facts({ turnStartedAt: 0 }))).toBe(`${symbols.activityFrames[0]} 1m`);
		expect(native(off, facts())).toEqual([]);
	});
});
