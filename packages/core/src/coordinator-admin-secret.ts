import { createHash, timingSafeEqual } from "node:crypto";

/**
 * Whether the supplied admin secret is the configured one. Both are hashed first,
 * so the comparison runs over digests of one size and takes the same time wherever
 * the values first differ. Hashing still takes longer for a longer supplied value,
 * which tells the caller nothing it did not choose.
 */
export function adminSecretMatches(supplied: string, expected: string): boolean {
	const digest = (value: string) => createHash("sha256").update(value, "utf8").digest();
	return timingSafeEqual(digest(supplied), digest(expected));
}
