import { type AdminWork, createAdminWork } from "@codemem/core";
import { type Context, Hono } from "hono";

/*
 * Requests that an admin waits for, and that can wait for the coordinator's request limit. The page
 * names each one with an ID of its own, and asks with that ID how far it is. The answer to the
 * request itself comes when the work is done. When the page goes away during or after such a wait,
 * nothing more is sent.
 */

export const ADMIN_WORK_PATH = "/api/sync/admin-work";
export const WORK_ID_HEADER = "X-Codemem-Work-Id";
const WORK_ID = /^[\w-]{16,64}$/u;

const running = new Map<string, AdminWork>();

export async function doAdminWork<T>(c: Context, run: (work: AdminWork) => Promise<T>): Promise<T> {
	const work = createAdminWork({ signal: c.req.raw.signal });
	const id = c.req.header(WORK_ID_HEADER) ?? "";
	if (!WORK_ID.test(id) || running.has(id)) return run(work);
	running.set(id, work);
	try {
		return await run(work);
	} finally {
		running.delete(id);
	}
}

export function adminWorkRoutes() {
	const app = new Hono();
	app.get(`${ADMIN_WORK_PATH}/:id`, (c) => {
		c.header("Cache-Control", "no-store");
		return c.json({ progress: running.get(c.req.param("id"))?.progress() ?? null });
	});
	return app;
}
