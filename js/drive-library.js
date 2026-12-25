/*
 * Google Drive folder browser for the SGML Study Library.
 * Folder enumeration is separate from document import:
 *   - Folder: embeddedfolderview HTML -> child names + file IDs.
 *   - Document: js/sgml-document-fetcher.js -> SGML's own ?gdrive= import flow.
 */
(() => {
  'use strict';

  const DRIVE_FOLDER_ID = '1aRfaSUbbXoMkA9-rPKqLAjZDzhlzJ5XF';

  let documents = [];
  const folders = new Map();
  let scanning = false;
  let activeRefresh = null;
  let lastError = '';

  // Page-lifetime cache: refreshes keep loaded content; a full page reload clears it.
  const sessionContentCache = new Map();
  const pendingLoads = new Map();

  function extractDriveId(value) {
    const source = String(value || '').trim();
    if (!source) return '';
    const patterns = [
      /\/(?:file|document|spreadsheets|presentation|forms)\/d\/([a-zA-Z0-9_-]+)/i,
      /\/d\/([a-zA-Z0-9_-]+)/i,
      /[?&]id=([a-zA-Z0-9_-]+)/i
    ];
    for (const pattern of patterns) {
      const match = source.match(pattern);
      if (match && match[1]) return match[1];
    }
    return /^[a-zA-Z0-9_-]{10,}$/.test(source) ? source : '';
  }

  function cleanText(value) {
    return String(value || '').replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim();
  }

  function titleFromFileName(name) {
    const cleaned = cleanText(name);
    return cleaned.replace(/\.[^.]+$/, '').trim() || cleaned || 'Untitled document';
  }

  // Sort by the first character's class: symbols, numbers, uppercase,
  // lowercase, then uncased letters. Keep natural numeric ordering inside
  // each group (for example, File 2 before File 10).
  function nameSortGroup(value) {
    const first = Array.from(String(value || '').trim())[0] || '';
    if (/^\p{N}$/u.test(first)) return 1;
    if (/^\p{Lu}$/u.test(first)) return 2;
    if (/^\p{Ll}$/u.test(first)) return 3;
    if (/^\p{L}$/u.test(first)) return 4;
    return 0;
  }

  function compareDocumentNames(a, b) {
    const groupDifference = nameSortGroup(a.title) - nameSortGroup(b.title);
    if (groupDifference) return groupDifference;
    return a.title.localeCompare(b.title, undefined, {
      numeric: true,
      sensitivity: 'variant'
    });
  }

  function readResourceKey(href, entry) {
    try {
      const fromLink = new URL(href, 'https://drive.google.com').searchParams.get('resourcekey');
      if (fromLink) return fromLink;
    } catch (_) {}
    return entry && (entry.getAttribute('data-resourcekey') || entry.getAttribute('data-resource-key')) || '';
  }

  function makeDocument(id, name, href, resourceKey) {
    const cached = sessionContentCache.get(id);
    return {
      id,
      name: cleanText(name) || (id + '.docx'),
      title: titleFromFileName(name),
      extension: ((String(name || '').match(/\.([a-z0-9]+)$/i) || [])[1] || '').toLowerCase(),
      resourceKey: resourceKey || '',
      sourceUrl: 'https://drive.google.com/file/d/' + id + '/view',
      content: cached ? cached.content : '',
      searchText: cached && cached.searchText ? cached.searchText : '',
      loaded: Boolean(cached),
      loading: pendingLoads.has(id),
      error: ''
    };
  }

  // Read one folder page (.flip-entry rows) into files and subfolders.
  function parseFolderListing(html) {
    const parsed = new DOMParser().parseFromString(String(html || ''), 'text/html');
    const seen = new Set();
    const files = [];
    const folders = [];
    let entries = Array.from(parsed.querySelectorAll('.flip-entry'));
    // Fallback for markup without .flip-entry.
    if (!entries.length) entries = Array.from(parsed.querySelectorAll('a[href]'));

    entries.forEach(entry => {
      const link = entry.matches('a[href]') ? entry : entry.querySelector('a[href]');
      if (!link) return;
      const href = link.getAttribute('href') || '';
      const folderMatch = href.match(/\/folders\/([a-zA-Z0-9_-]+)/i) ||
        href.match(/folderview\?(?:[^#]*&)?id=([a-zA-Z0-9_-]+)/i);
      const isFile = /\/(?:file|document|spreadsheets|presentation)\/d\//i.test(href) || /\/uc\?/i.test(href);
      if (!folderMatch && !isFile) return;
      const id = folderMatch ? folderMatch[1] : extractDriveId(href);
      if (!id || seen.has(id)) return;
      seen.add(id);
      const title = entry.querySelector('.flip-entry-title');
      const name = cleanText(title && title.textContent) || cleanText(link.textContent) ||
        ((folderMatch ? 'Folder ' : 'Document ') + id);
      const resourceKey = readResourceKey(href, entry);
      if (folderMatch) folders.push({ id, name, resourceKey });
      else files.push(makeDocument(id, name, href, resourceKey));
    });

    files.sort(compareDocumentNames);
    folders.sort((a, b) => compareDocumentNames({ title: a.name }, { title: b.name }));
    return { files, folders };
  }

  // The folder page has no CORS headers, so it is read through a CORS proxy.
  // All routes are tried at the same time; the first readable listing wins.
  const FOLDER_TIMEOUT_MS = 12000;
  const FOLDER_PARALLEL = 4;
  const FOLDER_CACHE_KEY = 'sgml-library-tree-v2';

  function folderRoutes(id, resourceKey) {
    let target = 'https://drive.google.com/embeddedfolderview?id=' + encodeURIComponent(id);
    if (resourceKey) target += '&resourcekey=' + encodeURIComponent(resourceKey);
    return [
      'https://proxy.cors.dev/' + target,
      'https://corsproxy.io/?url=' + encodeURIComponent(target),
      'https://api.allorigins.win/raw?url=' + encodeURIComponent(target),
      target
    ];
  }

  function makeFolder(id, name, resourceKey) {
    return { id, name, resourceKey: resourceKey || '', files: [], folderIds: [], loaded: false, loading: false, error: '' };
  }

  // Walk the tree in display order: subfolders first, then this folder's files.
  function flatten(id = DRIVE_FOLDER_ID, seen = new Set()) {
    const folder = folders.get(id);
    if (!folder || seen.has(id)) return [];
    seen.add(id);
    return folder.folderIds.flatMap(child => flatten(child, seen)).concat(folder.files);
  }

  function publish() {
    documents = flatten();
    document.dispatchEvent(new CustomEvent('sgml-library:loaded', { detail: { documents } }));
  }

  function readFolderCache() {
    try {
      const rows = JSON.parse(localStorage.getItem(FOLDER_CACHE_KEY) || '[]');
      rows.forEach(([id, name, resourceKey, folderIds, files]) => {
        const folder = makeFolder(id, name, resourceKey);
        folder.folderIds = folderIds;
        folder.files = files.map(row => makeDocument(row[0], row[1], row[2], row[3]));
        folder.loaded = true;
        folders.set(id, folder);
      });
    } catch (_) { folders.clear(); }
  }

  function writeFolderCache() {
    try {
      localStorage.setItem(FOLDER_CACHE_KEY, JSON.stringify(Array.from(folders.values()).filter(f => f.loaded).map(f => [
        f.id, f.name, f.resourceKey, f.folderIds,
        f.files.map(item => [item.id, item.name, item.sourceUrl, item.resourceKey])
      ])));
    } catch (_) {}
  }

  async function fetchFolderRoute(url, controller) {
    const timer = setTimeout(() => controller.abort(), FOLDER_TIMEOUT_MS);
    try {
      const response = await fetch(url, { cache: 'no-cache', signal: controller.signal });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const html = await response.text();
      const listing = parseFolderListing(html);
      // An empty folder is valid, but only if this really is a folder page.
      if (!listing.files.length && !listing.folders.length && !/class="flip-/.test(html)) {
        throw new Error('the response is not a folder listing');
      }
      return listing;
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchFolderListing(id, resourceKey) {
    const routes = folderRoutes(id, resourceKey);
    const controllers = routes.map(() => new AbortController());
    try {
      return await Promise.any(routes.map((url, index) =>
        fetchFolderRoute(url, controllers[index]).then(result => {
          controllers.forEach((controller, other) => { if (other !== index) controller.abort(); });
          return result;
        })
      ));
    } catch (error) {
      const reasons = (error && error.errors ? error.errors : [error]).map(item => String(item && item.message || item));
      console.warn('[Programming] Folder routes failed:', reasons);
      throw new Error('Could not read the Google Drive folder (' + reasons[0] + '). Check your connection and that the folder is shared as Anyone with the link — Viewer.');
    }
  }

  function applyCachedContent(item, cached) {
    item.content = cached.content;
    item.searchText = cached.searchText || '';
    item.loaded = true;
    item.loading = false;
    item.error = '';
    return item;
  }

  async function loadDocument(item) {
    if (!item) throw new Error('The selected document is no longer in this folder.');

    const cached = sessionContentCache.get(item.id);
    if (cached) return applyCachedContent(item, cached);

    const active = pendingLoads.get(item.id);
    if (active) {
      item.loading = true;
      try {
        return applyCachedContent(item, await active);
      } catch (error) {
        item.error = String(error && error.message || error);
        throw error;
      } finally {
        item.loading = false;
        document.dispatchEvent(new CustomEvent('sgml-library:item-updated', { detail: { item } }));
      }
    }

    if (!window.SGMLDocumentFetcher || typeof window.SGMLDocumentFetcher.fetchAndConvertById !== 'function') {
      throw new Error('The SGML Drive document fetcher is unavailable. Refresh the page and retry.');
    }

    item.loading = true;
    item.error = '';
    document.dispatchEvent(new CustomEvent('sgml-library:item-updated', { detail: { item } }));

    const task = window.SGMLDocumentFetcher.fetchAndConvertById(item.id, item.name, item.resourceKey)
      .then(async converted => {
        // Build the plain-text search index in a Web Worker so large imported
        // documents do not make typing or scrolling compete with text parsing.
        const searchIndexResult = window.SGMLSearchIndexer
          ? await window.SGMLSearchIndexer.index(item.id, converted.content)
          : '';
        // The Worker retains the normalized body; the UI keeps a copy only
        // when the browser has to use the no-Worker fallback.
        const searchText = typeof searchIndexResult === 'string' ? searchIndexResult : '';
        const entry = {
          content: converted.content,
          searchText,
          kind: converted.kind,
          fileName: converted.fileName,
          warnings: converted.warnings
        };
        sessionContentCache.set(item.id, entry);
        return entry;
      });
    pendingLoads.set(item.id, task);

    try {
      return applyCachedContent(item, await task);
    } catch (error) {
      item.error = String(error && error.message || error);
      throw error;
    } finally {
      item.loading = false;
      pendingLoads.delete(item.id);
      document.dispatchEvent(new CustomEvent('sgml-library:item-updated', { detail: { item } }));
    }
  }

  async function refreshDocument(id) {
    const safeId = extractDriveId(id);
    const item = documents.find(entry => entry.id === safeId);
    if (!item) throw new Error('The selected document is no longer in this folder.');

    // A reader-pane refresh deliberately bypasses the page-session cache so
    // the selected file is fetched and converted again from Google Drive.
    const pending = pendingLoads.get(safeId);
    if (pending) {
      try { await pending; } catch (_) {}
    }
    sessionContentCache.delete(safeId);
    item.content = '';
    item.searchText = '';
    item.loaded = false;
    item.loading = false;
    item.error = '';
    document.dispatchEvent(new CustomEvent('sgml-library:item-updated', { detail: { item } }));
    return loadDocument(item);
  }

  // Load the root, then every subfolder (a few at a time), updating the list
  // after each one. Previously known contents stay visible while rescanning.
  async function scan() {
    const queue = [DRIVE_FOLDER_ID];
    const queued = new Set(queue);
    let running = 0;
    let rootError = null;

    async function readOne(id) {
      const folder = folders.get(id);
      try {
        const listing = await fetchFolderListing(id, folder.resourceKey);
        listing.folders.forEach(child => {
          if (!folders.has(child.id)) folders.set(child.id, makeFolder(child.id, child.name, child.resourceKey));
          Object.assign(folders.get(child.id), { name: child.name, resourceKey: child.resourceKey });
          if (queued.has(child.id)) return;
          queued.add(child.id);
          folders.get(child.id).loading = true;
          queue.push(child.id);
        });
        folder.folderIds = listing.folders.map(child => child.id);
        folder.files = listing.files.map(item => {
          const cached = sessionContentCache.get(item.id);
          return cached ? applyCachedContent(item, cached) : item;
        });
        folder.loaded = true;
        folder.error = '';
      } catch (error) {
        folder.error = String(error && error.message || error);
        if (id === DRIVE_FOLDER_ID) rootError = error;
        else lastError = folder.error;
      }
      folder.loading = false;
    }

    await new Promise(resolve => {
      function next() {
        if (!queue.length && !running) { resolve(); return; }
        while (queue.length && running < FOLDER_PARALLEL) {
          running += 1;
          readOne(queue.shift()).then(() => {
            running -= 1;
            if (!queue.length && !running) scanning = false;
            if (!rootError) publish();
            next();
          });
        }
      }
      next();
    });
    if (rootError) throw rootError;
  }

  async function refresh() {
    if (activeRefresh) return activeRefresh;
    scanning = true;
    activeRefresh = (async () => {
      lastError = '';
      if (!folders.size) {
        // Show the last known listing right away while the network answers.
        readFolderCache();
        if (folders.size) publish();
      }
      if (!folders.has(DRIVE_FOLDER_ID)) folders.set(DRIVE_FOLDER_ID, makeFolder(DRIVE_FOLDER_ID, '', ''));
      try {
        await scan();
      } catch (error) {
        lastError = String(error && error.message || error);
        if (documents.length) return documents;
        throw error;
      }
      writeFolderCache();
      document.dispatchEvent(new CustomEvent('sgml-library:ready', { detail: { documents } }));
      return documents;
    })();
    try {
      return await activeRefresh;
    } finally {
      scanning = false;
      activeRefresh = null;
    }
  }

  window.SGMLDriveLibrary = {
    folderId: DRIVE_FOLDER_ID,
    refresh,
    refreshDocument,
    loadDocument,
    getDocuments: () => documents.slice(),
    getFolder: id => folders.get(id || DRIVE_FOLDER_ID) || null,
    isScanning: () => scanning,
    getDocumentById: id => documents.find(item => item.id === id) || null,
    getLastError: () => lastError,
    extractDriveId,
    parseFolderListing,
    titleFromFileName,
    fetchById: async (id, fileName, resourceKey = '') => {
      const safeId = extractDriveId(id);
      if (!safeId) throw new Error('Enter a valid Google Drive file ID or file URL.');
      const item = makeDocument(safeId, cleanText(fileName) || (safeId + '.docx'), '', resourceKey);
      await loadDocument(item);
      return item;
    },
    clearSessionCache: () => sessionContentCache.clear(),
    getSessionCacheSize: () => sessionContentCache.size
  };
})();
