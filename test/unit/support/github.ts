import path from "node:path";
import type { GitHubSite } from "../../../src/kernel/github.ts";
import { createRun, type RunRecord } from "../../../src/kernel/store.ts";
import { record } from "./record.ts";
import { makeRepo, sh, writeFiles } from "./repo.ts";

export interface Call {
	readonly method: string;
	readonly route: string;
	readonly body?: Record<string, unknown>;
}

export type Answer = readonly [number, unknown];

/** GitHub's API answered by `answer`, and its git endpoint a local bare repository. */
export function fakeSite(bare: string, answer: (call: Call) => Answer) {
	const calls: Call[] = [];
	const site: GitHubSite = {
		api: "https://api.test",
		remote: () => `file://${bare}`,
		fetch: async (input, init) => {
			const url = new URL(String(input));
			const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
			const call = { method: init?.method ?? "GET", route: `${url.pathname}${url.search}`, body };
			calls.push(call);
			const [status, value] = answer(call);
			return new Response(value === undefined ? "" : JSON.stringify(value), { status });
		},
	};
	return { site, calls };
}

export const PR = { html_url: "https://github.com/o/r/pull/7", number: 7, draft: true };

/** Opens one draft PR, then says it exists and finds it. */
export function githubLike(): (call: Call) => Answer {
	let opened = false;
	return (call) => {
		if (call.method === "GET" && call.route === "/repos/o/r")
			return [200, { default_branch: "main" }];
		if (call.method === "POST" && call.route === "/repos/o/r/pulls") {
			if (opened) {
				return [
					422,
					{
						message: "Validation Failed",
						errors: [{ message: "A pull request already exists for o:hull/x." }],
					},
				];
			}
			opened = true;
			return [201, PR];
		}
		if (call.method === "GET" && call.route.startsWith("/repos/o/r/pulls?"))
			return [200, opened ? [PR] : []];
		return [404, { message: "Not Found" }];
	};
}

export const RUN = "20261208-101500-ab12";

/**
 * A source repo whose origin is github.com/o/r, a bare "remote" holding its main, and an ended,
 * delivered run whose `hull/<id>` is one commit on top of main.
 */
export function deliveredRun(dir: string, part: Partial<RunRecord> = {}) {
	const source = makeRepo(path.join(dir, "src"), { "a.txt": "a\n" });
	const bare = path.join(dir, "remote.git");
	sh(dir, "clone", "--quiet", "--bare", source, bare);
	sh(source, "remote", "add", "origin", "https://github.com/o/r.git");
	const base = sh(source, "rev-parse", "HEAD");
	sh(source, "checkout", "--quiet", "-b", `hull/${RUN}`);
	writeFiles(source, { "b.txt": "b\n" });
	sh(source, "add", "b.txt");
	sh(source, "commit", "--quiet", "-m", "result");
	const commit = sh(source, "rev-parse", "HEAD");
	sh(source, "checkout", "--quiet", "main");
	const home = path.join(dir, "home");
	const files = createRun(home, record({ id: RUN, repo: source }));
	files.update({
		state: "ended",
		outcome: "delivered",
		base,
		commit,
		branch: `hull/${RUN}`,
		report: { status: "done", summary: "added b", assumptions: [] },
		changed: ["b.txt"],
		...part,
	});
	return { source, bare, home, base, commit };
}
