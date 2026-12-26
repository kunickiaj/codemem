import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe } from "vitest";
import type { DeviceRemovalBackend } from "./coordinator-device-removal.js";
import {
	registerAttachmentAttemptContract,
	type WithBackend,
} from "./coordinator-source-attachment-attempt-test-harness.js";
import { registerAttachmentCommitContract } from "./coordinator-source-attachment-commit-test-harness.js";
import { registerAttachmentGroupAccess } from "./coordinator-source-attachment-group-access-test-harness.js";
import { registerAttachmentHistoryContract } from "./coordinator-source-attachment-history-test-harness.js";
import { SPACE_AUDIENCE_SCHEMA_SQL } from "./coordinator-space-audience-schema.js";

// The Worker baseline ends before the group access tables.
const schema = `${readFileSync(
	new URL("../../cloudflare-coordinator-worker/schema.sql", import.meta.url),
	"utf8",
)}\n${SPACE_AUDIENCE_SCHEMA_SQL}`;

describe("SQLite source attachments", () => {
	const withBackend: WithBackend = async (test) => {
		const db = new DatabaseSync(":memory:");
		const execute = ({ sql, values, read }: Parameters<DeviceRemovalBackend["all"]>[0]) => {
			const statement = db.prepare(sql);
			if (read) return { results: statement.all(...values) };
			return { meta: statement.run(...values) };
		};
		try {
			db.exec(schema);
			await test({
				all: async (statement) => execute(statement),
				batch: async (statements) => {
					db.exec("BEGIN IMMEDIATE");
					try {
						const results = statements.map(execute);
						db.exec("COMMIT");
						return results;
					} catch (error) {
						db.exec("ROLLBACK");
						throw error;
					}
				},
			});
		} finally {
			db.close();
		}
	};
	registerAttachmentAttemptContract(withBackend);
	registerAttachmentCommitContract(withBackend);
	registerAttachmentHistoryContract(withBackend);
	registerAttachmentGroupAccess(withBackend);
});
