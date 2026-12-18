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

export function replaceContext(raw, { surface, marker }, path) {
  const body = JSON.parse(raw);
  if (!/^pending-context-[a-f0-9-]{36}$/.test(marker)) return;
  const ordinary = `[codemem context]\n${marker}`;
  const role = surface === "system" ? "system" : "user";
  if (surface !== "message" && surface !== "system") return;
  const content = path === "/responses" ? responsesText(body, surface)
    : body?.messages?.findLast((item) => item?.role === role)?.content;
  if (typeof content !== "string" || !content.endsWith(ordinary)) return;
  // Preserve all other bytes, including tool arguments and large JSON numbers.
  if (raw.split(marker).length !== 2) return;
  const parts = raw.split(encoded(ordinary));
  if (parts.length !== 2 || !parts[1].startsWith('"')) return;
  if (!parts[0].endsWith(`"${encoded(content.slice(0, -ordinary.length))}`)) return;
  return (text) => parts.join(encoded(text));
}

function usableContext(text, marker) {
  const prefix = "[codemem context]\n";
  return typeof text === "string" && text.startsWith(prefix) &&
    text.slice(prefix.length).trim().length > 0 && !text.includes(marker);
}

async function releaseRequest(input, turn, signal, path) {
  const request = input.request;
  const raw = await request.clone().text();
  if (signal.aborted || request.signal.aborted || input.request !== request) return;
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
  if (!usableContext(text, marker) || signal.aborted ||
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
  if (!["/chat/completions", "/responses"].includes(url.pathname) ||
      `${url.origin}${url.pathname}` !== endpoint || url.hostname !== "127.0.0.1" ||
      url.protocol !== "http:") throw new Error("Expected supervised loopback endpoint");
  const consumed = new WeakSet();
  return context.session.hook("http.request", async (input) => {
    if (signal.aborted || input.kind !== "primary" || !input.sessionID) return;
    try {
      if (!supported(input.request, endpoint)) return;
      const turn = take(input.sessionID);
      if (!turn || turn.sessionID !== input.sessionID || consumed.has(turn)) return;
      consumed.add(turn);
      await releaseRequest(input, turn, signal, url.pathname);
    } catch {
      // Leave the original request intact. Never log a request or its contents.
    }
  });
}
