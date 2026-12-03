/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * What Tern is sent of the status line outside the composer facts: the settings screen's live
 * preview bar, and the glyphs the model chip embeds (the active preset's, so a Nerd Font run can
 * travel as an `icon` span).
 */
import { describe, expect, test } from "bun:test";
import { createRoot, isUiNode, signal, type UiNode } from "@oh-my-pi/pi-tui";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { presetSymbols } from "@oh-my-pi/pi-tui/theme/symbols";
import { TSP_KINDS } from "@oh-my-pi/pi-wire";
import type { StatusLineSegmentId } from "../../../src/config/status-line-schema";
import { AppFrame } from "../../../src/modes/interactive/frame";
import type { StatusLineSettings } from "../../../src/modes/view-model/status-line/types";
import { printRows } from "../../../src/ui/print-rows";
import { StatusBarPreview } from "../../../src/ui/status/composer-facts";
import type { StatusFacts } from "../../../src/ui/status/facts";
import { effectiveStatusSettings, segmentView } from "../../../src/ui/status/segments";
import { StatusLine } from "../../../src/ui/status/status-line";
import { nativeShell } from "../../helpers/native-shell";
import { corpusStatusFacts } from "./fixture";

/** The preview's root node for `facts` under the default preset. */
function preview(facts: StatusFacts): { root: UiNode; dispose(): void } {
	return createRoot(dispose => {
		const view = StatusBarPreview({ settings: () => ({ preset: "default" }), facts: signal(facts) });
		const built = typeof view === "function" ? (view as () => unknown)() : view;
		if (!isUiNode(built)) throw new Error("the preview must build one node");
		return { root: built, dispose };
	});
}

describe("status bar preview for Tern", () => {
	test("is the bare bar: pinned segments outlast the rest, the path shrinks first, clicks are advertised", () => {
		const { root, dispose } = preview(corpusStatusFacts());
		try {
			expect(root.kind).toBe("status");
			expect((root.props() as { role?: string }).role).toBe("omp.status");
			const segs = new Map(root.children().map(seg => [seg.key(), seg.props() as Record<string, unknown>]));
			const priority = (key: string): number => {
				const value = segs.get(key)?.priority;
				if (typeof value !== "number") throw new Error(`segment ${key} has no priority`);
				return value;
			};
			expect(segs.get("pi")).toMatchObject({ side: "left" });
			expect(segs.get("pi")?.actions).toBeUndefined();
			expect(segs.get("model")).toMatchObject({ actions: { click: "status.model" } });
			expect(segs.get("path")).toMatchObject({ min: { w: "12ch" }, actions: { click: "status.path" } });
			expect(segs.get("context_pct")).toMatchObject({ actions: { click: "status.context" } });
			// Pinned segments outlast every unpinned one.
			expect(priority("model")).toBeGreaterThan(priority("pi"));
			expect(priority("context_pct")).toBeGreaterThan(priority("pi"));
			expect(priority("pi")).toBeGreaterThan(priority("path"));
		} finally {
			dispose();
		}
	});

	test("puts extension statuses under the bar in the panel column", () => {
		const { root, dispose } = preview({ ...corpusStatusFacts(), hooks: ["lint ok"] });
		try {
			expect(root.kind).toBe("col");
			expect((root.props() as { role?: string }).role).toBe("omp.status.panel");
			const [bar, hook] = root.children();
			expect(bar?.kind).toBe("status");
			expect(hook?.props()).toMatchObject({ role: "omp.status.hook", text: "lint ok" });
		} finally {
			dispose();
		}
	});
});

test("native composer preserves a compact effort control on older peers as a standard blocks meter", async () => {
	const frame = new AppFrame({ version: "test", shape: "box", quiet: true });
	const facts = signal(corpusStatusFacts());
	frame.setStatusLine({ settings: () => ({ preset: "default", compactThinkingLevel: true }), facts }, null);
	await using ui = await nativeShell(frame.shell, { kinds: TSP_KINDS.filter(kind => kind !== "effort") });
	const model = ui.node("row", "model");
	expect(ui.children(model)[0]?.p).toMatchObject({ name: "model" });
	expect(ui.node("meter", "meter").p).toMatchObject({ value: 0.75, style: "blocks", steps: 4 });

	facts.set({ ...facts.peek(), thinkingLevel: "xhigh" });
	expect(ui.node("meter", "meter").p.value).toBe(1);
	facts.set({ ...facts.peek(), thinkingLevel: "off" });
	expect(ui.node("meter", "meter").p.value).toBe(0);
	facts.set({ ...facts.peek(), thinkingLevel: "auto" });
	expect(ui.node("meter", "meter").p.value ?? null).toBe(null);
	facts.set({ ...facts.peek(), model: { ...facts.peek().model!, thinking: false } });
	expect(() => ui.node("meter", "meter")).toThrow("No meter meter");
});

test("a modern native composer keeps the cached effort on the model at first paint", async () => {
	const frame = new AppFrame({ version: "test", shape: "box", quiet: true });
	frame.setStatusLine(
		{
			settings: () => ({ preset: "default", compactThinkingLevel: true }),
			facts: signal(corpusStatusFacts()),
		},
		null,
	);
	await using ui = await nativeShell(frame.shell);
	const model = ui.node("row", "model");
	expect(ui.children(model)[0]).toMatchObject({
		k: "effort",
		p: { level: "high", role: "omp.composer.model.effort" },
	});
	const first = ui.frames.find(frame => JSON.stringify(frame.ops).includes("omp.composer.model.effort"));
	expect(first?.s).toBe(ui.frames[0]?.s);
});

