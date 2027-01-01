/** The Viewer's requests for accepting a Team invitation. The account guard covers this path. */
import {
	CoordinatorJoinConfirmationRequiredError,
	InvitationReplacementRequiredError,
	LocalIdentitySwitchError,
	parsePersonInvitationLink,
	TEAM_INVITATION_JOIN_WARNING,
} from "@codemem/core";
import { type Context, Hono } from "hono";
import type { TeamInvitationService } from "../account/team-invitation.js";
import { readAccountBody } from "./account-operations.js";

export const TEAM_INVITATION_PATH = "/api/account/team-invitation";
const INVALID = { error: "account_invalid_request" } as const;
const CHANGED = { error: "team_invitation_changed" } as const;

/** What the person has to answer first, or why the link can't be opened. No error's own text. */
function openRefusal(c: Context, error: unknown): Response {
	if (error instanceof CoordinatorJoinConfirmationRequiredError) {
		const { paired_devices: pairedDevices } = error.preview;
		return c.json({
			question: "join_coordinator",
			detail: TEAM_INVITATION_JOIN_WARNING,
			pairedDevices,
		});
	}
	if (error instanceof InvitationReplacementRequiredError)
		return c.json({ question: "replace_open" });
	if (error instanceof LocalIdentitySwitchError) return c.json({ error: error.code }, 409);
	return c.json({ error: "team_invitation_not_opened" }, 409);
}

async function keyOf(c: Context): Promise<string | null> {
	const body = await readAccountBody(c.req.raw, ["key"]);
	return typeof body?.key === "string" && /^[a-f0-9]{64}$/u.test(body.key) ? body.key : null;
}

export function teamInvitationRoutes(service: TeamInvitationService): Hono {
	const app = new Hono();
	app.get(TEAM_INVITATION_PATH, (c) => c.json(service.view()));
	app.post(`${TEAM_INVITATION_PATH}/open`, async (c) => {
		const body = await readAccountBody(
			c.req.raw,
			["link"],
			["confirmCoordinatorJoin", "replaceOpen"],
			4096,
		);
		const link = parsePersonInvitationLink(body?.link);
		if (!body || !link) return c.json(INVALID, 400);
		try {
			const confirmCoordinatorJoin = body.confirmCoordinatorJoin === true;
			const replaceOpen = body.replaceOpen === true;
			return c.json(service.open(link, { confirmCoordinatorJoin, replaceOpen }));
		} catch (error) {
			return openRefusal(c, error);
		}
	});
	app.post(`${TEAM_INVITATION_PATH}/refresh`, async (c) => {
		const key = await keyOf(c);
		if (!key) return c.json(INVALID, 400);
		const view = await service.refresh(key);
		return view ? c.json(view) : c.json(CHANGED, 409);
	});
	app.post(`${TEAM_INVITATION_PATH}/sign-in`, async (c) => {
		const key = await keyOf(c);
		if (!key) return c.json(INVALID, 400);
		const result = await service.signIn(key);
		return result ? c.json(result) : c.json(CHANGED, 409);
	});
	app.post(`${TEAM_INVITATION_PATH}/forget`, async (c) => {
		const key = await keyOf(c);
		return key ? c.json(service.forget(key)) : c.json(INVALID, 400);
	});
	return app;
}
