import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { TempDir } from "@oh-my-pi/pi-utils";
import { $ } from "bun";

describe("git show byte stream", () => {
	const repo = TempDir.createSync("@omp-git-show-stream-");
	const content = Buffer.from(`${Array.from({ length: 2_000 }, (_, index) => `line ${index} 🚀`).join("\n")}\n`);
	let tree: string;

	beforeAll(async () => {
		await $`git init -q -b main --template=`.cwd(repo.path()).quiet();
		await Bun.write(repo.join("large.txt"), content);
		await $`git add -- large.txt`.cwd(repo.path()).quiet();
		tree = (await $`git write-tree`.cwd(repo.path()).quiet().text()).trim();
	});
	afterAll(() => repo.remove());

	test.each([
		[undefined, content, false],
		[128, content.subarray(0, 128), true],
	])("returns the blob bounded by %p and reports truncation", async (limit, data, truncated) => {
		const result = await vcs.requireGit(repo.path()).showBlob(`${tree}:large.txt`, limit);
		expect(result.data).toEqual(data);
		expect(result.truncated).toBe(truncated);
	});
});
