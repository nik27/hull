import {
	appendFileSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RUN_ID } from "../../src/kernel/docker/spec.ts";
import {
	createRun,
	EVENTS_FILE,
	hullHome,
	isRunId,
	listRuns,
	newRunId,
	readEvents,
	readRecord,
	runsDir,
	settled,
} from "../../src/kernel/store.ts";
import { record } from "./support/record.ts";

let home: string;
beforeEach(() => {
	home = mkdtempSync(path.join(tmpdir(), "hull-store-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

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
			expect(readRecord(home, bad)).toBeUndefined();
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
		const files = createRun(home, record());
		files.update({ spent: 1500 });
		files.event("setup", "2 commands", new Date("2026-12-08T10:16:00Z"));
		expect(readRecord(home, record().id)).toMatchObject({ spent: 1500, task: "add a test" });
		expect(readdirSync(files.dir).sort()).toEqual([EVENTS_FILE, "run.json"]);
		expect(readEvents(home, record().id).events).toEqual([
			{ at: "2026-12-08T10:16:00.000Z", step: "setup", text: "2 commands" },
		]);
	});

	it("refuses a run that is already there", () => {
		createRun(home, record());
		expect(() => createRun(home, record())).toThrow(/EEXIST/);
	});
});

describe("readEvents", () => {
	it("reads from an offset and leaves a cut last line for later", () => {
		const files = createRun(home, record());
		files.event("input", "a");
		const first = readEvents(home, record().id);
		expect(first.events.map((e) => e.text)).toEqual(["a"]);
		const file = path.join(files.dir, EVENTS_FILE);
		appendFileSync(file, '{"at":"x","step":"agent","text":"b"}\n{"at":"x","st');
		const second = readEvents(home, record().id, first.next);
		expect(second.events.map((e) => e.text)).toEqual(["b"]);
		appendFileSync(file, 'ep":"verify","text":"c"}\nnot json\n');
		expect(readEvents(home, record().id, second.next).events.map((e) => e.text)).toEqual(["c"]);
	});
});

describe("listRuns", () => {
	it("lists readable runs newest first and skips anything else", () => {
		createRun(home, record({ id: "20261208-101500-ab12" }));
		createRun(home, record({ id: "20261209-080000-0000" }));
		createRun(home, record({ id: "20261201-235959-ffff" }));
		mkdirSync(path.join(runsDir(home), "20261210-000000-0000"));
		writeFileSync(path.join(runsDir(home), "20261210-000000-0000", "run.json"), "{");
		mkdirSync(path.join(runsDir(home), "notes"));
		expect(listRuns(home).map((r) => r.id)).toEqual([
			"20261209-080000-0000",
			"20261208-101500-ab12",
			"20261201-235959-ffff",
		]);
	});

	it("skips a record with a field missing or of the wrong type", () => {
		const files = createRun(home, record());
		const { task: _, ...noTask } = record();
		for (const bad of [noTask, { ...record(), spent: "0" }, { ...record(), capUsd: null }]) {
			writeFileSync(path.join(files.dir, "run.json"), JSON.stringify(bad));
			expect(listRuns(home)).toEqual([]);
		}
	});

	it("is empty with no store", () => {
		expect(listRuns(path.join(home, "none"))).toEqual([]);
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
