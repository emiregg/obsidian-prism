// Obsidian Prism Layer-1 Unified Path, Obsidian Vault & User-Blocked Path Guard (ESM, zero deps)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RULES = JSON.parse(
  fs.readFileSync(new URL('../../sidecars/daemon/sensitive-path-rules.json', import.meta.url), 'utf8')
);
const SENSITIVE_BASENAMES = new Set(RULES.basenames || []);
const SENSITIVE_EXTS = new Set(RULES.extensions || []);
const SENSITIVE_DIRS = new Set(RULES.directories || []);
const SENSITIVE_SSH_KEYS = new Set(RULES.sshKeyNames || []);
const SENSITIVE_SYS_PREFIX_RE = new RegExp(RULES.sysPrefixPattern);
const SENSITIVE_SUBPATH_RE = new RegExp(RULES.subpathPattern);
const SENSITIVE_SYS_SUFFIXES = Array.isArray(RULES.sysSuffixes) ? RULES.sysSuffixes : [];

const ARCHIVE_TOPLEVEL_SCRIPT_EXTS = new Set(['.mjs', '.js', '.cmd', '.sh', '.md']);
const BLOCKED_GEMINI_PLUGIN_SEGMENTS = new Set([
  'dlc', 'wallpapers', 'module-memory.json', 'module-memory.json.tmp',
  'project-partitions.json', 'project-partitions.json.tmp',
]);

const ABSENT_VAULT_STAT_CODES = new Set(['ENOENT', 'ENOTDIR']);
const MAX_ANCESTOR_DEPTH = 64;
const MAX_BLOCKED_PATHS = 64;
const MAX_BLOCKED_PATH_LEN = 1024;
const ENV_SPLIT_RE = path.delimiter === ';' ? /[;,]/ : /[:,]/;
const CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin';
const MODULE_ROOT_CONFIG_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../config.json');
const _configBlockedCache = new Map();
let _activePolicyConfigPath = '';

export function setActivePolicyConfigPath(configPath) {
  if (typeof configPath === 'string' && configPath.trim()) {
    _activePolicyConfigPath = path.resolve(expandTilde(configPath.trim()));
  } else {
    _activePolicyConfigPath = '';
  }
  return _activePolicyConfigPath;
}

export function getActivePolicyConfigPath() {
  return _activePolicyConfigPath;
}

function expandTilde(rawPath) {
  if (rawPath === '~') return os.homedir();
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) return path.join(os.homedir(), rawPath.slice(2));
  return rawPath;
}

function stripTrailingSep(p) {
  if (!p) return '';
  const root = path.parse(p).root;
  let out = p;
  while (out.length > root.length && (out.endsWith('/') || out.endsWith('\\'))) out = out.slice(0, -1);
  return out;
}

function normalizeCmpKey(p) {
  const clean = stripTrailingSep(path.resolve(p));
  return CASE_INSENSITIVE_FS ? clean.toLowerCase() : clean;
}

function isSameOrInsideRoot(candPath, rootPath) {
  const c = normalizeCmpKey(candPath);
  const r = normalizeCmpKey(rootPath);
  if (!c || !r) return false;
  if (c === r) return true;
  return c.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
}

function hasObsidianSegment(p) {
  const parts = String(p || '').split(/[\\/]+/);
  for (let i = 0; i < parts.length; i += 1) {
    if (parts[i].replace(/[. ]+$/, '').toLowerCase() === '.obsidian') return true;
  }
  return false;
}

function walkAncestorsForVault(startPath) {
  let cur = stripTrailingSep(startPath);
  if (!cur) return true;
  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH && cur; depth += 1) {
    try {
      fs.lstatSync(path.join(cur, '.obsidian'));
      return true;
    } catch (err) {
      if (!ABSENT_VAULT_STAT_CODES.has(err?.code)) return true;
    }
    const parent = path.dirname(cur);
    if (!parent || parent === cur) return false;
    cur = parent;
  }
  return true;
}

