import { afterEach, describe, expect, it, vi } from "bun:test";
import { Database, Statement } from "bun:sqlite";
import { $ } from "bun";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as startupCache from "../src/modes/interactive/startup-cache";
import { beginStartupComposer } from "../src/modes/startup-composer";
import { stopPendingStartupComposer, takeStartupComposerLease } from "../src/modes/startup-frame";
import { getCurrentThemeName, initTheme } from "../src/ui/theme/service";
import { StartupCache } from "../src/modes/interactive/startup-cache";
import { predictedStatusLine, type StatusPrediction } from "../src/modes/interactive/status-prediction";
import { effectiveStatusSettings, segmentView } from "../src/ui/status/segments";
import { createModeTerminal, type ModeTerminal } from "./helpers/mode-terminal";
import { useModeHarness } from "./helpers/tcodingagen19";

const prediction: StatusPrediction = {
	settings: { preset: "custom", leftSegments: ["pi", "model"], rightSegments: ["context_pct"] },
	facts: {
		model: { id: "prophet-9", name: "Prophet 9", thinking: true, contextWindow: 200_000 },
		thinkingLevel: "high",
		usingSubscription: true,
		autoCompact: true,
		fastTier: "ultrafast",
		context: { tokens: 6_000, window: 200_000, percent: 3 },
	},
};

