import { lstatSync, realpathSync } from "node:fs";
import { connect } from "node:net";
import { basename, dirname, join } from "node:path";

function checkSocket(path) {
  const uid = process.geteuid?.();
  if (uid === undefined || typeof path !== "string" || Buffer.byteLength(path) > 100) return false;
  const root = realpathSync("/tmp");
  const directory = dirname(path);
  if (!/^cm-recall-[a-zA-Z0-9]{6}$/.test(basename(directory)) ||
      path !== join(root, basename(directory), "r.sock")) return false;
  const parent = lstatSync(root);
  const dir = lstatSync(directory);
  const socket = lstatSync(path);
  return parent.uid === 0 && (parent.mode & 0o1000) !== 0 &&
    dir.isDirectory() && dir.uid === uid && (dir.mode & 0o777) === 0o700 &&
    socket.isSocket() && socket.uid === uid && (socket.mode & 0o777) === 0o600;
}

function privateSocket(path) {
  try {
    return checkSocket(path);
  } catch {
    return false;
  }
}

function readReply(path, body, signal) {
  return new Promise((resolve) => {
    const socket = connect({ path, signal });
    const chunks = [];
    const timer = setTimeout(() => socket.destroy(), 1000);
    socket.once("close", () => {
      clearTimeout(timer);
      resolve(undefined);
    });
    socket.on("error", () => socket.destroy());
    socket.on("data", (chunk) => {
      if (socket.bytesRead > 65536) return socket.destroy();
      chunks.push(chunk);
    });
    socket.once("end", () => {
      if (signal.aborted || socket.destroyed) return;
      try {
        const text = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
        if (typeof text === "string" && text.trim()) resolve(text);
      } catch {
        // A partial reply leaves the ordinary copy intact.
      }
    });
    socket.end(body);
  });
}

// The embedding host supplies the address privately. Never discover it from project settings.
async function requestRecall(path, { sessionID, attemptId, ordinaryDigest }, signal) {
  try {
    if (signal.aborted || !attemptId || !privateSocket(path)) return;
    const body = JSON.stringify([sessionID, attemptId, ordinaryDigest]);
    if (Buffer.byteLength(body) > 2048) return;
    const reply = await readReply(path, body, signal);
    if (!signal.aborted && reply) return `[codemem context]\n${reply}`;
  } catch {
    // Missing or retired sockets are normal. Never log the path or the reply.
  }
}

export async function requestRegistration(path, request) {
  try {
    if (!privateSocket(path)) return;
    const body = JSON.stringify(request);
    if (Buffer.byteLength(body) > 16384) return;
    // Finish reading even after disposal so a late lease can still be revoked.
    const reply = await readReply(path, body, AbortSignal.timeout(1000));
    if (reply && /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(reply)) return reply;
  } catch {
    // Registration is optional. Do not log the path or lease.
  }
}

/** For the adapter's supervised loopback hook only. The normal plugin has no address. */
export function socketHttpRecall({ endpoint, path, signal }) {
  const pending = new Map();
  return {
    endpoint,
    prepare(sessionID, attemptId) {
      pending.delete(sessionID);
      if (!attemptId || signal.aborted || !privateSocket(path)) return;
      return (snapshot) => {
        if (signal.aborted || snapshot.sessionID !== sessionID) return false;
        const { ordinaryDigest } = snapshot;
        pending.set(sessionID, {
          ...snapshot,
          get enabled() { return !signal.aborted; },
          release: () => requestRecall(path, { sessionID, attemptId, ordinaryDigest }, signal),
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
