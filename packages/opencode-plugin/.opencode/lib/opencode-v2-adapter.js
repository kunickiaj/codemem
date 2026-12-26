import { createHash } from "node:crypto";
import {
  createRuntimeHost,
  createRuntimeLocation,
  V2_ADAPTER_DIAGNOSTICS,
} from "./host-contract.js";
import {
  formatMemoryToolOutcome,
  isMemoryToolId,
  MEMORY_TOOL_NAMESPACE,
  MEMORY_TOOL_NAMESPACE_DESCRIPTION,
  memoryToolId,
} from "./memory-tools.js";
import { addCallerToPooledMcpTools, createCallSequence } from "./pooled-mcp-caller.js";
import { createCodememRuntime } from "./runtime.js";
import { registerFeedback } from "./v2-feedback.js";
import { bindViewerRequests, registerHttpRecall } from "./v2-http-recall.js";
import { registerV2NotificationBridge } from "./v2-notification-bridge.js";
import { readV2SessionOwnership } from "./v2-session-location.js";

const DEFAULT_EVENT_TASK_TIMEOUT_MS = 250;
const FAILED_TOOL_ERROR = Object.freeze({
  name: "CodememToolCaptureError",
  message: "OpenCode reported a failed tool without error details",
});
const CODEMEM_CONTEXT_PART_ID_PREFIX = "codemem-context-";
const CODEMEM_RECALL_METADATA_VERSION = 1;
const CODEMEM_V2_PART_METADATA_KEY = "codememPart";
const PINNED_RETRIEVAL_IDS = new Set([
  memoryToolId("memory_search_index"),
  memoryToolId("memory_get_observations"),
]);

const asRecord = (value) =>
  value && typeof value === "object" && !Array.isArray(value) ? value : {};

const hasV2CodememMarker = (part) => {
  const candidate = asRecord(part);
  const metadata = asRecord(candidate.metadata);
  const marker = asRecord(metadata[CODEMEM_V2_PART_METADATA_KEY]);
  const markerID = String(marker.id || "");
  return candidate.type === "text"
    && marker.v === CODEMEM_RECALL_METADATA_VERSION
    && marker.synthetic === true
    && markerID.startsWith(CODEMEM_CONTEXT_PART_ID_PREFIX);
};

const isV2CodememTextPart = (part, messageID = null) => {
  if (!hasV2CodememMarker(part)) return false;
  const marker = asRecord(asRecord(part).metadata)[CODEMEM_V2_PART_METADATA_KEY];
  return !messageID || marker.id === `${CODEMEM_CONTEXT_PART_ID_PREFIX}${messageID}`;
};

const translateV2MessagePart = (part, { messageID, sessionID }) => {
  const candidate = asRecord(part);
  if (messageID && hasV2CodememMarker(candidate) && !isV2CodememTextPart(candidate, messageID)) {
    return null;
  }
  if (!isV2CodememTextPart(candidate, messageID)) {
    // Keep null explicit: V2 must never synthesize identity for an unidentified message.
    return { ...candidate, messageID, sessionID };
  }
  const metadata = asRecord(candidate.metadata);
  const marker = asRecord(metadata[CODEMEM_V2_PART_METADATA_KEY]);
  const canonicalMetadata = { ...metadata };
  delete canonicalMetadata[CODEMEM_V2_PART_METADATA_KEY];
  return {
    ...candidate,
    id: marker.id,
    messageID,
    sessionID,
    synthetic: true,
    metadata: canonicalMetadata,
  };
};

export const translateV2Messages = (messages, sessionID) => {
  if (!Array.isArray(messages)) return [];
  return messages.map((message) => {
    const candidate = asRecord(message);
    const messageID = typeof candidate.id === "string" && candidate.id.trim() ? candidate.id : null;
    const content = Array.isArray(candidate.content) ? candidate.content : [];
    return {
      info: {
        ...(messageID ? { id: messageID } : {}),
        role: candidate.role,
        sessionID,
      },
      parts: content
        .map((part) => translateV2MessagePart(part, { messageID, sessionID }))
        .filter(Boolean),
    };
  });
};

const isCanonicalCodememTextPart = (part) =>
  part?.type === "text"
  && part?.synthetic === true
  && String(part?.id || "").startsWith(CODEMEM_CONTEXT_PART_ID_PREFIX);

const toV2CodememTextPart = (part) => {
  const metadata = asRecord(part.metadata);
  return {
    type: "text",
    text: part.text,
    metadata: {
      ...metadata,
      [CODEMEM_V2_PART_METADATA_KEY]: {
        v: CODEMEM_RECALL_METADATA_VERSION,
        synthetic: true,
        id: part.id,
      },
    },
  };
};

const copyInjectedContextToV2Messages = (messages, canonicalMessages) =>
  messages.map((original, index) => {
    const message = asRecord(original);
    const content = Array.isArray(message.content) ? message.content : [];
    const canonicalMessage = canonicalMessages[index];
    const hasMessageIdentity = Boolean(canonicalMessage?.info?.id);
    const injected = canonicalMessage?.parts
      ?.filter(isCanonicalCodememTextPart)
      .map(toV2CodememTextPart) || [];
    const retained = content.flatMap((part) => {
      if (!hasV2CodememMarker(part)) return [part];
      const markerID = part.metadata[CODEMEM_V2_PART_METADATA_KEY].id;
      const replacementIndex = injected.findIndex(
        (candidate) => candidate.metadata[CODEMEM_V2_PART_METADATA_KEY].id === markerID,
      );
      if (replacementIndex < 0) return hasMessageIdentity ? [] : [part];
      return injected.splice(replacementIndex, 1);
    });
    return {
      ...message,
      content: [...retained, ...injected],
    };
  });

const copyLatestInjectedContextToV2System = (system, canonicalMessages) => {
  for (let index = canonicalMessages.length - 1; index >= 0; index -= 1) {
    const message = canonicalMessages[index];
    if (message?.info?.role !== "user") continue;
    const injected = message.parts?.find(isCanonicalCodememTextPart);
    if (!injected) return null;
    return [
      ...system.filter((part) => !hasV2CodememMarker(part)),
      toV2CodememTextPart(injected),
    ];
  }
  return null;
};

