/* ============================================================
   CLOUD SYNC v1 — Publish from ANY device (phone or PC)
   ------------------------------------------------------------
   • Sends new media + portfolio.json straight to GitHub in ONE
     commit, so uploads from the phone go live without the PC
     "Publish Website.bat" server.
   • Uses a GitHub token that is stored only in this browser
     (localStorage) — never in the website code.
   • Turns large inline images/videos (data: URLs) into real files
     inside /media, so portfolio.json stays small and fast on mobile.
   • Update watcher: when a newer version of the site goes live,
     open pages show a "Tap to refresh" button.
   ============================================================ */
(function () {
  'use strict';

  const OWNER     = 'designcorner488';
  const REPO      = 'designcorner488.github.io';
  const BRANCH    = 'master';
  const PAGES     = 'https://designcorner488.github.io';
  const API       = `https://api.github.com/repos/${OWNER}/${REPO}`;
  const TOKEN_KEY = 'cms_gh_token';          // same key the /admin panel uses
  const MB        = 1024 * 1024;
  const MAX_FILE_MB      = 90;               // GitHub rejects files over 100 MB
  const INLINE_MIN_CHARS = 8000;             // data: URLs bigger than ~6 KB become files

  const TOKEN_PAGE = 'https://github.com/settings/personal-access-tokens/new'
    + '?name=' + encodeURIComponent('Design Corner website publish')
    + '&description=' + encodeURIComponent('Lets the website edit mode publish from phone or PC')
    + '&target_name=' + OWNER
    + '&expires_in=366&contents=write';

  /* ---------------- token ---------------- */
  function getToken() {
    try { return (localStorage.getItem(TOKEN_KEY) || '').trim(); } catch (e) { return ''; }
  }
  function hasToken() { return getToken().length >= 20; }
  function storeToken(t) { try { localStorage.setItem(TOKEN_KEY, t.trim()); } catch (e) {} }
  function forgetToken() { try { localStorage.removeItem(TOKEN_KEY); } catch (e) {} }

  /* ---------------- GitHub REST helper ---------------- */
  async function gh(path, opts) {
    opts = opts || {};
    const token = opts.token || getToken();
    const headers = { 'Accept': 'application/vnd.github+json', 'Authorization': 'Bearer ' + token };
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    let res;
    try {
      res = await fetch(API + path, {
        method: opts.method || 'GET',
        headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        cache: 'no-store'
      });
    } catch (e) {
      const err = new Error('Internet connection nahi mila. Network check kar ke dobara try karein.');
      err.status = 0;
      throw err;
    }
    if (!res.ok) {
      let msg = '';
      try { msg = (await res.json()).message || ''; } catch (e) {}
      const err = new Error(msg || res.statusText || ('HTTP ' + res.status));
      err.status = res.status;
      throw err;
    }
    return res.status === 204 ? null : res.json();
  }

  function friendlyError(e) {
    switch (e && e.status) {
      case 401: return 'GitHub token galat hai ya expire ho gaya. GitHub button se naya token lagayein.';
      case 403: return 'Token ke paas likhne ki ijazat nahi. Token mein "Contents: Read and write" on karein.';
      case 404: return 'Token mein designcorner488.github.io repository select nahi hai.';
      case 409:
      case 422: return 'GitHub par ek aur update chal raha tha. Thori der baad dobara Publish karein.';
      default:  return (e && e.message) || 'Publish nahi ho saka.';
    }
  }

  /* ---------------- byte helpers ---------------- */
  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result).split(',')[1] || '');
      r.onerror = () => reject(r.error);
      r.readAsDataURL(blob);
    });
  }
  function base64ToBytes(b64) {
    const bin = atob(b64.replace(/\s/g, ''));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  // Same hash Git uses for a file, so we can skip files GitHub already has.
  async function gitBlobSha(bytes) {
    if (!(window.crypto && crypto.subtle)) return null;
    const header = new TextEncoder().encode('blob ' + bytes.length + '\0');
    const buf = new Uint8Array(header.length + bytes.length);
    buf.set(header, 0);
    buf.set(bytes, header.length);
    const digest = await crypto.subtle.digest('SHA-1', buf);
    return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
  }
  const mbText = bytes => (bytes / MB).toFixed(1);

  const MIME_EXT = {
    'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/webp': 'webp',
    'image/gif': 'gif', 'image/svg+xml': 'svg', 'image/avif': 'avif',
    'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov',
    'model/gltf-binary': 'glb', 'model/gltf+json': 'gltf'
  };
  function extFor(mime, hintType) {
    if (MIME_EXT[mime]) return MIME_EXT[mime];
    if (hintType === 'glb') return 'glb';
    if (hintType === 'video') return 'mp4';
    if (mime && mime.indexOf('image/') === 0) return mime.slice(6).replace(/[^a-z0-9]/g, '') || 'img';
    if (hintType === 'image') return 'jpg';
    return 'bin';
  }

  /* ---------------- repository snapshot ---------------- */
  async function readSnapshot(opts) {
    opts = opts || {};
    const ref = await gh('/git/ref/heads/' + BRANCH);
    const headSha = ref.object.sha;
    const commit = await gh('/git/commits/' + headSha);
    const treeSha = commit.tree.sha;
    const tree = await gh('/git/trees/' + treeSha + '?recursive=1');
    const byPath = new Map();
    const shas = new Set();
    (tree.tree || []).forEach(t => {
      if (t.type === 'blob') { byPath.set(t.path, t.sha); shas.add(t.sha); }
    });
    let remote = {};
    const pjSha = byPath.get('portfolio.json');
    if (pjSha && !opts.skipPortfolio) {
      const blob = await gh('/git/blobs/' + pjSha);
      const text = new TextDecoder('utf-8').decode(base64ToBytes(blob.content || ''));
      try { remote = JSON.parse(text.replace(/^﻿/, '')); } catch (e) { remote = {}; }
    }
    return { headSha, treeSha, byPath, shas, remote };
  }

  /* ---------------- media from the 3D / animation viewer ---------------- */
  async function collectViewerMedia(mediaList, snap, fileNameFor, skipped) {
    const entries = [];
    const uploads = [];
    const pendingDone = [];       // { id, entry } — viewer items that become live
    for (const item of (mediaList || [])) {
      if (!item || item.id === 'sample-default') continue;
      if (item.published) { entries.push(item.published); continue; }
      if (!item.pending || !item.rawBlob) continue;
      const blob = item.rawBlob;
      if (blob.size > MAX_FILE_MB * MB) { skipped.push(`${item.name} (${mbText(blob.size)} MB)`); continue; }
      const sha = await gitBlobSha(new Uint8Array(await blob.arrayBuffer()));
      let fileName = fileNameFor(item);
      const existing = snap.byPath.get('media/' + fileName);
      if (existing && existing !== sha) {
        // A different file already uses this name — never overwrite it.
        const tag = (sha || Date.now().toString(16)).slice(0, 8);
        fileName = fileName.replace(/(\.[^.]+)?$/, m => '_' + tag + (m || ''));
      }
      const path = 'media/' + fileName;
      const entry = { name: fileName, displayName: item.name, type: item.type, url: PAGES + '/' + path };
      uploads.push({ path, blob, sha, size: blob.size, label: item.name });
      entries.push(entry);
      pendingDone.push({ id: item.id, entry });
    }
    return { entries, uploads, pendingDone };
  }

  /* ---------------- inline data: URLs  →  real files ---------------- */
  async function extractInlineFiles(root, uploads, cache, skipped) {
    // cache: dataUrl -> upload record (kept across retry attempts)
    async function toFile(dataUrl, parent) {
      let rec = cache.get(dataUrl);
      if (!rec) {
        const m = /^data:([^;,]*)((?:;[^;,]*)*),/.exec(dataUrl);
        if (!m || !/;base64/i.test(m[2] || '')) return dataUrl;
        const b64 = dataUrl.slice(m[0].length);
        const bytes = base64ToBytes(b64);
        if (bytes.length > MAX_FILE_MB * MB) {
          skipped.push(`${(parent && (parent.title || parent.name)) || 'file'} (${mbText(bytes.length)} MB)`);
          rec = { url: '' };
        } else {
          const sha = await gitBlobSha(bytes);
          const hint = parent && typeof parent.type === 'string' ? parent.type : '';
          const name = 'up_' + (sha || (Date.now().toString(16) + Math.random().toString(16).slice(2))).slice(0, 16)
            + '.' + extFor((m[1] || '').toLowerCase(), hint);
          const path = 'media/' + name;
          rec = { path, base64: b64, sha, size: bytes.length, label: name, url: PAGES + '/' + path };
        }
        cache.set(dataUrl, rec);
      }
      if (rec.path && uploads.indexOf(rec) === -1) uploads.push(rec);
      return rec.url;
    }
    async function walk(node) {
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) node[i] = await visit(node[i], node);
      } else if (node && typeof node === 'object') {
        for (const k of Object.keys(node)) node[k] = await visit(node[k], node);
      }
      return node;
    }
    async function visit(v, parent) {
      if (typeof v === 'string') {
        return (v.length >= INLINE_MIN_CHARS && v.slice(0, 5) === 'data:') ? toFile(v, parent) : v;
      }
      return (v && typeof v === 'object') ? walk(v) : v;
    }
    return walk(root);
  }

  /* ---------------- merge local payload with the live portfolio.json ---------------- */
  function mergeJson(remote, payload, mediaEntries, publishedAt) {
    remote = remote || {};
    const merged = Object.assign({}, remote);
    if (payload.settings) merged.settings = Object.assign({}, remote.settings || {}, payload.settings);
    if (payload._textOverrides) merged._textOverrides = Object.assign({}, remote._textOverrides || {}, payload._textOverrides);
    if (payload._fontSizes) merged._fontSizes = Object.assign({}, remote._fontSizes || {}, payload._fontSizes);
    if (Array.isArray(payload.addons)) merged.addons = payload.addons;
    if (Array.isArray(payload.categories) && payload.categories.length) merged.categories = payload.categories;
    if (Array.isArray(payload.projects) && payload.projects.length) merged.projects = payload.projects;
    if (mediaEntries && mediaEntries.length) merged._media = mediaEntries;
    Object.keys(payload).forEach(k => { if (!(k in merged)) merged[k] = payload[k]; });
    merged._publishedAt = publishedAt;
    return merged;
  }

  /* ---------------- upload new files + make ONE commit ---------------- */
  // Throws err.status 409/422 when someone else pushed in between (caller retries).
  async function uploadAndCommit(snap, uploads, contentFiles, message, uploadedShas, progress) {
    const seenPaths = new Set();
    const treeEntries = [];
    let n = 0, sentBytes = 0, sentCount = 0;
    const known = u => u.sha && (snap.shas.has(u.sha) || uploadedShas.has(u.sha));
    const toSend = uploads.filter(u => !known(u)).length;
    for (const up of uploads) {
      if (seenPaths.has(up.path)) continue;
      seenPaths.add(up.path);
      if (known(up)) {   // GitHub already has this exact file — just point to it
        if (snap.byPath.get(up.path) !== up.sha) treeEntries.push({ path: up.path, mode: '100644', type: 'blob', sha: up.sha });
        continue;
      }
      n++;
      progress(`Upload ${n}/${toSend}: ${up.label} (${mbText(up.size)} MB)...`);
      const b64 = up.base64 || await blobToBase64(up.blob);
      const res = await gh('/git/blobs', { method: 'POST', body: { content: b64, encoding: 'base64' } });
      up.sha = res.sha;
      up.base64 = null;
      uploadedShas.add(res.sha);
      sentBytes += up.size; sentCount++;
      treeEntries.push({ path: up.path, mode: '100644', type: 'blob', sha: res.sha });
    }
    progress('Website update ho rahi hai...');
    contentFiles.forEach(f => treeEntries.push({ path: f.path, mode: '100644', type: 'blob', content: f.content }));
    const tree = await gh('/git/trees', { method: 'POST', body: { base_tree: snap.treeSha, tree: treeEntries } });
    const commit = await gh('/git/commits', { method: 'POST', body: { message, tree: tree.sha, parents: [snap.headSha] } });
    await gh('/git/refs/heads/' + BRANCH, { method: 'PATCH', body: { sha: commit.sha, force: false } });
    return { sentCount, sentMB: mbText(sentBytes) };
  }

  function needToken() {
    if (!hasToken()) { const e = new Error('Is device par GitHub token nahi laga.'); e.status = 401; throw e; }
  }
  const isConflict = e => e && (e.status === 409 || e.status === 422);

  /* ---------------- PUBLISH the main website (portfolio.json + media) ---------------- */
  // opts: { payload, mediaList, fileNameFor(item), onProgress(text) }
  // returns { json, pendingDone, skipped, uploadedCount, uploadedMB }
  async function publish(opts) {
    const progress = typeof opts.onProgress === 'function' ? opts.onProgress : function () {};
    needToken();
    const skipped = [];
    const inlineCache = new Map();
    const uploadedShas = new Set();
    let viewer = null;
    let lastError = null;

    for (let attempt = 1; attempt <= 3; attempt++) {
      progress('GitHub se connect ho raha hai...');
      const snap = await readSnapshot();
      if (!viewer) viewer = await collectViewerMedia(opts.mediaList, snap, opts.fileNameFor, skipped);

      const payload = JSON.parse(JSON.stringify(opts.payload || {}));
      const merged = mergeJson(snap.remote, payload, viewer.entries, new Date().toISOString());

      progress('Files tayyar ho rahi hain...');
      const inlineUploads = [];
      await extractInlineFiles(merged, inlineUploads, inlineCache, skipped);

      const count = viewer.uploads.length + inlineUploads.length;
      const message = count ? `Website update from Edit Mode (${count} file${count > 1 ? 's' : ''})` : 'Website update from Edit Mode';
      try {
        const r = await uploadAndCommit(snap, viewer.uploads.concat(inlineUploads),
          [{ path: 'portfolio.json', content: JSON.stringify(merged, null, 2) + '\n' }], message, uploadedShas, progress);
        return { json: merged, pendingDone: viewer.pendingDone, skipped, uploadedCount: r.sentCount, uploadedMB: r.sentMB };
      } catch (e) {
        lastError = e;
        if (isConflict(e) && attempt < 3) continue; // someone else pushed — rebuild on top
        throw e;
      }
    }
    throw lastError || new Error('Publish nahi ho saka.');
  }

  /* ---------------- PUBLISH any JSON data file (e.g. the Free Shop list) ---------------- */
  // files: [{ path: 'addons-store/store-data.json', data: {...} }]
  async function publishFiles(files, message, onProgress) {
    const progress = typeof onProgress === 'function' ? onProgress : function () {};
    needToken();
    const skipped = [];
    const inlineCache = new Map();
    const uploadedShas = new Set();
    let lastError = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      progress('GitHub se connect ho raha hai...');
      const snap = await readSnapshot({ skipPortfolio: true });
      const uploads = [];
      const contentFiles = [];
      for (const f of files) {
        const data = JSON.parse(JSON.stringify(f.data));
        await extractInlineFiles(data, uploads, inlineCache, skipped);
        contentFiles.push({ path: f.path, content: JSON.stringify(data, null, 2) + '\n', data });
      }
      try {
        const r = await uploadAndCommit(snap, uploads, contentFiles, message || 'Website data update', uploadedShas, progress);
        return { files: contentFiles.map(f => ({ path: f.path, data: f.data })), skipped, uploadedCount: r.sentCount, uploadedMB: r.sentMB };
      } catch (e) {
        lastError = e;
        if (isConflict(e) && attempt < 3) continue;
        throw e;
      }
    }
    throw lastError || new Error('Publish nahi ho saka.');
  }

  /* ---------------- FAST LOADING of live data ---------------- */
  // 1) Straight from GitHub: shows a new publish within seconds.
  //    (GitHub allows 60 of these per hour per visitor network; after that, or if
  //    it is slow, the website copy below is used.)
  // 2) The website copy: updates once GitHub Pages finishes deploying.
  async function fetchLiveJson(repoPath, siteUrl) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 3500);
      const headers = { 'Accept': 'application/vnd.github.raw+json' };
      if (hasToken()) headers['Authorization'] = 'Bearer ' + getToken(); // owner's device: higher limit
      const res = await fetch(`${API}/contents/${repoPath}?ref=${BRANCH}&t=${Date.now()}`, { headers, cache: 'no-store', signal: ctrl.signal });
      clearTimeout(timer);
      if (res.ok) {
        const text = await res.text();
        return JSON.parse(text.replace(/^\uFEFF/, ''));
      }
    } catch (e) { /* fall through to the website copy */ }
    const url = siteUrl + (siteUrl.indexOf('?') === -1 ? '?' : '&') + 'nc=' + Date.now();
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const text = await res.text();
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  }

  // A file published a moment ago may not be on the website copy yet.
  // If an image / video / 3D model fails to load from there, load it from GitHub instead.
  const RAW_BASE = `https://raw.githubusercontent.com/${OWNER}/${REPO}/${BRANCH}/`;
  function rawFallbackFor(url) {
    try {
      const u = new URL(url, location.href);
      if (u.origin !== PAGES) return null;
      return RAW_BASE + u.pathname.replace(/^\/+/, '');
    } catch (e) { return null; }
  }
  document.addEventListener('error', e => {
    const el = e.target;
    if (!el || !el.tagName || (el.dataset && el.dataset.csRaw)) return;
    const tag = el.tagName;
    if (tag !== 'IMG' && tag !== 'VIDEO' && tag !== 'SOURCE' && tag !== 'MODEL-VIEWER') return;
    const src = tag === 'MODEL-VIEWER' ? el.getAttribute('src') : (el.currentSrc || el.src || el.getAttribute('src'));
    const raw = src && rawFallbackFor(src);
    if (!raw) return;
    el.dataset.csRaw = '1';
    if (tag === 'SOURCE') { el.src = raw; if (el.parentElement && el.parentElement.load) el.parentElement.load(); }
    else if (tag === 'MODEL-VIEWER') el.setAttribute('src', raw);
    else el.src = raw;
  }, true);

  /* ---------------- setup window (built here, so every page can use it) ---------------- */
  function $(id) { return document.getElementById(id); }

  const CSS = `
#ghTokenModal{position:fixed;inset:0;z-index:31000;display:none;align-items:center;justify-content:center;padding:1rem;background:rgba(0,0,0,.8);backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);font-family:Poppins,system-ui,-apple-system,"Segoe UI",sans-serif}
#ghTokenModal.open{display:flex}
#ghTokenModal *{box-sizing:border-box}
#ghTokenModal .cs-box{width:100%;max-width:480px;max-height:calc(100dvh - 2rem);display:flex;flex-direction:column;background:#161625;color:#e8e8f0;border:1px solid rgba(255,255,255,.08);border-radius:20px;box-shadow:0 30px 80px rgba(0,0,0,.6);overflow:hidden}
#ghTokenModal .cs-head{display:flex;align-items:center;justify-content:space-between;gap:1rem;padding:1.2rem 1.4rem;border-bottom:1px solid rgba(255,255,255,.08)}
#ghTokenModal .cs-head h3{margin:0;font-size:1rem;font-weight:700;display:flex;align-items:center;gap:.5rem;color:#fff}
#ghTokenModal .cs-x{width:34px;height:34px;flex-shrink:0;border:none;border-radius:50%;background:#1e1e30;color:#8888aa;font-size:.95rem;cursor:pointer}
#ghTokenModal .cs-x:hover{background:rgba(239,68,68,.3);color:#fff}
#ghTokenModal .cs-body{padding:1.2rem 1.4rem;overflow-y:auto;display:flex;flex-direction:column;gap:.85rem;font-size:.88rem;line-height:1.6}
#ghTokenModal .cs-status{display:flex;align-items:center;gap:.5rem;flex-wrap:wrap;padding:.65rem .85rem;border-radius:12px;font-weight:600;font-size:.84rem}
#ghTokenModal .cs-on{background:rgba(16,185,129,.12);border:1px solid rgba(16,185,129,.35);color:#6ee7b7}
#ghTokenModal .cs-off{background:rgba(239,68,68,.1);border:1px solid rgba(239,68,68,.3);color:#fca5a5}
#ghTokenModal .cs-tok{font-family:monospace;font-weight:500;opacity:.8}
#ghTokenModal .cs-intro{margin:0;color:#8888aa}
#ghTokenModal .cs-intro strong{color:#e8e8f0}
#ghTokenModal .cs-steps{list-style:none;counter-reset:cs;display:flex;flex-direction:column;gap:.55rem;padding:0;margin:0}
#ghTokenModal .cs-steps li{counter-increment:cs;position:relative;padding-left:2rem;color:#d1d5db}
#ghTokenModal .cs-steps li::before{content:counter(cs);position:absolute;left:0;top:.05rem;width:1.4rem;height:1.4rem;border-radius:50%;background:rgba(124,58,237,.4);color:#fff;font-size:.72rem;font-weight:700;display:flex;align-items:center;justify-content:center}
#ghTokenModal .cs-steps li span{display:block;color:#8888aa;font-size:.8rem}
#ghTokenModal .cs-steps a{color:#22d3ee;font-weight:600;text-decoration:underline;text-underline-offset:3px}
#ghTokenModal .cs-steps code{display:inline-block;white-space:nowrap;background:#1e1e30;padding:.05rem .35rem;border-radius:5px;font-size:.8rem;color:#c4b5fd}
#ghTokenModal .cs-field{position:relative}
#ghTokenModal .cs-field input{width:100%;padding:.8rem 2.8rem .8rem 1rem;background:#12121f;border:1px solid rgba(168,85,247,.35);border-radius:10px;color:#e8e8f0;font-family:monospace;font-size:16px;outline:none}
#ghTokenModal .cs-field input:focus{border-color:#a855f7;box-shadow:0 0 0 3px rgba(168,85,247,.2)}
#ghTokenModal .cs-eye{position:absolute;right:.35rem;top:50%;transform:translateY(-50%);width:2.2rem;height:2.2rem;border:none;border-radius:8px;background:none;color:#8888aa;cursor:pointer}
#ghTokenModal .cs-msg{margin:0;font-size:.84rem;font-weight:600}
#ghTokenModal .cs-msg:empty{display:none}
#ghTokenModal .cs-ok{color:#6ee7b7}#ghTokenModal .cs-err{color:#fca5a5}#ghTokenModal .cs-warn{color:#fcd34d}
#ghTokenModal .cs-note{margin:0;font-size:.78rem;color:#8888aa;display:flex;gap:.45rem;align-items:flex-start}
#ghTokenModal .cs-note i{color:#10b981;margin-top:.2rem}
#ghTokenModal .cs-foot{display:flex;align-items:center;gap:.75rem;padding:1rem 1.4rem;border-top:1px solid rgba(255,255,255,.08)}
#ghTokenModal .cs-ghost{margin-right:auto;padding:.6rem 1rem;border-radius:50px;background:none;color:#fca5a5;font:inherit;font-size:.82rem;font-weight:600;border:1px solid rgba(239,68,68,.3);cursor:pointer}
#ghTokenModal .cs-go{margin-left:auto;display:inline-flex;align-items:center;gap:.5rem;padding:.7rem 1.5rem;border:none;border-radius:50px;background:linear-gradient(135deg,#7c3aed,#a855f7 50%,#06b6d4);color:#fff;font:inherit;font-weight:600;font-size:.9rem;cursor:pointer;box-shadow:0 4px 20px rgba(124,58,237,.4)}
#ghTokenModal .cs-go:disabled{opacity:.7;cursor:wait}
.cs-update-pill{position:fixed;left:50%;bottom:calc(5.5rem + env(safe-area-inset-bottom,0px));transform:translate(-50%,0) scale(.85);opacity:0;pointer-events:none;z-index:29000;display:flex;align-items:center;gap:.55rem;max-width:calc(100vw - 2rem);padding:.7rem 1.25rem;border:none;border-radius:50px;background:linear-gradient(135deg,#7c3aed,#a855f7 50%,#06b6d4);color:#fff;font-family:Poppins,system-ui,sans-serif;font-size:.85rem;font-weight:600;white-space:nowrap;cursor:pointer;box-shadow:0 10px 30px rgba(124,58,237,.55);transition:transform .4s cubic-bezier(.4,0,.2,1),opacity .4s}
.cs-update-pill.show{transform:translate(-50%,0) scale(1);opacity:1;pointer-events:auto}
.cs-update-pill i{animation:csSpin 2.4s linear infinite}
@keyframes csSpin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.cs-update-pill i{animation:none}.cs-update-pill{transition:opacity .2s}}`;

  function ensureUi() {
    if (!$('csStyles')) {
      const st = document.createElement('style');
      st.id = 'csStyles';
      st.textContent = CSS;
      document.head.appendChild(st);
    }
    if ($('ghTokenModal')) return;
    const m = document.createElement('div');
    m.id = 'ghTokenModal';
    m.setAttribute('role', 'dialog');
    m.setAttribute('aria-modal', 'true');
    m.setAttribute('aria-labelledby', 'csTitle');
    m.innerHTML = `
      <div class="cs-box">
        <div class="cs-head">
          <h3 id="csTitle"><i class="fab fa-github"></i> Phone se Publish — Setup</h3>
          <button type="button" class="cs-x" aria-label="Close"><i class="fas fa-times"></i></button>
        </div>
        <div class="cs-body">
          <div class="cs-status cs-off" id="csStatus"></div>
          <p class="cs-intro">Is device ko <strong>ek dafa</strong> GitHub se connect karein — phir yahan se har upload aur edit seedha website par live hoga.</p>
          <ol class="cs-steps">
            <li><a id="csTokenLink" href="${TOKEN_PAGE}" target="_blank" rel="noopener">GitHub token page kholein <i class="fas fa-arrow-up-right-from-square"></i></a><span>Naam, expiry aur permission pehle se bhare honge.</span></li>
            <li><b>Repository access</b> mein <b>Only select repositories</b> chunein aur <code>${REPO}</code> select karein.</li>
            <li>Check karein: <b>Contents → Read and write</b>. Phir neeche <b>Generate token</b> dabayein.</li>
            <li>Token copy kar ke yahan paste karein aur <b>Connect</b> dabayein.</li>
          </ol>
          <div class="cs-field">
            <input type="password" id="csTokenInput" placeholder="github_pat_..." autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" aria-label="GitHub token"/>
            <button type="button" class="cs-eye" aria-label="Token dikhayein"><i class="fas fa-eye"></i></button>
          </div>
          <p class="cs-msg" id="csMsg" role="status"></p>
          <p class="cs-note"><i class="fas fa-shield-halved"></i> Token sirf isi browser mein save hota hai, website ke code mein nahi. Phone aur PC par alag alag ek dafa lagana hai. Yeh token kisi ko na bhejein.</p>
        </div>
        <div class="cs-foot">
          <button type="button" class="cs-ghost" id="csDisconnect">Disconnect</button>
          <button type="button" class="cs-go" id="csConnect"><i class="fas fa-link"></i> Connect</button>
        </div>
      </div>`;
    document.body.appendChild(m);
    m.addEventListener('click', e => { if (e.target === m) closeSetup(); });
    m.querySelector('.cs-x').addEventListener('click', closeSetup);
    m.querySelector('.cs-eye').addEventListener('click', toggleTokenVisibility);
    $('csDisconnect').addEventListener('click', disconnect);
    $('csConnect').addEventListener('click', connect);
    $('csTokenInput').addEventListener('keydown', e => { if (e.key === 'Enter') connect(); });
    document.addEventListener('keydown', e => { if (e.key === 'Escape' && m.classList.contains('open')) closeSetup(); });
  }

  function setMsg(text, kind) {
    const el = $('csMsg');
    if (!el) return;
    el.textContent = text || '';
    el.className = 'cs-msg' + (kind ? ' cs-' + kind : '');
  }
  function renderStatus() {
    const st = $('csStatus');
    const tok = getToken();
    if (st) {
      st.className = 'cs-status ' + (tok ? 'cs-on' : 'cs-off');
      st.innerHTML = tok
        ? '<i class="fas fa-circle-check"></i> Yeh device connected hai — uploads seedha live honge <span class="cs-tok">…' + tok.slice(-4) + '</span>'
        : '<i class="fas fa-circle-xmark"></i> Yeh device abhi connected nahi hai';
    }
    const dis = $('csDisconnect');
    if (dis) dis.style.display = tok ? '' : 'none';
  }
  function openSetup(message) {
    ensureUi();
    const m = $('ghTokenModal');
    renderStatus();
    setMsg(message || '', message ? 'warn' : '');
    const input = $('csTokenInput');
    if (input) { input.value = ''; input.type = 'password'; }
    m.classList.add('open');
  }
  function closeSetup() {
    const m = $('ghTokenModal');
    if (m) m.classList.remove('open');
  }
  async function connect() {
    const input = $('csTokenInput');
    const btn = $('csConnect');
    const token = input ? input.value.trim() : '';
    if (token.length < 20) { setMsg('Pehle GitHub token paste karein.', 'err'); return; }
    if (btn) { btn.disabled = true; btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Check ho raha hai...'; }
    setMsg('');
    try {
      await gh('', { token });            // can this token see the website repository?
      storeToken(token);
      renderStatus();
      if (input) input.value = '';
      setMsg('Connected! Ab is device se upload karte hi website live update hogi.', 'ok');
      if (typeof window.showToast === 'function') window.showToast('✅ GitHub connected — ab yahin se publish hoga!');
    } catch (e) {
      setMsg(friendlyError(e), 'err');
    }
    if (btn) { btn.disabled = false; btn.innerHTML = '<i class="fas fa-link"></i> Connect'; }
  }
  function disconnect() {
    if (!confirm('Is device se GitHub token hata dein?')) return;
    forgetToken();
    renderStatus();
    setMsg('Token is device se hata diya gaya.', 'warn');
  }
  function toggleTokenVisibility() {
    const input = $('csTokenInput');
    if (input) input.type = input.type === 'password' ? 'text' : 'password';
  }

  /* ---------------- update watcher ---------------- */
  // GitHub Pages sends Last-Modified with every file and changes it on every deploy.
  // If the live page is newer than the copy on screen, offer a refresh.
  let pillShown = false;
  function docTime() {
    const t = Date.parse(document.lastModified);
    return isNaN(t) ? 0 : t;
  }
  async function checkForUpdate() {
    if (pillShown || document.hidden || !navigator.onLine) return;
    if (document.body && document.body.classList.contains('edit-mode')) return;
    try {
      const url = location.pathname + (location.pathname.indexOf('?') === -1 ? '?' : '&') + 'uc=' + Date.now();
      const r = await fetch(url, { method: 'HEAD', cache: 'no-store' });
      if (!r.ok) return;
      const live = Date.parse(r.headers.get('last-modified') || '');
      const mine = docTime();
      if (live && mine && live - mine > 5000) showUpdatePill();
    } catch (e) { /* offline — try later */ }
  }
  function showUpdatePill() {
    if (pillShown) return;
    pillShown = true;
    ensureUi();
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'cs-update-pill';
    b.id = 'csUpdatePill';
    b.innerHTML = '<i class="fas fa-rotate"></i> Website updated — tap to refresh';
    b.addEventListener('click', () => location.reload());
    document.body.appendChild(b);
    requestAnimationFrame(() => b.classList.add('show'));
  }
  function startUpdateWatcher() {
    setTimeout(checkForUpdate, 3000);
    setInterval(checkForUpdate, 2 * 60 * 1000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) checkForUpdate(); });
    window.addEventListener('pageshow', e => { if (e.persisted) checkForUpdate(); });
    window.addEventListener('online', checkForUpdate);
  }

  window.CloudSync = {
    PAGES, MAX_FILE_MB,
    hasToken, getToken,
    publish, publishFiles, fetchLiveJson, friendlyError,
    openSetup, closeSetup, connect, disconnect, toggleTokenVisibility,
    checkForUpdate
  };
  // Toolbar GitHub button + modal close buttons
  window.openGhTokenModal = function () { openSetup(); };
  window.closeGhTokenModal = closeSetup;

  function boot() { ensureUi(); startUpdateWatcher(); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
