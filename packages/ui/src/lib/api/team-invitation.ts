/** The Viewer's requests for accepting a Team invitation on this device. */
import type { TeamInvitationViewV1 } from "@codemem/core/recipient-policy-contract";
import { requestAccount } from "./account";
import type { PairedDeviceLoss } from "./sync";

export type TeamInvitationView = TeamInvitationViewV1;

/** What the person has to answer before this device opens the link. */
export type TeamInvitationQuestion =
	| { question: "join_coordinator"; detail: string; pairedDevices: PairedDeviceLoss[] }
	| { question: "replace_open" };

const ROOT = "/api/account/team-invitation";
const post = <T>(action: string, body: Record<string, string | boolean>) =>
	requestAccount<T>(`${ROOT}/${action}`, { method: "POST", body });

/** A link of a Team invitation, as the coordinator makes it. Everything else is an older code. */
export function isTeamInvitationLink(value: string): boolean {
	try {
		return new URL(value.trim()).pathname === "/person-invitations/v1";
	} catch {
		return false;
	}
}

export const getTeamInvitation = (signal?: AbortSignal) =>
	requestAccount<TeamInvitationView>(ROOT, { signal });

export const openTeamInvitation = (
	link: string,
	answers: { confirmCoordinatorJoin?: boolean; replaceOpen?: boolean } = {},
) => post<TeamInvitationView | TeamInvitationQuestion>("open", { link, ...answers });

export const refreshTeamInvitation = (key: string) => post<TeamInvitationView>("refresh", { key });

export const forgetTeamInvitation = (key: string) => post<TeamInvitationView>("forget", { key });

export const signInForTeamInvitation = (key: string) =>
	post<{ url: string } | { view: TeamInvitationView }>("sign-in", { key });

/** Whether the browser may open this address for the invitation of that coordinator. */
export function validInvitationBrowserUrl(value: string, coordinator: string): boolean {
	try {
		const url = new URL(value);
		const paths = ["/auth/person-invitations/start", "/auth/link/start"];
		return url.origin === coordinator && paths.includes(url.pathname) && !url.username && !url.hash;
	} catch {
		return false;
	}
}
