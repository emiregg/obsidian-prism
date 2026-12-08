import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  AddonRegistry,
  GITHUB_REPO,
  TRUSTED_ADDON_HOSTS,
  isLabEnabled,
  isTrustedAddonUrl,
  isValidSemver,
  validateSafeRelativePath,
  validateAddonManifest,
  validateAddonsDir,
  resolveSafeAddonsDir,
} from '../sidecars/daemon/addon-registry.mjs';
import { PrismDaemon } from '../sidecars/daemon/main.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function mkTempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function sha256Hex(content) {
  return crypto.createHash('sha256').update(Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8')).digest('hex');
}

function makeMockResponse({ status = 200, headers = {}, body = '' } = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
  const hdrMap = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: {
      get: (name) => hdrMap.get(String(name).toLowerCase()) ?? null,
    },
    body: {
      getReader() {
        let sent = false;
        return {
          async read() {
            if (sent) return { done: true, value: undefined };
            sent = true;
            return { done: false, value: new Uint8Array(buf) };
          },
          async cancel() {},
          releaseLock() {},
        };
      },
      async cancel() {},
    },
    async arrayBuffer() {
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
    async text() {
      return buf.toString('utf8');
    },
  };
}

function createDirLink(targetDir, linkPath) {
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(targetDir, linkPath, linkType);
}

test('isTrustedAddonUrl fails closed for all remote hosts in hardened offline fork (empty allowlist)', () => {
  assert.equal(GITHUB_REPO, '');
  assert.deepEqual(TRUSTED_ADDON_HOSTS, []);

  // All remote URLs — including former upstream RMvdesi GitHub hosts and untrusted/SSRF URLs — must be rejected
  const blocked = [
    '',
    'https://github.com/RMvdesi/obsidian-prism/releases/download/v1.0.8/manifest.json',
    'https://raw.githubusercontent.com/RMvdesi/obsidian-prism/main/addons/demo/manifest.json',
    'https://api.github.com/repos/RMvdesi/obsidian-prism/releases/latest',
    'https://objects.githubusercontent.com/github-production-release-asset-123/asset.js?sig=abc',
    'https://release-assets.githubusercontent.com/asset/foo.js',
    'https://github-releases.githubusercontent.com/1234/demo.js',
    'http://github.com/RMvdesi/obsidian-prism/releases/download/v1.0.8/manifest.json',
    'file:///etc/passwd',
    'data:application/json,{}',
    'https://github.com:443/RMvdesi/obsidian-prism/releases/download/v1.0.8/manifest.json',
    'https://github.com:8443/RMvdesi/obsidian-prism/releases/download/v1.0.8/manifest.json',
    'https://objects.githubusercontent.com:443/asset.js',
    'https://user@github.com/RMvdesi/obsidian-prism/releases/download/v1.0.8/manifest.json',
    'https://user:pass@raw.githubusercontent.com/RMvdesi/obsidian-prism/main/a.json',
    'https://evil.example.com/RMvdesi/obsidian-prism/manifest.json',
    'https://github.com.evil.com/RMvdesi/obsidian-prism/manifest.json',
    'https://127.0.0.1/RMvdesi/obsidian-prism/manifest.json',
    'https://169.254.169.254/latest/meta-data/',
    'https://github.com/other-org/obsidian-prism/releases/download/v1/manifest.json',
    'https://github.com/RMvdesi/obsidian-prism-evil/releases/download/v1/manifest.json',
    'https://raw.githubusercontent.com/attacker/obsidian-prism/main/manifest.json',
    'https://api.github.com/repos/attacker/obsidian-prism/releases/latest',
    'https://github.com/RMvdesi/obsidian-prism/',
    'https://github.com/RMvdesi/obsidian-prism/../attacker/repo/manifest.json',
    'https://github.com/RMvdesi/obsidian-prism/%2e%2e/attacker/manifest.json',
    'https://raw.githubusercontent.com/RMvdesi/obsidian-prism/main/a%5cb.js',
    'https://objects.githubusercontent.com/a%00b.js',
  ];
  for (const url of blocked) {
    assert.equal(isTrustedAddonUrl(url), false, `Expected remote URL to be rejected offline: ${url}`);
  }
});

