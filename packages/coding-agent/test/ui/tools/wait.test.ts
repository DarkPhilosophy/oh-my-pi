import { describe, expect, it, test } from "bun:test";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { prompt } from "@oh-my-pi/pi-utils";
import type { TspNode } from "@oh-my-pi/pi-wire";
import taskSummaryTemplate from "../../../src/prompts/tools/task-summary.md" with { type: "text" };
import type { JobWidgetView } from "../../../src/tools/details/job-widget";
import type { CoordinationDetails, JobSnapshot } from "../../../src/tools/details/wait";
import { printRows } from "../../../src/ui/print-rows";
import { ToolBlock, type ToolCall, type ToolCallResult, toolNodeProps } from "../../../src/ui/transcript/tool-block";
import { nativeShell } from "../../helpers/native-shell";
import { toolCall } from "../../helpers/tool-text";
import "../../../src/ui/styles/tools/wait";
import { waitPresenter } from "../../../src/ui/tools/wait";
import { toolScreenSuite } from "./screens";

toolScreenSuite({ dir: "tools/wait", name: "wait", presenter: waitPresenter });

const widget: JobWidgetView = {
	title: "Decode throughput",
	headline: { text: "186 tok/s", label: "decode" },
	blocks: [
		{
			kind: "spark",
			label: "tok/s",
			values: [160, 185, 186],
			last: "186 tok/s",
			min: 0,
			max: 220,
			marks: [{ label: "target 200 tok/s", value: 200 }],
		},
	],
	state: "live",
	updatedAt: 1_000,
};

const running: JobSnapshot = {
	id: "Bencher",
	type: "task",
	status: "running",
	label: "Bencher",
	stage: "profiling the decode loop",
	durationMs: 1_200,
};

function snapshot(details: Omit<CoordinationDetails, "op">): ToolCallResult {
	return { content: [], details: { op: "wait", ...details } satisfies CoordinationDetails };
}

function waitCall(details: Omit<CoordinationDetails, "op">, partial = false) {
	return toolCall({ name: "wait", args: {}, result: snapshot(details), partial });
}

function render(call: ToolCall, width = 100): string {
	return printRows(() => ToolBlock({ call }), width)
		.map(Bun.stripANSI)
		.join("\n");
}

function descendants(node: TspNode): TspNode[] {
	return [node, ...(node.c ?? []).flatMap(descendants)];
}

