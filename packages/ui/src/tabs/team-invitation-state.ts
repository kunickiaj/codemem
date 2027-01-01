/** How the Viewer opens and follows a Team invitation link. */
import { useEffect, useRef, useState } from "preact/hooks";
import { AccountRequestError } from "../lib/api/account";
import {
	forgetTeamInvitation,
	getTeamInvitation,
	openTeamInvitation,
	refreshTeamInvitation,
	signInForTeamInvitation,
	type TeamInvitationView,
	validInvitationBrowserUrl,
} from "../lib/api/team-invitation";
import { coordinatorJoinConfirmation } from "./coordinator-join-confirmation";
import { openSyncConfirmDialog } from "./sync/sync-dialogs";

const JOINING_POLL_MS = 2_000;
const REFRESH_MS = 15_000;
const REQUEST_FAILED = "codemem didn’t answer. Check that it’s running, then try again.";

const OPEN_REFUSALS: Record<string, string> = {
	account_invalid_request: "This isn’t a complete invitation link. Copy the whole link again.",
	local_identity_override_set:
		"CODEMEM_ACTOR_ID or CODEMEM_DEVICE_ID is set for codemem. Unset it, restart codemem, then open the link again.",
	team_invitation_not_opened:
		"This device can’t accept the invitation. It may already use another coordinator.",
};

const REPLACE = {
	title: "Replace the open invitation?",
	description:
		"This device already follows another invitation. If you replace it, you can open its link again later.",
	confirmLabel: "Replace invitation",
	cancelLabel: "Keep the open one",
	tone: "danger",
} as const;

const REMOVE = {
	title: "Remove this invitation?",
	description:
		"This device stops following the invitation. An admin can still approve it. To continue later, open the link again.",
	confirmLabel: "Remove invitation",
	cancelLabel: "Keep invitation",
	tone: "danger",
} as const;

/** Opens the link after the person answered what it asks. Null when they said no. */
async function openWithAnswers(link: string): Promise<TeamInvitationView | null> {
	const answers: { confirmCoordinatorJoin?: boolean; replaceOpen?: boolean } = {};
	// At most two questions, each asked once.
	for (let asked = 0; asked < 3; asked++) {
		const result = await openTeamInvitation(link, answers);
		if (!("question" in result)) return result;
		const join = result.question === "join_coordinator";
		const request = join
			? coordinatorJoinConfirmation(result.detail, result.pairedDevices)
			: REPLACE;
		if ((await openSyncConfirmDialog(request)) !== true) return null;
		if (join) answers.confirmCoordinatorJoin = true;
		else answers.replaceOpen = true;
	}
	return null;
}

export type TeamInvitationOpening =
	| { kind: "opened" | "declined" }
	/** This codemem doesn't accept these links. */
	| { kind: "unsupported" }
	| { kind: "refused"; text: string };

const ENDED: readonly string[] = ["joined", "cancelled", "expired", "unavailable"];
export const invitationEnded = (state: string) => ENDED.includes(state);

/** The newest answer. An answer to an older question must not undo what happened since. */
function useInvitationView() {
	const [view, setView] = useState<TeamInvitationView | null>(null);
	const revision = useRef(0);
	const show = (next: TeamInvitationView) => {
		revision.current += 1;
		setView(next);
	};
	const load = (answer: Promise<TeamInvitationView>) => {
		const asked = revision.current;
		// The next reading tries again. The first one fails while this codemem doesn't accept links.
		answer.then(
			(next) => revision.current === asked && show(next),
			() => {},
		);
	};
	return { view, show, load };
}

type InvitationView = ReturnType<typeof useInvitationView>;

function useInvitationReading({ view, load }: InvitationView, shown: boolean): void {
	useEffect(() => {
		const controller = new AbortController();
		load(getTeamInvitation(controller.signal));
		return () => controller.abort();
	}, []);

	const { key, state } = view?.invitation ?? { key: null, state: null };
	const joining = view?.joining === true;
	useEffect(() => {
		if (!shown || !key || !state || invitationEnded(state)) return;
		const read = () => load(joining ? getTeamInvitation() : refreshTeamInvitation(key));
		const timer = setInterval(read, joining ? JOINING_POLL_MS : REFRESH_MS);
		return () => clearInterval(timer);
	}, [shown, key, state, joining]);
}

type Run = (action: () => Promise<void>) => Promise<void>;

function useRequests() {
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const run: Run = async (action) => {
		setBusy(true);
		setError("");
		try {
			await action();
		} catch {
			setError(REQUEST_FAILED);
		} finally {
			setBusy(false);
		}
	};
	return { busy, error, run };
}

function useBrowserSignIn({ view, show }: InvitationView, run: Run) {
	const [blockedUrl, setBlockedUrl] = useState<string | null>(null);
	/** The state in which the browser was opened. Another one means that the browser is done. */
	const [openedIn, setOpenedIn] = useState<string | null>(null);
	const invitation = view?.invitation;
	const now = invitation ? `${invitation.key} ${invitation.state}` : "";

	const openPage = async (key: string, coordinator: string, target: Window | null) => {
		const result = await signInForTeamInvitation(key);
		if ("view" in result) {
			target?.close();
			show(result.view);
			return;
		}
		if (!validInvitationBrowserUrl(result.url, coordinator)) throw new Error("invalid_browser_url");
		if (target) target.location.replace(result.url);
		else setBlockedUrl(result.url);
		setOpenedIn(now);
		show(await getTeamInvitation());
	};

	const signIn = () => {
		if (!invitation) return;
		setBlockedUrl(null);
		// Opened by the click itself, because browsers block a window that comes later.
		const target = window.open("about:blank", "_blank");
		if (target) target.opener = null;
		void run(() =>
			openPage(invitation.key, invitation.coordinator, target).catch((cause) => {
				target?.close();
				throw cause;
			}),
		);
	};
	const signingIn = view?.joining === true || (now !== "" && openedIn === now);
	return { signIn, signingIn, blockedUrl: signingIn ? blockedUrl : null };
}

export function useTeamInvitation() {
	const current = useInvitationView();
	const { view, show } = current;
	const [shown, setShown] = useState(false);
	const { busy, error, run } = useRequests();
	const browser = useBrowserSignIn(current, run);
	useInvitationReading(current, shown);

	const open = async (link: string): Promise<TeamInvitationOpening> => {
		try {
			const opened = await openWithAnswers(link);
			if (!opened) return { kind: "declined" };
			show(opened);
			setShown(true);
			return { kind: "opened" };
		} catch (cause) {
			if (!(cause instanceof AccountRequestError)) return { kind: "refused", text: REQUEST_FAILED };
			if (cause.status === 404) return { kind: "unsupported" };
			return { kind: "refused", text: OPEN_REFUSALS[cause.code] ?? REQUEST_FAILED };
		}
	};

	const invitation = view?.invitation;
	const refresh = () =>
		run(async () => {
			if (invitation) show(await refreshTeamInvitation(invitation.key));
		});
	const remove = async () => {
		if (!invitation) return;
		if (!invitationEnded(invitation.state) && (await openSyncConfirmDialog(REMOVE)) !== true)
			return;
		await run(async () => {
			show(await forgetTeamInvitation(invitation.key));
			setShown(false);
		});
	};
	return { view, shown, setShown, busy, error, ...browser, open, refresh, remove };
}

export type TeamInvitationControls = ReturnType<typeof useTeamInvitation>;
