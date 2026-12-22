/**
 * popup.js — gestione del profilo anagrafico salvato in chrome.storage.local
 * e invio del comando "compila" alla scheda attiva.
 */

const STORAGE_KEY = 'autofillProfile';

/** Elenco dei campi del profilo (coincide con gli id degli input del popup). */
const FIELDS = [
  'nome', 'cognome', 'codiceFiscale', 'sesso',
  'giornoNascita', 'meseNascita', 'meseNascitaTesto', 'annoNascita',
  'comuneNascita', 'provinciaNascitaSigla', 'provinciaNascita', 'statoNascita',
  'via', 'civico', 'cap', 'comuneResidenza', 'provinciaResidenzaSigla', 'provinciaResidenza',
  'tipoDocumento', 'numeroDocumento', 'rilasciatoDa', 'enteRilascio', 'nazionalitaRilascio',
  'comuneRilascio', 'provinciaRilascioSigla', 'dataRilascio', 'dataScadenza',
  'telefono', 'email', 'professione',
  'nickBase', 'nickStyle', 'pwdLength', 'rispostaSegreta', 'limiteDeposito', 'periodicitaLimite',
  'motoreBrowser'
];
const CHECKBOXES = ['reusePerSite', 'pepNo', 'consensiObbligatori', 'consensiMarketing', 'avanzamentoAuto', 'segnalazioni', 'debugPassi', 'compilaAlTocco'];
const HISTORY_KEY = 'autofillRegistrations';

/** Normalizza una data scritta a mano in "gg/mm/aaaa" (accetta anche "5-3-2021", "05.03.2021"). */
function normalizeDate(s) {
  const m = String(s || '').match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})$/);
  if (!m) return s;
  return `${m[1].padStart(2, '0')}/${m[2].padStart(2, '0')}/${m[3]}`;
}

/**
 * Controlla che le date del documento stiano in piedi, come fanno i siti:
 * rilascio non nel futuro, scadenza dopo il rilascio e, per la carta d'identità,
 * scadenza = compleanno successivo ai 10 anni dal rilascio.
 * Restituisce un avviso da mostrare, o '' se tutto torna.
 */
function controllaDateDocumento(d) {
  const leggi = (t) => { const m = String(t || '').match(/^(\d{2})\/(\d{2})\/(\d{4})$/); return m ? new Date(+m[3], +m[2] - 1, +m[1]) : null; };
  const fmt = (x) => `${String(x.getDate()).padStart(2, '0')}/${String(x.getMonth() + 1).padStart(2, '0')}/${x.getFullYear()}`;
  const piuAnni = (x, n) => new Date(x.getFullYear() + n, x.getMonth(), x.getDate());
  const R = leggi(d.dataRilascio), S = leggi(d.dataScadenza);
  const oggi = new Date(); oggi.setHours(0, 0, 0, 0);
  if (R && R > oggi) return `⚠ La data di rilascio (${d.dataRilascio}) è nel futuro: i siti la rifiutano. Controlla l'anno sul documento.`;
  if (S && S < oggi) return `⚠ Il documento è scaduto il ${d.dataScadenza}: i siti non lo accettano.`;
  if (!R || !S) return '';
  if (S <= R) return '⚠ La data di scadenza è prima della data di rilascio.';
  const tipo = String(d.tipoDocumento || '').toLowerCase();
  if (!/carta|identit|cie/.test(tipo)) return '';
  // Carta d'identità: dura 10 anni e scade al compleanno successivo. Rilascio valido se cade
  // tra (scadenza − 11 anni, scadenza − 10 anni].
  const da = piuAnni(S, -11); da.setDate(da.getDate() + 1);
  const a = piuAnni(S, -10);
  const compleanno = +d.giornoNascita === S.getDate() && +d.meseNascita === S.getMonth() + 1;
  if ((d.giornoNascita && d.meseNascita && compleanno) || !(d.giornoNascita && d.meseNascita)) {
    if (R < da || R > a) {
      return `⚠ Date del documento incoerenti: con scadenza ${d.dataScadenza} il rilascio dovrebbe essere tra il ${fmt(da)} e il ${fmt(a)} (la carta d'identità scade al compleanno dopo 10 anni). Molti siti segnano errore sulla data di emissione.`;
    }
  }
  return '';
}

const MESI = [
  'Gennaio', 'Febbraio', 'Marzo', 'Aprile', 'Maggio', 'Giugno',
  'Luglio', 'Agosto', 'Settembre', 'Ottobre', 'Novembre', 'Dicembre'
];

const $ = (id) => document.getElementById(id);
const statusEl = $('status');

function showStatus(msg, type = 'ok') {
  statusEl.textContent = msg;
  statusEl.className = type;
  clearTimeout(showStatus._t);
  showStatus._t = setTimeout(() => { statusEl.textContent = ''; statusEl.className = ''; }, type === 'err' ? 12000 : 3500);
}

