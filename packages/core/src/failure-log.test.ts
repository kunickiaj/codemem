import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FailureLog, failureCategory } from "./failure-log.js";

let logged: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
	logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

it.each([
	["a known class", new TypeError("MARKER"), "TypeError"],
	["a status", Object.assign(new Error("MARKER"), { status: 503 }), "Error 503"],
	["a status that is text", Object.assign(new Error("x"), { status: "MARKER" }), "Error"],
	["a class nobody listed", Object.assign(new Error("x"), { name: "MARKER" }), "unknown"],
	["a thrown string", "MARKER", "unknown"],
	[
		"a SQLite code",
		Object.assign(new Error("MARKER"), { name: "SqliteError", code: "SQLITE_FULL" }),
		"SqliteError SQLITE_FULL",
	],
	[
		"a SQLite code that is other text",
		Object.assign(new Error("x"), { name: "SqliteError", code: "MARKER text" }),
		"SqliteError",
	],
	["another error's code", Object.assign(new Error("x"), { code: "SQLITE_MARKER" }), "Error"],
])("names %s and never the message", (_name, error, category) => {
	expect(failureCategory(error)).toBe(category);
});

it("names an error that can't be read as unknown", () => {
	const error = Object.defineProperty(new Error("x"), "status", {
		get() {
			throw new Error("MARKER");
		},
	});
	expect(failureCategory(error)).toBe("unknown");
});

it("logs a failure again only when its category changed or it had ended", () => {
	const log = new FailureLog("task failed", "error");
	expect(log.succeeded()).toBe(false);
	log.failed("A");
	log.failed("A");
	log.failed("B");
	expect(log.succeeded()).toBe(true);
	log.failed("B");
	expect(logged.mock.calls.flat()).toEqual([
		"[codemem] task failed (A)",
		"[codemem] task failed (B)",
		"[codemem] task failed (B)",
	]);
});

it("keeps subjects apart without naming them", () => {
	const log = new FailureLog("task failed", "error");
	for (const subject of ["one", "two", "one", "two"]) log.failed("A", subject);
	expect(logged.mock.calls.flat()).toEqual([
		"[codemem] task failed (A)",
		"[codemem] task failed (A)",
	]);
});

it("does not throw when the logger does", () => {
	logged.mockImplementation(() => {
		throw new Error("closed");
	});
	expect(() => new FailureLog("task failed", "error").failed("A")).not.toThrow();
});
