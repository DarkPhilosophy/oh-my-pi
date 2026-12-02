/**
 * Drive the actual InteractiveMode composer with an empty reference cache.
 * The typed token opens before its delayed title arrives; only the GitHub
 * requests are replaced, so the real lookup and repaint are exercised.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import {
	cfgDisplayCommandSuggestionsPopup,
	cfgDisplayContextualTokenPopup,
} from "@oh-my-pi/pi-coding-agent/modes/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { DEFAULT_REPO_RESOLVED } from "@oh-my-pi/pi-coding-agent/tools/gh-common";
import * as ghView from "@oh-my-pi/pi-coding-agent/tools/gh-view";
import { resetForTests as resetCacheForTests } from "@oh-my-pi/pi-coding-agent/tools/github-cache";
import {
	resetReferenceRepoAttempts,
	resetReferenceTitleFetches,
} from "@oh-my-pi/pi-coding-agent/tools/github-reference-title";
import { github } from "@oh-my-pi/pi-coding-agent/utils/github";
import { initTheme } from "../src/ui/theme/service";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createModeTerminal, type ModeTerminal } from "./helpers/mode-terminal";

const ENV_KEYS = ["OMP_GITHUB_CACHE_DB", "GH_TOKEN", "GH_CONFIG_DIR"];

describe("InteractiveMode #N card title wiring", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession;
	let mode: InteractiveMode;
	let terminal: ModeTerminal;
	let savedEnv: Record<string, string | undefined>;

	beforeAll(() => {
		initTheme();
	});

	beforeEach(async () => {
		savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
		resetSettingsForTest();
		tempDir = TempDir.createSync("@pi-reference-title-");
		process.env.OMP_GITHUB_CACHE_DB = path.join(tempDir.path(), "github-cache.db");
		process.env.GH_CONFIG_DIR = path.join(tempDir.path(), "gh-config");
		process.env.GH_TOKEN = "token-one";
		resetCacheForTests();
		DEFAULT_REPO_RESOLVED.clear();
		resetReferenceRepoAttempts();
		resetReferenceTitleFetches();
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		const modelRegistry = new ModelRegistry(authStorage);
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 to exist in registry");
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings: Settings.isolated(),
			modelRegistry,
		});
		cfgDisplayContextualTokenPopup.set(session.settings, true);
		cfgDisplayCommandSuggestionsPopup.set(session.settings, true);
		terminal = createModeTerminal({ columns: 100, rows: 22, settings: session.settings });
		mode = new InteractiveMode(session, "test", undefined, undefined, undefined, undefined, terminal.frame);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		resetReferenceTitleFetches();
		mode?.stop();
		await mode?.shell.stop();
		terminal?.dispose();
		await session?.dispose();
		authStorage?.close();
		DEFAULT_REPO_RESOLVED.clear();
		resetCacheForTests();
		for (const key of ENV_KEYS) {
			const value = savedEnv[key];
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		tempDir?.removeSync();
		resetSettingsForTest();
	});

	it("repaints the mounted #N card when its uncached title arrives, without another keystroke", async () => {
		const release = Promise.withResolvers<void>();
		vi.spyOn(github, "text").mockResolvedValue("https://github.com/owner/example");
		vi.spyOn(ghView, "fetchIssueViewFresh").mockRejectedValue(new Error("No matching issue"));
		const pull = vi.spyOn(ghView, "fetchPrViewFresh").mockImplementation(async (_cwd, _repo, number) => {
			await release.promise;
			return { rendered: "pr", sourceUrl: undefined, payload: { number, title: "Scoped advisor controls" } };
		});
		try {
			await mode.init({ suppressWelcomeIntro: true });
			terminal.type("review #11207");
			await terminal.waitFor(rows => rows.some(row => row.includes("PR #11207")), 1500);
			expect(terminal.text()).not.toContain("Scoped advisor controls");
			release.resolve();
			await terminal.waitFor(rows => rows.some(row => row.includes("Scoped advisor controls")), 1800);
			expect(pull.mock.calls.map(args => args[2])).toEqual([11207]);
			expect(mode.composer.text()).toBe("review #11207");
		} finally {
			release.resolve();
		}
	});
});