test('validateSafeRelativePath and validateAddonManifest block traversal, absolute paths, drives, backslashes, and bad schemas', () => {
  assert.equal(validateSafeRelativePath('index.js').ok, true);
  assert.equal(validateSafeRelativePath('lib/sub/worker.mjs').ok, true);

  const badRelPaths = [
    '',
    '../escape.js',
    'a/../b.js',
    './index.js',
    '/etc/passwd',
    '\\windows\\system32\\cmd.exe',
    'a\\b.js',
    'C:/temp/a.js',
    'C:rel.js',
    'file.js:ads',
    'bad\0name.js',
    'trailing-slash/',
    'trailing-dot.',
    'trailing-space ',
    'CON.js',
    'sub/NUL',
    'conversations_archive/hack.js',
    'prism-knowledge-space/hack.js',
    'antigravity-spark/hack.js',
    '.git/config',
    'manifest.json',
  ];
  for (const p of badRelPaths) {
    assert.equal(validateSafeRelativePath(p).ok, false, `Expected bad relative path rejected: ${JSON.stringify(p)}`);
  }

  assert.equal(isValidSemver('1.0.8'), true);
  assert.equal(isValidSemver('1.0.8-beta.2'), true);
  assert.equal(isValidSemver('1.0.8-'), false);
  assert.equal(isValidSemver('not-a-version'), false);

  const goodSha = sha256Hex('console.log(1);');
  const manifestUrl = 'https://raw.githubusercontent.com/RMvdesi/obsidian-prism/main/addons/sample/manifest.json';
  // Remote manifest file URLs fail closed because TRUSTED_ADDON_HOSTS is empty offline
  const blockedRemoteManifest = validateAddonManifest(
    {
      id: 'sample-addon',
      version: '1.2.3',
      entry: 'index.js',
      files: [{ path: 'index.js', sha256: goodSha }],
    },
    { manifestUrl }
  );
  assert.equal(blockedRemoteManifest.ok, false);
  assert.equal(blockedRemoteManifest.error, 'missing_file_url');
  const explicitRemoteManifest = validateAddonManifest(
    {
      id: 'sample-addon',
      version: '1.2.3',
      entry: 'index.js',
      files: [{ path: 'index.js', sha256: goodSha, url: 'https://raw.githubusercontent.com/RMvdesi/obsidian-prism/main/addons/sample/index.js' }],
    },
    { manifestUrl }
  );
  assert.equal(explicitRemoteManifest.ok, false);
  assert.equal(explicitRemoteManifest.error, 'untrusted_addon_url');

  // 非法 ID / 非法 SHA / entry 不在 files[] / 非白名单 file.url
  assert.equal(
    validateAddonManifest({ id: 'Bad_ID', version: '1.0.0', files: [{ path: 'a.js', sha256: goodSha }] }, { manifestUrl }).ok,
    false
  );
  assert.equal(
    validateAddonManifest({ id: 'a', version: '1.0.0', files: [{ path: 'a.js', sha256: goodSha }] }, { manifestUrl }).ok,
    false
  );
  assert.equal(
    validateAddonManifest({ id: 'valid-id', version: '1.0.0', files: [{ path: 'a.js', sha256: 'short' }] }, { manifestUrl }).ok,
    false
  );
  assert.equal(
    validateAddonManifest(
      { id: 'valid-id', version: '1.0.0', entry: 'missing.js', files: [{ path: 'a.js', sha256: goodSha }] },
      { manifestUrl }
    ).ok,
    false
  );
  assert.equal(
    validateAddonManifest(
      {
        id: 'valid-id',
        version: '1.0.0',
        files: [{ path: 'a.js', sha256: goodSha, url: 'https://evil.example.com/a.js' }],
      },
      { manifestUrl }
    ).ok,
    false
  );
});

