// Stable error envelope for the Shledy 0.9 Alpha shell. No stacks, no secrets, no untrusted detail.

const CODE_RE = /^([A-Z][A-Z0-9_]{1,80})(?::|$)/;
const LOWER_CODE_RE = /^([a-z][a-z0-9_]{2,80})$/;

export const ERROR_TEXT = Object.freeze({
  ABORTED: 'The operation was cancelled.',
  ALREADY_APPLIED: 'The patch from this session is already applied. Run undo first.',
  APPLY_VERIFY_FAILED: 'Applied files did not match the expected revision; the shell rolled back what it could.',
  ARCHIVE_INVALID: 'The local package archive is invalid or unsafe.',
  ARCHIVE_MISSING: 'The local package archive was not found. Build it with: node product/090/pack.mjs',
  BACKEND_UNAVAILABLE: 'The model backend is unavailable. Nothing was applied to your workspace.',
  CONFIRMATION_REQUIRED: 'Applying a diff requires explicit confirmation (interactive "y" or --yes).',
  CORE_IMPORT_FAILED: 'The Core modules could not be imported. Install Core dependencies and build it first.',
  CORE_UNAVAILABLE: 'Core is not available. Build and install Core, or pass --core DIR / SHLEDY_CORE_ROOT.',
  CREDENTIAL_NOT_CONFIGURED: 'No local credential is configured for this provider. Use shledy auth --help.',
  EFFORT_FIXED_FOR_PROVIDER: 'OpenCode Go always uses effort=max. Only ChatGPT allows other effort levels.',
  INSTALL_FAILED: 'Installation failed.',
  INTERNAL_ERROR: 'Unexpected internal error.',
  JOURNAL_CORRUPTED: 'The apply journal is missing or corrupted; refusing to touch files.',
  MANIFEST_CORRUPTED: 'The install manifest is corrupted or does not belong to shledy.',
  MISSING_VALUE: 'A global option is missing its value.',
  NOTHING_TO_UNDO: 'There is no applied change of this session to undo.',
  NOT_INSTALLED: 'No shledy installation manifest was found at this prefix.',
  NO_PATCH: 'This session has no patch to apply.',
  NO_SESSION: 'No session is selected yet. Run a task or use resume.',
  PATH_DENIED: 'A path in the patch or journal is outside the allowed directory.',
  PATCH_CONFLICT: 'The patch does not apply cleanly; the workspace has competing changes. Nothing was written.',
  PREFIX_NOT_EMPTY: 'The install prefix already exists and is not empty.',
  PREFIX_UNSAFE: 'That install prefix is not allowed.',
  PROVIDER_MODEL_MISMATCH: 'The selected model does not belong to the selected provider.',
  PROVIDER_UNAVAILABLE: 'The selected provider is not available. No fallback provider is used.',
  READONLY_VIOLATION: 'A read-only mode reported a change. The change was discarded and never applied.',
  SCENARIO_INVALID: 'The offline scenario file is invalid.',
  SESSION_APPLIED: 'This session is applied to the workspace. Undo it or start a new task.',
  SESSION_CORRUPTED: 'The session data is corrupted. The shell will not modify or overwrite it.',
  SESSION_NOT_FOUND: 'Session not found.',
  SESSION_PROVIDER_MISMATCH: 'This session belongs to another provider and cannot be resumed with the selected one.',
  SOURCE_DRIFTED: 'Your workspace changed since the task started. Nothing was written.',
  STATE_CORRUPTED: 'The shell state is corrupted.',
  STATE_OVERLAP: 'The state directory and the workspace overlap. Choose a separate state directory.',
  UNINSTALL_FAILED: 'Uninstall failed.',
  UNINSTALL_UNSAFE: 'The install prefix contains symbolic links or unexpected entries; refusing to remove.',
  UNDO_CONFLICT: 'Files changed after the patch was applied. Refusing to revert your changes.',
  UNDO_FAILED: 'Undo failed while restoring files.',
  UNKNOWN_COMMAND: 'Unknown command. Use help.',
  UNKNOWN_EFFORT: 'Unknown effort level.',
  UNKNOWN_MODEL: 'Unknown model.',
  UNKNOWN_OPTION: 'Unknown option.',
  UNKNOWN_PROVIDER: 'Unknown provider.',
  USAGE: 'Invalid arguments.',
  WORKSPACE_NOT_FOUND: 'Workspace directory not found.',
  WRITE_DENIED: 'The edit was denied by the read-only policy.'
});

export class ShellError extends Error {
  constructor(code, message = '', { exitCode, details, cause } = {}) {
    super(message || ERROR_TEXT[code] || code);
    this.name = 'ShellError';
    this.code = code;
    if (exitCode !== undefined) this.exitCode = exitCode;
    if (details !== undefined) this.details = details;
    if (cause !== undefined) this.cause = cause;
  }
}

export function isShellError(e) {
  return Boolean(e) && typeof e === 'object' && e.name === 'ShellError' && typeof e.code === 'string';
}

export function fail(code, message = '', options = {}) {
  throw new ShellError(code, message, options);
}

export function errorCode(e) {
  if (isShellError(e)) return e.code;
  const msg = typeof e?.message === 'string' ? e.message : '';
  const m = CODE_RE.exec(msg);
  if (m) return m[1];
  const lower = LOWER_CODE_RE.exec(msg);
  if (lower) return lower[1].toUpperCase();
  if (typeof e?.code === 'string' && /^[A-Z][A-Z0-9_]{1,80}$/.test(e.code)) return e.code;
  return 'INTERNAL_ERROR';
}

export function errorMessage(code, fallback = '') {
  if (ERROR_TEXT[code]) return ERROR_TEXT[code];
  if (fallback && /^[ -~]{1,200}$/.test(fallback) && !/Bearer|oc_sk_|sk-|token|key/i.test(fallback)) return fallback;
  return code;
}

export function toShellError(e) {
  if (isShellError(e)) return e;
  const code = errorCode(e);
  const exitCode = code === 'ABORTED' ? 130 : 1;
  return new ShellError(code, errorMessage(code, ''), { exitCode, cause: e });
}

export function toErrorEnvelope(e) {
  const err = toShellError(e);
  return { ok: false, error: { code: err.code, message: err.message } };
}
