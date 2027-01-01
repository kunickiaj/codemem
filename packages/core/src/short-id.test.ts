import { expect, it } from "vitest";
import { shortId, shortPersonId } from "./short-id.js";

const UUID = "5f0c11d2-a9b4-4c1e-8f7a-2d3e4f5a6b7c";

it.each([
	["somebody who joined by email", "identity-invited-5f0c11d2a9b44c1e8f7a2d3e4f5a6b7c", "5f0c11d2"],
	["an older ID", `identity-${UUID}`, "5f0c11d2"],
	["somebody who joined with a Team link", "identity:Zx3-_kQ9vB2mN7pL4sT1wYc8", "Zx3-_kQ9"],
	["a device's own person", `local:${UUID}`, "5f0c11d2"],
	["an ID that a person chose", "ada", "ada"],
	["nothing but the common start", "identity-", "identity"],
])("leaves out the common start for %s", (_who, id, short) => {
	expect(shortPersonId(id, [id, "identity-invited-0000", "local:1111", "identity:2222"])).toBe(
		short,
	);
});

it("tells two people with the same form of ID apart", () => {
	const all = [`identity-invited-${"5e".repeat(16)}`, `identity-invited-${"7a".repeat(16)}`];
	expect(all.map((id) => shortPersonId(id, all))).toEqual(["5e5e5e5e", "7a7a7a7a"]);
});

it("shows more when two people's own parts start alike, whatever comes before them", () => {
	const all = ["identity-invited-5f0c11d2a9", "local:5f0c11d2ff"];
	expect(all.map((id) => shortPersonId(id, all))).toEqual(["5f0c11d2a", "5f0c11d2f"]);
});

it("shows the whole ID when only the common start differs", () => {
	const all = [`identity-${UUID}`, `local:${UUID}`];
	expect(all.map((id) => shortPersonId(id, all))).toEqual(all);
});

it("keeps the start of any other ID", () => {
	expect(shortId("identity-laptop", ["identity-laptop"])).toBe("identity");
	expect(shortId("device-laptop", ["device-laptop", "device-lamp"])).toBe("device-lap");
});
