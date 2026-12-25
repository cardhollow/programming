/*
 * SGML viewer embed.
 *
 * Documents are shown by the hosted SGML viewer's embed page, in one iframe.
 * The library passes it the Google Drive file ID (?gdrive=) and the viewer
 * downloads, converts and renders the file itself. No SGML scripts are
 * fetched or bundled by the library.
 *
 * To use another deployment of the viewer, change EMBED_URL.
 */
(() => {
  'use strict';

  const EMBED_URL = 'https://cardhollow.github.io/sgml/embed/';
  const LOAD_TIMEOUT_MS = 45000;

  let frame = null;

  function getFrame() {
    if (frame) return frame;
    const host = document.getElementById('sgml-embed-host');
    if (!host) throw new Error('The #sgml-embed-host element is missing from index.html.');
    frame = document.createElement('iframe');
    frame.className = 'sgml-embed-frame';
    frame.title = 'SGML document';
    frame.setAttribute('allow', 'clipboard-write; fullscreen');
    host.appendChild(frame);
    return frame;
  }

  function buildUrl(item, force) {
    const params = new URLSearchParams();
    params.set('gdrive', item.id);
    params.set('embed', '1');
    params.set('noSave', 'true');
    if (force) params.set('__sgml_refresh', String(Date.now()));
    return `${EMBED_URL}?${params.toString()}`;
  }

  /** Open a library item in the embedded viewer; resolves when the page has loaded. */
  function show(item, options = {}) {
    return new Promise((resolve, reject) => {
      let target;
      try { target = getFrame(); } catch (error) { reject(error); return; }
      let timer = null;
      const done = callback => value => {
        clearTimeout(timer);
        target.removeEventListener('load', onLoad);
        callback(value);
      };
      const finish = done(resolve);
      const fail = done(reject);
      function onLoad() { finish(); }
      target.addEventListener('load', onLoad);
      timer = setTimeout(() => fail(new Error(
        `The SGML viewer (${EMBED_URL}) did not respond. Check your internet connection and that the cardhollow/sgml GitHub Pages site is public.`
      )), LOAD_TIMEOUT_MS);
      target.src = buildUrl(item, options.force);
    });
  }

  window.SGMLRuntime = {
    embedUrl: EMBED_URL,
    delivery: 'hosted SGML viewer embed (cross-origin iframe)',
    ready: Promise.resolve(),
    show
  };
})();
