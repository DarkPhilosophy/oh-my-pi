import type { Model } from "@oh-my-pi/pi-ai";
import { resolveCatalogAxis } from "@oh-my-pi/pi-catalog/compat/resolve";
import type { Settings } from "../config/settings";
import { cfgCodeMode, cfgCodeModeDirectTools } from "../tools/settings";

/** These results drive session state, user interactions, or separately billed runs. */
const DIRECT = new Set([
	"codemode",
	"ask",
	"todo",
	"task",
	"wait",
	"yield",
	"think",
	"goal",
	"checkpoint",
	"rewind",
	"new_context",
	"context_notes",
	"resolve",
	"propose",
	"reject",
	"report_issue",
	"video_read",
]);

export function resolveCodeMode(settings: Settings, model?: Model): "off" | "hybrid" | "only" {
	const setting = cfgCodeMode.get(settings);
	if (setting !== "auto") return setting;
	if (!model || model.toolMode === "direct") return "off";
	if (model.toolMode === "code_mode_only") return "only";
	if (model.toolMode === "code_mode") return "hybrid";
	const preference = resolveCatalogAxis(model, "codeMode");
	return preference === "only" || preference === "hybrid" ? preference : "off";
}

export function scriptCallable(name: string): boolean {
	return name !== "eval" && !DIRECT.has(name) && !name.startsWith("__");
}

/** `undefined` leaves presentation alone. In only mode, every unbound tool must stay direct. */
export function codeModeBoundTools(
	settings: Settings,
	model: Model | undefined,
	names: readonly string[],
	builtins: ReadonlySet<string>,
): Set<string> | undefined {
	if (!builtins.has("codemode") || !names.includes("codemode") || resolveCodeMode(settings, model) !== "only")
		return undefined;
	const bound = new Set<string>();
	const keep = cfgCodeModeDirectTools.get(settings);
	for (const name of names) {
		if ((scriptCallable(name) || name === "eval") && !keep.includes(name)) bound.add(name);
	}
	return bound;
}