describe("startup cache status prediction", () => {
	let dir: TempDir | undefined;
	let cache: StartupCache | undefined;

	afterEach(() => {
		cache?.close();
		dir?.removeSync();
	});

	function open(): StartupCache {
		dir ??= TempDir.createSync("pi-startup-cache-status-");
		cache = StartupCache.open(path.join(dir.path(), "composer.db"));
		return cache;
	}

	it("shares the persisted prepaint preferences and theme across cold projects", () => {
		const preferences = {
			quiet: true,
			composerShape: "rail",
			resizeScrollback: "append",
			autocompleteMaxVisible: 7,
			vim: true,
			imeSafeCursor: false,
			screen: "inline",
		} as const;
		const theme = { symbolPreset: "ascii", colorBlindMode: true, darkTheme: "dark", lightTheme: "light" } as const;
		open().write("/work/alpha", preferences, theme);
		cache!.close();
		const reader = open();
		for (const cwd of ["/work/alpha", "/work/never-ran"]) {
			expect(reader.read(cwd)).toMatchObject({ preferences, theme });
		}
	});

	it("does not commit identical cache rows even on a connection that has not read them yet", () => {
		const store = open();
		store.writeStatus("/work/alpha", prediction);
		const dbPath = path.join(dir!.path(), "composer.db");
		using observer = new Database(dbPath, { readonly: true });
		const version = () => observer.query<{ data_version: number }, []>("PRAGMA data_version").get()?.data_version;
		const before = version();
		const learned = StartupCache.open(dbPath);
		const blind = StartupCache.open(dbPath);
		const runs = vi.spyOn(Statement.prototype, "run");
		try {
			learned.read("/work/alpha");
			store.writeStatus("/work/alpha", prediction);
			learned.writeStatus("/work/alpha", prediction);
			expect(runs).not.toHaveBeenCalled();
			blind.writeStatus("/work/alpha", prediction);
			expect(version()).toBe(before);
			learned.writeStatus("/work/alpha", { ...prediction, facts: { ...prediction.facts, thinkingLevel: "low" } });
			expect(version()).not.toBe(before);
			expect(store.read("/work/another-project").status?.facts.thinkingLevel).toBe("low");
		} finally {
			runs.mockRestore();
			learned.close();
			blind.close();
		}
	});

	it("drops rows from an older cache format even when the row happens to parse today", () => {
		open().writeStatus("/work/alpha", prediction);
		cache!.close();
		cache = undefined;
		{
			using legacy = new Database(path.join(dir!.path(), "composer.db"));
			legacy.run("PRAGMA user_version = 1");
		}
		expect(open().read("/work/alpha").status).toBeUndefined();
	});

	it.skipIf(process.platform !== "linux" && process.platform !== "darwin")(
		"resolves the first cache path using the isolated home dotenv",
		async () => {
			dir = TempDir.createSync("pi-startup-cache-home-");
			const home = path.join(dir.path(), "home");
			const xdg = path.join(dir.path(), "xdg");
			await fs.mkdir(path.join(xdg, "omp"), { recursive: true });
			await Bun.write(path.join(home, ".env"), `XDG_CACHE_HOME=${xdg}\n`);
			const module = Bun.resolveSync("../src/modes/interactive/startup-cache", import.meta.dir);
			const script = `import { StartupCache } from ${JSON.stringify(module)}; StartupCache.open().close();`;
			const result = await $`${process.execPath} --no-env-file --no-install --eval ${script}`
				.cwd(dir.path())
				.env({ HOME: home, USERPROFILE: home })
				.quiet()
				.nothrow();
			expect(result.exitCode, result.stderr.toString()).toBe(0);
			expect(await Bun.file(path.join(xdg, "omp", "cache", "composer.db")).exists()).toBe(true);
		},
	);

	it("predicts the bar for the project it was written in and for projects that never ran", () => {
		open().writeStatus("/work/alpha", prediction);
		cache?.close();
		const reopened = open();
		expect(reopened.read("/work/alpha").status).toEqual(prediction);
		expect(reopened.read("/work/never-ran").status).toEqual(prediction);
	});

	it("keeps a project's own prediction over the newest one from elsewhere", () => {
		const store = open();
		store.writeStatus("/work/alpha", prediction);
		const beta = { ...prediction, facts: { ...prediction.facts, thinkingLevel: "low" } };
		store.writeStatus("/work/beta", beta);
		expect(store.read("/work/alpha").status?.facts.thinkingLevel).toBe("high");
		expect(store.read("/work/gamma").status?.facts.thinkingLevel).toBe("low");
	});

	it("does not paint another project with a scoped default model", () => {
		const store = open();
		store.writeStatus("/work/alpha", prediction);
		const scoped = { ...prediction, facts: { ...prediction.facts, thinkingLevel: "low" } };
		store.writeStatus("/work/beta", scoped, { shared: false });
		expect(store.read("/work/beta").status).toEqual(scoped);
		expect(store.read("/work/gamma").status).toEqual(prediction);
		const sharedModel = { modelName: "Default", providerName: "Provider" };
		const scopedModel = { modelName: "Project model", providerName: "Provider" };
		store.writeWelcomeModel("/work/alpha", sharedModel);
		store.writeWelcomeModel("/work/beta", scopedModel, { shared: false });
		expect(store.read("/work/beta").welcomeModel).toEqual(scopedModel);
		expect(store.read("/work/gamma").welcomeModel).toEqual(sharedModel);
	});

	it("remembers the screen mode for the next first frame; older entries start inline", () => {
		const store = open();
		const older = {
			quiet: false,
			composerShape: "box",
			resizeScrollback: "rebuild",
			autocompleteMaxVisible: 5,
			vim: false,
			imeSafeCursor: false,
		} as const;
		store.write("/work/alpha", { ...older, screen: "fullscreen" }, {});
		expect(store.read("/work/alpha").preferences?.screen).toBe("fullscreen");
		// An entry written before the setting existed carries no screen field.
		store.write("/work/gamma", older as startupCache.StartupPreferences, {});
		expect(store.read("/work/gamma").preferences?.screen).toBe("inline");
	});

	it("ignores a stored prediction that names segments the bar does not have", () => {
		const store = open();
		store.writeStatus("/work/alpha", {
			...prediction,
			settings: JSON.parse('{"leftSegments":["pi","retired_segment"]}'),
		});
		expect(store.read("/work/alpha").status).toBeUndefined();
	});
});

