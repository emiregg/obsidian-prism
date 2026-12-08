import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { executePrismDockAction } from '../src/daemon/prism-dock-rpc.mjs';
import { DaemonLoop } from '../src/daemon/daemon-loop.mjs';
import {
  cleanupAllSceneWindows,
  parseTasklistVerboseTitles,
  readSceneLedger,
  recordSceneWindow,
} from '../src/daemon/wallpaper-scene-ledger.mjs';
import { createWgcRunner } from '../src/daemon/wallpaper-wgc-runner.mjs';
import { createWeBridgeService } from '../src/daemon/wallpaper-we-bridge.mjs';
import { installLocalEngineDlc } from '../src/daemon/dlc-manager-service.mjs';
import { clearWeConfigParseCache, readWeNativeOverrides } from '../src/daemon/wallpaper-we-props-store.mjs';
import { createWallpaperService } from '../vendor/wallpaper/wallpaper-service.mjs';
import { ChannelServiceManager } from '../src/daemon/channel-services.mjs';
import { WallpaperStudioServer } from '../src/daemon/wallpaper-studio-server.mjs';

function tempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2) + '\n', 'utf8');
}

test('wallpaper module disable writes features.wallpaper false and stops runtime', async () => {
  const root = tempDir('prism-r1-lifecycle-');
  const configDir = path.join(root, 'plugins', 'obsidian-prism');
  const wallpaperConfigPath = path.join(root, 'user', 'obsidian-prism-wallpaper.json');
  writeJson(path.join(root, 'config.json'), { hiddenDockTabs: 'ai', features: { wallpaper: true } });
  writeJson(wallpaperConfigPath, { enabled: true, slots: { dark: {}, light: {} } });
  let stopped = 0;
  let broadcasted = 0;
  try {
    const services = {
      _lazyWallpaperService: { dispose: async () => { stopped += 1; } },
      _wallpaperServicePromise: null,
      stopWallpaperStudioServer: async () => { stopped += 1; },
    };
    const result = await executePrismDockAction('module-disable', { moduleId: 'wallpaper' }, {
      baseDir: root,
      configDir,
      wallpaperConfigPath,
      broadcastConfigRefresh: async () => { broadcasted += 1; },
      stopAllWallpaperRuntime: async () => { stopped += 1; },
      rpc: { channelOrchestrator: { services } },
    });
    assert.equal(result.ok, true);
    assert.equal(result.config.features.wallpaper, false);
    assert.equal(result.config.hiddenDockTabs, 'wallpaper,ai');
    assert.equal(JSON.parse(fs.readFileSync(wallpaperConfigPath, 'utf8')).enabled, false);
    assert.equal(stopped, 1);
    assert.equal(broadcasted, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('scene ledger parses quoted tasklist titles and cleans all but the active window', async () => {
  const root = tempDir('prism-r1-ledger-');
  const ledgerPath = path.join(root, 'scene-windows.json');
  const tasklist = '"wallpaper64.exe","123","Console","1","N/A","456 K","Running","Admin","0:00:01","ObsidianPrismScene_A,Preview"\r\n'
    + '"wallpaper64.exe","124","Console","1","N/A","456 K","Running","Admin","0:00:01","ObsidianPrismScene_B"\r\n';
  const closed = [];
  try {
    assert.deepEqual(parseTasklistVerboseTitles(tasklist), ['ObsidianPrismScene_B']);
    recordSceneWindow('ObsidianPrismScene_A', { weExe: 'wallpaper64.exe' }, { ledgerPath });
    recordSceneWindow('ObsidianPrismScene_B', { weExe: 'wallpaper64.exe' }, { ledgerPath });
    const result = await cleanupAllSceneWindows({
      ledgerPath,
      discoverLive: false,
      keepTitle: 'ObsidianPrismScene_B',
      closeSceneWindowFn: async (title) => { closed.push(title); },
    });
    assert.deepEqual(closed, ['ObsidianPrismScene_A']);
    assert.deepEqual(readSceneLedger({ ledgerPath }).windows.map((entry) => entry.title), ['ObsidianPrismScene_B']);
    assert.deepEqual(result.remainingTitles, ['ObsidianPrismScene_B']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('daemon stopAllWallpaperRuntime disposes the lazy service and marks wallpaper stopped', async () => {
  const root = tempDir('prism-r1-daemon-');
  const ledgerPath = path.join(root, 'scene-windows.json');
  let disposed = 0;
  recordSceneWindow('ObsidianPrismScene_Orphan', { weExe: '' }, { ledgerPath });
  const loop = Object.create(DaemonLoop.prototype);
  loop._lastKnownWeExe = '';
  loop.channelOrchestrator = {
    services: {
      _wallpaperServicePromise: null,
      _lazyWallpaperService: { dispose: async () => { disposed += 1; } },
      stopWallpaperStudioServer: async () => {},
    },
  };
  const originalHome = process.env.PRISM_SCENE_LEDGER_TEST_PATH;
  process.env.PRISM_SCENE_LEDGER_TEST_PATH = ledgerPath;
  try {
    await loop.stopAllWallpaperRuntime();
    assert.equal(disposed, 1);
    assert.equal(loop.channelOrchestrator.services._wallpaperStopped, true);
    assert.equal(loop.channelOrchestrator.services._lazyWallpaperService, null);
  } finally {
    if (originalHome === undefined) delete process.env.PRISM_SCENE_LEDGER_TEST_PATH;
    else process.env.PRISM_SCENE_LEDGER_TEST_PATH = originalHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('DaemonLoop.start skips WallpaperStudioServer on cold start when features.wallpaper is false and module-enable flips it back', async () => {
  const root = tempDir('prism-r1-coldstart-');
  const cfgPath = path.join(root, 'config.json');
  const wpCfgPath = path.join(root, 'obsidian-prism-wallpaper.json');
  const ledgerPath = path.join(root, 'scene-windows.json');
  writeJson(cfgPath, { features: { wallpaper: false }, hiddenDockTabs: 'wallpaper' });
  writeJson(wpCfgPath, { enabled: false, slots: { dark: {}, light: {} } });

  let studioStarts = 0;
  const services = {
    _wallpaperStopped: false,
    markStarted() {},
    markStopping() {},
    startWallpaperStudioServer: async () => { studioStarts += 1; },
    stopWallpaperStudioServer: async () => {},
    disposeAll: async () => {},
  };
  const loop = new DaemonLoop({
    pollIntervalMs: 60000,
    getRootDir: () => root,
    getOverridePort: () => 0,
    getPortFile: () => path.join(root, 'port.txt'),
    getCdp: () => ({ readConfig: () => ({ features: { wallpaper: false } }) }),
    logger: { log() {}, redactSensitiveText: (t) => String(t || ''), flush() {} },
    pidLock: { claimOwnership() {}, isCurrentOwner: () => true, releaseOwnership() {} },
    relaunchGuard: {},
    sessionRegistry: {
      sessions: new Map(),
      detachAll: async () => {},
      clearAllTimers() {},
    },
    channelOrchestrator: {
      services,
      resolveWatchedConfigPath: () => cfgPath,
      syncConfigFingerprintFromDisk() {},
      isWatchedConfigUnchangedPeek: () => true,
      clearFlushTimer() {},
    },
    telemetrySubsystem: { flushUsageDiskCache() {}, releaseIdle() {}, isDisabled: () => true, disposeAll: async () => {} },
    updateStorageSubsystem: { startTimers() {}, stopTimers() {}, triggerDetachedExitArchiveSync() {} },
    invokeRebuildBundle: () => {},
    invokeTick: async () => {},
    invokeVerifyAndHealEntry: async () => {},
    invokeReleaseOwnership: () => {},
    enableCompileCacheGuard: false,
  });

  const prevLedgerEnv = process.env.PRISM_SCENE_LEDGER_TEST_PATH;
  process.env.PRISM_SCENE_LEDGER_TEST_PATH = ledgerPath;
  try {
    loop.start({ claimPid: false, watchFiles: false });
    assert.equal(studioStarts, 0);
    assert.equal(services._wallpaperStopped, true);

    const enabledRes = await executePrismDockAction('module-enable', { moduleId: 'wallpaper' }, {
      baseDir: root,
      configDir: path.join(root, 'plugins', 'obsidian-prism'),
      wallpaperConfigPath: wpCfgPath,
      broadcastConfigRefresh: async () => {},
      rpc: { channelOrchestrator: { services } },
    });
    assert.equal(enabledRes.ok, true);
    assert.equal(enabledRes.config.features.wallpaper, true);
    assert.equal(services._wallpaperStopped, false);
    assert.equal(studioStarts, 1);
  } finally {
    await loop.stop(false);
    if (prevLedgerEnv === undefined) delete process.env.PRISM_SCENE_LEDGER_TEST_PATH;
    else process.env.PRISM_SCENE_LEDGER_TEST_PATH = prevLedgerEnv;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function createDelayedExitChild(readyPort, exitDelayMs = 45) {
  const child = new EventEmitter();
  child.pid = 41000 + Math.floor(Math.random() * 1000);
  child.killed = false;
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = {
    destroyed: false,
    writable: true,
    written: [],
    write(chunk) { this.written.push(String(chunk)); return true; },
  };
  child.kill = () => {
    child.killed = true;
    setTimeout(() => {
      if (child.exitCode === null) {
        child.exitCode = 0;
        child.emit('exit', 0, null);
        child.emit('close', 0, null);
      }
    }, exitDelayMs);
    return true;
  };
  setTimeout(() => {
    child.stdout.emit('data', Buffer.from(`${JSON.stringify({ event: 'ready', port: readyPort, wePid: process.pid, fps: 60 })}\n`));
  }, 5);
  return child;
}

test('wgc-runner awaits child exit on stopLiveBridge, mutes empty-prop scenes with volume:0, and cleans ledger on start failure', async () => {
  const root = tempDir('prism-r1-wgc-');
  const ledgerPath = path.join(root, 'scene-windows.json');
  const applied = [];
  const children = [];
  let failOpen = false;

  const runner = createWgcRunner({
    dlcDir: root,
    sceneLedgerPath: ledgerPath,
    existsSync: () => true,
    stopGraceMs: 20,
    readyTimeoutMs: 250,
    openWaitMs: 5,
    propRetryDelaysMs: [0],
    execFileImpl: (_file, args, _opts, cb) => {
      if (Array.isArray(args) && args.includes('applyProperties')) {
        const idx = args.indexOf('-properties');
        applied.push(JSON.parse(String(args[idx + 1] || '').slice(5, -5)));
      }
      cb(null, '', '');
    },
    spawnImpl: (_file, args) => {
      if (Array.isArray(args) && args.includes('openWallpaper')) {
        const w = new EventEmitter();
        w.unref = () => {};
        if (failOpen) {
          queueMicrotask(() => w.emit('error', new Error('mock_open_fail')));
        }
        return w;
      }
      const c = createDelayedExitChild(59900 + children.length, 50);
      children.push(c);
      return c;
    },
  });

  try {
    const start1 = await runner.startLiveBridge({
      workshopId: '101010',
      projectJsonPath: 'D:\\Workshop\\101010\\project.json',
      weExe: 'C:\\WE\\wallpaper64.exe',
      ffmpegExe: 'C:\\ffmpeg\\ffmpeg.exe',
    });
    assert.equal(start1.ok, true);
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(applied, [{ volume: 0 }]);
    assert.equal(readSceneLedger({ ledgerPath }).windows.length, 1);

    let childExitedBeforeStopResolved = false;
    children[0].once('exit', () => { childExitedBeforeStopResolved = true; });
    await runner.stopLiveBridge({ closeWeWindow: true });
    assert.equal(childExitedBeforeStopResolved, true);
    assert.equal(readSceneLedger({ ledgerPath }).windows.length, 0);

    failOpen = true;
    const failedStart = await runner.startLiveBridge({
      workshopId: '202020',
      projectJsonPath: 'D:\\Workshop\\202020\\project.json',
      weExe: 'C:\\WE\\wallpaper64.exe',
      ffmpegExe: 'C:\\ffmpeg\\ffmpeg.exe',
    });
    assert.equal(failedStart.ok, false);
    assert.equal(failedStart.code, 'we_open_failed');
    assert.equal(readSceneLedger({ ledgerPath }).windows.length, 0);
  } finally {
    await runner.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('we-bridge detectEnvironment deduplicates concurrent calls and caches within TTL', async () => {
  const root = tempDir('prism-r1-env-');
  let calls = 0;
  const bridge = createWeBridgeService({
    baseDir: root,
    envCacheTtlMs: 500,
    detectEnvironmentImpl: async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 20));
      return { ok: true, supported: false, reason: 'mock', seq: calls };
    },
  });
  try {
    const [a, b, c] = await Promise.all([
      bridge.detectEnvironment(false),
      bridge.detectEnvironment(false),
      bridge.detectEnvironment(false),
    ]);
    assert.equal(calls, 1);
    assert.equal(a.seq, 1);
    assert.equal(b.seq, 1);
    assert.equal(c.seq, 1);
    const d = await bridge.detectEnvironment(false);
    assert.equal(calls, 1);
    assert.equal(d.seq, 1);
    const e = await bridge.detectEnvironment(true);
    assert.equal(calls, 2);
    assert.equal(e.seq, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('selectSteamItem switchEpoch monotonic guard rejects superseded switch', async () => {
  const root = tempDir('prism-r1-epoch-');
  const steamRoot = path.join(root, 'workshop', 'content', '431960');
  const sceneA = path.join(steamRoot, '111001');
  const sceneB = path.join(steamRoot, '111002');
  fs.mkdirSync(sceneA, { recursive: true });
  fs.mkdirSync(sceneB, { recursive: true });
  fs.writeFileSync(path.join(sceneA, 'project.json'), JSON.stringify({ type: 'scene', title: 'SceneA', preview: 'preview.jpg' }));
  fs.writeFileSync(path.join(sceneB, 'project.json'), JSON.stringify({ type: 'scene', title: 'SceneB', preview: 'preview.jpg' }));
  const tinyJpg = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0x01, 0xFF, 0xD9]);
  fs.writeFileSync(path.join(sceneA, 'preview.jpg'), tinyJpg);
  fs.writeFileSync(path.join(sceneB, 'preview.jpg'), tinyJpg);

  const dlcDir = path.join(root, 'dlc');
  assert.equal(installLocalEngineDlc('wallpaper-scene-engine', { baseDir: root, dlcDir, platform: 'win32', arch: 'x64' }).ok, true);
  const mockWgcExe = path.join(root, 'mock-bin', 'obsidian-prism-wgc-bridge.exe');
  fs.mkdirSync(path.dirname(mockWgcExe), { recursive: true });
  fs.writeFileSync(mockWgcExe, Buffer.from('MZ'));

  let envDelaySeq = 0;
  const svc = createWallpaperService({
    baseDir: root,
    configPath: path.join(root, 'wallpaper.json'),
    dlcDir,
    platform: 'win32',
    arch: 'x64',
    detectEnvironmentImpl: async () => {
      envDelaySeq += 1;
      const mySeq = envDelaySeq;
      await new Promise((r) => setTimeout(r, mySeq === 1 ? 60 : 5));
      return {
        ok: true, supported: true, weExe: 'C:\\WE\\wallpaper64.exe', ffmpegExe: 'C:\\ffmpeg\\ffmpeg.exe',
        preferredEncoder: 'libx264', wgcAvailable: true, wgcBridgeExe: mockWgcExe,
      };
    },
    wgcRunner: {
      startLiveBridge: async ({ workshopId }) => ({ ok: true, port: 59100, token: 't', width: 1280, height: 720, fps: 60, workshopId, switchSeq: 1 }),
      stopLiveBridge: async () => ({ ok: true }),
      enterWarmStandby: async () => ({ ok: true }),
      getActiveBridge: () => null,
      getState: () => ({ state: 'IDLE', starting: false, baking: false }),
      dispose: async () => {},
    },
  });

  try {
    await svc.handleRpc('authorize-steam', { path: steamRoot });
    svc.scanSteamLibrary();
    const pA = svc.handleRpc('select-steam', { workshopId: '111001', slot: 'dark' });
    const pB = svc.handleRpc('select-steam', { workshopId: '111002', slot: 'dark' });
    const [resA, resB] = await Promise.all([pA, pB]);
    assert.equal(resA.ok, false);
    assert.equal(resA.code, 'superseded');
    assert.equal(resB.ok, true);
    assert.equal(svc.getConfigSync().slots.dark.source.steamId, '111002');
  } finally {
    await svc.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('props-store caches WE config.json by mtimeMs+size and media-stream serveSteamThumb supports ETag 304', async () => {
  const root = tempDir('prism-r1-cache-');
  const weCfg = path.join(root, 'config.json');
  writeJson(weCfg, {
    User: {
      wproperties: {
        'C:/workshop/content/431960/334455/project.json': { Monitor0: { speed: { value: 2.2 } } },
      },
    },
  });

  clearWeConfigParseCache();
  const origReadFileSync = fs.readFileSync;
  let cfgReadCount = 0;
  fs.readFileSync = function wrappedRead(filePath, ...rest) {
    if (path.resolve(String(filePath)) === path.resolve(weCfg)) cfgReadCount += 1;
    return origReadFileSync.call(fs, filePath, ...rest);
  };
  try {
    const first = readWeNativeOverrides('C:\\WE\\wallpaper64.exe', '334455', {}, { weConfigPath: weCfg });
    const second = readWeNativeOverrides('C:\\WE\\wallpaper64.exe', '334455', {}, { weConfigPath: weCfg });
    assert.equal(first.overrides.speed, 2.2);
    assert.equal(second.overrides.speed, 2.2);
    assert.equal(cfgReadCount, 1);

    writeJson(weCfg, {
      User: {
        wproperties: {
          'C:/workshop/content/431960/334455/project.json': { Monitor0: { speed: { value: 4.44 } } },
        },
      },
    });
    const third = readWeNativeOverrides('C:\\WE\\wallpaper64.exe', '334455', {}, { weConfigPath: weCfg });
    assert.equal(third.overrides.speed, 4.44);
    assert.equal(cfgReadCount, 2);
  } finally {
    fs.readFileSync = origReadFileSync;
    clearWeConfigParseCache();
  }

  const steamRoot = path.join(root, 'workshop', 'content', '431960');
  const itemDir = path.join(steamRoot, '556677');
  fs.mkdirSync(itemDir, { recursive: true });
  const thumbPath = path.join(itemDir, 'preview.jpg');
  fs.writeFileSync(thumbPath, Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0x01, 0xFF, 0xD9]));
  fs.writeFileSync(path.join(itemDir, 'bg.mp4'), Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6D, 0x70, 0x34, 0x32, 0x00, 0x00, 0x00, 0x00]));
  fs.writeFileSync(path.join(itemDir, 'project.json'), JSON.stringify({ type: 'video', title: 'ThumbTest', file: 'bg.mp4', preview: 'preview.jpg' }));

  const svc = createWallpaperService({
    baseDir: root,
    configPath: path.join(root, 'wallpaper-thumb.json'),
    dlcDir: path.join(root, 'dlc-thumb'),
    platform: 'win32',
  });

  const runMockThumb = (headers = {}) => new Promise((resolve) => {
    const res = new EventEmitter();
    res.headers = {};
    res.statusCode = 0;
    res.chunks = [];
    res.destroyed = false;
    res.writeHead = (code, hdrs = {}) => { res.statusCode = code; res.headers = { ...res.headers, ...hdrs }; };
    res.write = (chunk) => { res.chunks.push(chunk); return true; };
    res.end = (chunk) => {
      if (chunk) res.chunks.push(chunk);
      resolve({ statusCode: res.statusCode, headers: res.headers, body: Buffer.concat(res.chunks.map((c) => Buffer.isBuffer(c) ? c : Buffer.from(c))) });
    };
    res.destroy = () => { res.destroyed = true; };
    svc.serveSteamThumb({ method: 'GET', headers }, res, '556677');
  });

  try {
    await svc.handleRpc('authorize-steam', { path: steamRoot });
    svc.scanSteamLibrary();
    const r1 = await runMockThumb({});
    assert.equal(r1.statusCode, 200);
    assert.ok(r1.headers.ETag);
    assert.equal(r1.headers['Cache-Control'], 'private, max-age=300');

    const r2 = await runMockThumb({ 'if-none-match': r1.headers.ETag });
    assert.equal(r2.statusCode, 304);
    assert.equal(r2.body.length, 0);
  } finally {
    await svc.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cleanupAllSceneWindows closes unregistered live scene windows via resolveWeExeFn even when ledger is empty', async () => {
  const root = tempDir('prism-orphan-live-');
  const ledgerPath = path.join(root, 'missing-ledger.json');
  const commands = [];
  try {
    const res = await cleanupAllSceneWindows({
      ledgerPath,
      weExe: '',
      discoverLive: true,
      discoverLiveTitlesFn: async () => ['ObsidianPrismScene_Ghost99'],
      resolveWeExeFn: async () => 'C:\\Steam\\wallpaper64.exe',
      execFileImpl: (file, args, _opts, cb) => {
        commands.push({ file, args });
        cb(null, '', '');
      },
    });
    assert.equal(res.ok, true);
    assert.deepEqual(res.closedTitles, ['ObsidianPrismScene_Ghost99']);
    assert.equal(res.weExe, 'C:\\Steam\\wallpaper64.exe');
    assert.equal(commands.length, 1);
    assert.deepEqual(commands[0].args, ['-control', 'closeWallpaper', '-location', 'ObsidianPrismScene_Ghost99']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ChannelServiceManager.syncOptionalServices stops WallpaperStudioServer (real ECONNREFUSED) when features.wallpaper=false or hiddenDockTabs includes wallpaper, and restarts on re-enable', async () => {
  const root = tempDir('prism-wp-sync-disable-');
  let disposed = 0;
  let mgr = null;
  try {
    const studioSrv = new WallpaperStudioServer({
      rootDir: path.resolve(import.meta.dirname, '..'),
      studioWebPort: 0,
      studioUiToken: 'test-wp-token',
      executeWallpaperRpc: async () => ({ ok: true, config: { enabled: true } }),
    });
    mgr = new ChannelServiceManager({
      rootDir: path.resolve(import.meta.dirname, '..'),
      sidecarDataDir: root,
      wallpaperStudioServer: studioSrv,
      wallpaperService: { dispose: async () => { disposed += 1; } },
    });
    mgr.markStarted();
    const startRes = await mgr.startWallpaperStudioServer();
    assert.equal(startRes.started, true);
    const firstPort = studioSrv.getPort();
    assert.ok(firstPort > 0, 'WallpaperStudioServer should listen on ephemeral loopback port');
    const liveRes = await fetch(`http://127.0.0.1:${firstPort}/api/wallpaper/state?token=test-wp-token`);
    assert.equal(liveRes.status, 200);

    await mgr.syncOptionalServices({ features: { wallpaper: false }, hiddenDockTabs: '', sidebarStudio: 'off', aiChannel: 'off' });
    assert.equal(disposed, 1, 'disabling wallpaper must dispose _lazyWallpaperService');
    assert.equal(studioSrv.getPort(), 0, 'disabling wallpaper must close WallpaperStudioServer');
    assert.equal(mgr._wallpaperStopped, true);
    await assert.rejects(
      fetch(`http://127.0.0.1:${firstPort}/api/wallpaper/state?token=test-wp-token`),
      (err) => err?.cause?.code === 'ECONNREFUSED' || err?.code === 'ECONNREFUSED'
    );

    await mgr.syncOptionalServices({ features: { wallpaper: true }, hiddenDockTabs: '', sidebarStudio: 'off', aiChannel: 'off' });
    assert.equal(mgr._wallpaperStopped, false);
    const restartedPort = studioSrv.getPort();
    assert.ok(restartedPort > 0, 're-enabling wallpaper must restart WallpaperStudioServer');
    const reLiveRes = await fetch(`http://127.0.0.1:${restartedPort}/api/wallpaper/state?token=test-wp-token`);
    assert.equal(reLiveRes.status, 200);

    await mgr.syncOptionalServices({ features: { wallpaper: true }, hiddenDockTabs: 'wallpaper', sidebarStudio: 'off', aiChannel: 'off' });
    assert.equal(studioSrv.getPort(), 0, 'hiddenDockTabs=wallpaper must close WallpaperStudioServer');
    await assert.rejects(
      fetch(`http://127.0.0.1:${restartedPort}/api/wallpaper/state?token=test-wp-token`),
      (err) => err?.cause?.code === 'ECONNREFUSED' || err?.code === 'ECONNREFUSED'
    );
  } finally {
    await mgr?.disposeAll?.();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
