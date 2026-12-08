// Round-2 Hardened-Fork Regression Suite (Findings F4, F5, F6, F7, F9, F10, F11, F13, F14, F16, F17)
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';

import { importPreferences } from '../src/daemon/prism-dock-reset.mjs';
import { restoreSnapshot } from '../src/daemon/config-snapshot-service.mjs';
import { OmniServer, SANDBOX_HTML_CSP } from '../vendor/omni-viewer/omni-server.mjs';
import { renderWorkbenchHtml } from '../vendor/omni-viewer/workbench-page.mjs';
import { createProxyFetch } from '../sidecars/daemon/proxy-fetch.mjs';
import { resolveVerifiedLoopbackAddresses } from '../src/security/net-guard.mjs';
import { handleBrowserTargetEvent } from '../src/daemon/browser-discovery.mjs';
import { requestCdpBrowserClose } from '../sidecars/daemon/archive-host-control.mjs';
import { inspectGitRepoState, executeRepoAction } from '../src/daemon/repo-update-coordinator.mjs';
import { validateBakedSceneVideoPath } from '../vendor/wallpaper/media-stream.mjs';
import { createWallpaperService } from '../vendor/wallpaper/wallpaper-service.mjs';
import { SidebarStudioService } from '../vendor/sidebar-studio/sidebar-service.mjs';
import { executeWallpaperRpc } from '../src/daemon/wallpaper-studio-server.mjs';
import { RpcDispatcher } from '../src/daemon/rpc-dispatcher.mjs';
import { executeSceneDlcInstall } from '../src/daemon/wallpaper-runtime-lifecycle.mjs';
import { isBlockedPrivatePathSync } from '../src/security/path-guard.mjs';
import { createDlcManagerService } from '../src/daemon/dlc-manager-service.mjs';
import { executePrismDockAction } from '../src/daemon/prism-dock-rpc.mjs';
import { createSettingsMiniDom } from './helpers/mini-dom.mjs';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..');
const { probeLoopbackCdpVersionAsync } = require(path.join(ROOT, 'src/platform/host-relaunch.cjs'));
const { requestLoopbackCdpBrowserClose } = require(path.join(ROOT, 'src/platform/relaunch-helper.cjs'));
const { execGit } = require(path.join(ROOT, 'src/utils/fs-atomic.cjs'));
const dockBridges = require(path.join(ROOT, 'vendor/prism-dock/dock-bridges.js'));
const dockUiKit = require(path.join(ROOT, 'vendor/prism-dock/dock-ui-kit.js'));
const dockWorkspace = require(path.join(ROOT, 'vendor/prism-dock/dock-tab-workspace.js'));

const TINY_MP4 = Buffer.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32,
  0x00, 0x00, 0x00, 0x00, 0x6d, 0x70, 0x34, 0x32, 0x69, 0x73, 0x6f, 0x6d,
]);
const TINY_JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
const makeTmp = (p = 'ag-r2-') => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), p)));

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

function listenLoopback(t, handler) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer(handler);
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      t.after(() => new Promise((r) => srv.close(() => r())));
      resolve({ server: srv, port: srv.address().port });
    });
  });
}

function makeTrustedEntry(evalLog) {
  return {
    mainFrameId: 'frame-main', sidebarHostVerified: true, sidebarDocument: 1,
    contextFrames: new Map([[7, { frameId: 'frame-main', isDefault: true, type: 'default' }]]),
    session: { closed: false, send(method, params) { evalLog.push({ method, params }); return Promise.resolve({ result: {} }); } },
  };
}

