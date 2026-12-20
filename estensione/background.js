/**
 * background.js — service worker (Manifest V3).
 *
 * Fa da ponte fra popup / pulsante flottante e i content script di TUTTI i frame della scheda:
 * molti bookmaker mettono il form di registrazione in un <iframe> cross-origin (es. members.bet365.it),
 * dove il content script del frame principale non può entrare. Qui invece possiamo inviare il comando
 * frame per frame e aggregare i risultati.
 */

async function runInAllFrames(tabId, type) {
  let frames = [];
  try {
    frames = (await chrome.webNavigation.getAllFrames({ tabId })) || [];
  } catch (_) {
    frames = [{ frameId: 0 }];
  }
  // Frame principale per primo (così gli step "padre" si sbloccano prima dei figli)
  frames.sort((a, b) => a.frameId - b.frameId);

  const results = await Promise.all(frames.map(async (f) => {
    try {
      const r = await chrome.tabs.sendMessage(tabId, { type }, { frameId: f.frameId });
      return r || null;
    } catch (_) {
      return null; // frame senza content script (about:blank, chrome://, ecc.)
    }
  }));

  const valid = results.filter(Boolean);
  const filled = valid.reduce((s, r) => s + (r.filled || 0), 0);
  const credentials = valid.map((r) => r.credentials).find(Boolean) || null;
  const data = Object.assign({}, ...valid.map((r) => r.data || {}));
  const credsMsg = valid.map((r) => r.credsMsg || '').join('');
  const docMsg = valid.map((r) => r.docMsg || '').join('');
  return { filled, credentials, data, credsMsg, docMsg, frames: valid.length };
}

// Tabella comuni → provincia: la legge il service worker (i content script non sempre possono
// fare fetch di risorse dell'estensione, per via della CSP della pagina) e la tiene in cache.
let comuniCache = null;
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // Segnalazione anonima degli errori verso il Modulo Google (solo quell'indirizzo)
  if (msg?.type === 'SEGNALAZIONE') {
    if (!/^https:\/\/docs\.google\.com\/forms\/d\/e\/[\w-]+\/formResponse$/.test(msg.url || '')) { sendResponse({ ok: false }); return true; }
    fetch(msg.url, { method: 'POST', mode: 'no-cors', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: msg.dati })
      .then(() => sendResponse({ ok: true }), () => sendResponse({ ok: false }));
    return true;
  }
  // Esegue un pezzo di codice nel "mondo" della pagina: serve per i link href="javascript:…"
  // (ASP.NET __doPostBack), che Chrome non lascia partire da uno script di estensione.
  if (msg?.type === 'RUN_IN_PAGE') {
    const tabId = sender.tab && sender.tab.id;
    if (tabId == null || !chrome.scripting) { sendResponse({ ok: false }); return true; }
    chrome.scripting.executeScript({
      target: { tabId, frameIds: [sender.frameId || 0] },
      world: 'MAIN',
      func: (codice) => {
        try {
          const s = document.createElement('script');
          s.textContent = codice;
          (document.head || document.documentElement).appendChild(s);
          s.remove();
          return true;
        } catch (_) { return false; }
      },
      args: [String(msg.code || '').slice(0, 4000)]
    }).then((r) => sendResponse({ ok: !!(r && r[0] && r[0].result) }))
      .catch((e) => { console.warn('[Compila Registrazione] RUN_IN_PAGE', e); sendResponse({ ok: false }); });
    return true;
  }

  if (msg?.type === 'GET_COMUNI') {
    (async () => {
      try {
        if (!comuniCache) comuniCache = await (await fetch(chrome.runtime.getURL('comuni.json'))).json();
        sendResponse(comuniCache);
      } catch (e) {
        sendResponse(null);
      }
    })();
    return true;
  }
  // Diagnostica: dump dei campi di tutti i frame
  if (msg?.type === 'DUMP_ALL' || msg?.type === 'PROBE_ALL' || msg?.type === 'PROBE2_ALL') {
    const innerType = msg.type === 'PROBE2_ALL' ? 'AUTOFILL_PROBE2' : msg.type === 'PROBE_ALL' ? 'AUTOFILL_PROBE' : 'AUTOFILL_DUMP';
    const tabId = msg.tabId ?? sender.tab?.id;
    (async () => {
      let frames = [];
      try { frames = (await chrome.webNavigation.getAllFrames({ tabId })) || []; } catch (_) { frames = [{ frameId: 0 }]; }
      frames.sort((a, b) => a.frameId - b.frameId);
      const parts = await Promise.all(frames.map(async (f) => {
        try { const r = await chrome.tabs.sendMessage(tabId, { type: innerType, wanted: msg.wanted }, { frameId: f.frameId }); return r?.dump || ''; } catch (_) { return ''; }
      }));
      sendResponse({ dump: parts.filter(Boolean).join('\n\n') });
    })();
    return true;
  }
  // Dal popup: { type: 'RUN_ALL', tabId } / { type: 'SCRAPE_ALL', tabId }
  // Dal pulsante flottante (content script): { type: 'RUN_ALL' } → usa la scheda del mittente
  if (msg?.type === 'RUN_ALL' || msg?.type === 'SCRAPE_ALL') {
    const tabId = msg.tabId ?? sender.tab?.id;
    if (!tabId) { sendResponse({ filled: 0, data: {} }); return false; }
    const inner = msg.type === 'RUN_ALL' ? 'AUTOFILL_RUN' : 'AUTOFILL_SCRAPE';
    runInAllFrames(tabId, inner)
      .then((res) => {
        // Mostra l'esito nel frame principale
        chrome.tabs.sendMessage(tabId, { type: 'AUTOFILL_TOAST', result: res }, { frameId: 0 }).catch(() => {});
        sendResponse(res);
      })
      .catch((e) => sendResponse({ filled: 0, data: {}, error: String(e) }));
    return true; // risposta asincrona
  }
});
