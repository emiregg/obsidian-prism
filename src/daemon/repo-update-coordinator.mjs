// Obsidian Prism 更新检查、Git 热更协调与 Repo Action 统一分发引擎（Tier 1，无原型 Mixin，由 UpdateStorageSubsystem 组合调用）
import fs from 'node:fs';
import path from 'node:path';
import { isBlockedUncPath } from '../../vendor/omni-viewer/omni-server.mjs';
import { PKG_VERSION } from './constants.mjs';
import { execGit, sanitizeGitRemoteUrl } from './fs-atomic.mjs';

const OFFLINE_GIT_FLAGS = Object.freeze([
  '-c', 'protocol.http.allow=never',
  '-c', 'protocol.https.allow=never',
  '-c', 'protocol.ssh.allow=never',
  '-c', 'protocol.git.allow=never',
  '-c', 'protocol.file.allow=never',
  '-c', 'protocol.ext.allow=never',
  '-c', 'fetch.negotiationAlgorithm=noop',
]);
const OFFLINE_GIT_ENV = Object.freeze({ GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' });

export function resolveGitRepoDir(upd) {
  const candidates = [];
  if (upd.gitRepoDir) candidates.push(upd.gitRepoDir);
  candidates.push(upd.rootDir);

  const repoMetaPath = path.join(upd.rootDir, 'repo-meta.json');
  if (fs.existsSync(repoMetaPath)) {
    try {
      const meta = JSON.parse(fs.readFileSync(repoMetaPath, 'utf8'));
      if (meta && meta.sourceRepoDir) {
        const src = path.resolve(meta.sourceRepoDir);
        candidates.push(src);
        const parent = path.dirname(src);
        candidates.push(path.join(parent, 'obsidian-prism'));
      }
    } catch {}
  }

  for (const cand of candidates) {
    try {
      if (cand && fs.existsSync(path.join(cand, '.git'))) {
        return cand;
      }
    } catch {}
  }
  return null;
}

export function getAutoUpdateSetting(upd) {
  try {
    const cdp = upd.getCdp();
    const cfg = typeof cdp?.readConfig === 'function' ? cdp.readConfig() : null;
    return cfg?.autoUpdate === 'on' ? 'on' : 'off';
  } catch {
    return 'off';
  }
}

export async function inspectGitRepoState(upd, { fetchRemote = false } = {}) {
  const repoDir = upd.resolveGitRepoDir();
  const cdp = upd.getCdp();
  if (!repoDir) {
    return {
      isGitRepo: false,
      repoDir: null,
      repoPath: path.basename(upd.rootDir),
      branch: 'standalone',
      commit: cdp?.PLUGIN_VERSION || PKG_VERSION,
      dirty: false,
      remoteName: '',
      remoteUrl: '',
      hasRemote: false,
      noRemote: true,
      ahead: 0,
      behind: 0,
      netGitCfg: [],
      blockedUnc: false,
    };
  }

  let branch = 'HEAD';
  let commit = '';
  let dirty = false;
  let remoteName = '';
  let remoteUrl = '';

  try {
    branch = (await execGit(['rev-parse', '--abbrev-ref', 'HEAD'], repoDir, 5000, OFFLINE_GIT_FLAGS, OFFLINE_GIT_ENV)) || 'HEAD';
  } catch {
    branch = 'main';
  }
  try {
    commit = await execGit(['rev-parse', '--short', 'HEAD'], repoDir, 5000, OFFLINE_GIT_FLAGS, OFFLINE_GIT_ENV);
  } catch {
    commit = 'uncommitted';
  }
  try {
    const porcelain = await execGit(['status', '--porcelain'], repoDir, 5000, OFFLINE_GIT_FLAGS, OFFLINE_GIT_ENV);
    dirty = Boolean(porcelain.trim());
  } catch {}

  let isNetworkRemote = false;
  let blockedUnc = false;
  try {
    const remotesRaw = await execGit(['remote'], repoDir, 4000, OFFLINE_GIT_FLAGS, OFFLINE_GIT_ENV);
    const remotes = remotesRaw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    if (remotes.length > 0) {
      remoteName = remotes.includes('origin') ? 'origin' : remotes[0];
      const rawRemoteUrl = await execGit(['remote', 'get-url', remoteName], repoDir, 4000, OFFLINE_GIT_FLAGS, OFFLINE_GIT_ENV).catch(() => '');
      if (rawRemoteUrl && isBlockedUncPath(rawRemoteUrl)) {
        blockedUnc = true;
      } else {
        isNetworkRemote = /^(?:https?|ssh|git):\/\/|^[^/\\:\s]+@[^/\\:\s]+:/i.test(rawRemoteUrl);
        remoteUrl = sanitizeGitRemoteUrl(rawRemoteUrl);
      }
    }
  } catch {}

  const netGitCfg = isNetworkRemote ? ['-c', 'protocol.file.allow=never'] : [];
  const safeRepoName = path.basename(repoDir);
  const hasRemote = Boolean(!blockedUnc && remoteName && remoteUrl);

  let ahead = hasRemote ? null : 0;
  let behind = hasRemote ? null : 0;
  let comparisonAvailable = !hasRemote;
  if (hasRemote) {
    // Offline mode: never execute `git fetch` (ignore fetchRemote).
    try {
      const targetRef = branch && branch !== 'HEAD' ? `${remoteName}/${branch}` : '@{u}';
      const counts = await execGit(['rev-list', '--left-right', '--count', `HEAD...${targetRef}`], repoDir, 5000, OFFLINE_GIT_FLAGS, OFFLINE_GIT_ENV);
      const parts = counts.split(/\s+/).map((x) => parseInt(x, 10));
      if (Number.isInteger(parts[0]) && Number.isInteger(parts[1])) {
        ahead = parts[0];
        behind = parts[1];
        comparisonAvailable = true;
      }
    } catch {}
  }

  return {
    isGitRepo: true,
    repoDir,
    repoPath: safeRepoName,
    branch,
    commit,
    dirty,
    remoteName,
    remoteUrl,
    hasRemote,
    noRemote: !hasRemote,
    comparisonAvailable,
    ahead,
    behind,
    netGitCfg,
    blockedUnc,
  };
}

export const CORE_RELOAD_PATH_RE = /^(?:sidecars\/|src\/|installer\/|cdp\.js$)/;
export const EXTRA_CORE_RELOAD_PATH_RE =
  /^(?:package\.json$|vendor\/[^/]+\/sidecars\/|vendor\/.+\.mjs$)/;

export function isCoreDaemonReloadPath(relPath) {
  const norm = String(relPath || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
  return Boolean(norm && (CORE_RELOAD_PATH_RE.test(norm) || EXTRA_CORE_RELOAD_PATH_RE.test(norm)));
}

function getChannelIdsSig(cdpMod) {
  if (!Array.isArray(cdpMod?.CHANNEL_REGISTRY) || cdpMod.CHANNEL_REGISTRY.length === 0) return '';
  return cdpMod.CHANNEL_REGISTRY
    .map((c) => String(c?.id || '').trim())
    .filter(Boolean)
    .sort()
    .join(',');
}

export async function executeGitPullHotReload(_upd, _gitState, actionName = 'pull') {
  return {
    ok: false,
    action: actionName,
    updated: false,
    error: 'git_network_disabled_offline',
    message: 'Remote git sync is disabled in offline mode',
  };
}

export function getUpdateChannelSetting(upd, cfgOverride = null) {
  try {
    const cfg = cfgOverride || upd.getCdp()?.readConfig?.();
    return cfg?.updateChannel === 'beta' ? 'beta' : 'stable';
  } catch {
    return 'stable';
  }
}

export function syncUpdateServiceChannel(upd, cfgOverride = null) {
  const ch = getUpdateChannelSetting(upd, cfgOverride);
  let changed = false;
  if (typeof upd.updateService?.setChannel === 'function') {
    changed = Boolean(upd.updateService.setChannel(ch));
  } else if (upd.updateService && typeof upd.updateService === 'object' && upd.updateService.channel !== ch) {
    upd.updateService.channel = ch;
    changed = true;
  }
  if (changed) {
    upd._lastUpdateState = null;
  }
  return { channel: ch, changed };
}

export function extractExplicitUpdateChannel(rawInput) {
  if (!rawInput || typeof rawInput !== 'object') return null;
  const candidates = [
    rawInput.channel,
    rawInput.updateChannel,
    rawInput.version && typeof rawInput.version === 'object' ? rawInput.version.channel : undefined,
    rawInput.version && typeof rawInput.version === 'object' ? rawInput.version.updateChannel : undefined,
    rawInput.input && typeof rawInput.input === 'object' ? rawInput.input.channel : undefined,
    rawInput.input && typeof rawInput.input === 'object' ? rawInput.input.updateChannel : undefined,
    rawInput.payload && typeof rawInput.payload === 'object' ? rawInput.payload.channel : undefined,
    rawInput.payload && typeof rawInput.payload === 'object' ? rawInput.payload.updateChannel : undefined,
  ];
  for (const c of candidates) {
    if (c === 'stable' || c === 'beta') return c;
  }
  return null;
}

export function buildCombinedUpdateStatus(
  upd,
  { relState = null, gitState = null, action = 'update-status', channelOverride = null } = {}
) {
  const cdp = upd.getCdp();
  const currentVersion = cdp?.PLUGIN_VERSION || upd.updateService?.currentVersion || PKG_VERSION;
  const rel = relState || upd.updateService?.getStatus?.() || {};
  const autoUpdate = getAutoUpdateSetting(upd);
  const explicitChannel = channelOverride === 'beta' || channelOverride === 'stable' ? channelOverride : null;
  const updateChannel = explicitChannel || getUpdateChannelSetting(upd);
  const channel = explicitChannel || (rel.channel === 'beta' || rel.channel === 'stable' ? rel.channel : updateChannel);
  const isGitRemote = Boolean(gitState?.hasRemote);
  const isPrerelease = isGitRemote ? false : Boolean(rel.isPrerelease);
  const gitHasUpdate = Boolean(isGitRemote && gitState.behind > 0);
  const relHasUpdate = Boolean(rel.hasUpdate);
  const hasUpdate = gitHasUpdate || relHasUpdate;
  const mode = isGitRemote ? 'git' : rel.mode || (process.platform === 'win32' ? 'installer' : 'manual');
  const hotReloadCapable = isGitRemote ? true : Boolean(rel.hotReloadCapable);
  const manualRequired = isGitRemote ? false : Boolean(rel.manualRequired);
  return {
    ok: true, disabled: true, offline: true, action, channel, updateChannel, isPrerelease: false, currentVersion,
    latestVersion: currentVersion, latestTag: null,
    hasUpdate: false, autoUpdate, mode: 'offline', hotReloadCapable: false, manualRequired: false,
    releaseUrl: '', downloadUrl: null,
    checkedAt: rel.checkedAt || null,
    applying: false, lastError: null,
    isGitRepo: Boolean(gitState?.isGitRepo), hasRemote: isGitRemote,
    behind: Number(gitState?.behind || 0),
    branch: gitState?.branch || 'standalone', commit: gitState?.commit || currentVersion,
  };
}

export async function runUpdateCheck(upd, { manual = false, channel = null } = {}) {
  const explicitChannel = channel === 'beta' || channel === 'stable' ? channel : null;
  const { channel: activeChannel } = explicitChannel
    ? syncUpdateServiceChannel(upd, { updateChannel: explicitChannel })
    : syncUpdateServiceChannel(upd);
  const cdp = upd.getCdp();
  const currentVersion = cdp?.PLUGIN_VERSION || upd.updateService?.currentVersion || PKG_VERSION;
  const out = {
    ok: true,
    disabled: true,
    offline: true,
    action: manual ? 'check-update' : 'update-status',
    channel: activeChannel,
    updateChannel: activeChannel,
    isPrerelease: false,
    currentVersion,
    latestVersion: currentVersion,
    latestTag: null,
    hasUpdate: false,
    autoUpdate: getAutoUpdateSetting(upd),
    mode: 'offline',
    hotReloadCapable: false,
    manualRequired: false,
    releaseUrl: '',
    downloadUrl: null,
    checkedAt: Date.now(),
    applying: false,
    lastError: null,
    isGitRepo: false,
    hasRemote: false,
    behind: 0,
    branch: 'standalone',
    commit: currentVersion,
  };
  upd._lastUpdateState = out;
  return out;
}

export async function executeRepoAction(upd, rawInput = {}, secondArg = undefined) {
  if (typeof rawInput === 'string') {
    const extra =
      secondArg && typeof secondArg === 'object' && !Array.isArray(secondArg)
        ? secondArg
        : typeof secondArg === 'string'
          ? { version: secondArg }
          : {};
    rawInput = { ...extra, action: rawInput };
  }
  if (
    rawInput?.action === 'storage-health' ||
    rawInput?.action === 'storage-detail' ||
    rawInput?.action === 'prepare-archive' ||
    rawInput?.action === 'prepare-restore' ||
    rawInput?.action === 'archive-and-restart'
  ) {
    return upd.handleStorageAction(rawInput.action, rawInput?._testOverrides || null, rawInput);
  }
  if (rawInput?.action === 'restore-archive') {
    return upd.handleRestoreArchiveAction(rawInput, rawInput?._testOverrides || null);
  }
  if (rawInput?.action === 'storage-snooze' || rawInput?.action === 'storage-guard-snooze') {
    return upd.handleStorageSnoozeAction(rawInput);
  }
  if (rawInput?.action === 'storage-auto-exit') {
    const enabled = rawInput?.autoArchiveOnExit === true || rawInput?.value === true || rawInput?.value === 'on';
    const updated = upd.updateConfigSetting('autoArchiveOnExit', enabled);
    if (updated) {
      upd.invalidateStorageHealthCache();
      await upd.invokeBroadcastConfigRefresh().catch(() => {});
    }
    return { ok: Boolean(updated), action: 'storage-auto-exit', autoArchiveOnExit: enabled };
  }
  if (
    rawInput?.action === 'gomemlimit-status' ||
    rawInput?.action === 'gomemlimit-set' ||
    rawInput?.action === 'gomemlimit-clear'
  ) {
    return upd.handleGoMemLimitAction(rawInput.action, rawInput);
  }
  if (rawInput?.action === 'uninstall') {
    return upd.handleUninstallAction(rawInput);
  }
  if (
    rawInput?.action === 'addons-list' ||
    rawInput?.action === 'addons-status' ||
    rawInput?.action === 'addons-install' ||
    rawInput?.action === 'addons-remove'
  ) {
    return upd.handleAddonsAction(rawInput.action, rawInput);
  }
  if (rawInput?.action === 'update-status') {
    const explicitChannel = extractExplicitUpdateChannel(rawInput);
    const { channel } = explicitChannel
      ? syncUpdateServiceChannel(upd, { updateChannel: explicitChannel })
      : syncUpdateServiceChannel(upd);
    const gitState = await upd.inspectGitRepoState({ fetchRemote: false });
    const relState = upd.updateService?.getStatus?.() || null;
    const baseState = buildCombinedUpdateStatus(upd, {
      relState,
      gitState,
      action: 'update-status',
      channelOverride: channel,
    });
    return { ...baseState, checking: false };
  }
  if (rawInput?.action === 'check-update') {
    const explicitChannel = extractExplicitUpdateChannel(rawInput);
    const res = await upd.runUpdateCheck({
      force: false,
      manual: Boolean(rawInput?.manual),
      allowAutoApply: false,
      channel: explicitChannel,
    });
    return { ...res, action: 'check-update', disabled: true, offline: true, releaseUrl: '' };
  }
  if (rawInput?.action === 'apply-update') {
    const explicitChannel = extractExplicitUpdateChannel(rawInput);
    const { channel } = explicitChannel
      ? syncUpdateServiceChannel(upd, { updateChannel: explicitChannel })
      : syncUpdateServiceChannel(upd);
    const cdp = upd.getCdp();
    return {
      ok: false,
      applied: false,
      disabled: true,
      offline: true,
      action: 'apply-update',
      channel,
      currentVersion: cdp?.PLUGIN_VERSION || upd.updateService?.currentVersion || PKG_VERSION,
      releaseUrl: '',
      error: 'updates_disabled_offline',
    };
  }

  const cdp = upd.getCdp();
  const action = rawInput?.action === 'pull' || rawInput?.action === 'sync' ? 'pull' : 'status';
  if (action === 'pull') {
    return {
      ok: false,
      action: 'pull',
      updated: false,
      disabled: true,
      offline: true,
      releaseUrl: '',
      error: 'git_network_disabled_offline',
      message: 'Remote git sync is disabled in offline mode',
    };
  }
  const gitState = await upd.inspectGitRepoState({ fetchRemote: false });
  if (!gitState.isGitRepo) {
    const version = cdp?.PLUGIN_VERSION || PKG_VERSION;
    return {
      ok: true, action, isGitRepo: false, repoPath: path.basename(upd.rootDir), branch: 'standalone',
      commit: version, shortHash: version, dirty: false, remoteUrl: '',
      hasRemote: false, noRemote: true, ahead: 0, behind: 0, hasUpdates: false, upToDate: true, updated: false,
      releaseUrl: '', version, message: 'Installed standalone plugin (no linked Git repository)',
    };
  }
  const base = { action, isGitRepo: true, repoPath: gitState.repoPath, branch: gitState.branch, commit: gitState.commit, shortHash: gitState.commit, dirty: gitState.dirty };
  if (gitState.blockedUnc) {
    return { ok: false, ...base, error: 'Remote UNC Git paths are blocked', message: 'Remote UNC Git paths are blocked' };
  }
  if (!gitState.hasRemote) {
    return {
      ok: true, ...base, remoteName: '', remoteUrl: '', hasRemote: false, noRemote: true,
      ahead: 0, behind: 0, hasUpdates: false, upToDate: true, updated: false,
      releaseUrl: '', version: cdp?.PLUGIN_VERSION || PKG_VERSION, message: 'Local Git repository (no remote configured)',
    };
  }
  if (!gitState.comparisonAvailable) {
    return {
      ok: true, ...base, remoteName: gitState.remoteName, remoteUrl: gitState.remoteUrl,
      hasRemote: true, noRemote: false, comparisonAvailable: false,
      ahead: null, behind: null, hasUpdates: false, upToDate: false, updated: false,
      reason: 'local_comparison_unavailable',
      releaseUrl: '', version: cdp?.PLUGIN_VERSION || PKG_VERSION,
      message: 'Local tracking comparison unavailable in offline mode',
    };
  }
  return {
    ok: true, ...base, remoteName: gitState.remoteName, remoteUrl: gitState.remoteUrl,
    hasRemote: true, noRemote: false, comparisonAvailable: true,
    ahead: gitState.ahead, behind: gitState.behind,
    hasUpdates: gitState.behind > 0, upToDate: gitState.behind === 0, updated: false,
    releaseUrl: '', version: cdp?.PLUGIN_VERSION || PKG_VERSION,
    message: gitState.behind > 0 ? `${gitState.behind} commit(s) available from ${gitState.remoteName}` : 'Already up to date',
  };
}
