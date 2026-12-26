import { isAbsolute, relative, resolve, sep } from "node:path";
import { withoutSources } from "./source-check.js";

// Tools like direnv set CODEMEM_PROJECT for the folder a program starts in.
// OpenCode serves sessions in other folders from that same process, and
// CODEMEM_PROJECT must not name those sessions' Projects.
const startDirectory = resolve(process.cwd());

const isInside = (directory, root) => {
  const path = relative(root, resolve(directory));
  return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
};

/**
 * CODEMEM_PROJECT for a session in `directory`. It applies inside the folder
 * this process started in, and to sessions with no folder.
 * @returns {string | undefined}
 */
export const envProjectFor = (directory, { env = process.env, root = startDirectory } = {}) => {
  if (typeof directory !== "string" || !directory.trim()) return env.CODEMEM_PROJECT;
  return isInside(directory, root) ? env.CODEMEM_PROJECT : undefined;
};

/**
 * Environment for a codemem CLI child working for a session in `directory`.
 * The CLI reads CODEMEM_PROJECT itself, so it is left out where it doesn't apply. CODEMEM_PACK_SOURCES
 * makes the pack command print source tokens, so only the caller that takes them out sets it.
 */
export const childEnvFor = (directory, { env = process.env, root = startDirectory } = {}) => {
  if (env.CODEMEM_PROJECT === undefined || envProjectFor(directory, { env, root }) !== undefined) {
    return withoutSources(env);
  }
  const { CODEMEM_PROJECT: _project, ...rest } = env;
  return withoutSources(rest);
};
