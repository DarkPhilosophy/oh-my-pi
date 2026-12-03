import { expect, it } from "bun:test";
import {
	anthropicModelManagerOptions,
	createSimpleOpenAICompletionsOptions,
} from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";

it("discovers /v1/models from a bare host and merges vision for bundled and unbundled Claude", async () => {
	const baseUrl = "https://api.anthropic.com";
	const catalog = "https://catalog.stencil.so/models.json.zstd";
	const bundled = "claude-opus-5";
	const fresh = "claude-test-vision-1";
	const requests: string[] = [];
	const fetch: FetchImpl = async input => {
		const url = String(input);
		requests.push(url);
		if (url === `${baseUrl}/v1/models`)
			return Response.json({ data: [bundled, fresh].map(id => ({ type: "model", id, display_name: id })) });
		if (url === catalog)
			return Response.json({
				anthropic: {
					models: {
						[fresh]: { tool_call: true, reasoning: true, modalities: { input: ["text", "image"] } },
					},
				},
			});
		return new Response(null, { status: 404 });
	};
	const models = await anthropicModelManagerOptions({ apiKey: "sk-ant-test", baseUrl, fetch }).fetchDynamicModels?.();
	expect(requests.sort()).toEqual([`${baseUrl}/v1/models`, catalog]);
	for (const id of [bundled, fresh]) {
		expect(models?.find(model => model.id === id)).toMatchObject({ baseUrl, input: ["text", "image"] });
	}
});

it("uses the current discovery bearer on refresh and sends no request while it is unavailable", async () => {
	const requests: (string | null)[] = [];
	let key: string | undefined;
	let resolutions = 0;
	const options = createSimpleOpenAICompletionsOptions("openai", "https://discovery.invalid/v1", {
		getApiKey: async () => {
			resolutions++;
			return key;
		},
		fetch: async (input, init) => {
			expect(String(input)).toBe("https://discovery.invalid/v1/models");
			requests.push(new Headers(init?.headers).get("authorization"));
			return Response.json({ data: [{ id: "discovery-model", object: "model" }] });
		},
	});
	expect(resolutions).toBe(0);
	expect(await options.fetchDynamicModels?.()).toBeNull();
	expect(requests).toEqual([]);
	for (const fixture of ["first-fixture", "second-fixture"]) {
		key = fixture;
		expect((await options.fetchDynamicModels?.())?.map(model => model.id)).toEqual(["discovery-model"]);
	}
	expect(requests).toEqual(["Bearer first-fixture", "Bearer second-fixture"]);
});
