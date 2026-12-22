import { createHash } from "node:crypto";
import { CodememFeedback } from "../../rpc.js";
import { registerWithinTimeout } from "./v2-notification-bridge.js";
import { readV2SessionOwnership } from "./v2-session-location.js";

// Never carry client-supplied operation names, paths or owner proofs to the Viewer.
function operationFor(kind, input) {
  const { sessionId, messageId, binding, enabled, target, version, action, correction } = input;
  if (kind === "trainingPreferences") return { kind };
  if (kind === "setTraining") return { kind, binding, enabled, mode: input.mode };
  if (typeof messageId !== "string" || !/^[A-Za-z0-9_-]{1,512}$/.test(messageId)) return;
  if (kind === "listTurn") return { kind, sessionId, messageId, sampleBinding: input.sampleBinding };
  if (kind === "rateTurn") return { kind, sessionId, messageId, target, version, action, correction };
}

async function callFeedback(context, state, location, kind, input, call) {
  const { sessionId } = input;
  if (typeof sessionId !== "string" || !/^[A-Za-z0-9_-]{1,512}$/.test(sessionId)) return;
  const operation = operationFor(kind, input);
  if (!operation) return;
  const signal = AbortSignal.any([state.abortController.signal, call.signal, AbortSignal.timeout(3000)]);
  const owned = async () => {
    if (signal.aborted || !location.current()) return false;
    const result = await readV2SessionOwnership(context, sessionId, { signal, timeoutMs: 750 });
    return result === "owned" && !signal.aborted && location.current();
  };
  const sessions = state.sessions;
  const current = sessions ? await sessions.prepare(sessionId, owned) : () => !signal.aborted;
  if (!current?.()) return;
  if (!sessions && !await owned()) return;
  const lease = sessions?.read(sessionId);
  const result = await state.runtime.reviewTurn(operation, {
    directory: location.directory, signal, lease,
    owned: async () => {
      if (!await owned()) {
        if (current()) sessions?.invalidate(sessionId);
        return false;
      }
      return current() && lease === sessions?.read(sessionId);
    },
    stale: () => {
      if (lease && lease === sessions?.read(sessionId)) sessions.invalidate(sessionId);
    },
  });
  if (!result || !current()) return;
  const valid = await owned() && current();
  if (kind === "setTraining") sessions?.clear();
  if (valid) return result;
  if (current()) sessions?.invalidate(sessionId);
}

export async function registerFeedback(context, state, location) {
  if (!location || !context.rpc?.register || !state.runtime.reviewTurn) return;
  const handlers = {};
  for (const kind of Object.keys(CodememFeedback.methods)) {
    handlers[kind] = async (input, call) => {
      const result = await callFeedback(context, state, location, kind, input, call).catch(() => null);
      return result ?? { unavailable: true };
    };
  }
  return registerWithinTimeout(context, CodememFeedback, handlers, 250);
}

async function accountToken(origin, options) {
  // Pin the Viewer instance before checking its checkout and identity.
  const session = await fetch(`${origin}/api/account/session`, options);
  if (!session.ok) return;
  const { csrfToken } = await session.json();
  if (typeof csrfToken === "string") return csrfToken;
}

export function viewerFeedback(packUrl, matches) {
  if (!/^http:\/\/(?:127\.0\.0\.1|\[::1\]):\d{1,5}\/api\/pack$/.test(packUrl)) return;
  const origin = new URL(packUrl).origin;
  return async (operation, { directory, signal, owned, lease, stale }) => {
    const options = { signal, redirect: "error", cache: "no-store" };
    const csrfToken = await accountToken(origin, options);
    if (!csrfToken) return;
    const checkout = createHash("sha256").update(directory).digest("hex");
    const headers = { "X-Codemem-Checkout": checkout };
    if (lease) headers["X-Codemem-Checkout-Lease"] = lease;
    const profile = await fetch(`${origin}/api/prompt-pack-profile`, {
      ...options, headers,
    });
    if (!profile.ok || profile.headers.get("X-Codemem-Checkout") !== "matched") {
      stale?.();
      return;
    }
    if (!matches(await profile.json())) return;
    if (!await owned()) return;
    const result = await fetch(`${origin}/api/account/learning`, {
      ...options, method: "POST",
      headers: { ...headers, Origin: origin, "Content-Type": "application/json", "X-Codemem-Account-Csrf": csrfToken,
        ...(operation.kind === "listTurn" && { "X-Codemem-Turn-Empty": "1" }) },
      body: JSON.stringify({ operation }),
    });
    if (result.status === 200 && !signal.aborted) return result.json();
  };
}