/** Legge i valori dal form e li normalizza (trim, maiuscole dove serve, zero-padding). */
function readForm() {
  const data = {};
  for (const key of FIELDS) data[key] = ($(key).value || '').trim();
  for (const key of CHECKBOXES) data[key] = $(key).checked;
  data.flagsV = 2; // le spunte salvate da qui sono scelte vere e proprie (vedi flagOn in content.js)
  data.pwdLength = Math.min(32, Math.max(8, parseInt(data.pwdLength, 10) || 14));
  data.nickBase = data.nickBase.toLowerCase().replace(/[^a-z0-9._-]/g, '');

  data.codiceFiscale = data.codiceFiscale.toUpperCase();
  data.provinciaNascitaSigla = data.provinciaNascitaSigla.toUpperCase();
  data.provinciaResidenzaSigla = data.provinciaResidenzaSigla.toUpperCase();

  // Giorno e mese sempre a due cifre ("5" -> "05")
  if (/^\d$/.test(data.giornoNascita)) data.giornoNascita = '0' + data.giornoNascita;
  if (/^\d$/.test(data.meseNascita))   data.meseNascita   = '0' + data.meseNascita;

  // Mese a testo derivato automaticamente se non inserito
  const m = parseInt(data.meseNascita, 10);
  if (!data.meseNascitaTesto && m >= 1 && m <= 12) data.meseNascitaTesto = MESI[m - 1];

  data.numeroDocumento = data.numeroDocumento.toUpperCase().replace(/\s+/g, '');
  data.dataRilascio = normalizeDate(data.dataRilascio);
  data.dataScadenza = normalizeDate(data.dataScadenza);
  if (!data.nazionalitaRilascio) data.nazionalitaRilascio = 'Italia';

  // Telefono: rimuove spazi/trattini interni
  data.telefono = data.telefono.replace(/[\s\-.]/g, '');

  // Più documenti: quello nel form è il documento attivo, gli altri restano com'erano
  const attuale = Object.fromEntries(CAMPI_DOC.map((k) => [k, data[k] || '']));
  if (!DOCUMENTI.length) DOCUMENTI = [{ id: nuovoIdDoc() }];
  DOCUMENTI[DOC_ATTIVO] = { ...DOCUMENTI[DOC_ATTIVO], ...attuale };
  data.documenti = DOCUMENTI.map((d) => ({ ...d }));
  data.documentoAttivo = DOC_ATTIVO;

  return data;
}

/* ------------------------------------------------------------------ */
/*  Più documenti                                                       */
/* ------------------------------------------------------------------ */
const CAMPI_DOC = ['tipoDocumento', 'numeroDocumento', 'rilasciatoDa', 'enteRilascio', 'nazionalitaRilascio',
  'comuneRilascio', 'provinciaRilascioSigla', 'dataRilascio', 'dataScadenza'];
let DOCUMENTI = [];
let DOC_ATTIVO = 0;
const nuovoIdDoc = () => 'd' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

function etichettaDoc(d, i) {
  const num = d.numeroDocumento ? ' · ' + d.numeroDocumento : '';
  const sc = d.dataScadenza ? ' · scade ' + d.dataScadenza : '';
  return `${i + 1}. ${d.tipoDocumento || 'Documento'}${num}${sc}`;
}

function renderSceltaDoc() {
  const sel = $('docScelta');
  if (!sel) return;
  sel.innerHTML = '';
  DOCUMENTI.forEach((d, i) => {
    const o = document.createElement('option');
    o.value = String(i); o.textContent = etichettaDoc(d, i);
    sel.appendChild(o);
  });
  sel.value = String(DOC_ATTIVO);
  $('docElimina').disabled = DOCUMENTI.length < 2;
}

/** Sposta le foto: quelle del documento lasciato vanno in archivio, arrivano quelle del nuovo. */
async function scambiaFoto(daId, aId, eliminaDa = false) {
  const res = await chrome.storage.local.get(DOCS_KEY);
  const docs = res[DOCS_KEY] || {};
  const archivio = docs.archivio || {};
  if (daId && !eliminaDa && (docs.fronte || docs.retro)) archivio[daId] = { fronte: docs.fronte, retro: docs.retro };
  if (eliminaDa && daId) delete archivio[daId];
  const nuove = (aId && archivio[aId]) || {};
  if (aId) delete archivio[aId];
  const out = { archivio };
  if (nuove.fronte) out.fronte = nuove.fronte;
  if (nuove.retro) out.retro = nuove.retro;
  await chrome.storage.local.set({ [DOCS_KEY]: out });
}

async function cambiaDocumento(indice, eliminaAttuale = false) {
  const prima = readForm();                         // salva il documento che stai lasciando
  const daId = DOCUMENTI[DOC_ATTIVO] && DOCUMENTI[DOC_ATTIVO].id;
  if (eliminaAttuale) { DOCUMENTI.splice(DOC_ATTIVO, 1); if (indice > DOC_ATTIVO) indice--; }
  DOC_ATTIVO = Math.min(Math.max(0, indice), DOCUMENTI.length - 1);
  const d = DOCUMENTI[DOC_ATTIVO] || {};
  for (const k of CAMPI_DOC) if ($(k)) $(k).value = d[k] || (k === 'nazionalitaRilascio' ? 'Italia' : '');
  await scambiaFoto(daId, d.id, eliminaAttuale);
  const data = { ...prima, ...readForm() };
  await chrome.storage.local.set({ [STORAGE_KEY]: data });
  renderSceltaDoc();
  if (typeof loadDocs === 'function') await loadDocs();
}

$('docScelta').addEventListener('change', (e) => cambiaDocumento(parseInt(e.target.value, 10)).then(() => showStatus('Documento cambiato ✔')));
$('docNuovo').addEventListener('click', async () => {
  readForm();
  DOCUMENTI.push({ id: nuovoIdDoc() });
  await cambiaDocumento(DOCUMENTI.length - 1);
  showStatus('Nuovo documento: compila i dati e metti le foto');
});
$('docElimina').addEventListener('click', async () => {
  if (DOCUMENTI.length < 2) return;
  if (!confirm(`Eliminare «${etichettaDoc(DOCUMENTI[DOC_ATTIVO], DOC_ATTIVO)}» e le sue foto?`)) return;
  await cambiaDocumento(DOC_ATTIVO === 0 ? 1 : 0, true);
  showStatus('Documento eliminato');
});