test('F4: Dock importPreferences & restoreSnapshot preserve daemon-owned blockedPaths', async (t) => {
  const baseDir = makeTmp('ag-r2-f4-');
  const vaultDir = path.join(baseDir, 'my-vault');
  const extraDir = path.join(baseDir, 'private-docs');
  fs.mkdirSync(vaultDir, { recursive: true });
  fs.mkdirSync(extraDir, { recursive: true });
  t.after(() => fs.rmSync(baseDir, { recursive: true, force: true }));

  const cfgPath = path.join(baseDir, 'config.json');
  const initialBlocked = [vaultDir, extraDir];
  fs.writeFileSync(cfgPath, JSON.stringify({ language: 'en', blockedPaths: initialBlocked }, null, 2) + '\n', 'utf8');

  let writtenCfg = null;
  const env = {
    baseDir, configDir: baseDir, ctx: { cdp: { CONFIG_PATH: cfgPath } },
    readConfig: () => JSON.parse(fs.readFileSync(cfgPath, 'utf8')),
    markConfig: () => {}, refresh: async () => true,
  };
  const writeConfig = (_e, nextCfg) => {
    writtenCfg = nextCfg;
    fs.writeFileSync(cfgPath, JSON.stringify(nextCfg, null, 2) + '\n', 'utf8');
  };

  const impRes = await importPreferences(env, { config: { language: 'ja', blockedPaths: [] } }, { writeConfig });
  assert.equal(impRes.ok, true);
  assert.equal(impRes.rejectedKeys.includes('blockedPaths'), true);
  assert.equal(writtenCfg.language, 'ja');
  assert.deepEqual(writtenCfg.blockedPaths, initialBlocked);
  assert.deepEqual(JSON.parse(fs.readFileSync(cfgPath, 'utf8')).blockedPaths, initialBlocked);

  const snapDir = path.join(baseDir, 'backups', 'snapshots');
  fs.mkdirSync(snapDir, { recursive: true });
  fs.writeFileSync(path.join(snapDir, 'snap-prefork-0001.json'),
    JSON.stringify({ version: 1, id: 'snap-prefork-0001', reason: 'pre-fork', timestampMs: 1, config: { language: 'en' } }), 'utf8');
  fs.writeFileSync(path.join(snapDir, 'snap-tampered-0002.json'),
    JSON.stringify({ version: 1, id: 'snap-tampered-0002', reason: 'tampered', timestampMs: 2, config: { language: 'de', blockedPaths: [] } }), 'utf8');

  const rPre = restoreSnapshot(baseDir, 'snap-prefork-0001');
  assert.equal(rPre.ok, true);
  assert.equal(rPre.config.language, 'en');
  assert.deepEqual(rPre.config.blockedPaths, initialBlocked);
  assert.deepEqual(JSON.parse(fs.readFileSync(cfgPath, 'utf8')).blockedPaths, initialBlocked);

  const rTamper = restoreSnapshot(baseDir, 'snap-tampered-0002');
  assert.equal(rTamper.ok, true);
  assert.equal(rTamper.config.language, 'de');
  assert.deepEqual(rTamper.config.blockedPaths, initialBlocked);
  assert.deepEqual(JSON.parse(fs.readFileSync(cfgPath, 'utf8')).blockedPaths, initialBlocked);
});

