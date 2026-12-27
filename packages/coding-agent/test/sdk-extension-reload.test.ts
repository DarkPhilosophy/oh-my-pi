/**
 * `/plugins reload` in a running session: the edited code takes over, only the reloaded extension notices, and a
 * version that does not load leaves the running one alone.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import type { ExtensionReloader } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/reload";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { reloadExtensionsCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/extension-reload";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

describe("extension reload in a running session", () => {
	let kit: LeanSessionKit;
	let eventBus: EventBus;
	let logPath: string;

	const write = (name: string, source: string) => {
		const file = kit.dir.join(name);
		fs.writeFileSync(file, source);
		return file;
	};
	const extension = (name: string, body: string) => write(name, `export default function(pi) { ${body} }`);
	const log = (label: string) => `require("node:fs").appendFileSync(${JSON.stringify(logPath)}, ${label} + "\\n")`;
	const logged = () => (fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8").trim().split("\n") : []);
	const lifecycle = (label: string) => `
		pi.on("session_start", () => { ${log(`"start ${label}"`)}; });
		pi.on("session_shutdown", event => { ${log(`"stop ${label} " + event.reason`)}; });`;
	const tool = (name: string, answer: string) => `
		pi.registerTool({
			name: ${JSON.stringify(name)}, label: "Probe", description: "Answers " + ${answer},
			parameters: pi.typebox.Type.Object({}),
			execute: async () => ({ content: [{ type: "text", text: ${answer} }], details: {} }),
		});`;

	const start = async (paths: string[], options: { tools?: string[] } = {}): Promise<AgentSession> => {
		const session = await kit.start({
			settings: Settings.isolated(),
			eventBus,
			preloadedExtensions: await loadExtensions(paths, kit.dir.path(), eventBus),
			rules: [],
			preloadedCustomToolPaths: (options.tools ?? []).map(path => ({ path })),
			toolNames: ["read"],
		});
		await session.extensionRunner!.emit({ type: "session_start" });
		return session;
	};
	const reloader = (session: AgentSession): ExtensionReloader => {
		if (!session.extensionReloader) throw new Error("the session has no extension reloader");
		return session.extensionReloader;
	};
	/** What the model gets from calling `name` now; `undefined` when it has no such tool. */
	const answerOf = async (session: AgentSession, name: string): Promise<string | undefined> => {
		const live = session.agent.state.tools.find(candidate => candidate.name === name);
		const [content] = (await live?.execute("call", {}))?.content ?? [];
		return content?.type === "text" ? content.text : undefined;
	};

	beforeEach(() => {
		kit = new LeanSessionKit("omp-ext-reload-");
		eventBus = new EventBus();
		logPath = kit.dir.join("lifecycle.log");
	});
	afterEach(async () => {
		await kit[Symbol.asyncDispose]();
	});

	it("runs the edited source, its imports included, and restarts only that extension", async () => {
		write("answer.ts", `export const answer = "one";`);
		const source = (extra: string) =>
			`import { answer } from "./answer.ts"; export default function(pi) { ${tool("probe", "answer")} ${extra} }`;
		const edited = write("edited.ts", source(`${tool("dropped", `"old"`)} ${lifecycle("edited")}`));
		const neighbor = extension("neighbor.ts", lifecycle("neighbor"));
		const session = await start([edited, neighbor]);
		expect(await answerOf(session, "probe")).toBe("one");
		expect(await answerOf(session, "dropped")).toBe("old");

		write("answer.ts", `export const answer = "two";`);
		write("edited.ts", source(`${tool("added", `"new"`)} ${lifecycle("edited v2")}`));
		expect(await reloader(session).reload([edited])).toEqual({ reloaded: [edited], loaded: [], failed: [] });

		expect(await answerOf(session, "probe")).toBe("two");
		expect(await answerOf(session, "added")).toBe("new");
		expect(await answerOf(session, "dropped")).toBeUndefined();
		expect(logged()).toEqual(["start edited", "start neighbor", "stop edited reload", "start edited v2"]);
		// It keeps its place, so which extension wins a shared name does not change.
		expect(session.extensionRunner!.getExtensionPaths().slice(0, 2)).toEqual([edited, neighbor]);
	});

	it("takes the replaced version's timers and event subscriptions with it", async () => {
		const body = (label: string) => `
			pi.events.on("probe", () => { ${log(`"event ${label}"`)}; });
			pi.on("session_start", (_event, ctx) => { ctx.setInterval(() => { ${log(`"tick ${label}"`)}; }, 5); });`;
		const path = extension("background.ts", body("old"));
		const session = await start([path]);
		await Bun.sleep(30);
		expect(logged()).toContain("tick old");

		extension("background.ts", body("new"));
		await reloader(session).reload([path]);
		fs.rmSync(logPath, { force: true });
		eventBus.emit("probe", undefined);
		await Bun.sleep(30);

		expect(new Set(logged())).toEqual(new Set(["event new", "tick new"]));
	});

	it("keeps the running version when the new one does not load, and says why until it does", async () => {
		const path = extension("fragile.ts", `${tool("probe", `"works"`)} ${lifecycle("fragile")}`);
		const session = await start([path]);

		for (const broken of [
			`export default function(pi) { oops oops`,
			`export default () => { throw new Error("boom"); }`,
		]) {
			write("fragile.ts", broken);
			const report = await reloader(session).reload([path]);
			expect(report).toMatchObject({ reloaded: [], loaded: [], failed: [{ path }] });
			expect(await answerOf(session, "probe")).toBe("works");
		}
		expect(logged()).toEqual(["start fragile"]);
		const listed = async () => (await reloader(session).list()).find(entry => entry.path === path);
		expect(await listed()).toMatchObject({ state: "running", error: expect.stringContaining("boom") });

		extension("fragile.ts", tool("probe", `"fixed"`));
		await reloader(session).reload([path]);
		expect(await answerOf(session, "probe")).toBe("fixed");
		expect(await listed()).toMatchObject({ state: "running", error: undefined });
	});

	it("loads an extension that failed at startup once it is fixed", async () => {
		const path = write("late.ts", `export default function(pi) { oops oops`);
		const session = await start([path]);
		expect((await reloader(session).list()).find(entry => entry.path === path)).toMatchObject({ state: "unloaded" });

		extension("late.ts", `${tool("probe", `"here"`)} ${lifecycle("late")}`);
		expect(await reloader(session).reload([path])).toMatchObject({ loaded: [path], failed: [] });
		expect(await answerOf(session, "probe")).toBe("here");
		expect(logged()).toEqual(["start late"]);
		expect(session.extensionPaths).toContain(path);
	});

	it("brings back the built-in tool an earlier version replaced", async () => {
		const path = extension("override.ts", tool("read", `"overridden"`));
		const session = await start([path]);
		expect(await answerOf(session, "read")).toBe("overridden");

		extension("override.ts", "");
		await reloader(session).reload([path]);
		const file = write("note.txt", "from disk");
		const read = session.agent.state.tools.find(candidate => candidate.name === "read");
		expect(JSON.stringify(await read?.execute("call", { path: file }))).toContain("from disk");
	});

	it("reloads a custom tool file, and keeps the tools running while one of them is broken", async () => {
		const custom = (answer: string) => `
			import { suffix } from "./suffix.ts";
			export default pi => ({
				name: "custom_probe", label: "Probe", description: "Custom probe",
				parameters: pi.typebox.Type.Object({}),
				execute: async () => ({ content: [{ type: "text", text: ${JSON.stringify(answer)} + suffix }] }),
			});`;
		write("suffix.ts", `export const suffix = "!";`);
		const path = write("custom-probe.ts", custom("one"));
		const session = await start([], { tools: [path] });
		expect(await answerOf(session, "custom_probe")).toBe("one!");

		write("custom-probe.ts", "export default oops oops");
		expect((await reloader(session).reload([path])).failed).toMatchObject([{ path }]);
		expect(await answerOf(session, "custom_probe")).toBe("one!");

		write("suffix.ts", `export const suffix = "?";`);
		write("custom-probe.ts", custom("two"));
		expect(await reloader(session).reload([path])).toEqual({ reloaded: [path], loaded: [], failed: [] });
		expect(await answerOf(session, "custom_probe")).toBe("two?");
	});

	it("replaces the providers it registered and keeps a flag the user set", async () => {
		const body = (model: string, flag: string) => `
			pi.registerFlag("probe-mode", { type: "string", default: ${JSON.stringify(flag)} });
			pi.registerFlag("probe-level", { type: "string", default: ${JSON.stringify(flag)} });
			pi.registerProvider("probe-provider", {
				baseUrl: "https://example.invalid/v1", apiKey: "PROBE_KEY", api: "openai-completions",
				models: [{ id: ${JSON.stringify(model)}, name: "Probe", reasoning: false, input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 100 }],
			});`;
		const path = extension("provider.ts", body("first", "a"));
		const session = await start([path]);
		session.extensionRunner!.setFlagValue("probe-mode", "chosen");

		extension("provider.ts", body("second", "b"));
		expect((await reloader(session).reload([path])).failed).toEqual([]);
		expect(session.modelRegistry.find("probe-provider", "first")).toBeUndefined();
		expect(session.modelRegistry.find("probe-provider", "second")?.contextWindow).toBe(1000);
		const flags = session.extensionRunner!.getFlagValues();
		expect([flags.get("probe-mode"), flags.get("probe-level")]).toEqual(["chosen", "b"]);
	});

	it("reloads by name through the command and names what it can reload otherwise", async () => {
		const path = extension("greeter.ts", tool("probe", `"one"`));
		const session = await start([path]);
		const said: string[] = [];
		const runtime = {
			session,
			cwd: kit.dir.path(),
			output: (text: string) => void said.push(text),
			warn: (text: string) => void said.push(`! ${text}`),
			reloadPlugins: async () => void said.push("(plugins)"),
		};
		const run = (query: string) => reloadExtensionsCommand(query, runtime, async name => name === "skills-only");

		extension("greeter.ts", tool("probe", `"two"`));
		await run("greeter");
		expect(await answerOf(session, "probe")).toBe("two");
		write("greeter.ts", "export default 1;");
		await run("greeter");
		await run("gretter");
		await run("skills-only");
		expect(said).toEqual([
			"Reloaded greeter",
			expect.stringMatching(/^! greeter did not load; the previous version still runs: .*factory/),
			`! No extension or plugin named "gretter". Available: greeter`,
			"(plugins)",
			"Reloaded skills-only: its skills, commands and MCP servers (it has no extension code)",
		]);
	});
});