/** Popola il form con i dati salvati. */
function writeForm(data) {
  for (const key of FIELDS) {
    const v = data[key];
    if (v !== undefined && v !== '') $(key).value = v;
    else if (key === 'pwdLength') $(key).value = 14;
    else if (key === 'nickStyle') $(key).value = 'digits';
    else $(key).value = '';
  }
  // Le caselle nuove (aggiunte dopo che il profilo era già stato salvato) devono restare
  // sul valore predefinito scritto nella pagina, non diventare "spente" per inerzia.
  for (const key of CHECKBOXES) {
    if (data[key] !== undefined) $(key).checked = Boolean(data[key]);
  }
  DOCUMENTI = Array.isArray(data.documenti) && data.documenti.length ? data.documenti.map((d) => ({ ...d }))
    : [{ id: nuovoIdDoc(), ...Object.fromEntries(CAMPI_DOC.map((k) => [k, data[k] || ''])) }];
  DOCUMENTI.forEach((d) => { if (!d.id) d.id = nuovoIdDoc(); });
  DOC_ATTIVO = Math.min(Math.max(0, data.documentoAttivo | 0), DOCUMENTI.length - 1);
  renderSceltaDoc();
}

let caricato = false;

/** Nell'app Android le API chrome.* arrivano da shim.js: può non essere ancora pronto. */
async function attendiStorage(msMax = 5000) {
  const t0 = Date.now();
  while (!(window.chrome && chrome.storage && chrome.storage.local)) {
    if (Date.now() - t0 > msMax) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
  return true;
}

async function load() {
  if (!(await attendiStorage())) { showStatus('Archivio non disponibile', 'err'); return; }
  if (caricato && autosavePending) await autosave();   // prima salva le modifiche in sospeso
  const res = await chrome.storage.local.get([STORAGE_KEY, HISTORY_KEY]);
  if (res[STORAGE_KEY]) writeForm(res[STORAGE_KEY]);
  renderHistory(res[HISTORY_KEY] || []);
  caricato = true;
}
// Permette all'app di far rileggere i dati quando la schermata torna in primo piano
window.__crReload = () => load().then(() => typeof loadDocs === 'function' && loadDocs());

/* ------------------------------------------------------------------ */
/*  Cronologia registrazioni (nickname + password generati)             */
/* ------------------------------------------------------------------ */

function fmtDate(iso) {
  const d = new Date(iso);
  return isNaN(d) ? '' : d.toLocaleString('it-IT', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' });
}

/** Nell'app Android c'è il bridge nativo: appunti e salvataggio file passano da lì. */
const NATIVO = (typeof CRBridge !== 'undefined' && CRBridge) ? CRBridge : null;

/** Salva un file: nel browser lo scarica, nell'app apre "Condividi" (Download, Drive, WhatsApp…). */
function salvaFile(nome, mime, testo) {
  if (NATIVO && NATIVO.fileInizio) {
    NATIVO.fileInizio();
    for (let i = 0; i < testo.length; i += 256 * 1024) NATIVO.filePezzo(testo.slice(i, i + 256 * 1024));
    if (!NATIVO.fileCondividi(nome, mime)) throw new Error('salvataggio non riuscito');
    return;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([testo], { type: mime }));
  a.download = nome;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

async function copyText(text, btn) {
  try {
    if (NATIVO && NATIVO.copia) { if (!NATIVO.copia(String(text))) throw new Error('copia'); }
    else await navigator.clipboard.writeText(text);
    const old = btn.textContent; btn.textContent = '✔';
    setTimeout(() => { btn.textContent = old; }, 900);
  } catch { showStatus('Copia non riuscita', 'err'); }
}

function renderHistory(list) {
  const box = $('history');
  box.innerHTML = '';
  if (!list.length) { box.innerHTML = '<p class="hint">Nessuna registrazione ancora.</p>'; return; }

  // più recenti in alto
  [...list].sort((a, b) => (b.date || '').localeCompare(a.date || '')).forEach((e) => {
    const div = document.createElement('div');
    div.className = 'entry';

    const host = document.createElement('div');
    host.className = 'host';
    host.innerHTML = `<span></span><small></small>`;
    host.firstChild.textContent = e.host || '(sito sconosciuto)';
    host.lastChild.textContent = fmtDate(e.date);
    div.appendChild(host);

    const mkRow = (label, value, secret, campo) => {
      const l = document.createElement('div');
      const code = document.createElement('code');
      code.textContent = secret ? '••••••••••' : value;
      code.dataset.value = value;
      const mostraNascondi = () => { code.textContent = code.textContent.startsWith('•') ? value : '••••••••••'; };
      if (secret) { code.style.cursor = 'pointer'; code.title = 'Tocca per vedere'; code.addEventListener('click', mostraNascondi); }
      l.append(`${label}: `, code);
      const btns = document.createElement('div');
      btns.className = 'btns';
      if (secret) {
        const eye = document.createElement('button'); eye.type = 'button'; eye.textContent = '👁';
        eye.title = 'Mostra / nascondi';
        eye.onclick = mostraNascondi;
        btns.appendChild(eye);
      }
      const cp = document.createElement('button'); cp.type = 'button'; cp.textContent = '📋';
      cp.title = 'Copia';
      cp.onclick = () => copyText(value, cp);
      btns.appendChild(cp);
      // ✏ Modifica: per esempio la password cambiata sul sito. Si salva nella cronologia, e la
      // prossima compilazione su quel sito usa quella nuova.
      if (campo) {
        const ed = document.createElement('button'); ed.type = 'button'; ed.textContent = '✏';
        ed.title = 'Modifica';
        ed.onclick = () => modificaVoce(e, campo, label, value, l, btns);
        btns.appendChild(ed);
      }
      div.append(l, btns);
    };
    if (e.nickname) mkRow('Nick', e.nickname, false, 'nickname');
    if (e.password) mkRow('Pwd', e.password, true, 'password');
    if (e.email) mkRow('Email', e.email, false, 'email');
    // Domande segrete: possono essere più d'una, per esempio "che squadra tifi"
    (e.domande || []).forEach((d, i) => {
      const etichetta = d.domanda ? d.domanda.replace(/\s+/g, ' ').slice(0, 28) : `Risposta ${i + 1}`;
      mkRow(etichetta, d.risposta || '', false);
    });

    const del = document.createElement('button');
    del.type = 'button'; del.className = 'del'; del.textContent = '✕ elimina';
    del.style.cssText = 'grid-column:1/-1;justify-self:end;background:none;padding:0;font-size:11px;font-weight:500';
    del.onclick = async () => {
      const res = await chrome.storage.local.get(HISTORY_KEY);
      const cur = (res[HISTORY_KEY] || []).filter((x) => x.id !== e.id);
      await chrome.storage.local.set({ [HISTORY_KEY]: cur });
      renderHistory(cur);
    };
    div.appendChild(del);
    box.appendChild(div);
  });
}

/** Modifica in linea di un dato della cronologia (nick, password, email) di una registrazione. */
function modificaVoce(voce, campo, label, valore, riga, btns) {
  const input = document.createElement('input');
  input.type = 'text';
  input.value = valore;
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.style.cssText = 'width:100%;box-sizing:border-box;font:13px ui-monospace,Menlo,monospace;padding:6px 8px;margin-top:2px';
  const salva = document.createElement('button'); salva.type = 'button'; salva.textContent = '✓ Salva';
  const annulla = document.createElement('button'); annulla.type = 'button'; annulla.textContent = 'Annulla';
  riga.replaceChildren(`${label}: `, input);
  btns.replaceChildren(salva, annulla);
  input.focus(); input.select();
  annulla.onclick = async () => renderHistory((await chrome.storage.local.get(HISTORY_KEY))[HISTORY_KEY] || []);
  const conferma = async () => {
    const nuovo = input.value.trim();
    if (!nuovo) { input.focus(); return; }
    const res = await chrome.storage.local.get(HISTORY_KEY);
    const lista = res[HISTORY_KEY] || [];
    const i = lista.findIndex((x) => (voce.id ? x.id === voce.id : (x.host === voce.host && x.date === voce.date)));
    if (i < 0) { showStatus('Registrazione non trovata', 'err'); return; }
    lista[i] = { ...lista[i], [campo]: nuovo, modificato: new Date().toISOString() };
    await chrome.storage.local.set({ [HISTORY_KEY]: lista });
    renderHistory(lista);
    showStatus(campo === 'password' ? '✔ Password aggiornata' : '✔ Salvato', 'ok');
  };
  salva.onclick = conferma;
  input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); conferma(); } if (ev.key === 'Escape') annulla.onclick(); });
}

