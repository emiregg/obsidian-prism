// Obsidian Prism — Omni Native Browser Router, Context Menu & Streaming Workbench Client (Ch2)

(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  const W = root || (typeof window !== 'undefined' ? window : globalThis);
  if (W && W.document && !W.__agPrismOmniDisableAutoBoot) {
    try {
      W.__agPrismOmni?.destroy?.();
    } catch (_) {}
    const instance = api.createOmniClient({ window: W, document: W.document });
    W.__agPrismOmni = instance;
    if (typeof globalThis !== 'undefined') {
      globalThis.__agPrismOmni = instance;
    }
    const initCfg = W.__agPrism?.getState?.()?.cfg || W.__agPrismOmniBootCfg || null;
    const initMeta = W.__agPrismOmniServerMeta || null;
    instance.sync(initCfg, initMeta);
  }
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  const VERSION = '1.0.9-beta.9';
  const STYLE_EL_ID = 'ag-prism-omni-css';
  const HL_URL_NAME = 'ag-omni-url';
  const HL_PATH_NAME = 'ag-omni-path';
  const GUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
  const REMOTE_AUTH_RE = /^(?:ssh-remote|wsl|dev-container|attached-container|tunnel|codespaces|remote)(?:\+|$|:)/i;
  const REMOTE_URL_RE = /(?:^|[?&#])(?:remoteAuthority|vscodeRemoteAuthority)=([^&#]+)|(?:vscode-remote:|ssh-remote\+|dev-container\+)/i;
  const REMOTE_TITLE_RE = /\[(?:SSH|WSL|Dev Container|Tunnel|Codespaces)(?::|\]|\s)/i;
  function detectRemoteAuthority(win, doc) {
    const w = win || (typeof window !== 'undefined' ? window : null);
    const d = doc || w?.document || null;
    const direct = String(w?.__agPrismRemoteAuthority || '').trim();
    if (direct) return direct;
    const scopeAttr = String(d?.documentElement?.getAttribute?.('data-ag-prism-scope') || '').trim();
    if (/^(?:ssh|remote|wsl|dev-container):/i.test(scopeAttr)) return scopeAttr;
    try {
      const loc = w?.location;
      const href = decodeURIComponent(String((loc?.href || '') + (loc?.search || '')));
      const m = href.match(REMOTE_URL_RE);
      if (m) return m[1] || m[0];
      if (REMOTE_AUTH_RE.test(String(loc?.host || loc?.hostname || ''))) return loc.host || loc.hostname;
    } catch (_) {
      const m = String((w?.location?.href || '') + (w?.location?.search || '')).match(REMOTE_URL_RE);
      if (m) return m[1] || m[0];
    }
    const tm = String(d?.title || '').match(REMOTE_TITLE_RE);
    return tm ? tm[0].replace(/^\[|[\]:\s]+$/g, '') : '';
  }
  const isRemoteWindow = (win, doc) => Boolean(detectRemoteAuthority(win, doc));

  const LANG_INDEX = { 'zh-CN': 0, 'zh-TW': 1, en: 2, ja: 3, ko: 4, es: 5, fr: 6, de: 7, tr: 8 };
  const FALLBACK_ROWS = {
    omniOpenBuiltin: ['在右侧面板打开', '在右側面板開啟', 'Open in Side Pane', '右パネルで開く', '오른쪽 패널에서 열기', 'Abrir en panel lateral', 'Ouvrir dans le panneau latéral', 'Im Seitenbereich öffnen', 'Yan panelde aç'],
    omniOpenPreview: ['在右侧检视台预览', '在右側檢視台預覽', 'Preview in Workbench', 'ワークベンチでプレビュー', '워크벤치에서 미리보기', 'Previsualizar en Workbench', 'Aperçu dans Workbench', 'In Workbench vorschauen', 'Çalışma alanında önizle'],
    omniOpenExternal: ['使用系统默认程序打开', '使用系統預設程式開啟', 'Open in Default App', '既定のアプリで開く', '기본 앱으로 열기', 'Abrir en app predeterminada', 'Ouvrir avec l’app par défaut', 'In Standard-App öffnen', 'Varsayılan uygulamada aç'],
    omniOpenBrowser: ['在系统浏览器中打开', '在系統瀏覽器中開啟', 'Open in System Browser', '標準ブラウザで開く', '시스템 브라우저에서 열기', 'Abrir en el navegador', 'Ouvrir dans le navigateur', 'Im Systembrowser öffnen', 'Sistem tarayıcısında aç'],
    omniRevealFolder: ['在文件夹中显示', '在資料夾中顯示', 'Reveal in Folder', 'フォルダに表示', '폴더에서 보기', 'Mostrar en carpeta', 'Afficher dans le dossier', 'Im Ordner anzeigen', 'Klasörde göster'],
    omniInsertMention: ['作为 @引用 填入输入框', '作為 @引用 填入輸入框', 'Insert as @Mention', '@参照として入力欄へ挿入', '@멘션으로 입력창에 삽입', 'Insertar como @mención', 'Insérer comme @mention', 'Als @Erwähnung einfügen', '@Bahsetme olarak ekle'],
    omniCopyLink: ['复制链接地址', '複製連結位址', 'Copy Link URL', 'リンクURLをコピー', '링크 URL 복사', 'Copiar enlace', 'Copier le lien', 'Link-URL kopieren', 'Bağlantı adresini kopyala'],
    omniCopyAbsPath: ['复制绝对路径', '複製絕對路徑', 'Copy Absolute Path', '絶対パスをコピー', '절대 경로 복사', 'Copiar ruta absoluta', 'Copier le chemin absolu', 'Absoluten Pfad kopieren', 'Mutlak yolu kopyala'],
    omniCopyRelPath: ['复制相对路径', '複製相對路徑', 'Copy Relative Path', '相対パスをコピー', '상대 경로 복사', 'Copiar ruta relativa', 'Copier le chemin relatif', 'Relativen Pfad kopieren', 'Göreli yolu kopyala'],
    omniCopyText: ['复制文本', '複製文字', 'Copy Text', 'テキストをコピー', '텍스트 복사', 'Copiar texto', 'Copier le texte', 'Text kopieren', 'Metni kopyala'],
    omniZoomDiagram: ['放大查看图表', '放大檢視圖表', 'Zoom Diagram', '図を拡大表示', '다이어그램 확대', 'Ampliar diagrama', 'Agrandir le diagramme', 'Diagramm vergrößern', 'Diyagramı yakınlaştır'],
    omniViewWorkbench: ['检视台视图', '檢視台檢視', 'Workbench View', 'プレビュー表示', '워크벤치 보기', 'Vista Workbench', 'Vue Workbench', 'Workbench-Ansicht', 'Çalışma alanı görünümü'],
    omniViewRaw: ['原始视图', '原始檢視', 'Raw View', 'ソース表示', '원본 보기', 'Vista sin formato', 'Vue brute', 'Rohansicht', 'Ham görünüm'],
    omniViewPreview: ['预览', '預覽', 'Preview', 'プレビュー', '미리보기', 'Vista previa', 'Aperçu', 'Vorschau', 'Önizleme'],
    omniViewSource: ['源码', '原始碼', 'Source', 'ソース', '소스', 'Código fuente', 'Code source', 'Quelltext', 'Kaynak'],
    omniSandboxIsolated: ['沙盒隔离', '沙盒隔離', 'Sandbox Isolated', 'サンドボックス隔離', '샌드박스 격리', 'Aislado en sandbox', 'Isolé en sandbox', 'Sandbox-isoliert', 'Yalıtılmış sandbox'],
    omniCopied: ['已复制', '已複製', 'Copied', 'コピー済', '복사됨', 'Copiado', 'Copié', 'Kopiert', 'Kopyalandı'],
    omniMermaidDiagram: ['Mermaid 图表', 'Mermaid 圖表', 'Mermaid Diagram', 'Mermaid 図', 'Mermaid 다이어그램', 'Diagrama Mermaid', 'Diagramme Mermaid', 'Mermaid-Diagramm', 'Mermaid Diyagramı'],
    omniMermaidSvg: ['Mermaid SVG 图表', 'Mermaid SVG 圖表', 'Mermaid SVG', 'Mermaid SVG', 'Mermaid SVG', 'Mermaid SVG', 'Mermaid SVG', 'Mermaid SVG', 'Mermaid SVG'],
    omniHintClick: ['单击', '單擊', 'Click', 'クリック', '클릭', 'Clic', 'Clic', 'Klick', 'Tıkla'],
    omniHintCtrlClick: ['Ctrl+单击', 'Ctrl+單擊', 'Ctrl+Click', 'Ctrl+クリック', 'Ctrl+클릭', 'Ctrl+Clic', 'Ctrl+Clic', 'Strg+Klick', 'Ctrl+Tıkla'],
    omniLargeAutoPreviewSkipped: [
      '文件较大 (>128KB)，已跳过自动预览',
      '檔案較大 (>128KB)，已略過自動預覽',
      'Large file (>128KB), auto-preview skipped',
      '大きなファイル (>128KB) のため自動プレビューを省略',
      '대용량 파일 (>128KB), 자동 미리보기 건너뜀',
      'Archivo grande (>128KB), vista previa omitida',
      'Fichier volumineux (>128KB), aperçu auto ignoré',
      'Große Datei (>128KB), Auto-Vorschau übersprungen',
      'Büyük dosya (>128KB), otomatik önizleme atlandı',
    ],
  };

  const AUTO_PREVIEW_MAX_BYTES = 128 * 1024;
  const SHALLOW_SKIP_TAGS = new Set(['PRE', 'CODE', 'TEXTAREA', 'SCRIPT', 'STYLE']);

  const PREVIEW_KIND_BY_EXT = {
    mp4: 'video', webm: 'video', mov: 'video', m4v: 'video', mkv: 'video', ogv: 'video',
    mp3: 'audio', wav: 'audio', ogg: 'audio', flac: 'audio', m4a: 'audio', aac: 'audio', opus: 'audio',
    svg: 'svg', png: 'image', jpg: 'image', jpeg: 'image', webp: 'image', gif: 'image', avif: 'image', bmp: 'image', ico: 'image',
    html: 'html', htm: 'html', pdf: 'pdf',
    csv: 'table', tsv: 'table', jsonl: 'table', ndjson: 'table',
    ttf: 'font', otf: 'font', woff: 'font', woff2: 'font',
    mmd: 'mermaid', mermaid: 'mermaid',
  };

  const AUX_SWITCHABLE_EXTS = new Set(Object.keys(PREVIEW_KIND_BY_EXT));
  const AUTO_PREVIEW_EXTS = new Set(['html', 'htm', 'svg']);

  const KNOWN_FILE_EXTS = new Set([
    ...AUX_SWITCHABLE_EXTS,
    'js', 'mjs', 'cjs', 'jsx', 'ts', 'mts', 'cts', 'tsx',
    'json', 'jsonc', 'yaml', 'yml', 'toml', 'ini', 'env', 'conf',
    'md', 'mdx', 'txt', 'log', 'rst', 'css', 'scss', 'less', 'vue', 'svelte',
    'py', 'rb', 'go', 'rs', 'java', 'kt', 'swift', 'c', 'h', 'cpp', 'hpp', 'cs', 'php', 'lua',
    'sh', 'bash', 'zsh', 'ps1', 'bat', 'cmd', 'sql', 'graphql', 'proto', 'xml', 'lock', 'dockerfile',
  ]);

  const SKIP_WALK_TAGS = new Set([
    'PRE', 'CODE', 'A', 'BUTTON', 'SCRIPT', 'STYLE', 'TEXTAREA',
    'INPUT', 'SELECT', 'OPTION', 'SVG', 'NOSCRIPT', 'IFRAME', 'CANVAS',
  ]);

  const SCAN_CONTAINER_SELECTOR = [
    '[data-testid="planner-response-text"]',
    '[data-testid="agent-response"]',
    '[data-testid="artifact-view"]',
    '[data-testid="background-task-command"]',
    '[data-testid="terminal-output"]',
    '.markdown-body',
    '[data-omni-scan="true"]',
  ].join(', ');

  const STATIC_EXCLUDED_SELECTOR = [
    'pre', 'code', 'a', 'button', 'svg',
    '[contenteditable="true"]',
    '[data-testid="agent-input-box"]',
    '[data-testid="entity-pill"]',
    '.inline-pill',
    '.code-block',
    '.ag-prism-thought-overlay',
    '.ag-prism-thought-chunk',
  '.ag-omni-autolink','.ag-omni-menu','.ag-omni-aux-bar','[data-agy-hans-ui]','#agy-theme-switcher','#agy-theme-menu','#antigravity-quota-widget','#antigravity-translation-audit','#ag-usage-monitor-capsule','#ag-usage-monitor-portal',
  ].join(', ');
  const STREAMING_EXCLUDED_SELECTOR = '[data-ag-cs-spark-streaming="1"], [data-ag-cs-thought-streaming="1"]';
  const EXCLUDED_ANCESTOR_SELECTOR = `${STATIC_EXCLUDED_SELECTOR}, ${STREAMING_EXCLUDED_SELECTOR}`;

  const FILE_PILL_SELECTOR = [
    '[data-testid="entity-pill"]',
    '.inline-pill',
    '.ag-prism-thought-file-pill',
    'a[href^="file:"]',
    'a[href^="vscode-file:"]',
    'a[href^="antigravity-ide://file"]',
    '[data-testid="attached-context-pill"]',
    '[data-testid="user-message-document-chip"]',
    '[data-testid="artifact-card"]',
    '[data-testid="bubble-artifact-card"]',
    '[data-testid="artifact-row"]',
  ].join(', ');

  const AUX_FILE_VIEW_SELECTOR = [
    '[data-testid="binary-file-no-preview"]',
    '[data-testid="artifact-pdf-no-preview"]',
    '[data-omni-aux-error]',
    '[data-omni-aux-file]',
  ].join(', ');

  const HOST_AUX_ERROR_RE =
    /exceeds the \d+\s*MB display limit|Failed to read file content|Preview is not available for this file type|Unable to display/i;

  const BARE_TOKEN_RE = new RegExp(
    [
      '(https?:\\/\\/[^\\s<>"\'`\\]]+)',
      '\\b(localhost:\\d{2,5}(?:\\/[^\\s<>"\'`\\]]*)?)',
      '\\b([A-Za-z]:[\\\\/](?:[^\\\\/\\s<>"\'|?*:\\r\\n]+[\\\\/])*[^\\\\/\\s<>"\'|?*:\\r\\n]+\\.[A-Za-z0-9]{1,8}(?:#L\\d+(?:-L?\\d+)?|:\\d+(?::\\d+)?)?)',
      '(?<![A-Za-z0-9_@:/.-])((?:\\.{1,2}\\/|~\\/|\\/(?![\\/\\s])|[A-Za-z0-9_.-]+\\/)(?:[A-Za-z0-9_.-]+\\/)*[A-Za-z0-9_.-]+\\.[A-Za-z0-9]{1,8}(?:#L\\d+(?:-L?\\d+)?|:\\d+(?::\\d+)?)?)',
    ].join('|'),
    'g'
  );

  const TRAILING_PUNCT_RE = /[.,;:!?。，；：！？、）】》"'`]+$/;

  function shortStableHash(input) {
    const str = String(input || '');
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(36).padStart(7, '0');
  }

  const LANG_RULES = [
    [/^(?:zh-(?:tw|hk|mo|hant)|tw|hant)$/, 'zh-TW'],
    [/^zh\b/, 'zh-CN'],
    [/^(?:ja|jp)\b|^japanese$/, 'ja'],
    [/^(?:ko|kr)\b|^korean$/, 'ko'],
    [/^es\b|^spanish$/, 'es'],
    [/^fr\b|^french$/, 'fr'],
    [/^de\b|^german$/, 'de'],
    [/^tr\b|^turkish$|^türkçe$|^turkce$/, 'tr'],
    [/^en\b|^english$/, 'en'],
  ];

  function normalizeLangCode(raw) {
    const s = String(raw || '').trim().toLowerCase().replace(/_/g, '-');
    if (!s || s === 'auto') return '';
    if (s === 'yue' || s.startsWith('yue-') || s === 'zh-yue' || s.includes('cantonese')) return 'zh-CN';
    for (let i = 0; i < LANG_RULES.length; i++) {
      if (LANG_RULES[i][0].test(s)) return LANG_RULES[i][1];
    }
    return '';
  }

  function splitPathAndLineRange(rawInput) {
    let str = String(rawInput || '').trim();
    if (!str) return { pathPart: '', lineStart: null, lineEnd: null };
    let lineStart = null;
    let lineEnd = null;
    const hashMatch = /#L(\d+)(?:-L?(\d+))?$/i.exec(str);
    if (hashMatch) {
      lineStart = parseInt(hashMatch[1], 10);
      lineEnd = hashMatch[2] ? parseInt(hashMatch[2], 10) : null;
      str = str.slice(0, hashMatch.index);
    } else {
      const colonMatch = /:(\d+)(?:(?:-(\d+))|(?::\d+))?$/.exec(str);
      if (colonMatch && colonMatch.index > 2) {
        lineStart = parseInt(colonMatch[1], 10);
        lineEnd = colonMatch[2] ? parseInt(colonMatch[2], 10) : null;
        str = str.slice(0, colonMatch.index);
      }
    }
    return { pathPart: str, lineStart, lineEnd };
  }

  function parseFileUriToPath(rawUriOrPath) {
    const input = String(rawUriOrPath || '').trim();
    if (!input) return { filePath: '', lineStart: null, lineEnd: null };
    let cleaned = input;
    if (/^antigravity-ide:\/\/file/i.test(cleaned)) {
      cleaned = 'file://' + cleaned.replace(/^antigravity-ide:\/\/file/i, '');
    } else if (/^vscode-file:\/\/vscode-app/i.test(cleaned)) {
      cleaned = 'file://' + cleaned.replace(/^vscode-file:\/\/vscode-app/i, '');
    }
    const { pathPart: preSplit, lineStart: preStart, lineEnd: preEnd } = splitPathAndLineRange(cleaned);
    let pathStr = preSplit;
    if (/^file:\/\//i.test(pathStr)) {
      let rest = pathStr.replace(/^file:\/\//i, '');
      if (/^localhost\//i.test(rest)) rest = rest.slice('localhost'.length);
      try { rest = decodeURIComponent(rest); } catch (_) {}
      if (/^\/[A-Za-z]:[\\/]/.test(rest)) {
        rest = rest.slice(1).replace(/\//g, '\\');
      } else if (/^[A-Za-z]:[\\/]/.test(rest)) {
        rest = rest.replace(/\//g, '\\');
      }
      pathStr = rest;
    } else {
      try {
        if (/%[0-9A-Fa-f]{2}/.test(pathStr)) pathStr = decodeURIComponent(pathStr);
      } catch (_) {}
    }
    const post = splitPathAndLineRange(pathStr);
    return {
      filePath: post.pathPart || pathStr,
      lineStart: preStart || post.lineStart || null,
      lineEnd: preEnd || post.lineEnd || null,
    };
  }

  function getFileExt(filePath) {
    const { pathPart } = splitPathAndLineRange(filePath);
    const clean = String(pathPart || '').split(/[?#]/)[0];
    const base = clean.split(/[\\/]/).pop() || '';
    const dot = base.lastIndexOf('.');
    if (dot <= 0 || dot === base.length - 1) {
      return base.toLowerCase() === 'dockerfile' ? 'dockerfile' : '';
    }
    return base.slice(dot + 1).toLowerCase();
  }

  function getBaseName(filePath) {
    const { pathPart } = splitPathAndLineRange(filePath);
    const clean = String(pathPart || '').replace(/[\\/]+$/, '');
    const parts = clean.split(/[\\/]/);
    return parts[parts.length - 1] || clean;
  }

  function detectPreviewKind(filePath, explicitKind) {
    if (explicitKind && explicitKind !== 'auto') return explicitKind;
    return PREVIEW_KIND_BY_EXT[getFileExt(filePath)] || 'auto';
  }

  function normalizeSlashes(p) {
    return String(p || '').replace(/\\/g, '/').replace(/\/+/g, '/');
  }

  function computeRelativePath(absOrRawPath, workspaceRoot) {
    const raw = String(absOrRawPath || '').trim();
    if (!raw) return '';
    const { pathPart, lineStart, lineEnd } = splitPathAndLineRange(raw);
    const suffix = lineStart ? (lineEnd ? `#L${lineStart}-L${lineEnd}` : `#L${lineStart}`) : '';
    const normFile = normalizeSlashes(pathPart);
    if (!workspaceRoot) return normFile + suffix;
    const normRoot = normalizeSlashes(parseFileUriToPath(workspaceRoot).filePath).replace(/\/$/, '');
    if (!normRoot) return normFile + suffix;
    const isWinPath = /^[A-Za-z]:\//.test(normFile) || /^[A-Za-z]:\//.test(normRoot);
    const cmpFile = isWinPath ? normFile.toLowerCase() : normFile;
    const cmpRoot = isWinPath ? normRoot.toLowerCase() : normRoot;
    if (cmpFile === cmpRoot) return '.' + suffix;
    if (cmpFile.startsWith(cmpRoot + '/')) return normFile.slice(normRoot.length + 1) + suffix;
    return normFile + suffix;
  }

  function isHttpUrl(str) {
    return /^https?:\/\/[^\s]+$/i.test(String(str || '').trim());
  }

  function toFileUri(filePath) {
    const p = String(filePath || '').trim();
    if (!p) return '';
    if (/^file:\/\//i.test(p)) return p;
    const norm = normalizeSlashes(p);
    if (/^[A-Za-z]:\//.test(norm)) return 'file:///' + encodeURI(norm);
    if (norm.startsWith('/')) return 'file://' + encodeURI(norm);
    return '';
  }

  function mayContainBareToken(raw) {
    if (!raw || raw.length < 4 || raw.length > 32000) return false;
    const hasSlash = raw.indexOf('/') >= 0;
    const hasDot = raw.indexOf('.') >= 0;
    if (!hasSlash && !hasDot && raw.indexOf('\\') < 0 && raw.indexOf('localhost:') < 0) return false;
    if (hasSlash && (raw.indexOf('http://') >= 0 || raw.indexOf('https://') >= 0)) return true;
    if (raw.indexOf('localhost:') >= 0) return true;
    if (!hasDot || (!hasSlash && raw.indexOf('\\') < 0)) return false;
    for (let i = raw.indexOf('.'); i >= 0; i = raw.indexOf('.', i + 1)) {
      const next = i + 1 < raw.length ? raw.charCodeAt(i + 1) : 0;
      if ((next >= 65 && next <= 90) || (next >= 97 && next <= 122) || (next >= 48 && next <= 57)) return true;
    }
    return false;
  }

  function tokenizeBareText(text) {
    const raw = String(text || '');
    if (!mayContainBareToken(raw)) return null;

    BARE_TOKEN_RE.lastIndex = 0;
    const tokens = [];
    let lastIdx = 0;
    let match;

    while ((match = BARE_TOKEN_RE.exec(raw)) !== null) {
      const fullMatch = match[0];
      const matchStart = match.index;
      let candidate = fullMatch;
      let trailing = '';

      while (candidate.length > 0) {
        const punct = TRAILING_PUNCT_RE.exec(candidate);
        if (punct) {
          trailing = punct[0] + trailing;
          candidate = candidate.slice(0, -punct[0].length);
          continue;
        }
        if (candidate.endsWith(')')) {
          const opens = (candidate.match(/\(/g) || []).length;
          const closes = (candidate.match(/\)/g) || []).length;
          if (closes > opens) {
            trailing = ')' + trailing;
            candidate = candidate.slice(0, -1);
            continue;
          }
        }
        break;
      }

      let kind = '';
      let url = '';
      let filePath = '';
      let lineStart = null;
      let lineEnd = null;

      if (match[1]) {
        if (isHttpUrl(candidate)) {
          kind = 'url';
          url = candidate;
        }
      } else if (match[2]) {
        kind = 'url';
        url = 'http://' + candidate;
      } else if (match[3] || match[4]) {
        const parsed = splitPathAndLineRange(candidate);
        const ext = getFileExt(parsed.pathPart);
        if (ext && KNOWN_FILE_EXTS.has(ext) && !/^https?:/i.test(candidate)) {
          kind = 'file';
          filePath = parsed.pathPart;
          lineStart = parsed.lineStart;
          lineEnd = parsed.lineEnd;
        }
      }

      if (!kind) continue;

      if (matchStart > lastIdx) {
        tokens.push({ type: 'text', value: raw.slice(lastIdx, matchStart), start: lastIdx, end: matchStart });
      }
      tokens.push({
        type: kind,
        display: candidate,
        url,
        filePath,
        lineStart,
        lineEnd,
        start: matchStart,
        end: matchStart + candidate.length,
      });
      lastIdx = matchStart + candidate.length;
      if (trailing) {
        tokens.push({ type: 'text', value: trailing, start: lastIdx, end: lastIdx + trailing.length });
        lastIdx += trailing.length;
      }
    }

    if (tokens.length === 0) return null;
    if (lastIdx < raw.length) {
      tokens.push({ type: 'text', value: raw.slice(lastIdx), start: lastIdx, end: raw.length });
    }
    return tokens;
  }

  function isPathLike(s) {
    return typeof s === 'string' && (s.startsWith('file://') || /^[A-Za-z]:[\\/]/.test(s) || s.startsWith('/'));
  }

  function firstAttr(el, names) {
    if (!el || typeof el.getAttribute !== 'function') return '';
    for (let i = 0; i < names.length; i++) {
      const v = el.getAttribute(names[i]);
      if (v) return v;
    }
    return '';
  }

  function parseByteSize(val) {
    if (val === null || val === undefined || val === '') return null;
    const n = typeof val === 'number' ? val : Number(val);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }

  function readFiberFileHint(el, maxDepth = 20) {
    if (!el || typeof el !== 'object') return '';
    try {
      const fk = Object.keys(el).find((k) => k.startsWith('__reactFiber') || k.startsWith('__reactProps'));
      let cur = fk ? el[fk] : null;
      for (let depth = 0; depth < maxDepth && cur; depth++, cur = cur.return) {
        if (isPathLike(cur.key)) return cur.key;
        const p = cur.memoizedProps || (depth === 0 ? cur : null);
        if (!p || typeof p !== 'object') continue;
        const direct =
          p.fileUri || p.uri || p.filePath || p.absoluteUri || p.href ||
          p['data-uri'] || p['data-active-file-uri'] || p['data-file-uri'];
        if (typeof direct === 'string' && (direct.startsWith('file://') || /[\\/]/.test(direct))) return direct;
        const parsedObj = p.parsedUri || p.resource;
        const objPath = parsedObj && typeof parsedObj === 'object' ? (parsedObj.fsPath || parsedObj.path || '') : '';
        if (typeof objPath === 'string' && (objPath.startsWith('file://') || /[\\/]/.test(objPath))) return objPath;
        if (Array.isArray(p.artifactUris) && typeof p.artifactUris[0] === 'string') return p.artifactUris[0];
        if (isPathLike(p.title)) return p.title;
      }
    } catch (_) {}
    return '';
  }

  function readFiberSizeHint(el, maxDepth = 20) {
    if (!el || typeof el !== 'object') return null;
    try {
      const fk = Object.keys(el).find((k) => k.startsWith('__reactFiber') || k.startsWith('__reactProps'));
      let cur = fk ? el[fk] : null;
      for (let depth = 0; depth < maxDepth && cur; depth++, cur = cur.return) {
        const p = cur.memoizedProps || (depth === 0 ? cur : null);
        if (!p || typeof p !== 'object') continue;
        const raw = p.size ?? p.fileSize ?? p.byteLength ?? p.file?.size ?? p.stat?.size ?? p.meta?.size;
        const parsed = parseByteSize(raw);
        if (parsed !== null) return parsed;
      }
    } catch (_) {}
    return null;
  }

  function isShallowErrorSkipEl(el) {
    if (!el || el.nodeType !== 1) return true;
    if (SHALLOW_SKIP_TAGS.has(el.tagName)) return true;
    if (el.getAttribute?.('data-testid') === 'commentable-content') return true;
    if (el.classList?.contains?.('monaco-editor')) return true;
    if (el.hasAttribute?.('data-ag-prism-omni-owned')) return true;
    return false;
  }

  function matchesShallowHostError(root) {
    if (!root || root.nodeType !== 1 || isShallowErrorSkipEl(root)) return false;
    if ((root.childElementCount ?? root.children?.length ?? 0) > 12) return false;
    const queue = [root];
    let elCount = 0;
    let totalChars = 0;
    const parts = [];
    for (let head = 0; head < queue.length; head++) {
      const el = queue[head];
      if (el !== root) {
        if (isShallowErrorSkipEl(el)) continue;
        if ((el.childElementCount ?? el.children?.length ?? 0) > 12) return false;
      }
      if (++elCount > 12) return false;
      const kids = el.childNodes;
      if (!kids) continue;
      for (let i = 0; i < kids.length; i++) {
        const ch = kids[i];
        if (!ch) continue;
        if (ch.nodeType === 3) {
          const v = ch.nodeValue;
          if (!v) continue;
          if (v.length > 4096) return false;
          totalChars += v.length;
          if (totalChars > 4096) return false;
          parts.push(v);
        } else if (ch.nodeType === 1 && !isShallowErrorSkipEl(ch)) {
          if (queue.length >= 12) return false;
          queue.push(ch);
        }
      }
    }
    return totalChars > 0 && HOST_AUX_ERROR_RE.test(parts.join(' '));
  }

  function findClosest(el, selector) {
    let cur = el && el.nodeType === 1 ? el : el && el.parentElement ? el.parentElement : null;
    while (cur && cur.nodeType === 1) {
      if (typeof cur.matches === 'function' && cur.matches(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  const MERMAID_ROLE_RE = /flowchart|sequence|diagram|state|gantt|class|er/;
  function isMermaidContainer(el) {
    if (!el || el.nodeType !== 1) return false;
    const tid = String(el.getAttribute?.('data-testid') || '').toLowerCase();
    const cls = String(el.className || '').toLowerCase();
    if (tid.includes('mermaid') || /\bmermaid\b/.test(cls)) return Boolean(el.querySelector?.('svg') || el.tagName === 'SVG');
    if (el.tagName !== 'SVG') return false;
    const id = String(el.getAttribute?.('id') || '').toLowerCase();
    const roleDesc = String(el.getAttribute?.('aria-roledescription') || '').toLowerCase();
    return id.startsWith('mermaid') || MERMAID_ROLE_RE.test(roleDesc);
  }

  function findMermaidTarget(startEl) {
    let cur = startEl && startEl.nodeType === 1 ? startEl : startEl?.parentElement;
    for (let i = 0; i < 8 && cur && cur.nodeType === 1; i++, cur = cur.parentElement) {
      if (cur.hasAttribute?.('data-omni-mermaid-box')) return cur;
      if (isMermaidContainer(cur)) return cur.tagName === 'SVG' && cur.parentElement ? cur.parentElement : cur;
    }
    return null;
  }

  function extractTargetMeta(startNode, defaultMermaidLabel = 'Mermaid Diagram') {
    const el = startNode && startNode.nodeType === 1 ? startNode : startNode?.parentElement;
    if (!el || findClosest(el, '.ag-omni-menu')) return null;

    const autoSpan = findClosest(el, '.ag-omni-autolink');
    if (autoSpan) {
      const autoUrl = autoSpan.getAttribute('data-omni-url');
      if (autoUrl) return { kind: 'url', url: autoUrl, text: (autoSpan.textContent || '').trim(), element: autoSpan };
      const autoPath = autoSpan.getAttribute('data-omni-path');
      if (autoPath) {
        const ls = parseInt(autoSpan.getAttribute('data-omni-line-start') || '', 10);
        const le = parseInt(autoSpan.getAttribute('data-omni-line-end') || '', 10);
        return {
          kind: 'file', filePath: autoPath,
          lineStart: Number.isFinite(ls) ? ls : null, lineEnd: Number.isFinite(le) ? le : null,
          text: (autoSpan.textContent || '').trim(), element: autoSpan,
        };
      }
    }

    const pillEl = findClosest(el, FILE_PILL_SELECTOR);
    if (pillEl) {
      let rawRef = firstAttr(pillEl, ['data-uri', 'data-file-uri', 'data-file-path', 'href']);
      if (!rawRef || rawRef === '#') {
        const t = pillEl.getAttribute?.('title') || '';
        if (isPathLike(t) || /[\\/]/.test(t)) rawRef = t;
      }
      if (!rawRef) {
        const nested = pillEl.querySelector?.('[data-uri], a[href^="file:"], [title]');
        rawRef = firstAttr(nested, ['data-uri', 'href', 'title']);
      }
      if (!rawRef) rawRef = readFiberFileHint(pillEl);
      if (rawRef && !/^https?:\/\//i.test(rawRef)) {
        const parsed = parseFileUriToPath(rawRef);
        let { lineStart, lineEnd } = parsed;
        const labelText = (pillEl.textContent || '').trim();
        if (!lineStart && labelText) {
          const lr = splitPathAndLineRange(labelText);
          if (lr.lineStart) { lineStart = lr.lineStart; lineEnd = lr.lineEnd; }
        }
        if (parsed.filePath) {
          return {
            kind: 'file', filePath: parsed.filePath,
            rawUri: rawRef.startsWith('file://') ? rawRef : toFileUri(parsed.filePath),
            lineStart, lineEnd, text: labelText || getBaseName(parsed.filePath), element: pillEl,
          };
        }
      }
    }

    const anchor = findClosest(el, 'a[href]');
    if (anchor) {
      const href = String(anchor.getAttribute('href') || '').trim();
      if (isHttpUrl(href)) {
        return findClosest(anchor, '.ag-prism-thought-overlay')
          ? { kind: 'url', url: href, text: (anchor.textContent || '').trim(), element: anchor }
          : null;
      }
      if (/^(?:file|vscode-file|antigravity-ide):/i.test(href)) {
        const p = parseFileUriToPath(href);
        if (p.filePath) {
          return {
            kind: 'file', filePath: p.filePath, rawUri: href,
            lineStart: p.lineStart, lineEnd: p.lineEnd,
            text: (anchor.textContent || '').trim() || getBaseName(p.filePath), element: anchor,
          };
        }
      }
    }

    const thoughtCode = findClosest(el, 'code.ag-prism-thought-code');
    if (thoughtCode) {
      const rawCode = (thoughtCode.textContent || '').trim().replace(/^@/, '');
      if (isHttpUrl(rawCode)) return { kind: 'url', url: rawCode, text: rawCode, element: thoughtCode };
      if (/^localhost:\d{2,5}(?:\/[^\s]*)?$/i.test(rawCode)) return { kind: 'url', url: 'http://' + rawCode, text: rawCode, element: thoughtCode };
      if (!/\s/.test(rawCode)) {
        const p = parseFileUriToPath(rawCode);
        const ext = getFileExt(p.filePath);
        if (ext && KNOWN_FILE_EXTS.has(ext)) {
          return { kind: 'file', filePath: p.filePath, lineStart: p.lineStart, lineEnd: p.lineEnd, text: rawCode, element: thoughtCode };
        }
      }
    }

    const codeHeader = findClosest(el, '[data-testid*="code-block-header"], [data-testid*="code-header"], .code-block-header, [data-code-file]');
    if (codeHeader && el.tagName !== 'BUTTON') {
      const rawCodeFile = firstAttr(codeHeader, ['data-code-file', 'data-file-path']) || (el.textContent || codeHeader.textContent || '').trim();
      const p = splitPathAndLineRange(rawCodeFile);
      const ext = getFileExt(p.pathPart);
      if (ext && KNOWN_FILE_EXTS.has(ext) && !/\s/.test(p.pathPart)) {
        return { kind: 'file', filePath: p.pathPart, lineStart: p.lineStart, lineEnd: p.lineEnd, text: rawCodeFile, element: codeHeader };
      }
    }

    const mermaidBox = findMermaidTarget(el);
    if (mermaidBox) {
      const svgEl = mermaidBox.tagName === 'SVG' ? mermaidBox : mermaidBox.querySelector?.('svg');
      if (svgEl?.outerHTML) {
        return {
          kind: 'mermaid', rawContent: svgEl.outerHTML,
          text: (mermaidBox.getAttribute?.('aria-label') || defaultMermaidLabel).trim(), element: mermaidBox,
        };
      }
    }
    return null;
  }

  const ACC = 'var(--ag-cs-accent,var(--primary,#669DF6))';
  const MONO = 'var(--ag-cs-mono-stack,var(--font-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace))';
  const OMNI_CSS = [
    `:root::highlight(ag-omni-url){color:var(--link,${ACC});text-decoration:underline;text-decoration-color:color-mix(in srgb,${ACC} 46%,transparent)}`,
    `:root::highlight(ag-omni-path){color:${ACC};background-color:color-mix(in srgb,${ACC} 12%,transparent);text-decoration:underline;text-decoration-color:color-mix(in srgb,${ACC} 36%,transparent)}`,
    '[data-ag-omni-hover-token="1"]{cursor:pointer}',
    `.ag-omni-autolink{cursor:pointer;color:var(--link,${ACC});text-decoration:underline;text-decoration-color:color-mix(in srgb,${ACC} 44%,transparent);text-underline-offset:3px;border-radius:var(--ag-cs-r-sm,4px);transition:color .12s ease,background-color .12s ease,text-decoration-color .12s ease}`,
    `.ag-omni-autolink[data-omni-path]{font-family:${MONO};font-size:.92em;padding:0 3px;background:color-mix(in srgb,${ACC} 9%,transparent);text-decoration:none;border:1px solid color-mix(in srgb,${ACC} 22%,transparent)}`,
    `.ag-omni-autolink:hover{background:color-mix(in srgb,${ACC} 16%,transparent);text-decoration-color:${ACC}}`,
    'html[data-ag-cs-motion="off"] .ag-omni-autolink,html[data-ag-cs-motion="off"] .ag-omni-menu,html[data-ag-cs-motion="off"] .ag-omni-mermaid-zoom-btn{transition:none!important;animation:none!important}',
    '.ag-omni-menu{position:fixed;z-index:2147483640;min-width:208px;max-width:300px;padding:5px;border-radius:var(--ag-cs-r-lg,10px);background:var(--ag-cs-popover-bg,var(--card,rgba(23,24,30,.95)));color:var(--foreground,#F2F2F5);border:1px solid var(--ag-cs-border-2,var(--card-border,rgba(255,255,255,.12)));box-shadow:var(--ag-cs-surface-sh,0 14px 36px rgba(0,0,0,.38));backdrop-filter:blur(16px) saturate(140%);-webkit-backdrop-filter:blur(16px) saturate(140%);font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;font-size:12.5px;line-height:1.35;user-select:none;outline:none}',
    'html[data-ag-cs-style]:is([data-ag-cs-perf-mode="performance"],[data-ag-cs-motion="off"]) :is(.ag-omni-menu,.ag-prism-omni-menu){backdrop-filter:none!important;-webkit-backdrop-filter:none!important}',
    `.ag-omni-menu-header{padding:4px 8px 5px;font-size:11px;color:var(--muted-foreground,rgba(148,163,184,.85));white-space:nowrap;overflow:hidden;text-overflow:ellipsis;border-bottom:1px solid var(--ag-cs-border-1,var(--border,rgba(148,163,184,.14)));margin-bottom:4px;font-family:${MONO}}`,
    '.ag-omni-menu-sep{height:1px;margin:4px;background:var(--ag-cs-border-1,var(--border,rgba(148,163,184,.15)))}',
    '.ag-omni-menu-item{display:flex;align-items:center;justify-content:space-between;gap:10px;width:100%;padding:6px 9px;border:0;border-radius:var(--ag-cs-r-sm,4px);background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}',
    `.ag-omni-menu-item:hover,.ag-omni-menu-item[data-active="1"]{background:color-mix(in srgb,${ACC} 16%,transparent);color:var(--foreground,inherit)}`,
    `.ag-omni-menu-kbd{font-size:10.5px;color:var(--muted-foreground,inherit);opacity:.78;font-family:${MONO};flex-shrink:0}`,
    '.ag-omni-btn{display:inline-flex;align-items:center;justify-content:center;min-width:24px;height:24px;padding:0 6px;border:1px solid transparent;border-radius:var(--ag-cs-r-sm,4px);background:transparent;color:inherit;font-size:12px;line-height:1;cursor:pointer;opacity:.82}',
    '.ag-omni-btn:hover:not(:disabled){opacity:1;background:var(--ag-cs-hover-wash,color-mix(in srgb,var(--ag-cs-accent,#669DF6) 14%,transparent))}',
    '.ag-omni-btn:disabled{opacity:.32;cursor:default}',
    `.ag-omni-btn[data-active="1"]{opacity:1;background:color-mix(in srgb,${ACC} 18%,transparent);border-color:color-mix(in srgb,${ACC} 38%,transparent)}`,
    '.ag-omni-mermaid-zoom-btn{position:absolute;top:6px;right:6px;z-index:3;height:24px;padding:0 7px;border-radius:var(--ag-cs-r-sm,4px);border:1px solid var(--ag-cs-border-2,rgba(148,163,184,.22));background:var(--ag-cs-popover-bg,var(--card,rgba(20,23,30,.88)));color:var(--foreground,#e2e8f0);font-size:11px;cursor:pointer;opacity:0;transition:opacity .14s ease,background-color .14s ease}',
    '[data-omni-mermaid-box]:hover>.ag-omni-mermaid-zoom-btn,.ag-omni-mermaid-zoom-btn:focus-visible{opacity:.92}',
    `.ag-omni-mermaid-zoom-btn:hover{opacity:1!important;background:color-mix(in srgb,${ACC} 18%,var(--card,#1e293b))}`,
    '.ag-omni-aux-layer{position:fixed;display:flex;flex-direction:column;pointer-events:none;overflow:hidden;z-index:20}',
    '.ag-omni-aux-layer[data-active-mode="workbench"]{background:var(--ag-cs-tonal-0,var(--background,#0B0B0E))}',
    '.ag-omni-aux-bar{display:flex;align-items:center;gap:6px;padding:4px 10px;border-bottom:1px solid var(--ag-cs-border-1,var(--border,rgba(148,163,184,.16)));background:var(--ag-cs-tonal-2,var(--card,var(--ag-cs-panel-bg,rgba(20,23,30,.94))));font-size:11.5px;flex-shrink:0;pointer-events:auto}',
    '.ag-omni-aux-notice{font-size:11px;color:var(--muted-foreground,var(--ag-cs-muted,#94a3b8));white-space:nowrap;overflow:hidden;text-overflow:ellipsis;user-select:none}',
    '.ag-omni-sandbox-badge{margin-left:auto;display:inline-flex;align-items:center;gap:4px;height:20px;padding:0 7px;border-radius:999px;border:1px solid var(--ag-cs-border-1,var(--border,rgba(148,163,184,.2)));background:var(--ag-cs-tonal-1,rgba(255,255,255,.04));color:var(--muted-foreground,var(--ag-cs-muted,#94a3b8));font-size:10.5px;font-weight:500;letter-spacing:.01em;line-height:1;white-space:nowrap;user-select:none;opacity:.86}',
    '.ag-omni-aux-overlay{width:100%;flex:1 1 0%;min-height:0;border:0;display:block;pointer-events:auto;background:var(--ag-cs-tonal-0,var(--background,#0B0B0E));opacity:0;transition:opacity 140ms ease}',
    '.ag-omni-aux-overlay[data-wb-ready="1"]{opacity:1}',
    '.ag-omni-aux-overlay[hidden]{display:none!important;pointer-events:none!important}',
  ].join('');

  function createOmniClient(env = {}) {
    const W = env.window || (typeof window !== 'undefined' ? window : globalThis);
    const D = env.document || W?.document || null;

    let enabled = true;
    let linkTarget = 'builtin';
    let serverMeta = null;
    let cachedWorkspaceRoot = '';
    let mounted = false;
    let destroyed = false;

    let rpcSeq = 0;
    let tabSeq = 0;
    const pendingRpc = new Map();
    const processedTextNodes = new WeakSet();
    const createdAutolinks = new Set();
    const decoratedMermaidBoxes = new Set();
    const mountedAuxSwitches = new Set();
    const auxSwitchByHost = new WeakMap();
    const auxSwitchByView = new WeakMap();
    let auxResizeObserver = null;
    let auxLayoutRaf = null;
    let auxScrollTimer = null;

    const textNodeTokenMap = new WeakMap();
    const excludedElCache = new WeakMap();
    const highlightedParentCount = new WeakMap();
    const trackedHighlightNodes = new Set();
    let urlHighlight = null;
    let pathHighlight = null;
    let hoverTokenActive = false;
    let hoverTokenEl = null;
    let pointerMoveRaf = null, pendingPointerTarget = null, pendingPointerX = 0, pendingPointerY = 0;
    let lastPtrEvalX = -9999, lastPtrEvalY = -9999, lastPtrEvalTarget = null, lastHitCache = null;
    let domObserver = null, rootAttrObserver = null, scanTimer = null, textScanTimer = null, scanSliceTimer = null;
    const pendingScanRoots = new Set(), pendingTextNodes = new Set(), scanWorkQueue = [], scanWorkSet = new Set();
    let scanWorkHead = 0;

    let activeMenuEl = null;
    let activeMenuItems = [];
    let activeMenuIndex = -1;

    let lastOpenedTab = null;
    const openedNativeTabs = [];
    const logicalTabIdMap = new Map();

    function supportsHighlightApi() {
      return Boolean(
        W?.CSS?.highlights &&
          typeof W.CSS.highlights.set === 'function' &&
          typeof W.Highlight === 'function' &&
          typeof D?.createRange === 'function' &&
          (typeof D?.caretRangeFromPoint === 'function' || typeof D?.caretPositionFromPoint === 'function')
      );
    }

    function resolveLang() {
      const attrLang = normalizeLangCode(D?.documentElement?.getAttribute?.('data-ag-cs-lang'));
      if (attrLang) return attrLang;
      const cfgLang = normalizeLangCode(W?.__agPrism?.getState?.()?.cfg?.language);
      if (cfgLang) return cfgLang;
      const navObj = W && 'navigator' in W ? W.navigator : (typeof navigator !== 'undefined' ? navigator : null);
      const navLang = normalizeLangCode(navObj?.language || '');
      return navLang || 'en';
    }

    function getStrings() {
      const lang = resolveLang();
      const idx = LANG_INDEX[lang] ?? 2;
      const base = {};
      for (const k of Object.keys(FALLBACK_ROWS)) {
        base[k] = FALLBACK_ROWS[k][idx] ?? FALLBACK_ROWS[k][2];
      }
      try {
        const shared = W?.__agCsLocales?.getUiStrings?.(lang);
        if (shared && typeof shared === 'object') return { ...base, ...shared };
      } catch (_) {}
      return base;
    }

    function resolveEffectiveLinkMode(ev) {
      const invert = Boolean(ev && (ev.ctrlKey || ev.metaKey));
      const baseMode = linkTarget === 'external' ? 'external' : 'builtin';
      return invert ? (baseMode === 'builtin' ? 'external' : 'builtin') : baseMode;
    }

    function readVisualState() {
      const rootEl = D?.documentElement;
      const getAttr = (name, fallback) => {
        const v = rootEl?.getAttribute?.(name);
        return v ? String(v) : fallback;
      };
      const rawPalette = getAttr('data-ag-cs-palette', 'obsidian');
      return {
        theme: getAttr('data-ag-cs-theme', 'dark') === 'light' ? 'light' : 'dark',
        palette: rawPalette === 'claude' ? 'warm' : rawPalette,
        lightPreset: getAttr('data-ag-cs-light-preset', 'crystal'),
        accent: getAttr('data-ag-cs-accent', 'follow'),
        corners: getAttr('data-ag-cs-corners', 'balanced'),
        motion: getAttr('data-ag-cs-motion', 'standard'),
        lang: resolveLang(),
      };
    }

    function purgeLegacyOmniDock() {
      if (!D || typeof D.querySelectorAll !== 'function') return;
      try {
        const staleDocks = D.querySelectorAll('.ag-omni-dock, [data-testid="ag-omni-dock"]');
        for (const node of staleDocks) {
          try { node.remove?.(); } catch (_) {}
        }
        const auxSplit = D.querySelector?.('[data-testid="aux-pane-split"]');
        const mainPane = auxSplit?.firstElementChild;
        if (mainPane && mainPane.style) {
          if (mainPane.style.flex === '1 1 0%' || mainPane.style.minWidth === '320px') {
            mainPane.style.flex = '';
            mainPane.style.flexGrow = '1';
            mainPane.style.minWidth = '300px';
          }
        }
      } catch (_) {}
      try {
        W?.electronNative?.wcvBrowser?.hide?.('ag-prism-omni-browser');
        W?.electronNative?.wcvBrowser?.dispose?.('ag-prism-omni-browser');
      } catch (_) {}
    }

    function installRpcResolver() {
      if (!W) return;
      const prevResolve = typeof W.__agPrismOmniResolve === 'function' ? W.__agPrismOmniResolve : null;
      W.__agPrismOmniResolve = (id, res) => {
        const entry = pendingRpc.get(id);
        if (entry) {
          clearTimeout(entry.timer);
          pendingRpc.delete(id);
          entry.resolve(res);
          return;
        }
        if (prevResolve && prevResolve !== W.__agPrismOmniResolve) {
          try { prevResolve(id, res); } catch (_) {}
        }
      };
    }

    function callOmniRpc(action, params = {}, timeoutMs = 6000) {
      if (!W) return Promise.resolve({ ok: false, offline: true });
      try {
        if (typeof W.__agPrismOmniBridge?.call === 'function') {
          return Promise.resolve(W.__agPrismOmniBridge.call({ action, ...params }, timeoutMs));
        }
        if (typeof W.__agPrismOmniCall === 'function') {
          installRpcResolver();
          const id = ++rpcSeq;
          return new Promise((resolve) => {
            const timer = setTimeout(() => { pendingRpc.delete(id); resolve({ ok: false, timeout: true }); }, timeoutMs);
            pendingRpc.set(id, { resolve, timer });
            try {
              const directRet = W.__agPrismOmniCall(JSON.stringify({ id, action, ...params }));
              if (directRet !== undefined) {
                clearTimeout(timer); pendingRpc.delete(id);
                Promise.resolve(directRet)
                  .then((val) => {
                    if (typeof val === 'string') { try { resolve(JSON.parse(val)); return; } catch (_) {} }
                    resolve(val);
                  })
                  .catch((err) => resolve({ ok: false, error: String(err?.message || err) }));
              }
            } catch (err) {
              clearTimeout(timer); pendingRpc.delete(id);
              resolve({ ok: false, error: String(err?.message || err) });
            }
          });
        }
      } catch (_) {}
      return Promise.resolve({ ok: false, offline: true });
    }

    function applyServerMeta(src) {
      if (!src?.baseUrl || !src?.token || isRemote()) return null;
      return (serverMeta = { baseUrl: String(src.baseUrl).replace(/\/+$/, ''), token: String(src.token), port: src.port || null });
    }
    const isRemote = () => Boolean(env.remoteAuthority || isRemoteWindow(W, D));

    async function ensureServerMeta() {
      if (isRemote()) return null;
      if (serverMeta?.baseUrl && serverMeta?.token) return serverMeta;
      return applyServerMeta(W?.__agPrismOmniServerMeta) || applyServerMeta(await callOmniRpc('getServerInfo', {}));
    }

    function discoverHostBridge() {
      let browserCtx = null, reduxStore = null;
      if (!D) return { browserCtx, reduxStore };
      try {
        const queue = [];
        for (const hostNode of [D.getElementById?.('root'), D.body].filter(Boolean)) {
          for (const k of Object.keys(hostNode)) {
            if ((k.startsWith('__reactContainer') || k.startsWith('__reactFiber')) && hostNode[k]) queue.push(hostNode[k]);
          }
        }
        const seen = new Set();
        let steps = 0;
        while (queue.length && steps++ < 2000 && (!browserCtx || !reduxStore)) {
          const n = queue.shift();
          if (!n || seen.has(n)) continue;
          seen.add(n);
          const mp = n.memoizedProps;
          if (mp && typeof mp === 'object') {
            if (!reduxStore && typeof mp.store?.getState === 'function' && typeof mp.store?.dispatch === 'function') {
              reduxStore = mp.store;
            }
            const ctxVal = typeof mp.openUrlInBrowserPane === 'function'
              ? mp
              : typeof mp.value?.openUrlInBrowserPane === 'function' ? mp.value : null;
            if (!browserCtx && ctxVal && ctxVal.isBrowserPaneAvailable !== false) browserCtx = ctxVal;
          }
          if (n.child) queue.push(n.child);
          if (n.sibling) queue.push(n.sibling);
        }
      } catch (_) {}
      return { browserCtx, reduxStore };
    }

    function findFocusedCascadeIdFromLayout(layoutState) {
      if (!layoutState?.rootNode) return '';
      const panes = [];
      const walk = (node) => {
        if (!node) return;
        if (node.type === 'pane') panes.push(node);
        else if (Array.isArray(node.children)) node.children.forEach(walk);
      };
      walk(layoutState.rootNode);
      const hit = panes.find((p) => p.id === layoutState.focusedPaneId || p.cascadeId === layoutState.focusedPaneId) || panes[0];
      return typeof hit?.cascadeId === 'string' ? hit.cascadeId : '';
    }

    function resolveHostTreeId(reduxStore, browserCtx) {
      if (typeof browserCtx?.getTargetTreeId === 'function') {
        try {
          const tid = browserCtx.getTargetTreeId();
          if (tid && typeof tid === 'object' && typeof tid.kind === 'string') return tid;
        } catch (_) {}
      }
      const pathname = String(W?.location?.pathname || '');
      const search = String(W?.location?.search || '');
      const cMatch = pathname.match(/\/c\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
      if (cMatch?.[1]) return { kind: 'cascadeId', cascadeId: cMatch[1] };
      try {
        const layoutCid = findFocusedCascadeIdFromLayout(reduxStore?.getState?.()?.multiConvoLayout);
        if (layoutCid && GUID_RE.test(layoutCid)) return { kind: 'cascadeId', cascadeId: layoutCid };
      } catch (_) {}
      if (search) {
        try {
          const projId = new URLSearchParams(search).get('project');
          if (projId) return { kind: 'newConversation', projectId: projId };
        } catch (_) {}
      }
      const domCid = D?.querySelector?.('[data-cascade-id]')?.getAttribute?.('data-cascade-id') || '';
      if (domCid && GUID_RE.test(domCid)) return { kind: 'cascadeId', cascadeId: domCid };
      return { kind: 'home' };
    }

    function getSidePanelPaneSlice(sliceObj, treeId) {
      if (!sliceObj || !treeId) return null;
      if (treeId.kind === 'cascadeId') return sliceObj.conversationPanes?.[treeId.cascadeId] || null;
      if (treeId.kind === 'newConversation') return sliceObj.newConversationPanes?.[treeId.projectId] || null;
      if (treeId.kind === 'customView') return sliceObj.customViewPanes?.[treeId.viewId] || null;
      return sliceObj.homePane || null;
    }

    function recordNativeTabOpen(entry) {
      lastOpenedTab = entry;
      openedNativeTabs.push(entry);
      if (openedNativeTabs.length > 32) openedNativeTabs.shift();
    }

    function dispatchBrowserContent(reduxStore, hasV2, treeId, tabId, serializedInputs) {
      reduxStore.dispatch({
        type: hasV2 ? 'sidePanelV2/setContent' : 'sidePanel/setContent',
        payload: {
          ...(hasV2 ? { panelScope: treeId } : {}),
          treeId,
          tabId,
          keepOpen: true,
          background: false,
          content: { type: 'customView', customView: { customPaneKey: 'browser', serializedInputs } },
        },
      });
    }

    function openHostSidePanel(reduxStore, hasV2, st, treeId) {
      reduxStore.dispatch({ type: 'sidePanel/setSidePanelOpen', payload: { treeId, isOpen: true } });
      if (hasV2 && treeId?.kind === 'cascadeId' && st.sidePanelV2?.overviewPanelOpen?.[treeId.cascadeId]) {
        reduxStore.dispatch({ type: 'sidePanelV2/setOverviewPanelOpen', payload: { cascadeId: treeId.cascadeId, open: false } });
      }
    }

    function openInHostNativeBrowserTab(rawUrl, opts = {}) {
      const url = String(rawUrl || '').trim();
      if (!url) return false;

      const title = String(opts.title || '').trim();
      const preferredTabId = String(opts.preferredTabId || '').trim();
      const { browserCtx, reduxStore } = discoverHostBridge();
      const treeId = resolveHostTreeId(reduxStore, browserCtx);

      if (browserCtx && typeof browserCtx.openUrlInBrowserPane === 'function') {
        try {
          let mappedHostTabId = preferredTabId ? logicalTabIdMap.get(preferredTabId) || preferredTabId : '';
          if (reduxStore && preferredTabId && logicalTabIdMap.has(preferredTabId)) {
            const preSt = reduxStore.getState?.() || {};
            const preHasV2 = Boolean(preSt.sidePanelV2);
            const prePane = getSidePanelPaneSlice(preHasV2 ? preSt.sidePanelV2 : preSt.sidePanel, treeId);
            const stillOpen = prePane?.tabs?.find((t) => t.id === mappedHostTabId);
            if (!stillOpen) {
              logicalTabIdMap.delete(preferredTabId);
              mappedHostTabId = preferredTabId;
            } else if (stillOpen.content?.customView?.customPaneKey === 'browser') {
              let curInp = {};
              try { curInp = JSON.parse(stillOpen.content.customView.serializedInputs || '{}'); } catch (_) {}
              if (curInp.initialUrl !== url) {
                const updatedInputs = JSON.stringify({
                  ...curInp, tabId: stillOpen.id, initialUrl: url, entryUrl: url, ...(title ? { pageTitle: title } : {}),
                });
                dispatchBrowserContent(reduxStore, preHasV2, treeId, stillOpen.id, updatedInputs);
              }
            }
          }

          const ctxOpts = {};
          if (mappedHostTabId) ctxOpts.preferredTabId = mappedHostTabId;
          if (treeId) ctxOpts.targetTreeId = treeId;
          const opened = browserCtx.openUrlInBrowserPane(url, ctxOpts);
          if (opened !== false) {
            let activeTabId = mappedHostTabId || preferredTabId;
            if (reduxStore) {
              try {
                const st = reduxStore.getState?.() || {};
                const hasV2 = Boolean(st.sidePanelV2);
                const pane = getSidePanelPaneSlice(hasV2 ? st.sidePanelV2 : st.sidePanel, treeId);
                const matchedTab =
                  (mappedHostTabId && pane?.tabs?.find((t) => t.id === mappedHostTabId)) ||
                  (pane?.activeTabId && pane?.tabs?.find((t) => t.id === pane.activeTabId && t.content?.customView?.customPaneKey === 'browser')) ||
                  pane?.tabs?.find((t) => {
                    if (t.content?.type !== 'customView' || t.content.customView?.customPaneKey !== 'browser') return false;
                    try {
                      const inp = JSON.parse(t.content.customView.serializedInputs || '{}');
                      return inp.initialUrl === url || inp.entryUrl === url;
                    } catch (_) { return false; }
                  });
                if (matchedTab) {
                  activeTabId = matchedTab.id;
                  if (preferredTabId) logicalTabIdMap.set(preferredTabId, matchedTab.id);
                }
                openHostSidePanel(reduxStore, hasV2, st, treeId);
                if (title && matchedTab) {
                  let prevInputs = {};
                  try { prevInputs = JSON.parse(matchedTab.content?.customView?.serializedInputs || '{}'); } catch (_) {}
                  if (prevInputs.pageTitle !== title) {
                    const nextInputs = JSON.stringify({
                      ...prevInputs,
                      tabId: matchedTab.id,
                      initialUrl: prevInputs.initialUrl || url,
                      entryUrl: prevInputs.entryUrl || url,
                      pageTitle: title,
                    });
                    dispatchBrowserContent(reduxStore, hasV2, treeId, matchedTab.id, nextInputs);
                  }
                }
              } catch (_) {}
            }
            recordNativeTabOpen({ method: 'context', url, tabId: activeTabId || 'host-browser-tab', title, treeId });
            return true;
          }
        } catch (_) {}
      }

      if (reduxStore && typeof reduxStore.dispatch === 'function') {
        try {
          const st = reduxStore.getState?.() || {};
          const hasV2 = Boolean(st.sidePanelV2);
          const pane = getSidePanelPaneSlice(hasV2 ? st.sidePanelV2 : st.sidePanel, treeId);

          let tabId = preferredTabId;
          let existingInputs = null;
          if (pane && Array.isArray(pane.tabs)) {
            const existing = pane.tabs.find((t) => {
              if (t.content?.type !== 'customView' || t.content.customView?.customPaneKey !== 'browser') return false;
              if (tabId && t.id === tabId) return true;
              if (!tabId) {
                try { return JSON.parse(t.content.customView.serializedInputs || '{}').initialUrl === url; } catch (_) {}
              }
              return false;
            });
            if (existing) {
              tabId = existing.id;
              try { existingInputs = JSON.parse(existing.content.customView.serializedInputs || '{}'); } catch (_) {}
            }
          }
          if (!tabId) tabId = `browser__${Date.now()}_${(++tabSeq).toString(36)}`;

          const serializedInputs = JSON.stringify({
            ...(existingInputs || {}), tabId, initialUrl: url, entryUrl: url, ...(title ? { pageTitle: title } : {}),
          });
          openHostSidePanel(reduxStore, hasV2, st, treeId);
          dispatchBrowserContent(reduxStore, hasV2, treeId, tabId, serializedInputs);
          reduxStore.dispatch({
            type: hasV2 ? 'sidePanelV2/setActiveTab' : 'sidePanel/setActiveTab',
            payload: hasV2 ? { panelScope: treeId, treeId, tabId } : { treeId, tabId },
          });
          recordNativeTabOpen({ method: 'redux', url, tabId, title, treeId });
          return true;
        } catch (_) {}
      }

      const fallbackTabId = preferredTabId || `browser__fallback_${++tabSeq}`;
      const fallbackEntry = { method: 'fallback', url, tabId: fallbackTabId, title, treeId: null };
      recordNativeTabOpen(fallbackEntry);
      if (typeof env.onNativeTabOpen === 'function') {
        try { env.onNativeTabOpen(fallbackEntry); } catch (_) {}
        return true;
      }
      const isLocalGateway = Boolean(serverMeta?.baseUrl && url.startsWith(serverMeta.baseUrl + '/'));
      if (!isLocalGateway && env.fallbackToExternal !== false) void openExternalTarget(url);
      return true;
    }

    function discoverWorkspaceRoot() {
      if (cachedWorkspaceRoot || !D) return cachedWorkspaceRoot;
      try {
        const composer = D.querySelector('[data-testid="agent-input-box"]');
        if (composer) {
          const fk = Object.keys(composer).find((k) => k.startsWith('__reactFiber'));
          for (let i = 0, cur = fk ? composer[fk] : null; i < 6 && cur; i++, cur = cur.return) {
            const wsScripts = cur.memoizedProps?.agentScripts?.workspaceScriptsDir;
            if (typeof wsScripts === 'string' && wsScripts.startsWith('file://')) {
              const decoded = parseFileUriToPath(wsScripts).filePath;
              const trimmed = decoded.replace(/[\\/]\.(?:agents|gemini)(?:[\\/]agents)?$/i, '');
              if (trimmed && trimmed !== decoded) return (cachedWorkspaceRoot = trimmed);
            }
          }
        }
        const st = discoverHostBridge().reduxStore?.getState?.();
        const firstUri = st?.vcsWorkspaceState?.byWorkspaceUri && Object.keys(st.vcsWorkspaceState.byWorkspaceUri)[0];
        if (firstUri && (cachedWorkspaceRoot = parseFileUriToPath(firstUri).filePath)) return cachedWorkspaceRoot;
        const selUri = st?.settingsScreen?.selectedWorkspaceUri;
        if (typeof selUri === 'string' && selUri && (cachedWorkspaceRoot = parseFileUriToPath(selUri).filePath)) return cachedWorkspaceRoot;
      } catch (_) {}
      return cachedWorkspaceRoot;
    }

    async function copyTextToClipboard(text) {
      const str = String(text ?? '');
      if (!str) return false;
      try { if (W?.navigator?.clipboard?.writeText) { await W.navigator.clipboard.writeText(str); return true; } } catch (_) {}
      try {
        if (D && typeof D.createElement === 'function') {
          const ta = D.createElement('textarea');
          ta.value = str;
          if (ta.style) ta.style.cssText = 'position:fixed;opacity:0;pointer-events:none';
          (getOverlayPortal() || D.body)?.appendChild?.(ta);
          ta.select?.();
          const ok = Boolean(D.execCommand?.('copy'));
          ta.remove?.();
          return ok;
        }
      } catch (_) {}
      return false;
    }

    async function openExternalTarget(targetUrlOrPath) {
      const raw = String(targetUrlOrPath || '').trim();
      if (!raw) return false;
      if (isHttpUrl(raw)) {
        const openExt = W?.electronNative?.openExternal;
        if (typeof openExt === 'function') {
          try { await openExt(raw); return true; } catch (_) {}
        }
        if ((await callOmniRpc('openExternal', { target: raw }))?.ok) return true;
        if (typeof W?.open === 'function') {
          try { W.open(raw, '_blank', 'noopener,noreferrer'); return true; } catch (_) {}
        }
        return false;
      }
      return Boolean((await callOmniRpc('openExternal', { target: raw }))?.ok);
    }

    async function revealFileInFolder(filePath) {
      const cleanPath = splitPathAndLineRange(filePath).pathPart;
      if (!cleanPath) return false;
      return Boolean((await callOmniRpc('revealInFolder', { path: cleanPath }))?.ok);
    }

    function insertFileMentionIntoComposer(filePath) {
      if (!D) return false;
      const ce = D.querySelector('[data-testid="agent-input-box"] [contenteditable="true"]') || D.querySelector('#antigravity\\.agentSidePanelInputBox [contenteditable="true"]');
      if (!ce) return false;
      const clean = splitPathAndLineRange(filePath).pathPart;
      const rel = computeRelativePath(clean, discoverWorkspaceRoot());
      const tokenPath = rel && !rel.startsWith('..') ? rel : normalizeSlashes(clean);
      const existing = String(ce.textContent || '');
      const mentionStr = `${existing.length > 0 && !/\s$/.test(existing) ? ' ' : ''}@${tokenPath} `;
      try { ce.focus?.(); } catch (_) {}
      let inserted = false;
      try {
        if (typeof D.execCommand === 'function') {
          const before = ce.textContent;
          if (D.execCommand('insertText', false, mentionStr) && ce.textContent !== before) inserted = true;
        }
      } catch (_) {}
      if (!inserted) {
        ce.textContent = existing + mentionStr;
        try {
          const EvCtor = W?.InputEvent || W?.Event;
          if (typeof EvCtor === 'function') ce.dispatchEvent(new EvCtor('input', { bubbles: true, cancelable: false, data: mentionStr, inputType: 'insertText' }));
        } catch (_) {}
      }
      return true;
    }

    function buildViewerUrl(meta, opts = {}) {
      const vs = readVisualState();
      const pairs = [
        ['token', meta.token], ['path', opts.filePath || ''], ['kind', opts.kind || 'auto'],
        ['theme', vs.theme], ['palette', vs.palette], ['lightPreset', vs.lightPreset],
        ['accent', vs.accent], ['corners', vs.corners], ['lang', vs.lang],
      ];
      if (opts.name) pairs.push(['name', String(opts.name)]);
      if (opts.lineStart) pairs.push(['lineStart', String(opts.lineStart)]);
      if (opts.lineEnd) pairs.push(['lineEnd', String(opts.lineEnd)]);
      const qs = pairs.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
      const hash = opts.rawContent
        ? `#raw=${encodeURIComponent(String(opts.rawContent))}${opts.name ? `&title=${encodeURIComponent(String(opts.name))}` : ''}`
        : '';
      return `${meta.baseUrl}/viewer?${qs}${hash}`;
    }

    function buildSyncPayload(sessionOverride) {
      const { theme, palette, lightPreset, accent, corners, lang } = readVisualState();
      return {
        type: 'ag-prism-workbench-sync',
        theme, palette, lightPreset, accent, corners, lang,
        path: sessionOverride?.filePath || '',
        ...(sessionOverride?.lineStart ? { lineStart: sessionOverride.lineStart } : {}),
        ...(sessionOverride?.lineEnd ? { lineEnd: sessionOverride.lineEnd } : {}),
        ...(sessionOverride?.rawContent ? { rawContent: sessionOverride.rawContent } : {}),
      };
    }

    function pushWorkbenchSyncToIframe(iframeEl, sessionOverride) {
      if (!iframeEl || !iframeEl.contentWindow || !serverMeta?.baseUrl) return;
      try {
        iframeEl.contentWindow.postMessage(buildSyncPayload(sessionOverride), serverMeta.baseUrl);
      } catch (_) {}
    }

    function broadcastThemeAndLocaleSync() {
      const s = getStrings();
      for (const rec of mountedAuxSwitches) {
        if (rec.iframe && rec.iframe.isConnected && rec.iframe.contentWindow) {
          pushWorkbenchSyncToIframe(rec.iframe, { filePath: rec.filePath });
        }
        syncAuxBarUi(rec, s);
      }
      for (const box of decoratedMermaidBoxes) {
        const btn = box.querySelector?.('.ag-omni-mermaid-zoom-btn');
        if (btn) {
          btn.textContent = `⤢ ${s.omniZoomDiagram}`;
          btn.title = s.omniZoomDiagram;
        }
      }
    }

    async function openUrl(rawUrl, mode = 'auto') {
      const url = String(rawUrl || '').trim();
      if (!url) return false;
      const effectiveMode = mode === 'builtin' || mode === 'external' ? mode : (linkTarget === 'external' ? 'external' : 'builtin');
      if (effectiveMode === 'external' || !enabled) return openExternalTarget(url);
      return openInHostNativeBrowserTab(url);
    }

    async function openFile(rawFilePath, opts = {}) {
      const parsed = parseFileUriToPath(rawFilePath);
      const cleanPath = parsed.filePath;
      const lineStart = opts.lineStart ?? parsed.lineStart ?? null;
      const lineEnd = opts.lineEnd ?? parsed.lineEnd ?? null;
      const mode = opts.mode || 'workbench';
      if (mode === 'reveal') return revealFileInFolder(cleanPath, opts.rawUri);
      if (isRemote()) return mode === 'external' ? openExternalTarget(cleanPath) : false;
      if (mode === 'external' || !enabled) return openExternalTarget(cleanPath);

      let finalPath = cleanPath;
      const isInlineMermaid = opts.kind === 'mermaid' && !finalPath;
      if (finalPath && !isInlineMermaid && !/^[A-Za-z]:[\\/]/.test(finalPath) && !finalPath.startsWith('/')) {
        const wsHint = discoverWorkspaceRoot();
        const res = await callOmniRpc('resolvePath', { rawPath: finalPath, workspaceHint: wsHint });
        if (res?.ok && res.absPath) finalPath = res.absPath;
        else if (wsHint) finalPath = normalizeSlashes(wsHint).replace(/\/$/, '') + '/' + finalPath.replace(/^\.\//, '');
      }
      const meta = await ensureServerMeta();
      if (!meta) return finalPath ? openExternalTarget(finalPath) : false;

      const resolvedKind = isInlineMermaid ? 'mermaid' : detectPreviewKind(finalPath, opts.kind);
      const baseTitle = opts.title || (finalPath ? getBaseName(finalPath) : getStrings().omniZoomDiagram);
      const rangeSuffix = lineStart ? (lineEnd ? ` #L${lineStart}-L${lineEnd}` : ` #L${lineStart}`) : '';
      const preferredTabId = isInlineMermaid ? 'prism-omni__mermaid' : `prism-omni__${shortStableHash(normalizeSlashes(finalPath).toLowerCase())}`;
      const viewerUrl = buildViewerUrl(meta, {
        filePath: finalPath, kind: resolvedKind, name: baseTitle, lineStart, lineEnd, rawContent: isInlineMermaid ? opts.rawContent || '' : '',
      });
      return openInHostNativeBrowserTab(viewerUrl, { title: `${baseTitle}${rangeSuffix}`, preferredTabId });
    }

    function closeContextMenu() {
      if (activeMenuEl) { try { activeMenuEl.remove(); } catch (_) {} activeMenuEl = null; }
      activeMenuItems = []; activeMenuIndex = -1;
    }

    function highlightMenuIndex(idx) {
      if (!activeMenuItems.length) return;
      activeMenuIndex = ((idx % activeMenuItems.length) + activeMenuItems.length) % activeMenuItems.length;
      activeMenuItems.forEach((btn, i) => {
        if (i === activeMenuIndex) { btn.setAttribute('data-active', '1'); btn.focus?.(); }
        else btn.removeAttribute('data-active');
      });
    }

    const NO_TRANSLATE_ATTRS = [
      ['translate', 'no'], ['data-no-translate', 'true'], ['data-ag-localization-skip', 'true'],
      ['data-agy-no-translate', 'true'], ['data-antigravity-zh-skip', '1'], ['data-ag-no-i18n', ''],
    ];
    function markNoTranslate(el) {
      if (!el || typeof el.setAttribute !== 'function') return el;
      for (let i = 0; i < NO_TRANSLATE_ATTRS.length; i++) el.setAttribute(NO_TRANSLATE_ATTRS[i][0], NO_TRANSLATE_ATTRS[i][1]);
      return el;
    }

    function getOverlayPortal() {
      const b = D?.body || D?.documentElement;
      if (!b) return null;
      let p = D.getElementById?.('ag-prism-overlay-portal') || b.querySelector?.('#ag-prism-overlay-portal');
      if (!p && D.body && typeof D.createElement === 'function') {
        p = markNoTranslate(D.createElement('div'));
        p.id = 'ag-prism-overlay-portal';
        p.setAttribute('data-ag-owned', '1');
        if (p.style) p.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:9990;contain:layout style';
        D.body.appendChild(p);
      }
      return p || b;
    }

    function getAuxPortal() {
      const b = D?.body || D?.documentElement;
      if (!b) return null;
      let p = D.getElementById?.('ag-prism-aux-portal') || b.querySelector?.('#ag-prism-aux-portal');
      if (!p && D.body && typeof D.createElement === 'function') {
        p = markNoTranslate(D.createElement('div'));
        p.id = 'ag-prism-aux-portal';
        p.setAttribute('data-ag-owned', '1');
        p.setAttribute('data-ag-prism-omni-owned', '1');
        if (p.style) p.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:20;contain:layout style';
        D.body.appendChild(p);
      }
      return p || b;
    }

    function openContextMenuAt(clientX, clientY, headerLabel, entries) {
      if (!D) return;
      closeContextMenu();

      const menu = markNoTranslate(D.createElement('div'));
      menu.className = 'ag-omni-menu ag-prism-omni-menu';
      menu.setAttribute('role', 'menu');
      menu.setAttribute('data-testid', 'ag-omni-context-menu');
      menu.setAttribute('data-ag-prism-omni-owned', '1');
      menu.tabIndex = -1;

      if (headerLabel) {
        const hdr = D.createElement('div');
        hdr.className = 'ag-omni-menu-header';
        hdr.textContent = headerLabel;
        menu.appendChild(hdr);
      }

      const itemButtons = [];
      for (const entry of entries) {
        if (!entry) continue;
        if (entry.separator) {
          const sep = D.createElement('div');
          sep.className = 'ag-omni-menu-sep';
          sep.setAttribute('role', 'separator');
          menu.appendChild(sep);
          continue;
        }
        const btn = D.createElement('button');
        btn.type = 'button';
        btn.className = 'ag-omni-menu-item';
        btn.setAttribute('role', 'menuitem');
        btn.setAttribute('data-omni-action', entry.id);

        const lbl = D.createElement('span');
        lbl.textContent = entry.label;
        btn.appendChild(lbl);

        if (entry.hint) {
          const kbd = D.createElement('span');
          kbd.className = 'ag-omni-menu-kbd';
          kbd.textContent = entry.hint;
          btn.appendChild(kbd);
        }

        const idx = itemButtons.length;
        btn.addEventListener('mouseenter', () => highlightMenuIndex(idx));
        btn.addEventListener('click', (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          closeContextMenu();
          void entry.run();
        });

        itemButtons.push(btn);
        menu.appendChild(btn);
      }

      activeMenuEl = menu;
      activeMenuItems = itemButtons;
      if (menu.style) { menu.style.pointerEvents = 'auto'; menu.style.contain = 'layout style'; }
      (getOverlayPortal() || D.body || D.documentElement).appendChild(menu);

      const vw = W?.innerWidth || 1280;
      const vh = W?.innerHeight || 800;
      const rect = menu.getBoundingClientRect?.() || { width: 230, height: 220 };
      const left = Math.max(8, Math.min(clientX, vw - (rect.width || 230) - 8));
      const top = Math.max(8, Math.min(clientY, vh - (rect.height || 220) - 8));
      menu.style.left = `${left}px`;
      menu.style.top = `${top}px`;

      if (itemButtons.length > 0) highlightMenuIndex(0);
    }

    function buildMenuForTarget(meta, selectedText) {
      const s = getStrings();
      const entries = [];
      const add = (id, label, run, hint) => entries.push(hint ? { id, label, hint, run } : { id, label, run });
      const sep = () => entries.push({ separator: true });

      if (meta.kind === 'url') {
        add('open-builtin', s.omniOpenBuiltin, () => openUrl(meta.url, 'builtin'), linkTarget === 'builtin' ? s.omniHintClick : s.omniHintCtrlClick);
        add('open-browser', s.omniOpenBrowser, () => openUrl(meta.url, 'external'), linkTarget === 'external' ? s.omniHintClick : s.omniHintCtrlClick);
        sep();
        add('copy-link', s.omniCopyLink, () => copyTextToClipboard(meta.url));
        const copyTxt = selectedText || (meta.text && meta.text !== meta.url ? meta.text : '');
        if (copyTxt) add('copy-text', s.omniCopyText, () => copyTextToClipboard(copyTxt));
        return { header: meta.url, entries };
      }

      if (meta.kind === 'file') {
        const wsRoot = discoverWorkspaceRoot();
        const absBase = meta.filePath;
        const range = meta.lineStart ? (meta.lineEnd ? `#L${meta.lineStart}-L${meta.lineEnd}` : `#L${meta.lineStart}`) : '';
        const relWithRange = computeRelativePath(absBase + range, wsRoot);
        add('open-preview', s.omniOpenPreview, () => openFile(absBase, { mode: 'workbench', rawUri: meta.rawUri, lineStart: meta.lineStart, lineEnd: meta.lineEnd }));
        add('reveal-folder', s.omniRevealFolder, () => revealFileInFolder(absBase, meta.rawUri));
        add('open-external', s.omniOpenExternal, () => openFile(absBase, { mode: 'external', rawUri: meta.rawUri }));
        sep();
        add('insert-mention', s.omniInsertMention, () => insertFileMentionIntoComposer(absBase), '@');
        sep();
        add('copy-abs-path', s.omniCopyAbsPath, async () => {
          let finalAbs = absBase;
          if (!/^[A-Za-z]:[\\/]/.test(absBase) && !absBase.startsWith('/')) {
            const res = await callOmniRpc('resolvePath', { rawPath: absBase, workspaceHint: wsRoot });
            if (res?.ok && res.absPath) finalAbs = res.absPath;
          }
          return copyTextToClipboard(finalAbs);
        });
        add('copy-rel-path', s.omniCopyRelPath, async () => {
          let finalRel = relWithRange;
          if (!wsRoot) {
            const res = await callOmniRpc('resolvePath', { rawPath: absBase, workspaceHint: '' });
            if (res?.ok && res.relPath) finalRel = res.relPath;
          }
          return copyTextToClipboard(finalRel);
        });
        if (selectedText) add('copy-text', s.omniCopyText, () => copyTextToClipboard(selectedText));
        return { header: getBaseName(absBase), entries };
      }

      if (meta.kind === 'mermaid') {
        add('zoom-diagram', s.omniZoomDiagram, () => openFile('', { kind: 'mermaid', mode: 'workbench', rawContent: meta.rawContent, title: meta.text || s.omniZoomDiagram }));
        add('copy-text', s.omniCopyText, () => copyTextToClipboard(meta.rawContent));
        return { header: meta.text || s.omniMermaidSvg || 'Mermaid SVG', entries };
      }
      return null;
    }

    function resolveCaretPoint(clientX, clientY) {
      if (!D || !Number.isFinite(clientX) || !Number.isFinite(clientY)) return null;
      try {
        if (typeof D.caretRangeFromPoint === 'function') {
          const r = D.caretRangeFromPoint(clientX, clientY);
          if (r && r.startContainer) return { node: r.startContainer, offset: r.startOffset };
        }
        if (typeof D.caretPositionFromPoint === 'function') {
          const p = D.caretPositionFromPoint(clientX, clientY);
          if (p && p.offsetNode) return { node: p.offsetNode, offset: p.offset };
        }
      } catch (_) {}
      return null;
    }

    function findHitRangeRect(range, clientX, clientY) {
      if (!range || typeof range.getClientRects !== 'function') return { hit: true, rect: null };
      const rects = range.getClientRects();
      if (!rects || rects.length === 0) return { hit: true, rect: null };
      for (let i = 0; i < rects.length; i++) {
        const rc = rects[i];
        if (clientX >= rc.left - 2 && clientX <= rc.right + 2 && clientY >= rc.top - 2 && clientY <= rc.bottom + 2) return { hit: true, rect: rc };
      }
      return { hit: false, rect: null };
    }
    function hitTestHighlightedToken(clientX, clientY) {
      const pt = resolveCaretPoint(clientX, clientY);
      if (!pt || pt.node.nodeType !== 3) return null;
      const rec = textNodeTokenMap.get(pt.node);
      if (!rec || !rec.spans.length) return null;
      for (let i = 0; i < rec.spans.length; i++) {
        const sp = rec.spans[i];
        if (pt.offset >= sp.start && pt.offset <= sp.end) {
          const rHit = findHitRangeRect(sp.range, clientX, clientY);
          if (rHit.hit) return { kind: sp.type, url: sp.url || '', filePath: sp.filePath || '', lineStart: sp.lineStart, lineEnd: sp.lineEnd, text: sp.display, element: pt.node.parentElement, _node: pt.node, _rect: rHit.rect };
        }
      }
      return null;
    }

    function setHoverTokenCursor(active, targetEl) {
      const nextEl = active && targetEl && targetEl.nodeType === 1 && targetEl !== D?.documentElement ? targetEl : null;
      if (hoverTokenEl === nextEl) return;
      if (hoverTokenEl) {
        try { hoverTokenEl.removeAttribute?.('data-ag-omni-hover-token'); } catch (_) {}
      }
      hoverTokenEl = nextEl;
      hoverTokenActive = Boolean(nextEl);
      if (nextEl) {
        try { nextEl.setAttribute?.('data-ag-omni-hover-token', '1'); } catch (_) {}
      }
    }

    function evalPointerHoverAt(rawTarget, x, y) {
      if (!enabled || !urlHighlight || (!urlHighlight.size && !pathHighlight?.size)) { lastHitCache = null; if (hoverTokenActive) setHoverTokenCursor(false); return; }
      const el = rawTarget && rawTarget.nodeType === 1 ? rawTarget : rawTarget?.parentElement;
      if (!el || !el.isConnected || !highlightedParentCount.get(el) || !findClosest(el, SCAN_CONTAINER_SELECTOR) || isExcludedElement(el)) { lastHitCache = null; if (hoverTokenActive) setHoverTokenCursor(false); return; }
      lastPtrEvalTarget = el; lastPtrEvalX = x; lastPtrEvalY = y;
      if (lastHitCache && lastHitCache.el === el && lastHitCache.node?.isConnected && lastHitCache.rect) {
        const rc = lastHitCache.rect;
        if (x >= rc.left - 2 && x <= rc.right + 2 && y >= rc.top - 2 && y <= rc.bottom + 2) { setHoverTokenCursor(true, lastHitCache.hitEl || el); return; }
      }
      const hit = hitTestHighlightedToken(x, y);
      lastHitCache = hit && hit._rect ? { el, node: hit._node, rect: hit._rect, hitEl: hit.element || el } : null;
      setHoverTokenCursor(Boolean(hit), hit ? (hit.element || el) : null);
    }
    function flushPointerMove() { pointerMoveRaf = null; const target = pendingPointerTarget; pendingPointerTarget = null; evalPointerHoverAt(target, pendingPointerX, pendingPointerY); }
    function onDocPointerMove(ev) {
      if (!enabled || !urlHighlight || (!urlHighlight.size && !pathHighlight?.size)) { if (hoverTokenActive) setHoverTokenCursor(false); return; }
      const rawTarget = ev?.target || null, targetEl = rawTarget && rawTarget.nodeType === 1 ? rawTarget : rawTarget?.parentElement;
      if (!targetEl || !targetEl.isConnected || !highlightedParentCount.get(targetEl)) {
        if (pointerMoveRaf !== null) cancelPendingPointerRaf();
        lastHitCache = null; lastPtrEvalTarget = null;
        if (hoverTokenActive) setHoverTokenCursor(false);
        return;
      }
      if (targetEl === lastPtrEvalTarget && Math.abs(ev.clientX - lastPtrEvalX) < 3 && Math.abs(ev.clientY - lastPtrEvalY) < 3) return;
      if (typeof W?.requestAnimationFrame === 'function') {
        pendingPointerTarget = targetEl; pendingPointerX = ev.clientX; pendingPointerY = ev.clientY;
        if (pointerMoveRaf === null) pointerMoveRaf = W.requestAnimationFrame(flushPointerMove);
        return;
      }
      evalPointerHoverAt(targetEl, ev.clientX, ev.clientY);
    }

function onDocClickCapture(ev) {
if (!enabled) return;
if (activeMenuEl && !findClosest(ev.target, '.ag-omni-menu')) closeContextMenu();
if (ev.button !== 0 || ev.defaultPrevented || ev.altKey || ev.shiftKey) return;
const el = ev.target && ev.target.nodeType === 1 ? ev.target : ev.target?.parentElement;
if (!el || findClosest(el, '[data-testid="agent-input-box"], [contenteditable="true"], .ag-omni-menu, [data-omni-ignore]')) return;
const autoSpan = findClosest(el, '.ag-omni-autolink');
if (autoSpan) {
const autoUrl = autoSpan.getAttribute('data-omni-url'), autoPath = autoSpan.getAttribute('data-omni-path');
if (autoUrl) { ev.preventDefault(); ev.stopPropagation(); void openUrl(autoUrl, resolveEffectiveLinkMode(ev)); return; }
if (autoPath) {
if (isRemote() && !(ev.ctrlKey || ev.metaKey)) return;
ev.preventDefault(); ev.stopPropagation();
const ls = parseInt(autoSpan.getAttribute('data-omni-line-start') || '', 10), le = parseInt(autoSpan.getAttribute('data-omni-line-end') || '', 10);
void openFile(autoPath, { mode: ev.ctrlKey || ev.metaKey ? 'external' : 'workbench', lineStart: Number.isFinite(ls) ? ls : null, lineEnd: Number.isFinite(le) ? le : null });
return;
}
}
const anchor = findClosest(el, 'a[href]');
if (anchor) {
if (anchor.hasAttribute('download') || anchor.getAttribute('data-testid') === 'entity-pill') return;
const href = String(anchor.getAttribute('href') || '').trim();
if (!isHttpUrl(href) || !findClosest(anchor, '.ag-prism-thought-overlay')) return;
ev.preventDefault(); ev.stopPropagation(); void openUrl(href, resolveEffectiveLinkMode(ev));
return;
}
if ((urlHighlight?.size || pathHighlight?.size) && highlightedParentCount.get(el)) {
let sel = '';
try { sel = String(W?.getSelection?.()?.toString?.() || '').trim(); } catch (_) {}
if (!sel) {
const hit = hitTestHighlightedToken(ev.clientX, ev.clientY);
if (hit) {
if (hit.kind === 'file' && isRemote() && !(ev.ctrlKey || ev.metaKey)) return;
ev.preventDefault();
ev.stopPropagation();
if (hit.kind === 'url') {
void openUrl(hit.url, resolveEffectiveLinkMode(ev));
} else if (hit.kind === 'file') {
void openFile(hit.filePath, {
mode: ev.ctrlKey || ev.metaKey ? 'external' : 'workbench',
lineStart: hit.lineStart,
lineEnd: hit.lineEnd,
});
}
}
}
}
}
function onDocContextMenu(ev) {
if (!enabled) return;
const el = ev.target && ev.target.nodeType === 1 ? ev.target : ev.target?.parentElement;
if (!el) return;
if (findClosest(el, '[data-testid="agent-input-box"] [contenteditable="true"]')) { closeContextMenu(); return; }
const nativeAnchor = findClosest(el, 'a[href]');
if (nativeAnchor && !findClosest(nativeAnchor, '.ag-prism-thought-overlay') && isHttpUrl(String(nativeAnchor.getAttribute('href') || '').trim())) {
closeContextMenu(); return;
}
let selectedText = '';
try { selectedText = String(W?.getSelection?.()?.toString?.() || '').trim(); } catch (_) {}
const canHit = Boolean((urlHighlight?.size || pathHighlight?.size) && highlightedParentCount.get(el));
const meta = extractTargetMeta(el, getStrings().omniMermaidDiagram) || (canHit ? hitTestHighlightedToken(ev.clientX, ev.clientY) : null);
if (!meta) { closeContextMenu(); return; }
const built = buildMenuForTarget(meta, selectedText);
if (!built?.entries.length) return;
ev.preventDefault(); ev.stopPropagation();
openContextMenuAt(ev.clientX || 0, ev.clientY || 0, built.header, built.entries);
}

    function onDocKeyDown(ev) {
      if (!enabled || !activeMenuEl) return;
      if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); closeContextMenu(); }
      else if (ev.key === 'ArrowDown') { ev.preventDefault(); highlightMenuIndex(activeMenuIndex + 1); }
      else if (ev.key === 'ArrowUp') { ev.preventDefault(); highlightMenuIndex(activeMenuIndex - 1); }
      else if (ev.key === 'Enter' && activeMenuIndex >= 0 && activeMenuItems[activeMenuIndex]) { ev.preventDefault(); activeMenuItems[activeMenuIndex].click(); }
    }

    function cancelPendingPointerRaf() {
      if (pointerMoveRaf !== null) { try { W?.cancelAnimationFrame?.(pointerMoveRaf); } catch (_) {} pointerMoveRaf = null; }
      pendingPointerTarget = null; lastHitCache = null; lastPtrEvalTarget = null; lastPtrEvalX = lastPtrEvalY = -9999;
    }

    function onWindowBlurOrScroll(ev) {
      if (activeMenuEl) { if (ev?.type === 'scroll' && findClosest(ev.target, '.ag-omni-menu')) return; closeContextMenu(); }
      cancelPendingPointerRaf(); if (hoverTokenActive) setHoverTokenCursor(false);
      if (mountedAuxSwitches.size > 0) {
        if (ev?.type === 'resize') scheduleAuxLayoutSync(false);
        else if (ev?.type === 'scroll') scheduleAuxLayoutSync(true);
      }
    }
    function onWindowMessage(ev) {
      if (!enabled || !ev || !ev.data || typeof ev.data !== 'object' || !serverMeta?.baseUrl || ev.origin !== serverMeta.baseUrl || ev.data.type !== 'ag-prism-workbench-ready') return;
      for (const rec of mountedAuxSwitches) {
        if (rec.iframe && rec.iframe.isConnected && ev.source === rec.iframe.contentWindow) {
          rec.iframe.setAttribute('data-wb-ready', '1'); pushWorkbenchSyncToIframe(rec.iframe, { filePath: rec.filePath }); return;
        }
      }
    }

    function isExcludedElement(el) {
      if (!el || el.nodeType !== 1) return true;
      if (SKIP_WALK_TAGS.has(el.tagName)) return true;
      let staticExcluded = excludedElCache.get(el);
      if (staticExcluded === undefined) {
        staticExcluded = Boolean(findClosest(el, STATIC_EXCLUDED_SELECTOR));
        excludedElCache.set(el, staticExcluded);
      }
      if (staticExcluded) return true;
      return Boolean(findClosest(el, STREAMING_EXCLUDED_SELECTOR));
    }

    function isExcludedFromLinkify(node) {
      return isExcludedElement(node?.parentElement);
    }

    function ensureHighlightRegistries() {
      if (!supportsHighlightApi()) return false;
      if (!urlHighlight) {
        urlHighlight = new W.Highlight();
        W.CSS.highlights.set(HL_URL_NAME, urlHighlight);
      }
      if (!pathHighlight) {
        pathHighlight = new W.Highlight();
        W.CSS.highlights.set(HL_PATH_NAME, pathHighlight);
      }
      return true;
    }

    function collectHighlightAncestors(parentEl) {
      const list = [];
      let cur = parentEl;
      for (let depth = 0; cur && cur.nodeType === 1 && depth < 4; depth++) {
        list.push(cur);
        if (typeof cur.matches === 'function' && cur.matches(SCAN_CONTAINER_SELECTOR)) break;
        cur = cur.parentElement;
      }
      return list;
    }

    function adjustHighlightedAncestors(ancestors, delta) {
      if (!ancestors || !ancestors.length) return;
      for (let i = 0; i < ancestors.length; i++) {
        const el = ancestors[i];
        const next = (highlightedParentCount.get(el) || 0) + delta;
        if (next > 0) highlightedParentCount.set(el, next);
        else highlightedParentCount.delete(el);
      }
    }

    function clearHighlightEntryForNode(textNode) {
      const prev = textNodeTokenMap.get(textNode);
      if (prev && prev.spans) {
        for (const sp of prev.spans) {
          if (sp.range) {
            urlHighlight?.delete?.(sp.range);
            pathHighlight?.delete?.(sp.range);
          }
        }
      }
      if (prev && prev.ancestors) {
        adjustHighlightedAncestors(prev.ancestors, -1);
      }
      textNodeTokenMap.delete(textNode);
      trackedHighlightNodes.delete(textNode);
    }

    let lastPruneAt = 0;
    function pruneDisconnectedHighlights(force = false) {
      const now = Date.now();
      if (!force && now - lastPruneAt < (trackedHighlightNodes.size >= 256 ? 1200 : 3000)) return;
      lastPruneAt = now;
      if (trackedHighlightNodes.size) {
        for (const tn of Array.from(trackedHighlightNodes)) {
          const prev = textNodeTokenMap.get(tn);
          const curParent = tn.parentElement || null;
          if (!tn.isConnected || !curParent) {
            clearHighlightEntryForNode(tn);
            continue;
          }
          if (prev && prev.parentEl !== curParent) {
            excludedElCache.delete(curParent);
            if (isExcludedElement(curParent)) {
              clearHighlightEntryForNode(tn);
              continue;
            }
            adjustHighlightedAncestors(prev.ancestors, -1);
            prev.parentEl = curParent;
            prev.ancestors = collectHighlightAncestors(curParent);
            adjustHighlightedAncestors(prev.ancestors, 1);
          } else if (isExcludedElement(curParent)) {
            clearHighlightEntryForNode(tn);
          }
        }
      }
      if (createdAutolinks.size > 0) {
        for (const el of createdAutolinks) {
          if (!el || el.isConnected === false) createdAutolinks.delete(el);
        }
      }
      if (decoratedMermaidBoxes.size > 0) {
        for (const el of decoratedMermaidBoxes) {
          if (!el || el.isConnected === false) decoratedMermaidBoxes.delete(el);
        }
      }
      if (openedNativeTabs.length > 128) {
        openedNativeTabs.splice(0, openedNativeTabs.length - 128);
      }
      if (mountedAuxSwitches.size > 0) {
        for (const rec of Array.from(mountedAuxSwitches)) {
          if (!rec?.hostEl?.isConnected) unmountSingleAuxSwitch(rec);
        }
      }
    }

    function registerHighlightOnTextNode(textNode) {
      const raw = textNode.nodeValue || '';
      const existing = textNodeTokenMap.get(textNode);
      if (!existing && !mayContainBareToken(raw)) return;
      const curParent = textNode.parentElement || null;
      if (existing && existing.parentEl !== curParent && curParent) {
        excludedElCache.delete(curParent);
      }
      if (isExcludedFromLinkify(textNode)) {
        if (existing) clearHighlightEntryForNode(textNode);
        return;
      }
      if (existing && existing.rawValue === raw) {
        if (existing.parentEl !== curParent) {
          adjustHighlightedAncestors(existing.ancestors, -1);
          existing.parentEl = curParent;
          existing.ancestors = collectHighlightAncestors(curParent);
          adjustHighlightedAncestors(existing.ancestors, 1);
        }
        return;
      }

      const tokens = tokenizeBareText(raw);
      if (!tokens) {
        if (existing) clearHighlightEntryForNode(textNode);
        return;
      }

      ensureHighlightRegistries();
      const oldSpans = existing?.spans || [];
      const reusedOld = oldSpans.length ? new Uint8Array(oldSpans.length) : null;
      const spans = [];
      for (const tok of tokens) {
        if (tok.type === 'text') continue;
        let reusedRange = null;
        for (let k = 0; k < oldSpans.length; k++) {
          if (reusedOld[k]) continue;
          const prev = oldSpans[k];
          if (prev.range && prev.type === tok.type && prev.start === tok.start && prev.end === tok.end) {
            reusedOld[k] = 1;
            reusedRange = prev.range;
            break;
          }
        }
        if (reusedRange) {
          spans.push({ ...tok, range: reusedRange });
          continue;
        }
        try {
          const range = D.createRange();
          range.setStart(textNode, tok.start);
          range.setEnd(textNode, tok.end);
          if (tok.type === 'url') urlHighlight.add(range);
          else pathHighlight.add(range);
          spans.push({ ...tok, range });
        } catch (_) {}
      }
      for (let k = 0; k < oldSpans.length; k++) {
        if (!reusedOld[k] && oldSpans[k].range) {
          urlHighlight?.delete?.(oldSpans[k].range);
          pathHighlight?.delete?.(oldSpans[k].range);
        }
      }
      if (spans.length > 0) {
        const ancestors = existing && existing.parentEl === curParent ? existing.ancestors : collectHighlightAncestors(curParent);
        if (!existing || existing.parentEl !== curParent) {
          if (existing?.ancestors) adjustHighlightedAncestors(existing.ancestors, -1);
          adjustHighlightedAncestors(ancestors, 1);
        }
        textNodeTokenMap.set(textNode, { rawValue: raw, spans, parentEl: curParent, ancestors });
        trackedHighlightNodes.add(textNode);
      } else if (existing) {
        clearHighlightEntryForNode(textNode);
      }
    }

    function linkifyTextNodeFallback(textNode) {
      if (!D || !textNode || processedTextNodes.has(textNode)) return;
      processedTextNodes.add(textNode);
      const raw = textNode.nodeValue || '';
      if (!mayContainBareToken(raw) || isExcludedFromLinkify(textNode)) return;

      const tokens = tokenizeBareText(raw);
      if (!tokens) return;
      const parent = textNode.parentNode;
      if (!parent) return;

      const frag = D.createDocumentFragment();
      for (const tok of tokens) {
        if (tok.type === 'text') {
          const tn = D.createTextNode(tok.value);
          processedTextNodes.add(tn);
          frag.appendChild(tn);
        } else {
          const span = markNoTranslate(D.createElement('span'));
          span.className = 'ag-omni-autolink';
          span.setAttribute('role', 'link');
          span.tabIndex = 0;
          span.textContent = tok.display;
          if (tok.type === 'url') {
            span.setAttribute('data-omni-url', tok.url);
          } else {
            span.setAttribute('data-omni-path', tok.filePath);
            if (tok.lineStart) span.setAttribute('data-omni-line-start', String(tok.lineStart));
            if (tok.lineEnd) span.setAttribute('data-omni-line-end', String(tok.lineEnd));
          }
          createdAutolinks.add(span);
          frag.appendChild(span);
        }
      }
      parent.replaceChild(frag, textNode);
    }

    function scanContainerForBareTokens(container) {
      if (!D || !container || container.nodeType !== 1) return;
      if (isExcludedElement(container)) return;

      const useHighlights = supportsHighlightApi();
      const handleNode = useHighlights ? registerHighlightOnTextNode : linkifyTextNodeFallback;

      if (typeof D.createTreeWalker === 'function') {
        const walker = D.createTreeWalker(container, 4 /* SHOW_TEXT */, {
          acceptNode(node) {
            if (!useHighlights && processedTextNodes.has(node)) return 2;
            const raw = node.nodeValue || '';
            if (!mayContainBareToken(raw) && (!useHighlights || !textNodeTokenMap.has(node))) return 2;
            if (isExcludedFromLinkify(node)) return 2;
            return 1;
          },
        });
        const batch = [];
        let cur;
        while ((cur = walker.nextNode()) && batch.length < 400) batch.push(cur);
        for (let i = 0; i < batch.length; i++) handleNode(batch[i]);
      } else {
        const walk = (el, budget) => {
          if (!el || budget.n <= 0) return;
          if (el.nodeType === 3) {
            budget.n--;
            handleNode(el);
            return;
          }
          if (el.nodeType !== 1) return;
          if (isExcludedElement(el)) return;
          for (const k of Array.from(el.childNodes || [])) walk(k, budget);
        };
        walk(container, { n: 400 });
      }
    }

    function decorateMermaidContainers(scopeEl) {
      if (!D || !scopeEl || typeof scopeEl.querySelectorAll !== 'function') return;
      if (scopeEl.nodeType === 1 && !scopeEl.firstElementChild && !isMermaidContainer(scopeEl)) return;
      const candidates = scopeEl.querySelectorAll('[data-testid*="mermaid"], .mermaid, svg[id^="mermaid"], svg[aria-roledescription]');
      for (const node of candidates) {
        if (!isMermaidContainer(node)) continue;
        const box = node.tagName === 'SVG' && node.parentElement ? node.parentElement : node;
        if (!box || box.hasAttribute('data-omni-mermaid-box')) continue;
        const prevPos = box.style?.position || '';
        box.setAttribute('data-omni-mermaid-box', '1');
        if (prevPos) box.setAttribute('data-omni-orig-pos', prevPos);
        if (box.style && (!prevPos || prevPos === 'static')) box.style.position = 'relative';
        const btn = markNoTranslate(D.createElement('button'));
        btn.type = 'button';
        btn.className = 'ag-omni-mermaid-zoom-btn';
        btn.setAttribute('data-testid', 'ag-omni-mermaid-zoom');
        btn.setAttribute('data-ag-prism-omni-owned', '1');
        const label = getStrings().omniZoomDiagram;
        btn.textContent = `⤢ ${label}`;
        btn.title = label;
        btn.addEventListener('click', (ev) => {
          ev.preventDefault(); ev.stopPropagation();
          const svgEl = box.tagName === 'SVG' ? box : box.querySelector?.('svg');
          if (svgEl) void openFile('', { kind: 'mermaid', mode: 'workbench', rawContent: svgEl.outerHTML, title: getStrings().omniZoomDiagram });
        });
        box.appendChild(btn);
        decoratedMermaidBoxes.add(box);
      }
    }

    function extractAuxFileRef(viewEl) {
      if (!viewEl) return '';
      const directAttr = firstAttr(viewEl, ['data-omni-aux-file', 'data-active-file-uri', 'data-file-uri', 'data-uri', 'data-file-path']);
      if (directAttr) return directAttr;
      const subNode = viewEl.querySelector?.('[data-active-file-uri], [data-file-uri], [data-uri]');
      const subAttr = firstAttr(subNode, ['data-active-file-uri', 'data-file-uri', 'data-uri']);
      if (subAttr) return subAttr;
      const fromSelf = readFiberFileHint(viewEl, 20);
      if (fromSelf) return fromSelf;
      if (viewEl.firstElementChild) {
        const fromChild = readFiberFileHint(viewEl.firstElementChild, 10);
        if (fromChild) return fromChild;
      }
      if (viewEl.parentElement && viewEl.parentElement !== D?.body && viewEl.parentElement !== D?.documentElement) {
        return readFiberFileHint(viewEl.parentElement, 20);
      }
      return '';
    }

    function readSyncFileSizeHint(viewEl, hostEl) {
      for (const el of [viewEl, hostEl]) {
        const attrVal = parseByteSize(el?.getAttribute?.('data-omni-file-size'));
        if (attrVal !== null) return attrVal;
      }
      for (const el of [hostEl, viewEl, hostEl?.firstElementChild, viewEl?.firstElementChild, hostEl?.parentElement]) {
        if (!el || el === D?.body || el === D?.documentElement) continue;
        const fz = readFiberSizeHint(el, 20);
        if (fz !== null) return fz;
      }
      return null;
    }

    function isRecStale(rec, opGen) {
      return !enabled || destroyed || !rec.hostEl?.isConnected || !mountedAuxSwitches.has(rec) || (opGen !== undefined && rec.gen !== opGen);
    }

    async function resolveAutoPreviewFileSize(rec, opGen) {
      if (isRemote()) return null;
      const syncSize = readSyncFileSizeHint(rec.viewEl, rec.hostEl);
      if (syncSize !== null) return syncSize;
      const hasRpc = Boolean(W?.__agPrismOmniBridge?.call || typeof W?.__agPrismOmniCall === 'function');
      if (hasRpc) {
        const res = await callOmniRpc('resolvePath', { rawPath: rec.filePath }, 1500);
        if (isRecStale(rec, opGen)) return null;
        if (res?.ok && res.exists !== false && typeof res.size === 'number' && Number.isFinite(res.size) && res.size >= 0) {
          return res.size;
        }
      }
      const fetchFn = typeof W?.fetch === 'function' ? W.fetch.bind(W) : (typeof fetch === 'function' ? fetch : null);
      if (fetchFn && serverMeta?.baseUrl && serverMeta?.token) {
        try {
          const url = `${serverMeta.baseUrl}/meta?token=${encodeURIComponent(serverMeta.token)}&path=${encodeURIComponent(rec.filePath)}&headBytes=1`;
          const resp = await fetchFn(url);
          if (isRecStale(rec, opGen)) return null;
          if (resp?.ok) {
            const data = await resp.json();
            if (isRecStale(rec, opGen)) return null;
            if (data && typeof data.size === 'number' && Number.isFinite(data.size) && data.size >= 0) return data.size;
          }
        } catch (_) {}
      }
      return null;
    }

    function isValidAuxShell(shell) {
      if (!shell || shell === D?.body || shell === D?.documentElement) return false;
      const shellTid = String(shell.getAttribute?.('data-testid') || '');
      if (shellTid.includes('split') || shellTid === 'overview-panel-host' || shellTid === 'conversation-view') return false;
      return !findClosest(shell, '[data-testid="conversation-view"], aside, .agy-home, .ag-omni-menu');
    }

    function resolveAuxMountHost(viewEl) {
      const tid = String(viewEl.getAttribute?.('data-testid') || '');
      if (viewEl.classList?.contains?.('relative') && viewEl.classList?.contains?.('h-full') && isValidAuxShell(viewEl)) {
        return viewEl;
      }
      const isChildLeaf =
        tid === 'binary-file-no-preview' ||
        tid === 'artifact-pdf-no-preview' ||
        viewEl.hasAttribute?.('data-omni-aux-error') ||
        viewEl.hasAttribute?.('data-omni-aux-file') ||
        matchesShallowHostError(viewEl);
      if (isChildLeaf && viewEl.parentElement) {
        const shell = findClosest(viewEl.parentElement, '.relative.h-full.w-full');
        if (isValidAuxShell(shell)) return shell;
        const parent = viewEl.parentElement;
        const ptid = String(parent.getAttribute?.('data-testid') || '');
        if (parent !== D.body && parent !== D.documentElement && !ptid.includes('split') && ptid !== 'conversation-view' && parent.children?.length === 1) {
          return parent;
        }
      }
      return viewEl;
    }

    function isAutoPreviewFilePath(filePath) {
      const ext = getFileExt(filePath);
      return Boolean(ext && AUTO_PREVIEW_EXTS.has(ext));
    }

    function isNodeAncestorOf(ancestor, node) {
      let cur = node?.parentElement;
      while (cur) {
        if (cur === ancestor) return true;
        cur = cur.parentElement;
      }
      return false;
    }

    function hasMountedAuxAncestor(el) {
      let cur = el;
      while (cur && cur.nodeType === 1) {
        if (auxSwitchByHost.has(cur) || auxSwitchByView.has(cur)) return true;
        cur = cur.parentElement;
      }
      return false;
    }

    function syncAllAuxLayerRects() {
      auxLayoutRaf = null;
      if (!mountedAuxSwitches.size) return;
      const list = Array.from(mountedAuxSwitches);
      const rects = new Array(list.length);
      for (let i = 0; i < list.length; i++) {
        const h = list[i].hostEl;
        rects[i] = h && h.isConnected && typeof h.getBoundingClientRect === 'function' ? h.getBoundingClientRect() : null;
      }
      for (let i = 0; i < list.length; i++) {
        const layer = list[i].layer;
        if (!layer || !layer.style) continue;
        const r = rects[i];
        if (!r || !(r.width > 0) || !(r.height > 0)) {
          layer.style.display = 'none';
        } else {
          layer.style.display = 'flex';
          layer.style.left = `${Math.round(r.left)}px`;
          layer.style.top = `${Math.round(r.top)}px`;
          layer.style.width = `${Math.round(r.width)}px`;
          layer.style.height = `${Math.round(r.height)}px`;
        }
      }
    }

    function cancelAuxLayoutSync() {
      if (auxScrollTimer) { clearTimeout(auxScrollTimer); auxScrollTimer = null; }
      if (auxLayoutRaf !== null) { try { W?.cancelAnimationFrame?.(auxLayoutRaf); } catch (_) {} auxLayoutRaf = null; }
    }

    function scheduleAuxLayoutSync(throttled = false) {
      if (!mountedAuxSwitches.size) return;
      if (throttled) {
        if (auxScrollTimer) return;
        auxScrollTimer = setTimeout(() => {
          auxScrollTimer = null;
          scheduleAuxLayoutSync(false);
        }, 48);
        return;
      }
      if (auxLayoutRaf !== null) return;
      if (typeof W?.requestAnimationFrame === 'function') {
        auxLayoutRaf = W.requestAnimationFrame(syncAllAuxLayerRects);
      } else {
        syncAllAuxLayerRects();
      }
    }

    function ensureAuxResizeObserver() {
      if (!auxResizeObserver && typeof W?.ResizeObserver === 'function') {
        try {
          auxResizeObserver = new W.ResizeObserver(() => scheduleAuxLayoutSync(false));
        } catch (_) {}
      }
      return auxResizeObserver;
    }

    function syncAuxBarUi(rec, strings) {
      if (!rec || !rec.bar) return;
      const s = strings || getStrings();
      const isAuto = isAutoPreviewFilePath(rec.filePath);
      if (rec.btnWb) rec.btnWb.textContent = isAuto ? s.omniViewPreview : s.omniViewWorkbench;
      if (rec.btnRaw) rec.btnRaw.textContent = isAuto ? s.omniViewSource : s.omniViewRaw;
      if (rec.sizeBlocked && rec.activeMode === 'raw') {
        if (!rec.noticeEl && D) {
          const notice = markNoTranslate(D.createElement('span'));
          notice.className = 'ag-omni-aux-notice';
          notice.setAttribute('data-testid', 'ag-omni-large-file-notice');
          notice.setAttribute('data-ag-prism-omni-owned', '1');
          rec.noticeEl = notice;
        }
        if (rec.noticeEl) {
          rec.noticeEl.textContent = s.omniLargeAutoPreviewSkipped;
          rec.noticeEl.title = s.omniLargeAutoPreviewSkipped;
          if (rec.noticeEl.parentNode !== rec.bar) {
            if (rec.sandboxBadge && rec.sandboxBadge.parentNode === rec.bar) rec.bar.insertBefore(rec.noticeEl, rec.sandboxBadge);
            else rec.bar.appendChild(rec.noticeEl);
          }
        }
      } else if (rec.noticeEl) {
        try { rec.noticeEl.remove?.(); } catch (_) {}
        rec.noticeEl = null;
      }
      if (isAuto) {
        if (!rec.sandboxBadge && D) {
          const badge = markNoTranslate(D.createElement('span'));
          badge.className = 'ag-omni-sandbox-badge';
          badge.setAttribute('data-testid', 'ag-omni-sandbox-badge');
          badge.setAttribute('data-ag-prism-omni-owned', '1');
          rec.sandboxBadge = badge;
        }
        if (rec.sandboxBadge) {
          rec.sandboxBadge.textContent = s.omniSandboxIsolated;
          rec.sandboxBadge.title = s.omniSandboxIsolated;
          if (rec.sandboxBadge.parentNode !== rec.bar) rec.bar.appendChild(rec.sandboxBadge);
        }
      } else if (rec.sandboxBadge) {
        try { rec.sandboxBadge.remove?.(); } catch (_) {}
        rec.sandboxBadge = null;
      }
    }

    function isAutoPreviewAuxShell(shell) {
      if (!isValidAuxShell(shell)) return false;
      if (!findClosest(shell, '[data-testid="aux-pane-split"]')) return false;
      if (findClosest(shell, '[data-testid="csv-file-viewer"], video')) return false;
      if (shell.querySelector?.('[data-testid="conversation-view"], aside, .agy-home, [data-testid="csv-file-viewer"], video')) return false;
      const rawRef = extractAuxFileRef(shell);
      if (!rawRef) return false;
      return isAutoPreviewFilePath(parseFileUriToPath(rawRef).filePath);
    }

    function unmountSingleAuxSwitch(rec) {
      if (!rec) return;
      rec.gen += 1;
      try { auxResizeObserver?.unobserve?.(rec.hostEl); } catch (_) {}
      try { rec.layer?.remove?.(); } catch (_) {}
      auxSwitchByHost.delete(rec.hostEl);
      auxSwitchByView.delete(rec.viewEl);
      rec.sandboxBadge = null;
      rec.noticeEl = null;
      mountedAuxSwitches.delete(rec);
      if (!mountedAuxSwitches.size) {
        cancelAuxLayoutSync();
        if (auxResizeObserver) { try { auxResizeObserver.disconnect(); } catch (_) {} auxResizeObserver = null; }
      }
    }

    function hasHostUnsupportedState(viewEl, hostEl) {
      const root = hostEl || viewEl;
      if (!root) return false;
      const tid = String(viewEl?.getAttribute?.('data-testid') || '');
      if (
        viewEl?.isConnected &&
        (tid === 'binary-file-no-preview' ||
          tid === 'artifact-pdf-no-preview' ||
          viewEl.hasAttribute?.('data-omni-aux-error') ||
          viewEl.hasAttribute?.('data-omni-aux-file'))
      ) {
        return true;
      }
      if (root.querySelector?.(AUX_FILE_VIEW_SELECTOR)) return true;
      return matchesShallowHostError(root);
    }

async function maybeAutoActivateAux(rec) {
if (isRemote()) return;
const opGen = rec.gen;
if (hasHostUnsupportedState(rec.viewEl, rec.hostEl)) {
if (rec.activeMode === 'workbench' && rec.iframe && serverMeta?.baseUrl && serverMeta?.token) {
const nextSrc = buildViewerUrl(serverMeta, { filePath: rec.filePath, kind: detectPreviewKind(rec.filePath) });
if (rec.iframe.src !== nextSrc) { rec.iframe.removeAttribute('data-wb-ready'); rec.iframe.src = nextSrc; }
pushWorkbenchSyncToIframe(rec.iframe, { filePath: rec.filePath });
} else {
await rec.switchMode(true, { auto: true, gen: opGen });
}
return;
}
if (!isAutoPreviewFilePath(rec.filePath)) return;
let size = readSyncFileSizeHint(rec.viewEl, rec.hostEl);
if (size === null) {
size = await resolveAutoPreviewFileSize(rec, opGen);
if (isRecStale(rec, opGen) || rec.userToggled) return;
}
rec.fileSize = size;
if (size !== null && size > AUTO_PREVIEW_MAX_BYTES) {
rec.sizeBlocked = true;
if (rec.activeMode === 'workbench') await rec.switchMode(false, { auto: true, gen: opGen });
else syncAuxBarUi(rec, getStrings());
return;
}
rec.sizeBlocked = false;
await rec.switchMode(true, { auto: true, gen: opGen });
}

function reconcileMountedAuxSwitches() {
if (!mountedAuxSwitches.size) return;
for (const rec of Array.from(mountedAuxSwitches)) {
if (!rec.hostEl || !rec.hostEl.isConnected) {
unmountSingleAuxSwitch(rec);
continue;
}
const hostUnsupported = hasHostUnsupportedState(rec.viewEl, rec.hostEl);
if (!hostUnsupported && rec.hostEl.querySelector?.('[data-testid="csv-file-viewer"], video')) {
unmountSingleAuxSwitch(rec);
continue;
}
const curRaw = extractAuxFileRef(rec.hostEl) || extractAuxFileRef(rec.viewEl);
if (!curRaw) continue;
const curPath = parseFileUriToPath(curRaw).filePath;
if (curPath && curPath !== rec.filePath) {
const nextExt = getFileExt(curPath);
const keepUnsupported = Boolean(nextExt && AUX_SWITCHABLE_EXTS.has(nextExt) && hostUnsupported);
const keepAutoPreview = Boolean(nextExt && AUTO_PREVIEW_EXTS.has(nextExt) && isAutoPreviewAuxShell(rec.hostEl));
if (keepUnsupported || keepAutoPreview) {
rec.filePath = curPath;
rec.userToggled = false;
rec.sizeBlocked = false;
rec.fileSize = null;
rec.gen += 1;
syncAuxBarUi(rec, getStrings());
void maybeAutoActivateAux(rec);
} else {
unmountSingleAuxSwitch(rec);
}
}
}
if (mountedAuxSwitches.size) syncAllAuxLayerRects();
}

function collectAuxCandidateViews(scopeEl) {
const seen = new Set();
const candidates = [];
const pushUnique = (el) => {
if (el && el.nodeType === 1 && !seen.has(el)) { seen.add(el); candidates.push(el); }
};
if (typeof scopeEl.matches === 'function' && scopeEl.matches(AUX_FILE_VIEW_SELECTOR)) pushUnique(scopeEl);
for (const el of scopeEl.querySelectorAll(AUX_FILE_VIEW_SELECTOR)) pushUnique(el);

const shellPool = new Set();
if (scopeEl !== D.body && scopeEl !== D.documentElement) {
const ancShell = findClosest(scopeEl, '.relative.h-full.w-full');
if (isValidAuxShell(ancShell)) shellPool.add(ancShell);
}
for (const sh of scopeEl.querySelectorAll('.relative.h-full.w-full')) {
if (isValidAuxShell(sh)) shellPool.add(sh);
}

const autoShells = [];
for (const sh of shellPool) {
if (sh.querySelector?.(AUX_FILE_VIEW_SELECTOR)) continue;
if (matchesShallowHostError(sh)) pushUnique(sh);
else if (isAutoPreviewAuxShell(sh)) autoShells.push(sh);
}
for (const sh of autoShells) {
if (!autoShells.some((other) => other !== sh && isNodeAncestorOf(sh, other))) pushUnique(sh);
}
return candidates;
}

function decorateAuxUnsupportedViews(scopeEl) {
if (isRemote()) {
for (const rec of Array.from(mountedAuxSwitches)) unmountSingleAuxSwitch(rec);
return;
}
if (!D || !scopeEl || typeof scopeEl.querySelectorAll !== 'function') return;
reconcileMountedAuxSwitches();
      const candidates = collectAuxCandidateViews(scopeEl);
      for (const viewEl of candidates) {
if (hasMountedAuxAncestor(viewEl)) continue;
const rawAttr = extractAuxFileRef(viewEl);
if (!rawAttr) continue;
const { filePath } = parseFileUriToPath(rawAttr);
const ext = getFileExt(filePath);
if (!ext || !AUX_SWITCHABLE_EXTS.has(ext)) continue;
const hostEl = resolveAuxMountHost(viewEl);
if (auxSwitchByHost.has(hostEl) || hasMountedAuxAncestor(hostEl)) continue;
const portal = getAuxPortal();
if (!portal) continue;
const layer = markNoTranslate(D.createElement('div'));
layer.className = 'ag-omni-aux-layer';
layer.setAttribute('data-testid', 'ag-omni-aux-layer');
layer.setAttribute('data-ag-prism-omni-owned', '1');
if (layer.style) {
layer.style.position = 'fixed';
layer.style.display = 'flex';
layer.style.flexDirection = 'column';
layer.style.pointerEvents = 'none';
layer.style.overflow = 'hidden';
}
const bar = markNoTranslate(D.createElement('div'));
bar.className = 'ag-omni-aux-bar';
bar.setAttribute('data-testid', 'ag-omni-aux-switcher');
bar.setAttribute('data-ag-prism-omni-owned', '1');
if (bar.style) bar.style.pointerEvents = 'auto';
const btnWb = D.createElement('button');
btnWb.type = 'button'; btnWb.className = 'ag-omni-btn';
const btnRaw = D.createElement('button');
btnRaw.type = 'button'; btnRaw.className = 'ag-omni-btn';
btnRaw.setAttribute('data-active', '1');
bar.appendChild(btnWb); bar.appendChild(btnRaw);
layer.appendChild(bar);
portal.appendChild(layer);
const rec = {
viewEl, hostEl, layer, bar, btnWb, btnRaw,
sandboxBadge: null, noticeEl: null, iframe: null,
filePath, activeMode: 'raw', userToggled: false, sizeBlocked: false, fileSize: null, gen: 1,
};
syncAuxBarUi(rec, getStrings());
const switchMode = async (toWorkbench, opts = {}) => {
const isAuto = Boolean(opts.auto);
const opGen = opts.gen ?? rec.gen;
if (!isAuto) rec.userToggled = true;
if (toWorkbench) {
const meta = await ensureServerMeta();
if (isRecStale(rec, opGen)) return;
if (isAuto && rec.userToggled) return;
if (!meta) { if (!isAuto) void openFile(rec.filePath, { mode: 'workbench' }); return; }
btnWb.setAttribute('data-active', '1');
btnRaw.removeAttribute('data-active');
rec.activeMode = 'workbench';
rec.layer.setAttribute('data-active-mode', 'workbench');
if (!rec.iframe) {
const ifr = markNoTranslate(D.createElement('iframe'));
ifr.className = 'ag-omni-aux-overlay';
ifr.setAttribute('data-testid', 'ag-omni-aux-iframe');
ifr.setAttribute('data-ag-prism-omni-owned', '1');
ifr.setAttribute('referrerpolicy', 'no-referrer');
ifr.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms');
if (ifr.style) {
ifr.style.backgroundColor = 'var(--ag-cs-tonal-0,var(--background,#0B0B0E))';
ifr.style.opacity = '1';
ifr.style.pointerEvents = 'auto';
}
ifr.addEventListener('load', () => {
if (!mountedAuxSwitches.has(rec)) return;
pushWorkbenchSyncToIframe(ifr, { filePath: rec.filePath });
if (!ifr.hasAttribute('data-wb-ready')) ifr.setAttribute('data-wb-ready', '1');
});
rec.iframe = ifr;
rec.layer.appendChild(ifr);
}
const nextSrc = buildViewerUrl(meta, { filePath: rec.filePath, kind: detectPreviewKind(rec.filePath) });
rec.iframe.hidden = false;
if (rec.iframe.style) {
rec.iframe.style.opacity = '1';
rec.iframe.style.pointerEvents = 'auto';
rec.iframe.style.backgroundColor = 'var(--ag-cs-tonal-0,var(--background,#0B0B0E))';
}
if (rec.iframe.src !== nextSrc) { rec.iframe.removeAttribute('data-wb-ready'); rec.iframe.src = nextSrc; }
pushWorkbenchSyncToIframe(rec.iframe, { filePath: rec.filePath });
syncAuxBarUi(rec, getStrings());
syncAllAuxLayerRects();
} else {
btnRaw.setAttribute('data-active', '1');
btnWb.removeAttribute('data-active');
rec.activeMode = 'raw';
rec.layer.removeAttribute('data-active-mode');
if (rec.iframe) {
rec.iframe.hidden = true;
if (rec.iframe.style) rec.iframe.style.pointerEvents = 'none';
}
syncAuxBarUi(rec, getStrings());
}
};
rec.switchMode = switchMode;
btnWb.addEventListener('click', () => void switchMode(true));
btnRaw.addEventListener('click', () => void switchMode(false));
auxSwitchByHost.set(hostEl, rec);
auxSwitchByView.set(viewEl, rec);
mountedAuxSwitches.add(rec);
try { ensureAuxResizeObserver()?.observe?.(hostEl); } catch (_) {}
syncAllAuxLayerRects();
void maybeAutoActivateAux(rec);
}
}
function runScanNow(targetRoot) {
if (!enabled || !D) return;
const root = targetRoot || D.body || D.documentElement;
if (!root || root.nodeType !== 1) return;
pruneDisconnectedHighlights();
if (typeof root.matches === 'function' && root.matches(SCAN_CONTAINER_SELECTOR)) scanContainerForBareTokens(root);
else if (typeof root.querySelectorAll === 'function') for (const c of root.querySelectorAll(SCAN_CONTAINER_SELECTOR)) scanContainerForBareTokens(c);
decorateMermaidContainers(root);
decorateAuxUnsupportedViews(root);
}
function isIgnoredMutationTarget(node, batchCache) {
let cur = node && node.nodeType === 1 ? node : node?.parentElement, sawExplicitScan = false, trail = null;
const finish = (val) => { if (batchCache && !sawExplicitScan && trail) for (let i = 0; i < trail.length; i++) batchCache.set(trail[i], val); return val; };
for (let d = 0; cur && d < 24; d++, cur = cur.parentElement) {
if (batchCache && !sawExplicitScan) {
const cached = batchCache.get(cur);
if (cached !== undefined) return finish(cached);
(trail || (trail = [])).push(cur);
}
const scanAttr = cur.getAttribute?.('data-omni-scan');
if (scanAttr !== null && scanAttr !== undefined && scanAttr !== 'false' && scanAttr !== '0') sawExplicitScan = true;
if (!sawExplicitScan && cur.hasAttribute?.('data-ag-owned')) return finish(true);
const id = cur.id;
if (id === 'ag-prism-pulse-bar' || id === 'ag-pulse-status-bar' || id === 'ag-cs-settings-sec' || id === 'agy-theme-switcher' || id === 'agy-theme-menu' || id === 'antigravity-quota-widget' || id === 'antigravity-translation-audit' || id === 'ag-usage-monitor-capsule' || id === 'ag-usage-monitor-portal') return finish(true);
if (cur.hasAttribute?.('data-agy-hans-ui')) return finish(true);
if (!sawExplicitScan && cur.getAttribute?.('role') === 'dialog') return finish(true);
if (cur.hasAttribute?.('data-hover-card-popup') || cur.tagName === 'ASIDE') return finish(true);
if (d === 0) {
const f = cur.firstElementChild;
if (f?.hasAttribute?.('data-hover-card-popup') || f?.firstElementChild?.hasAttribute?.('data-hover-card-popup')) return finish(true);
if (cur.hasAttribute?.('data-base-ui-portal') && cur.querySelector?.('[data-hover-card-popup]')) return finish(true);
}
const tid = cur.getAttribute?.('data-testid');
if (tid === 'agent-input-box' || tid === 'conversation-row-sidebar' || tid === 'conversation-list-sidebar' || tid === 'project-header') return finish(true);
if (cur.parentElement?.getAttribute?.('data-testid') === 'sidebar-split' && cur === cur.parentElement.firstElementChild) return finish(true);
const cls = typeof cur.className === 'string' ? cur.className : '';
if (cls && (cls.indexOf('ag-prism-thought-') !== -1 || cls.indexOf('ag-omni-') !== -1 || cls.indexOf('ces-root') !== -1 || cls.indexOf('ag-cs-stream-chunk') !== -1 || cls.indexOf('ag-cs-code-scan') !== -1 || cls.indexOf('ag-cs-crab') !== -1 || cls.indexOf('ag-cs-conv-aura-host') !== -1 || cls.indexOf('ag-cs-ripple-host') !== -1 || cls.indexOf('ag-anim-icon') !== -1 || cls.indexOf('ag-cs-thinking-spark') !== -1 || cls.indexOf('ag-cs-prism-rim-cv') !== -1 || cls.indexOf('ag-cs-smooth-caret') !== -1 || cls.indexOf('ag-v2-mascot-') !== -1 || cls.indexOf('ag-v2-chroma-fx') !== -1)) return finish(true);
}
return finish(false);
}
function scheduleTextNodeHighlight(textNode) {
if (!enabled || !textNode || textNode.nodeType !== 3) return;
const raw = textNode.nodeValue || '';
const tracked = textNodeTokenMap.has(textNode);
if (!mayContainBareToken(raw) && !tracked) return;
if (!tracked && (!textNode.parentElement || !findClosest(textNode.parentElement, SCAN_CONTAINER_SELECTOR))) {
return;
}
pendingTextNodes.add(textNode);
if (textScanTimer) return;
const delay = D?.documentElement?.hasAttribute?.('data-ag-cs-stream-active') ? 480 : 120;
textScanTimer = setTimeout(() => {
textScanTimer = null;
if (!enabled) {
pendingTextNodes.clear();
return;
}
const batch = Array.from(pendingTextNodes);
pendingTextNodes.clear();
for (let i = 0; i < batch.length; i++) {
const tn = batch[i];
if (!tn.isConnected) clearHighlightEntryForNode(tn);
else registerHighlightOnTextNode(tn);
}
}, delay);
}
function hasPendingAncestor(el, set) {
let cur = el?.parentElement;
while (cur) {
if (set.has(cur)) return true;
cur = cur.parentElement;
}
return false;
}
function drainScanWorkQueue() {
scanSliceTimer = null;
if (!enabled) { scanWorkQueue.length = 0; scanWorkSet.clear(); scanWorkHead = 0; return; }
const nowFn = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());
const t0 = nowFn();
let scannedAuxSplit = false, processed = 0;
while (scanWorkHead < scanWorkQueue.length) {
const r = scanWorkQueue[scanWorkHead];
scanWorkQueue[scanWorkHead++] = null;
scanWorkSet.delete(r);
if (!r || !r.isConnected) continue;
if (findClosest(r, SCAN_CONTAINER_SELECTOR)) scanContainerForBareTokens(r);
else if (typeof r.querySelectorAll === 'function') for (const c of r.querySelectorAll(SCAN_CONTAINER_SELECTOR)) scanContainerForBareTokens(c);
decorateMermaidContainers(r);
if (!findClosest(r, '[data-testid="conversation-view"]')) {
const auxRoot = !scannedAuxSplit && (findClosest(r, '[data-testid="aux-pane-split"]') || r.querySelector?.('[data-testid="aux-pane-split"]'));
if (auxRoot) { scannedAuxSplit = true; decorateAuxUnsupportedViews(auxRoot); }
else if ((typeof r.matches === 'function' && r.matches(AUX_FILE_VIEW_SELECTOR)) || r.querySelector?.(AUX_FILE_VIEW_SELECTOR)) decorateAuxUnsupportedViews(r);
}
processed += 1;
if (scanWorkHead < scanWorkQueue.length && nowFn() - t0 >= 6) {
if (scanWorkHead > 64) { scanWorkQueue.splice(0, scanWorkHead); scanWorkHead = 0; }
scanSliceTimer = setTimeout(drainScanWorkQueue, 0);
return;
}
}
scanWorkQueue.length = 0;
scanWorkHead = 0;
}
function scheduleIncrementalScan(node) {
if (!enabled || !D) return;
const el = node && node.nodeType === 1 ? node : node?.parentElement;
if (el) pendingScanRoots.add(el);
if (scanTimer) return;
const delay = D.documentElement?.hasAttribute?.('data-ag-cs-stream-active') ? 280 : 60;
scanTimer = setTimeout(() => {
scanTimer = null;
if (!enabled) { pendingScanRoots.clear(); return; }
pruneDisconnectedHighlights();
const rootSet = new Set(pendingScanRoots);
pendingScanRoots.clear();
for (const r of rootSet) {
if (!r || !r.isConnected || (rootSet.size > 1 && hasPendingAncestor(r, rootSet))) continue;
if (!scanWorkSet.has(r)) { scanWorkSet.add(r); scanWorkQueue.push(r); }
}
if (scanWorkHead < scanWorkQueue.length && !scanSliceTimer) drainScanWorkQueue();
}, delay);
}
function ensureStyleInjected() {
if (!D) return;
let styleEl = D.getElementById?.(STYLE_EL_ID);
if (!styleEl) {
styleEl = D.createElement('style');
styleEl.id = STYLE_EL_ID;
styleEl.textContent = OMNI_CSS;
(D.head || D.documentElement)?.appendChild?.(styleEl);
}
}
function unwrapAllModifications() {
if (textScanTimer) { clearTimeout(textScanTimer); textScanTimer = null; }
pendingTextNodes.clear(); lastHitCache = null; lastPtrEvalTarget = null; lastPtrEvalX = lastPtrEvalY = -9999;
for (const tn of Array.from(trackedHighlightNodes)) clearHighlightEntryForNode(tn);
trackedHighlightNodes.clear();
if (urlHighlight) { try { urlHighlight.clear(); } catch (_) {} urlHighlight = null; }
if (pathHighlight) { try { pathHighlight.clear(); } catch (_) {} pathHighlight = null; }
try { W?.CSS?.highlights?.delete?.(HL_URL_NAME); W?.CSS?.highlights?.delete?.(HL_PATH_NAME); } catch (_) {}
setHoverTokenCursor(false);
const parentsToNormalize = new Set();
for (const span of Array.from(createdAutolinks)) {
const p = span.parentNode;
if (p && D) { p.replaceChild(D.createTextNode(span.textContent || ''), span); parentsToNormalize.add(p); }
else try { span.remove?.(); } catch (_) {}
}
createdAutolinks.clear();
for (const p of parentsToNormalize) try { p.normalize?.(); } catch (_) {}
for (const box of Array.from(decoratedMermaidBoxes)) {
box.querySelectorAll?.('.ag-omni-mermaid-zoom-btn').forEach((b) => b.remove());
if (box.style) box.style.position = box.getAttribute?.('data-omni-orig-pos') || '';
box.removeAttribute?.('data-omni-orig-pos'); box.removeAttribute?.('data-omni-mermaid-box');
}
decoratedMermaidBoxes.clear();
for (const rec of Array.from(mountedAuxSwitches)) unmountSingleAuxSwitch(rec);
mountedAuxSwitches.clear();
}
function getDomBus() { return (W && (W.__agDomBus || W.__agPrismDomBus)) || null; }
function ensureRootAttrObserver() {
if (!D?.documentElement || !W || rootAttrObserver) return;
const rootAttrFilter = ['data-ag-cs-theme', 'data-ag-cs-palette', 'data-ag-cs-light-preset', 'data-ag-cs-accent', 'data-ag-cs-corners', 'data-ag-cs-motion', 'data-ag-cs-lang', 'data-ag-prism-omni', 'data-ag-prism-link-target'];
const onRootAttrs = (mutations) => {
let needSync = false;
for (const m of mutations) {
const attr = m.attributeName;
if (attr === 'data-ag-prism-omni') {
const v = D.documentElement.getAttribute('data-ag-prism-omni');
if (v === 'off' && enabled) { sync({ omniModule: 'off' }); return; }
if (v === 'on' && !enabled) { sync({ omniModule: 'on' }); return; }
} else if (attr === 'data-ag-prism-link-target') {
const lt = D.documentElement.getAttribute('data-ag-prism-link-target');
if (lt === 'builtin' || lt === 'external') linkTarget = lt;
} else needSync = true;
}
if (needSync && enabled) broadcastThemeAndLocaleSync();
};
const bus = getDomBus();
if (bus && typeof bus.subscribe === 'function') {
rootAttrObserver = { disconnect: bus.subscribe('omni-root-attr', onRootAttrs, { doc: D, win: W, priority: 'high', observeOptions: { childList: false, subtree: false, attributes: true, attributeFilter: rootAttrFilter } }) };
return;
}
if (typeof W.MutationObserver !== 'function') return;
rootAttrObserver = new W.MutationObserver(onRootAttrs);
rootAttrObserver.observe(D.documentElement, { attributes: true, attributeFilter: rootAttrFilter });
}
function attachRuntime() {
if (mounted || !D || !W) return;
mounted = true; installRpcResolver(); ensureStyleInjected(); ensureRootAttrObserver();
D.addEventListener('click', onDocClickCapture, true); D.addEventListener('contextmenu', onDocContextMenu, true);
D.addEventListener('keydown', onDocKeyDown, true); D.addEventListener('mousemove', onDocPointerMove, { passive: true });
D.addEventListener('visibilitychange', onWindowBlurOrScroll); D.addEventListener('scroll', onWindowBlurOrScroll, { capture: true, passive: true });
W.addEventListener?.('blur', onWindowBlurOrScroll); W.addEventListener?.('resize', onWindowBlurOrScroll); W.addEventListener?.('message', onWindowMessage);
const domAttrFilter = ['data-ag-cs-spark-streaming', 'data-ag-cs-thought-streaming', 'data-active-file-uri', 'data-file-uri', 'data-uri', 'data-file-path'];
const onDomMutations = (mutations) => {
const batchIgnored = typeof WeakMap === 'function' ? new WeakMap() : null;
const auxCache = mountedAuxSwitches.size > 0 ? new Map() : null;
const inAuxSplit = (el) => {
if (!el) return false;
if (auxCache) { const h = auxCache.get(el); if (h !== undefined) return h; }
const v = Boolean(findClosest(el, '[data-testid="aux-pane-split"]'));
if (auxCache) auxCache.set(el, v);
return v;
};
for (let i = 0; i < mutations.length; i++) {
const m = mutations[i];
if (isIgnoredMutationTarget(m.target, batchIgnored)) continue;
if (m.type === 'childList') {
const useHl = supportsHighlightApi(); let qAux = false;
for (let j = 0; j < m.addedNodes.length; j++) {
const n = m.addedNodes[j];
if ((n.nodeType !== 1 && n.nodeType !== 3) || isIgnoredMutationTarget(n, batchIgnored)) continue;
if (useHl && n.nodeType === 3) {
scheduleTextNodeHighlight(n);
if (!qAux && mountedAuxSwitches.size > 0 && inAuxSplit(m.target)) { qAux = true; scheduleIncrementalScan(m.target); }
} else scheduleIncrementalScan(n);
}
if (!qAux && m.removedNodes.length > 0 && mountedAuxSwitches.size > 0 && inAuxSplit(m.target)) scheduleIncrementalScan(m.target);
} else if (m.type === 'characterData' && m.target) {
if (supportsHighlightApi() && m.target.nodeType === 3) {
scheduleTextNodeHighlight(m.target);
if (mountedAuxSwitches.size > 0 && inAuxSplit(m.target)) scheduleIncrementalScan(m.target);
} else scheduleIncrementalScan(m.target);
} else if (m.type === 'attributes') {
const a = m.attributeName;
if ((a === 'data-ag-cs-spark-streaming' || a === 'data-ag-cs-thought-streaming') && m.target && !m.target.hasAttribute?.(a)) scheduleIncrementalScan(m.target);
else if ((a === 'data-active-file-uri' || a === 'data-file-uri' || a === 'data-uri' || a === 'data-file-path') && m.target && inAuxSplit(m.target)) scheduleIncrementalScan(m.target);
}
}
};
const bus = getDomBus();
if (bus && typeof bus.subscribe === 'function') {
domObserver = { disconnect: bus.subscribe('omni-dom', onDomMutations, { doc: D, win: W, priority: 'low', observeOptions: { childList: true, subtree: true, attributes: true, attributeFilter: domAttrFilter } }) };
} else if (typeof W.MutationObserver === 'function') {
domObserver = new W.MutationObserver(onDomMutations);
const obsRoot = D.body || D.documentElement;
if (obsRoot) domObserver.observe(obsRoot, { childList: true, subtree: true, attributes: true, attributeFilter: domAttrFilter });
}
runScanNow(D.body || D.documentElement);
}
function detachRuntime(removeRootAttrs = false) {
if (scanTimer) { clearTimeout(scanTimer); scanTimer = null; }
if (scanSliceTimer) { clearTimeout(scanSliceTimer); scanSliceTimer = null; }
if (textScanTimer) { clearTimeout(textScanTimer); textScanTimer = null; }
cancelPendingPointerRaf(); cancelAuxLayoutSync();
if (auxResizeObserver) { try { auxResizeObserver.disconnect(); } catch (_) {} auxResizeObserver = null; }
pendingScanRoots.clear(); scanWorkQueue.length = 0; scanWorkSet.clear(); scanWorkHead = 0; pendingTextNodes.clear();
if (domObserver) { try { domObserver.disconnect(); } catch (_) {} domObserver = null; }
if (removeRootAttrs && rootAttrObserver) { try { rootAttrObserver.disconnect(); } catch (_) {} rootAttrObserver = null; }
closeContextMenu(); purgeLegacyOmniDock(); unwrapAllModifications();
if (D) {
D.removeEventListener('click', onDocClickCapture, true); D.removeEventListener('contextmenu', onDocContextMenu, true);
D.removeEventListener('keydown', onDocKeyDown, true); D.removeEventListener('mousemove', onDocPointerMove, { passive: true });
D.removeEventListener('visibilitychange', onWindowBlurOrScroll); D.removeEventListener('scroll', onWindowBlurOrScroll, { capture: true, passive: true });
try { D.getElementById?.(STYLE_EL_ID)?.remove?.(); } catch (_) {}
const ap = D.getElementById?.('ag-prism-aux-portal') || D.body?.querySelector?.('#ag-prism-aux-portal');
if (ap && !ap.children?.length) try { ap.remove(); } catch (_) {}
if (removeRootAttrs) { const pr = D.getElementById?.('ag-prism-overlay-portal'); if (pr && !pr.children?.length) try { pr.remove(); } catch (_) {} }
if (D.documentElement) {
D.documentElement.removeAttribute?.('data-ag-omni-hover-token');
if (removeRootAttrs) { D.documentElement.removeAttribute?.('data-ag-prism-omni'); D.documentElement.removeAttribute?.('data-ag-prism-link-target'); }
}
}
if (W) { W.removeEventListener?.('blur', onWindowBlurOrScroll); W.removeEventListener?.('resize', onWindowBlurOrScroll); W.removeEventListener?.('message', onWindowMessage); }
mounted = false;
}
function sync(cfg = null, incomingServerMeta = null) {
purgeLegacyOmniDock();
if (isRemote()) serverMeta = null;
else if (incomingServerMeta && typeof incomingServerMeta === 'object' && incomingServerMeta.baseUrl) {
serverMeta = {
baseUrl: String(incomingServerMeta.baseUrl).replace(/\/+$/, ''),
token: String(incomingServerMeta.token || ''),
port: incomingServerMeta.port || null,
};
}
const rootEl = D?.documentElement;
const rawOmni =
cfg && cfg.omniModule !== undefined
? cfg.omniModule
: rootEl?.getAttribute?.('data-ag-prism-omni') || 'on';
const nextEnabled = rawOmni !== 'off' && rawOmni !== false;
if (destroyed && !nextEnabled) return getState();
destroyed = false;
const rawTarget =
cfg && cfg.linkTarget !== undefined
? cfg.linkTarget
: rootEl?.getAttribute?.('data-ag-prism-link-target') || linkTarget || 'builtin';
linkTarget = rawTarget === 'external' ? 'external' : 'builtin';
enabled = nextEnabled;
if (!enabled) {
detachRuntime(true);
return getState();
}
ensureRootAttrObserver();
if (rootEl?.setAttribute) {
if (rootEl.getAttribute('data-ag-prism-omni') !== 'on') {
rootEl.setAttribute('data-ag-prism-omni', 'on');
}
if (rootEl.getAttribute('data-ag-prism-link-target') !== linkTarget) {
rootEl.setAttribute('data-ag-prism-link-target', linkTarget);
}
}
attachRuntime();
broadcastThemeAndLocaleSync();
      return getState();
    }

    function destroy() {
      destroyed = true;
      enabled = false;
      if (rootAttrObserver) {
        try { rootAttrObserver.disconnect(); } catch (_) {}
        rootAttrObserver = null;
      }
      for (const item of pendingRpc.values()) {
        clearTimeout(item.timer);
        item.resolve({ ok: false, disposed: true });
      }
      pendingRpc.clear();
      logicalTabIdMap.clear();
      detachRuntime(true);
    }

    function getState() {
      return {
        version: VERSION,
        enabled,
        mounted,
        isRemote: isRemote(),
        highlightMode: supportsHighlightApi() ? 'css-highlights' : 'span-fallback',
        linkTarget,
        hasServerMeta: Boolean(serverMeta?.baseUrl && serverMeta?.token),
        serverMeta: serverMeta ? { ...serverMeta } : null,
        dockOpen: false,
        lastOpenedTab: lastOpenedTab ? { ...lastOpenedTab } : null,
        openedTabsCount: openedNativeTabs.length,
        menuOpen: Boolean(activeMenuEl && activeMenuEl.isConnected),
      };
    }

    return {
      version: VERSION,
      sync,
      openUrl,
      openFile,
      openInHostNativeBrowserTab,
      destroy,
      getState,
      _getOpenedTabs: () => openedNativeTabs.map((x) => ({ ...x })),
      _scanRoot: runScanNow,
    };
  }

  return {
    VERSION,
    PREVIEW_KIND_BY_EXT,
    AUTO_PREVIEW_EXTS,
    AUTO_PREVIEW_MAX_BYTES,
    matchesShallowHostError,
    detectRemoteAuthority,
    isRemoteWindow,
    createOmniClient,
    shortStableHash,
    normalizeLangCode,
    splitPathAndLineRange,
    parseFileUriToPath,
    detectPreviewKind,
    computeRelativePath,
    tokenizeBareText,
    extractTargetMeta,
  };
});
