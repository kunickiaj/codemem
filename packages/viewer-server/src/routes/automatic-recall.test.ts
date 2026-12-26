import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore, promptPackArtifactFingerprint } from "@codemem/core";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fixture from "../../../../scripts/eval/fixtures/automatic-recall-pre-policy.json";
import { insertTestSession } from "../../../core/src/test-utils.js";
import { packTransportRoutes } from "./pack.js";
import { statsRoutes } from "./stats.js";

const attemptId = "018f2db4-f9d3-7a22-8d18-000000000001";
const empty = {
	v: 1,
	candidateItems: 0,
	duplicatesOmitted: 0,
	beforeTokens: 0,
	afterTokens: 0,
	missingRetainedMetadata: false,
	invalidRetainedMetadata: false,
	packMetadata: "valid",
};

function seedRecallFixture(store: MemoryStore) {
	for (const session of fixture.sessions) {
		const sessionId = store.getOrCreateSessionForOpencodeSession({
			opencodeSessionId: session.host_session_id,
			project: fixture.project,
			startedAt: session.started_at,
		});
		for (const memory of session.memories) {
			const id = store.remember(
				sessionId,
				memory.kind,
				memory.title,
				memory.body,
				memory.confidence,
				memory.tags,
				memory.metadata,
			);
			store.db
				.prepare("UPDATE memory_items SET created_at = ?, updated_at = ? WHERE id = ?")
				.run(memory.created_at, memory.created_at, id);
		}
	}
}