describe("wait snapshot renderer", () => {
	test("decodes the producer's output and merge summary without leaking the transport suffix", () => {
		const summary = prompt.render(taskSummaryTemplate, {
			agentName: "task",
			id: "Bencher",
			status: "completed",
			duration: "12s",
			preview: '{\n  "echo": "alpha",\n  "ok": true\n}',
			truncated: false,
			mergeSummary: "Merged 2 files into the parent worktree.",
		});
		const call = waitCall({
			jobs: [
				{
					...running,
					status: "completed",
					resultText: `${summary}\n\nBencher is now idle — message it via \`write agent://Bencher\` to follow up`,
				},
			],
		});
		const collapsed = render(call);
		expect(collapsed).toContain('{ "echo": "alpha", "ok": true }');
		expect(collapsed.match(/Bencher/g)).toHaveLength(1);
		call.setExpanded(true);
		const expanded = render(call);
		const mergeSummary = expanded.indexOf("Merged 2 files into the parent worktree.");
		expect(mergeSummary).toBeGreaterThan(expanded.indexOf('"ok": true'));
		expect(expanded).not.toMatch(/<task-result|<output>|<merge-summary>|is now idle/);
	});

	test("keeps running and settled rows in one capped tree and expands recovered jobs on demand", () => {
		const jobs: JobSnapshot[] = [
			running,
			...Array.from({ length: 10 }, (_, index): JobSnapshot => ({
				id: `Recovered-${index}`,
				type: "bash",
				status: index === 9 ? "failed" : "completed",
				label: `Recovered-${index}`,
				durationMs: 1_000,
			})),
		];
		const call = waitCall({ jobs }, true);
		const live = render(call);
		call.updateResult(snapshot({ jobs }), false);
		for (const text of [live, render(call)]) {
			expect(text).toContain("waiting on 1 of 11 jobs");
			expect(text).toContain("profiling the decode loop");
			expect(text.indexOf("Recovered-9")).toBeGreaterThan(text.indexOf("Bencher"));
			expect(text).toContain("… 3 more jobs");
			expect(text).not.toContain("Recovered-8");
		}
		call.setExpanded(true);
		expect(render(call)).toContain("Recovered-8");
		expect(render(waitCall({ jobs: [running] }))).toContain("Bencher");
	});

	test("keeps exit, duration and an artifact warning on their owning failed row at narrow widths", () => {
		const meta = { artifactError: "write" as const };
		const call = waitCall({
			meta,
			jobs: [
				{
					id: `LongJob${"界".repeat(25)}`,
					type: "bash",
					status: "failed",
					label: "make",
					durationMs: 62_000,
					exitCode: 2,
					meta,
					errorText: "Command failed",
				},
			],
		});
		const output = render(call, 40);
		const lines = output.split("\n");
		const row = lines.find(line => line.includes("LongJob"));
		expect(row).toContain("exit 2");
		expect(row).toContain("1m2s");
		expect(output).toContain("Command failed");
		expect(output.match(/Full output was not saved completely/g)).toHaveLength(1);
		expect(render(call).match(/artifact write failed/g)).toHaveLength(1);
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(40);
	});

	test("keeps peer activity separate from job counts and flags a peer with no turn", () => {
		const agents = [
			{ id: "Worker", parentId: "Main", activity: "grepping the tree", ageMs: 65_000, live: true },
			{ id: "Idle", ageMs: 1_000, live: false },
		];
		const text = render(waitCall({ agents }));
		expect(text).toContain("— no jobs");
		expect(text).toMatch(/Worker.*grepping the tree.*Main/);
		expect(text).toMatch(/Idle.*no turn/);
	});

	test("shows each live widget as one job, caps collapsed tiles and keeps the chart on the sealed card", () => {
		const jobs = Array.from({ length: 10 }, (_, i): JobSnapshot => ({
			id: `Bench-${i}`,
			type: "bash",
			status: "running",
			label: "decode",
			durationMs: 42_000,
			widget,
		}));
		const call = waitCall({ jobs }, true);
		const live = render(call);
		expect(live).toContain("… 2 more jobs");
		expect(live).toContain("Bench-7");
		expect(live).not.toContain("Bench-8");
		expect(live).toMatch(/Decode throughput Bench-0.*186 tok\/s.*42\.0s/);
		expect(live).toMatch(/[▁▂▃▄▅▆▇█]+.*target 200 tok\/s/);
		call.updateResult(snapshot({ jobs }), false);
		const sealed = render(call);
		expect(sealed.match(/Bench-0/g)).toHaveLength(1);
		expect(sealed).toContain("target 200 tok/s");
	});

	test("updates native tiles in place and stops their clocks when a wait seals", async () => {
		const bench = { ...running, id: "Bench", type: "bash" as const, widget };
		const failed: JobSnapshot = {
			id: "Build",
			type: "bash",
			status: "failed",
			label: "compile sources",
			durationMs: 1_000,
			exitCode: 1,
			errorText: "output belongs to the build card",
			meta: { artifactError: "write" },
		};
		const fallback: JobSnapshot = {
			id: "Later",
			type: "bash",
			status: "completed",
			label: "sleep 1",
			durationMs: 100,
			intent: "Checking timing: Compare the retry delay with the deadline",
			widget: {
				title: "Checking timing: Compare the retry delay with th…",
				blocks: [],
				state: "fallback",
				updatedAt: 0,
			},
		};
		const jobs = [running, bench, failed, fallback];
		const agents = [{ id: "Peer", ageMs: 500, live: true }];
		const call = waitCall({ jobs, agents }, true);
		call.setExpanded(true);
		await using peer = await nativeShell();
		peer.shell.transcript.append(() => ToolBlock({ call }));
		const read = () => {
			peer.shell.host?.renderNow();
			return peer.tree(peer.node("tool").id);
		};
		const findRole = (node: TspNode | undefined, role: string) =>
			node && descendants(node).find(child => child.p?.role === role);
		const tile = (root: TspNode, title: string) => {
			const match = descendants(root).find(node => {
				const heading = node.p?.role === "omp.job.tile" && findRole(node, "omp.job.tile.title");
				return heading && heading.k === "text" && heading.p?.spans?.some(span => span.t === title);
			});
			if (!match) throw new Error(`Missing native tile: ${title}`);
			return match;
		};
		const clock = (node: TspNode) => descendants(node).find(child => child.k === "elapsed")?.p;
		const live = read();
		const chartTile = tile(live, widget.title);
		expect(findRole(chartTile, "omp.job.tile.chart")?.k).toBe("chart");
		expect(findRole(chartTile, "omp.job.tile.dot")?.p).toMatchObject({
			spans: [expect.objectContaining({ fx: "pulse" })],
		});
		expect(clock(chartTile)).toMatchObject({ age: 1_200 });
		expect(clock(chartTile)).not.toHaveProperty("stopped");
		expect(JSON.stringify(tile(live, "Bencher"))).toContain("profiling the decode loop");

		const advanced = { ...bench, widget: { ...widget, updatedAt: 2_000, headline: { text: "191 tok/s" } } };
		call.updateResult(snapshot({ agents, jobs: [running, advanced, failed, fallback] }), true);
		const updated = tile(read(), widget.title);
		expect(updated.id).toBe(chartTile.id);
		expect(JSON.stringify(findRole(updated, "omp.job.tile.figure"))).toContain('"t":"191"');
		expect(JSON.stringify(findRole(updated, "omp.job.tile.figure"))).not.toContain('"t":"186"');

		call.updateResult(snapshot({ jobs, agents }), false);
		const sealed = read();
		expect(tile(sealed, widget.title).id).toBe(chartTile.id);
		expect(clock(tile(sealed, widget.title))).toMatchObject({ age: 1_200, stopped: 1_200 });
		const elsewhere = findRole(sealed, "omp.wait.agent");
		if (!elsewhere) throw new Error("Missing peer outside job control");
		expect(clock(elsewhere)).toMatchObject({ age: 500, stopped: 500 });
		expect(JSON.stringify(sealed)).not.toContain('"fx":"pulse"');
		const failure = tile(sealed, "compile sources");
		expect(failure.p).toMatchObject({ tone: "error" });
		expect(findRole(failure, "omp.job.tile.lead")?.p).toMatchObject({ spans: [{ t: "exit 1", s: "error" }] });
		expect(JSON.stringify(sealed)).not.toMatch(/output belongs to the build card|artifact write failed/);
		tile(sealed, "Checking timing");
		expect(fallback.widget?.title).toContain("Compare the retry delay");
	});
});

