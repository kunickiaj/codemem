import { existsSync, mkdtempSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { isLearningPilotStore, openLearningPilotStore } from "./learning-pilot-store.js";
import { MemoryStore } from "./store.js";

it("recognizes only the private connection even when an ordinary memory store shares its key directory", () => {
	const pilot = openLearningPilotStore();
	try {
		const ordinary = new MemoryStore(":memory:", { keysDir: pilot.pilotKeysDir });
		try {
			expect(pilot.db.memory).toBe(true);
			expect(isLearningPilotStore(pilot)).toBe(true);
			expect(isLearningPilotStore(ordinary)).toBe(false);
		} finally {
			ordinary.close();
		}
	} finally {
		pilot.close();
	}
});

it("uses a fresh key directory per pilot and releases it on either close path", async () => {
	const directory = mkdtempSync(join(tmpdir(), "ordinary-keys-"));
	vi.stubEnv("CODEMEM_KEYS_DIR", directory);
	try {
		const first = openLearningPilotStore();
		const second = openLearningPilotStore();
		try {
			expect(first.pilotKeysDir).not.toBe(directory);
			expect(first.pilotKeysDir).not.toBe(second.pilotKeysDir);
			expect(existsSync(first.pilotKeysDir)).toBe(true);
			first.close();
			expect(existsSync(first.pilotKeysDir)).toBe(false);
			expect(existsSync(second.pilotKeysDir)).toBe(true);
		} finally {
			first.close();
			await second.closeAsync();
		}
		expect(existsSync(second.pilotKeysDir)).toBe(false);
		expect(existsSync(directory)).toBe(true);
	} finally {
		vi.unstubAllEnvs();
		rmdirSync(directory);
	}
});
