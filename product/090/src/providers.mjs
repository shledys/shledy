// Provider catalog, selection validation and metadata-only availability probes.

import {external,endpoint} from './registry.mjs'
import { lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { EFFORTS } from './constants.mjs';
import { fail } from './errors.mjs';

const EFFORT_LIST = Object.freeze([...EFFORTS]);

export const PROVIDER_LIST = Object.freeze([
  Object.freeze({
    id: 'chatgpt',
    coreProvider: 'siwc',
    label: 'ChatGPT (SIWC)',
    model: 'gpt-6.2-sol',
    models: Object.freeze({
      'gpt-6.2-sol': Object.freeze({ efforts: EFFORT_LIST, fixedEffort: null }),
    }),
  }),
  Object.freeze({
    id: 'opencode-go',
    coreProvider: 'opencode-go',
    label: 'OpenCode Go',
    model: 'deepseek-v4.1-flash',
    models: Object.freeze({
      'deepseek-v4.1-flash': Object.freeze({ efforts: Object.freeze(['max']), fixedEffort: 'max' }),
    }),
  }),
]);

function providerDef(id) {
  return PROVIDER_LIST.find((p) => p.id === id) ?? null;
}

function modelOwner(model) {
  for (const p of PROVIDER_LIST) {
    if (Object.hasOwn(p.models, model)) return p;
  }
  return null;
}

export function normalizeProviderName(raw) {
  if (typeof raw !== 'string') return null;
  const key = raw.trim().toLowerCase();
  if (key === 'chatgpt' || key === 'siwc' || key === 'openai') return 'chatgpt';
  if (key === 'go' || key === 'opencode-go' || key === 'opencode') return 'opencode-go';
  return null;
}

export function listModels() {
  const out = [];
  for (const p of PROVIDER_LIST) {
    for (const [model, info] of Object.entries(p.models)) {
      out.push({
        provider: p.id,
        model,
        label: p.label,
        efforts: [...info.efforts],
        fixedEffort: info.fixedEffort ?? null,
        default: model === p.model,
      });
    }
  }
  return out;
}

export function validateEffort(provider, effort) {
  const id = normalizeProviderName(provider);
  if (!id) fail('UNKNOWN_PROVIDER');
  if (typeof effort !== 'string') fail('UNKNOWN_EFFORT');
  const value = effort.trim();
  if (!EFFORTS.includes(value)) fail('UNKNOWN_EFFORT');
  const def = providerDef(id);
  const info = def.models[def.model];
  if (info.fixedEffort && value !== info.fixedEffort) fail('EFFORT_FIXED_FOR_PROVIDER');
  return value;
}

export function resolveSelection(selection = {}, current = null) {
  if(external(selection?.provider)){
    if(typeof selection.model!=='string'||!/^[a-zA-Z0-9][\w./:-]{0,99}$/.test(selection.model))fail('UNKNOWN_MODEL');
    if(selection.effort!==undefined&&selection.effort!=='none')fail('UNKNOWN_EFFORT');
    try{endpoint(selection.provider,selection.model)}catch{fail('UNKNOWN_MODEL')}
    return {provider:selection.provider,model:selection.model,effort:'none'};
  }
  const sel = selection && typeof selection === 'object' ? selection : {};
  const cur = current && typeof current === 'object' ? current : {};

  const hasProvider = sel.provider !== undefined && sel.provider !== null &&
    !(typeof sel.provider === 'string' && sel.provider.trim() === '');
  const hasModel = sel.model !== undefined && sel.model !== null &&
    !(typeof sel.model === 'string' && sel.model.trim() === '');
  const hasEffort = sel.effort !== undefined && sel.effort !== null &&
    !(typeof sel.effort === 'string' && sel.effort.trim() === '');

  let explicitProvider = null;
  if (hasProvider) {
    explicitProvider = normalizeProviderName(sel.provider);
    if (!explicitProvider) fail('UNKNOWN_PROVIDER');
  }

  const modelName = hasModel && typeof sel.model === 'string' ? sel.model.trim() : null;
  let modelProvider = null;
  if (hasModel) {
    const owner = modelName ? modelOwner(modelName) : null;
    if (!owner) fail('UNKNOWN_MODEL');
    modelProvider = owner.id;
    if (explicitProvider && explicitProvider !== modelProvider) fail('PROVIDER_MODEL_MISMATCH');
  }

  let provider = explicitProvider ?? modelProvider;
  if (!provider) provider = normalizeProviderName(cur.provider) ?? 'chatgpt';
  const def = providerDef(provider);

  const curModel = typeof cur.model === 'string' ? cur.model.trim() : null;
  const curOwner = curModel ? modelOwner(curModel) : null;
  let model;
  if (hasModel) {
    model = modelName;
  } else if (curOwner && curOwner.id === provider) {
    model = curModel;
  } else {
    model = def.model;
  }

  const info = def.models[model];
  if (!info) fail('UNKNOWN_MODEL');

  let effort;
  if (info.fixedEffort) {
    if (hasEffort) validateEffort(provider, sel.effort);
    effort = info.fixedEffort;
  } else if (hasEffort) {
    effort = validateEffort(provider, sel.effort);
  } else {
    const curEffort = typeof cur.effort === 'string' ? cur.effort.trim() : null;
    effort = curEffort && EFFORTS.includes(curEffort) ? curEffort : 'medium';
  }

  return { provider, model, effort };
}

export function goProfileDir(env = process.env) {
  const e = env && typeof env === 'object' ? env : {};
  if (typeof e.SHLEDY_090_GO_PROFILE_DIR === 'string' && e.SHLEDY_090_GO_PROFILE_DIR.trim()) {
    return e.SHLEDY_090_GO_PROFILE_DIR;
  }
  if (process.platform === 'win32') {
    return join(e.LOCALAPPDATA || '', 'ShledyCode', 'pi-go');
  }
  return join(homedir(), '.shledy', 'pi-go');
}

function isRegularSingleLinkFile(filePath) {
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink()) return false;
    return st.isFile() && st.nlink === 1;
  } catch {
    return false;
  }
}

