import { isEnoent, isRecord, TempDir } from "@oh-my-pi/pi-utils";
import type { Subprocess } from "bun";
import { ToolAbortError, ToolError } from "../../tool-errors";

const START_TIMEOUT_MS = 15_000;
const READY_INTERVAL_MS = 40;
const STOP_GRACE_MS = 2_000;
const LOOPBACK = "127.0.0.1";
const WEBSOCKET_PATH = "/devtools/browser";

export interface ObscuraHost {
	readonly pid: number;
	readonly wsEndpoint: string;
	close(): Promise<void>;
}

/** Validate Obscura 0.2.8's atomically published ready record without trusting its endpoint. */
export function obscuraReadyEndpoint(record: unknown, pid: number): string {
	if (
		!isRecord(record) ||
		record.pid !== pid ||
		record.host !== LOOPBACK ||
		typeof record.port !== "number" ||
		!Number.isInteger(record.port) ||
		record.port <= 0 ||
		record.port > 65535 ||
		record.websocket_path !== WEBSOCKET_PATH
	) {
		throw new ToolError("Invalid Obscura ready record; expected this process's loopback endpoint");
	}
	return `ws://${LOOPBACK}:${record.port}${WEBSOCKET_PATH}`;
}

/** Run the standard engine in its own process and private, ephemeral working directory. */
export async function launchObscuraHost(executable: string, signal?: AbortSignal): Promise<ObscuraHost> {
	if (signal?.aborted) throw new ToolAbortError("Obscura open aborted");
	const directory = await TempDir.create("@omp-obscura-");
	const readyFile = directory.join("ready.json");
	let child: Subprocess | undefined;
	let closing: Promise<void> | undefined;
	const close = (): Promise<void> => {
		return (closing ??= (async () => {
			try {
				if (child && child.exitCode === null && child.signalCode === null) {
					child.kill("SIGTERM");
					const stopped = await Promise.race([
						child.exited.then(() => true),
						Bun.sleep(STOP_GRACE_MS).then(() => false),
					]);
					if (!stopped && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
					await child.exited;
				}
			} finally {
				await directory.remove();
			}
		})());
	};
	try {
		if (signal?.aborted) throw new ToolAbortError("Obscura open aborted");
		// No inherited credentials, proxies, or OBSCURA_* overrides: the engine's file, private-network
		// and browser-origin protections stay at their defaults.
		const env: Record<string, string> = { HOME: directory.path(), USERPROFILE: directory.path() };
		for (const name of ["PATH", "LANG", "LC_ALL", "SystemRoot", "WINDIR"]) {
			const value = process.env[name];
			if (value !== undefined) env[name] = value;
		}
		try {
			child = Bun.spawn([executable, "serve", "--host", LOOPBACK, "--port", "0", "--ready-file", readyFile], {
				cwd: directory.path(),
				env,
				stdin: "ignore",
				stdout: "ignore",
				stderr: "ignore",
			});
		} catch (error) {
			throw new ToolError("Could not start Obscura; install the standard Obscura v0.2.8 executable", {
				cause: error,
			});
		}
		const deadline = performance.now() + START_TIMEOUT_MS;
		while (performance.now() < deadline) {
			if (signal?.aborted) throw new ToolAbortError("Obscura open aborted");
			if (child.exitCode !== null || child.signalCode !== null) {
				throw new ToolError(`Obscura exited before it reported readiness (${child.exitCode ?? child.signalCode})`);
			}
			try {
				const record: unknown = await Bun.file(readyFile).json();
				return { pid: child.pid, wsEndpoint: obscuraReadyEndpoint(record, child.pid), close };
			} catch (error) {
				if (!isEnoent(error)) throw error;
			}
			await Bun.sleep(READY_INTERVAL_MS);
		}
		throw new ToolError("Obscura timed out before it reported readiness");
	} catch (error) {
		await close();
		throw error;
	}
}
