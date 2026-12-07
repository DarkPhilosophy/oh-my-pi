import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import * as path from "node:path";
import { CombinedAutocompleteProvider } from "@oh-my-pi/pi-coding-agent/autocomplete/autocomplete";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { importRoomKey } from "@oh-my-pi/pi-coding-agent/collab/crypto";
import { COLLAB_PROTO, type CollabFrame, parseCollabLink } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import * as registry from "@oh-my-pi/pi-coding-agent/collab/registry";
import { CollabSocket } from "@oh-my-pi/pi-coding-agent/collab/relay-client";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { KeybindingsManager } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as pluginHelpers from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { clearOmpExtensionCliRoots } from "@oh-my-pi/pi-coding-agent/discovery/omp-extension-roots";
import { runRootCommand } from "@oh-my-pi/pi-coding-agent/main";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { beginStartupComposer } from "@oh-my-pi/pi-coding-agent/modes/startup-composer";
import {
	applyStartupComposerPreferences,
	type ComposerLease,
	stopPendingStartupComposer,
	takeStartupComposerLease,
} from "@oh-my-pi/pi-coding-agent/modes/startup-frame";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { cfgDefaultThinkingLevel, cfgTierOpenai } from "@oh-my-pi/pi-coding-agent/session/settings";
import { batch, isSettled, jsx, signal } from "@oh-my-pi/pi-tui";
import { encodeTsp, encodeTspJson } from "@oh-my-pi/pi-tui/native/apc";
import { memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
import { getProjectDir, isInteractiveHost, setInteractiveHost, setProjectDir } from "@oh-my-pi/pi-utils";
import { FakeTern } from "../../tui/test/native/fake-tern";
import * as startupCache from "../src/modes/interactive/startup-cache";
import type { StartupPreferences } from "../src/modes/interactive/startup-cache";
import type { StatusPrediction } from "../src/modes/interactive/status-prediction";
import { initTheme } from "../src/ui/theme/service";
import { installInMemoryRelay, uninstallInMemoryRelay } from "./collab/helpers/in-memory-relay";
import { createModeTerminal, type ModeTerminal } from "./helpers/mode-terminal";
import { assistantMsg, createTestSession, userMsg } from "./utilities";

import {
	cfgAutocompleteMaxVisible,
	cfgComposerShape,
	cfgMarketplaceAutoUpdate,
	cfgStartupChangelogMode,
	cfgStartupCheckUpdate,
	cfgStartupQuiet,
	cfgStartupSetupWizard,
	cfgStartupShowSplash,
	cfgTuiImeSafeCursor,
	cfgTuiResizeScrollback,
	cfgTuiScreen,
	cfgTuiVimMode,
} from "@oh-my-pi/pi-coding-agent/modes/settings";

let savedInteractiveHost: boolean;
beforeEach(() => {
	savedInteractiveHost = isInteractiveHost();
});

// `runRootCommand` registers the CLI's extension roots (`--no-extensions` → explicit-only) process-wide.
afterEach(() => {
	clearOmpExtensionCliRoots();
	setInteractiveHost(savedInteractiveHost);
});

it("replays a redraw requested while the terminal is suspended before resuming the same composer", async () => {
	await initTheme();
	const term = createModeTerminal({ columns: 70, rows: 12 });
	const { shell, composer } = term.frame;
	const content = signal("RECEIPT BEFORE EDITOR");
	try {
		await term.start();
		const receipt = shell.transcript.append(() => jsx("text", { text: content }));
		shell.transcript.settle(receipt);
		const later = shell.transcript.append(() =>
			jsx("rows", { lines: Array.from({ length: 20 }, (_, row) => `SUBSEQUENT_${row}`) }),
		);
		shell.transcript.settle(later);
		composer.setText("unfinished draft");
		const host = shell.host!;
		host.renderNow();
		expect(term.scrollback().some(row => row.includes(content.peek()))).toBe(true);

		await host.suspend(async () => {
			content.set("RECEIPT AFTER EDITOR");
			host.replayHistory();
		});

		const visible = term.text();
		expect(visible).not.toContain("RECEIPT BEFORE EDITOR");
		expect(visible.match(/RECEIPT AFTER EDITOR/g)).toHaveLength(1);
		expect([...visible.matchAll(/SUBSEQUENT_\d+/g)].map(match => match[0])).toEqual(
			Array.from({ length: 20 }, (_, row) => `SUBSEQUENT_${row}`),
		);
		expect(term.screen().join("\n")).toContain("unfinished draft");
		expect(shell.focused()).toBe(composer.field);
	} finally {
		await shell.stop();
		term.dispose();
	}
});

describe("guarded prepaint shutdown", () => {
	it.each([
		{ key: "Ctrl+C", input: "\x03", code: 130 },
		{ key: "Ctrl+D", input: "\x04", code: 0 },
	])("restores the terminal and exits on $key while an extension is loading", async ({ input, code }) => {
		const child = Bun.spawn(
			[
				process.execPath,
				"-e",
				`import * as fs from "node:fs";
				import { withHostGuard, ExtensionExitError } from "@oh-my-pi/pi-coding-agent/extensibility/utils";
				import { beginStartupComposer } from "@oh-my-pi/pi-coding-agent/modes/startup-composer";
				import { takeStartupComposerLease } from "@oh-my-pi/pi-coding-agent/modes/startup-frame";
				import { memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
				const term = memoryTerminal({ columns: 80, rows: 24 });
				beginStartupComposer({ driver: term.options, cache: false });
				await takeStartupComposerLease().ready;
				if (!term.options.stdin.isRaw) throw new Error("prepaint did not claim the terminal");
				process.on("exit", () => fs.writeSync(1, JSON.stringify({ raw: term.options.stdin.isRaw })));
				await withHostGuard(async () => {
					try { process.exit(99); } catch (error) { if (!(error instanceof ExtensionExitError)) throw error; }
					term.feed(${JSON.stringify(input)});
				});
				throw new Error("startup interrupt did not exit");`,
			],
			{ stdin: "ignore", stdout: "pipe", stderr: "pipe" },
		);
		const [status, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		expect(status, stderr).toBe(code);
		expect(JSON.parse(stdout)).toEqual({ raw: false });
	});
});

describe("outer startup collaboration gate", () => {
	it.each(["completes", "fails"] as const)("keeps guest mutations gated until outer startup %s", async result => {
		const originalProject = getProjectDir();
		const originalIsTTY = process.stdin.isTTY;
		resetSettingsForTest();
		await initTheme();
		const testSession = await createTestSession({
			inMemory: true,
			settingsOverrides: {
				"collab.autoStart": "control",
				"collab.relayUrl": "ws://localhost:8788",
				"collab.webUrl": "https://collab.example",
			},
		});
		setProjectDir(testSession.tempDir);
		const activeSettings = await Settings.init({ inMemory: true, cwd: testSession.tempDir });
		for (const flag of [cfgStartupCheckUpdate, cfgStartupSetupWizard, cfgStartupShowSplash])
			flag.override(activeSettings, false);
		cfgStartupChangelogMode.override(activeSettings, "hidden");
		cfgMarketplaceAutoUpdate.override(activeSettings, "off");
		installInMemoryRelay();
		const publish = registry.publishCollabHost;
		vi.spyOn(registry, "publishCollabHost").mockImplementation((source, options) =>
			publish(source, { ...options, dir: testSession.tempDir }),
		);
		vi.spyOn(ModelRegistry.prototype, "refreshInBackground").mockImplementation(() => { });
		vi.spyOn(pluginHelpers, "preloadPluginRoots").mockResolvedValue(undefined);
		const enteredReplay = Promise.withResolvers<InteractiveMode>();
		const releaseReplay = Promise.withResolvers<void>();
		const enteredCleanup = Promise.withResolvers<void>();
		const releaseCleanup = Promise.withResolvers<void>();
		const startupFailure = new Error("initial replay failed");
		const finished = new Error("finished observing startup");
		const renderInitialMessages = InteractiveMode.prototype.renderInitialMessages;
		vi.spyOn(InteractiveMode.prototype, "renderInitialMessages").mockImplementation(async function(
			this: InteractiveMode,
			options,
		) {
			await renderInitialMessages.call(this, options);
			enteredReplay.resolve(this);
			await releaseReplay.promise;
			if (result === "fails") throw startupFailure;
		});
		vi.spyOn(InteractiveMode.prototype, "getUserInput").mockRejectedValue(finished);
		type GuestOutcome = "refused" | "prompt" | "abort" | "agent";
		let outcome = Promise.withResolvers<GuestOutcome>();
		vi.spyOn(testSession.session, "prompt").mockResolvedValue(true);
		const prompt = vi.spyOn(testSession.session, "promptCustomMessage").mockImplementation(async () => {
			outcome.resolve("prompt");
			return true;
		});
		const abort = vi.spyOn(testSession.session, "abort").mockImplementation(async () => {
			outcome.resolve("abort");
		});
		const ensureLive = vi.spyOn(AgentLifecycleManager.global(), "ensureLive").mockImplementation(async () => {
			outcome.resolve("agent");
			return testSession.session;
		});
		Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
		const authStorage = await AuthStorage.create(path.join(testSession.tempDir, "startup-auth.db"));
		beginStartupComposer({
			driver: memoryTerminal({ columns: 80, rows: 24 }).options,
			version: "test",
			cache: false,
		});
		const rawArgs = ["--no-session", "--no-extensions", "--no-skills", "--no-rules", "--no-tools", "--no-lsp"];
		const running = runRootCommand(parseArgs(rawArgs), rawArgs, {
			settings: activeSettings,
			discoverAuthStorage: async () => authStorage,
			createAgentSession: async options => {
				if (!options?.preloadedExtensions || !options.eventBus) throw new Error("Missing startup context");
				await options.sessionManager?.close();
				return {
					session: testSession.session,
					setToolUIContext: () => { },
					extensionsResult: options.preloadedExtensions,
					eventBus: options.eventBus,
				};
			},
		}).then(
			() => undefined,
			error => error,
		);
		let mode: InteractiveMode | undefined;
		let writer: CollabSocket | undefined;
		try {
			mode = await Promise.race([
				enteredReplay.promise,
				running.then(error => {
					throw error ?? new Error("startup exited before replay");
				}),
			]);
			await mode.collabController.idle();
			const host = mode.collabHost;
			if (!host) throw new Error("early startup room missing");
			expect(await registry.listCollabHosts({ dir: testSession.tempDir })).toMatchObject([{ access: "control" }]);
			const link = parseCollabLink(host.link);
			if ("error" in link) throw new Error(link.error);
			const welcomed = Promise.withResolvers<boolean>();
			const asked = Promise.withResolvers<number>();
			writer = new CollabSocket({ wsUrl: link.wsUrl, role: "guest", key: await importRoomKey(link.key) });
			writer.onFrame = frame => {
				if (frame.t === "welcome") welcomed.resolve(frame.readOnly === true);
				if (frame.t === "error") outcome.resolve("refused");
				if (frame.t === "ui-request") asked.resolve(frame.request.reqId);
			};
			const guest = writer;
			guest.onOpen = () =>
				guest.send({
					t: "hello",
					proto: COLLAB_PROTO,
					name: "writer",
					writeToken: link.writeToken ? Buffer.from(link.writeToken).toString("base64url") : undefined,
				});
			guest.connect();
			expect(await welcomed.promise).toBe(false);
			const mutations: CollabFrame[] = [
				{ t: "prompt", text: "during replay" },
				{ t: "abort" },
				{ t: "agent-cmd", cmd: "chat", agentId: "startup-agent", text: "during replay" },
			];
			for (const frame of mutations) {
				outcome = Promise.withResolvers<GuestOutcome>();
				guest.send(frame);
				expect(await outcome.promise).toBe("refused");
			}
			expect(prompt).not.toHaveBeenCalled();
			expect(abort).not.toHaveBeenCalled();
			expect(ensureLive).not.toHaveBeenCalled();
			const answer = host.requestGuestUi({ kind: "select", title: "Startup question", options: ["Yes", "No"] });
			if (!answer) throw new Error("startup dialog unavailable");
			guest.send({ t: "ui-response", reqId: await asked.promise, value: "Yes" });
			expect(await answer).toEqual({ kind: "answered", value: "Yes" });

			if (result === "fails") {
				const shutdown = mode.collabController.shutdown.bind(mode.collabController);
				vi.spyOn(mode.collabController, "shutdown").mockImplementation(async reason => {
					enteredCleanup.resolve();
					await releaseCleanup.promise;
					await shutdown(reason);
				});
			}
			releaseReplay.resolve();
			if (result === "fails") {
				await enteredCleanup.promise;
				outcome = Promise.withResolvers<GuestOutcome>();
				guest.send({ t: "prompt", text: "during failure cleanup" });
				expect(await outcome.promise).toBe("refused");
				expect(prompt).not.toHaveBeenCalled();
				releaseCleanup.resolve();
				expect(await running).toBe(startupFailure);
				expect(await registry.listCollabHosts({ dir: testSession.tempDir })).toEqual([]);
			} else {
				expect(await running).toBe(finished);
				outcome = Promise.withResolvers<GuestOutcome>();
				guest.send({ t: "prompt", text: "after startup" });
				expect(await outcome.promise).toBe("prompt");
				expect(prompt).toHaveBeenCalledWith(
					expect.objectContaining({ content: "after startup", attribution: "user" }),
					expect.objectContaining({ streamingBehavior: "steer" }),
				);
			}
		} finally {
			releaseReplay.resolve();
			releaseCleanup.resolve();
			await running;
			writer?.close();
			await mode?.collabController.shutdown("test cleanup");
			mode?.stop();
			stopPendingStartupComposer();
			vi.restoreAllMocks();
			uninstallInMemoryRelay();
			authStorage.close();
			// setProjectDir chdir'd into tempDir; Windows cannot delete the process cwd.
			setProjectDir(originalProject);
			await testSession.cleanup();
			resetSettingsForTest();
			Object.defineProperty(process.stdin, "isTTY", { value: originalIsTTY, configurable: true });
		}
	});
});

describe("startup prepaint frame", () => {
	let settings: Settings;
	let config: StartupPreferences;
	let term: ModeTerminal;
	let exit: Mock<(code: number) => void>;
	let cleanup: (() => Promise<void>) | undefined;
	let mode: InteractiveMode | undefined;

	beforeEach(async () => {
		resetSettingsForTest();
		initTheme();
		settings = await Settings.init({ inMemory: true });
		config = {
			quiet: cfgStartupQuiet.get(settings),
			composerShape: cfgComposerShape.get(settings),
			resizeScrollback: cfgTuiResizeScrollback.get(settings),
			autocompleteMaxVisible: cfgAutocompleteMaxVisible.get(settings),
			vim: cfgTuiVimMode.get(settings),
			imeSafeCursor: cfgTuiImeSafeCursor.get(settings),
			screen: cfgTuiScreen.get(settings),
		};
	});

	afterEach(async () => {
		stopPendingStartupComposer();
		mode?.stop();
		await mode?.shell.stop();
		mode = undefined;
		await cleanup?.();
		cleanup = undefined;
		vi.restoreAllMocks();
		term?.dispose();
		resetSettingsForTest();
	});

	it.each(["normal", "expanded", "varied", "flush"])(
		"preserves streamed fenced-code history through %s finalization",
		async flavor => {
			const lease = await prepaint({ columns: 60, rows: 12, preferences: { quiet: true } });
			const testSession = await createTestSession({ inMemory: true, settingsOverrides: { "startup.quiet": true } });
			const mode = adoptSession(lease, testSession.session);
			try {
				await mode.init({ suppressWelcomeIntro: true });
				const message = mode.presentAssistant();
				const markers = Array.from({ length: 30 }, (_, i) => `MARKER_${String(i + 1).padStart(2, "0")}`);
				const seen = (): string[] => term.text().match(/MARKER_\d{2}/g) ?? [];
				const paint = (text: string, finalized = false) => {
					batch(() => {
						message.message.set(assistantMsg(text));
						message.transient.set(!finalized);
						message.finalized.set(finalized);
					});
					mode.shell.host?.renderNow();
				};
				const expand = flavor === "expanded" || flavor === "varied";
				if (expand)
					mode.composer.setAutocomplete(
						new CombinedAutocompleteProvider(
							Array.from({ length: 12 }, (_, i) => ({ name: `stream-command-${i}` })),
							testSession.tempDir,
						),
					);
				const suggest = () => term.screen().some(row => row.includes("stream-command-"));
				let text = "```text\n";
				const clearCount = () => term.memory.output.join("").split("\x1b[3J").length - 1;
				const initialClears = clearCount();
				for (const [index, marker] of markers.entries()) {
					if (expand && index === 9) {
						term.type("/");
						await term.waitFor(suggest, 1_500);
					}
					const suffix = flavor === "varied" ? "Șir cu diacritice ".repeat((index % 3) + 1) : "x".repeat(42);
					text += `${marker} ${suffix}\n`;
					paint(text);
					const expected = markers.slice(0, index + 1);
					const actual = seen();
					expect(actual).toEqual(expected.filter(marker => actual.includes(marker)));
					if (!expand || index < 9) expect(actual).toEqual(expected);
				}
				expect(clearCount()).toBe(initialClears);
				if (!expand) expect(term.scrollback().some(row => row.includes(markers[0]!))).toBe(true);
				text += "```\n\nFinished.";
				paint(text);
				paint(text, true);
				expect(clearCount()).toBe(initialClears + 1);
				if (flavor === "flush") await mode.shell.stop();
				else {
					if (expand) {
						term.press("backspace");
						await term.waitFor(() => mode.composer.text() === "" && !suggest());
					}
					await term.settle();
					const viewport = term.screen();
					const { y: cursorRow } = term.engine.cursor;
					const finalRow = viewport.findIndex(row => row.includes("Finished."));
					expect(finalRow).toBeGreaterThanOrEqual(0);
					expect(cursorRow).toBeGreaterThan(finalRow);
					if (expand) {
						for (let cycle = 0; cycle < 3; cycle++) {
							term.type("/");
							await term.waitFor(suggest, 1_500);
							const actual = seen();
							expect(actual).toEqual(markers.filter(marker => actual.includes(marker)));
							term.press("backspace");
							await term.waitFor(() => mode.composer.text() === "" && !suggest(), 1_500);
							expect(term.screen()).toEqual(viewport);
							expect(seen()).toEqual(markers);
							expect(term.engine.cursor.y).toBe(cursorRow);
						}
					}
				}
				expect(seen()).toEqual(markers);
				expect(term.text()).not.toContain("```text");
			} finally {
				mode.stop();
				await mode.shell.stop();
				await testSession.cleanup();
			}
		},
	);

	it("keeps every transcript row when an ask folds, reopens and submits at 112×54", async () => {
		const lease = await prepaint({ columns: 112, rows: 54, preferences: { quiet: true } });
		const testSession = await createTestSession({ inMemory: true, settingsOverrides: { "startup.quiet": true } });
		const mode = adoptSession(lease, testSession.session);
		const abort = new AbortController();
		try {
			await mode.init({ suppressWelcomeIntro: true });
			const rows = Array.from({ length: 83 }, (_, index) => `ASK_TRANSCRIPT_${index}`);
			const { shell } = mode;
			shell.transcript.settle(shell.transcript.append(() => jsx("rows", { lines: rows })));
			await term.waitFor(screen => screen.some(row => row.includes(rows.at(-1)!)), 2000);
			expect(term.scrollback()).toContain(rows[0]!);
			const reachable = () => Array.from(term.text().matchAll(/\bASK_TRANSCRIPT_\d+\b/g), match => match[0]);
			expect(reachable()).toEqual(rows);
			const mark = term.memory.output.length;
			const question = "Approve this section and the complete design for writing the spec?";
			const ask = mode.getToolUIContext()?.askDialog;
			if (!ask) throw new Error("Expected the initialized local ask surface");
			const pending = ask(
				[{ id: "approve", question, options: [{ label: "Approve" }, { label: "Revise" }] }],
				{ signal: abort.signal },
			);
			const questionShown = (screen: string[]) =>
				screen.some(row => row.includes(question) && !row.includes("Ask hidden"));
			await term.waitFor(questionShown, 2000);
			expect(reachable()).toEqual(rows);
			term.press("alt+h");
			await term.waitFor(screen => screen.some(row => row.includes("Ask hidden")), 2000);
			expect(reachable()).toEqual(rows);
			term.press("alt+h");
			await term.waitFor(questionShown, 2000);
			expect(reachable()).toEqual(rows);
			term.press("enter");
			await term.waitFor(screen => !questionShown(screen), 2000);
			expect(await pending).toMatchObject({
				kind: "submit",
				results: [{ id: "approve", selectedOptions: ["Approve"] }],
			});
			term.type("draft after ask");
			await term.waitFor(screen => screen.some(row => row.includes("draft after ask")), 2000);
			expect(reachable()).toEqual(rows);
			expect(term.memory.output.slice(mark).join("")).not.toContain("\x1b[3J");
		} finally {
			abort.abort();
			mode.stop();
			await mode.shell.stop();
			await testSession.cleanup();
		}
	});

	it.each([false, true])("publishes finished streaming table rows once (preceding table=%s)", async earlier => {
		const lease = await prepaint({ columns: 64, rows: 15, preferences: { quiet: true } });
		const testSession = await createTestSession({ inMemory: true, settingsOverrides: { "startup.quiet": true } });
		const mode = adoptSession(lease, testSession.session);
		try {
			await mode.init({ suppressWelcomeIntro: true });
			const message = mode.presentAssistant();
			const head = "| Key | Value |\n|---|---|\n";
			const prefix = earlier ? `${head}| A much wider first column | earlier |\n\n## Results\n` : "  ## Results\n";
			const markers = Array.from({ length: 28 }, (_, i) => `CELL_${String(i).padStart(2, "0")}`);
			const rows = markers.map((marker, i) => `| ${marker} | ${"wide value ".repeat(1 + Math.floor(i / 4))} |\n`);
			const seen = (text: string): string[] => text.match(/CELL_\d{2}/g) ?? [];
			const paint = (text: string, finalized = false) => {
				batch(() => {
					message.message.set(assistantMsg(text));
					message.transient.set(!finalized);
					message.finalized.set(finalized);
				});
				mode.shell.host?.renderNow();
			};
			const clears = () => term.memory.output.join("").split("\x1b[3J").length;
			const before = clears();
			let reached: string[] = [];
			for (let i = 1; i <= rows.length; i++) {
				paint(`${prefix}${head}${rows.slice(0, i).join("")}| PARTIAL`);
				const current = seen(term.text());
				expect(current.slice(0, reached.length)).toEqual(reached);
				reached = current;
			}
			expect(seen(term.scrollback().join("\n"))).toContain(markers[0]!);
			expect(term.scrollback().join("\n")).not.toContain("PARTIAL");
			paint(`${prefix}${head}${rows.join("").trimEnd()}`, true);
			await term.settle();
			expect(seen(term.text())).toEqual(markers);
			expect(clears()).toBe(before);
			const all = term.text().split("\n");
			const afterHeading = all.slice(all.findIndex(row => row.includes("Results")));
			const grid = afterHeading.filter(row => /^\s*[│├┌└]/.test(row));
			expect(new Set(grid.map(row => row.trimEnd().length)).size).toBe(1);
		} finally {
			mode.stop();
			await mode.shell.stop();
			await testSession.cleanup();
		}
	});

	it.each([
		{ configured: "priority", sessionFast: false, cachedTier: "priority", explicitThinking: true },
		{ configured: "none", sessionFast: true, cachedTier: undefined, explicitThinking: false },
	] as const)(
		"prepaints the configured default and tier.openai=$configured, not a session-only model or /fast toggle",
		async ({ configured, sessionFast, cachedTier, explicitThinking }) => {
			const testSession = await createTestSession({ settingsOverrides: { "startup.quiet": true } });
			const { session, sessionManager, tempDir } = testSession;
			const cache = startupCache.StartupCache.open(path.join(tempDir, "composer.db"));
			vi.spyOn(startupCache, "sharedStartupCache").mockReturnValue(cache);
			let mode: InteractiveMode | undefined;
			try {
				const anthropic = session.model;
				const openai = getBundledModel("openai", "gpt-5.2");
				if (!anthropic || !openai) throw new Error("Bundled test models missing");
				const selector = `${openai.provider}/${openai.id}`;
				session.settings.setProjectModelRole("default", explicitThinking ? `${selector}:high` : selector);
				cfgDefaultThinkingLevel.set(session.settings, "auto");
				vi.spyOn(session.modelRegistry, "hasConfiguredAuth").mockReturnValue(true);
				vi.spyOn(session.modelRegistry, "getAvailable").mockReturnValue([openai, anthropic]);
				cfgTierOpenai.set(session.settings, configured);
				await session.setModel(openai);
				session.setFastMode(sessionFast);
				expect(session.isFastModeActive()).toBe(sessionFast);
				const cwd = sessionManager.getCwd();
				mode = adoptSession(await prepaint({ cwd }), session);
				const startupRan = Promise.withResolvers<void>();
				vi.spyOn(session, "prewarmModelConnection").mockImplementation(() => startupRan.resolve());
				await mode.init({ suppressWelcomeIntro: true });
				await startupRan.promise;
				const initial = cache.read(cwd).status?.facts;
				expect(initial).toMatchObject({
					model: { id: openai.id },
					autoThinking: !explicitThinking,
				});
				expect(initial?.fastTier).toBe(cachedTier);
				if (explicitThinking) expect(initial?.thinkingLevel).toBe("high");
				expect(cache.read(path.join(tempDir, "another-project")).status).toBeUndefined();
				await session.setModelTemporary(anthropic);
				mode.statusLine.refresh();
				expect(cache.read(cwd).status?.facts).toEqual(initial);
				mode.stop();
				await mode.shell.stop();
				term.dispose();
				const next = await prepaint({ cwd, cache: true, columns: 120 });
				try {
					await term.waitFor(rows => rows.some(row => row.includes(openai.name ?? openai.id)));
				} finally {
					await next.frame.shell.stop();
				}
			} finally {
				mode?.stop();
				await mode?.shell.stop();
				cache.close();
				await testSession.cleanup();
			}
		},
	);

	/** Start the prepaint frame on an in-memory terminal (`columns`×`rows`) and take its lease. */
	async function prepaint(
		options: {
			columns?: number;
			rows?: number;
			version?: string;
			cwd?: string;
			cache?: boolean;
			preferences?: Partial<StartupPreferences>;
			status?: StatusPrediction;
			/** Answer the TSP hello: the frame renders natively, as under Tern. */
			tern?: boolean;
		} = {},
	): Promise<ComposerLease> {
		term = createModeTerminal({ columns: options.columns ?? 100, rows: options.rows ?? 32 });
		exit = vi.fn();
		beginStartupComposer({
			driver: options.tern ? { ...term.memory.options, env: { PI_TUI_NATIVE: "1" } } : term.memory.options,
			version: options.version ?? "test",
			cwd: options.cwd,
			cache: options.cache ?? false,
			exit,
			preferences: { ...config, ...options.preferences },
			...(options.status ? { status: options.status } : {}),
		});
		const lease = takeStartupComposerLease();
		if (!lease) throw new Error("no prepaint lease");
		if (options.tern) term.feed('\x1b_tsp;r;{"r":"hello","v":1,"term":"tern","kinds":[]}\x1b\\');
		await lease.ready;
		await term.settle();
		return lease;
	}

	function adoptSession(lease: ComposerLease, session: AgentSession, version = "test"): InteractiveMode {
		const adopted = new InteractiveMode(session, version, undefined, undefined, undefined, undefined, lease.frame);
		lease.adopt();
		return adopted;
	}

	async function adopt(lease: ComposerLease, options: Parameters<typeof createTestSession>[0] = {}, version = "test") {
		const fixture = await createTestSession({ inMemory: true, ...options });
		cleanup = fixture.cleanup;
		mode = adoptSession(lease, fixture.session, version);
		return { ...fixture, mode };
	}

	const screen = (): string => term.screen().join("\n");

	it("holds Enter until adoption and keeps the live draft and terminal while applying final preferences", async () => {
		const lease = await prepaint();
		const startupHost = lease.frame.shell.host;
		term.type("alpha");
		term.press("enter");
		await term.waitFor(() => lease.frame.composer.text() === "alpha");
		await term.settle();
		expect(lease.frame.composer.text()).toBe("alpha");

		const { mode } = await adopt(lease);
		term.type(" beta");
		await term.waitFor(() => mode.composer.text() === "alpha beta");
		expect(mode.composer).toBe(lease.frame.composer);
		expect(mode.shell.host).toBe(startupHost);
	});

	it("accepts native edits during prepaint while gating atomic Send until the live composer is ready", async () => {
		const peer = new FakeTern({ features: ["edit", "send", "settle"] });
		const pty = memoryTerminal({
			columns: peer.columns,
			rows: peer.rows,
			env: { TERM_PROGRAM: "tern" },
			onWrite(data) {
				if (data.includes("\x1b_tsp;")) {
					peer.writeRaw(data);
					queueMicrotask(() => peer.pump());
				}
			},
		});
		const off = peer.onInput(event => {
			if (event.type === "tsp" && (event.verb === "r" || event.verb === "e"))
				pty.feed(encodeTsp(event.verb, event.body, event.params));
		});
		const testSession = await createTestSession({ inMemory: true });
		beginStartupComposer({ driver: pty.options, cache: false, preferences: { ...config, quiet: true } });
		const lease = takeStartupComposerLease()!;
		let mode: InteractiveMode | undefined;
		try {
			await lease.ready;
			const { sf } = peer.frames[0]!;
			const field = () => [...peer.doc(sf).nodes.values()].find(node => node.k === "editor")!;
			const id = field().id;
			const text = "draft ș😀";
			expect(field().p.sendable).toBe(false);
			pty.feed(encodeTspJson("e", { ev: "edit", sf, id, from: 0, to: 0, len: 0, cursor: text.length, text }));
			pty.feed(encodeTspJson("e", { ev: "send", sf, id, text }));
			lease.frame.shell.host?.renderNow();
			expect(field().p).toMatchObject({ text, cursor: text.length, sendable: false });

			mode = adoptSession(lease, testSession.session);
			await mode.init({ suppressWelcomeIntro: true });
			mode.shell.host?.renderNow();
			expect(field().id).toBe(id);
			expect(field().p).toMatchObject({ text, sendable: true });
			const submitted: string[] = [];
			mode.composer.onSubmit = value => {
				submitted.push(value);
			};
			pty.feed(encodeTspJson("e", { ev: "send", sf, id, text }));
			expect(submitted).toEqual([text]);
			expect(peer.errors).toEqual([]);
		} finally {
			mode?.stop();
			await lease.frame.shell.stop();
			off();
			await testSession.cleanup();
		}
	});

	it("keeps the welcome model live above a tall command menu without publishing the header", async () => {
		const { frame } = await prepaint({ columns: 140, rows: 36, preferences: { quiet: false } });
		const { shell, composer, welcome } = frame;
		try {
			welcome.skipIntro();
			welcome.model.set({ modelName: "initial model", providerName: "test provider" });
			await term.waitFor(rows => rows.some(row => row.includes("initial model")));
			composer.setAutocompleteMaxVisible(18);
			composer.setPopupSettings({
				commands: false,
				suggestions: false,
				contextual: false,
				referenceStyle: "stacked",
				fill: false,
			});
			composer.setAutocomplete(
				new CombinedAutocompleteProvider(Array.from({ length: 18 }, (_, i) => ({ name: `menu-entry-${i}` }))),
			);
			term.type("/");
			await term.waitFor(rows => rows.filter(row => row.includes("menu-entry-")).length === 18);
			expect(screen()).toContain("initial model");
			welcome.model.set({ modelName: "updated model", providerName: "test provider" });
			await term.waitFor(rows => rows.some(row => row.includes("updated model")));
			expect(term.scrollback().some(row => /(?:initial|updated) model|vtest/.test(row))).toBe(false);
			// The still-visible welcome is part of the borrowed viewport, not a second history batch.
			term.resize(148, 38);
			shell.host?.renderNow();
			expect(term.engine.isMainScreen).toBe(false);
			expect(screen()).toContain("updated model");
			await term.waitFor(rows => term.engine.isMainScreen && rows.some(row => row.includes("updated model")));
			term.press("backspace");
			await term.waitFor(rows => !rows.some(row => row.includes("menu-entry-")));
			expect(term.text().match(/updated model/g)).toEqual(["updated model"]);
			expect(term.text()).not.toContain("initial model");
		} finally {
			await shell.stop();
		}
	});

	it("acknowledges an empty rebuild after shrinking a live popup and resumes painting the draft", async () => {
		const { frame } = await prepaint({
			columns: 48,
			rows: 12,
			preferences: { quiet: true, resizeScrollback: "rebuild" },
		});
		const { shell, composer } = frame;
		try {
			composer.setPopupSettings({
				commands: true,
				suggestions: false,
				contextual: false,
				referenceStyle: "stacked",
				fill: false,
			});
			composer.setAutocomplete(
				new CombinedAutocompleteProvider(Array.from({ length: 6 }, (_, i) => ({ name: `stale-menu-${i}` }))),
			);
			term.type("/");
			await term.waitFor(rows => rows.some(row => row.includes("stale-menu-")));
			expect(term.scrollback().filter(Boolean)).toEqual([]);
			const start = term.memory.output.length;
			term.resize(40, 4);
			await term.waitFor(() => !term.engine.isMainScreen);
			term.press("backspace");
			term.type("resumed");
			const bytes = () => term.memory.output.slice(start).join("");
			await term.waitFor(
				rows =>
					term.engine.isMainScreen && bytes().includes("\x1b[3J") && rows.some(row => row.includes("resumed")),
			);
			expect(term.text()).not.toContain("stale-menu-");
			expect(term.scrollback().filter(Boolean)).toEqual([]);
			term.type(" draft");
			await term.waitFor(rows => rows.some(row => row.includes("resumed draft")));
			expect(bytes().split("\x1b[3J")).toHaveLength(2);
			expect(term.engine.cursor.visible).toBe(true);
		} finally {
			await shell.stop();
		}
	});

	it.each(["preserve", "rebuild"] as const)(
		"keeps one retired welcome and live composer through a %s resize burst",
		async resizeScrollback => {
			const { frame } = await prepaint({ columns: 80, rows: 12, preferences: { quiet: false, resizeScrollback } });
			const { shell, welcome } = frame;
			try {
				welcome.skipIntro();
				const transcript = shell.transcript;
				transcript.append(() =>
					jsx("text", { text: Array.from({ length: 16 }, (_, i) => `live tail ${i}`).join("\n") }),
				);
				term.type("exact draft");
				await term.waitFor(
					rows =>
						rows.some(row => row.includes("exact draft")) && term.scrollback().some(row => row.includes("vtest")),
				);
				const textCount = (literal: string) => term.text().split(literal).length - 1;
				const versionColumn = () =>
					Bun.stringWidth(
						term
							.text()
							.split("\n")
							.find(row => row.includes("vtest"))!
							.split("vtest")[0]!,
					);
				const originalColumn = versionColumn();
				expect(textCount("vtest")).toBe(1);
				const start = term.memory.output.length;
				for (const [columns, rows] of [
					[96, 29],
					[104, 30],
					[110, 31],
				] as const) {
					term.resize(columns, rows);
					shell.host?.renderNow();
				}
				expect(term.engine.isMainScreen).toBe(false);
				expect(screen().split("exact draft")).toHaveLength(2);
				await term.waitFor(rows => term.engine.isMainScreen && rows.some(row => row.includes("exact draft")));
				expect(textCount("vtest")).toBe(1);
				expect(textCount("exact draft")).toBe(1);
				expect(term.engine.cursor.visible).toBe(true);
				const clears = term.memory.output.slice(start).join("").split("\x1b[3J").length - 1;
				if (resizeScrollback === "rebuild") {
					expect(clears).toBe(1);
					expect(versionColumn()).toBeGreaterThan(originalColumn);
				} else {
					expect(clears).toBe(0);
					expect(versionColumn()).toBe(originalColumn);
				}
			} finally {
				await shell.stop();
			}
		},
	);

	it("keeps a fitting transcript visible after reset and flushes it before terminal handoff", async () => {
		const { frame } = await prepaint({ columns: 60, rows: 14, preferences: { quiet: true } });
		const { shell } = frame;
		try {
			const transcript = shell.transcript;
			const rows = ["ready before reset", "result second row"];
			const block = transcript.append(() => jsx("canvas", { paint: () => rows }));
			const hasRows = (viewport: readonly string[]) => rows.every(row => viewport.some(line => line.trim() === row));
			transcript.settle(block);
			await term.waitFor(hasRows, 1_500);
			const mark = term.memory.output.length;
			shell.host?.replayHistory();
			await term.waitFor(
				viewport => hasRows(viewport) && term.memory.output.slice(mark).some(chunk => chunk.includes("\x1b[3J")),
				1_500,
			);
			expect(term.scrollback().filter(Boolean)).toEqual([]);
			await shell.stop();
			expect(
				term
					.text()
					.split("\n")
					.map(row => row.trim())
					.filter(row => rows.includes(row)),
			).toEqual(rows);
		} finally {
			await shell.stop();
		}
	});

	it("reports a live block's rows in physical scrollback without settling that block or the next", async () => {
		const { frame } = await prepaint({ columns: 80, rows: 12, preferences: { quiet: true } });
		const { shell } = frame;
		const text = signal(Array.from({ length: 30 }, (_, i) => `row ${i}`).join("\n\n"));
		const tall = shell.transcript.append(() => jsx("md", { text, stream: true }));
		const later = shell.transcript.append(() => jsx("text", { text: "still live" }));
		try {
			await term.waitFor(rows => rows.some(row => row.includes("still live")));
			expect(term.scrollback().some(row => row.trim() === "row 0")).toBe(true);
			expect(shell.transcript.retired(tall)).toBe(true);
			expect(shell.transcript.retired(later)).toBe(false);
			expect([isSettled(tall.node), isSettled(later.node)]).toEqual([false, false]);
			text.update(value => `${value}\n\nnew live text`);
			await term.waitFor(rows => rows.some(row => row.includes("new live text")));
		} finally {
			await shell.stop();
		}
	});

	it("preserves every numbered row as an active block outgrows the viewport and settles", async () => {
		const { frame } = await prepaint({ columns: 80, rows: 32, preferences: { quiet: true } });
		const { shell } = frame;
		const text = signal("");
		const streaming = signal(true);
		const block = shell.transcript.append(() => jsx("md", { text, stream: streaming }));
		const lines = Array.from({ length: 60 }, (_, i) => `${i + 1}. numbered row`);
		const numbered = () =>
			term
				.text()
				.split("\n")
				.map(row => row.trim())
				.filter(row => /^\d+\. numbered row$/.test(row));
		const clears = () => term.memory.output.join("").split("\x1b[3J").length - 1;
		const before = clears();
		try {
			for (const [i, line] of lines.entries()) {
				text.update(value => `${value}${i === 0 ? "" : "\n\n"}${line.replace(".", "\\.")}`);
				shell.host?.renderNow();
			}
			expect(numbered()).toEqual(lines);
			shell.transcript.append(() => jsx("text", { text: "next live row" }));
			streaming.set(false);
			shell.transcript.settle(block);
			await term.waitFor(rows => rows.some(row => row.includes("next live row")));
			expect(numbered()).toEqual(lines);
			expect(term.text().match(/next live row/g)).toEqual(["next live row"]);
			expect(clears()).toBe(before);
		} finally {
			await shell.stop();
		}
	});

	function seamRows(prefix: string, count: number): string[] {
		return Array.from({ length: count }, (_, i) => `${prefix}${String(i).padStart(3, "0")}`);
	}

	function publishedSeamRows(source: string, prefix: string): string[] {
		return source.match(new RegExp(`${prefix}\\d{3}`, "g")) ?? [];
	}

	it.each([
		{ rows: 24, shapeChange: "before" },
		{ rows: 45, shapeChange: "during" },
	] as const)(
		"keeps a long live answer under a growing dock at $rows rows ($shapeChange)",
		async ({ rows, shapeChange }) => {
			const { frame } = await prepaint({ columns: 120, rows, preferences: { quiet: true, composerShape: "band" } });
			const { shell, composer } = frame;
			const hud = signal(seamRows("HUD", 7));
			const text = signal("");
			const stream = signal(true);
			const markers = seamRows("LIVE", 150);
			try {
				composer.setText("seam draft");
				const hudSlot = shell.dock.slot("todo");
				hudSlot.set(() => jsx("rows", { lines: hud }));
				if (shapeChange === "before") composer.setShape("pi");
				const block = shell.transcript.append(() => jsx("md", { text, stream }));
				for (const [i, marker] of markers.entries()) {
					text.update(prior => `${prior}${i ? "\n\n" : ""}${marker} alpha bravo`);
					if (i === 50 && shapeChange === "during") composer.setShape("pi");
					shell.host?.renderNow();
				}
				expect(publishedSeamRows(term.scrollback().join("\n"), "LIVE")).toContain(markers[0]!);
				expect(publishedSeamRows(term.text(), "LIVE")).toEqual(markers);
				expect(publishedSeamRows(term.screen().join("\n"), "HUD")).toEqual(hud());
				stream.set(false);
				shell.transcript.settle(block);
				shell.host?.renderNow();
				expect(publishedSeamRows(term.text(), "LIVE")).toEqual(markers);
				expect(publishedSeamRows(term.screen().join("\n"), "HUD")).toEqual(hud());
				expect(term.screen().join("\n")).toContain("seam draft");
			} finally {
				await shell.stop();
			}
		},
	);

	it.each([false, true])("growing then removing idle chrome loses no restored history (remount=%s)", async remount => {
		const rows = 30;
		term = createModeTerminal({ rows, columns: 120, reportPhysicalCursor: true });
		const { shell, composer } = term.frame;
		const inherited = seamRows("SHELL", 12);
		const restored = seamRows("RESTORED", 150);
		const hud = signal<string[]>([]);
		const slot = shell.dock.slot("todo");
		const mount = () => slot.set(() => jsx("rows", { lines: hud }));
		const draftRow = () => term.screen().findIndex(line => line.includes("seam draft"));
		const seen = (): string[] => term.text().match(/(?:SHELL|RESTORED)\d{3}/g) ?? [];
		try {
			term.engine.write(`${inherited.join("\r\n")}${"\r\n".repeat(rows + 1)}`);
			composer.setText("seam draft");
			const reply = shell.transcript.append(() => jsx("md", { text: restored.join("\n\n") }));
			shell.transcript.settle(reply);
			mount();
			await term.start();
			shell.host?.renderNow();
			if (remount) {
				mount(); // A runtime chrome root can be replaced without appending another transcript turn.
				shell.host?.renderNow();
			}
			expect(seen()).toEqual([...inherited, ...restored]);
			const idleRow = draftRow();
			expect(idleRow).toBeGreaterThan(7);
			const alreadyPublished = term.scrollback().length;
			hud.set(seamRows("HUD", 7));
			shell.host?.renderNow();
			expect(publishedSeamRows(term.screen().join("\n"), "HUD")).toEqual(hud());
			expect(seen()).toEqual([...inherited, ...restored]);
			const withHud = term.scrollback();
			expect(withHud.length - alreadyPublished).toBe(7);
			hud.set([]);
			shell.host?.renderNow();
			// The reactive viewport pins the dock with blank rows instead of pulling published rows back.
			expect(draftRow()).toBe(idleRow);
			expect(term.scrollback()).toEqual(withHud);
			expect(publishedSeamRows(term.screen().join("\n"), "HUD")).toEqual([]);
			expect(seen()).toEqual([...inherited, ...restored]);
			expect(term.memory.output.join("")).not.toContain("\x1b[3J");
		} finally {
			await shell.stop();
			shell.surface.dispose();
		}
	});

	it("keeps every produced row while the todo dock shrinks mid-run", async () => {
		const { frame } = await prepaint({ columns: 120, rows: 30, preferences: { quiet: true } });
		const { shell, composer } = frame;
		const hud = signal<string[]>([]);
		const markers = seamRows("STEP", 120);
		composer.setText("seam draft");
		shell.dock.slot("todo").set(() => jsx("rows", { lines: hud }));
		const draftRow = () => term.screen().findIndex(line => line.includes("seam draft"));
		const mark = term.memory.output.length;
		let runningDraftRow = -1;
		try {
			for (const [index, marker] of markers.entries()) {
				if (index === 0 || index === 60 || index === 90)
					hud.set(seamRows("HUD", index === 0 ? 7 : index === 60 ? 4 : 0));
				shell.transcript.settle(
					shell.transcript.append(() => jsx("text", { text: marker }), { compact: () => true }),
				);
				shell.host?.renderNow();
				if (index === 59 || index === 89 || index === 119) {
					expect(publishedSeamRows(term.text(), "STEP")).toEqual(markers.slice(0, index + 1));
					expect(publishedSeamRows(term.screen().join("\n"), "HUD")).toEqual(hud());
					if (index === 59) runningDraftRow = draftRow();
				}
			}
			expect(runningDraftRow).toBeGreaterThan(20);
			expect(draftRow()).toBe(runningDraftRow);
			expect(term.memory.output.slice(mark).join("")).not.toContain("\x1b[3J");
		} finally {
			await shell.stop();
		}
	});

	it.each([43, 50])("keeps every wrapped paragraph when an idle dock appears at %s rows", async rows => {
		const { frame } = await prepaint({ columns: 120, rows, preferences: { quiet: true } });
		const { shell } = frame;
		const markers = seamRows("PARA", 32);
		const hud = seamRows("HUD", 8);
		try {
			for (let i = 0; i < markers.length; i += 4) {
				const text = markers.slice(i, i + 4).map(marker => `${marker} ${"wrap across the terminal columns ".repeat(9)}`).join("\n\n");
				shell.transcript.settle(shell.transcript.append(() => jsx("md", { text })));
				shell.host?.renderNow();
			}
			expect(publishedSeamRows(term.text(), "PARA")).toEqual(markers);
			const mark = term.memory.output.length;
			shell.dock.slot("todo").set(() => jsx("rows", { lines: hud }));
			shell.host?.renderNow();
			expect(publishedSeamRows(term.text(), "PARA")).toEqual(markers);
			expect(publishedSeamRows(term.screen().join("\n"), "HUD")).toEqual(hud);
			expect(term.memory.output.slice(mark).join("")).not.toContain("\x1b[3J");
		} finally {
			await shell.stop();
		}
	});

	it("adopts the live draft with final theme, keybindings, and submit behavior", async () => {
		const lease = await prepaint();
		const startupHost = lease.frame.shell.host;
		term.type("alpha ");

		term.paste("one\ntwo");
		term.type(" omega");
		term.press("left");
		await term.settle();
		expect(lease.frame.composer.text()).toBe("alpha ");

		const expectedDraft = "alpha one\ntwo omega";
		const expectedCursor = expectedDraft.length - 1;
		initTheme({ symbolPreset: "ascii" });
		cfgComposerShape.set(settings, "band"); // The live frame must use its session settings.
		vi.spyOn(KeybindingsManager, "create").mockReturnValue(KeybindingsManager.inMemory({ "app.clear": "ctrl+x" }));
		const { mode } = await adopt(lease, {
			settingsOverrides: { symbolPreset: "ascii", "tui.motion": "none", "composer.shape": "box" },
		});
		const pasteEnable = "\x1b[?5522h";
		expect(term.memory.output.join("")).not.toContain(pasteEnable);
		expect(mode.composer).toBe(lease.frame.composer);
		await mode.init({ suppressWelcomeIntro: true });

		expect(mode.shell.host).toBe(startupHost);
		expect(term.memory.output.join("").split(pasteEnable)).toHaveLength(2);
		expect(lease.frame.spinnerInterval.peek()).toBe(0);
		expect(lease.frame.reduceMotion.peek()).toBe(true);
		expect(mode.composer.expandedText()).toBe(expectedDraft);
		expect(mode.composer.cursor()).toBe(expectedCursor);
		// The box shape in the ascii preset.
		await term.waitFor(rows => rows.some(row => row.trimStart().startsWith("+")));
		expect(screen()).not.toContain("╭");

		term.press("ctrl+c");
		await term.settle();
		expect(mode.composer.expandedText()).toBe(expectedDraft);
		term.press("ctrl+x");
		await term.waitFor(() => mode!.composer.text() === "");
		term.type("ready");
		await term.waitFor(() => mode!.composer.text() === "ready");

		const submitted = mode.getUserInput();
		term.press("enter");
		expect(await submitted).toEqual(expect.objectContaining({ text: "ready" }));
		expect(mode.composer.text()).toBe("");
	});

	it("keeps submit gated during initialization, then dispatches with steer", async () => {
		const lease = await prepaint();
		const { mode, session } = await adopt(lease);
		const enteredInit = Promise.withResolvers<void>();
		const releaseInit = Promise.withResolvers<void>();
		vi.spyOn(mode, "refreshSlashCommandState").mockImplementation(async () => {
			enteredInit.resolve();
			await releaseInit.promise;
		});
		const prompt = vi.spyOn(session, "prompt").mockResolvedValue(true);

		try {
			const initializing = mode.init({ suppressWelcomeIntro: true });
			await enteredInit.promise;
			term.type("alpha");
			term.press("enter");
			await term.waitFor(() => mode.composer.text() === "alpha");
			await term.settle();
			expect(prompt).not.toHaveBeenCalled();

			releaseInit.resolve();
			await initializing;
			// Init wired the submit pipeline and lifted the gate: an Enter before
			// the input loop's first getUserInput dispatches directly with steer
			// instead of being silently dropped.
			term.press("enter");
			await term.waitFor(() => prompt.mock.calls.length > 0);
			expect(prompt).toHaveBeenCalledWith("alpha", expect.objectContaining({ streamingBehavior: "steer" }));
			expect(mode.composer.text()).toBe("");
		} finally {
			releaseInit.resolve();
		}
	});

	it("accepts input while the initial CLI prompt's first turn is still running", async () => {
		const lease = await prepaint();
		const { mode, session } = await adopt(lease);
		const turn = Promise.withResolvers<boolean>();
		const prompt = vi.spyOn(session, "prompt").mockResolvedValue(true);

		await mode.init({ suppressWelcomeIntro: true });

		// The `omp "prompt"` launch shape: the CLI message is dispatched after
		// init and its first turn is still in flight when the user types. The
		// input loop has not reached getUserInput yet.
		prompt.mockReturnValueOnce(turn.promise);
		const initialTurn = session.prompt("count to 25", { streamingBehavior: "steer" });

		term.type("also add tests");
		term.press("enter");
		await term.waitFor(() => prompt.mock.calls.length >= 2);
		expect(prompt).toHaveBeenCalledWith("also add tests", expect.objectContaining({ streamingBehavior: "steer" }));
		expect(mode.composer.text()).toBe("");

		turn.resolve(true);
		await initialTurn;
	});

	it("stops an unadopted prepaint frame on dispose, and leaves an adopted one running", async () => {
		const abandoned = await prepaint();
		abandoned.dispose();
		abandoned.dispose();
		await term.waitFor(() => abandoned.frame.shell.host === undefined);
		term.dispose();

		const adopted = await prepaint();
		adopted.adopt();
		adopted.dispose();
		await term.settle();
		expect(adopted.frame.shell.host).toBeDefined();
		await adopted.frame.shell.stop();
	});

	it("bounds a tall startup draft after adoption in a short terminal", async () => {
		const lease = await prepaint({ columns: 80, rows: 8 });
		lease.frame.composer.setText(Array.from({ length: 18 }, (_, index) => `line-${index}`).join("\n"));
		await term.waitFor(() => lease.frame.composer.text().includes("line-17"));
		const draft = lease.frame.composer.expandedText();
		const { mode } = await adopt(lease);

		await mode.init({ suppressWelcomeIntro: true });
		await term.settle();
		expect(mode.composer.expandedText()).toBe(draft);
		expect(draft.split("\n")).toHaveLength(18);
		const visible = term.screen().filter(row => row.includes("line-"));
		expect(visible.length).toBeGreaterThan(0);
		expect(visible.length).toBeLessThanOrEqual(4);
		expect(screen()).not.toContain("Starting OMP");
	});

	it("clears a startup draft on Ctrl+C, then exits on the next before the mode takes over", async () => {
		const lease = await prepaint();
		term.type("draft");
		await term.waitFor(() => lease.frame.composer.text() === "draft");
		term.press("ctrl+c");
		await term.waitFor(() => lease.frame.composer.text() === "");
		term.feed("\x1b[99;5:3u"); // Kitty key-up is not a second Ctrl+C.
		await term.settle();
		expect(exit).not.toHaveBeenCalled();
		term.press("ctrl+c");
		await term.waitFor(() => exit.mock.calls.length > 0);
		expect(exit).toHaveBeenCalledWith(130);
	});

	it("forward-deletes a startup draft before interactive keybindings load, exiting once it is empty", async () => {
		const lease = await prepaint();
		term.type("draft");
		term.press("left"); // so Ctrl+D has a character ahead of the cursor
		term.press("ctrl+d");
		await term.waitFor(() => lease.frame.composer.text() === "draf");
		expect(exit).not.toHaveBeenCalled();

		for (let i = 0; i < 4; i++) term.press("backspace");
		await term.waitFor(() => lease.frame.composer.text() === "");
		term.press("ctrl+d");
		await term.waitFor(() => exit.mock.calls.length > 0);
		expect(exit).toHaveBeenCalledWith(0);
	});

	it("keeps the emergency exit live after adoption until interactive handlers replace it", async () => {
		const lease = await prepaint();
		await adopt(lease);
		// InputController.setupKeyHandlers() has not run yet; a stalled startup must
		// still honor Ctrl+D so a raw-mode user can abort.
		term.press("ctrl+d");
		await term.waitFor(() => exit.mock.calls.length > 0);
		expect(exit).toHaveBeenCalledWith(0);
	});

	it("keeps the welcome visible when a draft grows by one row then returns to the exact fit", async () => {
		const notice = "A live notice";
		const draft = "Unsent draft";
		// Freeze the session tip choice so the probe and the exact-fit session have the same header.
		vi.spyOn(Math, "random").mockReturnValue(0.5);
		const show = async (rows: number) => {
			const { frame } = await prepaint({ columns: 60, rows, version: "9.9.9", preferences: { quiet: false } });
			frame.welcome.skipIntro();
			frame.shell.transcript.append(() => jsx("text", { text: notice }));
			frame.composer.setText(draft);
			await term.waitFor(lines => lines.some(line => line.includes(draft)));
			return frame;
		};
		const probe = await show(60);
		const exact = term.screen().length;
		await probe.shell.stop();
		term.dispose();
		const frame = await show(exact);
		try {
			expect(screen()).toContain("v9.9.9");
			expect(term.screen()).toHaveLength(exact);
			const before = term.memory.output.length;
			frame.composer.setText(`${draft}\nsecond line`);
			await term.waitFor(lines => lines.some(line => line.includes("second line")));
			frame.composer.setText(draft);
			await term.waitFor(
				lines => lines.some(line => line.includes(draft)) && !lines.some(line => line.includes("second line")),
			);
			expect(screen()).toContain("v9.9.9");
			expect(screen()).toContain(notice);
			expect(term.text().match(/v9\.9\.9/g)).toEqual(["v9.9.9"]);
			expect(term.memory.output.slice(before).join("")).not.toContain("\x1b[3J");
		} finally {
			await frame.shell.stop();
		}
	});

	it("publishes an overflowing startup changelog after the welcome intro without input", async () => {
		const lease = await prepaint({ columns: 100, rows: 30, preferences: { quiet: false } });
		const { frame } = lease;
		const session = await createTestSession({
			inMemory: true,
			settingsOverrides: {
				"startup.quiet": false,
				"startup.changelogMode": "expanded",
				"startup.checkUpdate": false,
			},
		});
		const mode = adoptSession(lease, session.session, "9.9.9");
		const entries = Array.from({ length: 60 }, (_, i) => `Changelog entry ${i}`);
		try {
			await mode.init({ recentSessions: Promise.resolve([]) });
			expect(frame.welcome.live()).toBe(true);
			mode.showStartupChangelog({
				markdown: entries.join("\n\n"),
				persistCurrentVersion: false,
				truncated: false,
				selectedEntries: 1,
				totalUnseenEntries: 1,
				latestVersion: "9.9.9",
				changeCount: entries.length,
				categoryCounts: {},
			});
			const visible = (): string[] => term.text().match(/Changelog entry \d+/g) ?? [];
			await term.waitFor(() => !frame.welcome.live() && visible().length === entries.length);
			expect(visible()).toEqual(entries);
			expect(term.scrollback().some(row => row.includes(entries[0]!))).toBe(true);
			const lastRow = term.screen().findLastIndex(row => row.includes(entries.at(-1)!));
			expect(lastRow).toBeGreaterThanOrEqual(0);
			expect(term.engine.cursor.y).toBeGreaterThan(lastRow);
		} finally {
			frame.welcome.stopIntro();
			mode.stop();
			await frame.shell.stop();
			await session.cleanup();
		}
	}, 8_000);

	it("adopted welcome survives handoff with authoritative data", async () => {
		// The prepaint's speculative version; InteractiveMode's is authoritative.
		const lease = await prepaint({ columns: 80, rows: 32, version: "9.9.8", preferences: { quiet: false } });
		await term.waitFor(rows => rows.some(row => row.includes("v9.9.8")));
		expect(screen()).not.toContain("Starting OMP");
		const prepaintComposerRow = term.screen().findLastIndex(row => row.trim() !== "");
		lease.frame.welcome.version.set("9.9.8-predicted");
		await term.waitFor(rows => rows.some(row => row.includes("v9.9.8-predicted")));
		expect(term.screen().findLastIndex(row => row.trim() !== "")).toBe(prepaintComposerRow);

		term.type("draft message");
		await term.waitFor(() => lease.frame.composer.text() === "draft message");
		const { mode } = await adopt(lease, {}, "9.9.9");

		term.type(" between");
		await term.waitFor(() => mode.composer.text() === "draft message between");
		await mode.init({ suppressWelcomeIntro: true, recentSessions: Promise.resolve([]) });
		await term.waitFor(rows => rows.some(row => row.includes("v9.9.9")));
		await term.settle();

		expect(mode.composer.expandedText()).toBe("draft message between");
		const output = screen();
		expect(output).not.toContain("v9.9.8");
		expect(output.match(/v9\.9\.9/g)).toEqual(["v9.9.9"]);
		const rows = term.screen();
		const draftRow = rows.findIndex(row => row.includes("draft message between"));
		const welcomeRow = rows.findIndex(row => row.includes("v9.9.9"));
		// Live metadata may grow the cold header, but the same editor stays focused below it.
		expect(draftRow).toBeGreaterThan(welcomeRow);
		expect(term.engine.cursor.y).toBe(draftRow);
	});

	it.each([false, true])("hands the predicted status bar to the live session (Tern=%s)", async tern => {
		const lease = await prepaint({
			tern,
			status: {
				settings: { preset: "default" },
				facts: {
					model: { id: "prophet-9", name: "Prophet 9", thinking: true, contextWindow: 200_000 },
					thinkingLevel: "high",
					usingSubscription: false,
					autoCompact: true,
					context: { tokens: 6_000, window: 200_000, percent: 3 },
				},
			},
		});
		if (tern) expect(lease.frame.shell.native()).toBe(true);
		else await term.waitFor(rows => rows.some(row => row.includes("Prophet 9")));
		const startupHost = lease.frame.shell.host;
		const { mode } = await adopt(lease, { settingsOverrides: { "composer.tokenRate": tern } });
		await mode.init({ suppressWelcomeIntro: true });
		expect(mode.shell.host).toBe(startupHost);
		if (!tern) await term.waitFor(rows => !rows.some(row => row.includes("Prophet 9")));
	});

	it("keeps the predicted context on the meter until the session reads its own", async () => {
		const context = { tokens: 8_000, window: 200_000, percent: 4 };
		const lease = await prepaint({
			status: {
				settings: { preset: "default" },
				facts: {
					model: { id: "prophet-9", name: "Prophet 9", thinking: true, contextWindow: 200_000 },
					usingSubscription: false,
					autoCompact: true,
					context,
				},
			},
		});
		const { mode, session } = await adopt(lease);
		expect(mode.statusLine.facts().context).toEqual(context);

		mode.statusLine.finishStartup();
		expect(mode.statusLine.facts().context.tokens).toBe(session.getContextUsage()?.tokens ?? 0);
		expect(mode.statusLine.facts().context.tokens).not.toBe(context.tokens);
	});

	it("preferences feed applies quiet mode", async () => {
		// Settings resolve while the prepaint is still the startup owner (before any lease is taken).
		term = createModeTerminal({ columns: 80, rows: 32 });
		beginStartupComposer({
			driver: term.memory.options,
			version: "9.9.9",
			cache: false,
			preferences: { ...config, quiet: false },
		});
		await term.waitFor(rows => rows.some(row => row.includes("v9.9.9")));

		applyStartupComposerPreferences({ ...config, quiet: true, composerShape: "box", theme: {} });
		await term.waitFor(rows => !rows.some(row => row.includes("v9.9.9")));

		term.type("still editable");
		await term.waitFor(rows => rows.some(row => row.includes("still editable")));
	});

	it("paints right-side widgets next to the live startup header without writing them to history", async () => {
		const { frame } = await prepaint({ columns: 120, rows: 30, preferences: { quiet: false } });
		try {
			frame.shell.setRightPanel({ blocks: () => [["<WIDGET-0>"]] });
			await term.waitFor(rows => rows.some(row => row.includes("<WIDGET-0>")), 1_500);
			term.type("test draft");
			await term.waitFor(rows => rows.some(row => row.includes("test draft")), 1_500);
			const rows = term.screen();
			expect(rows.findIndex(row => row.includes("<WIDGET-0>"))).toBeLessThan(
				rows.findIndex(row => row.includes("test draft")),
			);
			expect(term.scrollback().join("\n")).not.toContain("<WIDGET-0>");
			frame.shell.setRightPanel(undefined);
			await term.waitFor(rows => rows.every(row => !row.includes("<WIDGET-0>")));
			expect(screen()).toContain("vtest");
		} finally {
			await frame.shell.stop();
		}
	});

	it("starts a fullscreen session on the alternate screen without erasing the shell's scrollback", async () => {
		const lease = await prepaint({ columns: 80, rows: 24, preferences: { screen: "fullscreen" } });
		expect(term.engine.isMainScreen).toBe(false);
		expect(term.memory.output.join("")).not.toContain("\x1b[3J");
		await lease.frame.shell.stop();
		expect(term.engine.isMainScreen).toBe(true);
	});

	it("switches a prepaint started from a stale cached screen mode to the resolved one", async () => {
		term = createModeTerminal({ columns: 80, rows: 24 });
		beginStartupComposer({ driver: term.memory.options, version: "test", cache: false, preferences: config });
		await term.waitFor(rows => rows.length > 0);
		expect(term.engine.isMainScreen).toBe(true);
		applyStartupComposerPreferences({ ...config, screen: "fullscreen", theme: {} });
		await term.waitFor(() => !term.engine.isMainScreen);
	});

	// A second ED3 during replay archives the old welcome into conhost scrollback (#9597).
	it.each([false, true])("clears native history only once on cold launch (resuming=%s)", async resuming => {
		const lease = await prepaint({ rows: 30, version: "18.0.4" });
		const { mode, sessionManager } = await adopt(lease, {}, "18.0.4");
		if (resuming) {
			sessionManager.appendMessage(userMsg("resume marker question"));
			sessionManager.appendMessage(assistantMsg("resume marker answer"));
		}
		await mode.init({ suppressWelcomeIntro: resuming, clearInitialTerminalHistory: true });
		await mode.renderInitialMessages({ preserveExistingChat: true });
		if (resuming) await term.waitFor(() => term.text().includes("resume marker answer"));
		await term.settle();
		expect(term.memory.output.join("").split("\x1b[3J")).toHaveLength(2);
		expect(
			term
				.text()
				.split("\n")
				.filter(line => line.includes("18.0.4")),
		).toHaveLength(1);
	});
});
