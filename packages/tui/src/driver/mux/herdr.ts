import { createConnection } from "node:net";
import { isRecord } from "@oh-my-pi/pi-utils";
import { type Env, isDirectHerdrPane } from "./detect";

const PING_ID = "omp-native-capability";
export const HERDR_PING_TIMEOUT_MS = 250;
const MAX_REPLY_BYTES = 64 * 1024;

interface HerdrCapabilities {
	readonly native: boolean;
	readonly kitty: boolean;
}

function canDiscover(env: Env): boolean {
	return isDirectHerdrPane(env) && Boolean(env.HERDR_PANE_ID && env.HERDR_SOCKET_PATH);
}

/** Whether this direct pane already advertises a native surface relay. */
export function canUseHerdrNativeTransport(env: Env): boolean {
	return env.PI_TUI_NATIVE !== "0" && env.HERDR_NATIVE_TRANSPORT === "1" && isDirectHerdrPane(env);
}

/** Only panes predating the spawn hint need to ask the daemon. An opt-out wins. */
export function canDiscoverHerdrNativeTransport(env: Env): boolean {
	return env.PI_TUI_NATIVE !== "0" && env.HERDR_NATIVE_TRANSPORT === undefined && canDiscover(env);
}

/** A direct pane predating the spawn marker may ask its local daemon. */
export function canDiscoverHerdrKittyGraphics(env: Env): boolean {
	return !env.PASEO_TERMINAL_ID && env.HERDR_KITTY_GRAPHICS === undefined && canDiscover(env);
}

/** One read-only newline-framed ping. Invalid replies and unreachable daemons fail closed. */
async function pingCapabilities(path: string, signal?: AbortSignal): Promise<Record<string, unknown> | undefined> {
	if (signal?.aborted) return undefined;
	const socket = createConnection({ path });
	const { promise, resolve } = Promise.withResolvers<Record<string, unknown> | undefined>();
	let buffer = "";
	let bytes = 0;
	const abort = (): void => finish();
	let settled = false;
	const finish = (value?: Record<string, unknown>): void => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		signal?.removeEventListener("abort", abort);
		socket.destroy();
		resolve(value);
	};
	const timer = setTimeout(abort, HERDR_PING_TIMEOUT_MS);
	signal?.addEventListener("abort", abort, { once: true });
	socket.once("connect", () => socket.write(`${JSON.stringify({ id: PING_ID, method: "ping", params: {} })}\n`));
	socket.once("error", abort);
	socket.once("close", abort);
	socket.on("data", chunk => {
		bytes += chunk.length;
		if (bytes > MAX_REPLY_BYTES) return finish();
		buffer += chunk.toString();
		const end = buffer.indexOf("\n");
		if (end < 0) return;
		try {
			const reply: unknown = JSON.parse(buffer.slice(0, end));
			if (isRecord(reply) && reply.id === PING_ID && isRecord(reply.result) && reply.result.type === "pong") {
				const capabilities = reply.result.capabilities;
				if (isRecord(capabilities)) return finish(capabilities);
			}
		} catch {
			// An incomplete or invalid reply is not a capability advertisement.
		}
		finish();
	});
	return promise;
}

/** Share one daemon ping for the requested capabilities. Only explicit booleans count. */
export async function discoverHerdrCapabilities(
	env: Env,
	requested: HerdrCapabilities,
	signal?: AbortSignal,
): Promise<HerdrCapabilities> {
	const native = requested.native && canDiscoverHerdrNativeTransport(env);
	const kitty = requested.kitty && canDiscoverHerdrKittyGraphics(env);
	const path = env.HERDR_SOCKET_PATH;
	if (!path || (!native && !kitty)) return { native: false, kitty: false };
	try {
		const caps = await pingCapabilities(path, signal);
		return { native: native && caps?.native_transport === true, kitty: kitty && caps?.kitty_graphics === true };
	} catch {
		return { native: false, kitty: false };
	}
}