function applySystemContext(input, canonicalMessages) {
  const system = Array.isArray(input?.system) ? input.system : [];
  const transformed = copyLatestInjectedContextToV2System(system, canonicalMessages);
  if (!transformed) return false;
  if (!Array.isArray(input?.system)) {
    throw new TypeError("OpenCode V2 context input omitted the mutable system array");
  }
  system.splice(0, system.length, ...transformed);
  return true;
}

async function notifyViewerAttempt(notify, attemptId) {
  try {
    await notify(attemptId);
  } catch {
    // Optional host bookkeeping cannot undo an ordinary handoff.
  }
}

export const transformV2Context = async (runtime, input, { isActive = () => true, onViewerAttempt, suppliedTurn } = {}) => {
  const sessionID = input?.sessionID;
  const messages = Array.isArray(input?.messages) ? input.messages : [];
  const canonicalMessages = translateV2Messages(messages, input?.sessionID || null);
  const result = await runtime.transformMessages(
    { sessionID: input?.sessionID || null },
    { messages: canonicalMessages },
    {
      deferDeliveryConfirmation: true,
      enableSystemSurface: true,
      pruneAbsentCacheEntries: false,
      requireLatestUserMessageID: true,
      cacheSuccessfulEmpty: true,
      ...(suppliedTurn ? { suppliedTurn } : {}),
    },
  );
  if (!isActive()) {
    await result?.completeDelivery?.("failed");
    return;
  }
  const delivered = (surface) => {
    if (onViewerAttempt && result.viewerAttemptId && sessionID && sessionID === input.sessionID && isActive()) {
      void notifyViewerAttempt(onViewerAttempt, result.viewerAttemptId);
    }
    return surface;
  };
  try {
    if (result?.surface === "system") {
      const transformed = applySystemContext(input, canonicalMessages);
      await result?.completeDelivery?.("handed_off");
      return transformed && result.applied ? delivered("system") : undefined;
    }
    if (!Array.isArray(input?.messages)) {
      if (result?.applied) {
        throw new TypeError("OpenCode V2 context input omitted the mutable messages array");
      }
      await result?.completeDelivery?.("handed_off");
      return;
    }
    const transformed = copyInjectedContextToV2Messages(messages, canonicalMessages);
    input.messages.splice(0, input.messages.length, ...transformed);
    await result?.completeDelivery?.("handed_off");
    if (result?.applied && result.surface === "message") return delivered("message");
  } catch (error) {
    await result?.completeDelivery?.("failed");
    throw error;
  }
};

const createContextScheduler = () => {
  const tails = new Map();
  const schedule = async (key, run) => {
    const previous = tails.get(key) || Promise.resolve();
    // Serialize retries of one turn without blocking independent turns or sessions.
    const task = previous.catch(() => {}).then(run);
    tails.set(key, task);
    try {
      await task;
    } finally {
      if (tails.get(key) === task) tails.delete(key);
    }
  };
  return {
    schedule,
    waitForIdle: () => Promise.allSettled([...tails.values()]),
  };
};

const contextScheduleKey = (input) => {
  const messages = Array.isArray(input?.messages) ? input.messages : [];
  const latestUser = messages.findLast((message) => message?.role === "user");
  const messageID = typeof latestUser?.id === "string" ? latestUser.id : "missing";
  return `${input?.sessionID || "unknown"}:${messageID}`;
};

const canonicalEvent = (event, overrides) => ({
  type: overrides.type,
  sessionID: overrides.sessionID,
  messageInfo: overrides.messageInfo || null,
  part: overrides.part || null,
  usage: overrides.usage || null,
  raw: event,
});

const tokenCount = (value) =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

const addTokens = (left = {}, right = {}) => ({
  input: tokenCount(left.input) + tokenCount(right.input),
  output: tokenCount(left.output) + tokenCount(right.output),
  cache: {
    read: tokenCount(left.cache?.read) + tokenCount(right.cache?.read),
    write: tokenCount(left.cache?.write) + tokenCount(right.cache?.write),
  },
});

const usageKey = (sessionID, messageID) => `${sessionID}:${messageID}`;

export const createV2EventTranslator = () => {
  const usageByMessage = new Map();
  const textByMessage = new Map();

  const clearSession = (sessionID) => {
    for (const key of usageByMessage.keys()) {
      if (key.startsWith(`${sessionID}:`)) usageByMessage.delete(key);
    }
    for (const key of textByMessage.keys()) {
      if (key.startsWith(`${sessionID}:`)) textByMessage.delete(key);
    }
  };

  const translateInbox = (event, data, sessionID) => {
    if (data.item?.type !== "user") return [];
    const messageID = data.inboxID;
    const text = data.item.payload?.text;
    if (typeof messageID !== "string" || typeof text !== "string") return [];
    return [
      canonicalEvent(event, {
        type: "message.updated",
        sessionID,
        messageInfo: { id: messageID, role: "user", sessionID },
      }),
      canonicalEvent(event, {
        type: "message.part.updated",
        sessionID,
        part: { id: event.id, messageID, sessionID, type: "text", text },
      }),
    ];
  };

  const translateText = (event, data, sessionID) => {
    const messageID = data.assistantMessageID;
    if (!sessionID || typeof messageID !== "string" || typeof data.text !== "string") return [];
    const key = usageKey(sessionID, messageID);
    const text = `${textByMessage.get(key) || ""}${data.text}`;
    textByMessage.set(key, text);
    return [
      canonicalEvent(event, {
        type: "message.part.updated",
        sessionID,
        part: { id: event.id, messageID, sessionID, type: "text", text },
      }),
    ];
  };

  const translateStep = (event, data, sessionID) => {
    const messageID = data.assistantMessageID;
    if (!sessionID || typeof messageID !== "string") return [];
    const key = usageKey(sessionID, messageID);
    const tokens = addTokens(usageByMessage.get(key), asRecord(data.tokens));
    usageByMessage.set(key, tokens);
    if (data.finish === "tool-calls") return [];
    usageByMessage.delete(key);
    textByMessage.delete(key);
    return [canonicalEvent(event, {
      type: "message.updated",
      sessionID,
      messageInfo: { id: messageID, role: "assistant", sessionID, finish: true, tokens },
      usage: tokens,
    })];
  };

  const translate = (event) => {
    const data = asRecord(event?.data);
    const sessionID = typeof data.sessionID === "string" ? data.sessionID : null;
    if (event?.type === "session.inbox.enqueued") return translateInbox(event, data, sessionID);
    if (event?.type === "session.text.ended") return translateText(event, data, sessionID);
    if (event?.type === "session.step.ended") return translateStep(event, data, sessionID);
    if (event?.type === "session.created") {
      return [canonicalEvent(event, { type: "session.created", sessionID })];
    }
    if (event?.type === "session.deleted") {
      if (sessionID) clearSession(sessionID);
      return [canonicalEvent(event, { type: "session.deleted", sessionID })];
    }
    if (event?.type === "session.execution.failed") {
      if (sessionID) clearSession(sessionID);
      return [canonicalEvent(event, { type: "session.error", sessionID })];
    }
    if (
      event?.type === "session.execution.succeeded"
      || event?.type === "session.execution.interrupted"
    ) {
      if (sessionID) clearSession(sessionID);
      return [canonicalEvent(event, { type: "session.idle", sessionID })];
    }
    return [];
  };

  return {
    clear: () => {
      usageByMessage.clear();
      textByMessage.clear();
    },
    translate,
  };
};

