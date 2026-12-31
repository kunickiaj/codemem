import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { expect, it } from "vitest";

const packages = join(import.meta.dirname, "../..");
const isTest = (path: string) =>
	/(\.test\.|test-(harness|fixtures?|setup|utils)|fixtures?\.)/.test(path);

/** Source files of every package that name what the pattern matches, with how often each does. */
function countByFile(pattern: RegExp): Record<string, number> {
	const files = readdirSync(packages).flatMap((name) => {
		const src = join(packages, name, "src");
		try {
			const found = readdirSync(src, { recursive: true, encoding: "utf8" });
			return found
				.filter((file) => /\.[jt]sx?$/.test(file) && !isTest(file))
				.map((f) => join(src, f));
		} catch {
			return [];
		}
	});
	const counts = files.map((path) => {
		const text = readFileSync(path, "utf8").replaceAll(/import (type )?\{[^}]*\}/g, "");
		return [relative(packages, path), [...text.matchAll(pattern)].length] as const;
	});
	return Object.fromEntries(counts.filter(([, count]) => count > 0));
}

/*
 * The person that a memory named is only a sender's claim. Four decisions use it to hold or refuse,
 * and an export marks a memory that has one, without saying whom. After its device was assigned to
 * somebody else, it also takes away what only a confirmation had given this user.
 * A confirmation gives this user the memories that arrived before it, unless one named somebody else.
 * A new reader could show it or send it on, so it needs a review first. The lists may only shrink:
 * lower or delete an entry when you remove a read.
 */

it("is read only where a copy, a deletion or a move is held, a device is claimed or an Identity is adopted", () => {
	const reads =
		/\b(keptPerson|exportsPersonAsUnknown|withSentPerson|arrivedWithoutPersonSql|sentMemoryNames)\(/g;
	expect(countByFile(reads)).toEqual({
		"core/src/export-import.ts": 1,
		// Leaves the person out of an export. It never says whom the memory named.
		"core/src/exported-person.ts": 1,
		"core/src/recipient-policy-onboarding.ts": 1,
		// Two of these decide whether this user may still change a memory on other devices.
		"core/src/sent-memory-person.ts": 8,
		"core/src/store.ts": 1,
		"core/src/sync-replication.ts": 3,
		"viewer-server/src/routes/sync.ts": 1,
	});
});

it("has both of its IDs taken out of the table only by its own module", () => {
	const own = "core/src/sent-memory-person.ts";
	expect(countByFile(/\bmetadataActorId\b/g)).toEqual({ [own]: 11 });
	expect(countByFile(/\bmetadata_actor_id\b/g)).toEqual({
		"core/src/memory-author-schema.ts": 1,
		[own]: 5,
	});
	// The other file reads the change that arrived, before it is stored.
	expect(countByFile(/\bsent\.(actorId|actor_id)\b/g)).toEqual({
		"core/src/coordinator-free-lane.ts": 1,
		[own]: 9,
	});
	// What a decision gets is a result to refuse by, or a payload that it only compares.
	expect(countByFile(/\b(SentPerson|KeptPerson)\b/g)).toEqual({
		"core/src/sync-replication.ts": 2,
		[own]: 7,
	});
});

it("is written only where a received memory is stored", () => {
	expect(countByFile(/\b(recordSentPerson|personKeptByUpdate)\(/g)).toEqual({
		"core/src/coordinator-free-lane.ts": 1,
		"core/src/received-copy.ts": 1,
		"core/src/sent-memory-person.ts": 3,
		"core/src/sync-bootstrap.ts": 1,
		"core/src/sync-replication.ts": 1,
	});
});

it("is ended for a memory that stays only by a claim of its device", () => {
	expect(countByFile(/\bendSentPerson\(/g)).toEqual({
		"core/src/sent-memory-person.ts": 1,
		"viewer-server/src/routes/sync.ts": 1,
	});
});

it("is written as unknown only by an import", () => {
	expect(countByFile(/\brecordImportedPerson\(/g)).toEqual({
		"core/src/export-import.ts": 1,
		"core/src/sent-memory-person.ts": 1,
	});
});

it("has its table named only by its own module, the schema and the advice about losing it", () => {
	expect(Object.keys(countByFile(/sent_memory_persons/g)).sort()).toEqual([
		"cli/src/commands/status.ts",
		"core/src/memory-author-schema.ts",
		"core/src/operational-status.ts",
		"core/src/schema-migrations.ts",
		"core/src/sent-memory-person.ts",
	]);
});

it("names this user on received memories only when they confirm a device", () => {
	expect(countByFile(/\bgivePersonToUnnamed\(/g)).toEqual({
		"core/src/confirmed-device-memories.ts": 1,
		"core/src/sent-memory-person.ts": 1,
	});
	expect(countByFile(/\bnameEarlierMemories\(/g)).toEqual({
		"core/src/confirmed-device-memories.ts": 1,
		"core/src/device-questions.ts": 1,
	});
});

it("takes a person back only for an assignment made in Devices, and asks for a change only in the store", () => {
	expect(countByFile(/\btakeBackConfirmedPerson\(/g)).toEqual({
		"core/src/device-identity-binding.ts": 1,
		"core/src/sent-memory-person.ts": 1,
	});
	expect(countByFile(/\bwriteBinding\(/g)).toEqual({ "core/src/device-identity-binding.ts": 2 });
	expect(countByFile(/\bownedAsItArrived\(/g)).toEqual({
		"core/src/sent-memory-person.ts": 1,
		"core/src/store.ts": 1,
	});
});
