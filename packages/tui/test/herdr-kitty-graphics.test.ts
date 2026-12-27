import { describe, expect, it } from "bun:test";
import { createServer } from "node:net";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createTerminalDriver } from "../src/driver";
import { KITTY_PLACEHOLDER } from "../src/driver/images/kitty";
import { canUseHerdrKittyGraphics } from "../src/driver/mux/detect";
import {
	canDiscoverHerdrKittyGraphics,
	canUseHerdrNativeTransport,
	discoverHerdrCapabilities,
} from "../src/driver/mux/herdr";
import { encodeTspJson } from "../src/native";
import { createRoot } from "../src/reactive";
import { memoryTerminal } from "../src/testing/memory-terminal";

const PANE = { HERDR_ENV: "1", HERDR_PANE_ID: "pane-old", TERM: "xterm-256color" };

async function withDaemon<T>(
	capabilities: unknown,
	run: (env: Record<string, string>, requests: () => number, ping: Promise<void>, closed: Promise<void>) => Promise<T>,
): Promise<T> {
	const dir = TempDir.createSync("herdr-kitty-");
	const socketPath = path.join(dir.path(), "api.sock");
	let requests = 0;
	const ping = Promise.withResolvers<void>();
	const closed = Promise.withResolvers<void>();
	const server = createServer(socket => {
		let buffer = "";
		socket.once("close", closed.resolve);
		socket.on("data", data => {
			buffer += data.toString();
			if (!buffer.includes("\n")) return;
			requests++;
			const request = JSON.parse(buffer);
			expect(request.method).toBe("ping");
			ping.resolve();
			void Promise.resolve(capabilities).then(capabilities => {
				if (!socket.destroyed)
					socket.end(JSON.stringify({ id: request.id, result: { type: "pong", capabilities } }) + "\n");
			});
		});
	});
	const listening = Promise.withResolvers<void>();
	server.once("error", listening.reject);
	server.listen(socketPath, listening.resolve);
	try {
		await listening.promise;
		return await run({ ...PANE, HERDR_SOCKET_PATH: socketPath }, () => requests, ping.promise, closed.promise);
	} finally {
		if (server.listening) {
			const done = Promise.withResolvers<void>();
			server.close(() => done.resolve());
			await done.promise;
		}
		dir.removeSync();
	}
}

const KITTY_ONLY = { kitty: true, native: false };
const NATIVE_ONLY = { native: true, kitty: false };

async function kittyAvailable(env: Record<string, string>): Promise<boolean> {
	return canUseHerdrKittyGraphics(env) || (await discoverHerdrCapabilities(env, KITTY_ONLY)).kitty;
}

function check(capabilities: unknown, env: Record<string, string> = {}) {
	return withDaemon(capabilities, async (pane, requests) => {
		const result = await kittyAvailable({ ...pane, ...env });
		return { result, requests: requests() };
	});
}

describe("Herdr Kitty forwarding discovery", () => {
	it("accepts a marker-free pane whose daemon advertises kitty_graphics", async () => {
		expect(await check({ kitty_graphics: true })).toEqual({ result: true, requests: 1 });
	});

	it.each([undefined, {}, { kitty_graphics: false }, { kitty_graphics: "true" }, { native_transport: true }])(
		"fails closed for absent or invalid capability %j",
		async capabilities => {
			expect((await check(capabilities)).result).toBe(false);
		},
	);

	it("trusts the spawn marker without contacting the daemon", async () => {
		expect(await check({ kitty_graphics: false }, { HERDR_KITTY_GRAPHICS: "1" })).toEqual({
			result: true,
			requests: 0,
		});
	});

	it("never second-guesses an explicit marker value", async () => {
		expect(await check({ kitty_graphics: true }, { HERDR_KITTY_GRAPHICS: "0" })).toEqual({
			result: false,
			requests: 0,
		});
	});

	it.each(["TMUX", "STY", "ZELLIJ", "CMUX_WORKSPACE_ID", "WMUX", "WMUX_SURFACE_ID", "HERDR_PLUGIN_ID"])(
		"does not contact the API in nested %s",
		async key => {
			expect(await check({ kitty_graphics: true }, { [key]: "x" })).toEqual({ result: false, requests: 0 });
		},
	);

	it.each(["tmux-256color", "SCREEN-256color"])("does not contact the API with nested TERM %s", async TERM => {
		expect(await check({ kitty_graphics: true }, { TERM })).toEqual({ result: false, requests: 0 });
	});

	it("needs pane identity and a socket", () => {
		expect(canDiscoverHerdrKittyGraphics({ ...PANE, HERDR_SOCKET_PATH: "/x" })).toBe(true);
		expect(canDiscoverHerdrKittyGraphics({ ...PANE })).toBe(false);
		expect(canDiscoverHerdrKittyGraphics({ HERDR_ENV: "1", TERM: "xterm", HERDR_SOCKET_PATH: "/x" })).toBe(false);
	});

	it("fails closed when the socket is unavailable", async () => {
		expect(await kittyAvailable({ ...PANE, HERDR_SOCKET_PATH: path.join("/nonexistent", "api.sock") })).toBe(false);
	});
});

