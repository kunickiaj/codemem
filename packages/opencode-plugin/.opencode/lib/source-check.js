/**
 * Checks the memories in a conversation again before each model request. A pack comes with one
 * opaque token per memory. A part whose tokens don't all hold any more, or can't be checked, is
 * removed for good. Tokens stay in this module: never in a message, a log or a model request.
 *
 * The OpenCode plugin and the Pi extension both use it.
 */
import { createHash } from "node:crypto";
import { isVersionAtLeast, parseSemver } from "./compat.js";

/** Asks the Viewer for the tokens of a pack. Older Viewers ignore it. */
export const SOURCES_HEADER = { "X-Codemem-Sources": "tokens" };
/** Asks the pack command for them. */
export const SOURCES_VARIABLE = { CODEMEM_PACK_SOURCES: "tokens" };
export const SLOW_CHECK_NOTICE =
  "The codemem Viewer isn't answering, so each request waits longer while codemem checks its memories.";

const CHECK_CAPABILITY = "pack_source_check";
const FIRST_VERSION_WITH_CHECK = "0.53.0";
const VIEWER_TIMEOUT_MS = 250;
const COMMAND_TIMEOUT_MS = 5_000;
const MAX_SESSIONS = 20;
const MAX_ABSENT_PARTS = 100;
const MAX_REMOVED_PARTS = 1_000;
const TOKEN_TEXT = /\d+(?:\.pack)?\.[0-9a-f]{64}/g;

const isRecord = (value) => value != null && typeof value === "object" && !Array.isArray(value);

const trimOldest = (entries, maximum, mayDrop = () => true) => {
  for (const key of entries.keys()) {
    if (entries.size <= maximum) return;
    if (mayDrop(key)) entries.delete(key);
  }
};

/** The environment for any other child. An inherited variable would make packs print tokens. */
export function withoutSources(env) {
  if (env.CODEMEM_PACK_SOURCES === undefined) return env;
  const { CODEMEM_PACK_SOURCES: _sources, ...rest } = env;
  return rest;
}

/**
 * Splits a parsed pack answer into the pack and its tokens. `sources` is null when the answer has
 * none, and false when they can't cover the pack.
 */
export function splitSources(payload) {
  if (!isRecord(payload) || !Object.hasOwn(payload, "source_tokens")) return { pack: payload, sources: null };
  const { source_tokens: tokens, ...pack } = payload;
  const complete = Array.isArray(tokens)
    && tokens.every((token) => typeof token === "string" && token)
    && tokens.length >= (pack.metrics?.total_items ?? Number.POSITIVE_INFINITY);
  return { pack, sources: complete ? tokens : false };
}

/** Moves the tokens of a pack answer from its text to `sources`, before a later step logs or hashes it. */
export function takeSources(result) {
  if (typeof result?.stdout !== "string") return result;
  try {
    const { pack, sources } = splitSources(JSON.parse(result.stdout));
    return { ...result, stdout: sources === null ? result.stdout : JSON.stringify(pack), sources };
  } catch {
    return { ...result, stdout: result.stdout.replace(TOKEN_TEXT, "[token]"), sources: null };
  }
}

const heldTokens = (body) =>
  Array.isArray(body?.held) && body.held.every((token) => typeof token === "string")
    ? new Set(body.held)
    : null;

const partKey = ({ id, text }) => `${id}:${createHash("sha256").update(String(text ?? "")).digest("hex")}`;

const newSession = () => ({
  /** Tokens by part. Null for a part whose pack came without them. */
  sources: new Map(),
  removed: new Map(),
  /** The newest message whose pack command proved to be of an older version. */
  olderTurn: null,
  command: Promise.resolve(),
  notified: false,
});

/** Null means that the Viewer gave no usable answer. */
async function askViewer(url, request) {
  try {
    // The time limit covers the body too.
    const signal = AbortSignal.timeout(VIEWER_TIMEOUT_MS);
    const response = await fetch(url, { redirect: "manual", signal, ...request });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

async function heldByViewer(viewer, tokens) {
  if (!viewer) return null;
  return heldTokens(await askViewer(viewer.checkUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      db_path: viewer.dbPath, identity_target: viewer.identityTarget, source_tokens: tokens,
    }),
  }));
}

/** Only a complete profile that doesn't name the check proves an older version. An error doesn't. */
async function isOlderViewer(viewer) {
  if (!viewer) return false;
  const profile = await askViewer(viewer.profileUrl, { method: "GET" });
  if (!isRecord(profile) || !viewer.isMatchingProfile(profile)) return false;
  const { capabilities = [] } = profile;
  return Array.isArray(capabilities) && !capabilities.includes(CHECK_CAPABILITY);
}

/** Shows the notice where the plugin reports its other states, without waiting for it. */
export const slowCheckNotifier = (notify) => () => {
  const notice = { message: SLOW_CHECK_NOTICE, variant: "warning" };
  void Promise.resolve().then(() => notify?.(notice)).catch(() => {});
};

