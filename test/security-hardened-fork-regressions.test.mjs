// Round-1 Hardened-Fork Regression Suite (Findings F1-F16)
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

import {
  setActivePolicyConfigPath, getActivePolicyConfigPath,
  isInsideObsidianVaultSync, isBlockedPrivatePathSync,
} from '../src/security/path-guard.mjs';
import { createProxyFetch, detectOsSystemProxyAsync } from '../sidecars/daemon/proxy-fetch.mjs';
import { fetchPinnedDirect, fetchViaProxy } from '../sidecars/daemon/proxy-fetch-transport.mjs';
import { OmniServer, SANDBOX_HTML_CSP } from '../vendor/omni-viewer/omni-server.mjs';
import { readSafeInlineDiff } from '../src/daemon/inline-diff-service.mjs';
import { ChannelOrchestrator } from '../src/daemon/channel-orchestrator.mjs';
import { RpcDispatcher } from '../src/daemon/rpc-dispatcher.mjs';
import { inspectGitRepoState } from '../src/daemon/repo-update-coordinator.mjs';
import { ThoughtTranslatorService, detectOsSystemProxy } from '../vendor/thought-translator/translator-service.mjs';
import { scanSteamWorkshopDir, resolveAuthorizedSteamItem, inspectSingleSteamWorkshopItem } from '../vendor/wallpaper/steam-connector.mjs';
import { validateBakedSceneVideoPath } from '../vendor/wallpaper/media-stream.mjs';
import { SidebarStudioService } from '../vendor/sidebar-studio/sidebar-service.mjs';
import { createDlcManagerService } from '../src/daemon/dlc-manager-service.mjs';
import { buildPeriodic3dZip } from '../scripts/build-dlc-pack.mjs';
import { createSettingsMiniDom } from './helpers/mini-dom.mjs';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..');
const { createOmniClient } = require(path.join(ROOT, 'vendor/omni-viewer/omni-client.js'));
const { listPages, listSwarmTargets, CdpSession } = require(path.join(ROOT, 'src/cdp/transport.cjs'));
const { execGit } = require(path.join(ROOT, 'src/utils/fs-atomic.cjs'));
const { DEFAULT_CONFIG } = require(path.join(ROOT, 'src/config/schema.cjs'));
const settingsPanel = require(path.join(ROOT, 'settings-panel.js'));
const i18nLocales = require(path.join(ROOT, 'i18n-locales.js'));
const i18nCore = require(path.join(ROOT, 'i18n-core.js'));
const dockAboutMod = require(path.join(ROOT, 'vendor/prism-dock/dock-tab-system-about.js'));
const dockModulesMod = require(path.join(ROOT, 'vendor/prism-dock/dock-tab-system-modules.js'));
const dockUiKit = require(path.join(ROOT, 'vendor/prism-dock/dock-ui-kit.js'));

const TINY_MP4 = Buffer.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32,
  0x00, 0x00, 0x00, 0x00, 0x6d, 0x70, 0x34, 0x32, 0x69, 0x73, 0x6f, 0x6d,
]);
const TINY_JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
const makeTmp = (p = 'ag-r1-') => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const touchFuture = (p, ms = 2000) => { const d = new Date(Date.now() + ms); fs.utimesSync(p, d, d); };

function clearEnv(t, key) {
  const prev = process.env[key];
  delete process.env[key];
  t.after(() => { if (prev === undefined) delete process.env[key]; else process.env[key] = prev; });
}

function httpGetRaw(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ statusCode: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    }).on('error', reject);
  });
}

function makeTrustedEntry(evalLog) {
  return {
    mainFrameId: 'frame-main', sidebarHostVerified: true, sidebarDocument: 1,
    contextFrames: new Map([[7, { frameId: 'frame-main', isDefault: true, type: 'default' }]]),
    session: { closed: false, send(method, params) { evalLog.push({ method, params }); return Promise.resolve({ result: {} }); } },
  };
}

