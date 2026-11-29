import { expect, it } from "vitest";
import { devicePeerSyncInput } from "./device-peer-sync-input";

it("carries the reported direct sync refusal to Devices", () => {
	const [input] = devicePeerSyncInput(
		{
			peer_device_id: "peer-1",
			pinned: true,
			has_error: true,
			direct_sync_refusal: "legacy_not_allowed",
		},
		true,
	);

	expect(input).toMatchObject({
		deviceId: "peer-1",
		paired: true,
		status: "error",
		directSyncRefusal: "legacy_not_allowed",
	});
});

it("reports no refusal when the status names none, and skips a peer without an ID", () => {
	expect(devicePeerSyncInput({ peer_device_id: "peer-1" }, true)[0]?.directSyncRefusal).toBeNull();
	expect(devicePeerSyncInput({ peer_device_id: " " }, true)).toEqual([]);
});
