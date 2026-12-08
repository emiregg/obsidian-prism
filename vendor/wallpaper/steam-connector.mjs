// Obsidian Prism — Channel 7 Steam 431960 显式授权只读连接器与 VDF 解析
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseSteamLibraryFoldersForApp } from '../../src/daemon/wallpaper-we-vdf.mjs';
import { isBlockedPrivatePathSync } from '../../src/security/path-guard.mjs';
import {
  ALLOWED_IMAGE_EXTENSIONS,
  ALLOWED_VIDEO_EXTENSIONS,
  CONTROL_CHAR_RE,
  FORBIDDEN_OBJECT_KEYS,
  URL_SCHEME_RE,
  WORKSHOP_ID_RE,
  execFilePromise,
  expandLeadingTilde,
  hasOwn,
  hasRedlineSegment,
  hasSymlinkInChain,
  hasWindowsShortNameSegment,
  isPlainObject,
  isSensitiveDirectoryPath,
  isStrictlyWithinDir,
  isUncOrDevicePath,
  normalizeCmpPath,
  normalizePosixLower,
  readSmallTextFileSingleFdSync,
  realpathNativeCleanSync,
  validateWallpaperMediaPath,
} from './media-security.mjs';

const MAX_VDF_FILE_BYTES = 1024 * 1024; // 1 MiB
const MAX_PROJECT_JSON_BYTES = 256 * 1024; // 256 KiB
const MAX_STEAM_SCAN_DIRS = 5000;

export function createEmptySteamCache() {
  return {
    root: '',
    items: [],
    internalMap: new Map(),
    stats: { total: 0, video: 0, scene: 0, web: 0, filtered: 0 },
    scannedAt: 0,
  };
}

export function validateSteamRootPath(rawPath, opts = {}) {
  if (typeof rawPath !== 'string') {
    return { ok: false, code: 'invalid-path', error: 'Steam workshop path must be a string' };
  }
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.length > 4096) {
    return { ok: false, code: 'invalid-path', error: 'Steam workshop path is empty or too long' };
  }
  if (CONTROL_CHAR_RE.test(trimmed)) {
    return { ok: false, code: 'invalid-path', error: 'Steam workshop path contains illegal control characters' };
  }
  if (URL_SCHEME_RE.test(trimmed)) {
    return { ok: false, code: 'invalid-scheme', error: 'Only local directory paths are allowed' };
  }
  if (isUncOrDevicePath(trimmed)) {
    return { ok: false, code: 'blocked-unc-or-device', error: 'UNC and NT device paths are not allowed' };
  }
  const expanded = expandLeadingTilde(trimmed);
  if (isUncOrDevicePath(expanded)) {
    return { ok: false, code: 'blocked-unc-or-device', error: 'UNC and NT device paths are not allowed' };
  }
  if (
    isSensitiveDirectoryPath(trimmed, opts) ||
    isSensitiveDirectoryPath(expanded, opts) ||
    isBlockedPrivatePathSync(trimmed, opts).blocked ||
    isBlockedPrivatePathSync(expanded, opts).blocked
  ) {
    return { ok: false, code: 'blocked-sensitive-path', error: 'Access to sensitive or protected directories is forbidden' };
  }

  const resolved = path.resolve(expanded);
  if (
    isUncOrDevicePath(resolved) ||
    hasRedlineSegment(resolved) ||
    isSensitiveDirectoryPath(resolved, opts) ||
    isBlockedPrivatePathSync(resolved, opts).blocked
  ) {
    return { ok: false, code: 'blocked-sensitive-path', error: 'Access to sensitive or protected directories is forbidden' };
  }

  let lst;
  try {
    lst = fs.lstatSync(resolved);
  } catch (err) {
    const code = err && err.code === 'ENOENT' ? 'dir-not-found' : 'dir-unreadable';
    return { ok: false, code, error: `Steam workshop directory not accessible: ${code}` };
  }
  if (lst.isSymbolicLink()) {
    return { ok: false, code: 'symlink-not-allowed', error: 'Symbolic link Steam workshop root is not allowed' };
  }
  if (!lst.isDirectory()) {
    return { ok: false, code: 'not-a-directory', error: 'Steam workshop root must be a directory' };
  }

  let realPath;
  try {
    realPath = realpathNativeCleanSync(resolved);
  } catch {
    return { ok: false, code: 'dir-unreadable', error: 'Failed to resolve canonical Steam workshop root' };
  }
  if (isUncOrDevicePath(realPath)) {
    return { ok: false, code: 'blocked-unc-or-device', error: 'Resolved Steam root points to UNC or device path' };
  }
  if (hasWindowsShortNameSegment(realPath)) {
    return { ok: false, code: 'blocked-sensitive-path', error: 'Unexpanded Windows 8.3 short path segment is not allowed' };
  }
  if (hasRedlineSegment(realPath) || isSensitiveDirectoryPath(realPath, opts) || isBlockedPrivatePathSync(realPath, opts).blocked) {
    return { ok: false, code: 'blocked-sensitive-path', error: 'Resolved Steam root escapes into a protected directory' };
  }

  return { ok: true, realPath };
}

