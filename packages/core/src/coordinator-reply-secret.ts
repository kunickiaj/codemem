/**
 * A coordinator reply may repeat the admin secret it was sent, and commands print parts of
 * replies. The secret is taken out as the reply is read, before anything can print it.
 */
const ADMIN_SECRET_HEADER = "x-codemem-coordinator-admin";
const REMOVED = "[admin secret removed]";
/** A shorter value would also match ordinary words and IDs in a reply. */
const MIN_SECRET_LENGTH = 8;

/** Removes the admin secret that `headers` carry from anything read out of the reply. */
export function replySecretRemover(headers: Record<string, string>): <T>(reply: T) => T {
	const header = Object.entries(headers).find(
		([name]) => name.toLowerCase() === ADMIN_SECRET_HEADER,
	);
	const secret = header?.[1].trim() ?? "";
	if (secret.length < MIN_SECRET_LENGTH) return (reply) => reply;

	function remove(value: unknown): unknown {
		if (typeof value === "string") return value.replaceAll(secret, REMOVED);
		if (Array.isArray(value)) return value.map(remove);
		if (typeof value !== "object" || value === null) return value;
		return Object.fromEntries(
			Object.entries(value).map(([key, entry]) => [remove(key), remove(entry)]),
		);
	}
	return <T>(reply: T) => remove(reply) as T;
}
