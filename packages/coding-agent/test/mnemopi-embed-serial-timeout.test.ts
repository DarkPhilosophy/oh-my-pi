/**
 * A model-change rebuild schedules hundreds of embed batches at once. The
 * worker embeds them one at a time, but every request used to start its
 * timeout when it was sent — so batches still waiting in the worker's queue
 * timed out, the worker was SIGKILLed, the rebuild failed and restarted on the
 * next launch, pinning several cores on every omp start.
 */
import { describe, expect, it } from "bun:test";
import { MnemopiEmbedClient } from "@oh-my-pi/pi-coding-agent/mnemopi/embed-client";
import type { MnemopiEmbedCall, MnemopiEmbedWorkerOutbound } from "@oh-my-pi/pi-coding-agent/mnemopi/embed-protocol";

describe("mnemopi embed client under a queued rebuild", () => {
	it("sends the next batch only after the previous daemon request settles", async () => {
		const sent: MnemopiEmbedCall[] = [];
		let reply: ((msg: MnemopiEmbedWorkerOutbound) => void) | undefined;
		const client = new MnemopiEmbedClient((_spec, onMessage) => {
			reply = onMessage;
			return {
				send: msg => {
					sent.push(msg);
				},
				close: async () => {},
			};
		});
		try {
			const first = client.embed("model", "/tmp/cache", ["first"], undefined);
			const second = client.embed("model", "/tmp/cache", ["second"], undefined);
			await Promise.resolve();
			expect(sent.map(msg => msg.type === "embed" && msg.texts)).toEqual([["first"]]);
			reply?.({ type: "vectors", id: sent[0]!.id, vectors: [[1]] });
			expect(await first).toEqual([[1]]);
			await Promise.resolve();
			expect(sent.map(msg => msg.type === "embed" && msg.texts)).toEqual([["first"], ["second"]]);
			reply?.({ type: "vectors", id: sent[1]!.id, vectors: [[2]] });
			expect(await second).toEqual([[2]]);
		} finally {
			await client.terminate();
		}
	});
});
