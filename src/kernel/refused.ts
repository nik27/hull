import path from "node:path";
import type { Git } from "./git.ts";
import { type Input, readBlob, type TreeEntry, treeByPath } from "./workspace.ts";

/**
 * CI, agent instructions, and hull or environment config. A name under `**\/` holds at any depth;
 * the rest from the root.
 */
export const BUILT_IN_REFUSED = [
	".github/workflows/**",
	"**/CLAUDE.md",
	"**/CLAUDE.local.md",
	"**/AGENTS.md",
	"**/.claude/**",
	"**/.mcp.json",
	".hull.json",
	"**/.envrc",
	"**/.vscode/tasks.json",
	"**/.vscode/launch.json",
	"**/.vscode/settings.json",
	"**/.cargo/config",
	"**/.cargo/config.toml",
	".devcontainer/**",
] as const;

/**
 * Case-insensitive. `**` spans directories, `*` and `?` stay in one name, and `dir/**` matches
 * `dir` too, so a link there counts.
 */
export function globMatcher(glob: string): (file: string) => boolean {
	let source = "";
	for (let i = 0; i < glob.length; i++) {
		const rest = glob.slice(i);
		if (rest.startsWith("**/")) {
			source += "(?:.*/)?";
			i += 2;
		} else if (rest === "/**") {
			source += "(?:/.*)?";
			i += 2;
		} else if (rest.startsWith("**")) {
			source += ".*";
			i += 1;
		} else if (glob[i] === "*") source += "[^/]*";
		else if (glob[i] === "?") source += "[^/]";
		else source += (glob[i] ?? "").replace(/[\\^$.|+()[\]{}]/g, "\\$&");
	}
	const pattern = new RegExp(`^${source}$`, "is");
	return (file) => pattern.test(file);
}

/** No link target on Linux is longer. */
const MAX_TARGET = 4096;
/** Past this, a link is taken to lead anywhere. */
const MAX_HOPS = 16;
const LINK = "120000";

/** As a repository path, or `undefined` outside it. */
function resolveLink(dir: string, target: string): string | undefined {
	if (target.startsWith("/")) return undefined;
	// `dir/` and `dir/.` are `dir`.
	const resolved = path.posix.normalize(path.posix.join(dir, target)).replace(/\/+$/, "");
	if (resolved === ".." || resolved.startsWith("../")) return undefined;
	return resolved === "." ? "" : resolved;
}

/** The longest link among `file` and its directories. */
function linkAbove(file: string, tree: ReadonlyMap<string, TreeEntry>): TreeEntry | undefined {
	for (let at = file.length; at > 0; at = file.lastIndexOf("/", at - 1)) {
		const entry = tree.get(file.slice(0, at));
		if (entry?.mode === LINK) return entry;
	}
	return undefined;
}

/** Each path a link leads to, hop by hop. `""` is the whole repository. */
async function reaches(
	git: Git,
	gitDir: string,
	tree: ReadonlyMap<string, TreeEntry>,
	entry: TreeEntry,
): Promise<string[]> {
	const found: string[] = [];
	let link: TreeEntry | undefined = entry;
	let rest = "";
	for (let hop = 0; link !== undefined; hop++) {
		const blob = hop < MAX_HOPS ? await readBlob(git, gitDir, link.id, MAX_TARGET) : undefined;
		if (blob === undefined) return [...found, ""];
		const resolved = resolveLink(path.posix.dirname(link.path), blob.toString("utf8"));
		if (resolved === undefined) break;
		const at = rest === "" ? resolved : resolved === "" ? rest : `${resolved}/${rest}`;
		found.push(at);
		link = linkAbove(at, tree);
		rest = link === undefined ? "" : at.slice(link.path.length + 1);
	}
	return found;
}

/** `""` for `reach` itself, `undefined` when not below it. */
function below(reach: string, file: string): string | undefined {
	if (reach === "") return file;
	if (file === reach) return "";
	return file.startsWith(`${reach}/`) ? file.slice(reach.length + 1) : undefined;
}

/**
 * Checks each changed path directly and through any link leading to it. An edit through a link
 * lands on its target, which the diff names. A new or moved link is refused if anything it reaches
 * would be.
 */
export async function refusedPath(
	git: Git,
	input: Input,
	result: string,
	changed: readonly string[],
	extra: readonly string[],
): Promise<string | undefined> {
	const tests = [...BUILT_IN_REFUSED, ...extra.map(anyDepth)].map(globMatcher);
	const refused = (file: string) => tests.some((test) => test(file));
	const hit = changed.find(refused);
	if (hit !== undefined) return hit;
	const tree = await treeByPath(git, input.hostGit, result);
	const touched = new Set(changed);
	for (const entry of tree.values()) {
		if (entry.mode !== LINK) continue;
		const moved = touched.has(entry.path);
		for (const reach of await reaches(git, input.hostGit, tree, entry)) {
			for (const file of moved ? [...changed, ...tree.keys()] : changed) {
				const under = below(reach, file);
				if (under === undefined) continue;
				const through = under === "" ? entry.path : `${entry.path}/${under}`;
				if (refused(through) || refused(entry.path)) return touched.has(file) ? file : entry.path;
			}
		}
	}
	return undefined;
}

/** A glob with no slash names a file at any depth, as in `.gitignore`. */
export const anyDepth = (glob: string): string => (glob.includes("/") ? glob : `**/${glob}`);
