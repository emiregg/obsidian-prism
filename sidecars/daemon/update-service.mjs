// Obsidian Prism Auto-Update Service (sidecars/daemon/update-service.mjs)
// Pure Node >= 22 built-ins; all network traffic stays in the sidecar daemon.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

export const GITHUB_REPO = '';
export const LATEST_RELEASE_API = '';
export const RELEASES_LIST_API = '';
export const RELEASES_PAGE_URL = '';

export function normalizeUpdateChannel(raw) {
  return raw === 'beta' ? 'beta' : 'stable';
}

export const CHECK_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
export const MANUAL_COOLDOWN_MS = 10_000; // 10 seconds
export const MAX_ASSET_BYTES = 64 * 1024 * 1024; // 64 MiB
export const MAX_REDIRECTS = 5;

export const TRUSTED_RELEASE_HOSTS = Object.freeze([]);

const TRUSTED_HOST_SET = new Set(TRUSTED_RELEASE_HOSTS);
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const SHA256_LINE_RE = /^([0-9a-fA-F]{64})\s+[* ]?(.+)$/;
const DIGEST_SHA256_RE = /^sha256:([0-9a-fA-F]{64})$/i;

export function parseSemver(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const m = SEMVER_RE.exec(trimmed);
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  const pre = m[4] ? m[4].split('.').filter(Boolean) : [];
  if (m[4] && pre.length === 0) return null;
  return { major, minor, patch, pre };
}

function comparePrereleaseId(a, b) {
  const aNum = /^\d+$/.test(a);
  const bNum = /^\d+$/.test(b);
  if (aNum && bNum) {
    const na = Number(a);
    const nb = Number(b);
    return na < nb ? -1 : na > nb ? 1 : 0;
  }
  if (aNum && !bNum) return -1; // numeric < non-numeric per SemVer 2.0.0
  if (!aNum && bNum) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;

  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;

  const aHasPre = pa.pre.length > 0;
  const bHasPre = pb.pre.length > 0;
  if (!aHasPre && !bHasPre) return 0;
  if (!aHasPre && bHasPre) return 1;
  if (aHasPre && !bHasPre) return -1;

  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i++) {
    if (i >= pa.pre.length) return -1;
    if (i >= pb.pre.length) return 1;
    const cmp = comparePrereleaseId(pa.pre[i], pb.pre[i]);
    if (cmp !== 0) return cmp;
  }
  return 0;
}

export function isTrustedReleaseAssetUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 4096) return false;
  let u;
  try {
    u = new URL(trimmed);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:') return false;
  if (u.username || u.password) return false;
  if (u.port && u.port !== '443') return false;
  const host = u.hostname.toLowerCase();
  return TRUSTED_HOST_SET.has(host);
}

export function isTrustedSelectedAssetUrl(rawUrl) {
  if (!isTrustedReleaseAssetUrl(rawUrl)) return false;
  try {
    const u = new URL(rawUrl.trim());
    if (u.hostname.toLowerCase() === 'github.com') {
      return u.pathname.toLowerCase().startsWith(`/${GITHUB_REPO.toLowerCase()}/releases/`);
    }
    return true;
  } catch {
    return false;
  }
}

export function parseSha256Sums(text) {
  const map = new Map();
  if (typeof text !== 'string' || !text) return map;
  const lines = text.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const m = SHA256_LINE_RE.exec(line);
    if (!m) continue;
    const hex = m[1].toLowerCase();
    let filePart = m[2].trim();
    if (filePart.startsWith('./') || filePart.startsWith('.\\')) {
      filePart = filePart.slice(2);
    }
    const baseName = filePart.split(/[\\/]/).filter(Boolean).pop();
    if (baseName) {
      map.set(baseName, hex);
    }
  }
  return map;
}

function getHeaderValue(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') {
    return String(headers.get(name) || '');
  }
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return String(v || '');
  }
  return '';
}

async function readResponseBufferWithLimit(res, maxBytes) {
  const clRaw = getHeaderValue(res.headers, 'content-length');
  if (clRaw) {
    const cl = Number(clRaw);
    if (Number.isFinite(cl) && cl > maxBytes) {
      throw new Error('asset_too_large');
    }
  }
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        total += buf.byteLength;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch {}
          throw new Error('asset_too_large');
        }
        chunks.push(buf);
      }
    } finally {
      try { reader.releaseLock(); } catch {}
    }
    return Buffer.concat(chunks, total);
  }
  if (typeof res.arrayBuffer === 'function') {
    const ab = await res.arrayBuffer();
    const buf = Buffer.from(ab);
    if (buf.byteLength > maxBytes) {
      throw new Error('asset_too_large');
    }
    return buf;
  }
  if (typeof res.text === 'function') {
    const txt = await res.text();
    const buf = Buffer.from(txt, 'utf8');
    if (buf.byteLength > maxBytes) {
      throw new Error('asset_too_large');
    }
    return buf;
  }
  throw new Error('unsupported_response_body');
}

