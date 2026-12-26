import { env } from "cloudflare:workers";
import type { D1Database } from "@cloudflare/workers-types";
import { describe } from "vitest";
import type { DeviceRemovalBackend } from "../../core/src/coordinator-device-removal.js";
import {
	registerAttachmentAttemptContract,
	type WithBackend,
} from "../../core/src/coordinator-source-attachment-attempt-test-harness.js";
import { registerAttachmentCommitContract } from "../../core/src/coordinator-source-attachment-commit-test-harness.js";
import { registerAttachmentGroupAccess } from "../../core/src/coordinator-source-attachment-group-access-test-harness.js";
import { registerAttachmentHistoryContract } from "../../core/src/coordinator-source-attachment-history-test-harness.js";

// The Worker test pool provides a disposable local database with the numbered migrations.
const db = (env as { COORDINATOR_DB: D1Database }).COORDINATOR_DB;
const bind = ({ sql, values }: Parameters<DeviceRemovalBackend["all"]>[0]) =>
	db.prepare(sql).bind(...values);
const backend: DeviceRemovalBackend = {
	all: (statement) => bind(statement).all(),
	batch: (statements) => db.batch(statements.map(bind)),
};

const withBackend: WithBackend = (test) => test(backend);

describe("local D1 source attachments", () => {
	registerAttachmentAttemptContract(withBackend);
	registerAttachmentCommitContract(withBackend);
	registerAttachmentHistoryContract(withBackend);
	registerAttachmentGroupAccess(withBackend);
});
