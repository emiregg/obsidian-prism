// Obsidian Prism — Channel 7 127.0.0.1 本地流媒体服务、单 fd 206 Range（最高 2 GiB）与 Blob 回退
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {
  ALLOWED_EXT_ORIGIN_RE,
  ALLOWED_ORIGIN_RE,
  CONTROL_CHAR_RE,
  MAX_BLOB_FALLBACK_BYTES,
  MAX_IMAGE_FILE_BYTES,
  MAX_VIDEO_FILE_BYTES,
  RECENT_ID_RE,
  URL_SCHEME_RE,
  hasRedlineSegment,
  hasSymlinkInChain,
  hasWindowsShortNameSegment,
  isSensitiveSystemOrCredentialPath,
  isStrictlyWithinDir,
  isSystemOrBlockedSubpath,
  isUncOrDevicePath,
  realpathNativeCleanSync,
  validateWallpaperMediaPath,
  verifyMediaMagicBytes,
} from './media-security.mjs';
import { resolveAuthorizedSteamItem } from './steam-connector.mjs';
import { readBlobFileAsync } from './media-blob-reader.mjs';
import { isBlockedPrivatePathSync } from '../../src/security/path-guard.mjs';

export { readBlobFileAsync };

function buildBakedPrivateGuardOpts(validateOpts = {}) {
  const opts = validateOpts && typeof validateOpts === 'object' ? { ...validateOpts } : {};
  if (!opts.configPath && typeof opts.policyConfigPath === 'string' && opts.policyConfigPath.trim()) {
    opts.configPath = opts.policyConfigPath.trim();
  }
  opts.allowManagedSidecarData = true;
  return opts;
}

function resolveValidatedBakedCacheRootSync(renderedCacheDir, validateOpts = {}) {
  if (typeof renderedCacheDir !== 'string') {
    return { ok: false, code: 'invalid-cache-dir', error: 'Baked scene cache directory must be a non-empty string' };
  }
  const trimmed = renderedCacheDir.trim();
  if (!trimmed || trimmed.length > 4096 || CONTROL_CHAR_RE.test(trimmed) || URL_SCHEME_RE.test(trimmed)) {
    return { ok: false, code: 'invalid-cache-dir', error: 'Baked scene cache directory path is invalid' };
  }
  if (isUncOrDevicePath(trimmed)) {
    return { ok: false, code: 'blocked-unc-or-device', error: 'UNC and NT device paths are not allowed' };
  }
  const bakedGuardOpts = buildBakedPrivateGuardOpts(validateOpts);
  const resolved = path.resolve(trimmed);
  if (
    isUncOrDevicePath(resolved) ||
    hasWindowsShortNameSegment(resolved) ||
    hasRedlineSegment(resolved) ||
    isSystemOrBlockedSubpath(resolved, validateOpts) ||
    isBlockedPrivatePathSync(resolved, bakedGuardOpts).blocked
  ) {
    return { ok: false, code: 'blocked-sensitive-path', error: 'Baked scene cache directory is in a blocked location' };
  }
  let dirStat;
  try {
    dirStat = fs.lstatSync(resolved);
  } catch (err) {
    const code = err && err.code === 'ENOENT' ? 'dir-not-found' : 'dir-unreadable';
    return { ok: false, code, error: `Baked scene cache directory not accessible: ${code}` };
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return { ok: false, code: dirStat.isSymbolicLink() ? 'symlink-not-allowed' : 'not-a-directory', error: 'Baked scene cache directory must be a non-symlink directory' };
  }
  let realCacheDir;
  try {
    realCacheDir = realpathNativeCleanSync(resolved);
  } catch {
    return { ok: false, code: 'dir-unreadable', error: 'Failed to resolve canonical baked scene cache directory' };
  }
  if (
    isUncOrDevicePath(realCacheDir) ||
    hasWindowsShortNameSegment(realCacheDir) ||
    hasRedlineSegment(realCacheDir) ||
    isSystemOrBlockedSubpath(realCacheDir, validateOpts) ||
    isBlockedPrivatePathSync(realCacheDir, bakedGuardOpts).blocked
  ) {
    return { ok: false, code: 'blocked-sensitive-path', error: 'Resolved baked scene cache directory is in a blocked location' };
  }
  return { ok: true, realCacheDir };
}

