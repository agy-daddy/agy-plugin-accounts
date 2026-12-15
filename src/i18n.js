'use strict';

const LOCALE_ZH_CN = require('../locales/zh-CN.json');
const LOCALE_EN = require('../locales/en.json');

/**
 * Normalize a raw locale string to 'zh-CN' or 'en'.
 * Returns '' when raw is empty.
 * @param {unknown} raw
 * @returns {'zh-CN' | 'en' | ''}
 */
function normalizeLocale(raw) {
  const s = String(raw || '').trim().replace(/_/g, '-').toLowerCase();
  if (!s) return '';
  if (s.startsWith('zh')) return 'zh-CN';
  return 'en';
}

/**
 * Extract normalized locale from a host state payload (`state:host.locale@1`).
 * @param {unknown} raw
 * @returns {'zh-CN' | 'en' | ''}
 */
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

/**
 * Return the dictionary object for the given locale.
 * Defaults to zh-CN when locale is empty or starts with 'zh'; otherwise falls back to en.
 * @param {string} [locale]
 * @returns {Record<string, string>}
 */
function getLocaleDict(locale = 'zh-CN') {
  const norm = normalizeLocale(locale);
  if (!norm || norm === 'zh-CN') return LOCALE_ZH_CN;
  return LOCALE_EN;
}

/**
 * Translate a key with optional {var} interpolation.
 * @param {string} locale
 * @param {string} key
 * @param {string | Record<string, any>} [fallbackOrVars]
 * @param {Record<string, any> | null} [varsArg]
 * @returns {string}
 */
function t(locale, key, fallbackOrVars = '', varsArg = null) {
  const dict = getLocaleDict(locale);
  let text = Object.prototype.hasOwnProperty.call(dict, key)
    ? dict[key]
    : (Object.prototype.hasOwnProperty.call(LOCALE_ZH_CN, key) ? LOCALE_ZH_CN[key] : null);
  let vars = varsArg;
  if (fallbackOrVars && typeof fallbackOrVars === 'object' && !Array.isArray(fallbackOrVars)) {
    vars = fallbackOrVars;
  } else if (text === null) {
    text = String(fallbackOrVars);
  }
  if (text === null || text === undefined) text = '';
  if (vars && typeof vars === 'object') {
    text = String(text).replace(/\{([a-zA-Z0-9_]+)\}/g, (_, k) => (
      Object.prototype.hasOwnProperty.call(vars, k) && vars[k] != null ? String(vars[k]) : ''
    ));
  }
  return text;
}

/**
 * Check whether a translation key exists in the dictionary.
 * @param {string} key
 * @returns {boolean}
 */
function hasTranslationKey(key) {
  return Object.prototype.hasOwnProperty.call(LOCALE_ZH_CN, key);
}

/**
 * Format a structured backend error code + params into a localized string.
 * @param {string} locale
 * @param {string | null | undefined} code
 * @param {Record<string, any> | null | undefined} [params]
 * @param {string | null | undefined} [fallbackError]
 * @returns {string}
 */
function formatErrorCode(locale, code, params = {}, fallbackError = '') {
  const cleanCode = typeof code === 'string' ? code.trim() : '';
  const safeParams = params && typeof params === 'object' ? params : {};
  const key = cleanCode ? `error.${cleanCode}` : '';
  if (key && hasTranslationKey(key)) {
    const vars = {
      ...safeParams,
      count:
        safeParams.count != null
          ? safeParams.count
          : Array.isArray(safeParams.pids)
            ? safeParams.pids.length
            : '',
      remainingCount:
        safeParams.remainingCount != null
          ? safeParams.remainingCount
          : Array.isArray(safeParams.remainingPids)
            ? safeParams.remainingPids.length
            : '',
      platform: safeParams.platform || 'unknown',
      email: safeParams.email || '',
      sessionEmail: safeParams.sessionEmail || '',
      keychainEmail: safeParams.keychainEmail || ''
    };
    return t(locale, key, vars);
  }
  if (fallbackError) return String(fallbackError);
  if (cleanCode) return cleanCode;
  return t(locale, 'error.UNKNOWN');
}

/**
 * Format a session diagnostic object ({ code, message, detail }) into a localized string.
 * @param {string} locale
 * @param {{ code?: string | null, message?: string | null, detail?: string | null } | null | undefined} diag
 * @returns {string}
 */
function formatDiagnostic(locale, diag) {
  if (!diag || typeof diag !== 'object') return '';
  const cleanCode = typeof diag.code === 'string' ? diag.code.trim() : '';
  const key = cleanCode ? `diag.${cleanCode}` : '';
  if (key && hasTranslationKey(key)) {
    const detail = diag.detail != null && diag.detail !== ''
      ? String(diag.detail)
      : (diag.message ? String(diag.message) : cleanCode);
    return t(locale, key, { detail });
  }
  return String(diag.message || cleanCode || '');
}

module.exports = {
  LOCALE_ZH_CN,
  LOCALE_EN,
  normalizeLocale,
  extractLocaleFromState,
  getLocaleDict,
  t,
  hasTranslationKey,
  formatErrorCode,
  formatDiagnostic
};
