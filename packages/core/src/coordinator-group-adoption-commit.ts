import type { AuthLinkBackend } from "./coordinator-auth-link.js";
import { requireReadBatch, writeGuarded } from "./coordinator-auth-read-set.js";
import {
	type AdoptionPlan,
	type AdoptionStop,
	planGroupAdoption,
} from "./coordinator-group-adoption-plan.js";
import {
	type AdoptionPreview,
	type AdoptionRefusal,
	type AdoptionRequest,
	previewGroupAdoption,
	readGroup,
} from "./coordinator-group-adoption-read.js";
import { type AdoptablePlan, adoptionStatements } from "./coordinator-group-adoption-write.js";
import { type ReviewedEdit, signerIsCurrent } from "./coordinator-space-audience-commit.js";
import { canBind } from "./coordinator-space-audience-read.js";
import type { StorageLayoutOptions } from "./coordinator-storage-layout.js";

/** The request of a preview, with what the admin reviewed. */
export interface AdoptionCommit
	extends AdoptionRequest,
		Pick<ReviewedEdit, "digest" | "signedBy"> {}

export type AdoptionCommitRefusal =
	| AdoptionRefusal
	| {
			readonly kind: "refused";
			readonly reason: "adoption_plan_changed" | "signer_not_current";
	  }
	| {
			readonly kind: "refused";
			readonly reason: "adoption_stopped";
			readonly stops: readonly AdoptionStop[];
	  };

export interface CommittedAdoption {
	readonly kind: "committed";
	readonly commitId: string;
	readonly plan: AdoptionPlan;
}

type Backend = Required<Pick<AuthLinkBackend, "first" | "readBatch" | "batch">>;

const refuse = <Reason extends string>(reason: Reason) => ({ kind: "refused", reason }) as const;

const isAdoptable = (plan: AdoptionPlan): plan is AdoptablePlan =>
	plan.stops.length === 0 && plan.coordinatorId !== null;

/**
 * Adopts the group in one transaction or batch: from then on the coordinator decides who is in
 * its Spaces. It works the plan out again, and writes only the plan that the admin reviewed. A
 * refusal changes nothing. Nobody gets access that they didn't have.
 */
export async function commitGroupAdoption(
	backend: Backend,
	input: AdoptionCommit,
	options: StorageLayoutOptions = {},
): Promise<CommittedAdoption | AdoptionCommitRefusal> {
	const reading = await readGroup(backend, input, options);
	if ("kind" in reading) return reading;
	const { snapshot, groupState, guards } = reading;
	const { enrollments, refusedDeviceIds: refusedInGroup } = snapshot;
	if (!(await signerIsCurrent({ enrollments, refusedInGroup }, input.signedBy)))
		return refuse("signer_not_current");

	const plan = await planGroupAdoption({ snapshot, exports: input.exports });
	if (plan.digest !== input.digest) return refuse("adoption_plan_changed");
	if (!isAdoptable(plan)) return { ...refuse("adoption_stopped"), stops: plan.stops };

	const commitId = globalThis.crypto.randomUUID();
	const writes = adoptionStatements({
		plan,
		groupState,
		commitId,
		signedBy: input.signedBy.deviceId,
		now: new Date().toISOString(),
	});
	if (![...guards, ...writes].every(({ values }) => canBind(values)))
		return refuse("adoption_too_large");
	const written = await writeGuarded(backend, guards, writes);
	if (written !== "committed") return refuse("adoption_plan_changed");
	return { kind: "committed", commitId, plan };
}

/** What a store offers the adoption routes. */
export interface GroupAdoptionOperations {
	/** Writes nothing. */
	preview(request: AdoptionRequest): Promise<AdoptionPreview | AdoptionRefusal>;
	commit(request: AdoptionCommit): Promise<CommittedAdoption | AdoptionCommitRefusal>;
}

export function groupAdoptionOperations(
	backend: AuthLinkBackend,
	options: StorageLayoutOptions = {},
): GroupAdoptionOperations {
	const atomic: Backend = { ...backend, readBatch: requireReadBatch(backend).readBatch };
	return {
		preview: (request) => previewGroupAdoption(atomic, request, options),
		commit: (request) => commitGroupAdoption(atomic, request, options),
	};
}
