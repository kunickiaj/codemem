/**
 * Whether this version checks who wrote an arriving memory. While it's off, a person isn't asked
 * the questions that only this check uses, and no stored answer is read. The check's tables and
 * triggers are there either way.
 */
export const MEMORY_AUTHOR_CHECK_ENABLED = false as boolean;
