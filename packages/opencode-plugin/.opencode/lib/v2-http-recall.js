// Only the outgoing copy for a supervised primary request receives a fresh pack.
function encoded(text) {
  return JSON.stringify(text).slice(1, -1);
}

function responsesText(body, surface) {
  if (!Array.isArray(body?.input) || "messages" in body) return;
  const role = surface === "system" ? "developer" : "user";
  const message = body.input.findLast((item) => item?.role === role);
  if (message?.type !== "message") return;
  if (role === "developer") return message.content;
  if (!Array.isArray(message.content)) return;
  const part = message.content.at(-1);
  if (part?.type === "input_text") return part.text;
}

function expectedContext(raw, { marker, ordinaryText, binding }) {
  if (binding) return usableContext(ordinaryText) ? ordinaryText : undefined;
  if (!/^pending-context-[a-f0-9-]{36}$/.test(marker) || raw.split(marker).length !== 2) return;
  return `[codemem context]\n${marker}`;
}

export function replaceContext(raw, turn, path) {
  const { surface } = turn;
  const body = JSON.parse(raw);
  const ordinary = expectedContext(raw, turn);
  if (!ordinary) return;
  const role = surface === "system" ? "system" : "user";
  if (surface !== "message" && surface !== "system") return;
  const content = path === "/responses" ? responsesText(body, surface)
    : body?.messages?.findLast((item) => item?.role === role)?.content;
  if (typeof content !== "string" || !content.endsWith(ordinary)) return;
  // Preserve all other bytes, including tool arguments and large JSON numbers.
  const parts = raw.split(encoded(ordinary));
  if (parts.length !== 2 || !parts[1].startsWith('"')) return;
  if (!parts[0].endsWith(`"${encoded(content.slice(0, -ordinary.length))}`)) return;
  return (text) => parts.join(encoded(text));
}

function usableContext(text, marker) {
  const prefix = "[codemem context]\n";
  return typeof text === "string" && text.startsWith(prefix) &&
    text.slice(prefix.length).trim().length > 0 && (!marker || !text.includes(marker));
}

// OpenCode 2.4.3 shares a model reference across the hooks of a single request.
// Treat a reused reference as ambiguous, even when the text is identical.
export function bindViewerRequests(channel) {
  const seen = new WeakMap();
  const current = new Map();
  function retire(sessionID) {
    current.delete(sessionID);
    channel.take(sessionID);
  }
  return {
    ...channel,
    begin({ sessionID, model }) {
      retire(sessionID);
      if (!sessionID || !model || typeof model !== "object") return;
      if (seen.has(model)) {
        seen.set(model, null);
        return;
      }
      const token = Symbol();
      seen.set(model, token);
      const binding = { model, valid: () => current.get(sessionID) === token && seen.get(model) === token };
      // A bypassed hook never consumes its pending context.
      if (current.size >= 64) retire(current.keys().next().value);
      current.set(sessionID, token);
      return binding;
    },
    take(sessionID, model) {
      const turn = channel.take(sessionID);
      if (!turn?.binding?.valid() || turn.binding.model !== model) return;
      return turn;
    },
  };
}

function currentRequest(input, request, turn, signal) {
  if (signal.aborted || request.signal.aborted || input.request !== request) return false;
  if (!turn.binding) return true;
  return turn.binding.valid() && turn.binding.model === input.model && turn.sessionID === input.sessionID;
}

async function releaseRequest(input, turn, signal, path) {
  const request = input.request;
  const raw = await request.clone().text();
  if (!currentRequest(input, request, turn, signal)) return;
  const replace = replaceContext(raw, turn, path);
  if (!replace) return;
  const { ordinaryText, marker } = turn;
  let text = ordinaryText;
  try {
    if (turn.enabled === true) {
      const candidate = await turn.release();
      if (usableContext(candidate, marker) && turn.enabled === true) text = candidate;
    }
  } catch {
    // Never log the release error: it can include request contents.
  }
  if (turn.binding && text === ordinaryText) return;
  if (!usableContext(text, marker) || !currentRequest(input, request, turn, signal)) return;
  const body = replace(text);
  const headers = new Headers(request.headers);
  if (headers.has("content-length")) headers.set("content-length", String(new TextEncoder().encode(body).length));
  input.request = new Request(request, { body, headers });
}

function supported(request, endpoint) {
  return request.url === endpoint && request.method === "POST" && !request.signal.aborted &&
    !request.headers.has("content-encoding") &&
    request.headers.get("content-type")?.split(";")[0].trim() === "application/json";
}

// Internal injection only. take consumes only the named session's turn. release must check
// the original preference binding, checkout, owner and access at use time.
export function registerHttpRecall(context, { endpoint, take, begin }, signal) {
  const url = new URL(endpoint);
  if (!["/chat/completions", "/responses"].includes(url.pathname) ||
      `${url.origin}${url.pathname}` !== endpoint || url.hostname !== "127.0.0.1" ||
      url.protocol !== "http:") throw new Error("Expected supervised loopback endpoint");
  const consumed = new WeakSet();
  return context.session.hook("http.request", async (input) => {
    if (signal.aborted || input.kind !== "primary" || !input.sessionID) return;
    try {
      const bound = begin && take(input.sessionID, input.model);
      if (!supported(input.request, endpoint)) return;
      const turn = begin ? bound : take(input.sessionID);
      if (!turn || turn.sessionID !== input.sessionID || consumed.has(turn)) return;
      consumed.add(turn);
      await releaseRequest(input, turn, signal, url.pathname);
    } catch {
      // Leave the original request intact. Never log a request or its contents.
    }
  });
}
