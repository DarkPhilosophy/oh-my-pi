import { describe, expect, it } from "bun:test";
import {
	buildAvailableSlashCommands,
	getClientOwnedBuiltinSlashCommands,
	NO_HOST_FEATURES,
} from "../../src/slash-commands/available-commands";
import { getBuiltinSlashCommandOwnership } from "../../src/slash-commands/builtin-registry";

describe("remote slash-command registry", () => {
	it("exposes client-owned builtins separately from daemon-owned builtins", () => {
		expect(getBuiltinSlashCommandOwnership("settings")).toBe("client");
		expect(getBuiltinSlashCommandOwnership("hotkeys")).toBe("client");
		expect(getBuiltinSlashCommandOwnership("model")).toBe("daemon");
		// Their handlers need a host controller the daemon does not have.
		expect(getBuiltinSlashCommandOwnership("goal")).toBe("client");
		expect(getBuiltinSlashCommandOwnership("plugin:custom")).toBeUndefined();
	});

	it("marks dynamic plugin commands daemon-owned in the combined palette", async () => {
		const commands = await buildAvailableSlashCommands(
			{
				// `plugin:` would name the `/plugins` builtin's alias, which ACP dispatch captures first.
				extensionRunner: { getRegisteredCommands: () => [{ name: "acme:custom", description: "Plugin" }] },
				customCommands: [{ command: { name: "custom:prompt", description: "Custom" } }],
				skills: [],
				setSlashCommands() {},
				sessionManager: { getCwd: () => "." },
				isSpotlightCompactionAvailable: () => false,
			} as never,
			NO_HOST_FEATURES,
			async () => [],
		);
		const palette = [...commands, ...getClientOwnedBuiltinSlashCommands()];
		expect(new Set(palette.map(command => command.name)).size).toBe(palette.length);
		const byName = Object.fromEntries(palette.map(command => [command.name, command]));
		expect(byName.settings.owner).toBe("client");
		expect(byName.hotkeys.owner).toBe("client");
		expect(byName.goal.owner).toBe("client");
		expect(byName.model.owner).toBe("daemon");
		expect(byName["acme:custom"].owner).toBe("daemon");
		expect(byName["custom:prompt"].owner).toBe("daemon");
	});
});
