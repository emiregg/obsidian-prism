// Hardened-fork security & privacy suite: strict loopback-only outbound guard,
// 100% offline updaters/DLC/addons/repo sync, Obsidian Vault + user-blocked path
// isolation across all 4 file-access subsystems, and privacy-first defaults.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

import { isStrictLoopbackOnly, verifyOutboundUrlSafety } from '../src/security/net-guard.mjs';
import { isInsideObsidianVaultSync, isUserBlockedPathSync, isBlockedPrivatePathSync } from '../src/security/path-guard.mjs';
import { createProxyFetch } from '../sidecars/daemon/proxy-fetch.mjs';
import { fetchPinnedDirect } from '../sidecars/daemon/proxy-fetch-transport.mjs';
import { MachineTranslateClient } from '../vendor/thought-translator/machine-translate-client.mjs';
import {
  UpdateService, TRUSTED_RELEASE_HOSTS, GITHUB_REPO as UPDATE_GITHUB_REPO,
  LATEST_RELEASE_API, RELEASES_LIST_API,
} from '../sidecars/daemon/update-service.mjs';
import { AddonRegistry, TRUSTED_ADDON_HOSTS, GITHUB_REPO as ADDON_GITHUB_REPO } from '../sidecars/daemon/addon-registry.mjs';
import { createDlcManagerService, TRUSTED_DLC_HOSTS, DLC_MANIFEST_URL } from '../src/daemon/dlc-manager-service.mjs';
import { safeTrustedFetch } from '../src/dlc/dlc-zip.mjs';
import { executeRepoAction, inspectGitRepoState } from '../src/daemon/repo-update-coordinator.mjs';
import { OmniServer, isSensitiveFilePath } from '../vendor/omni-viewer/omni-server.mjs';
import { isSensitiveInlineDiffPath } from '../src/daemon/inline-diff-filter.mjs';
import { readSafeInlineDiff } from '../src/daemon/inline-diff-service.mjs';
import { validateWallpaperMediaPath } from '../vendor/wallpaper/media-security.mjs';
import { SidebarStudioService } from '../vendor/sidebar-studio/sidebar-service.mjs';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..');
const { DEFAULT_CONFIG } = require(path.join(ROOT, 'src', 'config', 'schema.cjs'));

const TINY_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x60, 0x00, 0x00, 0x00,
  0x02, 0x00, 0x01, 0xe5, 0x27, 0xde, 0xfc, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

