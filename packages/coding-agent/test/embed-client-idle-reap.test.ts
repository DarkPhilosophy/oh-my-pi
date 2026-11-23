// The daemon owns the worker; this client owns its tunnel and lease. Test that
// idleness releases the lease and the next request replays the model and cache.
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { MnemopiEmbedClient, type MnemopiEmbedTransport } from "../src/mnemopi/embed-client";
import type { MnemopiEmbedCall, MnemopiEmbedWorkerOutbound } from "../src/mnemopi/embed-protocol";

interface FakeTunnel {
	sent: MnemopiEmbedCall[];
	closed: boolean;
}

/** One tunnel per lease, with replies taking a normal asynchronous round-trip. */
function connectRecorder(tunnels: FakeTunnel[]) {
	return (_spec: unknown, receive: (message: MnemopiEmbedWorkerOutbound) => void): MnemopiEmbedTransport => {
		const tunnel: FakeTunnel = { sent: [], closed: false };
		tunnels.push(tunnel);
		return {
			send(message) {
				if (tunnel.closed) throw new Error("Cannot send to a released lease");
				tunnel.sent.push(message);
				queueMicrotask(() =>
					receive(
						message.type === "init"
							? { type: "ready", id: message.id }
							: { type: "vectors", id: message.id, vectors: [[1, 2, 3]] },
					),
				);
			},
			async close() {
				tunnel.closed = true;
			},
		};
	};
}

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
});

describe("MnemopiEmbedClient tunnel lifetime", () => {
	test("opens no lease until the first request, releases it when idle, and replays the next embed", async () => {
		const tunnels: FakeTunnel[] = [];
		const client = new MnemopiEmbedClient(connectRecorder(tunnels), 30);
		try {
			expect(tunnels).toHaveLength(0);
			await client.load("model", "/tmp/cache");
			expect(await client.embed("model", "/tmp/cache", ["a"], undefined)).toEqual([[1, 2, 3]]);
			expect(tunnels[0]!.closed).toBe(false);
			vi.advanceTimersByTime(31);
			expect(tunnels[0]!.closed).toBe(true);
			expect(await client.embed("model", "/tmp/cache", ["b"], undefined)).toEqual([[1, 2, 3]]);
			expect(tunnels).toHaveLength(2);
			expect(tunnels[1]!.sent[0]).toMatchObject({ type: "embed", model: "model", cacheDir: "/tmp/cache" });
		} finally {
			await client.terminate();
		}
	});

	test("keeps a lease that is used again inside the idle window", async () => {
		const tunnels: FakeTunnel[] = [];
		const client = new MnemopiEmbedClient(connectRecorder(tunnels), 60);
		try {
			await client.load("model", "/tmp/cache");
			for (let i = 0; i < 4; i++) {
				vi.advanceTimersByTime(20);
				expect(await client.embed("model", "/tmp/cache", [`text ${i}`], undefined)).toEqual([[1, 2, 3]]);
			}
			expect(tunnels).toHaveLength(1);
			expect(tunnels[0]!.closed).toBe(false);
		} finally {
			await client.terminate();
		}
	});
});
