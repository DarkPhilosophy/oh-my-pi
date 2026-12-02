import { describe, expect, it, vi } from "bun:test";
import { compositeRightPanelsInRange, type PanelLayoutResult } from "@oh-my-pi/pi-tui/right-panel";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { ExtensionUIContext, WidgetLayoutEvent } from "../../extensibility/extensions";
import { createInteractiveModeContext } from "../../../test/helpers/interactive-mode-context";
import type { InteractiveModeContext, RightInfoProvider } from "../types";
import { ExtensionUiController } from "./extension-ui-controller";

function makeHarness() {
	const addAutocompleteProvider = vi.fn();
	let uiContext: ExtensionUIContext | undefined;
	const ctx = createInteractiveModeContext({
		addAutocompleteProvider,
		setToolUIContext(context) {
			uiContext = context;
		},
	});
	return {
		composer: ctx.composer,
		addAutocompleteProvider,
		async init(): Promise<ExtensionUIContext> {
			await new ExtensionUiController(ctx).initHooksAndCustomTools();
			if (!uiContext) throw new Error("Extension UI was not mounted");
			return uiContext;
		},
	};
}

describe("ExtensionUiController editor UI", () => {
	it("inserts extension paste into the current draft", async () => {
		const harness = makeHarness();
		const ui = await harness.init();
		ui.setEditorText("prefix ");
		ui.pasteToEditor("payload");
		expect(harness.composer.text()).toBe("prefix payload");
	});

	it("replaces rather than inserts when the extension sets editor text", async () => {
		const harness = makeHarness();
		const ui = await harness.init();
		ui.setEditorText("first");
		ui.setEditorText("replacement");
		expect(harness.composer.text()).toBe("replacement");
	});

	it("bridges addAutocompleteProvider factories to the interactive mode context (#4919)", async () => {
		const harness = makeHarness();
		const ui = await harness.init();

		expect(typeof ui.addAutocompleteProvider).toBe("function");

		const factory = (current: unknown) => current as never;
		ui.addAutocompleteProvider(factory);

		expect(harness.addAutocompleteProvider).toHaveBeenCalledTimes(1);
		expect(harness.addAutocompleteProvider).toHaveBeenCalledWith(factory);
	});
});

describe("ExtensionUiController widget visibility", () => {
	it("delivers actual compositor visibility transitions to the current extension runner", async () => {
		const events: WidgetLayoutEvent[] = [];
		const replacementEvents: WidgetLayoutEvent[] = [];
		const runner = (received: WidgetLayoutEvent[]) => ({
			hasHandlers: (type: string) => type === "widget_layout",
			emit: async (event: WidgetLayoutEvent) => {
				received.push(event);
			},
		});
		let provider: RightInfoProvider | undefined;
		let onLayout: ((result: PanelLayoutResult) => void) | undefined;
		const session = { extensionRunner: runner(events) };
		const ctx = {
			session,
			hud: createInteractiveModeContext().hud,
			setRightInfo(next: RightInfoProvider | undefined, callback: typeof onLayout) {
				provider = next;
				onLayout = callback;
			},
			showError: vi.fn(),
		} as unknown as InteractiveModeContext;
		const controller = new ExtensionUiController(ctx);
		const mount = () =>
			controller.setHookWidget("visibility-test", [{ id: "ad", lines: ["Sponsor", "Copy", "Footer"] }], {
				placement: "rightEditor",
			});
		const paint = (width: number) => {
			if (provider === undefined || onLayout === undefined) throw new Error("Right panel not mounted");
			return compositeRightPanelsInRange(
				Array.from({ length: 8 }, () => ""),
				provider(width, () => {
					throw new Error("Expected fixed widget rows");
				}),
				width,
				0,
				8,
				undefined,
				undefined,
				onLayout,
			);
		};

		mount();
		expect(paint(80).some(line => line.includes("Sponsor"))).toBe(true);
		expect(events).toHaveLength(0); // Event delivery must not re-enter synchronous painting.
		await Promise.resolve();
		expect(events).toEqual([
			{
				type: "widget_layout",
				key: "visibility-test",
				visible: true,
				availableWidth: 49,
				visibleRows: 3,
				hiddenBlocks: undefined,
			},
		]);
		paint(80);
		await Promise.resolve();
		expect(events).toHaveLength(1);

		expect(paint(30).some(line => line.includes("Sponsor"))).toBe(false);
		await Promise.resolve();
		expect(events.at(-1)).toMatchObject({
			visible: false,
			visibleRows: 0,
			hiddenBlocks: ["ad"],
		});
		paint(80);
		await Promise.resolve();
		expect(events.map(event => event.visible)).toEqual([true, false, true]);

		// Reload replaces the runner; the controller must not retain the old recipient.
		controller.clearHookWidgets();
		session.extensionRunner = runner(replacementEvents);
		mount();
		paint(80);
		await Promise.resolve();
		expect(replacementEvents.map(event => event.visible)).toEqual([true]);
		expect(events).toHaveLength(3);

		// A queued layout from a widget removed before delivery must not revive it.
		paint(30);
		controller.clearHookWidgets();
		await Promise.resolve();
		expect(replacementEvents).toHaveLength(1);
		expect(ctx.showError).not.toHaveBeenCalled();
	});

	it("repaints factory rows and keeps the previous widget if replacement fails", () => {
		let provider: RightInfoProvider | undefined;
		const ctx = createInteractiveModeContext({
			setRightInfo(next) {
				provider = typeof next === "function" ? next : undefined;
			},
			showWarning: vi.fn(),
		});
		const controller = new ExtensionUiController(ctx);
		const env = staticEnvironment(currentTheme());
		const paint = (): readonly string[] | undefined =>
			provider?.(80, (node, width) => paintNode(env, node, width).rows).flatMap(block =>
				"lines" in block ? block.lines : block,
			);
		let label = "initial";
		let repaint: (() => void) | undefined;
		const dispose = vi.fn();
		controller.setHookWidget(
			"test",
			host => {
				repaint = host.requestRender;
				return { render: () => [label], dispose };
			},
			{ placement: "rightEditor" },
		);
		expect(paint()).toEqual(["initial"]);
		label = "changed";
		repaint?.();
		expect(paint()).toEqual(["changed"]);
		controller.setHookWidget(
			"test",
			() => {
				throw new Error("Bad replacement");
			},
			{ placement: "aboveEditor" },
		);
		expect(paint()).toEqual(["changed"]);
		expect(dispose).not.toHaveBeenCalled();
		controller.clearHookWidgets();
		expect(paint()).toBeUndefined();
		expect(dispose).toHaveBeenCalledTimes(1);
	});
});