async function exportCsv() {
  const res = await chrome.storage.local.get(HISTORY_KEY);
  const list = res[HISTORY_KEY] || [];
  if (!list.length) return showStatus('Cronologia vuota', 'err');
  const esc = (s) => `"${String(s ?? '').replace(/"/g, '""')}"`;
  const rows = [['data', 'sito', 'url', 'nickname', 'password', 'email'].join(';')]
    .concat(list.map((e) => [fmtDate(e.date), e.host, e.url, e.nickname, e.password, e.email].map(esc).join(';')));
  try {
    salvaFile(`registrazioni-${new Date().toISOString().slice(0, 10)}.csv`, 'text/csv', '\ufeff' + rows.join('\r\n'));
    showStatus(`CSV pronto: ${list.length} registrazioni ✔`);
  } catch (e) { showStatus('Esportazione non riuscita: ' + (e.message || e), 'err'); }
}

async function clearHistory() {
  if (!confirm('Eliminare tutte le credenziali salvate? Assicurati di averle esportate.')) return;
  await chrome.storage.local.remove(HISTORY_KEY);
  renderHistory([]);
}

// Aggiorna la lista in tempo reale quando il content script salva una nuova registrazione
// Nell'app Android chrome.* può arrivare un attimo dopo questo script: si aspetta, altrimenti un
// errore qui bloccherebbe tutto il resto del file (salvataggio automatico compreso).
(async () => {
  if (!(await attendiStorage())) return;
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[HISTORY_KEY]) renderHistory(changes[HISTORY_KEY].newValue || []);
  });

  // Avviso subito, mentre si scrivono le date del documento
  ['dataRilascio', 'dataScadenza', 'tipoDocumento', 'giornoNascita', 'meseNascita'].forEach((id) => {
    const el = $(id);
    if (el) el.addEventListener('change', () => { const avviso = controllaDateDocumento(readForm()); if (avviso) showStatus(avviso, 'err'); });
  });
})();

async function save(e) {
  e.preventDefault();
  const data = readForm();
  await chrome.storage.local.set({ [STORAGE_KEY]: data });
  writeForm(data); // riflette le normalizzazioni (es. mese testo)
  const avviso = controllaDateDocumento(data);
  showStatus(avviso ? 'Dati salvati ✔ — ' + avviso : 'Dati salvati ✔', avviso ? 'err' : undefined);
}

async function clearAll() {
  if (!confirm('Cancellare tutti i dati salvati?')) return;
  await chrome.storage.local.remove(STORAGE_KEY);
  writeForm({});
  showStatus('Dati cancellati', 'ok');
}

