// Unified pluggable DLC engine: isolated storage, 6-stage lifecycle, per-file SHA-256 verification & 5-step uninstall
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertNoSymlink } from '../security/net-guard.mjs';
import { isBlockedPrivatePathSync, isNonLocalOrUncPath } from '../security/path-guard.mjs';
import { humanError } from './dlc-errors.mjs';
import {
  DLC_PARADIGM_REGISTRY, LOCAL_BRIDGE_RECEIPT, OFFICIAL_PACK_KINDS,
  commitValidatedDlcEntries, installLocalEnginePackage, prepareDlcZipInstall,
} from './dlc-paradigm.mjs';
import {
  migrateLegacyDlcPacks, readMigrationTombstones, recordMigrationTombstone, clearMigrationTombstone,
  readMigrationState, manifestPathFor, ensureSignedLocalBridgeManifest,
  clearReadOnlyRecursive, isLegacyDeletePendingShell,
} from './dlc-migration.mjs';
import {
  DLC_PACK_ID_RE, SHA256_HEX_RE, isWithinDir, sha256Hex, validateDlcPackManifest, verifyInstalledPackDir,
} from './dlc-integrity.mjs';
import { readPackMetaLocal } from './dlc-state.mjs';
import {
  MAX_DLC_ZIP_BYTES, MAX_DLC_MANIFEST_BYTES,
  isTrustedDlcUrl, validateZipEntryPath, parseSafeZipBuffer,
} from './dlc-zip.mjs';

export {
  MAX_DLC_UNCOMPRESSED_BYTES, MAX_DLC_FILE_COUNT,
} from './dlc-paradigm.mjs';
export {
  MAX_REDIRECTS, BLOCKED_DLC_EXTENSIONS, ENGINE_DLC_ALLOWED_EXTENSIONS, TRUSTED_DLC_HOSTS,
} from './dlc-zip.mjs';
export {
  MAX_DLC_ZIP_BYTES, MAX_DLC_MANIFEST_BYTES, DLC_PACK_ID_RE, SHA256_HEX_RE,
  isTrustedDlcUrl, validateZipEntryPath, parseSafeZipBuffer, validateDlcPackManifest,
};

export { resolveVerifiedPeriodic3dDir } from '../channels/builders-studio.cjs';
export const DLC_MANIFEST_URL = '';
export const PERIODIC_CONSOLE_UPSTREAM = Object.freeze({ repo: 'RMvdesi/prism-periodic-console', license: 'GPL-3.0-only' });

export const CLASSIC_THEME_MANIFEST = Object.freeze({
  id: 'classic', kind: 'theme', name: 'Obsidian Classic', version: '1.0.0', minPrismVersion: '1.0.9', license: 'GPL-3.0-only', builtin: true,
  capabilities: Object.freeze({ palette: true, lightPreset: true, darkAura: true, accentTone: true, cornerStyle: true, logoInk: true }),
});
const LOCAL_BRIDGE_RECEIPT_SHA256 = crypto.createHash('sha256').update(LOCAL_BRIDGE_RECEIPT).digest('hex');
export const WALLPAPER_SCENE_ENGINE_PACK = Object.freeze({
  compat: Object.freeze({ platforms: Object.freeze(['win32']), arch: Object.freeze(['x64']) }),
  integrity: Object.freeze({ algorithm: 'sha256', files: Object.freeze({ 'local-bridge.txt': LOCAL_BRIDGE_RECEIPT_SHA256 }) }),
  id: 'wallpaper-scene-engine', kind: 'engine-dlc', name: 'Wallpaper 场景引擎', version: '1.1.0', minPrismVersion: '1.0.9',
  license: 'GPL-3.0-only', highResource: true, platform: 'win32', localBridgeSupported: true,
  description: '支持原版 Wallpaper Engine 场景属性定制与高清循环录播（高占用外挂引擎）。',
});
export const PERIODIC_KEYBOARD_3D_PACK = Object.freeze({
  id: 'periodic-keyboard-3d', kind: 'ui-addon', parentModule: 'periodicModelPicker',
  name: '3D Periodic Keyboard', version: '1.1.0', minPrismVersion: '1.0.9', license: 'GPL-3.0-only',
  highResource: true, estimatedBytes: 1510000, localZipSupported: true,
});
export const BUILTIN_DLC_CATALOG = Object.freeze([WALLPAPER_SCENE_ENGINE_PACK, PERIODIC_KEYBOARD_3D_PACK]);

const fail = (error, extra) => (extra ? { ok: false, error, ...extra } : { ok: false, error });
const strT = (v) => (typeof v === 'string' ? v.trim() : '');
const isObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const normCmp = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
const rmTree = (p) => { if (p) try { fs.rmSync(p, { recursive: true, force: true }); } catch {} };
const cloneClassic = () => ({ ...CLASSIC_THEME_MANIFEST, capabilities: { ...CLASSIC_THEME_MANIFEST.capabilities } });