let directory: string;
let store: MemoryStore;
let app: Hono;
function useTransportFixture() {
	beforeEach(() => {
		directory = mkdtempSync(join(tmpdir(), "recall-api-"));
		store = new MemoryStore(join(directory, "test.sqlite"));
		app = new Hono()
			.route(
				"/",
				packTransportRoutes(() => store),
			)
			.route(
				"/",
				statsRoutes(() => store),
			);
	});
	afterEach(() => {
		store.close();
		rmSync(directory, { recursive: true, force: true });
	});
}
const post = (path: string, body: unknown) =>
	app.request(path, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
async function pack(id = attemptId) {
	const response = await post("/api/pack", {
		context: "recall candidate",
		all_projects: true,
		token_budget: 795,
		attempt: { attempt_id: id, source: "opencode", request_id: `api-request-${id}` },
	});
	expect(response.status).toBe(200);
	return response.json() as Promise<{ pack_text: string; metrics: { total_items: number } }>;
}
describe("automatic recall existing HTTP transport", () => {
	useTransportFixture();
	it("persists delivery measurements once and serves a bounded count-only Health summary", async () => {
		store.remember(
			insertTestSession(store.db),
			"decision",
			"recall candidate",
			"private fixture body",
			0.9,
		);
		const response = await pack();
		const measurement = {
			...empty,
			candidateItems: response.metrics.total_items,
			duplicatesOmitted: response.metrics.total_items,
			beforeTokens: Math.ceil(`[codemem context]\n${response.pack_text}`.length / 4),
		};
		const payload = {
			action: "delivery",
			attempt_id: attemptId,
			delivery_status: "unknown",
			automatic_recall: measurement,
			evaluation_key: "a".repeat(64),
		};
		expect((await post("/api/prompt-pack-ledger", payload)).status).toBe(200);
		expect((await post("/api/prompt-pack-ledger", payload)).status).toBe(200);
		const stats = await (await app.request("/api/stats")).json();
		expect(stats.automatic_recall).toMatchObject({
			availability: "available",
			freshEvaluations: 1,
			evaluationsWithDuplicates: 1,
			estimatedTokensAvoided: measurement.beforeTokens,
			captureVersion: "opencode-retained-v1",
		});
		expect(JSON.stringify(stats.automatic_recall)).not.toMatch(
			/private|api-request|attempt_id|memory_id/,
		);
	});
});
describe("pack checkout conditions", () => {
	useTransportFixture();
	it("preserves inherited project filters with checkout hints", () => {
		class Filters {
			get project() {
				return "unrelated";
			}
			checkout = { branch: "main" };
		}
		store.remember(insertTestSession(store.db), "decision", "Foreign detail", "Foreign detail", 1);
		const { response, trace } = store.buildMemoryPackWithTrace(
			"Foreign detail",
			10,
			null,
			new Filters(),
		);
		expect(trace.inputs.project).toBe("unrelated");
		expect(response.item_ids).toEqual([]);
	});
	it("fingerprints getter-backed local hints by their parsed values", () => {
		const query = "release defaults";
		const fingerprint = (branch: string) => {
			class Checkout {
				get branch() {
					return branch;
				}
			}
			const filters = { checkout: new Checkout() };
			const artifacts = store.buildMemoryPackWithTrace(query, 10, null, filters);
			return promptPackArtifactFingerprint(store.db, query, filters, artifacts);
		};
		expect(fingerprint("release/2")).not.toBe(fingerprint("main"));
	});
	it("distinguishes checkout conditions without putting them in the trace", () => {
		const query = "stable rendered pack";
		const artifacts = store.buildMemoryPackWithTrace(query, 10, null, {
			checkout: { branch: "release/1" },
		});
		expect(JSON.stringify(artifacts)).not.toContain("release/1");
		const fingerprint = (branch: string, version: string) =>
			promptPackArtifactFingerprint(
				store.db,
				query,
				{ checkout: { branch, tool_version: version } },
				artifacts,
			);
		const exact = fingerprint("release/1", "1.2");
		expect(exact).toBe(fingerprint("release/1", "1.2"));
		expect(exact).not.toBe(fingerprint("main", "1.2"));
		expect(exact).not.toBe(fingerprint("release/1", "1.3"));
		expect(() =>
			store.buildMemoryPackWithTrace(query, 10, null, { checkout: { branch: " " } }),
		).toThrow("Invalid pack checkout conditions");
	});
	it("passes checkout hints to assembly without persisting them", async () => {
		const assemble = vi.spyOn(store, "buildMemoryPackWithTraceAsync");
		const checkout = { branch: "private-branch/123", tool_version: "7.8.9" };
		const response = await post("/api/pack", {
			context: "check defaults",
			checkout,
			attempt: { attempt_id: attemptId, source: "opencode" },
		});
		expect(response.status).toBe(200);
		expect(assemble.mock.calls[0]?.[3]).toMatchObject({ checkout });
		expect(await response.text()).not.toContain(checkout.branch);
		const row = store.db
			.prepare("SELECT * FROM retrieval_attempts WHERE attempt_id = ?")
			.get(attemptId);
		expect(row).toBeDefined();
		expect(JSON.stringify(row)).not.toContain(checkout.branch);
		expect(JSON.stringify(row)).not.toContain(checkout.tool_version);
	});

	it.each([
		{},
		{ branch: "a\nb" },
		{ branch: "x".repeat(257) },
		{ tool_version: 1 },
		{ scope_id: "foreign" },
	])("rejects malformed checkout hints without reflecting them", async (checkout) => {
		const response = await post("/api/pack", { context: "check defaults", checkout });
		expect(response.status).toBe(400);
		expect(await response.text()).toContain("invalid checkout conditions");
	});
});
describe("automatic request continuity", () => {
	useTransportFixture();
	it("carries automatic requester context into pack assembly without changing generic requests", async () => {
		const currentSessionId = store.getOrCreateSessionForOpencodeSession({
			opencodeSessionId: "host-current",
			project: "continuity-project",
		});
		const foreignSessionId = store.getOrCreateSessionForOpencodeSession({
			opencodeSessionId: "host-foreign",
			project: "continuity-project",
		});
		store.remember(
			currentSessionId,
			"session_summary",
			"Current transport summary",
			"current transport continuity",
			0.9,
		);
		store.remember(
			foreignSessionId,
			"session_summary",
			"Foreign transport summary",
			"foreign transport continuity",
			0.99,
		);
		store.remember(
			foreignSessionId,
			"decision",
			"Parallel transport fact",
			"durable transport continuity",
			0.8,
		);

		const automaticResponse = await post("/api/pack", {
			context: "transport continuity",
			project: "continuity-project",
			automatic_context: { source: "opencode", host_session_id: "host-current" },
		});
		const genericResponse = await post("/api/pack", {
			context: "transport continuity",
			project: "continuity-project",
		});
		const legacyPluginResponse = await post("/api/pack", {
			context: "transport continuity",
			project: "continuity-project",
			attempt: {
				attempt_id: "018f2db4-f9d3-7a22-8d18-000000000002",
				source: "opencode",
				source_session_id: "host-current",
			},
		});
		const automatic = (await automaticResponse.json()) as { pack_text: string };
		const generic = (await genericResponse.json()) as { pack_text: string };
		const legacyPlugin = (await legacyPluginResponse.json()) as { pack_text: string };

		expect(automaticResponse.status).toBe(200);
		expect(automatic.pack_text).toContain("Current transport summary");
		expect(automatic.pack_text).not.toContain("Foreign transport summary");
		expect(automatic.pack_text).toContain("Parallel transport fact");
		expect(generic.pack_text).toContain("Foreign transport summary");
		expect(legacyPluginResponse.status).toBe(200);
		expect(legacyPlugin.pack_text).toContain("Current transport summary");
		expect(legacyPlugin.pack_text).not.toContain("Foreign transport summary");
	});

	it("treats null or identity-less automatic metadata as unmapped", async () => {
		const unknownSessionId = store.getOrCreateSessionForOpencodeSession({
			opencodeSessionId: "unknown",
			project: "continuity-project",
		});
		store.remember(
			unknownSessionId,
			"session_summary",
			"Anonymous transport summary",
			"anonymous transport continuity",
			0.9,
		);

		const explicitNull = await post("/api/pack", {
			context: "anonymous transport continuity",
			project: "continuity-project",
			automatic_context: null,
		});
		const legacyMissingIdentity = await post("/api/pack", {
			context: "anonymous transport continuity",
			project: "continuity-project",
			attempt: { attempt_id: "018f2db4-f9d3-7a22-8d18-000000000003" },
		});
		const explicitBody = (await explicitNull.json()) as { pack_text: string };
		const legacyBody = (await legacyMissingIdentity.json()) as { pack_text: string };

		expect(explicitNull.status).toBe(200);
		expect(legacyMissingIdentity.status).toBe(200);
		expect(explicitBody.pack_text).not.toContain("Anonymous transport summary");
		expect(legacyBody.pack_text).not.toContain("Anonymous transport summary");
	});

	it("keeps named non-OpenCode hook attempts on generic behavior like their local fallbacks", async () => {
		const foreignSessionId = store.getOrCreateSessionForOpencodeSession({
			opencodeSessionId: "host-foreign-hook",
			project: "continuity-project",
		});
		store.remember(
			foreignSessionId,
			"session_summary",
			"Foreign hook summary",
			"hook fallback continuity",
			0.9,
		);

		const responses = await Promise.all(
			["codex", "claude"].map((source, index) =>
				post("/api/pack", {
					context: "hook fallback continuity",
					project: "continuity-project",
					attempt: {
						attempt_id: `018f2db4-f9d3-7a22-8d18-00000000001${index}`,
						source,
						source_session_id: "hook-session-without-mapping",
					},
				}),
			),
		);
		const generic = await post("/api/pack", {
			context: "hook fallback continuity",
			project: "continuity-project",
		});
		const genericBody = (await generic.json()) as { pack_text: string };

		expect(genericBody.pack_text).toContain("Foreign hook summary");
		for (const response of responses) {
			expect(response.status).toBe(200);
			const body = (await response.json()) as { pack_text: string };
			expect(body.pack_text).toBe(genericBody.pack_text);
		}
	});
});

describe("pack transport schema validation", () => {
	useTransportFixture();

	it("keeps null limits on the default path", async () => {
		const builder = vi.spyOn(store, "buildMemoryPackAsync");
		const request = new Request("http://localhost/api/pack", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				context: "null limit compatibility",
				all_projects: true,
				limit: null,
			}),
		});
		const response = await app.request(request);

		expect(response.status).toBe(200);
		expect(builder).toHaveBeenCalledWith(
			"null limit compatibility",
			10,
			null,
			{},
			undefined,
			undefined,
			{ signal: request.signal, usageLockWait: "short", onSources: expect.any(Function) },
		);
		expect(builder.mock.calls[0]?.[6]?.signal).toBe(request.signal);
	});

	it("rejects unknown request fields without weakening nested validation", async () => {
		const unsupported = await post("/api/pack", {
			context: "future pack contract",
			future_field: true,
		});
		expect(unsupported.status).toBe(409);
		expect(await unsupported.json()).toMatchObject({
			error: { code: "viewer_contract_unsupported" },
		});

		const nested = await post("/api/pack", {
			context: "future automatic context",
			automatic_context: {
				source: "opencode",
				host_session_id: "session-702",
				future_field: true,
			},
		});
		expect(nested.status).toBe(400);
		expect(await nested.json()).toEqual({
			error: {
				code: "invalid_request",
				message: "automatic_context contains unsupported field: future_field",
			},
		});
	});

	it("preserves attempt metadata size and path limits", async () => {
		for (const [attempt, message] of [
			[{ attempt_id: "a".repeat(513) }, "ledger metadata field attempt_id is invalid"],
			[
				{ attempt_id: attemptId, source_session_id: "/private/session" },
				"ledger metadata rejects absolute paths in field: source_session_id",
			],
			[{ attempt_id: "a".repeat(17_000) }, "ledger metadata exceeds 16384 bytes"],
		] as const) {
			const response = await post("/api/pack", {
				context: "attempt metadata limits",
				attempt,
			});
			expect(response.status).toBe(400);
			expect(await response.json()).toEqual({
				error: { code: "invalid_request", message },
			});
		}
	});

	it("keeps ledger privacy and unknown-field failures distinct", async () => {
		const sensitive = await post("/api/prompt-pack-ledger", {
			action: "record",
			attempt_id: attemptId,
			prompt: "private prompt",
		});
		expect(sensitive.status).toBe(400);
		expect(await sensitive.json()).toEqual({
			error: {
				code: "invalid_request",
				message: "ledger metadata rejects sensitive field: prompt",
			},
		});

		const unsupported = await post("/api/prompt-pack-ledger", {
			action: "record",
			attempt_id: attemptId,
			future_field: true,
		});
		expect(unsupported.status).toBe(409);
		expect(await unsupported.json()).toMatchObject({
			error: { code: "viewer_contract_unsupported" },
		});
	});
});

