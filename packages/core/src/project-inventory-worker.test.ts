import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Worker } from "node:worker_threads";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createProjectReaders, readSpacePlacement } from "./project-inventory-worker.js";
import { MemoryStore } from "./store.js";
import { insertTestSession } from "./test-utils.js";

const threads = vi.hoisted(() => ({ started: [] as Worker[] }));
vi.mock("node:worker_threads", async (original) => {
	const actual = await original<typeof import("node:worker_threads")>();
	return {
		...actual,
		Worker: function StartedWorker(...args: ConstructorParameters<typeof Worker>) {
			const worker = new actual.Worker(...args);
			threads.started.push(worker);
			return worker;
		},
	};
});

let directory: string;
let store: MemoryStore;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "inventory-worker-"));
	store = new MemoryStore(join(directory, "db.sqlite"));
});

afterEach(async () => {
	await Promise.all(threads.started.splice(0).map((thread) => thread.terminate()));
	vi.unstubAllEnvs();
	store.close();
	rmSync(directory, { recursive: true, force: true });
});

const signal = () => new AbortController().signal;

function addSession(project: string, cwd: string, gitRemote: string | null): void {
	const session = insertTestSession(store.db);
	store.db
		.prepare("UPDATE sessions SET cwd = ?, project = ?, git_remote = ? WHERE id = ?")
		.run(cwd, project, gitRemote, session);
	store.remember(session, "discovery", `About ${project}`, `Body of ${project}`);
}

/** Saves a session in a folder with this Git remote, and returns how to change the remote. */
function addWorkspace(remote: string): (remote: string) => void {
	const workspace = join(directory, "workspace");
	mkdirSync(join(workspace, ".git"), { recursive: true });
	writeFileSync(join(workspace, ".git", "HEAD"), "ref: refs/heads/main\n");
	const setRemote = (url: string) =>
		writeFileSync(join(workspace, ".git", "config"), `[remote "origin"]\n\turl = ${url}\n`);
	setRemote(remote);
	addSession("workspace", workspace, null);
	return setRemote;
}

/** The repository that the list shows for each Project name. */
async function listedRepositories() {
	const read = await createProjectReaders().readInventory(store, { filters: {} }, signal());
	if (!read) throw new Error("The Project list is unavailable");
	const { projects } = read.listing.inventory;
	return Object.fromEntries(projects.map((row) => [row.display_project, row.repository_identity]));
}

const BEFORE = "https://example.test/team/before.git";
const AFTER = "https://example.test/team/after.git";

it("reads the list and the review in one thread, with what changed in between", async () => {
	addSession("copy-before", "/tmp/copy-before", BEFORE);
	addSession("copy-after", "/tmp/copy-after", AFTER);
	const setRemote = addWorkspace(BEFORE);
	expect((await listedRepositories()).workspace).toBe(BEFORE);

	setRemote(AFTER);
	addSession("added", "/tmp/added", null);
	expect(await listedRepositories()).toMatchObject({ added: null, workspace: AFTER });

	const review = await createProjectReaders().readRecipientPolicyReview(store, signal());
	expect(review?.isCurrent()).toBe(true);
	expect(threads.started).toHaveLength(1);
});

it("counts the memories of the Spaces list in the thread, not on the caller's connection", async () => {
	addSession("known", "/tmp/known", BEFORE);
	vi.stubEnv("CODEMEM_SYNC_COORDINATOR_GROUP", "group");
	const prepare = vi.spyOn(store.db, "prepare");
	const read = await readSpacePlacement(store, signal());
	const counted = prepare.mock.calls.filter(([sql]) => /COUNT\(\*\)[\s\S]*memory_items/.test(sql));
	expect(counted).toEqual([]);
	expect(read).toMatchObject({
		localLabel: "This device only",
		localProjects: [{ id: "known", label: "known", memoryCount: 1 }],
	});

	addSession("added", "/tmp/added", null);
	const again = await readSpacePlacement(store, signal());
	expect(again?.localProjects.map(({ id }) => id)).toEqual(["added", "known"]);
	expect(threads.started).toHaveLength(1);
});

it("answers the next read after the thread has died", async () => {
	addSession("known", "/tmp/known", BEFORE);
	const listed = await listedRepositories();
	await threads.started[0]?.terminate();
	expect(await listedRepositories()).toEqual(listed);
	expect(threads.started).toHaveLength(2);
});