const INTERNAL_PACK_OP = Symbol('internalPackOp');
const INSTALL_STATUS = new Map(), INFLIGHT_INSTALLS = new Map(), PACK_EPOCHS = new Map();
const PACK_OP_QUEUES = new Map(), PACK_ACTIVE_OPS = new Map();
const bumpEpoch = (k) => { const n = (PACK_EPOCHS.get(k) || 0) + 1; PACK_EPOCHS.set(k, n); return n; };
const abortInflight = (k) => { const inf = INFLIGHT_INSTALLS.get(k); if (inf) try { inf.ac.abort(); } catch {} return inf; };
const statusKey = (id, opts) => `${normCmp(getDlcRootDir(opts))}::${id}`;
function runSerializedPackOp(key, fn) {
  PACK_ACTIVE_OPS.set(key, (PACK_ACTIVE_OPS.get(key) || 0) + 1);
  const prev = PACK_OP_QUEUES.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  const tail = next.catch(() => {}).finally(() => {
    const left = (PACK_ACTIVE_OPS.get(key) || 1) - 1;
    if (left <= 0) PACK_ACTIVE_OPS.delete(key);
    else PACK_ACTIVE_OPS.set(key, left);
    if (PACK_OP_QUEUES.get(key) === tail) PACK_OP_QUEUES.delete(key);
  });
  PACK_OP_QUEUES.set(key, tail);
  return next;
}
const setInstallState = (key, id, phase, rec = 0, tot = 0, pct = 0, error = '', onProg = null) => {
  const r = { id, phase, receivedBytes: Math.max(0, Number(rec) || 0), totalBytes: Math.max(0, Number(tot) || 0), percent: Math.max(0, Math.min(100, Math.round(Number(pct) || 0))), error: String(error || '') };
  INSTALL_STATUS.set(key, r);
  if (typeof onProg === 'function') try { onProg({ ok: true, ...r }); } catch {}
  return r;
};

export function getDefaultDlcBaseDir(homeDir = os.homedir()) {
  return path.join(path.resolve(homeDir), '.gemini', 'antigravity', 'sidecar_data', 'obsidian-prism');
}

export function getDlcRootDir(opts = {}) {
  if (typeof opts.dlcDir === 'string' && opts.dlcDir.trim()) return path.resolve(opts.dlcDir.trim());
  const base = typeof opts.baseDir === 'string' && opts.baseDir.trim()
    ? path.resolve(opts.baseDir.trim()) : getDefaultDlcBaseDir(opts.homeDir || os.homedir());
  return path.join(base, 'dlc');
}

