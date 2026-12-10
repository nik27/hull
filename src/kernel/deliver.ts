import { resultBranch } from "./branch.ts";
import { RUN_ID } from "./docker/spec.ts";
import type { Git } from "./git.ts";
import {
	DeliveryError,
	type GitHubSite,
	githubRepo,
	openPullRequest,
	pushBranch,
	type Repo,
	type Retry,
	remoteBase,
} from "./github.ts";
import { type SecretMatcher, secretMatcher } from "./leak.ts";
import type { Delivery } from "./pipeline.ts";
import { type PullRequestDelivery, type RunRecord, readRecord, updateEnded } from "./store.ts";
import { safeText } from "./text.ts";
import { sourceGitDir } from "./workspace.ts";

/** Nothing was tried, and nothing is recorded. */
export class NotDeliverable extends Error {
	constructor(message: string) {
		super(message);
		this.name = "NotDeliverable";
	}
}

export interface GitHubAccess {
	readonly git: Git;
	readonly site: GitHubSite;
	readonly token: string;
	readonly retry: Retry;
}

/** The github.com repository the source's `origin` names. */
export async function originRepo(git: Git, gitDir: string): Promise<Repo> {
	const found = await git(["config", "--get", "remote.origin.url"], { gitDir });
	const url = found.stdout.toString("utf8").trim();
	const repo = found.code === 0 ? githubRepo(url) : undefined;
	if (repo === undefined) {
		throw new NotDeliverable(
			found.code === 0
				? `origin is not a github.com repository: ${safeText(url).slice(0, 200)}`
				: "the repository has no origin remote",
		);
	}
	return repo;
}

/**
 * Before a run with a PR delivery: the remote and base branch it will go to, with the run's base
 * commit already on that branch. Throws before anything is spent.
 */
export async function checkDelivery(
	access: GitHubAccess,
	source: { readonly repo: string; readonly ref: string; readonly base?: string },
): Promise<{ readonly repo: Repo; readonly base: string }> {
	const gitDir = sourceGitDir(source.repo);
	const repo = await originRepo(access.git, gitDir);
	const resolve = [
		"rev-parse",
		"--verify",
		"--quiet",
		"--end-of-options",
		`${source.ref}^{commit}`,
	];
	const resolved = await access.git(resolve, { gitDir });
	if (resolved.code !== 0) throw new NotDeliverable(`no commit ${safeText(source.ref)}`);
	const commit = resolved.stdout.toString("utf8").trim();
	const base = await remoteBase({
		...access,
		gitDir,
		repo,
		commit,
		...(source.base !== undefined && { base: source.base }),
	});
	return { repo, base };
}

export interface DeliverOptions extends GitHubAccess {
	readonly home: string;
	readonly id: string;
	readonly delivery: Delivery;
	/** The remote branch the PR goes to; the last delivery's, else the repository's default. */
	readonly base?: string;
	/** Scanned for besides the GitHub token: a subscription token, when there is one. */
	readonly secrets?: readonly SecretMatcher[];
	readonly now?: () => Date;
}

/**
 * Pushes an ended, delivered run's commit to `hull/<id>` at GitHub and opens a draft PR, or finds
 * the one it opened before. A failure is recorded on the run, which stays delivered.
 */
export async function deliverRun(options: DeliverOptions): Promise<RunRecord> {
	const { git, home, id, delivery } = options;
	const record = readRecord(home, id);
	if (record === undefined) throw new NotDeliverable(`no run ${safeText(id)}`);
	const { commit, branch } = record;
	if (
		record.state !== "ended" ||
		record.outcome !== "delivered" ||
		commit === undefined ||
		branch === undefined
	) {
		const ended = [record.outcome ?? record.state, record.reason].filter(Boolean).join(": ");
		throw new NotDeliverable(`run ${id} is ${ended}; only a delivered run is delivered`);
	}
	if (delivery.pullRequest === undefined) {
		throw new NotDeliverable(`delivery ${delivery.name} opens no pull request`);
	}
	if (!RUN_ID.test(record.id)) throw new NotDeliverable("not a run id");
	const ref = resultBranch(record.id);
	if (branch !== ref.replace(/^refs\/heads\//, "")) throw new NotDeliverable("not hull's branch");
	const gitDir = sourceGitDir(record.repo);
	const local = await git(["rev-parse", "--verify", "--quiet", ref], { gitDir });
	if (local.code !== 0 || local.stdout.toString("utf8").trim() !== commit) {
		throw new NotDeliverable(
			`${branch} no longer points at the run's commit ${commit.slice(0, 12)}`,
		);
	}

	const matchers = [secretMatcher(options.token), ...(options.secrets ?? [])];
	const base = options.base ?? record.delivery?.base;
	const at = (options.now ?? (() => new Date()))().toISOString();
	let delivered: PullRequestDelivery;
	try {
		const text = delivery.pullRequest(record);
		if (matchers.some((matcher) => matcher.inText(`${text.title}\n${text.body}`))) {
			throw new DeliveryError("the pull request's text holds a token; nothing was pushed");
		}
		const repo = await originRepo(git, gitDir);
		const access = { ...options, gitDir, repo };
		const to = await remoteBase({
			...access,
			commit: record.base ?? commit,
			...(base && { base }),
		});
		await pushBranch({ ...access, commit, ref });
		const opened = await openPullRequest({ ...access, head: branch, base: to, ...text });
		delivered = { to: delivery.name, at, base: to, ...opened };
	} catch (error) {
		if (error instanceof NotDeliverable) throw error;
		let message = error instanceof Error ? error.message : String(error);
		for (const matcher of matchers) message = matcher.redact(message);
		// A PR opened before stays recorded; the error is this attempt's.
		const { url, number, draft } = record.delivery ?? {};
		const earlier = { ...(url !== undefined && { url }), ...(number !== undefined && { number }) };
		delivered = {
			to: delivery.name,
			at,
			...(base !== undefined && { base }),
			...earlier,
			...(draft !== undefined && { draft }),
			error: safeText(message).slice(0, 500),
		};
	}
	return updateEnded(home, id, { delivery: delivered });
}
