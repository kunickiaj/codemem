import { expect, it } from "vitest";
import {
	decodeManagedTransferEnvelope,
	MANAGED_TRANSFER_MAX_WIRE_BYTES,
} from "./managed-transfer-envelope.js";
import { SYNC_PAGE_MAX_BYTES } from "./sync-replication.js";

const headers = { timestamp: "fixture", signature: "fixture" };

it("decodes a canonical Base64 page at the decoded size limit", () => {
	const bytes = Buffer.alloc(SYNC_PAGE_MAX_BYTES, 0x41);
	const envelope = decodeManagedTransferEnvelope({ ...headers, page: bytes.toString("base64") });
	expect(envelope).toEqual({ ...headers, bytes });
});

it.each([
	["missing padding", "YQ"],
	["whitespace", "YQ==\n"],
	["nonzero padding bits", "YR=="],
])("refuses Base64 with %s even though it decodes to the same bytes", (_, page) => {
	expect(Buffer.from(page, "base64")).toEqual(Buffer.from("a"));
	expect(decodeManagedTransferEnvelope({ ...headers, page })).toBeNull();
});

it("rejects an oversized decoded page even if its encoding fits the wire limit", () => {
	const page = Buffer.alloc(SYNC_PAGE_MAX_BYTES + 1).toString("base64");
	expect(page.length).toBeLessThan(MANAGED_TRANSFER_MAX_WIRE_BYTES);
	expect(decodeManagedTransferEnvelope({ ...headers, page })).toBeNull();
});