export const translateV2Event = (event) => createV2EventTranslator().translate(event);

export const translateV2ToolResult = (input) => {
  const failed = input?.status === "error";
  const result = asRecord(input?.result);
  const nestedCalls = asRecord(result.metadata).toolCalls;
  const executionWrapper = input?.tool === "execute" && Array.isArray(nestedCalls);
  const containsMemoryCalls = executionWrapper
    && nestedCalls.some((call) => isMemoryToolId(call?.tool));
  let output = null;
  if (!failed) output = result.output ?? result.content ?? input?.result ?? null;
  return {
    input: {
      id: typeof input?.id === "string" ? input.id : null,
      sessionID: typeof input?.sessionID === "string" ? input.sessionID : null,
      tool: typeof input?.tool === "string" ? input.tool : "unknown",
      args: asRecord(input?.input),
      ...(typeof input?.codemode === "boolean" ? { codemode: input.codemode } : {}),
      ...(typeof input?.messageID === "string" ? { messageID: input.messageID } : {}),
      ...(executionWrapper ? { executionWrapper } : {}),
      ...(containsMemoryCalls ? { containsMemoryCalls } : {}),
    },
    output: {
      output,
      error: failed ? input.error || FAILED_TOOL_ERROR : null,
    },
  };
};

export const createV2Tool = (name, definition, { isActive = () => true } = {}) => {
  const properties = {};
  const required = [];
  for (const [argumentName, argument] of Object.entries(definition.args)) {
    if (argument.type !== "number") {
      throw new Error(`Unsupported OpenCode 2 tool argument: ${argumentName}:${argument.type}`);
    }
    properties[argumentName] = { type: "number" };
    if (!argument.optional) required.push(argumentName);
  }
  const input = {
    type: "object",
    properties,
    additionalProperties: false,
    ...(required.length > 0 ? { required } : {}),
  };
  return {
    name,
    description: definition.description,
    input,
    options: { codemode: false },
    execute: async (args) => {
      if (!isActive()) throw new Error("Codemem tool is unavailable after adapter cleanup");
      return { content: await definition.execute(asRecord(args)) };
    },
  };
};

let toolErrorClass;
// Tool.Error is how a V2 tool reports a failure the model sees and recovers
// from, like an MCP isError result. Loaded lazily so OpenCode 1 hosts, which
// import this module through the package entrypoint, never load the V2 SDK.
const createV2ToolError = async (message) => {
  toolErrorClass ??= await import("@opencode/plugin/promise/tool").then(
    (module) => module.Error,
    () => Error,
  );
  return toolErrorClass === Error ? new Error(message) : new toolErrorClass({ message });
};

export const createV2MemoryTool = (contract, execute, { directory, isActive = () => true }) => ({
  name: contract.name,
  description: contract.description,
  input: contract.input,
  options: { namespace: MEMORY_TOOL_NAMESPACE, codemode: true },
  execute: async (args, context) => {
    if (!isActive()) throw new Error("Codemem tool is unavailable after adapter cleanup");
    const outcome = await execute(contract.name, asRecord(args), {
      directory,
      sessionID: context?.sessionID,
      callID: context?.id,
      signal: context?.signal,
    });
    const { isError, text, note } = formatMemoryToolOutcome(outcome);
    if (isError) throw await createV2ToolError(note ? `${text}\n${note}` : text);
    const noteParts = note ? [{ type: "text", text: note }] : [];
    return { content: [{ type: "text", text }, ...noteParts] };
  },
});

const addV2MemoryTools = (editor, memoryTools, options) => {
  if (!memoryTools) return;
  editor.namespace({
    name: MEMORY_TOOL_NAMESPACE,
    description: MEMORY_TOOL_NAMESPACE_DESCRIPTION,
  });
  for (const contract of memoryTools.contracts) {
    editor.add(createV2MemoryTool(contract, memoryTools.execute, options));
  }
};

const supportsRetrievalPins = (version) => {
  const match = /^v?2\.(\d+)\.(\d+)(?:\+.+)?$/.exec(version ?? "");
  if (!match) return false;
  const [, minor, patch] = match;
  return Number(minor) > 4 || (Number(minor) === 4 && Number(patch) >= 1);
};

export const pinV2RetrievalCatalog = (editor, version) => {
  if (!supportsRetrievalPins(version)) return;
  if (typeof editor.list !== "function" || typeof editor.update !== "function") return;
  for (const tool of editor.list()) {
    if (!PINNED_RETRIEVAL_IDS.has(tool.id) || tool.options?.namespace !== MEMORY_TOOL_NAMESPACE) continue;
    if (tool.options.codemode === false) continue;
    editor.update(tool.id, (target) => {
      const options = target.options;
      target.options = { ...options, codemode: { ...asRecord(options.codemode), pinned: true } };
    });
  }
};

const isV2CodememMcpConfigured = async (context) => {
  const response = await context.mcp.list();
  if (!Array.isArray(response?.data)) throw new TypeError("MCP server list unavailable");
  return response.data.some(
    (server) => server?.name === MEMORY_TOOL_NAMESPACE && server?.status?.status !== "disabled",
  );
};

