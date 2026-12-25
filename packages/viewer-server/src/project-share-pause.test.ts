/* Share exact Projects is paused: the Viewer's routes and its background maintenance refuse or skip
 * these shares without writing anything or contacting the coordinator. */
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeInvitePayload, MemoryStore, PROJECT_SHARES_PAUSED_REFUSAL } from "@codemem/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	exactSharePlan,
	folderSharePlan,
	SHARED_PROJECT,
	seedAcceptedRecipients,
	seedExactShare,
	seedFolderSession,
	seedProjectRecipient,
	seedShareIdentity,
	UNFINISHED_SHARE_STATES,
} from "../../core/src/exact-share-test-fixtures.js";
import { pausedShareRecipientIds } from "../../core/src/project-share-pause.js";
import { advancePendingProjectShares, createApp } from "./index.js";

const COORDINATOR = "https://coord.example.test";
const network = vi.fn(async () => Response.json({ ok: true }));

let directory: string;
let store: MemoryStore;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "codemem-viewer-share-pause-"));
	writeFileSync(
		join(directory, "config.json"),
		JSON.stringify({
			sync_coordinator_url: COORDINATOR,
			sync_coordinator_admin_secret: "admin",
			sync_coordinator_group: "group",
		}),
	);
	vi.stubEnv("CODEMEM_CONFIG", join(directory, "config.json"));
	vi.stubEnv("CODEMEM_KEYS_DIR", join(directory, "keys"));
	vi.stubGlobal("fetch", network);
	network.mockClear();
	store = new MemoryStore(join(directory, "mem.sqlite"));
	seedShareIdentity(store.db, "identity-mate");
});
afterEach(() => {
	store.close();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	rmSync(directory, { recursive: true, force: true });
});

const sharePlan = () =>
	exactSharePlan({ inviterActorId: store.actorId, inviterDeviceIds: [store.deviceId] });
const seedShare = (state: string) => seedExactShare(store.db, state, sharePlan());

function request(method: "GET" | "POST", path: string, body?: Record<string, unknown>) {
	return createApp({ storeFactory: () => store }).request(`/api/sync/${path}`, {
		method,
		...(method === "POST"
			? {
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(body ?? {}),
				}
			: {}),
	});
}

/** Runs the request and expects the database, the profile's files and the network untouched. */
async function withoutEffects<T>(run: () => T | Promise<T>): Promise<T> {
	const state = () => ({
		bytes: store.db.serialize().toString("base64"),
		changes: store.db.prepare("SELECT total_changes()").pluck().get(),
		files: readdirSync(directory).toSorted(),
	});
	const before = state();
	const result = await run();
	expect(state()).toEqual(before);
	expect(network).not.toHaveBeenCalled();
	return result;
}

async function expectRefused(send: () => Response | Promise<Response>) {
	const response = await withoutEffects(send);
	expect(response.status).toBe(409);
	expect(await response.json()).toEqual(PROJECT_SHARES_PAUSED_REFUSAL);
}

const projectInvite = () =>
	encodeInvitePayload({
		v: 1,
		kind: "coordinator_team_invite",
		coordinator_url: COORDINATOR,
		group_id: "group",
		policy: "auto_admit",
		token: "join-token",
		expires_at: "2099-01-01T00:00:00.000Z",
		team_name: "Team",
		operation_id: sharePlan().operationId,
	});

describe("owner requests", () => {
	it("refuses to preview or create a share", async () => {
		const body = {
			teammate_name: "Mate",
			project_ids: [sharePlan().projects[0]?.canonicalIdentity],
			reviewed_project_set_digest: sharePlan().reviewedProjectSetDigest,
		};

		await expectRefused(() => request("POST", "project-invites/preview", body));
		await expectRefused(() => request("POST", "project-invites", body));
	});

	it.each([...UNFINISHED_SHARE_STATES, "active"])(
		"refuses to read, resume or retry a share in %s",
		async (state) => {
			const operationId = seedShare(state);

			await expectRefused(() => request("GET", `project-invites/${operationId}`));
			await expectRefused(() => request("POST", `project-invites/${operationId}/reconcile`));
			await expectRefused(() => request("POST", `project-invites/${operationId}/provision`));
			await expectRefused(() => request("POST", `share-operations/${operationId}/advance`));
		},
	);

	it("still says when a cancelled or missing share can't be advanced", async () => {
		const operationId = seedShare("cancelled");
		const missing = `share_${"0".repeat(40)}`;

		const cancelled = await withoutEffects(() =>
			request("POST", `share-operations/${operationId}/advance`),
		);
		const provisioned = await withoutEffects(() =>
			request("POST", `project-invites/${operationId}/provision`),
		);
		const unknown = await withoutEffects(() =>
			request("POST", `share-operations/${missing}/advance`),
		);

		expect(await cancelled.json()).toEqual({ error: "operation_superseded" });
		expect(await provisioned.json()).toEqual({ error: "operation_superseded" });
		expect(unknown.status).toBe(404);
	});
});

