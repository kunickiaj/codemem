// This internal evaluation client receives only a registration ID. Checkout
// facts never cross the HTTP boundary or enter the message transformer.
export const viewerCheckoutShadow = (target, location) => {
  const { host, port, dbPath, identityTarget } = target;
  if (!["127.0.0.1", "[::1]"].includes(host) || !/^\d{1,5}$/.test(port)) return;
  let id;
  let seq = 0;
  let stopped = false;
  const post = (event) => fetch(`http://${host}:${port}/api/checkout-shadow`, {
    method: "POST",
    redirect: "error",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ db_path: dbPath, identity_target: identityTarget, event }),
    signal: AbortSignal.timeout(2000),
  });
  let tail = Promise.resolve();
  let pending = 0;
  const stop = () => {
    stopped = true;
    if (!id) return;
    const event = { kind: "stop", id, seq: ++seq };
    id = undefined;
    return post(event).catch(() => {});
  };
  // Only the shadow sends wait for one another. Disposal skips queued work.
  const send = (kind, sessionID) => {
    if (!id || stopped) return;
    if (typeof sessionID !== "string" || sessionID.length > 512 || !sessionID.trim()) return;
    if (pending >= 16) return stop();
    pending++;
    tail = tail.then(async () => {
      if (stopped) return;
      const response = await post({ kind, id, seq: ++seq, sessionID });
      if (!response.ok) await stop();
    }).catch(stop).finally(() => { pending--; });
    return tail;
  };
  const warm = async ({ signal }) => {
    if (signal.aborted || stopped) return;
    const response = await post({ kind: "setup", ...location });
    if (!response.ok) return;
    id = (await response.json()).id;
    if (signal.aborted || stopped) await stop();
  };
  return {
    warm,
    manager: {
      prepare: ({ sessionID }) => send("prepare", sessionID),
      invalidate: (sessionID) => send("invalidate", sessionID),
      read: ({ sessionID }) => send("read", sessionID),
      stop,
    },
    observe: (_session, sent) => sent,
  };
};
