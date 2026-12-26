import Database from "better-sqlite3";
import { expect, it } from "vitest";
import {
	readCommittedSpaceAttachments,
	readPrivateProjectAssignment,
} from "./opaque-project-assignment.js";
import { installTestCommittedSpaceMove } from "./project-space-test-fixtures.js";
import { recordTestLocalIdentity } from "./scope-membership-cache-test-fixtures.js";
import { initTestSchema } from "./test-utils.js";

it("reads the Project name of a committed 0.51 move, for its exact key only", () => {
	const db = new Database(":memory:");
	try {
		initTestSchema(db);
		recordTestLocalIdentity(db, "local-device");
		const destination = installTestCommittedSpaceMove(db, {
			groupId: "group",
			sourceScopeId: "source-space",
			projectName: "garden",
			deviceId: "local-device",
		});

		const [move, ...others] = readCommittedSpaceAttachments(db, "source-space");

		expect(others).toEqual([]);
		expect(move).toMatchObject({ named: true, projectName: "garden" });
		expect(move?.key.destinationScopeId).toBe(destination);
		const otherKey = { ...move?.key, destinationScopeId: "another-space" } as NonNullable<
			typeof move
		>["key"];
		expect(readPrivateProjectAssignment(db, otherKey)).toBeNull();
		expect(readCommittedSpaceAttachments(db, "another-space")).toEqual([]);
	} finally {
		db.close();
	}
});