/** True when the setup-time MCP list already shows a codemem server (usually empty in OpenCode 2). */
const resolveV2InitialDeferral = async (context, memoryTools) => {
  const register = await memoryTools.shouldRegister({
    isCodememMcpConfigured: typeof context.mcp?.list === "function"
      ? () => isV2CodememMcpConfigured(context)
      : null,
  });
  return !register;
};

// OpenCode 2 loads MCP config after plugin setup returns (observed: mcp.list()
// is [] during setup), so precedence is also read from the MCP config itself.
// A read-only mcp.transform sees the configured servers every time OpenCode
// rebuilds the MCP registry, before the server connects. Each pass recomputes
// precedence; when it changes either way, the tools reload so an added codemem
// server withdraws them and a removed or disabled one restores them.
const observeV2McpPrecedence = async (context, memoryTools, gate, isActive) => {
  if (typeof context.mcp?.transform !== "function") return null;
  const applyChange = async (deferToMcp) => {
    if (deferToMcp) await memoryTools.announceMcpPreferred();
    await context.tool.reload();
  };
  return context.mcp.transform((editor) => {
    if (!isActive()) return;
    const server = editor.get(MEMORY_TOOL_NAMESPACE);
    const deferToMcp = Boolean(server) && server.disabled !== true;
    if (deferToMcp === gate.deferToMcp) return;
    gate.deferToMcp = deferToMcp;
    // Reload outside the MCP transform pass.
    setTimeout(() => void applyChange(deferToMcp).catch(() => {}), 0);
  });
};

const registerV2Tools = async (context, runtime, isActive) => {
  const memoryTools = runtime.memoryTools;
  const gate = { deferToMcp: memoryTools ? await resolveV2InitialDeferral(context, memoryTools) : false };
  const mcpObserver = memoryTools
    ? await observeV2McpPrecedence(context, memoryTools, gate, isActive)
    : null;
  const nextSequence = createCallSequence();
  const tools = await context.tool.transform((editor) => {
    if (!isActive()) return;
    // A shared codemem MCP server needs this instance's directory on each call.
    addCallerToPooledMcpTools(editor, { directory: context.location.directory, nextSequence });
    for (const [name, definition] of Object.entries(runtime.tools)) {
      editor.add(createV2Tool(name, definition, { isActive }));
    }
    // The plugin instance's directory, not the runtime cwd (which prefers the
    // worktree): stdio MCP ran in this directory, and sharing scopes match it.
    addV2MemoryTools(editor, gate.deferToMcp ? null : memoryTools, {
      directory: context.location.directory,
      isActive,
    });
    pinV2RetrievalCatalog(editor, context.app?.version);
  });
  return mcpObserver ? [tools, mcpObserver] : [tools];
};

const defaultWaitForEventTask = (eventTask, timeoutMs) =>
  new Promise((resolve) => {
    let settled = false;
    const finish = (completed) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(completed);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    eventTask.then(() => finish(true), () => finish(true));
  });

const waitForRegistrationDisposal = async (registrations, waitForTask, timeoutMs) => {
  const outcomes = await Promise.all([...registrations].reverse().map(async (registration) => {
    let disposalError;
    const disposalTask = Promise.resolve().then(() => registration.dispose()).catch((error) => {
      disposalError = error;
    });
    try {
      const completed = await waitForTask(disposalTask, timeoutMs);
      return { completed, error: disposalError };
    } catch (error) {
      return { completed: false, error };
    }
  }));
  return {
    completed: outcomes.every((outcome) => outcome.completed),
    error: outcomes.find((outcome) => outcome.error)?.error,
  };
};

const waitForRuntimeDisposal = (runtime, waitForTask, timeoutMs) =>
  waitForRegistrationDisposal(
    [{ dispose: () => runtime.dispose() }],
    waitForTask,
    timeoutMs,
  );

const disposeNotificationRegistration = async (registration, waitForTask, timeoutMs) => {
  if (!registration) return;
  await waitForRegistrationDisposal([registration], waitForTask, timeoutMs);
};

const reportDiagnosticSafely = async (runtime, code) => {
  try {
    await runtime.reportDiagnostic?.(code);
  } catch {
    // Diagnostics must never alter host behavior.
  }
};

const reportDiagnosticWithinTimeout = async (runtime, code, waitForTask, timeoutMs) => {
  const diagnosticTask = reportDiagnosticSafely(runtime, code);
  try {
    await waitForTask(diagnosticTask, timeoutMs);
  } catch {
    // Diagnostics must never delay or alter cleanup.
  }
};

const createCaptureScheduler = () => {
  let captureTail = Promise.resolve();
  return (run) => {
    const task = captureTail.then(run);
    captureTail = task.catch(() => {});
    return task;
  };
};

const waitForCaptureOrAbort = (task, signal) => new Promise((resolve) => {
  let settled = false;
  const finish = () => {
    if (settled) return;
    settled = true;
    signal.removeEventListener("abort", finish);
    resolve();
  };
  signal.addEventListener("abort", finish, { once: true });
  task.then(finish, finish);
  if (signal.aborted) finish();
});

const captureRuntimeTaskWithinTimeout = async ({
  runtime,
  run,
  scheduleCapture = (capture) => Promise.resolve().then(capture),
  onTimeout,
  diagnosticCode,
  timeoutMs,
  waitForCaptureTask,
  waitForDiagnosticTask,
}) => {
  let failed = false;
  const task = scheduleCapture(run).catch(() => {
    failed = true;
  });
  let completed = false;
  try {
    completed = await waitForCaptureTask(task, timeoutMs);
  } catch {
    failed = true;
  }
  if (completed && !failed) return { completed, task };
  if (!completed) onTimeout?.();
  await reportDiagnosticWithinTimeout(
    runtime,
    diagnosticCode,
    waitForDiagnosticTask,
    timeoutMs,
  );
  return { completed, task };
};

const CAPTURE_EVENT_TYPES = new Set([
  "session.inbox.enqueued", "session.text.ended", "session.step.ended",
  "session.created", "session.deleted", "session.execution.failed",
  "session.execution.succeeded", "session.execution.interrupted",
]);

