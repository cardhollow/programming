/*
 * Embedded SGML runtime.
 *
 * The library no longer fetches the SGML scripts one by one from GitHub.
 * It loads the SGML viewer's own embed page (./sgml/embed/) in one iframe and
 * calls the functions that page already exposes:
 *   renderSGML()                   -> draws a document
 *   SGMLFileConverter              -> converts docx / pdf / html / text
 * The iframe is same-origin, so the library can also read its DOM for search
 * highlighting and link handling. Nothing is requested from githubraw.com.
 *
 * To use a different copy of the viewer, change EMBED_URL (it must be served
 * from the same origin as the library, otherwise the browser blocks access).
 */
(() => {
  'use strict';

  const EMBED_URL = './sgml/embed/index.html';
  const EMBED_QUERY = 'embed=1&noSave=true';   // chrome-free, nothing written to storage
  const TIMEOUT_MS = 30000;
  const SETTLE_MS = 8000;

  const REQUIRED = [
    ['renderSGML', w => typeof w.renderSGML === 'function'],
    ['SGMLFileConverter.convertResponse()', w => w.SGMLFileConverter && typeof w.SGMLFileConverter.convertResponse === 'function'],
    ['marked.parse()', w => w.marked && typeof w.marked.parse === 'function'],
    ['MathJax', w => !!w.MathJax],
    ['SGMLICON', w => !!w.SGMLICON],
    ['SGMLTagScan', w => !!w.SGMLTagScan],
    ['SGML_EDITOR_LANGUAGE', w => !!w.SGML_EDITOR_LANGUAGE],
    ['preprocessSGMLExtensions()', w => typeof w.preprocessSGMLExtensions === 'function'],
    ['vectorSGML', w => !!w.vectorSGML],
    ['setupGraphs()', w => typeof w.setupGraphs === 'function'],
    ['setupBookmarks()', w => typeof w.setupBookmarks === 'function']
  ];

  const FRAME_STYLE = `
    ::highlight(sgml-search-hit) { background: #fff0a8; color: inherit; }
    ::highlight(sgml-search-current) { background: #f4c84f; color: inherit; text-decoration: underline; text-decoration-color: #987000; }
    mark.sgml-search-hit { background: #fff0a8; color: inherit; border-radius: 2px; }
    mark.sgml-search-hit.is-current { background: #f4c84f; }
  `;

  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const documentCallbacks = [];
  let viewerWindow = null;
  let embedFrame = null;

  function findViewerWindow(outer) {
    // embed/index.html wraps the viewer in one full-page iframe.
    try {
      const inner = outer.contentDocument && outer.contentDocument.querySelector('iframe');
      return inner && inner.contentWindow && inner.contentWindow.document ? inner.contentWindow : null;
    } catch (_) {
      return null;
    }
  }

  function missingGlobals(win) {
    return REQUIRED.filter(([, test]) => { try { return !test(win); } catch (_) { return true; } }).map(([name]) => name);
  }

  function prepareViewerDocument(win) {
    const doc = win.document;
    if (!doc.getElementById('sgml-library-embed-style')) {
      const style = doc.createElement('style');
      style.id = 'sgml-library-embed-style';
      style.textContent = FRAME_STYLE;
      (doc.head || doc.documentElement).appendChild(style);
    }
    documentCallbacks.forEach(callback => { try { callback(doc, win); } catch (error) { console.error(error); } });
  }

  async function boot(host) {
    const frame = document.createElement('iframe');
    frame.className = 'sgml-embed-frame';
    frame.title = 'SGML document';
    frame.setAttribute('allow', 'clipboard-write; fullscreen');
    frame.src = `${EMBED_URL}?${EMBED_QUERY}`;
    host.appendChild(frame);
    embedFrame = frame;

    const started = Date.now();
    let win = null;
    let missing = REQUIRED.map(([name]) => name);
    while (Date.now() - started < TIMEOUT_MS) {
      win = findViewerWindow(frame);
      if (win && win.document.readyState !== 'loading') {
        missing = missingGlobals(win);
        if (!missing.length) break;
      }
      await sleep(60);
    }
    if (!win || missing.length) {
      throw new Error(
        `The embedded SGML viewer did not initialize${missing.length ? ': ' + missing.join(', ') : ''}. ` +
        `Make sure the sgml/ folder is uploaded next to index.html and was opened from the same site (${EMBED_URL}).`
      );
    }

    // The viewer renders its sample document on start. Let that finish so it
    // cannot paint over the first library document.
    const settleStart = Date.now();
    while (Date.now() - settleStart < SETTLE_MS) {
      if (!(win.SGMLLoader && win.SGMLLoader.isShown && win.SGMLLoader.isShown())) break;
      await sleep(60);
    }

    viewerWindow = win;
    prepareViewerDocument(win);
    // If the viewer page is ever reloaded inside the frame, re-attach.
    win.addEventListener('pagehide', () => { viewerWindow = null; });
    console.info('[SGML Library] Embedded SGML viewer ready:', frame.src);
    return { embedUrl: frame.src };
  }

  function getViewer() {
    if (viewerWindow) return viewerWindow;
    if (embedFrame) {
      const win = findViewerWindow(embedFrame);
      if (win && !missingGlobals(win).length) { viewerWindow = win; prepareViewerDocument(win); return win; }
    }
    return null;
  }

  function requireViewer() {
    const win = getViewer();
    if (!win) throw new Error('The embedded SGML viewer is not ready yet.');
    return win;
  }

  const ready = new Promise((resolve, reject) => {
    const start = () => {
      const host = document.getElementById('sgml-embed-host');
      if (!host) { reject(new Error('The #sgml-embed-host element is missing from index.html.')); return; }
      boot(host).then(resolve, reject);
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
    else start();
  });
  ready.catch(() => {});

  window.SGMLRuntime = {
    embedUrl: EMBED_URL,
    delivery: 'embedded SGML viewer (same-origin iframe); no raw GitHub script requests',
    ready,
    /** Draw a document; resolves when the viewer has finished rendering it. */
    render(content) { return requireViewer().renderSGML(content); },
    /** The viewer's own SGMLFileConverter. */
    get converter() { return requireViewer().SGMLFileConverter; },
    /** The window / document / output element of the embedded viewer. */
    get window() { return requireViewer(); },
    get document() { return requireViewer().document; },
    get output() { return requireViewer().document.getElementById('sgml-output'); },
    /** Run a callback now (if ready) and whenever the viewer document is (re)attached. */
    onViewerDocument(callback) {
      documentCallbacks.push(callback);
      const win = getViewer();
      if (win) { try { callback(win.document, win); } catch (error) { console.error(error); } }
    },
    isReady() { return !!getViewer(); }
  };
})();
