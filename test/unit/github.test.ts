import path from "node:path";
import { describe, expect, it } from "vitest";
import { type Git, type GitCall, gitEnv, gitRunner } from "../../src/kernel/git.ts";
import {
	DeliveryError,
	GITHUB,
	githubRepo,
	githubToken,
	gitRemote,
	openPullRequest,
	pushBranch,
	type Retry,
	remoteBase,
} from "../../src/kernel/github.ts";
import { type Answer, type Call, fakeSite, githubLike, PR } from "./support/github.ts";
import { makeRepo, sh, tempDir, writeFiles } from "./support/repo.ts";

const dir = tempDir("hull-github-");
const TOKEN = "github_pat_11AAAA0000000000000000_notarealtoken";
const REPO = { owner: "o", name: "r" };

describe("githubRepo", () => {
	it.each([
		["https://github.com/o/r.git", REPO],
		["https://github.com/o/r", REPO],
		["git@github.com:o/r.git", REPO],
		["ssh://git@github.com/o/r.git", REPO],
		["ssh://git@github.com:22/o/r", REPO],
		["https://github.com/o/r.js.git", { owner: "o", name: "r.js" }],
	])("reads %s", (url, repo) => {
		expect(githubRepo(url)).toEqual(repo);
	});

	it.each([
		"https://gitlab.com/o/r.git",
		"https://user:pass@github.com/o/r.git",
		"http://github.com/o/r.git",
		"https://github.com/o/r/extra",
		"https://github.com/../r",
		"git@github.com:o/r.git\nx",
		"/local/path",
	])("refuses %s", (url) => {
		expect(githubRepo(url)).toBeUndefined();
	});
});

describe("tokens", () => {
	it("reads GH_TOKEN, then GITHUB_TOKEN, as gh does", () => {
		expect(githubToken({ GH_TOKEN: " a ", GITHUB_TOKEN: "b" })).toBe("a");
		expect(githubToken({ GH_TOKEN: "", GITHUB_TOKEN: "b" })).toBe("b");
		expect(githubToken({})).toBeUndefined();
	});

	it("puts the token in git's environment for github.com only, never in argv or the URL", () => {
		const remote = gitRemote(GITHUB, REPO, TOKEN);
		expect(remote?.origin).toBe("https://github.com");
		const env = gitEnv("/bin", { gitDir: "/g", ...(remote && { remote }) });
		expect(env).toMatchObject({
			GIT_ALLOW_PROTOCOL: "https",
			GIT_CONFIG_COUNT: "1",
			GIT_CONFIG_KEY_0: "http.https://github.com/.extraHeader",
		});
		const basic = Buffer.from(env.GIT_CONFIG_VALUE_0?.split(" ")[2] ?? "", "base64").toString();
		expect(basic).toBe(`x-access-token:${TOKEN}`);
		expect(GITHUB.remote(REPO)).not.toContain(TOKEN);
		expect(gitEnv("/bin", { gitDir: "/g" }).GIT_ALLOW_PROTOCOL).toBe("file");
	});

	it("refuses a header or origin that would add lines of its own", () => {
		const header = "Authorization: Basic x\nX-Other: y";
		expect(() => gitEnv("/", { gitDir: "/g", remote: { origin: "https://h", header } })).toThrow();
		const origin = "https://h/\nx";
		expect(() => gitEnv("/", { gitDir: "/g", remote: { origin, header: "A: b" } })).toThrow();
	});
});

const noWait: Retry = { backoffMs: [1, 2], sleep: async () => {} };

/** A source with main, and a bare remote holding it. */
function remoteWithMain() {
	const source = makeRepo(path.join(dir(), "src"), { "a.txt": "a\n" });
	const bare = path.join(dir(), "remote.git");
	sh(dir(), "clone", "--quiet", "--bare", source, bare);
	return { source, bare, gitDir: path.join(source, ".git"), base: sh(source, "rev-parse", "HEAD") };
}

const access = (bare: string, answer: (call: Call) => Answer = githubLike()) => {
	const fake = fakeSite(bare, answer);
	return {
		...fake,
		options: { git: gitRunner(), site: fake.site, token: TOKEN, repo: REPO, retry: noWait },
	};
};

