/*
 * The part of an ID that a screen shows next to a name, because two people or devices can have the
 * same name.
 */

const MIN_LENGTH = 8;

/** The start of an ID, long enough that no other ID in the list starts the same way. */
export function shortId(id: string, all: readonly string[]): string {
	const others = all.filter((other) => other !== id);
	let length = MIN_LENGTH;
	while (length < id.length && others.some((other) => other.startsWith(id.slice(0, length))))
		length += 1;
	return id.slice(0, length);
}

/** Most people's IDs start with one of these, so it says nothing about who it is. */
const COMMON_START = /^(?:identity-invited-|identity-|identity:|local:)/u;
const ownPart = (identityId: string) => identityId.replace(COMMON_START, "") || identityId;

/**
 * The same for a person, without the start that most people's IDs share. Every screen uses this one,
 * so that an admin finds the same person again. It is the whole ID when only that start differs.
 */
export function shortPersonId(identityId: string, all: readonly string[]): string {
	const id = ownPart(identityId);
	const others = all.filter((other) => other !== identityId).map(ownPart);
	return others.includes(id) ? identityId : shortId(id, others);
}