describe("model chip glyphs", () => {
	const settings = effectiveStatusSettings({ preset: "default" });
	const roster = [
		{ name: "Review", status: "running", yielded: false, reviewing: false },
		{ name: "Rate-limited", status: "quota_exhausted", yielded: true, reviewing: false },
		{ name: "Broken", status: "error", yielded: true, reviewing: false },
		{ name: "Paused", status: "paused", yielded: true, reviewing: false },
		{ name: "Absent", status: "no_model", yielded: true, reviewing: false },
	] as const;
	const facts = { ...corpusStatusFacts(), advisors: roster };

	test("colors each roster glyph by its own status, caps it, and shares the group with native", () => {
		const theme = currentTheme();
		setCurrentTheme(loadThemeSync("dark", { symbolPreset: "unicode" }));
		try {
			const view = segmentView("model", facts, settings);
			expect(view?.spans.filter(span => /[●○✕+]/.test(span.t))).toEqual([
				{ t: "●", s: "success" },
				{ t: " ✕", s: "warning" },
				{ t: " ✕", s: "error" },
				{ t: " ○", s: "dim" },
				{ t: " +", s: "dim" },
			]);
			expect(paintStatus(facts, ["model"])).toContain("(● ✕ ✕ ○ +)");
		} finally {
			setCurrentTheme(theme);
		}
	});

	test("paints ASCII glyphs in ASCII and distinct open and closed eyes in Nerd", () => {
		const theme = currentTheme();
		try {
			setCurrentTheme(loadThemeSync("dark", { symbolPreset: "ascii" }));
			expect(paintStatus(facts, ["model"])).toContain("(* x x - +)");
			const ascii = segmentView("model", facts, settings)
				?.spans.map(span => span.t)
				.join("");
			expect(ascii).toContain("(* x x - +)");

			setCurrentTheme(loadThemeSync("dark", { symbolPreset: "nerd" }));
			const glyphs = presetSymbols("nerd");
			const active = roster[0];
			const pair = { ...facts, advisors: [active, { ...active, yielded: true }] };
			const eyes = `(${glyphs["icon.advisor"]} ${glyphs["icon.advisorClosed"]})`;
			expect(paintStatus(pair, ["model"])).toContain(eyes);
			expect(
				segmentView("model", pair, settings, true)
					?.spans.map(span => span.t)
					.join(""),
			).toContain(eyes);
			expect(paintStatus({ ...facts, advisors: undefined }, ["model"])).not.toContain(glyphs["icon.advisor"]!);
		} finally {
			setCurrentTheme(theme);
		}
	});

	test("displaces the title only during real review, showing one name or a stable count", () => {
		const sessionName = "Saved session title";
		const advisor = roster[0];
		expect(paintStatus({ ...facts, sessionName }, ["session_name"])).toContain(sessionName);
		const active = { ...advisor, reviewing: true };
		const one = { ...facts, sessionName, advisors: [active] };
		const text = paintStatus(one, ["session_name"]);
		expect(text).toContain("Review reviewing");
		expect(text).not.toContain(sessionName);
		const group = { ...one, advisors: [active, { ...active, name: "Second" }] };
		expect(paintStatus(group, ["session_name"])).toContain("2 advisors reviewing");
		expect(paintStatus({ ...one, advisors: [{ ...active, name: "" }] }, ["session_name"])).toContain(
			"advisor reviewing",
		);
	});

	test("blinks only the terminal activity icon, not the label or its width", () => {
		const saved = currentTheme();
		setCurrentTheme(loadThemeSync("dark", { symbolPreset: "unicode" }));
		try {
			const active = { ...facts, advisors: [{ ...roster[0], reviewing: true }] };
			const icon = currentTheme().symbols.symbol("icon.advisorActivity");
			const open = paintStatus(active, ["session_name"], 0);
			const closed = paintStatus(active, ["session_name"], 3000);
			expect(open).toContain(`${icon} Review reviewing`);
			expect(closed).not.toContain(icon);
			expect(closed).toContain("Review reviewing");
			expect(Bun.stringWidth(open)).toBe(Bun.stringWidth(closed));
		} finally {
			setCurrentTheme(saved);
		}
	});
});

test("the viewer badge appears only while streaming is attached", () => {
	const facts = corpusStatusFacts();
	expect(paintStatus(facts, ["stream"])).not.toContain("LIVE");
	expect(paintStatus({ ...facts, stream: { viewers: 3 } }, ["stream"])).toContain("LIVE 3");
});

test("compact thinking promotes the effort glyph instead of repeating it after the name", () => {
	const facts = corpusStatusFacts();
	const saved = currentTheme();
	setCurrentTheme(loadThemeSync("dark", { symbolPreset: "unicode" }));
	try {
		const effort = currentTheme().symbols.symbol("thinking.high");
		const lead = effort.split(" ")[0]!;
		expect(paintStatus(facts, ["model"])).toContain(`Opus · ${effort}`);
		const compact = paintStatus(facts, ["model"], undefined, { compactThinkingLevel: true });
		expect(compact).toContain(`${lead} Opus`);
		expect(compact).not.toContain(`Opus · ${effort}`);
	} finally {
		setCurrentTheme(saved);
	}
});

function paintStatus(
	facts: StatusFacts,
	leftSegments: StatusLineSegmentId[],
	now?: number,
	override: Partial<StatusLineSettings> = {},
): string {
	const theme = currentTheme();
	return Bun.stripANSI(
		printRows(
			() =>
				StatusLine({
					facts: signal(facts),
					settings: () => ({ preset: "custom", leftSegments, rightSegments: [], ...override }),
					placement: signal({ bar: "full", gap: false, autocomplete: false }),
					nerd: () => theme.symbols.preset === "nerd",
				}),
			120,
			{ now, motion: now !== undefined },
		).join("\n"),
	);
}
