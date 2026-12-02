/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { AUTO_THINKING } from "../../../../src/thinking/levels";
import type { QueueMode } from "../../../../src/session/agent-session-types";
import { PluginSelector } from "../../../../src/ui/overlays/plugins/selector";
import type { SessionPinAccount } from "../../../../src/modes/view-model/overlays/session-account-selector";
import type { ConfiguredThinkingLevel } from "../../../../src/utils/render-utils";
import { QueueModeSelector } from "../../../../src/ui/overlays/pickers/queue-mode-selector";
import { SessionAccountSelector } from "../../../../src/ui/overlays/pickers/session-account-selector";
import { ShowImagesSelector } from "../../../../src/ui/overlays/pickers/show-images-selector";
import { ThemeSelector } from "../../../../src/ui/overlays/pickers/theme-selector";
import { ThinkingSelector } from "../../../../src/ui/overlays/pickers/thinking-selector";
import { createModeTerminal } from "../../../helpers/mode-terminal";
import { type Driver, pickerSuite } from "./harness";

const noop = (): void => {};

/** The steps every small selector case records (`list …` drive the list's keys; events go to the root keypath). */
function listSteps(hasList: boolean): Record<string, (driver: Driver) => void> {
	const event = (type: "select" | "activate", item: string) => (d: Driver) => void d.emit({ type, key: "", item });
	const action = (act: string) => (d: Driver) => void d.emit({ type: "action", key: "", act, mods: [] });
	return {
		"list down": d => hasList && d.press("\x1b[B"),
		"list down again": d => hasList && d.press("\x1b[B"),
		"list up": d => hasList && d.press("\x1b[A"),
		"native select": event("select", "no"),
		"native select other": event("select", "all"),
		"native select theme": event("select", "beta"),
		"native select level": event("select", "high"),
		"native activate": event("activate", "yes"),
		"native confirm": action("confirm"),
		"native cancel": action("cancel"),
		invalidate: noop,
	};
}

pickerSuite({
	dir: "overlays/thinking-selector",
	mount(caseName) {
		const thinking = caseName === "thinking";
		// The fixture's level names; the type is the agent's level enum.
		const current = (thinking ? "low" : undefined) as ConfiguredThinkingLevel | undefined;
		const levels = (
			thinking ? ["auto", "off", "low", "medium", "high"] : ["off", "high"]
		) as ConfiguredThinkingLevel[];
		return {
			view: () => <ThinkingSelector current={current} levels={levels} onSelect={noop} onCancel={noop} />,
			steps: listSteps(true),
		};
	},
});

pickerSuite({
	dir: "overlays/queue-mode-selector",
	mount(caseName) {
		const current = caseName === "queue" ? "all" : "one-at-a-time";
		return {
			view: () => <QueueModeSelector current={current} onSelect={noop} onCancel={noop} />,
			steps: listSteps(true),
		};
	},
});

test("queue mode picker can select coalescing from the terminal", async () => {
	const term = createModeTerminal();
	try {
		await term.start();
		let selected: string | undefined;
		term.frame.shell.overlays.show(
			() => (
				<QueueModeSelector
					current="all"
					onSelect={mode => {
						selected = mode;
					}}
					onCancel={() => {
						selected = "cancelled";
					}}
				/>
			),
			{ focus: root => root.children()[0]! },
		);
		await term.waitFor(rows => rows.some(row => row.includes("Queue Mode")));
		term.press("down");
		term.press("enter");
		await term.waitFor(() => selected !== undefined);
		expect(selected).toBe("coalescing");
	} finally {
		await term.frame.shell.stop();
		term.dispose();
	}
});

interface PickerPointerCase {
	title: string;
	first: string;
	expected: string;
	initiallySelected?: false;
	view(pick: (id: string) => void): JSXNode;
}

const pointerCases: PickerPointerCase[] = [
	{
		title: "Theme",
		first: "AlphaTheme",
		expected: "AlphaTheme",
		initiallySelected: false,
		view: pick => (
			<ThemeSelector
				current="BetaTheme"
				themes={["AlphaTheme", "BetaTheme"]}
				onSelect={pick}
				onCancel={noop}
				onPreview={noop}
			/>
		),
	},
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
		title: "Queue Mode",
		first: "one-at-a-time",
		expected: "one-at-a-time",
		initiallySelected: false,
		view: pick => <QueueModeSelector current="all" onSelect={pick} onCancel={noop} />,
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

const queueModes: QueueMode[] = ["all", "one-at-a-time", "coalescing"];
test.each(queueModes)("Enter confirms the configured queue mode %s without moving the selection", async mode => {
	const term = createModeTerminal();
	try {
		await term.start();
		const picked: QueueMode[] = [];
		term.frame.shell.overlays.show(
			() => <QueueModeSelector current={mode} onSelect={value => picked.push(value)} onCancel={noop} />,
			{ focus: root => root.children()[0]! },
		);
		await term.waitFor(rows => rows.some(row => row.includes("Queue Mode")));
		term.press("enter");
		await term.waitFor(() => picked.length > 0);
		expect(picked).toEqual([mode]);
	} finally {
		await term.frame.shell.stop();
		term.dispose();
	}
});

pickerSuite({
	dir: "overlays/show-images-selector",
	mount(caseName) {
		return {
			view: () => <ShowImagesSelector current={caseName === "show-images-yes"} onSelect={noop} onCancel={noop} />,
			steps: listSteps(true),
		};
	},
});

const THEMES = [
	"dark",
	"light",
	"alpha",
	"beta",
	"a-very-long-theme-name-that-overflows-narrow-widths",
	"日本語テーマ",
];

pickerSuite({
	dir: "overlays/theme-selector",
	mount(caseName) {
		const [current, themes] = caseName === "theme" ? ["light", THEMES] : ["x", []];
		return {
			view: () => (
				<ThemeSelector current={current} themes={themes} onSelect={noop} onCancel={noop} onPreview={noop} />
			),
			steps: listSteps(true),
		};
	},
});

const ACCOUNTS: SessionPinAccount[] = [
	{ position: 0, credentialId: 1, label: "me@example.com", email: "me@example.com", active: false, orgName: "Acme" },
	{
		position: 1,
		credentialId: 2,
		label: "work",
		active: true,
		projectId: "proj-1",
		enterpriseUrl: "https://ghe.example",
	},
	{ position: 2, credentialId: 3, label: "ユーザー", active: false },
];

pickerSuite({
	dir: "overlays/session-account-selector",
	mount(caseName) {
		const [provider, accounts] =
			caseName === "accounts" ? ["Anthropic", ACCOUNTS] : ["Very Long Provider Name With Many Words\tand tab", []];
		return {
			view: () => <SessionAccountSelector provider={provider} accounts={accounts} onSelect={noop} onCancel={noop} />,
			steps: {
				...listSteps(false),
				"native select acct": d => void d.emit({ type: "select", key: "", item: "3" }),
			},
		};
	},
});
