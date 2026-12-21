import { requestRegistration } from "./recall-socket.js";

// Leave time for a refresh and stop sending a lease before the Viewer's 60s deadline.
const REFRESH_MS = 50000;
const USE_UNTIL_MS = 55000;
const MAX_SESSIONS = 128;

async function discover(target, signal) {
  const response = await fetch(target.profileUrl, {
    method: "GET", redirect: "error", cache: "no-store",
    signal: AbortSignal.any([signal, AbortSignal.timeout(750)]),
  });
  if (!response.ok) {
    await response.body?.cancel();
    return;
  }
  if (target.matches(await response.json())) return response.headers.get("X-Codemem-Registration");
}

function revoke(ticket) {
  if (ticket) void requestRegistration(ticket.path, { revoke: ticket.lease });
}

async function acquire(target, location, signal, sessionID, verify, current) {
  const path = await discover(target, signal);
  if (!path || !await verify() || !current()) return;
  const { root, canonical, directory } = location;
  const started = performance.now();
  const lease = await requestRegistration(path, {
    db_path: target.dbPath, identity_target: target.identityTarget,
    sessionID, root, canonical, directory,
  });
  if (!lease) return;
  return { path, lease, started };
}

function createSessions(target, location, signal) {
  const sessions = new Map();
  const invalidate = (id) => {
    const entry = sessions.get(id);
    sessions.delete(id);
    revoke(entry?.ticket);
    revoke(entry?.provisional);
  };
  const clear = () => {
    for (const id of sessions.keys()) invalidate(id);
  };
  signal.addEventListener("abort", clear, { once: true });
  const active = () => {
    if (!signal.aborted && location.current()) return true;
    clear();
    return false;
  };
  const read = (id, cwd) => {
    if (!active() || (cwd !== undefined && cwd !== location.root && cwd !== location.directory)) return;
    const ticket = sessions.get(id)?.ticket;
    if (ticket && performance.now() - ticket.started < USE_UNTIL_MS) return ticket.lease;
  };
  const prepare = async (id, owned) => {
    if (!active() || typeof id !== "string" || !id.trim()) return;
    if (!sessions.has(id) && sessions.size >= MAX_SESSIONS) invalidate(sessions.keys().next().value);
    const entry = sessions.get(id) ?? {};
    sessions.set(id, entry);
    // Moves and deletion retire the entry even if the host later reuses the same ID.
    const current = () => active() && sessions.get(id) === entry;
    const verify = async () => {
      if (!current()) return false;
      if (!await owned() && current()) invalidate(id);
      return current();
    };
    if (!await verify() || !current()) return;
    if (!entry.ticket || performance.now() - entry.ticket.started >= REFRESH_MS) {
      entry.pending ??= refresh({ entry, current, verify, id, target, location, signal });
      await entry.pending;
    }
    return current;
  };
  return { read, invalidate, prepare, clear };
}

async function refresh({ entry, current, verify, id, target, location, signal }) {
  try {
    const ticket = await acquire(target, location, signal, id, verify, current);
    if (!ticket) return;
    if (!current()) return revoke(ticket);
    entry.provisional = ticket;
    if (!await verify() || !current()) return;
    const previous = entry.ticket;
    entry.ticket = ticket;
    entry.provisional = undefined;
    if (previous?.lease !== ticket.lease) revoke(previous);
  } catch {
    // An older or unavailable Viewer still supports ordinary recall.
    if (current()) revoke(entry.provisional);
  } finally {
    entry.provisional = undefined;
    entry.pending = undefined;
  }
}

export function viewerRegistration(target) {
  if (!/^http:\/\/(?:127\.0\.0\.1|\[::1\]):\d{1,5}\/api\/prompt-pack-profile$/.test(target.profileUrl)) return;
  let sessions;
  return {
    start(location, signal) {
      sessions = createSessions(target, location, signal);
      return sessions;
    },
    headers(sessionID, cwd) {
      const lease = sessions?.read(sessionID, cwd);
      return lease ? { "X-Codemem-Checkout-Lease": lease } : {};
    },
  };
}
