/* The in-process call gives a tool's result to its caller before other work can run in between. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, initTestSchema, insertTestSession, MemoryStore } from "@codemem/core";
import { expect, it, vi } from "vitest";
import { callCodememToolLocally } from "./local-call.js";

it.each([
	["memory_distill_candidates", { min_recurrence: 2 }],
	["memory_search", { query: "gateway" }],
	["memory_recent", {}],
	["memory_get", { memory_id: 1 }],
	["memory_pack", { context: "gateway" }],
])("returns the result of %s in the turn of its last check", async (name, args) => {
	const dir = mkdtempSync(join(tmpdir(), "codemem-local-call-"));
	const dbPath = join(dir, "mem.sqlite");
	const db = connect(dbPath);
	initTestSchema(db);
	const session = insertTestSession(db);
	db.close();
	const store = new MemoryStore(dbPath);
	try {
		for (const title of ["Check the gateway first", "Check the gateway first again"])
			store.remember(session, "discovery", title, "Always check the gateway.", 0.8);
		let otherWork = 0;
		let checks = 0;
		const check = store.stillReadable.bind(store);
		const tokens = store.sourceTokens.bind(store);
		const later = () => {
			checks += 1;
			const mark = checks;
			const note = () => {
				if (mark === checks) otherWork += 1;
			};
			setImmediate(note);
			setTimeout(note, 0);
		};
		vi.spyOn(store, "stillReadable").mockImplementation((t) => {
			later();
			return check(t);
		});
		vi.spyOn(store, "sourceTokens").mockImplementation((t) => {
			later();
			return tokens(t);
		});
		const outcome = await callCodememToolLocally(store, name, args as never);
		expect(outcome.ok).toBe(true);
		expect(checks).toBeGreaterThan(0);
		expect(otherWork).toBe(0);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
