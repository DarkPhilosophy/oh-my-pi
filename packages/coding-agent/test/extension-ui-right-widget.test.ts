import { describe, expect, it } from "bun:test";
import { renderBlock } from "@oh-my-pi/pi-tui/term/render";
import { PLAIN_THEME } from "@oh-my-pi/pi-tui/theme/plain";
import { compositeRightPanelsInRange, type PanelLayoutResult } from "../../tui/src/right-panel";
import type { ExtensionUiFactory, WidgetLayoutEvent } from "../src/extensibility/extensions";
import { ExtensionUiController } from "../src/modes/controllers/extension-ui-controller";
import type { InteractiveModeContext, RightInfoProvider } from "../src/modes/types";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";

function makeCtx() {
	const rightInfo: (string[][] | undefined)[] = [];
	const layouts: WidgetLayoutEvent[] = [];
	let provider: RightInfoProvider | undefined;
	let layout: ((result: PanelLayoutResult) => void) | undefined;
	const paint: Parameters<RightInfoProvider>[1] = (node, width) =>
		renderBlock(node, width, { theme: PLAIN_THEME }).rows;
	const snapshot = (width = 80): string[][] | undefined =>
		provider?.(width, paint).map(block => [...("lines" in block ? block.lines : block)]);
	const ctx = createInteractiveModeContext({
		session: {
			extensionRunner: {
				hasHandlers: name => name === "widget_layout",
				emit: (async (event: WidgetLayoutEvent) => {
					layouts.push(event);
				}) as NonNullable<InteractiveModeContext["session"]["extensionRunner"]>["emit"],
			},
		},
		setRightInfo(blocks, onLayout) {
			provider = typeof blocks === "function" ? blocks : blocks === undefined ? undefined : () => blocks;
			layout = onLayout;
			rightInfo.push(snapshot());
		},
	});
	const frame = (width = 80) => {
		const rows = Array<string>(15).fill("chat");
		compositeRightPanelsInRange(
			rows,
			provider?.(width, paint) ?? [],
			width,
			0,
			rows.length,
			undefined,
			undefined,
			layout,
		);
	};
	return { ctx, rightInfo, currentRightInfo: snapshot, frame, layouts };
}

