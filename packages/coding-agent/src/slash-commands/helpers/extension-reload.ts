/** `/plugins reload`: loads the current version of an extension or plugin into the running session. */
import * as os from "node:os";
import { findReloadable, type ReloadableExtension } from "../../extensibility/extensions/reload";
import { sanitizeDisplayLine } from "../../extensibility/inventory/display-text";
import { resolvePath } from "../../extensibility/utils";
import { shortenPath } from "../../utils/render-utils";
import type { AutocompleteItem } from "../../autocomplete/autocomplete";
import type { SlashCommandRuntime } from "../types";

const KNOWN_NAMES_SHOWN = 12;

/** How to name `entry` so the user can type it back: its plugin, plus the module where that ships several. */
function labelOf(entry: ReloadableExtension, known: readonly ReloadableExtension[]): string {
	if (!entry.plugin) return entry.name;
	const siblings = known.filter(other => other.plugin === entry.plugin).length;
	return siblings > 1 ? `${entry.plugin} (${entry.name})` : entry.plugin;
}

/**
 * Reload what `query` names, or everything that runs when it is empty. A plugin without code of its
 * own (`isInstalled`) has its skills, commands and MCP servers read again instead.
 */
export async function reloadExtensionsCommand(
	query: string,
	runtime: Pick<SlashCommandRuntime, "session" | "cwd" | "output" | "warn" | "reloadPlugins">,
	isInstalled: (name: string) => Promise<boolean>,
): Promise<void> {
	const warn = runtime.warn ?? runtime.output;
	const { extensionReloader } = runtime.session;
	if (!extensionReloader) {
		await warn("This session cannot reload extensions");
		return;
	}
	const known = await extensionReloader.list();
	const shownQuery = sanitizeDisplayLine(query);
	let targets = known.filter(entry => entry.state !== "disabled");
	if (query) {
		targets = findReloadable(known, query, typed => resolvePath(typed, runtime.cwd));
		if (targets.length === 0) {
			if (await isInstalled(query)) {
				await runtime.reloadPlugins();
				await runtime.output(
					`Reloaded ${shownQuery}: its skills, commands and MCP servers (it has no extension code)`,
				);
				return;
			}
			const offered = [...new Set(known.map(entry => entry.plugin ?? entry.name))];
			const more = offered.length > KNOWN_NAMES_SHOWN ? ", …" : "";
			const list = offered.slice(0, KNOWN_NAMES_SHOWN).join(", ");
			await warn(
				`No extension or plugin named "${shownQuery}"${list ? `. Available: ${sanitizeDisplayLine(list)}${more}` : ""}`,
			);
			return;
		}
	}
	if (targets.length === 0) {
		await runtime.output("No extensions are loaded");
		return;
	}

	const report = await extensionReloader.reload(targets.map(entry => entry.path));
	const byPath = new Map(targets.map(entry => [entry.path, entry]));
	const nameOf = (path: string) => {
		const entry = byPath.get(path);
		return sanitizeDisplayLine(entry ? labelOf(entry, known) : shortenPath(path, os.homedir()));
	};
	const running = [...report.reloaded, ...report.loaded];
	const lines: string[] = [];
	if (report.reloaded.length > 0) lines.push(`Reloaded ${report.reloaded.map(nameOf).join(", ")}`);
	if (report.loaded.length > 0) lines.push(`Loaded ${report.loaded.map(nameOf).join(", ")}`);
	if (report.failed.length === 0) {
		await runtime.output(lines.join("\n"));
		return;
	}
	for (const { path, error } of report.failed) {
		const reason = sanitizeDisplayLine(error);
		if (running.includes(path)) lines.push(`${nameOf(path)}: ${reason}`);
		else {
			const kept = byPath.get(path)?.state === "running" ? "; the previous version still runs" : "";
			lines.push(`${nameOf(path)} did not load${kept}: ${reason}`);
		}
	}
	await warn(lines.join("\n"));
}

/** How long one listing answers completions, so typing a name does not scan the disk per key. */
const COMPLETION_LISTING_MS = 5_000;

/** Completes the argument of `/plugins reload` with extension and plugin names. */
export function buildReloadNameCompletions(
	session: () => SlashCommandRuntime["session"],
): (argumentPrefix: string) => Promise<AutocompleteItem[] | null> {
	let listing: { readonly at: number; readonly entries: Promise<ReloadableExtension[]> } | undefined;
	return async argumentPrefix => {
		const { extensionReloader } = session();
		if (!extensionReloader) return null;
		if (!listing || performance.now() - listing.at > COMPLETION_LISTING_MS) {
			listing = { at: performance.now(), entries: extensionReloader.list().catch(() => []) };
		}
		const entries = await listing.entries;
		const typed = argumentPrefix.slice("reload ".length).trimStart().toLowerCase();
		const plugins = new Map<string, number>();
		for (const { plugin } of entries) if (plugin) plugins.set(plugin, (plugins.get(plugin) ?? 0) + 1);
		const offers = [
			...[...plugins].map(([label, count]) => ({
				label,
				description: `Plugin, ${count} ${count === 1 ? "module" : "modules"}`,
			})),
			...entries
				.filter(entry => entry.state !== "disabled" && !plugins.has(entry.name))
				.map(entry => ({
					label: entry.name,
					description: entry.error ? "Failed to load" : shortenPath(entry.path, os.homedir()),
				})),
		];
		const matches = offers
			.filter(({ label }, index) => offers.findIndex(offer => offer.label === label) === index)
			.filter(({ label }) => label.toLowerCase().includes(typed))
			.map(offer => ({ ...offer, value: `reload ${offer.label}` }));
		return matches.length > 0 ? matches : null;
	};
}