describe("remoteBase", () => {
	it("takes the default branch, and needs the base commit on it", async () => {
		const { bare, gitDir, base } = remoteWithMain();
		const { options } = access(bare);
		await expect(remoteBase({ ...options, gitDir, commit: base })).resolves.toBe("main");
	});

	it("fetches a remote tip it lacks into no ref", async () => {
		const { source, bare, gitDir, base } = remoteWithMain();
		const other = makeRepo(path.join(dir(), "other"), { "a.txt": "a\n" });
		sh(other, "fetch", "--quiet", bare, "main");
		sh(other, "reset", "--quiet", "--hard", "FETCH_HEAD");
		writeFiles(other, { "c.txt": "c\n" });
		sh(other, "add", "c.txt");
		sh(other, "commit", "--quiet", "-m", "later");
		sh(other, "push", "--quiet", bare, "HEAD:main");
		const refs = sh(source, "for-each-ref");
		const { options } = access(bare);
		await expect(remoteBase({ ...options, gitDir, commit: base })).resolves.toBe("main");
		expect(sh(source, "for-each-ref")).toBe(refs);
	});

	it("refuses a base commit the remote branch does not hold, and a missing branch", async () => {
		const { source, bare, gitDir } = remoteWithMain();
		writeFiles(source, { "local.txt": "x\n" });
		sh(source, "add", "local.txt");
		sh(source, "commit", "--quiet", "-m", "local only");
		const commit = sh(source, "rev-parse", "HEAD");
		const { options } = access(bare);
		await expect(remoteBase({ ...options, gitDir, commit })).rejects.toThrow(/is not on main/);
		await expect(remoteBase({ ...options, gitDir, commit, base: "gone" })).rejects.toThrow(
			/has no branch gone/,
		);
		await expect(remoteBase({ ...options, gitDir, commit, base: "a..b" })).rejects.toThrow(
			/not a branch name/,
		);
	});

	it("names the token's access when GitHub hides the repository", async () => {
		const { bare, gitDir, base } = remoteWithMain();
		const { options } = access(bare, () => [404, { message: "Not Found" }]);
		await expect(remoteBase({ ...options, gitDir, commit: base })).rejects.toThrow(
			/404; check the token's access/,
		);
	});
});

describe("git calls to github.com", () => {
	it("carry the token only in the env of the calls that reach github.com", async () => {
		const tip = "a".repeat(40);
		const commit = "b".repeat(40);
		const seen: Array<{ args: readonly string[]; call: GitCall }> = [];
		const recording: Git = async (args, call) => {
			seen.push({ args, call });
			const stdout = args[0] === "ls-remote" ? `${tip}\t${args.at(-1)}\n` : "";
			// The first push "fails" so the branch is read back, as after a lost answer.
			const code =
				args[0] === "push" && seen.filter((s) => s.args[0] === "push").length === 1 ? 1 : 0;
			return { code, stdout: Buffer.from(stdout), stderr: "" };
		};
		const options = {
			git: recording,
			gitDir: "/g",
			site: GITHUB,
			token: TOKEN,
			repo: REPO,
			retry: noWait,
		};
		await remoteBase({ ...options, base: "main", commit });
		await expect(pushBranch({ ...options, commit, ref: "refs/heads/hull/x" })).rejects.toThrow(
			/another commit/,
		);
		const basic = Buffer.from(`x-access-token:${TOKEN}`).toString("base64");
		for (const { args, call } of seen) {
			const text = args.join(" ");
			expect(text).not.toContain(TOKEN);
			expect(text).not.toContain(basic);
			const network = ["ls-remote", "push", "fetch"].includes(args[0] ?? "");
			if (network) {
				expect(args).toContain("https://github.com/o/r.git");
				expect(call.remote?.origin).toBe("https://github.com");
				expect(gitEnv("/bin", call)).toMatchObject({
					GIT_ALLOW_PROTOCOL: "https",
					GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
				});
			} else {
				expect(call.remote).toBeUndefined();
			}
		}
		expect(seen.map((s) => s.args[0])).toEqual([
			"check-ref-format",
			"ls-remote",
			"cat-file",
			"merge-base",
			"push",
			"ls-remote",
		]);
	});

	it("says a git failure at GitHub as a delivery failure", async () => {
		const { gitDir, base } = remoteWithMain();
		const { options } = access(path.join(dir(), "absent.git"));
		const reading = remoteBase({ ...options, gitDir, commit: base, base: "main" });
		await expect(reading).rejects.toThrow(DeliveryError);
		await expect(reading).rejects.toThrow(/reading the remote branch failed/);
	});
});

