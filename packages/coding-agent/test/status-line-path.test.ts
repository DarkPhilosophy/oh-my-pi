import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import type { StatusLineSegmentOptions } from "@oh-my-pi/pi-coding-agent/modes/view-model/status-line/types";
import type { StatusFacts } from "@oh-my-pi/pi-coding-agent/ui/status/facts";
import { effectiveStatusSettings, segmentView } from "@oh-my-pi/pi-coding-agent/ui/status/segments";
import { getWindowsShortPath } from "@oh-my-pi/pi-natives/path";
import { getProjectDir, pathIsWithin, TempDir, withProjectDir } from "@oh-my-pi/pi-utils";
import { statusFacts, statusText } from "./helpers/session-status-line";

function render(patch: Partial<StatusFacts>, options: StatusLineSegmentOptions["path"] = { maxLength: 120 }) {
	const facts = statusFacts(patch);
	const settings = effectiveStatusSettings({
		preset: "custom",
		leftSegments: ["path"],
		rightSegments: [],
		segmentOptions: { path: options },
	});
	const view = segmentView("path", facts, settings);
	return {
		text: statusText(settings, facts),
		native: view?.spans.map(span => span.t).join(""),
		icon: view?.icon,
		link: view?.look.pieces.find(piece => "href" in piece && piece.href),
	};
}

const worktree = { projectName: "my-project", worktreeName: "feature-redesign" };
const git = (branch: string | null) => ({ branch, status: null, pr: null });

describe("reactive status path", () => {
	it("keeps nested scratch paths relative, switching back to the regular path and icon when stripping is off", () => {
		const tail = path.join("ephemeral-project", "sub", "deep");
		const cwd = path.join(os.tmpdir(), tail);
		const stripped = render({ cwd });
		expect(stripped.icon).toBe("scratch-folder");
		expect(stripped.native?.toLowerCase()).toBe(tail.toLowerCase());
		expect(stripped.text.toLowerCase()).not.toContain(os.tmpdir().toLowerCase());
		const explicit = render({ cwd }, { stripWorkPrefix: false, abbreviate: false, maxLength: 120 });
		expect(explicit.icon).toBe("folder");
		expect(explicit.native).toBe(cwd);
	});

	it("preserves the nested repo suffix when the parent label reaches its configured limit", () => {
		const cwd = path.join(os.tmpdir(), "long-parent-project");
		const host = { cwd, activeRepoRoot: "workspace" };
		const full = render(host);
		expect(full.native).toContain("long-parent-project ↳ workspace");
		const compact = render(host, { maxLength: 4 });
		expect(compact.native).toBe("…ect ↳ workspace");
		expect(compact.text).toContain("…ect ↳ workspace");
	});

	it("omits only a worktree name that already appears as the branch", () => {
		const cwd = path.join(os.tmpdir(), "checkout");
		const shown = render({ cwd, worktree, git: git(worktree.worktreeName) });
		expect(shown.icon).toBe("worktree");
		expect(shown.native).toBe("my-project");
		expect(shown.link).toMatchObject({ href: pathToFileURL(cwd).href });
		for (const branch of ["alternate", null]) {
			const named = render({ cwd, worktree, git: git(branch) });
			expect(named.native).toBe("my-project/feature-redesign");
			expect(named.text).toContain("my-project/feature-redesign");
		}
		const compact = render({ cwd, worktree, git: git(null) }, { maxLength: 10 });
		expect(compact.text).toContain("…-redesign");
		const raw = render(
			{ cwd, worktree, git: git(worktree.worktreeName) },
			{ stripWorkPrefix: false, maxLength: 120 },
		);
		expect(raw.icon).toBe("folder");
		expect(raw.native).toBe(cwd);
	});

	it("uses each projected home when switching sessions", () => {
		const build = (home: string, project: string) => render({ home, cwd: path.join(home, "Projects", project) });
		const root = path.parse(os.homedir()).root;
		const first = build(path.join(root, "synthetic-home-1"), "first-project");
		const second = build(path.join(root, "synthetic-home-2"), "second-project");
		expect(first.icon).toBe("folder");
		expect(first.native).toBe("first-project");
		expect(second.native).toBe("second-project");
	});

	it("classifies a symlink by its target and refreshes the alias after changing cwd", async () => {
		await using temp = await TempDir.create("@status-path-alias-");
		const first = temp.join("repo", "nested");
		const second = temp.join("another");
		const alias = temp.join("workspace-link");
		await fs.mkdir(first, { recursive: true });
		await fs.mkdir(second);
		const symlinkKind = process.platform === "win32" ? "junction" : "dir";
		await fs.symlink(first, alias, symlinkKind);
		const host = { cwd: alias, activeRepoRoot: "workspace" };
		const before = render(host);
		expect(before.icon).toBe("scratch-folder");
		expect(before.native?.toLowerCase()).toContain(`${path.join("repo", "nested")} ↳ workspace`.toLowerCase());
		expect(before.native).not.toContain("workspace-link");
		expect(before.link).toMatchObject({ href: pathToFileURL(alias).href });
		render({ cwd: first });
		await fs.unlink(alias);
		await fs.symlink(second, alias, symlinkKind);
		expect(render(host).native?.toLowerCase()).toContain("another ↳ workspace");
		// With stripping off, the displayed directory keeps the spelling the session used.
		expect(render(host, { stripWorkPrefix: false, maxLength: 120 }).native).toBe(`${alias} ↳ workspace`);
	});

	it.skipIf(pathIsWithin(os.tmpdir(), process.cwd()))(
		"strips a symlink-equivalent Projects root outside scratch",
		async () => {
			await using temp = await TempDir.create(path.join(process.cwd(), ".status-home-"));
			const cwd = temp.join("Projects", "release", "nested");
			await fs.mkdir(cwd, { recursive: true });
			const alias = temp.join("home-link");
			await fs.symlink(temp.path(), alias, process.platform === "win32" ? "junction" : "dir");
			const scoped = path.join(alias, "Projects", "release", "nested");
			const shown = render({ cwd: scoped, home: temp.path() });
			expect(shown.icon).toBe("folder");
			expect(shown.native?.toLowerCase()).toBe(path.join("release", "nested").toLowerCase());
		},
	);

	it.skipIf(process.platform !== "win32")(
		"uses the session's long launch path and honors 8.3 abbreviation separately",
		() => {
			const home = os.homedir();
			const short = getWindowsShortPath(home);
			if (!short || short.toLowerCase() === home.toLowerCase()) return;
			withProjectDir(short, () => {
				const launch = render(
					{ cwd: getProjectDir(), home },
					{ stripWorkPrefix: false, abbreviate: false, maxLength: 150 },
				);
				expect(launch.native?.toLowerCase()).toBe(home.toLowerCase());
				const abbreviated = render(
					{ cwd: short, home },
					{ stripWorkPrefix: false, abbreviate: true, maxLength: 150 },
				);
				expect(abbreviated.native).toBe("~");
				const raw = render({ cwd: short, home }, { stripWorkPrefix: false, abbreviate: false, maxLength: 150 });
				expect(raw.native?.toLowerCase()).toBe(short.toLowerCase());
			});
		},
	);
});
