// Pure Node >= 22 zero-dependency transparent proxy fetch for Obsidian Prism sidecars.
// Priority: (1) direct override -> (2) Env proxies + NO_PROXY -> (3) Configured customProxyUrl -> (4) OS system proxy -> (5) direct globalThis.fetch.

import { execFile } from 'node:child_process';
import path from 'node:path';
import {
  DEFAULT_MAX_RESPONSE_BYTES,
  redactProxySecrets,
  validateProxyUrl,
  parseProxyUrl,
  maskProxyUrl,
  parseNoProxyList,
  isLoopbackOrLocalHost,
  shouldBypassProxy,
  extractConfiguredProxy,
  fetchViaProxy,
  fetchPinnedDirect,
} from './proxy-fetch-transport.mjs';
import {
  readNetworkProxyForFetchAsync,
  resolveNetworkProxyPaths,
} from '../../src/daemon/network-proxy-store.mjs';
import {
  isExplicitLoopbackHost,
  isStrictLoopbackOnly,
  resolveVerifiedLoopbackAddresses,
} from '../../src/security/net-guard.mjs';

export const SYSTEM_PROXY_CACHE_TTL_MS = 30_000;
const OS_PROXY_EXEC_TIMEOUT_MS = 1_500;
const CROSS_ORIGIN_STRIP_HEADERS = Object.freeze([
  'authorization', 'proxy-authorization', 'cookie', 'x-api-key', 'x-goog-api-key', 'host',
]);
const BODY_STRIP_HEADERS = Object.freeze([
  'content-length', 'content-type', 'content-encoding', 'content-language', 'content-location', 'transfer-encoding',
]);

function stripHeadersForRedirect(rawHeaders, namesToStrip) {
  if (!rawHeaders) return undefined;
  const next = new Headers(rawHeaders);
  for (const name of namesToStrip) next.delete(name);
  return next;
}

export {
  DEFAULT_MAX_RESPONSE_BYTES,
  redactProxySecrets,
  validateProxyUrl,
  parseProxyUrl,
  maskProxyUrl,
  parseNoProxyList,
  isLoopbackOrLocalHost,
  shouldBypassProxy,
  fetchViaProxy,
  fetchPinnedDirect,
};

export function parseWindowsRegProxyOutput(stdout) {
  const empty = { enabled: false, http: null, https: null, socks: null, bypass: [] };
  const text = Buffer.isBuffer(stdout) ? stdout.toString('utf8') : String(stdout || '');
  if (!text.trim()) return empty;
  let proxyEnable = 0;
  let proxyServerRaw = '';
  let proxyOverrideRaw = '';
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*([A-Za-z0-9_]+)\s+REG_[A-Z_]+\s*(.*)$/i.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const val = m[2].trim();
    if (key === 'proxyenable') proxyEnable = /^0x/i.test(val) ? parseInt(val, 16) : Number(val);
    else if (key === 'proxyserver') proxyServerRaw = val;
    else if (key === 'proxyoverride') proxyOverrideRaw = val;
  }
  if (proxyEnable !== 1 || !proxyServerRaw) return empty;
  const bypass = parseNoProxyList(proxyOverrideRaw);
  let httpProxy = null;
  let httpsProxy = null;
  let socksProxy = null;
  if (proxyServerRaw.includes('=')) {
    for (const part of proxyServerRaw.split(';')) {
      const kv = /^([a-z0-9_-]+)=(.+)$/i.exec(part.trim());
      if (!kv) continue;
      const proto = kv[1].toLowerCase();
      const addr = kv[2].trim();
      if (proto === 'http') httpProxy = parseProxyUrl(addr);
      else if (proto === 'https') httpsProxy = parseProxyUrl(addr);
      else if (proto === 'socks' || proto === 'socks5' || proto === 'socks5h') {
        socksProxy = parseProxyUrl(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(addr) ? addr : `socks5h://${addr}`);
      }
    }
  } else {
    const shared = parseProxyUrl(proxyServerRaw);
    if (shared && (shared.protocol === 'socks5:' || shared.protocol === 'socks5h:')) socksProxy = shared;
    else { httpProxy = shared; httpsProxy = shared; }
  }
  return { enabled: Boolean(httpProxy || httpsProxy || socksProxy), http: httpProxy, https: httpsProxy, socks: socksProxy, bypass };
}