function readPackageVersion(fallback = '1.0.9-beta.9') {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    if (pkg && typeof pkg.version === 'string' && pkg.version.trim()) return pkg.version.trim();
  } catch {}
  return fallback;
}

const DEFAULT_CURRENT_VERSION = readPackageVersion();

function normalizeVersionStr(v) {
  return String(v || '').trim().replace(/^v/i, '');
}

export class UpdateService {
  constructor({
    fetchFn = null,
    spawnFn = spawn,
    platform = process.platform,
    currentVersion = DEFAULT_CURRENT_VERSION,
    channel = 'stable',
    checkTtlMs = CHECK_TTL_MS,
    manualCooldownMs = MANUAL_COOLDOWN_MS,
    tmpRoot = os.tmpdir(),
    maxAssetBytes = MAX_ASSET_BYTES,
    lstatSyncFn = fs.lstatSync,
    nowFn = Date.now,
    config = null,
    getConfig = null,
    proxyOptions = null,
  } = {}) {
    this.fetchFn = typeof fetchFn === 'function' ? fetchFn : null;
    this.spawnFn = spawnFn;
    this.platform = platform;
    this.currentVersion = normalizeVersionStr(currentVersion) || DEFAULT_CURRENT_VERSION;
    this.channel = normalizeUpdateChannel(channel);
    this.checkTtlMs = Math.max(0, Number(checkTtlMs) || 0);
    this.manualCooldownMs = Math.max(0, Number(manualCooldownMs) || 0);
    this.tmpRoot = tmpRoot || os.tmpdir();
    this.maxAssetBytes = Math.max(1024, Number(maxAssetBytes) || MAX_ASSET_BYTES);
    this.lstatSyncFn = typeof lstatSyncFn === 'function' ? lstatSyncFn : fs.lstatSync;
    this.nowFn = typeof nowFn === 'function' ? nowFn : Date.now;

    this._lastCheckAt = 0;
    this._lastManualCheckAt = 0;
    this._lastCheckResult = null;
    this._lastRelease = null;
    this._checkInFlight = null;
    this._inFlightChannel = null;
    this._applyInFlight = null;
    this._failedAutoTags = new Set();
    this._lastError = null;
    this.applying = false;
  }

  setChannel(nextChannel) {
    const norm = normalizeUpdateChannel(nextChannel);
    if (norm === this.channel) return false;
    this.channel = norm;
    this._lastCheckAt = 0;
    this._lastManualCheckAt = 0;
    this._lastCheckResult = null;
    this._lastRelease = null;
    this._lastError = null;
    return true;
  }

  async _trustedFetch(_rawUrl, _opts = {}, _redirectCount = 0) {
    throw new Error('updates_disabled_offline');
  }

  _selectReleaseAssets(rel) {
    const assets = Array.isArray(rel?.assets) ? rel.assets : [];
    const winAsset =
      assets.find((a) => String(a?.name || '').toLowerCase() === 'obsidian-prism-installer.exe') || null;
    const macAsset =
      assets.find((a) => String(a?.name || '') === 'Obsidian-Prism-macOS-universal.dmg') ||
      assets.find((a) => /\.dmg$/i.test(String(a?.name || ''))) ||
      null;
    const linuxAsset =
      assets.find((a) => String(a?.name || '').toLowerCase() === 'obsidian-prism-linux-portable.tar.gz') ||
      assets.find((a) => /linux.*\.tar\.gz$/i.test(String(a?.name || ''))) ||
      null;
    const rawShaAsset = assets.find((a) => String(a?.name || '') === 'SHA256SUMS.txt') || null;
    const shaAsset =
      rawShaAsset && isTrustedSelectedAssetUrl(rawShaAsset.browser_download_url)
        ? rawShaAsset
        : null;

    const targetAsset =
      this.platform === 'win32'
        ? winAsset
        : this.platform === 'darwin'
          ? macAsset
          : this.platform === 'linux'
            ? linuxAsset
            : null;
    const mode = this.platform === 'win32' ? 'installer' : 'manual';
    const hotReloadCapable = this.platform === 'win32';
    const manualRequired = this.platform !== 'win32';

    let assetDigestSha256 = null;
    const m = DIGEST_SHA256_RE.exec(String(targetAsset?.digest || '').trim());
    if (m) assetDigestSha256 = m[1].toLowerCase();

    const downloadUrl =
      targetAsset && isTrustedSelectedAssetUrl(targetAsset.browser_download_url)
        ? targetAsset.browser_download_url
        : null;
    const releaseUrl = isTrustedSelectedAssetUrl(rel?.html_url) ? rel.html_url : RELEASES_PAGE_URL;

    return {
      targetAsset,
      shaAsset,
      assetDigestSha256,
      downloadUrl,
      releaseUrl,
      mode,
      hotReloadCapable,
      manualRequired,
    };
  }