export function isNonLocalOrUncPath(raw) {
  if (typeof raw !== 'string') return false;
  if (raw.includes('\0')) return true;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (/^[\\/]{2}/.test(trimmed)) return true;
  if (/^file:/i.test(trimmed)) {
    const rest = trimmed.slice(5);
    if (/^[\\/]{2}/.test(rest)) {
      const afterSlashes = rest.slice(2);
      const slashIdx = afterSlashes.search(/[\\/]/);
      const authority = slashIdx === -1 ? afterSlashes : afterSlashes.slice(0, slashIdx);
      const authLower = authority.toLowerCase();
      if (authLower !== '' && authLower !== 'localhost') return true;
      const pathPart = slashIdx === -1 ? '' : afterSlashes.slice(slashIdx);
      if (/^[\\/]{2}/.test(pathPart)) return true;
    }
    try {
      const u = new URL(trimmed);
      const host = String(u.hostname || '').toLowerCase();
      if ((host && host !== 'localhost') || u.username || u.password || u.port) return true;
      let decodedPath = u.pathname || '';
      try { decodedPath = decodeURIComponent(decodedPath); } catch { return true; }
      if (/^[\\/]{2}/.test(decodedPath) || /^\/[\\/]/.test(decodedPath)) return true;
    } catch {
      return true;
    }
  }
  return false;
}

function resolveRealOrNearestAncestorSync(absPath) {
  if (isNonLocalOrUncPath(absPath)) return { ok: false, real: '' };
  let cur = stripTrailingSep(absPath);
  if (!cur) return { ok: false, real: '' };
  const tail = [];
  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH && cur; depth += 1) {
    try {
      const real = stripTrailingSep(fs.realpathSync(cur));
      return { ok: true, real: tail.length > 0 ? path.join(real, ...tail.reverse()) : real };
    } catch (err) {
      if (!ABSENT_VAULT_STAT_CODES.has(err?.code)) return { ok: false, real: '' };
    }
    const parent = path.dirname(cur);
    if (!parent || parent === cur) return { ok: true, real: '' };
    tail.push(path.basename(cur));
    cur = parent;
  }
  return { ok: false, real: '' };
}

export function isInsideObsidianVaultSync(candidatePath) {
  if (typeof candidatePath !== 'string') return false;
  if (isNonLocalOrUncPath(candidatePath)) return true;
  const trimmed = candidatePath.trim();
  if (!trimmed) return false;
  const expanded = expandTilde(trimmed);
  if (hasObsidianSegment(expanded)) return true;
  if (!path.isAbsolute(expanded)) return false;

  const rawAbs = stripTrailingSep(path.resolve(expanded));
  if (hasObsidianSegment(rawAbs) || walkAncestorsForVault(rawAbs)) return true;

  const resolved = resolveRealOrNearestAncestorSync(rawAbs);
  if (!resolved.ok) return true;
  if (resolved.real && resolved.real !== rawAbs) {
    if (hasObsidianSegment(resolved.real) || walkAncestorsForVault(resolved.real)) return true;
  }
  return false;
}

function resolveExplicitPolicyConfigPath(opts = {}) {
  if (typeof opts?.configPath === 'string' && opts.configPath.trim()) {
    return path.resolve(expandTilde(opts.configPath.trim()));
  }
  if (typeof opts?.pluginRoot === 'string' && opts.pluginRoot.trim()) {
    return path.join(path.resolve(expandTilde(opts.pluginRoot.trim())), 'config.json');
  }
  if (_activePolicyConfigPath) return _activePolicyConfigPath;
  const envCfg = typeof process.env.AG_PRISM_CONFIG_PATH === 'string' ? process.env.AG_PRISM_CONFIG_PATH.trim() : '';
  if (envCfg) return path.resolve(expandTilde(envCfg));
  const envDir = typeof process.env.AG_PRISM_PLUGIN_DIR === 'string' ? process.env.AG_PRISM_PLUGIN_DIR.trim() : '';
  if (envDir) return path.join(path.resolve(expandTilde(envDir)), 'config.json');
  return '';
}

