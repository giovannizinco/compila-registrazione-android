/**
 * ponte.js — nel motore Firefox (GeckoView) il motore content.js gira come content script di
 * un'estensione interna all'app. Qui si ricreano le API chrome.* che usa, appoggiandole
 * all'archivio dell'app tramite i messaggi nativi (lo stesso profilo del motore Chrome).
 */
(function () {
  'use strict';
  if (globalThis.__crChromeGecko) return;
  const APP = 'cr';
  const nativo = (msg) => browser.runtime.sendNativeMessage(APP, msg);

  // Come nella WebView: la "C" sulla pagina compare solo mentre il motore lavora
  try {
    const st = document.createElement('style');
    st.textContent = '#cr-autofill-btn:not(.cr-busy){display:none!important}';
    (document.head || document.documentElement).appendChild(st);
  } catch (_) {}

  const listeners = [];
  const notifica = (changes) => listeners.forEach((fn) => { try { fn(changes, 'local'); } catch (_) {} });

  const storage = {
    async get(keys) {
      let list = null;
      if (keys != null) list = (Array.isArray(keys) ? keys : (typeof keys === 'object' ? Object.keys(keys) : [keys])).map(String);
      const r = await nativo({ op: 'get', keys: list });
      const out = (r && r.data) || {};
      if (keys && typeof keys === 'object' && !Array.isArray(keys)) for (const k of list) if (out[k] === undefined) out[k] = keys[k];
      return out;
    },
    async set(obj) {
      const r = await nativo({ op: 'set', data: obj });
      if (!r || r.ok === false) throw new Error('salvataggio non riuscito');
      const changes = {};
      for (const k of Object.keys(obj)) changes[k] = { newValue: obj[k] };
      notifica(changes);
    },
    async remove(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      await nativo({ op: 'remove', keys: list });
      const changes = {};
      for (const k of list) changes[k] = { newValue: undefined };
      notifica(changes);
    },
    async clear() { /* non usato dal motore */ }
  };

  globalThis.__crChromeGecko = {
    storage: { local: storage, onChanged: { addListener: (fn) => listeners.push(fn) } },
    runtime: {
      id: 'android-app-gecko',
      lastError: null,
      getURL: (p) => browser.runtime.getURL(String(p || '').replace(/^\/+/, '')),
      getManifest: () => ({ version: globalThis.__crVersioneApp || '1.0' }),
      onMessage: { addListener() {} },
      sendMessage: () => Promise.reject(new Error('nessun background: motore locale'))
    },
    tabs: { query: () => Promise.resolve([]), sendMessage: () => Promise.reject(new Error('n/d')), create: () => Promise.resolve({}) }
  };

  // Le stesse funzioni del ponte della WebView usate dal motore (qui senza risposta: si inviano e basta)
  const invia = (msg) => { try { nativo(msg).catch(() => {}); } catch (_) {} };
  globalThis.CRBridge = {
    fase: (t) => invia({ op: 'fase', t: String(t) }),
    log: (t) => invia({ op: 'log', t: String(t).slice(0, 4000) }),
    reportProblem: (t) => invia({ op: 'problema', t: String(t).slice(0, 300) }),
    inviaSegnalazione: (url, dati) => invia({ op: 'segnala', url: String(url), dati: typeof dati === 'string' ? dati : JSON.stringify(dati) }),
    apriSito: (url) => { location.href = url; },
    appVersion: () => globalThis.__crVersioneApp || ''
  };

  // Comandi dall'app (Compila, Stop, Dati): solo il frame principale li riceve
  if (window === window.top) {
    try {
      const porta = browser.runtime.connectNative(APP);
      porta.onMessage.addListener((m) => {
        if (!m) return;
        if (m.versione) globalThis.__crVersioneApp = m.versione;
        if (m.cmd) document.dispatchEvent(new CustomEvent('cr-autofill-cmd', { detail: m.cmd }));
      });
    } catch (_) {}
  }
})();