describe("wait that ran out", () => {
	const settled = { expanded: false, isPartial: false, argsComplete: true, executionStarted: true, elapsedMs: 5_000 };
	const args = { i: "Await reply" };

	it("strikes its head with no body to unfold, keeping its title, time and intent", () => {
		const view = waitPresenter.result?.(
			{
				content: [{ type: "text", text: "No reply within 5.0s." }],
				details: { op: "wait", jobs: [], expired: true },
			},
			settled,
			args,
		);
		expect(view?.body).toBeUndefined();
		expect(view?.tone).toBeUndefined();
		const props = toolNodeProps({
			name: "wait",
			label: "Wait",
			view,
			status: "done",
			expanded: false,
			elapsedMs: 5_000,
			hasBody: false,
			args,
		});
		expect(props).toMatchObject({ expired: true, collapsible: false, took: 5_000, intent: "Await reply" });
		expect(props.title).toEqual([{ s: "toolTitle strong", t: "Wait" }]);
	});

	it("counts the waits of a run without output and keeps the view's shape", () => {
		const run = { waits: 3, earlierMs: 9_000, reports: [] };
		const view = waitPresenter.result?.(
			{
				content: [{ type: "text", text: "No reply within 5.0s." }],
				details: { op: "wait", jobs: [], expired: true },
			},
			{ ...settled, renderContext: { run } },
			args,
		);
		expect(view?.label).toEqual([
			{ s: "toolTitle strong", t: "Wait" },
			{ s: "muted", t: " · 3 waits" },
		]);
		expect(view?.preview).toBeUndefined();
		expect(view?.body).toBeUndefined();
		expect(view?.expired).toBe(true);
	});
});
