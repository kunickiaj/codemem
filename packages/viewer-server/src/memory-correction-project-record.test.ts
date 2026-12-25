import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CANONICAL_PUBLIC_KEY } from "../../core/src/coordinator-ed25519-key-id-test-fixtures.js";
import { seedEarlierProjectMove } from "../../core/src/earlier-project-move-test-fixtures.js";
import { confirmTestProjectSpaces } from "../../core/src/project-space-test-fixtures.js";
import {
	recordTestLocalIdentity,
	refreshTestScopeRows,
} from "../../core/src/scope-membership-cache-test-fixtures.js";
import { GROUP_ID, insertScope } from "../../core/src/team-recovery-test-fixtures.js";
import { createApp } from "./index.js";

const COORDINATOR = "https://coordinator.example.test";
const LOCAL = "device-local";
const SPACE = "space-a";

let directory: string;
let store: MemoryStore;
let memoryId: number;

beforeEach(async () => {
	directory = mkdtempSync(join(tmpdir(), "codemem-viewer-correction-"));
	vi.stubEnv("CODEMEM_CONFIG", join(directory, "config.json"));
	vi.stubEnv("CODEMEM_DEVICE_ID", LOCAL);
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	store = new MemoryStore(join(directory, "mem.sqlite"), {
		runtimeSigningKey: { deviceId: LOCAL, publicKey: CANONICAL_PUBLIC_KEY },
	});
	recordTestLocalIdentity(store.db, LOCAL);
	insertScope(store.db, SPACE, GROUP_ID);
	store.db
		.prepare(`INSERT INTO scope_memberships(scope_id, device_id, membership_epoch, updated_at)
			VALUES (?, ?, 1, 'now')`)
		.run(SPACE, LOCAL);
	await refreshTestScopeRows(store.db, {}, { now: new Date(), keysDir: join(directory, "keys") });
	const session = store.startSession({
		cwd: "/fixture",
		project: "garden",
		metadata: { project_name_source: "chosen" },
	});
	memoryId = store.remember(session, "discovery", "Fixture", "old text", 0.8, [], {
		visibility: "shared",
	});
	store.db.prepare("UPDATE memory_items SET scope_id = ? WHERE id = ?").run(SPACE, memoryId);
	writeFileSync(
		join(directory, "config.json"),
		JSON.stringify({ sync_coordinator_url: COORDINATOR, sync_coordinator_group: GROUP_ID }),
	);
});

afterEach(() => {
	store.close();
	vi.unstubAllEnvs();
	rmSync(directory, { recursive: true, force: true });
});

const lookUp = (records: Record<string, string>) =>
	confirmTestProjectSpaces(store.db, { coordinatorUrl: COORDINATOR, groupId: GROUP_ID, records });

async function correct(fields: Record<string, unknown> = {}) {
	const response = await createApp({ storeFactory: () => store }).request(
		"/api/memories/correction",
		{
			method: "POST",
			headers: { "Content-Type": "application/json", Origin: "http://localhost" },
			body: JSON.stringify({ memory_id: memoryId, ...fields }),
		},
	);
	return { status: response.status, body: await response.json() };
}

async function draft() {
	const { body, revision, visibility, audience } = (await correct()).body as ReturnType<
		typeof store.memoryCorrectionForUser
	>;
	const edit = { body, revision, visibility, audienceToken: audience?.token };
	return { audience, edit: { ...edit, start: 0, end: 3, replacement: "new" } };
}

/** One answer for every cause, so it can't promise that an admin's change is enough. */
const REFUSED = {
	status: 409,
	body: {
		code: "project_confirmation_required",
		error:
			"No Project record on this device matches this shared memory, so the correction was not saved. In Projects, a coordinator admin can select the Project's entry in the Space column to open Choose Space, choose the intended Space, and approve the memory's recorded Git remote if appropriate. Then sync this device, reopen the memory and try again. If the memory has no recorded Git remote, it may not be possible to correct it while it is shared.",
	},
};

const STALE = {
	status: 409,
	body: { error: "Refresh the memory and check sync before saving." },
};

it("refuses without a matching record, then accepts the retry once one matches", async () => {
	await lookUp({});
	const { audience, edit } = await draft();
	expect(audience).toMatchObject({ needsProjectConfirmation: true });
	const stored = store.db.serialize();

	expect(await correct(edit)).toEqual(REFUSED);
	expect(store.db.serialize().equals(stored)).toBe(true);

	await lookUp({ garden: SPACE });
	const retry = await draft();
	expect(retry.audience).toMatchObject({ needsProjectConfirmation: false });
	expect(await correct(retry.edit)).toMatchObject({ status: 200, body: { body: "new text" } });
});

it("gives the same answer when the Project has its Space but the memory has no remote", async () => {
	store.db.exec(`UPDATE sessions SET metadata_json = NULL;
		UPDATE memory_items SET metadata_json = json_remove(metadata_json, '$.project_name_source')`);
	await lookUp({ garden: SPACE });
	const { audience, edit } = await draft();
	expect(audience).toMatchObject({ needsProjectConfirmation: true });
	expect(await correct(edit)).toEqual(REFUSED);
});

it("refuses a memory an earlier version left with two Project names, and saves nothing", async () => {
	await lookUp({ garden: SPACE, orchard: SPACE });
	const reviewed = await draft();
	seedEarlierProjectMove(store.db, memoryId, "orchard");
	const { audience, edit } = await draft();
	expect(audience).toMatchObject({ projectsConflict: true, needsProjectConfirmation: false });
	const stored = store.db.serialize();

	expect(await correct(edit)).toEqual({
		status: 409,
		body: {
			code: "project_names_conflict",
			error:
				"This shared memory is recorded under two different Projects, and codemem can't confirm which devices may receive it, so the correction was not saved. This device won't send the memory to other devices. You can still read or forget it. To correct it on this device only, first change it to Only me.",
		},
	});
	expect(await correct(reviewed.edit)).toEqual(STALE);
	expect(store.db.serialize().equals(stored)).toBe(true);
});

it("keeps the answer for a stale preview apart from the Project refusal", async () => {
	await lookUp({ garden: SPACE });
	const { edit } = await draft();
	await lookUp({});
	expect(await correct(edit)).toEqual(STALE);
});
