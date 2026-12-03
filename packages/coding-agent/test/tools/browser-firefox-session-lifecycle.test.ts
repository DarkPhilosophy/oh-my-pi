import { MessageChannel } from "node:worker_threads";
import { expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createBrowserPrelude } from "@oh-my-pi/pi-coding-agent/tools/browser";
import { connectPuppeteer, loadPuppeteer } from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import { bridgeFirefoxSession } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/firefox";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { rejectionOf } from "../helpers/rejection";

// The caller must launch a disposable Firefox profile, not point this suite at a user session.
const endpoint = process.env.OMP_TEST_FIREFOX_BIDI;

function relay() {
	const session: ToolSession = {
		cwd: process.cwd(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		getEvalKernelOwnerId: () => "firefox-session-lifecycle",
		settings: Settings.isolated({
			"browser.enabled": true,
			"browser.relayBrowser": "firefox",
			"browser.relayUrl": endpoint,
		}),
	};
	const browser = createBrowserPrelude(session);
	return (params: Record<string, unknown>) =>
		browser.invoke(
			{ name: "firefox-session-lifecycle", ...params },
			{ session, toolCallId: "firefox-session-lifecycle" },
		);
}

it("ends a newly acknowledged session on the same socket when the worker is already closing", async () => {
	const creation = Promise.withResolvers<() => void>();
	const commands: string[] = [];
	let connections = 0;
	using server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request, server) {
			if (server.upgrade(request)) return;
			return new Response(null, { status: 404 });
		},
		websocket: {
			open() {
				connections++;
			},
			message(socket, raw) {
				const { id, method } = JSON.parse(String(raw)) as { id: number; method: string };
				commands.push(method);
				const acknowledge = () => socket.send(JSON.stringify({ type: "success", id, result: {} }));
				if (method === "session.new") creation.resolve(acknowledge);
				else if (method === "session.end") acknowledge();
			},
		},
	});
	const { port1, port2 } = new MessageChannel();
	const close = bridgeFirefoxSession(`ws://${server.url.host}/session`, port1);
	try {
		port2.postMessage('{"id":1,"method":"session.new","params":{}}');
		const acknowledge = await creation.promise;
		const closing = close();
		port2.close();
		acknowledge();
		await closing;
		expect(commands).toEqual(["session.new", "session.end"]);
		expect(connections).toBe(1);
	} finally {
		port2.close();
		await close().catch(() => undefined);
	}
});

it.skipIf(!endpoint)(
	"reopens Firefox after its OMP worker dies without ending the BiDi session",
	async () => {
		const invoke = relay();
		try {
			await invoke({ action: "open", app: "relay" });
			const code = `
			const err = new Error("browser worker crash fixture");
			err.stack = "Error: browser worker crash fixture\\n    at #onFileChooser (puppeteer/Page.js:1:1)";
			Promise.reject(err);
			await Promise.withResolvers().promise;
		`;
			const failure = await rejectionOf(invoke({ action: "run", code, timeout: 10 }));
			expect(failure).toHaveProperty("message", expect.stringContaining("worker exited unexpectedly"));
			await invoke({ action: "close", all: true });
			await invoke({ action: "open", app: "relay" });
			const result = await invoke({ action: "run", code: "return await page.evaluate(() => 21 * 2);" });
			expect(result.details).toMatchObject({ value: 42 });
		} finally {
			await invoke({ action: "close", all: true });
		}
	},
	40_000,
);

it.skipIf(!endpoint)(
	"explains that an independently owned Firefox session is busy and leaves it usable",
	async () => {
		const external = await connectPuppeteer(await loadPuppeteer(), {
			browserWSEndpoint: endpoint,
			protocol: "webDriverBiDi",
			defaultViewport: null,
		});
		const invoke = relay();
		try {
			const [page] = await external.pages();
			const busy = await rejectionOf(invoke({ action: "open", app: "relay" }));
			expect(busy).toHaveProperty(
				"message",
				expect.stringContaining("Firefox already has an active WebDriver BiDi session"),
			);
			await invoke({ action: "close", all: true });
			expect(await page!.evaluate(() => 6 * 7)).toBe(42);
		} finally {
			await external.disconnect();
		}
	},
	20_000,
);
