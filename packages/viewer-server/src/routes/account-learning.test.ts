import { Hono } from "hono";
import { expect, it, vi } from "vitest";
import { createAccountGuard } from "../account/guard.js";
import { viewerAuthorityGuard } from "../viewer-authority.js";
import { accountLearningRoutes } from "./account-learning.js";

const host = "127.0.0.1:7337";
const origin = `http://${host}`;
const endpoint = `${origin}/api/account/learning`;
const displayRevision = "a".repeat(64);
const decide = {
	kind: "decide",
	displayRevision,
	expectedVersion: 0,
	requestToken: "b".repeat(64),
	decision: { action: "approve" },
};

async function fixture() {
	const listener = { host: "127.0.0.1", port: 7337, address: "127.0.0.1" };
	const authority = { getListenerAddress: vi.fn((): typeof listener | null => listener) };
	const account = createAccountGuard({ getListenerAddress: () => listener });
	const dispatch = vi.fn<Parameters<typeof accountLearningRoutes>[1]>(() => ({
		items: [],
		next: null,
	}));
	const app = new Hono();
	app.use("*", account.middleware);
	app.use("*", viewerAuthorityGuard(authority));
	app.route("/", account.routes);
	app.route("/", accountLearningRoutes(authority, dispatch));
	const session = await app.request(`${origin}/api/account/session`, { headers: { host } });
	const headers = new Headers({
		host,
		origin,
		"Content-Type": "application/json",
		"X-Codemem-Account-Csrf": (await session.json()).csrfToken,
	});
	const post = (body: string) => app.request(endpoint, { method: "POST", headers, body });
	const submit = (operation: unknown, overrides = {}) =>
		post(JSON.stringify({ repositoryIdentity: "fixture", operation, ...overrides }));
	return { app, post, submit, headers, dispatch, authority, listener };
}

it.each([
	{ kind: "list" },
	{ kind: "detail", displayRevision },
	decide,
	{ ...decide, decision: { action: "dismiss" } },
	{ ...decide, decision: { action: "undo" } },
	{ ...decide, decision: { action: "correct", correction: "Use the project wrapper." } },
	{ ...decide, decision: { action: "narrow", scope: { branch: "maintenance" } } },
	{ ...decide, decision: { action: "snooze", snoozeUntilMs: 42 } },
])("forwards only the validated local review operation %#", async (operation) => {
	const { submit, dispatch } = await fixture();
	const response = await submit(operation);
	expect(response.status).toBe(200);
	expect(response.headers.get("Cache-Control")).toBe("no-store");
	expect(await response.json()).toEqual({ items: [], next: null });
	expect(dispatch).toHaveBeenCalledWith({ repositoryIdentity: "fixture", operation });
});

it("requires local owner controls for exact-turn reviews and rejects capture inputs", async () => {
	const { headers, post, submit, dispatch, authority, listener } = await fixture();
	const turn = { kind: "listTurn", sessionId: "session", messageId: "message" };
	const send = (operation: unknown) => post(JSON.stringify({ operation }));
	expect((await submit(turn)).status).toBe(400);
	for (const change of [
		{ sessionId: " " },
		{ messageId: "" },
		{ location: "other" },
		{ kind: "capture" },
		{ attemptId: "fake" },
		{ owner: "other" },
	]) {
		expect((await send({ ...turn, ...change })).status).toBe(400);
	}
	const rate = {
		...turn,
		kind: "rateTurn",
		target: crypto.randomUUID(),
		version: 0,
		action: "wrong",
	};
	for (const change of [
		{ action: "approve" },
		{ version: -1 },
		{ correction: " " },
		{ correction: "x".repeat(2001) },
		{ claim: "fake" },
	]) {
		expect((await send({ ...rate, ...change })).status).toBe(400);
	}
	authority.getListenerAddress
		.mockReturnValueOnce(listener)
		.mockReturnValueOnce({ ...listener, address: "0.0.0.0" });
	expect((await send(turn)).status).toBe(403);
	headers.set("Origin", "https://example.invalid");
	expect((await send(rate)).status).toBe(403);
	headers.set("Origin", origin);
	headers.delete("X-Codemem-Account-Csrf");
	expect((await send(rate)).status).toBe(403);
	expect(dispatch).not.toHaveBeenCalled();
});

it("requires a local account request and strict scope for passage confirmations", async () => {
	const { headers, submit, dispatch, authority, listener } = await fixture();
	const operation = {
		kind: "confirmPassage",
		memoryId: 1,
		memoryRev: 2,
		conditions: { taskKey: "build", tool: "wrapper", toolVersion: "2" },
		change: { action: "undo" },
		previewToken: displayRevision,
	};
	expect((await submit({ ...operation, previewToken: undefined })).status).toBe(400);
	expect(
		(await submit({ ...operation, conditions: { ...operation.conditions, toolVersion: " " } }))
			.status,
	).toBe(400);
	expect((await submit({ ...operation, change: { action: "undo", remove: "other" } })).status).toBe(
		400,
	);
	authority.getListenerAddress
		.mockReturnValueOnce(listener)
		.mockReturnValueOnce({ ...listener, address: "0.0.0.0" });
	expect((await submit(operation)).status).toBe(403);
	headers.set("Origin", "https://example.invalid");
	expect((await submit(operation)).status).toBe(403);
	headers.set("Origin", origin);
	headers.delete("X-Codemem-Account-Csrf");
	expect((await submit(operation)).status).toBe(403);
	expect(dispatch).not.toHaveBeenCalled();
});

