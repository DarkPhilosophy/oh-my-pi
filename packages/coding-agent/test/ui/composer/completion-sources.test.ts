import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { createRoot, effect, type UiNode } from "@oh-my-pi/pi-tui";
import { bubbleEvent, pathTo } from "@oh-my-pi/pi-tui/dispatch";
import { paintNode } from "@oh-my-pi/pi-tui/term/paint";
import { plainRows } from "@oh-my-pi/pi-tui/testing/cells";
import { corpusEnvironment } from "@oh-my-pi/pi-tui/testing/corpus";
import type { TspItemProps } from "@oh-my-pi/pi-wire";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { SlashCommand } from "../../../src/autocomplete/autocomplete";
import { getGithubRefContext } from "../../../src/autocomplete/github-ref";
import { createModelMentionSource } from "../../../src/autocomplete/model-mention";
import { PromptActionAutocompleteProvider } from "../../../src/autocomplete/prompt-actions";
import { getDocFilenames } from "../../../src/internal-urls/docs-index";
import { createModelBrowserSource } from "../../../src/modes/model-browser-source";
import type { ModelBrowserItem } from "../../../src/modes/view-model/overlays/model-browser";
import { Settings } from "../../../src/config/settings";
import { supportedModelSpeeds } from "../../../src/config/service-tier";
import { buildArgumentCompletions } from "../../../src/slash-commands/builtin-completions";
import { BUILTIN_SLASH_COMMANDS } from "../../../src/slash-commands/builtin-registry";
import { Composer, inCompletionContext } from "../../../src/ui/composer";
import { getTestModel } from "../../helpers/model-fixtures";
import { typeKeys as type } from "../../helpers/tcodingagen30-composer";
import { key, sendKey, sendPaste, settle } from "./harness";

const prompt = (commands: SlashCommand[] = []) => new PromptActionAutocompleteProvider(commands, process.cwd(), []);
const popup = (composer: Composer) => composer.node.children().find(child => child.kind === "overlay")!;
const popupItems = (composer: Composer) => popup(composer).children()[0]!.children()[0]!.children();
const popupRows = (composer: Composer, width: number) =>
	plainRows(paintNode(corpusEnvironment("dark"), popup(composer), width).rows);
const listArgs = buildArgumentCompletions([{ name: "list", description: "Available targets" }]);

function modelCandidate(model = getTestModel("anthropic")): ModelBrowserItem {
	return { id: model.id, provider: model.provider, model, selector: `${model.provider}/${model.id}` };
}

/** Keys the actual popup offers; no acceptance or keyboard routing in the assertion. */
function offers(node: UiNode, value: string): boolean {
	return node.kind === "item" ? node.key() === value : node.children().some(child => offers(child, value));
}

/** Wait for reactive publication, not a fixed delay for the filesystem or a number of render turns. */
function offered(composer: Composer, value: string): Promise<void> {
	const ready = Promise.withResolvers<void>();
	const stop = createRoot(dispose => {
		effect(() => {
			if (offers(composer.node, value)) ready.resolve();
		});
		return dispose;
	});
	return ready.promise.finally(stop);
}

function commandComposer(commands: SlashCommand[], base = process.cwd()) {
	const submitted: string[] = [];
	const composer = new Composer({
		onSubmit: text => submitted.push(text.trim()),
		autocomplete: new PromptActionAutocompleteProvider(commands, base, []),
	});
	return { composer, submitted };
}

const DESCRIPTION_HIT = "Toggle loop mode, not a re-run: gate a re-check on command status";