class SourceCheck {
  #viewer;
  #runCli;
  #notifySlow;
  #sessions = new Map();

  constructor({ viewer, runCli, notifySlow }) {
    this.#viewer = viewer;
    this.#runCli = runCli;
    this.#notifySlow = notifySlow;
  }

  #session(sessionID) {
    const key = sessionID || "unknown";
    const session = this.#sessions.get(key) ?? newSession();
    this.#sessions.delete(key);
    this.#sessions.set(key, session);
    trimOldest(this.#sessions, MAX_SESSIONS);
    return session;
  }

  #askCommand(session, tokens) {
    // One command at a time for a conversation. A child that runs too long is stopped.
    const answer = session.command.then(async () => {
      const result = await this.#runCli(["memory", "check-sources"], {
        stdinText: JSON.stringify({ source_tokens: tokens }),
        timeoutMs: COMMAND_TIMEOUT_MS,
      });
      if (result?.exitCode !== 0) return null;
      return heldTokens(JSON.parse(result.stdout));
    }).catch(() => null);
    session.command = answer;
    return answer;
  }

  /** The tokens that still hold. None when they couldn't be checked. */
  async #stillHeld(session, tokens) {
    if (tokens.length === 0) return new Set();
    const held = await heldByViewer(this.#viewer(), tokens);
    if (held) return held;
    if (!session.notified) {
      session.notified = true;
      this.#notifySlow?.();
    }
    return await this.#askCommand(session, tokens) ?? new Set();
  }

  async #provesOlder(session, turn) {
    return Boolean(turn && session.olderTurn === turn) || await isOlderViewer(this.#viewer());
  }

  async #findUnreadable(session, parts, { turn, last }) {
    const entries = parts.map((part) => {
      const key = partKey(part);
      return { part, key, sources: session.removed.has(key) ? false : session.sources.get(key) ?? null };
    });
    const tokens = [...new Set(entries.flatMap(({ sources }) => sources || []))];
    const hasOlderParts = last && entries.some(({ sources }) => sources === null);
    const [held, older] = await Promise.all([
      this.#stillHeld(session, tokens),
      hasOlderParts ? this.#provesOlder(session, turn) : !last,
    ]);
    const stays = ({ sources }) => {
      if (sources === null) return older;
      return sources !== false && sources.every((token) => held.has(token));
    };
    const gone = entries.filter((entry) => !stays(entry));
    for (const { key } of gone) {
      session.sources.delete(key);
      session.removed.set(key, true);
    }
    trimOldest(session.removed, MAX_REMOVED_PARTS);
    const present = new Set(entries.map(({ key }) => key));
    trimOldest(session.sources, present.size + MAX_ABSENT_PARTS, (key) => !present.has(key));
    return new Set(gone.map(({ part }) => part));
  }

  /** Keeps the tokens of a part that is about to be added. */
  remember(sessionID, part, sources) {
    const { sources: known, removed } = this.#session(sessionID);
    const key = partKey(part);
    // A new pack for the same message may have the text of a part that was removed before.
    removed.delete(key);
    known.set(key, sources ?? null);
  }

  /** Gives a part whose text was replaced the tokens of the text before. */
  replaceText(sessionID, { id }, before, after) {
    const { sources } = this.#session(sessionID);
    const known = sources.get(partKey({ id, text: before }));
    if (known !== undefined) sources.set(partKey({ id, text: after }), known);
  }

  /**
   * A pack that the command built without tokens, though it was asked for them. Together with a
   * version below the first one with the check, that proves an older version, for this turn.
   */
  async recordCommandPack(sessionID, turn) {
    if (!turn) return;
    const session = this.#session(sessionID);
    if (session.olderTurn === turn) return;
    const result = await this.#runCli(["--version"]);
    const version = result?.exitCode === 0 ? String(result.stdout).trim() : "";
    if (parseSemver(version) && !isVersionAtLeast(version, FIRST_VERSION_WITH_CHECK)) {
      session.olderTurn = turn;
    }
  }

  /** Whether this part was removed before. */
  wasRemoved(sessionID, part) {
    return this.#session(sessionID).removed.has(partKey(part));
  }

  /**
   * The parts that must not go into the request. `last` also decides on parts without tokens. They
   * stay only on proof that codemem is an older version, which can't store that access ended.
   */
  async unreadable(sessionID, parts, { turn = null, last = true } = {}) {
    if (parts.length === 0) return new Set();
    try {
      return await this.#findUnreadable(this.#session(sessionID), parts, { turn, last });
    } catch {
      return new Set(parts);
    }
  }

  clearSession(sessionID) {
    this.#sessions.delete(sessionID || "unknown");
  }
}

/**
 * `viewer` tells where the Viewer is, or null to ask only the command. `runCli` never rejects.
 * `notifySlow` is called once per conversation when no Viewer answers.
 */
export const createSourceCheck = (options) => new SourceCheck(options);
