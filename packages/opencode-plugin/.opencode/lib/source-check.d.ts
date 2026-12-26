/** Tokens by memory. Null when a pack came without them, false when they can't cover the pack. */
export type PackSources = string[] | null | false;

/** Text with memories in one message of a conversation. */
export interface SourcePart {
	id: string;
	text: string;
}

export interface SourceCheckViewer {
	checkUrl: string;
	profileUrl: string;
	dbPath: string;
	identityTarget: unknown;
	isMatchingProfile(profile: unknown): boolean;
}

export interface SourceCheck {
	remember(sessionID: string | null, part: SourcePart, sources?: PackSources): void;
	replaceText(sessionID: string | null, part: { id: string }, before: string, after: string): void;
	recordCommandPack(sessionID: string | null, turn: string): Promise<void>;
	knows(sessionID: string | null, part: SourcePart): boolean;
	unreadable<Part extends SourcePart>(
		sessionID: string | null,
		parts: Part[],
		options?: { turn?: string | null; last?: boolean },
	): Promise<Set<Part>>;
	clearSession(sessionID: string | null): void;
}

export const SOURCES_HEADER: { "X-Codemem-Sources": string };
export const SOURCES_VARIABLE: { CODEMEM_PACK_SOURCES: string };
export const SLOW_CHECK_NOTICE: string;

export function withoutSources(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
export function splitSources(payload: unknown): { pack: unknown; sources: PackSources };
export function sourcesWithout<Sources extends PackSources | undefined>(
	sources: Sources,
	omitted?: number[],
): Sources;
export function takeSources<Result extends { stdout?: string }>(
	result: Result,
): Result & { sources?: PackSources };
export function createSourceCheck(options: {
	viewer: () => SourceCheckViewer | null;
	runCli: (
		args: string[],
		options?: { stdinText?: string; timeoutMs?: number },
	) => Promise<{ exitCode: number | null; stdout: string }>;
	notifySlow?: () => void;
}): SourceCheck;