describe("composer completion sources", () => {
	test("renders slash icons once, aligns mixed glyph widths and accepts the undecorated command", async () => {
		const composer = new Composer({
			autocomplete: prompt([
				{ name: "usage", icon: "◴", iconName: "gauge", description: "Limits" },
				{ name: "upload", icon: "\x1b[32m箱\x1b[0m", description: "Send" },
				{ name: "undo", description: "Revert" },
				{ name: "unmute", iconName: "volume", description: "Enable" },
			]),
		});
		type(composer, "/u");
		await offered(composer, "usage");
		expect(
			popupItems(composer).map(item => {
				const { icon, label } = item.props() as TspItemProps;
				return [item.key(), icon, label];
			}),
		).toEqual([
			["usage", "gauge", [{ s: "mark", t: "u" }, { t: "sage" }]],
			["upload", undefined, [{ s: "muted", t: "箱 " }, { s: "mark", t: "u" }, { t: "pload" }]],
			["undo", undefined, [{ s: "mark", t: "u" }, { t: "ndo" }]],
			["unmute", "volume", [{ s: "mark", t: "u" }, { t: "nmute" }]],
		]);
		expect(popupRows(composer, 60)).toEqual([
			"❯ ◴  usage       Limits",
			"  箱 upload      Send",
			"     undo        Revert",
			"     unmute      Enable",
		]);
		expect(popupRows(composer, 10)).toEqual(["❯ ◴  usa", "  箱 upl", "     und", "     unm"]);
		type(composer, "\x1b[B", "\t");
		expect(composer.text()).toBe("/upload ");
	});

	test("sends Tern a live `Label: state` description as detail and value, keeping the terminal row", async () => {
		const composer = new Composer({
			autocomplete: prompt([
				{ name: "model", description: "Switch model", getAutocompleteDescription: () => "Model: parity/alpha" },
				{ name: "mode", description: "Pick a mode" },
			]),
		});
		type(composer, "/mode");
		await offered(composer, "model");
		expect(
			popupItems(composer).map(item => {
				const { label, detail, value } = item.props() as TspItemProps;
				return [item.key(), label, detail, value];
			}),
		).toEqual([
			// The whole label typed: one marked span, no empty tail.
			["mode", [{ s: "mark", t: "mode" }], [{ s: "muted", t: "Pick a mode" }], undefined],
			[
				"model",
				[{ s: "mark", t: "mode" }, { t: "l" }],
				[{ s: "muted", t: "Switch model" }],
				[{ s: "muted", t: "parity/alpha" }],
			],
		]);
		expect(popupRows(composer, 60)).toEqual(["❯ mode        Pick a mode", "  model       Model: parity/alpha"]);
	});

	test("sends an emoji proposal's label with one space after its glyph", async () => {
		const composer = new Composer({ autocomplete: prompt() });
		type(composer, ":rock");
		await offered(composer, "🚀");
		const label = (
			popupItems(composer)
				.find(item => item.key() === "🚀")!
				.props() as TspItemProps
		).label;
		expect(typeof label === "string" ? label : label?.map(span => span.t).join("")).toBe("🚀 :rocket:");
	});

	test("offers command arguments at the start of the draft and inserts skill tokens after prose", async () => {
		const composer = new Composer();
		// The welcome frame already accepts input before interactive mode binds its provider.
		sendPaste(composer.node, composer.field, " \n  /s");
		type(composer, "w");
		expect(composer.completing()).toBe(false);
		composer.setAutocomplete(
			prompt([
				{ name: "switch", getArgumentCompletions: listArgs },
				{ name: "skill:security-review", description: "Review a change" },
			]),
		);
		expect(offers(composer.node, "switch")).toBe(true);
		type(composer, "itch ");
		await offered(composer, "list ");
		type(composer, "lx");
		await settle();
		expect(composer.completing()).toBe(false);
		type(composer, "\x7f");
		await offered(composer, "list ");
		composer.setText("review this\n");
		type(composer, "/sec");
		await offered(composer, "skill:security-review");
		expect(offers(composer.node, "switch")).toBe(false);
		type(composer, "\r");
		expect(composer.text()).toBe("review this\n/skill:security-review ");
	});

	test("inline slash skills respect the popup setting after prose", async () => {
		const { composer } = commandComposer([{ name: "skill:brainstorming", description: "Design" }]);
		type(composer, "s /");
		await offered(composer, "skill:brainstorming");
		const rows = (commands: boolean, suggestions: boolean) => {
			composer.setPopupSettings({
				commands,
				suggestions,
				contextual: false,
				referenceStyle: "compact",
				fill: false,
			});
			return popupRows(composer, 80);
		};
		const inline = rows(false, false);
		expect(rows(true, false)).toHaveLength(inline.length + 2);
		expect(rows(false, true)).toHaveLength(inline.length + 2);
	});

	test("opens the collapsed skill namespace only for a stronger bare-name or segment match", async () => {
		const provider = new PromptActionAutocompleteProvider(
			[
				{ name: "skill:batch", description: "Run batch workflows" },
				{ name: "run-batch", description: "Run jobs" },
				{ name: "skill:setup-ci", description: "Bootstrap pipelines" },
				{ name: "settings", description: "Open settings" },
				{ name: "skill:humanizer", description: "Remove signs of AI writing" },
			],
			process.cwd(),
			[],
		);
		const offered = async (input: string) =>
			(await provider.getSuggestions([input], 0, input.length))?.items.map(item => item.value) ?? [];
		expect(await offered("/batch")).toEqual(["skill:batch", "run-batch"]);
		expect(await offered("/set")).toEqual(["settings"]);
		expect(await offered("/ci")).toContain("skill:setup-ci");
		expect(await offered("/hmz")).toEqual([]);
		expect(await offered("/writing")).toEqual([]);
	});

	test("Enter on /ultrafas runs the toggle immediately without sending the draft or disturbing its caret and attachment", () => {
		const edits: string[] = [];
		const sent: string[] = [];
		const composer = new Composer({ onSubmit: text => sent.push(text) });
		composer.setAutocomplete(prompt([{ name: "ultrafast", runInline: () => edits.push(composer.text()) }]));
		const image = { type: "image", data: "aGk=", mimeType: "image/png" } as const;
		composer.setRichText(["review ", { type: "image", n: 1 }, "\nkeep  this"], [image]);
		const draft = composer.text();
		const caret = draft.indexOf(" this");
		composer.setCursor(caret);
		type(composer, "/ultrafas", "\r");
		expect(edits).toEqual([draft]);
		expect(composer.cursor()).toBe(caret);
		expect(composer.pendingImages).toEqual([image]);
		expect(composer.richText()).toEqual(["review ", { type: "image", n: 1 }, "\nkeep  this"]);
		expect(sent).toEqual([]);
	});

	test("Tab spells out a bare inline command; arguments with no action row stay in the prompt", () => {
		const sent: string[] = [];
		let runs = 0;
		const composer = new Composer({
			autocomplete: prompt([{ name: "ultrafast", runInline: () => runs++ }]),
			onSubmit: text => sent.push(text),
		});
		type(composer, "draft /ultrafas", "\t");
		expect([composer.text(), runs]).toEqual(["draft /ultrafast", 0]);
		type(composer, "\r");
		expect([composer.text(), runs]).toEqual(["draft ", 1]);
		type(composer, "/ultrafast later", "\r");
		expect(sent).toEqual(["draft /ultrafast later"]);
		expect(runs).toBe(1);
	});

	test.each(["Enter", "Tab", "click"])(
		"%s runs the selected inline subcommand, not the bare toggle or the draft",
		pick => {
			const ran: string[] = [];
			const sent: string[] = [];
			const composer = new Composer({
				text: "review\nkeep  this",
				autocomplete: prompt([
					{
						name: "advisor",
						runInline: () => ran.push("toggle"),
						getInlineArgumentCompletions: prefix =>
							["on", "off", "status"]
								.filter(arg => arg.startsWith(prefix))
								.map(arg => ({
									value: arg,
									label: arg,
									inlineAction: { accept: "pick", run: () => ran.push(arg) },
								})),
					},
				]),
				onSubmit: text => sent.push(text),
			});
			const caret = composer.text().indexOf(" this");
			composer.setCursor(caret);
			type(composer, "/adv", "\t");
			expect(offers(composer.node, "status")).toBe(true);
			if (pick === "Enter") type(composer, "sta");
			else if (pick === "Tab") type(composer, "\x1b[B", "\x1b[B");
			expect(ran).toEqual([]);
			if (pick === "click") {
				const list = popup(composer).children()[0]!.children()[0]!;
				bubbleEvent(pathTo([composer.node], list), { type: "select", key: "list", item: "status" });
			} else type(composer, pick === "Enter" ? "\r" : "\t");
			expect(ran).toEqual(["status"]);
			expect(sent).toEqual([]);
			expect([composer.text(), composer.cursor()]).toEqual(["review\nkeep  this", caret]);
		},
	);

	test("dispatches emoji, hash actions, GitHub references and internal URLs from the live token", async () => {
		const composer = new Composer();
		const clear = {
			id: "clear",
			label: "Clear draft",
			keywords: ["clear"],
			description: "Remove the prompt",
			execute: () => composer.clearDraft(),
		};
		composer.setAutocomplete(new PromptActionAutocompleteProvider([], process.cwd(), [clear]));
		type(composer, "ok (:joy");
		await offered(composer, "😂");
		type(composer, ":");
		expect(composer.text()).toBe("ok (😂");
		expect(composer.completing()).toBe(false);
		type(composer, "this#cle");
		await offered(composer, "Clear draft");
		type(composer, " issue #24");
		await offered(composer, "issue://24");
		expect(offers(composer.node, "pr://24")).toBe(false);
		const doc = getDocFilenames()[0]!;
		type(composer, ` (omp:/${doc}`);
		await offered(composer, `omp://${doc}`);
	});

	test("keeps hashtags literal in command arguments unless that command supplies a matching replacement", async () => {
		const composer = new Composer({
			autocomplete: new PromptActionAutocompleteProvider(
				[
					{ name: "rename", allowArgs: true },
					{ name: "settings", allowArgs: false },
					{
						name: "title",
						getArgumentCompletions: prefix =>
							prefix === "repro #copy"
								? [{ value: "repro #copy-title", label: "Keep the literal hashtag" }]
								: null,
					},
				],
				process.cwd(),
				[
					{
						id: "copy-line",
						label: "Copy current line",
						description: "",
						keywords: ["copy"],
						execute: () => {},
					},
				],
			),
		});
		type(composer, "release #v1");
		await settle();
		expect(composer.completing()).toBe(false);
		expect(composer.text()).toBe("release #v1");
		composer.clearDraft({ recall: false });
		type(composer, "/rename repro #copy");
		await settle();
		expect(composer.completing()).toBe(false);
		expect(composer.text()).toBe("/rename repro #copy");
		composer.clearDraft({ recall: false });
		type(composer, "/settings #copy");
		await offered(composer, "Copy current line");
		type(composer, "\t");
		expect(composer.text()).toBe("/settings ");
		composer.clearDraft({ recall: false });
		type(composer, "/title repro #copy");
		await offered(composer, "repro #copy-title");
		expect(offers(composer.node, "Copy current line")).toBe(false);
		type(composer, "\t");
		expect(composer.text().trimEnd()).toBe("/title repro #copy-title");
	});

	test("completes actual OMP docs after both absent and non-matching command argument completers", async () => {
		const doc = getDocFilenames()[0]!;
		const composer = new Composer({
			autocomplete: new PromptActionAutocompleteProvider(
				[
					{ name: "btw", allowArgs: true },
					{
						name: "mcp",
						getArgumentCompletions: buildArgumentCompletions([{ name: "list", description: "List servers" }]),
					},
				],
				process.cwd(),
				[],
			),
		});
		for (const command of ["btw", "mcp"]) {
			composer.clearDraft({ recall: false });
			type(composer, `/${command} see omp:/${doc}`);
			await offered(composer, `omp://${doc}`);
			type(composer, "\t");
			expect(composer.text().trimEnd()).toBe(`/${command} see omp://${doc}`);
		}
	});

	test("opens both numeric GitHub references inside a skill argument and accepts the selected URL", async () => {
		const composer = new Composer({
			autocomplete: new PromptActionAutocompleteProvider(
				[{ name: "skill:code-review", description: "Review code", allowArgs: true }],
				process.cwd(),
				[],
			),
		});
		type(composer, "/skill:code-review inspect #123");
		await offered(composer, "pr://123");
		expect(offers(composer.node, "issue://123")).toBe(true);
		sendKey(composer.node, composer.field, key("\x1b[B"));
		type(composer, "\t");
		expect(composer.expandedText()).toBe("/skill:code-review inspect issue://123 ");
	});

	test("revalidates a stale number and qualifier without touching an embedded hash", async () => {
		const provider = new PromptActionAutocompleteProvider([], process.cwd(), []);
		const offeredLine = "review PR #316";
		const stale = (await provider.getSuggestions([offeredLine], 0, offeredLine.length))!;
		expect(stale.prefix).toBe("PR #316");
		expect(stale.items.map(item => item.value)).toEqual(["pr://316"]);
		const apply = (line: string) => provider.applyCompletion([line], 0, line.length, stale.items[0]!, stale.prefix);
		const next = "review pr://3164 ";
		expect(apply("review pull #3164")).toEqual({ lines: [next], cursorLine: 0, cursorCol: next.length });
		for (const unchanged of ["owner/repo#3164", "review issue #3164"]) {
			expect(apply(unchanged)).toEqual({ lines: [unchanged], cursorLine: 0, cursorCol: unchanged.length });
		}
	});

	test("matches only a positive standalone token ending at the cursor", () => {
		expect(getGithubRefContext("see #1 then #3164")).toEqual({
			prefix: "#3164",
			qualifier: null,
			number: "3164",
		});
		expect(getGithubRefContext("src/pr #3164")?.qualifier).toBeNull();
		for (const invalid of ["#", "#copy", "#0", "#0123", "#3164x", "#3164 ", "C#12", "pr#3164", "path/#3164"]) {
			expect(getGithubRefContext(invalid), invalid).toBeNull();
		}
	});

	test("respects the live emoji preference for suggestions and inline expansion", async () => {
		let enabled = false;
		const provider = new PromptActionAutocompleteProvider(
			[],
			process.cwd(),
			[],
			undefined,
			undefined,
			undefined,
			() => enabled,
		);
		const composer = new Composer({ autocomplete: provider });
		type(composer, ":joy");
		await settle();
		expect(composer.completing()).toBe(false);
		type(composer, ":");
		expect(composer.text()).toBe(":joy:");
		enabled = true;
		type(composer, " :joy");
		await offered(composer, "😂");
		type(composer, ":");
		expect(composer.text()).toBe(":joy: 😂");
	});

	test("narrows @ files immediately, handles quoted paths and lists bare relative files only on Tab", async () => {
		using dir = TempDir.createSync("omp-composer-files-");
		await Promise.all(
			["alpha.txt", "beta.txt", "two words.txt"].map(name => Bun.write(path.join(dir.path(), name), "")),
		);
		const composer = new Composer({ autocomplete: new PromptActionAutocompleteProvider([], dir.path(), []) });
		type(composer, "read @");
		await offered(composer, "@beta.txt");
		type(composer, "alp");
		expect(offers(composer.node, "@alpha.txt")).toBe(true);
		expect(offers(composer.node, "@beta.txt")).toBe(false);
		for (const [draft, offer] of [
			['path=@"two w', '@"two words.txt"'],
			["use ./alp", "./alpha.txt"],
		]) {
			composer.clearDraft({ recall: false });
			type(composer, draft!);
			await offered(composer, offer!);
		}
		composer.clearDraft({ recall: false });
		type(composer, "use bet");
		await settle();
		expect(composer.completing()).toBe(false);
		type(composer, "\t");
		await offered(composer, "beta.txt");
	});

	test("gives a command's argument completer first refusal and preserves slash provenance for explicit Tab", async () => {
		using directory = TempDir.createSync("omp-composer-command-files-");
		await Bun.write(path.join(directory.path(), "candidate.txt"), "");
		const provider = new PromptActionAutocompleteProvider(
			[
				{ name: "quit", allowArgs: false },
				{
					name: "edit",
					allowArgs: true,
					getArgumentCompletions: text =>
						text === "repro @" ? [{ value: "repro @literal", label: "Keep @" }] : [],
				},
			],
			directory.path(),
			[],
		);
		const command = "/edit repro @";
		const result = await provider.getSuggestions([command], 0, command.length);
		expect(result?.commandArgument).toBe(true);
		const [replacement] = result?.items ?? [];
		expect(replacement?.value).toBe("repro @literal");
		expect(provider.applyCompletion([command], 0, command.length, replacement!, result!.prefix).lines).toEqual([
			"/edit repro @literal",
		]);

		for (const [commandName, allowed] of [
			["edit", true],
			["quit", false],
		] as const) {
			const draft = `/${commandName} cand`;
			const files = await provider.getForceFileSuggestions([draft], 0, draft.length);
			expect(files?.items.map(item => item.value)).toEqual(["candidate.txt"]);
			expect(files?.commandArgument).toBe(allowed);
		}
	});

	test("keeps /prewalk restart model roles out of file completion without changing ordinary @ prompts", async () => {
		using dir = TempDir.createSync("omp-prewalk-completion-");
		await fs.mkdir(path.join(dir.path(), ".claude/plans"), { recursive: true });
		await Bun.write(path.join(dir.path(), "default.md"), "");
		const provider = new PromptActionAutocompleteProvider([...BUILTIN_SLASH_COMMANDS], dir.path(), []);
		for (const draft of ["/prewalk restart @plan", "/prewalk restart @plan @default"]) {
			expect(await provider.getSuggestions([draft], 0, draft.length)).toBeNull();
			expect(await provider.getForceFileSuggestions([draft], 0, draft.length)).toBeNull();
		}

		const composer = new Composer({ autocomplete: provider });
		type(composer, "see @plan");
		await offered(composer, "@.claude/plans/");
		type(composer, "\t");
		expect(composer.text()).toBe("see @.claude/plans/");
	});

	test("refreshes model mentions when discovery supplies the first match and narrows effort rows synchronously", async () => {
		const model = getTestModel("anthropic", candidate => getSupportedEfforts(candidate).length > 0);
		const selector = `${model.provider}/${model.id}`;
		const discovery = Promise.withResolvers<void>();
		let discovered = false;
		const candidates = createModelMentionSource({
			source: createModelBrowserSource(Settings.isolated()),
			registry: {
				getAll: () => [model],
				getAvailable: () => (discovered ? [model] : []),
				getError: () => undefined,
				retryUnavailableDiscovery: () => (discovered ? undefined : discovery.promise),
			},
			scopedModels: () => [],
		});
		const provider = new PromptActionAutocompleteProvider([], process.cwd(), [], undefined, undefined, candidates);
		const composer = new Composer({ autocomplete: provider });
		type(composer, "compare ^");
		expect(composer.completing()).toBe(false);
		discovered = true;
		discovery.resolve();
		await offered(composer, selector);
		const effort = getSupportedEfforts(model)[0]!;
		type(composer, `${selector}:${effort}`);
		expect(offers(composer.node, `${selector}:${effort}`)).toBe(true);
		type(composer, " ");
		expect(composer.completing()).toBe(false);
	});

	test("keeps the first twenty ranked model rows and replaces the entire live mention token", async () => {
		const model = getTestModel("anthropic");
		const candidates = Array.from({ length: 21 }, (_, index) =>
			modelCandidate({ ...model, id: `model-${index + 1}` }),
		);
		const provider = new PromptActionAutocompleteProvider(
			[],
			process.cwd(),
			[],
			undefined,
			undefined,
			() => candidates,
		);
		const suggestions = await provider.getSuggestions(["see ^"], 0, 5);
		expect(suggestions?.items.map(item => item.value)).toEqual(candidates.slice(0, 20).map(item => item.selector));
		const mention = "see ^model-extra";
		const completion = provider.applyCompletion(
			[`${mention} for testing`],
			0,
			mention.length,
			suggestions!.items[0]!,
			suggestions!.prefix,
		);
		expect(completion.lines).toEqual([`see ^${candidates[0]!.selector}  for testing`]);
		expect(completion.cursorCol).toBe(`see ^${candidates[0]!.selector} `.length);
	});

	test.each(["h", "\x7f"])("accepts the model row for the latest edit %j before a refresh turns", async edit => {
		const candidate = modelCandidate(
			getTestModel("anthropic", model => getSupportedEfforts(model).includes(Effort.High)),
		);
		const { selector } = candidate;
		const composer = new Composer({
			autocomplete: new PromptActionAutocompleteProvider(
				[{ name: "btw", allowArgs: true }],
				process.cwd(),
				[],
				undefined,
				undefined,
				query => (selector.includes(query) ? [candidate] : []),
			),
		});
		type(composer, `/btw ^${selector}:`);
		await offered(composer, `${selector}:high`);
		type(composer, `${edit}\t`);
		expect(composer.text()).toBe(`/btw ^${selector}${edit === "h" ? ":high" : ""} `);
	});

	test("still lets a command's argument provider win over a model mention at the same caret", async () => {
		const candidate = modelCandidate();
		const prefix = `^${candidate.selector}`;
		const composer = new Composer({
			autocomplete: new PromptActionAutocompleteProvider(
				[
					{
						name: "target",
						async getArgumentCompletions(text) {
							return text === `${prefix}-alias`
								? [{ value: "published-alias", label: "Published alias" }]
								: null;
						},
					},
				],
				process.cwd(),
				[],
				undefined,
				undefined,
				query => (candidate.selector.includes(query) ? [candidate] : []),
			),
		});
		type(composer, `/target ${prefix}`);
		await offered(composer, candidate.selector);
		type(composer, "-alias\t");
		expect(composer.text()).toBe(`/target ${prefix}-alias`);
		await offered(composer, "published-alias");
		type(composer, "\t");
		expect(composer.text().trimEnd()).toBe("/target published-alias");
	});

	test("ranks literal colon model ids before effort rows without duplicates or invented levels", async () => {
		const base = getTestModel("anthropic", model => getSupportedEfforts(model).includes(Effort.High));
		const fixed = { ...base, reasoning: false, thinking: undefined };
		const sample = modelCandidate({ ...base, id: "sample" });
		const literal = modelCandidate({ ...fixed, id: "sample:high" });
		const candidates = [sample, literal, modelCandidate({ ...fixed, id: "fixed" })];
		const provider = new PromptActionAutocompleteProvider([], process.cwd(), [], undefined, undefined, query =>
			candidates.filter(candidate => candidate.selector.includes(query)),
		);
		const all = await provider.getSuggestions(["^sample:"], 0, "^sample:".length);
		expect(all?.items.map(item => item.value)).toEqual([
			literal.selector,
			...getSupportedEfforts(base)
				.filter(effort => effort !== Effort.High)
				.map(effort => `${sample.selector}:${effort}`),
			...[sample, literal].flatMap(({ model, selector }) =>
				supportedModelSpeeds(model).map(speed => `${selector}:${speed}`),
			),
		]);
		const filtered = await provider.getSuggestions(["^sample:h"], 0, "^sample:h".length);
		expect(filtered?.items.map(item => item.value)).toEqual([literal.selector]);
		expect(await provider.getSuggestions(["^fixed:hi"], 0, "^fixed:hi".length)).toBeNull();
	});

	test("refreshes a visible ranked mention list after discovery and keeps new hash tokens independent", async () => {
		const old = modelCandidate();
		const fresh = modelCandidate({ ...old.model, id: `${old.id}-recovered` });
		const recovery = Promise.withResolvers<void>();
		let recovering = true;
		const provider = new PromptActionAutocompleteProvider(
			[],
			process.cwd(),
			[{ id: "copy-line", label: "Copy line", description: "", keywords: ["copy"], execute: () => {} }],
			undefined,
			undefined,
			Object.assign(
				(query: string) =>
					(recovering ? [old] : [fresh, old]).filter(candidate => candidate.selector.includes(query)),
				{ retryDiscovery: () => (recovering ? recovery.promise : undefined) },
			),
		);
		const composer = new Composer({ autocomplete: provider });
		type(composer, "^");
		await offered(composer, old.selector);
		type(composer, old.id);
		expect(offers(composer.node, old.selector)).toBe(true);
		recovering = false;
		recovery.resolve();
		await offered(composer, fresh.selector);
		type(composer, "\t");
		expect(composer.text()).toBe(`^${fresh.selector} `);

		composer.clearDraft({ recall: false });
		type(composer, `^${old.id}#copy`);
		await offered(composer, "Copy line");
		expect(offers(composer.node, old.selector)).toBe(false);
		composer.clearDraft({ recall: false });
		type(composer, `^${old.id}(#12`);
		await offered(composer, "pr://12");
		expect(offers(composer.node, "issue://12")).toBe(true);
		composer.clearDraft({ recall: false });
		type(composer, `x^${old.id}`);
		await settle();
		expect(composer.completing()).toBe(false);
	});

	test.each(["backspace", "delete", "undo"])(
		"reopens model completion when %s restores a live mention",
		async action => {
			const candidate = modelCandidate();
			const mention = `^${candidate.id}`;
			const provider = new PromptActionAutocompleteProvider([], process.cwd(), [], undefined, undefined, query =>
				candidate.selector.includes(query) ? [candidate] : [],
			);
			const composer = new Composer({ autocomplete: provider });
			composer.setText(action === "undo" ? mention : `${mention}~`);
			if (action === "undo") type(composer, "~");
			expect(composer.completing()).toBe(false);
			if (action === "delete") {
				composer.setCursor(mention.length);
				sendKey(composer.node, composer.field, key("\x1b[3~"));
			} else {
				sendKey(composer.node, composer.field, key(action === "undo" ? "\x1b[45;5u" : "\x7f"));
			}
			expect(composer.text()).toBe(mention);
			expect(offers(composer.node, candidate.selector)).toBe(true);
			type(composer, "\t");
			expect(composer.text()).toBe(`^${candidate.selector} `);
		},
	);

	test("accepts a still-matching quoted attachment while the narrowed file provider is busy", async () => {
		const provider = new PromptActionAutocompleteProvider([], process.cwd(), []);
		const refresh = Promise.withResolvers<null>();
		const composer = new Composer({
			autocomplete: {
				async getSuggestions(lines, line, col) {
					const prefix = lines[line]!.slice(0, col);
					if (prefix !== "@") return refresh.promise;
					return {
						prefix,
						items: [
							{ label: "Calendar", value: '@"project birds/owl calendar.txt"' },
							{ label: "Notes", value: '@"project birds/owl notes.txt"' },
							{ label: "Unrelated", value: "@different.txt" },
						],
					};
				},
				applyCompletion: provider.applyCompletion.bind(provider),
			},
		});
		try {
			type(composer, "@");
			await offered(composer, '@"project birds/owl calendar.txt"');
			sendPaste(composer.node, composer.field, '"project birds/owl');
			expect(offers(composer.node, "@different.txt")).toBe(false);
			sendKey(composer.node, composer.field, key("\x1b[B"));
			type(composer, "\t");
			expect(composer.text()).toBe('@"project birds/owl notes.txt" ');
			expect(composer.completing()).toBe(false);
		} finally {
			refresh.resolve(null);
		}
	});

	test.each(["escape", "force"])(
		"lets %s through when an in-flight file refresh has no visible matches",
		async action => {
			const provider = new PromptActionAutocompleteProvider([], process.cwd(), []);
			const pending = Promise.withResolvers<{ prefix: string; items: { value: string }[] }>();
			const running = Promise.withResolvers<AbortSignal | undefined>();
			const submitted: string[] = [];
			const composer = new Composer({
				onSubmit: text => submitted.push(text),
				autocomplete: {
					async getSuggestions(lines, line, col, signal) {
						const prefix = lines[line]!.slice(0, col);
						if (prefix === "@") return { prefix, items: [{ value: "@alpha.txt" }] };
						running.resolve(signal);
						return pending.promise;
					},
					getForceFileSuggestions: async () => ({
						prefix: "@z",
						items: [{ value: "@zeta.txt", label: "zeta.txt" }],
					}),
					applyCompletion: provider.applyCompletion.bind(provider),
				},
			});
			try {
				type(composer, "@");
				await offered(composer, "@alpha.txt");
				type(composer, "z");
				const signal = await running.promise;
				expect(composer.completing()).toBe(false);
				sendKey(composer.node, composer.field, key("\x1b[C"));
				expect(composer.cursor()).toBe(2);
				if (action === "escape") {
					sendKey(composer.node, composer.field, key("\x1b"));
				} else {
					type(composer, "\t");
					await offered(composer, "@zeta.txt");
					expect(composer.text()).toBe("@z");
				}
				expect(signal?.aborted).toBe(true);
				pending.resolve({ prefix: "@z", items: [{ value: "@z-old.txt" }] });
				await settle();
				if (action === "escape") {
					expect(composer.completing()).toBe(false);
					type(composer, "\r");
					expect(submitted).toEqual(["@z"]);
				} else {
					expect(offers(composer.node, "@z-old.txt")).toBe(false);
					type(composer, "\t");
					expect(composer.text()).toBe("@zeta.txt ");
				}
			} finally {
				pending.resolve({ prefix: "@z", items: [] });
			}
		},
	);

	test.each([
		{ draft: "/ac", expected: "/x" },
		{ draft: "  /ac", expected: "/x" },
		{ draft: "\n  /ac", expected: "/x" },
		{ draft: "prose\n/ac", expected: "prose\n/ac" },
		{ draft: "/not-a-command", expected: "/not-a-command" },
		{ draft: "/sk", expected: "/sk" },
		{ draft: "/x arguments", expected: "/x arguments" },
	])(
		"uses the live command name or leaves typed text intact on Enter without a popup ($draft)",
		({ draft, expected }) => {
			const { composer, submitted } = commandComposer([
				{ name: "x", aliases: ["abcd"], description: "ace" },
				{ name: "loop", description: DESCRIPTION_HIT },
				{ name: "skill:hardening", description: "Security scan" },
			]);
			composer.setText(draft);
			expect(composer.completing()).toBe(false);
			type(composer, "\r");
			expect(submitted).toEqual([expected]);
		},
	);

	test.each([false, true])("only runs a description-only command hit if explicitly selected (%s)", async choose => {
		const { composer, submitted } = commandComposer([{ name: "loop", description: DESCRIPTION_HIT }]);
		type(composer, "/not-a-command");
		await offered(composer, "loop");
		if (choose) sendKey(composer.node, composer.field, key("\x1b[B"));
		type(composer, "\r");
		expect(submitted).toEqual([choose ? "/loop" : "/not-a-command"]);
	});

	test.each([
		{ arg: "li", row: "list", outcome: "insert" },
		{ arg: "list", row: "list", outcome: "submit" },
		{ arg: "test", row: "test", outcome: "insert" },
		{ arg: "export", row: "export", outcome: "submit" },
	])("accepts or submits /mcp $arg according to the live argument's consumer", async ({ arg, row, outcome }) => {
		const { composer, submitted } = commandComposer([
			{
				name: "mcp",
				getArgumentCompletions: buildArgumentCompletions([
					{ name: "list", description: "List" },
					{ name: "test", description: "Test", usage: "<name>" },
					{ name: "export", description: "Export", usage: "[<path>]" },
				]),
			},
		]);
		type(composer, `/mcp ${arg}`);
		await offered(composer, `${row} `);
		type(composer, "\r");
		expect(submitted).toEqual(outcome === "submit" ? [`/mcp ${row}`] : []);
		expect(composer.text()).toBe(outcome === "insert" ? `/mcp ${row} ` : "");
	});

	test.each(["\t", "\r"])("expands the skill namespace before a runnable command on %j", async accept => {
		const { composer, submitted } = commandComposer([{ name: "skill:hardening", description: "Security scan" }]);
		type(composer, "/");
		await offered(composer, "skill:");
		type(composer, accept);
		expect(composer.text()).toBe("/skill:");
		expect(submitted).toEqual([]);
		await offered(composer, "skill:hardening");
		type(composer, accept);
		expect(composer.text()).toBe(accept === "\t" ? "/skill:hardening " : "");
		expect(submitted).toEqual(accept === "\r" ? ["/skill:hardening"] : []);
	});

	test.each([
		{ suffix: "har", draft: "run a /skill:hardening ", key: "\t", sent: [] },
		{ suffix: "", draft: "run a /skill:hardening ", key: "\r", sent: [] },
		{ suffix: "sig", draft: "run a /sig", key: "\t", sent: [] },
		{ suffix: "missing", draft: "", key: "\r", sent: ["run a /missing"] },
	])(
		"only accepts a matching live mid-prompt skill ($suffix / $key)",
		async ({ suffix, draft, key: accept, sent }) => {
			const { composer, submitted } = commandComposer([{ name: "skill:hardening", description: "Security scan" }]);
			type(composer, "run a /");
			await offered(composer, "skill:hardening");
			type(composer, suffix + accept);
			expect(composer.text()).toBe(draft);
			expect(submitted).toEqual([...sent]);
		},
	);

	test.each([
		{ input: "\t", value: "fixture-dir/" },
		{ input: "./", value: "./fixture-dir/" },
	])("places the file list for $input in the suggestions overlay", async ({ input, value }) => {
		using directory = TempDir.createSync("omp-file-overlay-");
		await Bun.write(directory.join("fixture-dir", "sample.txt"), "file");
		const { composer } = commandComposer([], directory.path());
		type(composer, input);
		await offered(composer, value);
		const rows = (commands: boolean, suggestions: boolean) => {
			composer.setPopupSettings({
				commands,
				suggestions,
				contextual: false,
				referenceStyle: "compact",
				fill: false,
			});
			return popupRows(composer, 80);
		};
		const inline = rows(false, false);
		expect(inline.join("\n")).toContain("fixture-dir/");
		expect(rows(true, false)).toEqual(inline);
		expect(rows(false, true)).toHaveLength(inline.length + 2);
	});

	test("floats home path suggestions after prose only when suggestion overlays are enabled", async () => {
		const provider = prompt();
		const composer = new Composer({
			autocomplete: {
				async getSuggestions(lines, line, col) {
					return lines[line]?.slice(0, col).endsWith(" ~/")
						? { prefix: "~/", items: [{ value: "~/sample/" }], fileList: true }
						: null;
				},
				applyCompletion: provider.applyCompletion.bind(provider),
			},
		});
		type(composer, "see ~/");
		type(composer, "\t");
		await offered(composer, "~/sample/");
		const rows = (suggestions: boolean) => {
			composer.setPopupSettings({
				commands: false,
				suggestions,
				contextual: false,
				referenceStyle: "compact",
				fill: false,
			});
			return popupRows(composer, 80);
		};
		const inline = rows(false);
		expect(inline.join("\n")).toContain("~/sample/");
		expect(rows(true)).toHaveLength(inline.length + 2);
	});

	test("inserts an absolute path without submitting, both at the start and after command or prose", async () => {
		using directory = TempDir.createSync("omp-composer-absolute-");
		const target = path.join(directory.path(), "sample.txt").replaceAll("\\", "/");
		const subdir = path.join(directory.path(), "subdir").replaceAll("\\", "/");
		await Bun.write(target, "file");
		await Bun.write(path.join(subdir, "child.txt"), "file");
		const { composer, submitted } = commandComposer([{ name: "move", allowArgs: true }], directory.path());
		for (const { lead, prefix, row } of [
			{ lead: "  ", prefix: target.slice(0, -4), row: target },
			{ lead: "prose ", prefix: target.slice(0, -4), row: target },
			{ lead: "/move ", prefix: subdir, row: `${subdir}/` },
		]) {
			composer.setText(lead + prefix);
			type(composer, "\t");
			await offered(composer, row);
			type(composer, "\r");
			expect(composer.text()).toBe(lead + row);
			await settle();
			expect(composer.completing()).toBe(false);
			expect(submitted).toEqual([]);
		}
		type(composer, "\r");
		expect(submitted).toEqual([`/move ${subdir}/`]);
	});

	test.each(["\t", "\r"])("continues into the child rows of an @ directory on %j", async accept => {
		using directory = TempDir.createSync("omp-composer-at-directory-");
		await Bun.write(directory.join("packages", "nested.txt"), "file");
		const { composer, submitted } = commandComposer([], directory.path());
		composer.setText("@pack");
		type(composer, "\t");
		await offered(composer, "@packages/");
		expect(composer.text()).toBe("@pack");
		type(composer, accept);
		expect(composer.text()).toBe("@packages/");
		await offered(composer, "@packages/nested.txt");
		expect(submitted).toEqual([]);
	});

	test.each([
		{ action: "backward word cut", sequence: ["\x17"], wanted: "/todo " },
		{ action: "line cut", sequence: ["\x15"], wanted: "" },
		{ action: "Alt+Backspace", sequence: ["\x1b\x7f"], wanted: "/todo " },
		{ action: "forward then backward cut", sequence: ["\x1bd", "\x17"], wanted: "/todo " },
		{ action: "yank", sequence: ["\x19"], wanted: "/todo sunder review " },
	])("keeps the edited draft when Tab follows $action during a completion", async ({ action, sequence, wanted }) => {
		const { composer, submitted } = commandComposer([
			{ name: "todo", getArgumentCompletions: buildArgumentCompletions([{ name: "start", description: "Start" }]) },
		]);
		if (action === "yank") {
			composer.setText("under review ");
			sendKey(composer.node, composer.field, key("\x15"));
		}
		if (action === "forward then backward cut") {
			composer.setText("/todo tart");
			composer.setCursor("/todo ".length);
			type(composer, "s");
		} else type(composer, "/todo s");
		await offered(composer, "start ");
		for (const raw of sequence) sendKey(composer.node, composer.field, key(raw));
		type(composer, "\t");
		expect(composer.text()).toBe(wanted);
		expect(submitted).toEqual([]);
		await settle();
	});

	test("submits remaining prose when Enter follows removal of a forced file prefix", async () => {
		using directory = TempDir.createSync("omp-composer-cut-file-");
		await Bun.write(directory.join("temp-file.txt"), "file");
		const { composer, submitted } = commandComposer([], directory.path());
		type(composer, "hello temp\t");
		await offered(composer, "temp-file.txt");
		type(composer, "\x17\r");
		expect(submitted).toEqual(["hello"]);
	});

	test.each([
		{ action: "left", raw: "\x1b[D", wanted: "nice :D" },
		{ action: "Home", raw: "\x1b[H", wanted: "nice :D" },
		{ action: "start of line", raw: "\x01", wanted: "nice :D" },
		{ action: "Shift+Enter", raw: "\x1b[13;2u", wanted: "nice :D\n" },
		{ action: "Ctrl+Enter", raw: "\x1b[13;5u", wanted: "nice :D\n" },
		{ action: "Alt+Enter", raw: "\x1b\r", wanted: "nice :D\n" },
	])("leaves emoji completion without accepting it on $action", async ({ raw, wanted }) => {
		const { composer, submitted } = commandComposer([]);
		type(composer, "nice :D");
		await offered(composer, "😃");
		sendKey(composer.node, composer.field, key(raw));
		expect(composer.completing()).toBe(false);
		expect(composer.text()).toBe(wanted);
		type(composer, "\r");
		expect(submitted).toEqual(["nice :D"]);
	});

	test.each(["end", "middle"])("uses Right as completion only at the end of the line (%s)", async at => {
		const { composer, submitted } = commandComposer([]);
		if (at === "middle") {
			composer.setText("nice : suffix");
			composer.setCursor("nice :".length);
			type(composer, "D");
		} else type(composer, "nice :D");
		await offered(composer, "😃");
		sendKey(composer.node, composer.field, key("\x1b[C"));
		expect(composer.text()).toBe(at === "end" ? "nice 😃" : "nice :D suffix");
		expect(composer.cursor()).toBe(at === "end" ? "nice 😃".length : "nice :D ".length);
		expect(composer.completing()).toBe(false);
		expect(submitted).toEqual([]);
	});

	test("probes a previously empty argument source again when the next separator is typed", async () => {
		const { composer } = commandComposer([
			{
				name: "scope",
				getArgumentCompletions: text => (text === "all " ? [{ value: "all visible", label: "Visible" }] : null),
			},
		]);
		type(composer, "/scope all");
		await settle();
		expect(composer.completing()).toBe(false);
		type(composer, " ");
		await offered(composer, "all visible");
		type(composer, "\t");
		expect(composer.text()).toBe("/scope all visible");
	});

	test("coalesces consecutive edits, publishes partial proposals and discards retired results", async () => {
		const provider = prompt();
		const queries: string[] = [];
		const release = Promise.withResolvers<void>();
		const composer = new Composer({
			autocomplete: {
				async getSuggestions(lines, line, col, signal, onPartial) {
					const query = lines[line]!.slice(0, col);
					queries.push(query);
					const result = await provider.getSuggestions(lines, line, col, signal);
					if (query !== ":jo" || !result) return result;
					onPartial?.({ ...result, items: result.items.slice(0, 1) });
					await release.promise;
					// An extension might not observe abort until its work finishes.
					onPartial?.(result);
					return result;
				},
				applyCompletion: provider.applyCompletion.bind(provider),
			},
		});
		type(composer, ":jo");
		const forJo = await provider.getSuggestions([":jo"], 0, 3);
		await offered(composer, forJo!.items[0]!.value);
		expect(queries).toEqual([":jo"]);
		type(composer, " ");
		release.resolve();
		await settle();
		expect(composer.completing()).toBe(false);
		expect(queries).toEqual([":jo"]);
	});

	test.each(["navigate", "clear"])("does not resurrect pending argument rows after %s", async leave => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const composer = new Composer({
			autocomplete: prompt([
				{
					name: "switch",
					async getArgumentCompletions(prefix) {
						started.resolve();
						await release.promise;
						return listArgs(prefix);
					},
				},
			]),
		});
		type(composer, "/switch l");
		await started.promise;
		if (leave === "clear") composer.clearDraft({ recall: false });
		else sendKey(composer.node, composer.field, key("\x1b[D"));
		release.resolve();
		await settle();
		expect(composer.completing()).toBe(false);
	});

	test.each([
		"",
		"plain",
		"two words",
		":",
		"note:joy",
		"x@y",
		"math^two",
		"x/y",
		"@one ",
		"#one two",
		"skill:",
		'said "hello there',
	])("does not probe completion sources on %p (empty text, finished tokens, unrelated prose)", before => {
		expect(inCompletionContext(before, [before], 0)).toBe(false);
	});
});
