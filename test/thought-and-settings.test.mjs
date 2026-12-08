import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cdp = require('../cdp.js');
const i18nCore = require('../i18n-core.js');
const i18nLocales = require('../i18n-locales.js');
const settingsPanel = require('../settings-panel.js');
const { PrismDaemon } = await import('../sidecars/daemon/main.mjs');

function createMockDomEnv(initialTheme = 'dark') {
  const storeMap = new Map([['ag-prism:settings-open', '1']]);
  const storage = {
    getItem: (k) => (storeMap.has(k) ? storeMap.get(k) : null),
    setItem: (k, v) => storeMap.set(k, String(v)),
    removeItem: (k) => storeMap.delete(k),
  };

  function matchesSimple(el, rawSel) {
    const sel = rawSel.trim();
    if (!sel) return false;
    if (sel.startsWith('#')) return el.id === sel.slice(1);
    let rest = sel;
    let tagPart = '';
    const tagMatch = rest.match(/^[a-zA-Z0-9-]+/);
    if (tagMatch) {
      tagPart = tagMatch[0].toUpperCase();
      rest = rest.slice(tagMatch[0].length);
    }
    if (tagPart && el.tagName !== tagPart) return false;
    const clsMatches = [...rest.matchAll(/\.([a-zA-Z0-9_-]+)/g)];
    for (const m of clsMatches) {
      if (!el.classList.contains(m[1])) return false;
    }
    const attrMatches = [...rest.matchAll(/\[([^\]=]+)(?:="([^"]*)")?\]/g)];
    for (const m of attrMatches) {
      const k = m[1];
      const v = m[2];
      if (!el._attrs.has(k)) return false;
      if (v !== undefined && el._attrs.get(k) !== v) return false;
    }
    return true;
  }

  function matchesChain(el, selectorList) {
    const groups = selectorList.split(',').map((s) => s.trim()).filter(Boolean);
    return groups.some((chain) => {
      const parts = chain.split(/\s+/);
      let cur = el;
      for (let i = parts.length - 1; i >= 0; i--) {
        if (!cur) return false;
        if (i === parts.length - 1) {
          if (!matchesSimple(cur, parts[i])) return false;
          cur = cur.parentElement;
        } else {
          while (cur && !matchesSimple(cur, parts[i])) cur = cur.parentElement;
          if (!cur) return false;
          cur = cur.parentElement;
        }
      }
      return true;
    });
  }

  function makeElement(tag, ownerDoc) {
    const clsSet = new Set();
    const attrs = new Map();
    const listeners = new Map();
    const el = {
      nodeType: 1,
      tagName: String(tag).toUpperCase(),
      ownerDocument: ownerDoc,
      id: '',
      _className: '',
      _text: '',
      innerHTML: '',
      hidden: false,
      disabled: false,
      value: '',
      files: null,
      style: {},
      children: [],
      parentElement: null,
      parentNode: null,
      _attrs: attrs,
      get isConnected() {
        let p = el;
        while (p) {
          if (p === ownerDoc.documentElement) return true;
          p = p.parentElement;
        }
        return false;
      },
      get className() {
        return el._className;
      },
      set className(v) {
        el._className = String(v || '');
        clsSet.clear();
        for (const c of el._className.split(/\s+/).filter(Boolean)) clsSet.add(c);
      },
      get textContent() {
        if (el.children.length === 0) return el._text;
        return el._text + el.children.map((c) => c.textContent).join('');
      },
      set textContent(v) {
        el._text = String(v ?? '');
        el.children.length = 0;
      },
      classList: {
        add: (...cs) => {
          cs.forEach((c) => c && clsSet.add(c));
          el._className = [...clsSet].join(' ');
        },
        remove: (...cs) => {
          cs.forEach((c) => clsSet.delete(c));
          el._className = [...clsSet].join(' ');
        },
        contains: (c) => clsSet.has(c),
        toggle: (c, force) => {
          const on = force === undefined ? !clsSet.has(c) : Boolean(force);
          if (on) clsSet.add(c);
          else clsSet.delete(c);
          el._className = [...clsSet].join(' ');
          return on;
        },
      },
      setAttribute(k, v) {
        const s = String(v);
        attrs.set(k, s);
        if (k === 'id') el.id = s;
        if (k === 'hidden') el.hidden = true;
      },
      getAttribute(k) {
        return attrs.has(k) ? attrs.get(k) : null;
      },
      hasAttribute(k) {
        return attrs.has(k);
      },
      removeAttribute(k) {
        attrs.delete(k);
        if (k === 'hidden') el.hidden = false;
      },
      toggleAttribute(k, force) {
        const on = force === undefined ? !attrs.has(k) : Boolean(force);
        if (on) attrs.set(k, '');
        else attrs.delete(k);
        return on;
      },
      appendChild(child) {
        if (!child) return child;
        if (child.parentElement) child.remove();
        child.parentElement = el;
        child.parentNode = el;
        el.children.push(child);
        return child;
      },
      removeChild(child) {
        const idx = el.children.indexOf(child);
        if (idx >= 0) {
          el.children.splice(idx, 1);
          child.parentElement = null;
          child.parentNode = null;
        }
        return child;
      },
      remove() {
        if (el.parentElement) el.parentElement.removeChild(el);
      },
      closest(sel) {
        let cur = el;
        while (cur) {
          if (matchesChain(cur, sel)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      querySelectorAll(sel) {
        const out = [];
        const walk = (node) => {
          for (const c of node.children) {
            if (matchesChain(c, sel)) out.push(c);
            walk(c);
          }
        };
        walk(el);
        return out;
      },
      querySelector(sel) {
        return el.querySelectorAll(sel)[0] || null;
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatchEvent(ev) {
        const evt = ev || { type: 'click' };
        evt.target = evt.target || el;
        evt.stopPropagation = evt.stopPropagation || (() => {});
        evt.preventDefault = evt.preventDefault || (() => {});
        for (const fn of listeners.get(evt.type) || []) {
          fn(evt);
        }
      },
      click() {
        el.dispatchEvent({ type: 'click' });
      },
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 60, height: 28 }),
    };
    return el;
  }

  const doc = {
    documentElement: null,
    head: null,
    body: null,
    createElement: (tag) => makeElement(tag, doc),
    getElementById(id) {
      return doc.documentElement.querySelector('#' + id);
    },
    querySelectorAll(sel) {
      return doc.documentElement.querySelectorAll(sel);
    },
    querySelector(sel) {
      return doc.documentElement.querySelector(sel);
    },
  };
  doc.documentElement = makeElement('html', doc);
  doc.documentElement.setAttribute('data-ag-cs-theme', initialTheme);
  doc.head = makeElement('head', doc);
  doc.body = makeElement('body', doc);
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);

  // Build host Appearance dialog structure expected by mountOrSyncSettingsSection
  const dialog = makeElement('div', doc);
  dialog.setAttribute('role', 'dialog');
  const panel = makeElement('div', doc);
  panel.className = 'p-6';
  const h2 = makeElement('h2', doc);
  h2.textContent = 'Appearance';
  const hostSpace = makeElement('div', doc);
  hostSpace.className = 'space-y-2';
  panel.appendChild(h2);
  panel.appendChild(hostSpace);
  dialog.appendChild(panel);
  doc.body.appendChild(dialog);

  const clipboardWrites = [];
  const win = {
    document: doc,
    localStorage: storage,
    navigator: {
      clipboard: {
        writeText: (txt) => {
          clipboardWrites.push(String(txt));
          return Promise.resolve();
        },
      },
    },
  };

  return { doc, win, storage, clipboardWrites };
}

test('mountOrSyncSettingsSection mounts all 27 settings (including omniModule, linkTarget & sidebarStudio), syncs presets, async export, cross-language import/reset toast, and 5-language UI', async () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevStorage = globalThis.localStorage;
  const prevBlob = globalThis.Blob;

  const { doc, win, storage, clipboardWrites } = createMockDomEnv('dark');
  globalThis.document = doc;
  globalThis.window = win;
  globalThis.localStorage = storage;
  // Force clipboard fallback in exportBtn so test can inspect exported JSON string directly
  delete globalThis.Blob;

  const state = settingsPanel.getDefaultSettingsPatch();
  let viewSwitchedCalls = [];
  let modeSwitchedCalls = [];
  let reloadConfigCalls = 0;
  let savedThoughtPayloads = [];
  const mockSkPrefix = 'sk' + '-';

  globalThis.__agPrismThoughtSettingsUi = {
    createThoughtAiConfigBox({ mkEl, getMode }) {
      const box = mkEl('div', 'mock-thought-ai-box');
      box.setAttribute('data-testid', 'prism-thought-ai-config');
      box.hidden = getMode() !== 'ai';
      return {
        box,
        onViewSwitched: (v) => viewSwitchedCalls.push(v),
        onModeSwitched: (m) => {
          modeSwitchedCalls.push(m);
          box.hidden = m !== 'ai';
        },
        reloadConfig: () => {
          reloadConfigCalls++;
        },
        ensureLoaded: () => {},
      };
    },
  };

  win.__agPrismThought = {
    getConfig: () =>
      new Promise((resolve) =>
        setTimeout(
          () =>
            resolve({
              ok: true,
              stylePreset: 'tech',
              customPrompt: 'Preserve file links without ' + mockSkPrefix + 'SECRETKEY1234567890',
              activeProfileId: 'p-local',
              profiles: [{ id: 'p-local', name: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5', apiKey: mockSkPrefix + 'PRIVATE999888777666' }],
            }),
          5
        )
      ),
    saveConfig: (payload) => {
      savedThoughtPayloads.push(payload);
      return Promise.resolve({ ok: true });
    },
  };

  const resolveTestLang = () => (state.language === 'auto' ? 'zh-CN' : state.language);
  const remountOrSync = () => {
    settingsPanel.mountOrSyncSettingsSection({
      version: '1.0.1',
      getLang: resolveTestLang,
      uiText: (l) => i18nLocales.getUiStrings(l),
      isZh: () => { const l = resolveTestLang(); return l !== 'en' && l !== 'ja'; },
      i18nCore,
      formatSettingsSummary: (l, u) => `${l}:${state.palette}:${u.optLinkBuiltin}`,
      resolveSettingRowActiveValue: (k) => (k === 'language' ? resolveTestLang() : state[k]),
      isSettingButtonMatch: (k, valJson, cur) => JSON.parse(valJson) === cur,
      saveSetting: (k, v) => {
        const prevLang = resolveTestLang();
        state[k] = v;
        if (k === 'language' && resolveTestLang() !== prevLang) remountOrSync();
      },
      saveSettingsBatch: (patch) => {
        const prevLang = resolveTestLang();
        Object.assign(state, patch);
        if (patch.language && resolveTestLang() !== prevLang) remountOrSync();
      },
      getThoughtTranslateMode: () => state.thoughtTranslate,
      handledGroupClicks: new WeakSet(),
      runSettingsGroupGlide: () => {},
      runGuardedMut: (fn) => fn(),
    });
  };

  try {
    remountOrSync();
    let sec = doc.getElementById(settingsPanel.SETTINGS_SEC_ID);
    assert.ok(sec, 'Settings section must mount into Appearance dialog');

    // 1. Verify all 33 setting rows mount cleanly, external zh-plugin no-translate markers are stamped, and updateChannel mounts in About
    assert.equal(sec.getAttribute('translate'), 'no');
    assert.equal(sec.getAttribute('data-no-translate'), 'true');
    assert.equal(sec.getAttribute('data-ag-localization-skip'), 'true');
    assert.equal(sec.getAttribute('data-agy-no-translate'), 'true');
    assert.equal(sec.getAttribute('data-antigravity-zh-skip'), '1');
    const allRows = sec.querySelectorAll('[data-ag-cs-row]');
    assert.equal(allRows.length, 38, 'Must render all 38 setting rows');
    const interactionGrp = sec.querySelector('[data-ag-cs-group="interaction"]');
    const interactionRowKeys = interactionGrp.querySelectorAll('[data-ag-cs-row]').map((r) => r.getAttribute('data-ag-cs-row'));
    assert.ok(interactionRowKeys.includes('sidebarNavFold'), 'interaction group must include sidebarNavFold');
    const modulesGrp = sec.querySelector('[data-ag-cs-group="modules"]');
    const moduleRowKeys = modulesGrp.querySelectorAll('[data-ag-cs-row]').map((r) => r.getAttribute('data-ag-cs-row'));
    assert.deepEqual(moduleRowKeys, ['telemetryModule', 'effortSliderModule', 'effortMemory', 'periodicModelPicker', 'omniModule', 'linkTarget']);
    const betaGrp = sec.querySelector('[data-ag-cs-group="beta"]');
    assert.ok(betaGrp, 'Beta features group must mount');
    const betaRowKeys = betaGrp.querySelectorAll('[data-ag-cs-row]').map((r) => r.getAttribute('data-ag-cs-row'));
    assert.deepEqual(betaRowKeys, ['sidebarStudio']);

    // 2. Toggle omniModule='off' -> linkTarget row dims to 0.55; toggle linkTarget='external'; toggle omniModule='on' -> restores full opacity; toggle sidebarStudio
    const findSegBtn = (key, val) =>
      sec.querySelectorAll(`button[data-ag-cs-key="${key}"]`).find((b) => b.getAttribute('data-ag-cs-val') === JSON.stringify(val));
    const omniOffBtn = findSegBtn('omniModule', 'off');
    const linkExtBtn = findSegBtn('linkTarget', 'external');
    const linkRow = sec.querySelector('[data-ag-cs-row="linkTarget"]');
    assert.ok(omniOffBtn && linkExtBtn && linkRow);
    omniOffBtn.click();
    assert.equal(state.omniModule, 'off');
    assert.equal(linkRow.style.opacity, '0.55', 'linkTarget row must visually dim when omniModule is off');

    linkExtBtn.click();
    assert.equal(state.linkTarget, 'external');

    const omniOnBtn = findSegBtn('omniModule', 'on');
    omniOnBtn.click();
    assert.equal(state.omniModule, 'on');
    assert.equal(linkRow.style.opacity, '');

    const sidebarOffBtn = findSegBtn('sidebarStudio', 'off');
    const sidebarOnBtn = findSegBtn('sidebarStudio', 'on');
    assert.ok(sidebarOffBtn && sidebarOnBtn, 'sidebarStudio on/off buttons must mount');
    sidebarOffBtn.click();
    assert.equal(state.sidebarStudio, 'off');
    sidebarOnBtn.click();
    assert.equal(state.sidebarStudio, 'on');

    const sbFoldOnBtn = findSegBtn('sidebarNavFold', 'on');
    const sbFoldOffBtn = findSegBtn('sidebarNavFold', 'off');
    assert.ok(sbFoldOnBtn && sbFoldOffBtn, 'sidebarNavFold off/on buttons must mount');
    sbFoldOnBtn.click();
    assert.equal(state.sidebarNavFold, 'on');
    sbFoldOffBtn.click();
    assert.equal(state.sidebarNavFold, 'off');

    const chBetaBtn = findSegBtn('updateChannel', 'beta');
    const chStableBtn = findSegBtn('updateChannel', 'stable');
    assert.ok(chBetaBtn && chStableBtn, 'updateChannel stable/beta buttons must mount in About group');
    chBetaBtn.click();
    assert.equal(state.updateChannel, 'beta');
    chStableBtn.click();
    assert.equal(state.updateChannel, 'stable');

    // 3. Scene presets: focus enables sidebarCompact=true; switching to ultra resets sidebarCompact=false & highlights ultra pill
    sec.querySelector('button[data-ag-cs-preset="focus"]').click();
    assert.equal(state.sidebarCompact, true);
    assert.equal(sec.querySelector('button[data-ag-cs-preset="focus"]').getAttribute('data-active'), '1');

    sec.querySelector('button[data-ag-cs-preset="ultra"]').click();
    assert.equal(state.sidebarCompact, false);
    assert.equal(sec.querySelector('button[data-ag-cs-preset="ultra"]').getAttribute('data-active'), '1');
    assert.equal(sec.querySelector('button[data-ag-cs-preset="focus"]').getAttribute('data-active'), '0');

    // 4. Async Export JSON awaits __agPrismThought.getConfig() Promise, normalizes 'tech' -> 'technical', strips secrets, and includes 34 keys
    const exportBtn = sec.querySelector('button[data-ag-cs-cfg-action="export"]');
    exportBtn.click();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(clipboardWrites.length, 1);
    const exportedObj = JSON.parse(clipboardWrites[0]);
    assert.equal(Object.keys(exportedObj.settings).length, 47);
    assert.equal(exportedObj.settings.homeGlow, true);
    assert.equal(exportedObj.settings.darkAura, 'subtle');
    assert.equal(exportedObj.settings.darkAuraStyle, 'prism');
    assert.equal(exportedObj.settings.convRipple, 'off');
    assert.equal(exportedObj.settings.autoArchiveOnExit, false);
    assert.equal(exportedObj.settings.effortMemory, 'on');
    assert.equal(exportedObj.settings.periodicModelPicker, 'standard');
    assert.equal(exportedObj.settings.sidebarNavFold, 'off');
    assert.equal(exportedObj.settings.scrollBottomMotion, 'smooth');
    assert.equal(exportedObj.settings.updateChannel, 'stable');
    assert.equal(exportedObj.settings.hostLocalization, 'auto');
    assert.equal(exportedObj.settings.omniModule, 'on');
    assert.equal(exportedObj.settings.linkTarget, 'external');
    assert.equal(exportedObj.settings.sidebarStudio, 'on');
    assert.equal(exportedObj.thought.stylePreset, 'technical');
    assert.equal(clipboardWrites[0].includes('SECRETKEY123'), false);
    assert.equal(clipboardWrites[0].includes('PRIVATE999'), false);

    // 5. Cross-language Import JSON (zh-CN -> en) rebuilds panel, preserves green 'ok' status toast, and calls reloadConfig()
    const fileInput = sec.querySelector('input');
    const importPayload = JSON.stringify({
      settings: { language: 'en', omniModule: 'off', linkTarget: 'builtin', thoughtTranslate: 'ai', thoughtView: 'bilingual' },
      thought: { stylePreset: 'concise', customPrompt: 'Be concise' },
    });
    fileInput.files = [{ text: () => Promise.resolve(importPayload) }];
    fileInput.dispatchEvent({ type: 'change' });
    await new Promise((r) => setTimeout(r, 20));

    sec = doc.getElementById(settingsPanel.SETTINGS_SEC_ID);
    assert.equal(sec.getAttribute('data-ag-cs-lang'), 'en', 'Panel must rebuild in English');
    assert.equal(state.omniModule, 'off');
    assert.equal(state.linkTarget, 'builtin');
    assert.ok(reloadConfigCalls >= 1, 'Import must trigger thoughtUiHandle.reloadConfig()');
    assert.equal(savedThoughtPayloads.length, 1);
    const statusAfterImport = sec.querySelector('[data-ag-cs-cfg-status]');
    assert.equal(statusAfterImport.getAttribute('data-tone'), 'ok', 'Green toast must survive cross-language panel rebuild');
    assert.equal(statusAfterImport.textContent, i18nLocales.getUiStrings('en').cfgImportOk);

    // 6. Cross-language Reset Defaults (en -> auto -> zh-CN) restores defaults & preserves green 'ok' toast in zh-CN
    sec.querySelector('button[data-ag-cs-cfg-action="reset"]').click();
    sec = doc.getElementById(settingsPanel.SETTINGS_SEC_ID);
    assert.equal(state.language, 'auto');
    assert.equal(sec.getAttribute('data-ag-cs-lang'), 'zh-CN');
    assert.equal(state.omniModule, 'off');
    assert.equal(state.linkTarget, 'builtin');
    const statusAfterReset = sec.querySelector('[data-ag-cs-cfg-status]');
    assert.equal(statusAfterReset.getAttribute('data-tone'), 'ok');
    assert.equal(statusAfterReset.textContent, i18nLocales.getUiStrings('zh-CN').cfgResetOk);

    // 7. Dynamic lightPreset context hints across dark, light+warm, light+host, light+obsidian
    const getLpDesc = () => doc.getElementById(settingsPanel.SETTINGS_SEC_ID).querySelector('[data-ag-cs-row="lightPreset"] [data-k="d"]').textContent;
    const zhUi = i18nLocales.getUiStrings('zh-CN');
    assert.equal(getLpDesc(), zhUi.lightPresetHintDark);

    doc.documentElement.setAttribute('data-ag-cs-theme', 'light');
    state.palette = 'warm';
    remountOrSync();
    assert.equal(getLpDesc(), zhUi.lightPresetHintWarm);

    state.palette = 'host';
    remountOrSync();
    assert.equal(getLpDesc(), zhUi.lightPresetHintHost);

    state.palette = 'obsidian';
    remountOrSync();
    assert.equal(getLpDesc(), zhUi.setLightPresetDesc);

    // 8. Verify all 5 languages render Omni & Link Target titles cleanly
    for (const lang of ['zh-CN', 'zh-TW', 'yue', 'en', 'ja']) {
      state.language = lang;
      remountOrSync();
      const curSec = doc.getElementById(settingsPanel.SETTINGS_SEC_ID);
      const omniTitle = curSec.querySelector('[data-ag-cs-row="omniModule"] [data-k="t"]').textContent;
      const linkTitle = curSec.querySelector('[data-ag-cs-row="linkTarget"] [data-k="t"]').textContent;
      assert.equal(omniTitle, i18nLocales.getUiStrings(lang).setOmniTitle);
      assert.equal(linkTitle, i18nLocales.getUiStrings(lang).setLinkTargetTitle);
    }
  } finally {
    delete globalThis.__agPrismThoughtSettingsUi;
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
    if (prevStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevStorage;
    if (prevBlob !== undefined) globalThis.Blob = prevBlob;
  }
});

test('UX-A2 Effort Slider full Prism integration: data-ag-cs-motion="off", data-ag-cs-accent="mono|amber|iris|cobalt", .ces-set suppression, and English "Fixed" single-level label', () => {
  const sliderCoexist = require('../vendor/effort-slider/slider-coexist.js');
  const upstream = require('../vendor/effort-slider/upstream-client.js');

  const prevDoc = globalThis.document;
  let rootAttrs = { 'data-ag-cs-motion': 'ultra', 'data-ag-cs-accent': 'follow', 'data-ag-cs-lang': 'en' };
  const makeNode = (tag) => {
    const attrs = new Map();
    const cls = new Set();
    const children = [];
    const style = {
      setProperty(k, v) { style[k] = v; },
      removeProperty(k) { delete style[k]; },
      getPropertyValue(k) { return style[k] || ''; },
    };
    return {
      tagName: tag.toUpperCase(),
      className: '',
      innerHTML: '',
      style,
      children,
      classList: {
        add: (...cs) => cs.forEach((c) => cls.add(c)),
        remove: (...cs) => cs.forEach((c) => cls.delete(c)),
        contains: (c) => cls.has(c),
        toggle: (c, f) => (f ? cls.add(c) : cls.delete(c)),
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      hasAttribute: (k) => attrs.has(k),
      removeAttribute: (k) => attrs.delete(k),
      appendChild: (c) => { children.push(c); return c; },
      removeChild: (c) => { const i = children.indexOf(c); if (i >= 0) children.splice(i, 1); },
      remove() {},
      addEventListener() {},
      removeEventListener() {},
      getBoundingClientRect: () => ({ left: 0, width: 120, top: 0, height: 24 }),
    };
  };

  const mockDoc = {
    documentElement: {
      getAttribute: (k) => rootAttrs[k] || null,
      appendChild() {},
    },
    head: makeNode('head'),
    body: makeNode('body'),
    createElement: makeNode,
    getElementById: () => null,
    querySelectorAll: () => [],
  };
  globalThis.document = mockDoc;

  try {
    // 1. motionMode preserves crisp 'fast' detent feel by default under motion="ultra" (#242) and switches to 'quick' when 'off'
    assert.equal(upstream.motionMode({ document: mockDoc }, null, mockDoc), 'fast');
    rootAttrs['data-ag-cs-motion'] = 'off';
    assert.equal(upstream.motionMode({ document: mockDoc }, null, mockDoc), 'quick');

    // 2. valueColorFor & fillColorFor obey html[data-ag-cs-accent]
    rootAttrs['data-ag-cs-accent'] = 'mono';
    assert.equal(upstream.valueColorFor('High', 2, 3, true, false, false), '', 'Mono accent must suppress colored effort label');
    assert.equal(upstream.fillColorFor(1, 0, 0.5, false), '#d4d4d8', 'Mono accent must use silver-zinc fill');

    rootAttrs['data-ag-cs-accent'] = 'amber';
    assert.equal(upstream.valueColorFor('High', 2, 3, true, false, false), '#f59e0b');
    rootAttrs['data-ag-cs-accent'] = 'iris';
    assert.equal(upstream.valueColorFor('High', 2, 3, true, false, false), '#a78bfa');
    rootAttrs['data-ag-cs-accent'] = 'cobalt';
    assert.equal(upstream.valueColorFor('High', 2, 3, true, false, false), '#38bdf8');

    // 3. Single-level model resolves "Fixed" in English instead of hardcoded Chinese "固定"
    const singleProf = upstream.resolveModelEffortProfile(
      { selectedModel: { label: 'Gemini 4 Flash' }, effortIndex: new Map(), modelOptions: [{ label: 'Gemini 4 Flash' }] },
      { label: 'Gemini 4 Flash' },
      new Map()
    );
    assert.equal(singleProf.locked, true);
    assert.equal(singleProf.currentLabel, 'Fixed');

    // 4. Mounted slider with motion="off" forces data-energy="0" (0fps stars/sweep)
    const box = makeNode('div');
    const mounted = upstream.mountCodexEffortSlider({
      container: box,
      document: mockDoc,
      window: { document: mockDoc },
      seat: { getLevels: () => ['low', 'medium', 'high'], getIndex: () => 2, setIndex() {} },
    });
    assert.equal(box.children[0].getAttribute('data-energy'), '0', 'motion="off" must disable starfield/sweep energy');
    mounted.unmount();

    // 5. slider-coexist HIDE_CSS_TEXT covers real .ces-set class
    const styles = new Map();
    const coexistDoc = {
      ...mockDoc,
      head: { appendChild: (s) => styles.set(s.id, s) },
      getElementById: (id) => styles.get(id) || null,
    };
    const ctl = sliderCoexist.createEffortSliderController({ window: { document: coexistDoc }, document: coexistDoc });
    ctl.sync({ effortSliderModule: 'off' });
    assert.ok(styles.get('ag-prism-effort-slider-hide')?.textContent.includes('.ces-set'));
    ctl.destroy();
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});

test('settings-panel lazy foldBody deferral on collapsed mount, memoized syncRootState, and zero duplicate style injection when #ag-prism-css exists', async () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevStorage = globalThis.localStorage;

  const { doc, win, storage } = createMockDomEnv('dark');
  storage.removeItem('ag-prism:settings-open'); // initOpen === false (default collapsed)
  const mainCss = doc.createElement('style');
  mainCss.id = 'ag-prism-css';
  doc.head.appendChild(mainCss);

  globalThis.document = doc;
  globalThis.window = win;
  globalThis.localStorage = storage;

  const state = settingsPanel.getDefaultSettingsPatch();
  let matchCalls = 0;
  const mountOrSync = () =>
    settingsPanel.mountOrSyncSettingsSection({
      version: '1.0.6',
      getLang: () => state.language,
      uiText: (l) => i18nLocales.getUiStrings(l),
      isZh: () => true,
      i18nCore,
      formatSettingsSummary: (l) => `${l}:${state.palette}:${state.motionLevel}`,
      resolveSettingRowActiveValue: (k) => state[k],
      isSettingButtonMatch: (_k, valJson, cur) => {
        matchCalls += 1;
        return JSON.parse(valJson) === cur;
      },
      saveSetting: (k, v) => { state[k] = v; },
      saveSettingsBatch: (p) => Object.assign(state, p),
      getThoughtTranslateMode: () => state.thoughtTranslate,
      handledGroupClicks: new WeakSet(),
      runSettingsGroupGlide: () => {},
      runGuardedMut: (fn) => fn(),
    });

  try {
    mountOrSync();
    assert.equal(doc.getElementById('ag-prism-settings-v101-css'), null, 'Must skip extra <style> injection when #ag-prism-css is present');

    const sec = doc.getElementById(settingsPanel.SETTINGS_SEC_ID);
    const foldHead = sec.querySelector('[data-ag-cs-fold-toggle="1"]');
    const foldBody = sec.querySelector('.ag-cs-settings-fold-body');
    const summaryEl = sec.querySelector('[data-ag-cs-fold-summary]');
    assert.ok(sec && foldHead && foldBody && summaryEl);
    assert.equal(sec.getAttribute('data-open'), '0');
    assert.equal(foldBody.children.length, 0, 'Default collapsed mount must defer building internal setting rows');
    assert.equal(matchCalls, 0, 'Default collapsed mount must perform 0 button match evaluations');

    // Updating state while collapsed updates fold summary in O(1) without building or scanning buttons
    state.palette = 'warm';
    mountOrSync();
    assert.equal(summaryEl.textContent, 'auto:warm:ultra');
    assert.equal(foldBody.children.length, 0);
    assert.equal(matchCalls, 0);

    // First click on foldHead lazily constructs all 38 rows and 6 groups
    foldHead.click();
    assert.equal(sec.getAttribute('data-open'), '1');
    assert.equal(sec.getAttribute('data-body-built'), '1');
    assert.equal(sec.querySelectorAll('[data-ag-cs-row]').length, 38);
    assert.equal(sec.querySelectorAll('.ag-cs-settings-group').length, 6);
    assert.equal(sec.querySelector('button[data-ag-cs-repo-sync]')?.getAttribute('data-tone'), 'secondary');
    assert.equal(sec.querySelector('button[data-ag-cs-update-check]')?.getAttribute('data-tone'), null);
    assert.equal(sec.querySelector('button[data-ag-cs-archive-restart]')?.getAttribute('data-tone'), 'amber');
    assert.equal(sec.querySelector('button[data-ag-cs-storage-restore]')?.getAttribute('data-tone'), 'secondary');
    assert.equal(sec.querySelector('button[data-ag-cs-storage-archive]')?.getAttribute('data-tone'), 'secondary');
    assert.equal(sec.querySelector('button[data-ag-cs-gomemlimit-clear]')?.getAttribute('data-tone'), 'secondary');
    assert.ok(sec.querySelector('.ag-cs-credit-top .ag-cs-credit-repo'), 'Credits cards must use 2-row top/meta structure');
    assert.ok(sec.querySelector('.ag-cs-credit-meta'), 'Credits cards must include .ag-cs-credit-meta line');
    assert.equal(sec.querySelector('.ag-cs-about-credits .shrink-0'), null, 'Credits cards must not use single-row shrink-0 layout');
    const archRestartBtn = sec.querySelector('button[data-ag-cs-archive-restart]');
    const restoreBtn = sec.querySelector('button[data-ag-cs-storage-restore]');
    const archiveBtn = sec.querySelector('button[data-ag-cs-storage-archive]');
    assert.equal(archRestartBtn.parentElement, restoreBtn.parentElement);
    assert.equal(archRestartBtn.parentElement, archiveBtn.parentElement);
    const aboutBox = sec.querySelector('[data-ag-cs-about="1"]');
    const actionRow = archRestartBtn.closest('.ag-cs-about-repo-row');
    const autoExitRow = sec.querySelector('[data-ag-cs-auto-archive-exit="off"]').closest('.ag-cs-about-repo-row');
    assert.ok(aboutBox.children.indexOf(actionRow) > -1 && aboutBox.children.indexOf(actionRow) < aboutBox.children.indexOf(autoExitRow));
    const ch9Style = doc.getElementById('ag-prism-settings-v101-css');
    assert.ok(ch9Style, 'Expanding settings body must inject Channel 9 settings CSS even when #ag-prism-css is present');
    assert.ok(ch9Style.textContent.includes('.ag-cs-settings-topdeck') && ch9Style.textContent.includes('.ag-cs-subtabs') && ch9Style.textContent.includes('.ag-cs-tone-dot'));
    assert.ok(ch9Style.textContent.includes('[data-tone="amber"]') && ch9Style.textContent.includes('#92400E'));
    assert.ok(ch9Style.textContent.includes('.ag-cs-credit-top') && ch9Style.textContent.includes('max-height:280px'));
    assert.ok(ch9Style.textContent.includes('.ag-cs-thought-cfg-box') && ch9Style.textContent.includes('@media (max-width:640px){html[data-ag-cs-style] #ag-cs-settings-sec .ag-cs-thought-grid'));
    assert.ok(ch9Style.textContent.indexOf('.ag-cs-about-box a[href]{') > -1 && ch9Style.textContent.indexOf('.ag-cs-about-box a[href]{') < ch9Style.textContent.indexOf('.ag-cs-about-credits a[href]{'));
    assert.ok(ch9Style.textContent.indexOf(':is(.ag-cs-license-pre,.ag-cs-about-box pre){') > -1 && ch9Style.textContent.indexOf(':is(.ag-cs-license-pre,.ag-cs-about-box pre){') < ch9Style.textContent.indexOf('.ag-cs-about-box pre[data-ag-cs-storage-detail="1"]{'));
    assert.ok(ch9Style.textContent.includes('.ag-prism-wp-sliders') && ch9Style.textContent.includes('gap:12px 18px') && ch9Style.textContent.includes('.ag-prism-wp-slider-val'));
    assert.equal(ch9Style.textContent.includes(':has('), false, 'Channel 9 settings CSS must contain 0 :has() selectors');
    assert.equal(/[^\x09\x0a\x0d\x20-\x7e]/.test(ch9Style.textContent), false, 'Channel 9 settings CSS must be pure ASCII');
    const callsAfterExpand = matchCalls;
    assert.ok(callsAfterExpand > 0);

    // Repeated sync with unchanged state signature short-circuits with 0 button scans
    mountOrSync();
    mountOrSync();
    assert.equal(matchCalls, callsAfterExpand, 'Memoized syncRootState must skip DOM button traversal when state is unchanged');

    // State change invalidates signature and updates pressed state cleanly
    state.motionLevel = 'subtle';
    mountOrSync();
    assert.ok(matchCalls > callsAfterExpand);
    const subtleBtn = sec
      .querySelectorAll('button[data-ag-cs-key="motionLevel"]')
      .find((b) => b.getAttribute('data-ag-cs-val') === '"subtle"');
    assert.equal(subtleBtn.getAttribute('aria-pressed'), 'true');
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
    if (prevStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevStorage;
  }
});

test('Channel 9 hot-reload destroys stale settings node (clearing thought handle) and PrismDaemon self-heals settings & wallpaper hashes without spinning', async () => {
  const ch9Expr = cdp.buildSettingsChannelExpression();
  const hashMatch = /const targetHash = "([^"]+)"/.exec(ch9Expr);
  assert.ok(hashMatch && hashMatch[1], 'Channel 9 expression must embed targetHash');
  const expectedHash = hashMatch[1];

  const { doc } = createMockDomEnv('dark');
  const panel = doc.querySelector('.p-6') || doc.body;
  const staleSec = doc.createElement('div');
  staleSec.id = 'ag-cs-settings-sec';
  let mascotDisposed = false;
  let wpDestroyed = false;
  let sgDestroyed = false;
  staleSec.__agMascotStageApi = { dispose() { mascotDisposed = true; } };
  staleSec.__prismThoughtUiHandle = { box: {} };
  const wpSlot = doc.createElement('div');
  wpSlot.setAttribute('data-testid', 'prism-wallpaper-slot');
  wpSlot.__agPrismWpUiHandle = { destroy() { wpDestroyed = true; } };
  const sgSlot = doc.createElement('div');
  sgSlot.setAttribute('data-testid', 'prism-suggester-slot');
  sgSlot.__agPrismSgUiHandle = { destroy() { sgDestroyed = true; } };
  staleSec.appendChild(wpSlot);
  staleSec.appendChild(sgSlot);
  panel.appendChild(staleSec);

  let syncCalled = false;
  let remountedThought = false;
  let remountedWp = false;
  let remountedSg = false;

  const sandbox = {
    document: doc,
    window: null,
    globalThis: null,
    setTimeout,
    clearTimeout,
    console,
    Map,
    Set,
    WeakMap,
    WeakSet,
    JSON,
    Object,
    Array,
    String,
    Number,
    Boolean,
    RegExp,
    Math,
    Date,
    Promise,
    Error,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  sandbox.top = sandbox;
  sandbox.__agPrismSettingsPanel = { __prismCodeHash: 'stale-old-hash-1286lph' };
  sandbox.__agCsLocales = { __isFullLocales: true };
  sandbox.__agPrism = {
    sync() {
      syncCalled = true;
      assert.equal(doc.getElementById('ag-cs-settings-sec'), null, 'stale #ag-cs-settings-sec must be removed before sync() rebuilds it');
      const freshSec = doc.createElement('div');
      freshSec.id = 'ag-cs-settings-sec';
      freshSec.__prismMountThoughtUi = () => { remountedThought = true; };
      freshSec.__prismMountWp = () => { remountedWp = true; };
      freshSec.__prismMountSg = () => { remountedSg = true; };
      panel.appendChild(freshSec);
    },
  };

  const res = vm.runInNewContext(ch9Expr, sandbox);
  assert.equal(res.ok, true);
  assert.equal(res.codeHash, expectedHash);
  assert.equal(res.reused, undefined, 'stale settingsCodeHash must not be reused');
  assert.equal(mascotDisposed, true);
  assert.equal(wpDestroyed, true);
  assert.equal(sgDestroyed, true);
  assert.equal(staleSec.__prismThoughtUiHandle, null, 'stale #ag-cs-settings-sec.__prismThoughtUiHandle must be cleared');
  assert.equal(syncCalled, true);
  assert.equal(remountedThought, true);
  assert.equal(remountedWp, true, 'Channel 9 hot-reload must call #ag-cs-settings-sec.__prismMountWp()');
  assert.equal(remountedSg, true);

  const daemon = new PrismDaemon({
    rootDir: ROOT,
    enableStorageGuardTimer: false,
    enableAutoUpdateTimer: false,
    silent: true,
  });
  daemon.cdp = {
    ...cdp,
    PLUGIN_VERSION: cdp.PLUGIN_VERSION,
    readConfig: () => ({
      ...cdp.DEFAULT_CONFIG,
      mascot: 'off',
      homeLayout: 'off',
      periodicModelPicker: 'off',
      telemetryModule: 'off',
      omniModule: 'off',
      sidebarStudio: 'off',
      hostLocalization: 'off',
      thoughtTranslate: 'off',
    }),
  };
  daemon.codeHash = 'ch1-same-hash';
  daemon.injectExpr = '(() => ({ status: "ok" }))()';

  const makeEntry = (probeResult, extra = {}) => {
    const events = [];
    const entry = {
      wsUrl: 'ws://127.0.0.1/page/1',
      pageId: 'p1',
      title: 'Antigravity',
      url: 'https://127.0.0.1:13605/c/1',
      sidebarHostVerified: true,
      inlineDiffSkipped: true,
      wallpaperSkipped: true,
      suggesterSkipped: true,
      ...extra,
      session: {
        closed: false,
        evaluate: async (expr) => {
          if (typeof expr === 'string' && expr.includes('__agPrismWallpaper') && !expr.includes('hasWallpaperUi')) {
            events.push('wp-eval');
            return { ok: true, status: 'mounted' };
          }
          return probeResult;
        },
        send: async (method, params) => {
          if (method === 'Page.removeScriptToEvaluateOnNewDocument') {
            events.push(`rm:${params.identifier}`);
            return {};
          }
          if (method === 'Page.addScriptToEvaluateOnNewDocument') {
            events.push('add-doc-script');
            return { identifier: 'wp-script-new' };
          }
          if (method === 'Runtime.evaluate' && params?.expression?.includes('__agPrismSettingsPanel')) {
            events.push('ch9-deliver');
            return { result: { value: { ok: true, codeHash: expectedHash } } };
          }
          return { result: { value: null } };
        },
      },
    };
    return { entry, events };
  };

  const baseProbe = {
    ready: true,
    isHostDom: true,
    prismAttr: cdp.PLUGIN_VERSION,
    hasPrism: true,
    hasRepoBridge: true,
    hasThoughtBridge: true,
    hasUsageBridge: true,
    hasLegacyCss: false,
    codeHash: 'ch1-same-hash',
  };

  // Case A: Fresh page (never opened settings) -> 0 Channel 9 delivery
  const fresh = makeEntry({ ...baseProbe, hasSettingsPanel: false, hasSettingsDialog: false, settingsCodeHash: '', needsSettingsChannel: false });
  await daemon.verifyAndHealEntry(fresh.entry, true);
  assert.equal(fresh.events.filter((e) => e === 'ch9-deliver').length, 0);

  // Case B: Previously opened settings (now closed), stale settingsCodeHash -> 1 Channel 9 delivery
  const staleClosed = makeEntry({ ...baseProbe, hasSettingsPanel: true, hasSettingsDialog: false, settingsCodeHash: '1286lph', needsSettingsChannel: false });
  await daemon.verifyAndHealEntry(staleClosed.entry, true);
  assert.equal(staleClosed.events.filter((e) => e === 'ch9-deliver').length, 1);

  // Case C: Up-to-date settingsCodeHash -> 0 Channel 9 delivery
  const upToDate = makeEntry({ ...baseProbe, hasSettingsPanel: true, hasSettingsDialog: true, settingsCodeHash: expectedHash, needsSettingsChannel: false });
  await daemon.verifyAndHealEntry(upToDate.entry, true);
  assert.equal(upToDate.events.filter((e) => e === 'ch9-deliver').length, 0);

  // Case D: Non-settings dialog without settings panel/hash -> must NOT falsely trigger settingsHashMismatch
  const nonSettingsDialog = makeEntry({ ...baseProbe, hasSettingsPanel: false, hasSettingsDialog: true, settingsCodeHash: '', needsSettingsChannel: false });
  await daemon.verifyAndHealEntry(nonSettingsDialog.entry, true);
  assert.equal(nonSettingsDialog.events.filter((e) => e === 'ch9-deliver').length, 0);

  // Case E & F: Stale wallpaperCodeHash + stale settingsCodeHash -> replaces wallpaperScriptId, evaluates wallpaperExpr BEFORE Channel 9, and stops spinning once hash matches
  daemon.wallpaperExpr = '(() => { const targetHash = "wp-hash-new"; window.__agPrismWallpaper = { __prismCodeHash: targetHash }; return { ok: true }; })()';
  daemon._wallpaperHashSource = daemon.wallpaperExpr;
  daemon.wallpaperCodeHash = 'wp-hash-new';
  const wpHeal = makeEntry(
    {
      ...baseProbe,
      hasWallpaper: true,
      hasWallpaperUi: true,
      wallpaperCodeHash: 'wp-hash-old',
      hasSettingsPanel: true,
      hasSettingsDialog: true,
      settingsCodeHash: '1286lph',
      needsSettingsChannel: false,
    },
    {
      wallpaperSkipped: false,
      wallpaperMounted: true,
      wallpaperScriptId: 'wp-script-old',
      lastWallpaperScriptHash: 'wp-hash-old',
    }
  );
  await daemon.verifyAndHealEntry(wpHeal.entry, true);
  assert.ok(wpHeal.events.includes('rm:wp-script-old'), 'must remove stale wallpaperScriptId on hash mismatch');
  assert.equal(wpHeal.entry.wallpaperScriptId, 'wp-script-new');
  assert.equal(wpHeal.entry.lastWallpaperScriptHash, 'wp-hash-new');
  assert.ok(wpHeal.events.includes('wp-eval'), 'must evaluate wallpaperExpr on wallpaperHashMismatch to break infinite spin');
  assert.ok(wpHeal.events.includes('ch9-deliver'));
  assert.ok(
    wpHeal.events.indexOf('wp-eval') < wpHeal.events.indexOf('ch9-deliver'),
    'Channel 9 delivery must run AFTER wallpaper hot-reload to avoid double rebuild'
  );

  // Follow-up probe with updated wallpaperCodeHash must NOT re-evaluate or spin
  wpHeal.events.length = 0;
  wpHeal.entry.session.evaluate = async () => ({
    ...baseProbe,
    hasWallpaper: true,
    hasWallpaperUi: true,
    wallpaperCodeHash: 'wp-hash-new',
    hasSettingsPanel: true,
    hasSettingsDialog: true,
    settingsCodeHash: expectedHash,
    needsSettingsChannel: false,
  });
  await daemon.verifyAndHealEntry(wpHeal.entry, true);
  assert.equal(wpHeal.events.length, 0, 'Once wallpaperCodeHash matches, verifyAndHealEntry must settle with 0 further heals');

  await daemon.stop(false, { skipAutoArchive: true });
});

test('settings-panel export/import/reset regression for ext-beta4 settings and periodicModelPicker 3-state roundtrip', () => {
  const { buildSanitizedConfigExport, validateImportedConfigJson, getDefaultSettingsPatch } = settingsPanel;

  // 1. getDefaultSettingsPatch includes all 47 keys (ext-beta4 + periodicModelPicker 3-state) with exact defaults
  const defaults = getDefaultSettingsPatch();
  assert.equal(Object.keys(defaults).length, 47);
  assert.equal(defaults.telemetryQuotaMode, 'compact');
  assert.equal(defaults.projectPartitions, 'off');
  assert.equal(defaults.performanceMode, 'balanced');
  assert.equal(defaults.ignoreReducedMotion, false);
  assert.equal(defaults.chatFont, 'default');
  assert.equal(defaults.chatFontCustom, '');
  assert.equal(defaults.codeFont, 'default');
  assert.equal(defaults.codeFontCustom, '');
  assert.equal(defaults.periodicModelPicker, 'standard');

  // 2. buildSanitizedConfigExport preserves valid values, maps legacy values, coerces booleans, and sanitizes custom font strings
  const exportedValid = buildSanitizedConfigExport(
    {
      telemetryQuotaMode: 'both',
      projectPartitions: 'on',
      performanceMode: 'quality',
      ignoreReducedMotion: true,
      chatFont: 'harmony',
      chatFontCustom: 'Inter, Noto Sans SC',
      codeFont: 'custom',
      codeFontCustom: 'JetBrains Mono, Fira Code',
      periodicModelPicker: 'keyboard3d',
    },
    null,
    '1.0.8'
  );
  assert.equal(exportedValid.settings.telemetryQuotaMode, 'both');
  assert.equal(exportedValid.settings.projectPartitions, 'on');
  assert.equal(exportedValid.settings.performanceMode, 'quality');
  assert.equal(exportedValid.settings.ignoreReducedMotion, true);
  assert.equal(exportedValid.settings.chatFont, 'harmony');
  assert.equal(exportedValid.settings.chatFontCustom, 'Inter, Noto Sans SC');
  assert.equal(exportedValid.settings.codeFont, 'custom');
  assert.equal(exportedValid.settings.codeFontCustom, 'JetBrains Mono, Fira Code');
  assert.equal(exportedValid.settings.periodicModelPicker, 'keyboard3d');

  // Roundtrip export -> import preserves all 3 periodicModelPicker states + all ext-beta4 keys
  for (const ppMode of ['standard', 'keyboard3d', 'off']) {
    const exp = buildSanitizedConfigExport(
      { periodicModelPicker: ppMode, telemetryQuotaMode: 'both', projectPartitions: 'on', performanceMode: 'performance' },
      null,
      '1.0.8'
    );
    assert.equal(exp.settings.periodicModelPicker, ppMode);
    const imp = validateImportedConfigJson(JSON.stringify(exp));
    assert.equal(imp.ok, true);
    assert.equal(imp.settings.periodicModelPicker, ppMode);
    assert.equal(imp.settings.telemetryQuotaMode, 'both');
    assert.equal(imp.settings.projectPartitions, 'on');
    assert.equal(imp.settings.performanceMode, 'performance');
  }

  const overlongFont = 'A'.repeat(180);
  const exportedNormalized = buildSanitizedConfigExport(
    {
      telemetryQuotaMode: 'invalid-quota',
      projectPartitions: true,
      performanceMode: 'eco',
      ignoreReducedMotion: 'on',
      chatFont: 'custom',
      chatFontCustom: `Inter\0\r\n,${overlongFont}`,
      codeFont: 'custom',
      codeFontCustom: `Fira\0Code\r\n${overlongFont}`,
      periodicModelPicker: '3d',
    },
    null,
    '1.0.8'
  );
  assert.equal(exportedNormalized.settings.telemetryQuotaMode, 'compact');
  assert.equal(exportedNormalized.settings.projectPartitions, 'on');
  assert.equal(exportedNormalized.settings.performanceMode, 'performance');
  assert.equal(exportedNormalized.settings.ignoreReducedMotion, true);
  assert.equal(exportedNormalized.settings.chatFont, 'custom');
  assert.equal(exportedNormalized.settings.chatFontCustom.length, 160);
  assert.equal(/[\0\r\n]/.test(exportedNormalized.settings.chatFontCustom), false);
  assert.equal(exportedNormalized.settings.chatFontCustom, `Inter,${'A'.repeat(154)}`);
  assert.equal(exportedNormalized.settings.codeFont, 'custom');
  assert.equal(exportedNormalized.settings.codeFontCustom.length, 160);
  assert.equal(/[\0\r\n]/.test(exportedNormalized.settings.codeFontCustom), false);
  assert.equal(exportedNormalized.settings.codeFontCustom, `FiraCode${'A'.repeat(152)}`);
  assert.equal(exportedNormalized.settings.periodicModelPicker, 'keyboard3d');

  const exportedAutoFalse = buildSanitizedConfigExport(
    {
      projectPartitions: false,
      performanceMode: 'auto',
      ignoreReducedMotion: 'off',
      chatFontCustom: 12345,
      codeFontCustom: null,
      periodicModelPicker: false,
    },
    null,
    '1.0.8'
  );
  assert.equal(exportedAutoFalse.settings.projectPartitions, 'off');
  assert.equal(exportedAutoFalse.settings.performanceMode, 'balanced');
  assert.equal(exportedAutoFalse.settings.ignoreReducedMotion, false);
  assert.equal(exportedAutoFalse.settings.chatFontCustom, '');
  assert.equal(exportedAutoFalse.settings.codeFontCustom, '');
  assert.equal(exportedAutoFalse.settings.periodicModelPicker, 'off');

  // 3. validateImportedConfigJson handles valid values, legacy mappings, coercions, control-char stripping, 160-char clamp, and invalid rejections
  const importedValid = validateImportedConfigJson(
    JSON.stringify({
      settings: {
        telemetryQuotaMode: 'both',
        projectPartitions: 'on',
        performanceMode: 'performance',
        ignoreReducedMotion: true,
        chatFont: 'custom',
        chatFontCustom: 'LXGW WenKai, Inter',
        codeFont: 'custom',
        codeFontCustom: 'Cascadia Code, monospace',
        periodicModelPicker: 'keyboard3d',
      },
    })
  );
  assert.equal(importedValid.ok, true);
  assert.deepEqual(importedValid.settings, {
    telemetryQuotaMode: 'both',
    projectPartitions: 'on',
    performanceMode: 'performance',
    ignoreReducedMotion: true,
    chatFont: 'custom',
    chatFontCustom: 'LXGW WenKai, Inter',
    codeFont: 'custom',
    codeFontCustom: 'Cascadia Code, monospace',
    periodicModelPicker: 'keyboard3d',
  });

  const importedCoerced = validateImportedConfigJson(
    JSON.stringify({
      settings: {
        projectPartitions: true,
        performanceMode: 'auto',
        ignoreReducedMotion: 'on',
        chatFont: 'noto-sans',
        chatFontCustom: `Noto\0Sans\r\n${'B'.repeat(170)}`,
        codeFont: 'custom',
        codeFontCustom: `JetBrains\nMono\r\0${'C'.repeat(170)}`,
        periodicModelPicker: true,
      },
    })
  );
  assert.equal(importedCoerced.ok, true);
  assert.equal(importedCoerced.settings.projectPartitions, 'on');
  assert.equal(importedCoerced.settings.performanceMode, 'balanced');
  assert.equal(importedCoerced.settings.ignoreReducedMotion, true);
  assert.equal(importedCoerced.settings.chatFont, 'noto-sans');
  assert.equal(importedCoerced.settings.chatFontCustom.length, 160);
  assert.equal(importedCoerced.settings.chatFontCustom, `NotoSans${'B'.repeat(152)}`);
  assert.equal(importedCoerced.settings.codeFont, 'custom');
  assert.equal(importedCoerced.settings.codeFontCustom.length, 160);
  assert.equal(importedCoerced.settings.codeFontCustom, `JetBrainsMono${'C'.repeat(147)}`);
  assert.equal(importedCoerced.settings.periodicModelPicker, 'standard');

  // Verify all periodicModelPicker legacy aliases (on / 2d / 3d / 3D / lowpower / true / false)
  const legacyCases = [
    ['on', 'standard'],
    ['2d', 'standard'],
    ['lowpower', 'standard'],
    ['true', 'standard'],
    ['3d', 'keyboard3d'],
    ['3D', 'keyboard3d'],
    ['false', 'off'],
    [false, 'off'],
  ];
  for (const [rawVal, expected] of legacyCases) {
    const res = validateImportedConfigJson(JSON.stringify({ settings: { periodicModelPicker: rawVal } }));
    assert.equal(res.ok, true, `periodicModelPicker=${JSON.stringify(rawVal)} must be accepted`);
    assert.equal(res.settings.periodicModelPicker, expected);
  }

  const importedLegacyEcoAndFalse = validateImportedConfigJson(
    JSON.stringify({
      settings: {
        projectPartitions: false,
        performanceMode: 'eco',
        ignoreReducedMotion: 'off',
      },
    })
  );
  assert.equal(importedLegacyEcoAndFalse.ok, true);
  assert.equal(importedLegacyEcoAndFalse.settings.projectPartitions, 'off');
  assert.equal(importedLegacyEcoAndFalse.settings.performanceMode, 'performance');
  assert.equal(importedLegacyEcoAndFalse.settings.ignoreReducedMotion, false);

  const importedBoolStrings = validateImportedConfigJson(JSON.stringify({ settings: { ignoreReducedMotion: 'true' } }));
  assert.equal(importedBoolStrings.ok, true);
  assert.equal(importedBoolStrings.settings.ignoreReducedMotion, true);

  const importedBoolStringFalse = validateImportedConfigJson(JSON.stringify({ settings: { ignoreReducedMotion: 'false' } }));
  assert.equal(importedBoolStringFalse.ok, true);
  assert.equal(importedBoolStringFalse.settings.ignoreReducedMotion, false);

  // Invalid values must be rejected (not imported)
  const importedInvalid = validateImportedConfigJson(
    JSON.stringify({
      settings: {
        telemetryQuotaMode: 'full',
        projectPartitions: 'maybe',
        performanceMode: 'turbo',
        ignoreReducedMotion: 'yes',
        chatFont: 'comic-sans',
        chatFontCustom: 999,
        codeFont: 'unknown-font',
        codeFontCustom: { bad: true },
        periodicModelPicker: 'hologram',
      },
    })
  );
  assert.equal(importedInvalid.ok, false);
  assert.equal(importedInvalid.error, 'no-valid-keys');
});

test('mountOrSyncSettingsSection mounts via Turkish Görünüm fallback and prioritizes data-prism-anchor="appearance"', () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevStorage = globalThis.localStorage;

  const runMount = (setupDialog) => {
    const { doc, win, storage } = createMockDomEnv('dark');
    globalThis.document = doc;
    globalThis.window = win;
    globalThis.localStorage = storage;
    setupDialog(doc);
    const state = settingsPanel.getDefaultSettingsPatch();
    state.language = 'tr';
    settingsPanel.mountOrSyncSettingsSection({
      version: '1.0.9-beta.1',
      getLang: () => 'tr',
      uiText: (l) => i18nLocales.getUiStrings(l),
      isZh: () => false,
      i18nCore,
      formatSettingsSummary: () => 'tr',
      resolveSettingRowActiveValue: (k) => state[k],
      isSettingButtonMatch: () => false,
      saveSetting: (k, v) => { state[k] = v; },
      saveSettingsBatch: (p) => Object.assign(state, p),
      getThoughtTranslateMode: () => 'off',
      handledGroupClicks: new WeakSet(),
      runSettingsGroupGlide: () => {},
      runGuardedMut: (fn) => fn(),
    });
    return doc;
  };

  try {
    // 1) Ch4 off / fallback title match with Turkish 'Görünüm'
    const docTr = runMount((doc) => {
      const h2 = doc.querySelector('[role="dialog"] h2');
      h2.textContent = 'Görünüm';
    });
    assert.ok(docTr.getElementById(settingsPanel.SETTINGS_SEC_ID), 'Settings panel must mount on Turkish Görünüm heading');

    // 2) Stable anchor attribute priority beats earlier title-matched panel and arbitrary future wordings
    const docAnchored = runMount((doc) => {
      const dlg = doc.querySelector('[role="dialog"]');
      const firstH2 = dlg.querySelector('h2');
      firstH2.textContent = 'Appearance';
      const secondPanel = doc.createElement('div');
      secondPanel.className = 'p-6';
      secondPanel.id = 'anchored-target-panel';
      const anchoredH2 = doc.createElement('h2');
      anchoredH2.textContent = 'Custom Renamed Appearance';
      anchoredH2.setAttribute('data-prism-anchor', 'appearance');
      const space = doc.createElement('div');
      space.className = 'space-y-2';
      secondPanel.appendChild(anchoredH2);
      secondPanel.appendChild(space);
      dlg.appendChild(secondPanel);
    });
    const mounted = docAnchored.getElementById(settingsPanel.SETTINGS_SEC_ID);
    assert.ok(mounted, 'Settings panel must mount via data-prism-anchor="appearance"');
    assert.equal(mounted.closest('div.p-6')?.id, 'anchored-target-panel', 'Anchored heading must take priority over targetTitles fallback');
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.localStorage = prevStorage;
  }
});

test('settings-panel blocks keyboard3d when DLC is disabled/sleeping and notifies __agPrismDock.sync on commit & batch saves', () => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevStorage = globalThis.localStorage;

  try {
    const { doc, win, storage } = createMockDomEnv('dark');
    storage.setItem(settingsPanel.STORAGE_SETTINGS_OPEN_KEY, '1');
    globalThis.document = doc;
    globalThis.window = win;
    globalThis.localStorage = storage;

    const dockSyncCalls = [];
    const dockOpenCalls = [];
    let currentDlcPack = { id: 'periodic-keyboard-3d', installed: true, verified: true, enabled: false };
    win.__agPrismDock = {
      getState: () => ({ dlcState: { ok: true, packs: [currentDlcPack] } }),
      open: (arg) => { dockOpenCalls.push(arg); return true; },
      sync: (patch) => { dockSyncCalls.push(patch); return true; },
    };

    const state = settingsPanel.getDefaultSettingsPatch();
    const savedSingle = [];
    const savedBatch = [];
    settingsPanel.mountOrSyncSettingsSection({
      version: '1.0.9-beta.1',
      getLang: () => 'en',
      uiText: (l) => i18nLocales.getUiStrings(l),
      isZh: () => false,
      i18nCore,
      formatSettingsSummary: () => 'en',
      resolveSettingRowActiveValue: (k) => state[k],
      isSettingButtonMatch: () => false,
      saveSetting: (k, v) => { state[k] = v; savedSingle.push([k, v]); },
      saveSettingsBatch: (p) => { Object.assign(state, p); savedBatch.push(p); },
      getThoughtTranslateMode: () => 'off',
      handledGroupClicks: new WeakSet(),
      runSettingsGroupGlide: () => {},
      runGuardedMut: (fn) => fn(),
    });

    const sec = doc.getElementById(settingsPanel.SETTINGS_SEC_ID);
    assert.ok(sec);
    const kb3dBtn = [...sec.querySelectorAll('button[data-ag-cs-key="periodicModelPicker"]')].find(
      (b) => b.getAttribute('data-ag-cs-val') === '"keyboard3d"'
    );
    assert.ok(kb3dBtn, 'Expected keyboard3d option button');

    // Blocked states: enabled:false, disabled:true, sleeping:true, status:'disabled', status:'sleeping'
    for (const blockedPack of [
      { id: 'periodic-keyboard-3d', installed: true, verified: true, enabled: false },
      { id: 'periodic-keyboard-3d', installed: true, verified: true, disabled: true },
      { id: 'periodic-keyboard-3d', installed: true, verified: true, sleeping: true },
      { id: 'periodic-keyboard-3d', installed: true, verified: true, status: 'disabled' },
      { id: 'periodic-keyboard-3d', installed: true, verified: true, status: 'sleeping' },
    ]) {
      currentDlcPack = blockedPack;
      const openBefore = dockOpenCalls.length;
      kb3dBtn.click();
      assert.equal(state.periodicModelPicker, 'standard', `Must block keyboard3d for ${JSON.stringify(blockedPack)}`);
      assert.equal(dockOpenCalls.length, openBefore + 1, 'Blocked keyboard3d must redirect user to Prism Dock');
    }

    // Active DLC allows keyboard3d commit and notifies __agPrismDock.sync({ periodicModelPicker: 'keyboard3d' })
    currentDlcPack = { id: 'periodic-keyboard-3d', installed: true, verified: true, enabled: true, status: 'installed' };
    kb3dBtn.click();
    assert.equal(state.periodicModelPicker, 'keyboard3d');
    assert.deepEqual(dockSyncCalls.at(-1), { periodicModelPicker: 'keyboard3d' });

    // Scene preset & Reset Defaults call applyBatch -> __agPrismDock.sync(patch)
    const ecoBtn = sec.querySelector('button[data-ag-cs-preset="eco"]');
    assert.ok(ecoBtn);
    ecoBtn.click();
    assert.equal(dockSyncCalls.at(-1)?.motionLevel, 'off');

    const resetBtn = sec.querySelector('button[data-ag-cs-cfg-action="reset"]');
    assert.ok(resetBtn);
    resetBtn.click();
    assert.equal(Object.keys(dockSyncCalls.at(-1) || {}).length, 47);
    assert.equal(dockSyncCalls.at(-1)?.palette, 'obsidian');
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.localStorage = prevStorage;
  }
});

test('Thought AI allowInsecureHttp passthrough, daemon RPC failure logging (redacted+throttled), and client insecure_http triage', async (t) => {
  const prevRemoteOutbound = process.env.OBSIDIAN_PRISM_ALLOW_REMOTE_OUTBOUND;
  process.env.OBSIDIAN_PRISM_ALLOW_REMOTE_OUTBOUND = '1';
  t.after(() => {
    if (prevRemoteOutbound === undefined) delete process.env.OBSIDIAN_PRISM_ALLOW_REMOTE_OUTBOUND;
    else process.env.OBSIDIAN_PRISM_ALLOW_REMOTE_OUTBOUND = prevRemoteOutbound;
  });
  const fs = await import('node:fs');
  const http = await import('node:http');
  const os = await import('node:os');
  const { ThoughtTranslatorService } = await import('../vendor/thought-translator/translator-service.mjs');
  const { RpcDispatcher } = await import('../src/daemon/rpc-dispatcher.mjs');
  const { THOUGHT_BINDING } = await import('../src/daemon/constants.mjs');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-thought-http-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  // 1) Local HTTP proxy forwarding http://203.0.113.10/v1/* (real proxy-fetch-transport path, 0 transport stub)
  const proxiedPaths = [];
  const proxyServer = http.createServer((req, res) => {
    proxiedPaths.push(`${req.method} ${req.url}`);
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (req.url.endsWith('/v1/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'glm-5.3-flash' }] }));
        return;
      }
      let parsed = {};
      try { parsed = JSON.parse(body || '{}'); } catch {}
      if (parsed.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '我先检查一下配置文件。' } }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      const userMsg = String(parsed?.messages?.find((m) => m.role === 'user')?.content || '');
      const reply = userMsg.startsWith('[0]') ? '[0] 正在检查配置文件' : '你好';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: reply }, finish_reason: 'stop' }] }));
    });
  });
  await new Promise((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => proxyServer.close(resolve)));
  const proxyPort = proxyServer.address().port;

  const cfgPath = path.join(tmpDir, 'thought.json');
  const cachePath = path.join(tmpDir, 'cache.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    activeProfileId: 'p-http',
    proxyMode: 'auto',
    profiles: [{
      id: 'p-http', name: 'HTTP Relay', protocol: 'openai-compat',
      baseUrl: 'http://203.0.113.10/v1', apiKey: 'sk-test-http-passthrough-key-1234',
      model: 'glm-5.3-flash', useProxy: true, allowInsecureHttp: true,
    }],
  }), 'utf8');

  const svc = new ThoughtTranslatorService({
    configDir: tmpDir,
    configFile: cfgPath,
    cacheFile: cachePath,
    allowInsecureHttp: false,
    allowPrivateIp: false,
    proxyEnv: { HTTP_PROXY: `http://127.0.0.1:${proxyPort}` },
    dnsLookup: async () => [{ address: '203.0.113.10', family: 4 }],
  });

  // Instance default remains false, while profile opt-in allowInsecureHttp:true succeeds across all AI entrypoints
  assert.equal(svc._allowInsecureHttp, false);
  const creds = svc._resolveEffectiveCredentials({});
  assert.equal(creds.allowInsecureHttp, true);

  const diag = await svc.diagnose({ mode: 'ai' });
  assert.equal(diag.connectivity.ok, true, diag.connectivity.error);
  assert.equal(diag.connectivity.status, 200);

  const modelsRes = await svc.fetchModels({});
  assert.equal(modelsRes.ok, true, modelsRes.error);
  assert.deepEqual(modelsRes.models, ['glm-5.3-flash']);

  const connRes = await svc.testConnection({});
  assert.equal(connRes.ok, true, connRes.error);
  assert.equal(connRes.status, 200);

  const trRes = await svc.translateThought({
    text: 'Let me inspect the configuration files before updating the runtime behavior.',
    mode: 'ai',
    force: true,
  });
  assert.equal(trRes.ok, true, trRes.error);
  assert.equal(trRes.engine, 'ai');
  assert.equal(trRes.text, '我先检查一下配置文件。');

  const toolRes = await svc.translateToolSummariesBatch({
    items: ['Inspecting configuration files in workspace'],
    mode: 'ai',
    force: true,
  });
  assert.equal(toolRes.ok, true, toolRes.error);
  assert.equal(toolRes.engine, 'ai');
  assert.equal(toolRes.items[0], '正在检查配置文件');
  assert.ok(proxiedPaths.length >= 5, `expected real proxied requests, got ${proxiedPaths.length}`);

  // Direct calls without profile opt-in STILL fail closed on plain http:// (both proxy & pinned direct)
  await assert.rejects(
    () => svc._request('http://203.0.113.10/v1/models', { method: 'GET' }),
    /Plain HTTP requires allowInsecureHttp/
  );
  await assert.rejects(
    () => svc._request('http://203.0.113.10/v1/models', { method: 'GET' }, { proxyMode: 'direct' }),
    /Plain HTTP requires allowInsecureHttp/
  );
  await assert.rejects(
    () => svc.requestChatCompletion({
      baseUrl: 'http://203.0.113.10/v1', apiKey: 'sk-test-key', model: 'glm-5.3-flash',
      messages: [{ role: 'user', content: 'hi' }],
    }),
    /Plain HTTP requires allowInsecureHttp/
  );

  // Profile with allowInsecureHttp:false stays strictly blocked on a fresh service instance
  const blockedCfgPath = path.join(tmpDir, 'thought-blocked.json');
  fs.writeFileSync(blockedCfgPath, JSON.stringify({
    activeProfileId: 'p-blocked',
    proxyMode: 'auto',
    profiles: [{
      id: 'p-blocked', name: 'Blocked HTTP', protocol: 'openai-compat',
      baseUrl: 'http://203.0.113.10/v1', apiKey: 'sk-test-blocked-key-1234',
      model: 'glm-5.3-flash', useProxy: true, allowInsecureHttp: false,
    }],
  }), 'utf8');
  const blockedSvc = new ThoughtTranslatorService({
    configDir: tmpDir,
    configFile: blockedCfgPath,
    cacheFile: path.join(tmpDir, 'cache-blocked.json'),
    allowInsecureHttp: false,
    allowPrivateIp: false,
    proxyEnv: { HTTP_PROXY: `http://127.0.0.1:${proxyPort}` },
    dnsLookup: async () => [{ address: '203.0.113.10', family: 4 }],
  });
  const blockedDiag = await blockedSvc.diagnose({ mode: 'ai' });
  assert.equal(blockedDiag.connectivity.ok, false);
  assert.equal(blockedDiag.connectivity.reason, 'invalid_base_url');
  const blockedTr = await blockedSvc.translateThought({
    text: 'Checking whether plaintext http stays blocked when opt-in is false.',
    mode: 'ai',
    force: true,
  });
  assert.equal(blockedTr.ok, false);
  assert.match(blockedTr.error, /Plaintext http:\/\//i);

  // 2) RpcDispatcher handleThoughtBinding logs redacted & throttled failures to daemon log and skips cancelled
  const rpcLogs = [];
  let fakeNow = 100000;
  let mockOutcome = { ok: false, error: 'Plain HTTP requires allowInsecureHttp token=sk-supersecret1234567890' };
  const rpc = new RpcDispatcher({
    channelOrchestrator: {
      log: (m) => rpcLogs.push(m),
      ensureThoughtService: async () => ({
        async translateThought() {
          if (mockOutcome instanceof Error) throw mockOutcome;
          return mockOutcome;
        },
      }),
    },
    clock: { now: () => fakeNow, setTimeout, clearTimeout },
  });
  const evals = [];
  const fakeEntry = {
    session: { closed: false, send: async (_m, p) => { evals.push(p.expression); return {}; } },
    contextFrames: new Map(),
  };
  const sendThoughtRpc = (id) => rpc.handleBindingCall(fakeEntry, {
    name: THOUGHT_BINDING,
    payload: JSON.stringify({ id, action: 'translate-stream', input: { text: 'hello', mode: 'ai' } }),
    executionContextId: undefined,
  });

  await sendThoughtRpc(1);
  assert.equal(rpcLogs.length, 1);
  assert.ok(rpcLogs[0].includes('[!] thought:translate-stream failed: Plain HTTP requires allowInsecureHttp'));
  assert.equal(rpcLogs[0].includes('sk-supersecret1234567890'), false, 'daemon log must redact API keys');

  // Same error within 15s is suppressed; after 15s logs once with (+1 suppressed)
  fakeNow += 5000;
  await sendThoughtRpc(2);
  assert.equal(rpcLogs.length, 1);
  fakeNow += 16000;
  await sendThoughtRpc(3);
  assert.equal(rpcLogs.length, 2);
  assert.ok(rpcLogs[1].includes('(+1 suppressed)'));

  // Cancelled translation produces 0 error logs
  mockOutcome = { ok: false, cancelled: true };
  fakeNow += 20000;
  await sendThoughtRpc(4);
  assert.equal(rpcLogs.length, 2);

  // Thrown exception is caught, redacted, and logged
  mockOutcome = new Error('Crash with Bearer secret_bearer_token_987654321');
  fakeNow += 20000;
  await sendThoughtRpc(5);
  assert.equal(rpcLogs.length, 3);
  assert.equal(rpcLogs[2].includes('secret_bearer_token_987654321'), false);

  // 3) thought-client.js classifies Plain HTTP / allowInsecureHttp as insecure_http with 9-locale non-CJK purity
  const clientSrc = fs.readFileSync(path.join(ROOT, 'vendor/thought-translator/thought-client.js'), 'utf8');
  const classifyMatch = clientSrc.match(/function classifyFailureReason\(resOrErr\) \{[\s\S]*?\n  \}/);
  assert.ok(classifyMatch, 'classifyFailureReason must exist');
  const classify = vm.runInNewContext(`(() => { const currentMode = 'ai'; ${classifyMatch[0]}; return classifyFailureReason; })()`);
  assert.equal(classify({ ok: false, error: 'Plain HTTP requires allowInsecureHttp' }), 'insecure_http');
  assert.equal(classify({ ok: false, error: 'Plaintext http:// is blocked for non-loopback endpoints' }), 'insecure_http');
  assert.equal(classify({ ok: false, reason: 'insecure_http' }), 'insecure_http');
  assert.equal(classify({ ok: false, error: 'AI HTTP 500: internal error' }), 'generic');
  assert.equal(classify({ ok: false, error: 'HTTP 401: invalid api key' }), 'auth');
  assert.equal(classify({ ok: false, error: 'The operation was aborted' }), 'timeout');
  assert.equal(classify({ ok: false, error: 'The operation was aborted due to timeout' }), 'timeout');
  const packMatch = clientSrc.match(/const ZH_TW_PACK = ([\s\S]*?);\n  const CLIENT_I18N = (\{[\s\S]*?\n  \});/);
  assert.ok(packMatch, 'CLIENT_I18N block must be parseable');
  const packs = vm.runInNewContext(`(() => { const ZH_TW_PACK = ${packMatch[1]}; return ${packMatch[2]}; })()`);
  const hanRe = /[\u4e00-\u9fff]/;
  for (const loc of ['zh-CN', 'zh-TW', 'en', 'ja', 'ko', 'es', 'fr', 'de', 'tr']) {
    assert.equal(packs[loc].length, 27, `CLIENT_I18N[${loc}] must have 27 entries (0..26)`);
    assert.ok(packs[loc][25] && packs[loc][26], `CLIENT_I18N[${loc}] must define insecure_http error & badge text`);
    if (['en', 'es', 'fr', 'de', 'tr'].includes(loc)) {
      assert.equal(hanRe.test(packs[loc][25]) || hanRe.test(packs[loc][26]), false, `Non-CJK ${loc} must contain 0 Han chars`);
    }
  }
});

