/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { AUTO_THINKING } from "../../../../src/thinking/levels";
import { PluginSelector } from "../../../../src/ui/overlays/plugins/selector";
import { ThinkingSelector } from "../../../../src/ui/overlays/pickers/thinking-selector";
import { createModeTerminal } from "../../../helpers/mode-terminal";

const noop = (): void => {};

interface PickerPointerCase {
	title: string;
	first: string;
	expected: string;
	initiallySelected?: false;
	view(pick: (id: string) => void): JSXNode;
}

const pointerCases: PickerPointerCase[] = [
	{
		title: "Thinking Level",
		first: "Auto",
		expected: AUTO_THINKING,
		view: pick => (
			<ThinkingSelector
				current={AUTO_THINKING}
				levels={[AUTO_THINKING, ThinkingLevel.High]}
				onSelect={pick}
				onCancel={noop}
			/>
		),
	},
	{
		title: "Plugins",
		first: "AlphaPlugin",
		expected: "AlphaPlugin@test-shop#project",
		view: pick => (
			<PluginSelector
				marketplaceCount={1}
				plugins={[
					{
						plugin: { name: "AlphaPlugin", description: "First plugin" },
						marketplace: "test-shop",
						scope: "project",
					},
					{ plugin: { name: "BetaPlugin" }, marketplace: "test-shop", scope: "user" },
				]}
				installedIds={new Set()}
				callbacks={{ onSelect: (name, shop, scope) => pick(`${name}@${shop}#${scope}`), onCancel: noop }}
			/>
		),
	},
];

test.each(pointerCases)(
	"$title: only the painted option row handles the pointer",
	async ({ title, first, expected, initiallySelected, view }) => {
		const term = createModeTerminal({ columns: 80, rows: 24 });
		try {
			await term.start();
			const picked: string[] = [];
			term.frame.shell.overlays.show(() => view(id => picked.push(id)), {
				focus: root => root.children()[0]!,
				mouse: "click",
			});
			await term.waitFor(rows => rows.some(row => row.includes(title)) && rows.some(row => row.includes(first)));
			const rows = term.screen();
			const headerRow = rows.findIndex(row => row.includes(title));
			const optionRow = rows.findIndex(row => row.includes(first));
			expect(optionRow).toBeGreaterThan(headerRow);
			const x = rows[optionRow]!.indexOf(first);
			term.mouse({ x, y: headerRow });
			await term.settle();
			expect(picked).toEqual([]);
			term.mouse({ x, y: optionRow });
			if (initiallySelected === false) {
				// The shared widget selects on the first press and activates on a press of the selected row.
				await term.waitFor(next => next[optionRow] !== rows[optionRow], 1_000);
				expect(picked).toEqual([]);
				term.mouse({ x, y: optionRow });
			}
			await term.waitFor(() => picked.length > 0, 1_000);
			expect(picked).toEqual([expected]);
		} finally {
			await term.frame.shell.stop();
			term.dispose();
		}
	},
);
