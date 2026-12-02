/** @jsxImportSource @oh-my-pi/pi-tui */
import { beforeAll, describe, expect, it } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { signal } from "@oh-my-pi/pi-tui";
import { ReportPanel } from "../../../../src/ui/overlays/panels/report-panel";
import { printRows } from "../../../../src/ui/print-rows";
import { initTheme } from "../../../../src/ui/theme/service";
import { mountOverlay } from "../../../helpers/overlay-terminal";

describe("report panel in terminal rows", () => {
	beforeAll(() => {
		initTheme();
	});

	it("gives a scrolling body every column before the scrollbar, and a thumb no longer than its share", () => {
		// 30 columns: 26 inside the box, the last of them the scrollbar. Each line is as wide as the rest.
		const line = "x".repeat(25);
		const rows = printRows(
			() => (
				<ReportPanel
					title="T"
					body={<text wrap="word" text={Array.from({ length: 24 }, () => line).join("\n")} />}
					closeKey="Esc"
					maxRows={() => 11}
					onClose={() => {}}
				/>
			),
			30,
		).map(stripVTControlCharacters);

		// 11 rows, 5 of them chrome: 6 body rows of 24, so the thumb is floor(6 * 6 / 24) = 1 row.
		expect(rows).toHaveLength(11);
		expect(rows.slice(2, 8)).toEqual([`│ ${line}█ │`, ...Array.from({ length: 5 }, () => `│ ${line}│ │`)]);
	});

	it("keeps the title under a four-row budget and sends End and Escape to the focused report", () => {
		const maxRows = signal(30);
		const focused = signal(false);
		let closed = 0;
		const term = mountOverlay(() => (
			<ReportPanel
				title="Report"
				body={<text text={Array.from({ length: 20 }, (_, index) => `Entry ${index}`).join("\n")} />}
				closeKey="Ctrl+Q"
				maxRows={maxRows}
				focused={focused}
				onClose={() => closed++}
			/>
		));
		const visible = () => {
			term.render();
			return term.screen().filter(row => row.trim() !== "");
		};
		try {
			const fitting = visible();
			expect(fitting.flatMap(row => row.match(/Entry \d+/g) ?? [])).toEqual(
				Array.from({ length: 20 }, (_, index) => `Entry ${index}`),
			);
			expect(fitting.join("\n")).toContain("Ctrl+Q to close");
			expect(fitting.join("\n")).not.toContain("PgUp/PgDn scroll");

			focused.set(true);
			maxRows.set(12);
			expect(visible()).toHaveLength(12);
			expect(visible().join("\n")).not.toContain("Ctrl+Q");
			term.press("end");
			expect(visible().join("\n")).toContain("Entry 19");
			maxRows.set(4);
			const tiny = visible();
			expect(tiny).toHaveLength(4);
			expect(tiny[0]).toContain("Report");
			term.press("escape");
			expect(closed).toBe(1);
		} finally {
			term.dispose();
		}
	});
});