export function parseSteamLibraryFoldersVdf(vdfText) {
  return parseSteamLibraryFoldersForApp(vdfText).allRoots.filter((r) => !isUncOrDevicePath(r));
}

function isSafeRelativeChildPath(rel) {
  if (typeof rel !== 'string') return false;
  const trimmed = rel.trim();
  if (!trimmed || trimmed.length > 512 || CONTROL_CHAR_RE.test(trimmed)) return false;
  if (trimmed.startsWith('/') || trimmed.startsWith('\\') || /^[a-zA-Z]:/.test(trimmed)) return false;
  if (isUncOrDevicePath(trimmed)) return false;
  const parts = trimmed.split(/[\\/]+/).filter(Boolean);
  return parts.length > 0 && !parts.some((p) => p === '.' || p === '..');
}

function getCaseInsensitiveProp(obj, targetLower) {
  if (!isPlainObject(obj)) return undefined;
  if (hasOwn(obj, targetLower)) return obj[targetLower];
  for (const k of Object.keys(obj)) {
    if (!FORBIDDEN_OBJECT_KEYS.has(k) && k.toLowerCase() === targetLower) return obj[k];
  }
  return undefined;
}

function parseWorkshopProjectJson(itemDir) {
  const raw = readSmallTextFileSingleFdSync(path.join(itemDir, 'project.json'), MAX_PROJECT_JSON_BYTES);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, '').trim());
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function resolveWorkshopChildFile(itemRealDir, relFile, allowedExtSet, validateOpts = {}) {
  if (!isSafeRelativeChildPath(relFile)) return null;
  const ext = path.extname(relFile).toLowerCase();
  if (allowedExtSet && !allowedExtSet.has(ext)) return null;
  const candidate = path.resolve(itemRealDir, relFile);
  if (!isStrictlyWithinDir(candidate, itemRealDir) || hasSymlinkInChain(candidate, itemRealDir)) return null;
  if (isBlockedPrivatePathSync(candidate, validateOpts).blocked) return null;
  const checked = validateWallpaperMediaPath(candidate, { ...validateOpts, expectedRootDir: itemRealDir });
  if (!checked.ok || isBlockedPrivatePathSync(checked.realPath, validateOpts).blocked) return null;
  return checked;
}

function resolveWorkshopPreviewFile(itemRealDir, projectObj, validateOpts = {}) {
  const candidates = [];
  const rawPreview = getCaseInsensitiveProp(projectObj, 'preview');
  if (typeof rawPreview === 'string' && rawPreview.trim()) candidates.push(rawPreview.trim());
  for (const fallbackName of ['preview.jpg', 'preview.jpeg', 'preview.png', 'preview.webp', 'preview.gif']) {
    if (!candidates.some((c) => c.toLowerCase() === fallbackName)) candidates.push(fallbackName);
  }
  for (const rel of candidates) {
    const checked = resolveWorkshopChildFile(itemRealDir, rel, ALLOWED_IMAGE_EXTENSIONS, validateOpts);
    if (checked) return checked;
  }
  return null;
}

