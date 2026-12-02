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

	it("detects an unscheduled weekly reset and prioritizes newly banked resets", () => {
		const previous = {
			observedAt: 1_000,
			sevenDay: { percent: 42, resetsAt: 10_000 },
			savedResets: 0,
		};
		expect(
			detectCodexResetFireworks(previous, {
				observedAt: 2_000,
				sevenDay: { percent: 2, resetsAt: 20_000 },
				savedResets: 0,
			}),
		).toEqual({ kind: "unscheduled-weekly-reset" });
		expect(
			detectCodexResetFireworks(previous, {
				observedAt: 2_000,
				sevenDay: { percent: 0, resetsAt: 20_000 },
				savedResets: 2,
			}),
		).toEqual({ kind: "saved-reset-banked", added: 2, available: 2 });
	});
	it("suppresses an early weekly drop when a saved reset was redeemed", () => {
		expect(
			detectCodexResetFireworks(
				{
					observedAt: 1_000,
					sevenDay: { percent: 42, resetsAt: 10_000 },
					savedResets: 1,
				},
				{
					observedAt: 2_000,
					sevenDay: { percent: 0, resetsAt: 10_000 },
					savedResets: 0,
				},
			),
		).toBeUndefined();
	});

	it("suppresses a weekly decrease when the quota deadline did not advance", () => {
		expect(
			detectCodexResetFireworks(
				{
					observedAt: 1_000,
					sevenDay: { percent: 42, resetsAt: 10_000 },
					savedResets: 0,
				},
				{
					observedAt: 2_000,
					sevenDay: { percent: 41, resetsAt: 10_000 },
					savedResets: 0,
				},
			),
		).toBeUndefined();
	});

	it("suppresses a weekly transition observed at its scheduled reset deadline", () => {
		expect(
			detectCodexResetFireworks(
				{
					observedAt: 1_000,
					sevenDay: { percent: 42, resetsAt: 2_000 },
				},
				{
					observedAt: 2_000,
					sevenDay: { percent: 0, resetsAt: 10_000 },
				},
			),
		).toBeUndefined();
	});

	it("requires the prior weekly reset deadline to establish that a reset was unscheduled", () => {
		expect(
			detectCodexResetFireworks(
				{
					observedAt: 1_000,
					sevenDay: { percent: 42 },
				},
				{
					observedAt: 2_000,
					sevenDay: { percent: 0 },
				},
			),
		).toBeUndefined();
	});

	it("requires the provider fetch timestamp to establish that a reset was early", () => {
		expect(
			detectCodexResetFireworks(
				{
					observedAt: 1_000,
					sevenDay: { percent: 42, resetsAt: 10_000 },
				},
				{
					sevenDay: { percent: 0, resetsAt: 10_000 },
				},
			),
		).toBeUndefined();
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