describe("ExtensionUiController rightEditor widgets", () => {
	it("exposes each right widget as its own block (no merge)", () => {
		const { ctx, rightInfo } = makeCtx();
		const c = new ExtensionUiController(ctx);

		// Equal height keeps insertion order, so the block split is unambiguous.
		c.setHookWidget("a", ["a1", "a2"], { placement: "rightEditor" });
		c.setHookWidget("b", ["b1", "b2"], { placement: "rightEditor" });

		expect(rightInfo.at(-1)).toEqual([
			["a1", "a2"],
			["b1", "b2"],
		]);
	});

	it("exposes sub-blocks from one right widget independently", () => {
		const { ctx, rightInfo } = makeCtx();
		const c = new ExtensionUiController(ctx);

		c.setHookWidget(
			"usage",
			[{ lines: ["summary"] }, { lines: ["account1", "bar1"] }, { lines: ["account2", "bar2"] }],
			{ placement: "rightEditor" },
		);

		expect(rightInfo.at(-1)).toEqual([["summary"], ["account1", "bar1"], ["account2", "bar2"]]);
	});

	it("uses sub-block priority before widget priority", () => {
		const { ctx, rightInfo } = makeCtx();
		const c = new ExtensionUiController(ctx);

		c.setHookWidget(
			"usage",
			[
				{ lines: ["low"], priority: 5 },
				{ lines: ["high"], priority: -5 },
			],
			{ placement: "rightEditor", priority: 0 },
		);
		c.setHookWidget("memory", ["mem"], {
			placement: "rightEditor",
			priority: -1,
		});

		expect(rightInfo.at(-1)).toEqual([["high"], ["mem"], ["low"]]);
	});

	it("orders blocks by ascending height when no priority is set", () => {
		const { ctx, rightInfo } = makeCtx();
		const c = new ExtensionUiController(ctx);

		c.setHookWidget("tall", ["t1", "t2", "t3"], { placement: "rightEditor" });
		c.setHookWidget("short", ["s1"], { placement: "rightEditor" });

		// Shortest first so the small, always-present panels stay visible.
		expect(rightInfo.at(-1)).toEqual([["s1"], ["t1", "t2", "t3"]]);
	});

	it("places lower priority numbers first, overriding height", () => {
		const { ctx, rightInfo } = makeCtx();
		const c = new ExtensionUiController(ctx);

		c.setHookWidget("tall", ["t1", "t2", "t3"], {
			placement: "rightEditor",
			priority: 0,
		});
		c.setHookWidget("short", ["s1"], { placement: "rightEditor", priority: 1 });

		expect(rightInfo.at(-1)).toEqual([["t1", "t2", "t3"], ["s1"]]);
	});

	it("preserves right widget insertion order when an existing key updates", () => {
		const { ctx, rightInfo } = makeCtx();
		const c = new ExtensionUiController(ctx);

		c.setHookWidget("a", ["a1"], { placement: "rightEditor" });
		c.setHookWidget("b", ["b1"], { placement: "rightEditor" });
		c.setHookWidget("a", ["a2"], { placement: "rightEditor" });

		// Equal height -> insertion order (a before b) is preserved across update.
		expect(rightInfo.at(-1)).toEqual([["a2"], ["b1"]]);
	});

	it("does not cap right widget content before the compositor can place it", () => {
		const { ctx, rightInfo } = makeCtx();
		const c = new ExtensionUiController(ctx);

		const lines = Array.from({ length: 15 }, (_, i) => `l${i}`);
		c.setHookWidget("big", lines, { placement: "rightEditor" });

		expect(rightInfo.at(-1)).toEqual([lines]);
	});

	it("clears right-side state when a key moves back to an inline placement", () => {
		const { ctx, rightInfo } = makeCtx();
		const c = new ExtensionUiController(ctx);

		c.setHookWidget("a", ["a1"], { placement: "rightEditor" });
		expect(rightInfo.at(-1)).toEqual([["a1"]]);

		// Same key, now aboveEditor → the stale right-side block must be cleared.
		c.setHookWidget("a", ["a1"], { placement: "aboveEditor" });
		expect(rightInfo.at(-1)).toBeUndefined();
	});

	it("clears right-side state when the key is removed (undefined content)", () => {
		const { ctx, rightInfo } = makeCtx();
		const c = new ExtensionUiController(ctx);

		c.setHookWidget("a", ["a1"], { placement: "rightEditor" });
		c.setHookWidget("a", undefined, { placement: "rightEditor" });
		expect(rightInfo.at(-1)).toBeUndefined();
	});

	it("clearHookWidgets drops all right-side blocks", () => {
		const { ctx, rightInfo } = makeCtx();
		const c = new ExtensionUiController(ctx);

		c.setHookWidget("a", ["a1"], { placement: "rightEditor" });
		c.clearHookWidgets();
		expect(rightInfo.at(-1)).toBeUndefined();
	});

	it("strips terminal-width padding from component-factory right widgets", () => {
		const { ctx, rightInfo } = makeCtx();
		const c = new ExtensionUiController(ctx);

		// A width-aware component (like Text) pads its line to the full render width.
		// The stored block must reflect the real content width, not the terminal,
		// or compositeRightPanels would drop it as "too narrow".
		const factory = (() => ({
			render: (width: number) => [`hi${" ".repeat(Math.max(0, width - 2))}`],
			dispose() {},
		})) satisfies ExtensionUiFactory;
		c.setHookWidget("comp", factory, { placement: "rightEditor" });

		expect(rightInfo.at(-1)).toEqual([["hi"]]);
	});

	it("strips component right-widget padding before trailing SGR resets", () => {
		const { ctx, rightInfo } = makeCtx();
		const c = new ExtensionUiController(ctx);

		const factory = (() => ({
			render: (width: number) => [`\x1b[31mhi${" ".repeat(Math.max(0, width - 2))}\x1b[0m`],
			dispose() {},
		})) satisfies ExtensionUiFactory;
		c.setHookWidget("styled", factory, { placement: "rightEditor" });

		expect(rightInfo.at(-1)).toEqual([["\x1b[31mhi\x1b[0m"]]);
	});

	it("keeps component-factory right widgets alive for render requests", () => {
		const { ctx, rightInfo, currentRightInfo } = makeCtx();
		const c = new ExtensionUiController(ctx);
		let text = "first";
		let disposed = 0;
		let requestRender!: () => void;
		const factory = (tui => {
			requestRender = () => tui.requestRender();
			return {
				render: (width: number) => [`${text}${" ".repeat(Math.max(0, width - text.length))}`],
				dispose() {
					disposed++;
				},
			};
		}) satisfies ExtensionUiFactory;

		c.setHookWidget("live", factory, { placement: "rightEditor" });
		expect(rightInfo.at(-1)).toEqual([["first"]]);
		expect(disposed).toBe(0);

		text = "second";
		requestRender();
		expect(currentRightInfo()).toEqual([["second"]]);
		expect(disposed).toBe(0);

		c.setHookWidget("live", undefined, { placement: "rightEditor" });
		expect(rightInfo.at(-1)).toBeUndefined();
		expect(disposed).toBe(1);
	});
	it("keeps the old right widget when a replacement component factory throws", () => {
		const { ctx, currentRightInfo } = makeCtx();
		const c = new ExtensionUiController(ctx);
		let disposed = 0;
		const oldFactory = (() => ({
			render: () => ["old"],
			dispose() {
				disposed++;
			},
		})) satisfies ExtensionUiFactory;
		const throwingFactory = (() => {
			throw new Error("boom");
		}) satisfies ExtensionUiFactory;

		c.setHookWidget("live", oldFactory, { placement: "rightEditor" });

		c.setHookWidget("live", throwingFactory, { placement: "rightEditor" });
		expect(ctx.showWarning).toHaveBeenCalledWith(expect.stringContaining("boom"));
		expect(disposed).toBe(0);
		expect(currentRightInfo()).toEqual([["old"]]);
	});

	it("keeps the old right widget when a cross-placement (right→inline) factory throws", () => {
		const { ctx, currentRightInfo } = makeCtx();
		const c = new ExtensionUiController(ctx);
		let disposed = 0;
		const oldFactory = (() => ({
			render: () => ["old"],
			dispose() {
				disposed++;
			},
		})) satisfies ExtensionUiFactory;
		const throwingFactory = (() => {
			throw new Error("boom");
		}) satisfies ExtensionUiFactory;

		c.setHookWidget("live", oldFactory, { placement: "rightEditor" });

		// Move right → aboveEditor with a throwing factory: the inline replacement is
		// built before the old right entry is dropped, so the old widget must survive.
		c.setHookWidget("live", throwingFactory, { placement: "aboveEditor" });
		expect(ctx.showWarning).toHaveBeenCalledWith(expect.stringContaining("boom"));
		expect(disposed).toBe(0);
		expect(currentRightInfo()).toEqual([["old"]]);
	});

	it("keeps the old inline widget when a cross-placement (inline→right) factory throws", () => {
		const { ctx, rightInfo } = makeCtx();
		const c = new ExtensionUiController(ctx);
		let disposed = 0;
		const oldInline = (() => ({
			render: () => ["old-inline"],
			dispose() {
				disposed++;
			},
		})) satisfies ExtensionUiFactory;
		const throwingFactory = (() => {
			throw new Error("boom");
		}) satisfies ExtensionUiFactory;

		c.setHookWidget("live", oldInline, { placement: "aboveEditor" });

		// Refresh inline → rightEditor with a throwing factory: the right replacement is
		// built before the inline widget is dropped, so the inline widget must survive.
		c.setHookWidget("live", throwingFactory, { placement: "rightEditor" });
		expect(ctx.showWarning).toHaveBeenCalledWith(expect.stringContaining("boom"));
		expect(disposed).toBe(0);
		expect(rightInfo.at(-1)).toBeUndefined(); // no right widget got installed on failure
	});

	it("passes the supplied width to component-factory right widgets", () => {
		const { ctx, currentRightInfo } = makeCtx();
		const c = new ExtensionUiController(ctx);
		let receivedWidth = 0;
		const factory = (() => ({
			render: (width: number) => {
				receivedWidth = width;
				return [`w${width}${" ".repeat(Math.max(0, width - String(width).length - 1))}`];
			},
			dispose() {},
		})) satisfies ExtensionUiFactory;

		c.setHookWidget("sized", factory, { placement: "rightEditor" });
		const panelWidth = 120 - 30 - 1; // RIGHT_PANEL_MIN_COL=30, 1-col gap
		expect(currentRightInfo(120)).toEqual([[`w${panelWidth}`]]);
		expect(receivedWidth).toBe(panelWidth);
	});

	it.each(["remove", "empty-blocks", "inline"] as const)(
		"re-emits a visible widget layout after %s",
		async transition => {
			const { ctx, frame, layouts } = makeCtx();
			const controller = new ExtensionUiController(ctx);
			const options = { placement: "rightEditor" } as const;
			const content = [{ id: "primary", lines: ["One row"] }];
			controller.setHookWidget("w", content, options);
			frame();
			await Promise.resolve();
			expect(layouts).toEqual([expect.objectContaining({ key: "w", visible: true, visibleRows: 1 })]);
			frame();
			await Promise.resolve();
			expect(layouts).toHaveLength(1);

			if (transition === "remove") controller.setHookWidget("w", undefined, options);
			else if (transition === "empty-blocks") controller.setHookWidget("w", [{ id: "primary", lines: [] }], options);
			else controller.setHookWidget("w", content, { placement: "aboveEditor" });
			frame();
			controller.setHookWidget("w", content, options);
			frame();
			await Promise.resolve();
			expect(layouts.map(event => [event.key, event.visible, event.visibleRows])).toEqual([
				["w", true, 1],
				["w", true, 1],
			]);
		},
	);
});
