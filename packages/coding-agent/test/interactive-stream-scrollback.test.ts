import { expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { cfgDisplaySmoothStreaming } from "../src/modes/settings";
import { interactiveFixture } from "./helpers/ucodingagen25";

const fixture = interactiveFixture("@omp-stream-scrollback-", { columns: 60, rows: 16 });

function reply(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "mock",
		provider: "mock",
		model: "mock-model",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

async function paint(): Promise<void> {
	fixture.mode.shell.host!.renderNow();
	await fixture.term.settle();
}

function markers(): string[] {
	return fixture.term.text().match(/ROW_\d{3}/g) ?? [];
}

it.each(["continuous", "paragraph", "text", "typescript", "partial-fence"])(
	"keeps every completed %s row in native history while streaming and after finalization",
	async kind => {
		const { mode, session } = fixture;
		cfgDisplaySmoothStreaming.override(session.settings, false);
		await mode.init({ suppressWelcomeIntro: true });
		const fenced = kind === "text" || kind === "typescript" || kind === "partial-fence";
		let text = fenced ? `\`\`\`${kind === "partial-fence" ? "text" : kind}\n` : "";
		await mode.eventController.handleEvent({ type: "message_start", message: reply(text) });
		const expected: string[] = [];
		for (let index = 1; index <= 8; index++) {
			const marker = `ROW_${String(index).padStart(3, "0")}`;
			expected.push(marker);
			const body = "wrapped content ".repeat(90);
			text +=
				kind === "continuous" || kind === "partial-fence"
					? `${marker} ${body}`
					: kind === "paragraph"
						? `${marker} ${body}\n\n`
						: kind === "typescript"
							? `const ${marker} = "${body}";\n`
							: `${marker} ${body}\n`;
			await mode.eventController.syncAssistantMessage(reply(text));
			await paint();
			expect(markers()).toEqual(expected);
		}
		if (kind === "partial-fence") text += "\n";
		if (fenced) text += "```\n";
		text += "\nFinished response.";
		const final = reply(text);
		session.sessionManager.appendMessage(final);
		await mode.eventController.handleEvent({ type: "message_end", message: final });
		await paint();
		expect(markers()).toEqual(expected);

		// Push the finalized response off screen: its rows must remain exactly once in scrollback.
		const successor = reply(Array.from({ length: 40 }, (_, index) => `Later paragraph ${index}.\n`).join("\n"));
		session.sessionManager.appendMessage(successor);
		await mode.eventController.handleEvent({ type: "message_start", message: successor });
		await mode.eventController.handleEvent({ type: "message_end", message: successor });
		await paint();
		expect(markers()).toEqual(expected);
	},
	30_000,
);
