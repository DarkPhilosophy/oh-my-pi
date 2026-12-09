import { describe, expect, test } from "bun:test";
import { type CompletionFacts, popupFloats, popupGroups } from "../../../src/ui/composer/popup-groups";

const plain: CompletionFacts = {
	command: false,
	commandArgument: false,
	trigger: "",
	fileList: false,
	skill: false,
	aboveEditor: false,
	mention: false,
};
const commandsOnly = { commands: true, suggestions: false };
const suggestionsOnly = { commands: false, suggestions: true };

/** Each row is a completion a merge once left out of one of the two popups. */
describe("popup placement routes every trigger through the display settings", () => {
	test.each([
		["a slash command", { command: true, trigger: "/" }, true, false],
		["a slash command argument", { command: true, commandArgument: true, trigger: "^" }, true, false],
		["a ^ model mention", { trigger: "^" }, false, true],
		["a # reference", { trigger: "#" }, false, true],
		["a : emoji", { trigger: ":" }, false, true],
		["an @ mention", { trigger: "@" }, true, true],
		["a slash skill", { command: true, trigger: "/", skill: true }, true, true],
		["a typed path's file list", { fileList: true, trigger: "." }, false, true],
		["the unified mention picker", { mention: true }, true, true],
		["plain text", {}, false, false],
	] as const)("%s", (_name, facts, withCommands, withSuggestions) => {
		const groups = popupGroups({ ...plain, ...facts });
		expect(popupFloats(commandsOnly, groups)).toBe(withCommands);
		expect(popupFloats(suggestionsOnly, groups)).toBe(withSuggestions);
	});
});