describe("automatic recall transport validation", () => {
	useTransportFixture();
	it("records an empty evaluation without delivery and rejects spoofed counts or target mismatch", async () => {
		await pack();
		const payload = {
			action: "recall",
			attempt_id: attemptId,
			automatic_recall: empty,
			evaluation_key: "b".repeat(64),
		};
		expect(
			(
				await post("/api/prompt-pack-ledger", {
					...payload,
					db_path: join(directory, "other.sqlite"),
				})
			).status,
		).toBe(409);
		for (const automatic_recall of [
			{ ...empty, candidateItems: 10 },
			{ ...empty, beforeTokens: 999, afterTokens: 999 },
			{ ...empty, memory_ids: [1] },
		]) {
			expect((await post("/api/prompt-pack-ledger", { ...payload, automatic_recall })).status).toBe(
				400,
			);
		}
		expect((await post("/api/prompt-pack-ledger", payload)).status).toBe(200);
		const stats = await (await app.request("/api/stats")).json();
		expect(stats.automatic_recall).toMatchObject({
			freshEvaluations: 1,
			estimatedTokensAvoided: 0,
		});
		expect(
			store.db
				.prepare("SELECT delivery_status FROM retrieval_attempts WHERE attempt_id = ?")
				.get(attemptId),
		).toEqual({ delivery_status: "not_attempted" });
	});
	it.each(["missing", "invalid", "no_results", "downgrade"])(
		"does not persist measurements for rejected %s delivery",
		async (scenario) => {
			if (scenario !== "no_results") {
				store.remember(
					insertTestSession(store.db),
					"decision",
					"recall candidate",
					"bounded fixture body",
					0.9,
				);
			}
			const response = await pack();
			const payload = {
				action: "delivery",
				attempt_id: attemptId,
				delivery_status: "handed_off",
			};
			if (scenario === "downgrade") {
				expect((await post("/api/prompt-pack-ledger", payload)).status).toBe(200);
			}
			const before = store.db.prepare("SELECT * FROM retrieval_attempts").all();
			let deliveryStatus: string | undefined = "failed";
			if (scenario === "missing") deliveryStatus = undefined;
			if (scenario === "invalid") deliveryStatus = "invalid";
			const rejected = await post("/api/prompt-pack-ledger", {
				...payload,
				delivery_status: deliveryStatus,
				evaluation_key: "d".repeat(64),
				automatic_recall: {
					...empty,
					candidateItems: response.metrics.total_items,
					duplicatesOmitted: response.metrics.total_items,
					beforeTokens:
						scenario === "no_results"
							? 0
							: Math.ceil(`[codemem context]\n${response.pack_text}`.length / 4),
				},
			});
			expect(rejected.status).toBe(400);
			expect(store.db.prepare("SELECT * FROM retrieval_attempts").all()).toEqual(before);
			const stats = await (await app.request("/api/stats")).json();
			expect(stats.automatic_recall).toMatchObject({
				freshEvaluations: 0,
				estimatedTokensAvoided: 0,
			});
		},
	);
});
describe("automatic recall delivery validation", () => {
	useTransportFixture();
	it("keeps delivery validation authoritative when diagnostics fail", async () => {
		store.remember(
			insertTestSession(store.db),
			"decision",
			"recall candidate",
			"bounded fixture body",
			0.9,
		);
		await pack();
		const invalidDiagnostic = {
			action: "delivery",
			attempt_id: attemptId,
			delivery_status: "handed_off",
			automatic_recall: { ...empty, private_field: "rejected" },
			evaluation_key: "c".repeat(64),
		};
		expect((await post("/api/prompt-pack-ledger", invalidDiagnostic)).status).toBe(200);
		expect(
			store.db
				.prepare("SELECT delivery_status FROM retrieval_attempts WHERE attempt_id = ?")
				.get(attemptId),
		).toEqual({ delivery_status: "handed_off" });
		expect(
			(await post("/api/prompt-pack-ledger", { ...invalidDiagnostic, delivery_status: "invalid" }))
				.status,
		).toBe(400);
		expect(
			(
				await post("/api/prompt-pack-ledger", {
					...invalidDiagnostic,
					db_path: join(directory, "other.sqlite"),
				})
			).status,
		).toBe(409);

		const secondAttempt = "018f2db4-f9d3-7a22-8d18-000000000002";
		await pack(secondAttempt);
		store.db.exec("ALTER TABLE retrieval_attempts DROP COLUMN automatic_recall_json");
		expect(
			(
				await post("/api/prompt-pack-ledger", {
					...invalidDiagnostic,
					attempt_id: secondAttempt,
					automatic_recall: empty,
				})
			).status,
		).toBe(200);
		expect(
			store.db
				.prepare("SELECT delivery_status FROM retrieval_attempts WHERE attempt_id = ?")
				.get(secondAttempt),
		).toEqual({ delivery_status: "handed_off" });
	});
});