export function parseMacScutilProxyOutput(stdout) {
  const empty = { enabled: false, http: null, https: null, socks: null, bypass: [] };
  const text = Buffer.isBuffer(stdout) ? stdout.toString('utf8') : String(stdout || '');
  if (!text.trim()) return empty;
  const map = new Map();
  const bypass = [];
  let inExceptions = false;
  for (const line of text.split(/\r?\n/)) {
    if (inExceptions) {
      if (/^\s*\}/.test(line)) { inExceptions = false; continue; }
      const arrItem = /^\s*\d+\s*:\s*(.+)$/.exec(line);
      if (arrItem && arrItem[1].trim()) bypass.push(arrItem[1].trim());
      continue;
    }
    if (/^\s*ExceptionsList\s*:\s*<array>\s*\{/i.test(line)) { inExceptions = true; continue; }
    const m = /^\s*([A-Za-z0-9_]+)\s*:\s*(.+)$/.exec(line);
    if (m && !m[2].trim().startsWith('<')) map.set(m[1], m[2].trim());
  }
  const buildProxy = (en, hk, pk, scheme = '') => {
    if (map.get(en) !== '1') return null;
    const h = (map.get(hk) || '').trim();
    if (!h) return null;
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(h)) return parseProxyUrl(h);
    const p = (map.get(pk) || '').trim();
    const fh = h.includes(':') && !h.startsWith('[') ? `[${h}]` : h;
    return parseProxyUrl(`${scheme}${p ? `${fh}:${p}` : fh}`);
  };
  const httpProxy = buildProxy('HTTPEnable', 'HTTPProxy', 'HTTPPort');
  const httpsProxy = buildProxy('HTTPSEnable', 'HTTPSProxy', 'HTTPSPort');
  const socksProxy = buildProxy('SOCKSEnable', 'SOCKSProxy', 'SOCKSPort', 'socks5h://');
  return { enabled: Boolean(httpProxy || httpsProxy || socksProxy), http: httpProxy, https: httpsProxy, socks: socksProxy, bypass };
}

export async function detectOsSystemProxyAsync(opts = {}) {
  if (isStrictLoopbackOnly(opts)) return null;
  const platform = opts.platform || process.platform;
  const empty = { enabled: false, http: null, https: null, socks: null, bypass: [] };
  const timeoutMs = Math.max(100, Number(opts.timeoutMs) || OS_PROXY_EXEC_TIMEOUT_MS);
  const runExec = (file, args, execOpts) => {
    if (typeof opts.execFileAsyncFn === 'function') return Promise.resolve(opts.execFileAsyncFn(file, args, execOpts));
    const fn = typeof opts.execFileFn === 'function' ? opts.execFileFn : execFile;
    return new Promise((resolve, reject) => {
      let doneFlag = false;
      const done = (err, out) => { if (!doneFlag) { doneFlag = true; err ? reject(err) : resolve(out); } };
      try {
        const ret = fn(file, args, execOpts, done);
        if (ret?.then) ret.then((out) => done(null, out), done);
      } catch (err) { done(err); }
    });
  };
  try {
    if (platform === 'win32') {
      const regExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
      return parseWindowsRegProxyOutput(await runExec(
        regExe,
        ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
        { encoding: 'utf8', timeout: timeoutMs, windowsHide: true, shell: false },
      ));
    }
    if (platform === 'darwin') {
      return parseMacScutilProxyOutput(await runExec(
        '/usr/sbin/scutil',
        ['--proxy'],
        { encoding: 'utf8', timeout: timeoutMs, shell: false },
      ));
    }
  } catch { return empty; }
  return empty;
}

function createTtlCachedLoader(ttlMs, nowFn, loadFn) {
  let cache = { ts: 0, value: null, loaded: false };
  let inflight = null;
  let gen = 0;
  return {
    async get() {
      if (cache.loaded && nowFn() - cache.ts < ttlMs) return cache.value;
      if (inflight) return inflight;
      const myGen = gen;
      const task = (async () => {
        const v = await loadFn();
        if (myGen === gen) cache = { ts: nowFn(), value: v, loaded: true };
        return v;
      })();
      inflight = task;
      try { return await task; } finally { if (inflight === task) inflight = null; }
    },
    clear() { gen += 1; inflight = null; cache = { ts: 0, value: null, loaded: false }; },
  };
}

let globalProxyCacheEpoch = 0;
export function invalidateAllProxyFetchCaches() { globalProxyCacheEpoch += 1; }