describe("Herdr native relay discovery", () => {
	it.each([undefined, {}, { native_transport: false }, { native_transport: "true" }, { kitty_graphics: true }])(
		"does not treat an absent or invalid native capability as a relay: %j",
		async capabilities => {
			await withDaemon(capabilities, async (env, requests) => {
				expect((await discoverHerdrCapabilities(env, NATIVE_ONLY)).native).toBe(false);
				expect(requests()).toBe(1);
			});
		},
	);

	it.each([
		...[
			"TMUX",
			"STY",
			"ZELLIJ",
			"CMUX_WORKSPACE_ID",
			"CMUX_SURFACE_ID",
			"CMUX_REMOTE_TRANSPORT",
			"CMUX_SOCKET_PATH",
			"WMUX",
			"WMUX_SURFACE_ID",
			"HERDR_PLUGIN_ID",
		].map(key => ({ [key]: "" })),
		{ TERM: "tmux-256color" },
		{ TERM: "SCREEN-256color" },
		{ HERDR_NATIVE_TRANSPORT: "0" },
		{ PI_TUI_NATIVE: "0" },
	])("neither discovers nor trusts a relay through %j", async override => {
		await withDaemon({ native_transport: true }, async (env, requests) => {
			const scoped = { ...env, ...override };
			expect((await discoverHerdrCapabilities(scoped, NATIVE_ONLY)).native).toBe(false);
			expect(canUseHerdrNativeTransport({ HERDR_NATIVE_TRANSPORT: "1", ...scoped })).toBe(false);
			expect(requests()).toBe(0);
		});
	});

	it("fails closed when the socket is missing or the daemon never answers", async () => {
		expect(
			(
				await discoverHerdrCapabilities(
					{ ...PANE, HERDR_SOCKET_PATH: path.join("/nonexistent", "api.sock") },
					NATIVE_ONLY,
				)
			).native,
		).toBe(false);
		const response = Promise.withResolvers<unknown>();
		await withDaemon(response.promise, async (env, requests, ping, closed) => {
			const waiting = discoverHerdrCapabilities(env, NATIVE_ONLY);
			await ping;
			expect((await waiting).native).toBe(false);
			await closed;
			expect(requests()).toBe(1);
		});
	});

	const hello = encodeTspJson("q", { q: "hello", v: [1], app: "omp" });
	const reply = encodeTspJson("r", { r: "hello", v: 1, term: "tern", kinds: ["col", "text"] });

	it.each([
		[{ HERDR_NATIVE_TRANSPORT: "1" }, true],
		[{}, false],
		[{ HERDR_NATIVE_TRANSPORT: "0" }, false],
		[{ HERDR_NATIVE_TRANSPORT: "1", TMUX: "nested" }, false],
		[{ HERDR_NATIVE_TRANSPORT: "1", TERM: "screen" }, false],
		[{ HERDR_NATIVE_TRANSPORT: "1", PI_TUI_NATIVE: "0" }, false],
	] as const)("sends native hello only on an eligible marked relay (%j)", async (override, probe) => {
		const terminal = memoryTerminal({
			columns: 50,
			rows: 20,
			env: { ...PANE, ...override },
			driver: { hello },
			onWrite: data => {
				if (data.includes(hello)) queueMicrotask(() => terminal.feed(reply));
			},
		});
		const driver = createTerminalDriver(terminal.options);
		try {
			await driver.start();
			expect(terminal.output.join("").includes(hello)).toBe(probe);
			expect(driver.capabilities.tsp).toBe(probe);
		} finally {
			await driver.stop();
		}
	});

	it.each(["accept", "reject", "stop"])("shares a ping for graphics and native discovery (%s)", async mode => {
		const response = Promise.withResolvers<unknown>();
		await withDaemon(response.promise, async (env, requests, ping, closed) => {
			const written = Promise.withResolvers<void>();
			const term = memoryTerminal({
				columns: 50,
				rows: 20,
				env,
				driver: { hello },
				onWrite: data => {
					if (data.includes(hello)) {
						queueMicrotask(() => term.feed(reply));
						written.resolve();
					}
				},
			});
			const driver = createTerminalDriver(term.options);
			const settled = Promise.withResolvers<void>();
			const off = driver.onHelloSettled(settled.resolve);
			try {
				await Promise.all([driver.start(), ping]);
				expect(term.output.join("")).not.toContain(hello);
				if (mode === "stop") await driver.stop();
				const before = term.output.length;
				response.resolve({ kitty_graphics: true, native_transport: mode !== "reject" });
				await closed;
				if (mode === "stop") {
					expect(term.output).toHaveLength(before);
					expect(driver.capabilities.images).toBeNull();
				} else {
					if (mode === "accept") await written.promise;
					await settled.promise;
					expect(driver.capabilities.images).toBe("kitty");
					expect(driver.capabilities.tsp).toBe(mode === "accept");
					expect(term.output.join("").includes(hello)).toBe(mode === "accept");
				}
				expect(requests()).toBe(1);
			} finally {
				off();
				await driver.stop();
			}
		});
	});
});

