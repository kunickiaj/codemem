// Only the outgoing copy for a supervised primary request receives a fresh pack.
function encoded(text) {
  return JSON.stringify(text).slice(1, -1);
}

function replaceContext(raw, { surface, marker }) {
  const body = JSON.parse(raw);
  if (!Array.isArray(body?.messages) || !/^pending-context-[a-f0-9-]{36}$/.test(marker)) return;
  const ordinary = `[codemem context]\n${marker}`;
  const role = surface === "system" ? "system" : "user";
  if (surface !== "message" && surface !== "system") return;
  const message = body.messages.findLast((item) => item?.role === role);
  if (typeof message?.content !== "string" || !message.content.endsWith(ordinary)) return;
  // Preserve all other bytes, including tool arguments and large JSON numbers.
  if (raw.split(marker).length !== 2) return;
  const parts = raw.split(encoded(ordinary));
  if (parts.length !== 2 || !parts[1].startsWith('"')) return;
  if (!parts[0].endsWith(`"${encoded(message.content.slice(0, -ordinary.length))}`)) return;
  return (text) => parts.join(encoded(text));
}

function usableContext(text, marker) {
  const prefix = "[codemem context]\n";
  return typeof text === "string" && text.startsWith(prefix) &&
    text.slice(prefix.length).trim().length > 0 && !text.includes(marker);
}

async function releaseContext(turn, { enabled }) {
  // The supervisor snapshots the ordinary part before inserting this turn's marker.
  const { ordinaryText, marker } = turn;
  if (enabled) {
    try {
      const text = await turn.release();
      if (usableContext(text, marker)) return text;
    } catch {
      // Never log the release error: it can include request contents.
    }
  }
  if (usableContext(ordinaryText, marker)) return ordinaryText;
}

async function releaseRequest(input, turn, signal) {
  const request = input.request;
  const raw = await request.clone().text();
  if (signal.aborted || request.signal.aborted || input.request !== request) return;
  const enabled = turn.enabled === true;
  const replace = replaceContext(raw, turn);
  if (!replace) return;
  const text = await releaseContext(turn, { enabled });
  if (!text || signal.aborted ||
      request.signal.aborted || input.request !== request) return;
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
export function registerHttpRecall(context, { endpoint, take }, signal) {
  const url = new URL(endpoint);
  if (`${url.origin}/chat/completions` !== endpoint || url.hostname !== "127.0.0.1" ||
      url.protocol !== "http:") throw new Error("Expected supervised loopback endpoint");
  const consumed = new WeakSet();
  return context.session.hook("http.request", async (input) => {
    if (signal.aborted || input.kind !== "primary" || !input.sessionID) return;
    try {
      if (!supported(input.request, endpoint)) return;
      const turn = take(input.sessionID);
      if (!turn || turn.sessionID !== input.sessionID || consumed.has(turn)) return;
      consumed.add(turn);
      await releaseRequest(input, turn, signal);
    } catch {
      // Leave the original request intact. Never log a request or its contents.
    }
  });
}