function hasProjectGeneralProperties(projectObj) {
  const general = getCaseInsensitiveProp(projectObj, 'general');
  if (!isPlainObject(general)) return false;
  const props = getCaseInsensitiveProp(general, 'properties');
  if (!isPlainObject(props)) return false;
  for (const key of Object.keys(props)) {
    if (!FORBIDDEN_OBJECT_KEYS.has(key)) return true;
  }
  return false;
}

export function inspectSingleSteamWorkshopItem(authorizedRealRoot, workshopId, validateOpts = {}, { quick = false } = {}) {
  if (!WORKSHOP_ID_RE.test(String(workshopId || ''))) return null;
  const itemDir = path.join(authorizedRealRoot, String(workshopId));
  let dirStat;
  try {
    dirStat = fs.lstatSync(itemDir);
  } catch {
    return null;
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;
  let itemRealDir;
  try {
    itemRealDir = realpathNativeCleanSync(itemDir);
  } catch {
    return null;
  }
  if (!isStrictlyWithinDir(itemRealDir, authorizedRealRoot)) return null;
  if (isBlockedPrivatePathSync(itemDir, validateOpts).blocked || isBlockedPrivatePathSync(itemRealDir, validateOpts).blocked) {
    return { filtered: true };
  }

  const projectJsonPath = path.join(itemRealDir, 'project.json');
  if (isBlockedPrivatePathSync(projectJsonPath, validateOpts).blocked) {
    return { filtered: true };
  }
  const project = parseWorkshopProjectJson(itemRealDir);
  if (!project) return { filtered: true };

  const rawType = String(getCaseInsensitiveProp(project, 'type') || '').trim().toLowerCase();
  if (!rawType || rawType === 'application' || (rawType !== 'video' && rawType !== 'scene' && rawType !== 'web')) {
    return { filtered: true };
  }
  if (quick) return { filtered: false, type: rawType };

  const rawTitle = getCaseInsensitiveProp(project, 'title');
  const title = typeof rawTitle === 'string' && rawTitle.trim() ? rawTitle.trim().slice(0, 160) : `Workshop #${workshopId}`;
  const rawTags = getCaseInsensitiveProp(project, 'tags');
  const tags = Array.isArray(rawTags)
    ? rawTags.filter((t) => typeof t === 'string' && t.trim()).map((t) => t.trim().slice(0, 48)).slice(0, 8)
    : [];

  const previewChecked = resolveWorkshopPreviewFile(itemRealDir, project, validateOpts);
  const hasProperties = rawType === 'scene' ? hasProjectGeneralProperties(project) : false;
  let videoChecked = null;
  let playable = false;
  let supported = false;
  let mediaType = '';
  let coverOnly = false;
  let sandboxPending = false;
  let sizeBytes = 0;

  if (rawType === 'video') {
    const rawFile = getCaseInsensitiveProp(project, 'file');
    if (typeof rawFile === 'string' && rawFile.trim()) {
      videoChecked = resolveWorkshopChildFile(itemRealDir, rawFile.trim(), ALLOWED_VIDEO_EXTENSIONS, validateOpts);
    }
    if (videoChecked) {
      playable = true;
      supported = true;
      mediaType = 'video';
      sizeBytes = videoChecked.size;
    }
  } else if (rawType === 'scene') {
    supported = false;
    playable = false;
    mediaType = 'scene';
    coverOnly = Boolean(previewChecked);
    sizeBytes = previewChecked ? previewChecked.size : 0;
  } else if (rawType === 'web') {
    supported = false;
    playable = false;
    sandboxPending = true;
    sizeBytes = previewChecked ? previewChecked.size : 0;
  }

  return {
    filtered: false,
    item: {
      id: String(workshopId),
      title,
      type: rawType,
      ...(rawType === 'scene'
        ? {
            kind: 'scene',
            mediaType: 'scene',
            requiresSceneDlc: true,
            highResource: true,
            hasProperties: Boolean(hasProperties),
            supported: false,
            coverOnly: Boolean(previewChecked),
          }
        : {}),
      ...(rawType === 'web' ? { supported: false } : {}),
      playable,
      ...(rawType !== 'scene' && coverOnly ? { coverOnly: true } : {}),
      ...(sandboxPending ? { sandboxPending: true } : {}),
      hasPreview: Boolean(previewChecked),
      previewExt: previewChecked ? previewChecked.ext : '',
      sizeBytes,
      tags,
    },
    internal: {
      id: String(workshopId),
      type: rawType,
      title,
      itemRealDir,
      projectJsonPath,
      hasProperties: Boolean(hasProperties),
      video: videoChecked,
      preview: previewChecked,
    },
  };
}

export function scanSteamWorkshopDir(authorizedRoot, validateOpts = {}) {
  const rootCheck = validateSteamRootPath(authorizedRoot, validateOpts);
  const emptyStats = { total: 0, video: 0, scene: 0, web: 0, filtered: 0 };
  if (!rootCheck.ok) {
    return { ok: false, code: rootCheck.code, error: rootCheck.error, root: '', items: [], internalMap: new Map(), stats: emptyStats };
  }
  const realRoot = rootCheck.realPath;
  let entries;
  try {
    entries = fs.readdirSync(realRoot, { withFileTypes: true });
  } catch {
    return { ok: false, code: 'dir-unreadable', error: 'Failed to read authorized Steam workshop directory', root: realRoot, items: [], internalMap: new Map(), stats: emptyStats };
  }

  const items = [];
  const internalMap = new Map();
  const stats = { ...emptyStats };
  let scannedDirs = 0;

  for (const ent of entries) {
    if (scannedDirs >= MAX_STEAM_SCAN_DIRS) break;
    if (!ent || ent.isSymbolicLink() || !ent.isDirectory() || !WORKSHOP_ID_RE.test(ent.name)) continue;
    scannedDirs += 1;
    const res = inspectSingleSteamWorkshopItem(realRoot, ent.name, validateOpts, { quick: false });
    if (!res) continue;
    if (res.filtered) {
      stats.filtered += 1;
      continue;
    }
    stats.total += 1;
    if (res.item.type === 'video') stats.video += 1;
    else if (res.item.type === 'scene') stats.scene += 1;
    else if (res.item.type === 'web') stats.web += 1;
    items.push(res.item);
    internalMap.set(res.item.id, res.internal);
  }

  const rankOf = (it) => (it.type === 'video' && it.playable ? 0 : it.type === 'scene' && it.playable ? 1 : it.type === 'video' ? 2 : it.type === 'scene' ? 3 : 4);
  items.sort((a, b) => {
    const diff = rankOf(a) - rankOf(b);
    return diff !== 0 ? diff : a.title.localeCompare(b.title, undefined, { sensitivity: 'base', numeric: true });
  });

  return { ok: true, root: realRoot, items, internalMap, stats };
}

function quickCountSteamWorkshopDir(realRoot, validateOpts = {}) {
  let totalDirs = 0;
  let videoCount = 0;
  let entries = [];
  try {
    entries = fs.readdirSync(realRoot, { withFileTypes: true });
  } catch {
    return { totalDirs: 0, videoCount: 0 };
  }
  for (const ent of entries) {
    if (totalDirs >= MAX_STEAM_SCAN_DIRS) break;
    if (!ent || ent.isSymbolicLink() || !ent.isDirectory() || !WORKSHOP_ID_RE.test(ent.name)) continue;
    totalDirs += 1;
    const quickRes = inspectSingleSteamWorkshopItem(realRoot, ent.name, validateOpts, { quick: true });
    if (quickRes && !quickRes.filtered && quickRes.type === 'video') videoCount += 1;
  }
  return { totalDirs, videoCount };
}

function parseRegQueryStringValue(stdout, expectedName = 'SteamPath') {
  if (typeof stdout !== 'string' || !stdout) return '';
  const nameLower = expectedName.toLowerCase();
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^\s*([^\s]+)\s+REG_(?:SZ|EXPAND_SZ)\s+(.+?)\s*$/i.exec(line);
    if (m && m[1].toLowerCase() === nameLower) return m[2].trim();
  }
  return '';
}

