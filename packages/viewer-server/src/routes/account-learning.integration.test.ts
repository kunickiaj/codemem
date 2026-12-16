import { MemoryStore } from "@codemem/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { beginLearningAccess } from "../../../core/src/learning-access.js";
import { beginLearningReview } from "../../../core/src/learning-review-repository.js";
import { REPOSITORY_IDENTITY_METADATA_KEY } from "../../../core/src/project.js";
import { createApp } from "../index.js";

const repository = "fixture/review";
const origin = "http://127.0.0.1:7337";
const host = "127.0.0.1:7337";
const viewerAuthority = {
	getListenerAddress: () => ({ host: "127.0.0.1", address: "127.0.0.1", port: 7337 }),
};
const now = "2026-01-01T00:00:00.000Z";
let store: MemoryStore;

beforeEach(() => {
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date(now));
	store = new MemoryStore(":memory:");
});
afterEach(() => {
	store.close();
	vi.restoreAllMocks();
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

async function viewer() {
	const app = createApp({
		storeFactory: () => store,
		viewerAuthority,
		accountLink: viewerAuthority,
	});
	const session = await app.request(`${origin}/api/account/session`, { headers: { host } });
	const headers = {
		host,
		origin,
		"Content-Type": "application/json",
		"X-Codemem-Account-Csrf": (await session.json()).csrfToken,
	};
	return (operation: unknown, repositoryIdentity = repository) =>
		app.request(`${origin}/api/account/learning`, {
			method: "POST",
			headers,
			body: JSON.stringify({ repositoryIdentity, operation }),
		});
}

function seed(validUntil: string | null = null) {
	const session = store.db
		.prepare("INSERT INTO sessions(started_at, project, metadata_json) VALUES (?, 'fixture', ?)")
		.run(now, JSON.stringify({ [REPOSITORY_IDENTITY_METADATA_KEY]: repository }));
	const text = "Use the project wrapper.";
	const id = store.remember(
		Number(session.lastInsertRowid),
		"decision",
		"Other private material",
		`${text} Unrelated private text`,
		0.9,
		[],
		{ actor_id: store.actorId, visibility: "private" },
		{ replicate: false },
	);
	const row = store.db
		.prepare<[number], { memoryImportKey: string; memoryRev: number }>(
			"SELECT import_key AS memoryImportKey, rev AS memoryRev FROM memory_items WHERE id = ?",
		)
		.get(id);
	if (!row) throw new Error("Missing test memory");
	const source = {
		span: { ...row, field: "body_text" as const, start: 0, end: text.length },
		sessionKey: null,
		eventId: "fixture-event",
		rootInteractionId: "fixture-root",
		origin: "correction" as const,
	};
	const access = beginLearningAccess(store, repository);
	const binding = access.readSource(source.span, source, text);
	if (!binding) throw new Error("Missing test source");
	const claimRevisionId = access.write({
		claim: { claimKey: "wrapper", claimRev: 1, source },
		sourceProofs: [binding.proof],
		applicability: [
			{
				version: 1,
				projectKey: repository,
				taskKey: "build",
				branch: null,
				tool: null,
				toolVersion: null,
				environment: null,
				validFrom: now,
				validUntil,
			},
		],
	});
	const review = beginLearningReview(store, repository);
	function register(
		lessonKey: string,
		channel: "shadow" | "review" = "review",
		presentationKey = "first",
	) {
		const proposal = review.register({
			lessonKey,
			channel,
			presentationKey,
			dependencies: [{ claimRevisionId, applicabilityVersion: 1, role: "supports" }],
		});
		if (!proposal) throw new Error("Missing proposal");
		return proposal.displayRevision;
	}
	return { id, text, register, displayRevision: register("wrapper") };
}

function decide(displayRevision: string, expectedVersion: number, decision: object, key = "a") {
	return {
		kind: "decide",
		displayRevision,
		expectedVersion,
		requestToken: key.repeat(64),
		decision,
	};
}

it("requires a fresh preview with the correction and narrower scope before approval", async () => {
	const post = await viewer();
	const { displayRevision, text } = seed();
	const correction = "Use the wrapper in CI.";
	const edit = decide(displayRevision, 0, { action: "correct", correction });
	for (const request of [edit, edit]) {
		expect(await (await post(request)).json()).toMatchObject({ status: "corrected", version: 1 });
	}
	const scope = { environment: "ci" };
	expect((await post(decide(displayRevision, 1, { action: "narrow", scope }, "b"))).status).toBe(
		200,
	);
	expect((await post(decide(displayRevision, 2, { action: "approve" }, "c"))).status).toBe(409);
	expect((await post({ kind: "preview", displayRevision, expectedVersion: 1 })).status).toBe(409);
	const preview = await post({ kind: "preview", displayRevision, expectedVersion: 2 });
	const amended = await preview.json();
	const fresh = amended.displayRevision;
	expect(fresh).not.toBe(displayRevision);
	expect((await post({ kind: "detail", displayRevision })).status).toBe(409);
	const result = await (await post({ kind: "detail", displayRevision: fresh })).json();
	expect(result).toMatchObject({
		claims: [{ source: { excerpt: text }, scope: { taskKey: "build" } }],
		state: { version: 2, correction, scope, approvalNeedsRefresh: false },
	});
	expect(JSON.stringify(result)).not.toContain("private");
	const bare = decide(fresh, 2, { action: "approve" }, "c");
	expect((await post(bare)).status).toBe(409);
	expect(amended).toEqual(result);
	expect(result.approvalToken).toMatch(/^[a-f0-9]{64}$/);
	expect((await post({ ...bare, approvalToken: "0".repeat(64) })).status).toBe(409);
	const approval = { ...bare, approvalToken: result.approvalToken };
	expect(await (await post(approval)).json()).toMatchObject({ status: "approved", version: 3 });
	expect((await post(decide(fresh, 2, { action: "dismiss" }, "d"))).status).toBe(409);
	expect(await (await post(decide(fresh, 3, { action: "undo" }, "e"))).json()).toMatchObject({
		status: "pending",
		scope: null,
		correction: null,
	});
});

it("withholds a page when an earlier excerpt expires while checking the next item", async () => {
	const post = await viewer();
	const expiry = Date.parse(now) + 1000;
	const { register } = seed(new Date(expiry).toISOString());
	register("second");
	const original = Date.now();
	vi.spyOn(Date, "now").mockReturnValueOnce(original).mockReturnValue(expiry);
	const response = await post({ kind: "list" });
	expect(await response.json()).toEqual({ error: "learning_review_unavailable" });
});

it("withholds stale, foreign, shadow and revoked decisions without leaking counts", async () => {
	const post = await viewer();
	const { id, displayRevision, register } = seed();
	const refreshed = register("wrapper", "review", "next");
	const shadow = register("wrapper", "shadow");
	const list = { kind: "list" };
	expect(await (await post(list, "other")).json()).toEqual({ items: [], next: null });
	expect((await post({ kind: "detail", displayRevision: refreshed }, "other")).status).toBe(409);
	for (const handle of [displayRevision, shadow]) {
		expect((await post(decide(handle, 0, { action: "approve" }))).status).toBe(409);
	}
	expect(await (await post(list)).json()).toMatchObject({
		items: [{ channel: "shadow" }, { channel: "review" }],
	});
	store.db.prepare("UPDATE memory_items SET active = 0 WHERE id = ?").run(id);
	expect(await (await post(list)).json()).toEqual({ items: [], next: null });
	expect((await post(decide(refreshed, 0, { action: "approve" }))).status).toBe(409);
	vi.spyOn(store, "hasCurrentIdentity").mockReturnValue(false);
	expect(await (await post(list)).json()).toEqual({ error: "learning_review_unavailable" });
});

it("paginates by eligible handles only and rejects stale continuation", async () => {
	const post = await viewer();
	const { register, displayRevision } = seed();
	for (let i = 0; i < 20; i++) register(`lesson-${i}`);
	const first = await (await post({ kind: "list" })).json();
	expect(first.items).toHaveLength(20);
	expect(first.next).toBe(first.items[19].displayRevision);
	const request = { kind: "list", after: first.next };
	expect(await (await post(request)).json()).toMatchObject({
		items: [{ displayRevision }],
		next: null,
	});
	register("lesson-0", "review", "new");
	expect((await post(request)).status).toBe(409);
});
