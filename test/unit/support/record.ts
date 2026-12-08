import type { RunRecord } from "../../../src/kernel/store.ts";

/** A run's record, running, with `part` over it. */
export const record = (part: Partial<RunRecord> = {}): RunRecord => ({
	id: "20261208-101500-ab12",
	state: "running",
	owner: "123.abc",
	startedAt: "2026-12-08T10:15:00.000Z",
	task: "add a test",
	repo: "/r",
	ref: "HEAD",
	model: "claude-sonnet-5-5",
	capUsd: 5,
	spent: 0,
	...part,
});