export async function detectSteamLibraries(opts = {}) {
  const platform = opts.platform || process.platform;
  const execFileImpl = typeof opts.execFileImpl === 'function' ? opts.execFileImpl : execFile;
  const validateOpts = opts.validateOpts || {};

  if (platform !== 'win32' && !opts.steamRootsOverride) {
    return { ok: true, candidates: [], manualAllowed: true };
  }

  const steamBaseRoots = [];
  const seenBases = new Set();
  const addBaseRoot = (raw) => {
    if (typeof raw !== 'string') return;
    const trimmed = raw.trim();
    if (!trimmed || CONTROL_CHAR_RE.test(trimmed) || isUncOrDevicePath(trimmed)) return;
    const normalized = path.normalize(trimmed);
    const key = normalizeCmpPath(normalized);
    if (!seenBases.has(key)) {
      seenBases.add(key);
      steamBaseRoots.push(normalized);
    }
  };

  if (Array.isArray(opts.steamRootsOverride)) {
    for (const r of opts.steamRootsOverride) addBaseRoot(r);
  } else if (platform === 'win32') {
    let steamPath = '';
    if (typeof opts.steamRegQueryImpl === 'function') {
      try { steamPath = String((await opts.steamRegQueryImpl()) || '').trim(); } catch { steamPath = ''; }
    } else {
      try {
        const { stdout } = await execFilePromise(
          'reg.exe',
          ['query', 'HKCU\\Software\\Valve\\Steam', '/v', 'SteamPath'],
          { encoding: 'utf8', windowsHide: true, timeout: 4000, maxBuffer: 256 * 1024 },
          execFileImpl
        );
        steamPath = parseRegQueryStringValue(stdout, 'SteamPath');
      } catch {
        steamPath = '';
      }
    }
    if (steamPath) {
      addBaseRoot(steamPath);
      const vdfCandidates = [
        path.join(steamPath, 'steamapps', 'libraryfolders.vdf'),
        path.join(steamPath, 'config', 'libraryfolders.vdf'),
      ];
      for (const vdfPath of vdfCandidates) {
        const vdfText = readSmallTextFileSingleFdSync(vdfPath, MAX_VDF_FILE_BYTES);
        if (vdfText) {
          for (const libRoot of parseSteamLibraryFoldersVdf(vdfText)) addBaseRoot(libRoot);
        }
      }
    }
  }

  const candidates = [];
  const seenWorkshop = new Set();
  for (const baseRoot of steamBaseRoots) {
    const workshopCandidate = path.join(baseRoot, 'steamapps', 'workshop', 'content', '431960');
    const checked = validateSteamRootPath(workshopCandidate, validateOpts);
    if (!checked.ok) continue;
    const key = normalizeCmpPath(checked.realPath);
    if (seenWorkshop.has(key)) continue;
    seenWorkshop.add(key);
    const counts = quickCountSteamWorkshopDir(checked.realPath, validateOpts);
    candidates.push({
      path: checked.realPath,
      libraryRoot: baseRoot,
      totalDirs: counts.totalDirs,
      videoCount: counts.videoCount,
    });
  }

  return { ok: true, candidates, manualAllowed: true };
}