/** Whether this checkout's plugin is responsible for the session: owned, foreign or unavailable. */
const checkSessionOwnership = async (context, state, options, { sessionID, location }) => {
  const ownership = await readV2SessionOwnership(context, sessionID, {
    location,
    signal: state.abortController.signal,
    timeoutMs: options.eventTaskTimeoutMs,
  });
  if (ownership !== "owned") state.sessions?.invalidate(sessionID);
  if (ownership === "unavailable" && state.active) {
    await reportDiagnosticWithinTimeout(state.runtime,
      V2_ADAPTER_DIAGNOSTICS.sessionOwnershipUnavailable,
      options.waitForDiagnosticTask, options.eventTaskTimeoutMs);
  }
  return ownership;
};

const canCaptureSession = async (context, state, options, session) =>
  await checkSessionOwnership(context, state, options, session) === "owned" && state.active;

const captureOwnedEvent = async (context, state, options, event) => {
  if (!CAPTURE_EVENT_TYPES.has(event?.type)) return;
  if (!(await canCaptureSession(context, state, options, {
    sessionID: event?.data?.sessionID, location: event?.location,
  }))) return;
  const { runtime, translator, scheduleCapture } = state;
  const signal = state.abortController.signal;
  const { eventTaskTimeoutMs, waitForCaptureTask, waitForDiagnosticTask } = options;
  for (const translated of translator.translate(event)) {
    const capture = await captureRuntimeTaskWithinTimeout({
      runtime,
      run: () => runtime.handleEvent(translated),
      // Ordered capture now blocks later events, including session deletion.
      onTimeout: () => {
        state.shadow?.stop();
        state.shadow = undefined;
      },
      scheduleCapture,
      diagnosticCode: V2_ADAPTER_DIAGNOSTICS.eventCaptureFailed,
      timeoutMs: eventTaskTimeoutMs,
      waitForCaptureTask,
      waitForDiagnosticTask,
    });
    if (!capture.completed) {
      await waitForCaptureOrAbort(capture.task, signal);
      if (signal.aborted) return;
    }
  }
};

const checkoutLocation = (context) => {
  const { directory, project, workspaceID } = context.location;
  if (typeof project?.id !== "string" || !project.id.trim()) return;
  if (typeof directory !== "string" || !directory.trim()) return;
  const { id, directory: root, canonical } = project;
  const current = () => {
    const location = context.location;
    return location?.directory === directory && location.workspaceID === workspaceID
      && location.project?.id === id && location.project.directory === root
      && location.project.canonical === canonical;
  };
  return { directory, root, canonical, current };
};

const warmCheckout = async (shadow, directory, signal) => {
  // Setup can prepare directory facts, but only an owned inbox can attach a session.
  // Providers must honor cancellation and discard late results. Disposal does not wait for them.
  await shadow.warm?.({ directory, signal });
};

const ownsInbox = async (context, sessionID, location, request) => {
  if (location !== undefined) {
    const published = await readV2SessionOwnership(context, sessionID, { ...request, location });
    if (published !== "owned") return false;
  }
  return await readV2SessionOwnership(context, sessionID, request) === "owned";
};

const startCheckoutShadow = (context, signal, options, provider) => {
  if (!provider.createCheckoutShadow) return;
  const location = checkoutLocation(context);
  if (!location) return;
  const { directory, root, canonical } = location;
  let shadow;
  try {
    shadow = provider.createCheckoutShadow({ directory, root, canonical });
  } catch {
    // An unavailable evaluation store must not disable ordinary recall.
    return;
  }
  if (!shadow) return;
  const { manager, observe } = shadow;
  const preparation = new AbortController();
  const checks = new Map();
  const invalidate = (id) => {
    checks.delete(id);
    manager.invalidate(id);
  };
  const stop = () => {
    if (preparation.signal.aborted) return;
    signal.removeEventListener("abort", stop);
    checks.clear();
    preparation.abort();
    manager.stop();
  };
  signal.addEventListener("abort", stop, { once: true });
  void warmCheckout(shadow, directory, preparation.signal).catch(() => {});

  const userInbox = (type, data) => type === "session.inbox.enqueued" && data.item?.type === "user"
    && (checks.size < 16 || checks.has(data.sessionID));
  const prepareInbox = async (sessionID, published) => {
    // Deletion or another inbox event can arrive while session.get is pending.
    const check = Symbol();
    checks.set(sessionID, check);
    const current = await ownsInbox(context, sessionID, published, {
      signal: preparation.signal, timeoutMs: options.eventTaskTimeoutMs,
    });
    if (signal.aborted || checks.get(sessionID) !== check) return;
    if (!location.current()) return stop();
    checks.delete(sessionID);
    if (!current) return invalidate(sessionID);
    return manager.prepare({ directory, sessionID });
  };
  const event = async ({ type, data, location: published }) => {
    if (preparation.signal.aborted) return;
    const sessionID = data?.sessionID;
    if (typeof sessionID !== "string" || !sessionID.trim()) return;
    if (type === "session.deleted") return invalidate(sessionID);
    if (userInbox(type, data)) return prepareInbox(sessionID, published);
  };
  const sample = async (sessionID) => {
    if (preparation.signal.aborted || !location.current()) return stop();
    const session = { directory, sessionID };
    await observe(session, manager.read(session));
  };
  return { event, sample, invalidate, stop };
};

function registerInbox(context, state, options, event) {
  const { sessions } = state;
  const sessionID = event?.data?.sessionID;
  if (!sessions || !sessionID) return;
  if (event.type === "session.deleted" || event.type === "session.moved") {
    return sessions.invalidate(sessionID);
  }
  if (event.type !== "session.inbox.enqueued" || event.data.item?.type !== "user") return;
  const request = { signal: state.abortController.signal, timeoutMs: options.eventTaskTimeoutMs };
  void sessions.prepare(sessionID, () => ownsInbox(context, sessionID, event.location, request))
    .catch(() => sessions.invalidate(sessionID));
}

const consumeEvents = async (context, state, options) => {
  const { runtime } = state;
  const signal = state.abortController.signal;
  const { eventTaskTimeoutMs, waitForDiagnosticTask } = options;
  try {
    for await (const event of context.event.subscribe({ signal })) {
      if (signal.aborted) break;
      registerInbox(context, state, options, event);
      state.shadow?.event(event).catch(() => {});
      await captureOwnedEvent(context, state, options, event);
    }
    if (!signal.aborted) {
      await reportDiagnosticWithinTimeout(
        runtime,
        V2_ADAPTER_DIAGNOSTICS.eventStreamEndedUnexpectedly,
        waitForDiagnosticTask,
        eventTaskTimeoutMs,
      );
    }
  } catch (error) {
    if (signal.aborted && error instanceof Error && error.name === "AbortError") return;
    await reportDiagnosticWithinTimeout(
      runtime,
      V2_ADAPTER_DIAGNOSTICS.eventStreamFailed,
      waitForDiagnosticTask,
      eventTaskTimeoutMs,
    );
  }
};

