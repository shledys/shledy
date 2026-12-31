// Shledy Pi 0.5.0 — context-050 mode normalization.
// Pure ESM, no I/O, no module-level mutable state.

export const CONTEXT_050_VERSION = 1;

const INVALID_CODE = 'INVALID_CONTEXT_050';

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function invalid() {
  throw new Error(INVALID_CODE);
}

function fullMode() {
  return { v: CONTEXT_050_VERSION, budget: true, repetition: true };
}

function normalizeModeObject(value, stored) {
  try {
    if (!isPlainObject(value)) invalid();
    const has = key => Object.prototype.hasOwnProperty.call(value, key);
    for (const key of Object.keys(value)) {
      if (key === 'budget' || key === 'repetition') continue;
      if (stored && key === 'v') continue;
      invalid();
    }
    if (stored && has('v') && value.v !== CONTEXT_050_VERSION) invalid();
    const hasBudget = has('budget');
    const hasRepetition = has('repetition');
    if (stored && (!hasBudget || !hasRepetition)) invalid();
    const budget = hasBudget ? value.budget : false;
    const repetition = hasRepetition ? value.repetition : false;
    if (typeof budget !== 'boolean' || typeof repetition !== 'boolean') invalid();
    if (!budget && !repetition) {
      if (stored) invalid();
      return null;
    }
    return { v: CONTEXT_050_VERSION, budget, repetition };
  } catch {
    invalid();
  }
}

export function normalizeContext050(value, env = process.env) {
  if (value === undefined) {
    let flag;
    try {
      flag = env && typeof env === 'object' ? env.SHLEDY_CONTEXT_050 : undefined;
    } catch {
      flag = undefined;
    }
    return flag === '1' ? fullMode() : null;
  }
  if (value === null || value === false) return null;
  if (value === true) return fullMode();
  return normalizeModeObject(value, false);
}

export function normalizeStoredContext050(value) {
  if (value === undefined || value === null) return null;
  return normalizeModeObject(value, true);
}

export function context050Enabled(mode) {
  try {
    if (!mode || typeof mode !== 'object') return false;
    return mode.budget === true || mode.repetition === true;
  } catch {
    return false;
  }
}

export function context050Label(mode) {
  try {
    if (!mode || typeof mode !== 'object') return 'off';
    const budget = mode.budget === true;
    const repetition = mode.repetition === true;
    if (budget && repetition) return 'full';
    if (budget) return 'budget';
    if (repetition) return 'repetition';
    return 'off';
  } catch {
    return 'off';
  }
}