describe("interactive mode status prediction", () => {
	let dir: TempDir | undefined;
	let cache: StartupCache | undefined;
	let authStorage: AuthStorage | undefined;
	let session: AgentSession | undefined;
	let mode: InteractiveMode | undefined;
	let term: ModeTerminal | undefined;

	afterEach(async () => {
		mode?.stop();
		await mode?.shell.stop();
		term?.dispose();
		vi.restoreAllMocks();
		await session?.dispose();
		authStorage?.close();
		cache?.close();
		dir?.removeSync();
		resetSettingsForTest();
	});

	it("caches the fresh session's automatic default, not the current model", async () => {
		resetSettingsForTest();
		dir = TempDir.createSync("pi-status-prediction-");
		cache = StartupCache.open(path.join(dir.path(), "composer.db"));
		vi.spyOn(startupCache, "sharedStartupCache").mockReturnValue(cache);
		await Settings.init({ inMemory: true, cwd: dir.path() });
		authStorage = await AuthStorage.create(path.join(dir.path(), "auth.db"));
		const modelRegistry = new ModelRegistry(authStorage);
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 to exist in registry");
		const temporary = modelRegistry.find("openai", "gpt-5.2");
		if (!temporary) throw new Error("Expected the temporary fixture model");
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([model]);
		vi.spyOn(modelRegistry, "isUsingSubscription").mockReturnValue(false);
		session = new AgentSession({
			agent: new Agent({ initialState: { model: temporary, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(dir.path(), dir.path()),
			settings: Settings.isolated(),
			modelRegistry,
		});
		term = createModeTerminal();
		mode = new InteractiveMode(session, "test", undefined, undefined, undefined, undefined, term.frame);
		const startupRan = Promise.withResolvers<void>();
		vi.spyOn(session, "prewarmModelConnection").mockImplementation(() => startupRan.resolve());
		await mode.init();
		await startupRan.promise;

		const predicted = cache.read(session.sessionManager.getCwd()).status;
		expect(predicted?.facts.model?.id).toBe("claude-sonnet-4-5");
		expect(predicted?.facts.model?.contextWindow).toBe(model.contextWindow ?? undefined);
		expect(predicted?.facts.context).toEqual({ tokens: 0, window: model.contextWindow ?? 0, percent: null });
	});
});

describe("configured startup status prediction", () => {
	const h = useModeHarness({
		terminal: { columns: 120, rows: 24 },
		settingsOverrides: { "git.enabled": false },
		session: () => ({
			settings: Settings.isolated({ "statusLine.segmentOptions": { model: { showProvider: true } } }),
		}),
	});
	afterEach(() => vi.restoreAllMocks());

	/** Run init()'s deferred startup pass, which writes the prediction, against a temporary cache. */
	async function predictOnStartup(): Promise<StartupCache> {
		const cache = StartupCache.open(h.tempDir.join("composer.db"));
		vi.spyOn(startupCache, "sharedStartupCache").mockReturnValue(cache);
		// The pass ends with the model-connection prewarm.
		const startupRan = Promise.withResolvers<void>();
		vi.spyOn(h.session, "prewarmModelConnection").mockImplementation(() => startupRan.resolve());
		try {
			await h.mode.init();
			await startupRan.promise;
		} finally {
			h.mode.stop();
		}
		return cache;
	}

	it("caches the configured default model, not the model this session switched to", async () => {
		h.session.modelRegistry.authStorage.keys.setRuntime("anthropic", "test-key");
		h.session.settings.setModelRole("default", "anthropic/claude-opus-4-5");
		const cache = await predictOnStartup();
		const predicted = cache.read(h.session.sessionManager.getCwd()).status!;
		// The other project's first frame shares a global default.
		const elsewhere = cache.read(h.tempDir.join("never-ran")).status;
		cache.close();
		// The live session runs claude-sonnet-4-5 (a `--model` launch, a temporary switch, a focused agent).
		expect(predicted.facts.model?.id).toBe("claude-opus-4-5");
		expect(elsewhere).toEqual(predicted);
		const bar = predictedStatusLine(predicted, h.dir);
		const label = segmentView("model", bar.facts(), effectiveStatusSettings(bar.settings()))
			?.spans.map(part => part.t)
			.join("");
		expect(label).toContain("Anthropic/");
	});

	it("keeps a project-scoped default out of other folders' first frame", async () => {
		h.session.modelRegistry.authStorage.keys.setRuntime("anthropic", "test-key");
		h.session.settings.setProjectModelRole("default", "anthropic/claude-opus-4-5");
		const cache = await predictOnStartup();
		const own = cache.read(h.session.sessionManager.getCwd()).status;
		const elsewhere = cache.read(h.tempDir.join("never-ran")).status;
		cache.close();
		expect(own?.facts.model?.id).toBe("claude-opus-4-5");
		expect(elsewhere).toBeUndefined();
	});
});

describe("startup frame appearance", () => {
	let dir: TempDir | undefined;
	let cache: StartupCache | undefined;

	afterEach(async () => {
		stopPendingStartupComposer();
		vi.restoreAllMocks();
		cache?.close();
		dir?.removeSync();
		initTheme();
	});

	/** Start a startup frame on a fresh memory terminal against the temporary cache. */
	async function startFrame(cwd: string) {
		const term = createModeTerminal({ columns: 80, rows: 24 });
		beginStartupComposer({ driver: term.memory.options, version: "test", cwd, exit: () => {} });
		const lease = takeStartupComposerLease();
		if (!lease) throw new Error("no startup frame");
		await lease.ready;
		return { term, lease };
	}

	it("paints the next launch for the background the terminal reported", async () => {
		dir = TempDir.createSync("pi-startup-appearance-");
		cache = StartupCache.open(path.join(dir.path(), "composer.db"));
		vi.spyOn(startupCache, "sharedStartupCache").mockReturnValue(cache);
		const cwd = dir.path();

		const first = await startFrame(cwd);
		expect(getCurrentThemeName()).toBe("dark");
		first.term.feed("\x1b]11;rgb:ffff/ffff/ffff\x1b\\");
		await first.term.settle();
		expect(cache.read(cwd).appearance).toBe("light");
		await first.lease.frame.shell.stop();
		first.term.dispose();
		const second = await startFrame(cwd);
		expect(getCurrentThemeName()).toBe("light");
		await second.lease.frame.shell.stop();
		second.term.dispose();
	});

	it("shows the cached model at first paint before the next session exists", async () => {
		dir = TempDir.createSync("pi-startup-welcome-");
		cache = StartupCache.open(path.join(dir.path(), "composer.db"));
		cache.writeWelcomeModel(dir.path(), { modelName: "Cached model", providerName: "Provider" });
		vi.spyOn(startupCache, "sharedStartupCache").mockReturnValue(cache);
		const { term, lease } = await startFrame(dir.path());
		try {
			await term.waitFor(rows => rows.some(row => row.includes("Cached model · Provider")));
		} finally {
			await lease.frame.shell.stop();
			term.dispose();
		}
	});

	it("shows project-only recent sessions and LSP metadata before loading the live session", async () => {
		dir = TempDir.createSync("pi-startup-project-welcome-");
		cache = StartupCache.open(path.join(dir.path(), "composer.db"));
		const cwd = path.join(dir.path(), "first");
		const secondCwd = path.join(dir.path(), "second");
		const recent = [{ name: "Cached session title", timeAgo: "2m ago", path: "not-for-welcome" }];
		const lsp = [
			{ name: "Cached language server", status: "ready" as const, fileTypes: [".probe"], error: "not-for-welcome" },
		];
		cache.writeWelcomeRecent(cwd, recent);
		cache.writeWelcomeLsp(cwd, lsp);
		expect(cache.read(cwd).welcomeRecent).toEqual([{ name: recent[0]!.name, timeAgo: recent[0]!.timeAgo }]);
		expect(cache.read(cwd).welcomeLsp).toEqual([{ name: lsp[0]!.name, status: "ready", fileTypes: [".probe"] }]);
		vi.spyOn(startupCache, "sharedStartupCache").mockReturnValue(cache);
		for (const project of [cwd, secondCwd]) {
			const { term, lease } = await startFrame(project);
			try {
				const present = project === cwd;
				await term.waitFor(rows => rows.some(row => row.includes("OMP") || row.includes("test")));
				const rows = term.screen();
				expect(rows.some(row => row.includes("Cached session title"))).toBe(present);
				expect(rows.some(row => row.includes("Cached language server"))).toBe(present);
			} finally {
				await lease.frame.shell.stop();
				term.dispose();
			}
		}
	});

	it("keeps a daemon connection warning in a quiet terminal until the connection returns", async () => {
		const term = createModeTerminal({ columns: 40, rows: 24 });
		try {
			await term.start();
			term.frame.welcome.daemon.set({ state: "reconnecting", shard: { profile: null }, attempt: 9 });
			await term.waitFor(rows => rows.some(row => row.includes("server reconnecting · attempt 9")));
			expect(term.frame.welcomeBlock).toBeUndefined();
			term.resize(80, 24);
			term.frame.welcome.daemon.set({ state: "unavailable", shard: { profile: null } });
			await term.waitFor(rows => rows.some(row => row.includes("server unavailable")));
			term.frame.welcome.daemon.set({
				state: "connected",
				shard: { profile: null },
				serverVersion: "test",
				protocolVersion: 1,
				sessionCount: 1,
			});
			await term.waitFor(rows => !rows.some(row => row.includes("server unavailable")));
		} finally {
			await term.frame.shell.stop();
			term.dispose();
		}
	});
});
