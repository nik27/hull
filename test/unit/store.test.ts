import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ownerIsDead, startOf } from "../../src/kernel/docker/owner.ts";
import { RUN_ID } from "../../src/kernel/docker/spec.ts";
import { secretMatcher } from "../../src/kernel/leak.ts";
import {
	type CallRecord,
	createRun,
	EVENTS_FILE,
	hullHome,
	isRunId,
	listRuns,
	newRunId,
	RUN_FILE,
	type RunRecord,
	readEvents,
	readRecord,
	runsDir,
	SCRATCH_DIR,
	scanRuns,
	settled,
	sweepScratch,
} from "../../src/kernel/store.ts";
import { record } from "./support/record.ts";
import { tempDir } from "./support/repo.ts";

const home = tempDir("hull-store-");

describe("ids and home", () => {
	it("makes a sortable id that is a run id and a branch name", () => {
		const id = newRunId(new Date("2026-12-08T09:05:03.250Z"), new Uint8Array([0xab, 0x01]));
		expect(id).toBe("20261208-090503-ab01");
		expect(RUN_ID.test(id)).toBe(true);
		expect(isRunId(newRunId())).toBe(true);
	});

	it("reads only ids of its own shape", () => {
		for (const bad of ["../x", "20261208-090503-ab01/..", "x", "20261208-090503-AB01"]) {
			expect(isRunId(bad)).toBe(false);
			expect(readRecord(home(), bad)).toBeUndefined();
		}
	});

	it("lives in ~/.hull unless HULL_HOME says otherwise", () => {
		expect(hullHome({})).toBe(path.join(homedir(), ".hull"));
		expect(hullHome({ HULL_HOME: "" })).toBe(path.join(homedir(), ".hull"));
		expect(hullHome({ HULL_HOME: "/x/y/" })).toBe("/x/y");
	});
});

describe("createRun", () => {
	it("writes the record whole on every change and appends events", () => {
		const files = createRun(home(), record());
		files.update({ spent: 1500 });
		files.event("setup", "2 commands", new Date("2026-12-08T10:16:00Z"));
		expect(readRecord(home(), record().id)).toMatchObject({ spent: 1500, task: "add a test" });
		expect(readdirSync(files.dir).sort()).toEqual([EVENTS_FILE, "run.json"]);
		expect(readEvents(home(), record().id).events).toEqual([
			{ at: "2026-12-08T10:16:00.000Z", step: "setup", text: "2 commands" },
		]);
	});

	it("redacts the secret from every string it writes, and says so", () => {
		const token = "sk-ant-oat01-abcdefghijklmnopqrstuvwxyz";
		const b64 = Buffer.from(`x${token}`).toString("base64");
		const files = createRun(home(), record(), secretMatcher(token));
		expect(files.leaked()).toBe(false);
		files.update({ spent: 0 });
		expect(files.leaked()).toBe(false);
		files.update({
			detail: `said ${token}`,
			report: { status: "done", summary: `encoded ${b64}`, assumptions: [token] },
		});
		files.event(`step ${token}`, `the env: CLAUDE_CODE_OAUTH_TOKEN=${token}`);
		expect(files.leaked()).toBe(true);
		const written = readdirSync(files.dir)
			.map((name) => readFileSync(path.join(files.dir, name), "utf8"))
			.join("\n");
		expect(written).not.toContain(token);
		expect(written).not.toContain(Buffer.from(token).toString("base64").slice(4, -4));
		expect(files.record().detail).toBe("said [redacted]");
		expect(files.clean({ a: [token] })).toEqual({ a: ["[redacted]"] });
	});

	it("refuses a run that is already there", () => {
		createRun(home(), record());
		expect(() => createRun(home(), record())).toThrow(/EEXIST/);
	});
});

describe("readEvents", () => {
	it("reads from an offset and leaves a cut last line for later", () => {
		const files = createRun(home(), record());
		files.event("input", "a");
		const first = readEvents(home(), record().id);
		expect(first.events.map((e) => e.text)).toEqual(["a"]);
		const file = path.join(files.dir, EVENTS_FILE);
		appendFileSync(
			file,
			'{"at":"2026-12-08T10:00:00Z","step":"agent","text":"b"}\n{"at":"2026-12-08T10:00:01Z","st',
		);
		const second = readEvents(home(), record().id, first.next);
		expect(second.events.map((e) => e.text)).toEqual(["b"]);
		appendFileSync(file, 'ep":"verify","text":"c"}\nnot json\n');
		expect(readEvents(home(), record().id, second.next).events.map((e) => e.text)).toEqual(["c"]);
	});

	it("drops an event whose time does not parse, or whose call is not a number", () => {
		const files = createRun(home(), record());
		const file = path.join(files.dir, EVENTS_FILE);
		appendFileSync(
			file,
			[
				'{"at":"soon","step":"agent","text":"a"}',
				'{"at":"2026-12-08T10:00:00Z","step":"agent","text":"b","call":"1"}',
				'{"at":"2026-12-08T10:00:01Z","step":"agent","text":"c","call":1}',
				"",
			].join("\n"),
		);
		expect(readEvents(home(), record().id).events.map((e) => e.text)).toEqual(["c"]);
	});
});

