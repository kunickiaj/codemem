import { env, exports } from "cloudflare:workers";
import type { D1Database } from "@cloudflare/workers-types";
import { describe } from "vitest";
import type { DeviceRemovalBackend } from "../../core/src/coordinator-device-removal.js";
import { registerSourceHistoryRouteContract } from "../../core/src/coordinator-source-history-route-test-harness.js";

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