function readConfigBlockedPathsFromFile(target) {
  let parentSt;
  try {
    parentSt = fs.lstatSync(path.dirname(target));
  } catch (err) {
    _configBlockedCache.delete(target);
    if (err?.code === 'ENOENT') return { ok: true, missing: true, paths: [], error: '' };
    return { ok: false, missing: false, paths: [], error: 'policy_error' };
  }
  if (parentSt.isSymbolicLink() || !parentSt.isDirectory()) {
    _configBlockedCache.delete(target);
    return { ok: false, missing: false, paths: [], error: 'policy_error' };
  }
  let st;
  try {
    st = fs.lstatSync(target);
  } catch (err) {
    _configBlockedCache.delete(target);
    if (err?.code === 'ENOENT') return { ok: true, missing: true, paths: [], error: '' };
    return { ok: false, missing: false, paths: [], error: 'policy_error' };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    _configBlockedCache.delete(target);
    return { ok: false, missing: false, paths: [], error: 'policy_error' };
  }
  const sig = `${st.mtimeMs}:${st.ctimeMs}:${st.size}:${st.mode}:${st.ino || 0}`;
  const cached = _configBlockedCache.get(target);
  if (cached && cached.sig === sig) return cached.result;

  let result;
  try {
    const parsed = JSON.parse(fs.readFileSync(target, 'utf8').replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      result = { ok: false, missing: false, paths: [], error: 'policy_error' };
    } else if (!Object.prototype.hasOwnProperty.call(parsed, 'blockedPaths') || parsed.blockedPaths === undefined) {
      result = { ok: true, missing: false, paths: [], error: '' };
    } else if (!Array.isArray(parsed.blockedPaths) || parsed.blockedPaths.length > MAX_BLOCKED_PATHS) {
      result = { ok: false, missing: false, paths: [], error: 'policy_error' };
    } else {
      const paths = [];
      let valid = true;
      for (const v of parsed.blockedPaths) {
        if (typeof v !== 'string' || !v.trim() || v.length > MAX_BLOCKED_PATH_LEN || /[\0\r\n]/.test(v)) {
          valid = false;
          break;
        }
        paths.push(v.trim());
      }
      result = valid
        ? { ok: true, missing: false, paths, error: '' }
        : { ok: false, missing: false, paths: [], error: 'policy_error' };
    }
  } catch {
    result = { ok: false, missing: false, paths: [], error: 'policy_error' };
  }
  if (result.ok) {
    if (_configBlockedCache.size >= 16) _configBlockedCache.clear();
    _configBlockedCache.set(target, { sig, result });
  } else {
    _configBlockedCache.delete(target);
  }
  return result;
}

function readConfigBlockedPaths(opts = {}) {
  const explicitTarget = resolveExplicitPolicyConfigPath(typeof opts === 'string' ? { configPath: opts } : opts);
  if (explicitTarget) return readConfigBlockedPathsFromFile(explicitTarget);
  const modRes = readConfigBlockedPathsFromFile(MODULE_ROOT_CONFIG_PATH);
  if (!modRes.ok || !modRes.missing) return modRes;
  const fallbackTarget = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'obsidian-prism', 'config.json');
  if (normalizeCmpKey(fallbackTarget) === normalizeCmpKey(MODULE_ROOT_CONFIG_PATH)) return modRes;
  return readConfigBlockedPathsFromFile(fallbackTarget);
}

