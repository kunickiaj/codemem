/** Most lookups finish sooner, and a message that flashes past is only noise. */
const SLOW_LOOKUP_MS = 1_000;

/** Run a memory lookup, telling the client when it is keeping the prompt waiting. */
export async function withLookupNotice(notifyLookup, sessionId, lookup) {
  if (!notifyLookup || !sessionId) return lookup();
  let shown = false;
  const send = (active) => {
    // The notice is advisory. It must not delay or fail the prompt.
    void Promise.resolve().then(() => notifyLookup({ sessionId, active })).catch(() => {});
  };
  const timer = setTimeout(() => {
    shown = true;
    send(true);
  }, SLOW_LOOKUP_MS);
  timer.unref?.();
  try {
    return await lookup();
  } finally {
    clearTimeout(timer);
    if (shown) send(false);
  }
}

/** Wrap a prompt's context builder so that a slow one is announced to the session's client. */
export function noticeSlowLookups(notifyLookup, build) {
  return (query, context = {}) =>
    withLookupNotice(notifyLookup, context.sessionID, () => build(query, context));
}
