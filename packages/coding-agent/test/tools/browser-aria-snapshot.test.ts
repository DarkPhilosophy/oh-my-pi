import { describe, expect, it } from "bun:test";
import {
	diffAriaSnapshot,
	parseAriaRefSelector,
	postProcessAriaSnapshot,
} from "@oh-my-pi/pi-coding-agent/tools/browser";
import { captureAriaSnapshot, resolveAriaRefHandle } from "@oh-my-pi/pi-coding-agent/tools/browser/aria/aria-snapshot";
import { ensureChromiumExecutable, loadPuppeteer } from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import { chromiumAvailable } from "./chromium-probe";

const CHROMIUM_AVAILABLE = await chromiumAvailable();

describe("parseAriaRefSelector", () => {
	it("reads aria-ref prefixes and bare eN/@eN ids, and no other selector", () => {
		// Bare ids are copied from `[ref=e501]` snapshot output; read as CSS tag selectors they timed out.
		const ids = {
			"aria-ref=e5": "e5",
			"aria-ref/e12": "e12",
			"ariaref/e0": "e0",
			"  aria-ref=e7  ": "e7",
			"@e5": "e5",
			" e501 ": "e501",
		};
		for (const [selector, id] of Object.entries(ids)) expect(parseAriaRefSelector(selector)).toBe(id);
		for (const selector of ["button#go", "text/Submit", "aria-ref=button", "aria-ref=", "e5x", "section e5"]) {
			expect(parseAriaRefSelector(selector)).toBeNull();
		}
	});

	it("rejects non-string selectors (handle/Promise) with a recovery-naming ToolError", () => {
		// Regression: tab.click(await tab.id(n)) used to throw the opaque minified `A.trim is not a function`.
		const handle = {
			click: async () => {},
			asElement() {
				return this;
			},
		};
		const promise = Promise.resolve(handle);
		for (const [selector, message] of [
			[handle, /must be a string; got an element handle.*tab\.id\(n\)\.click\(\)/s],
			[{ timeout: 8000 }, /got an options object/],
			[undefined, /got no selector \(null\/undefined passed\)/],
			[null, /got no selector \(null\/undefined passed\)/],
			[promise, /got a Promise \(missing await\?\)/],
		] as const) {
			expect(() => parseAriaRefSelector(selector as never)).toThrow(message);
		}
	});
});

describe("ARIA refs of aliases sharing a page", () => {
	it.skipIf(!CHROMIUM_AVAILABLE)(
		"survive another alias's snapshot, and never name an element of a document the alias did not see",
		async () => {
			const puppeteer = await loadPuppeteer();
			const browser = await puppeteer.launch({
				executablePath: await ensureChromiumExecutable(),
				headless: true,
				args: ["--no-sandbox"],
			});
			try {
				const page = await browser.newPage();
				const refOf = (snapshot: string, name: string): string => {
					const ref = snapshot.match(new RegExp(`"${name}".*?\\[ref=(e\\d+)\\]`))?.[1];
					if (!ref) throw new Error(`No ref for ${name} in ${snapshot}`);
					return ref;
				};
				const show = (...names: string[]) =>
					page.goto(`data:text/html,${names.map(name => `<button>${name}</button>`).join("")}`);

				await show("First", "Second");
				const second = refOf(await captureAriaSnapshot(page, null, {}, "alias-a"), "Second");
				await captureAriaSnapshot(page, null, {}, "alias-b");
				const handle = await resolveAriaRefHandle(page, second, "alias-a");
				expect(await handle?.evaluate(element => element.textContent)).toBe("Second");

				await show("Other", "Delete everything");
				const other = refOf(await captureAriaSnapshot(page, null, {}, "alias-b"), "Delete everything");
				expect(other).toBe(second);
				expect(await resolveAriaRefHandle(page, second, "alias-a")).toBeNull();
			} finally {
				await browser.close();
			}
		},
		30_000,
	);
});

describe("aria snapshot post-processing and diffing", () => {
	it("filters to interactive paths, drops empty wrappers, and appends link hrefs", () => {
		const snapshot = [
			"- document [ref=e1]:",
			'  - main "Account" [ref=e2]:',
			'    - paragraph "Static copy" [ref=e3]',
			"    - generic [ref=e4]:",
			'      - button "Save" [ref=e5]',
			'    - link "Help" [ref=e6]',
			"    - generic [ref=e7]:",
			'      - paragraph "Details" [ref=e8]',
		].join("\n");
		const interactive = postProcessAriaSnapshot(snapshot, { interactive: true });
		for (const kept of ['main "Account" [ref=e2]', 'button "Save" [ref=e5]', 'link "Help" [ref=e6]']) {
			expect(interactive).toContain(kept);
		}
		expect(interactive).not.toContain("Static copy");

		const compact = postProcessAriaSnapshot(snapshot, { compact: true });
		expect(compact).toContain("generic [ref=e4]");
		expect(compact).not.toContain("generic [ref=e7]");
		expect(compact).toContain('paragraph "Details" [ref=e8]');

		expect(postProcessAriaSnapshot(snapshot, { urls: true }, { e6: "https://example.com/help" })).toContain(
			'link "Help" [ref=e6] [href="https://example.com/help"]',
		);
	});

	it("returns stable unchanged revisions, a line delta, and a full snapshot on a new URL", () => {
		const baselines = new Map<string, { url: string; revision: number; snapshot: string }>();
		const initial = Array.from({ length: 30 }, (_, index) => `line ${index}`).join("\n");
		const changed = initial.replace("line 15", "changed");
		const diff = (url: string, snapshot: string) =>
			diffAriaSnapshot(baselines, "key", `https://example.com/${url}`, snapshot);
		expect(diff("a", initial)).toMatchObject({ status: "full", revision: 1 });
		expect(diff("a", initial)).toEqual({ status: "unchanged", revision: 1 });
		expect(diff("a", changed)).toMatchObject({ status: "delta", revision: 2, baseRevision: 1 });
		expect(diff("b", changed)).toMatchObject({ status: "full", revision: 3 });
	});
});
