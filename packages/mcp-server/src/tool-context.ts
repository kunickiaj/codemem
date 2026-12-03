import type { MemoryStore, ProjectRecallFilter } from "@codemem/core";

export interface CodememMcpServerOptions {
	defaultProject?: string | null;
	resolveDefaultProject?: () => string | null;
	envProject?: string | null;
	/**
	 * Caller's working directory. Replaces `process.cwd()` for the default read
	 * project, the write session's cwd, and distill's AGENTS.md lookup, so a
	 * shared server can act on behalf of a caller in another directory.
	 */
	cwd?: string;
	/**
	 * Where a call's directory, project override, session, and request identity
	 * come from. `process` (default) uses this process and the options above.
	 * `required` is for a process shared by several directories: each call must
	 * carry the caller argument, and a call without it fails.
	 */
	callerContext?: "process" | "required";
	captureRetrievalLedger?: boolean;
	retrievalLedgerScopeId?: string;
	/** Stateless transports retain request-level retry dedupe; sessions count each dispatched call. */
	retrievalLedgerIdentityMode?: "session" | "stateless";
	/**
	 * Replaces the transport's JSON-RPC request ID in ledger identity. A server
	 * built for one in-process call sees request ID 0 every time, so without
	 * this, identical calls from one session would deduplicate as retries.
	 */
	retrievalLedgerRequestId?: string;
}

export interface ToolRegistrationContext {
	store: MemoryStore;
	defaultProject: () => string | null;
	defaultProjectFilter: () => ProjectRecallFilter;
	envProject: () => string | null;
	cwd: () => string;
	/** Host session and call identity of the running call, when the caller supplied them. */
	callIdentity: () => { sessionId: string; requestId: string } | undefined;
	captureRetrievalLedger: boolean;
	retrievalLedgerScopeId: string;
	retrievalLedgerIdentityMode: "session" | "stateless";
	retrievalLedgerRequestId?: string;
}