it("rejects foreign sites and invalid CSRF before reading or deciding", async () => {
	const { headers, submit, dispatch } = await fixture();
	headers.set("Origin", "https://example.invalid");
	expect((await submit(decide)).status).toBe(403);
	headers.delete("Origin");
	expect((await submit(decide)).status).toBe(403);
	headers.set("Origin", origin);
	headers.delete("X-Codemem-Account-Csrf");
	expect((await submit({ kind: "list" })).status).toBe(403);
	expect(dispatch).not.toHaveBeenCalled();
});

it.each(["before", "after"])("checks the bound address %s reading the body", async (when) => {
	const { authority, listener, headers, dispatch } = await fixture();
	const app = accountLearningRoutes(authority, dispatch);
	const body = JSON.stringify({ repositoryIdentity: "fixture", operation: decide });
	const request = new Request(endpoint, { method: "POST", headers, body });
	authority.getListenerAddress.mockImplementation(() =>
		when === "before" || request.bodyUsed ? { ...listener, address: "0.0.0.0" } : listener,
	);
	expect((await app.fetch(request)).status).toBe(403);
	expect(request.bodyUsed).toBe(when === "after");
	expect(dispatch).not.toHaveBeenCalled();
});

it("rejects queries, non-JSON bodies and aborted requests before dispatch", async () => {
	const { app, headers, dispatch } = await fixture();
	const body = JSON.stringify({ repositoryIdentity: "fixture", operation: decide });
	const init = { method: "POST", headers, body };
	expect((await app.request(`${endpoint}?after=1`, init)).status).toBe(400);
	expect((await app.request(endpoint, { ...init, signal: AbortSignal.abort() })).status).toBe(400);
	headers.set("Content-Type", "text/plain");
	expect((await app.request(endpoint, init)).status).toBe(400);
	expect(dispatch).not.toHaveBeenCalled();
});

it("gates preference requests through the same account guard without project or delivery authority", async () => {
	const { post, dispatch, headers } = await fixture();
	const operation = {
		kind: "setPreference",
		ownerBinding: displayRevision,
		channel: "notice",
		enabled: true,
	};
	const body = { operation };
	for (const invalid of [
		{ ...body, repositoryIdentity: "project-target" },
		{ ...body, owner: "someone-else" },
		{ operation: { ...operation, ownerBinding: undefined } },
		{ operation: { ...operation, channel: "all" } },
		{ operation: { ...operation, kind: "reserve" } },
	])
		expect((await post(JSON.stringify(invalid))).status).toBe(400);
	expect(dispatch).not.toHaveBeenCalled();
	const accepted = await post(JSON.stringify(body));
	expect(accepted.status).toBe(200);
	expect(accepted.headers.get("Cache-Control")).toBe("no-store");
	expect(dispatch).toHaveBeenCalledExactlyOnceWith(body);
	headers.delete("X-Codemem-Account-Csrf");
	expect((await post(JSON.stringify(body))).status).toBe(403);
	expect(dispatch).toHaveBeenCalledTimes(1);
});

it("preserves long Git directory identities across review operations", async () => {
	const { submit, dispatch } = await fixture();
	const repositoryIdentity = `/${"project/".repeat(40)}.git`;
	for (const operation of [{ kind: "list" }, { kind: "detail", displayRevision }, decide]) {
		expect((await submit(operation, { repositoryIdentity })).status).toBe(200);
		expect(dispatch).toHaveBeenLastCalledWith({ repositoryIdentity, operation });
	}
});

it("limits passage confirmations to 40 KiB including the serialized opening text", async () => {
	const { post, dispatch } = await fixture();
	const operation = {
		kind: "confirmPassage",
		memoryId: 1,
		memoryRev: 2,
		previewToken: displayRevision,
		conditions: { taskKey: "build", tool: "wrapper", toolVersion: "2" },
		change: { action: "suppress", remove: "界".repeat(4096) },
	};
	const body = JSON.stringify({ repositoryIdentity: "fixture", operation });
	const atLimit = body + " ".repeat(40 * 1024 - Buffer.byteLength(body));
	expect((await post(atLimit)).status).toBe(200);
	expect((await post(`${atLimit} `)).status).toBe(400);
	expect(dispatch).toHaveBeenCalledTimes(1);
});

it("limits valid review requests to 8192 bytes", async () => {
	const { post, dispatch } = await fixture();
	const json = JSON.stringify({ repositoryIdentity: "fixture", operation: decide });
	expect((await post(json.padEnd(8192))).status).toBe(200);
	expect((await post(json.padEnd(8193))).status).toBe(400);
	expect(dispatch).toHaveBeenCalledTimes(1);
});

it("rejects client authority, missing revisions and invalid actions", async () => {
	const { submit, dispatch } = await fixture();
	expect((await submit(decide, { owner: "other" })).status).toBe(400);
	for (const operation of [
		{ ...decide, expectedVersion: -1 },
		{ ...decide, displayRevision: undefined },
		{ ...decide, requestToken: "invalid" },
		{ ...decide, decision: { action: "approve", writeFile: true } },
		{ ...decide, decision: { action: "narrow", scope: {} } },
		{ ...decide, decision: { action: "narrow", scope: { projectKey: "other" } } },
		{ ...decide, decision: { action: "correct", correction: " " } },
	])
		expect((await submit(operation)).status).toBe(400);
	expect(dispatch).not.toHaveBeenCalled();
});

it("returns no evidence or counts for inaccessible revisions or service failures", async () => {
	const { dispatch, submit } = await fixture();
	dispatch.mockReturnValueOnce(null).mockImplementationOnce(() => {
		throw new Error("private source text");
	});
	const stale = await submit(decide);
	expect(stale.status).toBe(409);
	expect(await stale.json()).toEqual({ error: "learning_review_unavailable" });
	const failed = await submit({ kind: "list" });
	expect(failed.status).toBe(500);
	expect(await failed.json()).toEqual({ error: "learning_review_failed" });
});
