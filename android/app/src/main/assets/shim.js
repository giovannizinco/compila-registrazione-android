/**
 * shim.js — ponte fra il motore dell'estensione (content.js / popup.js) e l'app Android.
 *
 * content.js e popup.js sono nati per Chrome e usano le API chrome.storage / chrome.runtime /
 * chrome.tabs. Qui le ricreiamo appoggiandole al bridge nativo CRBridge, così lo stesso identico
 * motore (riconoscimento campi, tendine custom, credenziali, consensi…) funziona nella WebView
 * senza doverlo riscrivere: ogni correzione fatta sull'estensione vale anche per l'app.
 */
(function () {
  'use strict';
  if (window.chrome && window.chrome.__crShim) return;

  const bridge = typeof CRBridge !== 'undefined' ? CRBridge : null;

  // Nell'app c'è già il pulsante "Compila" in basso: la "C" sulla pagina compare solo mentre il
  // motore lavora (conto alla rovescia "Avanti tra 3…", tocco per fermare), così non copre il sito
  try {
    const st = document.createElement('style');
    st.textContent = '#cr-autofill-btn:not(.cr-busy){display:none!important}';
    (document.head || document.documentElement).appendChild(st);
  } catch (_) {}
  const PEZZO = 64 * 1024;   // il ponte JS↔Java non regge più di ~1 MB per chiamata

  /** Legge solo le chiavi chieste (se il ponte lo sa fare): le foto del documento restano in Java. */
  const readKeys = (list) => {
    try {
      if (bridge && bridge.snapshotKeys) {
        const n = bridge.snapshotKeys(JSON.stringify(list));
        let testo = '';
        for (let i = 0; i < n; i += PEZZO) testo += bridge.snapshotChunk(i, PEZZO);
        bridge.snapshotEnd();
        return JSON.parse(testo || '{}');
      }
    } catch (_) { return null; }
    return null;
  };

  const readAll = () => {
    try {
      if (bridge && bridge.snapshotBegin) {
        const n = bridge.snapshotBegin();
        let testo = '';
        for (let i = 0; i < n; i += PEZZO) testo += bridge.snapshotChunk(i, PEZZO);
        bridge.snapshotEnd();
        return JSON.parse(testo || '{}');
      }
      return JSON.parse((bridge && bridge.getAll()) || '{}');
    } catch (_) { return {}; }
  };

  /** Scrive passando dai pezzi quando il contenuto è grande (foto del documento). */
  const writeAll = (obj) => {
    const testo = JSON.stringify(obj);
    if (bridge && bridge.writeBegin && testo.length > 100000) {
      bridge.writeBegin();
      for (let i = 0; i < testo.length; i += PEZZO) bridge.writeChunk(testo.slice(i, i + PEZZO));
      return bridge.writeCommit();
    }
    return bridge.setPartial(testo) !== false;   // le versioni vecchie del ponte non rispondono: ok
  };

  const listeners = [];
  const notify = (obj) => {
    const changes = {};
    for (const k of Object.keys(obj)) changes[k] = { newValue: obj[k] };
    listeners.forEach((fn) => { try { fn(changes, 'local'); } catch (_) {} });
  };

  const storage = {
    get(keys) {
      if (keys == null) return Promise.resolve(readAll());
      const list = (Array.isArray(keys) ? keys : (typeof keys === 'object' ? Object.keys(keys) : [keys])).map(String);
      const solo = readKeys(list);
      if (solo) {
        // valori predefiniti, come chrome.storage.local.get({chiave: predefinito})
        if (keys && typeof keys === 'object' && !Array.isArray(keys)) for (const k of list) if (solo[k] === undefined) solo[k] = keys[k];
        return Promise.resolve(solo);
      }
      const all = readAll();
      const out = {};
      for (const k of list) if (all[k] !== undefined) out[k] = all[k];
      return Promise.resolve(out);
    },
    set(obj) {
      let ok = false;
      try { ok = writeAll(obj); } catch (e) { ok = false; }
      if (!ok) {
        try { bridge.reportProblem('Salvataggio non riuscito: riprova (i dati di prima sono al sicuro)'); } catch (_) {}
        return Promise.reject(new Error('salvataggio non riuscito'));
      }
      notify(obj);
      return Promise.resolve();
    },
    remove(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      try { bridge.removeKeys(JSON.stringify(list)); } catch (_) {}
      const changes = {};
      for (const k of list) changes[k] = { newValue: undefined };
      listeners.forEach((fn) => { try { fn(changes, 'local'); } catch (_) {} });
      return Promise.resolve();
    },
    clear() {
      try { bridge.removeKeys(JSON.stringify(Object.keys(readAll()))); } catch (_) {}
      return Promise.resolve();
    }
  };

  window.chrome = {
    __crShim: true,
    storage: { local: storage, onChanged: { addListener: (fn) => listeners.push(fn) } },
    runtime: {
      id: 'android-app',
      lastError: null,
      getURL: (p) => 'file:///android_asset/' + String(p || '').replace(/^\/+/, ''),
      getManifest: () => ({ version: (bridge && bridge.appVersion()) || '1.0' }),
      onMessage: { addListener() {} },
      // Nell'app non esiste un service worker: il motore ha già il ripiego locale quando questa fallisce
      sendMessage: () => Promise.reject(new Error('nessun background: motore locale'))
    },
    // Il profilo è una schermata separata dal browser: non esistono "schede" da comandare
    tabs: {
      query: () => Promise.resolve([]), sendMessage: () => Promise.reject(new Error('n/d')),
      // apre il sito in una nuova scheda del browser dell'app
      create: ({ url }) => { try { bridge.apriSito(String(url)); } catch (_) { location.href = url; } return Promise.resolve({}); }
    }
  };

  // Tabella comuni → provincia: la legge il bridge dagli asset dell'app (una volta sola).
  // content.js controlla window.__CR_COMUNI prima di tentare la fetch, che qui sarebbe bloccata.
  let comuni;
  Object.defineProperty(window, '__CR_COMUNI', {
    configurable: true,
    get() {
      if (comuni === undefined) {
        try { comuni = JSON.parse(bridge.getComuni() || 'null'); } catch (_) { comuni = null; }
      }
      return comuni;
    }
  });
})();
