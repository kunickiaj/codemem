import { beforeEach, describe, expect, it } from "vitest";
import { MACHINE_PRESENTATION_LABEL_FIXTURES } from "../../../lib/identity-presentation";
import { state } from "../../../lib/state";
import {
	authorChipVariant,
	authorLabel,
	deviceLabel,
	isOwnedBySelf,
	itemTags,
	originSourceLabel,
	uncheckedAuthorsText,
} from "./helpers";

beforeEach(() => {
	state.viewerActorId = null;
});

describe("itemTags", () => {
	it("uses persisted tags_text when the legacy tags field is absent", () => {
		expect(itemTags({ tags_text: "release-hotfix searchable-tag" })).toEqual([
			"release-hotfix",
			"searchable-tag",
		]);
	});

	it("prefers an explicit tags field when both shapes are present", () => {
		expect(itemTags({ tags: ["legacy"], tags_text: "persisted" })).toEqual(["legacy"]);
	});
});

describe("Feed identity labels", () => {
	it("takes whose memory it is from the server alone", () => {
		state.viewerActorId = "actor-local";
		const item = { actor_id: "actor-local", origin_device_id: "device-local" };

		for (const owned_by_self of [undefined, false]) {
			expect(isOwnedBySelf({ ...item, owned_by_self })).toBe(false);
			expect(authorLabel({ ...item, owned_by_self })).toBe("Teammate");
		}
		expect(isOwnedBySelf({ ...item, owned_by_self: true })).toBe(true);
		expect(authorLabel({ ...item, owned_by_self: true })).toBe("You");
		expect(deviceLabel({ ...item, owned_by_self: true })).toBe("");
	});

	it("prefers resolved actor and device labels", () => {
		const item = {
			actor_id: "local:0ea043cc-c61c-427d-8b77-572331b9855c",
			origin_device_id: "0ea043cc-c61c-427d-8b77-572331b9855c",
			resolved_actor_display_name: "Ada Lovelace",
			resolved_device_display_name: "Ada's MacBook",
		};

		expect(authorLabel(item)).toBe("Ada Lovelace");
		expect(deviceLabel(item)).toBe("Device Ada's MacBook");
	});

	it("uses neutral labels for unresolved legacy provenance", () => {
		const item = {
			actor_display_name: "local:0ea043cc-c61c-427d-8b77-572331b9855c",
			actor_id: "local:0ea043cc-c61c-427d-8b77-572331b9855c",
			origin_device_id: "0ea043cc-c61c-427d-8b77-572331b9855c",
			resolved_actor_display_name: "local:0ea043cc-c61c-427d-8b77-572331b9855c",
			resolved_device_display_name: "0ea043cc-c61c-427d-8b77-572331b9855c",
		};

		expect(authorLabel(item)).toBe("Teammate");
		expect(deviceLabel(item)).toBe("Shared device");
	});

	it.each(MACHINE_PRESENTATION_LABEL_FIXTURES)(
		"never promotes machine-shaped label %s",
		(value) => {
			expect(authorLabel({ actor_id: "remote-actor", resolved_actor_display_name: value })).toBe(
				"Teammate",
			);
			expect(
				deviceLabel({ origin_device_id: "remote-device", resolved_device_display_name: value }),
			).toBe("Shared device");
		},
	);

	it("uses unknown author when no actor provenance exists", () => {
		expect(authorLabel({})).toBe("Unknown author");
	});
});

describe("Feed labels for memories from another device", () => {
	const claims = { actor_id: "actor-local", actor_display_name: "Ada", owned_by_self: true };

	it.each([
		[{ author_check: "unchecked" as const }, "Author not checked"],
		[{ author_check: "unconfirmed" as const }, "From another device, not verified"],
		[
			{ author_check: "unconfirmed" as const, resolved_device_display_name: "Laptop" },
			"From device Laptop, not verified",
		],
	])("say what isn't known, whoever the memory names: %j", (known, label) => {
		expect(authorLabel({ ...claims, ...known })).toBe(label);
	});

	it("name a confirmed author", () => {
		const item = { author_check: "confirmed" as const, resolved_actor_display_name: "Mia" };
		expect(authorLabel(item)).toBe("Mia");
		expect(authorLabel({ ...item, author_is_self: true })).toBe("You");
	});

	it("follow the current check when the device has another person now", () => {
		const now = { author_check: "confirmed" as const, resolved_actor_display_name: "Mia" };
		const mias = { ...claims, ...now, author_is_self: false, origin_device_id: "device" };
		expect(authorLabel(mias)).toBe("Mia");
		expect(authorChipVariant(mias)).toBe("author");
		expect(deviceLabel(mias)).toBe("Shared device");
		const own = { ...now, actor_id: "mia", author_is_self: true, origin_device_id: "device" };
		expect(authorLabel(own)).toBe("You");
		expect(authorChipVariant(own)).toBe("mine");
		expect(deviceLabel(own)).toBe("");
	});

	it("mark only a confirmed memory as this person's own", () => {
		expect(authorChipVariant({ ...claims, author_check: "unchecked" })).toBe("unchecked");
		expect(authorChipVariant({ ...claims, author_check: "unconfirmed" })).toBe("author");
		expect(authorChipVariant({ ...claims, author_check: "confirmed", author_is_self: true })).toBe(
			"mine",
		);
		expect(authorChipVariant(claims)).toBe("mine");
		expect(authorChipVariant({ resolved_actor_display_name: "Mia" })).toBe("author");
	});

	it("count the memories without a check once for the whole store", () => {
		expect(uncheckedAuthorsText(0)).toBe("");
		expect(uncheckedAuthorsText(1)).toBe(
			"1 memory from another device has no author check. It arrived before author checks were added, or it changed on this device later.",
		);
		expect(uncheckedAuthorsText(412)).toBe(
			"412 memories from other devices have no author check. They arrived before author checks were added, or they changed on this device later.",
		);
	});
});

describe("originSourceLabel", () => {
	it("allowlists human-readable sources and neutralizes opaque values", () => {
		expect(originSourceLabel("opencode")).toBe("OpenCode");
		expect(originSourceLabel("plugin")).toBe("Plugin");
		expect(originSourceLabel("derive-batch")).toBe("Derived memory");
		expect(originSourceLabel("internal://tenant/device-81f6d8")).toBe("Other source");
		expect(originSourceLabel("")).toBe("");
	});
});