export function resolveUserBlockedPathsState(opts = {}) {
  const cfgRes = readConfigBlockedPaths(opts);
  if (!cfgRes.ok) return { ok: false, roots: [], error: cfgRes.error || 'policy_error' };
  const rawList = [];
  const envVal = typeof process.env.AG_PRISM_BLOCKED_PATHS === 'string' ? process.env.AG_PRISM_BLOCKED_PATHS : '';
  if (envVal.trim()) {
    for (const part of envVal.split(ENV_SPLIT_RE)) {
      const s = part.trim();
      if (s && s.length <= MAX_BLOCKED_PATH_LEN && !/[\0\r\n]/.test(s)) rawList.push(s);
    }
  }
  for (const cfgItem of cfgRes.paths) rawList.push(cfgItem);
  if (opts?.blockedPaths !== undefined) {
    if (!Array.isArray(opts.blockedPaths) || opts.blockedPaths.length > MAX_BLOCKED_PATHS) {
      return { ok: false, roots: [], error: 'policy_error' };
    }
    for (const item of opts.blockedPaths) {
      if (typeof item !== 'string' || !item.trim() || item.length > MAX_BLOCKED_PATH_LEN || /[\0\r\n]/.test(item)) {
        return { ok: false, roots: [], error: 'policy_error' };
      }
      rawList.push(item.trim());
    }
  }
  const out = [];
  const seen = new Set();
  const pushRoot = (p) => {
    const clean = stripTrailingSep(p);
    if (!clean) return;
    const key = CASE_INSENSITIVE_FS ? clean.toLowerCase() : clean;
    if (!seen.has(key)) { seen.add(key); out.push(clean); }
  };
  for (const raw of rawList) {
    const resolved = path.resolve(expandTilde(raw));
    pushRoot(resolved);
    try { pushRoot(fs.realpathSync(resolved)); } catch {}
  }
  return { ok: true, roots: out, error: '' };
}

export function resolveUserBlockedPaths(opts = {}) {
  const state = resolveUserBlockedPathsState(opts);
  return state.ok ? state.roots : null;
}

function matchesUserBlockedRootsSync(candidatePath, roots) {
  if (!Array.isArray(roots) || roots.length === 0) return false;
  const rawAbs = path.resolve(expandTilde(candidatePath.trim()));
  const resolved = resolveRealOrNearestAncestorSync(rawAbs);
  if (!resolved.ok) return true;
  const realAbs = resolved.real;
  for (let i = 0; i < roots.length; i += 1) {
    if (isSameOrInsideRoot(rawAbs, roots[i]) || (realAbs && isSameOrInsideRoot(realAbs, roots[i]))) return true;
  }
  return false;
}

export function isUserBlockedPathSync(candidatePath, opts = {}) {
  if (isNonLocalOrUncPath(candidatePath)) return true;
  const state = resolveUserBlockedPathsState(opts);
  if (!state.ok) return true;
  if (typeof candidatePath !== 'string' || !candidatePath.trim()) return false;
  return matchesUserBlockedRootsSync(candidatePath, state.roots);
}

function isBlockedGeminiPluginSubpath(segs, geminiIdx) {
  const relSegs = segs.slice(geminiIdx + 3).map((seg) => String(seg || '').replace(/[. ]+$/, ''));
  for (let i = 0; i < relSegs.length; i += 1) {
    if (BLOCKED_GEMINI_PLUGIN_SEGMENTS.has(relSegs[i])) return true;
    if (relSegs[i] === 'backups' && relSegs[i + 1] === 'snapshots') return true;
  }
  return false;
}

function isAllowedGeminiSubpath(segs, geminiIdx) {
  if (geminiIdx + 3 >= segs.length) return false;
  const s1 = segs[geminiIdx + 1], s2 = segs[geminiIdx + 2];
  if (s1 === 'config' && s2 === 'plugins') return !isBlockedGeminiPluginSubpath(segs, geminiIdx);
  if (s1 === 'config' && (s2 === 'skills' || s2 === 'rules')) return true;
  if (s1 === 'antigravity' && (s2 === 'worktrees' || s2 === 'brain')) return true;
  if (s1 === 'antigravity' && s2 === 'conversations_archive' && segs.length === geminiIdx + 4) {
    const ext = path.posix.extname(String(segs[geminiIdx + 3] || '').replace(/[. ]+$/, ''));
    if (ext && ARCHIVE_TOPLEVEL_SCRIPT_EXTS.has(ext)) return true;
  }
  return false;
}

const MANAGED_SIDECAR_SEGS = Object.freeze(['.gemini', 'antigravity', 'sidecar_data', 'obsidian-prism']);

function hasTraversalSegment(rawPath) {
  return String(rawPath || '').split(/[\\/]+/).some((seg) => seg === '..' || seg === '.');
}

