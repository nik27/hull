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
		appendFileSync(file, '{"at":"x","step":"agent","text":"b"}\n{"at":"x","st');
		const second = readEvents(home(), record().id, first.next);
		expect(second.events.map((e) => e.text)).toEqual(["b"]);
		appendFileSync(file, 'ep":"verify","text":"c"}\nnot json\n');
		expect(readEvents(home(), record().id, second.next).events.map((e) => e.text)).toEqual(["c"]);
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