export function resolveAuthorizedSteamItem(steamCache, authorizedRoot, workshopId, validateOpts = {}) {
  const idStr = String(workshopId || '').trim();
  if (!WORKSHOP_ID_RE.test(idStr)) return { ok: false, status: 400, error: 'Invalid workshop ID' };
  if (!authorizedRoot) return { ok: false, status: 403, error: 'Steam workshop library not authorized' };
  const rootCheck = validateSteamRootPath(authorizedRoot, validateOpts);
  if (!rootCheck.ok) return { ok: false, status: 403, error: rootCheck.error };

  const expectedPrefix = path.join(rootCheck.realPath, idStr);
  let itemRealDir;
  try {
    const lst = fs.lstatSync(expectedPrefix);
    if (lst.isSymbolicLink() || !lst.isDirectory()) return { ok: false, status: 404, error: 'Workshop item not found' };
    itemRealDir = realpathNativeCleanSync(expectedPrefix);
  } catch {
    return { ok: false, status: 404, error: 'Workshop item not found' };
  }
  if (!isStrictlyWithinDir(itemRealDir, rootCheck.realPath)) {
    return { ok: false, status: 403, error: 'Workshop item escapes authorized root' };
  }
  if (
    isBlockedPrivatePathSync(expectedPrefix, validateOpts).blocked ||
    isBlockedPrivatePathSync(itemRealDir, validateOpts).blocked ||
    isBlockedPrivatePathSync(path.join(itemRealDir, 'project.json'), validateOpts).blocked
  ) {
    return { ok: false, status: 403, error: 'Workshop item is in a blocked location' };
  }

  if (steamCache.root === rootCheck.realPath && steamCache.internalMap.has(idStr)) {
    const cached = steamCache.internalMap.get(idStr);
    if (cached && normalizeCmpPath(cached.itemRealDir) === normalizeCmpPath(itemRealDir)) {
      if (
        isBlockedPrivatePathSync(cached.itemRealDir, validateOpts).blocked ||
        (cached.projectJsonPath && isBlockedPrivatePathSync(cached.projectJsonPath, validateOpts).blocked)
      ) {
        return { ok: false, status: 403, error: 'Workshop item is in a blocked location' };
      }
      const safePreview =
        cached.preview?.realPath && !isBlockedPrivatePathSync(cached.preview.realPath, validateOpts).blocked
          ? cached.preview
          : null;
      const safeVideo =
        cached.video?.realPath && !isBlockedPrivatePathSync(cached.video.realPath, validateOpts).blocked
          ? cached.video
          : null;
      return {
        ok: true,
        internal: { ...cached, preview: safePreview, video: safeVideo },
        itemRealDir,
      };
    }
  }
  const inspected = inspectSingleSteamWorkshopItem(rootCheck.realPath, idStr, validateOpts, { quick: false });
  if (!inspected || inspected.filtered || !inspected.internal) {
    return { ok: false, status: 404, error: 'Workshop item not available' };
  }
  return { ok: true, internal: inspected.internal, itemRealDir };
}