/** Invia il comando di compilazione al content script della scheda attiva (e a tutti i suoi frame). */
async function fillActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return showStatus('Nessuna scheda attiva', 'err');
  try {
    const res = await chrome.runtime.sendMessage({ type: 'RUN_ALL', tabId: tab.id });
    const n = res?.filled ?? 0;
    showStatus(n ? `Compilati ${n} campi ✔` : 'Nessun campo riconosciuto', n ? 'ok' : 'err');
  } catch (err) {
    // Tipico quando la pagina è stata aperta prima dell'installazione o è una pagina interna del browser
    showStatus('Ricarica la pagina e riprova (script non attivo)', 'err');
  }
}

/* ------------------------------------------------------------------ */
/*  Immagini del documento (fronte/retro) → chrome.storage.local        */
/* ------------------------------------------------------------------ */

const DOCS_KEY = 'autofillDocs';
const MAX_DOC_BYTES = 5 * 1024 * 1024;

function readAsDataURL(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = reject;
    r.readAsDataURL(file);
  });
}

/**
 * Le foto fatte col telefono pesano 3-8 MB: troppo per l'archivio e spesso rifiutate dai siti,
 * che quasi sempre accettano al massimo 2-4 MB. Le rimpiccioliamo mantenendo la leggibilità
 * (lato lungo 1600 px, JPEG di buona qualità): una carta d'identità resta perfettamente leggibile.
 */
const DOC_LATO_MAX = 1600;
async function comprimiImmagine(file) {
  if (!/^image\//.test(file.type || '')) return null;      // PDF e altro restano com'è
  const dataUrl = await readAsDataURL(file);
  if (file.size < 400 * 1024) return { dataUrl, type: file.type, size: file.size, name: file.name };
  try {
    const img = await new Promise((res, rej) => {
      const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = dataUrl;
    });
    const scala = Math.min(1, DOC_LATO_MAX / Math.max(img.width, img.height));
    const w = Math.round(img.width * scala), h = Math.round(img.height * scala);
    const cv = document.createElement('canvas');
    cv.width = w; cv.height = h;
    cv.getContext('2d').drawImage(img, 0, 0, w, h);
    let out = cv.toDataURL('image/jpeg', 0.85);
    if (out.length > 2.5 * 1024 * 1024) out = cv.toDataURL('image/jpeg', 0.7);
    const nome = (file.name || 'documento').replace(/\.[^.]+$/, '') + '.jpg';
    return { dataUrl: out, type: 'image/jpeg', size: Math.round(out.length * 0.75), name: nome };
  } catch (_) {
    return { dataUrl, type: file.type, size: file.size, name: file.name };
  }
}

function renderDocInfo(side, doc) {
  const box = $(side === 'fronte' ? 'docFronteInfo' : 'docRetroInfo');
  box.innerHTML = '';
  if (!doc) return;
  if (doc.type.startsWith('image/')) {
    const img = document.createElement('img'); img.src = doc.dataUrl; box.appendChild(img);
  }
  const txt = document.createElement('span');
  txt.textContent = `${doc.name} (${Math.round(doc.size / 1024)} KB)`;
  const rm = document.createElement('button'); rm.type = 'button'; rm.textContent = '✕';
  rm.onclick = async () => {
    const res = await chrome.storage.local.get(DOCS_KEY);
    const docs = res[DOCS_KEY] || {};
    delete docs[side];
    await chrome.storage.local.set({ [DOCS_KEY]: docs });
    renderDocInfo(side, null);
  };
  box.append(txt, rm);
}

async function onDocChosen(side, input) {
  const file = input.files?.[0];
  if (!file) return;
  const etichetta = side === 'fronte' ? 'Fronte' : 'Retro';
  showStatus(`${etichetta}: sto salvando…`);
  try {
    const ridotto = await comprimiImmagine(file);
    const doc = ridotto || {
      name: file.name, type: file.type || 'application/octet-stream',
      size: file.size, dataUrl: await readAsDataURL(file)
    };
    if (doc.dataUrl.length > MAX_DOC_BYTES) {
      showStatus('File troppo grande anche dopo la riduzione (max 5 MB)', 'err');
      input.value = ''; return;
    }
    const res = await chrome.storage.local.get(DOCS_KEY);
    const docs = res[DOCS_KEY] || {};
    docs[side] = doc;
    await chrome.storage.local.set({ [DOCS_KEY]: docs });
    // Rilettura di controllo: sul telefono il salvataggio passa dal ponte nativo e può fallire in silenzio
    const verifica = await chrome.storage.local.get(DOCS_KEY);
    if (!verifica[DOCS_KEY] || !verifica[DOCS_KEY][side]) {
      showStatus('Salvataggio non riuscito: immagine troppo pesante', 'err');
      return;
    }
    renderDocInfo(side, doc);
    showStatus(`${etichetta} salvato ✔ (${Math.round(doc.size / 1024)} KB)`);
  } catch (e) {
    showStatus('Errore nel salvataggio: ' + (e && e.message ? e.message : e), 'err');
  } finally {
    input.value = '';
  }
}

async function loadDocs() {
  if (!(await attendiStorage())) return;   // nell'app chrome.* può arrivare un attimo dopo
  const res = await chrome.storage.local.get(DOCS_KEY);
  const docs = res[DOCS_KEY] || {};
  renderDocInfo('fronte', docs.fronte);
  renderDocInfo('retro', docs.retro);
}

$('docFronte').addEventListener('change', (e) => onDocChosen('fronte', e.target));
$('docRetro').addEventListener('change', (e) => onDocChosen('retro', e.target));

/* ------------------------------------------------------------------ */
/*  Importa dalla pagina: legge i campi già compilati e li salva        */
/* ------------------------------------------------------------------ */

async function importFromPage() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return showStatus('Nessuna scheda attiva', 'err');
  try {
    const res = await chrome.runtime.sendMessage({ type: 'SCRAPE_ALL', tabId: tab.id });
    const found = res?.data || {};
    const keys = Object.keys(found).filter((k) => found[k]);
    if (!keys.length) return showStatus('Nessun campo compilato riconosciuto nella pagina', 'err');
    // Unisce con il profilo corrente: i valori letti dalla pagina sovrascrivono solo i campi non vuoti
    const current = readForm();
    for (const k of keys) if (k in current && k !== 'documenti') current[k] = found[k];
    // Documenti: si aggiungono quelli nuovi (stesso numero = aggiornato), attivo quello che scade più tardi
    const letti = found.__documenti || (found.numeroDocumento ? [Object.fromEntries(CAMPI_DOC.map((k) => [k, found[k] || '']))] : []);
    for (const n of letti) {
      const uguale = DOCUMENTI.find((d) => d.numeroDocumento && d.numeroDocumento === n.numeroDocumento);
      if (uguale) Object.assign(uguale, Object.fromEntries(Object.entries(n).filter(([, v]) => v)));
      else if (DOCUMENTI.length === 1 && !DOCUMENTI[0].numeroDocumento) Object.assign(DOCUMENTI[0], n);
      else DOCUMENTI.push({ id: nuovoIdDoc(), ...n });
    }
    if (found.numeroDocumento) {
      const i = DOCUMENTI.findIndex((d) => d.numeroDocumento === found.numeroDocumento);
      if (i >= 0 && i !== DOC_ATTIVO) {
        // le foto restano col documento a cui appartengono
        await scambiaFoto(DOCUMENTI[DOC_ATTIVO].id, DOCUMENTI[i].id);
        DOC_ATTIVO = i;
      }
    }
    current.documenti = DOCUMENTI; current.documentoAttivo = DOC_ATTIVO;
    const normalized = Object.assign(current, readFormNormalize(current));
    await chrome.storage.local.set({ [STORAGE_KEY]: normalized });
    writeForm(normalized);
    showStatus(`Importati ${keys.length} campi${letti.length > 1 ? ` e ${letti.length} documenti` : ''} e salvati ✔`);
    if (typeof loadDocs === 'function') await loadDocs();
  } catch (err) {
    showStatus('Ricarica la pagina e riprova (script non attivo)', 'err');
  }
}

