/*
 * "Da registrare" — collegamento a BetTools (sola lettura).
 *
 * Con una chiave API personale (permesso «Lettura») legge da https://bettools.it/api/v1:
 *   /identities  → le persone
 *   /accounts    → i conti che ognuna ha già (anche chiusi o archiviati: lì non ci si può
 *                  registrare di nuovo)
 *   /bookmakers  → il catalogo dei siti
 * e mostra, per la persona scelta, i bookmaker che le mancano, ognuno con il link diretto
 * alla pagina di registrazione.
 *
 * La chiave resta solo su questo dispositivo (chiave "betToolsToken" dello storage, fuori
 * dal profilo: non finisce nelle esportazioni JSON) e viene inviata solo a bettools.it.
 */
(() => {
  const API = 'https://bettools.it/api/v1';
  const K_TOKEN = 'betToolsToken';
  const K_CACHE = 'betToolsCache';
  const K_PERSONA = 'betToolsPersona';

  // Pagina di registrazione per slug del catalogo BetTools (dove la conosciamo; se no, la home:
  // il motore trova da solo il pulsante "Registrati").
  const REG = {
    '888': 'https://www.888sport.it',
    admiralbet: 'https://www.admiralbet.it',
    bet365: 'https://www.bet365.it',
    'betfair-exchange': 'https://www.betfair.it',
    betflag: 'https://www.betflag.it/registrati.aspx',
    betitaly: 'https://www.betitaly.it',
    betpassion: 'https://www.betpassion.it/registrazione',
    betpoint: 'https://www.betpoint.it/Pagine/Registrazione.aspx?r=rm',
    betsson: 'https://www.betsson.it',
    betwin360: 'https://www.betwin360.it/account/registration',
    bgame: 'https://www.bgame.it/signup',
    bwin: 'https://www.bwin.it/it/myaccount/register',
    casinosanremo: 'https://www.casinodisanremo.it/signup',
    casinoveneziaonline: 'https://www.casinoveneziaonline.it/registrati',
    daznbet: 'https://www.daznbet.it',
    domusbet: 'https://www.domusbet.it/signup',
    eplay24: 'https://www.eplay24.it/account/registration',
    eurobet: 'https://www.eurobet.it',   // «Registrati» apre una finestra dalla home
    fastbet: 'https://www.fastbet.it',
    gioca7: 'https://www.gioca7.it/signup',
    giochi24: 'https://www.giochi24.com',
    giocodigitale: 'https://www.giocodigitale.it/it/myaccount/register',
    goldbet: 'https://www.goldbet.it/area-personale/registrati/codice-fiscale',
    leovegas: 'https://www.leovegas.it',
    lottomatica: 'https://www.lottomatica.it/area-personale/registrati/codice-fiscale',
    marathonbet: 'https://www.marathonbet.it',
    mylotteriesplay: 'https://www.mylotteriesplay.it',
    netbet: 'https://www.netbet.it',
    netwin: 'https://www.netwin.it',
    perlaplay: 'https://www.perlaplay.it/signup',
    planetwin365: 'https://www.planetwin365.it/area-personale/registrati/codice-fiscale',
    pokerstars: 'https://www.pokerstars.it',
    quigioco: 'https://www.quigioco.it',
    snai: 'https://areaprivata.snai.it/registrazioneJwt/',
    sisal: 'https://areaprivata.sisal.it/registrazioneJwt/',
    sportbet: 'https://www.sportbet.it/signup',
    sportium: 'https://www.sportium.it/account/registration',
    stake: 'https://stake.it',
    stanleybet: 'https://www.stanleybet.it',
    starcasino: 'https://www.starcasino.it',
    starvegas: 'https://www.starvegas.it',
    staryes: 'https://www.staryes.it/signup',
    sunbet: 'https://www.sunbet.it',
    tombola: 'https://www.tombola.it',
    totosi: 'https://www.totosi.it',
    vincitu: 'https://www.vincitu.it',
    williamhill: 'https://www.williamhill.it',
    winamax: 'https://www.winamax.it',
    winbet: 'https://www.winbet.it',
    zonagioco: 'https://www.zonagioco.it'
  };

  const $ = (id) => document.getElementById(id);
  if (!$('btLista')) return;
  const st = chrome.storage.local;

  /** Le risposte possono essere un array o un oggetto che lo contiene ({data:[…]}). */
  const lista = (j) => Array.isArray(j) ? j
    : (j && (j.data || j.items || j.results || j.identities || j.accounts || j.bookmakers)) || (j && Object.values(j).find(Array.isArray)) || [];

  async function chiamaUna(token, url) {
    let r;
    try {
      r = await fetch(url, { headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' } });
    } catch (_) { throw new Error('BetTools non raggiungibile: controlla la connessione'); }
    if (r.status === 401 || r.status === 403) throw new Error('Chiave API non valida o scaduta: creane una nuova su BetTools');
    if (r.status === 429) throw new Error('Troppe richieste a BetTools: riprova tra un minuto');
    if (!r.ok) throw new Error(`BetTools ha risposto con errore ${r.status}`);
    return r.json();
  }

  /** Indirizzo della pagina successiva, se la risposta è divisa in pagine (cursore, numero o offset). */
  function paginaDopo(url, j, letti, pagina) {
    if (!j || Array.isArray(j)) return null;
    const m = j.meta || j.pagination || {};
    const conParam = (k, v) => { const u = new URL(url); u.searchParams.set(k, v); return u.toString(); };
    const prossimo = j.next || (j.links && j.links.next) || m.next;
    if (typeof prossimo === 'string' && prossimo) return /^https?:/.test(prossimo) ? prossimo : new URL(prossimo, API + '/').toString();
    const cursore = j.nextCursor || j.next_cursor || m.nextCursor || m.next_cursor || (j.cursor && j.cursor.next);
    if (cursore) return conParam('cursor', cursore);
    const piu = j.hasMore ?? j.has_more ?? m.hasMore ?? m.has_more;
    const totale = j.total ?? j.totalCount ?? m.total ?? m.totalCount;
    if (piu === true || (typeof totale === 'number' && totale > letti)) {
      if ('offset' in j || 'offset' in m) return conParam('offset', letti);
      return conParam('page', (j.page || m.page || pagina) + 1);
    }
    return null;
  }

  /** Tutti gli elementi, anche se BetTools li manda a pagine (prima si leggeva solo la prima). */
  async function chiama(token, percorso) {
    let url = API + percorso;
    let j = await chiamaUna(token, url);
    const tutti = [...lista(j)];
    const visti = new Set(tutti.map((x) => x && x.id));
    for (let pagina = 1; pagina < 60; pagina++) {
      const dopo = paginaDopo(url, j, tutti.length, pagina);
      if (!dopo) break;
      url = dopo;
      j = await chiamaUna(token, url);
      const nuovi = lista(j).filter((x) => !(x && x.id && visti.has(x.id)));
      if (!nuovi.length) break;
      nuovi.forEach((x) => { tutti.push(x); visti.add(x && x.id); });
    }
    return tutti;
  }

  /** Conto chiuso, archiviato o limitato (stato, limitazioni o tag «chiuso»/«limitato»/«bannato»). */
  function bloccoDi(c) {
    const tag = (c.tags || []).map((t) => (typeof t === 'string' ? t : (t && (t.name || t.label)) || '')).join(' ').toLowerCase();
    const lim = (c.restrictions || []).map((r) => ({ sports: 'sport', bonus: 'bonus', casino: 'casinò' }[r] || r));
    if (c.status === 'closed' || c.closedAt || /chius|bann/.test(tag)) return { tipo: 'chiuso', testo: 'chiuso' };
    if (c.archivedAt || c.status === 'archived') return { tipo: 'chiuso', testo: 'archiviato' };
    if (lim.length || /limit/.test(tag) || (c.status && c.status !== 'active')) return { tipo: 'limitato', testo: 'limitato' + (lim.length ? ': ' + lim.join(', ') : '') };
    return null;
  }

  /** Persona → bookmaker che le mancano. */
  function calcola(persone, conti, catalogo) {
    const siti = catalogo.filter((b) => {
      const tipi = b.kinds || [];
      if (b.custom) return false;                                  // bookmaker inventati dall'utente
      if (b.active === false) return false;
      if (b.aamsStatus && b.aamsStatus !== 'active') return false;  // concessione ADM non attiva
      if (tipi.length && tipi.every((k) => k === 'exchange')) return false;  // solo exchange (Orbit…)
      return true;
    }).sort((a, b) => a.name.localeCompare(b.name, 'it'));
    const ha = new Map();
    const bloccati = new Map();   // persona → conti chiusi/limitati (già registrata: non va rifatta)
    const perId = new Map(catalogo.map((b) => [b.id, b]));
    for (const c of conti) {
      const id = c.identityId || (c.identity && c.identity.id);
      const bk = c.bookmakerId || (c.bookmaker && c.bookmaker.id);
      if (!id || !bk) continue;
      if (!ha.has(id)) ha.set(id, new Set());
      ha.get(id).add(bk);
      const b = bloccoDi(c);
      if (b) {
        if (!bloccati.has(id)) bloccati.set(id, []);
        const cat = perId.get(bk) || {};
        bloccati.get(id).push({ nome: c.bookmakerName || cat.name || c.displayName || 'Bookmaker', slug: cat.slug, url: REG[cat.slug] || null, ...b });
      }
    }
    return persone
      .filter((p) => p.status !== 'archived' && !p.archivedAt)
      .map((p) => {
        const gia = ha.get(p.id) || new Set();
        return {
          id: p.id,
          nome: p.label || p.name || 'Senza nome',
          mancano: siti.filter((b) => !gia.has(b.id)).map((b) => ({ nome: b.name, slug: b.slug, url: REG[b.slug] || null })),
          bloccati: (bloccati.get(p.id) || []).sort((a, b) => a.tipo.localeCompare(b.tipo) || a.nome.localeCompare(b.nome, 'it'))
        };
      });
  }

  function apri(url) {
    try { if (typeof CRBridge !== 'undefined' && CRBridge.apriSito) { CRBridge.apriSito(url); return; } } catch (_) {}
    try { chrome.tabs.create({ url }); } catch (_) { window.open(url, '_blank'); }
  }

  function stato(msg, errore) {
    const p = document.createElement('p');
    p.className = 'hint' + (errore ? ' bt-errore' : '');
    p.textContent = msg;
    $('btLista').replaceChildren(p);
  }

  let dati = null;

  function mostra() {
    if (!dati) return;
    const sel = $('btPersona');
    const scelta = sel.value;
    const p = dati.persone.find((x) => x.id === scelta) || dati.persone[0];
    if (!p) { stato('Nessuna persona su BetTools.'); return; }
    const box = $('btLista');
    box.replaceChildren();
    const bloccati = p.bloccati || [];
    const chiusi = bloccati.filter((b) => b.tipo === 'chiuso');
    const limitati = bloccati.filter((b) => b.tipo !== 'chiuso');
    if (!p.mancano.length && !bloccati.length) { stato(`✅ ${p.nome} è registrato su tutti i bookmaker del catalogo.`); return; }
    // Da registrare: quelli che mancano, poi quelli con il conto chiuso o limitato (si possono
    // rifare), segnati con ⛔ / ⚠️
    const riga = (b, blocco) => {
      const r = document.createElement('button');
      r.type = 'button';
      r.className = 'bt-sito' + (blocco ? ' bt-bloccato bt-' + blocco.tipo : '');
      r.title = b.url || 'Pagina non nota: cercalo sul web';
      r.innerHTML = '<span></span><small></small>';
      r.firstChild.textContent = b.nome;
      if (blocco) {
        const et = document.createElement('em');
        et.className = 'bt-etichetta';
        et.textContent = (blocco.tipo === 'chiuso' ? '⛔ ' : '⚠️ ') + blocco.testo;
        r.firstChild.appendChild(et);
      }
      r.lastChild.textContent = b.url ? 'Registrati →' : 'Cerca →';
      r.addEventListener('click', () => apri(b.url || 'https://www.google.com/search?q=' + encodeURIComponent(b.nome + ' registrazione')));
      box.appendChild(r);
    };
    // chiusi: si possono rifare → tra i da registrare, segnati ⛔
    p.mancano.forEach((b) => riga(b, null));
    chiusi.forEach((b) => riga(b, b));
    // limitati: il conto è ancora aperto, non si rifà → solo segnalati, a parte
    if (limitati.length) {
      const t = document.createElement('p');
      t.className = 'bt-titolo-bloccati';
      t.textContent = `Già registrato · conto limitato (${limitati.length})`;
      box.appendChild(t);
      for (const b of limitati) {
        const r = document.createElement('div');
        r.className = 'bt-sito bt-bloccato bt-limitato bt-info';
        r.innerHTML = '<span></span><small></small>';
        r.firstChild.textContent = b.nome;
        r.lastChild.textContent = '⚠️ ' + b.testo;
        box.appendChild(r);
      }
    }
    const quando = new Date(dati.quando);
    $('btInfo').textContent = `${p.mancano.length + chiusi.length} da registrare${chiusi.length ? ` (${chiusi.length} con conto chiuso)` : ''}${limitati.length ? ` · ${limitati.length} ${limitati.length === 1 ? "limitato" : "limitati"}` : ''} · aggiornato ${quando.toLocaleDateString('it-IT')} ${quando.toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' })}`;
  }

  function riempiPersone(scelta) {
    const sel = $('btPersona');
    sel.replaceChildren(...dati.persone.map((p) => {
      const o = document.createElement('option');
      o.value = p.id;
      o.textContent = `${p.nome} (${p.mancano.length + (p.bloccati || []).filter((b) => b.tipo === 'chiuso').length})`;
      return o;
    }));
    if (scelta && dati.persone.some((p) => p.id === scelta)) sel.value = scelta;
  }

  async function aggiorna() {
    const token = ($('btToken').value || '').trim();
    if (!token) { stato('Inserisci la chiave API di BetTools (qui sotto) e premi Aggiorna.'); $('btChiave').open = true; return; }
    const btn = $('btAggiorna');
    btn.disabled = true; btn.textContent = '…';
    try {
      const [persone, conti, catalogo] = await Promise.all([
        chiama(token, '/identities'),
        chiama(token, '/accounts?includeArchived=true'),
        chiama(token, '/bookmakers')
      ]);
      dati = { quando: Date.now(), persone: calcola(persone, conti, catalogo) };
      await st.set({ [K_CACHE]: dati });
      riempiPersone($('btPersona').value || (await st.get(K_PERSONA))[K_PERSONA]);
      $('btChiave').open = false;
      mostra();
    } catch (e) {
      stato(e.message || String(e), true);
    } finally {
      btn.disabled = false; btn.textContent = '↻ Aggiorna';
    }
  }

  (async () => {
    const s = await st.get([K_TOKEN, K_CACHE, K_PERSONA]);
    if (s[K_TOKEN]) $('btToken').value = s[K_TOKEN];
    else $('btChiave').open = true;
    if (s[K_CACHE] && s[K_CACHE].persone) { dati = s[K_CACHE]; riempiPersone(s[K_PERSONA]); mostra(); }
    else if (s[K_TOKEN]) aggiorna();
  })();

  $('btToken').addEventListener('change', async () => {
    const v = $('btToken').value.trim();
    if (v) await st.set({ [K_TOKEN]: v }); else await st.remove(K_TOKEN);
    if (v) aggiorna();
  });
  $('btAggiorna').addEventListener('click', aggiorna);
  $('btPersona').addEventListener('change', () => { st.set({ [K_PERSONA]: $('btPersona').value }); mostra(); });

  // esposto per i test
  window.__btCalcola = calcola;
})();
