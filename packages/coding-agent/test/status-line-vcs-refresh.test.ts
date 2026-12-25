import { afterEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import { EventEmitter } from "node:events";
import * as fsWatch from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ForgeCliResult } from "@oh-my-pi/pi-coding-agent/utils/forge-cli";
import { github } from "@oh-my-pi/pi-coding-agent/utils/github";
import type { VcsGitRepo, VcsHeadState, VcsRepo, VcsStatusSummary } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { TempDir } from "@oh-my-pi/pi-utils";
import { disposeStatusLines, flushStatus, lineText, statusLine, statusSession } from "./helpers/session-status-line";
import { bar, type GitStatus, refHead, useInMemorySettings } from "./helpers/ucodingagen13";

const clean: VcsStatusSummary = { staged: 0, unstaged: 0, untracked: 0 };
const READ_INTERVAL_MS = 5_000;
useInMemorySettings();

afterEach(() => {
	disposeStatusLines();
	vi.restoreAllMocks();
	vi.useRealTimers();
	setSystemTime();
});

function checkout(root: string, initialBranch = "main") {
	const head = vi.fn(async (_signal?: AbortSignal) => refHead(initialBranch));
	const headSync = vi.fn(() => refHead(initialBranch));
	const statusSummary = vi.fn(async (_signal?: AbortSignal): Promise<VcsStatusSummary | null> => clean);
	const git = {
		head,
		headSync,
		linkedWorktree: () => null,
		defaultBranch: async () => "main",
	} as unknown as VcsGitRepo;
	const repo = {
		root: () => root,
		kind: () => "git",
		asGit: () => git,
		statusSummary,
		watchTarget: () => path.join(root, "HEAD"),
	} as unknown as VcsRepo;
	return { git, repo, head, headSync, statusSummary };
}

function jjWorkspace(root: string) {
	const label = vi.fn(async (_signal?: AbortSignal) => "jj-bookmark");
	const statusSummary = vi.fn(async (_signal?: AbortSignal) => clean);
	const repo = {
		root: () => root,
		kind: () => "jj",
		asGit: () => null,
		label,
		statusSummary,
		watchTarget: () => path.join(root, "HEAD"),
	} as unknown as VcsRepo;
	return { repo, label, statusSummary };
}

function mockRepos(find: (cwd: string) => VcsRepo | null) {
	vi.spyOn(vcs, "gitInfo").mockReturnValue(null);
	const discover = vi.spyOn(vcs, "repoForDisplay").mockImplementation(find);
	vi.spyOn(vcs, "repo").mockImplementation(find);
	vi.spyOn(vcs, "git").mockImplementation(cwd => find(cwd)?.asGit() ?? null);
	const watchers: { root: string; changed: (name?: string) => void; stop: () => void }[] = [];
	const watch = vi.spyOn(fsWatch, "watch").mockImplementation((directory, _options?, changed?) => {
		const stop = vi.fn();
		const watcher = Object.assign(new EventEmitter(), { close: stop });
		if (changed) watcher.on("change", changed as fsWatch.WatchListener<string>);
		watchers.push({
			root: String(directory),
			changed: (file = "HEAD") => watcher.emit("change", "rename", file),
			stop,
		});
		return watcher as unknown as fsWatch.FSWatcher;
	});
	return { discover, watch, watchers };
}

function footer(cwd: () => string, streaming = () => false, showPr = false) {
	let listener: (event: { type: string }) => void = () => {};
	const session = statusSession({
		sessionManager: { getCwd: cwd },
		subscribe: (next: typeof listener) => {
			listener = next;
			return () => {};
		},
	});
	Object.defineProperty(session, "isStreaming", { get: streaming });
	const line = statusLine(session, bar(showPr ? ["git", "pr"] : ["git"]));
	const repaint = async (): Promise<string> => {
		line.refresh();
		lineText(line);
		await flushStatus();
		return lineText(line);
	};
	return {
		line,
		paint: () => lineText(line),
		repaint,
		async emit(type: string) {
			listener({ type });
			await flushStatus();
			return repaint();
		},
	};
}

function clock() {
	let now = Date.now();
	setSystemTime(now);
	return (ms: number) => setSystemTime((now += ms));
}

/** Event-driven fixture, with the same asynchronous native reads as the watcher tests. */
function gitLine(cwd: string, branch: string, counts?: () => Promise<GitStatus | null>) {
	const git = checkout(cwd, branch);
	if (counts) git.statusSummary.mockImplementation(counts);
	mockRepos(() => git.repo);
	return { ...footer(() => cwd), git };
}