function resolveSafePackTarget(dlcDir, packId, { createDlcDir = false, allowNonDirTarget = false } = {}) {
  if (createDlcDir) fs.mkdirSync(dlcDir, { recursive: true, mode: 0o700 });
  assertNoSymlink(dlcDir, { expectDir: true });
  const realDlc = fs.realpathSync(dlcDir), targetDir = path.join(dlcDir, packId);
  if (!isWithinDir(targetDir, dlcDir, false)) throw new Error('path_traversal_detected');
  let exists = false, isFile = false;
  try {
    const st = fs.lstatSync(targetDir);
    if (st.isSymbolicLink()) throw new Error('refused_symlink_target');
    if (st.isDirectory()) {
      if (!isWithinDir(fs.realpathSync(targetDir), realDlc, false)) throw new Error('refused_symlink_target');
    } else if (allowNonDirTarget && st.isFile()) {
      if (normCmp(fs.realpathSync(path.dirname(targetDir))) !== normCmp(realDlc)
        || !isWithinDir(path.join(realDlc, packId), realDlc, false)) throw new Error('refused_symlink_target');
      isFile = true;
    } else throw new Error('refused_symlink_target');
    exists = true;
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
  return { realDlc, targetDir, exists, isFile };
}

function collectPackInstallDirs(packId, opts = {}, { ignoreTombstones = false, ignoreMigrationState = false, includeNonDirTargets = false } = {}) {
  const rootDir = getDlcRootDir(opts);
  const tombstones = ignoreTombstones ? null : readMigrationTombstones(rootDir);
  const migrated = ignoreMigrationState ? null : readMigrationState(rootDir);
  const candidates = [rootDir, opts.legacyDlcDir, opts.pluginDir ? path.join(opts.pluginDir, 'dlc') : null];
  const seen = new Set();
  const dirs = [];
  for (let i = 0; i < candidates.length; i += 1) {
    const dir = candidates[i];
    if (!dir || !fs.existsSync(dir)) continue;
    if (i > 0 && (tombstones?.has(packId) || migrated?.has(packId))) continue;
    try {
      const { targetDir, exists } = resolveSafePackTarget(path.resolve(dir), packId, { allowNonDirTarget: includeNonDirTargets });
      if (!exists) continue;
      const cmp = normCmp(targetDir);
      if (!seen.has(cmp)) {
        seen.add(cmp);
        dirs.push(targetDir);
      }
    } catch {}
  }
  return dirs;
}

function findPackInstallDir(packId, opts = {}) {
  return collectPackInstallDirs(packId, opts)[0] || null;
}

function calcDirSizeSafe(dirPath, rootDir) {
  try {
    const st = fs.lstatSync(dirPath);
    if (st.isSymbolicLink()) return 0;
    if (st.isFile()) return st.size;
  } catch { return 0; }
  let total = 0;
  const walk = (cur) => {
    let items;
    try { items = fs.readdirSync(cur, { withFileTypes: true }); } catch { return; }
    for (const ent of items) {
      if (ent.isSymbolicLink?.()) continue;
      const abs = path.join(cur, ent.name);
      if (!isWithinDir(abs, rootDir, false)) continue;
      try {
        const st = fs.lstatSync(abs);
        if (!st.isSymbolicLink()) st.isDirectory() ? walk(abs) : (st.isFile() && (total += st.size));
      } catch {}
    }
  };
  walk(dirPath);
  return total;
}

const atomicExtractZipEntries = (entries, manifest, dlcDir, meta = {}) => commitValidatedDlcEntries(entries, manifest, dlcDir, meta, {
  resolveSafePackTarget, isWithinDir, assertNoSymlink, clearMigrationTombstone,
});

export function verifyDlcPackage(packId, opts = {}) {
  if (opts.legacyDlcDir || opts.pluginDir) migrateLegacyDlcPacks(opts);
  const id = strT(packId);
  if (!DLC_PACK_ID_RE.test(id) || id === 'classic') return fail('invalid_pack_id');
  const targetDir = findPackInstallDir(id, opts);
  if (!targetDir) {
    return { ok: false, installed: false, corrupted: false, status: 'not_installed', code: 'dlc_not_installed', error: 'dlc_not_installed', humanError: humanError('dlc_not_installed', id, opts.locale) };
  }
  ensureSignedLocalBridgeManifest(targetDir, id);
  return verifyInstalledPackDir(id, targetDir, opts);
}

export function getThemeManifest(themeId = 'classic', opts = {}) {
  const id = strT(themeId);
  if (!id || id === 'classic' || !DLC_PACK_ID_RE.test(id)) return cloneClassic();
  try {
    if (opts.legacyDlcDir || opts.pluginDir) migrateLegacyDlcPacks(opts);
    const verified = verifyDlcPackage(id, opts);
    return verified.ok && verified.manifest.capabilities ? { ...verified.manifest, builtin: false } : cloneClassic();
  } catch {
    return cloneClassic();
  }
}

export function discoverDlcPacks(opts = {}) {
  if (opts.legacyDlcDir || opts.pluginDir) migrateLegacyDlcPacks(opts);
  const rootDir = getDlcRootDir(opts);
  const tombstones = readMigrationTombstones(rootDir);
  const migrated = readMigrationState(rootDir);
  const seen = new Map();
  const candidates = [rootDir, opts.legacyDlcDir, opts.pluginDir ? path.join(opts.pluginDir, 'dlc') : null];
  for (let i = 0; i < candidates.length; i += 1) {
    const dir = candidates[i];
    if (!dir || !fs.existsSync(dir)) continue;
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const ent of ents) {
      if (i > 0 && (tombstones.has(ent.name) || migrated.has(ent.name))) continue;
      if (ent.isDirectory() && !ent.isSymbolicLink() && DLC_PACK_ID_RE.test(ent.name) && !seen.has(ent.name)) seen.set(ent.name, true);
    }
  }
  const packs = [];
  for (const id of seen.keys()) {
    const res = verifyDlcPackage(id, opts);
    const meta = res.ok ? readPackMetaLocal(res.installDir) : null;
    const item = res.ok ? {
      ...res.manifest, installed: true, removable: true, verified: true, corrupted: false,
      source: strT(meta?.source) || 'local', ...(meta?.mode ? { mode: strT(meta.mode) } : {}),
      installDir: res.installDir, checkedFiles: res.checkedFiles, sizeBytes: calcDirSizeSafe(res.installDir, res.installDir),
    } : { id, installed: res.installed, removable: res.installed, verified: false, corrupted: res.corrupted, status: res.status, code: res.code };
    const plats = item.manifest?.compat?.platforms || item.compat?.platforms;
    packs.push({ ...item, compatible: res.ok && (!plats?.length || plats.includes(opts.platform ?? process.platform)) });
  }
  return { ok: true, dlcDir: getDlcRootDir(opts), packs, installed: packs };
}

