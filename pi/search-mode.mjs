import {existsSync} from 'node:fs';
const addon = new URL('../native/search/target/release/shledy-native.node', import.meta.url);

// Source-only installations may lack a binary. Broken or incompatible
// binaries should surface a loader error instead of silently changing modes.
export function searchMode(requested = 'auto', available = existsSync(addon)) {
  if (requested === 'auto') return available ? 'native' : 'typescript';
  if (requested === true || requested === 'typescript') return 'typescript';
  if (requested === false) return 'off';
  if (requested === 'native') {
    if (!available) throw Error('NATIVE_SEARCH_NOT_BUILT');
    return 'native';
  }
  throw Error('INVALID_SEARCH_MODE');
}

// Hint selection mode: explicit searchHints wins, then SHLEDY_SEARCH_HINTS,
// then the 0.4.1 default 'adaptive'. 'static' is the legacy 0.4.0 up-to-four
// candidate hint; 'off' suppresses the navigation message entirely.
export const HINT_MODES = ['adaptive', 'static', 'off'];
export function hintMode(requested, env = process.env) {
  const value = requested ?? (env?.SHLEDY_SEARCH_HINTS || undefined) ?? 'adaptive';
  if (HINT_MODES.includes(value)) return value;
  throw Error('INVALID_HINT_MODE');
}