const cleanupAdapter = async ({
  abortController,
  eventTask,
  eventTaskTimeoutMs,
  contextTask,
  registrations,
  runtime,
  translator,
  waitForDiagnosticTask,
  waitForContextTask,
  waitForEventTask,
  waitForRegistrationTask,
  waitForRuntimeDisposalTask,
}) => {
  runtime.deactivate?.();
  abortController.abort();
  const registrationCleanup = await waitForRegistrationDisposal(
    registrations,
    waitForRegistrationTask,
    eventTaskTimeoutMs,
  );
  let firstError = registrationCleanup.error;
  if (!registrationCleanup.completed) {
    await reportDiagnosticWithinTimeout(
      runtime,
      V2_ADAPTER_DIAGNOSTICS.registrationCleanupTimeout,
      waitForDiagnosticTask,
      eventTaskTimeoutMs,
    );
  }
  let contextCompleted = false;
  try {
    contextCompleted = await waitForContextTask(contextTask, eventTaskTimeoutMs);
  } catch (error) {
    firstError ??= error;
  }
  if (!contextCompleted) {
    await reportDiagnosticWithinTimeout(
      runtime,
      V2_ADAPTER_DIAGNOSTICS.contextCleanupTimeout,
      waitForDiagnosticTask,
      eventTaskTimeoutMs,
    );
  }
  let completed = false;
  try {
    completed = await waitForEventTask(eventTask, eventTaskTimeoutMs);
  } catch (error) {
    firstError ??= error;
  }
  translator.clear();
  if (!completed) {
    await reportDiagnosticWithinTimeout(
      runtime,
      V2_ADAPTER_DIAGNOSTICS.eventStreamCleanupTimeout,
      waitForDiagnosticTask,
      eventTaskTimeoutMs,
    );
  }
  const runtimeCleanup = await waitForRuntimeDisposal(
    runtime,
    waitForRuntimeDisposalTask,
    eventTaskTimeoutMs,
  );
  firstError ??= runtimeCleanup.error;
  if (!runtimeCleanup.completed) {
    await reportDiagnosticWithinTimeout(
      runtime,
      V2_ADAPTER_DIAGNOSTICS.runtimeCleanupTimeout,
      waitForDiagnosticTask,
      eventTaskTimeoutMs,
    );
  }
  if (firstError) throw firstError;
};

const ADAPTER_DEFAULTS = Object.freeze({
  createRuntime: createCodememRuntime,
  eventTaskTimeoutMs: DEFAULT_EVENT_TASK_TIMEOUT_MS,
  waitForCaptureTask: defaultWaitForEventTask,
  waitForContextTask: defaultWaitForEventTask,
  waitForDiagnosticTask: defaultWaitForEventTask,
  waitForEventTask: defaultWaitForEventTask,
  waitForRegistrationTask: defaultWaitForEventTask,
  waitForRuntimeDisposalTask: defaultWaitForEventTask,
});

// Explicit `undefined` keeps the default, as destructuring defaults would.
const resolveAdapterOptions = (overrides) => ({
  ...ADAPTER_DEFAULTS,
  ...Object.fromEntries(Object.entries(overrides).filter(([, value]) => value !== undefined)),
});

/** Create the runtime; release the notification bridge when activation stops here. */
const createAdapterRuntime = async (context, notificationBridge, options) => {
  const location = context.location;
  const releaseBridge = () => disposeNotificationRegistration(
    notificationBridge.registration,
    options.waitForRegistrationTask,
    options.eventTaskTimeoutMs,
  );
  let runtime;
  try {
    runtime = await options.createRuntime({
      location: createRuntimeLocation({
        project: { ...location.project, root: location.project.canonical },
        directory: location.directory,
        worktree: location.project.directory,
      }),
      host: createRuntimeHost({
        log: async () => {},
        notify: notificationBridge.notify,
        notifyLookup: notificationBridge.notifyLookup,
      }),
    });
  } catch (error) {
    await releaseBridge();
    throw error;
  }
  if (!runtime) await releaseBridge();
  return runtime;
};

function removePreviousCorrection(input) {
  // A host may return a copy of the previous turn. Never translate it into ordinary history.
  const keep = (part) => !hasV2CodememMarker(part) || part.metadata.codememPart.corrected !== true;
  const remove = (parts) => {
    if (Array.isArray(parts) && !parts.every(keep)) parts.splice(0, parts.length, ...parts.filter(keep));
  };
  remove(input.system);
  for (const message of input.messages ?? []) remove(message?.content);
}

/**
 * How long before the request goes out the Viewer may have been asked for a corrected text. That text
 * can hold one more memory, which no token stands for, so the last check can't tell if access to it
 * ends in that time. The ordinary pack has such a gap too: between the last check in codemem and the
 * arrival of its answer. It's at most 250 ms with the Viewer, and 5 s with the command.
 */
const MAX_CORRECTION_AGE_MS = 250;

async function correctViewerContext(input, surface, state, { attemptId, turn }) {
  const { sessionID } = input;
  const user = input.messages.findLast((message) => message?.role === "user");
  const part = currentRecallPart(input, surface, user);
  const ordinary = part?.text;
  if (!attemptId || !sessionID || !ordinary?.startsWith("[codemem context]\n")) return;
  const askedAt = performance.now();
  const text = await state.runtime.releaseViewerContext({
    session_id: sessionID, attempt_id: attemptId,
    ordinary_digest: createHash("sha256").update(ordinary).digest("hex"),
  }, state.abortController.signal);
  if (!text || !state.active || input.sessionID !== sessionID || part.text !== ordinary) return;
  if (currentRecallPart(input, surface, user) !== part) return;
  turn.correction = { part, ordinary, askedAt };
  // Only the outgoing V2 part changes. The runtime cached the ordinary pack.
  part.metadata.codememPart.corrected = true;
  part.text = text;
}

