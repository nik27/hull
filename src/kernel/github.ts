import { type Git, GitError, must, type Remote } from "./git.ts";
import { safeText } from "./text.ts";

/** Where GitHub is; tests point it at fakes. */
export interface GitHubSite {
	/** `https://api.github.com`, no trailing slash. */
	readonly api: string;
	readonly fetch: typeof fetch;
	/** The repository's URL for git, with no credentials in it. */
	remote(repo: Repo): string;
}

export const GITHUB: GitHubSite = {
	api: "https://api.github.com",
	fetch: (input, init) => fetch(input, init),
	remote: ({ owner, name }) => `https://github.com/${owner}/${name}.git`,
};

export interface Repo {
	readonly owner: string;
	readonly name: string;
}

/** What GitHub took, or why it would not. Its text is safe for a terminal. */
export class DeliveryError extends Error {
	constructor(message: string) {
		super(safeText(message).slice(0, 500));
		this.name = "DeliveryError";
	}
}

const ORIGIN_URL =
	/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com(?::22)?\/)([^/]+)\/([^/]+?)(?:\.git)?\/?$/;
const NAME = /^[A-Za-z0-9_.-]{1,100}$/;

/** A github.com repository from a remote's URL, https or SSH; anything else is `undefined`. */
export function githubRepo(url: string): Repo | undefined {
	const match = ORIGIN_URL.exec(url.trim());
	if (match === null) return undefined;
	const [, owner = "", name = ""] = match;
	const valid = (part: string) => NAME.test(part) && part !== "." && part !== "..";
	return valid(owner) && valid(name) ? { owner, name } : undefined;
}

/** `GH_TOKEN`, then `GITHUB_TOKEN`, as `gh` reads them. */
export function githubToken(env: Readonly<Record<string, string | undefined>>): string | undefined {
	for (const name of ["GH_TOKEN", "GITHUB_TOKEN"]) {
		const token = env[name]?.trim();
		if (token !== undefined && token !== "") return token;
	}
	return undefined;
}

/** A token GitHub's git endpoint takes as a password. */
export function gitRemote(site: GitHubSite, repo: Repo, token: string): Remote | undefined {
	const url = new URL(site.remote(repo));
	if (url.protocol !== "https:") return undefined;
	const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
	return { origin: url.origin, header: `Authorization: Basic ${basic}` };
}

export interface Retry {
	/** Before each try after the first. */
	readonly backoffMs: readonly number[];
	readonly sleep: (ms: number) => Promise<void>;
}

export const RETRY: Omit<Retry, "sleep"> = { backoffMs: [2_000, 8_000] };
const REQUEST_MS = 30_000;

interface Answer {
	readonly status: number;
	readonly body: unknown;
}

/** One API call; 429, 5xx and network failures are tried again. */
async function api(
	site: GitHubSite,
	token: string,
	retry: Retry,
	method: "GET" | "POST",
	route: string,
	body?: object,
): Promise<Answer> {
	for (let attempt = 0; ; attempt++) {
		let answer: Answer | undefined;
		let failure: string;
		try {
			const response = await site.fetch(`${site.api}${route}`, {
				method,
				headers: {
					accept: "application/vnd.github+json",
					authorization: `Bearer ${token}`,
					"user-agent": "hull",
					"x-github-api-version": "2022-11-28",
					...(body && { "content-type": "application/json" }),
				},
				...(body && { body: JSON.stringify(body) }),
				redirect: "error",
				signal: AbortSignal.timeout(REQUEST_MS),
			});
			const text = await response.text();
			let parsed: unknown;
			try {
				parsed = text === "" ? undefined : JSON.parse(text);
			} catch {
				parsed = undefined;
			}
			answer = { status: response.status, body: parsed };
			failure = `GitHub answered ${response.status}`;
		} catch (error) {
			failure = `GitHub could not be reached: ${(error as Error).message}`;
		}
		if (answer !== undefined && answer.status !== 429 && answer.status < 500) return answer;
		const wait = retry.backoffMs[attempt];
		if (wait === undefined) throw new DeliveryError(failure);
		await retry.sleep(wait);
	}
}