/** Riapplica le normalizzazioni di readForm() a un oggetto già composto. */
function readFormNormalize(data) {
  writeForm(data);
  return readForm();
}

$('import').addEventListener('click', importFromPage);

/* ------------------------------------------------------------------ */
/*  Esporta / importa TUTTO (profilo, immagini documento, cronologia)   */
/*  Serve per spostare l'estensione in un'altra cartella/PC senza       */
/*  perdere i dati (l'ID dell'estensione dipende dal percorso).         */
/* ------------------------------------------------------------------ */

async function exportAll() {
  const all = await chrome.storage.local.get([STORAGE_KEY, DOCS_KEY, HISTORY_KEY]);
  try {
    salvaFile(`compila-registrazione-backup-${new Date().toISOString().slice(0, 10)}.json`, 'application/json',
      JSON.stringify({ version: 1, exportedAt: new Date().toISOString(), ...all }, null, 2));
    showStatus('Backup esportato ✔');
  } catch (e) { showStatus('Esportazione non riuscita: ' + (e.message || e), 'err'); }
}

async function importAll(file) {
  try {
    const data = JSON.parse(await file.text());
    const toSet = {};
    if (data[STORAGE_KEY]) toSet[STORAGE_KEY] = data[STORAGE_KEY];
    if (data[DOCS_KEY]) toSet[DOCS_KEY] = data[DOCS_KEY];
    if (data[HISTORY_KEY]) {
      // unisce la cronologia senza duplicati
      const cur = (await chrome.storage.local.get(HISTORY_KEY))[HISTORY_KEY] || [];
      const ids = new Set(cur.map((e) => e.id));
      toSet[HISTORY_KEY] = cur.concat(data[HISTORY_KEY].filter((e) => !ids.has(e.id)));
    }
    if (!Object.keys(toSet).length) return showStatus('File non riconosciuto', 'err');
    await chrome.storage.local.set(toSet);
    await load(); await loadDocs();
    showStatus('Backup importato ✔');
  } catch (e) {
    showStatus('Import fallito: ' + e.message, 'err');
  }
}

/**
 * Trasferimento senza file: utile sul telefono (app Android) e quando il download
 * del browser non è comodo. "Copia" mette tutto negli appunti, "Incolla" lo rilegge.
 */
async function copyAllToClipboard() {
  const all = await chrome.storage.local.get([STORAGE_KEY, DOCS_KEY, HISTORY_KEY]);
  const text = JSON.stringify({ version: 1, exportedAt: new Date().toISOString(), ...all });
  try {
    await navigator.clipboard.writeText(text);
    showStatus('Dati copiati negli appunti ✔');
  } catch (e) {
    // Alcuni contesti (WebView senza permesso) non danno accesso agli appunti: mostra il testo
    showPasteBox(text, true);
  }
}

