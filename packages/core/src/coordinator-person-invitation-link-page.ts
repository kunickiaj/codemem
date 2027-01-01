/**
 * What someone sees who opens a Team invitation link in a browser. The link is for codemem, so the
 * page says how to use it there, also with a codemem that is too old to know these links. The token
 * is in the link's fragment, which the browser doesn't send. So every link gets the same page, and
 * it can't say anything about the invitation or its Team.
 */
import type { Hono } from "hono";
import { buildPage } from "./coordinator-auth-browser-view.js";
import { PERSON_INVITATION_LINK_PATH } from "./coordinator-person-invitation.js";

/** The first release that can accept these links. */
const MIN_VERSION = "0.56.0";
const INSTALL_URL = "https://github.com/kunickiaj/codemem#quick-start";
const TITLE = "Accept your invitation in codemem";

const STEPS = [
	`Install codemem on your computer, or update it to version ${MIN_VERSION} or later. <a href="${INSTALL_URL}">Installation instructions</a>`,
	"Copy the full address of this page from the browser’s address bar.",
	"In the codemem Viewer, open <strong>Sharing</strong>, then <strong>Invitations</strong>. Select <strong>Review an invite</strong> and paste the address.",
];

const CONTENT = `<h1>${TITLE}</h1><ol>${STEPS.map((step) => `<li>${step}</li>`).join("")}</ol><p>To accept in a terminal instead, run this command with the address in quotes:</p><p><code>codemem coordinator invitation accept "ADDRESS"</code></p><p>If codemem says the invitation is invalid, check your codemem version. Versions before ${MIN_VERSION} can’t read this address.</p><p class="note">Do not share this address.</p>`;

export function registerPersonInvitationLinkPage(app: Hono): void {
	app.get(PERSON_INVITATION_LINK_PATH, async () => {
		const { body, headers } = await buildPage(TITLE, CONTENT);
		return new Response(body, { headers });
	});
}
