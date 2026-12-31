// Shared constants for the Shledy 0.9 Alpha user shell.
export const VERSION = '0.20.0-alpha.1';
export const PRODUCT = 'shledy';
export const EFFORTS = Object.freeze(['low', 'medium', 'high', 'max', 'minimal', 'none']);
export const MODES = Object.freeze(['plan', 'review', 'build']);
export const DEFAULT_MODEL = 'gpt-6.2-sol';
export const GO_PROVIDER = 'opencode-go';
export const GO_MODEL = 'deepseek-v4.1-flash';
export const GO_EFFORT = 'max';
export const DEFAULT_MAX_REQUESTS = 9;
export const DEFAULT_TIMEOUT_SEC = 180;
export const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
export const EXIT = Object.freeze({ OK: 0, ERROR: 1, USAGE: 2, INTERRUPTED: 130 });
export const PROVIDER_IDS = Object.freeze(['chatgpt', 'opencode-go','ollama','openai-api','openrouter','anthropic','gemini']);
export const SESSION_STATUSES = Object.freeze(['running', 'complete', 'incomplete', 'interrupted', 'refused', 'failed', 'applied', 'undone']);