test('AddonRegistry bundled periodic-picker status performs strictly 0 network calls and cannot be removed or overridden', async () => {
  const tmpDir = mkTempDir('prism-addon-bundled-');
  let fetchCalls = 0;
  try {
    const addonsDir = path.join(tmpDir, 'addons');
    const registry = new AddonRegistry({
      rootDir: ROOT,
      addonsDir,
      fetchFn: async () => {
        fetchCalls += 1;
        throw new Error('unexpected_network_call');
      },
    });

    const listRes = registry.listAddons();
    assert.equal(listRes.ok, true);
    assert.equal(fetchCalls, 0, 'listAddons must make 0 network requests');
    const periodic = listRes.addons.find((a) => a.id === 'periodic-picker');
    assert.ok(periodic, 'periodic-picker bundled declaration must be present');
    assert.equal(periodic.kind, 'bundled');
    assert.equal(periodic.entry, 'vendor/periodic-picker/periodic-picker.js');
    assert.equal(periodic.installed, true);
    assert.equal(periodic.available, true);
    assert.equal(periodic.removable, false);

    const statusRes = registry.getAddonStatus('periodic-picker');
    assert.equal(statusRes.ok, true);
    assert.equal(statusRes.addon.kind, 'bundled');
    assert.equal(statusRes.addon.installed, true);
    assert.equal(fetchCalls, 0, 'getAddonStatus must make 0 network requests');

    const missingRes = registry.getAddonStatus('uninstalled-demo');
    assert.equal(missingRes.ok, true);
    assert.equal(missingRes.addon.installed, false);
    assert.equal(fetchCalls, 0);

    // 禁止卸载 bundled 模块
    const rmBundled = registry.remove('periodic-picker');
    assert.equal(rmBundled.ok, false);
    assert.equal(rmBundled.error, 'cannot_remove_bundled_addon');

    // 未执行 install 时不得提前创建 addonsDir 污染磁盘
    assert.equal(fs.existsSync(addonsDir), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AddonRegistry remote install fails closed offline with 0 network calls while local listing/status/removal stay functional', async () => {
  const tmpDir = mkTempDir('prism-addon-install-');
  let fetchCalls = 0;
  try {
    const addonsDir = path.join(tmpDir, 'addons');
    const manifestUrl = 'https://github.com/RMvdesi/obsidian-prism/releases/download/v1.0.8/manifest.json';

    const registry = new AddonRegistry({
      rootDir: ROOT,
      addonsDir,
      fetchFn: async () => {
        fetchCalls += 1;
        return makeMockResponse({ status: 200, body: '{}' });
      },
    });

    // 1) Remote install is disabled offline with 0 network calls and 0 disk writes
    const res = await registry.install({ manifestUrl });
    assert.equal(res.ok, false);
    assert.equal(res.error, 'remote_addons_disabled_offline');
    assert.equal(fetchCalls, 0);
    assert.equal(fs.existsSync(addonsDir), false);

    // _trustedFetch also rejects unconditionally offline
    await assert.rejects(() => registry._trustedFetch(manifestUrl), /remote_addons_disabled_offline/);
    assert.equal(fetchCalls, 0);

    // 2) Locally installed non-bundled addon is discoverable and safely removable
    const installedDir = path.join(addonsDir, 'demo-pack');
    const localBody = 'export const hello = () => "local";\n';
    fs.mkdirSync(installedDir, { recursive: true });
    fs.writeFileSync(path.join(installedDir, 'index.js'), localBody, 'utf8');
    fs.writeFileSync(
      path.join(installedDir, 'manifest.json'),
      JSON.stringify({
        id: 'demo-pack',
        version: '1.0.0',
        entry: 'index.js',
        files: [{ path: 'index.js', sha256: sha256Hex(localBody) }],
      }),
      'utf8'
    );

    const status = registry.getAddonStatus('demo-pack');
    assert.equal(status.ok, true);
    assert.equal(status.addon.installed, true);
    assert.equal(status.addon.version, '1.0.0');

    const rmRes = registry.remove('demo-pack');
    assert.equal(rmRes.ok, true);
    assert.equal(rmRes.removed, true);
    assert.equal(fs.existsSync(installedDir), false);
    assert.equal(fetchCalls, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AddonRegistry blocks symlink/junction targets, redline addonsDir, and hijacked AG_PRISM_ADDONS_DIR', async () => {
  const tmpDir = mkTempDir('prism-addon-sym-');
  try {
    // 1) 红线目录与越权外部目录必须拒绝
    assert.equal(validateAddonsDir(path.join(tmpDir, 'conversations_archive', 'addons')).ok, false);
    assert.equal(validateAddonsDir(path.join(tmpDir, 'prism-knowledge-space', 'addons')).ok, false);
    assert.equal(validateAddonsDir(path.join(tmpDir, 'Antigravity-Spark', 'addons')).ok, false);
    assert.throws(
      () => new AddonRegistry({ rootDir: ROOT, addonsDir: path.join(tmpDir, 'conversations_archive', 'addons') }),
      /redline_addons_dir/
    );

    // 2) 非法 AG_PRISM_ADDONS_DIR 环境变量：resolveSafeAddonsDir 返回 null，constructor 拒绝采纳并回退默认安全路径
    const evilEnvDir = path.join(tmpDir, 'unrelated-folder');
    fs.mkdirSync(evilEnvDir, { recursive: true });
    assert.equal(resolveSafeAddonsDir({ env: { AG_PRISM_ADDONS_DIR: evilEnvDir } }), null);
    const validEnvDir = path.join(tmpDir, 'obsidian-prism', 'addons');
    assert.equal(resolveSafeAddonsDir({ env: { AG_PRISM_ADDONS_DIR: validEnvDir } }), path.resolve(validEnvDir));

    const regWithBadEnv = new AddonRegistry({
      rootDir: ROOT,
      homeDir: tmpDir,
      env: { AG_PRISM_ADDONS_DIR: evilEnvDir },
    });
    assert.equal(regWithBadEnv._rejectedEnvAddonsDir, true);
    assert.notEqual(regWithBadEnv.addonsDir, path.resolve(evilEnvDir));

    // 3) symlink / junction 目标在 install 与 remove 时均 100% 拒绝且不触碰外部目录
    const addonsDir = path.join(tmpDir, 'safe-addons');
    const outsideVictim = path.join(tmpDir, 'outside-victim');
    fs.mkdirSync(addonsDir, { recursive: true });
    fs.mkdirSync(outsideVictim, { recursive: true });
    const victimFile = path.join(outsideVictim, 'precious.txt');
    fs.writeFileSync(victimFile, 'do-not-touch', 'utf8');

    const symAddonTarget = path.join(addonsDir, 'linked-addon');
    createDirLink(outsideVictim, symAddonTarget);

    const payload = 'export const x = 1;\n';
    const manifestUrl = 'https://raw.githubusercontent.com/RMvdesi/obsidian-prism/main/addons/linked-addon/manifest.json';
    const fileUrl = 'https://raw.githubusercontent.com/RMvdesi/obsidian-prism/main/addons/linked-addon/index.js';
    const registry = new AddonRegistry({
      rootDir: ROOT,
      addonsDir,
      fetchFn: async (url) => {
        if (url === manifestUrl) {
          return makeMockResponse({
            status: 200,
            body: JSON.stringify({
              id: 'linked-addon',
              version: '1.0.0',
              files: [{ path: 'index.js', url: fileUrl, sha256: sha256Hex(payload) }],
            }),
          });
        }
        return makeMockResponse({ status: 200, body: payload });
      },
    });

    const installOverLink = await registry.install({ manifestUrl });
    assert.equal(installOverLink.ok, false);
    assert.equal(installOverLink.error, 'remote_addons_disabled_offline');
    assert.equal(fs.readFileSync(victimFile, 'utf8'), 'do-not-touch');
    assert.equal(fs.existsSync(path.join(outsideVictim, 'index.js')), false);

    const removeLink = registry.remove('linked-addon');
    assert.equal(removeLink.ok, false);
    assert.equal(removeLink.error, 'refused_symlink_target');
    assert.equal(fs.readFileSync(victimFile, 'utf8'), 'do-not-touch');

    // listAddons 也必须忽略 symlink 目录
    const listed = registry.listAddons();
    assert.equal(listed.addons.some((a) => a.id === 'linked-addon'), false);

    // 4) 拒绝非合法 addonId 路径穿越删除
    assert.equal(registry.remove('../outside-victim').ok, false);
    assert.equal(fs.readFileSync(victimFile, 'utf8'), 'do-not-touch');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PrismDaemon executeRepoAction gates addons-* behind OBSIDIAN_PRISM_ADDONS_LAB=1 (Fail-Closed by default)', async () => {
  const tmpDir = mkTempDir('prism-addon-daemon-');
  const prevLab = process.env.OBSIDIAN_PRISM_ADDONS_LAB;
  let fetchCalls = 0;
  try {
    const addonsDir = path.join(tmpDir, 'addons');
    const codeBody = 'export const ok = true;\n';
    const manifestUrl = 'https://raw.githubusercontent.com/RMvdesi/obsidian-prism/main/addons/lab-mod/manifest.json';
    const codeUrl = 'https://raw.githubusercontent.com/RMvdesi/obsidian-prism/main/addons/lab-mod/mod.js';

    const registry = new AddonRegistry({
      rootDir: ROOT,
      addonsDir,
      fetchFn: async (url) => {
        fetchCalls += 1;
        if (url === manifestUrl) {
          return makeMockResponse({
            status: 200,
            body: JSON.stringify({
              id: 'lab-mod',
              version: '1.0.0',
              files: [{ path: 'mod.js', url: codeUrl, sha256: sha256Hex(codeBody) }],
            }),
          });
        }
        return makeMockResponse({ status: 200, body: codeBody });
      },
    });

    const daemon = new PrismDaemon({
      rootDir: ROOT,
      _testAddonRegistry: registry,
      enableAutoUpdateTimer: false,
      enableStorageGuardTimer: false,
      silent: true,
    });

    // 1) 未开启或非严格 '1' 时全部 Fail-Closed
    for (const val of [undefined, '', '0', 'true', '1 ']) {
      if (val === undefined) delete process.env.OBSIDIAN_PRISM_ADDONS_LAB;
      else process.env.OBSIDIAN_PRISM_ADDONS_LAB = val;
      assert.equal(isLabEnabled(), false);

      for (const action of ['addons-list', 'addons-status', 'addons-install', 'addons-remove']) {
        const denied = await daemon.executeRepoAction({ action, id: 'periodic-picker', manifestUrl });
        assert.equal(denied.ok, false);
        assert.equal(denied.action, action);
        assert.equal(denied.error, 'addons_lab_disabled');
      }
    }
    assert.equal(fetchCalls, 0, 'Lab-disabled calls must never trigger network access');

    // 2) 开启 OBSIDIAN_PRISM_ADDONS_LAB === '1' 后正常暴露受控调试接口
    process.env.OBSIDIAN_PRISM_ADDONS_LAB = '1';
    assert.equal(isLabEnabled(), true);

    const listRes = await daemon.executeRepoAction({ action: 'addons-list' });
    assert.equal(listRes.ok, true);
    assert.equal(listRes.labEnabled, true);
    assert.equal(listRes.addons.some((a) => a.id === 'periodic-picker' && a.kind === 'bundled'), true);
    assert.equal(fetchCalls, 0);

    const statusRes = await daemon.executeRepoAction({ action: 'addons-status', id: 'periodic-picker' });
    assert.equal(statusRes.ok, true);
    assert.equal(statusRes.addon.id, 'periodic-picker');
    assert.equal(statusRes.addon.installed, true);
    assert.equal(fetchCalls, 0);

    const instRes = await daemon.executeRepoAction({ action: 'addons-install', manifestUrl });
    assert.equal(instRes.ok, false);
    assert.equal(instRes.error, 'remote_addons_disabled_offline');
    assert.equal(fetchCalls, 0);

    // Locally present non-bundled addon can still be removed via lab action
    const localLabDir = path.join(addonsDir, 'lab-mod');
    fs.mkdirSync(localLabDir, { recursive: true });
    fs.writeFileSync(path.join(localLabDir, 'mod.js'), codeBody, 'utf8');
    fs.writeFileSync(path.join(localLabDir, 'manifest.json'), JSON.stringify({ id: 'lab-mod', version: '1.0.0', entry: 'mod.js' }), 'utf8');

    const rmRes = await daemon.executeRepoAction({ action: 'addons-remove', id: 'lab-mod' });
    assert.equal(rmRes.ok, true);
    assert.equal(rmRes.removed, true);
    assert.equal(fs.existsSync(localLabDir), false);
  } finally {
    if (prevLab === undefined) delete process.env.OBSIDIAN_PRISM_ADDONS_LAB;
    else process.env.OBSIDIAN_PRISM_ADDONS_LAB = prevLab;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
