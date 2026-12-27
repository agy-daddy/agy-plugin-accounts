'use strict';

const LOCALE_ZH_CN = require('../locales/zh-CN.json');
const LOCALE_EN = require('../locales/en.json');

const IGNORED_TIER_VALUES = new Set(['STANDARD', 'STANDARD-TIER', 'STANDARD_TIER', 'UNSPECIFIED', 'UNKNOWN', 'NONE', 'NULL', 'N/A']);
const KNOWN_TIER_LABELS = Object.freeze({
  TEAMS_TIER_ULTRA: 'Ultra', USER_TIER_ULTRA: 'Ultra', PLAN_TIER_ULTRA: 'Ultra', 'G1-ULTRA-TIER': 'Ultra', 'ULTRA-TIER': 'Ultra',
  TEAMS_TIER_PRO: 'Pro', USER_TIER_PRO: 'Pro', PLAN_TIER_PRO: 'Pro', 'G1-PRO-TIER': 'Pro', 'PRO-TIER': 'Pro',
  TEAMS_TIER_TEAMS: 'Teams', TEAMS_TIER_TEAM: 'Teams', USER_TIER_TEAMS: 'Teams',
  TEAMS_TIER_ENTERPRISE: 'Enterprise', USER_TIER_ENTERPRISE: 'Enterprise', 'ENTERPRISE-TIER': 'Enterprise',
  TEAMS_TIER_FREE: 'Free', USER_TIER_FREE: 'Free', 'FREE-TIER': 'Free'
});

/** @param {unknown} raw @returns {'zh-CN' | 'en' | ''} */
function normalizeLocale(raw) {
  const s = String(raw || '').trim().replace(/_/g, '-').toLowerCase();
  return !s ? '' : (s.startsWith('zh') ? 'zh-CN' : 'en');
}

/** @param {unknown} raw @returns {'zh-CN' | 'en' | ''} */
function extractLocaleFromState(raw) {
  if (!raw) return '';
  if (typeof raw === 'string') return normalizeLocale(raw);
  if (typeof raw === 'object') {
    const obj = /** @type {Record<string, any>} */ (raw);
    const target = obj.value && typeof obj.value === 'object' ? obj.value : obj;
    return normalizeLocale(target.locale || target.bcp47 || target.lang || target.language || '');
  }
  return '';
}

const getLocaleDict = (locale = 'zh-CN') => (normalizeLocale(locale) === 'en' ? LOCALE_EN : LOCALE_ZH_CN);
const hasTranslationKey = (key) => Object.prototype.hasOwnProperty.call(LOCALE_ZH_CN, key);

/**
 * @param {string} locale
 * @param {string} key
 * @param {string | Record<string, any>} [fallbackOrVars]
 * @param {Record<string, any> | null} [varsArg]
 */
function t(locale, key, fallbackOrVars = '', varsArg = null) {
  const dict = getLocaleDict(locale);
  let text = Object.prototype.hasOwnProperty.call(dict, key) ? dict[key] : (hasTranslationKey(key) ? LOCALE_ZH_CN[key] : null);
  let vars = varsArg;
  if (fallbackOrVars && typeof fallbackOrVars === 'object' && !Array.isArray(fallbackOrVars)) vars = fallbackOrVars;
  else if (text === null) text = String(fallbackOrVars);
  if (text == null) text = '';
  if (vars && typeof vars === 'object') {
    text = String(text).replace(/\{([a-zA-Z0-9_]+)\}/g, (_, k) => (Object.prototype.hasOwnProperty.call(vars, k) && vars[k] != null ? String(vars[k]) : ''));
  }
  return text;
}

/** @param {string} locale @param {any} code @param {Record<string, any> | null} [params] @param {any} [fallbackError] */
function formatErrorCode(locale, code, params = {}, fallbackError = '') {
  const cleanCode = typeof code === 'string' ? code.trim() : '';
  const p = /** @type {Record<string, any>} */ (params && typeof params === 'object' ? params : {});
  const key = cleanCode ? `error.${cleanCode}` : '';
  if (key && hasTranslationKey(key)) {
    return t(locale, key, {
      ...p,
      count: p.count != null ? p.count : (Array.isArray(p.pids) ? p.pids.length : ''),
      remainingCount: p.remainingCount != null ? p.remainingCount : (Array.isArray(p.remainingPids) ? p.remainingPids.length : ''),
      platform: p.platform || 'unknown',
      email: p.email || '',
      sessionEmail: p.sessionEmail || '',
      keychainEmail: p.keychainEmail || ''
    });
  }
  return fallbackError ? String(fallbackError) : (cleanCode || t(locale, 'error.UNKNOWN'));
}

function formatDiagnostic(locale, diag) {
  if (!diag || typeof diag !== 'object') return '';
  const cleanCode = typeof diag.code === 'string' ? diag.code.trim() : '';
  const key = cleanCode ? `diag.${cleanCode}` : '';
  if (key && hasTranslationKey(key)) {
    const detail = diag.detail != null && diag.detail !== '' ? String(diag.detail) : (diag.message ? String(diag.message) : cleanCode);
    return t(locale, key, { detail });
  }
  return String(diag.message || cleanCode || '');
}

/** @param {unknown} raw @returns {string | null} */
function normalizeDisplayTier(raw) {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim();
  if (!clean) return null;
  const upper = clean.toUpperCase();
  if (IGNORED_TIER_VALUES.has(upper) || /(?:^|_)UNSPECIFIED$/.test(upper)) return null;
  if (Object.prototype.hasOwnProperty.call(KNOWN_TIER_LABELS, upper)) return KNOWN_TIER_LABELS[upper];
  const m = upper.match(/^(?:TEAMS|USER|PLAN)_TIER_([A-Z0-9_]+)$/);
  if (m) return m[1].split('_').filter(Boolean).map((p) => p[0] + p.slice(1).toLowerCase()).join(' ');
  return clean;
}

module.exports = { LOCALE_ZH_CN, LOCALE_EN, normalizeLocale, extractLocaleFromState, getLocaleDict, t, hasTranslationKey, formatErrorCode, formatDiagnostic, normalizeDisplayTier };