describe("pushBranch", () => {
	it("pushes once, takes a branch already at the commit as pushed, and never moves another", async () => {
		const { source, bare, gitDir } = remoteWithMain();
		writeFiles(source, { "b.txt": "b\n" });
		sh(source, "add", "b.txt");
		sh(source, "commit", "--quiet", "-m", "result");
		const commit = sh(source, "rev-parse", "HEAD");
		const ref = "refs/heads/hull/x";
		const { options } = access(bare);
		await pushBranch({ ...options, gitDir, commit, ref });
		expect(sh(bare, "rev-parse", ref)).toBe(commit);
		await pushBranch({ ...options, gitDir, commit, ref });
		const before = sh(source, "rev-parse", "HEAD~1");
		await expect(pushBranch({ ...options, gitDir, commit: before, ref })).rejects.toThrow(
			/points at another commit/,
		);
		expect(sh(bare, "rev-parse", ref)).toBe(commit);
	});

	it("tries a failing push three times, then fails", async () => {
		const { source } = remoteWithMain();
		const slept: number[] = [];
		const { options } = access(path.join(dir(), "absent.git"));
		const retry = { backoffMs: [1, 2], sleep: async (ms: number) => void slept.push(ms) };
		const commit = sh(source, "rev-parse", "HEAD");
		await expect(
			pushBranch({
				...options,
				retry,
				gitDir: path.join(source, ".git"),
				commit,
				ref: "refs/heads/hull/x",
			}),
		).rejects.toThrow(DeliveryError);
		expect(slept).toEqual([1, 2]);
	});
});

describe("openPullRequest", () => {
	const open = (answer: (call: Call) => Answer, retry = noWait) => {
		const { site, calls } = fakeSite("/nowhere", answer);
		const options = { site, token: TOKEN, repo: REPO, retry, head: "hull/x", base: "main" };
		return { calls, opened: openPullRequest({ ...options, title: "t", body: "b" }) };
	};

	it("opens a draft, and finds it the second time", async () => {
		const answer = githubLike();
		const first = open(answer);
		expect(await first.opened).toEqual({ url: PR.html_url, number: 7, draft: true });
		expect(first.calls[0]?.body).toMatchObject({ head: "hull/x", base: "main", draft: true });
		const second = open(answer);
		expect(await second.opened).toEqual({ url: PR.html_url, number: 7, draft: true });
		expect(second.calls.map((call) => call.route)).toEqual([
			"/repos/o/r/pulls",
			"/repos/o/r/pulls?head=o%3Ahull%2Fx&state=all&per_page=1",
		]);
	});

	it("opens it ready with [draft] in the title where drafts are refused", async () => {
		const { calls, opened } = open((call) =>
			call.body?.draft === true
				? [422, { message: "Draft pull requests are not supported in this repository." }]
				: [201, { ...PR, draft: false }],
		);
		expect(await opened).toMatchObject({ draft: false });
		expect(calls[1]?.body).toMatchObject({ title: "[draft] t", draft: false });
	});

	it("tries 5xx and 429 again with backoff, then gives up", async () => {
		const slept: number[] = [];
		const retry = { backoffMs: [5, 6], sleep: async (ms: number) => void slept.push(ms) };
		const answers: Answer[] = [
			[502, undefined],
			[429, undefined],
			[201, PR],
		];
		await expect(
			open(() => answers.shift() ?? [500, undefined], retry).opened,
		).resolves.toMatchObject({ number: 7 });
		expect(slept).toEqual([5, 6]);
		await expect(open(() => [503, undefined], retry).opened).rejects.toThrow(/answered 503/);
	});

	it("says when the token is refused, and keeps GitHub's words safe for a terminal", async () => {
		await expect(open(() => [401, { message: "Bad credentials" }]).opened).rejects.toThrow(
			/refused the token/,
		);
		const hostile = open(() => [422, { message: "no\x1b[2J way" }]).opened;
		await expect(hostile).rejects.toThrow("answered 422: no way");
	});
});
