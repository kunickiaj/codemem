import { afterEach, expect, it, vi } from "vitest";

import { importCoordinatorInvite } from "./sync";

afterEach(() => vi.unstubAllGlobals());

it("keeps the code of a Project invitation refused because of the admin secret variable", async () => {
	const refusal = { error: "invite_admin_secret_variable_set", detail: "Unset the variable." };
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => Response.json(refusal, { status: 400 })),
	);

	await expect(
		importCoordinatorInvite("project-invite", undefined, "project_share_invite"),
	).rejects.toMatchObject({ errorCode: refusal.error, message: refusal.detail });
});