export function createProxyFetch(options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const execFileFn = typeof options.execFileFn === 'function' ? options.execFileFn : null;
  const execFileAsyncFn = typeof options.execFileAsyncFn === 'function' ? options.execFileAsyncFn : null;
  const hasCustomDirectFetch = options.directFetchFn !== undefined;
  const directFetchFn = hasCustomDirectFetch ? options.directFetchFn : globalThis.fetch;
  const config = options.config || null;
  const getConfig = typeof options.getConfig === 'function' ? options.getConfig : null;
  const { proxyFile, thoughtFile } = resolveNetworkProxyPaths({
    proxyConfigFile: options.proxyConfigFile,
    thoughtConfigFile: options.thoughtConfigFile,
    configDir: options.configDir,
    legacyConfigDir: options.legacyConfigDir,
  });
  const readFileFn = typeof options.readFileFn === 'function' ? options.readFileFn : null;
  const nowFn = typeof options.nowFn === 'function' ? options.nowFn : Date.now;
  const cacheTtlMs = Math.max(0, Number(options.proxyCacheTtlMs ?? SYSTEM_PROXY_CACHE_TTL_MS));
  const osProxyLoader = createTtlCachedLoader(cacheTtlMs, nowFn, () =>
    detectOsSystemProxyAsync({
      platform,
      execFileFn,
      execFileAsyncFn,
      timeoutMs: options.osProxyTimeoutMs,
      allowRemoteOutbound: options.allowRemoteOutbound,
    }));
  const diskConfigLoader = createTtlCachedLoader(cacheTtlMs, nowFn, () =>
    readNetworkProxyForFetchAsync({
      proxyConfigFile: options.proxyConfigFile,
      thoughtConfigFile: options.thoughtConfigFile,
      resolvedProxyFile: proxyFile,
      resolvedThoughtFile: thoughtFile,
      readFileFn,
    }));
  let observedEpoch = globalProxyCacheEpoch;
  const syncEpoch = () => {
    if (observedEpoch !== globalProxyCacheEpoch) {
      observedEpoch = globalProxyCacheEpoch;
      osProxyLoader.clear();
      diskConfigLoader.clear();
    }
  };

  const resolveProxyForUrl = async (targetUrl, signal) => {
    if (isStrictLoopbackOnly(options)) return null;
    syncEpoch();
    let parsed;
    try { parsed = targetUrl instanceof URL ? targetUrl : new URL(String(targetUrl || '')); } catch { return null; }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (shouldBypassProxy(parsed, parseNoProxyList(env.NO_PROXY || env.no_proxy || ''))) return null;
    const callerCfg = getConfig ? getConfig() : config;
    const callerExtracted = extractConfiguredProxy(callerCfg);
    if (callerExtracted.disabled) return null;
    const diskExtracted = callerExtracted.proxy || (callerCfg && callerCfg.proxyMode !== undefined)
      ? null : extractConfiguredProxy(await diskConfigLoader.get());
    if (diskExtracted?.disabled) return null;
    const isHttps = parsed.protocol === 'https:';
    const envOrder = isHttps
      ? ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']
      : ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy'];
    for (const key of envOrder) {
      const candidate = env[key] && String(env[key]).trim() ? parseProxyUrl(env[key]) : null;
      if (candidate) return candidate;
    }
    if (callerExtracted.proxy) return callerExtracted.proxy;
    if (diskExtracted?.proxy) return diskExtracted.proxy;
    if (signal?.aborted) throw new Error('Request aborted');
    const osCfg = await osProxyLoader.get();
    if (!osCfg || !osCfg.enabled || (osCfg.bypass?.length > 0 && shouldBypassProxy(parsed, osCfg.bypass))) return null;
    return isHttps ? osCfg.https || osCfg.http || osCfg.socks || null : osCfg.http || osCfg.https || osCfg.socks || null;
  };

  const assertLoopbackUrl = (rawUrl, baseUrl) => {
    let parsed;
    try {
      parsed = rawUrl instanceof URL ? rawUrl : (baseUrl ? new URL(String(rawUrl || ''), baseUrl) : new URL(String(rawUrl || '')));
    } catch {
      throw new Error('offline_loopback_only');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('offline_loopback_only');
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (!isExplicitLoopbackHost(host)) throw new Error('offline_loopback_only');
    return parsed;
  };

  const dispatchStrictLoopbackHop = async (parsedTarget, hopInit) => {
    if (hasCustomDirectFetch) {
      if (typeof directFetchFn !== 'function') throw new Error('fetch_unavailable');
      return directFetchFn(parsedTarget.href, hopInit);
    }
    const addrs = await resolveVerifiedLoopbackAddresses(parsedTarget.hostname, { dnsLookup: options.dnsLookup });
    let lastErr = null;
    for (let i = 0; i < addrs.length; i += 1) {
      try {
        return await fetchPinnedDirect(parsedTarget.href, hopInit, addrs[i], options);
      } catch (err) {
        lastErr = err;
        if (i + 1 < addrs.length && (err?.code === 'ECONNREFUSED' || /ECONNREFUSED/.test(String(err?.message || '')))) {
          continue;
        }
        throw err;
      }
    }
    throw lastErr || new Error('offline_loopback_only');
  };

  const proxyFetch = async (urlStr, init = {}) => {
    const signal = init?.signal || null;
    if (signal?.aborted) throw new Error('Request aborted');
    const strictLoopback = isStrictLoopbackOnly(options);
    if (strictLoopback) {
      let currentParsed = assertLoopbackUrl(urlStr);
      const requestedRedirect = init?.redirect || 'follow';
      const maxRedirects = Number.isInteger(options.maxRedirects) && options.maxRedirects >= 0 ? options.maxRedirects : 5;
      let curInit = { ...init, redirect: 'manual' };
      for (let hops = 0; ; hops += 1) {
        if (signal?.aborted) throw new Error('Request aborted');
        const res = await dispatchStrictLoopbackHop(currentParsed, curInit);
        const status = Number(res?.status) || 0;
        if (status < 300 || status >= 400) return res;
        const loc = typeof res?.headers?.get === 'function' ? res.headers.get('location') : null;
        if (loc) {
          let nextUrl;
          try {
            nextUrl = assertLoopbackUrl(loc, currentParsed.href);
          } catch (err) {
            try { await res?.body?.cancel?.(); } catch {}
            throw err;
          }
          if (requestedRedirect === 'manual') return res;
          if (requestedRedirect === 'error') {
            try { await res?.body?.cancel?.(); } catch {}
            throw new Error(`Redirect blocked (HTTP ${status})`);
          }
          if (hops >= maxRedirects) {
            try { await res?.body?.cancel?.(); } catch {}
            throw new Error('Too many redirects');
          }
          try { await res?.body?.cancel?.(); } catch {}
          const crossOrigin = currentParsed.origin !== nextUrl.origin;
          const prevMethod = String(curInit.method || 'GET').toUpperCase();
          const downgradeToGet = status === 303 || ((status === 301 || status === 302) && prevMethod === 'POST');
          const stripNames = [];
          if (crossOrigin) stripNames.push(...CROSS_ORIGIN_STRIP_HEADERS);
          if (downgradeToGet) stripNames.push(...BODY_STRIP_HEADERS);
          if (downgradeToGet) {
            const { body: _dropBody, ...restInit } = curInit;
            curInit = { ...restInit, method: 'GET', redirect: 'manual' };
          } else {
            curInit = { ...curInit, redirect: 'manual' };
          }
          if (stripNames.length > 0 && curInit.headers) {
            curInit = { ...curInit, headers: stripHeadersForRedirect(curInit.headers, stripNames) };
          }
          currentParsed = nextUrl;
          continue;
        }
        if (requestedRedirect === 'error') {
          try { await res?.body?.cancel?.(); } catch {}
          throw new Error(`Redirect blocked (HTTP ${status})`);
        }
        return res;
      }
    }
    const proxyInfo = await resolveProxyForUrl(urlStr, signal);
    if (!proxyInfo) {
      if (typeof directFetchFn !== 'function') throw new Error('fetch_unavailable');
      return directFetchFn(urlStr, init);
    }
    return fetchViaProxy(urlStr, init, proxyInfo, options);
  };

  const resolveProxyMode = async () => {
    syncEpoch();
    const callerCfg = getConfig ? getConfig() : config;
    const callerExtracted = extractConfiguredProxy(callerCfg);
    if (callerExtracted.disabled) return 'direct';
    if (callerCfg && (callerCfg.proxyMode === 'auto' || callerCfg.proxyMode === 'custom' || callerCfg.proxyMode === 'direct')) {
      return callerCfg.proxyMode;
    }
    const diskCfg = await diskConfigLoader.get();
    const diskExtracted = extractConfiguredProxy(diskCfg);
    if (diskExtracted.disabled) return 'direct';
    if (diskCfg && (diskCfg.proxyMode === 'auto' || diskCfg.proxyMode === 'custom' || diskCfg.proxyMode === 'direct')) {
      return diskCfg.proxyMode;
    }
    return diskExtracted.proxy ? 'custom' : 'auto';
  };

  proxyFetch.resolveProxyForUrl = resolveProxyForUrl;
  proxyFetch.resolveProxyMode = resolveProxyMode;
  proxyFetch.clearCache = () => {
    observedEpoch = globalProxyCacheEpoch;
    osProxyLoader.clear();
    diskConfigLoader.clear();
  };
  return proxyFetch;
}
