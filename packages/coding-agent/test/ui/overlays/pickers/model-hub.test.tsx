/** @jsxImportSource @oh-my-pi/pi-tui */
import { describe, expect, test } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { TspPickerProps } from "@oh-my-pi/pi-wire";
import { nativeShell } from "../../../helpers/native-shell";
import type { ModelHubRegistry, ModelHubSource } from "../../../../src/modes/view-model/overlays/model-hub";
import { ModelHub } from "../../../../src/ui/overlays/pickers/model-hub";
import { ModelHubState } from "../../../../src/ui/overlays/pickers/model-hub-state";
import { type Driver, keyFromRaw, pickerSuite } from "./harness";

const mk = (id: string, provider: string, reasoning = false, input: ("text" | "image")[] = ["text"]): Model =>
	buildModel({
		id,
		name: id,
		api: "ollama-chat",
		provider,
		baseUrl: "https://x",
		reasoning,
		input,
		cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 8192,
	});

const models = [
	mk("claude-sonnet-4-5", "anthropic", true, ["text", "image"]),
	mk("claude-haiku", "anthropic"),
	mk("gpt-5-codex-extremely-long-model-identifier-名前", "openai", true),
	mk("llama-3.1-70b", "ollama"),
];
const roles: Record<string, string> = { default: "anthropic/claude-sonnet-4-5", smol: "anthropic/claude-haiku" };
const selectorOf = (model: Model): string => `${model.provider}/${model.id}`;

const source: ModelHubSource = {
	revision: 0,
	disabledProviders: [],
	fallbackChains: { default: ["openai/gpt-5-codex-extremely-long-model-identifier-名前"] },
	modelRoleStorage: "global",
	cycleOrder: ["default", "smol"],
	getProjectModelRole: () => undefined,
	getGlobalModelRole: role => roles[role],
	getModelRoleSource: () => "global",
	defaultThinkingLevel: "high",
	modelProviderOrder: [],
	knownRoleIds: ["default", "smol", "slow"],
	mruOrder: ["anthropic/claude-haiku"],
	modelPerf: new Map(),
	getModelRole: role => roles[role],
	getRoleInfo: role => ({ name: role, section: "chat", accepts: () => true }),
	defaultRoleChain: () => [],
	resolveRoleValue: value => ({
		model: models.find(model => selectorOf(model) === value),
		explicitThinkingLevel: false,
	}),
};

const registry: ModelHubRegistry = {
	getError: () => undefined,
	getAvailable: () => models,
	getAll: () => models,
	authStorage: { keys: { source: () => undefined } },
	getDiscoverableProviders: () => [],
	getProviderDiscoveryState: () => undefined,
	find: (provider, id) => models.find(model => model.provider === provider && model.id === id),
	refresh: async () => {},
	refreshProvider: async () => {},
};

const scope = (value: string) => (d: Driver) => void d.emit({ type: "action", key: "", act: "scope", value, mods: [] });
const key = (raw: string) => (d: Driver) => d.press(raw);

pickerSuite({
	dir: "overlays/model-hub",
	mount() {
		let hub: ModelHubState | undefined;
		return {
			view: () => (
				<ModelHub
					source={source}
					registry={registry}
					scopedModels={models.map(model => ({ model }))}
					callbacks={{ onAssign: () => true, onUnassign: () => {}, onCancel: () => {}, onSavePreset: () => {} }}
					options={{ currentSelector: "anthropic/claude-sonnet-4-5" }}
					terminalRows={() => 30}
					onState={state => {
						hub = state;
					}}
				/>
			),
			steps: {
				refresh: () => hub?.refreshAfterExternalMutation(),
				"click roles": scope("roles"),
				down: key("\x1b[B"),
				save: key("s"),
				type: key("p"),
				esc: key("\x1b"),
				fallback: key("f"),
				enter: key("\r"),
				provider: scope("provider:openai"),
				enter2: key("\r"),
			},
		};
	},
});

describe("model hub flows the corpus does not record", () => {
	const press = (hub: ModelHubState, raw: string): void => void hub.handleKey(keyFromRaw(raw));

	test("Enter on a model offers its roles, assigning one offers its thinking levels", () => {
		const assigned: string[] = [];
		const hub = new ModelHubState(
			source,
			registry,
			models.map(model => ({ model })),
			{
				onAssign: (_model, role, level, selector) => void assigned.push(`${role}:${selector}:${level}`),
				onUnassign: () => {},
				onCancel: () => {},
			},
		);
		press(hub, "\r"); // sidebar → rows
		press(hub, "\r"); // pick the first model
		const strip = hub.strip;
		expect(strip?.kind).toBe("role");
		if (strip?.kind !== "role") return;
		expect(strip.chips.map(chip => chip.label)).toEqual([
			"default",
			"smol",
			"slow",
			"fallbacks:claude-sonnet-4-5",
			"fallbacks:anthropic/*",
			"fallback",
		]);
		press(hub, "\x1b[C");
		press(hub, "\x1b[C"); // slow
		press(hub, "\r");
		expect(assigned).toEqual(["slow:anthropic/claude-sonnet-4-5:inherit"]);
		expect(hub.strip?.kind).toBe("thinking");
		press(hub, "\x1b");
		expect(hub.strip).toBeNull();
		hub.dispose();
	});

	test("the Roles view edits the ctrl+p cycle and fallback order", () => {
		const cycles: string[][] = [];
		const hub = new ModelHubState(
			source,
			registry,
			models.map(model => ({ model })),
			{
				onAssign: () => {},
				onUnassign: () => {},
				onCancel: () => {},
				onCycleOrderChange: order => void cycles.push(order),
			},
		);
		hub.clickSidebarEntry("roles");
		press(hub, "c"); // default leaves the cycle
		press(hub, "\x1b[B");
		press(hub, "\x1b[B");
		press(hub, "]"); // smol moves later: nothing after it
		press(hub, "[");
		expect(cycles).toEqual([["smol"], ["smol", "default"]]);
		hub.dispose();
	});
});