export function filterCachedSteamGallery(steamCache, authorizedRoot, validateOpts = {}) {
  const emptyStats = { total: 0, video: 0, scene: 0, web: 0, filtered: 0 };
  if (!authorizedRoot) return { matched: false, blockedRoot: false, items: [], stats: emptyStats };
  if (isBlockedPrivatePathSync(authorizedRoot, validateOpts).blocked) {
    return { matched: false, blockedRoot: true, items: [], stats: emptyStats };
  }
  if (!steamCache || steamCache.root !== authorizedRoot) {
    return { matched: false, blockedRoot: false, items: [], stats: emptyStats };
  }
  if (isBlockedPrivatePathSync(steamCache.root, validateOpts).blocked) {
    return { matched: false, blockedRoot: true, items: [], stats: emptyStats };
  }
  const items = [];
  const stats = { total: 0, video: 0, scene: 0, web: 0, filtered: Number(steamCache.stats?.filtered || 0) };
  for (const item of Array.isArray(steamCache.items) ? steamCache.items : []) {
    const internal = steamCache.internalMap instanceof Map ? steamCache.internalMap.get(item.id) : null;
    const itemDir = internal?.itemRealDir || path.join(steamCache.root, String(item.id));
    const projectJsonPath = internal?.projectJsonPath || path.join(itemDir, 'project.json');
    if (
      isBlockedPrivatePathSync(itemDir, validateOpts).blocked ||
      isBlockedPrivatePathSync(projectJsonPath, validateOpts).blocked ||
      (internal?.preview?.realPath && isBlockedPrivatePathSync(internal.preview.realPath, validateOpts).blocked) ||
      (internal?.video?.realPath && isBlockedPrivatePathSync(internal.video.realPath, validateOpts).blocked)
    ) {
      stats.filtered += 1;
      continue;
    }
    items.push(item);
    stats.total += 1;
    if (item.type === 'video') stats.video += 1;
    else if (item.type === 'scene') stats.scene += 1;
    else if (item.type === 'web') stats.web += 1;
  }
  return { matched: true, blockedRoot: false, items, stats };
}