// 严格校验由 Scene DLC 烘焙缓存目录生成的 .mp4 视频，绝不放宽普通 local 路径对 .gemini/.antigravity 的隔离防线
export function validateBakedSceneVideoPath(filePath, renderedCacheDir, validateOpts = {}) {
  const bakedGuardOpts = buildBakedPrivateGuardOpts(validateOpts);
  const rootCheck = resolveValidatedBakedCacheRootSync(renderedCacheDir, validateOpts);
  if (!rootCheck.ok) return rootCheck;
  const realCacheDir = rootCheck.realCacheDir;

  if (typeof filePath !== 'string') {
    return { ok: false, code: 'invalid-path', error: 'Baked scene video path must be a non-empty string' };
  }
  const trimmed = filePath.trim();
  if (!trimmed || trimmed.length > 4096 || CONTROL_CHAR_RE.test(trimmed)) {
    return { ok: false, code: 'invalid-path', error: 'Baked scene video path is empty or contains control characters' };
  }
  if (URL_SCHEME_RE.test(trimmed)) {
    return { ok: false, code: 'invalid-scheme', error: 'Only local file paths are allowed' };
  }
  if (isUncOrDevicePath(trimmed)) {
    return { ok: false, code: 'blocked-unc-or-device', error: 'UNC and NT device paths are not allowed' };
  }
  const rawExt = path.extname(trimmed).toLowerCase();
  if (rawExt !== '.mp4') {
    return { ok: false, code: 'unsupported-extension', error: 'Baked scene video must use .mp4 extension' };
  }

  const resolved = path.resolve(trimmed);
  if (isUncOrDevicePath(resolved)) {
    return { ok: false, code: 'blocked-unc-or-device', error: 'UNC and NT device paths are not allowed' };
  }
  if (
    hasWindowsShortNameSegment(resolved) ||
    hasRedlineSegment(resolved) ||
    isSystemOrBlockedSubpath(resolved, validateOpts) ||
    isBlockedPrivatePathSync(resolved, bakedGuardOpts).blocked
  ) {
    return { ok: false, code: 'blocked-sensitive-path', error: 'Baked scene video path is in a blocked location' };
  }
  if (!isStrictlyWithinDir(resolved, realCacheDir)) {
    return { ok: false, code: 'path-outside-root', error: 'Baked scene video must be strictly inside renderedCacheDir' };
  }
  if (hasSymlinkInChain(resolved, realCacheDir)) {
    return { ok: false, code: 'symlink-not-allowed', error: 'Symbolic links are not allowed for baked scene videos' };
  }

  let lst;
  let realPath;
  try {
    lst = fs.lstatSync(resolved);
    if (lst.isSymbolicLink()) return { ok: false, code: 'symlink-not-allowed', error: 'Symbolic link baked scene video is not allowed' };
    if (!lst.isFile()) return { ok: false, code: 'not-a-regular-file', error: 'Baked scene video must be a regular file' };
    realPath = realpathNativeCleanSync(resolved);
  } catch (err) {
    const code = err && err.code === 'ENOENT' ? 'file-not-found' : 'file-unreadable';
    return { ok: false, code, error: `Baked scene video not accessible: ${code}` };
  }

  if (
    isUncOrDevicePath(realPath) ||
    hasWindowsShortNameSegment(realPath) ||
    hasRedlineSegment(realPath) ||
    isSystemOrBlockedSubpath(realPath, validateOpts) ||
    isBlockedPrivatePathSync(realPath, bakedGuardOpts).blocked ||
    !isStrictlyWithinDir(realPath, realCacheDir) ||
    hasSymlinkInChain(realPath, realCacheDir)
  ) {
    return { ok: false, code: 'path-outside-root', error: 'Canonical baked scene video escapes renderedCacheDir' };
  }
  if (path.extname(realPath).toLowerCase() !== '.mp4') {
    return { ok: false, code: 'unsupported-extension', error: 'Canonical baked scene video must be .mp4' };
  }

  const maxBytes =
    Number.isFinite(Number(validateOpts.maxVideoBytes)) && Number(validateOpts.maxVideoBytes) > 0
      ? Number(validateOpts.maxVideoBytes)
      : MAX_VIDEO_FILE_BYTES;
  let fd = null;
  try {
    if (isBlockedPrivatePathSync(realPath, bakedGuardOpts).blocked) {
      return { ok: false, code: 'blocked-sensitive-path', error: 'Baked scene video path is in a blocked location' };
    }
    fd = fs.openSync(realPath, 'r');
    const st = fs.fstatSync(fd);
    if (!st.isFile() || (lst.ino && st.ino && (lst.ino !== st.ino || lst.dev !== st.dev))) {
      return { ok: false, code: 'file-unreadable', error: 'Baked scene video changed during verification' };
    }
    if (st.size <= 0) return { ok: false, code: 'empty-file', error: 'Baked scene video is empty' };
    if (st.size > maxBytes) {
      return { ok: false, code: 'file-too-large', error: `Baked scene video exceeds max allowed size (${maxBytes} bytes)` };
    }
    const hdr = Buffer.alloc(64);
    const bytesRead = fs.readSync(fd, hdr, 0, hdr.length, 0);
    if (!verifyMediaMagicBytes('.mp4', hdr, bytesRead)) {
      return { ok: false, code: 'invalid-magic-bytes', error: 'Baked scene video signature does not match MP4 format' };
    }
    return {
      ok: true,
      realPath,
      ext: '.mp4',
      mediaType: 'video',
      mimeType: 'video/mp4',
      size: st.size,
      isBakedSceneVideo: true,
      renderedCacheDir: realCacheDir,
      expectedRootDir: realCacheDir,
    };
  } catch {
    return { ok: false, code: 'file-unreadable', error: 'Failed to read baked scene video' };
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

export function timingSafeStrEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length || ba.length === 0) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export function parseSingleByteRange(rangeHeader, fileSize) {
  if (typeof rangeHeader !== 'string') return null;
  const trimmed = rangeHeader.trim();
  const m = /^bytes=(\d*)-(\d*)$/i.exec(trimmed);
  if (!m) return { invalid: true };
  const [, rawStart, rawEnd] = m;
  if (rawStart === '' && rawEnd === '') return { invalid: true };

  let start;
  let end;
  if (rawStart === '') {
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { invalid: true };
    start = Math.max(0, fileSize - suffix);
    end = fileSize - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd === '' ? fileSize - 1 : Number(rawEnd);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return { invalid: true };
    if (start < 0 || start >= fileSize || end < start) return { invalid: true };
    if (end >= fileSize) end = fileSize - 1;
  }
  return { invalid: false, start, end };
}

export function createMediaStreamController(ctx) {
  let token = '';
  let rev = 0;
  let server = null;
  let serverPort = 0;
  let serverStartingPromise = null;
  let activeFile = null;
  const activeSockets = new Set();

  // 温和停用当前外置媒体：保留单实例监听端口与在途连接自然收尾，避免切内置壁纸时暴力 sock.destroy() 引发客户端误掉兜底
  function deactivateMedia() {
    activeFile = null;
  }

  function stopServerSync() {
    const srv = server;
    server = null;
    serverPort = 0;
    token = '';
    activeFile = null;
    serverStartingPromise = null;
    for (const sock of activeSockets) {
      try { sock.destroy(); } catch {}
    }
    activeSockets.clear();
    if (!srv) return Promise.resolve();
    return new Promise((resolve) => {
      try { srv.closeAllConnections?.(); } catch {}
      try { srv.close(() => resolve()); } catch { resolve(); }
    });
  }

  function streamVerifiedMedia(req, res, targetMeta, extraHeaders = {}) {
    const validateOpts = ctx.validateOpts || {};
    const method = String(req.method || 'GET').toUpperCase();
    const baseHeaders = {
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Accept-Ranges': 'bytes',
      ...extraHeaders,
    };

    const sendPlain = (code, msg, extra = {}) => {
      res.writeHead(code, { ...baseHeaders, ...extra, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(msg);
    };

    if (method !== 'GET' && method !== 'HEAD') {
      return sendPlain(405, 'Method Not Allowed', { Allow: 'GET, HEAD' });
    }
    if (!targetMeta || !targetMeta.realPath) {
      return sendPlain(404, 'Not Found');
    }

    const targetRealPath = targetMeta.realPath;
    const isBakedSceneVideo = Boolean(targetMeta.isBakedSceneVideo);
    const targetExt = (targetMeta.ext || path.extname(targetRealPath)).toLowerCase();
    const targetMime = isBakedSceneVideo ? 'video/mp4' : targetMeta.mimeType;
    const expectedRootDir = targetMeta.expectedRootDir || '';
    let bakedRealRoot = '';
    if (isBakedSceneVideo) {
      if (targetExt !== '.mp4' || path.extname(targetRealPath).toLowerCase() !== '.mp4') {
        return sendPlain(403, 'Invalid target');
      }
      const rootRes = resolveValidatedBakedCacheRootSync(targetMeta.renderedCacheDir || expectedRootDir, validateOpts);
      if (!rootRes.ok) return sendPlain(403, 'Invalid target');
      bakedRealRoot = rootRes.realCacheDir;
      if (hasSymlinkInChain(targetRealPath, bakedRealRoot)) return sendPlain(403, 'Invalid target');
    }
    const defaultMaxBytes = isBakedSceneVideo || targetMeta.mediaType === 'video'
      ? validateOpts.maxVideoBytes || MAX_VIDEO_FILE_BYTES
      : validateOpts.maxImageBytes || MAX_IMAGE_FILE_BYTES;
    const maxBytes =
      Number.isFinite(Number(targetMeta.maxBytes)) && Number(targetMeta.maxBytes) > 0
        ? Math.min(defaultMaxBytes, Number(targetMeta.maxBytes))
        : defaultMaxBytes;

    let fd = null;
    let streamOwnsFd = false;
    const closeFdQuietly = () => {
      if (fd !== null && !streamOwnsFd) {
        const toClose = fd;
        fd = null;
        try { fs.closeSync(toClose); } catch {}
      }
    };

    try {
      const lst = fs.lstatSync(targetRealPath);
      if (lst.isSymbolicLink() || !lst.isFile()) return sendPlain(403, 'Invalid target');

      const privateGuardOpts = isBakedSceneVideo ? buildBakedPrivateGuardOpts(validateOpts) : validateOpts;
      const isPathSafe = (p) =>
        p === targetRealPath &&
        !isUncOrDevicePath(p) &&
        !hasWindowsShortNameSegment(p) &&
        !hasRedlineSegment(p) &&
        !isBlockedPrivatePathSync(p, privateGuardOpts).blocked &&
        (isBakedSceneVideo
          ? !isSystemOrBlockedSubpath(p, validateOpts) &&
            path.extname(p).toLowerCase() === '.mp4' &&
            Boolean(bakedRealRoot && isStrictlyWithinDir(p, bakedRealRoot)) &&
            !hasSymlinkInChain(p, bakedRealRoot)
          : !isSensitiveSystemOrCredentialPath(p, validateOpts) && (!expectedRootDir || isStrictlyWithinDir(p, expectedRootDir)));

      if (!isPathSafe(realpathNativeCleanSync(targetRealPath))) return sendPlain(403, 'Invalid target');
      fd = fs.openSync(targetRealPath, 'r');
      if (!isPathSafe(realpathNativeCleanSync(targetRealPath))) return sendPlain(403, 'Invalid target');

      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) return sendPlain(403, 'Invalid target');
      if (lst.ino && stat.ino && (lst.ino !== stat.ino || lst.dev !== stat.dev)) return sendPlain(403, 'Invalid target');

      const fileSize = stat.size;
      if (fileSize <= 0) return sendPlain(404, 'Empty file');
      if (fileSize > maxBytes) return sendPlain(413, 'Payload Too Large');

      const cacheableThumb = targetMeta.enableEtagCache === true;
      const etag = cacheableThumb ? `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"` : '';
      if (cacheableThumb) {
        baseHeaders['Cache-Control'] = 'private, max-age=300';
        baseHeaders.ETag = etag;
        if (req.headers?.['if-none-match'] === etag) {
          res.writeHead(304, baseHeaders);
          res.end();
          return;
        }
      }

      const hdr = Buffer.alloc(64);
      const bytesRead = fs.readSync(fd, hdr, 0, hdr.length, 0);
      if (!verifyMediaMagicBytes(targetExt, hdr, bytesRead)) return sendPlain(403, 'Invalid media signature');

      let start = 0;
      let end = fileSize - 1;
      const rangeHeader = req.headers?.range;
      if (typeof rangeHeader === 'string' && rangeHeader.trim()) {
        const parsed = parseSingleByteRange(rangeHeader, fileSize);
        if (!parsed || parsed.invalid) {
          return sendPlain(416, 'Range Not Satisfiable', { 'Content-Range': `bytes */${fileSize}` });
        }
        start = parsed.start;
        end = parsed.end;
        res.writeHead(206, {
          ...baseHeaders,
          'Content-Type': targetMime,
          'Content-Range': `bytes ${start}-${end}/${fileSize}`,
          'Content-Length': String(end - start + 1),
        });
      } else {
        res.writeHead(200, {
          ...baseHeaders,
          'Content-Type': targetMime,
          'Content-Length': String(fileSize),
        });
      }

      if (method === 'HEAD') {
        res.end();
        return;
      }

      const stream = fs.createReadStream('', { fd, autoClose: true, start, end });
      streamOwnsFd = true;
      stream.on('error', () => {
        if (!res.headersSent) res.writeHead(500, { ...baseHeaders, 'Content-Type': 'text/plain; charset=utf-8' });
        res.end();
      });
      res.on('close', () => {
        try { stream.destroy(); } catch {}
      });
      stream.pipe(res);
    } catch (err) {
      if (!res.headersSent) {
        const statusCode = err && err.code === 'ENOENT' ? 404 : 403;
        res.writeHead(statusCode, { ...baseHeaders, 'Content-Type': 'text/plain; charset=utf-8' });
      }
      res.end(err && err.code === 'ENOENT' ? 'Not Found' : 'Invalid target');
    } finally {
      closeFdQuietly();
    }
  }

  function handleHttpRequest(req, res) {
    const method = String(req.method || '').toUpperCase();
    const baseHeaders = {
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Accept-Ranges': 'bytes',
    };
    const deny = (code, msg, extra) => {
      res.writeHead(code, { ...baseHeaders, ...(extra || {}), 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(msg);
    };

    const rawHost = typeof req.headers?.host === 'string' ? req.headers.host.trim().toLowerCase() : '';
    const expectedHost = serverPort > 0 ? `127.0.0.1:${serverPort}` : '';
    if (!rawHost || !expectedHost || rawHost !== expectedHost) return deny(403, 'Forbidden host');

    const reqOrigin = typeof req.headers?.origin === 'string' ? req.headers.origin.trim() : '';
    if (reqOrigin) {
      if (!ALLOWED_ORIGIN_RE.test(reqOrigin)) return deny(403, 'Forbidden origin');
      baseHeaders['Access-Control-Allow-Origin'] = reqOrigin;
      baseHeaders.Vary = 'Origin';
    }

    const fetchSite = typeof req.headers?.['sec-fetch-site'] === 'string' ? req.headers['sec-fetch-site'].trim().toLowerCase() : '';
    if (fetchSite) {
      const fetchDest = typeof req.headers?.['sec-fetch-dest'] === 'string' ? req.headers['sec-fetch-dest'].trim().toLowerCase() : '';
      const allowedSite =
        fetchSite === 'none' ||
        fetchSite === 'same-origin' ||
        fetchSite === 'same-site' ||
        (fetchSite === 'cross-site' &&
          (Boolean(reqOrigin && (ALLOWED_EXT_ORIGIN_RE.test(reqOrigin) || ALLOWED_ORIGIN_RE.test(reqOrigin))) ||
            fetchDest === 'video' ||
            fetchDest === 'image'));
      if (!allowedSite) return deny(403, 'Forbidden fetch site');
    }

    if (method !== 'GET' && method !== 'HEAD') return deny(405, 'Method Not Allowed', { Allow: 'GET, HEAD' });

    const rawUrl = String(req.url || '');
    if (rawUrl.includes('#') || rawUrl.includes('..') || rawUrl.includes('\\')) return deny(404, 'Not Found');

    const routeMatch = /^\/wallpaper\/([a-f0-9]{1,128})\/(\d{1,12})(?:\/(fg|depth))?(?:\?slot=(dark|light))?$/.exec(rawUrl);
    if (!routeMatch) return deny(404, 'Not Found');

    const [, reqToken, reqRev, reqCompanion, reqSlot] = routeMatch;
    if (!token || !timingSafeStrEqual(reqToken, token) || reqRev !== String(rev)) return deny(403, 'Forbidden');

    const baseMeta = reqSlot ? ctx.getEffectiveSlotMedia(reqSlot) : ctx.getActiveMedia();
    if (!ctx.isConfigEnabled() || !activeFile || !baseMeta || !baseMeta.realPath) return deny(404, 'No active wallpaper');

    let targetMeta = baseMeta;
    if (reqCompanion) {
      const compMeta = reqCompanion === 'fg' ? baseMeta.companionFg : baseMeta.companionDepth;
      if (!compMeta || !compMeta.realPath) return deny(404, 'No companion asset');
      targetMeta = compMeta;
    }

    streamVerifiedMedia(req, res, targetMeta, baseHeaders);
  }

  async function ensureMediaServer(rotateToken = false) {
    if (ctx.isDisposed() || !ctx.isConfigEnabled()) {
      await stopServerSync();
      return false;
    }
    if (!ctx.hasAnyExternalActiveMedia()) {
      deactivateMedia();
      return false;
    }
    const curMedia = ctx.getActiveMedia();
    activeFile = (curMedia && curMedia.realPath) || 'active';
    if (rotateToken || !token) {
      token = crypto.randomBytes(32).toString('hex');
      rev += 1;
    }
    if (server && serverPort > 0) return true;
    if (serverStartingPromise) return serverStartingPromise;

    serverStartingPromise = new Promise((resolve, reject) => {
      const srv = http.createServer(handleHttpRequest);
      srv.on('connection', (sock) => {
        activeSockets.add(sock);
        sock.on('close', () => activeSockets.delete(sock));
      });
      srv.once('error', (err) => {
        serverStartingPromise = null;
        try { srv.close(); } catch {}
        reject(err);
      });
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        if (ctx.isDisposed() || !ctx.isConfigEnabled()) {
          serverStartingPromise = null;
          try { srv.close(); } catch {}
          resolve(false);
          return;
        }
        server = srv;
        serverPort = addr && typeof addr === 'object' ? addr.port : 0;
        srv.unref?.();
        serverStartingPromise = null;
        if (!ctx.hasAnyExternalActiveMedia()) {
          deactivateMedia();
          resolve(false);
          return;
        }
        const latest = ctx.getActiveMedia();
        activeFile = (latest && latest.realPath) || 'active';
        resolve(serverPort > 0);
      });
    });

    try {
      return await serverStartingPromise;
    } catch {
      ctx.setMediaError('server-start-failed');
      return false;
    }
  }

  function sendRouteError(res, status, msg, extraHeaders = {}) {
    res.writeHead(status, {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Type': 'text/plain; charset=utf-8',
      ...extraHeaders,
    });
    res.end(msg);
  }

  function serveSteamThumb(req, res, workshopId, extraHeaders = {}) {
    const resolved = resolveAuthorizedSteamItem(ctx.getSteamCache(), ctx.getSteamAuthorizedRoot(), workshopId, ctx.validateOpts);
    if (!resolved.ok) return sendRouteError(res, resolved.status || 404, resolved.error || 'Not Found', extraHeaders);
    const preview = resolved.internal.preview;
    if (!preview || !preview.realPath) return sendRouteError(res, 404, 'Preview not found', extraHeaders);
    streamVerifiedMedia(req, res, { ...preview, expectedRootDir: resolved.itemRealDir, enableEtagCache: true }, extraHeaders);
  }

  function serveSteamVideo(req, res, workshopId, extraHeaders = {}) {
    const resolved = resolveAuthorizedSteamItem(ctx.getSteamCache(), ctx.getSteamAuthorizedRoot(), workshopId, ctx.validateOpts);
    if (!resolved.ok) return sendRouteError(res, resolved.status || 404, resolved.error || 'Not Found', extraHeaders);
    const video = resolved.internal.video;
    if (resolved.internal.type !== 'video' || !video || !video.realPath) {
      return sendRouteError(res, 404, 'Video not found', extraHeaders);
    }
    streamVerifiedMedia(req, res, { ...video, expectedRootDir: resolved.itemRealDir }, extraHeaders);
  }

  function serveRecentMedia(req, res, assetId, extraHeaders = {}) {
    const idStr = String(assetId || '').trim();
    if (!RECENT_ID_RE.test(idStr)) return sendRouteError(res, 400, 'Invalid asset ID', extraHeaders);
    const item = (ctx.getRecentList() || []).find((r) => r.id === idStr);
    if (!item || !item.path) return sendRouteError(res, 404, 'Recent media not found', extraHeaders);
    const checked = validateWallpaperMediaPath(item.path, ctx.validateOpts);
    if (!checked.ok) {
      return sendRouteError(res, checked.code === 'file-not-found' ? 404 : 403, checked.error || 'Invalid media', extraHeaders);
    }
    streamVerifiedMedia(req, res, checked, extraHeaders);
  }

  function serveSlotPreview(req, res, slotName, extraHeaders = {}) {
    const raw = String(slotName || '').trim().toLowerCase();
    if (raw !== 'dark' && raw !== 'light') return sendRouteError(res, 400, 'Invalid slot name', extraHeaders);
    const src = typeof ctx.getSlotSource === 'function' ? ctx.getSlotSource(raw) : null;
    if (!src || typeof src !== 'object') return sendRouteError(res, 404, 'Slot preview not found', extraHeaders);
    if (src.kind === 'steam' && src.steamId) return serveSteamThumb(req, res, String(src.steamId), extraHeaders);
    if (src.kind === 'local' && src.path) {
      const checked = validateWallpaperMediaPath(src.path, ctx.validateOpts);
      if (!checked.ok) {
        return sendRouteError(res, checked.code === 'file-not-found' ? 404 : 403, checked.error || 'Invalid media', extraHeaders);
      }
      return streamVerifiedMedia(req, res, checked, extraHeaders);
    }
    return sendRouteError(res, 404, 'Slot preview not available', extraHeaders);
  }

  function buildMediaUrl() {
    if (!ctx.isConfigEnabled() || !activeFile || !ctx.getActiveMedia() || !server || !serverPort || !token || rev <= 0) return '';
    return `http://127.0.0.1:${serverPort}/wallpaper/${token}/${rev}`;
  }

  function getSlotMediaUrl(slotName) {
    const norm = String(slotName || '').trim().toLowerCase() === 'light' ? 'light' : 'dark';
    const m = ctx.getEffectiveSlotMedia(norm);
    if (!ctx.isConfigEnabled() || !activeFile || !m || !server || !serverPort || !token || rev <= 0) return '';
    return `http://127.0.0.1:${serverPort}/wallpaper/${token}/${rev}?slot=${norm}`;
  }

  function getCompanionUrlsForMedia(media, slotQuery = '') {
    if (!ctx.isConfigEnabled() || !activeFile || !media || !server || !serverPort || !token || rev <= 0) {
      return { companionFgUrl: null, companionDepthUrl: null };
    }
    const q = slotQuery ? `?slot=${slotQuery}` : '';
    return {
      companionFgUrl: media.companionFg?.realPath
        ? `http://127.0.0.1:${serverPort}/wallpaper/${token}/${rev}/fg${q}`
        : null,
      companionDepthUrl: media.companionDepth?.realPath
        ? `http://127.0.0.1:${serverPort}/wallpaper/${token}/${rev}/depth${q}`
        : null,
    };
  }

  function getActiveCompanionUrls() {
    return getCompanionUrlsForMedia(ctx.getActiveMedia(), '');
  }

  function getSlotCompanionUrls(slotName) {
    const norm = String(slotName || '').trim().toLowerCase() === 'light' ? 'light' : 'dark';
    return getCompanionUrlsForMedia(ctx.getEffectiveSlotMedia(norm), norm);
  }

  return {
    getPort: () => (server && serverPort > 0 ? serverPort : 0),
    isRunning: () => Boolean(server && serverPort > 0),
    hasActiveFile: () => Boolean(activeFile),
    getRev: () => rev,
    buildMediaUrl,
    getSlotMediaUrl,
    getActiveCompanionUrls,
    getSlotCompanionUrls,
    ensureMediaServer,
    deactivateMedia,
    stop: stopServerSync,
    stopServerSync,
    serveSteamThumb,
    serveSteamVideo,
    serveRecentMedia,
    serveSlotPreview,
  };
}