test('Thought stream always-thinking models use reasoning_effort=low directly/via 400 fallback & mid-stream TimeoutError is preserved', async (t) => {
  const prevRemoteOutbound = process.env.OBSIDIAN_PRISM_ALLOW_REMOTE_OUTBOUND;
  process.env.OBSIDIAN_PRISM_ALLOW_REMOTE_OUTBOUND = '1';
  t.after(() => {
    if (prevRemoteOutbound === undefined) delete process.env.OBSIDIAN_PRISM_ALLOW_REMOTE_OUTBOUND;
    else process.env.OBSIDIAN_PRISM_ALLOW_REMOTE_OUTBOUND = prevRemoteOutbound;
  });
  const fs = await import('node:fs');
  const http = await import('node:http');
  const os = await import('node:os');
  const { ThoughtTranslatorService, buildNoThinkingParams } = await import('../vendor/thought-translator/translator-service.mjs');
  const { fetchViaProxy } = await import('../sidecars/daemon/proxy-fetch-transport.mjs');

  // 1) GLM-5+ directly maps to reasoning_effort:'low', while GLM-4.x retains thinking.type='disabled'
  assert.deepEqual(buildNoThinkingParams('glm-5.3-flash', 'http://216.36.109.246/v1'), { reasoning_effort: 'low' });
  assert.deepEqual(buildNoThinkingParams('zhipu/glm-5', 'https://open.bigmodel.cn/api/paas/v4'), { reasoning_effort: 'low' });
  assert.deepEqual(buildNoThinkingParams('glm-4.5', 'https://open.bigmodel.cn/api/paas/v4'), { thinking: { type: 'disabled' } });

  // 2) Generic always-thinking model rejecting thinking.type='disabled' with 400 upgrades to reasoning_effort:'low' & caches it
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-always-think-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const sentBodies = [];
  const enc = new TextEncoder();
  const svc = new ThoughtTranslatorService({
    configDir: tmpDir,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body || '{}'));
      sentBodies.push(body);
      if (body.thinking?.type === 'disabled') {
        return new Response(
          JSON.stringify({ error: { message: '该模型始终思考，不支持关闭思考；请使用 low、high 或 max。', code: '1210' } }),
          { status: 400, headers: { 'content-type': 'application/json' } }
        );
      }
      if (body.reasoning_effort !== 'low') {
        throw new Error('Must NOT drop to unbounded thinking when upstream requested low/high/max effort');
      }
      if (body.stream) {
        const stream = new ReadableStream({
          start(c) {
            c.enqueue(enc.encode('data: {"choices":[{"delta":{"reasoning_content":"brief"}}]}\n\n'));
            c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"我先核对布局缓存。"}}]}\n\n'));
            c.enqueue(enc.encode('data: [DONE]\n\n'));
            c.close();
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: '[0] 核对缓存' }, finish_reason: 'stop' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  svc.saveConfig({
    activeProfileId: 'always-think',
    proxyMode: 'direct',
    profiles: [{
      id: 'always-think', name: 'Always Think', protocol: 'openai-compat',
      baseUrl: 'https://relay.example.com/v1', apiKey: 'sk-test-always-think-1234', model: 'deepseek-r2-thinking',
    }],
  });

  const partials = [];
  const r1 = await svc.translateAiStream('Check layout cache before rendering sidebar.', (p) => partials.push(p));
  assert.equal(r1.text, '我先核对布局缓存。');
  assert.equal(sentBodies.length, 2, 'First call upgrades 400 thinking.disabled -> reasoning_effort:low');
  assert.deepEqual(sentBodies[0].thinking, { type: 'disabled' });
  assert.equal(sentBodies[1].reasoning_effort, 'low');
  assert.equal(sentBodies[1].thinking, undefined);
  assert.equal(svc._thinkingParamOverrides.get('https://relay.example.com/v1|deepseek-r2-thinking')?.reasoning_effort, 'low');
  assert.equal(svc._noThinkRejectedKeys.has('https://relay.example.com/v1|deepseek-r2-thinking'), false);

  // Second call & non-stream requestChatCompletion reuse cached reasoning_effort:'low' directly in 1 request
  sentBodies.length = 0;
  const r2 = await svc.translateAiStream('Second thought block to translate.');
  assert.equal(r2.text, '我先核对布局缓存。');
  assert.equal(sentBodies.length, 1);
  assert.equal(sentBodies[0].reasoning_effort, 'low');

  sentBodies.length = 0;
  const batchRes = await svc.translateToolSummariesBatch({ items: ['Inspecting cache state'], mode: 'ai', force: true });
  assert.equal(batchRes.ok, true);
  assert.equal(sentBodies.length, 1);
  assert.equal(sentBodies[0].reasoning_effort, 'low');

  // 3) Mid-stream TimeoutError through proxy-fetch-transport preserves TimeoutError instead of generic AbortError
  const stallProxy = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"reasoning_content":"still thinking"}}]}\n\n');
    // Intentionally keep stream open to trigger mid-stream TimeoutError
  });
  await new Promise((resolve) => stallProxy.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => stallProxy.close(resolve)));
  const stallPort = stallProxy.address().port;

  const ctl = new AbortController();
  const timeoutTimer = setTimeout(() => {
    ctl.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
  }, 80);
  try {
    const res = await fetchViaProxy(
      'http://203.0.113.10/v1/chat/completions',
      { method: 'POST', body: '{}', signal: ctl.signal },
      { protocol: 'http:', hostname: '127.0.0.1', port: stallPort },
      { allowInsecureHttp: true, allowPrivateIp: false }
    );
    const reader = res.body.getReader();
    const first = await reader.read();
    assert.equal(first.done, false);
    await assert.rejects(() => reader.read(), (err) => err?.name === 'TimeoutError' && /timeout/i.test(String(err?.message || '')));
  } finally {
    clearTimeout(timeoutTimer);
  }
});

