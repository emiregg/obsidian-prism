import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import {
  WGC_RUNNER_STATES,
  connectLoopbackWebSocket,
  createWgcRunner,
  resolveWgcBridgeExePath,
} from '../src/daemon/wallpaper-wgc-runner.mjs';
import { detectWeEnvironment, computePropertiesHash } from '../src/daemon/wallpaper-we-bridge.mjs';
import { installLocalEngineDlc, uninstallDlcPackage } from '../src/daemon/dlc-manager-service.mjs';
import { connectWs, sendBridgeControl } from '../src/daemon/wgc-transport.mjs';
import { executePrismDockAction } from '../src/daemon/prism-dock-rpc.mjs';
import { createWallpaperService } from '../vendor/wallpaper/wallpaper-service.mjs';

function makeTmp(prefix = 'prism-wgc-runner-') {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeSampleMp4(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const buf = Buffer.alloc(64, 0);
  buf.writeUInt32BE(24, 0);
  buf.write('ftypmp42', 4, 'ascii');
  fs.writeFileSync(filePath, buf);
}

function makeSampleJpg(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]));
}

function createFakeWgcChild({ autoReadyPort = 54321, readyDelayMs = 15, splitChunks = false, failEvent = null, exitOnStdinEnd = false } = {}) {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.stdinWrites = [];
  proc.stdin = {
    destroyed: false,
    write(chunk) { proc.stdinWrites.push(String(chunk)); return true; },
    end() {
      proc.stdin.destroyed = true;
      if (exitOnStdinEnd && !proc.killed) {
        proc.killed = true;
        queueMicrotask(() => { proc.emit('exit', 0, null); proc.emit('close', 0, null); });
      }
    },
  };
  proc.killed = false;
  proc.kill = (sig) => {
    proc.killed = true;
    proc.killSignal = sig || 'SIGTERM';
    queueMicrotask(() => { proc.emit('exit', null, proc.killSignal); proc.emit('close', null, proc.killSignal); });
    return true;
  };
  if (autoReadyPort || failEvent) {
    setTimeout(() => {
      if (proc.killed) return;
      const line = failEvent
        ? `${JSON.stringify(failEvent)}\n`
        : `${JSON.stringify({ event: 'ready', port: autoReadyPort, width: 1920, height: 1080, fps: 30 })}\n`;
      if (splitChunks) {
        const mid = Math.floor(line.length / 2);
        proc.stdout.emit('data', Buffer.from(line.slice(0, mid)));
        setTimeout(() => proc.stdout.emit('data', Buffer.from(line.slice(mid))), 5);
      } else {
        proc.stdout.emit('data', Buffer.from(line));
      }
    }, readyDelayMs);
  }
  return proc;
}

function encodeServerTextFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  const hdr = Buffer.allocUnsafe(4);
  hdr[0] = 0x81;
  hdr[1] = 126;
  hdr.writeUInt16BE(payload.length, 2);
  return Buffer.concat([hdr, payload]);
}

function decodeFirstClientFrame(buf) {
  if (buf.length < 6) return null;
  const opcode = buf[0] & 0x0f;
  if (opcode !== 0x1) return null;
  const masked = (buf[1] & 0x80) !== 0;
  let len = buf[1] & 0x7f;
  let off = 2;
  if (len === 126) { len = buf.readUInt16BE(2); off = 4; }
  const mask = masked ? buf.subarray(off, off + 4) : null;
  const start = off + (masked ? 4 : 0);
  if (buf.length < start + len) return null;
  const out = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 1) out[i] = masked ? (buf[start + i] ^ mask[i & 3]) : buf[start + i];
  return out.toString('utf8');
}

test('resolveWgcBridgeExePath 与 detectWeEnvironment 优先匹配 bin/obsidian-prism-wgc-bridge.exe', async () => {
  const dlcDir = path.resolve('/tmp/prism-dlc-root');
  assert.equal(
    resolveWgcBridgeExePath({ dlcDir }),
    path.join(dlcDir, 'wallpaper-scene-engine', 'bin', 'obsidian-prism-wgc-bridge.exe')
  );
  const rootDir = path.resolve('/tmp/prism-root');
  assert.equal(
    resolveWgcBridgeExePath({ rootDir }),
    path.join(rootDir, 'dlc', 'wallpaper-scene-engine', 'bin', 'obsidian-prism-wgc-bridge.exe')
  );
  const explicitExe = path.resolve('/tmp/custom-wgc.exe');
  assert.equal(resolveWgcBridgeExePath({ wgcBridgeExe: explicitExe }), explicitExe);

  const binExe = path.join(dlcDir, 'wallpaper-scene-engine', 'bin', 'obsidian-prism-wgc-bridge.exe');
  const res = await detectWeEnvironment({
    platform: 'win32',
    dlcDir,
    execFileImpl: (_f, _a, _o, cb) => cb(new Error('skip'), '', ''),
    existsSync: (p) => String(p).toLowerCase() === binExe.toLowerCase(),
    env: { PATH: '' },
  });
  assert.equal(res.wgcAvailable, true);
  assert.equal(res.wgcBridgeExe, binExe);
  assert.equal(res.engineMode, 'live-wgc');
});

