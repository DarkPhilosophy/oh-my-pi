/**
 * Reloading one extension of a running session. The new version is imported and bound completely
 * before the running one is touched, so a syntax error or a throwing factory leaves the session as
 * it was.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { errorMessage } from "@oh-my-pi/pi-utils";
import { getExtensionNameFromPath, listClaudePluginRoots } from "../../discovery/helpers";
import type { EventBus } from "../../utils/event-bus";
import { getEnabledPlugins } from "../plugins/loader";
import { bindPreparedExtensions, importExtensionModule } from "./loader";
import type { Extension, ExtensionRuntime, PreparedExtension } from "./types";

/** One entry module `/plugins reload` can name. */
export interface ReloadableExtension {
	/** Entry file. */
	path: string;
	/** Short name derived from the file, as `disabledExtensions` spells it. */
	name: string;
	/** Installed plugin that ships it. */
	plugin?: string;
	/** `unloaded`: enabled but not running, e.g. it failed at startup or was added since. */
	state: "running" | "disabled" | "unloaded";
	/** Why the last attempt to load it failed, until one succeeds. */
	error?: string;
}

export interface ExtensionReloadReport {
	/** Entry paths now running their new version. */
	reloaded: string[];
	/** Entry paths that were not running and now are. */
	loaded: string[];
	/** Entry paths left as they were, and why. */
	failed: Array<{ path: string; error: string }>;
}

/** What a session offers to list and reload its extensions (`AgentSession.extensionReloader`). */
export interface ExtensionReloader {
	list(): Promise<ReloadableExtension[]>;
	/** Reload the given entry paths, or load those not running yet. Rejects only on an internal failure. */
	reload(paths: readonly string[]): Promise<ExtensionReloadReport>;
}

/** Installed plugin roots, to tell which plugin ships a module. */
export interface PluginRoot {
	name: string;
	/** Every spelling of its directory: as installed and with links resolved. */
	paths: readonly string[];
}

/** The directories of every installed plugin that can ship extensions or custom tools. */
export async function installedPluginRoots(cwd: string): Promise<PluginRoot[]> {
	const installed = await getEnabledPlugins(cwd, { skipInvalid: true });
	const marketplace = await listClaudePluginRoots(os.homedir(), cwd);
	const roots = [
		...installed.map(({ name, path: directory }) => ({ name, directory })),
		...marketplace.roots.map(({ plugin, path: directory }) => ({ name: plugin, directory })),
	];
	return Promise.all(
		roots.map(async ({ name, directory }) => {
			const real = await fs.realpath(directory).catch(() => directory);
			return { name, paths: real === directory ? [directory] : [directory, real] };
		}),
	);
}

function isInside(file: string, directory: string): boolean {
	const relative = path.relative(directory, file);
	return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

/** A load error without the loader's own "Failed to load extension:", which its readers already say. */
export function loadErrorReason(error: string): string {
	return error.replace(/^Failed to load (?:extension|tool): /, "");
}

export function describeReloadable(
	entryPath: string,
	state: ReloadableExtension["state"],
	plugins: readonly PluginRoot[],
	error?: string,
): ReloadableExtension {
	const plugin = plugins.find(({ paths }) => paths.some(directory => isInside(entryPath, directory)));
	return {
		path: entryPath,
		name: getExtensionNameFromPath(entryPath),
		plugin: plugin?.name,
		state,
		error: error === undefined ? undefined : loadErrorReason(error),
	};
}

/**
 * The entries `query` names: every module of the plugin called that, else the extensions with that
 * name, else the one at that path. A scoped plugin also answers to its name without the scope.
 */
export function findReloadable(
	entries: readonly ReloadableExtension[],
	query: string,
	resolvePath: (query: string) => string,
): ReloadableExtension[] {
	const wanted = query.toLowerCase();
	const pickers: Array<(entry: ReloadableExtension) => boolean> = [
		entry => entry.plugin?.toLowerCase() === wanted,
		entry => entry.name.toLowerCase() === wanted,
		entry => entry.plugin?.toLowerCase().split("/").pop() === wanted,
		entry => entry.path === query || entry.path === resolvePath(query),
	];
	for (const picks of pickers) {
		const found = entries.filter(picks);
		if (found.length > 0) return found;
	}
	return [];
}

/** A new version of an extension, imported and bound but not running yet. */
export interface StagedExtension {
	extension: Extension;
	prepared: PreparedExtension;
	/**
	 * Apply what its factory did to state shared by the session: flag defaults and provider changes.
	 * `previous` is the version it replaces. From here on the extension works on the live runtime.
	 * Returns why provider changes were refused, if any were.
	 */
	commit(previous?: Extension): string[];
}

/**
 * Import the current source of the extension at `entry` and run its factory. Provider and flag
 * registrations are held back until {@link StagedExtension.commit}: the running version still uses
 * its own.
 */
export async function stageExtension(
	entry: { path: string; resolvedPath: string },
	cwd: string,
	eventBus: EventBus,
	live: ExtensionRuntime,
): Promise<StagedExtension | { error: string }> {
	const prepared = { ...(await importExtensionModule(entry.resolvedPath, cwd)), path: entry.path };
	const providerChanges: Array<() => void> = [];
	const flagValues = new Map(live.flagValues);
	const held: Partial<ExtensionRuntime> = {
		flagValues,
		registerProvider: (name, config, sourceId) =>
			void providerChanges.push(() => live.registerProvider(name, config, sourceId)),
		unregisterProvider: (name, sourceId) => void providerChanges.push(() => live.unregisterProvider(name, sourceId)),
	};
	const runtime: ExtensionRuntime = Object.create(live);
	Object.assign(runtime, held);

	const { extensions, errors } = await bindPreparedExtensions([prepared], cwd, eventBus, runtime);
	const [extension] = extensions;
	if (!extension) return { error: loadErrorReason(errors[0]?.error ?? "no extension in it") };

	return {
		extension,
		prepared,
		commit: previous => {
			for (const name of extension.flags.keys()) {
				// A value the user set outlives the reload; an untouched one follows the new default.
				const current = live.flagValues.get(name);
				if (current !== undefined && current !== previous?.flags.get(name)?.default) continue;
				const next = flagValues.get(name);
				if (extension.flags.get(name)?.default === undefined) live.flagValues.delete(name);
				else if (next !== undefined) live.flagValues.set(name, next);
			}
			// Uncover the live runtime for the extension's own later calls.
			for (const name of Object.keys(held)) Reflect.deleteProperty(runtime, name);
			const refused: string[] = [];
			for (const change of providerChanges) {
				try {
					change();
				} catch (error) {
					refused.push(errorMessage(error));
				}
			}
			return refused;
		},
	};
}