export async function activateDlcPackage(packId, opts = {}) {
  const res = verifyDlcPackage(packId, opts);
  if (!res.ok) return res;
  await DLC_PARADIGM_REGISTRY[res.manifest.kind].activate({ id: res.id, manifest: res.manifest, installDir: res.installDir, opts });
  return { ...res, status: 'active', activated: true };
}

export async function deactivateDlcPackage(packId, opts = {}) {
  const res = verifyDlcPackage(packId, opts);
  if (!res.ok && res.status !== 'corrupted') return res;
  const paradigm = DLC_PARADIGM_REGISTRY[res.manifest?.kind || opts.kind];
  if (paradigm) await paradigm.deactivate({ id: strT(packId), manifest: res.manifest, installDir: res.installDir, opts });
  return { ...res, status: res.corrupted ? 'corrupted' : 'verified', deactivated: true };
}

export function installVerifiedZipBuffer(zipBuf, opts = {}) {
  const validated = prepareDlcZipInstall(zipBuf, {
    ...opts, sha256Verified: opts.sha256Verified === true, remoteCatalogVerified: opts.remoteCatalogVerified === true,
    allowOfficialBinaryOfflineImport: opts.allowOfficialBinaryOfflineImport === true,
  }, {
    parseSafeZipBuffer, validateZipEntryPath, validateDlcPackManifest, sha256Hex,
  });
  if (!validated.ok) return validated;

  const dlcDir = getDlcRootDir(opts);
  const k = `${normCmp(dlcDir)}::${validated.manifest.id}`;
  if (!opts[INTERNAL_PACK_OP] && PACK_ACTIVE_OPS.has(k)) {
    return { ok: false, id: validated.manifest.id, code: 'dlc_operation_in_progress', error: 'dlc_operation_in_progress' };
  }
  if (opts.source !== 'remote') {
    bumpEpoch(k);
    abortInflight(k);
  }
  return atomicExtractZipEntries(validated.parsed.entries, validated.manifest, dlcDir, {
    source: opts.source || 'offline', sha256: opts.sha256 || validated.actualSha, totalBytes: validated.parsed.totalBytes,
  });
}

export function installLocalEngineDlc(packId = WALLPAPER_SCENE_ENGINE_PACK.id, opts = {}) {
  const id = strT(packId) || WALLPAPER_SCENE_ENGINE_PACK.id;
  if (DLC_PACK_ID_RE.test(id) && !opts[INTERNAL_PACK_OP] && PACK_ACTIVE_OPS.has(statusKey(id, opts))) {
    return { ok: false, id, code: 'dlc_operation_in_progress', error: 'dlc_operation_in_progress' };
  }
  return installLocalEnginePackage(packId, opts, {
    defaultPack: WALLPAPER_SCENE_ENGINE_PACK, localBridgeReceipt: LOCAL_BRIDGE_RECEIPT, DLC_PACK_ID_RE,
    getDlcRootDir, statusKey, validateDlcPackManifest, sha256Hex, bumpEpoch, abortInflight,
    atomicExtractZipEntries, setInstallState,
  });
}

const buildBuiltinCatalogPack = (bp, loc) => ({ ...bp, version: loc?.version || bp.version, installed: Boolean(loc), installedVersion: loc?.version || null, removable: Boolean(loc), mode: loc?.mode || (loc ? 'installed' : null), sizeBytes: loc?.sizeBytes || 0, ...(loc ? { verified: loc.verified !== false, corrupted: Boolean(loc.corrupted) } : {}), ...(loc?.installDir ? { installDir: loc.installDir } : {}) });

async function fetchRemoteCatalog(_manifestUrl, _opts = {}) {
  throw new Error('remote_dlc_disabled_offline');
}

export async function getDlcState(opts = {}) {
  if (opts.legacyDlcDir || opts.pluginDir) migrateLegacyDlcPacks(opts);
  const dlcDir = getDlcRootDir(opts);
  const inst = discoverDlcPacks(opts).packs;
  const bMap = new Map(BUILTIN_DLC_CATALOG.map((p) => [p.id, p]));
  const off = [], seen = new Set();
  for (const loc of inst) { seen.add(loc.id); const bp = bMap.get(loc.id); off.push(bp ? buildBuiltinCatalogPack(bp, loc) : loc); }
  for (const bp of BUILTIN_DLC_CATALOG) if (!seen.has(bp.id)) { seen.add(bp.id); off.push(buildBuiltinCatalogPack(bp, null)); }
  return { ok: true, offline: true, showDownloadableContent: false, remoteFetched: false, dlcDir, packs: off, installed: inst };
}

export function getInstallStatus(packId = WALLPAPER_SCENE_ENGINE_PACK.id, opts = {}) {
  const id = strT(packId) || WALLPAPER_SCENE_ENGINE_PACK.id;
  if (!DLC_PACK_ID_RE.test(id)) return fail('invalid_pack_id');
  const st = INSTALL_STATUS.get(statusKey(id, opts));
  return st ? { ok: true, ...st } : { ok: true, id, phase: 'idle', receivedBytes: 0, totalBytes: 0, percent: 0, error: '' };
}

