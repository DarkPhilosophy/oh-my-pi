/** Bash intent interceptor: blocks shell patterns (`grep`, `cat`, …) that a dedicated tool should handle. */
import {
	extractFlatShellCommandSegments,
	tokenizeShellSegments,
	withoutLeadingEnvironmentAssignments,
} from "./shell-tokenize";
import type { Settings } from "../config/settings";
import {
	type BashInterceptorRule,
	cfgBashInterceptorEnabled,
	cfgBashInterceptorForwardSimpleCommands,
	cfgBashInterceptorPatterns,
	DEFAULT_BASH_INTERCEPTOR_RULES,
} from "../exec/settings";

export interface BuiltinForward {
	/** Hardcoded built-in name; never taken from a user-configured rule. */
	tool: "read" | "grep" | "glob";
	/** Validated input for the built-in tool. */
	input: Record<string, unknown>;
	/** Read selector produced by the planner, kept separate from the path. */
	selector?: string;
}

export interface InterceptionResult {
	/** If true, the bash command should be blocked */
	block: boolean;
	/** Error message to return instead of executing */
	message?: string;
	/** Suggested tool to use instead */
	suggestedTool?: string;
	/** Safe, simple-command forwarding plan when the built-in mode is enabled. */
	forward?: BuiltinForward;
}

function interceptionCandidates(command: string): string[] {
	const candidates = [command.trim()];
	for (const segment of extractFlatShellCommandSegments(command)) {
		// A stage reading piped stdin cannot be replaced by any dedicated tool.
		if (segment.pipedStdin) continue;
		candidates.push(segment.text);
		const withoutAssignments = withoutLeadingEnvironmentAssignments(segment.text);
		if (withoutAssignments) candidates.push(withoutAssignments);
	}
	return candidates;
}

type SimpleShellWord = { value: string; quoted: boolean };

/**
 * Conservative lexer for commands eligible for re-forwarding. Unlike the
 * interceptor matcher, this rejects shell operators and expansions rather than
 * trying to reproduce shell semantics.
 */
function tokenizeSimpleShell(command: string): SimpleShellWord[] | undefined {
	const words: SimpleShellWord[] = [];
	let value = "";
	let quoted = false;
	let quote: "'" | '"' | undefined;
	const push = (): void => {
		if (value.length > 0 || quoted) words.push({ value, quoted });
		value = "";
		quoted = false;
	};
	for (let i = 0; i < command.length; i++) {
		const ch = command[i];
		if (";&|<>();$`\n\r".includes(ch)) return [];
		if (quote === "'") {
			if (ch === "'") quote = undefined;
			else value += ch;
			quoted = true;
			continue;
		}
		if (quote === '"') {
			if (ch === '"') {
				quote = undefined;
				continue;
			}
			if (ch === "\\" && i + 1 < command.length) {
				if (";&|<>();$`\n\r".includes(command[i + 1] as string)) return [];
				value += command[++i] as string;
				quoted = true;
				continue;
			}
			value += ch;
			quoted = true;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			quoted = true;
			continue;
		}
		if (ch === "\\") {
			if (i + 1 >= command.length || ";&|<>();$`\n\r".includes(command[i + 1] as string)) return [];
			value += command[++i] as string;
			continue;
		}
		if (ch === " " || ch === "\t") {
			push();
			continue;
		}
		value += ch;
	}
	if (quote !== undefined) return [];
	push();
	return words;
}

