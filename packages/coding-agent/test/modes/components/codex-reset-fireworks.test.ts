import { afterAll, beforeAll, describe, expect, it, vi } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { detectCodexResetFireworks } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/codex-reset-fireworks";
import type { KeyEvent } from "@oh-my-pi/pi-tui";
import { jsx } from "@oh-my-pi/pi-tui/jsx-runtime";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { createModeTerminal } from "../../helpers/mode-terminal";
import { showCodexResetFireworks } from "../../../src/ui/overlays/panels/codex-reset-fireworks";

const restoreTheme = currentTheme();
afterAll(() => {
	setCurrentTheme(restoreTheme);
	resetSettingsForTest();
});

describe("Codex reset fireworks", () => {
	beforeAll(async () => {
		await Settings.init({ inMemory: true });
	});

	const week = (percent: number, resetsAt?: number) => ({ percent, ...(resetsAt === undefined ? {} : { resetsAt }) });
	it.each([
		["an unscheduled weekly reset", [42, 10_000, 0], [2, 20_000, 0], { kind: "unscheduled-weekly-reset" }],
		// Newly banked resets take priority.
		["a newly banked reset", [42, 10_000, 0], [0, 20_000, 2], { kind: "saved-reset-banked", added: 2, available: 2 }],
		["no early drop when a saved reset was redeemed", [42, 10_000, 1], [0, 10_000, 0], undefined],
		["no decrease when the quota deadline did not advance", [42, 10_000, 0], [41, 10_000, 0], undefined],
		["no transition observed at its scheduled reset deadline", [42, 2_000], [0, 10_000], undefined],
		// Without the prior deadline, nothing establishes that a reset was unscheduled.
		["no reset without the prior weekly deadline", [42], [0], undefined],
		// Without the provider fetch timestamp, nothing establishes that a reset was early.
		["no reset without the fetch timestamp", [42, 10_000], [0, 10_000, undefined, "unobserved"], undefined],
	] as const)("detects %s", (_, [p0, r0, s0], [p1, r1, s1, unobserved], expected) => {
		const snapshot = (observedAt: number, percent: number, resetsAt?: number, savedResets?: number) => ({
			...(observedAt ? { observedAt } : {}),
			sevenDay: week(percent, resetsAt),
			...(savedResets === undefined ? {} : { savedResets }),
		});
		expect(
			detectCodexResetFireworks(snapshot(1_000, p0, r0, s0), snapshot(unobserved ? 0 : 2_000, p1, r1, s1)),
		).toEqual(expected);
	});

	it.each([2, 60])(
		"keeps a centered, timed toast out of a %i-row transcript and leaves typing active",
		async lineCount => {
			setCurrentTheme(loadThemeSync("dark"));
			const term = createModeTerminal({ columns: 100, rows: 24 });
			const { shell, composer } = term.frame;
			await term.start();
			try {
				const chat = Array.from({ length: lineCount }, (_, i) => `CHAT_CONTEXT_${i}`);
				const visibleChat = (): string[] => term.text().match(/CHAT_CONTEXT_\d+/g) ?? [];
				const block = shell.transcript.append(() => jsx("text", { text: chat.join("\n") }));
				shell.transcript.settle(block);
				await term.settle();
				expect(visibleChat()).toEqual(chat);
				vi.useFakeTimers();
				shell.focus(composer.field);
				const dismiss = vi.fn();
				const weekly = showCodexResetFireworks(shell, { kind: "unscheduled-weekly-reset" }, dismiss);
				shell.host?.renderNow();
				const rows = term.screen();
				const frameTop = rows.findIndex(row => row.slice(12).startsWith("╭─"));
				expect(frameTop).toBeGreaterThan(0);
				expect(rows.slice(frameTop, frameTop + 12).join("\n")).toContain("Weekly usage cleared early");
				expect(rows[frameTop + 11]).toContain("╰─");
				expect(shell.overlays.open()).toBe(false);
				expect(shell.focused()).toBe(composer.field);

				expect(rows[0]).toContain("CHAT_CONTEXT");
				term.type("draft");
				expect(composer.text()).toBe("draft");
				expect(weekly.closed).toBe(false);

				vi.advanceTimersByTime(3_999);
				expect(weekly.closed).toBe(false);
				vi.advanceTimersByTime(1);
				shell.host?.renderNow();
				expect(dismiss).toHaveBeenCalledTimes(1);
				expect(term.text()).not.toContain("Weekly usage cleared early");
				expect(visibleChat()).toEqual(chat);
				expect(composer.text()).toBe("draft");

				const saved = showCodexResetFireworks(
					shell,
					{ kind: "saved-reset-banked", added: 1, available: 3 },
					dismiss,
				);
				shell.host?.renderNow();
				expect(term.text()).toContain("New reset banked · 3 available");
				term.press("escape");
				vi.advanceTimersByTime(100);
				expect(saved.closed).toBe(true);
				vi.advanceTimersByTime(4_000);
				expect(dismiss).toHaveBeenCalledTimes(2);
			} finally {
				shell.overlays.closeAll();
				vi.useRealTimers();
				await shell.stop();
				term.dispose();
			}
		},
	);

	it("does not leave an existing fullscreen view when the toast opens or closes", async () => {
		const term = createModeTerminal({ columns: 100, rows: 24 });
		const { shell } = term.frame;
		await term.start();
		try {
			const input: string[] = [];
			const fullscreen = shell.overlays.show(() =>
				jsx("overlay", {
					size: "full",
					children: jsx("text", { text: "FULLSCREEN_VIEW" }),
					onKey: (key: KeyEvent) => {
						input.push(key.id);
						return true;
					},
				}),
			);
			await term.waitFor(rows => rows.some(row => row.includes("FULLSCREEN_VIEW")));
			const outputAt = term.memory.output.length;
			const toast = showCodexResetFireworks(shell, { kind: "unscheduled-weekly-reset" });
			await term.waitFor(rows => rows.some(row => row.includes("Weekly usage")));
			term.press("x");
			expect(input).toEqual(["x"]);
			term.press("escape");
			await term.waitFor(rows => rows.every(row => !row.includes("Weekly usage")));
			expect(toast.closed).toBe(true);
			expect(shell.focused()).toBe(fullscreen.node);
			expect(term.text()).toContain("FULLSCREEN_VIEW");
			expect(term.memory.output.slice(outputAt).join("")).not.toContain("\x1b[?1049l");
		} finally {
			shell.overlays.closeAll();
			await shell.stop();
			term.dispose();
		}
	});
});
