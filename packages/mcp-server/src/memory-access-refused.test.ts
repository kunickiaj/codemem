/* Forget over MCP while a coordinator group refuses this device. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	openSamePersonDevices,
	returnCopy,
	type SamePersonDevices,
	storedState,
} from "../../core/src/memory-sharing-test-fixtures.js";
import { refuseDevice } from "../../core/src/space-denial-test-fixtures.js";
import { forgetMemoryForMcp } from "./memory-access.js";

// These tests share through a coordinator and set up only what they check of it.
vi.mock("../../core/src/coordinator-settings.js", () => ({ coordinatorGap: () => null }));

const GROUP = { coordinatorId: "server-a", groupId: "group-a" };
let devices: SamePersonDevices;

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	devices = await openSamePersonDevices();
	vi.setSystemTime(Date.now() + 1000);
});

afterEach(() => {
	devices.close();
	vi.restoreAllMocks();
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

it("forgets a memory that was created here and is still shown", () => {
	const { author, authoredId } = devices;
	refuseDevice(author, GROUP);
	expect(forgetMemoryForMcp(author, authoredId, { kind: "decision" })).toBe(false);
	expect(forgetMemoryForMcp(author, authoredId, { kind: "discovery" })).toBe(true);
});

it("doesn't forget one that a refusal hides right before the change", () => {
	const { author, authoredId } = devices;
	returnCopy(devices);
	const forget = author.forgetForUser.bind(author);
	let written: unknown;
	vi.spyOn(author, "forgetForUser").mockImplementation((...args) => {
		refuseDevice(author, GROUP);
		written = storedState(author).written;
		return forget(...args);
	});
	expect(forgetMemoryForMcp(author, authoredId)).toBe(false);
	expect(storedState(author).written).toBe(written);
});

it.each([
	["without filters", undefined],
	["with filters that match", { kind: "discovery" }],
])("forgets an active memory that has a deletion time, %s", (_name, filters) => {
	const { author, authoredId } = devices;
	author.db
		.prepare("UPDATE memory_items SET deleted_at = '2027-01-01T00:00:00Z' WHERE id = ?")
		.run(authoredId);

	expect(forgetMemoryForMcp(author, authoredId, filters)).toBe(true);
});

it("doesn't forget through filters one without a creation date", () => {
	const { author, authoredId } = devices;
	author.db.prepare("UPDATE memory_items SET created_at = '' WHERE id = ?").run(authoredId);

	expect(forgetMemoryForMcp(author, authoredId, { kind: "discovery" })).toBe(false);
});
