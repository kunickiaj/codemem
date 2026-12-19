import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/vitest";
import { expect, it } from "vitest";
import { sampleTrainingTurn } from "./learning-training-sample.js";

const input = {
	mode: "active",
	turnKey: "f".repeat(64),
	decisions: ["ordinary"],
	skipped: false,
} as const;

it("selects one ordinary bucket and keeps priority reasons separate from controls", () => {
	const buckets = Array.from("0123456789abcdef", (digit) => ({
		...input,
		turnKey: digit.repeat(64),
	}));
	const controls = buckets.map(sampleTrainingTurn).filter(Boolean);
	expect(controls).toEqual([
		{
			mode: "active",
			controlBucket: true,
			policy: "turn-v1",
			replacement: false,
			uncertain: false,
			reason: "control",
			probability: 1 / 16,
		},
	]);
	for (const bucket of buckets) {
		const controlBucket = bucket.turnKey.startsWith("0");
		expect(sampleTrainingTurn({ ...bucket, mode: "intensive" })).toMatchObject({
			controlBucket,
			reason: "all",
			probability: 1,
		});
		for (const decision of ["uncertain", "replacement"] as const) {
			expect(sampleTrainingTurn({ ...bucket, decisions: [decision] })).toMatchObject({
				controlBucket,
				reason: "priority",
				probability: 1,
				[decision]: true,
			});
		}
	}
});

it("does not sample an unknown turn or a missing binding even in intensive mode", () => {
	for (const mode of ["active", "intensive"] as const) {
		expect(sampleTrainingTurn({ ...input, mode, decisions: [] })).toBeNull();
		expect(sampleTrainingTurn({ ...input, mode, decisions: ["unknown"] })).toBeNull();
		for (const decision of ["ordinary", "uncertain", "replacement"] as const) {
			expect(
				sampleTrainingTurn({
					...input,
					mode,
					turnKey: "0".repeat(64),
					decisions: [decision, "unknown"],
				}),
			).toBeNull();
		}
		expect(
			sampleTrainingTurn({ ...input, mode, turnKey: "0", decisions: ["replacement"] }),
		).toBeNull();
	}
});

propTest(
	"duplicates and order do not change a sample, and skip or opt-out clears it",
	{ maxRuns: 100, failureDir: ".tmp/tear-failures" },
	property(
		gen.array(
			gen.constantFrom(
				"ordinary" as const,
				"uncertain" as const,
				"replacement" as const,
				"unknown" as const,
			),
			{ maxLength: 20 },
		),
		async (decisions) => {
			const turn = { ...input, decisions };
			const repeated = [...decisions, ...decisions].reverse();
			expect(sampleTrainingTurn({ ...turn, decisions: repeated })).toEqual(
				sampleTrainingTurn(turn),
			);
			expect(sampleTrainingTurn({ ...turn, mode: "off" })).toBeNull();
			expect(sampleTrainingTurn({ ...turn, mode: "on_demand" })).toBeNull();
			expect(sampleTrainingTurn({ ...turn, skipped: true })).toBeNull();
			expect(sampleTrainingTurn({ ...turn, mode: "intensive", skipped: true })).toBeNull();
		},
	),
);
