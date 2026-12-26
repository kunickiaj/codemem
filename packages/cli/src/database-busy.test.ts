import { EventEmitter } from "node:events";
import { SchemaMigrationFailedError, StoreUpgradeBlockedError } from "@codemem/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	DATABASE_BUSY_MESSAGE,
	installDatabaseBusyHandler,
	isDatabaseBusyError,
} from "./database-busy.js";

function fakeProcess() {
	const emitter = new EventEmitter();
	const writes: string[] = [];
	const exit = vi.fn();
	const pendingFlushes: Array<() => void> = [];
	const target = {
		on: emitter.on.bind(emitter),
		exit,
		stderr: {
			write: (text: string, callback: () => void) => {
				writes.push(text);
				pendingFlushes.push(callback);
			},
		},
	};
	installDatabaseBusyHandler(target as never);
	const flush = () => {
		for (const callback of pendingFlushes.splice(0)) callback();
	};
	return { emitter, writes, exit, flush };
}

describe("a stopped upgrade", () => {
	afterEach(() => vi.unstubAllEnvs());

	const stopped = () =>
		new SchemaMigrationFailedError("schema_migration_failed: step 38: stopped", {
			cause: new Error("stopped"),
		});

	it("prints the message without a stack trace", () => {
		vi.stubEnv("CODEMEM_DEBUG", "");
		const { emitter, writes } = fakeProcess();
		emitter.emit("uncaughtException", stopped());
		expect(writes).toEqual(["schema_migration_failed: step 38: stopped\n"]);
	});

	it("prints the stack trace with CODEMEM_DEBUG=1", () => {
		vi.stubEnv("CODEMEM_DEBUG", "1");
		const { emitter, writes } = fakeProcess();
		emitter.emit("uncaughtException", stopped());
		expect(writes[0]).toMatch(/\n\s+at /);
	});
});

describe("database busy handler", () => {
	it("recognizes SQLite lock errors", () => {
		expect(
			isDatabaseBusyError(Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" })),
		).toBe(true);
		expect(isDatabaseBusyError(new Error("other"))).toBe(false);
	});

	it.each(["uncaughtException", "unhandledRejection"])(
		"prints a plain message without a stack for %s",
		(event) => {
			const { emitter, writes, exit, flush } = fakeProcess();
			emitter.emit(event, Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" }));
			expect(writes).toEqual([`${DATABASE_BUSY_MESSAGE}\n`]);
			expect(writes.join("")).not.toContain("    at ");
			expect(exit).not.toHaveBeenCalled();
			flush();
			expect(exit).toHaveBeenCalledWith(1);
		},
	);

	it("says what to stop, without a stack, when another process blocks an upgrade", () => {
		const { emitter, writes } = fakeProcess();
		const blocked = new StoreUpgradeBlockedError();
		emitter.emit("uncaughtException", blocked);
		expect(writes).toEqual([`${blocked.message}\n`]);
	});

	it("keeps the stack for unrelated errors", () => {
		const { emitter, writes, exit, flush } = fakeProcess();
		emitter.emit("uncaughtException", new Error("boom"));
		expect(writes.join("")).toContain("Error: boom");
		flush();
		expect(exit).toHaveBeenCalledWith(1);
	});
});
