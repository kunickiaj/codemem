import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { originGuard, preflightHandler } from "./middleware.js";

const VIEWER = "http://127.0.0.1:38888";

function app() {
	const hono = new Hono();
	hono.use("*", preflightHandler());
	hono.use("*", originGuard({ unsafeGetPathPrefixes: ["/api/side-effect"] }));
	hono.all("*", (c) => c.json({ ok: true }));
	return hono;
}

/** A request the way a browser or a CLI sends it to the viewer at 127.0.0.1:38888. */
function send(method: string, headers: Record<string, string> = {}, path = "/api/thing") {
	return app().request(`${VIEWER}${path}`, {
		method,
		headers: { Host: "127.0.0.1:38888", ...headers },
	});
}

describe("originGuard", () => {
	it("accepts a mutation from the viewer's own page", async () => {
		const response = await send("POST", { Origin: VIEWER });

		expect(response.status).toBe(200);
		expect(response.headers.get("Access-Control-Allow-Origin")).toBe(VIEWER);
	});

	it.each([
		["another localhost port", "http://127.0.0.1:5173"],
		["another loopback name on the same port", "http://localhost:38888"],
		["a loopback origin without a port", "http://127.0.0.1"],
		["a remote site", "https://evil.example"],
		["a remote site that names the viewer's port", "http://evil.example:38888"],
		["a value that is not a URL", "null"],
	])("refuses a mutation from %s", async (_name, origin) => {
		const response = await send("POST", { Origin: origin });

		expect(response.status).toBe(403);
		expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
	});

	it.each(["DELETE", "PATCH", "PUT"])("refuses %s from another localhost port", async (method) => {
		expect((await send(method, { Origin: "http://localhost:5173" })).status).toBe(403);
	});

	it("accepts a mutation with no browser headers, as a CLI sends it", async () => {
		expect((await send("POST")).status).toBe(200);
	});

	it.each([
		["a cross-site fetch", { "Sec-Fetch-Site": "cross-site" }],
		[
			"a fetch from another localhost port, which is the same site",
			{ "Sec-Fetch-Site": "same-site" },
		],
		["a Referer on another localhost port", { Referer: "http://127.0.0.1:5173/page" }],
		["a remote Referer", { Referer: "https://evil.example/page" }],
	])("refuses a mutation without an Origin that carries %s", async (_name, headers) => {
		expect((await send("POST", headers)).status).toBe(403);
	});

	it.each([
		["a same-origin fetch", { "Sec-Fetch-Site": "same-origin" }],
		["the viewer's own Referer", { Referer: `${VIEWER}/` }],
	])("accepts a mutation without an Origin that carries %s", async (_name, headers) => {
		expect((await send("POST", headers)).status).toBe(200);
	});

	it("lets another origin send a read and gives it no way to read the answer", async () => {
		const response = await send("GET", { Origin: "http://127.0.0.1:5173" });

		expect(response.status).toBe(200);
		expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
	});

	it("refuses a read with side effects from another localhost port", async () => {
		const response = await send("GET", { Origin: "http://127.0.0.1:5173" }, "/api/side-effect/run");

		expect(response.status).toBe(403);
	});

	it("judges the origin by the host the request names, whatever port was forwarded", async () => {
		const forwarded = await app().request("http://localhost:48888/api/thing", {
			method: "POST",
			headers: { Host: "localhost:48888", Origin: "http://localhost:48888" },
		});

		expect(forwarded.status).toBe(200);
	});
});

describe("preflightHandler", () => {
	it("answers a preflight from another localhost port without allowing it", async () => {
		const response = await send("OPTIONS", {
			Origin: "http://127.0.0.1:5173",
			"Access-Control-Request-Method": "POST",
		});

		expect(response.status).toBe(204);
		expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
		expect(response.headers.get("Access-Control-Allow-Methods")).toBeNull();
	});

	it("allows a preflight from the viewer's own origin", async () => {
		const response = await send("OPTIONS", { Origin: VIEWER });

		expect(response.headers.get("Access-Control-Allow-Origin")).toBe(VIEWER);
	});
});