function findManagedSidecarAnchorIndex(segPairs) {
  for (let i = 0; i <= segPairs.length - MANAGED_SIDECAR_SEGS.length; i += 1) {
    let ok = true;
    for (let j = 0; j < MANAGED_SIDECAR_SEGS.length; j += 1) {
      if (segPairs[i + j].raw !== MANAGED_SIDECAR_SEGS[j] || segPairs[i + j].clean !== MANAGED_SIDECAR_SEGS[j]) {
        ok = false;
        break;
      }
    }
    if (ok) return i;
  }
  return -1;
}

function isStrictlyInsideRoot(candPath, rootPath) {
  const c = normalizeCmpKey(candPath);
  const r = normalizeCmpKey(rootPath);
  return Boolean(c && r && c !== r && c.startsWith(r.endsWith(path.sep) ? r : r + path.sep));
}

function verifyManagedSidecarRoot(rawRoot) {
  if (typeof rawRoot !== 'string' || !rawRoot.trim() || isNonLocalOrUncPath(rawRoot) || hasTraversalSegment(rawRoot)) return null;
  const expanded = expandTilde(rawRoot.trim());
  if (!path.isAbsolute(expanded)) return null;
  const norm = expanded.replace(/\\/g, '/').toLowerCase();
  const pairs = norm.split('/').filter(Boolean).map((raw) => ({ raw, clean: raw.replace(/[. ]+$/, '') })).filter((p) => p.clean);
  const idx = findManagedSidecarAnchorIndex(pairs);
  if (idx < 0) return null;
  if (pairs.slice(idx + 1).some((p) => p.clean === '.gemini')) return null;
  const resolvedRoot = stripTrailingSep(path.resolve(expanded));
  const rawParts = resolvedRoot.split(/[\\/]+/);
  let anchorPartsEnd = -1;
  for (let i = 0; i <= rawParts.length - MANAGED_SIDECAR_SEGS.length; i += 1) {
    if (MANAGED_SIDECAR_SEGS.every((s, j) => String(rawParts[i + j] || '').toLowerCase() === s)) {
      anchorPartsEnd = i + MANAGED_SIDECAR_SEGS.length;
      break;
    }
  }
  if (anchorPartsEnd < 0) return null;
  const rootPrefix = path.parse(resolvedRoot).root;
  const relAnchor = rawParts.slice(rootPrefix && rawParts[0] === '' ? 1 : (rootPrefix && /^[a-z]:$/i.test(rawParts[0]) ? 1 : 0), anchorPartsEnd);
  const anchorRoot = stripTrailingSep(path.join(rootPrefix, ...relAnchor));
  return { customRoot: resolvedRoot, anchorRoot };
}

function isManagedSidecarDataPath(filePath, opts = {}) {
  if (opts?.allowManagedSidecarData !== true) return false;
  if (typeof filePath !== 'string' || !filePath.trim() || isNonLocalOrUncPath(filePath) || hasTraversalSegment(filePath)) return false;
  const expanded = expandTilde(filePath.trim());
  if (!path.isAbsolute(expanded)) return false;
  const candAbs = stripTrailingSep(path.resolve(expanded));
  if (opts.managedSidecarRoot !== undefined) {
    const verified = verifyManagedSidecarRoot(opts.managedSidecarRoot);
    if (!verified) return false;
    if (!isStrictlyInsideRoot(candAbs, verified.anchorRoot)) return false;
    return normalizeCmpKey(verified.customRoot) === normalizeCmpKey(verified.anchorRoot)
      ? isStrictlyInsideRoot(candAbs, verified.customRoot)
      : isSameOrInsideRoot(candAbs, verified.customRoot);
  }
  const defaultRoot = stripTrailingSep(path.resolve(path.join(os.homedir(), ...MANAGED_SIDECAR_SEGS)));
  return isStrictlyInsideRoot(candAbs, defaultRoot);
}

