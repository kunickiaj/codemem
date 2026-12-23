import { requestRegistration } from "./recall-socket.js";

// Leave time for a refresh and stop sending a lease before the Viewer's 60s deadline.
const REFRESH_MS = 50000;
const USE_UNTIL_MS = 55000;
const MAX_SESSIONS = 128;
// Retrieval can beat either initial registration or renewal.
const REGISTRATION_WAIT_MS = 250;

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

async function within(promise, ms) {
  let timer;
  const expired = new Promise((resolve) => { timer = setTimeout(resolve, ms); });
  await Promise.race([promise, expired]);
  clearTimeout(timer);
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

/** Forget a lease, and let the next retrieval wait briefly for its replacement. */
function startOver(entry) {
  entry.ticket = undefined;
  entry.waitedFor = undefined;
  entry.registration?.resolve();
  entry.registration = undefined;
}

// A late tool step must neither wait again nor consume the next prompt's wait.
// The inbox event that starts renewal can arrive after the lookup.
function registrationWait(entry, messageId) {
  if (!entry || entry.waitedFor === messageId) return;
  entry.waitedFor = messageId;
  if (entry.ticket && performance.now() - entry.ticket.started < REFRESH_MS) return;
  entry.registration ??= Promise.withResolvers();
  return entry.registration.promise;
}

function createSessions(target, location, signal) {
  const sessions = new Map();
  const invalidate = (id) => {
    const entry = sessions.get(id);
    sessions.delete(id);
    revoke(entry?.ticket);
    revoke(entry?.provisional);
    entry?.registration?.resolve();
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
  function track(id) {
    if (!active() || typeof id !== "string" || !id.trim()) return;
    // Retrieval and inbox registration can arrive in either order. Reserve the
    // same entry so a deletion cannot look like a session that never started.
    if (!sessions.has(id) && sessions.size >= MAX_SESSIONS) invalidate(sessions.keys().next().value);
    const entry = sessions.get(id) ?? {};
    sessions.set(id, entry);
    return { entry, current: () => active() && sessions.get(id) === entry };
  }
  const settled = (id, messageId = null) => registrationWait(track(id)?.entry, messageId);
  const prepare = async (id, owned) => {
    const tracked = track(id);
    if (!tracked) return;
    const { entry, current } = tracked;
    entry.owned = owned;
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
  // Each Viewer process has its own registration address, and knows only its own leases.
  function renew(id, path) {
    const entry = sessions.get(id);
    if (!path || !entry?.ticket || entry.ticket.path === path) return;
    startOver(entry);
    void prepare(id, entry.owned).catch(() => invalidate(id));
  }
  return { read, invalidate, prepare, clear, track, settled, renew };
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
    entry.registration?.resolve();
    entry.registration = undefined;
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
    async capture(sessionID, cwd, { waitForLease, path, messageId }) {
      if (!sessions) return;
      const owner = sessions;
      const tracked = owner.track(sessionID);
      owner.renew(sessionID, path);
      const registering = waitForLease && owner.settled(sessionID, messageId);
      if (registering) await within(registering, REGISTRATION_WAIT_MS);
      const lease = owner.read(sessionID, cwd);
      return () => {
        if (sessions !== owner || !tracked?.current()) return;
        // A registration that finishes during retrieval owns future requests only.
        if (!lease) return {};
        if (owner.read(sessionID, cwd) === lease) return { "X-Codemem-Checkout-Lease": lease };
      };
    },
    headers(sessionID, cwd) {
      const lease = sessions?.read(sessionID, cwd);
      return lease ? { "X-Codemem-Checkout-Lease": lease } : {};
    },
  };
}