  async _cleanupStaleTempDirs() {
    try {
      const rootStat = this.lstatSyncFn(this.tmpRoot);
      if (
        !rootStat ||
        (typeof rootStat.isSymbolicLink === 'function' && rootStat.isSymbolicLink()) ||
        (typeof rootStat.isDirectory === 'function' && !rootStat.isDirectory())
      ) {
        return 0;
      }
      const entries = await fs.promises.readdir(this.tmpRoot, { withFileTypes: true });
      const cutoffMs = this.nowFn() - 60 * 60 * 1000;
      let removed = 0;
      for (const ent of entries) {
        if (!ent || !String(ent.name || '').startsWith('ag-prism-upd-')) continue;
        if (typeof ent.isSymbolicLink === 'function' && ent.isSymbolicLink()) continue;
        if (typeof ent.isDirectory === 'function' && !ent.isDirectory()) continue;
        const full = path.join(this.tmpRoot, ent.name);
        try {
          const st = this.lstatSyncFn(full);
          if (!st || (typeof st.isSymbolicLink === 'function' && st.isSymbolicLink())) continue;
          if (typeof st.isDirectory === 'function' && !st.isDirectory()) continue;
          if (Number.isFinite(st.mtimeMs) && st.mtimeMs < cutoffMs) {
            await fs.promises.rm(full, { recursive: true, force: true });
            removed += 1;
          }
        } catch {}
      }
      return removed;
    } catch {
      return 0;
    }
  }

  _pickBestBetaOrStableRelease(rawList) {
    const list = Array.isArray(rawList) ? rawList : rawList && typeof rawList === 'object' ? [rawList] : [];
    let best = null;
    let bestTag = '';
    for (const rel of list) {
      if (!rel || typeof rel !== 'object' || rel.draft === true) continue;
      const tag = String(rel.tag_name || '').trim();
      if (!tag || !parseSemver(tag)) continue;
      if (!best || compareSemver(tag, bestTag) > 0) {
        best = rel;
        bestTag = tag;
      }
    }
    return best;
  }

  getStatus() {
    if (this._lastCheckResult && this._lastCheckResult.channel === this.channel) {
      return {
        ...this._lastCheckResult,
        disabled: true,
        offline: true,
        channel: this.channel,
        releaseUrl: '',
        downloadUrl: null,
        applying: false,
        lastError: null,
      };
    }
    return {
      ok: true,
      disabled: true,
      offline: true,
      channel: this.channel,
      currentVersion: this.currentVersion,
      latestVersion: this.currentVersion,
      latestTag: null,
      hasUpdate: false,
      releaseUrl: '',
      downloadUrl: null,
      checkedAt: null,
      applying: false,
      lastError: null,
    };
  }

  async checkForUpdates({ channel = null } = {}) {
    if (channel !== null && channel !== undefined) {
      this.setChannel(channel);
    }
    const checkedAt = this.nowFn();
    const res = {
      ok: true,
      disabled: true,
      offline: true,
      channel: this.channel,
      currentVersion: this.currentVersion,
      latestVersion: this.currentVersion,
      latestTag: null,
      hasUpdate: false,
      releaseUrl: '',
      downloadUrl: null,
      checkedAt,
      applying: false,
      lastError: null,
    };
    this._lastError = null;
    this._lastRelease = null;
    this._lastCheckAt = checkedAt;
    this._lastCheckResult = res;
    return res;
  }

  async applyReleaseUpdate() {
    return { ok: false, applied: false, error: 'updates_disabled_offline' };
  }
}
