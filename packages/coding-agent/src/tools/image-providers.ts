/** Compatibility names for image provider preferences, in preferred catalog order. */
export const IMAGE_PROVIDER_ALIASES = {
	openai: ["openai", "openai-codex"],
	"openai-codex": ["openai-codex"],
	xai: ["xai-oauth", "xai"],
	openrouter: ["openrouter"],
	gemini: ["google"],
	deepinfra: ["deepinfra"],
} as const;

export type ImageProvider = keyof typeof IMAGE_PROVIDER_ALIASES;
export const AUTO_IMAGE_PROVIDER_ORDER = Object.keys(IMAGE_PROVIDER_ALIASES) as ImageProvider[];

/** Settings choices for `providers.imageOrder` (labels shared with the retired single-preference enum). */
export const IMAGE_PROVIDER_CHOICES = [
	{
		value: "openai",
		label: "OpenAI",
		description: "OPENAI_API_KEY (gpt-image-2) or active GPT model; falls back to a connected Codex subscription",
	},
	{
		value: "openai-codex",
		label: "OpenAI Codex (ChatGPT)",
		description: "Uses a connected Codex / ChatGPT subscription — no OPENAI_API_KEY needed",
	},
	{
		value: "xai",
		label: "xAI Grok Imagine",
		description: "Requires xAI Grok OAuth or XAI_API_KEY",
	},
	{ value: "gemini", label: "Gemini", description: "Requires GEMINI_API_KEY" },
	{ value: "openrouter", label: "OpenRouter", description: "Requires OPENROUTER_API_KEY" },
	{ value: "deepinfra", label: "DeepInfra", description: "Requires DEEPINFRA_API_KEY" },
] as const satisfies ReadonlyArray<{ value: ImageProvider; label: string; description: string }>;

export function isImageProviderId(value: unknown): value is ImageProvider {
	return typeof value === "string" && Object.hasOwn(IMAGE_PROVIDER_ALIASES, value);
}
