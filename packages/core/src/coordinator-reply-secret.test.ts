import { afterEach, describe, expect, it, vi } from "vitest";
import { RemoteCoordinatorRequestError } from "./coordinator-actions.js";
import { requestJson } from "./sync-http-client.js";

const SECRET = "fixture-reply-secret-value";
const URL = "https://coordinator.example.test/v1/admin/groups";

vi.mock("./coordinator-admin-secret-binding.js", async (original) => ({
	...(await original<typeof import("./coordinator-admin-secret-binding.js")>()),
	assertAdminSecretAddress: () => {},
}));

function answer(body: string, secret = SECRET) {
	vi.stubGlobal("fetch", async () => new Response(body));
	return requestJson("GET", URL, { headers: { "X-Codemem-Coordinator-Admin": secret } });
}

afterEach(() => vi.unstubAllGlobals());

describe("a coordinator reply that repeats the admin secret", () => {
	it("loses it from codes, fields, lists and names", async () => {
		const [, body] = await answer(
			JSON.stringify({
				error: `refused_${SECRET}`,
				items: [{ label: `Space ${SECRET}` }, SECRET],
				[SECRET]: 3,
			}),
		);

		expect(JSON.stringify(body)).not.toContain(SECRET);
		expect(body).toEqual({
			error: "refused_[admin secret removed]",
			items: [{ label: "Space [admin secret removed]" }, "[admin secret removed]"],
			"[admin secret removed]": 3,
		});
	});

	it("loses it from a reply that isn't JSON, also where the text is cut", async () => {
		const [, body] = await answer(`${"x".repeat(230)}${SECRET} and more`);

		expect(String(body?.error)).not.toContain(SECRET.slice(0, 8));
	});

	it("leaves a reply alone for a value too short to tell apart", async () => {
		const [, body] = await answer(JSON.stringify({ group_id: "team" }), "team");

		expect(body).toEqual({ group_id: "team" });
	});
});

describe("the code of a refused request", () => {
	it.each([
		["group_not_found", "group_not_found"],
		["non_json_response: <html>token</html>", "non_json_response"],
		["refused_[admin secret removed]", "unrecognized_reply"],
		["Anything the coordinator wrote", "unrecognized_reply"],
	])("reads %s as %s", (reply, code) => {
		const error = new RemoteCoordinatorRequestError(400, reply);

		expect(error.code).toBe(code);
		expect(error.message).toBe(`Remote coordinator request failed (400): ${code}`);
	});
});