function makeTmp(prefix = 'ag-prism-sec-fork-') {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

test('1. Strict loopback-only outbound guard defaults true and blocks external URLs while permitting loopback', async () => {
  const prevAllow = process.env.OBSIDIAN_PRISM_ALLOW_REMOTE_OUTBOUND;
  delete process.env.OBSIDIAN_PRISM_ALLOW_REMOTE_OUTBOUND;
  let server = null;
  try {
    assert.equal(isStrictLoopbackOnly(), true);

    const blockedUrls = [
      'https://api.openai.com/v1/chat/completions',
      'https://example.com/data',
      'http://203.0.113.10/collect',
    ];
    for (const u of blockedUrls) {
      await assert.rejects(() => verifyOutboundUrlSafety(u), /offline loopback-only/i);
    }

    const ok127 = await verifyOutboundUrlSafety('http://127.0.0.1:11434/v1/models');
    assert.equal(ok127.ok, true);
    assert.equal(ok127.loopback, true);
    const okLocal = await verifyOutboundUrlSafety('http://localhost:1234/v1/chat/completions');
    assert.equal(okLocal.ok, true);
    assert.equal(okLocal.loopback, true);

    let directCalls = 0;
    const pf = createProxyFetch({
      env: {},
      directFetchFn: async (url) => { directCalls += 1; return { ok: true, status: 200, url }; },
    });
    for (const u of blockedUrls) {
      await assert.rejects(() => pf(u), /offline_loopback_only/);
    }
    assert.equal(directCalls, 0);
    assert.equal((await pf('http://127.0.0.1:11434/ping')).ok, true);
    assert.equal((await pf('http://localhost:11434/ping')).ok, true);
    assert.equal(directCalls, 2);

    for (const u of blockedUrls) {
      await assert.rejects(() => fetchPinnedDirect(u, {}, '203.0.113.10'), /offline_loopback_only/);
    }
    await assert.rejects(() => fetchPinnedDirect('http://localhost:8080/x', {}, '203.0.113.10'), /offline_loopback_only/);

    server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('loopback-ok');
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address();
    const pinnedRes = await fetchPinnedDirect(`http://127.0.0.1:${port}/health`, { method: 'GET' }, '127.0.0.1');
    assert.equal(pinnedRes.ok, true);
    assert.equal(await pinnedRes.text(), 'loopback-ok');

    let mtCalls = 0;
    const mt = new MachineTranslateClient({
      sendRequest: async () => { mtCalls += 1; throw new Error('should_never_fetch'); },
    });
    await assert.rejects(() => mt.translateBatch('Hello world', 'zh-CN'), /offline_loopback_only/);
    const diag = await mt.diagnose();
    assert.equal(diag.ok, false);
    assert.equal(diag.reason, 'offline_loopback_only');
    assert.equal(mtCalls, 0);
    mt.dispose();
  } finally {
    if (server) await new Promise((r) => server.close(r));
    if (prevAllow === undefined) delete process.env.OBSIDIAN_PRISM_ALLOW_REMOTE_OUTBOUND;
    else process.env.OBSIDIAN_PRISM_ALLOW_REMOTE_OUTBOUND = prevAllow;
  }
});

test('2. Updaters, AddonRegistry, DlcManagerService, safeTrustedFetch & repo-update-coordinator are 100% offline', async () => {
  const tmp = makeTmp('ag-prism-sec-offline-');
  let fetchCount = 0;
  const failFetch = async () => { fetchCount += 1; throw new Error('unexpected_network_fetch'); };

  try {
    assert.deepEqual(TRUSTED_RELEASE_HOSTS, []);
    assert.deepEqual(TRUSTED_ADDON_HOSTS, []);
    assert.deepEqual(TRUSTED_DLC_HOSTS, []);
    assert.equal(UPDATE_GITHUB_REPO, '');
    assert.equal(LATEST_RELEASE_API, '');
    assert.equal(RELEASES_LIST_API, '');
    assert.equal(ADDON_GITHUB_REPO, '');
    assert.equal(DLC_MANIFEST_URL, '');

    const updSvc = new UpdateService({ currentVersion: '1.0.9', fetchFn: failFetch });
    const chk = await updSvc.checkForUpdates({ channel: 'beta' });
    assert.equal(chk.ok, true);
    assert.equal(chk.offline, true);
    assert.equal(chk.disabled, true);
    assert.equal(chk.hasUpdate, false);
    const app = await updSvc.applyReleaseUpdate();
    assert.equal(app.ok, false);
    assert.equal(app.applied, false);
    assert.equal(app.error, 'updates_disabled_offline');

    const addons = new AddonRegistry({ addonsDir: path.join(tmp, 'addons'), fetchFn: failFetch });
    const addInst = await addons.install('demo-addon');
    assert.equal(addInst.ok, false);
    assert.equal(addInst.error, 'remote_addons_disabled_offline');

    const dlcSvc = createDlcManagerService({ baseDir: tmp, dlcDir: path.join(tmp, 'dlc'), fetchFn: failFetch });
    const dlcSt = await dlcSvc.getDlcState({ showDownloadableContent: true });
    assert.equal(dlcSt.ok, true);
    assert.equal(dlcSt.offline, true);
    assert.equal(dlcSt.remoteFetched, false);
    assert.equal(dlcSt.showDownloadableContent, false);
    const dlcInst = await dlcSvc.installRemotePack('wallpaper-scene-engine', { fetchFn: failFetch });
    assert.equal(dlcInst.ok, false);
    assert.equal(dlcInst.error, 'remote_dlc_disabled_offline');
    await assert.rejects(
      () => safeTrustedFetch('https://github.com/example/repo/releases/download/v1/pack.zip', { fetchFn: failFetch }),
      /remote_dlc_disabled_offline/
    );

    // Exercise REAL inspectGitRepoState against a real temp git repo with a loopback HTTP remote
    const gitRepoDir = path.join(tmp, 'local-repo');
    fs.mkdirSync(gitRepoDir, { recursive: true });
    let gitRemoteHits = 0;
    const gitHttpServer = http.createServer((_req, res) => {
      gitRemoteHits += 1;
      res.writeHead(200);
      res.end();
    });
    await new Promise((r) => gitHttpServer.listen(0, '127.0.0.1', r));
    const gitPort = gitHttpServer.address().port;
    try {
      const gitEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@local',
        GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@local',
      };
      execFileSync('git', ['init', '-b', 'main'], { cwd: gitRepoDir, env: gitEnv, stdio: 'ignore' });
      fs.writeFileSync(path.join(gitRepoDir, 'README.md'), 'offline-fork\n', 'utf8');
      execFileSync('git', ['add', 'README.md'], { cwd: gitRepoDir, env: gitEnv, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: gitRepoDir, env: gitEnv, stdio: 'ignore' });
      execFileSync('git', ['remote', 'add', 'origin', `http://127.0.0.1:${gitPort}/repo.git`], { cwd: gitRepoDir, env: gitEnv, stdio: 'ignore' });

      const realUpd = {
        rootDir: gitRepoDir,
        updateService: updSvc,
        getCdp: () => ({ PLUGIN_VERSION: '1.0.9', readConfig: () => ({ ...DEFAULT_CONFIG }) }),
        resolveGitRepoDir: () => gitRepoDir,
        inspectGitRepoState: (opts) => inspectGitRepoState(realUpd, opts),
        runUpdateCheck: async () => updSvc.checkForUpdates({ channel: 'stable' }),
      };

      const inspected = await inspectGitRepoState(realUpd, { fetchRemote: true });
      assert.equal(inspected.isGitRepo, true);
      assert.equal(inspected.branch, 'main');
      assert.ok(inspected.commit && inspected.commit !== 'uncommitted');
      assert.equal(inspected.hasRemote, true);
      assert.equal(gitRemoteHits, 0, 'Real inspectGitRepoState must never contact remote even with fetchRemote=true');

      const stRes = await executeRepoAction(realUpd, { action: 'status' });
      assert.equal(stRes.ok, true);
      assert.equal(stRes.hasUpdates, false);
      assert.equal(gitRemoteHits, 0);

      const updSt = await executeRepoAction(realUpd, { action: 'update-status' });
      assert.equal(updSt.ok, true);
      assert.equal(updSt.offline, true);
      assert.equal(updSt.disabled, true);
      assert.equal(updSt.hasUpdate, false);

      const chkUpd = await executeRepoAction(realUpd, { action: 'check-update' });
      assert.equal(chkUpd.ok, true);
      assert.equal(chkUpd.offline, true);
      assert.equal(chkUpd.disabled, true);

      const applyUpd = await executeRepoAction(realUpd, { action: 'apply-update' });
      assert.equal(applyUpd.ok, false);
      assert.equal(applyUpd.offline, true);
      assert.equal(applyUpd.error, 'updates_disabled_offline');

      const pullRes = await executeRepoAction(realUpd, { action: 'pull' });
      assert.equal(pullRes.ok, false);
      assert.equal(pullRes.offline, true);
      assert.equal(pullRes.updated, false);
      assert.equal(pullRes.error, 'git_network_disabled_offline');
      assert.equal(gitRemoteHits, 0);
    } finally {
      await new Promise((r) => gitHttpServer.close(r));
    }

    assert.equal(fetchCount, 0, 'Offline services must perform strictly 0 external fetches');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('3. Obsidian Vault isolation blocks vault files and external symlinks across all 4 file-access subsystems', async () => {
  const tmp = makeTmp('ag-prism-sec-vault-');
  const vaultRoot = path.join(tmp, 'MyVault');
  const vaultNotes = path.join(vaultRoot, 'notes');
  const vaultAttachments = path.join(vaultRoot, 'attachments');
  const noteFile = path.join(vaultNotes, 'secret.md');
  const imgFile = path.join(vaultAttachments, 'pic.png');
  const outsideDir = path.join(tmp, 'outside');
  const symlinkNote = path.join(outsideDir, 'link-secret.md');
  const symlinkImg = path.join(outsideDir, 'link-pic.png');
  const symlinkDir = path.join(outsideDir, 'link-vault-dir');
  const safeFile = path.join(outsideDir, 'normal.md');

  try {
    fs.mkdirSync(path.join(vaultRoot, '.obsidian'), { recursive: true });
    fs.mkdirSync(vaultNotes, { recursive: true });
    fs.mkdirSync(vaultAttachments, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(noteFile, '# Top Secret Journal\nprivate thoughts\n', 'utf8');
    fs.writeFileSync(imgFile, TINY_PNG);
    fs.writeFileSync(safeFile, '# Public doc\n', 'utf8');
    fs.symlinkSync(noteFile, symlinkNote);
    fs.symlinkSync(imgFile, symlinkImg);
    fs.symlinkSync(vaultNotes, symlinkDir);

    // Layer 1 path-guard direct checks
    for (const p of [noteFile, imgFile, symlinkNote, symlinkImg, symlinkDir]) {
      assert.equal(isInsideObsidianVaultSync(p), true, `Expected vault block for ${path.basename(p)}`);
    }
    assert.equal(isInsideObsidianVaultSync(safeFile), false);
    assert.equal(isBlockedPrivatePathSync(noteFile).reason, 'obsidian_vault');
    assert.equal(isBlockedPrivatePathSync(symlinkNote).reason, 'obsidian_vault');

    // Subsystem A: omni-server (isSensitiveFilePath, resolvePath zero existence/size leak, revealInFolder)
    assert.equal(isSensitiveFilePath(noteFile), true);
    assert.equal(isSensitiveFilePath(symlinkNote), true);
    assert.equal(isSensitiveFilePath(safeFile), false);

    let omniRevealCalled = 0;
    const omni = new OmniServer({ execHooks: { revealInFolder: async () => { omniRevealCalled += 1; } } });
    for (const target of [noteFile, imgFile, symlinkNote, symlinkImg]) {
      const resolved = await omni.handleRpcAction('resolvePath', { rawPath: target });
      assert.equal(resolved.isSensitive, true, `omni resolvePath must flag ${path.basename(target)} sensitive`);
      assert.equal(resolved.exists, false, `omni resolvePath must not leak existence for ${path.basename(target)}`);
      assert.equal(resolved.size, 0, `omni resolvePath must not leak size for ${path.basename(target)}`);

      const revealed = await omni.handleRpcAction('revealInFolder', { path: target });
      assert.equal(revealed.ok, false);
      assert.equal(revealed.blocked, true);
    }
    assert.equal(omniRevealCalled, 0);
    // Verify the spy genuinely fires on an allowed file
    const safeReveal = await omni.handleRpcAction('revealInFolder', { path: safeFile });
    assert.equal(safeReveal.ok, true);
    assert.equal(omniRevealCalled, 1);

    // Subsystem B: inline-diff-filter & inline-diff-service
    assert.equal(isSensitiveInlineDiffPath(noteFile), true);
    assert.equal(isSensitiveInlineDiffPath(symlinkNote), true);
    assert.equal(isSensitiveInlineDiffPath(safeFile), false);
    for (const target of [noteFile, symlinkNote]) {
      const diffRes = await readSafeInlineDiff(pathToFileURL(target).href);
      assert.equal(diffRes.ok, false);
      assert.equal(diffRes.error, 'blocked_sensitive');
    }

    // Subsystem C: wallpaper/media-security
    for (const target of [imgFile, symlinkImg]) {
      assert.equal(validateWallpaperMediaPath(target).ok, false, `validateWallpaperMediaPath must block ${path.basename(target)}`);
    }

    // Subsystem D: sidebar-service revealFolder (use real `execFile` option and verify spy fires on allowed dir)
    let sbExecCalled = 0;
    const sbSvc = new SidebarStudioService({
      configDir: path.join(tmp, 'sb-cfg'),
      execFile: async () => { sbExecCalled += 1; return { stdout: '', stderr: '' }; },
    });
    for (const target of [vaultRoot, vaultNotes, symlinkDir]) {
      const rev = await sbSvc.revealFolder({ path: target });
      assert.equal(rev.ok, false);
      assert.equal(rev.blocked, true);
    }
    assert.equal(sbExecCalled, 0);
    const allowedSbRev = await sbSvc.revealFolder({ path: outsideDir });
    assert.equal(allowedSbRev.ok, true);
    assert.equal(sbExecCalled, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('4. User-configured AG_PRISM_BLOCKED_PATHS and blockedPaths block custom dirs on raw and symlink paths', async () => {
  const prevBlockedEnv = process.env.AG_PRISM_BLOCKED_PATHS;
  const tmp = makeTmp('ag-prism-sec-userblock-');
  const envSecretDir = path.join(tmp, 'finance-records');
  const cfgSecretDir = path.join(tmp, 'medical-records');
  const outsideDir = path.join(tmp, 'work');
  const envFile = path.join(envSecretDir, 'taxes.md');
  const envPng = path.join(envSecretDir, 'scan.png');
  const cfgFile = path.join(cfgSecretDir, 'lab.md');
  const linkToEnvFile = path.join(outsideDir, 'alias-taxes.md');
  const linkToEnvDir = path.join(outsideDir, 'alias-finance');
  const linkToCfgFile = path.join(outsideDir, 'alias-lab.md');
  const normalFile = path.join(outsideDir, 'ok.md');
  const fakeCfgPath = path.join(tmp, 'custom-prism-config.json');

  try {
    fs.mkdirSync(envSecretDir, { recursive: true });
    fs.mkdirSync(cfgSecretDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(envFile, 'sensitive tax data\n', 'utf8');
    fs.writeFileSync(envPng, TINY_PNG);
    fs.writeFileSync(cfgFile, 'sensitive medical data\n', 'utf8');
    fs.writeFileSync(normalFile, 'safe file\n', 'utf8');
    fs.symlinkSync(envFile, linkToEnvFile);
    fs.symlinkSync(envSecretDir, linkToEnvDir);
    fs.symlinkSync(cfgFile, linkToCfgFile);
    fs.writeFileSync(fakeCfgPath, JSON.stringify({ blockedPaths: [cfgSecretDir] }, null, 2), 'utf8');

    assert.equal(isUserBlockedPathSync(cfgFile, { configPath: fakeCfgPath }), true);
    assert.equal(isUserBlockedPathSync(linkToCfgFile, { configPath: fakeCfgPath }), true);
    assert.equal(isUserBlockedPathSync(normalFile, { configPath: fakeCfgPath }), false);
    assert.equal(isBlockedPrivatePathSync(cfgFile, { blockedPaths: [cfgSecretDir] }).reason, 'user_blocked');
    assert.equal(isBlockedPrivatePathSync(linkToCfgFile, { blockedPaths: [cfgSecretDir] }).reason, 'user_blocked');

    process.env.AG_PRISM_BLOCKED_PATHS = envSecretDir;
    assert.equal(isUserBlockedPathSync(envFile), true);
    assert.equal(isUserBlockedPathSync(linkToEnvFile), true);
    assert.equal(isSensitiveFilePath(envFile), true);
    assert.equal(isSensitiveFilePath(linkToEnvFile), true);
    assert.equal(isSensitiveInlineDiffPath(envFile), true);
    assert.equal(isSensitiveInlineDiffPath(linkToEnvFile), true);

    const diffBlocked = await readSafeInlineDiff(pathToFileURL(linkToEnvFile).href);
    assert.equal(diffBlocked.ok, false);
    assert.equal(diffBlocked.error, 'blocked_sensitive');
    assert.equal(validateWallpaperMediaPath(envPng).ok, false);

    let sbExecCalled = 0;
    const sbSvc = new SidebarStudioService({
      configDir: path.join(tmp, 'sb-cfg'),
      execFile: async () => { sbExecCalled += 1; return { stdout: '', stderr: '' }; },
    });
    for (const target of [envSecretDir, linkToEnvDir]) {
      const rev = await sbSvc.revealFolder({ path: target });
      assert.equal(rev.ok, false);
      assert.equal(rev.blocked, true);
    }
    assert.equal(sbExecCalled, 0);
    const allowedSbRev2 = await sbSvc.revealFolder({ path: outsideDir });
    assert.equal(allowedSbRev2.ok, true);
    assert.equal(sbExecCalled, 1);
  } finally {
    if (prevBlockedEnv === undefined) delete process.env.AG_PRISM_BLOCKED_PATHS;
    else process.env.AG_PRISM_BLOCKED_PATHS = prevBlockedEnv;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('5. Privacy-first defaults & zero external Google Fonts / remote CSS URLs', () => {
  assert.equal(DEFAULT_CONFIG.omniModule, 'off');
  assert.equal(DEFAULT_CONFIG.inlineDiff, 'off');
  assert.equal(DEFAULT_CONFIG.showDownloadableContent, false);
  assert.equal(DEFAULT_CONFIG.autoUpdate, 'off');
  assert.equal(DEFAULT_CONFIG.thoughtTranslate, 'off');
  assert.equal(DEFAULT_CONFIG.promptEnhancer, 'off');

  const wbDir = path.join(ROOT, 'workbench');
  const htmlFiles = fs.readdirSync(wbDir).filter((f) => f.endsWith('.html'));
  assert.ok(htmlFiles.length > 0, 'Expected HTML files in workbench/');
  for (const name of htmlFiles) {
    const html = fs.readFileSync(path.join(wbDir, name), 'utf8');
    assert.equal(/fonts\.googleapis\.com|fonts\.gstatic\.com/i.test(html), false, `${name} must not reference Google Fonts`);
  }

  const styleCss = fs.readFileSync(path.join(ROOT, 'style.css'), 'utf8');
  assert.equal(/url\(\s*['"]?https?:\/\//i.test(styleCss), false, 'style.css must have zero external url(http...) references');
});
