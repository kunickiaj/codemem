/**
 * Accepting a Team invitation from the Viewer. The store holds how far the invitation is, and this
 * holds the second sign-in while it runs, because that one waits for the browser. No answer carries
 * the link or its token. The Team's name is only here in memory, and only after this device joined.
 */
import {
	type AcceptedInvitation,
	forgetAcceptedInvitation,
	type InvitationConfirmations,
	type InvitationProgress,
	type InvitedDevice,
	invitedDevice,
	type JoinInvitationResult,
	joinApprovedInvitation,
	listAcceptedInvitations,
	openPersonInvitation,
	type PersonInvitationLink,
	refreshInvitation,
	settleExpiredInvitation,
	startInvitationSignIn,
	type TeamInvitationViewV1,
} from "@codemem/core";

export type TeamInvitationBrowser = { url: string } | { view: TeamInvitationViewV1 };

export class TeamInvitationService {
	readonly #device: InvitedDevice;
	readonly #needsRestart: boolean;
	/** The second sign-in. Never rejects. */
	#running: Promise<void> | null = null;
	#asking: { readonly key: string; readonly answer: Promise<InvitationProgress | null> } | null =
		null;
	#problem: TeamInvitationViewV1["problem"] = null;
	#joined: ({ key: string } & NonNullable<TeamInvitationViewV1["joined"]>) | null = null;
	/** Ends with the next thing the person does, so that older answers are neither saved nor shown. */
	#turn = new AbortController();
	#closed = false;

	/**
	 * `started` is what the service started with. It sets up sync, and relay with its coordinator,
	 * only then, so a device that had neither needs a restart after joining.
	 */
	constructor(
		device: InvitedDevice,
		started: { readonly syncEnabled: boolean; readonly syncCoordinatorUrl: string },
	) {
		this.#device = device;
		this.#needsRestart = !started.syncEnabled || !started.syncCoordinatorUrl.trim();
	}

	#newest(): AcceptedInvitation | null {
		return listAcceptedInvitations(this.#device.store.db)[0] ?? null;
	}

	#current(key: string): AcceptedInvitation | null {
		const invitation = this.#newest();
		return invitation?.key === key ? invitation : null;
	}

	#nextTurn(): AbortSignal {
		this.#turn.abort();
		this.#turn = new AbortController();
		this.#asking = null;
		this.#problem = null;
		return this.#turn.signal;
	}

	/** For the start of the Viewer. What the person does meanwhile ends it like any other request. */
	async settleExpired(): Promise<void> {
		const { signal } = this.#turn;
		await settleExpiredInvitation(this.#device, (invitation) => this.#ask(invitation, signal));
	}

	view(): TeamInvitationViewV1 {
		const invitation = this.#newest();
		const isJoined = invitation?.state === "joined";
		// Not while the setup of this device still fails.
		const team = isJoined && this.#joined?.key === invitation.key ? this.#joined : null;
		return {
			version: 1,
			device: invitation && invitedDevice(this.#device),
			invitation: invitation && {
				key: invitation.key,
				coordinator: invitation.origin,
				state: invitation.state,
				expiresAt: invitation.expiresAt,
			},
			problem: this.#problem,
			joining: this.#running !== null,
			joined: team && { teamName: team.teamName, access: team.access },
			restartNeeded: isJoined && this.#needsRestart,
		};
	}

	/** Throws what `openPersonInvitation` throws. */
	open(link: PersonInvitationLink, confirmations: InvitationConfirmations): TeamInvitationViewV1 {
		const before = this.#newest()?.key;
		const { key } = openPersonInvitation(link, this.#device, confirmations);
		if (key !== before) this.#nextTurn();
		return this.view();
	}

	/** Null for another invitation than the newest. */
	async refresh(key: string): Promise<TeamInvitationViewV1 | null> {
		const invitation = this.#current(key);
		if (!invitation) return null;
		// The running sign-in asks by itself once it ends.
		if (this.#running) return this.view();
		const { signal } = this.#turn;
		const progress = await this.#ask(invitation, signal);
		if (!this.#current(key)) return null;
		if (!signal.aborted) this.#problem = progress ? progress.problem : "unknown";
		return this.view();
	}

	/** One request at a time, so that an older answer can't arrive after a newer one. */
	#ask(invitation: AcceptedInvitation, signal: AbortSignal): Promise<InvitationProgress | null> {
		const { key } = invitation;
		if (this.#asking?.key === key) return this.#asking.answer;
		const answer = refreshInvitation(invitation, { ...this.#device, signal })
			.catch(() => null)
			.finally(() => {
				if (this.#asking?.answer === answer) this.#asking = null;
			});
		this.#asking = { key, answer };
		return answer;
	}

	/** Starts the first sign-in, or after the approval the second. Null for another invitation. */
	async signIn(key: string): Promise<TeamInvitationBrowser | null> {
		if (!this.#current(key)) return null;
		const signal = this.#nextTurn();
		await this.#running;
		// Meanwhile, the person may have removed the invitation or started again.
		const invitation = this.#current(key);
		if (!invitation || invitation.token === null) return null;
		if (this.#closed || signal.aborted) return { view: this.view() };
		const url = await (invitation.state === "approved"
			? this.#join(invitation, signal)
			: this.#startSignIn(invitation, signal));
		if (!this.#current(key)) return null;
		return url && !signal.aborted ? { url } : { view: this.view() };
	}

	forget(key: string): TeamInvitationViewV1 {
		if (this.#current(key)) this.#nextTurn();
		forgetAcceptedInvitation(this.#device.store.db, key);
		return this.view();
	}

	/** Stops a sign-in that still waits for the browser, and starts no other. */
	async close(): Promise<void> {
		this.#closed = true;
		this.#turn.abort();
		await this.#running;
	}

	async #startSignIn(invitation: AcceptedInvitation, signal: AbortSignal): Promise<string | null> {
		const started = await startInvitationSignIn(invitation, { ...this.#device, signal });
		if (started.kind === "open_browser") return started.url;
		if (!signal.aborted) this.#problem = started.reason;
		return null;
	}

	/** Resolves with the browser's address, or with null once the sign-in ended without one. */
	#join(invitation: AcceptedInvitation, signal: AbortSignal): Promise<string | null> {
		const device = { ...this.#device, signal };
		return new Promise((resolve) => {
			this.#running = joinApprovedInvitation(invitation, device, resolve)
				.catch((): JoinInvitationResult => ({ kind: "failed", reason: "unknown" }))
				.then((result) => {
					this.#running = null;
					this.#finish(invitation.key, result, signal);
				})
				.finally(() => resolve(null));
		});
	}

	#finish(key: string, result: JoinInvitationResult, signal: AbortSignal): void {
		if (result.kind === "joined") {
			const { teamName, access, progress } = result;
			this.#joined = { key, teamName, access };
			if (!signal.aborted) this.#problem = progress.problem;
			return;
		}
		// The person went on to something else, which also ended this.
		if (signal.aborted) return;
		this.#problem = result.kind === "failed" ? result.reason : result.kind;
	}
}
