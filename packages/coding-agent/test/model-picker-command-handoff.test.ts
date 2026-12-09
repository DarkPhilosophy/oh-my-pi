import { expect, it } from "bun:test";
import { interactiveFixture } from "./helpers/ucodingagen25";

const fixture = interactiveFixture("@omp-model-picker-command-", { columns: 100, rows: 30 });

it("typing / in the session-model picker closes it and opens the command menu in the prompt", async () => {
	const { mode, term } = fixture;
	await mode.init({ suppressWelcomeIntro: true });
	mode.showModelSelector({ temporaryOnly: true });
	mode.shell.host!.renderNow();
	await term.settle();
	expect(mode.composer.text()).toBe("");
	expect(term.text()).toContain("Switch Model");

	term.type("/");
	await term.waitFor(() => mode.composer.text() === "/" && mode.composer.completing());
	mode.shell.host!.renderNow();
	await term.settle();
	// The command menu lists slash commands; the model picker is gone.
	expect(term.text()).toMatch(/model\s+Model:/);
	expect(term.text()).not.toContain("Switch Model");
});