describe("Herdr graphics in the process driver", () => {
	const image = {
		key: "dot",
		mime: "image/png",
		widthPx: 1,
		heightPx: 1,
		data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	};

	it.each([false, true])("paints a daemon-confirmed image (placeholder opt-out: %s)", async noPlaceholders => {
		await withDaemon({ kitty_graphics: true }, async (env, requests) => {
			const term = memoryTerminal({
				columns: 50,
				rows: 20,
				env: { ...env, ...(noPlaceholders ? { PI_NO_KITTY_PLACEHOLDERS: "1" } : {}) },
			});
			const driver = createTerminalDriver(term.options);
			const ready = Promise.withResolvers<void>();
			const cleanup = driver.onCapabilities(caps => {
				if (caps.images === "kitty") ready.resolve();
			});
			try {
				await driver.start();
				await ready.promise;
				expect(requests()).toBe(1);
				const rows = createRoot(dispose => {
					try {
						return driver.images.rows(image, { fallback: "dot" });
					} finally {
						dispose();
					}
				});
				expect(rows.state).toBe("image");
				expect(rows.rows.join("").includes(KITTY_PLACEHOLDER)).toBe(!noPlaceholders);
			} finally {
				cleanup();
				await driver.stop();
			}
		});
	});

	it("does not ask the daemon to override a user-selected protocol", async () => {
		await withDaemon({ kitty_graphics: true }, async (env, requests) => {
			const term = memoryTerminal({ columns: 50, rows: 20, env: { ...env, PI_FORCE_IMAGE_PROTOCOL: "sixel" } });
			const driver = createTerminalDriver(term.options);
			try {
				await driver.start();
				expect(driver.capabilities.images).toBe("sixel");
				expect(requests()).toBe(0);
			} finally {
				await driver.stop();
			}
		});
	});
});
