/**
 * `composer/welcome` corpus: the welcome card across tip rolls, version
 * changes, self-update activity and the intro animation (terminal clock).
 */
import { expect, test } from "bun:test";
import { createRoot, jsx, resolveChildren } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { CORPUS_NOW } from "@oh-my-pi/pi-tui/testing/corpus";
import "../../../src/ui/styles/welcome";
import { welcomeTip } from "../../../src/ui/welcome/tips";
import { type VersionUpdate, Welcome, WelcomeModel } from "../../../src/ui/welcome/welcome";
import { stagedSuite } from "../status/corpus-suite";

interface WelcomeInputs {
	readonly version: string;
	/** `{ nagRoll, tipRoll }`, or one roll for both. */
	readonly random: number | { readonly nagRoll: number; readonly tipRoll: number };
	readonly updates?: readonly [string, VersionUpdate | null][];
}

stagedSuite("composer/welcome", (corpusCase, env) => {
	const inputs = corpusCase.inputs as WelcomeInputs;
	const rolls = typeof inputs.random === "number" ? { nagRoll: inputs.random, tipRoll: inputs.random } : inputs.random;
	// Captured on macOS (modifier keycaps) under the unicode symbol preset, classic renderer.
	const tip = welcomeTip({ ...rolls, preset: "unicode", tern: false });
	const model = new WelcomeModel(inputs.version);
	const steps = new Map<string, () => void>([
		["prerelease version", () => model.version.set("14.2.0-beta.1")],
		["t=0", () => model.playIntro(CORPUS_NOW)],
		["settled", () => model.stopIntro()],
	]);
	for (const [label, update] of inputs.updates ?? []) steps.set(label, () => model.update.set(update));
	return {
		tree: jsx(Welcome, {
			version: model.version,
			update: model.update,
			tip: () => tip,
			keys: () => ({ preset: "unicode", platform: "darwin" }),
			introStart: model.introStart,
		}),
		step(label) {
			const frame = /^t=(\d+)$/.exec(label);
			if (frame && label !== "t=0") return env.setNow(CORPUS_NOW + Number(frame[1]));
			const step = steps.get(label);
			if (!step) throw new Error(`welcome: unknown stage ${label}`);
			step();
		},
	};
});

test("the painted welcome follows startup model, daemon and LSP metadata without exposing session paths", () => {
	const theme = loadThemeSync("dark");
	const env = staticEnvironment(theme);
	const model = new WelcomeModel("test");
	createRoot(dispose => {
		try {
			const [root] = resolveChildren(
				jsx(Welcome, {
					version: model.version,
					update: model.update,
					tip: () => undefined,
					keys: () => ({ preset: "unicode", platform: "linux" }),
					introStart: model.introStart,
					metadata: () => ({
						model: model.model(),
						daemon: model.daemon(),
						lsp: model.lsp(),
						recent: model.recent(),
					}),
				}),
			)();
			const rows = (width: number) => paintNode(env, root!, width).rows.map(stripEscapes);
			model.model.set({ modelName: "Cached model", providerName: "Provider" });
			model.daemon.set({ state: "reconnecting", shard: { profile: null }, attempt: 2 });
			model.lsp.set([{ name: "typescript", status: "connecting", fileTypes: [".ts"] }]);
			const previous = { name: "Previous session", timeAgo: "5m ago", path: "/not-for-display.jsonl" };
			model.recent.set([previous]);
			const startup = rows(72).join("\n");
			expect(startup).toContain("Cached model · Provider");
			expect(startup).toContain("server reconnecting · attempt 2");
			expect(startup).toContain("typescript .ts");
			expect(startup).toContain("Previous session");
			expect(startup).not.toContain(".jsonl");
			model.model.set({ modelName: "Resolved model", providerName: "Provider" });
			model.lsp.set([{ name: "typescript", status: "ready", fileTypes: [".ts"] }]);
			const live = rows(72).join("\n");
			expect(live).not.toContain("Cached model");
			expect(live).toContain("Resolved model · Provider");
			expect(live).toContain(`${theme.symbols.symbol("status.enabled")} typescript .ts`);
			expect(Math.max(...rows(34).map(visibleWidth))).toBeLessThanOrEqual(34);
			model.recent.set([{ ...previous, name: `Long ${"界".repeat(36)}` }]);
			const recent = rows(34).find(row => row.includes("Long"));
			expect(recent?.trimEnd()).toMatch(/… 5m ago$/u);
		} finally {
			dispose();
		}
	});
});
