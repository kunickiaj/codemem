import { expect, it } from "vitest";
import { peerApplyErrorMessage } from "./sync-pass.js";

const PREFIX = "peer ops push failed (200: peer reported apply errors";

it("names how many ops the peer refused and why", () => {
	const rejection = (reason: string) => ({ op_id: "op", reason });
	const payload = {
		errors: Array.from({ length: 7 }, () => "op x: rejected"),
		rejections: [
			...Array.from({ length: 6 }, () => rejection("sender_not_member")),
			rejection("missing_scope"),
		],
	};

	expect(peerApplyErrorMessage(payload, 268)).toBe(
		`${PREFIX}: refused 7 of 268 ops, sender_not_member x6, missing_scope x1)`,
	);
});

it("keeps only reason codes, never other peer text", () => {
	const payload = {
		errors: ["op 1: rejected", "op 2: rejected"],
		rejections: [{ reason: "Leaked <script>" }, { reason: "x".repeat(80) }],
	};

	expect(peerApplyErrorMessage(payload, 2)).toBe(`${PREFIX}: refused 2 of 2 ops)`);
});

it("falls back to the old message when the peer gives no detail", () => {
	expect(peerApplyErrorMessage({ error: "boom" }, 3)).toBe(`${PREFIX})`);
});