export function providerAvailability({ coreOk, coreProblem, authDir, goDir, profile = 'default', env = process.env } = {}) {
  const e = env && typeof env === 'object' ? env : {};
  const resolvedAuthDir = authDir || (typeof e.SHLEDY_090_AUTH_DIR === 'string' && e.SHLEDY_090_AUTH_DIR) || join(homedir(), '.shledy');
  const resolvedGoDir = goDir || goProfileDir(e);
  const chatGptPath = join(resolvedAuthDir, 'auth', 'profiles.db');
  const goPath = join(resolvedGoDir, 'auth.json');

  const probes = {
    chatgpt: {
      path: chatGptPath,
      configuredDetail: 'local auth database present; login validity not checked (no network probe)',
      missingDetail: `no local ChatGPT auth database at ${chatGptPath}; use shledy auth login chatgpt`,
    },
    'opencode-go': {
      path: goPath,
      configuredDetail: 'local key file present; validity not checked (contents are never read here)',
      missingDetail: `no local OpenCode Go key file at ${goPath}`,
    },
  };

  return PROVIDER_LIST.map((p) => {
    const base = { id: p.id, label: p.label, model: p.model };
    if (!coreOk) {
      const problem = coreProblem === undefined || coreProblem === null || coreProblem === ''
        ? 'unknown'
        : String(coreProblem);
      return {
        ...base,
        status: 'unavailable',
        credentialPresent: null,
        detail: `Core is not available: ${problem}`,
        onlineCheck: false,
        fallback: false,
      };
    }
    const probe = probes[p.id];
    const present = isRegularSingleLinkFile(probe.path);
    return {
      ...base,
      status: present ? 'configured' : 'not-configured',
      credentialPresent: present,
      detail: present ? probe.configuredDetail : probe.missingDetail,
      onlineCheck: false,
      fallback: false,
    };
  });
}

export async function createRealProvider({ core, providerId, budget, authDir, nativeClientTools = false, profile = 'default' } = {}) {
  const mods = core && typeof core === 'object' && Object.hasOwn(core, 'modules') ? core.modules : core;
  if (core && typeof core === 'object' && core.ok === false) fail('CORE_UNAVAILABLE');
  if (!mods || typeof mods !== 'object') fail('CORE_UNAVAILABLE');

  const id = normalizeProviderName(providerId ?? 'chatgpt');
  if (!id) fail('UNKNOWN_PROVIDER');

  if (id === 'opencode-go') {
    if (typeof mods.GoProvider !== 'function') fail('CORE_UNAVAILABLE');
    return new mods.GoProvider(nativeClientTools ? { budget, nativeClientTools } : { budget });
  }
  if (typeof mods.SiwcProvider !== 'function') fail('CORE_UNAVAILABLE');
  const stateDir = authDir || join(homedir(), '.shledy');
  return new mods.SiwcProvider({ stateDir, profile, budget, experimentalRouting: 'both' });
}