describe("listRuns", () => {
	it("lists readable runs newest first and skips anything else", () => {
		createRun(home(), record({ id: "20261208-101500-ab12" }));
		createRun(home(), record({ id: "20261209-080000-0000" }));
		createRun(home(), record({ id: "20261201-235959-ffff" }));
		mkdirSync(path.join(runsDir(home()), "20261210-000000-0000"));
		writeFileSync(path.join(runsDir(home()), "20261210-000000-0000", "run.json"), "{");
		mkdirSync(path.join(runsDir(home()), "notes"));
		expect(listRuns(home()).map((r) => r.id)).toEqual([
			"20261209-080000-0000",
			"20261208-101500-ab12",
			"20261201-235959-ffff",
		]);
	});

	it("skips a record with a field missing or of the wrong type", () => {
		const files = createRun(home(), record());
		const { task: _, ...noTask } = record();
		for (const bad of [noTask, { ...record(), spent: "0" }, { ...record(), capUsd: null }]) {
			writeFileSync(path.join(files.dir, "run.json"), JSON.stringify(bad));
			expect(listRuns(home())).toEqual([]);
		}
	});

	it("is empty with no store", () => {
		expect(listRuns(path.join(home(), "none"))).toEqual([]);
		expect(scanRuns(path.join(home(), "none"))).toEqual({ records: [], unreadable: 0 });
	});
});

describe("scanRuns", () => {
	const call: CallRecord = {
		n: 1,
		kind: "agent",
		attempt: 1,
		model: "claude-sonnet-5-5",
		startedAt: "2026-12-08T10:15:01.000Z",
		endedAt: "2026-12-08T10:16:01.000Z",
		spent: 1,
		tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
		infraRetries: 0,
		ended: "commit",
	};
	const { tokens: _, ...noTokens } = call;

	it("reads a full record and a 0.3 one", () => {
		createRun(home(), record({ id: "20261208-101500-0001" }));
		createRun(
			home(),
			record({
				id: "20261208-101500-0002",
				state: "ended",
				outcome: "needs_you",
				reason: "review_blocking",
				endedAt: "2026-12-08T10:20:00.000Z",
				tokens: call.tokens,
				calls: [call],
				report: { status: "done", summary: "s", assumptions: ["a"] },
				changed: ["a.ts"],
				failed: {
					step: "verify",
					command: "c",
					code: 1,
					timedOut: false,
					stdoutTail: "",
					stderrTail: "",
				},
				review: { commit: "abc", findings: [{ severity: "blocking", title: "t", detail: "d" }] },
				delivery: { to: "github", at: "2026-12-08T10:21:00.000Z", url: "u", draft: true },
			}),
		);
		expect(scanRuns(home()).records.map((r) => r.id)).toEqual([
			"20261208-101500-0002",
			"20261208-101500-0001",
		]);
		expect(scanRuns(home()).unreadable).toBe(0);
	});

	it.each<[string, Record<string, unknown>]>([
		["a call without tokens", { calls: [noTokens] }],
		["a call with an unparsable date", { calls: [{ ...call, endedAt: "soon" }] }],
		["calls that are not a list", { calls: {} }],
		["tokens missing a count", { tokens: { input: 1 } }],
		["an unknown outcome", { outcome: "won" }],
		["an unparsable start", { startedAt: "today" }],
		["a report without assumptions", { report: { status: "done", summary: "" } }],
		["a finding without a title", { review: { commit: "c", findings: [{ severity: "x" }] } }],
		["a delivery without a time", { delivery: { to: "github" } }],
		["changed paths that are not text", { changed: [1] }],
		["a failed command without a code", { failed: { step: "setup", command: "c" } }],
	])("counts a record with %s as unreadable", (_name, bad) => {
		const files = createRun(home(), record());
		createRun(home(), record({ id: "20261208-101500-0001" }));
		writeFileSync(path.join(files.dir, RUN_FILE), JSON.stringify({ ...record(), ...bad }));
		expect(readRecord(home(), record().id)).toBeUndefined();
		const scan = scanRuns(home());
		expect(scan.records.map((r) => r.id)).toEqual(["20261208-101500-0001"]);
		expect(scan.unreadable).toBe(1);
	});

	it("counts a run directory without a record, and an unparsable one", () => {
		mkdirSync(path.join(runsDir(home()), "20261210-000000-0000"), { recursive: true });
		mkdirSync(path.join(runsDir(home()), "20261210-000000-0001"));
		writeFileSync(path.join(runsDir(home()), "20261210-000000-0001", RUN_FILE), "{");
		mkdirSync(path.join(runsDir(home()), "notes"));
		expect(scanRuns(home())).toEqual({ records: [], unreadable: 2 });
	});
});