function statuses(...results: GitStatus[]) {
	const fn = vi.fn<() => Promise<GitStatus | null>>();
	for (const result of results) fn.mockResolvedValueOnce(result);
	return fn;
}

describe("status line VCS refresh", () => {
	it("renders the branch while cold Git working-tree counts are still pending", async () => {
		const cwd = "/repo/cold";
		const git = checkout(cwd, "cold-branch");
		const pending = Promise.withResolvers<VcsStatusSummary>();
		git.statusSummary.mockReturnValue(pending.promise);
		mockRepos(() => git.repo);
		const view = footer(() => cwd);
		expect(view.paint()).not.toContain("cold-branch");
		await flushStatus();
		expect(view.paint()).toContain("cold-branch");
		expect(view.line.facts().git?.status).toBeNull();
		pending.resolve({ ...clean, staged: 2 });
		await flushStatus();
		expect(view.paint()).toContain("+2");
	});

	it("renders a Jujutsu label before its counts resolve", async () => {
		const cwd = "/repo/jj";
		const jj = jjWorkspace(cwd);
		const status = Promise.withResolvers<VcsStatusSummary>();
		jj.statusSummary.mockReturnValue(status.promise);
		mockRepos(() => jj.repo);
		const view = footer(() => cwd);
		expect(await view.repaint()).toContain("jj-bookmark");
		expect(view.line.facts().git?.status).toBeNull();
		status.resolve({ ...clean, unstaged: 2 });
		await flushStatus();
		expect(view.paint()).toContain("*2");
	});

	it("renders Jujutsu counts while its label is still pending", async () => {
		const cwd = "/repo/jj";
		const jj = jjWorkspace(cwd);
		const label = Promise.withResolvers<string>();
		jj.label.mockReturnValue(label.promise);
		jj.statusSummary.mockResolvedValue({ ...clean, staged: 3 });
		mockRepos(() => jj.repo);
		const view = footer(() => cwd);
		expect(await view.repaint()).toContain("+3");
		expect(view.paint()).not.toContain("fresh-label");
		label.resolve("fresh-label");
		await flushStatus();
		expect(view.paint()).toContain("fresh-label");
	});

	it("does not refresh Git counts while idle, even across repeated paints past the TTL", async () => {
		const cwd = "/repo/idle";
		const git = checkout(cwd);
		const { discover, watch } = mockRepos(() => git.repo);
		const view = footer(() => cwd);
		const tick = clock();
		await view.repaint();
		tick(60_000);
		for (let i = 0; i < 3; i++) await view.repaint();
		expect(git.statusSummary).toHaveBeenCalledTimes(1);
		expect(discover).toHaveBeenCalledTimes(1);
		expect(watch).toHaveBeenCalledTimes(1);
	});

	it("refreshes active Git counts on the first paint at the TTL without rediscovery", async () => {
		const cwd = "/repo/active";
		const git = checkout(cwd);
		git.statusSummary.mockResolvedValueOnce({ ...clean, staged: 1 }).mockResolvedValue({ ...clean, unstaged: 7 });
		const { discover, watch } = mockRepos(() => git.repo);
		const view = footer(
			() => cwd,
			() => true,
		);
		const tick = clock();
		expect(await view.repaint()).toContain("+1");
		tick(4_000);
		expect(await view.repaint()).toContain("+1");
		expect(git.statusSummary).toHaveBeenCalledTimes(1);
		tick(1_000);
		expect(await view.repaint()).toContain("*7");
		expect(git.statusSummary).toHaveBeenCalledTimes(2);
		expect(discover).toHaveBeenCalledTimes(1);
		expect(watch).toHaveBeenCalledTimes(1);
	});

	it("refreshes Git counts once after a turn ends, even if its active read is still pending", async () => {
		const cwd = "/repo/turn";
		const git = checkout(cwd);
		const pending = Promise.withResolvers<VcsStatusSummary>();
		git.statusSummary.mockReturnValueOnce(pending.promise).mockResolvedValue({ ...clean, staged: 4 });
		mockRepos(() => git.repo);
		let streaming = true;
		const view = footer(
			() => cwd,
			() => streaming,
		);
		const tick = clock();
		await view.repaint();
		streaming = false;
		await view.repaint();
		expect(git.statusSummary).toHaveBeenCalledTimes(1);
		pending.resolve(clean);
		await flushStatus();
		expect(await view.repaint()).toContain("+4");
		tick(60_000);
		await view.repaint();
		expect(git.statusSummary).toHaveBeenCalledTimes(2);
	});

	it("aborts a superseded Git HEAD and replaces it once, without restarting it on general repaints", async () => {
		const cwd = "/repo/reftable";
		const git = checkout(cwd);
		const old = Promise.withResolvers<VcsHeadState>();
		const newer = Promise.withResolvers<VcsHeadState>();
		git.head.mockReturnValueOnce(old.promise).mockReturnValue(newer.promise);
		const { watchers } = mockRepos(() => git.repo);
		const view = footer(() => cwd);
		await view.repaint();
		const oldSignal = git.head.mock.calls[0]?.[0];
		expect(oldSignal?.aborted).toBe(false);
		await view.repaint();
		expect(git.head).toHaveBeenCalledTimes(1);
		watchers[0]!.changed();
		watchers[0]!.changed();
		await view.repaint();
		expect(oldSignal?.aborted).toBe(true);
		expect(git.head).toHaveBeenCalledTimes(2);
		expect(git.headSync).not.toHaveBeenCalled();
		newer.resolve(refHead("new-head"));
		await flushStatus();
		expect(view.paint()).toContain("new-head");
		old.resolve(refHead("stale-head"));
		await flushStatus();
		expect(view.paint()).toContain("new-head");
		expect(view.paint()).not.toContain("stale-head");
	});

	it("updates the branch and counts immediately after HEAD changes while idle", async () => {
		const cwd = "/repo/head";
		const git = checkout(cwd, "before-change");
		const { watchers } = mockRepos(() => git.repo);
		const view = footer(() => cwd);
		expect(await view.repaint()).toContain("before-change");
		git.head.mockResolvedValue(refHead("after-change"));
		git.statusSummary.mockResolvedValue({ ...clean, untracked: 4 });
		watchers[0]!.changed();
		view.paint();
		await flushStatus();
		expect(view.paint()).toContain("after-change");
		expect(view.line.facts().git?.status?.untracked).toBe(4);
	});

	it("refreshes on an explicit command when the watch fails, without reading while idle", async () => {
		const cwd = "/repo/watch-failure";
		const git = checkout(cwd, "before-change");
		const { watch } = mockRepos(() => git.repo);
		watch.mockImplementation(() => {
			throw new Error("watch unavailable");
		});
		const view = footer(() => cwd);
		const tick = clock();
		expect(await view.repaint()).toContain("before-change");
		git.head.mockResolvedValue(refHead("after-change"));
		tick(60_000);
		expect(await view.repaint()).toContain("before-change");
		expect(git.statusSummary).toHaveBeenCalledTimes(1);
		view.line.refreshVcs();
		expect(await view.repaint()).toContain("after-change");
		expect(git.statusSummary).toHaveBeenCalledTimes(2);
	});
	it("reads nothing while the terminal shows the checkout itself", async () => {
		const statusSummary = statuses({ staged: 1, unstaged: 0, untracked: 0 });
		const { line, repaint } = gitLine("/repo/homed", "homed-branch", statusSummary);
		line.setCheckoutHomed(true);
		expect(await repaint()).not.toContain("homed-branch");
		expect(statusSummary).not.toHaveBeenCalled();
		line.setCheckoutHomed(false);
		expect(await repaint()).toContain("homed-branch");
		expect(statusSummary).toHaveBeenCalledTimes(1);
	});

	it("re-reads working-tree counts when a run starts and when a turn ends, not on repaints", async () => {
		vi.useFakeTimers();
		const statusSummary = statuses(
			{ staged: 1, unstaged: 0, untracked: 0 },
			{ staged: 0, unstaged: 7, untracked: 0 },
			{ staged: 0, unstaged: 0, untracked: 3 },
		);
		const { line, emit, repaint } = gitLine("/repo/turns", "main", statusSummary);
		expect(await repaint()).toContain("+1");

		// Repaints and other session events reuse the facts.
		line.refresh();
		await emit("message_end");
		expect(statusSummary).toHaveBeenCalledTimes(1);

		vi.advanceTimersByTime(READ_INTERVAL_MS);
		expect(await emit("turn_end")).toContain("*7");
		vi.advanceTimersByTime(READ_INTERVAL_MS);
		expect(await emit("agent_start")).toContain("?3");
		expect(statusSummary).toHaveBeenCalledTimes(3);
	});

	it("reads at most once per interval and runs a skipped read once the run yields", async () => {
		vi.useFakeTimers();
		const statusSummary = statuses(
			{ staged: 1, unstaged: 0, untracked: 0 },
			{ staged: 0, unstaged: 4, untracked: 0 },
		);
		const { emit, repaint } = gitLine("/repo/busy", "main", statusSummary);
		await repaint();

		// A turn ending right after the last read does not read again.
		await emit("turn_end");
		expect(statusSummary).toHaveBeenCalledTimes(1);

		// The run yields: the skipped read runs once the interval is up.
		await emit("agent_end");
		vi.advanceTimersByTime(READ_INTERVAL_MS);
		expect(await repaint()).toContain("*4");
		expect(statusSummary).toHaveBeenCalledTimes(2);
	});

	it("re-reads git facts after a user command", async () => {
		vi.useFakeTimers();
		const { line, git, repaint } = gitLine("/repo/head", "before");
		expect(await repaint()).toContain("before");
		git.head.mockResolvedValue(refHead("after"));
		line.refreshVcs();
		expect(await repaint()).toContain("before");
		vi.advanceTimersByTime(READ_INTERVAL_MS);
		expect(await repaint()).toContain("after");
	});

	it("does not query an ancestor Jujutsu workspace while nested Git HEAD is pending or after it fails", async () => {
		const cwd = "/repo/jj/nested";
		const git = checkout(cwd);
		const parent = jjWorkspace("/repo/jj");
		const pending = Promise.withResolvers<VcsHeadState>();
		git.head.mockReturnValue(pending.promise);
		const { discover } = mockRepos(dir => (dir === cwd ? git.repo : parent.repo));
		const view = footer(() => cwd);
		await view.repaint();
		expect(git.head).toHaveBeenCalledTimes(1);
		expect(parent.label).not.toHaveBeenCalled();
		pending.reject(new Error("unreadable HEAD"));
		await flushStatus();
		expect(view.paint()).not.toContain("jj-bookmark");
		expect(parent.statusSummary).not.toHaveBeenCalled();
		expect(discover.mock.calls).toEqual([[cwd]]);
	});

	it("discovers a repository created later with bounded, single-flight retry", async () => {
		const cwd = "/repo/later";
		const git = checkout(cwd, "created-later");
		let exists = false;
		const { discover, watchers } = mockRepos(() => (exists ? git.repo : null));
		const view = footer(() => cwd);
		const tick = clock();
		expect(await view.repaint()).not.toContain("created-later");
		exists = true;
		watchers[0]!.changed(".git");
		tick(1_000);
		await view.repaint();
		expect(discover).toHaveBeenCalledTimes(1);
		tick(4_001);
		const pending = Promise.withResolvers<VcsHeadState>();
		git.head.mockReturnValue(pending.promise);
		await view.repaint();
		await view.repaint();
		expect(git.head).toHaveBeenCalledTimes(1);
		pending.resolve(refHead("created-later"));
		await flushStatus();
		expect(view.paint()).toContain("created-later");
		expect(discover).toHaveBeenCalledTimes(2);
	});

	it("aborts both superseded Jujutsu reads and discards results that still arrive", async () => {
		const cwd = "/repo/jj";
		const jj = jjWorkspace(cwd);
		const oldLabel = Promise.withResolvers<string>();
		const oldStatus = Promise.withResolvers<VcsStatusSummary>();
		jj.label.mockReturnValueOnce(oldLabel.promise).mockResolvedValue("now-bookmark");
		jj.statusSummary.mockReturnValueOnce(oldStatus.promise).mockResolvedValue({ ...clean, staged: 2 });
		const { watchers } = mockRepos(() => jj.repo);
		const view = footer(() => cwd);
		await view.repaint();
		const oldLabelSignal = jj.label.mock.calls[0]?.[0];
		const oldStatusSignal = jj.statusSummary.mock.calls[0]?.[0];
		watchers[0]!.changed();
		expect(await view.repaint()).toContain("now-bookmark");
		expect(oldLabelSignal?.aborted).toBe(true);
		expect(oldStatusSignal?.aborted).toBe(true);
		oldLabel.resolve("old-bookmark");
		oldStatus.resolve({ ...clean, staged: 9 });
		await flushStatus();
		expect(view.paint()).toContain("+2");
		expect(view.paint()).not.toContain("old-bookmark");
	});

	it("retires the old watcher on cwd moves and resumes bounded discovery outside repositories", async () => {
		let cwd = "/repo/a";
		const a = checkout(cwd, "branch-a");
		const b = checkout("/repo/b", "branch-b");
		const { watchers, discover } = mockRepos(dir => (dir === "/repo/a" ? a.repo : dir === "/repo/b" ? b.repo : null));
		const view = footer(() => cwd);
		const tick = clock();
		expect(await view.repaint()).toContain("branch-a");
		const oldHead = Promise.withResolvers<VcsHeadState>();
		a.head.mockReturnValueOnce(oldHead.promise);
		watchers[0]!.changed();
		await view.repaint();
		const oldSignal = a.head.mock.calls[1]?.[0];
		cwd = "/repo/b";
		view.line.invalidateVcs();
		expect(watchers[0]!.stop).toHaveBeenCalledTimes(1);
		expect(view.paint()).not.toContain("branch-a");
		expect(await view.repaint()).toContain("branch-b");
		watchers[0]!.changed();
		await view.repaint();
		expect(b.head).toHaveBeenCalledTimes(1);
		cwd = "/no/repo";
		view.line.invalidateVcs();
		expect(await view.repaint()).not.toContain("branch-b");
		expect(watchers.map(w => w.root)).toEqual(["/repo/a", "/repo/b", "/no/repo"]);
		expect(oldSignal?.aborted).toBe(true);
		oldHead.resolve(refHead("obsolete-head"));
		await flushStatus();
		expect(view.paint()).not.toContain("obsolete-head");
		expect(watchers).toHaveLength(3);
		expect(watchers[1]!.stop).toHaveBeenCalledTimes(1);
		tick(5_001);
		await view.repaint();
		expect(discover.mock.calls.filter(([dir]) => dir === cwd)).toHaveLength(1);
		watchers[2]!.changed(".jj");
		await view.repaint();
		expect(discover.mock.calls.filter(([dir]) => dir === cwd)).toHaveLength(2);
	});

	it("transfers the watcher on a session focus change and stops it when no VCS segment is visible", async () => {
		const mainCwd = "/repo/main";
		const childCwd = "/repo/child";
		const main = checkout(mainCwd, "main-branch");
		const child = checkout(childCwd, "child-branch");
		const { watchers } = mockRepos(dir => (dir === mainCwd ? main.repo : child.repo));
		const view = footer(() => mainCwd);
		expect(await view.repaint()).toContain("main-branch");
		view.line.setSession(statusSession({ sessionManager: { getCwd: () => childCwd } }), "child");
		expect(await view.repaint()).toContain("child-branch");
		expect(watchers[0]!.stop).toHaveBeenCalledTimes(1);
		child.head.mockResolvedValue(refHead("child-moved"));
		watchers[1]!.changed();
		expect(await view.repaint()).toContain("child-moved");
		view.line.previewSettings({ preset: "custom", leftSegments: ["session_name"], rightSegments: [] });
		expect(await view.repaint()).not.toContain("child-moved");
		expect(watchers[1]!.stop).toHaveBeenCalledTimes(1);
	});

	it("does not publish an in-flight PR from the previous branch after HEAD changes", async () => {
		const cwd = "/repo/pr";
		const git = checkout(cwd, "old-feature");
		const { watchers } = mockRepos(() => git.repo);
		const old = Promise.withResolvers<ForgeCliResult>();
		const run = vi.spyOn(github, "run").mockReturnValueOnce(old.promise).mockResolvedValue({
			exitCode: 0,
			stdout: '{"number":7,"url":"https://example.test/pr/7"}',
			stderr: "",
		});
		const view = footer(() => cwd, undefined, true);
		const onPullRequest = vi.fn();
		view.line.onPullRequest = onPullRequest;
		await view.repaint();
		await flushStatus();
		expect(run).toHaveBeenCalledTimes(1);
		git.head.mockResolvedValue(refHead("new-feature"));
		watchers[0]!.changed();
		await view.repaint();
		await flushStatus();
		expect(view.paint()).toContain("#7");
		old.resolve({ exitCode: 0, stdout: '{"number":9,"url":"https://example.test/pr/9"}', stderr: "" });
		await flushStatus();
		expect(onPullRequest.mock.calls).toEqual([[{ number: 7, url: "https://example.test/pr/7" }]]);
		expect(view.paint()).not.toContain("#9");
	});

	it("follows consecutive atomic replacements of the actual Git HEAD file", async () => {
		await using temp = await TempDir.create("status-line-head-watch-");
		const dir = path.join(temp.path(), ".git");
		await fs.mkdir(path.join(dir, "refs", "heads"), { recursive: true });
		await fs.mkdir(path.join(dir, "objects"));
		const head = path.join(dir, "HEAD");
		await Bun.write(head, "ref: refs/heads/origin-branch\n");
		const view = footer(() => temp.path());
		const see = async (label: string) => {
			const deadline = performance.now() + 3_000;
			while (!view.paint().includes(label) && performance.now() < deadline) await Bun.sleep(20);
			expect(view.paint()).toContain(label);
		};
		try {
			await see("origin-branch");
			for (const name of ["first-switch", "second-switch"]) {
				await Bun.write(`${head}.lock`, `ref: refs/heads/${name}\n`);
				await fs.rename(`${head}.lock`, head);
				await see(name);
			}
		} finally {
			view.line.dispose();
		}
	}, 10_000);
});
