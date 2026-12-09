/**
 * Which display settings put a completion in the bordered popup. Every trigger is routed here, so
 * one added later (an upstream merge included) is wired in one place instead of at each popup.
 */
import type { ComposerPopupSettings } from "./composer";

/** A display setting that floats completions: `display.commandSuggestionsPopup` or `display.autocompleteSuggestionsPopup`. */
export type PopupGroup = "commands" | "suggestions";

/** The triggers `display.autocompleteSuggestionsPopup` covers (its description lists them). */
export const SUGGESTION_TRIGGERS: readonly string[] = ["@", "^", "#", ":"];

/** What a completion is, as far as popup placement cares. */
export interface CompletionFacts {
	/** A slash command, or one of its arguments, is being completed. */
	readonly command: boolean;
	/** The completion is a slash command's argument. */
	readonly commandArgument: boolean;
	/** The completed token's first character. */
	readonly trigger: string;
	/** A file list (Tab, or a typed path). */
	readonly fileList: boolean;
	/** A skill offered by the slash menu: a command and a suggestion at once. */
	readonly skill: boolean;
	/** The selected item asks to draw above the editor. */
	readonly aboveEditor: boolean;
	/** The unified mention picker (`@`, `^`, `#` mentions). */
	readonly mention: boolean;
}

const BOTH: readonly PopupGroup[] = ["commands", "suggestions"];

/** The settings any one of which floats this completion. */
export function popupGroups(facts: CompletionFacts): readonly PopupGroup[] {
	if (facts.mention || facts.skill) return BOTH;
	const groups: PopupGroup[] = [];
	if (facts.command || facts.aboveEditor || facts.trigger === "@") groups.push("commands");
	if (facts.fileList || (!facts.commandArgument && SUGGESTION_TRIGGERS.includes(facts.trigger)))
		groups.push("suggestions");
	return groups;
}

/** Whether a completion in `groups` floats under `settings`. */
export function popupFloats(
	settings: Pick<ComposerPopupSettings, PopupGroup> | undefined,
	groups: readonly PopupGroup[],
): boolean {
	return settings !== undefined && groups.some(group => settings[group]);
}

/** Contextual reference cards show in whichever bordered popup is on. */
export function contextualPopups(
	settings: Pick<ComposerPopupSettings, PopupGroup | "contextual"> | undefined,
): boolean {
	return settings?.contextual === true && (settings.suggestions || settings.commands);
}
