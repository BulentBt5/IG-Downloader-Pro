// shared/diagnostics.js
// Merkezi Halka Günlük (Ring Buffer) ve Otomatik Hassas Veri Maskeleme

export const MAX_DIAG_LOGS = 400;
export const DIAG_SESSION_KEY = 'ig_dl_diag_logs';

const SENSITIVE_KEY_RE = /(cookie|session|csrf|token|auth|secret|password|passwd|sig|key)/i;
const SENSITIVE_QUERY_PARAM_RE = /([?&](?:oh|oe|ig_cache_key|sig|token|sessionid|csrftoken|access_token|auth)=)([^&#\s]+)/gi;

export function maskSensitiveString(str) {
  let out = String(str ?? '');
  if (out.length > 600) {
    out = `${out.slice(0, 600)}… [truncated:${out.length}]`;
  }
  out = out.replace(SENSITIVE_QUERY_PARAM_RE, '$1[MASKED]');
  out = out.replace(/(sessionid|csrftoken|ds_user_id)=([^;\s]+)/gi, '$1=[MASKED]');
  return out;
}

export function sanitizeForLog(value, depth = 0) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return maskSensitiveString(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Error) {
    return {
      name: value.name || 'Error',
      message: maskSensitiveString(value.message || String(value))
    };
  }
  if (depth >= 3) return '[max-depth]';

  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeForLog(item, depth + 1));
  }

  if (typeof value === 'object') {
    const out = {};
    const entries = Object.entries(value).slice(0, 25);
    for (const [k, v] of entries) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = '[MASKED]';
      } else {
        out[k] = sanitizeForLog(v, depth + 1);
      }
    }
    return out;
  }

  return String(value);
}

export function createDiagEntry({ level = 'info', category = 'general', event = '', details = null, source = 'bg' } = {}) {
  const normLevel = (level === 'error' || level === 'warn' || level === 'info') ? level : 'info';
  return {
    ts: Date.now(),
    iso: new Date().toISOString(),
    level: normLevel,
    source: String(source || 'bg').slice(0, 20),
    category: String(category || 'general').slice(0, 24),
    event: maskSensitiveString(String(event || '').slice(0, 140)),
    details: details !== null && details !== undefined ? sanitizeForLog(details) : null
  };
}

export function appendDiagEntry(logs, entry, maxLen = MAX_DIAG_LOGS) {
  const next = Array.isArray(logs) ? logs : [];
  next.push(entry);
  if (next.length > maxLen) {
    next.splice(0, next.length - maxLen);
  }
  return next;
}
