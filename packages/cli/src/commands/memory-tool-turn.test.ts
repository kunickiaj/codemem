/*
 * A tool that runs in this process checks its memories, and then its text passes through the MCP
 * client and the CLI or the Viewer. That is only safe while no other task can run on that way. A
 * timer, a file or a network call after the last check fails these tests. The text then needs a
 * check of its own where it's handed over.
 */
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildViewerIdentityTarget, MemoryStore } from "@codemem/core";
import { createApp } from "@codemem/server";
import { serve } from "@hono/node-server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type DeniableStore,
	openDeniableStore,
} from "../../../core/src/space-denial-test-fixtures.js";
import { onResponseText } from "../../../core/src/turn-test-fixtures.js";
import { runMemoryTool } from "./memory-tool.js";
import { callMemoryToolForHost } from "./serve.js";

let dir: string;
let fixture: DeniableStore;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "codemem-tool-turn-"));
	vi.stubEnv("CODEMEM_EMBEDDING_DISABLED", "1");
	vi.stubEnv("CODEMEM_PROJECT", "mixed-domain-fixture");
	fixture = await openDeniableStore(dir);
	const { store, spaces } = fixture;
	// Two similar memories, so that there is something to distill.
	store.db.exec("UPDATE memory_items SET kind = 'discovery', project = 'mixed-domain-fixture'");
	store.db
		.prepare("UPDATE memory_items SET title = ?, body_text = ? WHERE id = ?")
		.run(
			"Hidden OSS mixed-domain fixture again",
			`${spaces.query} hidden oss context`,
			spaces.authorizedId,
		);
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	process.exitCode = undefined;
	fixture.store.close();
	rmSync(dir, { recursive: true, force: true });
});

const TOOLS = [
	["memory_distill_candidates", () => ({ min_recurrence: 2, judge: false })],
	["memory_search", () => ({ query: fixture.spaces.query })],
	["memory_recent", () => ({})],
	["memory_get", () => ({ memory_id: fixture.spaces.unauthorizedId })],
	["memory_pack", () => ({ context: fixture.spaces.query })],
] as const;

type Call = (onText: (text: string) => void) => Promise<void>;

/**
 * Calls twice. The first call counts the checks. In the second one the last check schedules tasks
 * that store a refusal, and the text has to be handed over before one of them runs.
 */
async function expectHandoffBeforeOtherTasks(target: MemoryStore, call: Call): Promise<void> {
	const { deny, spaces } = fixture;
	const state = { checks: 0, last: 0, refused: false };
	const refuse = () => {
		if (!state.refused) deny();
		state.refused = true;
	};
	const { stillReadable } = target;
	vi.spyOn(target, "stillReadable").mockImplementation(function (this: MemoryStore, tokens) {
		state.checks += 1;
		if (state.checks === state.last) {
			setImmediate(refuse);
			setTimeout(refuse, 0);
		}
		return stillReadable.call(this, tokens);
	});
	const handedOver: boolean[] = [];
	const onText = (text: string) => {
		if (text.includes(spaces.unauthorizedTitle)) handedOver.push(state.refused);
	};
	await call(onText);
	expect(handedOver).toEqual([false]);
	expect(state.checks).toBeGreaterThan(0);
	state.last = state.checks;
	state.checks = 0;
	await call(onText);
	expect(state.checks).toBe(state.last);
	expect(handedOver).toEqual([false, false]);
	await vi.waitFor(() => expect(state.refused).toBe(true));
	state.last = 0;
	await call(onText);
	expect(handedOver).toHaveLength(2);
}

describe("a refusal that is stored by another task after a tool's last check", () => {
	it.each(TOOLS)("comes after the CLI printed the result of %s", async (tool, args) => {
		let onLine: (text: string) => void = () => {};
		vi.spyOn(console, "log").mockImplementation((line) => onLine(String(line)));
		await expectHandoffBeforeOtherTasks(MemoryStore.prototype, async (onText) => {
			onLine = onText;
			await runMemoryTool(
				tool,
				{ dbPath: fixture.dbPath },
				{ readStdin: async () => JSON.stringify(args()) },
			);
		});
	});

	it.each(TOOLS)("comes after the Viewer sent the result of %s", async (tool, args) => {
		const { store } = fixture;
		let address: { host: string; port: number; address: string } | null = null;
		const app = createApp({
			storeFactory: () => store,
			// `codemem serve` always has both, and every request passes their guards.
			viewerAuthority: { getListenerAddress: () => address },
			accountLink: { getListenerAddress: () => address } as never,
			memoryToolCall: callMemoryToolForHost,
		});
		const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
		await new Promise((resolve) => server.once("listening", resolve));
		const { port } = server.address() as AddressInfo;
		address = { host: "127.0.0.1", port, address: "127.0.0.1" };
		let onChunk: (text: string) => void = () => {};
		onResponseText((text) => onChunk(text));
		try {
			await expectHandoffBeforeOtherTasks(store, async (onText) => {
				onChunk = onText;
				const response = await fetch(`http://127.0.0.1:${port}/api/memory-tools/${tool}`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						arguments: args(),
						caller: { directory: dir, env_project: "mixed-domain-fixture" },
						db_path: store.dbPath,
						identity_target: buildViewerIdentityTarget(),
					}),
				});
				expect(response.status).toBe(200);
				await response.text();
			});
		} finally {
			(server as Server).closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		}
	});
});
