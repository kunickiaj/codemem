// Only the final outgoing copy can use this response. Never put it in the pack cache.
async function releasePack(target, release, signal) {
  const { packUrl, dbPath, identityTarget } = target;
  const response = await fetch(packUrl, {
    method: "POST",
    redirect: "error",
    cache: "no-store",
    headers: {
      "Content-Type": "application/json", "X-Codemem-Pack": "release",
      ...target.registration?.headers(release.session_id),
    },
    body: JSON.stringify({ db_path: dbPath, identity_target: identityTarget, release }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(1000)]),
  });
  if (response.status !== 200 || signal.aborted) {
    await response.body?.cancel();
    return;
  }
  const body = await response.json();
  if (!body || Object.keys(body).length !== 1 || typeof body.pack_text !== "string") return;
  if (body.pack_text.trim() && body.pack_text.length <= 65536 && !signal.aborted) {
    return `[codemem context]\n${body.pack_text}`;
  }
}

function localViewer(target) {
  return /^http:\/\/(?:127\.0\.0\.1|\[::1\]):\d{1,5}\/api\/pack$/.test(target.packUrl);
}

export function viewerContextRelease(target, release, signal) {
  if (localViewer(target) && !signal.aborted) return releasePack(target, release, signal);
}

export function viewerPackRelease(target, endpoint, signal) {
  if (!localViewer(target)) return;
  const pending = new Map();
  return {
    endpoint,
    prepare(sessionID, attemptId) {
      if (!attemptId || signal.aborted) return;
      return (snapshot) => {
        if (signal.aborted || snapshot.sessionID !== sessionID || !snapshot.binding?.valid()) return false;
        const release = { session_id: sessionID, attempt_id: attemptId, ordinary_digest: snapshot.ordinaryDigest };
        pending.set(sessionID, {
          ...snapshot,
          get enabled() { return !signal.aborted; },
          release: () => releasePack(target, release, signal),
        });
        return true;
      };
    },
    take(sessionID) {
      const turn = pending.get(sessionID);
      pending.delete(sessionID);
      return turn;
    },
  };
}