export function installRemotePack(packId, opts = {}) {
  return strT(packId) === PERIODIC_KEYBOARD_3D_PACK.id ? installPack(packId, opts) : installFromRemote(packId, opts);
}

async function installFromRemote(_packId, _opts = {}) {
  return fail('remote_dlc_disabled_offline');
}

export function importOfflineZip(zipPath, opts = {}) {
  if (typeof zipPath === 'string' && isNonLocalOrUncPath(zipPath)) return fail('blocked_sensitive_path');
  if (typeof zipPath !== 'string' || !zipPath.trim()) return fail('invalid_zip_path');
  const rawZipPath = zipPath.trim();
  const cfgPath = strT(opts.configPath || opts.configJsonPath);
  const pluginRoot = strT(opts.pluginDir);
  const guardOpts = cfgPath ? { configPath: cfgPath } : (pluginRoot ? { pluginRoot } : {});
  if (isBlockedPrivatePathSync(rawZipPath, guardOpts).blocked) return fail('blocked_sensitive_path');
  if (!path.isAbsolute(rawZipPath) && isBlockedPrivatePathSync(path.resolve(rawZipPath), guardOpts).blocked) {
    return fail('blocked_sensitive_path');
  }
  const expectedId = strT(opts.expectedPackId);
  if (expectedId && DLC_PACK_ID_RE.test(expectedId) && !opts[INTERNAL_PACK_OP] && PACK_ACTIVE_OPS.has(statusKey(expectedId, opts))) {
    return { ok: false, id: expectedId, code: 'dlc_operation_in_progress', error: 'dlc_operation_in_progress' };
  }
  let zipBuf;
  try {
    const resolved = assertNoSymlink(rawZipPath);
    if (isBlockedPrivatePathSync(resolved, guardOpts).blocked) return fail('blocked_sensitive_path');
    const st = fs.lstatSync(resolved);
    if (!st.isFile() || st.isSymbolicLink()) return fail('refused_symlink_zip');
    const realZipPath = fs.realpathSync(resolved);
    if (isBlockedPrivatePathSync(realZipPath, guardOpts).blocked) return fail('blocked_sensitive_path');
    if (st.size > MAX_DLC_ZIP_BYTES) return fail('zip_archive_too_large');
    zipBuf = fs.readFileSync(realZipPath);
  } catch (err) { return fail(String(err?.message || 'zip_read_failed')); }
  const actualSha = sha256Hex(zipBuf);
  let sha256Verified = false;
  if (opts.expectedSha256) {
    const exp = strT(opts.expectedSha256).toLowerCase();
    if (!SHA256_HEX_RE.test(exp) || actualSha !== exp) return fail('sha256_mismatch', { expected: exp, actual: actualSha });
    sha256Verified = true;
  }
  const allowBin = opts.allowEngineBinaries !== false && (opts.allowEngineBinaries ?? true);
  const allowOfficialBinaryOfflineImport = !opts.expectedSha256 && opts.allowOfficialBinaryOfflineImport !== false;
  const res = installVerifiedZipBuffer(zipBuf, {
    ...opts, remoteCatalogVerified: false, source: 'offline', sha256: actualSha, sha256Verified,
    allowOfficialBinaryOfflineImport, allowEngineBinaries: allowBin,
  });
  if (res.ok) setInstallState(statusKey(res.id, opts), res.id, 'done', zipBuf.byteLength, zipBuf.byteLength, 100);
  return res;
}

export async function installPack(packId, opts = {}) {
  const id = strT(packId);
  if (id !== PERIODIC_KEYBOARD_3D_PACK.id) return installFromRemote(id, opts);
  if (typeof opts.zipPath === 'string' && isNonLocalOrUncPath(opts.zipPath)) return fail('blocked_sensitive_path');
  const key = statusKey(id, opts), epoch = PACK_EPOCHS.get(key) || 0;
  const cancelled = () => opts.signal?.aborted || (PACK_EPOCHS.get(key) || 0) !== epoch;
  const installOpts = { ...opts, expectedPackId: id, expectedKind: PERIODIC_KEYBOARD_3D_PACK.kind };
  return runSerializedPackOp(key, async () => {
    if (cancelled()) return fail('install_cancelled');
    if (opts.zipPath !== undefined) return importOfflineZip(opts.zipPath, { ...installOpts, [INTERNAL_PACK_OP]: true });
    return fail('remote_dlc_disabled_offline');
  });
}

