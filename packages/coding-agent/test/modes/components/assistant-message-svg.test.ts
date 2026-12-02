import { describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgTerminalShowImages, cfgTuiRenderSvg } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { isSettled } from "@oh-my-pi/pi-tui";
import { memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { figureWorkSettled } from "../../../src/ui/transcript/figures/svg";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";

const FIGURE = "<svg viewBox='0 0 80 20'><rect width='80' height='20' fill='var(--accent)'/></svg>";
const FENCE = `\`\`\`svg\n${FIGURE}\n\`\`\``;
const KITTY_PLACEMENT = "\x1b_Ga=p";

async function terminal(options?: { graphics?: boolean; images?: boolean; svg?: boolean }) {
	const settings = Settings.isolated();
	cfgTerminalShowImages.override(settings, options?.images ?? true);
	cfgTuiRenderSvg.override(settings, options?.svg ?? true);
	const ctx = createInteractiveModeContext({ settings });
	const memory = memoryTerminal({
		columns: 100,
		rows: 30,
		env: options?.graphics === false ? {} : { PI_FORCE_IMAGE_PROTOCOL: "kitty" },
	});
	// Drive the real frame loop at explicit boundaries rather than elapsed wall time.
	await ctx.shell.start({ theme: currentTheme, native: false, driver: memory.options, frameInterval: 60_000 });
	memory.output.length = 0;
	return {
		ctx,
		render() {
			ctx.shell.host?.renderNow();
			return memory.output.splice(0).join("");
		},
	};
}

describe("assistant SVG fences through the terminal presenter", () => {
	it("holds a finished reply until the raster lands, then places it between prose", async () => {
		const { ctx, render } = await terminal();
		try {
			const view = ctx.presentAssistant(message(`Before\n\n${FENCE}\n\nAfter`));
			// The presenter requests settling in a microtask, before it needs to paint.
			await Promise.resolve();
			expect(isSettled(view.block.node)).toBe(false);
			await figureWorkSettled();
			expect(isSettled(view.block.node)).toBe(true);
			const output = render();
			const placement = output.indexOf(KITTY_PLACEMENT);
			expect(placement).toBeGreaterThan(output.indexOf("Before"));
			expect(output.indexOf("Before")).toBeGreaterThanOrEqual(0);
			expect(output.indexOf("After")).toBeGreaterThan(placement);
			expect(Bun.stripANSI(output)).not.toContain("<rect");
		} finally {
			await ctx.shell.stop();
		}
	});

	it("draws the drawable prefix of an open SVG fence while the reply is streaming", async () => {
		const { ctx, render } = await terminal();
		try {
			const view = ctx.presentAssistant();
			view.transient.set(true);
			view.message.set(message("Look:\n\n```svg\n<svg viewBox='0 0 80 20'><rect width='80' height"));
			render();
			await figureWorkSettled();
			const output = render();
			expect(output).toContain(KITTY_PLACEMENT);
			expect(Bun.stripANSI(output)).not.toContain("<rect");
			expect(isSettled(view.block.node)).toBe(false);
		} finally {
			await ctx.shell.stop();
		}
	});

	it("does not commit SVG code or replay the leading prose when a closed raster lands mid-stream", async () => {
		const { ctx, render } = await terminal();
		try {
			const view = ctx.presentAssistant();
			const introduction = Array.from({ length: 34 }, (_, index) => `preface-line-${index}`).join("\n");
			const text = `${introduction}\n\n${FENCE}\n\nWriting further`;
			view.transient.set(true);
			view.message.set(message(text));
			const pending = render();
			expect(pending).toContain("preface-line-0");
			await figureWorkSettled();
			const ready = render();
			expect(ready).toContain(KITTY_PLACEMENT);
			expect(ready).not.toContain("preface-line-0");
			expect(ready).not.toContain("\x1b[3J");
		} finally {
			await ctx.shell.stop();
		}
	});

	it("lifts a case-insensitive top-level fence but keeps quoted SVG as code", async () => {
		const { ctx, render } = await terminal();
		try {
			const quote = FIGURE.replace("var(--accent)", "red");
			ctx.presentAssistant(message(`~~~SVG\n${FIGURE}\n~~~\n\n> \`\`\`svg\n> ${quote}\n> \`\`\``));
			await Promise.resolve();
			await figureWorkSettled();
			const output = render();
			expect(output).toContain(KITTY_PLACEMENT);
			expect(Bun.stripANSI(output)).toContain(quote);
			expect(Bun.stripANSI(output)).not.toContain(FIGURE);
		} finally {
			await ctx.shell.stop();
		}
	});

	it("releases a finished reply with its code intact if the SVG cannot draw", async () => {
		const { ctx, render } = await terminal();
		try {
			const invalid = "<svg><rect width='x' </svg>";
			const view = ctx.presentAssistant(message(`Bad:\n\n\`\`\`svg\n${invalid}\n\`\`\``));
			await Promise.resolve();
			await figureWorkSettled();
			expect(isSettled(view.block.node)).toBe(true);
			const output = render();
			expect(Bun.stripANSI(output)).toContain(invalid);
			expect(output).not.toContain(KITTY_PLACEMENT);
		} finally {
			await ctx.shell.stop();
		}
	});

	it("flushes a finished SVG directly to scrollback at terminal shutdown", async () => {
		const { ctx, render } = await terminal();
		try {
			// A closing fence without a trailing newline still finishes the raster.
			const view = ctx.presentAssistant(message(FENCE));
			await Promise.resolve();
			await figureWorkSettled();
			expect(isSettled(view.block.node)).toBe(true);
		} finally {
			await ctx.shell.stop();
		}
		const output = render();
		expect(output).toContain(KITTY_PLACEMENT);
		expect(Bun.stripANSI(output)).not.toContain(FIGURE);
	});

	for (const [label, options] of [
		["without a graphics protocol", { graphics: false }],
		["with session images disabled", { images: false }],
		["with session SVG rendering disabled", { svg: false }],
	] as const) {
		it(`keeps the original source as code ${label}`, async () => {
			const { ctx, render } = await terminal(options);
			try {
				const view = ctx.presentAssistant(message(FENCE));
				await Promise.resolve();
				expect(isSettled(view.block.node)).toBe(true);
				const output = render();
				expect(Bun.stripANSI(output)).toContain(FIGURE);
				expect(output).not.toContain(KITTY_PLACEMENT);
			} finally {
				await ctx.shell.stop();
			}
		});
	}
});

function message(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}