test('F5: Strict offline HTML previews enforce inert sandbox CSP, script-src none, and sandbox="" iframe', async (t) => {
  clearEnv(t, 'AG_PRISM_ALLOW_REMOTE_OUTBOUND');
  const tmpDir = makeTmp('ag-r2-f5-');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const htmlFile = path.join(tmpDir, 'index.html');
  const cssFile = path.join(tmpDir, 'app.css');
  fs.writeFileSync(htmlFile, '<!doctype html><link rel="stylesheet" href="./app.css"><script>window.__pwn=1</script><h1>Hi</h1>', 'utf8');
  fs.writeFileSync(cssFile, 'h1{color:#fff}', 'utf8');

  const server = new OmniServer({ rootDir: tmpDir });
  t.after(() => server.stop());
  const info = await server.start();

  const initRes = await httpGetRaw(`${info.baseUrl}/sandbox-init?token=${info.token}&path=${encodeURIComponent(htmlFile)}`);
  assert.equal(initRes.statusCode, 200);
  const { sandboxUrl } = JSON.parse(initRes.text);

  const sbHtml = await httpGetRaw(sandboxUrl);
  assert.equal(sbHtml.statusCode, 200);
  const sbCsp = String(sbHtml.headers['content-security-policy'] || '');
  assert.equal(sbCsp, SANDBOX_HTML_CSP);
  assert.equal(sbCsp.startsWith('sandbox;'), true);
  assert.equal(sbCsp.includes('allow-scripts'), false);
  assert.equal(sbCsp.includes("script-src 'none'"), true);
  assert.equal(sbCsp.includes("img-src 'self' data: blob:"), true);
  assert.equal(/\bhttps?:/i.test(sbCsp), false);

  const viewerRes = await httpGetRaw(`${info.baseUrl}/viewer?token=${info.token}&path=${encodeURIComponent(htmlFile)}`);
  assert.equal(viewerRes.statusCode, 200);
  const viewerCsp = String(viewerRes.headers['content-security-policy'] || '');
  assert.equal(viewerCsp.includes("img-src 'self' data: blob:"), true);
  assert.equal(/\bhttps?:/i.test(viewerCsp), false);

  const cssRes = await httpGetRaw(sandboxUrl.replace(/index\.html$/, 'app.css'));
  assert.equal(cssRes.statusCode, 200);
  assert.equal(cssRes.text, 'h1{color:#fff}');

  const pageHtml = renderWorkbenchHtml({
    kind: 'html', lang: 'en',
    rawContent: '<!doctype html><html><body><p>demo</p><script>window.__run=1</script></body></html>',
  });
  const m = /<script>([\s\S]*?)<\/script>\s*<\/body>/i.exec(pageHtml);
  assert.ok(m, 'renderWorkbenchHtml must emit inline script');
  const { doc, makeEl } = createSettingsMiniDom();
  const patchEl = (n) => {
    n.replaceChildren = (...kids) => { n.children.length = 0; kids.forEach((k) => n.appendChild(k)); };
    n.append = (...kids) => kids.forEach((k) => n.appendChild(k));
    return n;
  };
  for (const id of ['wb-kind-badge', 'wb-title', 'wb-meta-pills', 'wb-mode-tools', 'wb-stage', 'wb-toast']) {
    const n = patchEl(makeEl('div', doc));
    n.setAttribute('id', id);
    doc.body.appendChild(n);
  }
  const origCreate = doc.createElement.bind(doc);
  doc.createElement = (tag) => patchEl(origCreate(tag));
  doc.addEventListener = () => {};
  const sandbox = {
    document: doc,
    window: { document: doc, addEventListener() {}, removeEventListener() {}, parent: null, location: { href: 'http://127.0.0.1/viewer' } },
    navigator: { clipboard: { writeText: async () => {} } },
    setTimeout, clearTimeout, URL, URLSearchParams, Blob, Intl, Math, Date, JSON,
    fetch: async () => ({ ok: true, json: async () => ({ ok: true }) }),
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(m[1], sandbox, { filename: 'workbench-f5.js' });
  await new Promise((r) => setTimeout(r, 20));
  const frame = doc.getElementById('wb-stage').querySelector('.wb-sandbox-frame');
  assert.ok(frame, 'workbench must render .wb-sandbox-frame');
  assert.equal(frame.getAttribute('sandbox'), '', 'offline HTML iframe must have strictly inert sandbox=""');
  assert.equal(String(frame.srcdoc || '').includes("script-src 'none'"), true, 'srcdoc CSP meta must enforce script-src none');
  assert.equal(String(frame.srcdoc || '').includes('allow-scripts'), false);
});

test('F6: Loopback proxy-fetch strips credentials on cross-origin redirect and pins verified loopback DNS', async (t) => {
  clearEnv(t, 'AG_PRISM_ALLOW_REMOTE_OUTBOUND');
  let receivedHeadersB = null;
  const srvB = await listenLoopback(t, (req, res) => {
    receivedHeadersB = { ...req.headers };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  const srvA = await listenLoopback(t, (_req, res) => {
    res.writeHead(302, { location: `http://127.0.0.1:${srvB.port}/target` });
    res.end();
  });

  const proxyFetch = createProxyFetch();
  const res = await proxyFetch(`http://127.0.0.1:${srvA.port}/start`, {
    headers: { Authorization: 'Bearer secret', Cookie: 'sid=123', 'x-api-key': 'key123', 'x-custom': 'keep' },
  });
  assert.equal(res.status, 200);
  assert.ok(receivedHeadersB);
  assert.equal(receivedHeadersB['x-custom'], 'keep');
  assert.equal(receivedHeadersB.authorization, undefined);
  assert.equal(receivedHeadersB.cookie, undefined);
  assert.equal(receivedHeadersB['x-api-key'], undefined);

  await assert.rejects(
    () => resolveVerifiedLoopbackAddresses('evil.localhost', { dnsLookup: async () => [{ address: '203.0.113.5', family: 4 }] }),
    /offline_loopback_only/
  );
  assert.deepEqual(await resolveVerifiedLoopbackAddresses('127.0.0.1'), ['127.0.0.1']);
});

test('F7: CDP browser-discovery constructs loopback WS target and remaining CDP probes refuse redirects & non-loopback WS', async (t) => {
  let inspectedCandidate = null;
  let scheduled = 0;
  const reg = {
    browserPort: 9222, sessions: new Map(), _forceListPagesNextTick: false,
    _deps: {
      getCdp: () => ({ isLoopbackWsUrl: (u) => /^ws:\/\/127\.0\.0\.1:9222\/devtools\/page\//.test(u) }),
      scheduleImmediateTick: () => { scheduled += 1; },
    },
    isEligibleDaemonTarget(cand) { inspectedCandidate = cand; return Boolean(cand?.type === 'page' && cand?.webSocketDebuggerUrl); },
  };
  const discRes = handleBrowserTargetEvent(reg, {
    targetInfo: { targetId: 'win-new-42', type: 'page', title: 'Antigravity', url: 'vscode-file://vscode-app/workbench.html' },
  });
  assert.equal(discRes.handled, true);
  assert.equal(discRes.discovered, true);
  assert.equal(reg._forceListPagesNextTick, true);
  assert.equal(scheduled, 1);
  assert.equal(inspectedCandidate?.webSocketDebuggerUrl, 'ws://127.0.0.1:9222/devtools/page/win-new-42');

  let mode = 'redirect';
  const srv = await listenLoopback(t, (req, res) => {
    if (mode === 'redirect') { res.writeHead(302, { location: `http://127.0.0.1:${srv.port}/ok` }); res.end(); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url === '/json/version') {
      res.end(JSON.stringify({ Browser: 'Chrome/134.0 Antigravity/1.0', 'User-Agent': 'Antigravity/1.0', webSocketDebuggerUrl: `ws://203.0.113.9:${srv.port}/devtools/browser/evil` }));
      return;
    }
    res.end(JSON.stringify([{ type: 'page', title: 'Antigravity', url: 'vscode-file://vscode-app/workbench.html' }]));
  });

  for (const m of ['redirect', 'nonloopback']) {
    mode = m;
    assert.equal(await probeLoopbackCdpVersionAsync(srv.port, { timeoutMs: 800 }), false, `probeLoopbackCdpVersionAsync must reject ${m}`);
    assert.equal(await requestLoopbackCdpBrowserClose(srv.port, { timeoutMs: 800 }), false, `requestLoopbackCdpBrowserClose must reject ${m}`);
    assert.equal(await requestCdpBrowserClose(srv.port, { timeoutMs: 800 }), false, `requestCdpBrowserClose must reject ${m}`);
  }

  const csSrc = fs.readFileSync(path.join(ROOT, 'installer/setup/Program.cs'), 'utf8');
  assert.equal(csSrc.includes('AllowAutoRedirect = false'), true);
  assert.equal(csSrc.includes('IsLoopbackDebuggerWsUrl'), true);
});

test('F9: inspectGitRepoState reports unavailable comparison with 0 HTTP hits and execGit overrides GIT_ALLOW_PROTOCOL', async (t) => {
  let httpHits = 0;
  const srv = await listenLoopback(t, (_req, res) => { httpHits += 1; res.writeHead(200); res.end('ok'); });
  const repoDir = makeTmp('ag-r2-f9-');
  t.after(() => fs.rmSync(repoDir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@local.invalid'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'README.md'), 'init\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['remote', 'add', 'origin', `http://127.0.0.1:${srv.port}/repo.git`], { cwd: repoDir, stdio: 'ignore' });

  const upd = {
    rootDir: repoDir, resolveGitRepoDir: () => repoDir,
    getCdp: () => ({ PLUGIN_VERSION: '1.0.9-beta.9' }),
    inspectGitRepoState: (o) => inspectGitRepoState(upd, o),
  };
  const gitState = await inspectGitRepoState(upd, { fetchRemote: true });
  assert.equal(gitState.comparisonAvailable, false);
  assert.equal(gitState.ahead, null);
  assert.equal(gitState.behind, null);
  assert.equal(httpHits, 0);

  const statusRes = await executeRepoAction(upd, { action: 'status' });
  assert.equal(statusRes.ok, true);
  assert.equal(statusRes.comparisonAvailable, false);
  assert.equal(statusRes.upToDate, false);
  assert.equal(statusRes.ahead, null);
  assert.equal(statusRes.behind, null);
  assert.equal(statusRes.reason, 'local_comparison_unavailable');
  assert.equal(httpHits, 0);

  const prevProto = process.env.GIT_ALLOW_PROTOCOL;
  process.env.GIT_ALLOW_PROTOCOL = 'https:http:file';
  try {
    await assert.rejects(() => execGit(['ls-remote', `http://127.0.0.1:${srv.port}/repo.git`], repoDir, 4000));
    assert.equal(httpHits, 0);
  } finally {
    if (prevProto === undefined) delete process.env.GIT_ALLOW_PROTOCOL;
    else process.env.GIT_ALLOW_PROTOCOL = prevProto;
  }
});

test('F10: Managed baked cache MP4 allowed, vault/blockedPaths rejected, and cached Steam gallery rechecks blockedPaths', async (t) => {
  const rootDir = makeTmp('ag-r2-f10-');
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));

  const managedSidecarRoot = path.join(rootDir, '.gemini', 'antigravity', 'sidecar_data', 'obsidian-prism');
  const bakedCacheDir = path.join(managedSidecarRoot, 'we-baked-cache');
  const bakedMp4 = path.join(bakedCacheDir, 'scene.mp4');
  fs.mkdirSync(bakedCacheDir, { recursive: true });
  fs.writeFileSync(bakedMp4, TINY_MP4);
  assert.equal(validateBakedSceneVideoPath(bakedMp4, bakedCacheDir, { managedSidecarRoot }).ok, true);

  const vaultCacheDir = path.join(rootDir, 'vault-a', 'cache');
  fs.mkdirSync(path.join(rootDir, 'vault-a', '.obsidian'), { recursive: true });
  fs.mkdirSync(vaultCacheDir, { recursive: true });
  const vaultMp4 = path.join(vaultCacheDir, 'scene.mp4');
  fs.writeFileSync(vaultMp4, TINY_MP4);
  assert.equal(validateBakedSceneVideoPath(vaultMp4, vaultCacheDir, { managedSidecarRoot }).ok, false);

  const policyCfgPath = path.join(rootDir, 'policy-config.json');
  const blockedCacheDir = path.join(rootDir, 'blocked-cache');
  fs.mkdirSync(blockedCacheDir, { recursive: true });
  const blockedMp4 = path.join(blockedCacheDir, 'scene.mp4');
  fs.writeFileSync(blockedMp4, TINY_MP4);
  fs.writeFileSync(policyCfgPath, JSON.stringify({ blockedPaths: [blockedCacheDir] }), 'utf8');
  assert.equal(validateBakedSceneVideoPath(blockedMp4, blockedCacheDir, { managedSidecarRoot, policyConfigPath: policyCfgPath }).ok, false);

  const steamRoot = path.join(rootDir, 'steam-workshop');
  const itemDir = path.join(steamRoot, '123456');
  fs.mkdirSync(itemDir, { recursive: true });
  fs.writeFileSync(path.join(itemDir, 'project.json'), JSON.stringify({ title: 'Neon Rain', type: 'video', file: 'bg.mp4', preview: 'preview.jpg' }), 'utf8');
  fs.writeFileSync(path.join(itemDir, 'bg.mp4'), TINY_MP4);
  fs.writeFileSync(path.join(itemDir, 'preview.jpg'), TINY_JPG);

  const wpBaseDir = path.join(rootDir, 'wp-data');
  fs.mkdirSync(wpBaseDir, { recursive: true });
  const steamPolicyPath = path.join(rootDir, 'steam-policy.json');
  fs.writeFileSync(steamPolicyPath, JSON.stringify({ blockedPaths: [] }), 'utf8');
  const wpSvc = createWallpaperService({ baseDir: wpBaseDir, policyConfigPath: steamPolicyPath });
  t.after(() => wpSvc.dispose());

  const authRes = await wpSvc.authorizeSteamRoot(steamRoot);
  assert.equal(authRes.ok, true);
  const scanRes = await wpSvc.scanSteamLibrary();
  assert.equal(scanRes.ok, true);
  assert.equal(wpSvc.getStateSync().steam.items.some((it) => it.id === '123456'), true);

  fs.writeFileSync(steamPolicyPath, JSON.stringify({ blockedPaths: [itemDir] }), 'utf8');
  const future = new Date(Date.now() + 3000);
  fs.utimesSync(steamPolicyPath, future, future);

  assert.equal(wpSvc.getStateSync().steam.items.length, 0, 'getStateSync steam summary must drop newly blocked item');
  const stateRes = await wpSvc.handleAction('get-state', {});
  assert.equal(stateRes.ok, true);
  assert.equal(stateRes.steam.items.length, 0, 'get-state must drop newly blocked cached Steam item');
});

test('F11: Electron 44 missing File.path fails closed with 0 byte reads and daemon pick-import-files guards paths', async (t) => {
  const clientSrc = fs.readFileSync(path.join(ROOT, 'vendor/sidebar-studio/sidebar-client.js'), 'utf8');
  const startIdx = clientSrc.indexOf('async function isBlockedLocalFile(file)');
  const endIdx = clientSrc.indexOf('async function openChatFilePicker(');
  assert.ok(startIdx > 0 && endIdx > startIdx);
  const blockSrc = `${clientSrc.slice(startIdx, endIdx)}\nthis.__exports = { addPendingAttachments, importFilesToSpark };`;

  const toasts = [];
  const rpcCalls = [];
  const pendingAttachments = [];
  const sandbox = {
    pendingAttachments, snapshot: { sparkProjects: [{ id: 'spk-1', name: 'Spark' }] },
    showToast: (m) => toasts.push(String(m)), T: (k) => k, makeUuid: () => 'u1',
    renderPendingAttachments: () => {}, renderChatHome: () => {}, arrayBufferToBase64: () => '',
    callDaemonRpc: async (a, p) => { rpcCalls.push({ a, p }); return { ok: true }; },
    Uint8Array, Array, Date, URL, Blob, atob,
  };
  vm.runInNewContext(blockSrc, sandbox, { filename: 'sidebar-client-f11.js' });

  let arrayBufferReads = 0;
  let textReads = 0;
  const electron44File = {
    name: 'secret.md', type: 'text/markdown', size: 64, path: undefined,
    async arrayBuffer() { arrayBufferReads += 1; return new ArrayBuffer(8); },
    async text() { textReads += 1; return 'secret'; },
  };
  await sandbox.__exports.addPendingAttachments([electron44File]);
  const importedNames = await sandbox.__exports.importFilesToSpark([electron44File], 'spk-1');
  assert.equal(arrayBufferReads, 0);
  assert.equal(textReads, 0);
  assert.equal(pendingAttachments.length, 0);
  assert.equal(importedNames.length, 0);
  assert.equal(rpcCalls.length, 0);
  assert.ok(toasts.length >= 2);

  const tmpDir = makeTmp('ag-r2-f11-');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const vaultDir = path.join(tmpDir, 'my-vault');
  fs.mkdirSync(path.join(vaultDir, '.obsidian'), { recursive: true });
  const vaultFile = path.join(vaultDir, 'private.md');
  const allowedFile = path.join(tmpDir, 'allowed.txt');
  fs.writeFileSync(vaultFile, 'TOP-SECRET-VAULT', 'utf8');
  fs.writeFileSync(allowedFile, 'safe content', 'utf8');

  const sbDir = path.join(tmpDir, 'sb');
  fs.mkdirSync(sbDir, { recursive: true });
  const svc = new SidebarStudioService({
    sandboxMode: true, sandboxRoot: sbDir,
    statePath: path.join(sbDir, 'state.json'), sparkRootDir: path.join(sbDir, 'spark'),
    pickFiles: async () => [vaultFile, allowedFile],
  });
  t.after(() => svc.dispose());

  const pickRes = await svc.handleRpcAction('pick-import-files', { mode: 'attachment' });
  assert.equal(pickRes.ok, true);
  assert.equal(pickRes.blockedCount, 1);
  assert.equal(pickRes.files.length, 1);
  assert.equal(pickRes.files[0].name, 'allowed.txt');
  assert.equal(pickRes.files[0].textContent, 'safe content');
  assert.equal(typeof pickRes.files[0].pickToken, 'string');
  assert.equal(JSON.stringify(pickRes).includes('TOP-SECRET-VAULT'), false);

  await svc.handleRpcAction('switch-mode', { to: 'chat' });
  const box = await svc.handleRpcAction('create-spark-box', { name: 'F11Box' });
  await svc.handleRpcAction('select-spark-project', { selectionToken: box.result.selectionToken });
  const pid = svc.getSnapshot().chatDraft.sparkProjectId;
  const noSourceRes = await svc.handleRpcAction('import-spark-file', {
    sparkProjectId: pid, fileName: 'unverified.txt', base64Data: Buffer.from('hello', 'utf8').toString('base64'),
  });
  assert.equal(noSourceRes.ok, false);
});

test('F13: executeWallpaperRpc & handleSuggesterBinding abort broadcasts on async authorization loss', async () => {
  let wpAuth = true;
  let wpHandleCalls = 0;
  const wpBroadcastLog = [];
  const wpRpc = {
    getCdp: () => ({ readConfig: () => ({}) }),
    sessionRegistry: { sessions: new Map([['p1', makeTrustedEntry(wpBroadcastLog)]]) },
    resolveTrustedBroadcastContextId: () => ({ ok: true, contextId: 7 }),
    channelOrchestrator: {
      async ensureWallpaperService() {
        await new Promise((r) => setTimeout(r, 5));
        wpAuth = false;
        return {
          async handleAction(_act, _p, hooks) {
            wpHandleCalls += 1;
            await hooks?.onConfigChanged?.({ enabled: true });
            return { ok: true, config: { enabled: true } };
          },
        };
      },
    },
  };
  const wpRes1 = await executeWallpaperRpc(wpRpc, 'get-state', {}, { isAuthorized: () => wpAuth });
  assert.deepEqual(wpRes1, { ok: false, aborted: true, error: 'unauthorized' });
  assert.equal(wpHandleCalls, 0);
  assert.equal(wpBroadcastLog.length, 0);

  wpAuth = true;
  wpRpc.channelOrchestrator.ensureWallpaperService = async () => ({
    async handleAction(_act, _p, hooks) {
      wpAuth = false;
      await hooks?.onConfigChanged?.({ enabled: true });
      return { ok: true, config: { enabled: true } };
    },
  });
  const wpRes2 = await executeWallpaperRpc(wpRpc, 'set-config', {}, { isAuthorized: () => wpAuth });
  assert.deepEqual(wpRes2, { ok: false, aborted: true, error: 'unauthorized' });
  assert.equal(wpBroadcastLog.length, 0);

  const selfLog = [];
  const peerLog = [];
  const selfEntry = makeTrustedEntry(selfLog);
  const peerEntry = makeTrustedEntry(peerLog);
  const services = { _suggesterStopped: false };
  const dispatcher = new RpcDispatcher({
    getCdp: () => ({ SUGGESTER_BINDING: '__agPrismSuggestCall', readConfig: () => ({}) }),
    sessionRegistry: { sessions: new Map([['self', selfEntry], ['peer', peerEntry]]) },
    channelOrchestrator: {
      isRunning: () => true, services,
      async ensureSuggesterService() {
        return {
          async handleAction() {
            await new Promise((r) => setTimeout(r, 5));
            services._suggesterStopped = true;
            return { ok: true, config: { enabled: true }, backend: {} };
          },
        };
      },
    },
  });
  await dispatcher.handleBindingCall(selfEntry, {
    name: '__agPrismSuggestCall',
    payload: JSON.stringify({ id: 9, action: 'save-config', payload: { enabled: true } }),
    executionContextId: 7,
  });
  assert.equal(peerLog.length, 0);
  assert.equal(selfLog.length, 0);
});

test('F14: macOS legacy LaunchAgent migration enforces Program-first matching and preserves plist on unload failure', { skip: process.platform !== 'darwin' }, (t) => {
  const swiftSrc = fs.readFileSync(path.join(ROOT, 'installer/macos/Setup/main.swift'), 'utf8');
  const fnStart = swiftSrc.indexOf('static func cleanupLegacyUpstreamLaunchAgentIfManaged(');
  const fnEnd = swiftSrc.indexOf('\n    static func unloadLaunchAgent()', fnStart);
  assert.ok(fnStart > 0 && fnEnd > fnStart);
  const exactFn = swiftSrc.slice(fnStart, fnEnd)
    .replace('(FileManager.default.homeDirectoryForCurrentUser.path as NSString)', '(sandboxHome as NSString)')
    .replaceAll('executable: "/bin/launchctl"', 'executable: mockLaunchctl');

  const tmpDir = makeTmp('ag-r2-f14-');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const mockLaunchctl = path.join(tmpDir, 'mock-launchctl.sh');
  const callLog = path.join(tmpDir, 'launchctl.log');
  fs.writeFileSync(mockLaunchctl, [
    '#!/bin/sh', 'echo "$@" >> "$MOCK_LC_LOG"', 'cmd="$1"',
    'if [ "$MOCK_LC_MODE" = "fail_still_loaded" ]; then',
    '  if [ "$cmd" = "print" ]; then echo "loaded"; exit 0; fi',
    '  echo "denied"; exit 1', 'fi',
    'if [ "$MOCK_LC_MODE" = "clean_unload" ]; then',
    '  if [ "$cmd" = "bootout" ]; then exit 0; fi',
    '  if [ "$cmd" = "print" ]; then echo "Could not find service"; exit 113; fi', 'fi',
    'exit 1\n',
  ].join('\n'), { mode: 0o755 });

  const harnessSwift = [
    'import Foundation', 'import Darwin',
    'struct CdpError: Error, CustomStringConvertible { let msg: String; init(_ m: String) { msg = m }; var description: String { msg } }',
    'enum InstallerI18n { static func tr(_ zh: String, _ en: String) -> String { en } }',
    'let sandboxHome = ProcessInfo.processInfo.environment["SANDBOX_HOME"]!',
    'let mockLaunchctl = ProcessInfo.processInfo.environment["MOCK_LAUNCHCTL"]!',
    'let legacyLaunchAgentLabel = "com.antigravity.cockpit-style.watcher"',
    'let legacyLaunchAgentFileName = "com.antigravity.cockpit-style.watcher.plist"',
    'let watcherExeName = "obsidian-prism-watcher"',
    'func getDefaultInstallDir() -> String { "" }',
    'func normalizeSystemRootPrefix(_ p: String) -> String { p.hasPrefix("/private/var/") ? String(p.dropFirst("/private".count)) : p }',
    'func runProcessSync(executable: String, arguments: [String], mergeErr: Bool = false) -> (code: Int32, stdout: String) {',
    '    let p = Process(); p.executableURL = URL(fileURLWithPath: executable); p.arguments = arguments',
    '    let pipe = Pipe(); p.standardOutput = pipe; if mergeErr { p.standardError = pipe }',
    '    do { try p.run(); p.waitUntilExit() } catch { return (-1, "\\(error)") }',
    '    return (p.terminationStatus, String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? "")',
    '}',
    'enum Runner { ' + exactFn + ' }',
    'do { try Runner.cleanupLegacyUpstreamLaunchAgentIfManaged(installDir: CommandLine.arguments[1]); print("OK") }',
    'catch { fputs("ERR:\\(error)\\n", stderr); exit(42) }',
  ].join('\n');

  const swiftFile = path.join(tmpDir, 'harness.swift');
  const binFile = path.join(tmpDir, 'harness');
  fs.writeFileSync(swiftFile, harnessSwift, 'utf8');
  execFileSync('/usr/bin/swiftc', ['-O', swiftFile, '-o', binFile], { stdio: 'pipe' });

  const sandboxHome = path.join(tmpDir, 'home');
  const laDir = path.join(sandboxHome, 'Library', 'LaunchAgents');
  const installDir = path.join(tmpDir, 'install');
  fs.mkdirSync(laDir, { recursive: true });
  fs.mkdirSync(installDir, { recursive: true });
  const managedExe = path.join(installDir, 'obsidian-prism-watcher');
  const foreignExe = path.join(tmpDir, 'other-watcher');
  fs.writeFileSync(managedExe, '#!/bin/sh\n', { mode: 0o755 });
  fs.writeFileSync(foreignExe, '#!/bin/sh\n', { mode: 0o755 });
  const plistPath = path.join(laDir, 'com.antigravity.cockpit-style.watcher.plist');

  const writePlist = (program, progArg0) => {
    const progXml = program ? `<key>Program</key><string>${program}</string>` : '';
    fs.writeFileSync(plistPath, `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>Label</key><string>com.antigravity.cockpit-style.watcher</string>${progXml}<key>ProgramArguments</key><array><string>${progArg0}</string></array></dict></plist>`, 'utf8');
  };
  const runCase = (mode) => {
    fs.writeFileSync(callLog, '', 'utf8');
    const env = { ...process.env, SANDBOX_HOME: sandboxHome, MOCK_LAUNCHCTL: mockLaunchctl, MOCK_LC_LOG: callLog, MOCK_LC_MODE: mode };
    try {
      return { ok: true, stdout: execFileSync(binFile, [installDir], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), log: fs.readFileSync(callLog, 'utf8') };
    } catch (e) {
      return { ok: false, status: e.status, log: fs.readFileSync(callLog, 'utf8') };
    }
  };

  writePlist(foreignExe, managedExe);
  const resA = runCase('clean_unload');
  assert.equal(resA.ok, true);
  assert.equal(fs.existsSync(plistPath), true, 'Program pointing elsewhere must preserve plist');
  assert.equal(resA.log.trim(), '');

  writePlist('', managedExe);
  const resB = runCase('fail_still_loaded');
  assert.equal(resB.ok, false);
  assert.equal(resB.status, 42);
  assert.equal(fs.existsSync(plistPath), true, 'unload failure with still-loaded agent must preserve plist');

  writePlist('', managedExe);
  const resC = runCase('clean_unload');
  assert.equal(resC.ok, true);
  assert.equal(fs.existsSync(plistPath), false, 'unloaded managed legacy plist must be removed');
});

test('F16: Workspace picker routes uninstalled & corrupted 3D pack to dlc-import-zip offline and executeSceneDlcInstall refuses remote', async (t) => {
  const { doc } = createSettingsMiniDom();
  const makeCtx = (dlcState) => ({
    doc, win: { document: doc }, bridges: dockBridges, uiKit: dockUiKit, t: (k) => k,
    state: { lang: 'en', activeSubtab: 'models', config: { language: 'en', periodicModelPicker: 'standard', showDownloadableContent: true }, dlcState },
    toast: () => {}, patchConfig: async () => ({ ok: true }), callDock: async () => ({ ok: true }),
  });

  const hostA = doc.createElement('div');
  dockWorkspace.render(hostA, makeCtx({ offline: true, packs: [{ id: 'periodic-keyboard-3d', installed: false }] }));
  assert.equal(hostA.querySelector('[data-prism-action="dlc-install"]'), null);
  assert.ok(hostA.querySelector('[data-prism-action="dlc-import-zip"]'));

  const hostB = doc.createElement('div');
  dockWorkspace.render(hostB, makeCtx({ offline: true, packs: [{ id: 'periodic-keyboard-3d', installed: true, corrupted: true }] }));
  assert.equal(hostB.querySelector('[data-prism-action="dlc-repair"]'), null);
  assert.ok(hostB.querySelector('[data-prism-action="dlc-import-zip"]'));

  const tmpDir = makeTmp('ag-r2-f16-');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const installRes = await executeSceneDlcInstall({
    ctx: {}, baseDir: tmpDir, configDir: tmpDir, packId: 'periodic-keyboard-3d', payload: {}, safeDlcOpts: {},
    getDlcService: () => ({}), getWeBridgeService: () => null, readCurrentConfig: () => ({}), triggerBroadcastRefresh: async () => {},
  });
  assert.equal(installRes.ok, false);
  assert.equal(installRes.offline, true);
  assert.equal(installRes.error, 'remote_dlc_disabled_offline');
});

test('F17: UNC and nonlocal paths fail closed with strictly 0 fs.* calls across path-guard, DLC import, and dock RPC', async (t) => {
  const tmpDir = makeTmp('ag-r2-f17-');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const dlcSvc = createDlcManagerService({ dlcDir: path.join(tmpDir, 'dlc') });
  const uncPaths = [
    '\\\\evil-server\\share\\pack.zip',
    '//evil-server/share/pack.zip',
    '\\\\?\\UNC\\evil-server\\share\\pack.zip',
    'file://evil-server/share/pack.zip',
  ];

  const lstatSpy = t.mock.method(fs, 'lstatSync');
  const statSpy = t.mock.method(fs, 'statSync');
  const realpathSpy = t.mock.method(fs, 'realpathSync');
  const readFileSpy = t.mock.method(fs, 'readFileSync');

  for (const p of uncPaths) {
    assert.equal(isBlockedPrivatePathSync(p).blocked, true);
    assert.equal(dlcSvc.importOfflineZip(p).ok, false);
    const rpcRes = await executePrismDockAction(
      'dlc-import-zip', { zipPath: p },
      { baseDir: tmpDir, configDir: tmpDir, readConfig: () => ({ language: 'en' }) }
    );
    assert.equal(rpcRes.ok, false);
  }

  assert.equal(lstatSpy.mock.callCount(), 0);
  assert.equal(statSpy.mock.callCount(), 0);
  assert.equal(realpathSpy.mock.callCount(), 0);
  assert.equal(readFileSpy.mock.callCount(), 0);
});
