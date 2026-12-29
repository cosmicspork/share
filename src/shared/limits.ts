const MiB = 1024 * 1024;

export const MAX_BUNDLE_FILES = 256;
export const MAX_BUNDLE_BYTES = 20 * MiB;
export const MAX_FILE_BYTES = 16 * MiB;
export const MAX_PASTE_BYTES = 1 * MiB;
/** A document can always be published, so it is no larger than a paste. */
export const MAX_DOC_BYTES = MAX_PASTE_BYTES;
/** How long a deleted document can be brought back. */
export const DELETED_DOC_SECONDS = 30 * 24 * 60 * 60;
export const MAX_PATH_LENGTH = 512;
export const MAX_TITLE_LENGTH = 200;
export const MAX_URL_LENGTH = 2048;

/** An uncommitted bundle draft older than this is garbage. */
export const STALE_DRAFT_SECONDS = 24 * 60 * 60;

/**
 * The largest request /mcp reads. A bundle arrives as one JSON document, held
 * in memory beside its decoded files, so it is kept well under a Worker's
 * 128 MB. Larger sites are published with the CLI, a file at a time.
 */
export const MAX_MCP_BYTES = 16 * MiB;

/** How many writes may wait for the operator at once, and for how long. */
export const MAX_PENDING = 50;
export const PENDING_SECONDS = 7 * 24 * 60 * 60;