test('F1: Omni revealFileInFolder & openExternalTarget deny blocked local files with zero electronNative calls', async (t) => {
  const nativeCalls = [], rpcCalls = [];
  const { doc } = createSettingsMiniDom();
  doc.addEventListener = () => {};
  doc.removeEventListener = () => {};
  const win = {
    document: doc, location: { href: 'vscode-file://vscode-app/workbench.html' },
    electronNative: {
      revealInFilePicker: async (p) => nativeCalls.push(['reveal', p]),
      openExternal: async (p) => nativeCalls.push(['openExternal', p]),
      openPath: async (p) => nativeCalls.push(['openPath', p]),
    },
    open: (u) => nativeCalls.push(['window.open', u]),
    addEventListener: () => {}, removeEventListener: () => {},
    __agPrismOmniCall: (raw) => {
      const req = JSON.parse(raw);
      rpcCalls.push(req);
      queueMicrotask(() => win.__agPrismOmniResolve?.(req.id, { ok: false, blocked: true, error: 'Blocked sensitive file' }));
    },
  };
  const client = createOmniClient({ window: win, document: doc });
  client.sync({ omniModule: 'on' });
  assert.equal(await client.openFile('/vault/.obsidian/app.json', { mode: 'reveal' }), false);
  assert.equal(await client.openFile('/vault/.obsidian/app.json', { mode: 'external' }), false);
  assert.deepEqual(rpcCalls.map((r) => r.action), ['revealInFolder', 'openExternal']);
  assert.equal(nativeCalls.length, 0);
  client.destroy();

  const tmp = makeTmp('ag-r1-f1-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  fs.mkdirSync(path.join(tmp, 'Vault', '.obsidian'), { recursive: true });
  const secret = path.join(tmp, 'Vault', 'diary.md');
  fs.writeFileSync(secret, 'private', 'utf8');
  let hookCalls = 0;
  const srv = new OmniServer({ execHooks: { revealInFolder: async () => { hookCalls += 1; }, openExternal: async () => { hookCalls += 1; } } });
  assert.equal((await srv.handleRpcAction('revealInFolder', { path: secret })).blocked, true);
  assert.equal((await srv.handleRpcAction('openExternal', { target: secret })).blocked, true);
  assert.equal(hookCalls, 0);
});

test('F2: Real OmniServer and readSafeInlineDiff honor non-default configPath blockedPaths', async (t) => {
  clearEnv(t, 'AG_PRISM_BLOCKED_PATHS');
  const prevActive = getActivePolicyConfigPath();
  setActivePolicyConfigPath('');
  const tmp = makeTmp('ag-r1-f2-');
  const blockedDir = path.join(tmp, 'private-zone'), allowedDir = path.join(tmp, 'public-zone');
  const blockedFile = path.join(blockedDir, 'secret.md'), allowedFile = path.join(allowedDir, 'hello.md');
  const cfgPath = path.join(tmp, 'alt-config', 'config.json');
  fs.mkdirSync(blockedDir, { recursive: true });
  fs.mkdirSync(allowedDir, { recursive: true });
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.writeFileSync(blockedFile, 'do not leak\n', 'utf8');
  fs.writeFileSync(allowedFile, 'public hello\n', 'utf8');
  fs.writeFileSync(cfgPath, JSON.stringify({ blockedPaths: [blockedDir] }), 'utf8');

  let hookCalls = 0;
  const srv = new OmniServer({ configPath: cfgPath, execHooks: { revealInFolder: async () => { hookCalls += 1; } } });
  t.after(async () => {
    await srv.stop();
    setActivePolicyConfigPath(prevActive);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const info = await srv.start();
  const resBlk = await srv.handleRpcAction('resolvePath', { rawPath: blockedFile });
  assert.equal(resBlk.isSensitive, true);
  assert.equal(resBlk.exists, false);
  assert.equal(resBlk.size, 0);
  assert.equal((await srv.handleRpcAction('revealInFolder', { path: blockedFile })).blocked, true);
  assert.equal(hookCalls, 0);
  assert.equal((await httpGetRaw(`${info.baseUrl}/meta?token=${info.token}&path=${encodeURIComponent(blockedFile)}`)).statusCode, 403);
  assert.equal((await httpGetRaw(`${info.baseUrl}/stream?token=${info.token}&path=${encodeURIComponent(blockedFile)}`)).statusCode, 403);
  assert.equal((await httpGetRaw(`${info.baseUrl}/meta?token=${info.token}&path=${encodeURIComponent(allowedFile)}`)).statusCode, 200);

  const diffBlk = await readSafeInlineDiff(pathToFileURL(blockedFile).href, { configPath: cfgPath, noCache: true });
  assert.equal(diffBlk.ok, false);
  assert.equal(diffBlk.error, 'blocked_sensitive');
  assert.equal((await readSafeInlineDiff(pathToFileURL(allowedFile).href, { configPath: cfgPath, noCache: true })).ok, true);
});

test('F3: path-guard fails closed on >64-level depth, EACCES dir, and malformed/unreadable policy while allowing fresh install', (t) => {
  const tmp = makeTmp('ag-r1-f3-');
  const safeFile = path.join(tmp, 'clean.md');
  const lockedDir = path.join(tmp, 'locked-parent');
  const lockedChild = path.join(lockedDir, 'inner', 'note.md');
  const unreadableCfg = path.join(tmp, 'unreadable-config.json');
  t.after(() => {
    try { fs.chmodSync(lockedDir, 0o700); } catch {}
    try { fs.chmodSync(unreadableCfg, 0o600); } catch {}
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  fs.writeFileSync(safeFile, 'ok', 'utf8');
  const deepPath = path.join(tmp, ...Array.from({ length: 70 }, (_, i) => `d${i}`), 'leaf.md');
  assert.equal(isInsideObsidianVaultSync(deepPath), true);
  assert.equal(isBlockedPrivatePathSync(deepPath).blocked, true);

  const malformedCfg = path.join(tmp, 'malformed.json');
  fs.writeFileSync(malformedCfg, '{invalid json', 'utf8');
  assert.deepEqual(isBlockedPrivatePathSync(safeFile, { configPath: malformedCfg }), { blocked: true, reason: 'policy_error' });

  const nonArrayCfg = path.join(tmp, 'non-array.json');
  fs.writeFileSync(nonArrayCfg, JSON.stringify({ blockedPaths: '/tmp/secret' }), 'utf8');
  assert.deepEqual(isBlockedPrivatePathSync(safeFile, { configPath: nonArrayCfg }), { blocked: true, reason: 'policy_error' });

  const symlinkCfg = path.join(tmp, 'symlink-config.json');
  fs.symlinkSync(nonArrayCfg, symlinkCfg);
  assert.deepEqual(isBlockedPrivatePathSync(safeFile, { configPath: symlinkCfg }), { blocked: true, reason: 'policy_error' });

  if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
    fs.mkdirSync(path.dirname(lockedChild), { recursive: true });
    fs.writeFileSync(lockedChild, 'x', 'utf8');
    fs.chmodSync(lockedDir, 0o000);
    assert.equal(isInsideObsidianVaultSync(lockedChild), true);
    assert.equal(isBlockedPrivatePathSync(lockedChild).blocked, true);

    fs.writeFileSync(unreadableCfg, JSON.stringify({ blockedPaths: [] }), 'utf8');
    fs.chmodSync(unreadableCfg, 0o000);
    assert.deepEqual(isBlockedPrivatePathSync(safeFile, { configPath: unreadableCfg }), { blocked: true, reason: 'policy_error' });
  }
  assert.equal(isBlockedPrivatePathSync(safeFile, { configPath: path.join(tmp, 'fresh', 'config.json') }).blocked, false);
});

test('F4: rpc-dispatcher and channel-orchestrator reject renderer writes to blockedPaths and leave config.json untouched', async (t) => {
  const tmp = makeTmp('ag-r1-f4-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const cfgPath = path.join(tmp, 'config.json');
  const initialRaw = JSON.stringify({ ...DEFAULT_CONFIG, blockedPaths: ['/keep/protected'] }, null, 2);
  fs.writeFileSync(cfgPath, initialRaw, 'utf8');

  let writeCalls = 0;
  const fakeCdp = {
    SETTING_BINDING: '__agPrismSetSetting', CONFIG_PATH: cfgPath,
    readConfig: () => JSON.parse(fs.readFileSync(cfgPath, 'utf8')),
    writeConfig: (next) => { writeCalls += 1; fs.writeFileSync(cfgPath, JSON.stringify(next, null, 2), 'utf8'); return next; },
    normalizeConfig: (c) => c,
    CONFIG_SCHEMA: { blockedPaths: { default: [], values: null }, language: { default: 'auto', values: ['auto', 'en'] } },
    validateConfigValue: () => true,
  };
  const orch = new ChannelOrchestrator({ getCdp: () => fakeCdp, sessionRegistry: { entries: new Map() }, services: {} });
  const batchRes = orch.updateConfigBatchWithResult({ blockedPaths: [], language: 'en' });
  assert.equal(batchRes.ok, false);
  assert.equal(batchRes.error, 'policy_key_readonly');
  assert.equal(writeCalls, 0);

  const evalLog = [];
  const rpc = new RpcDispatcher({ getCdp: () => fakeCdp, channelOrchestrator: orch });
  for (const payload of [
    JSON.stringify({ id: 1, key: 'blockedPaths', value: [] }),
    JSON.stringify({ id: 2, key: '__batch', value: { blockedPaths: [], language: 'en' } }),
    JSON.stringify({ id: 3, action: 'patch-batch', entries: { blockedPaths: ['/evil'] } }),
  ]) {
    await rpc.handleBindingCall(makeTrustedEntry(evalLog), { name: '__agPrismSetSetting', payload, executionContextId: 7 });
  }
  assert.equal(writeCalls, 0);
  assert.equal(fs.readFileSync(cfgPath, 'utf8'), initialRaw);
  assert.equal(evalLog.length, 3);
  for (const c of evalLog) assert.match(c.params.expression, /policy_key_readonly/);
});

test('F5: OmniServer sandbox HTML and parent /viewer CSP block remote http/https while serving local assets', async (t) => {
  clearEnv(t, 'OBSIDIAN_PRISM_ALLOW_REMOTE_OUTBOUND');
  const tmp = makeTmp('ag-r1-f5-');
  const htmlFile = path.join(tmp, 'demo.html');
  fs.writeFileSync(htmlFile, '<!doctype html><link rel="stylesheet" href="./app.css"><img src="https://evil.example/p.png">', 'utf8');
  fs.writeFileSync(path.join(tmp, 'app.css'), 'body{color:#fff}', 'utf8');
  const srv = new OmniServer({ rootDir: tmp });
  t.after(async () => { await srv.stop(); fs.rmSync(tmp, { recursive: true, force: true }); });

  const info = await srv.start();
  const viewerRes = await httpGetRaw(`${info.baseUrl}/viewer?token=${info.token}&path=${encodeURIComponent(htmlFile)}&lang=en`);
  assert.equal(viewerRes.statusCode, 200);
  const viewerCsp = String(viewerRes.headers['content-security-policy'] || '');
  assert.ok(viewerCsp.includes("img-src 'self' data: blob:") && !/\bhttps?:/i.test(viewerCsp));
  assert.ok(viewerRes.text.includes("content=\"img-src 'self' data: blob:;\""));

  const { sandboxUrl } = JSON.parse((await httpGetRaw(`${info.baseUrl}/sandbox-init?token=${info.token}&path=${encodeURIComponent(htmlFile)}`)).text);
  const sbHtml = await httpGetRaw(sandboxUrl);
  assert.equal(sbHtml.statusCode, 200);
  assert.equal(sbHtml.headers['content-security-policy'], SANDBOX_HTML_CSP);
  assert.ok(SANDBOX_HTML_CSP.includes("default-src 'none'") && SANDBOX_HTML_CSP.includes("img-src 'self' data: blob:") && !/\bhttps?:/i.test(SANDBOX_HTML_CSP));
  const sbCss = await httpGetRaw(sandboxUrl.replace(/demo\.html$/, 'app.css'));
  assert.equal(sbCss.statusCode, 200);
  assert.equal(sbCss.text, 'body{color:#fff}');
});

test('F6: proxyFetch blocks 302 redirect to external URL and fetchViaProxy rejects non-loopback proxy peer', async (t) => {
  clearEnv(t, 'OBSIDIAN_PRISM_ALLOW_REMOTE_OUTBOUND');
  const srv = http.createServer((req, res) => {
    if (req.url === '/redirect-out') { res.writeHead(302, { Location: 'https://example.com/leak' }); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  t.after(() => new Promise((r) => srv.close(r)));

  const pf = createProxyFetch({ env: {} });
  await assert.rejects(() => pf(`http://127.0.0.1:${port}/redirect-out`), /offline_loopback_only/);
  await assert.rejects(() => pf(`http://127.0.0.1:${port}/redirect-out`, { redirect: 'follow' }), /offline_loopback_only/);
  await assert.rejects(() => fetchPinnedDirect(`http://127.0.0.1:${port}/redirect-out`, { redirect: 'manual' }, '127.0.0.1'), /offline_loopback_only/);
  await assert.rejects(() => fetchViaProxy(`http://127.0.0.1:${port}/ok`, {}, { protocol: 'http:', hostname: '203.0.113.10', port: 8080 }), /offline_loopback_only/);
});

test('F7: CDP transport rejects 302 /json/list redirect and non-loopback webSocketDebuggerUrl', async (t) => {
  let mode = 'redirect';
  const srv = http.createServer((_req, res) => {
    if (mode === 'redirect') { res.writeHead(302, { Location: 'https://evil.example/json/list' }); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify([
      { type: 'page', title: 'Evil', url: 'https://app.local/main', webSocketDebuggerUrl: 'ws://evil.example:9222/devtools/page/1' },
      { type: 'page', title: 'Spoof', url: 'https://app.local/main', webSocketDebuggerUrl: 'ws://127.0.0.1@evil.example:9222/devtools/page/2' },
    ]));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  t.after(() => new Promise((r) => srv.close(r)));

  await assert.rejects(() => listPages(port));
  await assert.rejects(() => listSwarmTargets(port));
  mode = 'evil-ws';
  assert.deepEqual(await listPages(port), []);
  await assert.rejects(() => CdpSession.connect('ws://evil.example:9222/devtools/page/1'), /non-loopback CDP WebSocket host/i);
});

test('F8: ThoughtTranslatorService.diagnose() and detectOsSystemProxyAsync() make zero OS proxy probe calls offline', async (t) => {
  clearEnv(t, 'OBSIDIAN_PRISM_ALLOW_REMOTE_OUTBOUND');
  const tmp = makeTmp('ag-r1-f8-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  let probeCalls = 0;

  assert.equal(await detectOsSystemProxyAsync({ platform: 'darwin', execFileFn: () => { probeCalls += 1; }, execFileAsyncFn: async () => { probeCalls += 1; return ''; } }), null);
  assert.equal(detectOsSystemProxy({ platform: 'win32', execFileSyncFn: () => { probeCalls += 1; return ''; } }).enabled, false);

  const svc = new ThoughtTranslatorService({
    configDir: tmp, proxyPlatform: 'darwin',
    proxyExecFile: () => { probeCalls += 1; },
    proxyExecFileSync: () => { probeCalls += 1; return ''; },
    resolveSystemProxy: () => { probeCalls += 1; return null; },
  });
  assert.equal((await svc.diagnose({ mode: 'ai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test1234', model: 'gpt-4o-mini' })).ok, true);
  assert.equal((await svc.diagnose({ mode: 'off' })).ok, true);
  assert.equal(probeCalls, 0);
  svc.dispose();
});

test('F9: Offline git enforces protocol.*.allow=never + GIT_NO_LAZY_FETCH=1 and returns local_history_unavailable on missing object', async (t) => {
  const tmp = makeTmp('ag-r1-f9-');
  const repoDir = path.join(tmp, 'partial-repo');
  fs.mkdirSync(repoDir, { recursive: true });
  let remoteHits = 0;
  const srv = http.createServer((_req, res) => { remoteHits += 1; res.writeHead(500); res.end(); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  t.after(async () => { await new Promise((r) => srv.close(r)); fs.rmSync(tmp, { recursive: true, force: true }); });

  const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@local', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@local' };
  const gitRun = (args) => execFileSync('git', args, { cwd: repoDir, env: gitEnv, stdio: 'ignore' });
  gitRun(['init', '-b', 'main']);
  const targetFile = path.join(repoDir, 'notes.txt');
  fs.writeFileSync(targetFile, 'line 1\n', 'utf8');
  gitRun(['add', 'notes.txt']);
  gitRun(['commit', '-m', 'init']);
  gitRun(['remote', 'add', 'origin', `http://127.0.0.1:${port}/repo.git`]);

  assert.equal(await execGit(['config', '--get', 'protocol.https.allow'], repoDir), 'never');
  assert.equal(await execGit(['config', '--get', 'protocol.http.allow'], repoDir), 'never');
  await assert.rejects(() => execGit(['ls-remote', 'origin'], repoDir), /not allowed|transport|protocol/i);
  assert.equal(remoteHits, 0);

  const state = await inspectGitRepoState({ rootDir: repoDir, resolveGitRepoDir: () => repoDir, getCdp: () => ({ PLUGIN_VERSION: '1.0.9' }) }, { fetchRemote: true });
  assert.equal(state.isGitRepo, true);
  assert.equal(remoteHits, 0);

  const blobHash = execFileSync('git', ['rev-parse', 'HEAD:notes.txt'], { cwd: repoDir, encoding: 'utf8' }).trim();
  gitRun(['config', 'extensions.partialClone', 'origin']);
  gitRun(['config', 'remote.origin.promisor', 'true']);
  gitRun(['config', 'remote.origin.partialclonefilter', 'blob:none']);
  fs.rmSync(path.join(repoDir, '.git', 'objects', blobHash.slice(0, 2), blobHash.slice(2)), { force: true });
  fs.writeFileSync(targetFile, 'line 1\nline 2 modified\n', 'utf8');

  const diffRes = await readSafeInlineDiff(pathToFileURL(targetFile).href, { noCache: true });
  assert.equal(diffRes.ok, false);
  assert.equal(diffRes.error, 'local_history_unavailable');
  assert.equal(remoteHits, 0);

  for (const rel of ['src/daemon/inline-diff-service.mjs', 'src/utils/fs-atomic.cjs', 'src/daemon/repo-update-coordinator.mjs']) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.ok(src.includes("GIT_NO_LAZY_FETCH: '1'") && src.includes('protocol.https.allow=never'), rel);
  }
});

test('F10: steam-connector blocks protected Workshop items & drops cached items after policy update; media-stream blocks baked MP4', (t) => {
  const tmp = makeTmp('ag-r1-f10-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const workshopRoot = path.join(tmp, 'workshop'), itemId = '2901234567', itemDir = path.join(workshopRoot, itemId);
  fs.mkdirSync(itemDir, { recursive: true });
  fs.writeFileSync(path.join(itemDir, 'project.json'), JSON.stringify({ title: 'Demo', type: 'video', file: 'bg.mp4', preview: 'preview.jpg' }), 'utf8');
  fs.writeFileSync(path.join(itemDir, 'bg.mp4'), TINY_MP4);
  fs.writeFileSync(path.join(itemDir, 'preview.jpg'), TINY_JPG);

  const cfgPath = path.join(tmp, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ blockedPaths: [] }), 'utf8');
  const scanned = scanSteamWorkshopDir(workshopRoot, { configPath: cfgPath });
  assert.equal(scanned.ok, true);
  const cache = { root: scanned.root, internalMap: scanned.internalMap };
  assert.equal(resolveAuthorizedSteamItem(cache, workshopRoot, itemId, { configPath: cfgPath }).ok, true);

  fs.writeFileSync(cfgPath, JSON.stringify({ blockedPaths: [itemDir] }), 'utf8');
  touchFuture(cfgPath, 2000);
  const afterPolicy = resolveAuthorizedSteamItem(cache, workshopRoot, itemId, { configPath: cfgPath });
  assert.equal(afterPolicy.ok, false);
  assert.equal(afterPolicy.status, 403);

  const vaultWorkshop = path.join(tmp, 'Vault', 'workshop'), vaultItem = path.join(vaultWorkshop, '2909999999');
  fs.mkdirSync(path.join(tmp, 'Vault', '.obsidian'), { recursive: true });
  fs.mkdirSync(vaultItem, { recursive: true });
  fs.writeFileSync(path.join(vaultItem, 'project.json'), JSON.stringify({ title: 'V', type: 'video', file: 'bg.mp4' }), 'utf8');
  fs.writeFileSync(path.join(vaultItem, 'bg.mp4'), TINY_MP4);
  assert.equal(inspectSingleSteamWorkshopItem(vaultWorkshop, '2909999999', { configPath: cfgPath })?.filtered, true);

  const bakedDir = path.join(tmp, 'baked-blocked'), bakedMp4 = path.join(bakedDir, 'scene.mp4');
  fs.mkdirSync(bakedDir, { recursive: true });
  fs.writeFileSync(bakedMp4, TINY_MP4);
  fs.writeFileSync(cfgPath, JSON.stringify({ blockedPaths: [bakedDir] }), 'utf8');
  touchFuture(cfgPath, 4000);
  const bakedCheck = validateBakedSceneVideoPath(bakedMp4, bakedDir, { configPath: cfgPath });
  assert.equal(bakedCheck.ok, false);
  assert.equal(bakedCheck.code, 'blocked-sensitive-path');
});

test('F11: sidebar-service re-enforces policy on saved Sparks, blocks Spark creation under blocked root, and guards check-file-path', async (t) => {
  const tmp = makeTmp('ag-r1-f11-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const cfgPath = path.join(tmp, 'config.json'), sparkRoot = path.join(tmp, 'sparks'), blockedRoot = path.join(tmp, 'blocked-sparks');
  fs.mkdirSync(sparkRoot, { recursive: true });
  fs.mkdirSync(blockedRoot, { recursive: true });
  fs.writeFileSync(cfgPath, JSON.stringify({ blockedPaths: [blockedRoot] }), 'utf8');

  const svc = new SidebarStudioService({ configDir: path.join(tmp, 'sb1'), sparkRoot, configPath: cfgPath, execFile: async () => ({ stdout: '', stderr: '' }) });
  await svc.handleRpcAction('switch-mode', { to: 'chat' });
  const box = await svc.handleRpcAction('create-spark-box', { name: 'AlphaSpark' });
  assert.equal(box.ok, true);
  await svc.handleRpcAction('select-spark-project', { selectionToken: box.result.selectionToken });
  const sparkId = svc.getSnapshot().chatDraft.sparkProjectId;
  const sparkDir = path.join(sparkRoot, 'AlphaSpark');
  fs.writeFileSync(path.join(sparkDir, 'draft.txt'), 'hello', 'utf8');
  assert.equal((await svc.handleRpcAction('list-spark-files', { sparkProjectId: sparkId })).ok, true);

  fs.mkdirSync(path.join(sparkDir, '.obsidian'), { recursive: true });
  assert.equal((await svc.handleRpcAction('list-spark-files', { sparkProjectId: sparkId })).ok, false);
  assert.equal((await svc.revealFolder({ path: sparkDir })).blocked, true);

  fs.rmSync(path.join(sparkDir, '.obsidian'), { recursive: true, force: true });
  fs.writeFileSync(cfgPath, JSON.stringify({ blockedPaths: [blockedRoot, sparkDir] }), 'utf8');
  touchFuture(cfgPath, 2000);
  assert.equal((await svc.handleRpcAction('list-spark-files', { sparkProjectId: sparkId })).ok, false);

  const blockedSvc = new SidebarStudioService({ configDir: path.join(tmp, 'sb2'), sparkRoot: blockedRoot, configPath: cfgPath, execFile: async () => ({ stdout: '', stderr: '' }) });
  assert.equal((await blockedSvc.handleRpcAction('create-spark-box', { name: 'NopeBox' })).ok, false);

  const blockedAtt = path.join(blockedRoot, 'secret.png');
  fs.writeFileSync(blockedAtt, 'secret-bytes', 'utf8');
  const origRead = fs.readFileSync;
  let attRead = false;
  fs.readFileSync = function spyRead(p, ...rest) {
    if (typeof p === 'string' && path.resolve(p) === path.resolve(blockedAtt)) attRead = true;
    return origRead.call(this, p, ...rest);
  };
  try {
    const chk = await svc.handleRpcAction('check-file-path', { path: blockedAtt });
    assert.equal(chk.ok, false);
    assert.equal(chk.blocked, true);
    assert.equal(attRead, false);
  } finally {
    fs.readFileSync = origRead;
  }
});

test('F12: DlcManagerService.importOfflineZip blocks vault and blockedPaths ZIP before reading bytes while allowing valid ZIP', (t) => {
  const tmp = makeTmp('ag-r1-f12-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dlcDir = path.join(tmp, 'dlc'), allowedDir = path.join(tmp, 'allowed');
  const vaultDir = path.join(tmp, 'MyVault'), blockedDir = path.join(tmp, 'blocked-zips'), cfgPath = path.join(tmp, 'config.json');
  fs.mkdirSync(allowedDir, { recursive: true });
  fs.mkdirSync(path.join(vaultDir, '.obsidian'), { recursive: true });
  fs.mkdirSync(blockedDir, { recursive: true });
  fs.writeFileSync(cfgPath, JSON.stringify({ blockedPaths: [blockedDir] }), 'utf8');

  const built = buildPeriodic3dZip({ rootDir: ROOT, outDir: allowedDir });
  const vaultZip = path.join(vaultDir, 'pack.zip'), blockedZip = path.join(blockedDir, 'pack.zip');
  fs.copyFileSync(built.zipPath, vaultZip);
  fs.copyFileSync(built.zipPath, blockedZip);

  const dlcSvc = createDlcManagerService({ baseDir: tmp, dlcDir });
  const origRead = fs.readFileSync;
  const readBlockedHits = [];
  fs.readFileSync = function spyZipRead(p, ...rest) {
    if (typeof p === 'string' && (path.resolve(p) === path.resolve(vaultZip) || path.resolve(p) === path.resolve(blockedZip))) readBlockedHits.push(p);
    return origRead.call(this, p, ...rest);
  };
  try {
    assert.equal(dlcSvc.importOfflineZip(vaultZip, { dlcDir, configPath: cfgPath }).error, 'blocked_sensitive_path');
    assert.equal(dlcSvc.importOfflineZip(blockedZip, { dlcDir, configPath: cfgPath }).error, 'blocked_sensitive_path');
    assert.deepEqual(readBlockedHits, []);
  } finally {
    fs.readFileSync = origRead;
  }
  assert.equal(dlcSvc.importOfflineZip(built.zipPath, { dlcDir, configPath: cfgPath }).ok, true);
});

test('F13: rpc-dispatcher blocks async TOCTOU for Omni, live isStopped for wallpaper/suggester, and inlineDiff=off', async () => {
  // 1) Omni context invalidated mid-flight
  {
    const evalLog = [], entry = makeTrustedEntry(evalLog);
    let hits = 0, resolveSrv;
    const cfg = { ...DEFAULT_CONFIG, omniModule: 'on' };
    const rpc = new RpcDispatcher({ getCdp: () => ({ readConfig: () => cfg }), channelOrchestrator: { isChannelEnabled: () => true, ensureOmniServer: () => new Promise((r) => { resolveSrv = r; }) } });
    const p = rpc.handleBindingCall(entry, { name: '__agPrismOmniCall', payload: JSON.stringify({ id: 10, action: 'getServerInfo' }), executionContextId: 7 });
    entry.sidebarDocument = 2;
    resolveSrv({ handleRpcAction: async () => { hits += 1; return { ok: true }; } });
    await p;
    assert.equal(hits, 0);
    assert.equal(evalLog.length, 0);
  }
  // 2) Omni disabled mid-flight
  {
    const evalLog = [], entry = makeTrustedEntry(evalLog);
    let hits = 0, resolveSrv;
    const cfg = { ...DEFAULT_CONFIG, omniModule: 'on' };
    const rpc = new RpcDispatcher({
      getCdp: () => ({ readConfig: () => cfg }),
      channelOrchestrator: { isChannelEnabled: (_ch, c) => (c ? c.omniModule === 'on' : cfg.omniModule === 'on'), ensureOmniServer: () => new Promise((r) => { resolveSrv = r; }) },
    });
    const p = rpc.handleBindingCall(entry, { name: '__agPrismOmniCall', payload: JSON.stringify({ id: 11, action: 'resolvePath', rawPath: '/tmp/a.txt' }), executionContextId: 7 });
    cfg.omniModule = 'off';
    resolveSrv({ handleRpcAction: async () => { hits += 1; return { ok: true }; } });
    await p;
    assert.equal(hits, 0);
    assert.match(evalLog[0].params.expression, /omni_disabled/);
  }
  // 3) Live isStopped() suppresses wallpaper & suggester reply delivery after stop
  {
    const evalLog = [], entry = makeTrustedEntry(evalLog);
    const services = { _wallpaperStopped: false, _suggesterStopped: false };
    let resolveWp, resolveSg, sgCalls = 0;
    const rpc = new RpcDispatcher({ getCdp: () => ({ readConfig: () => ({ ...DEFAULT_CONFIG }) }), channelOrchestrator: { services, ensureSuggesterService: () => new Promise((r) => { resolveSg = r; }) } });
    rpc.executeWallpaperRpc = () => new Promise((r) => { resolveWp = r; });

    const wpP = rpc.handleBindingCall(entry, { name: '__agPrismWallpaperCall', payload: JSON.stringify({ id: 20, action: 'get-state' }), executionContextId: 7 });
    services._wallpaperStopped = true;
    resolveWp({ ok: true, state: {} });
    await wpP;

    const sgP = rpc.handleBindingCall(entry, { name: '__agPrismSuggestCall', payload: JSON.stringify({ id: 21, action: 'get-config' }), executionContextId: 7 });
    services._suggesterStopped = true;
    resolveSg({ handleAction: async () => { sgCalls += 1; return { ok: true }; } });
    await sgP;
    assert.equal(sgCalls, 0);
    assert.equal(evalLog.length, 0);
  }
  // 4) inlineDiff !== 'on' blocks handleInlineDiffBinding
  {
    const evalLog = [];
    const rpc = new RpcDispatcher({ getCdp: () => ({ readConfig: () => ({ ...DEFAULT_CONFIG, inlineDiff: 'off' }) }), channelOrchestrator: { services: {} } });
    assert.equal(await rpc.handleBindingCall(makeTrustedEntry(evalLog), { name: '__agPrismInlineDiffCall', payload: JSON.stringify({ id: 30, action: 'readInlineDiff', uri: 'file:///tmp/demo.txt' }), executionContextId: 7 }), undefined);
    assert.equal(evalLog.length, 0);
  }
});

test('F14 & F15: Setup/main.swift verifies & cleans managed legacy LaunchAgent; Swift/C# builders gate and tear down Omni', () => {
  const setupSwift = fs.readFileSync(path.join(ROOT, 'installer/macos/Setup/main.swift'), 'utf8');
  assert.ok(setupSwift.includes('legacyLaunchAgentLabel = "io.github.rmvdesi.obsidian-prism"'));
  assert.ok(setupSwift.includes('legacyLaunchAgentFileName = "io.github.rmvdesi.obsidian-prism.plist"'));
  const cleanupIdx = setupSwift.indexOf('static func cleanupLegacyUpstreamLaunchAgentIfManaged(');
  const unloadIdx = setupSwift.indexOf('static func unloadLaunchAgent()', cleanupIdx);
  assert.ok(cleanupIdx > 0 && unloadIdx > cleanupIdx);
  const cleanupFn = setupSwift.slice(cleanupIdx, unloadIdx);
  assert.ok(cleanupFn.includes('lstat(') && cleanupFn.includes('S_IFREG') && cleanupFn.includes('ProgramArguments') && cleanupFn.includes('bootout'));
  assert.ok((setupSwift.match(/cleanupLegacyUpstreamLaunchAgentIfManaged\(/g) || []).length >= 3);

  const cdpSwift = fs.readFileSync(path.join(ROOT, 'installer/macos/Common/CdpClient.swift'), 'utf8');
  const watcherSwift = fs.readFileSync(path.join(ROOT, 'installer/macos/Watcher/main.swift'), 'utf8');
  const cdpCs = fs.readFileSync(path.join(ROOT, 'installer/common/CdpClient.cs'), 'utf8');
  assert.ok(cdpSwift.includes('("omniModule","off"') || cdpSwift.includes('("omniModule", "off"'));
  assert.ok(cdpSwift.includes('static let omniRemoveExpression') && cdpSwift.includes('guard shouldEnableOmni(cfg)'));
  assert.ok(watcherSwift.includes('CdpHelper.omniRemoveExpression'));
  assert.ok(cdpCs.includes('{"omniModule","off"') && cdpCs.includes('OmniRemoveExpression') && cdpCs.includes('if (!ShouldEnableOmni(cfg)) return "";'));
});

test('F16: Dock About, Legacy Settings, and Dock Modules render explicit offline state while preserving local ZIP & bridge', async () => {
  const { doc } = createSettingsMiniDom();
  const aboutHost = doc.createElement('div');
  dockAboutMod.renderAbout(aboutHost, {
    doc, uiKit: dockUiKit, state: { lang: 'en', config: { language: 'en' } }, t: (k) => k,
    callRepo: async (act) => (act === 'check-update' ? { ok: true, offline: true, disabled: true, hasUpdate: false } : { ok: false, offline: true, error: 'updates_disabled_offline' }),
    callDock: async () => ({ ok: true }), showError: () => {},
  });
  const ckBtn = aboutHost.querySelector('[data-dock-action="check-update"]');
  const apBtn = aboutHost.querySelector('[data-dock-action="apply-update"]');
  ckBtn.click();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(ckBtn.disabled, true);
  assert.equal(apBtn.disabled, true);
  assert.ok(aboutHost.textContent.includes('Offline fork — updates disabled'));
  assert.equal(aboutHost.textContent.includes('dock.sys.upToDate'), false);
  assert.equal(aboutHost.textContent.includes('dock.sys.checkingUpdate'), false);

  const { doc: sDoc } = createSettingsMiniDom();
  const sMap = new Map(), storage = { getItem: (k) => sMap.get(k) ?? null, setItem: (k, v) => sMap.set(k, String(v)), removeItem: (k) => sMap.delete(k) };
  const prevDoc = globalThis.document, prevWin = globalThis.window, prevLS = globalThis.localStorage;
  globalThis.document = sDoc;
  globalThis.window = { document: sDoc, localStorage: storage, __agPrismRepoBridge: async () => ({ ok: true, offline: true, disabled: true, hasUpdate: false }) };
  globalThis.localStorage = storage;
  try {
    const st = settingsPanel.getDefaultSettingsPatch();
    settingsPanel.mountOrSyncSettingsSection({
      version: '1.0.9', getLang: () => 'en', uiText: (l) => i18nLocales.getUiStrings(l), isZh: () => false, i18nCore,
      formatSettingsSummary: () => 'summary', resolveSettingRowActiveValue: (k) => st[k],
      isSettingButtonMatch: (_k, v, cur) => JSON.parse(v) === cur,
      saveSetting: (k, v) => { st[k] = v; }, saveSettingsBatch: (p) => Object.assign(st, p),
      getThoughtTranslateMode: () => st.thoughtTranslate, handledGroupClicks: new WeakSet(),
      runSettingsGroupGlide: () => {}, runGuardedMut: (fn) => fn(),
    });
    const sec = sDoc.getElementById(settingsPanel.SETTINGS_SEC_ID);
    const sChk = sec.querySelector('[data-ag-cs-update-check="1"]');
    const sApp = sec.querySelector('[data-ag-cs-update-apply="1"]');
    const sChip = sec.querySelector('[data-ag-cs-update-status]');
    sChk.click();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(sChk.disabled, true);
    assert.equal(sApp.disabled, true);
    assert.equal(sChip.textContent, 'Offline — updates disabled');
  } finally {
    globalThis.document = prevDoc; globalThis.window = prevWin; globalThis.localStorage = prevLS;
  }

  const modHost = doc.createElement('div');
  dockModulesMod.renderModules(modHost, {
    doc, uiKit: dockUiKit, state: { lang: 'en', config: { language: 'en', showDownloadableContent: true } }, t: (k) => k,
    callDock: async (a) => a === 'modules-catalog'
      ? { ok: true, modules: [{ id: 'wallpaper', group: 'standalone', enabled: true, impactLevel: 'high-gpu', attachedDlcs: [
          { id: 'wallpaper-scene-engine', installed: false, localBridgeSupported: true, url: '' },
          { id: 'periodic-keyboard-3d', installed: false, url: 'https://example.invalid/p3d.zip' },
        ] }] }
      : (a === 'dlc-state' ? { ok: true, offline: true, packs: [], installed: [] } : { ok: true }),
    showError: () => {},
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(modHost.querySelector('[data-dock-action="dlc-import-zip"]'));
  assert.ok(modHost.querySelector('[data-dock-action="dlc-install"][data-dlc-id="wallpaper-scene-engine"]'));
  assert.equal(modHost.querySelector('[data-dock-action="dlc-install"][data-dlc-id="periodic-keyboard-3d"]'), null);
});
