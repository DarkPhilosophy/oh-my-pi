import type { ExtensionDashboardRuntime } from "../../../extensibility/inventory/extension-dashboard";
import type { ExtensionReloader } from "../../../extensibility/extensions/reload";
import type { Extension } from "../../../extensibility/inventory/types";
import { getMCPConfigPath, logger, normalizePathForComparison } from "@oh-my-pi/pi-utils";
import { parseRuleAgents, parseRuleConditionAndScope } from "../../../capability/rule";
import type { EffectiveExtensionRoots } from "../../../capability/types";
import { PROVENANCE_LABELS, type RawSettings, type Settings } from "../../../config/settings";
import { getAllProvidersInfo } from "../../../discovery";
import type { CustomTool } from "../../../extensibility/custom-tools/types";
import { setMcpServerEnabled } from "../../../mcp/config-writer";
import type { AuthStorage } from "../../../session/auth-storage";
import type { MCPManager } from "../../../mcp/manager";
import { MCP_CONNECTION_STATUS_EVENT_CHANNEL } from "../../../mcp/startup-events";
import type { EventBus } from "../../../utils/event-bus";
import { toolFileHeaderDescription } from "./inspector-runtime";
import { applyMcpToggleRuntime } from "./mcp-runtime";
import { loadAllExtensions, toggleProvider } from "./state-manager";

import { cfgDisabledExtensionList, cfgDisabledExtensions, cfgEnabledExtensions } from "../../../extensibility/settings";
import { cfgMcpAllowedServers, cfgMcpEnableProjectConfig } from "../../../mcp/settings";

/** Inventory kinds a session runs as code, through its extension runner. */
const CODE_KINDS: ReadonlySet<Extension["kind"]> = new Set(["extension-module", "tool", "hook"]);

/** Mark the items the running session loaded, or failed to load, as code it can reload. */
async function withLoads(items: Extension[], reloader: ExtensionReloader | undefined): Promise<Extension[]> {
	if (!reloader) return items;
	try {
		const code = new Map((await reloader.list()).map(entry => [normalizePathForComparison(entry.path), entry]));
		return items.map(item => {
			if (!CODE_KINDS.has(item.kind) || item.state !== "active") return item;
			const entry = code.get(normalizePathForComparison(item.path));
			if (!entry || entry.state === "disabled") return item;
			return { ...item, load: { phase: entry.state === "running" ? "loaded" : "unloaded", error: entry.error } };
		});
	} catch (error) {
		logger.warn("Failed to list the session's extensions", { error: String(error) });
		return items;
	}
}

/** Bind the dashboard's display-only contract to the live application. */
export function createExtensionDashboardRuntime(options: {
	cwd: string;
	settings: Settings;
	/** Session extension-package lanes, so plugin and configured-package modules are listed. */
	extensionRoots?: () => EffectiveExtensionRoots;
	mcpManager?: MCPManager;
	/** The session's credentials, for the same MCP discovery decisions startup makes. */
	authStorage?: AuthStorage;
	eventBus?: EventBus;
	onMcpToolsChanged?: (tools: CustomTool[]) => Promise<void> | void;
	browserMcpFilterEnabled?: () => boolean;
	/** The session's extension reloader, so code can be reloaded from the panel. */
	reloader?: ExtensionReloader;
}): ExtensionDashboardRuntime {
	const {
		cwd,
		settings,
		extensionRoots,
		mcpManager,
		authStorage,
		eventBus,
		onMcpToolsChanged,
		browserMcpFilterEnabled,
		reloader,
	} = options;
	return {
		getDisabledExtensions: () => cfgDisabledExtensions.get(settings),
		setExtensionDisabled: (id, disabled) => cfgDisabledExtensionList.setMember(settings, id, { member: disabled }),
		getToggleBlocks() {
			const replacedBy = settings.listReplacedBy(cfgDisabledExtensionList);
			if (replacedBy) return { all: `Set by ${PROVENANCE_LABELS[replacedBy]}`, ids: new Map() };
			const project = settings.getProjectSettings();
			const global = settings.getGlobalSettings();
			const listed = (layer: RawSettings, key: string, id: string) => {
				const list = layer[key];
				return Array.isArray(list) && list.includes(id);
			};
			// An id neither the project nor the global config lists comes from the `--config` overlay.
			const ids = new Map<string, string>();
			for (const id of cfgEnabledExtensions.get(settings)) {
				const layer = listed(project, cfgEnabledExtensions.id, id)
					? "project"
					: listed(global, cfgEnabledExtensions.id, id)
						? "global"
						: "overlay";
				ids.set(id, `Enabled by ${PROVENANCE_LABELS[layer]}`);
			}
			// Higher layers append after the global entries: copies beyond the global count are theirs.
			const remaining = new Map<string, number>();
			const globalList = global[cfgDisabledExtensionList.id];
			if (Array.isArray(globalList)) for (const id of globalList) remaining.set(id, (remaining.get(id) ?? 0) + 1);
			for (const id of cfgDisabledExtensionList.get(settings)) {
				const left = remaining.get(id) ?? 0;
				if (left > 0) remaining.set(id, left - 1);
				else if (!ids.has(id))
					ids.set(
						id,
						`Disabled by ${PROVENANCE_LABELS[listed(project, cfgDisabledExtensionList.id, id) ? "project" : "overlay"]}`,
					);
			}
			return { ids };
		},
		getProviders: getAllProvidersInfo,
		loadExtensions: async disabledIds =>
			withLoads(
				await loadAllExtensions(cwd, disabledIds, extensionRoots?.(), mcpManager?.getBuiltinDrops()),
				reloader,
			),
		reloadExtension: reloader && (async path => void (await reloader.reload([path]))),
		toggleProvider,
		async persistMcpToggle(name, enabled, sourcePath) {
			await setMcpServerEnabled({
				userPath: getMCPConfigPath("user", cwd),
				projectPath: cfgMcpEnableProjectConfig.get(settings) ? getMCPConfigPath("project", cwd) : undefined,
				sourcePath,
				name,
				enabled,
			});
		},
		applyMcpToggle: (name, enabled) =>
			applyMcpToggleRuntime({
				name,
				enabled,
				cwd,
				manager: mcpManager,
				session: onMcpToolsChanged ? { refreshMCPTools: onMcpToolsChanged } : undefined,
				discovery: {
					enableProjectConfig: cfgMcpEnableProjectConfig.get(settings),
					filterExa: true,
					filterBrowser: browserMcpFilterEnabled?.() ?? false,
					allowedServers: cfgMcpAllowedServers.get(settings),
					settings,
					authStorage,
				},
				onStatus: event => eventBus?.emit(MCP_CONNECTION_STATUS_EVENT_CHANNEL, event),
			}),
		subscribeMcpChanges(onChange) {
			const subscriptions: Array<() => void> = [];
			if (eventBus) subscriptions.push(eventBus.on(MCP_CONNECTION_STATUS_EVENT_CHANNEL, onChange));
			if (mcpManager)
				subscriptions.push(
					mcpManager.addNotificationListener(onChange),
					mcpManager.addConnectionStatusListener(onChange),
					mcpManager.addCatalogChangeListener(onChange),
				);
			return subscriptions;
		},
		mcpSource: mcpManager,
		inspectorSource: {
			readToolHeader: toolFileHeaderDescription,
			parseRule: raw => ({ ...parseRuleConditionAndScope(raw), agents: parseRuleAgents(raw.agents) }),
		},
	};
}
