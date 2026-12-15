import { expect } from "vitest";
import type { ManagedCurrentScopeFixture } from "./coordinator-managed-current-scope-test-fixture.js";
import {
	acquireManagedTransferPermit,
	completeManagedTransferPermit,
	drainedManagedRevisionUpdate,
	type ManagedTransferDrainBackend,
	startManagedTransferDrain,
} from "./coordinator-managed-transfer-drain.js";
import { managedTransferWindowRecord } from "./coordinator-managed-transfer-window.js";
import { windowRequest } from "./coordinator-managed-transfer-window-test-fixture.js";

export async function seedAllowedWindow(fixture: ManagedCurrentScopeFixture) {
	const context = await windowRequest(fixture);
	const { digest, json } = managedTransferWindowRecord(context);
	await fixture.run(
		"INSERT INTO coordinator_managed_transfer_windows VALUES (?,?,?,?,?,'allow')",
		context.scopeId,
		context.coordinatorId,
		context.groupId,
		digest,
		json,
	);
	return context;
}

type Context = Awaited<ReturnType<typeof seedAllowedWindow>>;

async function checkStaleAuthority(backend: ManagedTransferDrainBackend, context: Context) {
	const permit = { permitId: "e".repeat(32), requester: "receiver" as const, context };
	const setEnabled = (enabled: number) =>
		backend.run({
			sql: "UPDATE enrolled_devices SET enabled=? WHERE group_id=? AND device_id=?",
			values: [enabled, context.groupId, context.receiver.deviceId],
		});
	expect(
		await acquireManagedTransferPermit(backend, {
			...permit,
			context: { ...context, authorityRevision: context.authorityRevision - 1 },
		}),
	).toBe(false);
	expect(await setEnabled(0)).toBe(1);
	expect(await acquireManagedTransferPermit(backend, permit)).toBe(false);
	expect(await setEnabled(1)).toBe(1);
	let attemptedWrite = false;
	expect(
		await acquireManagedTransferPermit(
			{
				...backend,
				async run(statement) {
					attemptedWrite = true;
					expect(await setEnabled(0)).toBe(1);
					return backend.run(statement);
				},
			},
			permit,
		),
	).toBe(false);
	expect(attemptedWrite).toBe(true);
	expect(await setEnabled(1)).toBe(1);
}

export async function checkPermitDrain(backend: ManagedTransferDrainBackend, context: Context) {
	await checkStaleAuthority(backend, context);
	const { run } = backend;
	const sender = { permitId: "a".repeat(32), requester: "sender" as const, context };
	const receiver = { permitId: "b".repeat(32), requester: "receiver" as const, context };
	const late = { ...sender, permitId: "c".repeat(32) };
	const advance = drainedManagedRevisionUpdate(context);
	if (!advance) throw new Error("Invalid fixture revision");

	expect(
		await acquireManagedTransferPermit(backend, {
			...sender,
			context: { ...context, requestHash: "f".repeat(64) },
		}),
	).toBe(false);
	const setDecision = (decision: "allow" | "deny") =>
		run({
			sql: "UPDATE coordinator_managed_transfer_windows SET decision=? WHERE scope_id=?",
			values: [decision, context.scopeId],
		});
	expect(await setDecision("deny")).toBe(1);
	expect(await acquireManagedTransferPermit(backend, sender)).toBe(false);
	expect(await setDecision("allow")).toBe(1);
	expect(await run(advance)).toBe(0);
	expect(await acquireManagedTransferPermit(backend, sender)).toBe(true);
	expect(await acquireManagedTransferPermit(backend, receiver)).toBe(true);
	expect(await startManagedTransferDrain(run, context)).toBe(true);
	expect(await startManagedTransferDrain(run, context)).toBe(true);
	expect(await acquireManagedTransferPermit(backend, late)).toBe(false);
	expect(await run(advance)).toBe(0);
	expect(await completeManagedTransferPermit(run, { ...sender, requester: "receiver" })).toBe(
		false,
	);
	expect(await completeManagedTransferPermit(run, sender)).toBe(true);
	expect(await completeManagedTransferPermit(run, sender)).toBe(false);
	expect(await run(advance)).toBe(0);
	expect(await completeManagedTransferPermit(run, receiver)).toBe(true);
	expect(await run(advance)).toBe(1);
	expect(await run(advance)).toBe(0);
	expect(await acquireManagedTransferPermit(backend, late)).toBe(false);
}
