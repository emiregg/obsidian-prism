// Prism Dock Slice 2A 契约与生命周期测试：4 新键校验、快照滚存与脱敏、模块防自锁与缓存/密钥边界隔离
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import {
  SNAPSHOT_MAX_BYTES,
  SNAPSHOT_MAX_COUNT,
  createSnapshot,
  diffSnapshot,
  listSnapshots,
  restoreSnapshot,
} from '../src/daemon/config-snapshot-service.mjs';
import {
  ALLOWED_DOCK_MODULES,
  PROTECTED_CORE_MODULES,
  disableModule,
  enableModule,
  getModulesCatalog,
  undoModuleDisable,
} from '../src/daemon/module-lifecycle-service.mjs';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..');
const cdp = require(path.join(ROOT, 'cdp.js'));

function makeTmpDir(prefix = 'ag-prism-dock-') {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

test('New 4 config keys validate and normalize strictly in schema.cjs', () => {
  assert.equal(cdp.DEFAULT_CONFIG.themeId, 'classic');
  assert.equal(cdp.DEFAULT_CONFIG.showDownloadableContent, false);
  assert.equal(cdp.DEFAULT_CONFIG.hiddenDockTabs, '');
  assert.equal(cdp.DEFAULT_CONFIG.prismDockPinned, false);

  // themeId: /^[a-z0-9][a-z0-9-]{0,63}$/
  assert.equal(cdp.validateConfigEntry('themeId', 'classic'), true);
  assert.equal(cdp.validateConfigEntry('themeId', 'a'), true);
  assert.equal(cdp.validateConfigEntry('themeId', 'dlc-sakura-2026'), true);
  assert.equal(cdp.validateConfigEntry('themeId', 'a'.repeat(64)), true);
  assert.equal(cdp.validateConfigEntry('themeId', 'a'.repeat(65)), false);
  assert.equal(cdp.validateConfigEntry('themeId', ''), false);
  assert.equal(cdp.validateConfigEntry('themeId', '-leading-dash'), false);
  assert.equal(cdp.validateConfigEntry('themeId', 'UpperCase'), false);
  assert.equal(cdp.validateConfigEntry('themeId', 'bad_underscore'), false);
  assert.equal(cdp.validateConfigEntry('themeId', 123), false);

  // showDownloadableContent (notOff) & prismDockPinned (strictOn)
  assert.equal(cdp.validateConfigEntry('showDownloadableContent', true), true);
  assert.equal(cdp.validateConfigEntry('showDownloadableContent', 'off'), true);
  assert.equal(cdp.validateConfigEntry('prismDockPinned', false), true);
  assert.equal(cdp.validateConfigEntry('prismDockPinned', 'on'), true);

  const coerced = cdp.reconcileConfigAliases({
    showDownloadableContent: 'false',
    prismDockPinned: 'true',
    hiddenDockTabs: 'ai, mascot, wallpaper, ai',
  });
  assert.equal(coerced.showDownloadableContent, false);
  assert.equal(coerced.prismDockPinned, true);
  assert.equal(coerced.hiddenDockTabs, 'wallpaper,mascot,ai');

  const coercedNotOff = cdp.reconcileConfigAliases({
    showDownloadableContent: 'yes',
    prismDockPinned: 'yes',
  });
  assert.equal(coercedNotOff.showDownloadableContent, true);
  assert.equal(coercedNotOff.prismDockPinned, false);

  // hiddenDockTabs whitelist & rejection
  assert.equal(cdp.validateConfigEntry('hiddenDockTabs', ''), true);
  assert.equal(cdp.validateConfigEntry('hiddenDockTabs', 'wallpaper'), true);
  assert.equal(cdp.validateConfigEntry('hiddenDockTabs', 'ai,wallpaper'), true);
  assert.equal(cdp.validateConfigEntry('hiddenDockTabs', 'wallpaper,appearance'), false);
  assert.equal(cdp.validateConfigEntry('hiddenDockTabs', 'system'), false);
  assert.equal(cdp.validateConfigEntry('hiddenDockTabs', 'wallpaper,,mascot'), false);
  assert.equal(cdp.validateConfigEntry('hiddenDockTabs', 'wallpaper\nmascot'), false);
});

test('config-snapshot-service enforces rolling max 5 snapshots, <20KB cap, sensitive key scrubbing, diff, and restore', () => {
  const dir = makeTmpDir();
  try {
    // 1) Sensitive field scrubbing + never reading/writing llm-profiles.json
    const llmPath = path.join(dir, 'llm-profiles.json');
    fs.writeFileSync(llmPath, JSON.stringify({ profiles: [{ id: 'p1', apiKey: 'sk-secret-keep' }] }), 'utf8');

    const s1 = createSnapshot(dir, 'initial-secret-test', {
      ...cdp.DEFAULT_CONFIG,
      palette: 'obsidian',
      apiKey: 'sk-top-secret',
      authToken: 'tok-123',
      SECRET_VALUE: 'shh',
      password: 'pw',
      nested: {
        keepMe: 'ok',
        myKey: 'strip-me',
        bearerAuth: 'strip-me-too',
      },
    });
    assert.ok(s1.bytes < SNAPSHOT_MAX_BYTES);
    assert.equal(s1.config.palette, 'obsidian');
    assert.equal('apiKey' in s1.config, false);
    assert.equal('authToken' in s1.config, false);
    assert.equal('SECRET_VALUE' in s1.config, false);
    assert.equal('password' in s1.config, false);
    assert.equal(s1.config.nested.keepMe, 'ok');
    assert.equal('myKey' in s1.config.nested, false);
    assert.equal('bearerAuth' in s1.config.nested, false);

    const diskJson = fs.readFileSync(s1.path, 'utf8');
    assert.equal(diskJson.includes('sk-top-secret'), false);
    assert.equal(diskJson.includes('tok-123'), false);
    assert.equal(JSON.parse(fs.readFileSync(llmPath, 'utf8')).profiles[0].apiKey, 'sk-secret-keep');

    // 2) Rolling retention: create 6 more snapshots (total 7) -> keep newest 5
    const createdIds = [s1.id];
    for (let i = 1; i <= 6; i++) {
      const snap = createSnapshot(dir, `step-${i}`, { ...cdp.DEFAULT_CONFIG, palette: i % 2 ? 'warm' : 'obsidian', themeId: `dlc-${i}` });
      createdIds.push(snap.id);
    }
    const list = listSnapshots(dir);
    assert.equal(list.length, SNAPSHOT_MAX_COUNT);
    assert.deepEqual(
      list.map((x) => x.id),
      createdIds.slice(-SNAPSHOT_MAX_COUNT).reverse()
    );

    // 3) diffSnapshot & restoreSnapshot
    const latestId = list[0].id;
    const diff = diffSnapshot(dir, latestId, { ...cdp.DEFAULT_CONFIG, palette: 'host', themeId: 'dlc-99' });
    assert.equal(diff.hasChanges, true);
    assert.equal(diff.changes.themeId.before, 'dlc-6');
    assert.equal(diff.changes.themeId.after, 'dlc-99');
    assert.equal(diff.changes.palette.after, 'host');

    const restored = restoreSnapshot(dir, latestId);
    assert.equal(restored.ok, true);
    const cfgOnDisk = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
    assert.equal(cfgOnDisk.themeId, 'dlc-6');

    // 4) Reject oversized snapshot >= 20 KB
    assert.throws(
      () => createSnapshot(dir, 'too-big', { ...cdp.DEFAULT_CONFIG, blob: 'x'.repeat(21000) }),
      /20480|20 KB/i
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('module-lifecycle-service prevents core lockout, preserves user media/API keys unless opted in, and restores module memory', () => {
  const dir = makeTmpDir();
  try {
    // 1) Protected core modules & unknown modules are strictly rejected
    assert.deepEqual([...ALLOWED_DOCK_MODULES], ['wallpaper', 'mascot', 'ai']);
    assert.deepEqual([...PROTECTED_CORE_MODULES], ['appearance', 'workspace', 'system']);
    for (const locked of ['appearance', 'workspace', 'system', 'unknown-tab', '']) {
      assert.throws(() => disableModule(dir, locked, cdp.DEFAULT_CONFIG));
      assert.throws(() => enableModule(dir, locked, cdp.DEFAULT_CONFIG));
    }

    // 2) Wallpaper disable + clearCache=true only clears thumbnails & .cache, preserving user originals & Steam dirs
    const wpOrigDir = path.join(dir, 'wallpapers');
    const wpThumbDir = path.join(wpOrigDir, 'thumbnails');
    const wpCacheDir = path.join(wpOrigDir, '.cache');
    const steamMockDir = path.join(dir, 'SteamLibrary', 'steamapps', 'workshop', '12345');
    fs.mkdirSync(wpThumbDir, { recursive: true });
    fs.mkdirSync(wpCacheDir, { recursive: true });
    fs.mkdirSync(steamMockDir, { recursive: true });
    fs.writeFileSync(path.join(wpOrigDir, 'my-favorite.png'), 'png-original-bytes');
    fs.writeFileSync(path.join(wpThumbDir, 'thumb1.webp'), 'thumb-cache');
    fs.writeFileSync(path.join(wpCacheDir, 'index.json'), '{}');
    fs.writeFileSync(path.join(steamMockDir, 'scene.pkg'), 'steam-asset');
    fs.writeFileSync(
      path.join(dir, 'obsidian-prism-wallpaper.json'),
      JSON.stringify({ version: 2, enabled: true, steamLibraryPath: steamMockDir })
    );

    const baseCfg = {
      ...cdp.DEFAULT_CONFIG,
      mascot: 'quad-minis',
      thoughtTranslate: 'ai',
      thoughtView: 'bilingual',
    };
    const wpRes = disableModule(dir, 'wallpaper', baseCfg, { clearCache: true });
    assert.equal(wpRes.ok, true);
    assert.equal(wpRes.config.hiddenDockTabs, 'wallpaper');
    assert.equal(fs.existsSync(wpThumbDir), false, 'wallpaper thumbnails must be cleared');
    assert.equal(fs.existsSync(wpCacheDir), false, 'wallpaper .cache must be cleared');
    assert.equal(fs.existsSync(path.join(wpOrigDir, 'my-favorite.png')), true, 'user original wallpaper must NEVER be deleted');
    assert.equal(fs.existsSync(path.join(steamMockDir, 'scene.pkg')), true, 'Steam directory must NEVER be touched');
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'obsidian-prism-wallpaper.json'), 'utf8')).enabled, false);

    // 3) Mascot disable + clearCache=true clears interaction cache and turns mascot off
    const mascotCache = path.join(dir, 'obsidian-prism-mascot-cache.json');
    fs.writeFileSync(mascotCache, JSON.stringify({ petCount: 42 }));
    const mascotRes = disableModule(dir, 'mascot', wpRes.config, { clearCache: true });
    assert.equal(mascotRes.config.mascot, 'off');
    assert.equal(mascotRes.config.features.mascot, false);
    assert.equal(mascotRes.config.hiddenDockTabs, 'wallpaper,mascot');
    assert.equal(fs.existsSync(mascotCache), false, 'mascot interaction cache must be cleared');

    // 4) AI disable with clearCache=true but clearApiKeys=false keeps llm-profiles.json apiKey intact
    const llmPath = path.join(dir, 'llm-profiles.json');
    const thoughtCachePath = path.join(dir, 'obsidian-prism-thought-cache.json');
    const suggCachePath = path.join(dir, 'obsidian-prism-suggester-cache.json');
    const suggCfgPath = path.join(dir, 'obsidian-prism-suggester.json');
    fs.writeFileSync(llmPath, JSON.stringify({ profiles: [{ id: 'main', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-live-keep' }] }));
    fs.writeFileSync(thoughtCachePath, JSON.stringify({ entries: {} }));
    fs.writeFileSync(suggCachePath, JSON.stringify({ entries: {} }));
    fs.writeFileSync(suggCfgPath, JSON.stringify({ version: 1, enabled: true }));

    const aiKeepKeyRes = disableModule(dir, 'ai', mascotRes.config, { clearCache: true });
    assert.equal(aiKeepKeyRes.config.thoughtTranslate, 'off');
    assert.equal(aiKeepKeyRes.config.hiddenDockTabs, 'wallpaper,mascot,ai');
    assert.equal(aiKeepKeyRes.apiKeysCleared, false);
    assert.equal(fs.existsSync(thoughtCachePath), false, 'thought cache must be cleared');
    assert.equal(fs.existsSync(suggCachePath), false, 'suggester cache must be cleared');
    assert.equal(JSON.parse(fs.readFileSync(llmPath, 'utf8')).profiles[0].apiKey, 'sk-live-keep', 'API key must stay intact unless clearApiKeys=true');
    assert.equal(JSON.parse(fs.readFileSync(suggCfgPath, 'utf8')).enabled, false);

    // Snapshots must have been created automatically before disables & never contain apiKey
    const snaps = listSnapshots(dir);
    assert.ok(snaps.length >= 3);
    assert.ok(snaps.some((s) => s.reason === 'disable:ai'));

    // 5) Enable modules back -> restores remembered sub-toggles & strips from hiddenDockTabs
    const mascotEn = enableModule(dir, 'mascot', aiKeepKeyRes.config);
    assert.equal(mascotEn.config.mascot, 'quad-minis');
    assert.equal(mascotEn.config.features.mascot, true);
    assert.equal(mascotEn.config.hiddenDockTabs, 'wallpaper,ai');

    const wpEn = enableModule(dir, 'wallpaper', mascotEn.config);
    assert.equal(wpEn.config.hiddenDockTabs, 'ai');
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'obsidian-prism-wallpaper.json'), 'utf8')).enabled, true);

    const aiEn = enableModule(dir, 'ai', wpEn.config);
    assert.equal(aiEn.config.thoughtTranslate, 'ai');
    assert.equal(aiEn.config.thoughtView, 'bilingual');
    assert.equal(aiEn.config.hiddenDockTabs, '');
    assert.equal(JSON.parse(fs.readFileSync(suggCfgPath, 'utf8')).enabled, true);

    // 6) AI disable with clearApiKeys=true wipes llm-profiles.json apiKey while keeping profile metadata
    const aiWipeRes = disableModule(dir, 'ai', aiEn.config, { clearCache: true, clearApiKeys: true });
    assert.equal(aiWipeRes.apiKeysCleared, true);
    const wipedProfiles = JSON.parse(fs.readFileSync(llmPath, 'utf8'));
    assert.equal(wipedProfiles.profiles[0].baseUrl, 'https://api.example.com/v1');
    assert.equal(wipedProfiles.profiles[0].apiKey, '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mascot-stage-open RPC delivers Star Tavern stage on demand without bloating Ch20 prismDock', async () => {
  const { buildMascotStageBundleExpression } = require('../src/channels/builders-prism-dock.cjs');
  const { executePrismDockAction } = await import('../src/daemon/prism-dock-rpc.mjs');

  const ch20Expr = cdp.buildPrismDockExpression({ language: 'zh-CN', prismDock: 'on' }, { rootDir: ROOT });
  assert.ok(ch20Expr.length > 0, 'Ch20 prismDock expression must build');
  assert.equal(ch20Expr.includes('__agStarTavernPanel'), false, 'Ch20 must NOT inline on-demand Star Tavern panel');

  const stageExpr = buildMascotStageBundleExpression({ rootDir: ROOT });
  assert.ok(stageExpr.includes('__agStarTavernStage') && stageExpr.includes('__agStarTavernPanel'), 'on-demand stage bundle must bind __agStarTavernStage and __agStarTavernPanel');

  const evals = [];
  const res = await executePrismDockAction('mascot-stage-open', {}, {
    baseDir: ROOT,
    evaluateInHost: async (expr) => {
      evals.push(expr);
      return { ok: true, injected: true, reused: false, hasStageEngine: true };
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.injected, true);
  assert.equal(evals.length, 1);
  assert.equal(evals[0], stageExpr);
});

test('enabling mascot from fresh-install config flips features.mascot to true, persists to disk, unblocks Ch10, and preserves selected slots', async (t) => {
  const dir = makeTmpDir('ag-prism-fresh-mascot-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const { createFreshInstallConfig } = require('../src/config/schema.cjs');
  const freshCfg = createFreshInstallConfig();
  assert.equal(freshCfg.mascot, 'off');
  assert.equal(freshCfg.hiddenDockTabs, 'wallpaper,mascot,ai');
  assert.deepEqual(freshCfg.features, { wallpaper: false, mascot: false, ai: false });

  const enRes = enableModule(dir, 'mascot', freshCfg);
  assert.equal(enRes.ok, true);
  assert.equal(enRes.config.mascot, 'crab');
  assert.equal(enRes.config.hiddenDockTabs, 'wallpaper,ai');
  assert.deepEqual(enRes.config.features, { wallpaper: false, mascot: true, ai: false });
  assert.equal(enRes.restoredKeys.includes('mascot'), true);
  assert.equal(enRes.restoredKeys.includes('features.mascot'), true);

  // Disk config.json readback must match memory state
  const onDiskEn = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
  assert.equal(onDiskEn.features.mascot, true);
  assert.notEqual(onDiskEn.mascot, 'off');
  assert.equal(onDiskEn.mascot, 'crab');
  assert.equal(onDiskEn.hiddenDockTabs, 'wallpaper,ai');

  // Ch10 (mascot) & Ch10.5 (mascotBond) must build non-empty payloads once enabled
  assert.equal(cdp.shouldEnableMascot(onDiskEn), true);
  assert.equal(cdp.shouldEnableMascotBond(onDiskEn), true);
  const mascotSpec = cdp.CHANNEL_REGISTRY.find((c) => c.id === 'mascot');
  const bondSpec = cdp.CHANNEL_REGISTRY.find((c) => c.id === 'mascotBond');
  assert.equal(mascotSpec.cfgSig(onDiskEn), 'crab');
  assert.equal(bondSpec.cfgSig(onDiskEn), 'crab');
  assert.ok(mascotSpec.build(onDiskEn, { noDiskCache: true }).length > 0, 'Ch10 mascot must no longer build empty after enabling');
  assert.ok(cdp.buildMascotChannelExpression(onDiskEn, { noDiskCache: true }).length > 0);

  // Disabling mascot sets features.mascot=false on disk and in memory, and undo/re-enable restores symmetric loop
  const disRes = disableModule(dir, 'mascot', onDiskEn);
  assert.equal(disRes.config.mascot, 'off');
  assert.equal(disRes.config.features.mascot, false);
  assert.equal(disRes.config.hiddenDockTabs, 'wallpaper,mascot,ai');
  const onDiskDis = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
  assert.equal(onDiskDis.features.mascot, false);
  assert.equal(onDiskDis.mascot, 'off');
  assert.equal(cdp.shouldEnableMascot(onDiskDis), false);
  assert.equal(mascotSpec.build(onDiskDis, { noDiskCache: true }), '');
  assert.equal(mascotSpec.cfgSig(onDiskDis), 'off');
  assert.equal(bondSpec.cfgSig(onDiskDis), 'off');

  const reEnRes = enableModule(dir, 'mascot', onDiskDis);
  assert.equal(reEnRes.config.mascot, 'crab');
  assert.equal(reEnRes.config.features.mascot, true);
  assert.equal(reEnRes.config.hiddenDockTabs, 'wallpaper,ai');
  const onDiskReEn = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
  assert.equal(onDiskReEn.features.mascot, true);
  assert.equal(onDiskReEn.mascot, 'crab');

  const disAgain = disableModule(dir, 'mascot', onDiskReEn);
  const undone = undoModuleDisable(dir, disAgain.undoToken, disAgain.config);
  assert.equal(undone.ok, true);
  assert.equal(undone.enabled, true);
  assert.equal(undone.config.mascot, 'crab');
  assert.equal(undone.config.features.mascot, true);
  assert.equal(undone.config.hiddenDockTabs, 'wallpaper,ai');

  // Preserve valid user-selected mascot presets when enabling without prior disable memory
  for (const preset of ['crab', 'minis', 'quad', 'quad-minis', 'dual']) {
    const slotDir = makeTmpDir('ag-prism-mascot-slot-');
    try {
      const slotCfg = {
        ...cdp.DEFAULT_CONFIG,
        mascot: preset,
        hiddenDockTabs: 'mascot',
        features: { wallpaper: true, mascot: false, ai: true },
      };
      const slotEn = enableModule(slotDir, 'mascot', slotCfg);
      assert.equal(slotEn.config.mascot, preset, `enableModule must preserve valid preset '${preset}'`);
      assert.equal(slotEn.config.features.mascot, true);
      const slotDisk = JSON.parse(fs.readFileSync(path.join(slotDir, 'config.json'), 'utf8'));
      assert.equal(slotDisk.mascot, preset);
      assert.equal(slotDisk.features.mascot, true);
    } finally {
      fs.rmSync(slotDir, { recursive: true, force: true });
    }
  }

  // Catalog & module-overhead consider mascot disabled when features.mascot === false even without hiddenDockTabs
  const hiddenlessOffCfg = { ...cdp.DEFAULT_CONFIG, hiddenDockTabs: '', features: { wallpaper: true, mascot: false, ai: true } };
  const cat = getModulesCatalog(dir, hiddenlessOffCfg);
  assert.equal(cat.find((m) => m.id === 'mascot')?.enabled, false);

  const { executePrismDockAction } = await import('../src/daemon/prism-dock-rpc.mjs');
  const overheadRes = await executePrismDockAction('module-overhead', {}, {
    baseDir: dir,
    configDir: dir,
    readConfig: () => hiddenlessOffCfg,
  });
  assert.equal(overheadRes.ok, true);
  assert.equal(overheadRes.modules.find((m) => m.id === 'mascot')?.enabled, false);

  // Dock config-patch unhiding mascot from fresh install also syncs features.mascot=true
  let liveCfg = createFreshInstallConfig();
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(liveCfg, null, 2), 'utf8');
  const patchRes = await executePrismDockAction('config-patch', { patch: { hiddenDockTabs: 'wallpaper,ai' } }, {
    baseDir: dir,
    configDir: dir,
    readConfig: () => liveCfg,
    writeConfig: (c) => { liveCfg = c; fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(c, null, 2), 'utf8'); },
    broadcastConfigRefresh: async () => {},
  });
  assert.equal(patchRes.ok, true);
  assert.equal(patchRes.config.features.mascot, true);
  assert.equal(patchRes.config.features.wallpaper, false);
  assert.equal(patchRes.config.features.ai, false);
});
