(() => {
  'use strict';

  const app = document.getElementById('sgml-library-app');
  const list = document.getElementById('document-list');
  const search = document.getElementById('document-search');
  const count = document.getElementById('library-count');
  const readerHeading = document.getElementById('reader-heading');
  const readerStatus = document.getElementById('reader-status');
  const welcome = document.getElementById('welcome-state');
  const loading = document.getElementById('loading-state');
  const loadingDetail = document.getElementById('loading-detail');
  const errorBox = document.getElementById('document-error');
  const errorMessage = document.getElementById('document-error-message');
  const renderSurface = document.getElementById('render-surface');
  const openLibraryButton = document.getElementById('open-library');
  const closeLibraryButton = document.getElementById('close-library');
  const backdrop = document.getElementById('drawer-backdrop');
  const refreshButton = document.getElementById('refresh-library');
  const refreshDocumentButton = document.getElementById('refresh-document');
  const searchForm = document.getElementById('document-search-form');
  const retryButton = document.getElementById('retry-document');
  const welcomeButton = document.getElementById('welcome-open-library');
  const toastCard = document.getElementById('sgml-toast-card');
  const toastIcon = document.getElementById('sgml-toast-icon');
  const toastMessage = document.getElementById('sgml-toast-message');

  let selectedId = '';
  const collapsed = new Set();
  try { JSON.parse(localStorage.getItem('programming-collapsed') || '[]').forEach(id => collapsed.add(id)); } catch (_) {}
  let currentItem = null;
  let lastRenderToken = 0;
  let toastTimer = null;
  let searchCursor = null;
  let searchCycleToken = 0;
  let searchInputTimer = null;
  let searchHighlightIdleId = null;
  let lastProcessedQuery = null;
  let searchProcessingPromise = Promise.resolve();
  let searchResultsQuery = '';
  let searchResults = [];
  // A deep-link can arrive before the Drive folder has finished loading.
  // Keep it pending and resolve it from the sgml-library:loaded event.
  const initialLoadParams = new URLSearchParams(window.location.search);
  let pendingLoadRequest = initialLoadParams.has('load')
    ? { hasParam: true, value: initialLoadParams.get('load') || '' }
    : null;

  function escapeHTML(value) {
    return String(value || '').replace(/[&<>"']/g, char => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[char]);
  }

  function setStatus(label, state = 'ready') {
    readerStatus.replaceChildren();
    const dot = document.createElement('span');
    dot.className = 'status-dot';
    const text = document.createElement('span');
    text.textContent = label;
    readerStatus.append(dot, text);
    readerStatus.dataset.state = state;
  }

  function setToast(message, type = 'info', duration = 3200) {
    if (!toastCard || !toastIcon || !toastMessage) return;
    if (toastTimer) clearTimeout(toastTimer);
    const safeType = ['loading', 'success', 'error', 'info'].includes(type) ? type : 'info';
    toastCard.className = `toast-card visible is-${safeType}`;
    toastCard.setAttribute('role', safeType === 'error' ? 'alert' : 'status');
    toastCard.dataset.toastType = safeType;
    toastIcon.textContent = safeType === 'success' ? '✓' : safeType === 'error' ? '!' : safeType === 'loading' ? '' : 'i';
    toastMessage.textContent = String(message || '');
    if (Number(duration) > 0) toastTimer = setTimeout(hideToast, Number(duration));
  }

  function hideToast() {
    if (!toastCard) return;
    toastCard.classList.remove('visible');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = null;
  }

  function setDrawer(open, options = {}) {
    const isOpen = Boolean(open);
    app.classList.toggle('drawer-open', isOpen);
    openLibraryButton.setAttribute('aria-expanded', String(isOpen));
    backdrop.setAttribute('aria-hidden', String(!isOpen));
    if (isOpen) closeLibraryButton.focus({ preventScroll: true });
    else if (options.restoreFocus !== false && window.matchMedia('(max-width: 760px)').matches) {
      openLibraryButton.focus({ preventScroll: true });
    }
  }

  function showView(view) {
    welcome.hidden = view !== 'welcome';
    loading.hidden = view !== 'loading';
    errorBox.hidden = view !== 'error';
    renderSurface.hidden = view !== 'render';
  }

  function waitForUiPaint() {
    // Yield long enough for the reader/loading state to paint, then invoke the
    // embedded viewer renderer. An idle callback would only delay this work; it
    // cannot move the synchronous DOM renderer off the main thread.
    return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }

  function documentIcon() {
    return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 3.75h7l4 4V20a.75.75 0 0 1-.75.75h-10.5A.75.75 0 0 1 6 20V4.5a.75.75 0 0 1 .75-.75Z"></path><path d="M14 4v4h4M9 13h6M9 16.5h6"></path></svg>';
  }

  function normalizedQuery(value) {
    return String(value || '').trim().replace(/\s+/g, ' ').toLocaleLowerCase();
  }

  function normalizeRepositoryPath(pathname) {
    let path = String(pathname || '/').replace(/\/index\.html?$/i, '/');
    path = path.replace(/\/+$/, '');
    return path || '/';
  }

  // GitHub Pages repositories are identified by their path, not their host.
  // This also supports a custom domain pointing at the same repository.
  const appRepositoryPath = normalizeRepositoryPath(new URL('.', window.location.href).pathname);

  function isSameRepositoryDestination(url) {
    return /^https?:$/.test(url.protocol) &&
      normalizeRepositoryPath(url.pathname) === appRepositoryPath;
  }

  function findDocumentForLoad(value) {
    const library = window.SGMLDriveLibrary;
    const docs = library ? library.getDocuments() : [];
    const requested = String(value || '').trim();
    if (!requested) return null;

    // Drive IDs are exact identifiers. Titles and filenames are matched
    // case-insensitively, with or without their file extension.
    const byId = docs.find(item => item.id === requested);
    if (byId) return byId;
    const title = normalizedQuery(requested);
    return docs.find(item =>
      normalizedQuery(item.title) === title || normalizedQuery(item.name) === title
    ) || null;
  }

  function clearDocumentSelection() {
    selectedId = '';
    currentItem = null;
    lastRenderToken += 1;
    readerHeading.textContent = 'Programming guides';
    refreshDocumentButton.hidden = true;
    refreshDocumentButton.disabled = false;
    refreshDocumentButton.classList.remove('is-loading');
    showView('welcome');
    setStatus('Ready', 'ready');
    renderList();
  }

  function processPendingLoadRequest() {
    if (!pendingLoadRequest) return false;
    const library = window.SGMLDriveLibrary;
    const docs = library ? library.getDocuments() : [];
    const scanning = Boolean(library && library.isScanning());
    if (!docs.length) return false;

    const request = pendingLoadRequest;
    // The requested guide may be in a folder that is still loading.
    if (scanning && String(request.value || '').trim() && !findDocumentForLoad(request.value)) return false;
    pendingLoadRequest = null;

    // A blank ?load= means the library's default document (the first item
    // in the existing sorted list). A missing parameter does the same when
    // navigating back to the library's base URL.
    if (!request.hasParam || !String(request.value || '').trim()) {
      selectDocument(defaultDocument(docs).id, { fromNavigation: true });
      return true;
    }

    const item = findDocumentForLoad(request.value);
    if (item) {
      selectDocument(item.id, { fromNavigation: true });
      return true;
    }

    clearDocumentSelection();
    setStatus('Guide not found', 'error');
    setToast(`No guide matches "${request.value}"`, 'error', 4500);
    return true;
  }

  // Prefer the first guide in the root folder.
  function defaultDocument(docs) {
    const root = window.SGMLDriveLibrary.getFolder();
    return (root && root.files[0]) || docs[0];
  }

  // Open every folder above a guide so the selection is visible.
  function revealDocument(id, folderId) {
    const folder = window.SGMLDriveLibrary.getFolder(folderId);
    if (!folder) return false;
    const found = folder.files.some(item => item.id === id) ||
      folder.folderIds.some(child => revealDocument(id, child));
    if (found) collapsed.delete(folder.id);
    return found;
  }

  function toggleFolder(id) {
    if (!collapsed.delete(id)) collapsed.add(id);
    try { localStorage.setItem('programming-collapsed', JSON.stringify([...collapsed])); } catch (_) {}
    renderList();
    const header = list.querySelector(`[data-folder-id="${CSS.escape(id)}"]`);
    if (header) header.focus({ preventScroll: true });
  }

  function updateLoadUrl(item, method = 'pushState') {
    const url = new URL(window.location.href);
    url.searchParams.set('load', item.id);
    const nextUrl = `${url.pathname}${url.search}${url.hash}`;
    const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (nextUrl !== currentUrl && typeof window.history[method] === 'function') {
      window.history[method](window.history.state, '', nextUrl);
    }
  }

  function handleRepositoryDocumentLink(event) {
    if (event.defaultPrevented) return;
    if (event.type === 'click' && event.button !== 0) return;
    if (event.type === 'auxclick' && event.button !== 1) return;

    const target = event.target;
    const anchor = target && target.closest ? target.closest('a[href]') : null;
    if (!anchor || anchor.hasAttribute('download')) return;

    let destination;
    try {
      destination = new URL(anchor.getAttribute('href') || anchor.href, window.location.href);
    } catch (_) {
      return;
    }
    if (!isSameRepositoryDestination(destination) || !destination.searchParams.has('load')) return;

    // Treat same-repository links as in-app document navigation even when
    // the anchor asks for a new tab or the user uses a new-tab click gesture.
    event.preventDefault();
    event.stopPropagation();
    if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation();

    const nextUrl = `${destination.pathname}${destination.search}${destination.hash}`;
    const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (nextUrl !== currentUrl) window.history.pushState(window.history.state, '', nextUrl);

    pendingLoadRequest = {
      hasParam: true,
      value: destination.searchParams.get('load') || ''
    };
    if (!processPendingLoadRequest()) setStatus('Waiting for guides', 'loading');
  }

  function countOccurrences(haystack, needle) {
    if (!haystack || !needle) return 0;
    let count = 0;
    let offset = 0;
    while ((offset = haystack.indexOf(needle, offset)) !== -1) {
      count += 1;
      offset += Math.max(needle.length, 1);
    }
    return count;
  }

  function setCachedSearchResults(query, results) {
    searchResultsQuery = query;
    searchResults = Array.isArray(results) ? results : null;
  }

  async function getSearchTargets(query) {
    const library = window.SGMLDriveLibrary;
    const docs = library ? library.getDocuments() : [];
    if (window.SGMLSearchIndexer && typeof window.SGMLSearchIndexer.search === 'function') {
      return window.SGMLSearchIndexer.search(query, docs.map(item => ({
        id: item.id, title: item.title, content: item.loaded ? item.content : ''
      })));
    }
    return docs.map(item => {
      const titleMatches = item.title.toLocaleLowerCase().includes(query);
      const occurrenceCount = countOccurrences(item.searchText || '', query);
      if (occurrenceCount) return { id: item.id, occurrenceCount, titleOnly: false };
      if (titleMatches) return { id: item.id, occurrenceCount: 0, titleOnly: true };
      return null;
    }).filter(Boolean);
  }

  // The document is drawn by the hosted viewer in a cross-origin iframe, so
  // the library cannot read or mark its text. Search matches document titles.
  function clearSearchHighlights() {}
  function applySearchHighlights() { return { count: 0, activeIndex: -1 }; }

  function updateSearchCursor(query, itemId, activeIndex, matchCount) {
    searchCursor = {
      query,
      documentId: itemId,
      matchIndex: activeIndex,
      matchCount
    };
  }

  function cancelScheduledSearchHighlight() {
    if (searchHighlightIdleId === null) return;
    if (typeof window.cancelIdleCallback === 'function') window.cancelIdleCallback(searchHighlightIdleId);
    else clearTimeout(searchHighlightIdleId);
    searchHighlightIdleId = null;
  }

  function scheduleSearchHighlight(query, matchIndex, cycleToken) {
    cancelScheduledSearchHighlight();
    const run = () => {
      searchHighlightIdleId = null;
      if (cycleToken !== searchCycleToken || query !== normalizedQuery(search.value)) return;
      const result = applySearchHighlights(query, matchIndex);
      if (result.count && currentItem) updateSearchCursor(query, currentItem.id, result.activeIndex, result.count);
    };
    if (typeof window.requestIdleCallback === 'function') {
      searchHighlightIdleId = window.requestIdleCallback(run, { timeout: 180 });
    } else {
      searchHighlightIdleId = window.setTimeout(run, 60);
    }
  }

  async function showSearchTarget(target, targetIndex, matchIndex, query, cycleToken) {
    if (!target || cycleToken !== searchCycleToken) return;
    const library = window.SGMLDriveLibrary;
    const item = library && library.getDocumentById(target.id);
    if (!item) return;

    // Prime the cursor before an asynchronous document load. This prevents a
    // fast Enter/Go press from skipping the first result while the reader loads.
    updateSearchCursor(query, item.id, matchIndex, target.occurrenceCount || 0);

    if (selectedId === item.id && !renderSurface.hidden && item.loaded) {
      const result = applySearchHighlights(query, matchIndex);
      updateSearchCursor(query, item.id, result.activeIndex, result.count);
      renderList();
      return;
    }

    await selectDocument(item.id, {
      fromSearch: true,
      searchQuery: query,
      matchIndex,
      targetIndex
    });
  }

  async function processSearchInput(cycleToken) {
    if (cycleToken !== searchCycleToken) return;
    const query = normalizedQuery(search.value);
    lastProcessedQuery = query;
    searchCursor = null;
    clearSearchHighlights();
    setCachedSearchResults(query, query ? null : []);
    renderList();

    if (!query) {
      if (currentItem && !renderSurface.hidden) setStatus('Rendered', 'ready');
      return;
    }

    const targets = await getSearchTargets(query);
    if (cycleToken !== searchCycleToken || query !== normalizedQuery(search.value)) return;
    setCachedSearchResults(query, targets);
    renderList();

    if (!targets.length) {
      setStatus('No matches', 'ready');
      return;
    }

    // Typing only queries the background index and highlights the current
    // document during an idle slot. It never fetches or renders another file.
    const currentTarget = targets.find(target => target.id === selectedId);
    if (currentTarget && currentTarget.occurrenceCount > 0 && currentItem &&
        currentItem.loaded && !renderSurface.hidden) {
      updateSearchCursor(query, currentItem.id, 0, currentTarget.occurrenceCount);
      scheduleSearchHighlight(query, 0, cycleToken);
      return;
    }

    setStatus(`${targets.length} matching guide${targets.length === 1 ? '' : 's'} · press Enter or Go`, 'ready');
  }

  function handleSearchInput() {
    if (searchInputTimer !== null) clearTimeout(searchInputTimer);
    cancelScheduledSearchHighlight();
    const query = normalizedQuery(search.value);
    setCachedSearchResults(query, query ? null : []);
    renderList();
    const cycleToken = ++searchCycleToken;
    searchInputTimer = window.setTimeout(() => {
      searchInputTimer = null;
      searchProcessingPromise = processSearchInput(cycleToken);
    }, 130);
  }

  async function flushPendingSearchInput() {
    const query = normalizedQuery(search.value);
    if (searchInputTimer !== null) {
      clearTimeout(searchInputTimer);
      searchInputTimer = null;
      searchProcessingPromise = processSearchInput(searchCycleToken);
    } else if (lastProcessedQuery !== query) {
      cancelScheduledSearchHighlight();
      searchProcessingPromise = processSearchInput(++searchCycleToken);
    }
    await searchProcessingPromise;

    // If Enter/Go arrives before the idle highlight runs, select the first hit
    // now. advanceSearch() can then move to the following occurrence reliably.
    if (searchHighlightIdleId !== null && searchCursor &&
        searchCursor.query === query && searchCursor.documentId === selectedId) {
      cancelScheduledSearchHighlight();
      const first = applySearchHighlights(query, 0);
      updateSearchCursor(query, selectedId, first.activeIndex, first.count);
    }
  }

  async function advanceSearch() {
    const query = normalizedQuery(search.value);
    if (!query) return;
    const cycleToken = searchCycleToken;
    // flushPendingSearchInput() normally populated this cache. Reuse it so an
    // Enter/Go action does not immediately repeat the same Worker query.
    const targets = searchResultsQuery === query && Array.isArray(searchResults)
      ? searchResults
      : await getSearchTargets(query);
    if (cycleToken !== searchCycleToken || query !== normalizedQuery(search.value)) return;
    setCachedSearchResults(query, targets);
    renderList();
    if (!targets.length) {
      setStatus('No matches', 'ready');
      return;
    }

    let targetIndex = 0;
    let matchIndex = 0;
    const selectedTargetIndex = targets.findIndex(target => target.id === selectedId);
    const cursorIsCurrent = searchCursor && searchCursor.query === query && searchCursor.documentId === selectedId;

    if (cursorIsCurrent && selectedTargetIndex >= 0) {
      const knownCount = Number(searchCursor.matchCount) || 0;
      if (knownCount > 0 && searchCursor.matchIndex + 1 < knownCount) {
        targetIndex = selectedTargetIndex;
        matchIndex = searchCursor.matchIndex + 1;
      } else {
        targetIndex = (selectedTargetIndex + 1) % targets.length;
      }
    }

    cancelScheduledSearchHighlight();
    const navigationToken = ++searchCycleToken;
    const nextTarget = targets[targetIndex];
    updateSearchCursor(query, nextTarget.id, matchIndex, nextTarget.occurrenceCount || 0);
    showSearchTarget(nextTarget, targetIndex, matchIndex, query, navigationToken);
  }

  function renderList() {
    const library = window.SGMLDriveLibrary;
    const docs = library ? library.getDocuments() : [];
    const query = normalizedQuery(search.value);
    const resultsReady = searchResultsQuery === query && Array.isArray(searchResults);
    const resultMap = resultsReady ? new Map(searchResults.map(item => [item.id, item])) : null;
    const filtered = docs.filter(item => {
      if (!query) return true;
      if (resultMap) return resultMap.has(item.id);
      // While the Worker is searching, show immediate title matches only.
      return item.title.toLocaleLowerCase().includes(query);
    });
    count.textContent = query
      ? (resultsReady ? `${filtered.length} of ${docs.length} guides` : 'Searching loaded contents…')
      : `${docs.length} guide${docs.length === 1 ? '' : 's'}`;

    const root = library && library.getFolder();
    const hasFolders = Boolean(root && root.folderIds.length);
    if (library && library.isScanning() && hasFolders) count.textContent += ' · loading folders…';

    if (!docs.length && !hasFolders) {
      const detail = library && library.getLastError();
      list.innerHTML = `<div class="list-empty">${escapeHTML(detail || 'No supported guides were found in this Drive folder.')}</div>`;
      if (detail) count.textContent = 'Folder unavailable';
      else count.textContent = 'No guides found';
      return;
    }
    if (!filtered.length && (query || !hasFolders)) {
      list.innerHTML = resultsReady
        ? '<div class="list-empty">No guides match your search.</div>'
        : '<div class="list-empty">Searching loaded guide contents…</div>';
      return;
    }

    const visible = new Set(filtered.map(item => item.id));
    const renderFile = item => {
      const active = item.id === selectedId;
      const titleMatches = !query || item.title.toLocaleLowerCase().includes(query);
      const match = resultMap && resultMap.get(item.id);
      const contentOnlyMatch = query && !titleMatches && match && match.occurrenceCount > 0;
      const status = contentOnlyMatch ? 'Content match' : item.error ? 'Could not load' : item.loading ? 'Loading…' : item.loaded ? 'Ready' : item.extension.toUpperCase();
      return `<button class="document-item" type="button" role="listitem" data-document-id="${escapeHTML(item.id)}" aria-current="${active ? 'page' : 'false'}">
        <span class="document-item-icon">${documentIcon()}</span>
        <span class="document-item-copy"><span class="document-item-title">${escapeHTML(item.title)}</span><span class="document-item-meta">${escapeHTML(status)}</span></span>
      </button>`;
    };
    const seen = new Set();
    const renderContents = folder => {
      if (seen.has(folder.id)) return '';
      seen.add(folder.id);
      const subfolders = folder.folderIds.map(id => {
        const child = library.getFolder(id);
        if (!child) return '';
        const inner = renderContents(child);
        // While searching, show only folders with matches, always open.
        if (query && !inner) return '';
        const open = Boolean(query) || !collapsed.has(child.id);
        let note = '';
        if (child.loading && !child.loaded) note = '<div class="folder-note"><span class="spinner"></span>Loading items…</div>';
        else if (child.error) note = '<div class="folder-note">Could not load this folder. Press refresh to retry.</div>';
        else if (!inner) note = '<div class="folder-note">Empty folder</div>';
        return `<div class="folder" role="listitem">
          <button class="folder-header" type="button" data-folder-id="${escapeHTML(child.id)}" aria-expanded="${open}">
            <span class="folder-arrow" aria-hidden="true">${open ? '▾' : '▸'}</span><span>${escapeHTML(child.name)}</span>
          </button>
          <div class="folder-items" role="list"${open ? '' : ' hidden'}>${inner}${note}</div>
        </div>`;
      }).join('');
      return subfolders + folder.files.filter(item => visible.has(item.id)).map(renderFile).join('');
    };
    list.innerHTML = root ? renderContents(root) : '';
  }

  async function selectDocument(id, options = {}) {
    const library = window.SGMLDriveLibrary;
    const item = library && library.getDocumentById(id);
    if (!item) return;
    if (!options.fromNavigation && !options.skipHistory) updateLoadUrl(item);
    if (selectedId !== item.id) revealDocument(item.id);
    selectedId = item.id;
    currentItem = item;
    renderList();
    readerHeading.textContent = item.title;
    refreshDocumentButton.hidden = false;
    refreshDocumentButton.disabled = true;
    refreshDocumentButton.classList.add('is-loading');
    clearSearchHighlights();
    showView('loading');
    loadingDetail.textContent = 'Starting the SGML viewer…';
    setStatus('Loading', 'loading');
    if (!options.fromSearch) setDrawer(false);

    const token = ++lastRenderToken;
    try {
      loadingDetail.textContent = 'Opening in the SGML viewer…';
      showView('loading');
      await window.SGMLRuntime.show(item, { force: Boolean(options.forceRefresh) });
      if (token !== lastRenderToken) return;
      showView('render');
      setStatus('Rendered', 'ready');
      renderList();
    } catch (error) {
      if (token !== lastRenderToken) return;
      showView('error');
      errorMessage.textContent = String(error && error.message || error);
      setStatus('Load failed', 'error');
      renderList();
      setToast(`Could not load ${item.title}`, 'error', 4500);
    } finally {
      if (token === lastRenderToken) {
        refreshDocumentButton.disabled = false;
        refreshDocumentButton.classList.remove('is-loading');
      }
    }
  }

  async function refreshLibrary() {
    refreshButton.classList.add('is-loading');
    refreshButton.disabled = true;
    count.textContent = 'Reading Drive folder…';
    list.innerHTML = '<div class="list-placeholder"><span class="spinner"></span><span>Reading the folder…</span></div>';
    try {
      await window.SGMLDriveLibrary.refresh();
      renderList();
      setToast('Drive folder refreshed', 'success', 2400);
    } catch (error) {
      renderList();
      count.textContent = 'Could not connect';
      setToast(String(error && error.message || error), 'error', 7000);
    } finally {
      refreshButton.classList.remove('is-loading');
      refreshButton.disabled = false;
    }
  }

  function setSearchBehavior() {
    search.addEventListener('input', handleSearchInput);
    searchForm.addEventListener('submit', event => {
      event.preventDefault();
      // Restore focus synchronously on Go activation (not after Worker work),
      // so mobile keyboards stay available and repeated Enter presses work.
      search.focus({ preventScroll: true });
      (async () => {
        try {
          await flushPendingSearchInput();
          await advanceSearch();
        } catch (error) {
          console.error('[SGML Search] Could not advance to the next match:', error);
          setStatus('Search navigation failed', 'error');
        } finally {
          requestAnimationFrame(() => search.focus({ preventScroll: true }));
        }
      })();
    });
    document.addEventListener('keydown', event => {
      const tag = event.target && event.target.tagName;
      if (event.key === '/' && !event.ctrlKey && !event.metaKey && tag !== 'INPUT' && tag !== 'TEXTAREA') {
        event.preventDefault();
        search.focus();
      }
      if (event.key === 'Escape' && app.classList.contains('drawer-open')) setDrawer(false);
    });
    list.addEventListener('click', event => {
      const header = event.target.closest('[data-folder-id]');
      if (header) { toggleFolder(header.dataset.folderId); return; }
      const button = event.target.closest('[data-document-id]');
      if (button) selectDocument(button.dataset.documentId);
    });
  }

  function setUpstreamFailure(error) {
    const message = String(error && error.message || error);
    showView('error');
    errorMessage.textContent = 'The SGML viewer could not be opened. ' + message;
    readerHeading.textContent = 'SGML viewer unavailable';
    setStatus('Viewer unavailable', 'error');
    count.textContent = 'Renderer unavailable';
    list.innerHTML = '<div class="list-empty">The SGML renderer could not be initialized.</div>';
  }

  async function start() {
    openLibraryButton.addEventListener('click', () => setDrawer(true));
    closeLibraryButton.addEventListener('click', () => setDrawer(false));
    backdrop.addEventListener('click', () => setDrawer(false));
    welcomeButton.addEventListener('click', () => setDrawer(true));
    refreshButton.addEventListener('click', refreshLibrary);
    refreshDocumentButton.addEventListener('click', () => {
      if (currentItem) selectDocument(currentItem.id, { forceRefresh: true, skipHistory: true });
    });
    retryButton.addEventListener('click', () => currentItem && selectDocument(currentItem.id, { skipHistory: true }));
    const dismissToastButton = document.getElementById('sgml-toast-dismiss');
    if (dismissToastButton) dismissToastButton.addEventListener('click', hideToast);
    refreshDocumentButton.hidden = true;
    setSearchBehavior();
    document.addEventListener('sgml-library:loaded', () => {
      const library = window.SGMLDriveLibrary;
      const docs = library ? library.getDocuments() : [];
      const query = normalizedQuery(search.value);
      setCachedSearchResults(query, query ? null : []);
      renderList();
      if (query) {
        const cycleToken = ++searchCycleToken;
        searchProcessingPromise = processSearchInput(cycleToken);
      }

      // Deep links take priority over the legacy first-document behavior.
      // Otherwise open the first sorted document, and keep a valid selection
      // when the folder is refreshed.
      if (!processPendingLoadRequest() && !pendingLoadRequest && docs.length &&
          (!selectedId || !library.getDocumentById(selectedId))) {
        selectDocument(defaultDocument(docs).id, { fromNavigation: true });
      }
    });
    document.addEventListener('sgml-library:item-updated', renderList);

    document.addEventListener('click', handleRepositoryDocumentLink, true);
    document.addEventListener('auxclick', handleRepositoryDocumentLink, true);
    window.addEventListener('popstate', () => {
      const params = new URLSearchParams(window.location.search);
      pendingLoadRequest = {
        hasParam: params.has('load'),
        value: params.get('load') || ''
      };
      if (!processPendingLoadRequest()) setStatus('Waiting for guides', 'loading');
    });

    try {
      setStatus('Connecting', 'loading');
      await window.SGMLRuntime.ready;
      setStatus('Connected', 'ready');
      await refreshLibrary();
    } catch (error) {
      console.error('SGML viewer startup failed:', error);
      setUpstreamFailure(error);
    }
  }

  document.addEventListener('DOMContentLoaded', start, { once: true });
})();
