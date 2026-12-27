import { expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { cfgDisplaySmoothStreaming } from "../src/modes/settings";
import { interactiveFixture } from "./helpers/ucodingagen25";

const fixture = interactiveFixture("omp-stream-scrollback-", { columns: 60, rows: 16 });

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

it.each(["replaced preview", "matching late preview"])("keeps the %s above the streaming answer", async kind => {
	const { mode, session, term } = fixture;
	cfgDisplaySmoothStreaming.override(session.settings, false);
	await mode.init({ suppressWelcomeIntro: true });
	const model = session.model;
	if (!model) throw new Error("Missing test model");
	const image = {
		type: "image" as const,
		mimeType: "image/png",
		data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	};
	if (kind === "replaced preview") mode.startPendingSubmission({ text: "", images: [image] });
	mode.eventController.watchRequests(session);
	session.requests.begin(model);
	await mode.eventController.runSerialized(async () => {});
	if (kind === "matching late preview") mode.startPendingSubmission({ text: "CANONICAL_IMAGE", images: [image] });
	await mode.eventController.handleEvent({
		type: "message_start",
		message: { role: "user", content: [{ type: "text", text: "CANONICAL_IMAGE" }, image], timestamp: Date.now() },
	});
	const answer = reply("ANSWER_TO_IMAGE");
	await mode.eventController.handleEvent({ type: "message_start", message: reply("") });
	await mode.eventController.syncAssistantMessage(answer);
	await paint();
	expect(term.text().match(/CANONICAL_IMAGE|ANSWER_TO_IMAGE/g)).toEqual(["CANONICAL_IMAGE", "ANSWER_TO_IMAGE"]);
	await mode.eventController.handleEvent({ type: "message_end", message: answer });
	await paint();
	expect(term.text().match(/CANONICAL_IMAGE|ANSWER_TO_IMAGE/g)).toEqual(["CANONICAL_IMAGE", "ANSWER_TO_IMAGE"]);
});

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

it.each([
	{ label: "without resize", resize: false, smooth: false },
	{ label: "across resize", resize: true, smooth: false },
	{ label: "across resize during smooth reveal", resize: true, smooth: true },
])(
	"publishes the finished items of a list after a table $label",
	async ({ resize, smooth }) => {
		const { mode, session, term } = fixture;
		cfgDisplaySmoothStreaming.override(session.settings, smooth);
		await mode.init({ suppressWelcomeIntro: true });

		let text = "| Phase | Work |\n| --- | --- |\n| Decode | TABLE_MARK |\n";
		await mode.eventController.handleEvent({ type: "message_start", message: reply(text) });
		for (let index = 1; index <= 8; index++) {
			text += `| Render | Frame ${index} |\n`;
			await mode.eventController.syncAssistantMessage(reply(text));
			await paint();
		}
		expect(term.scrollback().join("\n")).toContain("TABLE_MARK");

		text += "\n";
		for (let index = 1; index <= 12; index++) {
			if (resize && index === 7) {
				term.resize(46, 12);
				await term.waitFor(() => mode.shell.size().rows === 12 && mode.shell.size().columns === 46);
			}
			const lastWord = `tail-${index}`;
			text += `${index}. **ITEM_${index}** ${"wrapped content ".repeat(9)}${lastWord}\n`;
			await mode.eventController.syncAssistantMessage(reply(text));
			if (smooth) await term.waitFor(screen => screen.some(row => row.includes(lastWord)));
			await paint();
		}

		const history = term.scrollback().join("\n");
		expect(history).toContain("TABLE_MARK");
		expect(history).toContain("ITEM_1 ");
		const expected = Array.from({ length: 12 }, (_, i) => `ITEM_${i + 1}`);
		for (const ending of ["", "\nFinished response."]) {
			if (ending) {
				const final = reply(text + ending);
				session.sessionManager.appendMessage(final);
				await mode.eventController.handleEvent({ type: "message_end", message: final });
				await paint();
			}
			const screenAndHistory = term.text();
			expect(Array.from(screenAndHistory.matchAll(/ITEM_\d+/g), match => match[0])).toEqual(expected);
			expect(screenAndHistory).toMatch(/└[─┴]+┘[ \t]*\n[ \t]*\n[ \t]*1\. ITEM_1 /);
		}
	},
	30_000,
);