function tryRemovePackOnce(id, opts, key) {
  const canonicalCmp = normCmp(path.join(getDlcRootDir(opts), id));
  const targetDirs = collectPackInstallDirs(id, opts, { ignoreTombstones: true, ignoreMigrationState: true, includeNonDirTargets: true });
  const rmFn = opts.rmSyncImpl || fs.rmSync;
  const rmTarget = (p, isFile) => {
    if (isFile) { try { fs.chmodSync(p, 0o666); } catch {} fs.unlinkSync(p); }
    else { clearReadOnlyRecursive(p, p); fs.rmSync(p, { recursive: true, force: true }); }
  };
  if (!opts.rmSyncImpl) {
    const escapedId = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const trashNameRe = new RegExp(`^\\.trash-${escapedId}-\\d+-[0-9a-f]+$`, 'i');
    const parents = new Set([getDlcRootDir(opts), opts.legacyDlcDir, opts.pluginDir ? path.join(opts.pluginDir, 'dlc') : null].filter(Boolean));
    for (const parent of parents) {
      try {
        assertNoSymlink(parent, { expectDir: true });
        const realParent = fs.realpathSync(parent);
        for (const ent of fs.readdirSync(parent, { withFileTypes: true })) {
          if (ent.isSymbolicLink?.() || (!ent.isDirectory() && !ent.isFile()) || !trashNameRe.test(ent.name)) continue;
          try {
            const staleTrash = path.join(parent, ent.name);
            if (!isWithinDir(staleTrash, parent, false)) continue;
            assertNoSymlink(staleTrash, { expectDir: ent.isDirectory() });
            if (!isWithinDir(fs.realpathSync(staleTrash), realParent, false)) continue;
            try { rmTarget(staleTrash, ent.isFile()); } catch {}
          } catch {}
        }
      } catch {}
    }
  }
  if (targetDirs.length === 0) return { ok: true, id, removed: false, verifiedRemoved: true, freedBytes: 0, targetDir: null, remainingDirs: [], legacyPendingDirs: [] };
  let freedBytes = 0, lastError = null;
  const remainingDirs = [], legacyPendingDirs = [];
  for (const dir of targetDirs) {
    const before = calcDirSizeSafe(dir, dir);
    let isFile = false;
    try { const st = fs.lstatSync(dir); isFile = !st.isSymbolicLink() && st.isFile(); } catch {}
    try { rmFn(dir, { recursive: true, force: true }); } catch (err) { lastError = err; }
    if (fs.existsSync(dir) && !opts.rmSyncImpl) {
      try { rmTarget(dir, isFile); } catch (err) { lastError = err; }
    }
    if (fs.existsSync(dir) && !opts.rmSyncImpl) {
      const trashDir = path.join(path.dirname(dir), `.trash-${id}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
      try {
        fs.renameSync(dir, trashDir);
        try { rmTarget(trashDir, isFile); } catch (err) { lastError = err; }
        if (fs.existsSync(trashDir)) { try { fs.renameSync(trashDir, dir); } catch {} }
      } catch (err) { lastError = err; }
    }
    if (fs.existsSync(dir)) {
      if (normCmp(dir) !== canonicalCmp && !isFile && isLegacyDeletePendingShell(dir)) legacyPendingDirs.push(dir);
      else remainingDirs.push(dir);
    } else freedBytes += before;
  }
  INSTALL_STATUS.delete(key);
  const verifiedRemoved = remainingDirs.length === 0 && legacyPendingDirs.length === 0 && targetDirs.every((p) => !fs.existsSync(p));
  const removed = targetDirs.length > 0 && remainingDirs.length === 0;
  return { ok: verifiedRemoved, id, removed, verifiedRemoved, freedBytes, targetDir: remainingDirs[0] || legacyPendingDirs[0] || targetDirs[0], remainingDirs, legacyPendingDirs, lastError };
}

function resolveInstalledPackKind(id, opts) {
  const registeredKind = OFFICIAL_PACK_KINDS[id]?.kind;
  if (registeredKind) return registeredKind;
  const installDir = findPackInstallDir(id, opts);
  const file = installDir && manifestPathFor(installDir);
  if (!file) return null;
  try {
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return Object.hasOwn(DLC_PARADIGM_REGISTRY, manifest.kind) ? manifest.kind : null;
  } catch {
    return null;
  }
}

function finalizeUninstallSyncOrTail(id, opts, rmRes, runtimeStopped, windowsCleaned, packKind) {
  recordMigrationTombstone(id, opts);
  for (const dir of opts.cacheDirs || []) {
    try { assertNoSymlink(dir, { expectDir: true }); fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
  const verifiedRemoved = Boolean(rmRes.verifiedRemoved ?? (rmRes.remainingDirs?.length === 0 && rmRes.legacyPendingDirs?.length === 0));
  const fallbackOpts = id === PERIODIC_KEYBOARD_3D_PACK.id && opts.pluginDir && !opts.configJsonPath && !opts.configPath
    ? { ...opts, configJsonPath: path.join(opts.pluginDir, 'config.json') } : opts;
  const fallback = DLC_PARADIGM_REGISTRY[packKind]?.uninstallFallback({ id, opts: fallbackOpts }) || { reverted: [] };
  if (fallback.error) {
    return { ok: false, id, removed: true, verifiedRemoved, freedBytes: rmRes.freedBytes, code: 'dlc_config_fallback_failed', error: fallback.error, fallback, humanError: humanError('dlc_config_fallback_failed', id, opts.locale) };
  }
  const cfgDir = opts.geminiConfigDir || path.join(opts.homeDir || os.homedir(), '.gemini', 'config');
  const prefsPath = opts.wePropsConfigPath || path.join(cfgDir, 'obsidian-prism-we-props.json');
  let prefsPurged = false;
  if (opts.purgePrefs === true && fs.existsSync(prefsPath)) {
    try { assertNoSymlink(prefsPath); fs.unlinkSync(prefsPath); prefsPurged = true; } catch (err) {
      return { ok: false, id, removed: true, verifiedRemoved, freedBytes: rmRes.freedBytes, code: 'dlc_preferences_purge_failed', error: String(err?.message || err), humanError: humanError('dlc_preferences_purge_failed', id, opts.locale) };
    }
  }
  return { ok: true, id, removed: Boolean(rmRes.targetDir), verifiedRemoved, freedBytes: rmRes.freedBytes, purgePrefs: Boolean(opts.purgePrefs), prefsPurged, runtimeStopped, windowsCleaned, fallback };
}

async function finishUninstallAsync(id, opts, initialRm, runtimeStopped, windowsCleaned, packKind) {
  const key = statusKey(id, opts);
  const expectedEpoch = PACK_EPOCHS.get(key) || 0;
  let rmRes = initialRm;
  let totalFreedBytes = initialRm.freedBytes || 0;
  const delays = Array.isArray(opts.retryDelaysMs) ? opts.retryDelaysMs : [150, 300, 500, 700, 850];
  for (const ms of delays) {
    if (rmRes.ok) break;
    if ((PACK_EPOCHS.get(key) || 0) !== expectedEpoch) {
      return { ok: false, id, removed: false, verifiedRemoved: false, code: 'dlc_uninstall_superseded', error: 'dlc_uninstall_superseded' };
    }
    const waitMs = Math.max(0, Number(ms) || 0);
    if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
    if ((PACK_EPOCHS.get(key) || 0) !== expectedEpoch) {
      return { ok: false, id, removed: false, verifiedRemoved: false, code: 'dlc_uninstall_superseded', error: 'dlc_uninstall_superseded' };
    }
    rmRes = tryRemovePackOnce(id, opts, key);
    totalFreedBytes += rmRes.freedBytes || 0;
  }
  if (rmRes.remainingDirs?.length > 0) {
    const lockedPath = rmRes.remainingDirs[0] || rmRes.targetDir;
    return { ok: false, id, removed: false, verifiedRemoved: false, freedBytes: 0, code: 'dlc_files_locked', error: 'dlc_files_locked', lockedPath, humanError: humanError('dlc_files_locked', id, opts.locale) };
  }
  const legacyCleanupPending = Array.isArray(rmRes.legacyPendingDirs) && rmRes.legacyPendingDirs.length > 0;
  const mergedRm = { ...rmRes, freedBytes: totalFreedBytes };
  const res = finalizeUninstallSyncOrTail(id, opts, mergedRm, runtimeStopped, windowsCleaned, packKind);
  if (typeof opts.fallbackConfig === 'function') {
    try {
      const fbRes = await opts.fallbackConfig({ id, purgePrefs: Boolean(opts.purgePrefs), wallpaperConfigPath: res.fallback?.wallpaperConfigPath, reverted: res.fallback?.reverted || [] });
      if (fbRes && fbRes.ok === false && res.ok) {
        const code = fbRes.code || 'dlc_preferences_purge_failed';
        return { ok: false, id, removed: Boolean(mergedRm.targetDir), verifiedRemoved: res.verifiedRemoved, freedBytes: mergedRm.freedBytes, code, error: fbRes.error || code, ...(fbRes.lockedPath ? { lockedPath: fbRes.lockedPath } : {}), humanError: humanError(code, id, opts.locale) };
      }
    } catch (err) {
      if (res.ok) {
        const code = err?.code === 'dlc_preferences_purge_failed' || err?.code === 'dlc_config_fallback_failed' ? err.code : 'dlc_uninstall_failed';
        return { ok: false, id, removed: Boolean(mergedRm.targetDir), verifiedRemoved: res.verifiedRemoved, freedBytes: mergedRm.freedBytes, code, error: String(err?.message || code), ...(err?.lockedPath ? { lockedPath: err.lockedPath } : {}), humanError: humanError(code, id, opts.locale) };
      }
    }
  }
  return legacyCleanupPending ? { ...res, legacyCleanupPending: true } : res;
}

export async function uninstallDlcPackage(packId, opts = {}) {
  const id = strT(packId);
  if (!DLC_PACK_ID_RE.test(id)) return fail('invalid_pack_id', { freedBytes: 0 });
  if (id === 'classic') return fail('cannot_uninstall_builtin', { freedBytes: 0 });
  const key = statusKey(id, opts);
  bumpEpoch(key);
  const inf = abortInflight(key);
  return runSerializedPackOp(key, async () => {
    const packKind = resolveInstalledPackKind(id, opts);
    try {
      let runtimeStopped = false, windowsCleaned = false;
      const stopHook = opts.stopRuntime || opts.onBeforeUninstall;
      if (typeof stopHook === 'function') { await stopHook(id, findPackInstallDir(id, opts)); runtimeStopped = true; }
      if (inf) await inf.promise.catch(() => {});
      if (typeof opts.cleanupSceneWindows === 'function') {
        const cleanRes = await opts.cleanupSceneWindows(id);
        if (cleanRes && cleanRes.ok === false) {
          return { ok: false, id, removed: false, verifiedRemoved: false, freedBytes: 0, code: 'scene_windows_cleanup_failed', error: 'scene_windows_cleanup_failed', cleanup: cleanRes, humanError: humanError('scene_windows_cleanup_failed', id, opts.locale) };
        }
        windowsCleaned = true;
      }
      const deactivate = DLC_PARADIGM_REGISTRY[packKind]?.deactivate;
      if (deactivate) {
        const result = await deactivate({ id, installDir: findPackInstallDir(id, opts), opts });
        if (result?.ok === false) return { ok: false, id, removed: false, verifiedRemoved: false, freedBytes: 0, code: 'dlc_deactivate_failed', error: 'dlc_deactivate_failed', humanError: humanError('dlc_deactivate_failed', id, opts.locale) };
      }
      const rmRes = tryRemovePackOnce(id, opts, key);
      return await finishUninstallAsync(id, opts, rmRes, runtimeStopped, windowsCleaned, packKind);
    } catch (err) {
      const code = typeof err?.code === 'string' && (err.code.startsWith('dlc_') || err.code === 'scene_windows_cleanup_failed') ? err.code : 'dlc_uninstall_failed';
      return { ok: false, id, removed: false, verifiedRemoved: false, freedBytes: 0, code, error: String(err?.message || code), ...(err?.cleanup ? { cleanup: err.cleanup } : {}), humanError: humanError(code, id, opts.locale) };
    }
  });
}

export function uninstallPack(packId, opts = {}) {
  const id = strT(packId);
  if (!DLC_PACK_ID_RE.test(id)) return fail('invalid_pack_id', { freedBytes: 0 });
  if (id === 'classic') return fail('cannot_uninstall_builtin', { freedBytes: 0 });
  const key = statusKey(id, opts);
  if (INFLIGHT_INSTALLS.has(key)) return uninstallDlcPackage(id, opts);
  if (!opts[INTERNAL_PACK_OP] && PACK_ACTIVE_OPS.has(key)) {
    return { ok: false, id, code: 'dlc_operation_in_progress', error: 'dlc_operation_in_progress' };
  }
  const packKind = resolveInstalledPackKind(id, opts);
  if (opts.stopRuntime || opts.onBeforeUninstall || opts.cleanupSceneWindows || opts.fallbackConfig) {
    return uninstallDlcPackage(id, opts);
  }
  bumpEpoch(key);
  const rmRes = tryRemovePackOnce(id, opts, key);
  if (!rmRes.ok) return runSerializedPackOp(key, () => finishUninstallAsync(id, opts, rmRes, false, false, packKind));
  return finalizeUninstallSyncOrTail(id, opts, rmRes, false, false, packKind);
}

const cSvc = (fn, d) => (arg, o = {}) => fn(arg, { ...d, ...o });
export function createDlcManagerService(d = {}) {
  return {
    manifestUrl: d.manifestUrl || DLC_MANIFEST_URL,
    getThemeManifest: cSvc(getThemeManifest, d), getDlcState: (o = {}) => getDlcState({ ...d, ...o }),
    getInstallStatus: cSvc(getInstallStatus, d), installRemotePack: cSvc(installRemotePack, d), installPack: cSvc(installPack, d),
    installLocalEngineDlc: cSvc(installLocalEngineDlc, d), importOfflineZip: cSvc(importOfflineZip, d),
    verifyDlcPackage: cSvc(verifyDlcPackage, d), discoverDlcPacks: (o = {}) => discoverDlcPacks({ ...d, ...o }),
    activateDlcPackage: cSvc(activateDlcPackage, d), deactivateDlcPackage: cSvc(deactivateDlcPackage, d),
    uninstallDlcPackage: cSvc(uninstallDlcPackage, d), uninstallPack: cSvc(uninstallPack, d),
  };
}
