/**
 * Regression coverage for extension usage in `omp usage` (#13579) and
 * `models.yml`-only provider credentials (#16081).
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test, vi } from "bun:test";
import * as path from "node:path";
import { AuthStorage, SqliteAuthCredentialStore, type UsageReport } from "@oh-my-pi/pi-ai";
import { runUsageCommand, type UsageCommandArgs } from "@oh-my-pi/pi-coding-agent/cli/usage-cli";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as utils from "@oh-my-pi/pi-utils";
import { getProjectAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { captureOutput, memoryAuthStorage, runUsageJson, useUsageEnv } from "./helpers/tcodingagen35-usage";

/** Registers `provider` with a usage endpoint; `extra` adds provider config fields. */
const extensionSource = (
	provider: string,
	limits: string,
	extra = "",
	reportFields: Partial<Omit<UsageReport, "provider" | "fetchedAt" | "limits">> = {},
) => `export default function (pi) {
	pi.registerProvider(${JSON.stringify(provider)}, {${extra}
		usage: { id: ${JSON.stringify(provider)}, async fetchUsage() {
			return { ...${JSON.stringify(reportFields)}, provider: ${JSON.stringify(provider)}, fetchedAt: Date.now(), limits: ${limits} };
		} },
	});
}`;
const CREDITS = `[{ id: "credits", label: "Credits", scope: { provider: "ext-usage" },
	amount: { used: 6, limit: 10, unit: "usd", usedFraction: 0.6 } }]`;

class BrokerUsageStore extends SqliteAuthCredentialStore {
	async fetchUsageReports(): Promise<UsageReport[]> {
		return [{ provider: "anthropic", fetchedAt: Date.now(), limits: [] }];
	}
}

let tmp: TempDir;
let extPath: string;
let authStorage: AuthStorage;

beforeEach(async () => {
	tmp = await TempDir.create("issue-13579-");
	extPath = tmp.join("ext.ts");
	await Bun.write(extPath, extensionSource("ext-usage", CREDITS));
	authStorage = memoryAuthStorage();
	await authStorage.credentials.reload();
	await authStorage.credentials.set("ext-usage", { type: "api_key", key: "sk-test" });
	useUsageEnv(authStorage);
});

afterEach(async () => {
	vi.restoreAllMocks();
	await tmp.remove();
});

interface UsageOutput {
	reports: Array<{ provider: string; limits: Array<{ id: string }> }>;
	accountsWithoutUsage: Array<{ provider: string }>;
}

async function usageJson(options: Partial<UsageCommandArgs>): Promise<UsageOutput> {
	return runUsageJson<UsageOutput>({ provider: "ext-usage", ...options });
}

const limitIds = (output: UsageOutput) => output.reports.map(report => [report.provider, report.limits.map(l => l.id)]);

test("omp usage reports accounts through an extension-registered usage provider (issue #13579)", async () => {
	const output = await usageJson({ extensions: [extPath], noExtensions: true });
	expect(limitIds(output)).toEqual([["ext-usage", ["credits"]]]);
	expect(output.accountsWithoutUsage).toEqual([]);
});

