import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BetterSqliteCoordinatorStore } from "./better-sqlite-coordinator-store.js";
import { CoordinatorProjectSpaceError } from "./coordinator-project-space-store.js";
import {
	PROJECT_RECORDED_ELSEWHERE,
	type ProjectSpaceRecordClient,
	recordProjectSpacesWith,
} from "./managed-project-record.js";

const GROUP = "group-a";
const BOUNDARY = "space-boundary";
const OTHER = "space-other";
const REMOTE = "example.test/team/garden-api";
const FORK = "example.test/fork/garden-api";

let dir: string;
let store: BetterSqliteCoordinatorStore;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-project-record-"));
	store = new BetterSqliteCoordinatorStore(join(dir, "coordinator.sqlite"));
	await store.createGroup(GROUP);
	for (const scopeId of [BOUNDARY, OTHER])
		await store.createScope({ scopeId, label: scopeId, groupId: GROUP });
});

afterEach(() => {
	store.close();
	rmSync(dir, { recursive: true, force: true });
});

/** The admin calls against a real coordinator store, as the HTTP client answers them. */
function client(betweenListAndWrite?: () => Promise<unknown>): ProjectSpaceRecordClient {
	let pending = betweenListAndWrite;
	return {
		async list(groupId) {
			const records = await store.listProjectSpaces(groupId);
			const run = pending;
			pending = undefined;
			await run?.();
			return records;
		},
		async set(change) {
			try {
				await store.setProjectSpace({ ...change, approvedRemotes: change.approvedRemotes });
				return "recorded";
			} catch (error) {
				if (!(error instanceof CoordinatorProjectSpaceError)) throw error;
				if (error.code === "project_space_unchanged") return "unchanged";
				if (error.code === "project_space_revision_conflict") return "conflict";
				throw error;
			}
		},
	};
}

/** Another admin's change, made without reading first. */
const adminSets = (scopeId: string, remotes: string[], effectId: string) => () =>
	store.setProjectSpace({
		groupId: GROUP,
		projectName: "garden-api",
		scopeId,
		approvedRemotes: remotes,
		effectId,
	});

const record = (input: Partial<Parameters<typeof recordProjectSpacesWith>[1]> = {}) => ({
	groupId: GROUP,
	scopeId: BOUNDARY,
	projectNames: ["garden-api"],
	approvedRemote: REMOTE,
	operationId: "operation-1",
	...input,
});

async function stored() {
	return (await store.listProjectSpaces(GROUP)).map((item) => [
		item.scope_id,
		item.approved_remotes,
	]);
}

describe("recording a Project while another admin changes it", () => {
	it("refuses when the Project moved to another Space after the read, and moves nothing", async () => {
		await adminSets(BOUNDARY, [REMOTE], "admin-1")();
		const racing = client(adminSets(OTHER, [], "admin-2"));
		await expect(recordProjectSpacesWith(racing, record({ approvedRemote: FORK }))).rejects.toThrow(
			PROJECT_RECORDED_ELSEWHERE,
		);
		expect(await stored()).toEqual([[OTHER, []]]);
	});

	it("keeps remotes another admin approved after the read", async () => {
		await adminSets(BOUNDARY, [REMOTE], "admin-1")();
		const racing = client(adminSets(BOUNDARY, [REMOTE, FORK], "admin-2"));
		await recordProjectSpacesWith(
			racing,
			record({ approvedRemote: "example.test/team/garden-docs" }),
		);
		expect(await stored()).toEqual([
			[BOUNDARY, ["example.test/team/garden-docs", FORK, REMOTE].sort()],
		]);
	});

	it("counts a replay of a write that already applied as done", async () => {
		// The first attempt's write applied, but its caller never learned that.
		const lost = client();
		const write = lost.set;
		lost.set = async (change) => {
			await write(change);
			throw new Error("response_lost");
		};
		await expect(recordProjectSpacesWith(lost, record())).rejects.toThrow("response_lost");
		// The retry read a copy of the records from before that write.
		const staleRead = client();
		staleRead.list = async () => [];
		await recordProjectSpacesWith(staleRead, record());
		expect(await stored()).toEqual([[BOUNDARY, [REMOTE]]]);
	});

	it("refuses a later name another admin moved while an earlier name was re-read", async () => {
		const docs = "garden-docs";
		const setName = (name: string, scopeId: string, remotes: string[], effectId: string) =>
			store.setProjectSpace({
				groupId: GROUP,
				projectName: name,
				scopeId,
				approvedRemotes: remotes,
				effectId,
			});
		await setName("garden-api", BOUNDARY, [REMOTE], "admin-1");
		await setName(docs, BOUNDARY, [REMOTE], "admin-2");
		// After this device read the records, another admin edits garden-api, so its first write
		// conflicts, and moves garden-docs to another Space.
		const racing = client(async () => {
			await setName("garden-api", BOUNDARY, [REMOTE, "example.test/team/edit"], "admin-3");
			await setName(docs, OTHER, [], "admin-4");
		});

		await expect(
			recordProjectSpacesWith(
				racing,
				record({ projectNames: ["garden-api", docs], approvedRemote: FORK }),
			),
		).rejects.toThrow(PROJECT_RECORDED_ELSEWHERE);

		const byName = Object.fromEntries(
			(await store.listProjectSpaces(GROUP)).map((item) => [
				item.project_name,
				[item.scope_id, item.approved_remotes],
			]),
		);
		// garden-docs stays where the admin put it. garden-api, written before the refusal, is a
		// complete record in this Space with both admins' remotes and this device's.
		expect(byName[docs]).toEqual([OTHER, []]);
		expect(byName["garden-api"]).toEqual([
			BOUNDARY,
			["example.test/team/edit", FORK, REMOTE].sort(),
		]);
		// A retry refuses before writing anything, and leaves both records as they are.
		await expect(
			recordProjectSpacesWith(
				client(),
				record({ projectNames: ["garden-api", docs], approvedRemote: FORK }),
			),
		).rejects.toThrow(PROJECT_RECORDED_ELSEWHERE);
		expect((await store.listProjectSpaces(GROUP)).map((item) => item.revision)).toEqual([5, 4]);
	});

	it("fails the step when the record changes again after the second read", async () => {
		await adminSets(BOUNDARY, [REMOTE], "admin-1")();
		let edits = 0;
		const busy = client();
		const list = busy.list;
		busy.list = async (groupId) => {
			const records = await list(groupId);
			edits += 1;
			await adminSets(
				BOUNDARY,
				[REMOTE, `example.test/team/edit-${edits}`],
				`admin-${edits + 1}`,
			)();
			return records;
		};
		await expect(recordProjectSpacesWith(busy, record({ approvedRemote: FORK }))).rejects.toThrow(
			"project_space_revision_conflict",
		);
		expect(edits).toBe(2);
	});
});