describe("settled", () => {
	it("keeps a running run whose process is still the one that started it", () => {
		expect(settled(record(), () => "abc")).toEqual(record());
	});

	it("fails a running run whose process is gone, or whose pid another process now has", () => {
		const failed = { state: "ended", outcome: "failed", reason: "owner_gone" };
		expect(settled(record(), () => undefined)).toMatchObject(failed);
		expect(settled(record(), () => "def")).toMatchObject(failed);
		expect(settled(record({ owner: "garbled" }), () => "abc")).toMatchObject(failed);
	});

	it("leaves an ended run as it is", () => {
		const ended = record({ state: "ended", outcome: "delivered" });
		expect(settled(ended, () => undefined)).toEqual(ended);
	});
});

describe("sweepScratch", () => {
	/** A run of `owner` with a scratch directory holding a file. */
	const plant = (id: string, owner: string, part: Partial<RunRecord> = {}) => {
		const files = createRun(home(), record({ id, owner, ...part }));
		files.event("setup", "1 commands");
		mkdirSync(path.join(files.dir, SCRATCH_DIR, "run", "work"), { recursive: true });
		writeFileSync(path.join(files.dir, SCRATCH_DIR, "run", "work", "token"), "secret");
		return files.dir;
	};
	const scratchOf = (dir: string) => existsSync(path.join(dir, SCRATCH_DIR));

	it("removes only the scratch of runs whose owner is known dead", () => {
		const dead = plant("20261208-101500-aa01", "8.aaa");
		const ended = plant("20261208-101500-aa02", "9.aaa", { state: "ended", outcome: "failed" });
		const live = plant("20261208-101500-aa03", "7.aaa");
		const isDead = (owner: string) => owner !== "7.aaa";
		expect(sweepScratch(home(), isDead).sort()).toEqual([
			"20261208-101500-aa01",
			"20261208-101500-aa02",
		]);
		expect(scratchOf(dead)).toBe(false);
		expect(scratchOf(ended)).toBe(false);
		expect(scratchOf(live)).toBe(true);
		expect(readRecord(home(), "20261208-101500-aa01")).toMatchObject({ owner: "8.aaa" });
		expect(readFileSync(path.join(dead, EVENTS_FILE), "utf8")).toContain("1 commands");
	});

	it("removes a dead owner's scratch even when the rest of its record is unreadable", () => {
		const dir = plant("20261208-101500-cc01", "8.aaa");
		const bad = { ...record({ id: "20261208-101500-cc01", owner: "8.aaa" }), calls: [{ n: 1 }] };
		writeFileSync(path.join(dir, RUN_FILE), JSON.stringify(bad));
		expect(readRecord(home(), "20261208-101500-cc01")).toBeUndefined();
		expect(sweepScratch(home(), () => true)).toEqual(["20261208-101500-cc01"]);
		expect(scratchOf(dir)).toBe(false);
	});

	it("keeps the scratch when ps fails on a live process", () => {
		const dir = plant("20261208-101500-bb01", `${process.pid}.000000000000`);
		const psFails = (pid: number) =>
			startOf(pid, () => {
				throw new Error("ps failed");
			});
		expect(sweepScratch(home(), (owner) => ownerIsDead(owner, psFails))).toEqual([]);
		expect(scratchOf(dir)).toBe(true);
	});

	it("keeps an unreadable record's scratch, and passes over a store with nothing to sweep", () => {
		const dir = plant("20261208-101500-cc01", "8.aaa");
		writeFileSync(path.join(dir, RUN_FILE), "{");
		expect(sweepScratch(home(), () => true)).toEqual([]);
		expect(scratchOf(dir)).toBe(true);
		expect(sweepScratch(path.join(home(), "none"), () => true)).toEqual([]);
	});
});