function messages(body: unknown): string {
	if (typeof body !== "object" || body === null) return "";
	const { message, errors } = body as { message?: unknown; errors?: unknown };
	const parts = typeof message === "string" ? [message] : [];
	if (Array.isArray(errors)) {
		for (const error of errors) {
			const text = (error as { message?: unknown } | null)?.message;
			if (typeof text === "string") parts.push(text);
		}
	}
	return parts.join("; ");
}

function refused(what: string, answer: Answer): DeliveryError {
	const said = messages(answer.body);
	if (answer.status === 401) return new DeliveryError(`${what}: GitHub refused the token`);
	if (answer.status === 403 || answer.status === 404) {
		return new DeliveryError(
			`${what}: GitHub answered ${answer.status}; check the token's access to the repository${said ? ` (${said})` : ""}`,
		);
	}
	return new DeliveryError(`${what}: GitHub answered ${answer.status}${said ? `: ${said}` : ""}`);
}

export async function defaultBranch(
	site: GitHubSite,
	token: string,
	retry: Retry,
	repo: Repo,
): Promise<string> {
	const answer = await api(site, token, retry, "GET", `/repos/${repo.owner}/${repo.name}`);
	const branch = (answer.body as { default_branch?: unknown } | undefined)?.default_branch;
	if (answer.status !== 200 || typeof branch !== "string") {
		throw refused(`reading ${repo.owner}/${repo.name}`, answer);
	}
	return branch;
}

/** A git call to GitHub that failed is a delivery failure, said in git's own last lines. */
async function atGitHub<T>(what: string, call: () => Promise<T>): Promise<T> {
	try {
		return await call();
	} catch (error) {
		const said =
			error instanceof GitError
				? error.result.stderr.trim().split("\n").slice(-3).join(" ")
				: (error as Error).message;
		throw new DeliveryError(`${what} failed: ${said}`);
	}
}

/** The commit a remote branch points at, or `undefined` when it has none. */
async function remoteTip(
	git: Git,
	gitDir: string,
	url: string,
	remote: Remote | undefined,
	ref: string,
): Promise<string | undefined> {
	const listed = await atGitHub("reading the remote branch", () =>
		must(git, ["ls-remote", "--end-of-options", url, ref], { gitDir, ...(remote && { remote }) }),
	);
	for (const line of listed.split("\n")) {
		const [commit, name] = line.split("\t");
		if (name === ref && commit !== undefined && commit !== "") return commit;
	}
	return undefined;
}

export interface RemoteOptions {
	readonly git: Git;
	/** The local repository that holds the commits. */
	readonly gitDir: string;
	readonly site: GitHubSite;
	readonly token: string;
	readonly repo: Repo;
	readonly retry: Retry;
}

/**
 * The remote branch a PR goes to, checked to hold `commit` already, so a push sends only the run's
 * own work. Its objects are fetched into no ref.
 */
export async function remoteBase(
	options: RemoteOptions & { readonly base?: string; readonly commit: string },
): Promise<string> {
	const { git, gitDir, site, token, repo, retry, commit } = options;
	const base = options.base ?? (await defaultBranch(site, token, retry, repo));
	const ref = `refs/heads/${base}`;
	const format = await git(["check-ref-format", ref], { gitDir });
	if (format.code !== 0) throw new DeliveryError(`not a branch name: ${base}`);
	const url = site.remote(repo);
	const remote = gitRemote(site, repo, token);
	const tip = await remoteTip(git, gitDir, url, remote, ref);
	if (tip === undefined)
		throw new DeliveryError(`${repo.owner}/${repo.name} has no branch ${base}`);
	const have = await git(["cat-file", "-e", `${tip}^{commit}`], { gitDir });
	if (have.code !== 0) {
		const fetch = [
			"fetch",
			"--quiet",
			"--no-tags",
			"--no-write-fetch-head",
			"--no-auto-maintenance",
		];
		fetch.push("--no-recurse-submodules", "--end-of-options", url, ref);
		await atGitHub("fetching the base branch", () =>
			must(git, fetch, { gitDir, fsck: "legacy", ...(remote && { remote }) }),
		);
	}
	const ancestor = await git(["merge-base", "--is-ancestor", commit, tip], { gitDir });
	if (ancestor.code === 1) {
		throw new DeliveryError(
			`the run's base ${commit.slice(0, 12)} is not on ${base} at GitHub: push it first, or name a branch that has it with --base`,
		);
	}
	if (ancestor.code !== 0) throw new GitError(["merge-base"], ancestor);
	return base;
}

