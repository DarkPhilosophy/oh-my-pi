import type { MessagePort } from "node:worker_threads";
import { isRecord, withTimeout } from "@oh-my-pi/pi-utils";
import type { ConnectionTransport } from "puppeteer-core";
import { ToolError } from "../../tool-errors";
import { isLoopbackRelayUrl } from "./kind";

export const DEFAULT_FIREFOX_BIDI_URL = "ws://127.0.0.1:9222/session";
const SESSION_END_TIMEOUT_MS = 1_500;

export function validateFirefoxWebSocketUrl(rawUrl: string): string {
	let url: URL;
	try {
		url = new URL(rawUrl);
	} catch {
		throw new ToolError(`Invalid Firefox WebDriver BiDi endpoint: ${rawUrl}`);
	}
	if (url.protocol !== "ws:" && url.protocol !== "wss:") {
		throw new ToolError(`Firefox WebDriver BiDi endpoint must use ws:// or wss:// (got ${url.protocol})`);
	}
	if (!isLoopbackRelayUrl(url.href)) {
		throw new ToolError(`Refusing non-loopback Firefox WebDriver BiDi endpoint: ${url.hostname}`);
	}
	return url.href.replace(/\/$/, "");
}

/** Puppeteer in the worker uses a port instead of owning the Firefox socket. */
export function firefoxWorkerTransport(port: MessagePort): ConnectionTransport {
	const transport: ConnectionTransport = {
		send: message => port.postMessage(message),
		close: () => port.close(),
	};
	port.on("message", (message: unknown) => {
		if (typeof message === "string") transport.onmessage?.(message);
	});
	port.on("close", () => transport.onclose?.());
	return transport;
}

function bidiPacket(message: string): Record<string, unknown> | undefined {
	try {
		const packet: unknown = JSON.parse(message);
		return isRecord(packet) ? packet : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Keep the original BiDi connection alive after a worker crash. Firefox does not end a session when a socket closes
 * and does not provide a second connection address for a session created directly on its BiDi endpoint.
 */
export function bridgeFirefoxSession(endpoint: string, port: MessagePort): () => Promise<void> {
	const socket = new WebSocket(validateFirefoxWebSocketUrl(endpoint));
	const queued: string[] = [];
	const fallbackEndId = Number.MAX_SAFE_INTEGER;
	const ended = Promise.withResolvers<void>();
	let creating: { id: number; settled: PromiseWithResolvers<void> } | undefined;
	let ending: number | undefined;
	let ownsSession = false;
	let closing: Promise<void> | undefined;
	const send = (message: string): void => {
		if (message.includes('"session.new"') || message.includes('"session.end"')) {
			const packet = bidiPacket(message);
			if (typeof packet?.id === "number") {
				if (packet.method === "session.new") creating = { id: packet.id, settled: Promise.withResolvers<void>() };
				if (packet.method === "session.end") ending = packet.id;
			}
		}
		socket.send(message);
	};
	port.on("message", (message: unknown) => {
		if (closing || typeof message !== "string") return;
		if (socket.readyState === WebSocket.OPEN) send(message);
		else if (socket.readyState === WebSocket.CONNECTING) queued.push(message);
	});
	socket.addEventListener("open", () => {
		if (!closing) for (const message of queued) send(message);
		queued.length = 0;
	});
	socket.addEventListener("message", event => {
		const message: unknown = event.data;
		if (typeof message !== "string") return;
		if (creating || ending !== undefined || closing) {
			const reply = bidiPacket(message);
			if (creating && reply?.id === creating.id) {
				ownsSession = reply.type === "success";
				creating.settled.resolve();
				creating = undefined;
			}
			if (reply && reply.id === ending) {
				if (reply.type === "success") ownsSession = false;
				ending = undefined;
			}
			if (reply?.id === fallbackEndId) {
				ended.resolve();
				return;
			}
		}
		if (!closing) port.postMessage(message);
	});
	socket.addEventListener("close", () => {
		port.close();
		creating?.settled.resolve();
		ended.resolve();
	});
	const finish = async (): Promise<void> => {
		await creating?.settled.promise;
		if (!ownsSession || socket.readyState !== WebSocket.OPEN) return;
		// This is the socket on which our own session.new succeeded, never another client's socket.
		socket.send(JSON.stringify({ id: fallbackEndId, method: "session.end", params: {} }));
		await ended.promise;
	};
	return () =>
		(closing ??= withTimeout(finish(), SESSION_END_TIMEOUT_MS, "Timed out ending the Firefox BiDi session").finally(
			() => {
				port.close();
				socket.close();
			},
		));
}

export function explainFirefoxConnectError(error: unknown): unknown {
	if (
		!(error instanceof Error) ||
		!/^Protocol error \(session\.new\): session not created[: ]+Maximum number of active sessions\b/.test(
			error.message,
		)
	)
		return error;
	return new ToolError(
		'Firefox already has an active WebDriver BiDi session. Close the automation client using Firefox and retry. If that client already exited, restart Firefox to release its session. To use a separate browser without touching Firefox, pass app: "chromium".',
		{ cause: error },
	);
}