export function isSensitivePathRuleMatch(filePath, opts = {}) {
  if (isNonLocalOrUncPath(filePath)) return true;
  if (typeof filePath !== 'string' || !filePath) return true;
  let normalized = filePath.replace(/\\/g, '/');
  while (normalized.endsWith('/')) normalized = normalized.slice(0, -1);
  if (!normalized) return true;
  const lower = normalized.toLowerCase();
  const base = path.posix.basename(lower);
  if (!base) return true;
  const cleanBase = base.replace(/[. ]+$/, '');
  const basesToCheck = cleanBase && cleanBase !== base ? [base, cleanBase] : [base];
  for (const b of basesToCheck) {
    if (b.startsWith('.env') || b.endsWith('_history') || /^config\.backup(?:\.|$)/.test(b)) return true;
    if (/^obsidian-prism-.*\.json(?:\.tmp)?$/.test(b)) return true;
    if (SENSITIVE_BASENAMES.has(b) || SENSITIVE_SSH_KEYS.has(b)) return true;
    const ext = path.posix.extname(b);
    if (ext && SENSITIVE_EXTS.has(ext)) return true;
  }
  const cleanLower = lower.replace(/[. ]+$/, '');
  if (
    SENSITIVE_SYS_PREFIX_RE.test(lower) || SENSITIVE_SYS_PREFIX_RE.test(cleanLower) ||
    SENSITIVE_SUBPATH_RE.test(lower) || SENSITIVE_SUBPATH_RE.test(cleanLower)
  ) return true;
  const segPairs = lower.split('/').filter(Boolean).map((raw) => ({ raw, clean: raw.replace(/[. ]+$/, '') })).filter((p) => p.clean);
  const segs = segPairs.map((p) => p.clean);
  const cleanRelPath = (lower.startsWith('/') ? '/' : '') + segs.join('/');
  if (cleanRelPath !== lower && (SENSITIVE_SYS_PREFIX_RE.test(cleanRelPath) || SENSITIVE_SUBPATH_RE.test(cleanRelPath))) return true;
  const allowGemini = opts?.allowGeminiSubpaths === true;
  const allowManaged = isManagedSidecarDataPath(filePath, opts);
  const managedIdx = allowManaged ? findManagedSidecarAnchorIndex(segPairs) : -1;
  for (let i = 0; i < segs.length; i += 1) {
    const seg = segs[i];
    if (seg === '.gemini') {
      if (allowManaged && i === managedIdx && i + MANAGED_SIDECAR_SEGS.length < segs.length && segs.indexOf('.gemini', i + 1) === -1) {
        continue;
      }
      if (
        !allowGemini || segPairs[i].raw !== '.gemini' ||
        (segPairs[i + 1] && segPairs[i + 1].raw !== segPairs[i + 1].clean) ||
        (segPairs[i + 2] && segPairs[i + 2].raw !== segPairs[i + 2].clean) ||
        !isAllowedGeminiSubpath(segs, i)
      ) return true;
      continue;
    }
    if (SENSITIVE_DIRS.has(seg) || seg === '.git') return true;
    if (seg === 'thought-translator' && basesToCheck.some((b) => b.endsWith('.json'))) return true;
  }
  for (const sfx of SENSITIVE_SYS_SUFFIXES) {
    if (lower === sfx || lower.endsWith(sfx) || cleanLower === sfx || cleanLower.endsWith(sfx) || cleanRelPath === sfx || cleanRelPath.endsWith(sfx)) {
      return true;
    }
  }
  return false;
}

export function isBlockedPrivatePathSync(filePath, opts = {}) {
  if (isNonLocalOrUncPath(filePath)) return { blocked: true, reason: 'nonlocal_path' };
  if (typeof filePath !== 'string' || !filePath.trim()) return { blocked: true, reason: 'sensitive' };
  if (isInsideObsidianVaultSync(filePath)) return { blocked: true, reason: 'obsidian_vault' };
  const userState = resolveUserBlockedPathsState(opts);
  if (!userState.ok) return { blocked: true, reason: 'policy_error' };
  if (matchesUserBlockedRootsSync(filePath, userState.roots)) return { blocked: true, reason: 'user_blocked' };
  if (isSensitivePathRuleMatch(filePath, opts)) return { blocked: true, reason: 'sensitive' };
  return { blocked: false, reason: '' };
}