test('Ch9 hot-upgrade compat: probe & reuse detect old __agPrismSettingsExtBeta4 without isSettingButtonMatch, and ui-runtime preserves fallback active highlights', () => {
  const { PAGE_HEALTH_PROBE_EXPRESSION } = require('../src/channels/registry.cjs')
    ? { PAGE_HEALTH_PROBE_EXPRESSION: cdp.buildPageHealthProbeExpression() }
    : { PAGE_HEALTH_PROBE_EXPRESSION: cdp.buildPageHealthProbeExpression() };
  const ch9Expr = cdp.buildSettingsChannelExpression(null, { noDiskCache: true });
  const hashMatch = /const targetHash = "([^"]+)"/.exec(ch9Expr);
  assert.ok(hashMatch && hashMatch[1]);
  const ch9Hash = hashMatch[1];

  const { doc } = createMockDomEnv('dark');
  const dlg = doc.createElement('div');
  dlg.setAttribute('role', 'dialog');
  const pane = doc.createElement('div');
  pane.className = 'p-6';
  const h2 = doc.createElement('h2');
  h2.textContent = 'Appearance';
  pane.appendChild(h2);
  dlg.appendChild(pane);
  doc.body.appendChild(dlg);

  const probeSandbox = {
    document: doc,
    location: { href: 'vscode-file://vscode-app/index.html', protocol: 'vscode-file:', hostname: '' },
    __agPrismSettingsPanel: { __prismCodeHash: ch9Hash },
    __agCsLocales: { __isFullLocales: true },
    __agPrismSettingsExtBeta4: { sync() {}, formatSettingsSummary: () => 'Obsidian' }, // pre-beta.8 ext lacking isSettingButtonMatch
  };
  probeSandbox.window = probeSandbox;
  probeSandbox.globalThis = probeSandbox;
  const oldProbe = vm.runInNewContext(PAGE_HEALTH_PROBE_EXPRESSION, probeSandbox);
  assert.equal(oldProbe.hasSettingsPanel, false, 'Old Ch9 without ext.isSettingButtonMatch must report hasSettingsPanel=false');
  assert.equal(oldProbe.needsSettingsChannel, true, 'Open dialog with old Ch9 must request Ch9 hot-upgrade');

  // Even if __prismCodeHash matched, Ch9 expression must NOT reuse old ext without isSettingButtonMatch
  probeSandbox.setTimeout = setTimeout;
  probeSandbox.clearTimeout = clearTimeout;
  probeSandbox.console = console;
  probeSandbox.self = probeSandbox;
  probeSandbox.top = probeSandbox;
  const reloadRes = vm.runInNewContext(ch9Expr, probeSandbox);
  assert.equal(reloadRes.ok, true);
  assert.equal(reloadRes.reused, undefined, 'Must remount instead of reusing stale __agPrismSettingsExtBeta4');
  assert.equal(typeof probeSandbox.__agPrismSettingsExtBeta4?.isSettingButtonMatch, 'function');
  const upgradedProbe = vm.runInNewContext(PAGE_HEALTH_PROBE_EXPRESSION, probeSandbox);
  assert.equal(upgradedProbe.hasSettingsPanel, true);
  assert.equal(upgradedProbe.needsSettingsChannel, false);

  // ui-runtime ensureSettingsSection fallback: triggers request-settings-panel AND keeps active button highlights instead of returning false
  const calls = [];
  const rtEnv = createMockDomEnv('dark');
  const rtDlg = rtEnv.doc.createElement('div');
  rtDlg.setAttribute('role', 'dialog');
  const rtPane = rtEnv.doc.createElement('div');
  rtPane.className = 'p-6';
  const rtH2 = rtEnv.doc.createElement('h2');
  rtH2.textContent = 'Appearance';
  rtPane.appendChild(rtH2);
  rtDlg.appendChild(rtPane);
  rtEnv.doc.body.appendChild(rtDlg);

  let receivedCtx = null;
  const rtTimers = new Set();
  const rtSb = {
    document: rtEnv.doc,
    location: { href: 'https://127.0.0.1:42000/', pathname: '/' },
    navigator: { language: 'en-US', languages: ['en-US'] },
    innerWidth: 1200,
    innerHeight: 800,
    devicePixelRatio: 1,
    addEventListener() {},
    removeEventListener() {},
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', getPropertyValue: () => '' }),
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } },
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    setTimeout: (fn, ms) => { const id = setTimeout(fn, ms); rtTimers.add(id); return id; },
    clearTimeout: (id) => { rtTimers.delete(id); clearTimeout(id); },
    setInterval: () => 1,
    clearInterval: () => {},
    performance: { now: () => Date.now() },
    [cdp.SETTING_BINDING]: (p) => calls.push(JSON.parse(p)),
    __agCsLocales: { __isFullLocales: true, getUiStrings: (l) => i18nLocales.getUiStrings(l) },
    __agPrismSettingsPanel: {
      mountOrSyncSettingsSection(ctx) { receivedCtx = ctx; },
    },
    __agPrismSettingsExtBeta4: { formatSettingsSummary: () => 'Obsidian' },
  };
  rtSb.window = rtSb;
  rtSb.globalThis = rtSb;
  rtSb.self = rtSb;
  rtSb.top = rtSb;
  vm.runInNewContext(cdp.buildInjectExpression({ ...cdp.DEFAULT_CONFIG, language: 'en', palette: 'warm' }), rtSb);
  assert.ok(receivedCtx, 'ensureSettingsSection must still invoke mountOrSyncSettingsSection');
  assert.ok(calls.some((c) => c && c.action === 'request-settings-panel'), 'Missing ext methods must request fresh Ch9');
  assert.equal(receivedCtx.isSettingButtonMatch, undefined, 'Fallback must pass undefined so settings-panel uses JSON.parse(valJson) === cur');
  assert.equal(receivedCtx.resolveSettingRowActiveValue('palette', 'en'), 'warm');
  rtSb.__agPrism?.destroy?.();
  for (const id of rtTimers) clearTimeout(id);
});
