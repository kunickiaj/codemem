import { describe, expect, it } from "vitest";
import {
	type FirstTimeJoinAccess,
	firstTimeJoinAccess,
} from "./coordinator-first-time-invitation-join-access.js";

const DEVICE = "device-new";
const gained = { gains: [DEVICE], unchanged: [] };
const kept = { gains: [], unchanged: ["device-other", DEVICE] };
const others = { gains: [], unchanged: ["device-other"] };

describe("what a first-time invitation's plan gives the claimed device", () => {
	it.each<[FirstTimeJoinAccess, string, object[]]>([
		["all", "person_all_devices", [gained, kept]],
		["some", "person_all_devices", [gained, others]],
		["waiting", "person_all_devices", [others]],
		["waiting", "reviewed_allowlist", [others]],
		["waiting", "reviewed_allowlist", []],
		["none", "person_all_devices", []],
	])("is %s in a Team with %s", (access, deviceMode, spaces) => {
		const plan = { spaces, contents: { deviceMode } } as never;
		expect(firstTimeJoinAccess({ plan }, DEVICE)).toBe(access);
	});
});

describe("what a first-time Space invitation's plan gives the claimed device", () => {
	it.each<[FirstTimeJoinAccess, string, object]>([
		["all", "gains it", gained],
		["all", "already has it", kept],
		["waiting", "doesn't take it", others],
	])("is %s when the Space %s", (access, _name, plan) => {
		expect(firstTimeJoinAccess({ plan } as never, DEVICE)).toBe(access);
	});
});