/** Goes back to the ordinary pack when the corrected text is too old, or its age can't be told. */
function dropOldCorrection({ correction }) {
  if (!correction || performance.now() - correction.askedAt <= MAX_CORRECTION_AGE_MS) return;
  correction.part.text = correction.ordinary;
  delete correction.part.metadata.codememPart.corrected;
}

function currentRecallPart(input, surface, user) {
  if (!user?.id || input.messages.findLast((message) => message?.role === "user") !== user) return;
  const parts = surface === "system" ? input.system : user.content;
  if (!Array.isArray(parts)) return;
  const marked = parts.filter(hasV2CodememMarker);
  if (marked.length === 1 && isV2CodememTextPart(marked[0], user.id)) return marked[0];
}

async function stageHttpRecall(input, surface, state, attemptId, binding) {
  if (state.beginViewerRequest && !binding?.valid()) return;
  const { sessionID } = input;
  const user = input.messages.findLast((message) => message?.role === "user");
  const part = currentRecallPart(input, surface, user);
  const ordinaryText = part?.text;
  if (!sessionID || typeof ordinaryText !== "string" || !ordinaryText.startsWith("[codemem context]\n")) return;
  const accept = await state.prepareHttpRecall(sessionID, ...attemptId ? [attemptId] : []);
  if (typeof accept !== "function" || !state.active || input.sessionID !== sessionID) return;
  if (currentRecallPart(input, surface, user) !== part || part.text !== ordinaryText) return;

  const ordinaryDigest = createHash("sha256").update(ordinaryText).digest("hex");
  if (binding) {
    if (binding.valid() && binding.model === input.model) {
      accept(Object.freeze({ sessionID, surface, ordinaryText, ordinaryDigest, binding }));
    }
    return;
  }
  // Legacy supervised recorders still supply their own marker-based exchange.
  const marker = `pending-context-${crypto.randomUUID()}`;
  if (accept(Object.freeze({ sessionID, surface, ordinaryText, ordinaryDigest, marker })) === true) {
    const pending = `[codemem context]\n${marker}`;
    state.runtime.sourceCheck.replaceText(sessionID, part.metadata.codememPart, ordinaryText, pending);
    part.text = pending;
  }
}

/** The marked parts that must not go into the request. */
async function findUnwantedParts(input, state, { ownership, correction }, parts) {
  const { sourceCheck } = state.runtime;
  const views = parts.map((part) => ({
    id: part.metadata[CODEMEM_V2_PART_METADATA_KEY].id,
    // A corrected text stands or falls with the pack that it replaced.
    text: correction?.part === part ? correction.ordinary : part.text,
    part,
  }));
  // The session's own checkout can have a plugin that adds and checks its parts. It doesn't know ours.
  if (ownership === "foreign") return views.filter((view) => sourceCheck.knows(input.sessionID, view));
  const turn = input.messages?.findLast?.((message) => message?.role === "user")?.id;
  const unreadable = state.active ? await sourceCheck.unreadable(input.sessionID, views, { turn }) : views;
  // A plugin that was stopped meanwhile can't vouch for anything.
  return state.active ? unreadable : views;
}

/** Removes the parts with memories that are no longer readable or can't be checked. */
async function removeUnreadableParts(input, state, turn) {
  const lists = () => [input?.system, ...(input?.messages ?? []).map((message) => message?.content)]
    .filter(Array.isArray);
  const marked = lists().flat().filter(hasV2CodememMarker);
  if (marked.length === 0) return;
  const unwanted = new Set([...await findUnwantedParts(input, state, turn, marked)].map(({ part }) => part));
  for (const parts of lists()) {
    const kept = parts.filter((part) => !unwanted.has(part));
    if (kept.length < parts.length) parts.splice(0, parts.length, ...kept);
  }
}

/** The last step before OpenCode sends the request, on every way out of the hook. */
async function finishRequest(input, state, turn) {
  try {
    await removeUnreadableParts(input, state, turn);
    dropOldCorrection(turn);
  } finally {
    turn.settle?.();
  }
}

async function finishRecall(input, surface, state, { attemptId, binding, options, turn }) {
  if (options.viewerContextRecall) return correctViewerContext(input, surface, state, { attemptId, turn });
  if (state.prepareHttpRecall) return stageHttpRecall(input, surface, state, attemptId, binding);
}

async function supplyViewerTurn(input, state, options, { binding, turn }) {
  const sessionID = input.sessionID;
  const latest = () => input.messages?.findLast((message) => message?.role === "user");
  const messageId = latest()?.id;
  const pending = options.viewerContextRecall && messageId ? Promise.withResolvers() : null;
  let attemptId;
  let surface;
  const isCurrent = () => state.active && surface && input.sessionID === sessionID;
  // A delayed cache clone must use this turn's final part, not the next hook's messages.
  turn.settle = () => {
    const part = isCurrent() && latest()?.id === messageId ? currentRecallPart(input, surface, latest()) : null;
    const supplied = part?.text.startsWith("[codemem context]\n");
    pending?.resolve(supplied ? createHash("sha256").update(part.text).digest("hex") : "none");
  };
  surface = await transformV2Context(state.runtime, input, {
    isActive: () => state.active,
    onViewerAttempt: (id) => { attemptId = id; },
    suppliedTurn: pending && { messageId, digest: pending.promise },
  });
  if (!isCurrent()) return;
  await finishRecall(input, surface, state, { attemptId, binding, options, turn }).catch(() => {});
}

const recallForRequest = async (context, state, options, { input, turn }) => {
  if (options.viewerContextRecall) removePreviousCorrection(input);
  const binding = state.beginViewerRequest?.(input);
  await state.scheduleContext.schedule(contextScheduleKey(input), async () => {
    if (!state.active) return;
    const sessionID = input?.sessionID;
    turn.ownership = await checkSessionOwnership(context, state, options, { sessionID });
    if (!state.active) return;
    if (turn.ownership !== "owned") {
      state.shadow?.invalidate(sessionID);
      return;
    }
    state.shadow?.sample(sessionID).catch(() => {});
    await supplyViewerTurn(input, state, options, { binding, turn });
  });
};

