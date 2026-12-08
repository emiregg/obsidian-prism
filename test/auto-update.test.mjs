import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import {
  UpdateService,
  GITHUB_REPO,
  LATEST_RELEASE_API,
  RELEASES_LIST_API,
  RELEASES_PAGE_URL,
  TRUSTED_RELEASE_HOSTS,
  compareSemver,
  isTrustedReleaseAssetUrl,
  normalizeUpdateChannel,
  parseSha256Sums,
} from '../sidecars/daemon/update-service.mjs';
import { PrismDaemon } from '../sidecars/daemon/main.mjs';
import { isCoreDaemonReloadPath } from '../src/daemon/repo-update-coordinator.mjs';
import { computeCoreEsmSignature } from '../src/daemon/update-storage-subsystem.mjs';
import { collectNativePluginEntries } from '../scripts/build-common.mjs';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(__filename), '..');

const cdp = require(path.join(ROOT, 'cdp.js'));
const settingsPanel = require(path.join(ROOT, 'settings-panel.js'));
const i18nLocales = require(path.join(ROOT, 'i18n-locales.js'));
const i18nCore = require(path.join(ROOT, 'i18n-core.js'));

function makeTempDir(prefix = 'prism-upd-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMockDom() {
  const makeEl = (tag) => {
    const attrs = new Map();
    const children = [];
    const listeners = new Map();
    const classSet = new Set();
    let _text = '';
    const el = {
      tagName: String(tag || 'div').toUpperCase(),
      style: {},
      children,
      parentElement: null,
      hidden: false,
      disabled: false,
      checked: false,
      files: [],
      value: '',
      get id() { return attrs.get('id') || ''; },
      set id(v) { attrs.set('id', String(v)); },
      get className() { return [...classSet].join(' '); },
      set className(v) {
        classSet.clear();
        for (const c of String(v || '').split(/\s+/).filter(Boolean)) classSet.add(c);
      },
      classList: {
        contains: (c) => classSet.has(c),
        add: (...cs) => cs.forEach((c) => classSet.add(c)),
        remove: (...cs) => cs.forEach((c) => classSet.delete(c)),
      },
      get isConnected() {
        let cur = el;
        while (cur) {
          if (cur === doc.documentElement) return true;
          cur = cur.parentElement;
        }
        return false;
      },
      get textContent() {
        if (children.length === 0) return _text;
        return _text + children.map((c) => c.textContent).join('');
      },
      set textContent(v) {
        _text = String(v ?? '');
        children.length = 0;
      },
      set innerHTML(_v) { children.length = 0; },
      setAttribute(k, v) {
        attrs.set(k, String(v));
        if (k === 'hidden') el.hidden = true;
      },
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      hasAttribute: (k) => attrs.has(k),
      removeAttribute(k) {
        attrs.delete(k);
        if (k === 'hidden') el.hidden = false;
      },
      toggleAttribute(k, f) {
        if (f === true) attrs.set(k, '');
        else if (f === false) attrs.delete(k);
        else if (attrs.has(k)) attrs.delete(k);
        else attrs.set(k, '');
      },
      appendChild(c) {
        c.parentElement = el;
        children.push(c);
        return c;
      },
      remove() {
        if (el.parentElement) {
          const i = el.parentElement.children.indexOf(el);
          if (i >= 0) el.parentElement.children.splice(i, 1);
          el.parentElement = null;
        }
      },
      closest(sel) {
        let cur = el;
        while (cur) {
          if (matches(cur, sel)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      querySelectorAll(sel) {
        const out = [];
        const walk = (n) => {
          for (const c of n.children) {
            if (matches(c, sel)) out.push(c);
            walk(c);
          }
        };
        walk(el);
        return out;
      },
      querySelector: (sel) => el.querySelectorAll(sel)[0] || null,
      addEventListener(t, fn) {
        if (!listeners.has(t)) listeners.set(t, []);
        listeners.get(t).push(fn);
      },
      click() {
        for (const fn of listeners.get('click') || []) fn({ stopPropagation() {}, preventDefault() {} });
      },
    };
    return el;
  };
  const matches = (el, selList) =>
    selList.split(',').some((raw) => {
      const s = raw.trim();
      if (!s) return false;
      if (s.startsWith('#')) return el.id === s.slice(1);
      let rest = s;
      const tm = rest.match(/^[a-zA-Z0-9-]+/);
      if (tm) {
        if (el.tagName !== tm[0].toUpperCase()) return false;
        rest = rest.slice(tm[0].length);
      }
      for (const m of rest.matchAll(/\.([a-zA-Z0-9_-]+)/g)) {
        if (!el.classList.contains(m[1])) return false;
      }
      for (const m of rest.matchAll(/\[([^\]=]+)(?:="([^"]*)")?\]/g)) {
        if (!el.hasAttribute(m[1])) return false;
        if (m[2] !== undefined && el.getAttribute(m[1]) !== m[2]) return false;
      }
      return true;
    });

  const doc = {
    documentElement: null,
    head: null,
    body: null,
    createElement: (t) => makeEl(t),
    getElementById: (id) => doc.documentElement.querySelector('#' + id),
    querySelectorAll: (s) => doc.documentElement.querySelectorAll(s),
    querySelector: (s) => doc.documentElement.querySelector(s),
  };
  doc.documentElement = makeEl('html');
  doc.head = makeEl('head');
  doc.body = makeEl('body');
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);
  return doc;
}

test('compareSemver handles v-prefix, prereleases, build metadata, and invalid inputs', () => {
  assert.equal(compareSemver('v1.0.3', '1.0.4'), -1);
  assert.equal(compareSemver('1.0.4', 'v1.0.3'), 1);
  assert.equal(compareSemver('v1.0.3', '1.0.3'), 0);
  assert.equal(compareSemver('1.10.0', '1.2.9'), 1);
  assert.equal(compareSemver('1.0.4-alpha.1', '1.0.4'), -1);
  assert.equal(compareSemver('1.0.4', '1.0.4-rc.1'), 1);
  assert.equal(compareSemver('1.0.4-alpha.1', '1.0.4-alpha.2'), -1);
  assert.equal(compareSemver('1.0.4-1', '1.0.4-alpha'), -1);
  assert.equal(compareSemver('1.0.4+build.99', '1.0.4+build.1'), 0);
  assert.equal(compareSemver('invalid', '1.0.3'), 0);
  assert.equal(compareSemver('1.0', '1.0.3'), 0);
  assert.equal(compareSemver('', '1.0.3'), 0);
  assert.equal(compareSemver(null, '1.0.3'), 0);
});

test('isTrustedReleaseAssetUrl & UpdateService fail closed offline with empty upstream host allowlist', async () => {
  assert.equal(GITHUB_REPO, '');
  assert.equal(LATEST_RELEASE_API, '');
  assert.equal(RELEASES_LIST_API, '');
  assert.equal(RELEASES_PAGE_URL, '');
  assert.deepEqual(TRUSTED_RELEASE_HOSTS, []);

  // All remote release URLs (including former upstream RMvdesi GitHub URLs and untrusted hosts) are rejected offline
  for (const url of [
    'https://api.github.com/repos/RMvdesi/obsidian-prism/releases/latest',
    'https://github.com/RMvdesi/obsidian-prism/releases/download/v1.0.4/obsidian-prism-installer.exe',
    'https://objects.githubusercontent.com/github-production-release-asset/123',
    'https://release-assets.githubusercontent.com/abc',
    'https://github-releases.githubusercontent.com/xyz',
    'http://github.com/RMvdesi/obsidian-prism',
    'https://evil.com/installer.exe',
    'https://sub.github.com/file',
    'https://127.0.0.1/file',
    'https://169.254.169.254/latest',
    'https://user:pass@github.com/file',
    'https://github.com:8443/file',
    'file:///C:/Windows/System32/calc.exe',
  ]) {
    assert.equal(isTrustedReleaseAssetUrl(url), false, `Expected URL rejected offline: ${url}`);
  }

  let fetchCalls = 0;
  const svc = new UpdateService({
    fetchFn: async () => {
      fetchCalls += 1;
      return { ok: true, status: 200, json: async () => ({}) };
    },
  });
  await assert.rejects(() => svc._trustedFetch('https://api.github.com/repos/RMvdesi/obsidian-prism/releases/latest'), /updates_disabled_offline/);
  const chk = await svc.checkForUpdates({ force: true });
  assert.equal(chk.ok, true);
  assert.equal(chk.disabled, true);
  assert.equal(chk.offline, true);
  assert.equal(chk.hasUpdate, false);
  assert.equal(fetchCalls, 0);
});

test('parseSha256Sums parses valid lines, UpdateService applyReleaseUpdate fails closed offline, and _cleanupStaleTempDirs cleans stale dirs', async () => {
  const hashA = 'a'.repeat(64);
  const hashB = 'B'.repeat(64);
  const sums = parseSha256Sums([
    '# release checksums',
    `${hashA}  artifacts/windows-installer/obsidian-prism-installer.exe`,
    `${hashB} *./Obsidian-Prism-macOS-universal.dmg`,
    'bad-line-ignored',
  ].join('\n'));
  assert.equal(sums.get('obsidian-prism-installer.exe'), hashA);
  assert.equal(sums.get('Obsidian-Prism-macOS-universal.dmg'), 'b'.repeat(64));

  const tmpRoot = makeTempDir('prism-upd-sha-');
  try {
    let fetchCalls = 0;
    let spawnCalls = 0;
    const svc = new UpdateService({
      platform: 'win32',
      currentVersion: '1.0.3',
      tmpRoot,
      spawnFn: () => {
        spawnCalls += 1;
        return { unref: () => {} };
      },
      fetchFn: async () => {
        fetchCalls += 1;
        return { ok: true, status: 200, json: async () => ({}) };
      },
    });

    const applyRes = await svc.applyReleaseUpdate({ confirm: true, auto: false });
    assert.equal(applyRes.ok, false);
    assert.equal(applyRes.applied, false);
    assert.equal(applyRes.error, 'updates_disabled_offline');
    assert.equal(fetchCalls, 0);
    assert.equal(spawnCalls, 0);

    // _selectReleaseAssets rejects all remote URLs offline and returns empty releaseUrl
    const selWrongRepo = svc._selectReleaseAssets({
      html_url: 'https://github.com/evil/other/releases/tag/v1.0.6',
      assets: [
        { name: 'obsidian-prism-installer.exe', browser_download_url: 'https://github.com/evil/other/releases/download/v1.0.6/obsidian-prism-installer.exe' },
        { name: 'SHA256SUMS.txt', browser_download_url: 'https://github.com/evil/other/releases/download/v1.0.6/SHA256SUMS.txt' },
      ],
    });
    assert.equal(selWrongRepo.downloadUrl, null);
    assert.equal(selWrongRepo.shaAsset, null);
    assert.equal(selWrongRepo.releaseUrl, '');

    const cleanRoot = makeTempDir('prism-upd-clean-');
    try {
      const staleDir = path.join(cleanRoot, 'ag-prism-upd-stale');
      const freshDir = path.join(cleanRoot, 'ag-prism-upd-fresh');
      const otherDir = path.join(cleanRoot, 'unrelated-dir');
      fs.mkdirSync(staleDir);
      fs.mkdirSync(freshDir);
      fs.mkdirSync(otherDir);
      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
      fs.utimesSync(staleDir, twoHoursAgo, twoHoursAgo);
      const svcClean = new UpdateService({ tmpRoot: cleanRoot });
      const cleaned = await svcClean._cleanupStaleTempDirs();
      assert.equal(cleaned, 1);
      assert.equal(fs.existsSync(staleDir), false, 'Stale ag-prism-upd-* dir >1h must be cleaned');
      assert.equal(fs.existsSync(freshDir), true, 'Fresh ag-prism-upd-* dir must be kept');
      assert.equal(fs.existsSync(otherDir), true, 'Unrelated dir must be kept');
    } finally {
      fs.rmSync(cleanRoot, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('UpdateService returns deterministic offline-disabled status with zero network fetches across platforms', async () => {
  let fetchCount = 0;
  const svcMac = new UpdateService({
    platform: 'darwin',
    currentVersion: '1.0.3',
    fetchFn: async () => {
      fetchCount += 1;
      return { ok: true, status: 200, json: async () => ({}) };
    },
  });

  const [r1, r2] = await Promise.all([svcMac.checkForUpdates(), svcMac.checkForUpdates({ force: true })]);
  assert.equal(fetchCount, 0);
  assert.equal(r1.ok, true);
  assert.equal(r1.disabled, true);
  assert.equal(r1.offline, true);
  assert.equal(r1.hasUpdate, false);
  assert.equal(r1.releaseUrl, '');
  assert.equal(r2.disabled, true);
  assert.equal(r2.hasUpdate, false);

  const macApply = await svcMac.applyReleaseUpdate({ confirm: true, auto: false });
  assert.equal(macApply.ok, false);
  assert.equal(macApply.applied, false);
  assert.equal(macApply.error, 'updates_disabled_offline');
  assert.equal(fetchCount, 0);
});

test('PrismDaemon disables auto-update & remote git sync offline, forwards REPO_BINDING flags, and packaging includes update-service.mjs', async () => {
  const workDir = makeTempDir('prism-daemon-upd-');
  try {
    // 1. Verify packaging manifest includes sidecars/daemon/update-service.mjs
    const entries = collectNativePluginEntries(null);
    assert.ok(
      entries.some((e) => e.name === 'native-plugin/sidecars/daemon/update-service.mjs'),
      'Installer payload must include native-plugin/sidecars/daemon/update-service.mjs'
    );

    // 2. Standalone daemon always runs offline-disabled update checks & apply-update
    const pluginDir = path.join(workDir, 'plugin');
    fs.mkdirSync(pluginDir, { recursive: true });
    for (const f of ['cdp.js', 'style.css', 'ui-runtime.js']) {
      fs.copyFileSync(path.join(ROOT, f), path.join(pluginDir, f));
    }
    for (const f of cdp.SYNC_ROOT_FILES) {
      const src = path.join(ROOT, f);
      if (fs.existsSync(src)) {
        fs.mkdirSync(path.dirname(path.join(pluginDir, f)), { recursive: true });
        fs.copyFileSync(src, path.join(pluginDir, f));
      }
    }
    if (fs.existsSync(path.join(ROOT, 'assets'))) {
      fs.cpSync(path.join(ROOT, 'assets'), path.join(pluginDir, 'assets'), { recursive: true });
    }
    if (fs.existsSync(path.join(ROOT, 'src'))) {
      fs.cpSync(path.join(ROOT, 'src'), path.join(pluginDir, 'src'), { recursive: true });
    }
    if (fs.existsSync(path.join(ROOT, 'vendor'))) {
      fs.cpSync(path.join(ROOT, 'vendor'), path.join(pluginDir, 'vendor'), { recursive: true });
    }

    let applyCalls = 0;
    const fakeUpdateSvc = {
      currentVersion: '1.0.3',
      applying: false,
      getStatus() {
        return {
          ok: true,
          disabled: true,
          offline: true,
          currentVersion: '1.0.3',
          latestVersion: '1.0.3',
          latestTag: null,
          hasUpdate: false,
          mode: 'offline',
          releaseUrl: '',
          downloadUrl: null,
          checkedAt: null,
          lastError: null,
        };
      },
      async checkForUpdates() {
        return this.getStatus();
      },
      async applyReleaseUpdate() {
        applyCalls += 1;
        return { ok: false, applied: false, error: 'updates_disabled_offline' };
      },
    };

    const daemon = new PrismDaemon({
      rootDir: pluginDir,
      silent: true,
      enableAutoUpdateTimer: false,
      _testUpdateService: fakeUpdateSvc,
    });

    assert.equal(daemon.cdp.DEFAULT_CONFIG.autoUpdate, 'off');
    const st0 = await daemon.executeRepoAction({ action: 'update-status' });
    assert.equal(st0.ok, true);
    assert.equal(st0.disabled, true);
    assert.equal(st0.offline, true);
    assert.equal(st0.autoUpdate, 'off');
    assert.equal(st0.releaseUrl, '');

    // Background check never applies even if autoUpdate is toggled in config
    const bgOff = await daemon.runUpdateCheck({ force: true, allowAutoApply: true });
    assert.equal(bgOff.disabled, true);
    assert.equal(bgOff.hasUpdate, false);
    assert.equal(applyCalls, 0);

    daemon.updateConfigSetting('autoUpdate', 'on');
    const bgOn = await daemon.runUpdateCheck({ force: true, allowAutoApply: true });
    assert.equal(bgOn.disabled, true);
    assert.equal(bgOn.hasUpdate, false);
    assert.equal(applyCalls, 0, 'Offline mode must never auto-apply updates');

    // Manual apply-update RPC always fails closed offline
    const manualApply = await daemon.executeRepoAction({ action: 'apply-update', confirm: true });
    assert.equal(manualApply.ok, false);
    assert.equal(manualApply.applied, false);
    assert.equal(manualApply.disabled, true);
    assert.equal(manualApply.offline, true);
    assert.equal(manualApply.error, 'updates_disabled_offline');

    // 3. Git repo actions (check-update, apply-update, pull) fail closed offline without fetching/pulling remote
    const gitDaemon = new PrismDaemon({
      rootDir: pluginDir,
      gitRepoDir: workDir,
      silent: true,
      enableAutoUpdateTimer: false,
      _testUpdateService: fakeUpdateSvc,
    });
    const gitChk = await gitDaemon.executeRepoAction({ action: 'check-update' });
    assert.equal(gitChk.ok, true);
    assert.equal(gitChk.disabled, true);
    assert.equal(gitChk.offline, true);
    assert.equal(gitChk.hasUpdate, false);

    const gitApply = await gitDaemon.executeRepoAction({ action: 'apply-update', confirm: true });
    assert.equal(gitApply.ok, false);
    assert.equal(gitApply.error, 'updates_disabled_offline');

    const gitPull = await gitDaemon.executeRepoAction({ action: 'pull' });
    assert.equal(gitPull.ok, false);
    assert.equal(gitPull.error, 'git_network_disabled_offline');

    // Verify REPO_BINDING forwards top-level force and manual flags
    const receivedRepoActions = [];
    const origExec = daemon.executeRepoAction.bind(daemon);
    daemon.executeRepoAction = async (inp) => {
      receivedRepoActions.push(inp);
      return { ok: true };
    };
    const fakeSession = { send: async () => {} };
    const fakeEntry = {
      session: fakeSession,
      mainFrameId: 'f1',
      hasFrameTree: true,
      sidebarHostVerified: true,
      contextFrames: new Map([[1, { isDefault: true, type: 'default', frameId: 'f1' }]]),
    };
    await daemon.handleBindingCall(fakeEntry, {
      name: '__agPrismRepoCall',
      payload: JSON.stringify({ id: 7, action: 'check-update', force: true, manual: true }),
      executionContextId: 1,
    });
    assert.equal(receivedRepoActions.length, 1);
    assert.equal(receivedRepoActions[0].force, true);
    assert.equal(receivedRepoActions[0].manual, true);
    daemon.executeRepoAction = origExec;
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('settings-panel & 5-language i18n render autoUpdate(off default), update controls, hard-reload hint, and keep bundle < 690 KiB / <= 704,000 B', async () => {
  const requiredKeys = [
    'setAutoUpdateTitle',
    'setAutoUpdateDesc',
    'updCheckBtn',
    'updApplyBtn',
    'updUpToDate',
    'updAvailTpl',
    'updUpdating',
    'updHotDone',
    'updManualHint',
    'updHotNote',
  ];
  for (const lang of ['zh-CN', 'zh-TW', 'yue', 'en', 'ja']) {
    const ui = i18nLocales.getUiStrings(lang);
    for (const k of requiredKeys) {
      assert.ok(typeof ui[k] === 'string' && ui[k].trim().length > 0, `Missing i18n key ${k} for ${lang}`);
    }
  }

  assert.equal(cdp.DEFAULT_CONFIG.autoUpdate, 'off');
  assert.equal(settingsPanel.PRISM_SETTINGS_SCHEMA.autoUpdate.default, 'off');
  assert.deepEqual(settingsPanel.PRISM_SETTINGS_SCHEMA.autoUpdate.allowed, ['on', 'off']);

  // Renderer bundle budget + zero renderer-side GitHub API calls
  const expr = cdp.buildInjectExpression(cdp.DEFAULT_CONFIG);
  const bytes = Buffer.byteLength(expr, 'utf8');
  assert.ok(bytes < 690 * 1024, `Bundle must stay < 706,560 B (690 KiB), got ${bytes} B`);
  assert.ok(bytes <= 704000, `Bundle must stay <= 704,000 B, got ${bytes} B`);
  const ghApiRe = new RegExp(['api', 'github', 'com'].join('\\.'), 'i');
  assert.equal(ghApiRe.test(expr), false, 'Renderer bundle must NEVER reference api.github.com');
  assert.ok(fs.statSync(path.join(ROOT, 'pulse-vial-bridge.js')).size < 36864);

  // Mock DOM mount test for Windows hot-reload flow and macOS manual link flow
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevStorage = globalThis.localStorage;
  const doc = makeMockDom();
  const dialog = doc.createElement('div');
  dialog.setAttribute('role', 'dialog');
  const panel = doc.createElement('div');
  const h2 = doc.createElement('h2');
  h2.textContent = 'Appearance';
  const anchor = doc.createElement('div');
  anchor.className = 'space-y-2';
  panel.appendChild(h2);
  panel.appendChild(anchor);
  dialog.appendChild(panel);
  doc.body.appendChild(dialog);

  const storageMap = new Map();
  const storage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => storageMap.set(k, String(v)),
    removeItem: (k) => storageMap.delete(k),
  };

  let mode = 'win';
  const bridgeCalls = [];
  const win = {
    document: doc,
    localStorage: storage,
    __agPrismRepoBridge: (payload) => {
      bridgeCalls.push(payload);
      if (payload.action === 'update-status' || payload.action === 'check-update') {
        if (mode === 'mac') {
          return {
            ok: true,
            currentVersion: '1.0.3',
            latestVersion: '1.0.4',
            hasUpdate: true,
            manualRequired: true,
            mode: 'manual',
            downloadUrl: 'https://github.com/RMvdesi/obsidian-prism/releases/download/v1.0.4/Obsidian-Prism-macOS-universal.dmg',
            releaseUrl: 'https://github.com/RMvdesi/obsidian-prism/releases/tag/v1.0.4',
          };
        }
        return {
          ok: true,
          currentVersion: '1.0.3',
          latestVersion: '1.0.4',
          hasUpdate: true,
          manualRequired: false,
          hotReloadCapable: true,
          mode: 'installer',
        };
      }
      if (payload.action === 'apply-update') {
        return { ok: true, applied: true, hotReloadExpected: true, needsHardReloadHint: true };
      }
      return { ok: true };
    },
  };

  globalThis.document = doc;
  globalThis.window = win;
  globalThis.localStorage = storage;

  const state = settingsPanel.getDefaultSettingsPatch();
  try {
    settingsPanel.mountOrSyncSettingsSection({
      version: '1.0.3',
      getLang: () => state.language,
      uiText: (l) => i18nLocales.getUiStrings(l),
      isZh: () => true,
      i18nCore,
      formatSettingsSummary: () => 'summary',
      resolveSettingRowActiveValue: (k) => state[k],
      isSettingButtonMatch: (_k, valJson, cur) => JSON.parse(valJson) === cur,
      saveSetting: (k, v) => { state[k] = v; },
      saveSettingsBatch: (p) => Object.assign(state, p),
      getThoughtTranslateMode: () => state.thoughtTranslate,
      handledGroupClicks: new WeakSet(),
      runSettingsGroupGlide: () => {},
      runGuardedMut: (fn) => fn(),
    });

    await new Promise((r) => setTimeout(r, 15));
    const sec = doc.getElementById(settingsPanel.SETTINGS_SEC_ID);
    const badge = sec.querySelector('[data-ag-cs-update-badge="1"]');
    const checkBtn = sec.querySelector('[data-ag-cs-update-check="1"]');
    const applyBtn = sec.querySelector('[data-ag-cs-update-apply="1"]');
    const noteEl = sec.querySelector('[data-ag-cs-update-note="1"]');
    const autoOffBtn = sec.querySelectorAll('button[data-ag-cs-key="autoUpdate"]').find((b) => b.getAttribute('data-ag-cs-val') === '"off"');

    assert.equal(autoOffBtn.getAttribute('aria-pressed'), 'true', 'autoUpdate must default to off in UI');
    assert.equal(bridgeCalls.some((c) => c.action === 'update-status'), false, 'Mount must not silently probe update-status');
    assert.equal(badge.hidden, true, 'Update badge stays hidden until user explicitly checks');
    assert.ok(noteEl.textContent.includes('Ctrl+R'), 'Update note must mention Ctrl+R / Cmd+R hard reload hint');

    // Explicit click on Check Update triggers check-update RPC and updates controls
    checkBtn.click();
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(bridgeCalls.some((c) => c.action === 'check-update'));
    assert.equal(badge.hidden, false, 'Update badge lights up after explicit check-update response');
    assert.equal(applyBtn.hidden, false, 'Hot-reload update button shows when response indicates installer mode');

    applyBtn.click();
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(bridgeCalls.some((c) => c.action === 'apply-update' && c.confirm === true));

    // Switch to macOS manual mode and click Check Update -> upstream RMvdesi GitHub link is blocked by isSafeGhUrl
    mode = 'mac';
    checkBtn.click();
    await new Promise((r) => setTimeout(r, 15));
    const macLink = sec.querySelector('[data-ag-cs-update-link="1"]');
    assert.equal(macLink, null, 'Upstream RMvdesi GitHub download link must be blocked in offline fork');
    assert.equal(applyBtn.hidden, true);
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
    if (prevStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevStorage;
  }
});

test('dual update channels (stable / beta): normalization, offline-disabled status, PrismDaemon channel sync & release.yml --prerelease', async () => {
  assert.equal(normalizeUpdateChannel('beta'), 'beta');
  assert.equal(normalizeUpdateChannel('stable'), 'stable');
  assert.equal(normalizeUpdateChannel('invalid'), 'stable');

  let fetchCalls = 0;
  const mockFetch = async () => {
    fetchCalls += 1;
    return { ok: true, status: 200, json: async () => ({}) };
  };

  const svc = new UpdateService({
    platform: 'win32',
    currentVersion: '1.0.6',
    channel: 'stable',
    fetchFn: mockFetch,
  });
  assert.equal(svc.getStatus().channel, 'stable');
  assert.equal(svc.getStatus().disabled, true);
  assert.equal(svc.getStatus().offline, true);

  const st1 = await svc.checkForUpdates({ force: true });
  assert.equal(st1.ok, true);
  assert.equal(st1.channel, 'stable');
  assert.equal(st1.disabled, true);
  assert.equal(st1.hasUpdate, false);
  assert.equal(fetchCalls, 0);

  assert.equal(svc.setChannel('beta'), true);
  assert.equal(svc.getStatus().checkedAt, null, 'setChannel must invalidate cached check result');
  const betaRes = await svc.checkForUpdates({ force: true, manual: true });
  assert.equal(betaRes.ok, true);
  assert.equal(betaRes.channel, 'beta');
  assert.equal(betaRes.disabled, true);
  assert.equal(betaRes.hasUpdate, false);
  assert.equal(fetchCalls, 0);

  // PrismDaemon wires config.updateChannel into UpdateService & executeRepoAction / broadcastConfigRefresh (strictly offline)
  const workDir = makeTempDir('prism-upd-channel-daemon-');
  const pluginDir = path.join(workDir, 'plugin');
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.writeFileSync(
    path.join(pluginDir, 'cdp.js'),
    "let ch='stable';module.exports={PLUGIN_VERSION:'1.0.6',DEFAULT_CONFIG:{autoUpdate:'off',updateChannel:'stable'},readConfig:()=>({autoUpdate:'off',updateChannel:global.__testUpdCh||ch,omniModule:'off'}),validateConfigEntry:()=>true,buildInjectExpression:()=>'(()=>{})()',buildConfigRefreshExpression:()=>'(()=>({refreshed:true}))()'};\n",
    'utf8'
  );
  global.__testUpdCh = 'stable';
  try {
    const dSvc = new UpdateService({
      platform: 'win32',
      currentVersion: '1.0.6',
      fetchFn: mockFetch,
    });
    const daemon = new PrismDaemon({
      rootDir: pluginDir,
      silent: true,
      enableAutoUpdateTimer: false,
      _testUpdateService: dSvc,
    });

    const sInit = await daemon.executeRepoAction({ action: 'check-update' });
    assert.equal(sInit.channel, 'stable');
    assert.equal(sInit.updateChannel, 'stable');
    assert.equal(sInit.disabled, true);
    assert.equal(sInit.hasUpdate, false);

    global.__testUpdCh = 'beta';
    await daemon.broadcastConfigRefresh();
    const sBeta = await daemon.executeRepoAction({ action: 'check-update' });
    assert.equal(sBeta.channel, 'beta');
    assert.equal(sBeta.updateChannel, 'beta');
    assert.equal(sBeta.disabled, true);
    assert.equal(sBeta.hasUpdate, false);
    assert.equal(fetchCalls, 0);
  } finally {
    delete global.__testUpdCh;
    fs.rmSync(workDir, { recursive: true, force: true });
  }

  // Verify .github/workflows/release.yml attaches --prerelease for hyphenated tags & supports hyphenated CHANGELOG headers
  const wfYml = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8');
  assert.ok(wfYml.includes('[[ "${TAG_NAME#v}" == *-* ]]'), 'release.yml must detect prerelease hyphenated tags');
  assert.ok(wfYml.includes('--prerelease'), 'release.yml must pass --prerelease to gh release');
  assert.ok(wfYml.includes('index(trimmed, "## [" ver "]") == 1'), 'release.yml must extract exact hyphenated version headers from CHANGELOG.md');
});

test('UpdateService on linux stays strictly offline-disabled with zero fetches and empty releaseUrl', async () => {
  let fetchCalls = 0;
  const svcLinux = new UpdateService({
    platform: 'linux',
    currentVersion: '1.0.7',
    channel: 'beta',
    fetchFn: async () => {
      fetchCalls += 1;
      return { ok: true, status: 200, json: async () => [] };
    },
  });

  const st = await svcLinux.checkForUpdates({ force: true });
  assert.equal(st.ok, true);
  assert.equal(st.disabled, true);
  assert.equal(st.offline, true);
  assert.equal(st.hasUpdate, false);
  assert.equal(st.releaseUrl, '');
  assert.equal(st.downloadUrl, null);

  const applyRes = await svcLinux.applyReleaseUpdate({ confirm: true, auto: false });
  assert.equal(applyRes.ok, false);
  assert.equal(applyRes.applied, false);
  assert.equal(applyRes.error, 'updates_disabled_offline');
  assert.equal(fetchCalls, 0);
});

test('isCoreDaemonReloadPath matches daemon/src/vendor sidecar ESM paths and skips pure frontend files', () => {
  for (const p of [
    'src/daemon/index.mjs',
    'src/daemon/update-storage-subsystem.mjs',
    'src/channels/registry.cjs',
    'sidecars/daemon/main.mjs',
    'vendor/pulse-dashboard/sidecars/telemetry-server.mjs',
    'vendor/omni-viewer/omni-server.mjs',
    'vendor/thought-translator/proxy.mjs',
    'cdp.js',
    'package.json',
    'installer/win-installer.cjs',
    '.\\src\\daemon\\daemon-loop.mjs',
  ]) {
    assert.equal(isCoreDaemonReloadPath(p), true, `Expected core reload match for ${p}`);
  }
  for (const p of [
    'style.css',
    'ui-runtime.js',
    'home-studio-panel.js',
    'vendor/periodic-picker/ui.js',
    'docs/README.md',
    '',
  ]) {
    assert.equal(isCoreDaemonReloadPath(p), false, `Expected frontend-only skip for ${p}`);
  }
});

test('Hot-upgrade daemon auto-restart: frontend-only pull skips restart; core/sidecar pull, channel-set drift, and external disk ESM drift gracefully restart own ESM daemon only', async () => {
  const workDir = makeTempDir('prism-hot-restart-');
  const bareDir = path.join(workDir, 'remote.git');
  const seedDir = path.join(workDir, 'seed');
  const repoDir = path.join(workDir, 'repo');
  const pluginDir = path.join(workDir, 'plugin');

  const runGit = (cwd, args) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Prism Test',
        GIT_AUTHOR_EMAIL: 'test@prism.local',
        GIT_COMMITTER_NAME: 'Prism Test',
        GIT_COMMITTER_EMAIL: 'test@prism.local',
      },
    });

  const writeCdpStub = (dir, version, channelIds) => {
    const channelsCode = JSON.stringify(channelIds.map((id) => ({ id })));
    fs.writeFileSync(
      path.join(dir, 'cdp.js'),
      `module.exports = {
  PLUGIN_VERSION: ${JSON.stringify(version)},
  CHANNEL_REGISTRY: ${channelsCode},
  SYNC_ROOT_FILES: ['cdp.js', 'style.css', 'package.json'],
  SYNC_SUBDIRS: ['src', 'sidecars', 'vendor'],
  DEFAULT_CONFIG: { autoUpdate: 'off', updateChannel: 'stable' },
  readConfig: () => ({ autoUpdate: 'off', updateChannel: 'stable', omniModule: 'off' }),
  validateConfigEntry: () => true,
  buildInjectExpression: () => '(()=>{})()',
  buildConfigRefreshExpression: () => '(()=>({refreshed:true}))()',
};\n`,
      'utf8'
    );
  };

  try {
    fs.mkdirSync(bareDir, { recursive: true });
    fs.mkdirSync(seedDir, { recursive: true });
    fs.mkdirSync(pluginDir, { recursive: true });
    runGit(bareDir, ['init', '--bare', '-b', 'main']);

    // 初始化种子仓（包含 sidecars/daemon、src/daemon、vendor/pulse-dashboard/sidecars）
    runGit(seedDir, ['init', '-b', 'main']);
    fs.mkdirSync(path.join(seedDir, 'sidecars', 'daemon'), { recursive: true });
    fs.mkdirSync(path.join(seedDir, 'src', 'daemon'), { recursive: true });
    fs.mkdirSync(path.join(seedDir, 'vendor', 'pulse-dashboard', 'sidecars'), { recursive: true });
    fs.writeFileSync(path.join(seedDir, 'package.json'), JSON.stringify({ name: 'prism-stub', version: '1.0.7' }) + '\n', 'utf8');
    fs.writeFileSync(path.join(seedDir, 'style.css'), '/* v1 */\n', 'utf8');
    fs.writeFileSync(path.join(seedDir, 'sidecars', 'daemon', 'main.mjs'), '// stub entry v1\n', 'utf8');
    fs.writeFileSync(path.join(seedDir, 'src', 'daemon', 'loop.mjs'), 'export const rev = 1;\n', 'utf8');
    fs.writeFileSync(path.join(seedDir, 'vendor', 'pulse-dashboard', 'sidecars', 'telemetry-server.mjs'), 'export const t = 1;\n', 'utf8');
    writeCdpStub(seedDir, '1.0.7', ['main', 'homeStudio']);
    runGit(seedDir, ['add', '.']);
    runGit(seedDir, ['commit', '-m', 'init v1.0.7']);
    runGit(seedDir, ['remote', 'add', 'origin', bareDir]);
    runGit(seedDir, ['push', '-u', 'origin', 'main']);

    // 克隆出工作仓并初始化插件目录
    runGit(workDir, ['clone', bareDir, repoDir]);
    for (const rel of [
      'package.json',
      'cdp.js',
      'style.css',
      'sidecars/daemon/main.mjs',
      'src/daemon/loop.mjs',
      'vendor/pulse-dashboard/sidecars/telemetry-server.mjs',
    ]) {
      const dst = path.join(pluginDir, ...rel.split('/'));
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(path.join(repoDir, ...rel.split('/')), dst);
    }

    // 1) Remote git pull is disabled offline and never restarts daemon
    const events1 = [];
    const daemonCss = new PrismDaemon({
      rootDir: pluginDir,
      gitRepoDir: repoDir,
      silent: true,
      enableAutoUpdateTimer: false,
      enableStorageGuardTimer: false,
      _testRestartHooks: {
        allowInTest: true,
        delayMs: 5,
        argv: [process.execPath, path.join(pluginDir, 'sidecars', 'daemon', 'main.mjs'), '--root', pluginDir],
        execArgv: [],
        stop: async () => { events1.push('stop'); },
        spawn: (...a) => { events1.push(['spawn', a]); return { on() {}, unref() { events1.push('unref'); } }; },
        exit: (c) => { events1.push(['exit', c]); },
      },
    });
    const cssRes = await daemonCss.executeRepoAction({ action: 'pull' });
    assert.equal(cssRes.ok, false);
    assert.equal(cssRes.updated, false);
    assert.equal(cssRes.error, 'git_network_disabled_offline');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(events1.length, 0, 'Offline pull rejection must NOT restart daemon');

    // 2) Direct scheduleDaemonRestart enforces stop(skipAutoArchive) -> spawn(detached,windowsHide) -> unref -> exit(0) + dedup
    const order = [];
    let spawnCall = null;
    let stopArgs = null;
    const doneRestart = new Promise((resolve) => {
      const daemonCore = new PrismDaemon({
        rootDir: pluginDir,
        gitRepoDir: repoDir,
        silent: true,
        enableAutoUpdateTimer: false,
        enableStorageGuardTimer: false,
        _testRestartHooks: {
          allowInTest: true,
          delayMs: 10,
          execPath: 'C:\\Program Files\\Antigravity\\Antigravity.exe',
          argv: ['Antigravity.exe', path.join(pluginDir, 'sidecars', 'daemon', 'main.mjs'), '--root', pluginDir],
          execArgv: [],
          spawn: (cmd, args, opts) => {
            order.push('spawn');
            spawnCall = { cmd, args, opts };
            return {
              on() {},
              unref() { order.push('unref'); },
            };
          },
          exit: (code) => {
            order.push(`exit:${code}`);
            resolve();
          },
        },
      });
      daemonCore.stop = async (cleanDom, opts) => {
        order.push('stop');
        stopArgs = { cleanDom, opts };
      };
      const first = daemonCore.scheduleDaemonRestart({ reason: 'local-upgrade' });
      assert.equal(first.scheduled, true);
      const dup = daemonCore.scheduleDaemonRestart({ reason: 'duplicate' });
      assert.equal(dup.scheduled, true);
      assert.equal(dup.alreadyScheduled, true);
    });
    await doneRestart;
    assert.deepEqual(order, ['stop', 'spawn', 'unref', 'exit:0']);
    assert.deepEqual(stopArgs, { cleanDom: false, opts: { skipAutoArchive: true } });
    assert.equal(spawnCall.opts.detached, true);
    assert.equal(spawnCall.opts.stdio, 'ignore');
    assert.equal(spawnCall.opts.windowsHide, true);
    assert.equal(spawnCall.opts.env?.ELECTRON_RUN_AS_NODE, '1', 'Electron host execPath must preserve ELECTRON_RUN_AS_NODE=1');

    // 3) CHANNEL_REGISTRY 通道集漂移经 rebuildBundle -> handleCdpReloaded 自动触发重启
    const chEvents = [];
    const chDone = new Promise((resolve) => {
      const daemonCh = new PrismDaemon({
        rootDir: pluginDir,
        silent: true,
        enableAutoUpdateTimer: false,
        enableStorageGuardTimer: false,
        _testRestartHooks: {
          allowInTest: true,
          delayMs: 5,
          argv: [process.execPath, path.join(pluginDir, 'sidecars', 'daemon', 'main.mjs')],
          execArgv: [],
          stop: async () => { chEvents.push('stop'); },
          spawn: () => { chEvents.push('spawn'); return { on() {}, unref() {} }; },
          exit: (c) => { chEvents.push(`exit:${c}`); resolve(); },
        },
      });
      // 模拟外部新增 Ch14 通道并热重载 cdp.js
      writeCdpStub(pluginDir, '1.0.7', ['main', 'homeStudio', 'telemetry', 'extraChannel']);
      daemonCh.rebuildBundle({ forceReloadCdp: true });
    });
    await chDone;
    assert.deepEqual(chEvents, ['stop', 'spawn', 'exit:0']);

    // 4) 非 Git 外部覆写磁盘核心 ESM -> computeCoreEsmSignature 变化 + 稳定复核后重启（且抖动未稳时不提前重启）
    const sigBefore = computeCoreEsmSignature(pluginDir);
    assert.ok(sigBefore.length === 24);
    const driftEvents = [];
    const driftDone = new Promise((resolve) => {
      const daemonDrift = new PrismDaemon({
        rootDir: pluginDir,
        silent: true,
        enableAutoUpdateTimer: false,
        enableStorageGuardTimer: false,
        _testRestartHooks: {
          allowInTest: true,
          delayMs: 5,
          driftConfirmMs: 20,
          argv: [process.execPath, path.join(pluginDir, 'sidecars', 'daemon', 'main.mjs')],
          execArgv: [],
          stop: async () => { driftEvents.push('stop'); },
          spawn: () => { driftEvents.push('spawn'); return { on() {}, unref() {} }; },
          exit: (c) => { driftEvents.push(`exit:${c}`); resolve(); },
        },
      });
      // 模拟外部安装器覆写 src/daemon/loop.mjs
      fs.writeFileSync(path.join(pluginDir, 'src', 'daemon', 'loop.mjs'), 'export const rev = 999; // overwritten\n', 'utf8');
      const sigAfter = computeCoreEsmSignature(pluginDir);
      assert.notEqual(sigAfter, sigBefore);
      const chk = daemonDrift.checkCoreRuntimeDrift({ force: true });
      assert.equal(chk.drifted, true);
      assert.equal(chk.reason, 'core-esm-drift');
      assert.equal(chk.confirming, true);
    });
    await driftDone;
    assert.deepEqual(driftEvents, ['stop', 'spawn', 'exit:0']);

    // 5) spawn 抛异常时必须调用 exit(1) 交由宿主/Watcher 拉起新版
    let errExitCode = null;
    const errDone = new Promise((resolve) => {
      const daemonErr = new PrismDaemon({
        rootDir: pluginDir,
        silent: true,
        enableAutoUpdateTimer: false,
        enableStorageGuardTimer: false,
        _testRestartHooks: {
          allowInTest: true,
          delayMs: 5,
          argv: [process.execPath, path.join(pluginDir, 'sidecars', 'daemon', 'main.mjs')],
          execArgv: [],
          stop: async () => {},
          spawn: () => { throw new Error('EACCES'); },
          exit: (c) => { errExitCode = c; resolve(); },
        },
      });
      daemonErr.scheduleDaemonRestart({ reason: 'spawn-fail-test' });
    });
    await errDone;
    assert.equal(errExitCode, 1);

    // 6) 安全边界：--once 模式跳过；rootDir 外部入口路径拒绝重启
    const daemonOnce = new PrismDaemon({
      rootDir: pluginDir,
      silent: true,
      enableAutoUpdateTimer: false,
      enableStorageGuardTimer: false,
      _testRestartHooks: {
        allowInTest: true,
        argv: [process.execPath, path.join(pluginDir, 'sidecars', 'daemon', 'main.mjs'), '--once'],
      },
    });
    assert.equal(daemonOnce.scheduleDaemonRestart({ reason: 'once-test' }).skipped, 'once_mode');

    const outsideEntry = path.join(workDir, 'evil-entry.mjs');
    fs.writeFileSync(outsideEntry, '// outside\n', 'utf8');
    const daemonUnsafe = new PrismDaemon({
      rootDir: pluginDir,
      silent: true,
      enableAutoUpdateTimer: false,
      enableStorageGuardTimer: false,
      _testRestartHooks: {
        allowInTest: true,
        argv: [process.execPath, outsideEntry],
      },
    });
    assert.equal(daemonUnsafe.scheduleDaemonRestart({ reason: 'outside-test' }).skipped, 'unsafe_entrypoint');

    // 7) 四防静态红线：热更重启子系统严禁出现 taskkill / Stop-Process / SIGKILL
    const subSrc = fs.readFileSync(path.join(ROOT, 'src', 'daemon', 'update-storage-subsystem.mjs'), 'utf8');
    const coordSrc = fs.readFileSync(path.join(ROOT, 'src', 'daemon', 'repo-update-coordinator.mjs'), 'utf8');
    assert.equal(/taskkill|Stop-Process|SIGKILL/i.test(subSrc + '\n' + coordSrc), false);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