it("retains manual Continue browsing through the current Viewer route", () =>
	verifyViewerIncident({ automatic: false }));

it("leaves automatic Continue empty in the current Viewer route", () =>
	verifyViewerIncident({ automatic: true }));

it("retrieves explicit Quartz control with the same automatic Viewer gates", () =>
	verifyViewerIncident({ automatic: true, explicit: true }));

async function verifyViewerIncident({
	automatic,
	explicit = false,
}: {
	automatic: boolean;
	explicit?: boolean;
}) {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date(fixture.clock));
	const store = new MemoryStore(":memory:");
	try {
		// Arrange
		seedRecallFixture(store);
		const app = new Hono().route(
			"/",
			packTransportRoutes(() => store),
		);

		// Act
		const response = await app.request("/api/pack", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				context: explicit ? fixture.explicit_control_query : fixture.query,
				project: fixture.project,
				limit: fixture.limit,
				token_budget: fixture.core_token_budget,
				...(automatic
					? {
							automatic_context: {
								source: "opencode",
								host_session_id: fixture.requester_host_session_id,
							},
						}
					: {}),
			}),
		});
		const body = (await response.json()) as {
			pack_text: string;
			item_ids: number[];
			metrics: { mode: string };
		};

		// Assert
		expect(response.status).toBe(200);
		expect(body.metrics.mode).toBe(explicit ? "recall" : "default");
		if (automatic && !explicit) expect(body.item_ids).toEqual([]);
		else expect(body.pack_text).toContain("QUARTZ_DURABLE_FACT");
		if (!automatic) {
			expect(body.pack_text).toContain("ORCHID_UNRELATED_CONTINUITY");
			return;
		}
		const gold = explicit ? fixture.gold.explicit_control : fixture.gold.generic_continue;
		for (const key of explicit ? gold.required_keys : []) {
			const memory = fixture.sessions
				.flatMap((session) => session.memories)
				.find((item) => item.key === key);
			expect(body.pack_text).toContain(memory?.body);
		}
		for (const key of gold.forbidden_keys) {
			const memory = fixture.sessions
				.flatMap((session) => session.memories)
				.find((item) => item.key === key);
			expect(body.pack_text).not.toContain(memory?.body);
		}
		expect(body.pack_text).not.toContain("ORCHID_UNRELATED_CONTINUITY");
	} finally {
		store.close();
		vi.useRealTimers();
	}
}
