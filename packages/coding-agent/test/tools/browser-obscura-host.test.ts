import { describe, expect, it } from "bun:test";
import { launchObscuraHost, obscuraReadyEndpoint } from "../../src/tools/browser/obscura/host";

const ready = { pid: 123, host: "127.0.0.1", port: 49152, websocket_path: "/devtools/browser" };

describe("Obscura control endpoint", () => {
	it("connects only to the loopback endpoint published by its own child", () => {
		expect(obscuraReadyEndpoint(ready, 123)).toBe("ws://127.0.0.1:49152/devtools/browser");
		for (const record of [
			{ ...ready, pid: 42 },
			{ ...ready, host: "0.0.0.0" },
			{ ...ready, port: 0 },
			{ ...ready, port: 65536 },
			{ ...ready, websocket_path: "/unexpected" },
		]) {
			expect(() => obscuraReadyEndpoint(record, 123)).toThrow("Invalid Obscura ready record");
		}
	});

	it("reports a missing executable instead of falling back to another browser", async () => {
		await expect(launchObscuraHost("./nonexistent-obscura-test-executable")).rejects.toThrow(
			"Could not start Obscura",
		);
	});
});
