import { expect, test } from "bun:test";
import { createRoot, jsx, resolveChildren } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import "../../../src/ui/styles/welcome";
import { Welcome, WelcomeModel } from "../../../src/ui/welcome/welcome";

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
