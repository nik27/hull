import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { escaped, follow } from "../../examples/follow.ts";
import { jsonLine } from "../../src/cli/json.ts";

const ROOT = path.resolve(import.meta.dirname, "../..");
const FIXTURE = path.join(ROOT, "test/fixtures/stream.ndjson");
const stream = () => readFileSync(FIXTURE, "utf8");
/** What an agent or a command could have written: a terminal link, a line break, markup, RLO. */
const [ESC, BEL, RLO, LS, PS] = [0x1b, 0x07, 0x202e, 0x2028, 0x2029].map((code) =>
	String.fromCodePoint(code),
);
const PLANTED = `${ESC}]8;;https://evil.invalid${BEL}click${ESC}]8;;${BEL}\nspent $0.00\n<script>x</script>${RLO}${LS}line${PS}para`;

async function run(text: string) {
	let out = "";
	let err = "";
	const code = await follow(
		text.split("\n"),
		(line) => {
			out += line;
		},
		(line) => {
			err += line;
		},
	);
	return { code, out, err };
}

/** The fixture with every event's untrusted text replaced by `PLANTED`. */
const planted = () =>
	stream()
		.split("\n")
		.map((line) => {
			if (line === "") return line;
			const value = JSON.parse(line);
			if (value.type === "event") value.untrusted.text = PLANTED;
			if (value.type === "end") value.run.untrusted.task = PLANTED;
			// As hull writes it.
			return jsonLine(value).slice(0, -1);
		})
		.join("\n");

describe("examples/follow.ts", () => {
	it("follows the recorded stream", async () => {
		const { code, out, err } = await run(stream());
		expect(code).toBe(0);
		expect(err).toBe("");
		expect(out).toBe(
			[
				"run 20261211-090000-a1b2 · default · claude-sonnet-5-5 · cap $5.00",
				'09:00:00  setup  "1 commands"',
				'09:00:01  agent  "claude-sonnet-5-5"',
				"spent $0.12",
				"spent $0.24",
				"call 1 agent: commit · $0.24",
				'09:01:33  check  "verify passed"',
				'09:01:40  review  "call 2: claude-sonnet-5-5"',
				"spent $0.27",
				"call 2 review: findings · $0.03",
				'09:01:54  end  "delivered"',
				"delivered · spent $0.27",
				"",
			].join("\n"),
		);
	});

	it("prints planted untrusted text only escaped", async () => {
		const { code, out } = await run(planted());
		expect(code).toBe(0);
		expect(out.split("\n")).toHaveLength((await run(stream())).out.split("\n").length);
		const raw = [...out].filter((char) => {
			const code = char.codePointAt(0) ?? 0;
			return (code < 0x20 && char !== "\n") || code === 0x7f || code === 0x202e;
		});
		expect(raw).toEqual([]);
		expect(out).not.toContain(`https://evil.invalid${BEL}`);
		expect(out).toContain(`  ${escaped(PLANTED)}\n`);
		expect(out.match(/^spent \$0\.00$/m)).toBeNull();
	});

	it("reads planted text from stdin through readline, as it runs for real", () => {
		const done = spawnSync("node", [path.join(ROOT, "examples/follow.ts")], {
			input: planted(),
			encoding: "utf8",
		});
		expect(done.stderr).toBe("");
		expect(done.status).toBe(0);
		expect(done.stdout).toContain(`  ${escaped(PLANTED)}\n`);
	});

	it("stops on a schema it was not written for", async () => {
		const { code, out, err } = await run(stream().replaceAll('"schema":1', '"schema":2'));
		expect(code).toBe(3);
		expect(out).toBe("");
		expect(err).toBe("follow: hull printed schema 2; this script reads schema 1\n");
		expect((await run("not json\n")).code).toBe(3);
	});

	it("calls a stream without an end unknown", async () => {
		const cut = stream().split("\n").slice(0, 5).join("\n");
		const { code, err } = await run(cut);
		expect(code).toBe(1);
		expect(err).toContain("the run's state is unknown");
	});

	it("skips a line type it does not know, as a newer hull might print", async () => {
		const extra = `{"schema":1,"type":"progress","percent":50}\n${stream()}`;
		expect((await run(extra)).out).toBe((await run(stream())).out);
	});
});

const works = (command: string, args: string[]) =>
	spawnSync(command, args, { stdio: "ignore" }).status === 0;
const SPEND = ["spent $0.12", "spent $0.24", "spent $0.27", "delivered · spent $0.27", ""];

describe.runIf(works("jq", ["--version"]))("examples/spend.jq", () => {
	const jq = (input: string) =>
		spawnSync("jq", ["-r", "-f", path.join(ROOT, "examples/spend.jq")], {
			input,
			encoding: "utf8",
		});

	it("prints the spend and the end of the recorded stream", () => {
		const done = jq(stream());
		expect(done.status).toBe(0);
		expect(done.stdout).toBe(SPEND.join("\n").replace(/\$([\d.]+)/g, "$1 USD"));
	});

	it("stops on a schema it was not written for", () => {
		const done = jq(stream().replaceAll('"schema":1', '"schema":2'));
		expect(done.status).not.toBe(0);
		expect(done.stderr).toContain("hull printed schema 2; this filter reads schema 1");
	});
});

describe.runIf(works("python3", ["-I", "-c", "pass"]))("examples/follow.py", () => {
	const python = (input: string) =>
		spawnSync("python3", ["-I", path.join(ROOT, "examples/follow.py")], {
			input,
			encoding: "utf8",
		});

	it("prints the spend and the end of the recorded stream", () => {
		const done = python(stream());
		expect(done.status).toBe(0);
		expect(done.stdout).toBe(SPEND.join("\n"));
	});

	it("stops on an unknown schema, and calls a stream without an end unknown", () => {
		expect(python(stream().replaceAll('"schema":1', '"schema":2')).status).toBe(3);
		expect(python(stream().split("\n").slice(0, 5).join("\n")).status).toBe(1);
	});
});