const registerContextHook = (context, state, options) =>
  context.session.hook("context", async (input) => {
    const turn = {};
    try {
      if (state.active) await recallForRequest(context, state, options, { input, turn });
    } catch {
      await reportDiagnosticWithinTimeout(
        state.runtime,
        V2_ADAPTER_DIAGNOSTICS.contextRecallFailed,
        options.waitForDiagnosticTask,
        options.eventTaskTimeoutMs,
      );
    } finally {
      await finishRequest(input, state, turn);
    }
  });

/**
 * True for a native memory tool result, including a Code Mode `execute` call
 * whose inner calls (result metadata `toolCalls`) include a memory tool. The
 * whole script result is skipped: it carries the retrieved memories.
 */
const isNativeMemoryToolResult = (input) => {
  if (isMemoryToolId(input?.tool)) return true;
  const calls = asRecord(asRecord(input?.result).metadata).toolCalls;
  return Array.isArray(calls) && calls.some((call) => isMemoryToolId(call?.tool));
};

const registerCaptureHook = (context, state, options) =>
  context.tool.hook("execute.after", async (input) => {
    // Native memory tool output is retrieved memory; capturing it would distill it into new
    // memories. With the flag off, MCP-provided codemem tools keep their existing capture path.
    if (!state.active || (state.runtime.memoryTools && isNativeMemoryToolResult(input))) return;
    if (!(await canCaptureSession(context, state, options, { sessionID: input?.sessionID }))) return;
    const translated = translateV2ToolResult(input);
    await captureRuntimeTaskWithinTimeout({
      runtime: state.runtime,
      run: () => state.runtime.handleToolResult(translated.input, translated.output),
      scheduleCapture: state.scheduleCapture,
      diagnosticCode: V2_ADAPTER_DIAGNOSTICS.toolCaptureFailed,
      timeoutMs: options.eventTaskTimeoutMs,
      waitForCaptureTask: options.waitForCaptureTask,
      waitForDiagnosticTask: options.waitForDiagnosticTask,
    });
  });

const reportCleanupTimeout = async (runtime, cleanup, code, options) => {
  if (cleanup.completed) return;
  await reportDiagnosticWithinTimeout(
    runtime,
    code,
    options.waitForDiagnosticTask,
    options.eventTaskTimeoutMs,
  );
};

/** Undo a partial activation after a registration failed. */
const rollBackActivation = async (state, options) => {
  state.active = false;
  state.runtime.deactivate?.();
  state.abortController.abort();
  state.translator.clear();
  const registrationCleanup = await waitForRegistrationDisposal(
    state.registrations,
    options.waitForRegistrationTask,
    options.eventTaskTimeoutMs,
  );
  await reportCleanupTimeout(
    state.runtime,
    registrationCleanup,
    V2_ADAPTER_DIAGNOSTICS.registrationCleanupTimeout,
    options,
  );
  const runtimeCleanup = await waitForRuntimeDisposal(
    state.runtime,
    options.waitForRuntimeDisposalTask,
    options.eventTaskTimeoutMs,
  );
  await reportCleanupTimeout(
    state.runtime,
    runtimeCleanup,
    V2_ADAPTER_DIAGNOSTICS.runtimeCleanupTimeout,
    options,
  );
};

function supervisedChannel(runtime, options, signal) {
  if (!options.supervisedViewerEndpoint) return options.supervisedHttpRecall;
  const channel = runtime.createViewerRecall?.(options.supervisedViewerEndpoint, signal);
  if (channel) return bindViewerRequests(channel);
}

const activateAdapter = async (context, runtime, registrations, options) => {
  const state = {
    active: true,
    abortController: new AbortController(),
    eventTask: undefined,
    registrations,
    runtime,
    scheduleCapture: createCaptureScheduler(),
    scheduleContext: createContextScheduler(),
    translator: createV2EventTranslator(),
  };
  try {
    const shadowProvider = options.checkoutViaViewer === true && !options.createCheckoutShadow
      ? runtime
      : options;
    state.shadow = startCheckoutShadow(context, state.abortController.signal, options, shadowProvider);
    const location = options.viewerContextRecall && checkoutLocation(context);
    if (location) state.sessions = runtime.registration?.start(location, state.abortController.signal);
    registrations.push(await registerContextHook(context, state, options));
    const recall = supervisedChannel(runtime, options, state.abortController.signal);
    if (recall) {
      state.beginViewerRequest = recall.begin;
      registrations.push(await registerHttpRecall(context, recall, state.abortController.signal));
      const { prepare, take } = recall;
      if (typeof prepare === "function" && typeof take === "function") state.prepareHttpRecall = prepare;
    }
    registrations.push(await registerCaptureHook(context, state, options));
    registrations.push(...(await registerV2Tools(context, runtime, () => state.active)));
    if (options.viewerContextRecall) {
      const feedback = await registerFeedback(context, state, location);
      if (feedback) registrations.push(feedback);
    }
    state.eventTask = consumeEvents(context, state, options);
  } catch (error) {
    await rollBackActivation(state, options);
    // Preserve the setup error that explains why activation failed.
    throw error;
  }
  return state;
};

const createAdapterCleanup = (state, options) => {
  let cleanupTask;
  return () => {
    if (!cleanupTask) {
      state.active = false;
      cleanupTask = cleanupAdapter({
        abortController: state.abortController,
        contextTask: state.scheduleContext.waitForIdle(),
        eventTask: state.eventTask,
        eventTaskTimeoutMs: options.eventTaskTimeoutMs,
        registrations: state.registrations,
        runtime: state.runtime,
        translator: state.translator,
        waitForDiagnosticTask: options.waitForDiagnosticTask,
        waitForContextTask: options.waitForContextTask,
        waitForEventTask: options.waitForEventTask,
        waitForRegistrationTask: options.waitForRegistrationTask,
        waitForRuntimeDisposalTask: options.waitForRuntimeDisposalTask,
      });
    }
    return cleanupTask;
  };
};

export const createOpenCodeV2Adapter = (overrides = {}) => async (context) => {
  const options = resolveAdapterOptions(overrides);
  const notificationBridge = await registerV2NotificationBridge(context);
  const runtime = await createAdapterRuntime(context, notificationBridge, options);
  if (!runtime) return undefined;
  const registrations = notificationBridge.registration ? [notificationBridge.registration] : [];
  const state = await activateAdapter(context, runtime, registrations, options);
  return createAdapterCleanup(state, options);
};

export const setupOpenCodeV2 = createOpenCodeV2Adapter();
