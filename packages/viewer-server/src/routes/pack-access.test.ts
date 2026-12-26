/* A pack isn't sent when access to one of its memories ends while its use is recorded. */
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type DeniableStore,
	onPrepare,
	openDeniableStore,
} from "../../../core/src/space-denial-test-fixtures.js";
import { onResponseText, workSinceLastCheck } from "../../../core/src/turn-test-fixtures.js";
import { createApp } from "../index.js";

const ORIGIN = "http://127.0.0.1:38888";
let dir: string;
let fixture: DeniableStore;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-pack-access-"));
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	fixture = await openDeniableStore(dir);
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	fixture.store.close();
	rmSync(dir, { recursive: true, force: true });
});

it("answers with an error, and the next pack leaves the memory out", async () => {
	const { store, spaces, deny } = fixture;
	// The session doesn't tell its Project any more once one of its memories is withheld.
	store.db.exec("UPDATE memory_items SET project = 'mixed-domain-fixture'");
	const app = createApp({ storeFactory: () => store });
	const profile = await (await app.request(`${ORIGIN}/api/prompt-pack-profile`)).json();
	const ask = () =>
		app.request(`${ORIGIN}/api/pack`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Origin: ORIGIN },
			body: JSON.stringify({
				context: spaces.query,
				project: "mixed-domain-fixture",
				db_path: store.dbPath,
				identity_target: profile.identity_target,
				attempt: {
					attempt_id: randomUUID(),
					started_at: "2026-04-01T00:00:00.000Z",
					source: "fixture",
				},
			}),
		});
	const before = await ask();
	expect(before.status).toBe(200);
	expect((await before.json()).item_ids).toContain(spaces.unauthorizedId);

	const denied = onPrepare("INSERT INTO retrieval_attempts", (db) => deny(undefined, db));
	const during = await ask();
	expect(denied()).toBe(true);
	expect(during.status).toBe(500);
	expect(await during.text()).not.toContain(spaces.unauthorizedTitle);

	const { item_ids } = await (await ask()).json();
	expect(item_ids).toContain(spaces.authorizedId);
	expect(item_ids).not.toContain(spaces.unauthorizedId);
});

it.each([
	["POST", "/api/pack"],
	["GET", "/api/pack"],
	["POST", "/api/pack/trace"],
])("writes the response of %s %s in the turn of the last check", async (method, path) => {
	const { store, spaces } = fixture;
	store.db.exec("UPDATE memory_items SET project = 'mixed-domain-fixture'");
	const server = serve({
		fetch: createApp({ storeFactory: () => store }).fetch,
		hostname: "127.0.0.1",
		port: 0,
	});
	await new Promise((resolve) => server.once("listening", resolve));
	const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	try {
		const profile = await (await fetch(`${origin}/api/prompt-pack-profile`)).json();
		const turn = workSinceLastCheck(store);
		const otherWork: number[] = [];
		onResponseText((text) => {
			if (text.includes(spaces.unauthorizedTitle)) otherWork.push(turn.otherWork);
		});
		const response =
			method === "GET"
				? await fetch(`${origin}${path}?context=${encodeURIComponent(spaces.query)}`)
				: await fetch(`${origin}${path}`, {
						method,
						headers: { "Content-Type": "application/json", Origin: origin },
						body: JSON.stringify({
							context: spaces.query,
							project: "mixed-domain-fixture",
							db_path: store.dbPath,
							identity_target: profile.identity_target,
						}),
					});
		expect(response.status).toBe(200);
		expect(await response.text()).toContain(spaces.unauthorizedTitle);
		expect(turn.checks).toBeGreaterThan(0);
		expect(otherWork).toEqual([0]);
	} finally {
		(server as Server).closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
	}
});