test("an open native role strip hides the live search and ignores stale picker actions", async () => {
	await using ui = await nativeShell();
	ui.shell.overlays.show(() => (
		<ModelHub
			source={source}
			registry={registry}
			scopedModels={models.map(model => ({ model }))}
			callbacks={{ onAssign: () => true, onUnassign: () => { }, onCancel: () => { } }}
			terminalRows={() => 30}
		/>
	));
	const { id } = ui.node("picker");
	const shown = (): TspPickerProps => ui.node("picker").p;
	ui.type("haiku");
	ui.type("\x01"); // Ctrl+A moves the search caret without changing panes.
	const previous = shown();
	expect(previous.query).toBe("haiku");
	expect(previous.cursor).toBe(0);
	ui.send({ ev: "activate", sf: ui.sf, id, item: previous.selected! });
	expect(shown().focus).toBe("strip");
	expect(shown().query).toBeUndefined(); // A null picker prop clears it in the wire document.
	expect(shown().cursor).toBeUndefined();
	for (const [act, value] of [["scope", "roles"], ["tab", "embedding"], ["clear", undefined]]) {
		ui.send({ ev: "action", sf: ui.sf, id, act: act!, value });
		expect(shown().focus).toBe("strip");
		expect(shown().scope).toBe(previous.scope);
		expect(shown().tab).toBe(previous.tab);
	}
	ui.send({ ev: "action", sf: ui.sf, id, act: "close" });
	expect(shown().query).toBe("haiku");
	expect(shown().cursor).toBe(0);
	expect(shown().selected).toBe(previous.selected);
});

test("fallback effort editing follows runtime routing and keeps only eligible distinct entries", async () => {
	await using ui = await nativeShell();
	const pool = [
		...models,
		mk("org/routed", "openrouter"),
		mk("literal@default:high", "google-vertex"),
	];
	const scopedSource: ModelHubSource = {
		...source,
		getModelRole: role => role === "smol" ? "  anthropic/claude-haiku:off " : roles[role],
		fallbackChains: {
			default: [
				"anthropic/claude-haiku@cerebras",
				"openrouter/org/routed@cerebras",
				"  openrouter/org/routed@cerebras:off ",
				"openrouter/org/routed@fireworks:off",
				"google-vertex/literal@default:high",
			],
			smol: ["anthropic/claude-haiku", "anthropic/claude-sonnet-4-5"],
		},
	};
	const changes: [string, string[]][] = [];
	ui.shell.overlays.show(() => (
		<ModelHub
			source={scopedSource}
			registry={{
				...registry,
				getAvailable: () => pool,
				getAll: () => pool,
				find: (provider, id) => pool.find(model => model.provider === provider && model.id === id),
			}}
			scopedModels={pool.map(model => ({ model }))}
			callbacks={{
				onAssign: () => true,
				onUnassign: () => { },
				onCancel: () => { },
				onFallbackChainChange(role, chain) {
					changes.push([role, chain]);
					scopedSource.fallbackChains[role] = chain;
				},
			}}
			terminalRows={() => 30}
		/>
	));
	const { id } = ui.node("picker");
	const shown = (): TspPickerProps => ui.node("picker").p;
	const act = (action: string, value?: string) =>
		ui.send({ ev: "action", sf: ui.sf, id, act: action, value });
	const pick = (item: string) => ui.send({ ev: "select", sf: ui.sf, id, item });
	act("scope", "roles");
	pick("fallback:default:0");
	expect(shown().actions?.some(action => action.id === "roles:thinking")).toBe(false);
	act("roles:thinking");
	expect(shown().strip).toBeUndefined();
	expect(changes).toEqual([]);
	pick("fallback:default:1");
	act("roles:thinking");
	act("strip", "1"); // Off; retain routing, remove the whitespace duplicate only.
	expect(changes.at(-1)).toEqual([
		"default",
		[
			"anthropic/claude-haiku@cerebras",
			"openrouter/org/routed@cerebras:off",
			"openrouter/org/routed@fireworks:off",
			"google-vertex/literal@default:high",
		],
	]);
	pick("fallback:default:3");
	act("roles:thinking");
	expect(shown().strip?.selected).toBe("0");
	act("strip", "1");
	expect(changes.at(-1)?.[1].at(-1)).toBe("google-vertex/literal@default:high:off");
	pick("fallback:smol:0");
	act("roles:thinking");
	act("strip", "1"); // Only this role's primary already covers the edited entry.
	expect(changes.at(-1)).toEqual(["smol", ["anthropic/claude-sonnet-4-5"]]);
});
