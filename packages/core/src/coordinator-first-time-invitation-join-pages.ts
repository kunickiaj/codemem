/**
 * What the invited person reads while finishing a first-time Team invitation in the browser. The
 * ordinary account link pages name internal IDs and say that linking changes no access, which isn't
 * true here. The sentence about memories comes from the plan that the admin approved.
 *
 * The coordinator stores no Team name, so these pages can't show one.
 */
import {
	AUTH_BROWSER_FORM_ACTIONS,
	buildPage,
	escapeHtml,
	form,
	profileMarkup,
	projectAccountProfileView,
	renderAuthLinkCompletionHopPage,
	renderAuthLinkStartPage,
} from "./coordinator-auth-browser-view.js";
import type { CoordinatorBrowserLinkPages } from "./coordinator-browser-link.js";
import type { FirstTimeInvitationBrowser } from "./coordinator-first-time-invitation-browser.js";
import type {
	FirstTimeJoin,
	FirstTimeJoinAccess,
} from "./coordinator-first-time-invitation-join-access.js";

const MEMORIES: Record<FirstTimeJoinAccess, string> = {
	all: "Memories shared with the Team will sync to this device.",
	some: "Some of the memories shared with the Team will sync to this device.",
	waiting: "An admin still has to add this device before it gets the Team’s memories.",
	none: "The Team doesn’t share any memories yet.",
};

interface JoinForm extends FirstTimeJoin {
	readonly issuer: string;
	readonly profile: unknown;
	readonly attemptId: string;
	readonly csrfToken: string;
}

function joinPage({ device, access, issuer, profile, attemptId, csrfToken }: JoinForm) {
	const deviceName = `<bdi>${escapeHtml(device.deviceName)}</bdi>`;
	const { confirmLink, cancelLink } = AUTH_BROWSER_FORM_ACTIONS;
	const actions =
		form(confirmLink, csrfToken, "Join Team", { attemptId }) +
		form(cancelLink, csrfToken, "Cancel", { attemptId, secondary: true });
	return buildPage(
		"Join the Team",
		`<h1>Join the Team</h1><p>An admin approved your invitation.</p>${profileMarkup(projectAccountProfileView(profile, issuer))}<section aria-label="Device"><dl><dt>Device name</dt><dd>${deviceName}</dd><dt>Device key</dt><dd><code>${escapeHtml(device.shortKey)}</code></dd></dl></section><p>Joining adds you to the Team and links this device to your account. ${MEMORIES[access]}</p><p>Only continue if you started this in codemem on ${deviceName} and the key matches.</p><div class="actions">${actions}</div>`,
		issuer,
		{ referrerPolicy: "same-origin" },
	);
}

/** The pages of one configured coordinator, or null where the review stopped matching. */
export function firstTimeInvitationLinkPages(
	store: Pick<FirstTimeInvitationBrowser, "readJoin">,
	config: Parameters<FirstTimeInvitationBrowser["readJoin"]>[1],
): CoordinatorBrowserLinkPages {
	return {
		confirm: async ({ profile, csrfToken, ...proof }) => {
			const join = await store.readJoin(proof, config);
			const { attemptId } = proof;
			return join && joinPage({ ...join, issuer: config.issuer, profile, attemptId, csrfToken });
		},
		finishing: async ({ destination, completionSecret, ...proof }) => {
			const join = await store.readJoin(proof, config);
			if (!join) return null;
			const { attemptId } = proof;
			return renderAuthLinkCompletionHopPage(
				{ destination, attemptId, completionSecret },
				{
					title: "Finishing in codemem",
					text: `You join the Team when codemem finishes on this device. ${MEMORIES[join.access]}`,
				},
			);
		},
		cancelled: () =>
			buildPage(
				"You didn’t join the Team",
				"<h1>You didn’t join the Team</h1><p>To join, return to codemem and sign in again.</p>",
			),
	};
}

export const renderFirstTimeInvitationStartPage: typeof renderAuthLinkStartPage = (input) =>
	renderAuthLinkStartPage(input, {
		title: "Sign in to join the Team",
		text: "Choose the Google account that you accepted the invitation with. You confirm before you join.",
	});