/** Riquadro per incollare (o copiare a mano) il JSON del profilo. */
function showPasteBox(prefill = '', readOnly = false) {
  const old = document.getElementById('pasteBox');
  if (old) old.remove();
  const box = document.createElement('div');
  box.id = 'pasteBox';
  box.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;z-index:9999;padding:12px';
  const piccolo = window.innerWidth <= 640 || document.documentElement.classList.contains('mobile');
  box.innerHTML = `<div style="background:var(--card);border:1px solid var(--border);border-radius:10px;padding:12px;width:100%;max-width:420px">
      <div style="font-size:13px;margin-bottom:6px">${readOnly ? 'Copia questo testo e incollalo sull\'altro dispositivo:' : 'Incolla qui il testo copiato dall\'altro dispositivo:'}</div>
      <textarea id="pasteArea" style="width:100%;height:${piccolo ? '40vh' : '160px'};font-family:monospace;font-size:${piccolo ? '14px' : '11px'}"></textarea>
      <div style="display:flex;gap:8px;margin-top:8px;justify-content:flex-end">
        <button type="button" id="pasteCancel" class="secondary">Chiudi</button>
        ${readOnly ? '' : '<button type="button" id="pasteOk">Importa</button>'}
      </div>
    </div>`;
  document.body.appendChild(box);
  const area = document.getElementById('pasteArea');
  area.value = prefill;
  area.readOnly = readOnly;
  area.focus();
  if (readOnly) area.select();
  document.getElementById('pasteCancel').onclick = () => box.remove();
  const ok = document.getElementById('pasteOk');
  if (ok) ok.onclick = async () => {
    const text = area.value.trim();
    box.remove();
    if (!text) return;
    await importAll(new Blob([text], { type: 'application/json' }));
  };
}

$('copyProfile').addEventListener('click', copyAllToClipboard);
$('pasteProfile').addEventListener('click', () => showPasteBox());
$('exportProfile').addEventListener('click', exportAll);
$('importProfile').addEventListener('click', () => $('importFile').click());
$('importFile').addEventListener('change', (e) => { if (e.target.files[0]) importAll(e.target.files[0]); e.target.value = ''; });

/* ------------------------------------------------------------------ */
/*  Salvataggio automatico: ogni modifica viene memorizzata da sola     */
/*  (il pulsante "Salva dati" resta per salvare e normalizzare subito)  */
/* ------------------------------------------------------------------ */

let autosaveTimer = null;
let autosavePending = false;

function markSaved() {
  const el = $('autosaveMark');
  if (!el) return;
  el.textContent = '✓ salvato';
  el.style.opacity = '1';
  clearTimeout(markSaved._t);
  markSaved._t = setTimeout(() => { el.style.opacity = '0'; }, 1500);
}

async function autosave() {
  autosavePending = false;
  if (!caricato) { scheduleAutosave(); return; }   // mai sovrascrivere il profilo prima di averlo letto: riprova tra poco
  const data = readForm();               // normalizza (maiuscole, 0 davanti, mese a testo)
  try {
    await chrome.storage.local.set({ [STORAGE_KEY]: data });
  } catch (e) {
    autosavePending = true;               // ritenta al prossimo tasto o all'uscita
    showStatus('⚠ Salvataggio non riuscito, riprovo', 'err');
    return;
  }
  // il mese a testo si aggiorna da solo, ma senza toccare il campo che stai scrivendo
  const active = document.activeElement;
  if (active !== $('meseNascitaTesto') && data.meseNascitaTesto && !$('meseNascitaTesto').value) {
    $('meseNascitaTesto').value = data.meseNascitaTesto;
  }
  markSaved();
}

function scheduleAutosave() {
  autosavePending = true;
  clearTimeout(autosaveTimer);
  autosaveTimer = setTimeout(autosave, 500); // mezzo secondo dopo l'ultimo tasto
}

for (const key of [...FIELDS, ...CHECKBOXES]) {
  const el = $(key);
  if (!el) continue;
  el.addEventListener('input', scheduleAutosave);
  el.addEventListener('change', scheduleAutosave);
  // uscendo dal campo, mostra il valore già normalizzato (es. "5" → "05")
  el.addEventListener('blur', () => {
    const data = readForm();
    if (data[key] !== undefined && el.type !== 'checkbox' && el.value !== data[key]) el.value = data[key];
    scheduleAutosave();
  });
}

// se chiudi il popup entro mezzo secondo, salva comunque
window.addEventListener('blur', () => { if (autosavePending) autosave(); });
document.addEventListener('visibilitychange', () => { if (document.hidden && autosavePending) autosave(); });

$('profileForm').addEventListener('submit', save);
$('fill').addEventListener('click', fillActiveTab);
$('clear').addEventListener('click', clearAll);
$('exportCsv').addEventListener('click', exportCsv);
$('clearHistory').addEventListener('click', clearHistory);

// Auto-aggiorna il mese a testo quando si digita il mese numerico
$('meseNascita').addEventListener('input', () => {
  const m = parseInt($('meseNascita').value, 10);
  if (m >= 1 && m <= 12) $('meseNascitaTesto').value = MESI[m - 1];
});

load();
loadDocs();

