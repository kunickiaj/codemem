import { fromJson } from "./db.js";

/** The device that wrote a memory's current revision, or "" when its metadata names none. */
export function clockDeviceIdFromMetadataJson(raw: string | null): string {
	const metadata = fromJson(raw);
	return typeof metadata.clock_device_id === "string" ? metadata.clock_device_id : "";
}
