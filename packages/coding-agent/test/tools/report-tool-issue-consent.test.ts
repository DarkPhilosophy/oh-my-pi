import { afterEach, expect, it, mock } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	type AutoQaGrievance,
	resolveAutoQaConsent,
	setAutoQaConsentHandler,
} from "@oh-my-pi/pi-coding-agent/tools/report-tool-issue";
import { createProjectDirScope } from "@oh-my-pi/pi-utils";
import { cfgDevAutoqaConsent } from "@oh-my-pi/pi-coding-agent/tools/settings";

const grievance: AutoQaGrievance = {
	tool: "read",
	report: "selector dropped a line",
	source: "builtin",
	model: "unknown",
	version: "0.0.0",
};

afterEach(() => setAutoQaConsentHandler(null));

it("denies by default without persisting a permanent answer", async () => {
	const local = Settings.isolated();
	expect(await resolveAutoQaConsent(local, grievance)).toBe(false);
	expect(cfgDevAutoqaConsent.get(local)).toBe("unset");
});

it("keeps overlapping consent prompts and answers scoped even for daemon sessions in the same project", async () => {
	const firstScope = createProjectDirScope(process.cwd());
	const secondScope = createProjectDirScope(process.cwd());
	const first = Settings.isolated();
	const second = Settings.isolated();
	const confirmFirst = Promise.withResolvers<boolean>();
	const confirmSecond = Promise.withResolvers<boolean>();
	const firstAnswer = firstScope.run(() => {
		setAutoQaConsentHandler(() => confirmFirst.promise, first);
		return resolveAutoQaConsent(Settings.isolated(), grievance);
	});
	const secondAnswer = secondScope.run(() => {
		setAutoQaConsentHandler(() => confirmSecond.promise, second);
		return resolveAutoQaConsent(Settings.isolated(), grievance);
	});
	confirmFirst.resolve(true);
	confirmSecond.resolve(false);
	expect(await Promise.all([firstAnswer, secondAnswer])).toEqual([true, false]);
	expect(cfgDevAutoqaConsent.get(first)).toBe("granted");
	expect(cfgDevAutoqaConsent.get(second)).toBe("denied");
	expect(await resolveAutoQaConsent(Settings.isolated(), grievance)).toBe(false);
});

it("ignores an answer to a closed dialog without changing its successor's consent", async () => {
	const previous = Settings.isolated();
	const next = Settings.isolated();
	const entered = Promise.withResolvers<void>();
	const confirm = Promise.withResolvers<boolean>();
	setAutoQaConsentHandler(() => {
		entered.resolve();
		return confirm.promise;
	}, previous);
	const pending = resolveAutoQaConsent(Settings.isolated(), grievance);
	await entered.promise;
	setAutoQaConsentHandler(async () => false, next);
	confirm.resolve(true);
	expect(await pending).toBe(false);
	expect(await resolveAutoQaConsent(Settings.isolated(), grievance)).toBe(false);
	expect(cfgDevAutoqaConsent.get(previous)).toBe("unset");
	expect(cfgDevAutoqaConsent.get(next)).toBe("denied");
});

it.each([
	["granted", true, false],
	["denied", false, false],
	["granted", true, true],
] as const)("honors %s without re-prompting (from host: %s)", async (consent, granted, useHost) => {
	const saved = Settings.isolated({ "dev.autoqaConsent": consent });
	const handler = mock(async () => !granted);
	setAutoQaConsentHandler(handler, useHost ? saved : undefined);
	expect(await resolveAutoQaConsent(useHost ? Settings.isolated() : saved, grievance)).toBe(granted);
	expect(handler).not.toHaveBeenCalled();
});

it.each([true, false])("shares a prompt and persists its %s answer in both settings instances", async decision => {
	const local = Settings.isolated();
	const persistent = Settings.isolated();
	const pending = Promise.withResolvers<boolean>();
	const handler = mock(() => pending.promise);
	setAutoQaConsentHandler(handler, persistent);
	const results = Promise.all([resolveAutoQaConsent(local, grievance), resolveAutoQaConsent(local, grievance)]);
	pending.resolve(decision);
	expect(await results).toEqual([decision, decision]);
	expect(await resolveAutoQaConsent(local, grievance)).toBe(decision);
	expect(handler).toHaveBeenCalledTimes(1);
	const expected = decision ? "granted" : "denied";
	expect(cfgDevAutoqaConsent.get(local)).toBe(expected);
	expect(cfgDevAutoqaConsent.get(persistent)).toBe(expected);
});

it.each(["throws", "dismisses"] as const)("re-prompts if the handler %s without saving a decision", async mode => {
	const local = Settings.isolated();
	const persistent = Settings.isolated();
	const handler = mock(async () => {
		if (mode === "throws") throw new Error("dialog crashed");
		return null;
	});
	setAutoQaConsentHandler(handler, persistent);
	for (let i = 0; i < 2; i++) expect(await resolveAutoQaConsent(local, grievance)).toBe(false);
	expect(handler).toHaveBeenCalledTimes(2);
	expect(cfgDevAutoqaConsent.get(local)).toBe("unset");
	expect(cfgDevAutoqaConsent.get(persistent)).toBe("unset");
});