/* ------------------------------------------------------------------ */
/*  App (telefono): sezioni a scheda che si aprono e chiudono, icone,   */
/*  contatore dei campi compilati e barra rapida per saltare in giro.   */
/* ------------------------------------------------------------------ */
(function sezioniMobile() {
  if (!document.documentElement.classList.contains('mobile')) return;
  const ICONE = [
    [/bettools|da registrare/i, '📋'], [/anagrafica/i, '👤'], [/nascita/i, '🎂'], [/residenza/i, '🏠'],
    [/documento d/i, '🪪'], [/contatti/i, '📞'], [/immagini/i, '📷'], [/credenziali/i, '🔑'], [/registrazioni salvate/i, '🗂️']
  ];
  const BREVI = [
    [/bettools|da registrare/i, 'BetTools'], [/anagrafica/i, 'Anagrafica'], [/nascita/i, 'Nascita'], [/residenza/i, 'Residenza'],
    [/documento d/i, 'Documento'], [/contatti/i, 'Contatti e opzioni'], [/immagini/i, 'Foto'], [/credenziali/i, 'Credenziali'], [/registrazioni salvate/i, 'Storico']
  ];
  const trova = (lista, t) => (lista.find(([rx]) => rx.test(t)) || [null, ''])[1];
  const sezioni = [...document.querySelectorAll('fieldset')].filter((f) => f.querySelector(':scope > legend'));
  if (!sezioni.length) return;

  const css = document.createElement('style');
  css.textContent = `
    .cr-rapida { position: sticky; top: 0; z-index: 50; display: flex; gap: 8px; overflow-x: auto; padding: 10px 2px;
      margin: 0 -12px 10px; padding-left: 12px; padding-right: 12px; background: rgba(243,244,250,.96);
      backdrop-filter: blur(6px); scrollbar-width: none; }
    .cr-rapida::-webkit-scrollbar { display: none; }
    .cr-rapida button { flex: 0 0 auto !important; min-height: 36px !important; padding: 6px 12px !important;
      border-radius: 999px !important; font-size: 13px !important; background: #fff; color: #312E81;
      border: 1px solid #E0E3F5; box-shadow: 0 1px 2px rgba(22,26,43,.06); white-space: nowrap; }
    .cr-rapida button.cr-ok { border-color: #A7F3D0; }
    fieldset.cr-sez > legend { display: flex; align-items: center; gap: 8px; width: 100%; cursor: pointer;
      font-size: 16px; font-weight: 700; padding: 2px 0; user-select: none; }
    fieldset.cr-sez > legend .cr-ico { font-size: 20px; }
    fieldset.cr-sez > legend .cr-conta { margin-left: auto; font-size: 12px; font-weight: 600; padding: 3px 9px;
      border-radius: 999px; background: #EEF0FF; color: #4338CA; }
    fieldset.cr-sez > legend .cr-conta.cr-ok { background: #DCFCE7; color: #166534; }
    fieldset.cr-sez > legend .cr-freccia { transition: transform .2s; color: #6B7088; font-size: 14px; }
    fieldset.cr-sez.cr-chiusa > legend .cr-freccia { transform: rotate(-90deg); }
    fieldset.cr-sez.cr-chiusa > :not(legend) { display: none !important; }
    fieldset.cr-sez.cr-chiusa { padding-bottom: 10px !important; }
    fieldset.cr-sez { scroll-margin-top: 64px; transition: box-shadow .2s; }
    fieldset.cr-sez.cr-lampo { box-shadow: 0 0 0 3px rgba(79,70,229,.35); }
    .docscelta { flex-wrap: nowrap !important; }
    .docscelta select { flex: 1 1 auto !important; min-width: 0 !important; }
    .docscelta button { flex: 0 0 52px !important; min-width: 52px !important; padding: 0 !important; font-size: 18px !important; }
  `;
  document.head.appendChild(css);

  const barra = document.createElement('div');
  barra.className = 'cr-rapida';
  const hero = document.querySelector('.cr-hero');
  (hero ? hero.after.bind(hero) : (n) => document.body.prepend(n))(barra);

  const campiDi = (f) => [...f.querySelectorAll('input, select, textarea')].filter((el) =>
    !['hidden', 'file', 'checkbox', 'radio', 'button', 'submit'].includes(el.type) && !el.closest('.solo-app') && el.id !== 'docScelta' && !el.closest('#pasteBox'));

  sezioni.forEach((f, i) => {
    const legend = f.querySelector(':scope > legend');
    const testo = legend.textContent.trim();
    f.classList.add('cr-sez');
    if (!f.id) f.id = 'cr-sez-' + i;
    legend.innerHTML = '';
    const ico = document.createElement('span'); ico.className = 'cr-ico'; ico.textContent = trova(ICONE, testo) || '•';
    const tit = document.createElement('span'); tit.textContent = testo;
    const conta = document.createElement('span'); conta.className = 'cr-conta';
    const freccia = document.createElement('span'); freccia.className = 'cr-freccia'; freccia.textContent = '▾';
    legend.append(ico, tit, conta, freccia);
    // aperte all'inizio: solo le prime sezioni dei dati; le altre si aprono toccandole
    if (!/anagrafica|bettools|da registrare/i.test(testo)) f.classList.add('cr-chiusa');
    legend.addEventListener('click', () => f.classList.toggle('cr-chiusa'));

    const chip = document.createElement('button');
    chip.type = 'button';
    chip.textContent = `${trova(ICONE, testo) || ''} ${trova(BREVI, testo) || testo}`.trim();
    chip.addEventListener('click', () => {
      f.classList.remove('cr-chiusa');
      f.scrollIntoView({ behavior: 'smooth', block: 'start' });
      f.classList.add('cr-lampo'); setTimeout(() => f.classList.remove('cr-lampo'), 900);
    });
    barra.appendChild(chip);
    f.__crConta = conta; f.__crChip = chip;
  });

  function aggiornaConteggi() {
    for (const f of sezioni) {
      const campi = campiDi(f);
      if (!campi.length) { f.__crConta.style.display = 'none'; continue; }
      const pieni = campi.filter((el) => String(el.value || '').trim()).length;
      f.__crConta.textContent = pieni === campi.length ? '✓ completo' : `${pieni}/${campi.length}`;
      f.__crConta.classList.toggle('cr-ok', pieni === campi.length);
      f.__crChip.classList.toggle('cr-ok', pieni === campi.length);
    }
  }
  document.addEventListener('input', aggiornaConteggi, true);
  document.addEventListener('change', aggiornaConteggi, true);
  // i dati arrivano dall'archivio un attimo dopo: si ricontano qualche volta
  [300, 1000, 2500].forEach((ms) => setTimeout(aggiornaConteggi, ms));
})();
