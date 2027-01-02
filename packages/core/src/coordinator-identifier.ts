/** Whether the coordinator can store this ID, and the lists that are read from it can show it. */
export function isCanonicalCoordinatorIdentifier(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= 256 &&
		value === value.trim() &&
		!/[\p{Cc}\p{Cf}]/u.test(value)
	);
}