describe("recipient requests", () => {
	it("refuses to review or accept the invitation", async () => {
		await expectRefused(() => request("POST", "invites/inspect", { invite: projectInvite() }));
		await expectRefused(() =>
			request("POST", "invites/import", {
				invite: projectInvite(),
				recipient_name: "Mate",
				device_name: "Mate laptop",
				confirm_coordinator_join: true,
			}),
		);
	});
});

describe("background maintenance", () => {
	it.each(UNFINISHED_SHARE_STATES)(
		"leaves a share in %s as it is, without counting an attempt",
		async (state) => {
			seedShare(state);

			const result = await withoutEffects(() =>
				advancePendingProjectShares(store, { limit: 10, now: new Date("2027-06-01T00:00:00Z") }),
			);

			expect(result).toMatchObject({ processed: 0, waiting: 0, attention: 0, failed: 0 });
		},
	);
});

describe("how shares are shown", () => {
	it.each(UNFINISHED_SHARE_STATES)(
		"shows a share in %s as paused, with no action",
		async (state) => {
			const operationId = seedShare(state);

			const list = await withoutEffects(() => request("GET", "share-operations"));
			const detail = await withoutEffects(() => request("GET", `share-operations/${operationId}`));

			const paused = { state: "paused", label: "Paused", primary_action: null };
			expect(await list.json()).toMatchObject({ items: [{ lifecycle: paused }] });
			expect(await detail.json()).toMatchObject({ lifecycle: paused });
		},
	);

	it("shows a finished share as up to date", async () => {
		seedShare("active");

		const list = await withoutEffects(() => request("GET", "share-operations"));

		expect(await list.json()).toMatchObject({
			items: [{ lifecycle: { state: "active", label: "Up to date" } }],
		});
	});
});

describe("merging two people", () => {
	beforeEach(() => {
		seedShareIdentity(store.db, store.actorId, { isLocal: true });
		seedShareIdentity(store.db, "identity-kept");
	});
	const merge = async () => {
		const response = await request("POST", "actors/merge", {
			primary_actor_id: "identity-kept",
			secondary_actor_id: "identity-mate",
		});
		expect(response.status).toBe(200);
		expect(
			store.db
				.prepare(`SELECT provenance FROM project_recipients
					WHERE canonical_project_identity = ? AND recipient_id = 'identity-kept'`)
				.pluck()
				.get(SHARED_PROJECT),
		).toBe("review_resolution");
	};
	const withheld = () => [...pausedShareRecipientIds(store.db, SHARED_PROJECT)];

	it("still holds back the recipient of an unfinished share", async () => {
		seedShare("accepted");
		seedAcceptedRecipients(store.db, sharePlan());

		await merge();

		expect(withheld()).toEqual(["identity-kept"]);
	});

	it("still does when the share's folder no longer names the Project", async () => {
		const plan = folderSharePlan("/work/api", {
			inviterActorId: store.actorId,
			inviterDeviceIds: [store.deviceId],
		});
		seedFolderSession(store.db, "/work/api", SHARED_PROJECT);
		seedExactShare(store.db, "accepted", plan);
		seedAcceptedRecipients(store.db, plan);
		seedFolderSession(store.db, "/work/api", "https://git.example.invalid/acme/other.git");
		expect(withheld()).toEqual(["identity-mate"]);

		await merge();

		expect(withheld()).toEqual(["identity-kept"]);
	});

	// A finished folder share counts only when these rows leave no doubt which Project it was for.
	it("keeps a row for every Project that either person had, even one they were removed from", async () => {
		const [other, removed] = ["other", "removed"].map(
			(name) => `https://git.example.invalid/acme/${name}.git`,
		) as [string, string];
		for (const [project, person] of [
			[SHARED_PROJECT, "identity-mate"],
			[removed, "identity-mate"],
			[other, "identity-mate"],
			[other, "identity-kept"],
		] as const)
			seedProjectRecipient(store.db, person, { projectId: project });
		store.db
			.prepare(`UPDATE project_recipients SET status = 'revoked'
				WHERE canonical_project_identity = ?`)
			.run(removed);

		await merge();

		expect(
			store.db
				.prepare(`SELECT canonical_project_identity FROM project_recipients
					WHERE recipient_id = 'identity-kept' ORDER BY canonical_project_identity`)
				.pluck()
				.all(),
		).toEqual([SHARED_PROJECT, other, removed]);
	});
});
