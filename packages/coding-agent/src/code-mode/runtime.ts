import * as path from "node:path";
import { Worker } from "node:worker_threads";
import { loadQuickJSWasm } from "@earendil-works/pi-codemode";
import { CodemodeSandboxBase, type CodemodeTool, type CodemodeResult } from "@earendil-works/pi-codemode/portable";
import { workerHostEntry } from "@oh-my-pi/pi-utils/worker-host";
import wasmPath from "quickjs-wasi/quickjs.wasm" with { type: "file" };
import { CODE_MODE_WORKER_ARG } from "../cli/worker-selectors";
import { Semaphore } from "../task/parallel";

// A fresh VM per script. Capacity belongs to a worker until it actually exits,
// not just until a cancelled cell returns to the caller.
const workers = new Semaphore(4);
const MAX_CALLS = 128;
const MEMORY_LIMIT = 32 * 1024 * 1024;

export async function executeCode(
	code: string,
	options: { tools: CodemodeTool[]; globals?: CodemodeTool[]; timeoutMs: number; signal?: AbortSignal },
): Promise<CodemodeResult> {
	const { signal, timeoutMs, tools, globals } = options;
	signal?.throwIfAborted();
	// Bun emits a relative asset path in the npm bundle, absolute paths in source and compiled builds.
	const wasm = await loadQuickJSWasm(path.resolve(import.meta.dir, wasmPath));
	const sandbox = new CodemodeSandboxBase(
		{ tools, globals, timeoutMs, memoryLimitBytes: MEMORY_LIMIT },
		(data, events) => {
			// Keep canonical names even for tools that normalize to the same JS identifier.
			for (const tool of data.tools) tool.jsName = tool.name;
			const interrupt = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
			const host = workerHostEntry();
			const worker = new Worker(host ?? new URL("./worker-entry.ts", import.meta.url), {
				argv: host ? [CODE_MODE_WORKER_ARG] : [],
				workerData: { ...data, wasm, interrupt },
			});
			started = true;
			worker.once("exit", code => {
				workers.release();
				events.failure({ kind: "sandbox", message: `Code Mode worker exited (${code})` });
			});
			worker.on("error", error => events.failure({ kind: "sandbox", message: String(error) }));
			let calls = 0;
			worker.on("message", message => {
				if (message?.type === "call" && ++calls > MAX_CALLS) {
					events.failure({ kind: "sandbox", message: `Code Mode exceeded ${MAX_CALLS} calls` });
					return;
				}
				events.message(message);
			});
			return {
				post: message => worker.postMessage(message),
				async stop() {
					// Bun cannot interrupt a spinning WASM loop with terminate() alone.
					Atomics.store(new Int32Array(interrupt), 0, 1);
					void worker.terminate().catch(() => undefined);
					worker.unref();
				},
			};
		},
	);
	let started = false;
	await workers.acquire(signal);
	try {
		return await sandbox.execute(code, { signal });
	} finally {
		if (!started) workers.release();
		await sandbox.close();
	}
}

export async function smokeTestCodeMode(): Promise<void> {
	const result = await executeCode("return (await tools.double(21)) + ':' + typeof Bun", {
		tools: [{ name: "double", execute: value => Number(value) * 2 }],
		timeoutMs: 15000,
	});
	if (!result.ok) throw new Error(result.error.message);
	if (result.value !== "42:undefined") throw new Error("Code Mode worker failed isolation or dispatch");
}
