import { expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createBrowserPrelude, resolveBrowserKind } from "@oh-my-pi/pi-coding-agent/tools/browser";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { getTab } from "../../src/tools/browser/tab-supervisor";
import { rejectionOf } from "../helpers/rejection";

function session(): ToolSession {
	return {
		cwd: process.cwd(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		getEvalKernelOwnerId: () => "obscura-test",
		settings: Settings.isolated({
			"browser.enabled": true,
			"browser.webkit": false,
			"browser.tern": false,
			"browser.cmux": false,
		}),
	};
}

it("selects Obscura only explicitly and rejects borrowing an existing tab", async () => {
	const s = session();
	const env = { PI_BROWSER_OBSCURA_PATH: "/test/obscura", PI_BROWSER_RELAY: "0" };
	expect((await resolveBrowserKind({ action: "open" }, s, env)).kind).toBe("headless");
	expect(await resolveBrowserKind({ action: "open", app: "obscura" }, s, env)).toEqual({
		kind: "obscura",
		path: "/test/obscura",
	});
	const error = await rejectionOf(resolveBrowserKind({ action: "open", app: "obscura", target: "existing" }, s, env));
	expect(error).toHaveProperty("message", expect.stringContaining("owned, headless tabs"));
});

it.skipIf(!process.env.PI_BROWSER_OBSCURA_PATH)(
	"drives isolated Obscura pages and exits its host when the last tab closes",
	async () => {
		const s = session();
		const browser = createBrowserPrelude(s);
		const first = "obscura-real-first";
		const second = "obscura-real-second";
		const invoke = (name: string, params: Record<string, unknown>) =>
			browser.invoke({ ...params, name }, { session: s, toolCallId: name });
		const openPage = (name: string, text: string) =>
			invoke(name, {
				action: "open",
				app: "obscura",
				url: `data:text/html,${encodeURIComponent(`<main>${text}</main>`)}`,
				timeout: 15,
			});
		const body = (name: string) =>
			invoke(name, {
				action: "run",
				code: "return await page.evaluate(() => document.querySelector('main').textContent);",
			});
		try {
			const open = await openPage(first, "first");
			expect(open.details).toMatchObject({ browser: "obscura" });
			await openPage(second, "second");
			const handle = getTab(first)?.browser;
			if (!handle || !("browser" in handle) || !handle.obscura) throw new Error("Missing Obscura host");
			const pid = handle.obscura.pid;
			expect(getTab(second)?.browser).toBe(handle);
			// Enumerating via the public prelude must not release connection-scoped pages.
			await invoke(first, { action: "tabs" });
			expect((await body(first)).details).toMatchObject({ value: "first" });
			expect((await body(second)).details).toMatchObject({ value: "second" });
			const capture = await invoke(first, { action: "run", code: "await tab.screenshot();" });
			const image = capture.content.find(block => block.type === "image");
			expect(image?.mimeType).toBe("image/png");
			expect(Buffer.from(image!.data, "base64").subarray(0, 8)).toEqual(Buffer.from("89504e470d0a1a0a", "hex"));
			await invoke(first, {
				action: "run",
				code: "await page.evaluate(() => { document.querySelector('main').textContent = 'in-memory edit'; });",
			});
			expect((await body(first)).details).toMatchObject({ value: "in-memory edit" });
			const timeout = await rejectionOf(invoke(first, { action: "run", code: "await wait(20_000);", timeout: 2 }));
			expect(timeout).toHaveProperty(
				"message",
				expect.stringContaining("opened a new page for the tab on a new worker"),
			);
			expect((await body(first)).details).toMatchObject({ value: "first" });
			await invoke(first, { action: "close" });
			expect((await body(second)).details).toMatchObject({ value: "second" });
			await invoke(second, { action: "close" });
			expect(() => process.kill(pid, 0)).toThrow();
		} finally {
			for (const name of [first, second]) {
				if (getTab(name)) await invoke(name, { action: "close" });
			}
		}
	},
	50_000,
);
