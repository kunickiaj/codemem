import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { CodememFeedback } from "../../rpc.js";
import { registerWithinTimeout } from "./v2-notification-bridge.js";
import { readV2SessionOwnership } from "./v2-session-location.js";

// Only fixed counters leave this module. Never include RPC input or errors.
const counts = {
  idlePending: 0, idleRecovered: 0, idleMissing: 0, unsuccessful: 0,
  ambiguous: 0, compacted: 0, mismatched: 0, invalidHistory: 0,
  suggestionUnavailable: 0, manualUnavailable: 0, noSuggestion: 0,
  rpcFailure: 0, timeout: 0,
};
export const feedbackDiagnostics = () => ({ ...counts });

function reject(reason) {
  counts[reason]++;
}

// Never carry client-supplied operation names, paths or owner proofs to the Viewer.
function operationFor(kind, input) {
  const { sessionId, messageId, binding, enabled, target, version, action, correction } = input;
  if (kind === "trainingPreferences") return { kind };
  if (kind === "setTraining") return { kind, binding, enabled, mode: input.mode };
  if (typeof messageId !== "string" || !/^[A-Za-z0-9_-]{1,512}$/.test(messageId)) return;
  if (kind === "listTurn") return { kind, sessionId, messageId, sampleBinding: input.sampleBinding };
  if (kind === "rateTurn") return { kind, sessionId, messageId, target, version, action, correction };
}

// SessionMessage.Idle groups every step since the previous idle marker, including
// steered prompts. A multi-prompt execution has no unambiguous parent.
function completion(history, assistantId) {
  if (!Array.isArray(history)) return reject("invalidHistory");
  const end = history.at(-1);
  const pending = end?.type === "assistant" && end.id === assistantId;
  if (!pending && end?.type !== "idle") return reject("idleMissing");
  if (!pending && end.outcome !== "succeeded") return reject("unsuccessful");
  let start = history.length - 2;
  while (start >= 0 && history[start].type !== "idle") start--;
  const turn = history.slice(start + 1);
  const users = turn.filter((entry) => entry.type === "user");
  if (turn.some((entry) => entry.type === "compaction")) return reject("compacted");
  if (users.length !== 1) return reject("ambiguous");
  const assistant = turn.findLast((entry) => entry.type === "assistant");
  if (assistant?.id !== assistantId || turn.indexOf(users[0]) >= turn.indexOf(assistant)) return reject("mismatched");
  return { pending, messageId: users[0].id };
}

// Success can precede the idle marker. Retry only history, never the sampling RPC.
async function awaitIdle(read, messageId, { signal, current, owned }) {
  counts.idlePending++;
  for (const ms of [50, 150]) {
    await delay(ms, undefined, { signal });
    if (!current() || !await owned() || !current()) return;
    const next = await read();
    if (!next) return;
    if (next.messageId !== messageId) return reject("mismatched");
    if (!next.pending) {
      counts.idleRecovered++;
      return true;
    }
  }
  return reject("idleMissing");
}

async function completedTurn(context, input, checks) {
  const { sessionId, assistantId, sampleBinding } = input;
  if (typeof assistantId !== "string" || !/^[A-Za-z0-9_-]{1,512}$/.test(assistantId)) return;
  if (typeof sampleBinding !== "string" || sampleBinding.length !== 64) return;
  const read = async () => completion(await context.session.context({ sessionID: sessionId }, { signal: checks.signal }), assistantId);
  const first = await read();
  if (!first) return;
  const { messageId } = first;
  if (input.resume && input.resume.messageId !== messageId) return reject("mismatched");
  if (first.pending && !await awaitIdle(read, messageId, checks)) return;
  return operationFor("listTurn", { sessionId, messageId, sampleBinding: input.resume ? undefined : sampleBinding });
}

async function resolveSuggestion(context, input, { signal, current, owned }) {
  if (!current() || !await owned() || !current()) return;
  const operation = await completedTurn(context, input, { signal, current, owned });
  if (operation && current() && await owned() && current()) return operation;
}

function suggestion(result, messageId, resume) {
  const target = resume ? resume.target : result.suggested;
  if (!target) return reject("noSuggestion");
  const item = result.targets?.find((entry) => entry.target === target);
  if (typeof item?.excerpt !== "string") return;
  // A committed write can outlive its reply. Report a newer revision without
  // redisplaying its excerpt, so Desktop can retire the original controls.
  if (resume && item.version > resume.version) return { messageId, item: { ...item, excerpt: null } };
  if (resume && item.version !== resume.version) return;
  return { messageId, item };
}

function ownershipCheck(context, location, sessionId, signal) {
  return async () => {
    if (signal.aborted || !location.current()) return false;
    const result = await readV2SessionOwnership(context, sessionId, { signal, timeoutMs: 750 });
    return result === "owned" && !signal.aborted && location.current();
  };
}

async function callFeedback(context, state, location, kind, input, call) {
  const { sessionId } = input;
  if (typeof sessionId !== "string" || !/^[A-Za-z0-9_-]{1,512}$/.test(sessionId)) return;
  let operation = operationFor(kind, input);
  if (kind !== "suggestTurn" && !operation) return;
  const signal = AbortSignal.any([state.abortController.signal, call.signal, AbortSignal.timeout(3000)]);
  const owned = ownershipCheck(context, location, sessionId, signal);
  const sessions = state.sessions;
  const current = sessions ? await sessions.prepare(sessionId, owned) : () => !signal.aborted;
  if (!current?.()) return;
  if (kind === "suggestTurn") operation = await resolveSuggestion(context, input, { signal, current, owned });
  else if (!sessions && !await owned()) return;
  if (!operation || !current()) return;
  return reviewOperation(state, operation, { location, sessionId, signal, current, owned, kind, resume: input.resume });
}

async function reviewOperation(state, operation, { location, sessionId, signal, current, owned, kind, resume }) {
  const sessions = state.sessions;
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
  if (valid && kind === "suggestTurn") return suggestion(result, operation.messageId, resume);
  if (valid) return result;
  if (current()) sessions?.invalidate(sessionId);
}

function countFailure(error) {
  // An aborted timer wraps the deadline in AbortError.cause.
  if (error?.name === "TimeoutError" || error?.cause?.name === "TimeoutError") return reject("timeout");
  if (error?.name !== "AbortError") reject("rpcFailure");
}

export async function registerFeedback(context, state, location) {
  if (!location || !context.rpc?.register || !state.runtime.reviewTurn) return;
  const handlers = {};
  for (const kind of Object.keys(CodememFeedback.methods)) {
    handlers[kind] = async (input, call) => {
      const result = await callFeedback(context, state, location, kind, input, call).catch(countFailure);
      if (!result && kind === "suggestTurn") counts.suggestionUnavailable++;
      if (!result && kind === "listTurn") counts.manualUnavailable++;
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
