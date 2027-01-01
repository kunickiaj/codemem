/** A coordinator app with real browser sign-in over a synthetic provider, for person invitations. */
import { createCoordinatorApp } from "./coordinator-api.js";
import {
	type CoordinatorBrowserAuthStore,
	captureCoordinatorBrowserAuthOptions,
	createCoordinatorBrowserAuth,
} from "./coordinator-browser-auth-app.js";
import { importBrowserCsrfKey } from "./coordinator-browser-csrf.js";
import type { CoordinatorDeviceAuthLinkStore } from "./coordinator-device-auth-link.js";
import { oidcFixture, PROVIDER } from "./coordinator-oidc-test-fixtures.js";
import type { CoordinatorStore } from "./coordinator-store-contract.js";
import { createInMemoryRequestRateLimiter } from "./request-rate-limit.js";
import { verifySignature } from "./sync-auth.js";

export const SIGN_IN_ORIGIN = new URL(PROVIDER.redirectUri).origin;
const GOOGLE = "https://accounts.google.com";

/** What both concrete stores are: the app's store and the browser sign-in's. */
export type PersonSignInStore = CoordinatorStore &
	CoordinatorBrowserAuthStore &
	CoordinatorDeviceAuthLinkStore;

export async function personSignInApp(
	storeFactory: () => PersonSignInStore,
	options: Partial<Record<"revision" | "redirectUri" | "coordinatorId" | "adminSecret", string>> & {
		/** Serves the admin's review and approval, which need signed requests. */
		reviews?: true;
		/** False as on a coordinator whose Team invitations are turned off. */
		joins?: boolean;
		/** False as with Space invitations off. Null leaves the option out. */
		spaces?: boolean | null;
		/** Another app's Google, so that a sign-in can go on here. */
		oidc?: ReturnType<typeof oidcFixture>;
		/** Unauthenticated requests that one address can send to one path in a minute. */
		perAddress?: number;
		/** Requests that a device, or all admins together, can send in a minute. */
		readLimit?: number;
		mutationLimit?: number;
	} = {},
) {
	const redirectUri = options.redirectUri ?? PROVIDER.redirectUri;
	const oidc = options.oidc ?? oidcFixture({ issuer: GOOGLE, redirectUri });
	const secret = options.adminSecret ?? crypto.randomUUID();
	// Each sign-in comes from its own client, so rate limits don't join unrelated checks.
	const client = { id: 0 };
	const clientKey = () => `client-${client.id}`;
	const snapshot = captureCoordinatorBrowserAuthOptions({
		config: {
			enabled: true,
			coordinatorId: options.coordinatorId ?? "coordinator",
			issuer: GOOGLE,
			clientId: PROVIDER.clientId,
			clientSecret: PROVIDER.clientSecret,
			redirectUri,
			revision: options.revision ?? "a".repeat(64),
		},
		csrfKey: await importBrowserCsrfKey(new Uint8Array(32).fill(7)),
		oidcOptions: { fetch: oidc.fetch },
		personInvitationJoins: options.joins ?? true,
		spaceInvitations: options.spaces === null ? undefined : (options.spaces ?? true),
	});
	const browser = await createCoordinatorBrowserAuth(
		snapshot,
		storeFactory(),
		createInMemoryRequestRateLimiter(),
	);
	if (!browser.ok) throw new Error(`browser auth: ${browser.error}`);
	const app = createCoordinatorApp({
		storeFactory,
		runtime: { adminSecret: () => secret, now: () => new Date().toISOString() },
		requestVerifier: async (input) =>
			options.reviews === true &&
			verifySignature({ ...input, bodyBytes: Buffer.from(input.bodyBytes) }),
		personInvitationReviews: options.reviews,
		requestRateLimit: {
			readLimit: options.readLimit,
			mutationLimit: options.mutationLimit ?? 1000,
			unauthenticatedMutationLimit: options.perAddress ?? 1000,
		},
		browserAuth: {
			kind: "ready",
			auth: browser.auth,
			storeFactory,
			clientKey,
			clientAddress: clientKey,
		},
	});
	return { app, oidc, secret, client };
}
