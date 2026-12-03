import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { environment } from "./helpers/Umnemopi1";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { extractFactCategories } from "@oh-my-pi/pi-mnemopi/core/extraction";
import { getDiagnostics, resetExtractionStats } from "@oh-my-pi/pi-mnemopi/core/extraction/diagnostics";
import { resetHostLlmBackendForTests } from "@oh-my-pi/pi-mnemopi/core/llm-backends";

// Extraction counters are process-global; another suite in the same bun
// process can leave successes behind, so clear them on both edges.
beforeEach(() => {
	resetExtractionStats();
});

afterEach(() => {
	resetHostLlmBackendForTests();
	resetExtractionStats();
});

const llmResponse = (content: string) => Response.json({ choices: [{ message: { content } }] });

describe("extraction integration", () => {
	it("uses a fake OpenAI-compatible remote endpoint for categorized facts", async () => {
		using _env = environment({ MNEMOPI_LLM_ENABLED: "true", MNEMOPI_LLM_BASE_URL: "http://fake-remote/v1" });
		let payloadJson = "";
		const fetchMock: FetchImpl = async (_input, init) => {
			payloadJson = String(init?.body);
			return llmResponse('{"facts":["Ada prefers deterministic tests"]}');
		};

		const { facts } = await extractFactCategories("I prefer deterministic tests.", { fetch: fetchMock });
		expect(facts).toEqual(["Ada prefers deterministic tests"]);
		const payload = JSON.parse(payloadJson) as {
			temperature?: number;
			messages?: Array<{ content: string }>;
		};
		expect(payload.temperature).toBe(0);
		const firstMessage = payload.messages?.[0];
		if (firstMessage === undefined) throw new Error("expected first request message");
		expect(firstMessage.content).toContain("I prefer deterministic tests");
		expect(getDiagnostics().snapshot().by_tier.remote.successes).toBe(1);
	});

});