function parseSimpleForward(command: string, tool: string): BuiltinForward | undefined {
	const words = tokenizeSimpleShell(command);
	if (!words || words.length < 2) return undefined;
	const executable = words[0]?.value.toLowerCase();
	if (!executable || words[0]?.quoted || words.some(word => word.value.length === 0 && !word.quoted)) return undefined;
	const args = words.slice(1).map(word => word.value);

	if (tool === "read" && executable === "cat") {
		if (args.length !== 1 || !args[0] || args[0].startsWith("-")) return undefined;
		return { tool: "read", input: { path: args[0] } };
	}

	if (tool === "read" && executable === "head") {
		let count: string | undefined;
		if (args[0] === "-n" && args[1]) {
			count = args[1];
			args.splice(0, 2);
		} else if (/^-[0-9]+$/.test(args[0] ?? "")) {
			count = args.shift()?.slice(1);
		}
		if (!count || !/^[0-9]+$/.test(count) || args.length !== 1 || !args[0] || args[0].startsWith("-"))
			return undefined;
		return { tool: "read", input: { path: args[0] }, selector: `1-${count}` };
	}

	if (tool === "grep" && executable === "grep") {
		let caseSensitive = true;
		if (args[0] === "-i") {
			caseSensitive = false;
			args.shift();
		}
		if (args[0] === "--") args.shift();
		if (
			args.length < 1 ||
			args.length > 2 ||
			!args[0] ||
			(args[0].startsWith("-") && args[0] !== "--") ||
			args[1]?.startsWith("-")
		)
			return undefined;
		const input: Record<string, unknown> = { pattern: args[0], case: caseSensitive, gitignore: true };
		if (args[1]) input.path = args[1];
		return { tool: "grep", input };
	}

	if (tool === "glob" && executable === "find") {
		if (
			args.length !== 3 ||
			!args[0] ||
			args[0].startsWith("-") ||
			args[1] !== "-name" ||
			!args[2] ||
			args[2].startsWith("-")
		)
			return undefined;
		return { tool: "glob", input: { path: `${args[0]}/**/${args[2]}`, hidden: true, gitignore: false } };
	}
	return undefined;
}

/** Check whether a bash command matches a rule whose suggested tool is available. */
export function checkBashInterception(
	command: string,
	availableTools: string[],
	rules: BashInterceptorRule[] = DEFAULT_BASH_INTERCEPTOR_RULES,
	originalCommand = command,
	planForward = true,
): InterceptionResult {
	const candidates = interceptionCandidates(command);
	for (const rule of rules) {
		if (!availableTools.includes(rule.tool)) continue;
		let regex: RegExp;
		try {
			regex = new RegExp(rule.pattern, rule.flags ?? "");
		} catch {
			continue;
		}
		for (const candidate of candidates) {
			// A configured global or sticky regex carries state across calls.
			regex.lastIndex = 0;
			if (!regex.test(candidate)) continue;
			return {
				block: true,
				message: `Blocked: ${rule.message}\n\nOriginal command: ${originalCommand}`,
				suggestedTool: rule.tool,
				// Pipeline stages, chains, and stripped assignments cannot be replaced
				// by a single tool without changing what the shell would do.
				forward: planForward && candidate === command.trim() ? parseSimpleForward(candidate, rule.tool) : undefined,
			};
		}
	}
	return { block: false };
}

/**
 * Check the raw and cwd-normalized forms. A leading session tool command is
 * not intercepted, and a named service cannot be redirected to Bash. With
 * forwarding enabled, prefer an eligible normalized command over a wrapper
 * match; retain the block if there is no safe built-in replacement.
 */
export function bashInterception(
	settings: Settings,
	rawCommand: string,
	command: string,
	name: string | undefined,
	toolNames: string[],
	toolCommands: ReadonlySet<string>,
	supportsForward: boolean,
): InterceptionResult | undefined {
	if (!cfgBashInterceptorEnabled.get(settings)) return undefined;
	const configuredRules = cfgBashInterceptorPatterns.get(settings);
	const rules = name === undefined ? configuredRules : configuredRules.filter(rule => rule.tool !== "bash");
	const canForward =
		name === undefined && supportsForward && cfgBashInterceptorForwardSimpleCommands.get(settings);
	let deferred: InterceptionResult | undefined;
	for (const commandToCheck of rawCommand === command ? [command] : [rawCommand, command]) {
		const first = tokenizeShellSegments(commandToCheck)[0]?.[0];
		if (first !== undefined && toolCommands.has(first)) continue;
		const interception = checkBashInterception(commandToCheck, toolNames, rules, rawCommand, canForward);
		if (!interception.block) continue;
		if (!canForward || interception.forward || commandToCheck === command) return interception;
		deferred = interception;
	}
	return deferred;
}
