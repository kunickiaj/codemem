import { afterEach, expect, it, vi } from "vitest";
import { syncScopedChannelOnce } from "../../core/src/sync-channel-pass.js";
import {
	readPeerSyncActivity,
	recordSyncTransferObservation,
} from "../../core/src/sync-transfer-activity.js";
import { bytes, SCOPE } from "./sync-channel-dispatch-test-fixtures.js";
import { passFixture } from "./sync-channel-pass-test-fixtures.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

async function fixture() {
	const f = await passFixture();
	cleanups.push(f.cleanup);
	const peer = f.remote.localDeviceId;
	const activity = () => readPeerSyncActivity(f.client.db, [peer]).get(peer);
	const pass = (servedScopeIds: string[] = [SCOPE]) =>
		syncScopedChannelOnce({ ...f.options, servedScopeIds });
	const failPulls = () => {
		f.control.afterDispatch = (request, response) =>
			new URL(request.url).pathname === "/v1/ops"
				? { status: 500, bodyBytes: bytes({ error: "controlled_failure" }) }
				: response;
	};
	return { ...f, peer, activity, pass, failPulls };
}

it("clears a receive error over the relay once the failed Space pulls again", async () => {
	const f = await fixture();
	recordSyncTransferObservation(f.client.db, f.peer, "receive", {
		errorCode: "apply_failed",
		scopeId: SCOPE,
	});

	expect(await f.pass([SCOPE, "other-space"])).toMatchObject({ ok: true });

	expect(f.activity()?.receive.errorCode).toBeNull();
});

it("keeps an older receive error while another served Space has not completed", async () => {
	const f = await fixture();
	recordSyncTransferObservation(f.client.db, f.peer, "receive", { errorCode: "apply_failed" });

	await f.pass([SCOPE, "other-space"]);
	expect(f.activity()?.receive.errorCode).toBe("apply_failed");

	await f.pass([SCOPE]);
	expect(f.activity()?.receive.errorCode).toBeNull();
});

it("records the Space of a failed apply, so that Space's next pull clears it", async () => {
	const f = await fixture();
	await f.pass();
	f.seed("remote", "unreadable");
	f.control.afterDispatch = (request, response) => {
		if (new URL(request.url).pathname !== "/v1/ops") return response;
		const page = JSON.parse(Buffer.from(response.bodyBytes).toString("utf8"));
		for (const op of page.ops) op.payload_json = "{";
		return { ...response, bodyBytes: bytes(page) };
	};
	expect(await f.pass()).toMatchObject({ ok: false });
	const failed = f.activity()?.receive.errorCode;
	expect(failed).toMatch(/^(apply_failed|scope_rejected)$/);
	expect(
		f.client.db
			.prepare(
				"SELECT scope_id, error_code FROM sync_transfer_scope_pulls WHERE error_code IS NOT NULL",
			)
			.all(),
	).toEqual([{ scope_id: SCOPE, error_code: failed }]);
	f.control.afterDispatch = undefined;

	expect(await f.pass([SCOPE, "other-space"])).toMatchObject({ ok: true });

	expect(f.activity()?.receive.errorCode).toBeNull();
});

it("counts a pass with nothing to send as a send check, keeping a stored send error", async () => {
	const f = await fixture();
	const old = new Date(Date.now() - 3_600_000);
	recordSyncTransferObservation(f.client.db, f.peer, "send", {
		errorCode: "exchange_failed",
		now: old,
	});

	await f.pass();

	expect(f.activity()?.send).toMatchObject({ errorCode: "exchange_failed" });
	expect(Date.parse(f.activity()?.send.lastSuccessAt ?? "")).toBeGreaterThan(old.getTime());
});

it("records no send check while changes still wait to be sent", async () => {
	const f = await fixture();
	f.seed("client", "waiting");
	f.control.afterDispatch = (request, response) =>
		request.method === "POST"
			? { status: 500, bodyBytes: bytes({ error: "controlled_failure" }) }
			: response;

	await f.pass();

	expect(f.activity()?.send.lastSuccessAt).toBeNull();
});