test('startLiveBridge 互斥锁防并发双击、CLI 传参规范、stdout 分片握手与失败清理', async () => {
  const execCalls = [];
  const weSpawnCalls = [];
  const spawnCalls = [];
  let closeWindowCalls = 0;
  let portSeq = 55000;

  const runner = createWgcRunner({
    dlcDir: 'C:\\PrismTest\\dlc',
    existsSync: () => true,
    stopGraceMs: 20,
    openWaitMs: 5,
    readyTimeoutMs: 200,
    weBridge: {
      closeSceneWindow: async () => { closeWindowCalls += 1; return { ok: true, closed: true }; },
    },
    execFileImpl: (file, args, _opts, cb) => {
      execCalls.push({ file, args });
      cb(null, '', '');
    },
    spawnImpl: (file, args, spawnOpts) => {
      if (Array.isArray(args) && args.includes('openWallpaper')) {
        const weChild = new EventEmitter();
        weChild.killed = false;
        weChild.unrefCalled = false;
        weChild.unref = () => { weChild.unrefCalled = true; };
        weChild.kill = () => { weChild.killed = true; };
        weSpawnCalls.push({ file, args, spawnOpts, child: weChild });
        return weChild;
      }
      const child = createFakeWgcChild({ autoReadyPort: ++portSeq, readyDelayMs: 20, splitChunks: true });
      spawnCalls.push({ file, args, spawnOpts, child });
      return child;
    },
  });

  const sigtermBefore = process.listenerCount('SIGTERM');
  const exitBefore = process.listenerCount('exit');
  try {
    assert.equal(runner.isWgcBridgeReady(), true);
    const params = {
      workshopId: '112233',
      projectJsonPath: 'D:\\Workshop\\112233\\project.json',
      weExe: 'C:\\WE\\wallpaper64.exe',
      ffmpegExe: 'C:\\ffmpeg\\ffmpeg.exe',
      preferredEncoder: 'h264_nvenc',
      width: 1920,
      height: 1080,
      fps: 30,
      savedProps: { bloom: true, speed: 1.5 },
    };

    // 并发双击同一场景 -> 串行互斥，仅拉起 1 次 WGC 桥，第二次复用
    const [r1, r2] = await Promise.all([runner.startLiveBridge(params), runner.startLiveBridge(params)]);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(r2.reused, true);
    assert.equal(r1.port, r2.port);
    assert.equal(r1.token, r2.token);
    assert.match(r1.token, /^[0-9a-f]{48}$/);
    assert.equal(spawnCalls.length, 1);

    // 验证冷启动 openWallpaper 走 detached + windowsHide:true + unref + 边缘坐标 -x/-y + ready 后下发 applyProperties
    assert.equal(weSpawnCalls.length, 1);
    const weSp = weSpawnCalls[0];
    assert.equal(weSp.spawnOpts.detached, true);
    assert.equal(weSp.spawnOpts.stdio, 'ignore');
    assert.equal(weSp.spawnOpts.windowsHide, true);
    assert.equal(weSp.child.unrefCalled, true);
    assert.equal(weSp.child.killed, false);
    assert.ok(weSp.args.includes('openWallpaper'));
    assert.ok(weSp.args.includes('-playInWindow'));
    assert.match(String(weSp.args[weSp.args.indexOf('-playInWindow') + 1] || ''), /^ObsidianPrismScene_[a-z0-9]+_\d+$/);
    assert.equal(weSp.args[weSp.args.indexOf('-x') + 1], '-32000', '默认冷启必须离屏压底');
    assert.equal(weSp.args[weSp.args.indexOf('-y') + 1], '-32000');
    assert.equal(weSp.args.includes('-activate'), false, '默认冷启不得传 -activate');
    await new Promise((r) => setTimeout(r, 690));
    const propsCall = execCalls.find((c) => c.args.includes('applyProperties'));
    assert.ok(propsCall);
    assert.ok(propsCall.args.includes('-location'));

    // 验证 WGC 桥 spawn 数组参数与 0 shell（含 --wait-ms 18000）
    const sp = spawnCalls[0];
    assert.equal(sp.spawnOpts.windowsHide, true);
    assert.equal(sp.spawnOpts.shell, undefined);
    assert.ok(sp.args.includes('--window-title'));
    assert.ok(sp.args.includes('--port'));
    assert.ok(sp.args.includes('--token'));
    assert.ok(sp.args.includes('--encoder'));
    assert.ok(sp.args.includes('h264_nvenc'));
    assert.ok(sp.args.includes('--wait-ms'));
    assert.ok(sp.args.includes('18000'));
    assert.ok(sp.args.includes('--parent-pid'));
    assert.ok(sp.args.includes(String(process.pid)));

    // 切换到兼容新场景（同尺寸/fps/windowTitle）-> 复用同桥不杀 ffmpeg/WS，走 prepare_switch -> openWallpaper -> rebind
    const r3 = await runner.startLiveBridge({
      ...params,
      workshopId: '445566',
      projectJsonPath: 'D:\\Workshop\\445566\\project.json',
      previewUrl: 'http://127.0.0.1:45555/wp/445566/preview.jpg',
    });
    assert.equal(r3.ok, true);
    assert.equal(r3.workshopId, '445566');
    assert.equal(r3.reused, true);
    assert.equal(r3.reusedBridge, true);
    assert.equal(r3.port, r1.port);
    assert.equal(r3.token, r1.token);
    assert.equal(r3.previewUrl, 'http://127.0.0.1:45555/wp/445566/preview.jpg');
    assert.ok(r3.switchSeq > r1.switchSeq);
    assert.equal(spawnCalls.length, 1);
    assert.equal(spawnCalls[0].child.killed, false);
    assert.equal(weSpawnCalls.length, 2);
    const hotCmds = spawnCalls[0].child.stdinWrites.map((l) => JSON.parse(l.trim()));
    assert.equal(hotCmds[0].type, 'prepare_switch');
    assert.equal(hotCmds[1].type, 'rebind');
    assert.equal(hotCmds[1].switchSeq, r3.switchSeq);

    // 切换到不兼容尺寸 -> 先停旧桥关旧窗再启新桥
    const r4 = await runner.startLiveBridge({
      ...params,
      workshopId: '778800',
      projectJsonPath: 'D:\\Workshop\\778800\\project.json',
      width: 2560,
      height: 1440,
    });
    assert.equal(r4.ok, true);
    assert.equal(r4.reused, false);
    assert.equal(r4.workshopId, '778800');
    assert.equal(spawnCalls.length, 2);
    assert.equal(spawnCalls[0].child.killed, true);
    assert.ok(closeWindowCalls >= 1);

    // 停止桥并验证关闭窗口与清空活跃态
    const stopRes = await runner.stopLiveBridge({ closeWeWindow: true });
    assert.equal(stopRes.ok, true);
    assert.equal(stopRes.stopped, true);
    assert.equal(runner.getActiveBridge(), null);
    assert.equal(runner.getState().state, WGC_RUNNER_STATES.IDLE);
    assert.equal(spawnCalls[1].child.killed, true);
  } finally {
    await runner.dispose();
  }
  assert.equal(process.listenerCount('SIGTERM'), sigtermBefore, 'dispose 后必须解绑 SIGTERM 看门狗');
  assert.equal(process.listenerCount('exit'), exitBefore, 'dispose 后必须解绑 exit 看门狗');

  // 握手返回 error 事件 -> 自动清理子进程与 WE 窗
  let errCleanupClosed = 0;
  let errChild = null;
  const failRunner = createWgcRunner({
    dlcDir: 'C:\\PrismTest\\dlc',
    existsSync: () => true,
    openWaitMs: 5,
    readyTimeoutMs: 200,
    weBridge: { closeSceneWindow: async () => { errCleanupClosed += 1; } },
    execFileImpl: (_f, _a, _o, cb) => cb(null, '', ''),
    spawnImpl: (_f, args) => {
      if (Array.isArray(args) && args.includes('openWallpaper')) {
        const w = new EventEmitter();
        w.unref = () => {};
        return w;
      }
      errChild = createFakeWgcChild({ autoReadyPort: 0, readyDelayMs: 10, failEvent: { event: 'error', code: 'hwnd_not_found', message: 'window missing' } });
      queueMicrotask(() => {
        if (!errChild.killed) errChild.stdout.emit('data', Buffer.from(`${JSON.stringify({ event: 'listening', windowTitle: 'ObsidianPrismScene' })}\n`));
      });
      return errChild;
    },
  });
  try {
    const failRes = await failRunner.startLiveBridge({
      workshopId: '998877',
      projectJsonPath: 'D:\\Workshop\\998877\\project.json',
      weExe: 'C:\\WE\\wallpaper64.exe',
      ffmpegExe: 'C:\\ffmpeg\\ffmpeg.exe',
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.code, 'hwnd_not_found');
    assert.equal(errChild.killed, true);
    assert.equal(errCleanupClosed, 1);
  } finally {
    await failRunner.dispose();
  }
});

test('requestBakeViaWgc Mock WS、真实 127.0.0.1 RFC6455 回环 WS 与 fallbackToGdigrab', async () => {
  // 1) 未运行桥 -> 回落 gdigrab
  const idleRunner = createWgcRunner({ existsSync: () => false });
  const idleBake = await idleRunner.requestBakeViaWgc({ outputPath: 'C:\\out\\a.mp4' });
  assert.equal(idleBake.ok, false);
  assert.equal(idleBake.fallbackToGdigrab, true);
  assert.equal(idleBake.reason, 'wgc_not_running');

  // 2) DI wsConnectImpl Mock 成功与进度回调
  const progressEvents = [];
  const sentPayloads = [];
  const mockRunner = createWgcRunner({
    dlcDir: 'C:\\PrismTest\\dlc',
    existsSync: () => true,
    openWaitMs: 5,
    stopGraceMs: 10,
    weBridge: { closeSceneWindow: async () => ({ ok: true }) },
    execFileImpl: (_f, _a, _o, cb) => cb(null, '', ''),
    spawnImpl: (_f, args) => {
      if (Array.isArray(args) && args.includes('openWallpaper')) {
        const w = new EventEmitter();
        w.unref = () => {};
        return w;
      }
      return createFakeWgcChild({ autoReadyPort: 56123, readyDelayMs: 5 });
    },
    wsConnectImpl: async (_url, handlers) => ({
      send(raw) {
        const msg = JSON.parse(raw);
        sentPayloads.push(msg);
        if (msg.type === 'bake') {
          queueMicrotask(() => {
            handlers.onMessage?.(JSON.stringify({ type: 'bake_progress', pct: 50 }));
            handlers.onMessage?.(JSON.stringify({ type: 'bake_done', ok: true, outputPath: msg.outputPath, bytes: 204800 }));
          });
        }
      },
      close() {},
    }),
  });
  try {
    const started = await mockRunner.startLiveBridge({
      workshopId: '223344',
      projectJsonPath: 'D:\\Workshop\\223344\\project.json',
      weExe: 'C:\\WE\\wallpaper64.exe',
      ffmpegExe: 'C:\\ffmpeg\\ffmpeg.exe',
    });
    assert.equal(started.ok, true);
    const bakeRes = await mockRunner.requestBakeViaWgc({
      outputPath: 'C:\\cache\\223344_abcdef012345.mp4',
      durationSec: 12,
      onProgress: (p) => progressEvents.push(p.pct),
    });
    assert.equal(bakeRes.ok, true);
    assert.equal(bakeRes.via, 'wgc');
    assert.equal(bakeRes.bytes, 204800);
    assert.deepEqual(progressEvents, [50]);
    assert.equal(sentPayloads[0].type, 'bake');
    assert.equal(sentPayloads[0].durationSec, 12);
  } finally {
    await mockRunner.dispose();
  }

  // 3) 真实 127.0.0.1 RFC 6455 WebSocket 服务端验证零依赖内置客户端
  let serverReceivedText = '';
  const wsServer = http.createServer();
  wsServer.on('upgrade', (req, socket) => {
    socket.on('error', () => {});
    const key = req.headers['sec-websocket-key'];
    const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    socket.on('data', (chunk) => {
      if ((chunk[0] & 0x0f) === 0x8) { try { socket.end(); } catch {} return; }
      const text = decodeFirstClientFrame(chunk);
      if (text && !socket.destroyed) {
        serverReceivedText = text;
        socket.write(encodeServerTextFrame(JSON.stringify({ type: 'bake_progress', pct: 80 })));
        socket.write(encodeServerTextFrame(JSON.stringify({ type: 'bake_done', ok: true, bytes: 98765 })));
      }
    });
  });
  await new Promise((r) => wsServer.listen(0, '127.0.0.1', r));
  const wsPort = wsServer.address().port;
  try {
    const msgs = [];
    let resolveDone;
    const donePromise = new Promise((r) => { resolveDone = r; });
    const client = await connectLoopbackWebSocket(`ws://127.0.0.1:${wsPort}/stream?token=abc`, {
      onMessage: (t) => {
        msgs.push(JSON.parse(t));
        if (msgs.length >= 2) resolveDone();
      },
    });
    client.sendJson({ type: 'bake', outputPath: 'C:\\x.mp4', durationSec: 10 });
    await Promise.race([donePromise, new Promise((r) => setTimeout(r, 1500))]);
    client.close();
    assert.equal(JSON.parse(serverReceivedText).type, 'bake');
    assert.equal(msgs.length, 2);
    assert.equal(msgs[0].pct, 80);
    assert.equal(msgs[1].bytes, 98765);
  } finally {
    await new Promise((r) => wsServer.close(r));
  }
});

test('WallpaperService + PrismDock RPC: select-steam live-wgc、不落盘 token、切离清理与 we-scene-switch-mode 双向切换', async () => {
  const tmp = makeTmp('prism-wgc-svc-');
  const dlcDir = path.join(tmp, 'dlc');
  const configPath = path.join(tmp, 'obsidian-prism-wallpaper.json');
  const steamRoot = path.join(tmp, 'workshop', '431960');
  const sceneDir = path.join(steamRoot, '667788');
  const videoDir = path.join(steamRoot, '667799');
  const wgcBinExe = path.join(tmp, 'mock-bin', 'obsidian-prism-wgc-bridge.exe');

  fs.mkdirSync(sceneDir, { recursive: true });
  fs.writeFileSync(path.join(sceneDir, 'project.json'), JSON.stringify({
    title: 'Live Neon Scene',
    type: 'scene',
    preview: 'preview.jpg',
    general: { properties: { bloom: { type: 'bool', value: true } } },
  }));
  makeSampleJpg(path.join(sceneDir, 'preview.jpg'));

  fs.mkdirSync(videoDir, { recursive: true });
  fs.writeFileSync(path.join(videoDir, 'project.json'), JSON.stringify({
    title: 'Normal Video',
    type: 'video',
    file: 'loop.mp4',
    preview: 'preview.jpg',
  }));
  makeSampleMp4(path.join(videoDir, 'loop.mp4'));
  makeSampleJpg(path.join(videoDir, 'preview.jpg'));

  assert.equal(installLocalEngineDlc('wallpaper-scene-engine', { baseDir: tmp, dlcDir, platform: 'win32', arch: 'x64' }).ok, true);
  fs.mkdirSync(path.dirname(wgcBinExe), { recursive: true });
  fs.writeFileSync(wgcBinExe, Buffer.from('MZ-mock-wgc-bridge'));

  let spawnCount = 0;
  let lastChild = null;
  let closeCalls = 0;
  let refreshCount = 0;

  const svc = createWallpaperService({
    baseDir: tmp,
    configPath,
    dlcDir,
    wgcBridgeExe: wgcBinExe,
    platform: 'win32',
    arch: 'x64',
    openWaitMs: 5,
    stopGraceMs: 10,
    readyTimeoutMs: 250,
    detectEnvironmentImpl: async () => ({
      ok: true,
      supported: true,
      weExe: 'C:\\WE\\wallpaper64.exe',
      ffmpegExe: 'C:\\ffmpeg\\ffmpeg.exe',
      preferredEncoder: 'h264_nvenc',
      encoders: { h264_nvenc: true, libx264: true, nvenc: true },
      captureModes: { gdigrab: true, ddagrab: false },
      wgcAvailable: true,
      wgcBridgeExe: wgcBinExe,
      engineMode: 'live-wgc',
    }),
    execFileImpl: (_file, args, _opts, cb) => {
      if (Array.isArray(args) && args.includes('closeWallpaper')) closeCalls += 1;
      cb(null, '', '');
    },
    spawnImpl: (_file, args) => {
      if (Array.isArray(args) && args.includes('openWallpaper')) {
        const w = new EventEmitter();
        w.unref = () => {};
        return w;
      }
      spawnCount += 1;
      lastChild = createFakeWgcChild({ autoReadyPort: 57000 + spawnCount, readyDelayMs: 5 });
      return lastChild;
    },
    wsConnectImpl: async (_url, handlers) => ({
      send(raw) {
        const msg = JSON.parse(raw);
        if (msg.type === 'bake') {
          makeSampleMp4(msg.outputPath);
          queueMicrotask(() => {
            handlers.onMessage?.(JSON.stringify({ type: 'bake_progress', pct: 100 }));
            handlers.onMessage?.(JSON.stringify({ type: 'bake_done', ok: true, outputPath: msg.outputPath, bytes: 64 }));
          });
        }
      },
      close() {},
    }),
  });

  try {
    await svc.handleRpc('authorize-steam', { path: steamRoot });
    await svc.handleRpc('scan-steam');

    // 1) we-scene-env 报告 wgcBridgeReady + engineMode
    const envRes = await svc.handleRpc('we-scene-env', {});
    assert.equal(envRes.wgcBridgeReady, true);
    assert.equal(envRes.wgcBridgePath, wgcBinExe);
    assert.equal(envRes.engineMode, 'live-wgc');
    assert.equal(envRes.liveActiveWorkshopId, '');

    // 2) select-steam 自动启动 live-wgc，内存注入 liveScene，磁盘 0 token / port
    const selRes = await svc.handleRpc('select-steam', { workshopId: '667788', slot: 'dark' });
    assert.equal(selRes.ok, true);
    assert.equal(selRes.engineMode, 'live-wgc');
    assert.equal(selRes.liveScene.workshopId, '667788');
    assert.equal(selRes.liveScene.port, 57001);
    assert.match(selRes.liveScene.token, /^[0-9a-f]{48}$/);
    assert.equal(selRes.config.slots.dark.mediaType, 'live-scene');
    assert.equal(selRes.config.liveScene.port, 57001);
    assert.equal(selRes.config.slotMediaMeta.dark.liveScene.token, selRes.liveScene.token);
    assert.ok(selRes.config.slotMediaMeta.dark.previewUrl.includes('/wallpaper/'));

    const diskText = fs.readFileSync(configPath, 'utf8');
    assert.equal(diskText.includes(selRes.liveScene.token), false, 'WGC token 绝不可写入磁盘配置');
    assert.equal(diskText.includes('"liveScene"'), false, 'volatile liveScene 绝不可写入磁盘配置');
    assert.equal(diskText.includes('57001'), false, 'volatile port 绝不可写入磁盘配置');

    const envActive = await svc.handleRpc('we-scene-env', {});
    assert.equal(envActive.liveActiveWorkshopId, '667788');

    // 3) 通过 Prism Dock RPC we-scene-switch-mode 切到 baked-loop（经 WGC 录播固化并立即真关窗停桥 + 触发广播）
    const dockCtx = {
      baseDir: tmp,
      configDir: tmp,
      dlcDir,
      rpc: { channelOrchestrator: { ensureWallpaperService: async () => svc } },
      broadcastConfigRefresh: async () => { refreshCount += 1; },
    };
    const toBaked = await executePrismDockAction('we-scene-switch-mode', { mode: 'baked-loop', workshopId: '667788', slot: 'dark' }, dockCtx);
    assert.equal(toBaked.ok, true);
    assert.equal(toBaked.mode, 'baked-loop');
    assert.equal(toBaked.via, 'wgc');
    assert.equal(toBaked.bakedScene, true);
    assert.equal(svc.wgcRunner.getState().state, 'IDLE');
    assert.equal(svc.wgcRunner.getActiveBridge(), null);
    assert.equal(svc.getConfigSync('dark').liveScene, undefined);
    assert.ok(refreshCount >= 1);

    // 4) 再切回 live-wgc（因切离时已真关窗停桥，重新冷启桥进程）
    const toLive = await executePrismDockAction('we-scene-switch-mode', { mode: 'live-wgc', workshopId: '667788', slot: 'dark' }, dockCtx);
    assert.equal(toLive.ok, true);
    assert.equal(toLive.mode, 'live-wgc');
    assert.equal(toLive.liveScene.workshopId, '667788');
    assert.equal(toLive.liveScene.reusedBridge, false);
    assert.equal(spawnCount, 2);
    assert.equal(svc.getConfigSync('dark').slots.dark.mediaType, 'live-scene');

    // 5) 再切到 cached baked-loop（命中缓存 0 录制 + 立即真关窗停桥）
    const toBakedCached = await executePrismDockAction('we-scene-switch-mode', { mode: 'baked-loop', workshopId: '667788', slot: 'dark' }, dockCtx);
    assert.equal(toBakedCached.ok, true);
    assert.equal(toBakedCached.cached, true);
    assert.equal(svc.wgcRunner.getState().state, 'IDLE');
    assert.equal(svc.wgcRunner.getActiveBridge(), null);

    // 6) 切回 live-wgc 后切到普通视频壁纸 -> 立即真关窗停桥（0 standby），liveScene 从配置态清零
    await svc.handleRpc('select-steam', { workshopId: '667788', slot: 'dark' });
    assert.ok(svc.wgcRunner.getActiveBridge());
    const childBeforeSwitch = lastChild;
    const videoSel = await svc.handleRpc('select-steam', { workshopId: '667799', slot: 'dark' });
    assert.equal(videoSel.ok, true);
    assert.equal(svc.wgcRunner.getState().state, 'IDLE');
    assert.equal(svc.wgcRunner.getActiveBridge(), null);
    assert.equal(childBeforeSwitch.killed, true);
    assert.equal(svc.getConfigSync('dark').liveScene, undefined);

    // 7) 开启 live-wgc 后关闭壁纸总开关 enabled:false -> 立即真关窗停桥；we-scene-close 幂等回收
    await svc.handleRpc('select-steam', { workshopId: '667788', slot: 'dark' });
    assert.ok(svc.wgcRunner.getActiveBridge());
    const childBeforeDisable = lastChild;
    await svc.handleRpc('save-config', { enabled: false });
    assert.equal(svc.wgcRunner.getState().state, 'IDLE');
    assert.equal(svc.wgcRunner.getActiveBridge(), null);
    assert.equal(childBeforeDisable.killed, true);
    await svc.handleRpc('we-scene-close', {});
    assert.equal(svc.wgcRunner.getActiveBridge(), null);
    assert.ok(closeCalls >= 1);
  } finally {
    await svc.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('live-wgc 启动仅下发偏离默认值的增量覆盖属性，we-scene-props-set 自动提取增量键', async () => {
  const tmp = makeTmp('prism-wgc-delta-');
  const steamRoot = path.join(tmp, 'steam', '431960');
  const dlcDir = path.join(tmp, 'dlc');
  const configPath = path.join(tmp, 'wallpaper.json');
  const sceneDir = path.join(steamRoot, '778899');
  const wgcBinExe = path.join(tmp, 'mock-bin', 'obsidian-prism-wgc-bridge.exe');

  fs.mkdirSync(sceneDir, { recursive: true });
  fs.writeFileSync(path.join(sceneDir, 'project.json'), JSON.stringify({
    title: 'Delta Scene',
    type: 'scene',
    preview: 'preview.jpg',
    general: {
      properties: {
        bloom: { type: 'bool', value: true },
        speed: { type: 'slider', value: 1 },
        mode: { type: 'combo', value: '0', options: [{ label: 'A', value: '0' }, { label: 'B', value: '1' }] },
      },
    },
  }));
  makeSampleJpg(path.join(sceneDir, 'preview.jpg'));
  assert.equal(installLocalEngineDlc('wallpaper-scene-engine', { baseDir: tmp, dlcDir, platform: 'win32', arch: 'x64' }).ok, true);
  fs.mkdirSync(path.dirname(wgcBinExe), { recursive: true });
  fs.writeFileSync(wgcBinExe, Buffer.from('MZ-mock-wgc-bridge'));

  const applyPayloads = [];
  let spawnSeq = 0;
  const svc = createWallpaperService({
    baseDir: tmp,
    configPath,
    dlcDir,
    wgcBridgeExe: wgcBinExe,
    platform: 'win32',
    arch: 'x64',
    openWaitMs: 5,
    stopGraceMs: 10,
    readyTimeoutMs: 250,
    detectEnvironmentImpl: async () => ({
      ok: true, supported: true, weExe: 'C:\\WE\\wallpaper64.exe', ffmpegExe: 'C:\\ffmpeg\\ffmpeg.exe',
      preferredEncoder: 'h264_nvenc', encoders: { h264_nvenc: true, libx264: true },
      captureModes: { gdigrab: true, ddagrab: false }, wgcAvailable: true, wgcBridgeExe: wgcBinExe, engineMode: 'live-wgc',
    }),
    execFileImpl: (_file, args, _opts, cb) => {
      if (Array.isArray(args) && args.includes('applyProperties')) {
        const pIdx = args.indexOf('-properties');
        applyPayloads.push(String(args[pIdx + 1] || ''));
      }
      cb(null, '', '');
    },
    spawnImpl: (_file, args) => {
      if (Array.isArray(args) && args.includes('openWallpaper')) { const w = new EventEmitter(); w.unref = () => {}; return w; }
      spawnSeq += 1;
      return createFakeWgcChild({ autoReadyPort: 58000 + spawnSeq, readyDelayMs: 5 });
    },
  });

  try {
    await svc.handleRpc('authorize-steam', { path: steamRoot });
    await svc.handleRpc('scan-steam');

    // 1) 未修改任何默认属性时，启动 live-wgc 仅定向注入单窗静音 { volume: 0 }，不得下发未改默认属性键
    const sel1 = await svc.handleRpc('select-steam', { workshopId: '778899', slot: 'dark' });
    assert.equal(sel1.ok, true);
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(applyPayloads.length >= 1, '全默认属性启动时仍应定向注入单窗静音 { volume: 0 }');
    assert.deepEqual(JSON.parse(applyPayloads[0].slice(5, -5)), { volume: 0 });

    // 2) 通过 we-scene-props-set 提交全量表单（仅 mode 改为 "1"），只应下发增量 { mode: "1" }
    applyPayloads.length = 0;
    const setRes = await svc.handleRpc('we-scene-props-set', {
      workshopId: '778899',
      properties: { bloom: true, speed: 1, mode: '1' },
      livePreview: true,
      delayMs: 0,
    });
    assert.equal(setRes.livePreviewApplied, true);
    assert.equal(applyPayloads.length, 1);
    assert.deepEqual(JSON.parse(applyPayloads[0].slice(5, -5)), { mode: '1' });

    // 3) 切出再重进 live-wgc（propsSource='prism'）：仅下发最小差异键 { mode: '1', volume: 0 }，严禁轰炸全量默认属性
    await svc.handleRpc('we-scene-close', {});
    applyPayloads.length = 0;
    const sw2 = await svc.handleRpc('we-scene-switch-mode', { mode: 'live-wgc', workshopId: '778899', slot: 'dark' });
    assert.equal(sw2.ok, true);
    await new Promise((r) => setTimeout(r, 720));
    assert.ok(applyPayloads.length >= 1);
    for (const rawPayload of applyPayloads) {
      assert.deepEqual(JSON.parse(rawPayload.slice(5, -5)), { mode: '1', volume: 0 });
    }
  } finally {
    await svc.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('四态状态机、WARM_STANDBY 定时回收与抢占取消、0 悬空定时器及 pause/resume/throttle 指令下发', async () => {
  const spawnCalls = [];
  const weSpawnCalls = [];
  let closeCalls = 0;
  let portSeq = 59000;

  const runner = createWgcRunner({
    dlcDir: 'C:\\PrismTest\\dlc',
    existsSync: () => true,
    stopGraceMs: 10,
    readyTimeoutMs: 250,
    weBridge: {
      closeSceneWindow: async () => { closeCalls += 1; return { ok: true, closed: true }; },
    },
    execFileImpl: (_f, _a, _o, cb) => cb(null, '', ''),
    spawnImpl: (file, args, spawnOpts) => {
      if (Array.isArray(args) && args.includes('openWallpaper')) {
        const w = new EventEmitter();
        w.unref = () => {};
        weSpawnCalls.push({ file, args, spawnOpts });
        return w;
      }
      const child = createFakeWgcChild({ autoReadyPort: ++portSeq, readyDelayMs: 5 });
      spawnCalls.push(child);
      return child;
    },
  });

  const baseParams = {
    workshopId: '880001',
    projectJsonPath: 'D:\\Workshop\\880001\\project.json',
    weExe: 'C:\\WE\\wallpaper64.exe',
    ffmpegExe: 'C:\\ffmpeg\\ffmpeg.exe',
    width: 1920,
    height: 1080,
    fps: 30,
  };

  try {
    // 1) 初始为 IDLE，未启动时 setPaused/setThrottle 返回 wgc_not_running
    assert.equal(runner.getState().state, WGC_RUNNER_STATES.IDLE);
    assert.equal(runner.getActiveBridge(), null);
    assert.equal((await runner.setPaused(true)).ok, false);
    assert.equal((await runner.setThrottle(12)).ok, false);

    // 2) 冷启动进入 ACTIVE_STREAMING（默认 openWaitMs=0 极速拉起）
    const r1 = await runner.startLiveBridge(baseParams);
    assert.equal(r1.ok, true);
    assert.equal(r1.state, WGC_RUNNER_STATES.ACTIVE_STREAMING);
    assert.equal(runner.getState().state, WGC_RUNNER_STATES.ACTIVE_STREAMING);
    assert.equal(spawnCalls.length, 1);

    // 3) pause / throttle / resume 进入与退出 PAUSED_THROTTLED
    const pOn = await runner.setPaused(true);
    assert.equal(pOn.ok, true);
    assert.equal(pOn.state, WGC_RUNNER_STATES.PAUSED_THROTTLED);
    assert.equal(runner.getState().paused, true);

    const thLow = await runner.setThrottle(12);
    assert.equal(thLow.ok, true);
    assert.equal(thLow.fps, 12);
    assert.equal(thLow.throttled, true);
    assert.equal(runner.getState().throttledFps, 12);

    // 解除暂停但仍在节流 -> 保持 PAUSED_THROTTLED
    const pOff = await runner.setPaused(false);
    assert.equal(pOff.ok, true);
    assert.equal(pOff.state, WGC_RUNNER_STATES.PAUSED_THROTTLED);

    // 恢复满帧率 -> 回到 ACTIVE_STREAMING
    const thReset = await runner.setThrottle(0);
    assert.equal(thReset.ok, true);
    assert.equal(thReset.fps, 30);
    assert.equal(thReset.throttled, false);
    assert.equal(thReset.state, WGC_RUNNER_STATES.ACTIVE_STREAMING);

    const ctrlMsgs = spawnCalls[0].stdinWrites.map((l) => JSON.parse(l.trim()));
    assert.deepEqual(
      ctrlMsgs.map((m) => m.type),
      ['pause', 'throttle', 'resume', 'throttle']
    );
    assert.equal(ctrlMsgs[1].fps, 12);
    assert.equal(ctrlMsgs[3].fps, 30);

    // 4) 进入 WARM_STANDBY 后期间切回新场景 -> 抢占取消温备定时器并热切复用同桥（+ resume）
    spawnCalls[0].stdinWrites.length = 0;
    const sb1 = await runner.enterWarmStandby({ standbyMs: 120, reason: 'switch-to-image' });
    assert.equal(sb1.ok, true);
    assert.equal(sb1.standby, true);
    assert.equal(runner.getState().state, WGC_RUNNER_STATES.WARM_STANDBY);
    assert.equal(runner.getState().hasStandbyTimer, true);
    assert.equal(spawnCalls[0].killed, false);

    const rBack = await runner.startLiveBridge({
      ...baseParams,
      workshopId: '880002',
      projectJsonPath: 'D:\\Workshop\\880002\\project.json',
      previewUrl: 'http://127.0.0.1:45555/wp/880002/p.jpg',
    });
    assert.equal(rBack.ok, true);
    assert.equal(rBack.reused, true);
    assert.equal(rBack.reusedBridge, true);
    assert.equal(rBack.port, r1.port);
    assert.equal(rBack.token, r1.token);
    assert.equal(runner.getState().state, WGC_RUNNER_STATES.ACTIVE_STREAMING);
    assert.equal(runner.getState().hasStandbyTimer, false);

    const wakeCmds = spawnCalls[0].stdinWrites.map((l) => JSON.parse(l.trim())).map((m) => m.type);
    assert.deepEqual(wakeCmds, ['standby', 'prepare_switch', 'rebind', 'resume']);

    // 等待超过原 120ms 温备超时 -> 因已取消定时，桥必须仍然存活
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(spawnCalls[0].killed, false);
    assert.equal(runner.getState().state, WGC_RUNNER_STATES.ACTIVE_STREAMING);

    // 5) 再次进入 WARM_STANDBY 并等待自然到期 -> 自动 closeWallpaper + 杀桥回到 IDLE
    const sb2 = await runner.enterWarmStandby({ standbyMs: 40, reason: 'idle-timeout' });
    assert.equal(sb2.ok, true);
    assert.equal(runner.getState().state, WGC_RUNNER_STATES.WARM_STANDBY);
    await new Promise((r) => setTimeout(r, 95));
    assert.equal(runner.getState().state, WGC_RUNNER_STATES.IDLE);
    assert.equal(runner.getState().hasStandbyTimer, false);
    assert.equal(runner.getActiveBridge(), null);
    assert.equal(spawnCalls[0].killed, true);
    assert.ok(closeCalls >= 1);
  } finally {
    await runner.dispose();
  }
  assert.equal(runner.getState().hasStandbyTimer, false);
  assert.equal(runner.getState().pendingPropTimers, 0);
});

test('switchSeq + sessionEpoch 取消守卫拦截旧场景延迟重放，以及 wePayload 优先与 savedProps 回退', async () => {
  const applied = [];
  const wsSent = [];
  const spawnCalls = [];

  const runner = createWgcRunner({
    dlcDir: 'C:\\PrismTest\\dlc',
    existsSync: () => true,
    stopGraceMs: 10,
    readyTimeoutMs: 250,
    propRetryDelaysMs: [0, 35, 85],
    weBridge: { closeSceneWindow: async () => ({ ok: true }) },
    execFileImpl: (_f, args, _o, cb) => {
      if (Array.isArray(args) && args.includes('applyProperties')) {
        const raw = String(args[args.indexOf('-properties') + 1] || '');
        applied.push(JSON.parse(raw.slice(5, -5)));
      }
      cb(null, '', '');
    },
    spawnImpl: (_f, args) => {
      if (Array.isArray(args) && args.includes('openWallpaper')) {
        const w = new EventEmitter();
        w.unref = () => {};
        return w;
      }
      const child = createFakeWgcChild({ autoReadyPort: 59555, readyDelayMs: 5 });
      spawnCalls.push(child);
      return child;
    },
    wsConnectImpl: async () => ({
      sendJson(obj) { wsSent.push(obj); return true; },
      close() {},
    }),
  });

  try {
    // 1) 场景 A 同时传 wePayload 与 savedProps -> 优先取 wePayload，并在 0ms 触发首次下发
    const rA = await runner.startLiveBridge({
      workshopId: '910001',
      projectJsonPath: 'D:\\Workshop\\910001\\project.json',
      weExe: 'C:\\WE\\wallpaper64.exe',
      ffmpegExe: 'C:\\ffmpeg\\ffmpeg.exe',
      wePayload: { sceneTag: 'A-payload' },
      savedProps: { sceneTag: 'A-fallback' },
    });
    assert.equal(rA.ok, true);
    assert.equal(runner.getState().pendingPropTimers, 2, '35ms 与 85ms 两个延迟重放定时器应已登记');
    await new Promise((r) => setTimeout(r, 12));
    assert.deepEqual(applied, [{ sceneTag: 'A-payload', volume: 0 }]);

    // 2) 在 35ms/85ms 重放触发前热切到场景 B（不传 wePayload，验证回退 savedProps）
    const rB = await runner.startLiveBridge({
      workshopId: '910002',
      projectJsonPath: 'D:\\Workshop\\910002\\project.json',
      weExe: 'C:\\WE\\wallpaper64.exe',
      ffmpegExe: 'C:\\ffmpeg\\ffmpeg.exe',
      savedProps: { sceneTag: 'B-saved' },
    });
    assert.equal(rB.ok, true);
    assert.equal(rB.reusedBridge, true);
    assert.ok(rB.switchSeq > rA.switchSeq);

    // 等待超过 85ms：场景 A 的旧重放必须 0 次串扰，场景 B 完成 0/35/85ms 共 3 次重放
    await new Promise((r) => setTimeout(r, 120));
    const aCount = applied.filter((p) => p.sceneTag === 'A-payload').length;
    const aFallbackCount = applied.filter((p) => p.sceneTag === 'A-fallback').length;
    const bCount = applied.filter((p) => p.sceneTag === 'B-saved').length;
    assert.equal(aCount, 1, '场景 A 切走后其 35ms/85ms 旧重放必须被 switchSeq 守卫彻底取消');
    assert.equal(aFallbackCount, 0, '传入 wePayload 时不得误用 savedProps');
    assert.equal(bCount, 3, '场景 B 应完成 0/35/85ms 共 3 次短退避重放');
    assert.equal(runner.getState().pendingPropTimers, 0);

    // 3) 模拟 stdin 不可用时，setThrottle / setPaused 自动回退 WS 通道下发控制指令
    spawnCalls[0].stdin.destroyed = true;
    await runner.setThrottle(15);
    await runner.setPaused(true);
    assert.ok(wsSent.some((m) => m.type === 'throttle' && m.fps === 15));
    assert.ok(wsSent.some((m) => m.type === 'pause'));

    // 4) 切入场景 C 后立刻 stopLiveBridge -> sessionEpoch + clearTimeout 取消所有延迟重放
    applied.length = 0;
    await runner.startLiveBridge({
      workshopId: '910003',
      projectJsonPath: 'D:\\Workshop\\910003\\project.json',
      weExe: 'C:\\WE\\wallpaper64.exe',
      ffmpegExe: 'C:\\ffmpeg\\ffmpeg.exe',
      wePayload: { sceneTag: 'C-stop' },
    });
    await runner.stopLiveBridge({ closeWeWindow: true });
    assert.equal(runner.getState().pendingPropTimers, 0);
    await new Promise((r) => setTimeout(r, 110));
    assert.equal(applied.filter((p) => p.sceneTag === 'C-stop').length, 1, 'stopLiveBridge 后旧重放必须被彻底取消');
  } finally {
    await runner.dispose();
  }
});

test('Codex P1 回归：switch_ack 失败回滚、冷启动可取消及 WGC 录播不阻塞 stopLiveBridge', async () => {
  let closeCalls = 0;
  let spawnIdx = 0;
  const children = [];

  const runner = createWgcRunner({
    dlcDir: 'C:\\PrismTest\\dlc',
    existsSync: () => true,
    stopGraceMs: 10,
    readyTimeoutMs: 500,
    openWaitMs: 0,
    weBridge: { closeSceneWindow: async () => { closeCalls += 1; return { ok: true }; } },
    execFileImpl: (_f, _a, _o, cb) => cb(null, '', ''),
    spawnImpl: (_f, args) => {
      if (Array.isArray(args) && args.includes('openWallpaper')) {
        const w = new EventEmitter(); w.unref = () => {}; return w;
      }
      spawnIdx += 1;
      const child = createFakeWgcChild({ autoReadyPort: 0 });
      if (spawnIdx === 1) {
        queueMicrotask(() => {
          if (!child.killed) child.stdout.emit('data', Buffer.from(`${JSON.stringify({ event: 'listening', windowTitle: 'ObsidianPrismScene' })}\n`));
        });
      }
      child.stdin.write = (chunk) => {
        child.stdinWrites.push(String(chunk));
        const msg = JSON.parse(String(chunk).trim());
        if (msg.type === 'rebind') {
          const ok = msg.workshopId !== '920002';
          queueMicrotask(() => {
            child.stdout.emit('data', Buffer.from(`${JSON.stringify({ event: 'scene_switched', ok, switchSeq: msg.switchSeq, workshopId: msg.workshopId, error: ok ? undefined : 'WINDOW_NOT_FOUND' })}\n`));
          });
        }
        return true;
      };
      if (spawnIdx === 2) {
        setTimeout(() => {
          if (!child.killed) {
            child.stdout.emit('data', Buffer.from(`${JSON.stringify({ event: 'ready', port: 59702, fps: 48, capabilities: ['switch_ack', 'cancel_bake'] })}\n`));
          }
        }, 12);
      }
      children.push(child);
      return child;
    },
    wsConnectImpl: async (_url, handlers) => ({
      sendJson(obj) {
        if (obj.type === 'cancel_bake') queueMicrotask(() => handlers.onClose?.());
        return true;
      },
      send(raw) {
        const msg = JSON.parse(String(raw));
        if (msg.type === 'cancel_bake') queueMicrotask(() => handlers.onClose?.());
        return true;
      },
      close() {},
    }),
  });

  try {
    // 1) 冷启动尚未 ready 时立刻 stopLiveBridge -> 立刻取消，不残留 activeBridge 且回收 child/WE 窗
    const startP = runner.startLiveBridge({
      workshopId: '920000',
      projectJsonPath: 'D:\\Workshop\\920000\\project.json',
      weExe: 'C:\\WE\\wallpaper64.exe',
      ffmpegExe: 'C:\\ffmpeg\\ffmpeg.exe',
    });
    await new Promise((r) => setTimeout(r, 8));
    await runner.stopLiveBridge({ closeWeWindow: true });
    const cancelledRes = await startP;
    assert.equal(cancelledRes.ok, false);
    assert.equal(cancelledRes.code, 'wgc_start_cancelled');
    assert.equal(runner.getActiveBridge(), null);
    assert.equal(children[0].killed, true);
    assert.ok(closeCalls >= 1);

    // 2) capabilities=['switch_ack']：rebind 失败时回滚 workshopId，不得提交失败场景
    const rOk = await runner.startLiveBridge({
      workshopId: '920001',
      projectJsonPath: 'D:\\Workshop\\920001\\project.json',
      weExe: 'C:\\WE\\wallpaper64.exe',
      ffmpegExe: 'C:\\ffmpeg\\ffmpeg.exe',
      fps: 48,
    });
    assert.equal(rOk.ok, true);
    assert.equal(rOk.fps, 48);

    const rFail = await runner.startLiveBridge({
      workshopId: '920002',
      projectJsonPath: 'D:\\Workshop\\920002\\project.json',
      weExe: 'C:\\WE\\wallpaper64.exe',
      ffmpegExe: 'C:\\ffmpeg\\ffmpeg.exe',
      fps: 48,
    });
    assert.equal(rFail.ok, false);
    assert.equal(runner.getActiveBridge().workshopId, '920001', 'rebind 失败后必须保持原 workshopId');

    // 3) requestBakeViaWgc 进行中不阻塞 stopLiveBridge，且立刻取消录制
    const bakeP = runner.requestBakeViaWgc({ outputPath: 'C:\\Temp\\920001.mp4', durationSec: 60, timeoutMs: 30000 });
    await new Promise((r) => setTimeout(r, 15));
    const stopRes = await runner.stopLiveBridge({ closeWeWindow: true });
    assert.equal(stopRes.ok, true);
    const bakeRes = await bakeP;
    assert.equal(bakeRes.ok, false);
    assert.equal(bakeRes.cancelled, true);
  } finally {
    await runner.dispose();
  }
});

test('Wave L P0/P1 回归：target_closed 事件清理失活桥并跳过 closeWallpaper，dead wePid 跳过 closeWallpaper 与 650ms 重放', async () => {
  let closeCalls = 0;
  let applyCalls = 0;
  const children = [];

  const runner = createWgcRunner({
    dlcDir: 'C:\\PrismTest\\dlc',
    existsSync: () => true,
    stopGraceMs: 10,
    openWaitMs: 0,
    readyTimeoutMs: 250,
    weBridge: {
      closeSceneWindow: async () => { closeCalls += 1; return { ok: true }; },
    },
    execFileImpl: (_f, args, _o, cb) => {
      if (Array.isArray(args) && args.includes('applyProperties')) applyCalls += 1;
      cb(null, '', '');
    },
    spawnImpl: (_f, args) => {
      if (Array.isArray(args) && args.includes('openWallpaper')) {
        const w = new EventEmitter(); w.unref = () => {}; return w;
      }
      const child = createFakeWgcChild({ autoReadyPort: 0 });
      setTimeout(() => {
        if (!child.killed) {
          child.stdout.emit('data', Buffer.from(`${JSON.stringify({
            event: 'ready', port: 59810 + children.length, wePid: 999999991, fps: 30, capabilities: ['switch_ack'],
          })}\n`));
        }
      }, 5);
      children.push(child);
      return child;
    },
  });

  try {
    // 1) dead wePid（不存在的 PID）：stopLiveBridge 时不得再调 closeWallpaper，且默认 650ms 单次重放跳过已退出 WE
    const r1 = await runner.startLiveBridge({
      workshopId: '930001',
      projectJsonPath: 'D:\\Workshop\\930001\\project.json',
      weExe: 'C:\\WE\\wallpaper64.exe',
      ffmpegExe: 'C:\\ffmpeg\\ffmpeg.exe',
      savedProps: { bloom: false },
    });
    assert.equal(r1.ok, true);
    assert.equal(runner.getState().pendingPropTimers, 1, '默认仅挂 1 个 650ms 确认重放定时器');
    await new Promise((r) => setTimeout(r, 700));
    assert.equal(applyCalls, 0, 'wePid 已退出时不得向死进程补发 applyProperties');
    await runner.stopLiveBridge({ closeWeWindow: true });
    assert.equal(closeCalls, 0, 'wePid 已退出时 stopLiveBridge 必须跳过 closeWallpaper');

    // 2) 运行中收到 bridge target_closed 事件：立即清桥回 IDLE 且取消正在进行的 bake
    const r2 = await runner.startLiveBridge({
      workshopId: '930002',
      projectJsonPath: 'D:\\Workshop\\930002\\project.json',
      weExe: 'C:\\WE\\wallpaper64.exe',
      ffmpegExe: 'C:\\ffmpeg\\ffmpeg.exe',
    });
    assert.equal(r2.ok, true);
    children[1].stdout.emit('data', Buffer.from(`${JSON.stringify({ event: 'target_closed', reason: 'capture_item_closed', workshopId: '930002', wePid: 999999991 })}\n`));
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(runner.getActiveBridge(), null, 'target_closed 后必须立即清空 activeBridge');
    assert.equal(runner.getState().state, 'IDLE');
    await runner.stopLiveBridge({ closeWeWindow: true });
    assert.equal(closeCalls, 0);
  } finally {
    await runner.dispose();
  }
});

test('Wave L 终修回归：冷启必须先起 WGC 桥输出 listening 再触发 openWallpaper（0ms 拦截真空）', async () => {
  const order = [];
  const runner = createWgcRunner({
    dlcDir: 'C:\\PrismTest\\dlc',
    existsSync: () => true,
    stopGraceMs: 10,
    readyTimeoutMs: 500,
    weBridge: { closeSceneWindow: async () => ({ ok: true }) },
    execFileImpl: (_f, _a, _o, cb) => cb(null, '', ''),
    spawnImpl: (file, args) => {
      if (Array.isArray(args) && args.includes('openWallpaper')) {
        order.push('openWallpaper');
        const w = new EventEmitter(); w.unref = () => {}; return w;
      }
      order.push('spawnBridge');
      const child = createFakeWgcChild({ autoReadyPort: 0 });
      setTimeout(() => {
        order.push('emitListening');
        child.stdout.emit('data', Buffer.from(`${JSON.stringify({ event: 'listening', windowTitle: 'ObsidianPrismScene' })}\n`));
        setTimeout(() => {
          order.push('emitReady');
          child.stdout.emit('data', Buffer.from(`${JSON.stringify({ event: 'ready', port: 59899, wePid: process.pid, fps: 30, capabilities: ['switch_ack'] })}\n`));
        }, 10);
      }, 5);
      return child;
    },
  });

  try {
    const res = await runner.startLiveBridge({
      workshopId: '940001',
      projectJsonPath: 'D:\\Workshop\\940001\\project.json',
      weExe: 'C:\\WE\\wallpaper64.exe',
      ffmpegExe: 'C:\\ffmpeg\\ffmpeg.exe',
    });
    assert.equal(res.ok, true);
    assert.deepEqual(order, ['spawnBridge', 'emitListening', 'openWallpaper', 'emitReady']);
  } finally {
    await runner.dispose();
  }
});

test('Wave L 终修回归：两次冷启自动生成不同唯一窗口标题（防 WE 残留槽位卡死）且转发 wgc-bridge stderr 日志', async () => {
  const titles = [];
  const logs = [];
  let seq = 0;
  const runner = createWgcRunner({
    dlcDir: 'C:\\PrismTest\\dlc',
    existsSync: () => true,
    stopGraceMs: 10,
    readyTimeoutMs: 300,
    log: (m) => logs.push(String(m)),
    weBridge: { closeSceneWindow: async () => ({ ok: true }) },
    execFileImpl: (_f, _a, _o, cb) => cb(null, '', ''),
    spawnImpl: (_f, args) => {
      if (Array.isArray(args) && args.includes('openWallpaper')) {
        titles.push(String(args[args.indexOf('-playInWindow') + 1] || ''));
        const w = new EventEmitter(); w.unref = () => {}; return w;
      }
      seq += 1;
      const child = createFakeWgcChild({ autoReadyPort: 59910 + seq, readyDelayMs: 5 });
      setTimeout(() => child.stderr.emit('data', Buffer.from('[wgc-diag] bound hwnd=0x1234\n')), 2);
      return child;
    },
  });

  try {
    await runner.startLiveBridge({ workshopId: '940010', projectJsonPath: 'D:\\W\\1\\project.json', weExe: 'C:\\WE\\wallpaper64.exe', ffmpegExe: 'C:\\ffmpeg\\ffmpeg.exe' });
    await runner.stopLiveBridge({ closeWeWindow: true });
    await runner.startLiveBridge({ workshopId: '940011', projectJsonPath: 'D:\\W\\2\\project.json', weExe: 'C:\\WE\\wallpaper64.exe', ffmpegExe: 'C:\\ffmpeg\\ffmpeg.exe' });
    assert.equal(titles.length, 2);
    assert.notEqual(titles[0], titles[1], '两次冷启必须分配不同的 -playInWindow 窗口名');
    assert.ok(logs.some((l) => l.includes('[wgc-bridge] [wgc-diag] bound hwnd=0x1234')));
  } finally {
    await runner.dispose();
  }
});

test('Wave M Track 3: 默认 fps=30、透传 captureBackend/encoderBackend/borderDisabled 并支持 --capture 参数', async () => {
  const bridgeArgHistory = [];
  const runner = createWgcRunner({
    dlcDir: 'C:\\PrismTest\\dlc',
    existsSync: () => true,
    stopGraceMs: 10,
    readyTimeoutMs: 300,
    weBridge: { closeSceneWindow: async () => ({ ok: true }) },
    execFileImpl: (_f, _a, _o, cb) => cb(null, '', ''),
    spawnImpl: (_f, args) => {
      if (Array.isArray(args) && args.includes('openWallpaper')) {
        const w = new EventEmitter(); w.unref = () => {}; return w;
      }
      bridgeArgHistory.push([...args]);
      const child = createFakeWgcChild({ autoReadyPort: 0 });
      setTimeout(() => {
        if (!child.killed) {
          child.stdout.emit('data', Buffer.from(`${JSON.stringify({ event: 'listening', windowTitle: 'ObsidianPrismScene' })}\n`));
          child.stdout.emit('data', Buffer.from(`${JSON.stringify({
            event: 'ready',
            port: 59955,
            width: 1280,
            height: 720,
            fps: 30,
            captureBackend: 'printwindow-renderfull',
            encoderBackend: 'mf-hw-mft',
            borderDisabled: true,
            capabilities: ['switch_ack', 'cancel_bake'],
          })}\n`));
        }
      }, 5);
      return child;
    },
  });

  try {
    const res = await runner.startLiveBridge({
      workshopId: '950001',
      projectJsonPath: 'D:\\W\\950001\\project.json',
      weExe: 'C:\\WE\\wallpaper64.exe',
      ffmpegExe: 'C:\\ffmpeg\\ffmpeg.exe',
      captureMode: 'printwindow',
    });
    assert.equal(res.ok, true);
    assert.equal(res.fps, 30, 'default fps must be 30');
    assert.equal(res.captureBackend, 'printwindow-renderfull');
    assert.equal(res.encoderBackend, 'mf-hw-mft');
    assert.equal(res.borderDisabled, true);

    const active = runner.getActiveBridge();
    assert.equal(active.fps, 30);
    assert.equal(active.captureBackend, 'printwindow-renderfull');
    assert.equal(active.encoderBackend, 'mf-hw-mft');
    assert.equal(active.borderDisabled, true);

    const spawnedArgs = bridgeArgHistory[0];
    assert.equal(spawnedArgs[spawnedArgs.indexOf('--fps') + 1], '30');
    assert.equal(spawnedArgs[spawnedArgs.indexOf('--capture') + 1], 'printwindow');
  } finally {
    await runner.dispose();
  }
});

test('Wave N Track 3: startLiveBridge 按视口宽高比启动偶数分辨率且微幅缩放热切不重启编码器', async () => {
  const spawnArgsList = [];
  let spawnSeq = 0;
  const runner = createWgcRunner({
    dlcDir: 'C:\\PrismTest\\dlc',
    existsSync: () => true,
    stopGraceMs: 10,
    readyTimeoutMs: 300,
    weBridge: { closeSceneWindow: async () => ({ ok: true }) },
    execFileImpl: (_f, _a, _o, cb) => cb(null, '', ''),
    spawnImpl: (_f, args) => {
      if (Array.isArray(args) && args.includes('openWallpaper')) {
        const w = new EventEmitter(); w.unref = () => {}; return w;
      }
      spawnArgsList.push([...args]);
      spawnSeq += 1;
      const wVal = Number(args[args.indexOf('--width') + 1]);
      const hVal = Number(args[args.indexOf('--height') + 1]);
      const child = createFakeWgcChild({ autoReadyPort: 0 });
      setTimeout(() => {
        if (!child.killed) {
          child.stdout.emit('data', Buffer.from(`${JSON.stringify({ event: 'listening', windowTitle: 'ObsidianPrismScene' })}\n`));
          child.stdout.emit('data', Buffer.from(`${JSON.stringify({
            event: 'ready', port: 59970 + spawnSeq, width: wVal, height: hVal, fps: 60, capabilities: ['switch_ack'],
          })}\n`));
        }
      }, 5);
      child.stdin.write = (chunk) => {
        child.stdinWrites.push(String(chunk));
        try {
          const cmd = JSON.parse(String(chunk).trim());
          if (cmd.type === 'rebind') {
            setTimeout(() => child.stdout.emit('data', Buffer.from(`${JSON.stringify({ event: 'scene_switched', ok: true, switchSeq: cmd.switchSeq, workshopId: cmd.workshopId })}\n`)), 5);
          }
        } catch {}
        return true;
      };
      return child;
    },
  });

  try {
    // 1) 冷启 1804x1196 -> 1086x720
    const r1 = await runner.startLiveBridge({
      workshopId: '960001',
      projectJsonPath: 'D:\\W\\960001\\project.json',
      weExe: 'C:\\WE\\wallpaper64.exe',
      ffmpegExe: 'C:\\ffmpeg\\ffmpeg.exe',
      viewportWidth: 1804,
      viewportHeight: 1196,
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.width, 1086);
    assert.equal(r1.height, 720);
    assert.equal(spawnArgsList.length, 1);
    assert.equal(spawnArgsList[0][spawnArgsList[0].indexOf('--width') + 1], '1086');
    assert.equal(spawnArgsList[0][spawnArgsList[0].indexOf('--height') + 1], '720');

    // 2) 热切不同壁纸且视口微调 1830x1196 -> 复用同一 1086x720 桥，不重启编码器
    const r2 = await runner.startLiveBridge({
      workshopId: '960002',
      projectJsonPath: 'D:\\W\\960002\\project.json',
      weExe: 'C:\\WE\\wallpaper64.exe',
      ffmpegExe: 'C:\\ffmpeg\\ffmpeg.exe',
      viewportWidth: 1830,
      viewportHeight: 1196,
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.reusedBridge, true);
    assert.equal(r2.width, 1086);
    assert.equal(r2.height, 720);
    assert.equal(spawnArgsList.length, 1, '微幅视口变化热切不得重启 WGC 桥进程');

    // 3) 显式 width/height 优先覆盖并重建
    const r3 = await runner.startLiveBridge({
      workshopId: '960003',
      projectJsonPath: 'D:\\W\\960003\\project.json',
      weExe: 'C:\\WE\\wallpaper64.exe',
      ffmpegExe: 'C:\\ffmpeg\\ffmpeg.exe',
      width: 1920,
      height: 1080,
    });
    assert.equal(r3.ok, true);
    assert.equal(r3.width, 1920);
    assert.equal(r3.height, 1080);
    assert.equal(spawnArgsList.length, 2);
  } finally {
    await runner.dispose();
  }
});

test('场景壁纸无感回归：waitBridgeReady 无 180ms 盲退避，listening 前绝不抢跑 openWallpaper', async () => {
  const openAt = [];
  const startedAt = Date.now();
  const runner = createWgcRunner({
    dlcDir: 'C:\\PrismTest\\dlc',
    existsSync: () => true,
    stopGraceMs: 10,
    readyTimeoutMs: 1500,
    weBridge: { closeSceneWindow: async () => ({ ok: true }) },
    execFileImpl: (_f, _a, _o, cb) => cb(null, '', ''),
    spawnImpl: (_f, args) => {
      if (Array.isArray(args) && args.includes('openWallpaper')) {
        openAt.push(Date.now() - startedAt);
        const w = new EventEmitter(); w.unref = () => {}; return w;
      }
      const child = createFakeWgcChild({ autoReadyPort: 0 });
      setTimeout(() => {
        if (child.killed) return;
        child.stdout.emit('data', Buffer.from(`${JSON.stringify({ event: 'listening' })}\n`));
        setTimeout(() => child.stdout.emit('data', Buffer.from(`${JSON.stringify({ event: 'ready', port: 59877, fps: 60 })}\n`)), 10);
      }, 400);
      return child;
    },
  });
  try {
    const startP = runner.startLiveBridge({
      workshopId: '941001', projectJsonPath: 'D:\\W\\941001\\project.json',
      weExe: 'C:\\WE\\wallpaper64.exe', ffmpegExe: 'C:\\ffmpeg\\ffmpeg.exe',
    });
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(openAt.length, 0, '200ms 时不得因 180ms 盲退避抢跑 openWallpaper');
    const res = await startP;
    assert.equal(res.ok, true);
    assert.equal(openAt.length, 1);
    assert.ok(openAt[0] >= 350, 'openWallpaper 必须在 listening 之后才触发');
  } finally {
    await runner.dispose();
  }
});

test('场景壁纸无感回归：拖拽/缩放微抖动复用现有桥，不冷重启 WGC 进程', async () => {
  const spawnArgsList = [];
  let spawnSeq = 0;
  const runner = createWgcRunner({
    dlcDir: 'C:\\PrismTest\\dlc',
    existsSync: () => true,
    stopGraceMs: 10,
    readyTimeoutMs: 500,
    weBridge: { closeSceneWindow: async () => ({ ok: true }) },
    execFileImpl: (_f, _a, _o, cb) => cb(null, '', ''),
    spawnImpl: (_f, args) => {
      if (Array.isArray(args) && args.includes('openWallpaper')) {
        const w = new EventEmitter(); w.unref = () => {}; return w;
      }
      spawnArgsList.push([...args]);
      spawnSeq += 1;
      const wVal = Number(args[args.indexOf('--width') + 1]);
      const hVal = Number(args[args.indexOf('--height') + 1]);
      const child = createFakeWgcChild({ autoReadyPort: 0 });
      setTimeout(() => {
        if (child.killed) return;
        child.stdout.emit('data', Buffer.from(`${JSON.stringify({ event: 'listening' })}\n`));
        child.stdout.emit('data', Buffer.from(`${JSON.stringify({
          event: 'ready', port: 59980 + spawnSeq, width: wVal, height: hVal, fps: 60, capabilities: ['switch_ack'],
        })}\n`));
      }, 5);
      child.stdin.write = (chunk) => {
        child.stdinWrites.push(String(chunk));
        try {
          const cmd = JSON.parse(String(chunk).trim());
          if (cmd.type === 'rebind') setTimeout(() => child.stdout.emit('data', Buffer.from(`${JSON.stringify({ event: 'scene_switched', ok: true, switchSeq: cmd.switchSeq, workshopId: cmd.workshopId })}\n`)), 5);
        } catch {}
        return true;
      };
      return child;
    },
  });
  const base = { weExe: 'C:\\WE\\wallpaper64.exe', ffmpegExe: 'C:\\ffmpeg\\ffmpeg.exe' };
  try {
    // 1) 视口 1804x1196 冷启 1086x720
    const r1 = await runner.startLiveBridge({ ...base, workshopId: '961001', projectJsonPath: 'D:\\W\\961001\\project.json', viewportWidth: 1804, viewportHeight: 1196 });
    assert.equal(r1.ok, true);
    assert.equal(r1.width, 1086);
    assert.equal(r1.height, 720);
    assert.equal(spawnArgsList.length, 1);

    // 2) 跨比例拖拽 1440x1200 -> 复用 1086x720 桥，不重启
    const r2 = await runner.startLiveBridge({ ...base, workshopId: '961002', projectJsonPath: 'D:\\W\\961002\\project.json', viewportWidth: 1440, viewportHeight: 1200 });
    assert.equal(r2.ok, true);
    assert.equal(r2.reusedBridge, true);
    assert.equal(r2.width, 1086);
    assert.equal(spawnArgsList.length, 1, '跨比例视口拖拽不得重启 WGC 桥');

    // 3) 显式大幅切分辨率 1920x1080 -> 重建
    const r3 = await runner.startLiveBridge({ ...base, workshopId: '961003', projectJsonPath: 'D:\\W\\961003\\project.json', width: 1920, height: 1080 });
    assert.equal(r3.ok, true);
    assert.equal(spawnArgsList.length, 2);

    // 4) 显式 1890x1060 微抖动 -> 复用 1920x1080 桥，不重启
    const r4 = await runner.startLiveBridge({ ...base, workshopId: '961004', projectJsonPath: 'D:\\W\\961004\\project.json', width: 1890, height: 1060 });
    assert.equal(r4.ok, true);
    assert.equal(r4.reusedBridge, true);
    assert.equal(r4.width, 1920);
    assert.equal(r4.height, 1080);
    assert.equal(spawnArgsList.length, 2, '显式宽高微抖动不得重启 WGC 桥');
  } finally {
    await runner.dispose();
  }
});

test('场景壁纸无感回归：宿主最小化/Win+D 联动暂停与温备，恢复可见自动恢复且不误解除手动暂停', async () => {
  const spawnCalls = [];
  const runner = createWgcRunner({
    dlcDir: 'C:\\PrismTest\\dlc',
    existsSync: () => true,
    stopGraceMs: 10,
    readyTimeoutMs: 300,
    weBridge: { closeSceneWindow: async () => ({ ok: true }) },
    execFileImpl: (_f, _a, _o, cb) => cb(null, '', ''),
    spawnImpl: (_f, args) => {
      if (Array.isArray(args) && args.includes('openWallpaper')) {
        const w = new EventEmitter(); w.unref = () => {}; return w;
      }
      const child = createFakeWgcChild({ autoReadyPort: 59770, readyDelayMs: 5 });
      spawnCalls.push(child);
      return child;
    },
  });
  const cmds = () => spawnCalls[0].stdinWrites.map((l) => JSON.parse(l.trim())).map((m) => m.type);
  try {
    const r1 = await runner.startLiveBridge({
      workshopId: '942001', projectJsonPath: 'D:\\W\\942001\\project.json',
      weExe: 'C:\\WE\\wallpaper64.exe', ffmpegExe: 'C:\\ffmpeg\\ffmpeg.exe',
    });
    assert.equal(r1.ok, true);

    const minimized = await runner.syncHostVisibility({ minimized: true });
    assert.equal(minimized.ok, true);
    assert.equal(runner.getState().paused, true);
    assert.equal(runner.getState().state, WGC_RUNNER_STATES.PAUSED_THROTTLED);
    assert.deepEqual(cmds().slice(-1), ['pause']);
    const minCmd = JSON.parse(spawnCalls[0].stdinWrites.slice(-1)[0].trim());
    assert.equal(minCmd.hostAuto, true);
    assert.equal(minCmd.reason, 'host_minimized');

    const restored = await runner.syncHostVisibility({ minimized: false });
    assert.equal(restored.paused, false);
    assert.equal(runner.getState().state, WGC_RUNNER_STATES.ACTIVE_STREAMING);
    assert.deepEqual(cmds().slice(-1), ['resume']);
    const resCmd = JSON.parse(spawnCalls[0].stdinWrites.slice(-1)[0].trim());
    assert.equal(resCmd.hostAuto, true);
    assert.equal(resCmd.reason, 'host_restored');

    await runner.setPaused(true);
    await runner.syncHostVisibility({ minimized: true });
    await runner.syncHostVisibility({ minimized: false });
    assert.equal(runner.getState().paused, true, '手动暂停不得被宿主恢复可见误解除');
    await runner.setPaused(false);

    // 模拟真实 C# 桥最小化->pause->还原->resume 全闭环（含 host_visibility 事件驱动）
    spawnCalls[0].stdout.emit('data', Buffer.from(`${JSON.stringify({ event: 'host_visibility', minimized: true, hidden: true, reason: 'host_minimized' })}\n`));
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(runner.getState().state, WGC_RUNNER_STATES.PAUSED_THROTTLED);
    assert.equal(runner.getState().paused, true);
    assert.equal(JSON.parse(spawnCalls[0].stdinWrites.slice(-1)[0].trim()).hostAuto, true);
    spawnCalls[0].stdout.emit('data', Buffer.from(`${JSON.stringify({ event: 'host_visibility', minimized: false, hidden: false, reason: 'host_restored' })}\n`));
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(runner.getState().state, WGC_RUNNER_STATES.ACTIVE_STREAMING);
    assert.equal(runner.getState().paused, false);
    assert.equal(JSON.parse(spawnCalls[0].stdinWrites.slice(-1)[0].trim()).type, 'resume');

    spawnCalls[0].stdout.emit('data', Buffer.from(`${JSON.stringify({ event: 'host_visibility', minimized: true, standby: true })}\n`));
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(runner.getState().state, WGC_RUNNER_STATES.WARM_STANDBY);
    spawnCalls[0].stdout.emit('data', Buffer.from(`${JSON.stringify({ event: 'host_visibility', minimized: false })}\n`));
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(runner.getState().state, WGC_RUNNER_STATES.ACTIVE_STREAMING);
    assert.equal(runner.getState().paused, false);
  } finally {
    await runner.dispose();
  }
});

test('Live-QA 回归：resolveWgcBridgeExePath 优先 sidecarDataDir，且 rebind 超时退化时强制清窗', async () => {
  const legacyRoot = path.join(os.tmpdir(), 'prism-legacy-plugins', 'obsidian-prism');
  const sidecarRoot = path.join(os.tmpdir(), 'prism-sidecar-root', 'obsidian-prism');
  const sidecarExe = resolveWgcBridgeExePath({
    rootDir: legacyRoot,
    sidecarDataDir: sidecarRoot,
  });
  assert.equal(sidecarExe, path.join(sidecarRoot, 'dlc', 'wallpaper-scene-engine', 'bin', 'obsidian-prism-wgc-bridge.exe'));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-wgc-fallback-close-'));
  const steamRoot = path.join(tmp, 'workshop', '431960');
  const itemA = path.join(steamRoot, '970001');
  const itemB = path.join(steamRoot, '970002');
  const dlcDir = path.join(tmp, 'dlc');
  const stopCalls = [];
  try {
    fs.mkdirSync(itemA, { recursive: true });
    fs.mkdirSync(itemB, { recursive: true });
    fs.writeFileSync(path.join(itemA, 'project.json'), JSON.stringify({ type: 'scene', title: 'Scene A', file: 'scene.json', preview: 'preview.jpg' }));
    fs.writeFileSync(path.join(itemB, 'project.json'), JSON.stringify({ type: 'scene', title: 'Scene B', file: 'scene.json', preview: 'preview.jpg' }));
    const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
    fs.writeFileSync(path.join(itemA, 'preview.jpg'), jpg);
    fs.writeFileSync(path.join(itemB, 'preview.jpg'), jpg);
    assert.equal(installLocalEngineDlc('wallpaper-scene-engine', { baseDir: tmp, dlcDir, platform: 'win32', arch: 'x64' }).ok, true);

    const { createWallpaperService } = await import('../vendor/wallpaper/wallpaper-service.mjs');
    let activeBridge = null;
    const svc = createWallpaperService({
      baseDir: tmp,
      sidecarDataDir: tmp,
      dlcDir,
      configPath: path.join(tmp, 'wallpaper.json'),
      platform: 'win32',
      arch: 'x64',
      detectEnvironmentImpl: async () => ({
        ok: true, supported: true, weExe: 'C:\\WE\\wallpaper64.exe', ffmpegExe: 'C:\\ffmpeg\\ffmpeg.exe',
        preferredEncoder: 'libx264', wgcAvailable: true, wgcBridgeExe: path.join(dlcDir, 'wallpaper-scene-engine', 'bin', 'obsidian-prism-wgc-bridge.exe'),
      }),
      wgcRunner: {
        isWgcBridgeReady: () => true,
        getActiveBridge: () => activeBridge,
        getState: () => ({ starting: false, baking: false }),
        startLiveBridge: async ({ workshopId }) => {
          if (workshopId === '970001') {
            activeBridge = { workshopId, port: 44100, token: 't', width: 1280, height: 720, fps: 60 };
            return { ok: true, ...activeBridge };
          }
          // 模拟热切至 970002 时桥已异常清零并超时退化
          activeBridge = null;
          return { ok: false, code: 'wgc_rebind_timeout', error: 'Timed out waiting for switchSeq=2' };
        },
        stopLiveBridge: async (o = {}) => { stopCalls.push(o); activeBridge = null; return { ok: true }; },
        dispose: async () => {},
      },
    });
    try {
      await svc.handleRpc('authorize-steam', { path: steamRoot });
      await svc.handleRpc('scan-steam');
      const r1 = await svc.handleRpc('select-steam', { workshopId: '970001' });
      assert.equal(r1.ok, true);
      assert.equal(r1.engineMode, 'live-wgc');

      const r2 = await svc.handleRpc('select-steam', { workshopId: '970002' });
      assert.equal(r2.ok, true);
      assert.equal(r2.needsBake, true);
      assert.ok(stopCalls.some((c) => c.closeWeWindow === true && c.forceCloseWeWindow === true && c.weExe === 'C:\\WE\\wallpaper64.exe'), 'rebind 超时退化必须以 forceCloseWeWindow=true 立即清理旧场景窗');
    } finally {
      await svc.dispose();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Task B4: legacy manifest.json without integrity fails isSceneDlcInstalled, untrusted exe refused, and split controlToken stays private', async () => {
  const tmp = makeTmp('prism-wgc-trust-');
  const dlcDir = path.join(tmp, 'dlc');
  const packDir = path.join(dlcDir, 'wallpaper-scene-engine');
  const exePath = path.join(packDir, 'bin', 'obsidian-prism-wgc-bridge.exe');
  const steamRoot = path.join(tmp, 'workshop', '431960');
  const sceneDir = path.join(steamRoot, '881122');

  try {
    fs.mkdirSync(path.dirname(exePath), { recursive: true });
    fs.mkdirSync(sceneDir, { recursive: true });
    fs.writeFileSync(path.join(sceneDir, 'project.json'), JSON.stringify({ type: 'scene', title: 'Trust Scene', preview: 'preview.jpg' }));
    makeSampleJpg(path.join(sceneDir, 'preview.jpg'));

    // 1) Legacy manifest.json without integrity.files + untrusted binary -> fails isSceneDlcInstalled() and WGC binary verification
    const untrustedBytes = Buffer.from('MZ-untrusted-binary');
    fs.writeFileSync(path.join(packDir, 'manifest.json'), JSON.stringify({ id: 'wallpaper-scene-engine', version: '1.0.0' }));
    fs.writeFileSync(exePath, untrustedBytes);

    const untrustedRunner = createWgcRunner({ dlcDir });
    assert.equal(untrustedRunner.isWgcBridgeReady(), false);
    const untrustedStart = await untrustedRunner.startLiveBridge({
      workshopId: '881122',
      projectJsonPath: path.join(sceneDir, 'project.json'),
      weExe: 'C:\\WE\\wallpaper64.exe',
      ffmpegExe: 'C:\\ffmpeg\\ffmpeg.exe',
    });
    assert.equal(untrustedStart.ok, false);
    assert.equal(untrustedStart.code, 'wgc_bridge_untrusted');

    const svcUntrusted = createWallpaperService({
      baseDir: tmp,
      dlcDir,
      configPath: path.join(tmp, 'wallpaper.json'),
      platform: 'win32',
      detectEnvironmentImpl: async () => ({
        ok: true, supported: true, weExe: 'C:\\WE\\wallpaper64.exe', ffmpegExe: 'C:\\ffmpeg\\ffmpeg.exe',
        preferredEncoder: 'libx264', wgcAvailable: false,
      }),
    });
    try {
      await svcUntrusted.handleRpc('authorize-steam', { path: steamRoot });
      await svcUntrusted.handleRpc('scan-steam');
      const envLegacy = await svcUntrusted.handleRpc('we-scene-env', {});
      assert.equal(envLegacy.dlcInstalled, false);
      const renderLegacy = await svcUntrusted.handleRpc('we-scene-render', { workshopId: '881122' });
      assert.equal(renderLegacy.ok, false);
      assert.equal(renderLegacy.code, 'scene-dlc-required');
    } finally {
      await svcUntrusted.dispose();
    }

    // 2) Valid signed engine DLC + trusted binary hash -> passes trust check, passes --control-token & --bake-dir, hides controlToken
    const signedBytes = Buffer.from('MZ-signed-trusted-binary');
    const signedHash = crypto.createHash('sha256').update(signedBytes).digest('hex');
    fs.writeFileSync(exePath, signedBytes);
    fs.writeFileSync(path.join(packDir, 'dlc.manifest.json'), JSON.stringify({
      id: 'wallpaper-scene-engine',
      kind: 'engine-dlc',
      name: 'Wallpaper Scene Engine',
      version: '1.1.0',
      minPrismVersion: '1.0.9',
      license: 'GPL-3.0-only',
      compat: { platforms: ['win32'], arch: ['x64'] },
      capabilities: { controlToken: true, bakeDir: true },
      integrity: { algorithm: 'sha256', files: { 'bin/obsidian-prism-wgc-bridge.exe': signedHash } },
    }));
    const trustedEngineReleases = {
      'wallpaper-scene-engine': { files: { 'bin/obsidian-prism-wgc-bridge.exe': [signedHash] } },
    };

    const spawnedRecords = [];
    const wsUrls = [];
    let activeChild = null;
    const trustedRunner = createWgcRunner({
      dlcDir,
      platform: 'win32',
      arch: 'x64',
      trustedEngineReleases,
      stopGraceMs: 10,
      openWaitMs: 0,
      readyTimeoutMs: 250,
      weBridge: { closeSceneWindow: async () => ({ ok: true }) },
      execFileImpl: (_f, _a, _o, cb) => cb(null, '', ''),
      spawnImpl: (_f, args) => {
        if (Array.isArray(args) && args.includes('openWallpaper')) {
          const w = new EventEmitter(); w.unref = () => {}; return w;
        }
        spawnedRecords.push([...args]);
        activeChild = createFakeWgcChild({ autoReadyPort: 59444, readyDelayMs: 5 });
        return activeChild;
      },
      wsConnectImpl: async (wsUrl, handlers) => {
        wsUrls.push(wsUrl);
        return {
          send(raw) {
            const msg = JSON.parse(String(raw));
            if (msg.type === 'bake') {
              queueMicrotask(() => handlers.onMessage?.(JSON.stringify({ type: 'bake_done', ok: true, outputPath: msg.outputPath, bytes: 128 })));
            }
            return true;
          },
          sendJson(obj) { return this.send(JSON.stringify(obj)); },
          close() {},
        };
      },
    });
    try {
      assert.equal(trustedRunner.isWgcBridgeReady(), true);
      const startRes = await trustedRunner.startLiveBridge({
        workshopId: '881122',
        projectJsonPath: path.join(sceneDir, 'project.json'),
        weExe: 'C:\\WE\\wallpaper64.exe',
        ffmpegExe: 'C:\\ffmpeg\\ffmpeg.exe',
      });
      assert.equal(startRes.ok, true);
      assert.equal('controlToken' in startRes, false, 'formatBridgeResult must NOT expose controlToken');
      const active = trustedRunner.getActiveBridge();
      assert.equal('controlToken' in active, false, 'getActiveBridge must NOT expose controlToken');

      const args = spawnedRecords[0];
      const streamTok = args[args.indexOf('--token') + 1];
      const ctrlTok = args[args.indexOf('--control-token') + 1];
      const bakeDir = args[args.indexOf('--bake-dir') + 1];
      assert.equal(streamTok, startRes.token);
      assert.match(ctrlTok, /^[0-9a-f]{48}$/);
      assert.notEqual(ctrlTok, streamTok);
      assert.equal(bakeDir, path.join(dlcDir, 'wallpaper-scene-engine', 'rendered-cache'));

      // Non-control connectWs uses read-only stream token; requestBakeViaWgc & WS control fallback use controlToken
      await connectWs(active, {}, {}, { wsConnectImpl: async (u) => { wsUrls.push(u); return { close() {} }; } });
      assert.ok(wsUrls[0].includes(`token=${streamTok}`));

      const bakeRes = await trustedRunner.requestBakeViaWgc({ outputPath: path.join(tmp, 'out.mp4'), durationSec: 5 });
      assert.equal(bakeRes.ok, true);
      assert.ok(wsUrls[1].includes(`token=${ctrlTok}`), 'requestBakeViaWgc must connect with controlToken');

      activeChild.stdin.destroyed = true;
      await trustedRunner.setPaused(true);
      assert.ok(wsUrls[2].includes(`token=${ctrlTok}`), 'WS control fallback must connect with controlToken');

      const dummyBridge = { port: 59444, token: 'stream-only', controlToken: 'ctrl-only', exited: false };
      let fallbackUrl = '';
      await sendBridgeControl(dummyBridge, { type: 'pause' }, 100, {
        wsConnectImpl: async (u) => { fallbackUrl = u; return { send() {}, close() {} }; },
      });
      assert.ok(fallbackUrl.includes('token=ctrl-only'));
    } finally {
      await trustedRunner.dispose();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Task B4: pre-await epoch lock in we-scene-render & we-scene-switch-mode aborts stale ops and cleans bridge', async () => {
  const tmp = makeTmp('prism-wgc-epoch-lock-');
  const dlcDir = path.join(tmp, 'dlc');
  const steamRoot = path.join(tmp, 'workshop', '431960');
  const sceneDir = path.join(steamRoot, '882233');
  fs.mkdirSync(sceneDir, { recursive: true });
  fs.writeFileSync(path.join(sceneDir, 'project.json'), JSON.stringify({ type: 'scene', title: 'Epoch Scene', preview: 'preview.jpg' }));
  makeSampleJpg(path.join(sceneDir, 'preview.jpg'));
  assert.equal(installLocalEngineDlc('wallpaper-scene-engine', { baseDir: tmp, dlcDir, platform: 'win32', arch: 'x64' }).ok, true);

  let stopCalls = 0;
  let bakeCalls = 0;
  let startRenderCalls = 0;
  let cancelRenderCalls = 0;
  let activeBr = null;
  let detectGate = null;
  let bakeGate = null;
  let startRenderGate = null;
  let detectEntered = null;
  let bakeEntered = null;
  let startRenderEntered = null;

  const svc = createWallpaperService({
    baseDir: tmp,
    dlcDir,
    configPath: path.join(tmp, 'wallpaper.json'),
    platform: 'win32',
    arch: 'x64',
    weBridge: {
      computePropertiesHash: () => 'abcdef012345',
      detectEnvironment: async () => {
        detectEntered?.();
        if (detectGate) await detectGate;
        return {
          ok: true, supported: true, wgcAvailable: true,
          weExe: 'C:\\WE\\wallpaper64.exe', ffmpegExe: 'C:\\ffmpeg\\ffmpeg.exe', preferredEncoder: 'libx264',
        };
      },
      startSceneRender: async () => {
        startRenderCalls += 1;
        startRenderEntered?.();
        if (startRenderGate) await startRenderGate;
        return { ok: true, jobId: 'job-stale', status: 'completed', outputPath: path.join(dlcDir, 'wallpaper-scene-engine', 'rendered-cache', '882233_abcdef012345.mp4') };
      },
      cancelRender: async () => { cancelRenderCalls += 1; return { ok: true, cancelled: true }; },
      closeSceneWindow: async () => ({ ok: true }),
      cleanupForUninstall: async () => ({ ok: true }),
      waitForRender: async () => ({ status: 'completed' }),
      getRenderStatus: () => ({ ok: true, status: 'idle' }),
    },
    wgcRunner: {
      isWgcBridgeReady: () => true,
      getActiveBridge: () => activeBr,
      getState: () => ({ state: activeBr ? 'ACTIVE_STREAMING' : 'IDLE', starting: false, baking: false }),
      startLiveBridge: async ({ workshopId }) => {
        activeBr = { workshopId, port: 59111, token: 'tok', width: 1280, height: 720, fps: 60, switchSeq: 1, state: 'ACTIVE_STREAMING' };
        return { ok: true, ...activeBr };
      },
      requestBakeViaWgc: async ({ outputPath }) => {
        bakeCalls += 1;
        bakeEntered?.();
        if (bakeGate) await bakeGate;
        makeSampleMp4(outputPath);
        return { ok: true, via: 'wgc', outputPath, bytes: 64 };
      },
      stopLiveBridge: async () => { stopCalls += 1; activeBr = null; return { ok: true }; },
      enterWarmStandby: async () => ({ ok: true }),
      cancelBake: () => true,
      dispose: async () => {},
    },
  });

  try {
    await svc.handleRpc('authorize-steam', { path: steamRoot });
    await svc.handleRpc('scan-steam');

    // 1) Invalidate epoch during first detectEnvironment inside we-scene-render -> aborts before startLiveBridge / requestBakeViaWgc / startSceneRender
    let releaseDetect1;
    detectGate = new Promise((r) => { releaseDetect1 = r; });
    const enteredDetect1 = new Promise((r) => { detectEntered = r; });
    const renderP1 = svc.handleRpc('we-scene-render', { workshopId: '882233', slot: 'dark' });
    await enteredDetect1;
    await svc.suspendSceneDlc();
    releaseDetect1();
    const res1 = await renderP1;
    assert.equal(res1.ok, false);
    assert.equal(res1.code, 'scene_session_superseded');
    assert.equal(bakeCalls, 0);
    assert.equal(startRenderCalls, 0);

    // 2) Invalidate epoch during requestBakeViaWgc -> deletes produced mp4, stops bridge, does NOT fall back to startSceneRender
    detectGate = null;
    detectEntered = null;
    let releaseBake2;
    bakeGate = new Promise((r) => { releaseBake2 = r; });
    const enteredBake2 = new Promise((r) => { bakeEntered = r; });
    const renderP2 = svc.handleRpc('we-scene-render', { workshopId: '882233', slot: 'dark' });
    await enteredBake2;
    await svc.suspendSceneDlc();
    releaseBake2();
    const res2 = await renderP2;
    assert.equal(res2.ok, false);
    assert.equal(res2.code, 'scene_session_superseded');
    assert.equal(startRenderCalls, 0, 'stale WGC bake must NOT fall back to startSceneRender');
    assert.equal(fs.existsSync(path.join(dlcDir, 'wallpaper-scene-engine', 'rendered-cache', '882233_abcdef012345.mp4')), false);
    assert.ok(stopCalls >= 1);

    // 3) Invalidate during we-scene-switch-mode (live-wgc detectEnvironment) -> stops bridge & returns scene_session_superseded
    bakeGate = null;
    bakeEntered = null;
    let releaseDetect3;
    detectGate = new Promise((r) => { releaseDetect3 = r; });
    const enteredDetect3 = new Promise((r) => { detectEntered = r; });
    const switchP3 = svc.handleRpc('we-scene-switch-mode', { mode: 'live-wgc', workshopId: '882233', slot: 'dark' });
    await enteredDetect3;
    await svc.suspendSceneDlc();
    releaseDetect3();
    const res3 = await switchP3;
    assert.equal(res3.ok, false);
    assert.equal(res3.code, 'scene_session_superseded');
    assert.equal(svc.wgcRunner.getActiveBridge(), null);

    // 3b) Invalidate during weBridge.startSceneRender -> cancels render & does not apply
    let releaseStartRender;
    startRenderGate = new Promise((r) => { releaseStartRender = r; });
    const enteredStartRender = new Promise((r) => { startRenderEntered = r; });
    const origReqBake = svc.wgcRunner.requestBakeViaWgc;
    svc.wgcRunner.requestBakeViaWgc = null;
    const renderP3b = svc.handleRpc('we-scene-render', { workshopId: '882233', slot: 'dark' });
    await enteredStartRender;
    await svc.suspendSceneDlc();
    releaseStartRender();
    const res3b = await renderP3b;
    svc.wgcRunner.requestBakeViaWgc = origReqBake;
    startRenderGate = null;
    startRenderEntered = null;
    assert.equal(res3b.ok, false);
    assert.equal(res3b.code, 'scene_session_superseded');
    assert.ok(cancelRenderCalls >= 1);

    // 4) Uninstall DLC during detectEnvironment -> returns scene-dlc-required
    let releaseDetect4;
    detectGate = new Promise((r) => { releaseDetect4 = r; });
    const enteredDetect4 = new Promise((r) => { detectEntered = r; });
    const renderP4 = svc.handleRpc('we-scene-render', { workshopId: '882233', slot: 'dark' });
    await enteredDetect4;
    await uninstallDlcPackage('wallpaper-scene-engine', {
      dlcDir,
      geminiConfigDir: tmp,
      stopRuntime: async () => { await svc.cleanupSceneDlc(); },
    });
    releaseDetect4();
    const res4 = await renderP4;
    assert.equal(res4.ok, false);
    assert.equal(res4.code, 'scene-dlc-required');
  } finally {
    await svc.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P1-6, P1-7 & P1-8: legacy 1.0.0 WGC omits --control-token/--bake-dir, bake filters mismatched requestId + C# /control isolation, and unreaped child blocks dual bridge', async () => {
  const tmp = makeTmp('prism-wgc-p1-');
  const dlcDir = path.join(tmp, 'dlc');
  const packDir = path.join(dlcDir, 'wallpaper-scene-engine');
  const exePath = path.join(packDir, 'bin', 'obsidian-prism-wgc-bridge.exe');
  const steamRoot = path.join(tmp, 'workshop', '431960');
  const sceneDir = path.join(steamRoot, '883344');

  try {
    fs.mkdirSync(path.dirname(exePath), { recursive: true });
    fs.mkdirSync(sceneDir, { recursive: true });
    fs.writeFileSync(path.join(sceneDir, 'project.json'), JSON.stringify({ type: 'scene', title: 'P1 Scene', preview: 'preview.jpg' }));
    makeSampleJpg(path.join(sceneDir, 'preview.jpg'));

    // 1) P1-6: signed 1.0.0 binary omits --control-token and --bake-dir
    const legacyBytes = Buffer.from('MZ-signed-1.0.0-legacy');
    const legacyHash = crypto.createHash('sha256').update(legacyBytes).digest('hex');
    fs.writeFileSync(exePath, legacyBytes);
    fs.writeFileSync(path.join(packDir, 'dlc.manifest.json'), JSON.stringify({
      id: 'wallpaper-scene-engine',
      kind: 'engine-dlc',
      name: 'Wallpaper Scene Engine',
      version: '1.0.0',
      minPrismVersion: '1.0.9',
      license: 'GPL-3.0-only',
      compat: { platforms: ['win32'], arch: ['x64'] },
      integrity: { algorithm: 'sha256', files: { 'bin/obsidian-prism-wgc-bridge.exe': legacyHash } },
    }));
    const legacySpawnArgs = [];
    const legacyUrls = [];
    const legacyRunner = createWgcRunner({
      dlcDir,
      platform: 'win32',
      arch: 'x64',
      trustedEngineReleases: { 'wallpaper-scene-engine': { files: { 'bin/obsidian-prism-wgc-bridge.exe': [legacyHash] } } },
      stopGraceMs: 10,
      openWaitMs: 0,
      readyTimeoutMs: 250,
      weBridge: { closeSceneWindow: async () => ({ ok: true }) },
      execFileImpl: (_f, _a, _o, cb) => cb(null, '', ''),
      spawnImpl: (_f, args) => {
        legacySpawnArgs.push([...args]);
        return createFakeWgcChild({ autoReadyPort: 59455, readyDelayMs: 5 });
      },
      wsConnectImpl: async (u) => { legacyUrls.push(u); return { send() {}, close() {} }; },
    });
    try {
      const legacyStart = await legacyRunner.startLiveBridge({
        workshopId: '883344', projectJsonPath: path.join(sceneDir, 'project.json'),
        weExe: 'C:\\WE\\wallpaper64.exe', ffmpegExe: 'C:\\ffmpeg\\ffmpeg.exe',
      });
      assert.equal(legacyStart.ok, true);
      assert.equal(legacySpawnArgs[0].includes('--control-token'), false, '1.0.0 legacy EXE must NOT receive --control-token');
      assert.equal(legacySpawnArgs[0].includes('--bake-dir'), false, '1.0.0 legacy EXE must NOT receive --bake-dir');
      await sendBridgeControl({ port: 59455, token: legacyStart.token, controlToken: '', exited: false }, { type: 'pause' }, 100, {
        wsConnectImpl: async (u) => { legacyUrls.push(u); return { send() {}, close() {} }; },
      });
      assert.ok(legacyUrls[0].includes('/stream?token=' + legacyStart.token));
    } finally {
      await legacyRunner.dispose();
    }

    // 2) P1-7: requestId correlation ignores mismatched late bake_done/bake_progress + C# Program.cs/LocalWebSocketServer.cs control-only broadcast
    const repoRoot = path.resolve(import.meta.dirname, '..');
    const csharpServerSrc = fs.readFileSync(path.join(repoRoot, 'tools', 'wgc-scene-bridge', 'LocalWebSocketServer.cs'), 'utf8');
    const csharpProgSrc = fs.readFileSync(path.join(repoRoot, 'tools', 'wgc-scene-bridge', 'Program.cs'), 'utf8');
    assert.match(csharpServerSrc, /BroadcastControlTextJson[\s\S]*IsControlAuthorized/);
    assert.match(csharpProgSrc, /BroadcastControlTextJson/);
    assert.match(csharpProgSrc, /requestId/);

    const sentBakePayloads = [];
    const progressPct = [];
    const reqRunner = createWgcRunner({
      dlcDir,
      supportsControlToken: true,
      wgcBridgeExe: exePath,
      stopGraceMs: 10,
      openWaitMs: 0,
      readyTimeoutMs: 250,
      weBridge: { closeSceneWindow: async () => ({ ok: true }) },
      execFileImpl: (_f, _a, _o, cb) => cb(null, '', ''),
      spawnImpl: () => createFakeWgcChild({ autoReadyPort: 59456, readyDelayMs: 5 }),
      wsConnectImpl: async (_u, handlers) => ({
        send(raw) {
          const msg = JSON.parse(String(raw));
          sentBakePayloads.push(msg);
          if (msg.type === 'bake') {
            queueMicrotask(() => {
              handlers.onMessage?.(JSON.stringify({ type: 'bake_progress', pct: 88, requestId: 'stale-other-req' }));
              handlers.onMessage?.(JSON.stringify({ type: 'bake_done', ok: true, outputPath: 'C:\\stale\\bad.mp4', bytes: 9, requestId: 'stale-other-req' }));
              handlers.onMessage?.(JSON.stringify({ type: 'bake_progress', pct: 42, requestId: msg.requestId }));
              handlers.onMessage?.(JSON.stringify({ type: 'bake_done', ok: true, outputPath: msg.outputPath, bytes: 256, requestId: msg.requestId }));
            });
          }
          return true;
        },
        close() {},
      }),
    });
    try {
      assert.equal((await reqRunner.startLiveBridge({
        workshopId: '883344', projectJsonPath: path.join(sceneDir, 'project.json'),
        weExe: 'C:\\WE\\wallpaper64.exe', ffmpegExe: 'C:\\ffmpeg\\ffmpeg.exe',
      })).ok, true);
      const bakeRes = await reqRunner.requestBakeViaWgc({
        outputPath: path.join(tmp, 'req-match.mp4'), durationSec: 4,
        onProgress: (p) => progressPct.push(p.pct),
      });
      assert.equal(bakeRes.ok, true);
      assert.ok(sentBakePayloads[0].requestId);
      assert.equal(bakeRes.requestId, sentBakePayloads[0].requestId);
      assert.equal(bakeRes.bytes, 256);
      assert.deepEqual(progressPct, [42]);
    } finally {
      await reqRunner.dispose();
    }

    // 3) P1-8: stubborn child failing to exit blocks spawning a second concurrent bridge until real exit fires
    let stubbornChild = null;
    let spawnCount = 0;
    const unreapedRunner = createWgcRunner({
      dlcDir,
      wgcBridgeExe: exePath,
      stopGraceMs: 10,
      openWaitMs: 0,
      readyTimeoutMs: 250,
      weBridge: { closeSceneWindow: async () => ({ ok: true }) },
      execFileImpl: (_f, _a, _o, cb) => cb(null, '', ''),
      spawnImpl: (_f, args) => {
        if (Array.isArray(args) && args.includes('openWallpaper')) {
          const w = new EventEmitter(); w.unref = () => {}; return w;
        }
        spawnCount += 1;
        const p = createFakeWgcChild({ autoReadyPort: 59457, readyDelayMs: 5 });
        p.exitCode = null;
        p.signalCode = null;
        p.kill = () => false;
        stubbornChild = p;
        return p;
      },
    });
    try {
      assert.equal((await unreapedRunner.startLiveBridge({
        workshopId: '883344', projectJsonPath: path.join(sceneDir, 'project.json'),
        weExe: 'C:\\WE\\wallpaper64.exe', ffmpegExe: 'C:\\ffmpeg\\ffmpeg.exe',
      })).ok, true);
      const stopFail = await unreapedRunner.stopLiveBridge({ closeWeWindow: false });
      assert.equal(stopFail.ok, false);
      assert.equal(stopFail.code, 'wgc_stop_failed');
      assert.equal(stopFail.unreaped, true);
      assert.equal(unreapedRunner.getState().unreaped, true);

      const secondStart = await unreapedRunner.startLiveBridge({
        workshopId: '883344', projectJsonPath: path.join(sceneDir, 'project.json'),
        weExe: 'C:\\WE\\wallpaper64.exe', ffmpegExe: 'C:\\ffmpeg\\ffmpeg.exe',
      });
      assert.equal(secondStart.ok, false);
      assert.equal(secondStart.code, 'wgc_stop_failed');
      assert.equal(spawnCount, 1, 'Must NOT spawn second bridge while prior child is unreaped');

      stubbornChild.exitCode = 0;
      stubbornChild.emit('exit', 0, null);
      assert.equal(unreapedRunner.getState().unreaped, false);
      const thirdStart = await unreapedRunner.startLiveBridge({
        workshopId: '883344', projectJsonPath: path.join(sceneDir, 'project.json'),
        weExe: 'C:\\WE\\wallpaper64.exe', ffmpegExe: 'C:\\ffmpeg\\ffmpeg.exe',
      });
      assert.equal(thirdStart.ok, true);
      assert.equal(spawnCount, 2);
      stubbornChild.exitCode = 0;
      stubbornChild.emit('exit', 0, null);
    } finally {
      if (stubbornChild) { stubbornChild.exitCode = 0; stubbornChild.emit('exit', 0, null); }
      await unreapedRunner.dispose();
    }

    // 4) P1-A / P1-B / P1-E: 1.0.5 engine-dlc with capabilities.controlToken=true passes --control-token;
    // target_closed keeps exited=false while child stays alive (blocks dual spawn via unreaped); C# CancelActiveBake checks requestId
    const csharpBakeSrc = fs.readFileSync(path.join(repoRoot, 'tools', 'wgc-scene-bridge', 'BakeRecorder.cs'), 'utf8');
    assert.match(csharpBakeSrc, /CancelActiveBake\(string\?\s*requestId/);
    assert.match(csharpBakeSrc, /_activeRequestId/);
    assert.match(csharpProgSrc, /CancelActiveBake\(reqId\)/);

    const signed105Bytes = Buffer.from('MZ-signed-1.0.5-cap');
    const signed105Hash = crypto.createHash('sha256').update(signed105Bytes).digest('hex');
    fs.writeFileSync(exePath, signed105Bytes);
    fs.writeFileSync(path.join(packDir, 'dlc.manifest.json'), JSON.stringify({
      id: 'wallpaper-scene-engine', kind: 'engine-dlc', name: 'Wallpaper Scene Engine',
      version: '1.0.5', minPrismVersion: '1.0.9', license: 'GPL-3.0-only',
      compat: { platforms: ['win32'], arch: ['x64'] },
      protocolVersion: 2,
      capabilities: { controlToken: true },
      integrity: { algorithm: 'sha256', files: { 'bin/obsidian-prism-wgc-bridge.exe': signed105Hash } },
    }));
    const capSpawnArgs = [];
    let tcStubbornChild = null;
    const capRunner = createWgcRunner({
      dlcDir,
      platform: 'win32',
      arch: 'x64',
      trustedEngineReleases: { 'wallpaper-scene-engine': { files: { 'bin/obsidian-prism-wgc-bridge.exe': [signed105Hash] } } },
      stopGraceMs: 10, openWaitMs: 0, readyTimeoutMs: 250,
      weBridge: { closeSceneWindow: async () => ({ ok: true }) },
      execFileImpl: (_f, _a, _o, cb) => cb(null, '', ''),
      spawnImpl: (_f, args) => {
        if (Array.isArray(args) && args.includes('openWallpaper')) { const w = new EventEmitter(); w.unref = () => {}; return w; }
        capSpawnArgs.push([...args]);
        const p = createFakeWgcChild({ autoReadyPort: 59458, readyDelayMs: 5 });
        p.exitCode = null; p.signalCode = null; p.kill = () => false;
        tcStubbornChild = p;
        return p;
      },
    });
    try {
      assert.equal((await capRunner.startLiveBridge({
        workshopId: '883344', projectJsonPath: path.join(sceneDir, 'project.json'),
        weExe: 'C:\\WE\\wallpaper64.exe', ffmpegExe: 'C:\\ffmpeg\\ffmpeg.exe',
      })).ok, true);
      assert.equal(capSpawnArgs[0].includes('--control-token'), true, 'P1-A: capabilities.controlToken must survive verifyDlcPackage on 1.0.5');
      tcStubbornChild.stdout.emit('data', Buffer.from(`${JSON.stringify({ event: 'target_closed', reason: 'capture_item_closed', workshopId: '883344', wePid: 999999991 })}\n`));
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(capRunner.getActiveBridge(), null);
      assert.equal(capRunner.getState().unreaped, true, 'P1-B: target_closed while child alive must retain unreaped guard');
      const blocked = await capRunner.startLiveBridge({
        workshopId: '883344', projectJsonPath: path.join(sceneDir, 'project.json'),
        weExe: 'C:\\WE\\wallpaper64.exe', ffmpegExe: 'C:\\ffmpeg\\ffmpeg.exe',
      });
      assert.equal(blocked.ok, false);
      assert.equal(blocked.code, 'wgc_stop_failed');
      assert.equal(capSpawnArgs.length, 1);
      tcStubbornChild.exitCode = 0;
      tcStubbornChild.emit('exit', 0, null);
    } finally {
      if (tcStubbornChild) { tcStubbornChild.exitCode = 0; tcStubbornChild.emit('exit', 0, null); }
      await capRunner.dispose();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Stage 2 RPC 闭环: we-scene-pause/we-scene-throttle 穿透、controlToken 零泄露、switchSeq 抗乱序、幂等去重与小屏不放大', async () => {
  const { WALLPAPER_ALLOWED_ACTIONS } = await import('../src/daemon/constants.mjs');
  assert.equal(WALLPAPER_ALLOWED_ACTIONS.has('we-scene-pause'), true);
  assert.equal(WALLPAPER_ALLOWED_ACTIONS.has('we-scene-throttle'), true);
  const studioSrc = fs.readFileSync(path.join(process.cwd(), 'src', 'daemon', 'wallpaper-studio-server.mjs'), 'utf8');
  assert.ok(studioSrc.includes("'we-scene-pause'"));
  assert.ok(studioSrc.includes("'we-scene-throttle'"));

  const { computeAspectMatchedSceneSize, resolveSceneBridgeSize } = await import('../src/daemon/wgc-scene-sizing.mjs');
  assert.deepEqual(computeAspectMatchedSceneSize(960, 540), { width: 960, height: 540 }, '960x540 must NOT upscale to 1920x1080');
  assert.deepEqual(computeAspectMatchedSceneSize(1280, 720), { width: 1280, height: 720 });
  assert.deepEqual(computeAspectMatchedSceneSize(2560, 1440), { width: 1280, height: 720 });
  assert.deepEqual(resolveSceneBridgeSize({ width: 1920, height: 1080 }), { width: 1920, height: 1080 });

  const tmp = makeTmp('prism-stage2-rpc-');
  const steamRoot = path.join(tmp, 'steam');
  const sceneDir = path.join(steamRoot, '551100');
  const sceneDir2 = path.join(steamRoot, '551101');
  const dlcDir = path.join(tmp, 'dlc');
  fs.mkdirSync(sceneDir, { recursive: true });
  fs.mkdirSync(sceneDir2, { recursive: true });
  assert.equal(installLocalEngineDlc('wallpaper-scene-engine', { baseDir: tmp, dlcDir, platform: 'win32', arch: 'x64' }).ok, true);
  fs.writeFileSync(path.join(sceneDir, 'project.json'), JSON.stringify({ title: 'Stage2-A', type: 'scene', file: 'scene.json', preview: 'preview.jpg' }));
  fs.writeFileSync(path.join(sceneDir2, 'project.json'), JSON.stringify({ title: 'Stage2-B', type: 'scene', file: 'scene.json', preview: 'preview.jpg' }));
  makeSampleJpg(path.join(sceneDir, 'preview.jpg'));
  makeSampleJpg(path.join(sceneDir2, 'preview.jpg'));

  const stdinCommands = [];
  const runner = createWgcRunner({
    baseDir: tmp,
    dlcDir,
    existsSync: () => true,
    stopGraceMs: 10,
    openWaitMs: 0,
    readyTimeoutMs: 300,
    supportsControlToken: true,
    weBridge: { closeSceneWindow: async () => ({ ok: true }) },
    execFileImpl: (_f, _a, _o, cb) => cb(null, '', ''),
    spawnImpl: (_f, args) => {
      if (Array.isArray(args) && args.includes('openWallpaper')) {
        const w = new EventEmitter(); w.unref = () => {}; return w;
      }
      const child = createFakeWgcChild({ autoReadyPort: 59555, readyDelayMs: 5 });
      child.stdin.write = (chunk) => {
        child.stdinWrites.push(String(chunk));
        for (const line of String(chunk).split('\n').map((s) => s.trim()).filter(Boolean)) {
          try {
            const cmd = JSON.parse(line);
            stdinCommands.push(cmd);
            if (cmd.type === 'rebind') {
              setTimeout(() => child.stdout.emit('data', Buffer.from(`${JSON.stringify({ event: 'scene_switched', ok: true, switchSeq: cmd.switchSeq, workshopId: cmd.workshopId })}\n`)), 5);
            }
          } catch {}
        }
        return true;
      };
      return child;
    },
  });

  const svc = createWallpaperService({
    baseDir: tmp,
    dlcDir,
    platform: 'win32',
    arch: 'x64',
    configPath: path.join(tmp, 'wallpaper.json'),
    wgcRunner: runner,
    weBridge: {
      computePropertiesHash: () => '000000000000',
      detectEnvironment: async () => ({ ok: true, supported: true, wgcAvailable: true, weExe: 'C:\\WE\\wallpaper64.exe', ffmpegExe: 'C:\\ffmpeg\\ffmpeg.exe', preferredEncoder: 'libx264' }),
      closeSceneWindow: async () => ({ ok: true }),
    },
  });

  try {
    await svc.handleRpc('authorize-steam', { path: steamRoot });
    await svc.handleRpc('scan-steam');
    const sel = await svc.handleRpc('select-steam', { workshopId: '551100', slot: 'dark', autoEnable: true });
    assert.equal(sel.ok, true);
    assert.equal(sel.liveScene.controlToken, undefined, 'toPublicLiveScene must NEVER expose controlToken');
    assert.equal(sel.config.liveScene.controlToken, undefined);

    const sel2 = await svc.handleRpc('select-steam', { workshopId: '551101', slot: 'dark', autoEnable: true });
    assert.equal(sel2.ok, true);
    assert.equal(sel2.liveScene.switchSeq, 2);

    // 1) Stale workshopId / switchSeq must be rejected cleanly without sending bridge IPC
    stdinCommands.length = 0;
    const staleWs = await executePrismDockAction('we-scene-pause', { paused: true, workshopId: '551100', switchSeq: 2 }, {
      baseDir: tmp,
      rpc: { channelOrchestrator: { ensureWallpaperService: async () => svc } },
    });
    assert.equal(staleWs.ok, false);
    assert.equal(staleWs.code, 'stale_scene_control');
    assert.equal(stdinCommands.length, 0);

    const staleSeq = await executePrismDockAction('we-scene-throttle', { fps: 12, throttled: true, workshopId: '551101', switchSeq: 1 }, {
      baseDir: tmp,
      rpc: { channelOrchestrator: { ensureWallpaperService: async () => svc } },
    });
    assert.equal(staleSeq.ok, false);
    assert.equal(staleSeq.code, 'stale_scene_control');

    // 2) Valid pause -> deduped pause -> valid resume via executePrismDockAction
    const seqBefore = runner.getState().controlSeq;
    const p1 = await executePrismDockAction('we-scene-pause', { paused: true, workshopId: '551101', switchSeq: 2 }, {
      baseDir: tmp,
      rpc: { channelOrchestrator: { ensureWallpaperService: async () => svc } },
    });
    assert.equal(p1.ok, true);
    assert.equal(p1.paused, true);
    assert.ok(runner.getState().controlSeq > seqBefore);
    const pDup = await executePrismDockAction('we-scene-pause', { paused: true, workshopId: '551101', switchSeq: 2 }, {
      baseDir: tmp,
      rpc: { channelOrchestrator: { ensureWallpaperService: async () => svc } },
    });
    assert.equal(pDup.ok, true);
    assert.equal(stdinCommands.filter((c) => c.type === 'pause').length, 1, 'Duplicate pause must dedup bridge IPC');

    const r1 = await executePrismDockAction('we-scene-pause', { paused: false, workshopId: '551101', switchSeq: 2 }, {
      baseDir: tmp,
      rpc: { channelOrchestrator: { ensureWallpaperService: async () => svc } },
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.paused, false);

    // 3) Valid throttle 12fps -> dedup -> restore 30fps -> fps:0 pause routing
    stdinCommands.length = 0;
    const t12 = await executePrismDockAction('we-scene-throttle', { fps: 12, throttled: true, workshopId: '551101', switchSeq: 2 }, {
      baseDir: tmp,
      rpc: { channelOrchestrator: { ensureWallpaperService: async () => svc } },
    });
    assert.equal(t12.ok, true);
    assert.equal(t12.fps, 12);
    const t12Dup = await executePrismDockAction('we-scene-throttle', { fps: 12, throttled: true, workshopId: '551101', switchSeq: 2 }, {
      baseDir: tmp,
      rpc: { channelOrchestrator: { ensureWallpaperService: async () => svc } },
    });
    assert.equal(t12Dup.ok, true);
    assert.equal(stdinCommands.filter((c) => c.type === 'throttle').length, 1, 'Duplicate throttle must dedup');

    const t30 = await executePrismDockAction('we-scene-throttle', { fps: 30, throttled: false, workshopId: '551101', switchSeq: 2 }, {
      baseDir: tmp,
      rpc: { channelOrchestrator: { ensureWallpaperService: async () => svc } },
    });
    assert.equal(t30.ok, true);
    assert.equal(t30.fps, 30);

    const tZero = await executePrismDockAction('we-scene-throttle', { fps: 0, throttled: true, workshopId: '551101', switchSeq: 2 }, {
      baseDir: tmp,
      rpc: { channelOrchestrator: { ensureWallpaperService: async () => svc } },
    });
    assert.equal(tZero.ok, true);
    assert.equal(tZero.paused, true, '{ fps: 0 } must route to pause instead of rebounding to 60fps');
  } finally {
    await svc.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Codex P1-1/P2-5/P1-2/P1-3/P2-4/P2-12 回归: 竞态续发、失败不写确认态、fps=0 解耦、45s 遮挡恢复、多 viewer 仲裁与尺寸契约', async () => {
  // 1) P2-12: 极窄 80x60 统一比例缩放 + 显式 1920x1080 不被自动路由误复用
  const { computeAspectMatchedSceneSize, resolveSceneBridgeSize, canReuseBridgeSize } = await import('../src/daemon/wgc-scene-sizing.mjs');
  assert.deepEqual(computeAspectMatchedSceneSize(80, 60), { width: 160, height: 120 }, '80x60 must scale uniformly 2x to 160x120 instead of distorting to 160x90');
  const overBudgetBridge = { exited: false, width: 1920, height: 1080 };
  assert.equal(canReuseBridgeSize(overBudgetBridge, 1280, 720, { viewportWidth: 1920, viewportHeight: 1080 }), false, 'Auto routing must NOT reuse 1920x1080 bridge');
  assert.equal(canReuseBridgeSize({ exited: false, width: 1600, height: 900 }, 1280, 720, { viewportWidth: 1600, viewportHeight: 900 }), false, 'Auto routing must NOT reuse over-budget 1600x900 bridge');
  assert.deepEqual(resolveSceneBridgeSize({ viewportWidth: 1920, viewportHeight: 1080 }, overBudgetBridge), { width: 1280, height: 720 });
  assert.equal(canReuseBridgeSize(overBudgetBridge, 1890, 1060, { width: 1890, height: 1060 }), true, 'Explicit high-res request may still reuse explicit 1080p within tolerance');

  // 2) P1-1 + P2-5: 在途 pause->resume / 12->30fps 续发、发送失败不写 confirmed、hostHidden 期间手动 pause 与 fps=0 解耦
  const sentWsPayloads = [];
  let wsSendGates = [];
  let failNextWsSend = false;
  const ctrlChildren = [];
  const runner = createWgcRunner({
    dlcDir: 'C:\\PrismTest\\dlc',
    existsSync: () => true,
    stopGraceMs: 10,
    readyTimeoutMs: 300,
    supportsControlToken: true,
    weBridge: { closeSceneWindow: async () => ({ ok: true }) },
    execFileImpl: (_f, _a, _o, cb) => cb(null, '', ''),
    spawnImpl: (_f, args) => {
      if (Array.isArray(args) && args.includes('openWallpaper')) {
        const w = new EventEmitter(); w.unref = () => {}; return w;
      }
      const ch = createFakeWgcChild({ autoReadyPort: 59880 + ctrlChildren.length, readyDelayMs: 5 });
      // Force control channel through async wsConnectImpl so in-flight races are deterministic
      ch.stdin.destroyed = true;
      ctrlChildren.push(ch);
      return ch;
    },
    wsConnectImpl: (_url, _h, connectOpts) => {
      assert.equal(connectOpts.control, true);
      if (failNextWsSend) {
        return Promise.reject(new Error('ws_send_failed'));
      }
      return new Promise((resolve) => {
        wsSendGates.push({
          finish(ok = true) {
            resolve({
              readyState: ok ? 1 : 3,
              send(raw) {
                if (!ok) throw new Error('closed');
                sentWsPayloads.push(JSON.parse(raw));
              },
              close() {},
            });
          },
        });
      });
    },
  });

  const baseParams = {
    workshopId: '980001', projectJsonPath: 'D:\\W\\980001\\project.json',
    weExe: 'C:\\WE\\wallpaper64.exe', ffmpegExe: 'C:\\ffmpeg\\ffmpeg.exe',
  };

  try {
    const startRes = await runner.startLiveBridge(baseParams);
    assert.equal(startRes.ok, true);

    // 2a) sendBridgeControl 返回 false -> 不更新 confirmed，后续重试仍可下发
    failNextWsSend = true;
    const failPause = await runner.setPaused(true);
    assert.equal(failPause.ok, false);
    assert.equal(runner.getState().paused, false, 'Failed pause send must NOT mutate confirmed paused');
    failNextWsSend = false;
    const retryPauseP = runner.setPaused(true);
    await new Promise((r) => setImmediate(r));
    assert.equal(wsSendGates.length, 1);
    wsSendGates.shift().finish(true);
    const retryPause = await retryPauseP;
    assert.equal(retryPause.ok, true);
    assert.notEqual(retryPause.deduped, true, 'Retry after failed send must NOT be falsely deduped');
    assert.equal(sentWsPayloads.slice(-1)[0].type, 'pause');

    // Reset to unpaused cleanly
    const resP = runner.setPaused(false);
    await new Promise((r) => setImmediate(r));
    wsSendGates.shift().finish(true);
    await resP;

    // 2b) 在途 pause 发送途中收到 resume -> 不标 deduped，上一发完成后自动续发 resume
    sentWsPayloads.length = 0;
    const pInFlight = runner.setPaused(true);
    await new Promise((r) => setImmediate(r));
    assert.equal(wsSendGates.length, 1, 'Pause must be in flight before resume arrives');
    const rDuringFlight = runner.setPaused(false);
    wsSendGates.shift().finish(true);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(wsSendGates.length, 1, 'Coalesced loop must immediately dispatch resume after in-flight pause confirms');
    wsSendGates.shift().finish(true);
    const [pauseRes, resumeRes] = await Promise.all([pInFlight, rDuringFlight]);
    assert.equal(resumeRes.ok, true);
    assert.notEqual(resumeRes.deduped, true);
    assert.equal(resumeRes.paused, false);
    assert.deepEqual(sentWsPayloads.map((m) => m.type), ['pause', 'resume']);
    assert.equal(runner.getState().paused, false);
    assert.ok(pauseRes.ok);

    // 2c) 在途 12fps 发送途中收到 30fps -> 自动续发 30fps
    sentWsPayloads.length = 0;
    const t12P = runner.setThrottle(12);
    await new Promise((r) => setImmediate(r));
    assert.equal(wsSendGates.length, 1);
    const t30P = runner.setThrottle(30);
    wsSendGates.shift().finish(true);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(wsSendGates.length, 1);
    wsSendGates.shift().finish(true);
    const [, t30Res] = await Promise.all([t12P, t30P]);
    assert.equal(t30Res.ok, true);
    assert.notEqual(t30Res.deduped, true);
    assert.deepEqual(sentWsPayloads.map((m) => `${m.type}:${m.fps}`), ['throttle:12', 'throttle:30']);

    // 2d) setThrottle({ fps: 0 }) 发送 throttle(0) 并通过正 fps > 0 恢复推流
    sentWsPayloads.length = 0;
    const zP = runner.setThrottle({ fps: 0 });
    await new Promise((r) => setImmediate(r));
    wsSendGates.shift().finish(true);
    const zRes = await zP;
    assert.equal(zRes.ok, true);
    assert.equal(zRes.paused, true);
    assert.equal(zRes.zeroFpsThrottled, true);
    assert.deepEqual(sentWsPayloads.slice(-1)[0], { type: 'throttle', fps: 0, switchSeq: startRes.switchSeq });

    const r30P = runner.setThrottle({ fps: 30, throttled: false });
    await new Promise((r) => setImmediate(r));
    wsSendGates.shift().finish(true);
    const r30Res = await r30P;
    assert.equal(r30Res.ok, true);
    assert.equal(r30Res.paused, false);
    assert.equal(r30Res.fps, 30);
    assert.equal(runner.getState().state, WGC_RUNNER_STATES.ACTIVE_STREAMING);

    // 2e) hostHidden 期间收到显式手动 pause -> 不被去重吞掉，下发无 hostAuto 的 pause 且阻止宿主恢复自动续播
    sentWsPayloads.length = 0;
    const hvHideP = runner.syncHostVisibility({ minimized: true });
    await new Promise((r) => setImmediate(r));
    wsSendGates.shift().finish(true);
    await hvHideP;
    assert.equal(sentWsPayloads.slice(-1)[0].hostAuto, true);

    const manDuringHideP = runner.setPaused(true);
    await new Promise((r) => setImmediate(r));
    assert.equal(wsSendGates.length, 1, 'Manual pause during hostHidden must NOT be swallowed by dedup');
    wsSendGates.shift().finish(true);
    const manDuringHide = await manDuringHideP;
    assert.equal(manDuringHide.ok, true);
    assert.equal(sentWsPayloads.slice(-1)[0].type, 'pause');
    assert.equal(sentWsPayloads.slice(-1)[0].hostAuto, undefined);

    const hvShowRes = await runner.syncHostVisibility({ minimized: false });
    assert.equal(hvShowRes.paused, true, 'Host restore must NOT unpause when explicit manual pause was sent during hostHidden');
    const manResP = runner.setPaused(false);
    await new Promise((r) => setImmediate(r));
    wsSendGates.shift().finish(true);
    await manResP;

    // 3) P1-3: 多窗口 viewer 仲裁（只有全 pause 才暂、取最大未暂 fps、release 释放重新仲裁）
    sentWsPayloads.length = 0;
    const vAP = runner.setPaused(false, { viewerId: 'win-A' });
    const vBP = runner.setPaused(false, { viewerId: 'win-B' });
    await Promise.all([vAP, vBP]);
    const tBP = runner.setThrottle({ viewerId: 'win-B', fps: 12, throttled: true });
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(wsSendGates.length, 0, 'Background win-B 12fps must NOT throttle bridge while win-A needs 30fps');
    const tBR = await tBP;
    assert.equal(tBR.fps, 30);

    const pBP = runner.setPaused(true, { viewerId: 'win-B' });
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(wsSendGates.length, 0, 'Single viewer pause must NOT pause bridge while win-A is active');
    await pBP;

    // Now win-A releases (`release: true`), only paused win-B (12fps) remains -> bridge pauses & aligns 12fps
    const relAP = runner.setPaused(true, { viewerId: 'win-A', release: true });
    await new Promise((r) => setImmediate(r));
    assert.equal(wsSendGates.length, 1, 'Releasing last active unpaused viewer must pause shared bridge');
    wsSendGates.shift().finish(true);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(wsSendGates.length, 1, 'Remaining paused win-B 12fps target converges after pause');
    wsSendGates.shift().finish(true);
    await relAP;

    // Now win-B resumes (already aligned at 12fps) -> sends resume cleanly
    const resBP = runner.setPaused(false, { viewerId: 'win-B' });
    await new Promise((r) => setImmediate(r));
    assert.equal(wsSendGates.length, 1);
    wsSendGates.shift().finish(true);
    await resBP;

    // Clear win-B release & register win-C unpaused at 30fps -> bumps bridge back to 30fps
    const addCP = runner.setThrottle({ viewerId: 'win-C', fps: 30, throttled: false });
    await new Promise((r) => setImmediate(r));
    assert.equal(wsSendGates.length, 1);
    wsSendGates.shift().finish(true);
    await addCP;
    const relBP = runner.setPaused(true, { viewerId: 'win-B', release: true });
    await relBP;
    const tC30P = runner.setThrottle({ viewerId: 'win-C', fps: 12, throttled: true });
    await new Promise((r) => setImmediate(r));
    wsSendGates.shift().finish(true);
    await tC30P;
    const restoreCP = runner.setThrottle({ viewerId: 'win-C', fps: 30, throttled: false });
    await new Promise((r) => setImmediate(r));
    wsSendGates.shift().finish(true);
    await restoreCP;

    // 4) P1-2: 宿主遮挡 standby 超时回收后，syncHostVisibility({ minimized: false }) 与 we-scene-pause(false) 可自动重拉起桥
    const sbHostP = runner.syncHostVisibility({ minimized: true, standbyOnMinimize: true, standbyMs: 30, reason: 'host_minimized' });
    await new Promise((r) => setImmediate(r));
    wsSendGates.shift().finish(true);
    const sbHost = await sbHostP;
    assert.equal(sbHost.state, WGC_RUNNER_STATES.WARM_STANDBY);
    const drainTimer = setInterval(() => { while (wsSendGates.length > 0) wsSendGates.shift().finish(true); }, 5);
    try {
      await new Promise((r) => setTimeout(r, 85));
    } finally {
      clearInterval(drainTimer);
    }
    assert.equal(runner.getState().state, WGC_RUNNER_STATES.IDLE);
    assert.equal(runner.getActiveBridge(), null);
    assert.equal(runner.hasPendingHostRecovery(), true);

    const recP = runner.setPaused(false, { viewerId: 'win-C', workshopId: '980001', switchSeq: startRes.switchSeq });
    await new Promise((r) => setImmediate(r));
    while (wsSendGates.length > 0) wsSendGates.shift().finish(true);
    const recRes = await recP;
    assert.equal(recRes.ok, true, 'Resuming after >45s host occlusion standby must restart live bridge');
    assert.equal(recRes.recovered, true);
    assert.ok(runner.getActiveBridge());
    assert.ok(ctrlChildren.length >= 2);
  } finally {
    const disposeDrain = setInterval(() => { while (wsSendGates.length > 0) wsSendGates.shift().finish(true); }, 5);
    try {
      await runner.dispose();
    } finally {
      clearInterval(disposeDrain);
    }
  }
});

test('Codex P2-4 + P1-2 RPC 回归: we-scene-pause/throttle 严格校验参数/错代 switchSeq 与 45s 遮挡 RPC 自动重连', async () => {
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'prism-rpc-codex-')));
  const steamRoot = path.join(tmp, 'steam');
  const dlcDir = path.join(tmp, 'dlc');
  const w55 = path.join(steamRoot, '552200');
  fs.mkdirSync(w55, { recursive: true });
  fs.writeFileSync(path.join(w55, 'project.json'), JSON.stringify({ title: 'Scene 22', type: 'scene', file: 'scene.json', preview: 'preview.jpg' }));
  makeSampleJpg(path.join(w55, 'preview.jpg'));
  assert.equal(installLocalEngineDlc('wallpaper-scene-engine', { baseDir: tmp, dlcDir, platform: 'win32', arch: 'x64' }).ok, true);

  const stdinCommands = [];
  let spawnCount = 0;
  const runner = createWgcRunner({
    baseDir: tmp, dlcDir, existsSync: () => true, stopGraceMs: 10, openWaitMs: 0, readyTimeoutMs: 300, supportsControlToken: true,
    weBridge: { closeSceneWindow: async () => ({ ok: true }) },
    execFileImpl: (_f, _a, _o, cb) => cb(null, '', ''),
    spawnImpl: (_f, args) => {
      if (Array.isArray(args) && args.includes('openWallpaper')) {
        const w = new EventEmitter(); w.unref = () => {}; return w;
      }
      spawnCount += 1;
      const child = createFakeWgcChild({ autoReadyPort: 59570 + spawnCount, readyDelayMs: 5 });
      child.stdin.write = (chunk) => {
        child.stdinWrites.push(String(chunk));
        for (const line of String(chunk).split('\n').map((s) => s.trim()).filter(Boolean)) {
          try { stdinCommands.push(JSON.parse(line)); } catch {}
        }
        return true;
      };
      return child;
    },
  });
  const svc = createWallpaperService({
    baseDir: tmp, dlcDir, platform: 'win32', arch: 'x64', configPath: path.join(tmp, 'wallpaper.json'), wgcRunner: runner,
    weBridge: {
      computePropertiesHash: () => '000000000000',
      detectEnvironment: async () => ({ ok: true, supported: true, wgcAvailable: true, weExe: 'C:\\WE\\wallpaper64.exe', ffmpegExe: 'C:\\ffmpeg\\ffmpeg.exe', preferredEncoder: 'libx264' }),
      closeSceneWindow: async () => ({ ok: true }),
    },
  });
  const callDock = (action, payload) => executePrismDockAction(action, payload, { baseDir: tmp, rpc: { channelOrchestrator: { ensureWallpaperService: async () => svc } } });

  try {
    await svc.handleRpc('authorize-steam', { path: steamRoot });
    await svc.handleRpc('scan-steam');
    const sel = await svc.handleRpc('select-steam', { workshopId: '552200', slot: 'dark', autoEnable: true });
    assert.equal(sel.ok, true);
    const seq = sel.liveScene.switchSeq;

    // 1) P2-4 严格参数校验：非 boolean paused / 非安全非负整数 fps / 非法及未来/缺省 switchSeq 全拦截
    stdinCommands.length = 0;
    for (const badPause of [
      {}, { paused: 'true', workshopId: '552200', switchSeq: seq }, { paused: 1, workshopId: '552200', switchSeq: seq },
      { paused: true, workshopId: '552200', switchSeq: 0 }, { paused: true, workshopId: '552200', switchSeq: -1 },
      { paused: true, workshopId: '552200', switchSeq: 1.5 }, { paused: true, workshopId: '552200', switchSeq: '1' },
      { paused: true, workshopId: '552200', switchSeq: seq + 99 }, { paused: true, workshopId: '552200' },
    ]) {
      const r = await callDock('we-scene-pause', badPause);
      assert.equal(r.ok, false, `Invalid pause must reject: ${JSON.stringify(badPause)}`);
    }
    for (const badThrottle of [
      {}, { fps: '12', workshopId: '552200', switchSeq: seq }, { fps: -1, workshopId: '552200', switchSeq: seq },
      { fps: 12.5, workshopId: '552200', switchSeq: seq }, { fps: NaN, workshopId: '552200', switchSeq: seq },
      { fps: 12, workshopId: '552200', switchSeq: seq + 5 }, { fps: 12, workshopId: '552200' },
    ]) {
      const r = await callDock('we-scene-throttle', badThrottle);
      assert.equal(r.ok, false, `Invalid throttle must reject: ${JSON.stringify(badThrottle)}`);
    }
    assert.equal(stdinCommands.length, 0, 'Rejected invalid RPCs must never emit bridge commands');

    // Valid switchSeq passes through to Native payload
    const vp = await callDock('we-scene-pause', { paused: true, viewerId: 'v-main', workshopId: '552200', switchSeq: seq });
    assert.equal(vp.ok, true);
    assert.equal(stdinCommands.slice(-1)[0].switchSeq, seq);
    await callDock('we-scene-pause', { paused: false, viewerId: 'v-main', workshopId: '552200', switchSeq: seq });

    // 2) P1-2: RPC we-scene-pause(false) 在 45s 宿主遮挡回收后重拉新桥并更新 liveScene
    await runner.syncHostVisibility({ minimized: true, standbyOnMinimize: true, standbyMs: 30, reason: 'host_occluded' });
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(runner.getActiveBridge(), null);
    let broadcastedCfg = null;
    const rpcRec = await svc.handleRpc('we-scene-pause', { paused: false, viewerId: 'v-main', workshopId: '552200', switchSeq: seq }, {
      onConfigChanged: (cfg) => { broadcastedCfg = cfg; },
    });
    assert.equal(rpcRec.ok, true);
    assert.equal(rpcRec.recovered, true);
    assert.ok(rpcRec.liveScene && rpcRec.liveScene.port === 59572 && rpcRec.liveScene.switchSeq > seq);
    assert.equal(svc.getConfigSync().liveScene?.port, 59572);
    assert.equal(svc.getStateSync().config?.liveScene?.port, 59572);
    assert.ok(broadcastedCfg?.liveScene?.port === 59572);
  } finally {
    await svc.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