/**
 * Pushes `commit` to `ref`, which the lease expects absent: a branch already there is never moved.
 * One already at `commit` counts as pushed, so pushing again is safe.
 */
export async function pushBranch(
	options: RemoteOptions & { readonly commit: string; readonly ref: string },
): Promise<void> {
	const { git, gitDir, site, token, repo, retry, commit, ref } = options;
	const url = site.remote(repo);
	const remote = gitRemote(site, repo, token);
	let said = "";
	for (let attempt = 0; ; attempt++) {
		const push = await git(
			[
				"push",
				"--porcelain",
				`--force-with-lease=${ref}:`,
				"--end-of-options",
				url,
				`${commit}:${ref}`,
			],
			{ gitDir, ...(remote && { remote }) },
		);
		if (push.code === 0) return;
		said = push.stderr.trim().split("\n").slice(-3).join(" ");
		let tip: string | undefined;
		try {
			tip = await remoteTip(git, gitDir, url, remote, ref);
		} catch {
			tip = undefined;
		}
		if (tip === commit) return;
		if (tip !== undefined) {
			throw new DeliveryError(`${ref} at GitHub points at another commit, ${tip.slice(0, 12)}`);
		}
		const wait = retry.backoffMs[attempt];
		if (wait === undefined) throw new DeliveryError(`the push failed: ${said}`);
		await retry.sleep(wait);
	}
}

export interface PullRequest {
	readonly url: string;
	readonly number: number;
	readonly draft: boolean;
}

function pullRequestOf(body: unknown): PullRequest | undefined {
	const { html_url: url, number, draft } = (body ?? {}) as Record<string, unknown>;
	if (typeof url !== "string" || !url.startsWith("https://")) return undefined;
	if (typeof number !== "number" || !Number.isSafeInteger(number)) return undefined;
	return { url, number, draft: draft === true };
}

/**
 * Opens a draft PR from `head`, or finds the one already open from it. Where GitHub refuses drafts,
 * opens it ready with `[draft]` in the title.
 */
export async function openPullRequest(
	options: Omit<RemoteOptions, "git" | "gitDir"> & {
		readonly head: string;
		readonly base: string;
		readonly title: string;
		readonly body: string;
	},
): Promise<PullRequest> {
	const { site, token, repo, retry, head, base, body } = options;
	const route = `/repos/${repo.owner}/${repo.name}/pulls`;
	let draft = true;
	let { title } = options;
	for (;;) {
		const answer = await api(site, token, retry, "POST", route, {
			title,
			head,
			base,
			body,
			draft,
			maintainer_can_modify: false,
		});
		if (answer.status === 201) {
			const opened = pullRequestOf(answer.body);
			if (opened === undefined) throw new DeliveryError("GitHub's answer named no pull request");
			return opened;
		}
		const said = messages(answer.body);
		if (answer.status === 422 && /already exists/i.test(said)) break;
		if (answer.status === 422 && draft && /draft/i.test(said)) {
			draft = false;
			title = `[draft] ${title}`;
			continue;
		}
		throw refused("opening the pull request", answer);
	}
	const query = new URLSearchParams({ head: `${repo.owner}:${head}`, state: "all", per_page: "1" });
	const found = await api(site, token, retry, "GET", `${route}?${query}`);
	const existing = Array.isArray(found.body) ? pullRequestOf(found.body[0]) : undefined;
	if (found.status !== 200 || existing === undefined) {
		throw refused("finding the open pull request", found);
	}
	return existing;
}
