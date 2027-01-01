import {
	type CoordinatorAppBrowserAuthOptions,
	type CoordinatorRequestRateLimitOptions,
	type CoordinatorRequestVerifier,
	type CoordinatorRuntimeDeps,
	type CreateCoordinatorAppOptions,
	createCoordinatorApp,
	type RelayHealthProbeEnrollment,
} from "./coordinator-api.js";
import type { CoordinatorDeviceRevocationContext } from "./coordinator-device-revocation-route.js";
import type { InviteTokenKeyInput } from "./coordinator-invite-token-seal.js";
import type { CoordinatorRelayAdmissionRuntimeOptions } from "./coordinator-relay-admission-route.js";
import { D1CoordinatorStore, type D1DatabaseLike } from "./d1-coordinator-store.js";
import {
	configuredProbe,
	RelayHealthMonitor,
	type RelayHealthRuntimeOptions,
	type RelayHealthServerHook,
} from "./relay-health.js";
import { d1RelayHealthPublisher } from "./relay-health-storage.js";

export interface CreateD1CoordinatorAppOptions {
	db: D1DatabaseLike;
	adminSecret?: string | null;
	now?: () => string;
	requestVerifier: CoordinatorRequestVerifier;
	requestRateLimit?: CoordinatorRequestRateLimitOptions;
	sourceAttachmentAck?: boolean;
	sourceAttachmentAdmin?: boolean;
	/** Explicit opt-in for an admin's review and approval of invited people. */
	personInvitationReviews?: boolean;
	/** Creates no invitation by email and starts no sign-in from one. Nobody could finish it here. */
	personInvitationsOff?: boolean;
	testSourceAttachmentRecovery?: boolean;
	managedTransfers?: CreateCoordinatorAppOptions["managedTransfers"];
	deviceRevocation?: CoordinatorDeviceRevocationContext;
	relayAdmission?: CoordinatorRelayAdmissionRuntimeOptions;
	relayHealth?: RelayHealthRuntimeOptions;
	/**
	 * Instrumentation only, for a runtime whose monitor lives elsewhere, such as a
	 * Worker that forwards samples to a Durable Object. Ignored when `relayHealth` is enabled.
	 */
	relayHealthInstrumentation?: RelayHealthServerHook;
	/** Configured relay health probe enrollments, labeled as service devices in device listings. */
	relayHealthProbes?: readonly RelayHealthProbeEnrollment[];
	recipientInviteCoordinatorId?: string;
	/** Invitation token keys. A Worker passes its CODEMEM_INVITE_TOKEN_KEY bindings. */
	inviteTokenKeys?: InviteTokenKeyInput;
	browserAuth?:
		| Exclude<CoordinatorAppBrowserAuthOptions, { kind: "ready" }>
		| Omit<Extract<CoordinatorAppBrowserAuthOptions, { kind: "ready" }>, "storeFactory">;
}

export function createD1CoordinatorApp(
	opts: CreateD1CoordinatorAppOptions,
): ReturnType<typeof createCoordinatorApp> {
	const db = opts.db;
	const runtime: CoordinatorRuntimeDeps = {
		adminSecret: () => String(opts.adminSecret ?? "").trim() || null,
		now: opts.now ?? (() => new Date().toISOString()),
	};
	return createCoordinatorApp({
		sourceAttachmentAck: opts.sourceAttachmentAck,
		sourceAttachmentAdmin: opts.sourceAttachmentAdmin,
		personInvitationReviews: opts.personInvitationReviews,
		personInvitationsOff: opts.personInvitationsOff,
		testSourceAttachmentRecovery: opts.testSourceAttachmentRecovery,
		managedTransfers: opts.managedTransfers,
		relayHealth: createD1HealthMonitor(opts.relayHealth, db) ?? opts.relayHealthInstrumentation,
		relayHealthProbes: opts.relayHealth?.enabled
			? configuredProbe(opts.relayHealth)
			: opts.relayHealthProbes,
		storeFactory: () => new D1CoordinatorStore(db, { inviteTokenKeys: opts.inviteTokenKeys }),
		deviceRevocation: opts.deviceRevocation,
		recipientInviteCoordinatorId: opts.recipientInviteCoordinatorId,
		runtime,
		requestVerifier: opts.requestVerifier,
		requestRateLimit: opts.requestRateLimit,
		relayAdmission: opts.relayAdmission
			? {
					...opts.relayAdmission,
					open: () => ({
						database: {
							query: async (sql, values) =>
								(
									await db
										.prepare(sql)
										.bind(...values)
										.all()
								).results,
							insertReturning: (sql, values) =>
								db
									.prepare(sql)
									.bind(...values)
									.first(),
						},
						close: () => {},
					}),
				}
			: undefined,
		browserAuth:
			opts.browserAuth?.kind === "ready"
				? {
						...opts.browserAuth,
						storeFactory: () =>
							new D1CoordinatorStore(db, { inviteTokenKeys: opts.inviteTokenKeys }),
					}
				: opts.browserAuth,
	});
}

function createD1HealthMonitor(
	options: RelayHealthRuntimeOptions | undefined,
	db: D1DatabaseLike,
): RelayHealthMonitor | undefined {
	if (!options?.enabled) return undefined;
	const monitor = new RelayHealthMonitor({
		...options,
		publish: d1RelayHealthPublisher(db, options),
	});
	options.onMonitor(monitor);
	return monitor;
}
