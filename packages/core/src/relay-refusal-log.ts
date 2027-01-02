const refusals = new Map<string, number>();

/**
 * Logs which limit refused a relay reservation. It names no device, group or realm. The count
 * rises by one for each refusal of that limit, so a gap shows that a log reader missed lines.
 */
export function logRelayRefusal(
	event: "relay_quota_refused" | "relay_admission_refused",
	limit: Readonly<Record<string, string>>,
): void {
	const key = JSON.stringify([event, limit]);
	const count = (refusals.get(key) ?? 0) + 1;
	refusals.set(key, count);
	console.warn(event, { ...limit, count });
}
