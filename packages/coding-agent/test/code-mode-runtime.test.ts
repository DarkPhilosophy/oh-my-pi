import { expect, it } from "bun:test";
import { executeCode } from "../src/code-mode/runtime";

it("interrupts runaway JavaScript and starts the next execution in an empty VM", async () => {
	const timed = await executeCode("globalThis.leak = 42; while(true) {}", { timeoutMs: 250, tools: [] });
	expect(timed).toMatchObject({ ok: false, error: { kind: "timeout" } });
	const next = await executeCode("return [typeof leak, typeof Bun, typeof process, typeof fetch, typeof require]", {
		timeoutMs: 5000,
		tools: [],
	});
	expect(next).toMatchObject({ ok: true, value: Array(5).fill("undefined") });
});

it("aborts a pending host call and refuses late output", async () => {
	const controller = new AbortController();
	const started = Promise.withResolvers<AbortSignal>();
	const done = Promise.withResolvers<string>();
	const running = executeCode("return await tools.slow()", {
		signal: controller.signal,
		timeoutMs: 5000,
		tools: [
			{
				name: "slow",
				execute: (_, { signal }) => {
					started.resolve(signal);
					return done.promise;
				},
			},
		],
	});
	const child = await started.promise;
	controller.abort();
	const result = await running;
	expect(child.aborted).toBe(true);
	done.resolve("too late");
	expect(result).toMatchObject({
		ok: false,
		error: { kind: "aborted" },
		output: [],
		calls: [{ name: "slow", status: "cancelled" }],
	});
});

it("stops a script at the call limit before dispatching excess work", async () => {
	let dispatched = 0;
	const result = await executeCode("for (let i = 0; i < 129; i++) await tools.count()", {
		timeoutMs: 5000,
		tools: [{ name: "count", execute: () => ++dispatched }],
	});
	expect(result).toMatchObject({ ok: false, error: { kind: "sandbox" } });
	expect(dispatched).toBe(128);
});
