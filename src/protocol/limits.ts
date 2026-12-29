// Hard limits of the protocol. A peer that exceeds one is answered with an error, never truncated.

/** Largest signed payload, in bytes, before base64. Big content travels as blobs, not in payloads. */
export const MAX_PAYLOAD_BYTES = 256 * 1024;
/** How far two machines' clocks may disagree before an envelope counts as expired. */
export const CLOCK_SKEW_MS = 60_000;

export const MAX_TEXT_CHARS = 100_000;
export const MAX_INPUTS = 256;
/** A job's setup is shown whole to the owner of a worker, who says yes to it or not: no longer than can be read. */
export const MAX_SETUP_CHARS = 16_384;
/** Files and folders in one archive input. Each is a file or a folder made on the worker's disk. */
export const MAX_ARCHIVE_ENTRIES = 100_000;
export const MAX_RESULT_FILES = 1000;
export const MAX_ATTEMPTS = 10;
/** Workers one job can be sealed for. Each wrap is some 190 bytes of a payload that has a limit. */
export const MAX_KEY_WRAPS = 256;
export const MAX_WALL_S = 7 * 24 * 3600;

export const DEFAULT_WALL_S = 3600;
export const DEFAULT_STALL_S = 300;
export const DEFAULT_OUT_BYTES = 50 * 1024 * 1024;
