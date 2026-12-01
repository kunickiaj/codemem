import { env, exports } from "cloudflare:workers";
import { createD1CoordinatorApp } from "@codemem/core/internal/cloudflare-coordinator";
import type { D1Database } from "@cloudflare/workers-types";
import { describe } from "vitest";
import type { DeviceRemovalBackend } from "../../core/src/coordinator-device-removal.js";
import {
	recoveryFixtureAdmin,
	registerSourceAckRouteContract,
	registerSourceHistoryRouteContract,
	registerSourceRecoveryRouteContract,
	registerTestSourcePrepareRouteContract,
	registerTestSourceCommitRouteContract,
} from "../../core/src/coordinator-source-history-route-test-harness.js";
import { verifyCloudflareCoordinatorRequest } from "../src/request-verifier.js";

const db = (env as { COORDINATOR_DB: D1Database }).COORDINATOR_DB;
const worker = (exports as { default: { fetch(request: Request): Promise<Response> } }).default;
const bind = ({ sql, values }: Parameters<DeviceRemovalBackend["all"]>[0]) =>
	db.prepare(sql).bind(...values);
const backend: DeviceRemovalBackend = {
	all: (statement) => bind(statement).all(),
	batch: (statements) => db.batch(statements.map(bind)),
};

describe("local Worker signed source history", () => {
	registerSourceHistoryRouteContract(async (test) => {
		await test({ backend, request: (request) => worker.fetch(request) });
	});
});

describe("local Worker signed source acknowledgment", () => {
	registerSourceAckRouteContract(async (test) => {
		const app = createD1CoordinatorApp({
			db, requestVerifier: verifyCloudflareCoordinatorRequest, sourceAttachmentAck: true,
		});
		await test({ backend, request: (request) => app.fetch(request) });
	});
});

describe("local Worker signed source recovery", () => {
	registerSourceRecoveryRouteContract(async (test) => {
		const app = createD1CoordinatorApp({
			db, requestVerifier: verifyCloudflareCoordinatorRequest,
			testSourceAttachmentRecovery: true, adminSecret: recoveryFixtureAdmin,
		});
		await test({ backend, request: (request) => app.fetch(request) });
	});
});

describe("local Worker signed test-only source approval", () => {
	registerTestSourcePrepareRouteContract(async (test) => {
		const app = createD1CoordinatorApp({
			db, requestVerifier: verifyCloudflareCoordinatorRequest,
			testSourceAttachmentRecovery: true, adminSecret: recoveryFixtureAdmin,
		});
		await test({ backend, request: (request) => app.fetch(request) });
	});
});

describe("local Worker signed test-only source commit", () => {
	registerTestSourceCommitRouteContract(async (test) => {
		const app = createD1CoordinatorApp({
			db, requestVerifier: verifyCloudflareCoordinatorRequest,
			testSourceAttachmentRecovery: true, adminSecret: recoveryFixtureAdmin,
		});
		await test({ backend, request: (request) => app.fetch(request) });
	});
});