test("omp usage fetches extension quota for a models.yml-only credential", async () => {
	const previousAgentDir = utils.getAgentDir();
	const previousAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
	try {
		utils.setAgentDir(tmp.path());
		const model = { id: "example", name: "Example", reasoning: false, input: ["text"], contextWindow: 8192 };
		const provider = { baseUrl: "https://example.test/v1", api: "openai-completions", apiKey: "sk-configured" };
		await Bun.write(
			tmp.join("models.yml"),
			Bun.YAML.stringify({
				providers: {
					"ext-usage": {
						...provider,
						models: [{ ...model, maxTokens: 1024, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
					},
				},
			}),
		);
		await authStorage.credentials.set("ext-usage", []);

		const output = await usageJson({ extensions: [extPath], noExtensions: true });
		expect(limitIds(output)).toEqual([["ext-usage", ["credits"]]]);
		expect(output.accountsWithoutUsage).toEqual([]);
	} finally {
		utils.setAgentDir(previousAgentDir);
		if (previousAgentDirEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDirEnv;
	}
});

test("omp usage fetches extension usage without discovering the extension's model catalog", async () => {
	const marker = tmp.join("catalog-fetched");
	const catalogExtPath = tmp.join("catalog-ext.ts");
	const catalog = `
		baseUrl: "http://127.0.0.1:1/v1", api: "openai-completions", apiKey: "literal-key",
		fetchDynamicModels: async () => { await Bun.write(${JSON.stringify(marker)}, "fetched"); return []; },`;
	await Bun.write(catalogExtPath, extensionSource("ext-catalog", "[]", catalog));

	const output = await usageJson({ extensions: [catalogExtPath], noExtensions: true, provider: "ext-catalog" });
	expect(output.reports.map(report => report.provider)).toEqual(["ext-catalog"]);
	expect(await Bun.file(marker).exists()).toBe(false);
});

test("omp usage skips ambient hook factories but retains configured usage providers", async () => {
	const marker = tmp.join("hook-loaded");
	const hookPath = path.join(getProjectAgentDir(tmp.path()), "hooks", "pre", "usage-hook.ts");
	await Bun.write(hookPath, `await Bun.write(${JSON.stringify(marker)}, "loaded"); export default function () {}`);
	vi.spyOn(utils, "getProjectDir").mockReturnValue(tmp.path());
	vi.spyOn(Settings, "loadReadOnly").mockResolvedValue(Settings.isolated({ extensions: [extPath] }));

	const output = await usageJson({});
	expect(output.reports.map(report => report.provider)).toEqual(["ext-usage"]);
	expect(await Bun.file(marker).exists()).toBe(false);
});

test("omp usage combines broker reports with locally registered extension usage", async () => {
	authStorage.close();
	authStorage = new AuthStorage(new BrokerUsageStore(new Database(":memory:")));
	await authStorage.credentials.reload();
	await authStorage.credentials.set("ext-usage", { type: "api_key", key: "sk-test" });
	await authStorage.credentials.set("anthropic", { type: "api_key", key: "sk-broker" });
	const brokerProbe = vi.fn(async (): Promise<UsageReport> => ({ provider: "anthropic", fetchedAt: 0, limits: [] }));
	authStorage.usage.setProvider("anthropic", { id: "anthropic", fetchUsage: brokerProbe });
	useUsageEnv(authStorage);

	const output = await usageJson({ extensions: [extPath], noExtensions: true, provider: undefined });
	expect(limitIds(output)).toEqual([
		["anthropic", []],
		["ext-usage", ["credits"]],
	]);
	expect(output.accountsWithoutUsage).toEqual([]);
	expect(brokerProbe).not.toHaveBeenCalled();
});

async function usagePrivacyOutputs(settings: Settings): Promise<string[]> {
	const options = { provider: "ext-usage", extensions: [extPath], noExtensions: true };
	const output: string[] = [];
	for (const json of [false, true]) {
		authStorage.close();
		authStorage = memoryAuthStorage();
		await authStorage.credentials.set("ext-usage", { type: "api_key", key: "sk-test" });
		useUsageEnv(authStorage, settings);
		const out = captureOutput();
		await runUsageCommand({ ...options, json });
		output.push(out.stdout);
	}
	return output;
}

test("global usage privacy masks CLI text and JSON notes without requiring --redact", async () => {
	const email = "private@example.test";
	const credits = CREDITS.replace(
		`scope: { provider: "ext-usage" }`,
		`scope: { provider: "ext-usage", accountId: "account-sensitive" }, notes: ["Quota for ${email}"]`,
	);
	await Bun.write(
		extPath,
		extensionSource("ext-usage", credits, "", {
			metadata: {
				email,
				accountId: "account-sensitive",
				account_id: "alias-sensitive",
				orgId: "organization-sensitive",
				orgName: "Trusted Team",
			},
			notes: [`Account ${email}`],
		}),
	);
	for (const output of await usagePrivacyOutputs(Settings.isolated({ "usage.maskAccountLabels": true }))) {
		expect(output).not.toContain(email);
		expect(output).not.toContain("account-sensitive");
		expect(output).not.toContain("organization-sensitive");
		expect(output).not.toContain("alias-sensitive");
		expect(output).toContain("Account");
		expect(output).toContain("Quota for");
		expect(output).toContain("Trusted Team");
	}
});

test("organization-only CLI privacy preserves email and uses the same organization alias in text and JSON", async () => {
	const email = "visible@example.test";
	const orgName = "Acme North";
	const credits = CREDITS.replace(
		`scope: { provider: "ext-usage" }`,
		`scope: { provider: "ext-usage" }, notes: ["Limit for ${orgName}"]`,
	);
	await Bun.write(
		extPath,
		extensionSource("ext-usage", credits, "", {
			metadata: { email, orgName, orgId: "org-one" },
			notes: [`Notes for ${orgName}`],
			resetCredits: { availableCount: 1, credits: [] },
		}),
	);
	let alias: string | undefined;
	for (const output of await usagePrivacyOutputs(
		Settings.isolated({ "usage.maskAccountLabels": false, "usage.maskOrganizationNames": true }),
	)) {
		expect(output).not.toContain(orgName);
		expect(output).toContain(email);
		const aliases = [...new Set(output.match(/Org-[a-f0-9]{16}/g))];
		expect(aliases).toHaveLength(1);
		alias ??= aliases[0];
		expect(aliases[0]).toBe(alias);
		expect(output).toContain(`Notes for ${alias}`);
		expect(output).toContain(`Limit for ${alias}`);
	}
});

test("omp usage prefers extension usage over the broker's retry-after report for that provider", async () => {
	class BlockedBrokerStore extends SqliteAuthCredentialStore {
		async fetchUsageReports(): Promise<UsageReport[]> {
			return [
				{
					provider: "ext-usage",
					fetchedAt: Date.now(),
					limits: [
						{
							id: "retry-after",
							label: "Usage limit",
							scope: { provider: "ext-usage" },
							window: { id: "retry-after", label: "Retry-after", resetsAt: Date.now() + 60_000 },
							amount: { usedFraction: 1, unit: "unknown" },
							status: "exhausted",
						},
					],
				},
			];
		}
	}
	authStorage.close();
	authStorage = new AuthStorage(new BlockedBrokerStore(new Database(":memory:")));
	await authStorage.credentials.reload();
	await authStorage.credentials.set("ext-usage", { type: "api_key", key: "sk-test" });
	useUsageEnv(authStorage);

	const output = await usageJson({ extensions: [extPath], noExtensions: true });
	expect(limitIds(output)).toEqual([["ext-usage", ["credits"]]]);
});
