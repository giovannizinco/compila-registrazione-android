/**
 * content.js — motore di compilazione dei form di registrazione.
 *
 * Architettura:
 *  1. Raccolta di TUTTI i campi compilabili (document + Shadow DOM aperti + iframe same-origin).
 *  2. Per ogni campo si costruisce un "descrittore" testuale (id, name, autocomplete, aria-label,
 *     placeholder, data-testid, title, label associata/parent, legend del fieldset, heading vicino).
 *  3. Ogni dato del profilo ha una definizione (FIELD_DEFS) con regex positive/negative e contesto;
 *     ogni coppia (campo, definizione) riceve un punteggio e vince il punteggio più alto.
 *  4. La scrittura usa il setter nativo del prototype (bypass React/Vue/Angular/Svelte) e scatena
 *     la sequenza di eventi focus → keydown → keypress → input → change → blur.
 *  5. Select standard, radio, combobox/autocomplete custom e input type=date hanno gestori dedicati.
 *  6. Compilazione sequenziale con delay 150-300 ms per far "digerire" gli eventi alla SPA.
 */

((chrome) => {
  'use strict';

  // Evita doppia inizializzazione (es. re-injection in SPA)
  if (window.__autofillRegistrazioneLoaded) return;
  window.__autofillRegistrazioneLoaded = true;

  const STORAGE_KEY = 'autofillProfile';
  const DELAY_MIN = 150;
  const DELAY_MAX = 300;
  const DROPDOWN_WAIT = 300;

  const MESI = ['gennaio', 'febbraio', 'marzo', 'aprile', 'maggio', 'giugno',
    'luglio', 'agosto', 'settembre', 'ottobre', 'novembre', 'dicembre'];
  const MESI_EN = ['january', 'february', 'march', 'april', 'may', 'june',
    'july', 'august', 'september', 'october', 'november', 'december'];

  /* ------------------------------------------------------------------ */
  /*  Utility                                                            */
  /* ------------------------------------------------------------------ */

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const randomDelay = () => sleep(DELAY_MIN + Math.random() * (DELAY_MAX - DELAY_MIN));

  /** Normalizza una stringa: minuscolo, senza accenti, spazi compressi. */
  function norm(s) {
    return String(s ?? '')
      .replace(/([a-z\d])([A-Z])/g, '$1 $2') // camelCase → parole separate (docIssueDay → doc issue day)
      .toLowerCase()
      .normalize('NFD').replace(/[̀-ͯ]/g, '')
      .replace(/[_\-./]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /** Confronto "morbido" fra valori (es. "01" ~ "1", "Gennaio" ~ "gennaio", "RM" ~ "rm"). */
  function looseEquals(a, b) {
    const na = norm(a), nb = norm(b);
    if (!na || !nb) return false;
    if (na === nb) return true;
    const numA = na.replace(/^0+(?=\d)/, ''), numB = nb.replace(/^0+(?=\d)/, '');
    if (/^\d+$/.test(numA) && /^\d+$/.test(numB)) return numA === numB;
    return false;
  }

  /**
   * Visibilità "reale": usa checkVisibility (gestisce anche gli antenati display:none, es. modali di login
   * nascoste) e accetta elementi con dimensioni nulle ma non nascosti via CSS (input dietro UI custom).
   */
  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    if (typeof el.checkVisibility === 'function') {
      if (!el.checkVisibility({ checkVisibilityCSS: true })) return false;
    } else {
      const style = el.ownerDocument.defaultView?.getComputedStyle(el);
      if (!style || style.display === 'none' || style.visibility === 'hidden') return false;
    }
    return el.getAttribute('aria-hidden') !== 'true' || el.getBoundingClientRect().width > 0;
  }

  /** Nascosto SOLO via display:none sull'elemento stesso (tipico dei select "potenziati" da select2/chosen). */
  function isDisplayNone(el) {
    const style = el.ownerDocument.defaultView?.getComputedStyle(el);
    return style && style.display === 'none';
  }

  /** Un <select> nascosto da una libreria (select2, chosen, selectize, nice-select, …) con UI custom accanto. */
  function enhancedSelectContainer(sel) {
    if (sel.tagName !== 'SELECT') return null;
    const sib = sel.nextElementSibling;
    const cand = [sib, sel.previousElementSibling, sel.parentElement && sel.parentElement.querySelector(':scope > .select2, :scope > .select2-container, :scope > .chosen-container, :scope > .selectize-control, :scope > .nice-select, :scope > [role="combobox"]')];
    for (const c of cand) {
      if (c && c !== sel && /select2|chosen|selectize|nice-select|custom-select|dropdown/.test(c.className + '') ) return c;
      if (c && c !== sel && c.getAttribute && c.getAttribute('role') === 'combobox') return c;
      if (c && c.querySelector && c.querySelector('[role="combobox"], .select2-selection')) return c;
    }
    return null;
  }

  /** Input readonly che fa da "toggle" di una tendina custom (Eurobet: input readonly + <ul><li role=option>). */
  function isCustomSelectToggle(el) {
    if (el.tagName !== 'INPUT') return false;
    // Material UI / Angular Material: l'input vero non è readonly ma è nascosto (tabindex -1);
    // il controllo da cliccare è un fratello che apre il menu in un portale sotto <body>.
    const cls = String(el.className || '');
    const nativoDiWidget = /select-nativeinput|muiselect|mat-select|v-select|ant-select/i.test(cls)
      || (el.tabIndex === -1 && !!el.closest('.MuiSelect-root, .MuiInputBase-root, .mat-mdc-select, .ant-select'));
    if (!el.readOnly && !nativoDiWidget) return false;
    if (nativoDiWidget) return true;
    if (el.getAttribute('aria-haspopup') || el.getAttribute('role') === 'combobox') return true;
    if (/select|dropdown|combo|picker/i.test(el.className + '')) return true;
    const p = el.parentElement;
    return !!(p && p.querySelector('[role="option"], [role="listbox"], ul li, .dropdown-menu, .options'));
  }

  /** Le caselle dei banner cookie non c'entrano con la registrazione. */
  function inBannerCookie(el) {
    for (let n = el, i = 0; n && i < 6; n = n.parentElement, i++) {
      if (/cookie|consent|gdpr|cmp/.test(norm(`${n.className || ''} ${n.id || ''} ${n.getAttribute?.('name') || ''}`))) return true;
    }
    return /cookie/.test(norm(`${el.name || ''} ${el.id || ''}`));
  }

  function isFillable(el) {
    if (inBannerCookie(el)) return false;
    // ng-select con ricerca: si compila il suo campo di ricerca, non anche il riquadro intorno
    if (el.tagName !== 'INPUT' && el.closest && el.closest('.ng-select')) {
      const box = el.closest('.ng-select');
      const cerca = box.querySelector('input:not([readonly])');
      if (cerca && cerca !== el && box.classList.contains('ng-select-searchable')) return false;
    }
    if (el.disabled) return false;
    if (el.readOnly && !isCustomSelectToggle(el)) return false;
    const tag = el.tagName;
    if (tag === 'SELECT' || tag === 'TEXTAREA') return true;
    if (tag === 'INPUT') {
      const t = (el.type || 'text').toLowerCase();
      return !['hidden', 'submit', 'button', 'reset', 'image', 'file', 'checkbox', 'range', 'color'].includes(t);
    }
    // Elementi contenteditable o con role combobox/textbox
    const role = el.getAttribute('role');
    return el.isContentEditable || role === 'combobox' || role === 'textbox';
  }

  /* ------------------------------------------------------------------ */
  /*  Raccolta campi: document, Shadow DOM aperti, iframe same-origin     */
  /* ------------------------------------------------------------------ */

  function collectFields(root = document, acc = []) {
    const walker = root.querySelectorAll
      ? root.querySelectorAll('input, select, textarea, [role="combobox"], [role="textbox"], [contenteditable="true"]')
      : [];
    for (const el of walker) {
      if (acc.includes(el) || !isFillable(el)) continue;
      let ok;
      if (el.type === 'radio') {
        // I radio custom hanno spesso l'input nascosto (display:none/opacity 0) e una label cliccabile:
        // basta che la label o il contenitore siano visibili.
        const lbl = el.closest('label') || (el.id && root.querySelector?.(`label[for="${CSS.escape(el.id)}"]`)) || el.parentElement;
        ok = isVisible(el) || (lbl && isVisible(lbl));
      } else if (el.tagName === 'SELECT' && !isVisible(el)) {
        // Select nascosto da una UI personalizzata (select2, chosen, o CSS visibility:hidden come su alcuni
        // siti): se ha opzioni vere lo compiliamo comunque, impostando il valore sul select originale
        ok = Array.from(el.options).some((o) => o.value && o.value !== '-1');
      } else if (el.getAttribute('role') === 'combobox' && el.tagName !== 'INPUT' && el.tagName !== 'SELECT') {
        // Span/div combobox (select2): se c'è un <select> sorgente lo gestiamo da lì, evitiamo doppioni
        const srcSelect = el.closest('.select2-container, .select2, .chosen-container')?.previousElementSibling;
        ok = isVisible(el) && !(srcSelect && srcSelect.tagName === 'SELECT');
      } else {
        ok = isVisible(el);
      }
      if (ok) acc.push(el);
    }

    // Widget "select" senza controlli nativi (bet365: <div class="svn-FieldSelect">Seleziona la tua provincia…</div>)
    if (root.querySelectorAll) {
      const widgets = Array.from(root.querySelectorAll('button, div[class*="select" i], span[class*="select" i], div[class*="dropdown" i], div[class*="picker" i], [role="button"][aria-haspopup], [role="combobox"], [aria-haspopup="listbox"]')).reverse(); // dal più interno
      let added = 0;
      for (const el of widgets) {
        if (added >= 12) break;
        if (acc.includes(el) || el.id === 'cr-autofill-panel' || el.closest('#cr-autofill-panel, #cr-autofill-btn, #cr-autofill-stop')) continue;
        if (el.querySelector('input, select, textarea')) continue; // ha già un controllo vero dentro
        if (el.closest('[role="option"], li, nav, header, footer')) continue;
        const txt = (el.textContent || '').trim();
        if (txt.length < 2 || txt.length > 70 || !isVisible(el)) continue;
        // Deve davvero sembrare un selettore: ruolo esplicito, oppure testo "Seleziona…", oppure una lista vicina
        const hasRole = el.getAttribute('aria-haspopup') || ['combobox', 'listbox', 'button'].includes(el.getAttribute('role'));
        const looksLikePrompt = /selez|scegli|select|choose|---/i.test(txt);
        if (el.tagName === 'BUTTON') {
          const idcls = `${el.id} ${el.className}`;
          if (!looksLikePrompt && !el.getAttribute('aria-haspopup') && !/select|dropdown|combo|picker/i.test(idcls)) continue;
          if ((el.getAttribute('type') || '').toLowerCase() === 'submit') continue; // solo type=submit ESPLICITO
        }
        const near = el.parentElement;
        const hasList = !!(el.nextElementSibling?.matches?.('ul, ol, [role="listbox"], [class*="list" i], [class*="option" i]')
          || near?.querySelector?.(':scope > ul, :scope > ol, :scope > [role="listbox"], :scope > [class*="list" i]'));
        if (!hasRole && !looksLikePrompt && !hasList) continue;
        // deve essere il widget "foglia": se contiene un widget già preso, è un contenitore
        if (acc.some((a) => a !== el && el.contains(a))) continue;
        const r = el.getBoundingClientRect();
        if (r.height < 18 || r.width < 60) continue;
        // Se accanto c'è già un <select> vero per lo stesso dato (tombola: select + button gemello),
        // lascio fare al select: più affidabile e non lascia tendine aperte
        const box = el.closest('div, fieldset, li') || el.parentElement;
        if (box && Array.from(box.querySelectorAll('select')).some((sel) => acc.includes(sel))) continue;
        el.__crWidgetSelect = true;
        if (el.__crOrigText === undefined) el.__crOrigText = txt;
        acc.push(el); added++;
      }
    }

    // Shadow DOM aperti
    const all = root.querySelectorAll ? root.querySelectorAll('*') : [];
    for (const el of all) {
      if (el.shadowRoot) collectFields(el.shadowRoot, acc);
      if (el.tagName === 'IFRAME') {
        try {
          const doc = el.contentDocument;
          if (doc) collectFields(doc, acc); // solo same-origin (altrimenti lancia / è null)
        } catch (_) { /* cross-origin: lo gestisce la copia del content script nel frame (all_frames) */ }
      }
    }
    return acc;
  }

  /* ------------------------------------------------------------------ */
  /*  Caselle di consenso dell'ultimo step                               */
  /*  Obbligatorie (termini, contratto, privacy, maggiore età) → spuntate */
  /*  Marketing / profilazione → tolte (anche se il sito le preseleziona) */
  /* ------------------------------------------------------------------ */

  const RX_MARKETING = /\b(newsletter|sms|mms|email promozional|offerte commerciali|comunicazioni commerciali|finalita commerciali|marketing|promozional|promozioni|pubblicit|profilazione|profilati|abitudini|terze parti|partner|sondagg|advertising|commercial offers|ricezione comunicazioni|comunicazioni|aggiornament|iniziative|novita)\b/;
  const RX_CONSENSO = /\b(dichiaro|dichiara|accetto|accetta|acconsento|ho letto|letto e|presa visione|preso visione|termini|condizioni|contratto|regolament|clausole|informativa|privacy|trattamento dei (miei )?dati|maggiorenne|maggiore eta|18 anni|veridicita|consapevole|accetto il|accetto i|accetto le|terms|conditions)\b/;

  function collectCheckboxes(root = document, acc = []) {
    const list = root.querySelectorAll ? root.querySelectorAll('input[type="checkbox"]') : [];
    for (const el of list) if (!acc.includes(el)) acc.push(el);
    const all = root.querySelectorAll ? root.querySelectorAll('*') : [];
    for (const el of all) {
      if (el.shadowRoot) collectCheckboxes(el.shadowRoot, acc);
      if (el.tagName === 'IFRAME') {
        try { if (el.contentDocument) collectCheckboxes(el.contentDocument, acc); } catch (_) {}
      }
    }
    return acc;
  }

  /** Spunta/toglie una casella passando dalla label (molti framework ignorano .checked impostato a mano). */
  function setCheckbox(el, want) {
    if (el.checked === want) return true;
    const lbl = el.closest('label') || (el.id && el.getRootNode().querySelector?.(`label[for="${CSS.escape(el.id)}"]`));
    const target = isVisible(el) ? el : (lbl || el);
    try { realClick(target); } catch (_) {}
    if (el.checked !== want) {
      try {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'checked').set;
        setter.call(el, want);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      } catch (_) {}
    }
    return el.checked === want;
  }

  /**
   * Interruttori sì/no del profilo. I profili salvati prima della 1.9.31 potevano contenere
   * "false" per errore (il popup si salvava prima di aver letto i dati), quindi quei valori
   * vengono ignorati: contano solo le scelte salvate dalle versioni nuove (flagsV >= 2).
   */
  function flagOn(profile, key) {
    if (((profile || {}).flagsV || 0) < 2) return true;
    return profile[key] !== false;
  }

  async function fillConsents(profile) {
    const accetta = flagOn(profile, 'consensiObbligatori');   // predefinito: sì
    const marketing = flagOn(profile, 'consensiMarketing');   // predefinito: sì (newsletter lasciate attive)
    if (!accetta && marketing) return 0;
    let n = 0;
    for (const el of collectCheckboxes()) {
      if (el.disabled || el.readOnly) continue;
      const lblRaw = `${labelTextFor(el)} ${el.closest('label, .form-check, .checkbox, li, div')?.textContent || ''}`.slice(0, 600);
      const txt = norm(lblRaw + ' ' + (el.name || '') + ' ' + (el.id || ''));
      if (!isVisible(el) && !isVisible(el.closest('label') || el)) continue;
      if (RX_MARKETING.test(txt)) {                           // consensi commerciali: secondo la scelta nel popup
        if (marketing && accetta && !el.checked && setCheckbox(el, true)) { n++; await sleep(80); }
        else if (!marketing && el.checked && setCheckbox(el, false)) { n++; await sleep(80); }
        continue;
      }
      if (!accetta || el.checked) continue;
      const obbligatoria = el.required || el.getAttribute('aria-required') === 'true' || /\*/.test(lblRaw);
      if (!obbligatoria && !RX_CONSENSO.test(txt)) continue;
      if (setCheckbox(el, true)) { n++; await sleep(80); }
    }
    // Alcuni siti (Tombola) chiedono i consensi con una coppia di radio Sì/No invece della casella
    n += await consensiASiNo(accetta, marketing);
    if (n) console.log(`[Compila Registrazione] consensi sistemati: ${n}`);
    return n;
  }

  /** Gruppi di radio "Sì / No" usati come consenso: sceglie Sì (o No per il marketing se spento). */
  async function consensiASiNo(accetta, marketing) {
    let n = 0;
    const gruppi = new Map();
    for (const r of document.querySelectorAll('input[type="radio"]')) {
      if (r.disabled || !r.name) continue;
      if (!isVisible(r) && !isVisible(r.closest('label') || r)) continue;
      (gruppi.get(r.name) || gruppi.set(r.name, []).get(r.name)).push(r);
    }
    for (const [, radios] of gruppi) {
      if (radios.length !== 2 || radios.some((r) => r.checked)) continue;
      // L'etichetta buona è quella attaccata al radio ("Sì"/"No"), non il testo del gruppo
      const etichetta = (r) => {
        const l = (r.labels && r.labels[0]) || r.closest('label')
          || (r.id && r.ownerDocument.querySelector(`label[for="${CSS.escape(r.id)}"]`));
        const t = l ? norm(l.textContent || '') : '';
        return t || norm(r.getAttribute('aria-label') || r.value || '');
      };
      const etichette = radios.map(etichetta);
      const indiceSi = etichette.findIndex((t) => /^(si|s|yes|y|accetto|acconsento)$/.test(t));
      const indiceNo = etichette.findIndex((t) => /^(no|n|non accetto|non acconsento)$/.test(t));
      if (indiceSi < 0 || indiceNo < 0) continue;
      // Il contenitore più vicino spesso contiene solo "Sì No": si sale finché il testo dice qualcosa
      let cont = radios[0].closest('fieldset, .form-group, li, div') || radios[0].parentElement;
      // conta il testo "ripulito": gli spazi e gli a capo del markup falserebbero la lunghezza
      for (let i = 0; i < 5 && cont && norm(cont.textContent || '').length < 25; i++) cont = cont.parentElement;
      const contesto = norm(((cont && cont.textContent) || '').slice(0, 400));
      const commerciale = RX_MARKETING.test(contesto);
      if (!commerciale && !RX_CONSENSO.test(contesto)) continue;
      if (!accetta && !commerciale) continue;
      const scelto = commerciale ? (marketing ? radios[indiceSi] : radios[indiceNo]) : radios[indiceSi];
      if (setCheckbox(scelto, true)) { n++; await sleep(80); }
    }
    return n;
  }

  /* ------------------------------------------------------------------ */
  /*  Descrittore testuale del campo                                     */
  /* ------------------------------------------------------------------ */

  /** Testo di un contenitore senza l'elenco delle voci (altrimenti "Comune" di un menu
   *  finirebbe nell'etichetta di un campo che comune non è). */
  function testoSenzaOpzioni(node) {
    try {
      const c = node.cloneNode(true);
      c.querySelectorAll('[role="listbox"], [role="option"], ul, ol, option, datalist, [class*="menu" i], [class*="option" i], [class*="item" i]')
        .forEach((n) => n.remove());
      return c.textContent || '';
    } catch (_) { return node.textContent || ''; }
  }

  /** Testo che è solo un segnaposto di tendina ("Sfoglia", "Seleziona"…), non un'etichetta. */
  const soloSegnaposto = (t) => /^(sfoglia|seleziona( un[ao]?)?|scegli|select|choose|browse|--+|\.\.\.)?$/.test(norm(t || '').replace(/\s+/g, ' ').trim());

  /** Etichetta "sopra" il componente: la <label> sorella di uno dei contenitori (PrimeVue, Fastbet). */
  function etichettaSopra(el) {
    for (let n = el, i = 0; n && i < 6; n = n.parentElement, i++) {
      // Salendo non si deve uscire dal riquadro di questo campo
      if (i > 0 && n.querySelectorAll && n.querySelectorAll('input:not([type=hidden]), select, textarea').length > 1) break;
      for (let prima = n.previousElementSibling, j = 0; prima && j < 2; prima = prima.previousElementSibling, j++) {
        if (prima.querySelector && prima.querySelector('input, select, textarea, [role="combobox"]')) break;
        const t = (prima.textContent || '').trim();
        if (/^(LABEL|LEGEND|SPAN|P|DIV|H\d|STRONG|B)$/.test(prima.tagName) && t && t.length <= 60 && !soloSegnaposto(t)) return t;
      }
    }
    return '';
  }

  function labelTextFor(el) {
    const testo = labelTextFor0(el);
    if (testo && testo.trim() && !soloSegnaposto(testo)) return testo;
    // Tendina che come testo ha solo "Sfoglia": l'etichetta vera sta sopra (Fastbet, PrimeVue)
    if (testo && soloSegnaposto(testo)) { const sopra = etichettaSopra(el); if (sopra) return sopra; }
    // Tendine ng-select & co.: la parte cliccabile è un <div role=combobox> senza etichetta propria;
    // l'etichetta punta all'input interno (labelForId) o sta subito sopra il componente
    try {
      const box = contenitoreTendina(el) || (el.closest && el.closest('ng-select, .ng-select'));
      if (box && box !== el) {
        const interno = box.querySelector('input[id]');
        if (interno && interno !== el) {
          const l = el.getRootNode().querySelector(`label[for="${CSS.escape(interno.id)}"]`);
          if (l && (l.textContent || '').trim()) return l.textContent.trim();
        }
        const lb = box.getAttribute('aria-labelledby') || (el.getAttribute && el.getAttribute('aria-labelledby'));
        if (lb) {
          const t = lb.split(/\s+/).map((id) => document.getElementById(id)?.textContent || '').join(' ').trim();
          if (t) return t;
        }
        for (let n = box, i = 0; n && i < 3; n = n.parentElement, i++) {
          const prima = n.previousElementSibling;
          if (prima && /^(LABEL|SPAN|P|DIV|LEGEND|H\d)$/.test(prima.tagName) && !prima.querySelector('input, select, textarea, ng-select')) {
            const t = (prima.textContent || '').trim();
            if (t && t.length <= 60) return t;
          }
        }
      }
    } catch (_) {}
    // <label for> vuota e testo vero in un <p> sopra (Winbet: «Stato di Residenza», «Città di Residenza»)
    if (!(testo && testo.trim())) { const sopra = etichettaSopra(el); if (sopra) return sopra; }
    return testo;
  }

  function labelTextFor0(el) {
    const parts = [];
    const doc = el.getRootNode();

    // <label for="id"> — ignorata se l'id è duplicato nella pagina (es. Eurobet: tre input con id="select"),
    // perché punterebbe all'etichetta sbagliata
    if (el.id) {
      try {
        const sameId = doc.querySelectorAll(`[id="${CSS.escape(el.id)}"]`).length;
        if (sameId <= 1) {
          const lbls = doc.querySelectorAll(`label[for="${CSS.escape(el.id)}"]`);
          lbls.forEach((l) => parts.push(l.textContent));
        }
      } catch (_) {}
    }
    // Select nascosto da select2/chosen: usa il testo del contenitore custom (placeholder/titolo)
    if (el.tagName === 'SELECT') {
      const c = enhancedSelectContainer(el);
      if (c) parts.push(testoSenzaOpzioni(c));
    }
    // label genitore
    const parentLabel = el.closest('label');
    if (parentLabel) parts.push(parentLabel.textContent);

    // aria-labelledby / aria-describedby
    for (const attr of ['aria-labelledby', 'aria-describedby']) {
      const ids = el.getAttribute(attr);
      if (ids) ids.split(/\s+/).forEach((id) => {
        const n = doc.getElementById ? doc.getElementById(id) : null;
        if (n) parts.push(n.textContent);
      });
    }

    // Etichetta "vicina": fratello precedente o contenitore con una sola riga di testo
    const container = el.closest('.form-group, .form-field, .field, .input-group, .mat-form-field, .MuiFormControl-root, .v-input, .form-control-wrapper, div, li, td, p');
    if (container && container !== el) {
      const lbl = container.querySelector('label, legend, span.label, .label, .form-label, .control-label, mat-label');
      if (lbl) parts.push(lbl.textContent);
      // se il contenitore è piccolo, usa tutto il testo (esclusi select/option)
      const txt = container.innerText || '';
      if (txt.length < 80) parts.push(txt);
    }
    // Fratello precedente, ma MAI un altro controllo (un <select> conterrebbe il testo di tutte le opzioni)
    let prev = el.previousElementSibling;
    const interactive = 'select, input, textarea, button, option, datalist, ul, ol, a, [role="option"], [role="combobox"], [role="button"], [class*="select" i], [class*="dropdown" i]';
    if (prev && !prev.matches(interactive) && !prev.querySelector?.(interactive)
      && !prev.__crWidgetSelect && prev.children.length <= 1 && (prev.textContent || '').trim().length < 60) parts.push(prev.textContent);

    return parts.join(' ');
  }

  /** Contesto di sezione: legend del fieldset + heading più vicino (es. "Dati di nascita"). */
  function sectionContextFor(el) {
    const parts = [];
    const fs = el.closest('fieldset');
    if (fs) {
      const lg = fs.querySelector('legend');
      if (lg) parts.push(lg.textContent);
    }
    // Risale fino a 4 livelli cercando un heading/strong immediatamente precedente
    let node = el, depth = 0;
    while (node && depth < 5) {
      let sib = node.previousElementSibling;
      let hops = 0;
      while (sib && hops < 4) {
        if (/^H[1-6]$/.test(sib.tagName) || sib.matches?.('legend, .section-title, .card-header, strong')) {
          parts.push(sib.textContent);
          break;
        }
        // Titolo scritto come semplice label/div sopra il gruppo (es. "Data di rilascio" sopra tre select):
        // vale solo se NON contiene campi, altrimenti si prenderebbe l'etichetta del campo precedente
        if (sib.matches?.('label, p, span, div, h7') && !sib.querySelector?.('input, select, textarea, button, [role="combobox"]')) {
          const t = (sib.textContent || '').trim();
          if (t && t.length <= 60) { parts.push(t); break; }
        }
        sib = sib.previousElementSibling; hops++;
      }
      node = node.parentElement; depth++;
    }
    return parts.join(' ');
  }

  /**
   * Ultima risorsa per i campi senza etichetta né nomi parlanti (Casinò Venezia:
   * name="ctxFormRegistrazioneFast$txtFastFieldBox"): si prende il testo del riquadro che lo
   * contiene, ma solo se è corto — altrimenti si rischia di attribuirgli mezza pagina.
   */
  function testoDelRiquadro(el) {
    let n = el.parentElement;
    for (let i = 0; i < 3 && n; i++, n = n.parentElement) {
      // Il testo vale come etichetta solo se nel riquadro c'è questo campo e nessun altro:
      // in un riquadro con più campi (Giochi24: tutto il modulo) il testo non è di nessuno
      // in particolare e verrebbe attribuito per sbaglio a tutti.
      if (n.querySelectorAll('input:not([type=hidden]):not([type=submit]):not([type=button]), select, textarea').length > 1) return '';
      const t = norm(n.textContent || '');
      if (t.length >= 3 && t.length <= 200) return t;
    }
    return '';
  }

  function describe(el) {
    const attrs = ['id', 'name', 'autocomplete', 'aria-label', 'placeholder', 'data-testid', 'data-test',
      'data-cy', 'data-field', 'data-name', 'title', 'formcontrolname', 'ng-reflect-name', 'v-model', 'data-bind'];
    // autocomplete="new-password" su un campo che password non è (trucco per spegnere il riempimento
    // del browser, Casinò di Venezia): non deve far sembrare il campo una password, né escluderlo
    const finto = (a, v) => a === 'autocomplete' && /password/i.test(v) && (el.type || '').toLowerCase() !== 'password';
    const attrText = attrs.map((a) => { const v = el.getAttribute(a) || ''; return finto(a, v) || (a === 'aria-label' && soloSegnaposto(v)) ? '' : v; }).join(' ');
    return {
      el,
      attrs: norm(attrText),
      autocomplete: String(el.getAttribute('autocomplete') || '').toLowerCase().trim(), // token grezzi: 'given-name' resta intero
      label: norm(labelTextFor(el) + (el.__crWidgetSelect ? ' ' + (el.textContent || '') : '')) || testoDelRiquadro(el),
      section: norm(sectionContextFor(el)),
      type: el.tagName === 'INPUT' ? (el.type || 'text').toLowerCase() : el.tagName.toLowerCase(),
      maxLength: el.maxLength > 0 ? el.maxLength : null
    };
  }

  /* ------------------------------------------------------------------ */
  /*  Definizioni dei campi del profilo                                  */
  /* ------------------------------------------------------------------ */

  /**
   * Ogni definizione:
   *  key          → chiave nel profilo salvato
   *  autocomplete → valori standard dell'attributo autocomplete (match forte)
   *  match        → regex positive su attributi e label
   *  exclude      → regex che annullano il match
   *  context      → regex sul contesto (label+section) che aumenta/richiede il punteggio
   *  antiContext  → regex sul contesto che penalizza (es. "nascita" per campi di residenza)
   *  value(p, d)  → calcola il valore da inserire dato profilo p e descrittore d
   *  kind         → 'text' | 'select' | 'radio' | 'date' | 'any'
   */
  const RX_NASCITA = /\b(nascita|nato|nata|birth|born|natal)\b/;
  const RX_RILASCIO = /\b(rilascio|rilasciato|rilasciata|emissione|emesso|issue|issued|issuing|release|released|emission|id ?card ?place|card ?place|card ?issue|luogo del documento)\b/;
  const RX_SCADENZA = /\b(scadenza|scade|scad|validita|valido|expiry|expiration|expire|expires|valid)\b/;
  const RX_DOC_DATES = new RegExp(RX_RILASCIO.source + '|' + RX_SCADENZA.source);

  /** Anno a 4 cifre, o a 2 se il campo ne accetta solo 2 (maxlength=2, "YY"). */
  function annoPerCampo(anno, d) {
    if (!anno) return anno;
    const el = d && d.el;
    if (el && el.tagName === 'SELECT') return anno;   // nelle tendine ci pensa il confronto con le voci
    const max = el && el.maxLength > 0 ? el.maxLength : 0;
    return max === 2 ? String(anno).slice(-2) : anno;
  }

  /** Parti (giorno/mese/anno) di una data salvata come "gg/mm/aaaa". */
  function dateParts(str) {
    const m = String(str || '').match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    return m ? { g: m[1], m: m[2], a: m[3] } : null;
  }

  /** Genera le 3 definizioni giorno/mese/anno per una data del documento (rilascio o scadenza). */
  function docDatePartDefs(prefix, ctx, storedKey) {
    const exclOther = prefix === 'Rilascio' ? RX_SCADENZA : RX_RILASCIO;
    return [
      {
        key: `giorno${prefix}`,
        match: /\b(giorno|day|dd|gg)\b/,
        context: ctx, requireContext: true, antiContext: new RegExp(RX_NASCITA.source + '|' + exclOther.source),
        exclude: /\b(mese|month|anno|year)\b(?!.*\b(giorno|day)\b)/,
        value: (p) => dateParts(p[storedKey])?.g
      },
      {
        key: `mese${prefix}`,
        match: /\b(mese|month|mm)\b/,
        context: ctx, requireContext: true, antiContext: new RegExp(RX_NASCITA.source + '|' + exclOther.source),
        exclude: /\b(giorno|day|anno|year)\b(?!.*\b(mese|month)\b)/,
        value: (p, d) => { const dp = dateParts(p[storedKey]); return dp ? monthValueFor({ meseNascita: dp.m, meseNascitaTesto: MESI[parseInt(dp.m, 10) - 1] }, d) : ''; }
      },
      {
        key: `anno${prefix}`,
        match: /\b(anno|year|yyyy|aaaa|yy|aa)\b/,
        context: ctx, requireContext: true, antiContext: new RegExp(RX_NASCITA.source + '|' + exclOther.source),
        exclude: /\b(giorno|day|mese|month)\b(?!.*\b(anno|year)\b)/,
        value: (p, d) => annoPerCampo(dateParts(p[storedKey])?.a, d)
      }
    ];
  }
  const RX_RESIDENZA = /\b(residenza|residente|domicilio|indirizzo|address|recapito|abitazione|spedizione|shipping|billing|fatturazione)\b/;

  /** Tipo di ente che ha rilasciato il documento: scelto nel profilo, o dedotto. */
  function enteDiRilascio(p) {
    if (p.enteRilascio) return p.enteRilascio;
    const r = norm(p.rilasciatoDa || ''), t = norm(p.tipoDocumento || '');
    if (/motorizz|mit|uco|mctc|dtt/.test(r)) return 'Motorizzazione';
    if (/questura/.test(r)) return 'Questura';
    if (/prefettura/.test(r)) return 'Prefettura';
    if (/consolat|ambasciat/.test(r)) return 'Consolato';
    if (/patente/.test(t)) return 'Motorizzazione';
    if (/passaporto/.test(t)) return 'Questura';
    return 'Comune';
  }

  const FIELD_DEFS = [
    {
      key: 'nome',
      autocomplete: ['given-name'],
      match: /\b(nome|first ?name|firstname|given ?name|fname|forename|prenom|name)\b/,
      exclude: /\b(cognome|surname|last ?name|utente|username|user ?name|azienda|company|societa|ragione|nome e cognome|full ?name|display ?name|nick|banca|carta|card|comune|citta|via|strada|titolare|intestatario)\b/,
      value: (p) => p.nome
    },
    {
      key: 'cognome',
      autocomplete: ['family-name'],
      match: /\b(cognome|surname|last ?name|lastname|family ?name|lname)\b/,
      exclude: /\b(nome e cognome|full ?name|titolare|intestatario)\b/,
      value: (p) => p.cognome
    },
    {
      key: 'nomeCompleto',
      autocomplete: ['name'],
      match: /\b(nome e cognome|nome completo|full ?name|fullname|nominativo|display ?name)\b/,
      exclude: /\b(utente|username|azienda|company|banca|carta|card)\b/,
      value: (p) => [p.nome, p.cognome].filter(Boolean).join(' ')
    },
    {
      key: 'codiceFiscale',
      match: /\b(codice fiscale|cod fiscale|cod fisc|codfisc|codicefiscale|fiscal ?code|tax ?code|taxcode|\bcf\b|cf ?input|cf ?field|campo ?cf|c f|fiscale|ssn|nin)\b/,
      exclude: /\b(partita|iva|vat|azienda|company)\b/,
      value: (p) => p.codiceFiscale
    },
    {
      key: 'sesso',
      autocomplete: ['sex'],
      match: /\b(sesso|genere|gender|sex|maschio|maschile|femmina|femminile|uomo|donna|male|female)\b/,
      value: (p) => p.sesso
    },

    /* --- Data di nascita --- */
    {
      key: 'dataNascita',
      autocomplete: ['bday'],
      match: /\b(data di nascita|data nascita|datanascita|birth ?date|birthdate|date of birth|dob|bday|born on|nato il|nata il)\b/,
      kind: 'date',
      antiContext: RX_DOC_DATES,
      value: (p, d) => buildDateValue(p, d)
    },
    {
      key: 'giornoNascita',
      autocomplete: ['bday-day'],
      match: /\b(giorno|day|dd|gg)\b/,
      context: RX_NASCITA,
      antiContext: RX_DOC_DATES,
      exclude: /\b(mese|month|anno|year)\b(?!.*\b(giorno|day)\b)/,
      value: (p) => p.giornoNascita
    },
    {
      key: 'meseNascita',
      autocomplete: ['bday-month'],
      match: /\b(mese|month|mm)\b/,
      context: RX_NASCITA,
      antiContext: RX_DOC_DATES,
      exclude: /\b(giorno|day|anno|year)\b(?!.*\b(mese|month)\b)/,
      value: (p, d) => monthValueFor(p, d)
    },
    {
      key: 'annoNascita',
      autocomplete: ['bday-year'],
      match: /\b(anno|year|yyyy|aaaa|yy|aa)\b/,
      context: RX_NASCITA,
      antiContext: RX_DOC_DATES,
      exclude: /\b(giorno|day|mese|month|carta|card)\b(?!.*\b(anno|year)\b)/,
      value: (p, d) => annoPerCampo(p.annoNascita, d)
    },
    // Date del documento divise in giorno/mese/anno (es. tre select per rilascio e tre per scadenza)
    ...docDatePartDefs('Rilascio', RX_RILASCIO, 'dataRilascio'),
    ...docDatePartDefs('Scadenza', RX_SCADENZA, 'dataScadenza'),

    /* --- Luogo di nascita --- */
    {
      key: 'comuneNascita',
      match: /\b(comune|citta|city|luogo|place|localita|town|birthplace)\b/,
      context: RX_NASCITA,
      requireContext: true,
      exclude: /\b(provincia|province|prov|stato|nazione|country|estero|cap|zip)\b|rilasc|emission|emess|issue|issued|issuing/,
      value: (p) => p.comuneNascita
    },
    {
      key: 'provinciaNascita',
      match: /\b(provincia|province|prov|pr|sigla)\b/,
      context: RX_NASCITA,
      requireContext: true,
      exclude: /\b(stato|nazione|country|estero)\b|rilasc|emission|emess|issue|issued|issuing/,
      value: (p, d) => provinceValueFor(p.provinciaNascitaSigla, p.provinciaNascita, d)
    },
    {
      key: 'statoNascita',
      match: /\b(stato|nazione|paese|country|nation)\b/,
      context: RX_NASCITA,
      requireContext: true,
      // Alcune tendine elencano i paesi in inglese (Tombola: "Italy"), quindi si provano più forme
      value: (p) => {
        const s = (p.statoNascita || 'Italia').trim();
        return /^italia$/i.test(s) ? [s, 'Italy', 'ITA', 'IT'] : [s];
      }
    },

    /* --- Residenza --- */
    {
      key: 'via',
      autocomplete: ['street-address', 'address-line1'],
      match: /\b(via|strada|indirizzo|address|street|piazza|toponimo|address ?line ?1|addr1|address1|residenza)\b/,
      antiContext: RX_NASCITA,
      exclude: /\b(civico|numero|number|cap|zip|postal|email|mail|comune|citta|city|provincia|province|prov|stato|country|nazione|ip|mac|2|line ?2|note|tipo)\b|rilasc|emission|emess|issue|issued|issuing/,
      value: (p) => p.via
    },
    {
      // Campo unico che chiede via E numero civico insieme ("Indirizzo (Via e Numero Civico)")
      key: 'indirizzoCompleto',
      match: /\b(indirizzo|via|piazza|street|address|toponimo)\b/,
      requireAlso: /\b(civico|numero|numero civico|n civico|number|house ?number|street ?number)\b/,
      antiContext: RX_NASCITA,
      exclude: /\b(cap|zip|postal|email|mail|comune|citta|city|provincia|province|stato|nazione|country|telefono|phone|cell|documento|carta|card|iban|conto|fattura|spedizione)\b/,
      value: (p) => [p.via, p.civico].filter(Boolean).join(' ')
    },
    {
      key: 'civico',
      match: /\b(civico|numero civico|n civico|num civico|house ?number|street ?number|building ?number|n civ|ncivico|\bnum\b|\bn\b|\bnr\b|address ?line ?2|addr2|address2)\b/,
      antiContext: RX_NASCITA,
      exclude: /\b(telefono|phone|cell|carta|card|cap|zip|interno|scala|piano|tessera|documento|iban|conto)\b/,
      value: (p) => p.civico
    },
    {
      key: 'cap',
      autocomplete: ['postal-code'],
      match: /\b(cap|c a p|codice postale|cod postale|postal ?code|postcode|zip ?code|zip|codice avviamento)\b/,
      antiContext: RX_NASCITA,
      exclude: /\b(capitale|capacity|captcha|capo|nascita)\b/,
      value: (p) => p.cap
    },
    {
      key: 'comuneResidenza',
      autocomplete: ['address-level2'],
      match: /\b(comune|citta|city|localita|town|paese|comune di residenza|comune residenza)\b/,
      antiContext: RX_NASCITA,
      exclude: /\b(provincia|province|prov|stato|nazione|country|estero|cap|zip|nascita|birth)\b|rilasc|emission|emess|issue|issued|issuing/,
      value: (p) => p.comuneResidenza
    },
    {
      key: 'provinciaResidenza',
      autocomplete: ['address-level1'],
      match: /\b(provincia|province|prov|pr|sigla|regione|state|region)\b/,
      antiContext: RX_NASCITA,
      // «Stato di residenza» è il paese (Winbet: id residence-State, già su «Italia»), non la provincia
      exclude: /\b(stato|nazione|country|estero|nascita|birth)\b|rilasc|emission|emess|issue|issued|issuing/,
      value: (p, d) => provinceValueFor(p.provinciaResidenzaSigla, p.provinciaResidenza, d)
    },
    {
      key: 'statoResidenza',
      autocomplete: ['country', 'country-name'],
      match: /\b(stato|nazione|paese|country|nation)\b/,
      antiContext: RX_NASCITA,
      exclude: /\b(stato civile|civile|marital|nascita|birth)\b|rilasc|emission|emess|issue|issued|issuing/,
      value: () => 'Italia'
    },

    /* --- Documento d'identità --- */
    {
      key: 'tipoDocumento',
      match: /\b(tipo di documento|tipo documento|tipodocumento|tipo doc|document ?type|doc ?type|id ?type|id ?card ?type|card ?type|tipologia documento|documento di identita|documento d identita|documento)\b/,
      exclude: /\b(numero|number|rilascio|rilasciato|scadenza|expiry|issued|issue|carica|upload|file|fronte|retro|nazionalita|nationality)\b/,
      value: (p) => p.tipoDocumento
    },
    {
      key: 'numeroDocumento',
      match: /\b(numero documento|numero di documento|numero del documento|num documento|n documento|nr documento|numerodocumento|document ?number|doc ?number|id ?number|id ?card ?number|numero carta|numero patente|numero passaporto|numero identita|doc num|docnum|docnumber)\b/,
      exclude: /\b(telefono|phone|cell|carta di credito|credit ?card|credit|cvv|iban|conto)\b/,
      value: (p) => p.numeroDocumento
    },
    // "Ente di rilascio" come TIPO di ente (Comune / Motorizzazione / Questura…), distinto dal luogo.
    {
      key: 'enteRilascio',
      match: /\b(ente|ente di rilascio|ente rilascio|ente emittente|ente emettitore|tipo ente|autorita di rilascio|autorita emittente|issuing ?authority|issuing ?body|enterilascio|issuer type)\b/,
      // niente "comune" qui: il testo del campo comprende le voci della tendina (Comune, Prefettura…)
      exclude: /\b(data|date|nazion|nation|country)\b/,
      value: (p, d) => {
        const el = d && d.el;
        const tendina = el && (el.tagName === 'SELECT' || /combobox|listbox/.test(el.getAttribute('role') || '') ||
          el.closest?.('mat-select, [role="combobox"], [role="listbox"], .MuiSelect-root, .v-select, .ng-select, .select2-container'));
        // con un campo "luogo/comune di rilascio" a parte, qui va il tipo di ente anche se è testo libero
        const luogoAParte = /(luogo|comune|citta) di rilascio|luogo rilascio/.test(norm((document.body && document.body.innerText || '').slice(0, 20000)));
        return (tendina || luogoAParte) ? enteDiRilascio(p) : (p.rilasciatoDa || enteDiRilascio(p));
      }
    },
    {
      key: 'rilasciatoDa',
      match: /\b(rilasciato da|rilasciata da|rilasciato|rilascio ente|ente|ente di rilascio|ente rilascio|ente emittente|ente emettitore|emettitore|emittente|autorita di rilascio|autorita|emesso da|issued by|issuer|issuing ?authority|issuing ?body|luogo di rilascio|luogo di emissione|luogo emissione|place of issue|rilasciatoda|enterilascio|document release place)\b/,
      exclude: /\b(data|date|nazion|nation|country|paese|stato)\b/,
      value: (p) => p.rilasciatoDa
    },
    {
      key: 'nazionalitaRilascio',
      match: /\b(nazionalita|nazionalita di rilascio|nazione di rilascio|paese di rilascio|stato di rilascio|cittadinanza|citizenship|nationality|issuing ?country|country of issue)\b/,
      exclude: /\b(nascita|birth|residenza)\b/,
      value: (p) => p.nazionalitaRilascio || 'Italia'
    },
    // Alcuni siti spezzano il luogo di rilascio in "Provincia di rilascio" + "Comune di rilascio":
    // vanno riempiti con il comune che ha rilasciato il documento, MAI con quello di residenza.
    {
      key: 'comuneRilascio',
      match: /\b(comune|citta|city|localita|town|place|luogo)\b/,
      context: RX_RILASCIO,
      requireContext: true,
      exclude: /\b(provincia|province|prov|stato|nazione|country|estero|cap|zip|nascita|birth|residenza)\b/,
      value: (p) => p.comuneRilascio || p.rilasciatoDa
    },
    {
      key: 'provinciaRilascio',
      match: /\b(provincia|province|prov|pr|sigla)\b/,
      context: RX_RILASCIO,
      requireContext: true,
      exclude: /\b(stato|nazione|country|estero|nascita|birth|residenza)\b/,
      value: (p, d) => provinceValueFor(p.provinciaRilascioSigla, p.provinciaRilascio, d)
    },
    {
      key: 'dataRilascio',
      match: /\b(data di rilascio|data rilascio|datarilascio|rilasciato il|rilasciata il|issue ?date|date of issue|issued on|data emissione|data di emissione|data dell emissione|emesso il|emessa il)\b/,
      kind: 'date',
      exclude: /\b(scadenza|expiry|expire|nascita|birth)\b/,
      value: (p, d) => formatStoredDate(p.dataRilascio, d)
    },
    {
      key: 'dataScadenza',
      match: /\b(data di scadenza|data scadenza|datascadenza|scadenza|scade il|valido fino|validita|expiry ?date|expiration ?date|expires|valid until|exp date)\b/,
      kind: 'date',
      exclude: /\b(rilascio|issue|nascita|birth|carta di credito|credit ?card|credit|cvv)\b/,
      value: (p, d) => formatStoredDate(p.dataScadenza, d)
    },

    /* --- Contatti --- */
    {
      key: 'telefono',
      autocomplete: ['tel', 'tel-national', 'mobile'],
      match: /\b(telefono|tel|cellulare|cell|mobile|phone|telephone|numero di telefono|recapito telefonico|mobile ?number|phone ?number)\b/,
      exclude: /\b(prefisso|prefix|pref|pre|country ?code|dial ?code|flag|fax|conferma|confirm|ripeti|repeat|otp|codice)\b/,
      value: (p) => p.telefono
    },
    {
      key: 'prefissoTelefono',
      autocomplete: ['tel-country-code'],
      match: /\b(prefisso|prefix|pref|dial ?code|country ?code|phone ?code|intl)\b/,
      exclude: /\b(otp|cap|zip|postal)\b/,
      value: (p, d) => {
        if (d.type === 'select' || d.el.getAttribute('role') === 'combobox') return ['+39', 'Italia (+39)', 'Italia', 'IT', '39', '0039'];
        if (d.maxLength && d.maxLength <= 3) return '39';
        return '+39';
      }
    },
    {
      key: 'email',
      autocomplete: ['email'],
      match: /\b(e ?mail|posta elettronica|indirizzo email|email ?address|mail|pec)\b/,
      exclude: /\b(conferma|confirm|ripeti|repeat|verifica|verify|re ?enter|reinserisci)\b/,
      value: (p) => p.email
    },
    /* --- Credenziali generate --- */
    {
      key: 'username',
      autocomplete: ['username', 'nickname'],
      match: /\b(username|user ?name|nome utente|nomeutente|nickname|nick ?name|nick|alias|login|user ?id|userid|account name|screen ?name|soprannome)\b/,
      exclude: /\b(e ?mail|password|pwd|conferma|confirm|ripeti|repeat)\b/,
      value: (p) => p.__creds?.nickname
    },
    {
      key: 'password',
      autocomplete: ['new-password'],
      match: /\b(password|passwd|pwd|parola chiave|parola d ordine|pass)\b/,
      exclude: /\b(conferma|confirm|ripeti|repeat|verifica|verify|re ?enter|reinserisci|vecchia|old|attuale|current)\b/,
      value: (p) => p.__creds?.password
    },
    {
      key: 'passwordConferma',
      match: /\b(conferma|confirm|ripeti|repeat|verifica|verify|re ?enter|reinserisci)\b.*\b(password|passwd|pwd|pass)\b|\b(password|passwd|pwd|pass)\b.*\b(conferma|confirm|ripeti|repeat|verifica|verify|2|bis)\b|\b(password2|pwd2|passconf|pwdconf|confpass|confirmpassword|password confirmation)\b/,
      value: (p) => p.__creds?.password
    },
    {
      key: 'emailConferma',
      match: /\b(conferma|confirm|ripeti|repeat|verifica|verify|re ?enter|reinserisci)\b.*\b(e ?mail|mail)\b|\b(e ?mail|mail)\b.*\b(conferma|confirm|ripeti|repeat|verifica|verify)\b/,
      value: (p) => p.email
    },

    /* --- Domanda di sicurezza / limite di deposito (tipici dei bookmaker ADM) --- */
    {
      key: 'domandaSegreta',
      match: /\b(domanda segreta|domanda di sicurezza|domanda sicurezza|security ?question|secret ?question|domanda)\b/,
      // "risposta" esclude solo se NON si parla anche di domanda (alcuni siti mettono entrambe nell'aria-label)
      exclude: /^(?!.*\b(domanda|question)\b).*\b(risposta|answer)\b/,
      kind: 'select',
      value: () => '__FIRST_OPTION__' // qualsiasi domanda: conta solo la risposta
    },
    {
      key: 'rispostaSegreta',
      match: /\b(risposta segreta|risposta di sicurezza|risposta|security ?answer|secret ?answer|answer)\b/,
      exclude: /\b(domanda|question)\b/,
      value: (p) => p.rispostaSegreta
    },
    {
      key: 'professione',
      match: /\b(professione|occupazione|lavoro|impiego|attivita lavorativa|condizione professionale|occupation|job|employment|profession)\b/,
      exclude: /\b(datore|azienda|societa|indirizzo|settore)\b/,
      // Ogni sito ha il suo elenco: si prova la professione del profilo, poi i modi
      // diversi di dire "lavoratore dipendente", poi "altro", e in ultimo la prima voce
      value: (p) => {
        const scelta = (p.professione || '').trim();
        const sinonimi = [
          'Lavoratore dipendente', 'Lavoratrice dipendente', 'Dipendente', 'Lavoro dipendente',
          'Impiegato', 'Impiegata', 'Impiegato/a', 'Lavoratore subordinato', 'Dipendente privato',
          'Occupato', 'Occupata', 'Employee', 'Lavoratore', 'Altro', 'Other', 'Altra'
        ];
        return [...(scelta ? [scelta] : []), ...sinonimi, '__FIRST_OPTION__'];
      }
    },
    {
      key: 'pep',
      match: /\b(politicamente esposta|persona politicamente|pep|politically exposed)\b/,
      value: (p) => (p.pepNo ? ['No', 'NO', 'N', '0', 'false'] : '')
    },
    {
      // Periodicità del limite ("Imposta limite ricarica": Giornaliero / Settimanale / Mensile)
      key: 'periodicitaLimite',
      match: /\b(limite|limit|ricarica|deposito|deposit|balance|periodicita|periodo|period|frequenza|cadenza)\b/,
      value: (p) => {
        const scelta = norm(p.periodicitaLimite || 'Mensile');
        if (/giornalier|daily|giorno/.test(scelta)) return ['Giornaliero', 'DD', 'Daily', 'Giorno', 'GG'];
        if (/settiman|weekly/.test(scelta)) return ['Settimanale', 'WW', 'Weekly', 'Settimana'];
        return ['Mensile', 'MM', 'Monthly', 'Mese'];
      }
    },
    {
      key: 'limiteDeposito',
      match: /\b(limite di deposito|limite deposito|limite settimanale|limite di ricarica|limite ricarica|deposit ?limit|balance ?limit|limite|limit|importo|amount)\b/,
      context: /\b(limite|limit|ricarica|deposito|deposit|balance|gioco|gaming)\b/,
      requireContext: true,
      exclude: /\b(puntata|bet|perdita|loss|sessione|session|tempo|time|promo|codice|bonus)\b/,
      value: (p) => p.limiteDeposito
    }
  ];

  /* ------------------------------------------------------------------ */
  /*  Helper per valori composti (data, mese, provincia)                 */
  /* ------------------------------------------------------------------ */

  function buildDateValue(p, d) {
    const { giornoNascita: g, meseNascita: m, annoNascita: a } = p;
    if (!g || !m || !a) return '';
    if (d.type === 'date') return `${a}-${m}-${g}`; // input type=date richiede ISO
    // Prova a dedurre il formato dal placeholder/title NON normalizzato (es. "gg/mm/aaaa", "dd-mm-yyyy", "yyyy-mm-dd")
    const raw = ((d.el.getAttribute('placeholder') || '') + ' ' + (d.el.getAttribute('title') || '') + ' ' + (d.el.getAttribute('data-format') || '')).toLowerCase();
    if (/(yyyy|aaaa)[\s\-/.]*mm[\s\-/.]*(dd|gg)/.test(raw)) {
      const sep = (raw.match(/(?:yyyy|aaaa)([\-/.])mm/) || [])[1] || '-';
      return `${a}${sep}${m}${sep}${g}`;
    }
    const sep = (raw.match(/(?:gg|dd)([\-/.])mm/) || [])[1] || '/';
    return `${g}${sep}${m}${sep}${a}`;
  }

  /** Converte una data salvata come "gg/mm/aaaa" nel formato richiesto dal campo. */
  function formatStoredDate(str, d) {
    const m = String(str || '').match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
    if (!m) return str || '';
    const [, g, mm, a] = m;
    return buildDateValue({ giornoNascita: g, meseNascita: mm, annoNascita: a }, d);
  }

  function monthValueFor(p, d) {
    // Per select/combobox proveremo più candidati; per input testo decidiamo in base al maxlength/placeholder
    if (d.type === 'select' || d.el.getAttribute('role') === 'combobox' || d.el.__crWidgetSelect) {
      return [p.meseNascita, String(parseInt(p.meseNascita, 10)), p.meseNascitaTesto];
    }
    if (d.maxLength === 2 || /\bmm\b/.test(d.attrs)) return p.meseNascita;
    if (/testo|text|nome del mese|month name/.test(d.attrs + d.label)) return p.meseNascitaTesto;
    return p.meseNascita;
  }

  /* ------------------------------------------------------------------ */
  /*  Registro diagnostico: cosa è andato e cosa no                       */
  /*  Si legge toccando il messaggio finale (anche nell'app Android,      */
  /*  dove non c'è una console da aprire).                                */
  /* ------------------------------------------------------------------ */

  const REPORT = { quando: '', indirizzo: '', compilati: [], nonRiusciti: [], nonRiconosciuti: [], errori: [], note: [] };

  function segnala(dove, e) {
    const testo = e && e.message ? e.message : String(e);
    REPORT.errori.push(`${dove}: ${testo}`);
    console.warn('[Compila Registrazione]', dove, e);
    // errori veri del motore (non quelli della pagina): segnalazione con lo stack
    if (dove !== 'errore pagina' && dove !== 'promessa non gestita') {
      try { setTimeout(() => inviaSegnalazione('errore', `${dove}: ${testo}\n${(e && e.stack || '').split('\n').slice(0, 4).join('\n')}`), 0); } catch (_) {}
    }
    try { if (typeof CRBridge !== 'undefined' && CRBridge && CRBridge.log) CRBridge.log(`${dove}: ${testo}`); } catch (_) {}
  }

  try {
    window.addEventListener('error', (e) => {
      if (e && e.filename && /content\.js|extension/.test(e.filename)) segnala('errore pagina', e.message);
    });
    window.addEventListener('unhandledrejection', (e) => segnala('promessa non gestita', e.reason));
  } catch (_) {}

  function testoReport() {
    const righe = [];
    righe.push(`Diagnostica · ${REPORT.quando}`);
    righe.push(REPORT.indirizzo);
    righe.push('');
    righe.push(`COMPILATI (${REPORT.compilati.length}):`);
    REPORT.compilati.forEach((r) => righe.push('  ✔ ' + r));
    if (REPORT.nonRiusciti.length) {
      righe.push('');
      righe.push(`NON RIUSCITI (${REPORT.nonRiusciti.length}):`);
      REPORT.nonRiusciti.forEach((r) => righe.push('  ✖ ' + r));
    }
    if (REPORT.nonRiconosciuti.length) {
      righe.push('');
      righe.push(`CAMPI NON RICONOSCIUTI (${REPORT.nonRiconosciuti.length}):`);
      REPORT.nonRiconosciuti.forEach((r) => righe.push('  ? ' + r));
    }
    if (REPORT.note.length) {
      righe.push('');
      righe.push('NOTE:');
      REPORT.note.forEach((r) => righe.push('  · ' + r));
    }
    if (REPORT.errori.length) {
      righe.push('');
      righe.push(`ERRORI (${REPORT.errori.length}):`);
      REPORT.errori.forEach((r) => righe.push('  ⚠ ' + r));
    }
    return righe.join('\n');
  }

  /* ------------------------------------------------------------------ */
  /*  Segnalazioni automatiche degli errori (anonime)                     */
  /*  Quando il riepilogo è ⚠/⛔ o il motore va in errore, parte una       */
  /*  segnalazione verso un Modulo Google, per correggere il sito nella   */
  /*  versione successiva. MAI valori: solo sito, versione, riepilogo e   */
  /*  struttura dei campi. Si spegne dal Profilo (noSegnalazioni).        */
  /* ------------------------------------------------------------------ */
  const SEGNALAZIONI_URL = 'https://docs.google.com/forms/d/e/1FAIpQLSfx9i6lONH9fx8qt038QzgxjsN5A6qmFDHGlWaAsGiQcV5T4g/formResponse';
  const SEGNALAZIONI_CAMPO = 'entry.1781565148';
  const K_SEGNALATE = 'crSegnalazioniInviate';
  let profiloPerPulizia = null;

  /** Toglie dal testo tutto ciò che potrebbe essere un dato personale. */
  function anonimo(testo) {
    let t = String(testo == null ? '' : testo);
    const p = profiloPerPulizia || {};
    // i valori del profilo, dai più lunghi ai più corti (nome, cognome, CF, documento, email, telefono…)
    const valori = Object.entries(p)
      .filter(([k, v]) => typeof v === 'string' && v.trim().length >= 3 && !/^(flags|pwdLength|nickStyle|avanzamento|tipoDocumento|nazionalitaRilascio|statoNascita|enteRilascio|sesso)/.test(k))
      .map(([, v]) => v.trim()).sort((a, b) => b.length - a.length);
    for (const v of valori) {
      const rx = new RegExp(v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
      t = t.replace(rx, '•');
    }
    return t
      .replace(/[A-Z]{6}\d{2}[A-EHLMPR-T]\d{2}[A-Z]\d{3}[A-Z]/gi, '[CF]')
      .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[email]')
      .replace(/\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b/g, '[IBAN]')
      .replace(/\b[A-Z]{1,3}\d{5,}[A-Z]{0,3}\b/g, '[documento]')
      .replace(/\d{5,}/g, '[numero]');
  }

  /** Struttura dei campi visibili, senza i valori. */
  function strutturaCampi() {
    try {
      return collectFields().filter((el) => isVisible(el) || isVisible(contenitoreTendina(el) || el)).slice(0, 60).map((el) => {
        const errore = (() => { try { return testoErrore(el) || ''; } catch (_) { return ''; } })();
        return [
          el.tagName.toLowerCase() + (el.type && el.tagName === 'INPUT' ? ':' + el.type : '') + (el.getAttribute('role') ? '[' + el.getAttribute('role') + ']' : ''),
          anonimo((labelTextFor(el) || el.getAttribute('aria-label') || el.placeholder || '').slice(0, 60)),
          anonimo(`${el.name || ''}#${el.id || ''}`.slice(0, 60)),
          (el.type === 'checkbox' || el.type === 'radio') ? (el.checked ? 'spuntato' : 'no') : (String(el.value || '').trim() ? 'pieno' : 'vuoto'),
          // Che dato ci ha messo il motore (solo il nome del dato, mai il valore)
          (() => { const r = RIEMPITI.get(el); return r && r.def ? '→' + r.def.key : '→?'; })(),
          el.placeholder ? 'ph:' + anonimo(el.placeholder.slice(0, 40)) : '',
          errore ? 'err:' + anonimo(errore.slice(0, 100)) : ''
        ].filter(Boolean).join(' | ');
      });
    } catch (e) { return ['struttura non disponibile: ' + (e.message || e)]; }
  }

  /**
   * debug = rapporto di ogni passo (Modalità debug nel Profilo): parte anche senza errori e anche
   * con le segnalazioni spente, al massimo 400 al giorno. Sempre anonimo come le segnalazioni.
   */
  async function inviaSegnalazione(tipo, riepilogo, debug = false) {
    try {
      const st = await chrome.storage.local.get([STORAGE_KEY, K_SEGNALATE]);
      const profilo = st[STORAGE_KEY] || {};
      if (debug ? !profilo.debugPassi : profilo.segnalazioni === false) return;
      profiloPerPulizia = profilo;
      const pagina = location.hostname + location.pathname;
      const oggi = new Date().toISOString().slice(0, 10);
      const inviate = Object.fromEntries(Object.entries(st[K_SEGNALATE] || {}).filter(([, d]) => d === oggi));
      if (debug) {
        // ogni passo è un rapporto a sé; tetto giornaliero per non riempire il foglio
        if (Object.keys(inviate).filter((k) => k.startsWith('debug|')).length >= 400) return;
        inviate[`debug|${Date.now()}`] = oggi;
      } else {
        // lo stesso problema sullo stesso sito parte una volta al giorno
        const chiave = `${pagina}|${tipo}|${String(riepilogo).slice(0, 80)}`;
        if (inviate[chiave]) return;
        inviate[chiave] = oggi;
      }
      await chrome.storage.local.set({ [K_SEGNALATE]: inviate });

      const diagnostica = testoReport().split('\n')
        .map((r) => r.replace(/^(\s*✔ [\w]+) = .*/, '$1'))       // dei compilati resta solo il nome del campo
        .map((r) => anonimo(r.replace(/(https?:\/\/[^\s?#]+)[?#]\S*/g, '$1')))   // niente parametri negli indirizzi
        .join('\n');
      const corpo = JSON.stringify({
        v: VERSIONE_MOTORE,
        dove: (typeof CRBridge !== 'undefined' && CRBridge) ? 'app' : 'chrome',
        quando: new Date().toISOString(),
        tipo,
        debug: debug || undefined,
        // identificativo della sessione di registrazione: unisce i passi dello stesso giro
        giro: debug ? (window.__crGiroDebug ||= Math.random().toString(36).slice(2, 8)) : undefined,
        pagina,
        titolo: anonimo(document.title || '').slice(0, 80),
        riepilogo: anonimo(riepilogo).slice(0, 400),
        campi: strutturaCampi(),
        diagnostica: diagnostica.slice(0, 6000)
      }, null, 1).slice(0, 30000);
      const dati = new URLSearchParams({ [SEGNALAZIONI_CAMPO]: corpo }).toString();

      // 1) dall'estensione: il service worker non ha i limiti (CSP) della pagina
      try {
        const r = await chrome.runtime.sendMessage({ type: 'SEGNALAZIONE', url: SEGNALAZIONI_URL, dati });
        if (r && r.ok) return;
      } catch (_) {}
      // 2) app Android: invio nativo
      try { if (typeof CRBridge !== 'undefined' && CRBridge && CRBridge.inviaSegnalazione) { CRBridge.inviaSegnalazione(SEGNALAZIONI_URL, dati); return; } } catch (_) {}
      // 3) ultima spiaggia: dalla pagina
      try { navigator.sendBeacon(SEGNALAZIONI_URL, new Blob([dati], { type: 'application/x-www-form-urlencoded' })); } catch (_) {}
    } catch (_) { /* la segnalazione non deve mai disturbare la compilazione */ }
  }

  /* ------------------------------------------------------------------ */
  /*  Tabella comuni → provincia (comuni.json, ~7900 comuni)              */
  /*  Serve per dedurre la "Provincia di rilascio" dal comune che ha      */
  /*  rilasciato il documento, e per completare provincia di nascita /    */
  /*  residenza quando nel profilo è stato scritto solo il comune.        */
  /* ------------------------------------------------------------------ */
  let comuniPromise = null;
  function loadComuni() {
    if (comuniPromise) return comuniPromise;
    comuniPromise = (async () => {
      if (window.__CR_COMUNI) return window.__CR_COMUNI;           // app Android: iniettata dal bridge
      try {                                                        // via background: aggira la CSP della pagina
        const r = await chrome.runtime.sendMessage({ type: 'GET_COMUNI' });
        if (r && r.comuni) return r;
      } catch (_) { /* nessun background (Android) o service worker addormentato */ }
      try {
        const r = await fetch(chrome.runtime.getURL('comuni.json'));
        if (r.ok) return await r.json();
      } catch (_) { /* risorsa non accessibile da questo frame */ }
      return null;
    })();
    return comuniPromise;
  }

  /** Normalizzazione identica a quella usata per generare le chiavi di comuni.json. */
  function normComune(s) {
    return String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '')
      .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  }
  // "Comune di Potenza Picena", "Questura di Macerata", "Municipio Roma III" → nome del comune
  const RX_ENTE = /^(comune|citta|municipio|questura|prefettura|anagrafe|ufficio anagrafe|ambasciata|consolato|sindaco)\s+(di|del|della|dello|dei|d)?\s*/;
  function siglaProvinciaDi(nome, tab) {
    if (!nome || !tab || !tab.comuni) return '';
    const k = normComune(nome);
    return tab.comuni[k] || tab.comuni[k.replace(RX_ENTE, '').trim()] || '';
  }

  /**
   * Completa nel profilo le province mancanti: dal comune quando manca tutto,
   * oppure il nome esteso dalla sigla (e viceversa) quando ne è scritta solo una.
   */
  async function enrichProvinces(profile) {
    const need = [
      ['Rilascio', profile.comuneRilascio || profile.rilasciatoDa],
      ['Nascita', profile.comuneNascita],
      ['Residenza', profile.comuneResidenza]
    ].filter(([suf]) => !profile['provincia' + suf + 'Sigla'] || !profile['provincia' + suf]);
    if (!need.length) return;
    const tab = await loadComuni();
    if (!tab) return;
    for (const [suf, comune] of need) {
      const kSigla = 'provincia' + suf + 'Sigla', kNome = 'provincia' + suf;
      if (!profile[kSigla] && !profile[kNome] && comune) {
        const sigla = siglaProvinciaDi(comune, tab);
        if (sigla) {
          profile[kSigla] = sigla;
          profile[kNome] = tab.province[sigla] || '';
          console.log(`[Compila Registrazione] provincia ${suf.toLowerCase()} dedotta da "${comune}" → ${sigla} (${profile[kNome]})`);
          continue;
        }
      }
      // Solo la sigla (o solo il nome) scritta a mano nel popup: completa l'altra forma,
      // perché alcune select elencano "Macerata" e altre "MC".
      if (profile[kSigla] && !profile[kNome]) profile[kNome] = tab.province[profile[kSigla].toUpperCase()] || '';
      else if (profile[kNome] && !profile[kSigla]) {
        const n = normComune(profile[kNome]);
        profile[kSigla] = Object.keys(tab.province).find((s) => normComune(tab.province[s]) === n) || '';
      }
    }
  }

  function provinceValueFor(sigla, estesa, d) {
    // Nelle tendine si prova prima il nome esteso: è quello che l'utente vede ("Vicenza"),
    // mentre la sigla resta come alternativa per i menu che elencano "VI"
    if (d.type === 'select' || d.el.getAttribute('role') === 'combobox' || d.el.__crWidgetSelect) return [estesa, sigla].filter(Boolean);
    // Campi con suggerimenti (mat-autocomplete di Planetwin/Lottomatica, datalist, typeahead):
    // la lista filtra per nome, "VI" mostrerebbe Vibo Valentia/Viterbo e non conferma niente
    const el = d.el;
    const suggerimenti = el.getAttribute('aria-autocomplete') || el.getAttribute('list') ||
      /listbox/.test(el.getAttribute('aria-haspopup') || '') || /autocomplete|typeahead|ui-autocomplete/i.test(el.className || '');
    // segnaposto d'esempio con un nome per esteso ("es. Roma") → vuole il nome
    const esempioEsteso = /\b(es|ex|esempio|e\.?g)\b\.?\s*[A-Za-zÀ-ÿ]{4,}/i.test(el.getAttribute('placeholder') || '');
    if (estesa && (suggerimenti || esempioEsteso) && d.maxLength !== 2) return estesa;
    const hint = d.attrs + ' ' + d.label;
    if (d.maxLength === 2 || /\bsigla\b|\babbr\b|\bcode\b|\bpr\b|\(2\)|due lettere/.test(hint)) return sigla;
    if (/estes|complet|nome|name|full/.test(hint)) return estesa;
    return sigla || estesa; // default: sigla (più comune nei form italiani)
  }

  /* ------------------------------------------------------------------ */
  /*  Scoring: assegna ad ogni campo la definizione migliore              */
  /* ------------------------------------------------------------------ */

  /** Vero se il campo sta in un riquadro di ACCESSO (non di registrazione). */
  function isLoginContext(el) {
    // Nomi classici dei campi di accesso (Spring Security, ASP.NET, ecc.). Da soli non bastano:
    // Tombola chiama "LoginDetails.Username/Password" i campi con cui si CREA il conto.
    const idname = norm(`${el.name || ''} ${el.id || ''}`);
    const nomeDaLogin = /\bj (username|password)\b|\blogin\b|\bsignin\b|\blogon\b/.test(idname);
    if (/\bnew password\b/.test(norm(el.getAttribute('autocomplete') || ''))) return false;

    // Il riquadro di accesso è piccolo: si sale fino al primo contenitore con almeno due campi,
    // senza arrivare all'intera pagina (su una pagina di registrazione il box "ACCEDI" sta in alto).
    let box = null, n = el.parentElement;
    for (let i = 0; i < 8 && n && n !== document.body; i++, n = n.parentElement) {
      const quanti = n.querySelectorAll('input:not([type=hidden]), select, textarea').length;
      if (quanti >= 2) { box = n; break; }
    }
    box = box || el.closest('form') || el.parentElement || el;

    const campi = Array.from(box.querySelectorAll('input:not([type=hidden]), select, textarea'))
      .filter((i) => !/^(checkbox|radio|submit|button|image|file)$/i.test(i.type || '') && isVisible(i));
    const txt = norm((box.innerText || box.textContent || '').slice(0, 400));
    const classi = norm(`${box.className || ''} ${box.id || ''}`);
    const nPassword = campi.filter((i) => i.type === 'password').length;

    // Segnali di REGISTRAZIONE dentro quel riquadro: doppia password, cognome, codice fiscale, nascita…
    const campiSignup = campi.some((i) => /cognome|surname|fiscale|nascita|birth|conferma|ripeti|confirm/
      .test(norm(`${i.name || ''} ${i.id || ''} ${i.placeholder || ''}`)))
      // autocomplete="new-password" vuol dire "stai creando un conto", non "stai accedendo"
      || campi.some((i) => /\bnew password\b/.test(norm(i.getAttribute('autocomplete') || '')));
    const testoSignup = /\b(conferma password|ripeti password|conferma email|ripeti email|codice fiscale|data di nascita|domanda segreta|risposta segreta|scegli un nome utente)\b/.test(txt);
    if (nPassword > 1 || campiSignup || testoSignup || campi.length > 4) return false;

    // Segnali di ACCESSO: il testo del riquadro o le sue classi ("login-form", "cg-inputs-login"…)
    const testoLogin = /\b(accedi|login|entra|sign in|recupera password|password dimenticata|hai dimenticato|recupera credenziali|ricordami|resta collegato)\b/.test(txt);
    const classiLogin = /\blogin\b|\baccedi\b|\bsignin\b|\blogin form\b/.test(classi);
    return (testoLogin || classiLogin || nomeDaLogin) && nPassword >= 1;
  }

  function score(def, d) {
    let s = 0;
    const text = `${d.attrs} ${d.label}`;
    const ctx = `${d.label} ${d.section}`;

    // 1. autocomplete standard → match fortissimo
    if (def.autocomplete && d.autocomplete) {
      const tokens = d.autocomplete.split(/\s+/); // es. "section-x shipping given-name" → token singoli
      const hit = def.autocomplete.some((a) => tokens.includes(a.toLowerCase()));
      // ATTENZIONE: molti siti mettono autocomplete="new-password" su campi che password non sono
      // (è un trucco per disattivare il riempimento del browser): fidarsi solo se il campo è davvero password
      const pwdClaim = def.autocomplete.some((a) => /password/.test(a));
      if (hit && (!pwdClaim || d.type === 'password')) s += 100;
    }

    // 2. attributi tecnici (id, name, data-*, placeholder, aria-label...)
    if (def.match.test(d.attrs)) s += 50;
    // 3. label/testo associato
    if (def.match.test(d.label)) s += 40;

    if (s === 0) return 0;

    // Un campo con segnaposto "gg/mm/aaaa" vuole la data INTERA, non solo giorno, mese o anno
    if (/^(giorno|mese|anno)(?!Nascita$)|^(giorno|mese|anno)Nascita$/.test(def.key) &&
        /\b(gg|dd)[\s\/.\-]+mm[\s\/.\-]+(aaaa|yyyy|aa|yy)\b/.test(text)) return 0;

    // Definizioni che valgono solo se un UNICO campo chiede DUE dati insieme (via + civico).
    // Le due parole devono stare nella stessa fonte: altrimenti "Numero civico" dentro una
    // sezione "Indirizzo" (o un name tipo BillingAddress.House) sembrerebbe un campo doppio.
    if (def.requireAlso) {
      // Se l'etichetta parla SOLO del civico ("Numero civico"), il campo doppio non c'entra,
      // qualunque cosa dicano name/id (BillingAddress.House e simili)
      if (d.label && def.requireAlso.test(d.label) && !def.match.test(d.label)) return 0;
      const insieme = (def.match.test(d.label) && def.requireAlso.test(d.label))
        || (def.match.test(d.attrs) && def.requireAlso.test(d.attrs));
      if (!insieme) return 0;
      s += 60; // deve battere 'civico', che su quella label fa match da solo
    }

    // 4. esclusioni
    if (def.exclude && def.exclude.test(text)) s -= 80;

    // 5. contesto (nascita / residenza)
    if (def.context) {
      if (def.context.test(ctx) || def.context.test(d.attrs)) s += 30;
      else if (def.requireContext) s -= 60;
    }
    if (def.antiContext && (def.antiContext.test(ctx) || def.antiContext.test(d.attrs))) s -= 50;

    // Via, civico e CAP si scrivono: una tendina con quel nome è quasi sempre il comune
    // (i name tipo "BillingAddress.ItalyResidentTown" contengono "address" e trarrebbero in inganno)
    if (['via', 'indirizzoCompleto', 'civico', 'cap'].includes(def.key)
      && (d.el.tagName === 'SELECT' || d.el.__crWidgetSelect)) s -= 120;

    // 6. coerenza tipo
    if (def.key === 'email' && d.type === 'email') s += 20;
    if (def.key === 'telefono' && d.type === 'tel') s += 20;
    if (def.kind === 'date' && d.type === 'date') s += 20;
    if (d.type === 'radio' && def.key !== 'sesso') s -= 100;
    // Campi di LOGIN (username/password in un riquadro "Accedi"): mai riempiti con credenziali nuove
    if (['username', 'password', 'passwordConferma'].includes(def.key) && isLoginContext(d.el)) s -= 300;

    // I campi password ricevono SOLO password; gli altri non ricevono mai password
    if (d.type === 'password') s += def.key.startsWith('password') ? 40 : -200;
    else if (def.key.startsWith('password')) s -= 30; // password in un campo non-password: solo se molto esplicito
    // "username" su un input type=email è in realtà l'email di login
    if (def.key === 'username' && d.type === 'email') s -= 100;
    if (def.key === 'sesso' && (d.type === 'radio' || d.type === 'select' || d.el.getAttribute('role') === 'combobox')) s += 10;

    // "Limite ricarica" può essere il PERIODO (Giornaliero/Settimanale/Mensile) o l'IMPORTO:
    // decide il contenuto delle opzioni, non la label.
    if (def.key === 'periodicitaLimite' || def.key === 'limiteDeposito') {
      const opts = d.el.tagName === 'SELECT' ? Array.from(d.el.options).map((o) => o.text).join(' ') : '';
      const isPeriodo = /giornalier|settiman|mensil|daily|weekly|monthly/i.test(opts);
      if (def.key === 'periodicitaLimite') s += isPeriodo ? 60 : -300;
      else if (isPeriodo) s -= 300;
    }

    return s;
  }

  /** Associa ad ogni campo la definizione migliore (senza calcolare i valori). */
  function matchFields(fields) {
    const matches = [];
    for (const d of fields.map(describe)) {
      let best = null, bestScore = 0;
      for (const def of FIELD_DEFS) {
        const sc = score(def, d);
        if (sc > bestScore) { best = def; bestScore = sc; }
      }
      if (best && bestScore >= 40) matches.push({ d, def: best, score: bestScore, etichetta: (d.label || d.attrs || '').slice(0, 40) });
    }

    // Euristica "step codice fiscale" (Lottomatica/GoldBet/Planetwin): comune/provincia/nazione SENZA contesto
    // in una pagina che ha la data di nascita e NESSUN campo indirizzo (via/cap/civico) → sono dati di nascita.
    const keys = new Set(matches.map((m) => m.def.key));
    const hasBirth = ['dataNascita', 'giornoNascita', 'annoNascita'].some((k) => keys.has(k));
    const hasAddress = ['via', 'cap', 'civico'].some((k) => keys.has(k));
    const hasExplicitBirthPlace = ['comuneNascita', 'provinciaNascita'].some((k) => keys.has(k));
    if (hasBirth && !hasAddress && !hasExplicitBirthPlace) {
      const swap = { comuneResidenza: 'comuneNascita', provinciaResidenza: 'provinciaNascita', statoResidenza: 'statoNascita' };
      for (const m of matches) {
        const to = swap[m.def.key];
        if (to && !RX_RESIDENZA.test(m.d.label + ' ' + m.d.section + ' ' + m.d.attrs)) {
          m.def = FIELD_DEFS.find((f) => f.key === to);
        }
      }
    }
    return matches; // ordine del DOM → importante per gli step progressivi
  }

  /**
   * Ordina i campi come stanno nella pagina. È importante: le tendine a catena
   * (nazione → provincia → comune) funzionano solo se il "padre" viene scelto prima del
   * "figlio", altrimenti ogni scelta azzera quella successiva. I widget custom vengono
   * raccolti in coda (e al contrario), quindi senza questo riordino l'ordine sarebbe sbagliato.
   */
  function ordinaPerPagina(lista) {
    return lista.slice().sort((a, b) => {
      const ea = a.d ? a.d.el : a, eb = b.d ? b.d.el : b;
      if (!ea || !eb || ea === eb) return 0;
      let pos = 0;
      try { pos = ea.compareDocumentPosition(eb); } catch (_) { return 0; }
      if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
      if (pos & Node.DOCUMENT_POSITION_PRECEDING) return 1;
      return 0;
    });
  }

  function planFill(fields, profile) {
    return ordinaPerPagina(matchFields(fields)
      .map((m) => ({ ...m, value: m.def.value(profile, m.d) }))
      .filter((m) => (Array.isArray(m.value) ? m.value.some(Boolean) : Boolean(m.value))));
  }

  /* ------------------------------------------------------------------ */
  /*  Scrape: legge i valori già presenti nella pagina → profilo          */
  /* ------------------------------------------------------------------ */

  function readFieldValue(el) {
    if (el.tagName === 'SELECT') {
      const o = el.options[el.selectedIndex];
      return o && o.value ? { value: o.value, text: (o.textContent || '').trim() } : null;
    }
    if (el.type === 'radio') {
      if (!el.checked) return null;
      return { value: el.value, text: labelTextFor(el).trim() };
    }
    const v = (el.isContentEditable ? el.textContent : el.value) || '';
    return v.trim() ? { value: v.trim(), text: v.trim() } : null;
  }

  function scrapePage() {
    const out = {};
    const MESI_ALL = [...MESI, ...MESI_EN];
    for (const { d, def } of matchFields(collectFields())) {
      const r = readFieldValue(d.el);
      if (!r) continue;
      const txt = r.text, val = r.value;
      switch (def.key) {
        case 'nome': case 'cognome': case 'codiceFiscale': case 'via': case 'civico': case 'cap':
        case 'comuneNascita': case 'comuneResidenza': case 'telefono': case 'email':
        case 'numeroDocumento': case 'rilasciatoDa': case 'nazionalitaRilascio': case 'comuneRilascio':
          out[def.key] = txt; break;
        case 'indirizzoCompleto': {
          const m = txt.match(/^(.*?)[,\s]+(\d+[a-zA-Z\/]*)$/);
          if (m) { out.via = m[1].trim(); out.civico = m[2]; } else out.via = txt;
          break;
        }
        case 'nomeCompleto': {
          const [n, ...c] = txt.split(/\s+/); out.nome ||= n; out.cognome ||= c.join(' '); break;
        }
        case 'sesso': {
          const t = norm(txt + ' ' + val);
          out.sesso = /\b(f|femmina|donna|female)\b/.test(t) ? 'F' : /\b(m|maschio|uomo|male)\b/.test(t) ? 'M' : ''; break;
        }
        case 'giornoNascita': out.giornoNascita = val.padStart(2, '0'); break;
        case 'annoNascita': out.annoNascita = val; break;
        case 'meseNascita': {
          const idx = MESI_ALL.findIndex((m) => norm(txt).startsWith(m));
          const n = idx >= 0 ? (idx % 12) + 1 : parseInt(val, 10);
          if (n >= 1 && n <= 12) { out.meseNascita = String(n).padStart(2, '0'); out.meseNascitaTesto = MESI[n - 1][0].toUpperCase() + MESI[n - 1].slice(1); }
          break;
        }
        case 'dataNascita': {
          const m = txt.match(/(\d{4})-(\d{2})-(\d{2})/) || txt.match(/(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})/);
          if (m) {
            const iso = txt.includes('-') && m[1].length === 4;
            out.giornoNascita = (iso ? m[3] : m[1]).padStart(2, '0');
            out.meseNascita = m[2].padStart(2, '0');
            out.annoNascita = iso ? m[1] : m[3];
          }
          break;
        }
        case 'provinciaNascita': case 'provinciaResidenza': case 'provinciaRilascio': {
          const base = def.key;
          const sigla = [val, txt].find((s) => /^[A-Za-z]{2}$/.test(s)) || (txt.match(/\(([A-Za-z]{2})\)/) || [])[1];
          const estesa = [txt, val].find((s) => s.length > 2) || '';
          if (sigla) out[base + 'Sigla'] = sigla.toUpperCase();
          if (estesa) out[base] = estesa.replace(/\s*\([A-Za-z]{2}\)\s*$/, '');
          break;
        }
        case 'tipoDocumento': {
          const t = norm(txt);
          out.tipoDocumento = /patente|licen/.test(t) ? 'Patente' : /passaporto|passport/.test(t) ? 'Passaporto' : /carta|identit|cie|\bci\b/.test(t) ? "Carta d'identità" : txt;
          break;
        }
        case 'dataRilascio': case 'dataScadenza': {
          const m = txt.match(/(\d{4})-(\d{2})-(\d{2})/);
          out[def.key] = m ? `${m[3]}/${m[2]}/${m[1]}` : txt;
          break;
        }
        case 'giornoRilascio': case 'giornoScadenza': case 'annoRilascio': case 'annoScadenza':
        case 'meseRilascio': case 'meseScadenza': {
          const which = def.key.endsWith('Rilascio') ? 'dataRilascio' : 'dataScadenza';
          const parts = (out.__parts ||= {})[which] ||= {};
          if (def.key.startsWith('mese')) {
            const idx = MESI_ALL.findIndex((m) => norm(txt).startsWith(m));
            const n = idx >= 0 ? (idx % 12) + 1 : parseInt(val, 10);
            if (n >= 1 && n <= 12) parts.m = String(n).padStart(2, '0');
          } else if (def.key.startsWith('giorno')) parts.g = val.padStart(2, '0');
          else parts.a = val;
          break;
        }
        default: break; // username/password/conferme: non vanno nel profilo
      }
    }
    // Ricompone le date del documento lette da tre select separati
    for (const [k, p] of Object.entries(out.__parts || {})) {
      if (p.g && p.m && p.a) out[k] = `${p.g}/${p.m}/${p.a}`;
    }
    delete out.__parts;

    // Pagine di sola lettura (schede anagrafiche, riepiloghi): i dati sono testo, non campi
    const letti = scrapeTextPage();
    for (const [k, v] of Object.entries(letti)) if (!out[k]) out[k] = v;
    return out;
  }

  /* ------------------------------------------------------------------ */
  /*  Lettura di una scheda anagrafica di SOLA LETTURA                    */
  /*  (es. BetTools: "Nome" a capo "Sandra", "Codice fiscale" a capo…)    */
  /*  Riconosce le etichette riga per riga, anche in "Etichetta: valore". */
  /* ------------------------------------------------------------------ */

  const MESI_ABBR = ['gen', 'feb', 'mar', 'apr', 'mag', 'giu', 'lug', 'ago', 'set', 'ott', 'nov', 'dic'];

  /** "6 lug 2004", "06/07/2004", "2004-07-06" → {g,m,a} */
  function parseDataLibera(txt) {
    const t = String(txt || '').trim();
    let m = t.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})$/);
    if (m) return { g: m[1].padStart(2, '0'), m: m[2].padStart(2, '0'), a: m[3] };
    m = t.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (m) return { g: m[3], m: m[2], a: m[1] };
    m = t.match(/^(\d{1,2})\s+([a-zàèéìòù]{3,10})\.?\s+(\d{4})$/i);
    if (m) {
      const n = norm(m[2]).slice(0, 3);
      const idx = MESI_ABBR.indexOf(n);
      const idx2 = idx >= 0 ? idx : MESI.findIndex((x) => norm(x).startsWith(n));
      if (idx2 >= 0) return { g: m[1].padStart(2, '0'), m: String(idx2 + 1).padStart(2, '0'), a: m[3] };
    }
    return null;
  }

  const CAMPI_TESTO = [
    [/^nome$/, 'nome'],
    [/^cognome$/, 'cognome'],
    [/^(codice fiscale|cod fiscale|cf)$/, 'codiceFiscale'],
    [/^(e ?mail|posta elettronica|indirizzo e ?mail)$/, 'email'],
    [/^(telefono|cellulare|numero di telefono|recapito)$/, 'telefono'],
    [/^(data di nascita|data nascita|nato il|nata il)$/, '@dataNascita'],
    [/^(citta di nascita|comune di nascita|luogo di nascita|comune nascita)$/, 'comuneNascita'],
    [/^(provincia di nascita|provincia nascita)$/, '@provinciaNascita'],
    [/^(paese di nascita|stato di nascita|nazione di nascita)$/, 'statoNascita'],
    [/^(indirizzo di residenza|indirizzo|via|residenza)$/, '@indirizzo'],
    [/^(citta di residenza|comune di residenza|citta|comune)$/, 'comuneResidenza'],
    [/^(cap di residenza|cap)$/, 'cap'],
    [/^(provincia di residenza|provincia)$/, '@provinciaResidenza'],
    [/^(professione|occupazione|lavoro)$/, 'professione'],
    // documento (possono essercene più d'uno: si tiene quello che scade più tardi)
    [/^(numero|numero documento|numero del documento|n documento)$/, '@docNumero'],
    [/^(data rilascio|data di rilascio|rilasciato il)$/, '@docRilascio'],
    [/^(data scadenza|data di scadenza|scade il)$/, '@docScadenza'],
    [/^(luogo di rilascio|rilasciato da|ente di rilascio|comune di rilascio)$/, '@docLuogo'],
    [/^(tipo di documento|tipo documento)$/, '@docTipo']
  ];

  const RX_TIPO_DOC = /(carta d\W?\s?identita|carta identita|c identita|\bcie\b|patente|passaporto)/;

  function scrapeTextPage() {
    const out = {};
    let testo = '';
    try { testo = document.body ? (document.body.innerText || document.body.textContent || '') : ''; } catch (_) { return out; }
    const righe = testo.split('\n').map((r) => r.trim()).filter((r) => r && r.length < 120);
    if (righe.length < 4) return out;

    const isEtichetta = (r) => CAMPI_TESTO.some(([rx]) => rx.test(norm(r).replace(/[:*]+$/, '')));
    const valori = []; // [chiave, valore] nell'ordine in cui compaiono
    for (let i = 0; i < righe.length; i++) {
      const riga = righe[i];
      // "Etichetta: valore" sulla stessa riga
      const inline = riga.match(/^([^:]{2,40}):\s*(.+)$/);
      const etichetta = norm(inline ? inline[1] : riga).replace(/[:*]+$/, '').trim();
      const def = CAMPI_TESTO.find(([rx]) => rx.test(etichetta));
      if (!def) {
        const t = norm(riga);
        if (RX_TIPO_DOC.test(t) && t.length < 30) valori.push(['@docTipo', riga]);
        continue;
      }
      let valore = inline ? inline[2].trim() : (righe[i + 1] || '').trim();
      if (!inline) {
        if (!valore || isEtichetta(valore)) continue; // etichetta senza valore
        i++;
      }
      if (/^[-–—]+$/.test(valore)) continue; // "–" = non compilato
      valori.push([def[1], valore]);
    }
    if (!valori.length) return out;

    // Documenti: ogni "Numero" apre una scheda nuova
    const docs = [];
    let doc = null;
    for (const [k, v] of valori) {
      if (!k.startsWith('@doc')) {
        if (!out[k] && !k.startsWith('@')) out[k] = v;
        else if (k === '@dataNascita') {
          const d = parseDataLibera(v);
          if (d) {
            out.giornoNascita = d.g; out.meseNascita = d.m; out.annoNascita = d.a;
            out.meseNascitaTesto = MESI[parseInt(d.m, 10) - 1].replace(/^./, (c) => c.toUpperCase());
          }
        } else if (k === '@provinciaNascita' || k === '@provinciaResidenza') {
          const base = k === '@provinciaNascita' ? 'provinciaNascita' : 'provinciaResidenza';
          if (/^[A-Za-z]{2}$/.test(v)) out[base + 'Sigla'] = v.toUpperCase();
          else if (v.length > 2) out[base] = v;
        } else if (k === '@indirizzo') {
          const m = v.match(/^(.*?)[,\s]+(\d+[a-zA-Z\/]*)$/);
          if (m) { out.via = m[1].trim(); out.civico = m[2]; } else out.via = v;
        }
        continue;
      }
      if (k === '@docNumero') {
        // un tipo letto subito prima del numero ("Carta d'identità" come titolo della scheda) va con questo
        if (doc && !doc.numero) doc.numero = v; else { doc = { numero: v }; docs.push(doc); }
        continue;
      }
      // Tipo dopo che la scheda corrente ha già numero e altri dati: è il titolo della scheda successiva
      if (k === '@docTipo' && doc && doc.numero && (doc.tipo || doc.scadenza || doc.rilascio)) { doc = { tipo: v }; docs.push(doc); continue; }
      if (!doc) { doc = {}; docs.push(doc); }
      if (k === '@docRilascio') doc.rilascio = v;
      if (k === '@docScadenza') doc.scadenza = v;
      if (k === '@docLuogo') doc.luogo = v;
      if (k === '@docTipo') doc.tipo = v;
    }
    // Tutti i documenti della scheda (BetTools può averne più d'uno), nel formato del profilo
    const tipoDi = (d) => { const t = norm(d.tipo || ''); return /patente/.test(t) ? 'Patente' : /passaporto|passport/.test(t) ? 'Passaporto' : t ? "Carta d'identità" : ''; };
    const tutti = docs.filter((d) => d.numero).map((d) => {
      const r = parseDataLibera(d.rilascio || ''), sc = parseDataLibera(d.scadenza || '');
      const comune = d.luogo ? d.luogo.split(/\s*[—–-]\s*/)[0].trim() : '';
      return { tipoDocumento: tipoDi(d), numeroDocumento: d.numero.toUpperCase().replace(/\s+/g, ''),
        dataRilascio: r ? `${r.g}/${r.m}/${r.a}` : '', dataScadenza: sc ? `${sc.g}/${sc.m}/${sc.a}` : '',
        rilasciatoDa: comune, comuneRilascio: comune };
    });
    if (tutti.length > 1) out.__documenti = tutti;
    // il documento valido più a lungo è quello buono
    const chiave = (d) => { const p = parseDataLibera(d.scadenza || ''); return p ? `${p.a}${p.m}${p.g}` : '0'; };
    const best = docs.filter((d) => d.numero).sort((a, b) => chiave(b).localeCompare(chiave(a)))[0];
    if (best) {
      out.numeroDocumento = best.numero;
      const r = parseDataLibera(best.rilascio || ''); if (r) out.dataRilascio = `${r.g}/${r.m}/${r.a}`;
      const s = parseDataLibera(best.scadenza || ''); if (s) out.dataScadenza = `${s.g}/${s.m}/${s.a}`;
      if (best.luogo) {
        // "POTENZA PICENA — COMUNE" → comune + ente
        const comune = best.luogo.split(/\s*[—–-]\s*/)[0].trim();
        out.rilasciatoDa = comune;
        out.comuneRilascio = comune;
      }
      const t = norm(best.tipo || testo.slice(0, 4000));
      out.tipoDocumento = /patente/.test(t) ? 'Patente' : /passaporto|passport/.test(t) ? 'Passaporto' : "Carta d'identità";
    }
    // Sesso e data di nascita si ricavano dal codice fiscale se mancano
    const cf = (out.codiceFiscale || '').toUpperCase();
    if (/^[A-Z]{6}\d{2}[A-Z]\d{2}[A-Z]\d{3}[A-Z]$/.test(cf)) {
      const giorno = parseInt(cf.slice(9, 11), 10);
      out.sesso = giorno > 40 ? 'F' : 'M';
      if (!out.annoNascita) {
        const mese = 'ABCDEHLMPRST'.indexOf(cf[8]) + 1;
        const aa = parseInt(cf.slice(6, 8), 10);
        const anno = aa > 30 ? 1900 + aa : 2000 + aa;
        if (mese > 0) {
          out.giornoNascita = String(giorno > 40 ? giorno - 40 : giorno).padStart(2, '0');
          out.meseNascita = String(mese).padStart(2, '0');
          out.meseNascitaTesto = MESI[mese - 1].replace(/^./, (c) => c.toUpperCase());
          out.annoNascita = String(anno);
        }
      }
    }
    return out;
  }

  /* ------------------------------------------------------------------ */
  /*  Upload documento: assegna fronte/retro agli <input type="file">     */
  /* ------------------------------------------------------------------ */

  const DOCS_KEY = 'autofillDocs';

  /**
   * Da data URL a File. Si usa fetch perché regge anche i casi che fanno fallire atob:
   * base64 con a capo o spazi, codifica url-safe, data URL non in base64.
   */
  async function dataUrlToFile(doc) {
    const mime = (String(doc.dataUrl).match(/^data:([^;,]+)/) || [])[1] || doc.type || 'application/octet-stream';
    const nome = doc.name || 'documento';
    try {
      const blob = await (await fetch(doc.dataUrl)).blob();
      return new File([blob], nome, { type: blob.type || mime, lastModified: Date.now() });
    } catch (e) {
      // Ripiego: pulizia del base64 e decodifica a mano
      try {
        let b64 = String(doc.dataUrl).split(',')[1] || '';
        b64 = b64.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
        while (b64.length % 4) b64 += '=';
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return new File([bytes], nome, { type: mime, lastModified: Date.now() });
      } catch (e2) {
        segnala('immagine del documento illeggibile', e2);
        return null;
      }
    }
  }

  function collectFileInputs(root = document, acc = []) {
    if (!root.querySelectorAll) return acc;
    for (const el of root.querySelectorAll('input[type="file"]')) {
      if (!el.disabled && !acc.includes(el)) acc.push(el);
    }
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) collectFileInputs(el.shadowRoot, acc);
      if (el.tagName === 'IFRAME') { try { if (el.contentDocument) collectFileInputs(el.contentDocument, acc); } catch (_) {} }
    }
    return acc;
  }

  function assignFiles(input, files) {
    const dt = new DataTransfer();
    files.forEach((f) => dt.items.add(f));
    let assegnati = false;
    try {
      input.files = dt.files;
      assegnati = !!(input.files && input.files.length);
    } catch (_) {
      // Alcuni browser non permettono l'assegnazione diretta: si prova solo con il drop
    }
    try { input.focus({ preventScroll: true }); } catch (_) {}
    fire(input, 'input');
    fire(input, 'change');
    fire(input, 'blur');
    input.__crCaricato = true;

    // Molti siti moderni non ascoltano l'input ma l'area "trascina qui il file": solo per quelle
    // (vera zona di rilascio) si manda anche il rilascio. Mai sull'intero modulo o su una label:
    // il sito elaborerebbe la stessa foto due volte (sul telefono, memoria esaurita).
    let dropConsegnato = false;
    const zona = input.closest('[class*="dropzone" i], [class*="drop-zone" i], [class*="drop-area" i], [class*="droparea" i], [data-testid*="drop" i], [class*="upload-area" i], [class*="uploader" i]')
      || (!assegnati ? input.parentElement : null);
    if (zona) {
      for (const tipo of ['dragenter', 'dragover', 'drop']) {
        try {
          const ev = new DragEvent(tipo, { bubbles: true, cancelable: true, dataTransfer: dt });
          zona.dispatchEvent(ev);
          if (tipo === 'drop') dropConsegnato = true;
        } catch (_) {
          try {
            const ev = new Event(tipo, { bubbles: true, cancelable: true });
            Object.defineProperty(ev, 'dataTransfer', { value: dt });
            zona.dispatchEvent(ev);
          } catch (__) {}
        }
      }
    }
    return (input.files && input.files.length > 0) || dropConsegnato;
  }

  /** Pulsanti tipo "CARICA DOCUMENTO" che fanno comparire il campo file solo dopo il clic. */
  const RX_PULSANTE_DOC = /^(carica|caricare|allega|aggiungi|invia|upload|seleziona)\b.{0,25}\b(document|foto del document|immagin|carta d identita|fronte|file)/;
  function pulsanteCaricaDocumento() {
    for (const el of document.querySelectorAll('button, [role="button"], a, label, .btn, [class*="upload" i]')) {
      if (!isVisible(el) || el.closest('#cr-autofill-toast, #cr-autofill-btn, #cr-autofill-stop')) continue;
      const t = norm(el.innerText || el.getAttribute('aria-label') || '').replace(/^[^a-z0-9]+/, '');   // via icone/emoji davanti
      if (t.length > 60 || !RX_PULSANTE_DOC.test(t)) continue;
      if (/registr|conferma|invia la richiesta|crea conto/.test(t)) continue;   // mai il pulsante finale
      return el;
    }
    return null;
  }

  /** Se il campo file non c'è ancora, preme "Carica documento" e aspetta che compaia (fino a 3 s). */
  async function apriCaricamento() {
    if (collectFileInputs().length) return true;
    const btn = pulsanteCaricaDocumento();
    if (!btn || btn.dataset.crCaricaPremuto) return false;
    btn.dataset.crCaricaPremuto = '1';
    console.log('[Compila Registrazione] premo', norm(btn.innerText || ''));
    realClick(btn);
    for (let i = 0; i < 12; i++) {
      await sleep(250);
      if (collectFileInputs().length) return true;
    }
    // Niente campo file: il sito vuole la foto dal telefono (QR, link via SMS) o la webcam
    const testo = norm((document.body && document.body.innerText || '').slice(0, 20000));
    if (/qr ?code|inquadra|scansiona|dal tuo (smartphone|telefono|cellulare)|fotocamera|webcam/.test(testo)) {
      (window.__crManualFields ||= []).push({ el: null, label: 'caricamento documento (dal telefono/fotocamera)' });
    } else {
      (window.__crManualFields ||= []).push({ el: null, label: 'caricamento documento (premi tu «' + (btn.innerText || 'Carica documento').trim().slice(0, 30) + '»)' });
    }
    return false;
  }

  /**
   * Foto del documento, lette dallo storage UNA volta per pagina e solo quando servono: sono
   * qualche MB l'una e sul telefono caricarle a ogni compilazione (e a ogni step) faceva
   * chiudere la pagina per mancanza di memoria.
   */
  /* ------------------------------------------------------------------ */
  /*  Più documenti nel profilo: si usa quello attivo, ma se il sito non  */
  /*  accetta quel tipo (es. solo carta d'identità e patente) si passa a  */
  /*  uno che accetta. La scelta vale per tutto il sito (sessionStorage). */
  /* ------------------------------------------------------------------ */
  const CAMPI_DOC = ['tipoDocumento', 'numeroDocumento', 'rilasciatoDa', 'enteRilascio', 'nazionalitaRilascio',
    'comuneRilascio', 'provinciaRilascioSigla', 'provinciaRilascio', 'dataRilascio', 'dataScadenza'];
  const K_DOC_SITO = 'crDocumentoScelto';
  function documentoScelto() { try { return sessionStorage.getItem(K_DOC_SITO) || ''; } catch (_) { return ''; } }
  function famigliaDoc(t) {
    const n = norm(t || '');
    return /patente/.test(n) ? 'patente' : /passaport/.test(n) ? 'passaporto' : /carta|identit|cie|\bci\b/.test(n) ? 'carta' : '';
  }
  /** Tipi di documento offerti dalla tendina del sito (se c'è e si riesce a leggerla). */
  function tipiAccettati(fields) {
    for (const m of matchFields(fields)) {
      if (m.def.key !== 'tipoDocumento') continue;
      const el = m.d.el;
      let voci = [];
      if (el.tagName === 'SELECT') voci = [...el.options].map((o) => o.textContent);
      else if (el.type === 'radio') voci = [...el.getRootNode().querySelectorAll(`input[type="radio"][name="${CSS.escape(el.name || '')}"]`)].map((r) => labelTextFor(r));
      const fam = new Set(voci.map(famigliaDoc).filter(Boolean));
      if (fam.size) return fam;
    }
    return null;
  }
  /** Mette nel profilo (solo per questa compilazione) i dati del documento giusto per il sito. */
  function applicaDocumento(profile, fields) {
    const docs = Array.isArray(profile.documenti) ? profile.documenti.filter((d) => d && (d.numeroDocumento || d.tipoDocumento)) : [];
    if (docs.length < 2) return;
    const attivo = docs[Math.min(Math.max(0, profile.documentoAttivo | 0), docs.length - 1)];
    let scelto = docs.find((d) => d.id && d.id === documentoScelto());
    if (!scelto) {
      const ok = tipiAccettati(fields);
      if (!ok || ok.has(famigliaDoc(attivo.tipoDocumento))) return;
      // fra quelli accettati, quello che scade più tardi
      const scad = (d) => { const m = String(d.dataScadenza || '').match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/); return m ? m[3] + m[2].padStart(2, '0') + m[1].padStart(2, '0') : '0'; };
      scelto = docs.filter((d) => ok.has(famigliaDoc(d.tipoDocumento))).sort((a, b) => scad(b).localeCompare(scad(a)))[0];
      if (!scelto) return;
      try { if (scelto !== attivo && scelto.id) sessionStorage.setItem(K_DOC_SITO, scelto.id); } catch (_) {}
      REPORT.note.push(`il sito non accetta «${attivo.tipoDocumento || 'documento attivo'}»: uso «${scelto.tipoDocumento}»`);
      window.__crFotoDoc = null;
    }
    if (scelto === attivo) return;
    for (const k of CAMPI_DOC) profile[k] = scelto[k] || '';
  }

  /** Unisce i documenti letti da una pagina (es. scheda BetTools) a quelli del profilo. */
  function unisciDocumenti(profilo, letti) {
    const docs = Array.isArray(profilo.documenti) && profilo.documenti.length ? profilo.documenti.map((d) => ({ ...d }))
      : (profilo.numeroDocumento || profilo.tipoDocumento ? [Object.fromEntries(CAMPI_DOC.map((k) => [k, profilo[k] || '']))] : []);
    docs.forEach((d) => { if (!d.id) d.id = 'd' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6); });
    for (const n of letti || []) {
      const uguale = docs.find((d) => d.numeroDocumento && norm(d.numeroDocumento) === norm(n.numeroDocumento || ''));
      if (uguale) { for (const k of CAMPI_DOC) if (n[k]) uguale[k] = n[k]; }
      else docs.push({ id: 'd' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), ...n });
    }
    return docs;
  }

  /** App Android: foto letta a blocchi dal lato nativo, convertita in byte un blocco alla volta. */
  function fotoDaApp(lato) {
    try {
      if (typeof CRBridge === 'undefined' || !CRBridge || !CRBridge.docInizio) return undefined;
      const info = CRBridge.docInizio(lato);
      if (!info) return null;
      const { name, type, len } = JSON.parse(info);
      const PEZZO = 256 * 1024;   // multiplo di 4: ogni blocco base64 si decodifica da solo
      const parti = [];
      for (let i = 0; i < len; i += PEZZO) {
        const bin = atob(CRBridge.docPezzo(i, PEZZO));
        const bytes = new Uint8Array(bin.length);
        for (let k = 0; k < bin.length; k++) bytes[k] = bin.charCodeAt(k);
        parti.push(bytes);
      }
      CRBridge.docFine();
      return new File(parti, name || 'documento', { type: type || 'application/octet-stream', lastModified: Date.now() });
    } catch (e) {
      try { CRBridge.docFine(); } catch (_) {}
      return undefined;   // si riprova con il metodo normale
    }
  }

  async function fotoDocumento() {
    if (window.__crFotoDoc) return window.__crFotoDoc;
    // Documento diverso da quello attivo scelto per questo sito: le sue foto stanno nell'archivio
    const altro = documentoScelto();
    const pre = altro ? altro + ':' : '';
    const fApp = fotoDaApp(pre + 'fronte');
    if (fApp !== undefined) {
      const rApp = fotoDaApp(pre + 'retro');
      if (rApp !== undefined) { window.__crFotoDoc = { fronte: fApp, retro: rApp }; return window.__crFotoDoc; }
    }
    let res = await chrome.storage.local.get(DOCS_KEY);
    let docs = res[DOCS_KEY] || {};
    res = null;
    if (altro) docs = (docs.archivio && docs.archivio[altro]) || {};
    const fronte = docs.fronte ? await dataUrlToFile(docs.fronte) : null;
    const retro = docs.retro ? await dataUrlToFile(docs.retro) : null;
    docs = null;   // via le stringhe base64: restano solo i File (binari, metà memoria)
    window.__crFotoDoc = { fronte, retro };
    return window.__crFotoDoc;
  }

  async function uploadDocuments() {
    // Niente campo file e niente pulsante "Carica documento": le foto non si toccano nemmeno
    if (!collectFileInputs().length && !pulsanteCaricaDocumento()) return 0;
    fase('caricamento foto del documento');
    const { fronte, retro } = await fotoDocumento();
    fase(`foto pronte (${Math.round(((fronte && fronte.size) || 0) / 1024)} KB + ${Math.round(((retro && retro.size) || 0) / 1024)} KB)`);
    if (!fronte && !retro) {
      if (collectFileInputs().length || pulsanteCaricaDocumento()) REPORT.note.push('la pagina chiede un documento ma nel profilo non ci sono foto salvate');
      return 0;
    }
    if (!collectFileInputs().length) await apriCaricamento();

    const inputs = collectFileInputs().filter((el) => {
      // Già caricato (da noi o a mano): non si ricarica a ogni passo/compilazione. Ogni nuovo caricamento
      // fa rielaborare le foto al sito (anteprime, compressione) e sul telefono esaurisce la memoria.
      if (el.__crCaricato || (el.files && el.files.length)) return false;
      const accept = norm(el.getAttribute('accept') || '');
      if (accept && !/image|jpg|jpeg|png|gif|pdf|\*/.test(accept)) return false;
      // Se il sito accetta solo immagini e il documento salvato è un PDF (o viceversa), inutile provarci
      const soloImg = accept && /image|jpg|jpeg|png/.test(accept) && !/pdf|\*/.test(accept);
      const soloPdf = accept && /pdf/.test(accept) && !/image|jpg|jpeg|png|\*/.test(accept);
      const tipi = [fronte, retro].filter(Boolean).map((f) => f.type || '');
      if (soloImg && tipi.length && !tipi.some((t) => t.startsWith('image/'))) return false;
      if (soloPdf && tipi.length && !tipi.some((t) => t === 'application/pdf')) return false;
      // Esclude upload palesemente di altro tipo (avatar, foto profilo, CV...)
      const ctx = norm(describe(el).label + ' ' + describe(el).attrs);
      return !/\b(avatar|profilo|profile|cv|curriculum|logo|foto profilo|selfie)\b/.test(ctx);
    });
    if (!inputs.length) {
      if (collectFileInputs().some((el) => el.__crCaricato || (el.files && el.files.length))) return 0;   // già fatto
      const tutti = collectFileInputs().length;
      if (tutti) REPORT.note.push(`${tutti} campi file presenti ma nessuno adatto (formato non accettato o campo di altro tipo)`);
      return 0;
    }
    REPORT.note.push(`campi per il documento trovati: ${inputs.length}`);

    let n = 0;
    const isRetro = (el) => /\b(retro|back|rear|verso|lato b|2)\b/.test(norm(describe(el).label + ' ' + describe(el).attrs));

    if (inputs.length === 1) {
      const el = inputs[0];
      const files = el.multiple ? [fronte, retro].filter(Boolean) : [fronte || retro];
      if (assignFiles(el, files)) n += files.length;
      else REPORT.nonRiusciti.push('caricamento documento (il sito non ha accettato il file)');
    } else {
      // Due o più input: cerca esplicitamente "retro"; altrimenti primo = fronte, secondo = retro
      let retroInput = inputs.find(isRetro);
      let fronteInput = inputs.find((el) => el !== retroInput);
      if (!retroInput) { fronteInput = inputs[0]; retroInput = inputs[1]; }
      if (fronte && fronteInput) { if (assignFiles(fronteInput, [fronte])) n++; else REPORT.nonRiusciti.push('fronte documento'); }
      await sleep(DELAY_MIN);
      if (retro && retroInput) { if (assignFiles(retroInput, [retro])) n++; else REPORT.nonRiusciti.push('retro documento'); }
    }
    return n;
  }

  /* ------------------------------------------------------------------ */
  /*  Scrittura "nativa" con bypass framework                            */
  /* ------------------------------------------------------------------ */

  function nativeSetter(el) {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype
      : el.tagName === 'SELECT' ? HTMLSelectElement.prototype
        : HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    return desc && desc.set;
  }

  function fire(el, type, init = {}) {
    const base = { bubbles: true, cancelable: true, composed: true, ...init };
    let ev;
    if (type.startsWith('key')) ev = new KeyboardEvent(type, base);
    else if (type === 'input') ev = new InputEvent(type, { ...base, inputType: 'insertText', data: init.data ?? null });
    else if (type === 'focus' || type === 'blur') ev = new FocusEvent(type, { ...base, bubbles: false });
    else ev = new Event(type, base);
    el.dispatchEvent(ev);
  }

  /**
   * Click "realistico": pointerdown → mousedown → pointerup → mouseup → click (+ mouseenter prima).
   * Molti componenti React/Vue (es. Eurobet) selezionano l'opzione su onPointerDown, non su click.
   */
  function realClick(el) {
    if (!el) return;
    const base = { bubbles: true, cancelable: true, composed: true, button: 0, buttons: 1 };
    const ptr = { ...base, pointerId: 1, pointerType: 'mouse', isPrimary: true };
    const PE = typeof PointerEvent === 'function' ? PointerEvent : MouseEvent;
    try { el.dispatchEvent(new MouseEvent('mouseover', base)); el.dispatchEvent(new MouseEvent('mouseenter', { ...base, bubbles: false })); } catch (_) {}
    try { el.dispatchEvent(new PE('pointerdown', ptr)); } catch (_) {}
    el.dispatchEvent(new MouseEvent('mousedown', base));
    try { el.dispatchEvent(new PE('pointerup', { ...ptr, buttons: 0 })); } catch (_) {}
    el.dispatchEvent(new MouseEvent('mouseup', { ...base, buttons: 0 }));
    const annullato = !el.dispatchEvent(new MouseEvent('click', { ...base, buttons: 0 }));
    // Un click "finto" non fa partire i link: con href="javascript:…" o "#" serve il metodo
    // click() dell'elemento, che esegue davvero l'azione.
    if (el.tagName === 'A' && /^(javascript:|#)/i.test(el.getAttribute('href') || '')) {
      if (!annullato) { try { el.click(); } catch (_) {} }
      // Chrome non lascia che un'estensione faccia partire un indirizzo "javascript:":
      // il codice del link va consegnato alla pagina, che lo esegue da sé (BetFlag: __doPostBack)
      eseguiJavascriptHref(el);
    }
  }

  /**
   * Esegue nella pagina il codice di un link href="javascript:…".
   * Lo script creato da noi non sempre parte (il contesto dell'estensione è separato), quindi
   * il lavoro vero lo fa il service worker con chrome.scripting nel "mondo" della pagina.
   */
  function eseguiJavascriptHref(el) {
    const href = el.getAttribute('href') || '';
    if (!/^javascript:/i.test(href)) return false;
    let codice = href.replace(/^javascript:/i, '').trim();
    try { codice = decodeURIComponent(codice); } catch (_) {}
    if (!codice || /^void\(0\);?$/.test(codice)) return false;

    // Caso frequentissimo sui siti ASP.NET (BetFlag, Betpoint): __doPostBack('TARGET','ARG').
    // Si può fare senza eseguire codice: basta riempire i due campi nascosti e inviare il form,
    // cosa che l'estensione può fare direttamente.
    const pb = codice.match(/__doPostBack\(\s*['"]([^'"]*)['"]\s*,\s*['"]([^'"]*)['"]\s*\)/);
    if (pb) {
      const form = el.closest('form') || document.forms[0];
      const target = form && form.querySelector('input[name="__EVENTTARGET"]');
      const arg = form && form.querySelector('input[name="__EVENTARGUMENT"]');
      if (form && target) {
        const setter = nativeSetter(target);
        if (setter) setter.call(target, pb[1]); else target.value = pb[1];
        if (arg) { const sa = nativeSetter(arg); if (sa) sa.call(arg, pb[2]); else arg.value = pb[2]; }
        REPORT.note.push(`invio il modulo del sito (postback "${pb[1].slice(0, 40)}")`);
        try { form.submit(); return true; } catch (e) { segnala('invio form postback', e); }
      }
    }
    REPORT.note.push('eseguo il codice del link tramite il service worker');
    let viaSfondo = false;
    try {
      chrome.runtime.sendMessage({ type: 'RUN_IN_PAGE', code: codice }, (res) => {
        void chrome.runtime.lastError;
        viaSfondo = !!(res && res.ok);
        if (!viaSfondo) iniettaScript(codice);
      });
      return true;
    } catch (e) { segnala('link javascript', e); }
    return iniettaScript(codice);
  }

  function iniettaScript(codice) {
    try {
      const s = document.createElement('script');
      s.textContent = codice;
      (document.head || document.documentElement).appendChild(s);
      s.remove();
      return true;
    } catch (e) { segnala('iniezione script', e); return false; }
  }

  /** Sequenza completa di eventi che simula la digitazione utente. */
  function fireTypingSequence(el, value) {
    const lastChar = String(value).slice(-1);
    fire(el, 'keydown', { key: lastChar });
    fire(el, 'keypress', { key: lastChar });
    fire(el, 'input', { data: String(value) });
    fire(el, 'keyup', { key: lastChar });
    fire(el, 'change');
  }

  function setTextValue(el, value) {
    el.focus();
    fire(el, 'focus');
    fire(el, 'focusin');

    if (el.isContentEditable && el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA') {
      el.textContent = value;
      fire(el, 'input', { data: value });
      fire(el, 'change');
    } else {
      const setter = nativeSetter(el);
      // Prima svuota (alcuni framework ignorano un "input" se il valore non cambia)
      if (setter) setter.call(el, ''); else el.value = '';
      fire(el, 'input', { data: '' });
      if (setter) setter.call(el, value); else el.value = value;
      fireTypingSequence(el, value);
    }

    fire(el, 'blur');
    fire(el, 'focusout');
    el.blur();
  }

  /* ------------------------------------------------------------------ */
  /*  Gestori specializzati                                              */
  /* ------------------------------------------------------------------ */

  /** Candidati alternativi per il valore (es. mese "03" / "3" / "Marzo"; sesso "M"/"Maschio"). */
  function candidatesFor(def, value) {
    const list = Array.isArray(value) ? value.filter(Boolean) : [value];
    if (def.key === 'sesso') {
      const v = norm(value);
      if (v === 'm') return ['M', 'Maschio', 'Maschile', 'Uomo', 'Male', 'Man', 'Masculine', '1'];
      if (v === 'f') return ['F', 'Femmina', 'Femminile', 'Donna', 'Female', 'Woman', 'Feminine', '2'];
    }
    if (def.key.startsWith('mese')) {
      const n = parseInt(list[0], 10);
      if (n >= 1 && n <= 12) list.push(MESI[n - 1], MESI_EN[n - 1], String(n).padStart(2, '0'), String(n));
    }
    if (def.key.startsWith('stato') || def.key === 'nazionalitaRilascio') list.push('Italia', 'Italy', 'Italiana', 'IT', 'ITA');
    if (def.key === 'tipoDocumento') {
      const v = norm(list[0]);
      // CIE: prima le scritture "elettronica", altrimenti vince la voce "Carta di identità" semplice
      if (/elettronic|\bcie\b/.test(v)) list.push('Carta di identità elettronica', "Carta d'identità elettronica", 'Carta identità elettronica', 'CIE');
      if (/carta|identita|\bci\b|cie/.test(v)) list.push("Carta d'identità", 'Carta di identità', 'Carta identità', "Carta d'identità elettronica", 'CIE', 'CI', 'Identity card', 'ID card');
      else if (/patente|licen/.test(v)) list.push('Patente', 'Patente di guida', 'Driving licence', 'Driver license');
      else if (/passaporto|passport/.test(v)) list.push('Passaporto', 'Passport');
    }
    return [...new Set(list.filter(Boolean))];
  }

  function fillSelect(el, def, value) {
    const cands = candidatesFor(def, value);
    const options = Array.from(el.options);
    const found = findOption(options, cands);
    if (!found) return false;
    return commitSelect(el, found);
  }

  // Testi segnaposto delle tendine: "Seleziona", "Scegli", "Sfoglia" (traduzione di "Browse"), "Select"…
  const RX_SEGNAPOSTO = /selezion|scegli|choose|^select|sfoglia|^browse|^pick|^--/;
  const isPlaceholderOption = (o) => !o.value || o.value === '-1' || o.value === '0' && /selez|scegli|select|choose|sfoglia|browse|-{2,}/i.test(o.textContent)
    || /^(seleziona|scegli|select|choose|sfoglia|browse|-+|\.\.\.|)$/i.test((o.textContent || '').trim()) || o.disabled;

  /**
   * Un select è "vuoto" se non ha una voce vera scelta. Non basta guardare il valore: molti siti
   * mettono "Seleziona" con valore "0" o "-1", e il campo sembrava già compilato (comune di nascita
   * mai ritentato, riepilogo "Tutto compilato" con il sito che dice "Inserisci il comune").
   */
  function selectVuoto(el) {
    if (!el || el.tagName !== 'SELECT') return false;
    if (!el.value) return true;
    const o = el.options[el.selectedIndex];
    return !o || isPlaceholderOption(o);
  }

  /** Cerca l'opzione migliore fra i candidati (match esatto → prefisso/contenimento → opzione contenuta nel candidato). */
  function findOption(options, cands) {
    // "__FIRST_OPTION__" è l'ultima spiaggia: prima si provano davvero tutti i candidati
    const ripiego = cands.includes('__FIRST_OPTION__');
    cands = cands.filter((c) => c !== '__FIRST_OPTION__');
    if (!cands.length) return ripiego ? (options.find((o) => !isPlaceholderOption(o)) || null) : null;
    let found = null;
    // 1) match esatto (loose) su value o text
    for (const c of cands) {
      found = options.find((o) => looseEquals(o.value, c) || looseEquals(o.textContent, c));
      if (found) break;
    }
    // 2) match per prefisso/contenimento sul testo (es. "Roma (RM)", "Italia (+39)")
    if (!found) {
      for (const c of cands) {
        const nc = norm(c);
        if (nc.length < 2) continue;
        // Una sigla corta ("VI") va presa solo in forme esplicite: "Vicenza (VI)", "VI - Vicenza".
        // Altrimenti il prefisso pescherebbe "Vibo Valentia", che viene prima in ordine alfabetico.
        const corta = nc.length <= 3;
        found = options.find((o) => {
          const t = norm(o.textContent), v = norm(o.value);
          if (corta) return v === nc || t.includes(`(${nc})`) || t.includes(` ${nc} `) || t.endsWith(` ${nc}`) || t.startsWith(`${nc} `);
          return t.startsWith(nc) || t.includes(` ${nc} `) || t.includes(`(${nc})`) || t.endsWith(` ${nc}`) || v.startsWith(nc);
        });
        if (found) break;
      }
    }
    // 3) testo dell'opzione contenuto nel candidato (es. opzione "Comune" vs valore "Comune di Roma")
    if (!found) {
      for (const c of cands) {
        const nc = norm(c);
        found = options.find((o) => { const t = norm(o.textContent); return t.length >= 4 && !isPlaceholderOption(o) && nc.startsWith(t); });
        if (found) break;
      }
    }
    if (!found && ripiego) found = options.find((o) => !isPlaceholderOption(o)) || null;
    return found || null;
  }

  function commitSelect(el, found) {
    try { el.focus(); } catch (_) {}
    fire(el, 'focus');
    const setter = nativeSetter(el);
    if (setter) setter.call(el, found.value); else el.value = found.value;
    el.selectedIndex = found.index;
    fire(el, 'input');
    fire(el, 'change');
    fire(el, 'blur');
    // Select "potenziato" (select2/chosen): avvisa anche la libreria via jQuery, se presente
    const c = enhancedSelectContainer(el);
    if (c) {
      try { const $ = el.ownerDocument.defaultView.jQuery; if ($) $(el).trigger('change'); } catch (_) {}
    }
    return true;
  }

  /**
   * Select nascosto con UI select2/chosen e opzioni caricate via AJAX (William Hill "Comune di nascita"):
   * apre la tendina custom, digita nella casella di ricerca, attende i risultati e clicca quello giusto.
   */
  async function fillEnhancedSelectViaUI(sel, def, value) {
    const container = enhancedSelectContainer(sel);
    if (!container) return false;
    const cands = candidatesFor(def, value);
    const toggle = container.querySelector('[role="combobox"], .select2-selection, .chosen-single, .selectize-input') || container;
    for (const c of cands) {
      realClick(toggle);
      await sleep(DROPDOWN_WAIT);
      // Casella di ricerca: dentro il dropdown (spesso appeso al body) o l'elemento attivo
      const doc = sel.ownerDocument;
      let search = doc.querySelector('.select2-container--open .select2-search__field, .select2-dropdown .select2-search__field, .chosen-container-active .chosen-search-input, .selectize-dropdown.active input, [role="listbox"] input, .select2-search__field');
      if (!search && doc.activeElement && doc.activeElement.tagName === 'INPUT' && doc.activeElement !== sel) search = doc.activeElement;
      if (search) {
        setTextValueNoBlur(search, c);
        await sleep(DROPDOWN_WAIT + 400); // AJAX
      }
      const opts = findDropdownOptions(search || toggle).filter((o) => !/nessun risultato|no results|searching|ricerca/i.test(o.textContent));
      if (opts.length) {
        const nc = norm(c);
        const pick = opts.find((o) => looseEquals(o.textContent, c))
          || opts.find((o) => norm(o.textContent).startsWith(nc))
          || opts.find((o) => norm(o.textContent).includes(`(${nc})`))
          || opts.find((o) => norm(o.textContent).includes(nc))
          || (opts.length === 1 ? opts[0] : null);
        if (pick) {
          realClick(pick);
          await sleep(150);
          if (sel.value || !isPlaceholderOption(sel.options[sel.selectedIndex] || { value: '' })) return true;
          // alcune UI aggiornano solo il testo visibile: consideriamo riuscito se il contenitore mostra il valore
          if (norm(container.textContent).includes(nc.slice(0, 4))) return true;
        }
      }
      // chiudi la tendina prima del prossimo tentativo
      fire(search || toggle, 'keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27 });
      await sleep(80);
    }
    return false;
  }

  /** Input readonly + lista di opzioni custom (Eurobet): clicca il campo, poi l'opzione giusta. */
  async function fillCustomSelectToggle(el, def, value) {
    const cands = candidatesFor(def, value);
    const container = el.closest('.forms__input-select, .custom-select, .dropdown, .select-wrapper') || el.parentElement;
    const listOptions = () => Array.from(container.querySelectorAll('[role="option"], li, .option')).filter((o) => (o.textContent || '').trim());
    // Apri SEMPRE la tendina come farebbe l'utente: focus + click sull'input (il componente entra in stato "aperto").
    // Se l'input è solo il "gemello" nascosto di un widget (Material UI), si clicca il controllo visibile.
    const radice = el.closest('.MuiInputBase-root, .MuiSelect-root, .mat-mdc-select, .ant-select');
    const visibile = (radice && radice.querySelector('.MuiSelect-select, .mat-mdc-select-trigger, [role="combobox"], [role="button"]')) || el;
    try { el.focus(); } catch (_) {}
    fire(el, 'focus'); fire(el, 'focusin');
    realClick(visibile);
    if (visibile !== el) { await sleep(150); if (!findDropdownOptions(el).length) realClick(el); }
    await sleep(DROPDOWN_WAIT);
    let opts = listOptions();
    if (!opts.length) opts = findDropdownOptions(el);
    if (!opts.length) return false;
    for (const c of cands) {
      const nc = norm(c);
      const pick = opts.find((o) => looseEquals(o.textContent, c) || looseEquals(o.getAttribute('value') || '', c))
        || opts.find((o) => norm(o.textContent).startsWith(nc))
        || opts.find((o) => norm(o.textContent).includes(`(${nc})`) || norm(o.textContent).includes(nc));
      if (pick) {
        pick.scrollIntoView?.({ block: 'nearest' });
        realClick(pick);
        await sleep(200);
        if (el.value) { fire(el, 'blur'); return true; }
        // fallback: imposta direttamente il valore e scatena change
        const setter = nativeSetter(el); if (setter) setter.call(el, pick.textContent.trim()); else el.value = pick.textContent.trim();
        fire(el, 'input'); fire(el, 'change');
        return true;
      }
    }
    fire(el, 'keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27 });
    return false;
  }

  /**
   * Widget "select" puro (div cliccabile senza input/select, es. bet365 svn-FieldSelect):
   * click reale → compare una lista → clicca l'opzione che corrisponde al valore.
   */
  /** Evidenzia un campo che l'utente deve completare a mano (siti che rifiutano i click simulati). */
  function markManual(el, label) {
    try {
      el.style.outline = '3px solid #f59e0b';
      el.style.outlineOffset = '2px';
      el.scrollIntoView?.({ block: 'center' });
    } catch (_) {}
    // Si tiene anche l'elemento: se più tardi il campo viene compilato, l'avviso va ritirato
    (window.__crManualFields ||= []).push({ el, label });
  }

  async function fillWidgetSelect(el, def, value) {
    const cands = candidatesFor(def, value);
    const origText = (el.textContent || '').trim();
    const doc = el.ownerDocument;
    const changed = () => (el.textContent || '').trim() !== origText;

    // Selettore MIRATO per le voci di una tendina (scansionare tutto il DOM blocca le pagine pesanti)
    const OPT_SEL = 'li, [role="option"], [class*="option" i], [class*="item" i], [class*="row" i]';
    const MAX_OPTS = 400;
    const textOk = (n) => { const t = (n.textContent || '').trim(); return t && t.length <= 60; };
    const listOptions = () => {
      const out = [];
      for (const n of doc.querySelectorAll(OPT_SEL)) {
        if (out.length >= MAX_OPTS) break;
        if (n === el || n.contains(el) || !textOk(n)) continue;
        if (n.querySelector('select, textarea, button')) continue;
        const inner = n.querySelectorAll('input');
        if (Array.from(inner).some((i) => !/^(radio|checkbox|hidden)$/i.test(i.type || '') && isVisible(i))) continue;
        if (!isVisible(n)) continue;
        out.push(n);
      }
      return out;
    };

    const before = new Set(listOptions()); // voci già visibili prima di aprire
    const openAttempts = [
      () => { try { el.focus(); } catch (_) {} realClick(el); },
      () => { const c = el.firstElementChild; if (c) realClick(c); else realClick(el); }
    ];

    let sawOptions = false;
    for (const open of openAttempts) {
      open();
      await sleep(DROPDOWN_WAIT + 150);
      let opts = listOptions().filter((n) => !before.has(n));
      if (!opts.length) opts = findDropdownOptions(el).filter((n) => textOk(n));
      if (!opts.length) { fire(el, 'keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27 }); continue; }
      sawOptions = true;

      for (const c of cands) {
        const nc = norm(c);
        if (!nc) continue;
        // Con una sigla corta ("VI") niente prefisso/contenimento: pescherebbe "Vibo Valentia"
        const corta = nc.length <= 3;
        const matchers = corta ? [
          (n) => looseEquals(n.textContent, c),
          (n) => norm(n.textContent).startsWith(nc + ' ') || norm(n.textContent).startsWith(nc + '('),
          (n) => norm(n.textContent).includes('(' + nc + ')'),
          (n) => norm(n.textContent).endsWith(' ' + nc)    // "Ancona - AN"
        ] : [
          (n) => looseEquals(n.textContent, c),
          (n) => norm(n.textContent).startsWith(nc + ' ') || norm(n.textContent).startsWith(nc + '('),
          (n) => norm(n.textContent).includes('(' + nc + ')'),
          (n) => norm(n.textContent).endsWith(' ' + nc),
          (n) => norm(n.textContent).startsWith(nc),
          (n) => norm(n.textContent).includes(nc)
        ];
        let pick = null;
        for (const m of matchers) {
          const found = opts.filter(m);
          if (found.length) { pick = found.reduce((a, b) => (a.contains(b) ? b : a)); break; }
        }
        if (!pick) continue;
        try { pick.scrollIntoView?.({ block: 'nearest' }); } catch (_) {}
        const row = pick.closest('li, [role="option"]') || pick.parentElement?.closest('[class*="option" i]') || pick;
        const radio = (row || pick).querySelector?.('input[type="radio"], input[type="checkbox"], input');
        for (const target of [...new Set([pick, pick.parentElement, row, radio].filter(Boolean))]) {
          realClick(target);
          if (target === radio && !radio.checked) { try { radio.click(); } catch (_) {} }
          await sleep(180);
          if (changed()) return true;
        }
      }
      fire(el, 'keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27 });
      await sleep(120);
    }

    // Il sito rifiuta i click simulati (alcuni accettano solo eventi utente reali): lo segnaliamo
    if (sawOptions) markManual(el, origText.replace(/^selez\w*\s+(la|il|lo)?\s*(tua|tuo)?\s*/i, '').slice(0, 30) || (def.key));
    return false;
  }

  /** Combobox non-input (span/div, es. select2 senza select sorgente): apre, cerca, sceglie. */
  async function fillWidgetCombobox(el, def, value) {
    const cands = candidatesFor(def, value);
    const doc = el.ownerDocument;
    for (const c of cands) {
      realClick(el);
      await sleep(DROPDOWN_WAIT);
      let search = doc.querySelector('.select2-container--open .select2-search__field, .select2-search__field, [role="listbox"] input, .dropdown-menu input, [role="dialog"] input[type="search"], input[type="search"]:focus');
      if (!search && doc.activeElement && doc.activeElement.tagName === 'INPUT') search = doc.activeElement;
      if (search) { setTextValueNoBlur(search, c); await sleep(DROPDOWN_WAIT + 400); }
      const opts = findDropdownOptions(search || el).filter((o) => !/nessun risultato|no results|searching|ricerca/i.test(o.textContent));
      const nc = norm(c);
      const pick = opts.find((o) => looseEquals(o.textContent, c)) || opts.find((o) => norm(o.textContent).startsWith(nc)) || opts.find((o) => norm(o.textContent).includes(nc));
      if (pick) {
        realClick(pick);
        await sleep(150);
        return true;
      }
      fire(search || el, 'keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27 });
      await sleep(80);
    }
    return false;
  }

  function fillRadio(el, def, value) {
    const root = el.getRootNode();
    const group = el.name ? Array.from(root.querySelectorAll(`input[type="radio"][name="${CSS.escape(el.name)}"]`)) : [el];
    const cands = candidatesFor(def, value).map(norm);
    // Confronto su value, poi su token di id/aria-label/data-* (Betfair: id="gender-male"), poi sulla label
    const tokensOf = (r) => norm([r.value, r.id, r.getAttribute('aria-label'), r.getAttribute('data-value'), r.getAttribute('title')].join(' ')).split(' ');
    const target = group.find((r) => cands.includes(norm(r.value)))
      || group.find((r) => { const t = tokensOf(r); return cands.some((c) => c.length > 1 && t.includes(c)); })
      || group.find((r) => {
        const lbl = norm(labelTextFor(r));
        return cands.some((c) => c.length > 1 && (lbl === c || lbl.startsWith(c + ' ') || lbl.includes(` ${c}`) || lbl.includes(` ${c} `)));
      });
    if (!target) return false;

    // 1) Click sulla label associata (è ciò che fa l'utente con i radio custom: la label è l'elemento visibile)
    let lbl = null;
    if (target.id) { try { lbl = root.querySelector(`label[for="${CSS.escape(target.id)}"]`); } catch (_) {} }
    if (!lbl) lbl = target.closest('label');
    if (lbl) lbl.click();

    // 2) Click diretto sull'input (funziona anche se display:none) se la label non ha avuto effetto
    if (!target.checked) { try { target.focus(); } catch (_) {} target.click(); }

    // 3) Fallback: forza checked + eventi
    if (!target.checked) { target.checked = true; fire(target, 'input'); fire(target, 'change'); }

    // Alcuni framework ascoltano il change anche se checked è già impostato dal click
    fire(target, 'change');
    return target.checked;
  }

  /** Trova la tendina di suggerimenti apparsa dopo la digitazione in un combobox. */
  function findDropdownOptions(el) {
    const roots = [el.getRootNode(), document];
    const selectors = [
      '[role="listbox"] [role="option"]', '[role="option"]',
      '.autocomplete-item, .autocomplete__option, .suggestion, .suggestions li, .dropdown-item, .dropdown-menu li',
      // Betpassion: .suggestion-box > .suggestion-box-option; altri: suggestion-item, autocomplete-option…
      '.suggestion-box-option, .suggestion-item, .suggestions-item, .suggestion-option, .autocomplete-option, .autocomplete-suggestion, .typeahead-option, [class*="suggestion-box"] > div',
      '.select2-results__option, .ui-menu-item, .mat-option, .mat-mdc-option, .v-list-item, .MuiAutocomplete-option, .el-select-dropdown__item, .ant-select-item-option, .ng-option, .vs__dropdown-option, .choices__item--selectable, .ts-dropdown .option, .tt-suggestion, .pac-item'
    ];
    // Se aria-controls / aria-owns punta a un listbox, usalo per primo
    const ctrlId = el.getAttribute('aria-controls') || el.getAttribute('aria-owns') || el.getAttribute('list');
    if (ctrlId) {
      const box = document.getElementById(ctrlId) || el.getRootNode().getElementById?.(ctrlId);
      if (box) {
        // Il menu indicato da aria-controls è per forza quello di questo campo: se da chiuso
        // ha altezza 0 (Tombola) le voci risultano "invisibili", ma vanno usate lo stesso.
        const tutte = Array.from(box.querySelectorAll('[role="option"], li, option, div')).filter((o) => (o.textContent || '').trim());
        const visibili = tutte.filter(isVisible);
        const opts = visibili.length ? visibili : tutte;
        if (opts.length) return opts;
      }
    }
    for (const root of roots) {
      for (const sel of selectors) {
        const opts = Array.from(root.querySelectorAll(sel)).filter((o) => isVisible(o) && (o.textContent || '').trim());
        if (opts.length) return opts;
      }
    }
    return [];
  }

  /** Righe di servizio di una tendina ("Caricamento…", "Nessun risultato"): non sono voci da scegliere. */
  const RIGA_SERVIZIO = /^(caricamento|loading|ricerca in corso|ricerca\.*$|searching|nessun|no items|no results|not found|digita|type to search|inserisci almeno|scrivi almeno)/i;
  const vociVere = (opts) => opts.filter((o) => {
    if (o.classList?.contains('ng-option-disabled') || o.getAttribute?.('aria-disabled') === 'true') return false;
    const t = (o.textContent || '').trim();
    return t && !RIGA_SERVIZIO.test(t);
  });

  /**
   * Nelle tendine con ricerca (ng-select, select2, vue-select…) il testo scritto è solo la ricerca:
   * la scelta vera compare in un elemento a parte (.ng-value…). Se il campo è uno di questi, conta
   * solo quello; il testo nell'input da solo non vuol dire che la voce sia stata scelta.
   */
  function contenitoreTendina(el) {
    return el.closest?.('.ng-select, .select2-container, .v-select, .choices, .ts-wrapper, .ant-select, .el-select, .MuiAutocomplete-root') || null;
  }
  function tendinaMostra(el, nc) {
    const box = contenitoreTendina(el);
    if (!box) return null;   // non è una tendina con ricerca: decide il valore dell'input
    const pref = nc.slice(0, Math.min(4, nc.length));
    for (const v of box.querySelectorAll('.ng-value, .ng-value-label, .select2-selection__rendered, .vs__selected, .choices__item--selectable, .ts-control .item, .ant-select-selection-item, .el-select__selected-item')) {
      if (pref && norm(v.textContent).includes(pref)) return true;
    }
    return false;
  }
  /** true se una tendina con ricerca mostra già una voce scelta (il suo input resta vuoto). */
  function tendinaHaValore(el) {
    const box = contenitoreTendina(el);
    if (!box) return false;
    return Array.from(box.querySelectorAll('.ng-value, .vs__selected, .ts-control .item, .ant-select-selection-item, .choices__list--single .choices__item--selectable, .el-select__selected-item'))
      .some((v) => (v.textContent || '').trim());
  }
  function sceltaFatta(el, nc) {
    const t = tendinaMostra(el, nc);
    if (t !== null) return t;
    return Boolean(el.value) && norm(el.value).includes(nc.slice(0, 3));
  }

  /** Quanto una voce di menu somiglia al valore cercato (0 = per niente). */
  function somiglianza(testoVoce, cand) {
    const t = norm(testoVoce), n = norm(cand);
    if (!t || !n) return 0;
    if (t === n || looseEquals(testoVoce, cand)) return 100;
    // "COMUNE" per "Comune di Malo", "CARTA DI IDENTITA'" per "Carta d'identità"
    if (t.startsWith(n + ' ') || n.startsWith(t + ' ')) return 80;
    const parole = (x) => x.split(/[^a-z0-9]+/).filter((w) => w.length > 2);
    const pt = parole(t), pn = parole(n);
    if (pn.length && pn.every((w) => pt.includes(w))) return 60;
    if (pt.length && pt.every((w) => pn.includes(w))) return 50;
    return 0;
  }

  /**
   * Tendine SENZA ricerca (ng-select con searchable=false e simili): il loro input non accetta testo,
   * la lista compare solo aprendole. Si aprono, si sceglie la voce più simile, si richiudono.
   * (Sportium, Betwin360: "Tipo documento", "Rilasciato da")
   */
  async function sceltaDaTendinaChiusa(el, box, def, value) {
    const cands = candidatesFor(def, value).filter((c) => c !== '__FIRST_OPTION__');
    const apri = box.querySelector('.ng-select-container, .select2-selection, .vs__dropdown-toggle, .ant-select-selector, .choices__inner, .ts-control') || box;
    const voci = () => {
      const proprie = Array.from(box.querySelectorAll('.ng-option, .select2-results__option, .vs__dropdown-option, .ant-select-item-option, .choices__item--choice, .ts-dropdown .option'));
      const lista = proprie.length ? proprie : findDropdownOptions(el);
      return vociVere(lista.filter((o) => (o.textContent || '').trim()));
    };
    const aperta = () => box.classList.contains('ng-select-opened') || el.getAttribute('aria-expanded') === 'true' || voci().length > 0;
    for (let tentativo = 0; tentativo < 2; tentativo++) {
      if (!aperta()) realClick(apri);
      let opts = [];
      for (let w = 0; w < 12; w++) { opts = voci(); if (opts.length) break; await sleep(250); }
      if (!opts.length) continue;
      let pick = null, meglio = 0;
      for (const c of cands) {
        for (const o of opts) {
          const p = somiglianza(o.textContent, c);
          if (p > meglio) { meglio = p; pick = o; }
        }
        if (meglio >= 80) break;
      }
      if (pick && meglio >= 50) {
        pick.scrollIntoView?.({ block: 'nearest' });
        realClick(pick);
        await sleep(200);
        if (tendinaHaValore(el)) { chiudiTendina(el, box); return true; }
      }
      chiudiTendina(el, box);
      break;
    }
    markManual(el, nomeBreve(el) || (def && def.key) || 'scelta dalla lista');
    return false;
  }

  /** Chiude una tendina rimasta aperta (le altre si aprirebbero sopra: "MALO (VI)" sotto il tipo documento). */
  function chiudiTendina(el, box) {
    try {
      fire(el, 'keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27 });
      if (box && box.classList.contains('ng-select-opened')) {
        el.blur?.();
        fire(el, 'blur');
      }
    } catch (_) {}
  }

  /** Gestione combobox / autocomplete custom (div, ul, datalist...). */
  async function fillCombobox(el, def, value) {
    const box0 = contenitoreTendina(el);
    // Tendina senza ricerca: l'input è di sola lettura, si apre e si sceglie dall'elenco
    if (box0 && (el.readOnly || (box0.classList.contains('ng-select') && !box0.classList.contains('ng-select-searchable')))) {
      return sceltaDaTendinaChiusa(el, box0, def, value);
    }
    const cands = candidatesFor(def, value);
    const conRicerca = Boolean(box0);
    for (const c of cands) {
      const nc = norm(c);
      setTextValueNoBlur(el, c);
      // Le liste che cercano sul server (comuni) possono metterci qualche secondo, sul telefono di più:
      // si aspetta finché compaiono voci vere, non le righe "Caricamento…"
      let opts = [];
      const t0 = Date.now();
      await sleep(DROPDOWN_WAIT);
      let riscritto = false;
      while (true) {
        opts = vociVere(findDropdownOptions(el));
        const tuttoQui = opts.some((o) => norm(o.textContent).startsWith(nc) || looseEquals(o.textContent, c));
        if (tuttoQui || (opts.length && Date.now() - t0 > 1500) || Date.now() - t0 > 6000) break;
        // Nessuna voce dopo 2,5 s: l'elenco del sito arriva DOPO la digitazione (Betpassion ricarica
        // le città quando si conferma lo stato) e non si aggiorna da solo. Si cancella e si riscrive una volta.
        if (!riscritto && !opts.length && Date.now() - t0 > 2500) {
          riscritto = true;
          setTextValueNoBlur(el, '');
          await sleep(400);
          setTextValueNoBlur(el, c);
        }
        await sleep(250);
      }
      if (opts.length) {
        const pick = opts.find((o) => looseEquals(o.textContent, c))
          || opts.find((o) => norm(o.textContent).startsWith(nc + ' ') || norm(o.textContent).startsWith(nc + '('))
          || opts.find((o) => norm(o.textContent).startsWith(nc))
          || opts.find((o) => norm(o.textContent).includes(nc))
          || (conRicerca ? null : opts[0]);
        if (pick) {
          pick.scrollIntoView?.({ block: 'nearest' });
          realClick(pick);
          await sleep(200);
          if (sceltaFatta(el, nc)) { if (!conRicerca) { fire(el, 'change'); } else chiudiTendina(el, contenitoreTendina(el)); return true; }
          // ng-select sceglie anche con Invio sulla voce evidenziata
          try { pick.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); } catch (_) {}
          fire(el, 'keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13 });
          await sleep(200);
          if (sceltaFatta(el, nc)) return true;
        }
      }
      // Ultima prova: freccia giù + Invio (solo se la prima voce è quella giusta, nelle tendine con ricerca)
      const primo = opts[0];
      if (!conRicerca || (primo && norm(primo.textContent).startsWith(nc))) {
        fire(el, 'keydown', { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40, which: 40 });
        fire(el, 'keyup', { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40, which: 40 });
        await sleep(80);
        fire(el, 'keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13 });
        fire(el, 'keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13 });
        await sleep(150);
        if (sceltaFatta(el, nc)) { if (!conRicerca) { fire(el, 'change'); fire(el, 'blur'); el.blur(); } return true; }
      }
      fire(el, 'keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27 });
      await sleep(100);
    }
    if (conRicerca) {
      // Non è stata scelta nessuna voce: si toglie il testo cercato (sembrerebbe compilato) e lo si
      // dice invece di fingere che sia a posto
      try {
        const setter = nativeSetter(el);
        if (setter) setter.call(el, ''); else el.value = '';
        fire(el, 'input');
      } catch (_) {}
      markManual(el, nomeBreve(el) || (def && def.key) || 'scelta dalla lista');
      return false;
    }
    // Se nessuna opzione è comparsa, lascia il testo digitato
    fire(el, 'change'); fire(el, 'blur'); el.blur();
    return Boolean(el.value);
  }

  /** Variante di setTextValue che non toglie il focus (necessario per far restare aperta la tendina). */
  function setTextValueNoBlur(el, value) {
    el.focus();
    fire(el, 'focus');
    // React ascolta "focusin" (che risale), non "focus": senza, campi come la città di Betpassion
    // non si sentono attivi e non aprono i suggerimenti. Un clic completa il "tocco" dell'utente.
    try { el.dispatchEvent(new FocusEvent('focusin', { bubbles: true })); } catch (_) {}
    try { el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); } catch (_) {}
    const setter = nativeSetter(el);
    if (setter) setter.call(el, ''); else el.value = '';
    fire(el, 'input', { data: '' });
    if (setter) setter.call(el, value); else el.value = value;
    fireTypingSequence(el, value);
  }

  function isCombobox(el) {
    const role = el.getAttribute('role');
    if (role === 'combobox' || el.getAttribute('aria-autocomplete') === 'list' || el.hasAttribute('list')
      || el.getAttribute('aria-haspopup') === 'listbox' || /autocomplete|typeahead|combobox/.test(norm(el.className))) return true;
    // Input "nudo" dentro un contenitore di suggerimenti (Betpassion: .registration-autocomplete-wrapper
    // con .suggestion-box): si guarda il contenitore vicino, purché contenga solo questo campo
    if (el.tagName !== 'INPUT' || !/^(text|search|)$/.test(el.type || '')) return false;
    for (let n = el.parentElement, i = 0; n && i < 7; n = n.parentElement, i++) {
      if (n.querySelectorAll('input:not([type="hidden"]), select, textarea').length > 1) break;
      if (/autocomplete|typeahead|suggest|combobox/i.test(String(n.className || ''))) return true;
    }
    return false;
  }

  /* ------------------------------------------------------------------ */
  /*  Esecuzione                                                         */
  /* ------------------------------------------------------------------ */

  /**
   * Select dipendente ancora senza voci (es. "Comune di nascita"): rimette in moto il select
   * precedente che abbiamo già compilato, passando per un'altra voce e tornando su quella giusta.
   * Alcuni siti caricano la lista figlia solo quando il valore del padre cambia per davvero.
   */
  async function scuotiSelectPrecedente(el, pieni) {
    // Si sceglie il select PIÙ VICINO fra quelli che stanno prima (la provincia, non la nazione:
    // scuotere la nazione azzererebbe anche la provincia)
    // Un select "specchiato" da una tendina custom non va toccato: il sito lo riscrive da sé
    const specchiato = (p) => {
      try {
        return !!(p.closest('.fh-dropdown, [class*="dropdown" i]')
          || (p.id && p.ownerDocument.getElementById(p.id + '-menu-button')));
      } catch (_) { return false; }
    };
    const prima = pieni.filter((p) => p && p.isConnected && p !== el && p.value && !p.__crScosso
      && !specchiato(p)
      && (p.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING));
    prima.sort((a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) ? -1 : 1);
    const p = prima[prima.length - 1];
    if (!p) return false;
    const buono = p.value;
    const altro = Array.from(p.options).find((o) => !isPlaceholderOption(o) && o.value !== buono);
    if (!altro) return false;
    p.__crScosso = true;
    const setter = nativeSetter(p);
    const metti = (v) => { if (setter) setter.call(p, v); else p.value = v; fire(p, 'input'); fire(p, 'change'); };
    metti(altro.value);
    await sleep(600);
    metti(buono);
    await sleep(1500);
    console.log('[Compila Registrazione] scossa su', p.name || p.id, '→ lista dipendente ricaricata?');
    return true;
  }

  /** Campi riempiti dal motore in questa pagina, con il loro piano: li ricontrolla il guardiano. */
  const RIEMPITI = new Map();

  async function fillOne(item) {
    if (window.__crStop) return false;   // premuto Stop: non si tocca più nessun campo
    fase(`campo ${item && item.def ? item.def.key : '?'}`);
    const ok = await fillOne0(item);
    if (ok && item && item.d && item.d.el) RIEMPITI.set(item.d.el, item);
    return ok;
  }

  /** Un campo è vuoto? (select su "Seleziona", tendine con ricerca, radio, widget…) */
  function campoVuoto(el) {
    if (!el || !el.isConnected) return false;
    if (el.tagName === 'SELECT') return selectVuoto(el);
    if (el.type === 'radio') return !Array.from(el.getRootNode().querySelectorAll(`input[type="radio"][name="${CSS.escape(el.name || '')}"]`)).some((r) => r.checked);
    if (el.type === 'checkbox') return false;
    if (el.__crWidgetSelect) return (el.textContent || '').trim() === el.__crOrigText;
    if (contenitoreTendina(el)) return !tendinaHaValore(el);
    return !(el.isContentEditable ? el.textContent : el.value);
  }

  /**
   * Guardiano: alcuni siti svuotano DOPO un campo già compilato (Sportium: quando imposta da sé la
   * nazione di nascita, ricavata dal codice fiscale, azzera il comune di nascita). Per qualche secondo
   * si ricontrollano i campi riempiti e, se il sito ne ha svuotato uno, lo si ricompila (al massimo 2 volte).
   */
  async function guardiano(durataMs = 10000) {
    if (guardiano.attivo) return 0;
    guardiano.attivo = true;
    let rifatti = 0;
    const volte = new Map();
    try {
      const fine = Date.now() + durataMs;
      while (Date.now() < fine && !window.__crStop) {
        await sleep(700);
        for (const [el, item] of Array.from(RIEMPITI.entries())) {
          if (!el.isConnected) { RIEMPITI.delete(el); continue; }
          if (!isVisible(el) || el.disabled || !campoVuoto(el)) continue;
          const n = volte.get(el) || 0;
          if (n >= 2) continue;
          volte.set(el, n + 1);
          await sleep(400);   // lascia finire al sito quello che stava facendo
          if (!campoVuoto(el)) continue;
          if (await fillOne0(item)) {
            rifatti++;
            REPORT.note.push(`${item.def.key}: il sito l'aveva svuotato, ricompilato`);
          }
        }
      }
    } catch (e) { segnala('guardiano', e); }
    guardiano.attivo = false;
    return rifatti;
  }

  async function fillOne0({ d, def, value }) {
    const el = d.el;
    try {
      try { el.scrollIntoView?.({ block: 'center', behavior: 'instant' }); } catch (_) {}
      if (el.tagName === 'SELECT') {
        // Select con opzioni → nativo; select "potenziato" senza opzioni (AJAX) → via UI custom
        const realOptions = Array.from(el.options).filter((o) => !isPlaceholderOption(o));
        if (realOptions.length && fillSelect(el, def, value)) return true;
        if (enhancedSelectContainer(el)) return await fillEnhancedSelectViaUI(el, def, value);
        return false;
      }
      if (d.type === 'radio') return fillRadio(el, def, value);
      if (el.__crWidgetSelect) return await fillWidgetSelect(el, def, value);
      // ng-select & co. senza ricerca (input di sola lettura): si apre e si sceglie dall'elenco
      {
        const box = contenitoreTendina(el);
        if (box && (el.readOnly || (box.classList.contains('ng-select') && !box.classList.contains('ng-select-searchable')))) {
          return await sceltaDaTendinaChiusa(el, box, def, Array.isArray(value) ? value : [value]);
        }
      }
      if (isCustomSelectToggle(el)) return await fillCustomSelectToggle(el, def, value);
      if (el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA' && !el.isContentEditable && el.getAttribute('role') === 'combobox') {
        return await fillWidgetCombobox(el, def, value);
      }
      if (isCombobox(el)) return await fillCombobox(el, def, Array.isArray(value) ? value : [value]);

      const v = Array.isArray(value) ? value.find(Boolean) : value;
      if (d.type === 'date') { setTextValue(el, v); return el.value === v; }
      setTextValue(el, v);
      return true;
    } catch (err) {
      console.warn('[Compila Registrazione] errore su campo', def.key, err);
      return false;
    }
  }

  /* ------------------------------------------------------------------ */
  /*  Generazione credenziali (nickname + password)                      */
  /* ------------------------------------------------------------------ */

  const HISTORY_KEY = 'autofillRegistrations';
  const WORDS_A = ['rapido', 'blu', 'rosso', 'verde', 'nero', 'silver', 'gold', 'neo', 'super', 'mega', 'ultra', 'wild', 'dark', 'lucky', 'king', 'top'];
  const WORDS_B = ['lupo', 'falco', 'tigre', 'leone', 'orso', 'drago', 'aquila', 'volpe', 'squalo', 'pantera', 'corvo', 'cobra', 'puma', 'jaguar', 'toro', 'cervo'];

  function randInt(max) { // intero in [0, max) con crypto
    const buf = new Uint32Array(1);
    crypto.getRandomValues(buf);
    return buf[0] % max;
  }
  const pick = (arr) => arr[randInt(arr.length)];

  function generateNickname(p) {
    const digits = String(1000 + randInt(9000)); // 4 cifre
    if (p.nickStyle === 'words' || !p.nickBase) {
      // tra 6 e 15 caratteri, il limite più diffuso (Casinò di Venezia: "Lunghezza 6-15")
      for (let i = 0; i < 30; i++) {
        const n = `${pick(WORDS_A)}${pick(WORDS_B)}${digits}`;
        if (n.length <= 15) return n;
      }
      return `${pick(WORDS_A)}${digits}`.slice(0, 15);
    }
    return `${p.nickBase}${digits}`;
  }

  // Simboli accettati praticamente ovunque (molti siti ADM vietano @ # $ % &)
  // Unici caratteri speciali ammessi dai siti ADM (quelli con @ # $ % & vengono rifiutati).
  const VERSIONE_MOTORE = '1.9.112'; // da tenere allineata a manifest.json
  const SAFE_SYMBOLS = '!.,:;?+-';

  /** Oggetti comuni, senza accenti né apostrofi (alcuni siti li rifiutano), da 4 a 11 lettere. */
  const OGGETTI = [
    'Vaso', 'Sedia', 'Tazza', 'Zaino', 'Libro', 'Penna', 'Borsa', 'Chiave', 'Cuscino', 'Tavolo',
    'Lampada', 'Matita', 'Agenda', 'Candela', 'Divano', 'Coperta', 'Tappeto', 'Scatola', 'Teiera', 'Mestolo',
    'Valigia', 'Cestino', 'Bussola', 'Pennello', 'Ombrello', 'Orologio', 'Specchio', 'Chitarra', 'Martello',
    'Cappello', 'Quaderno', 'Lanterna', 'Poltrona', 'Armadio', 'Cassetto', 'Lavagna', 'Forbici', 'Barattolo',
    'Bottiglia', 'Forchetta', 'Bicchiere', 'Ventaglio', 'Telefono', 'Cucchiaio', 'Temperino', 'Calamita',
    'Cavatappi', 'Mappamondo', 'Termometro', 'Binocolo', 'Bicicletta', 'Cannocchiale', 'Asciugamano',
    'Microfono', 'Altalena', 'Aquilone', 'Tamburo', 'Trombetta', 'Ciabatta', 'Guanto', 'Sciarpa', 'Cintura',
  ];

  /**
   * Password nello stile "Oggetto + 2-3 cifre + carattere speciale", es. Lampada482! o Ombrello37#.
   * Rispetta le regole del sito: lunghezza tra minLen e maxLen, e i caratteri speciali che accetta
   * (symbols = '' se il sito li vieta: allora niente simbolo).
   */
  function generatePassword(maxLen = 16, symbols, minLen = 8) {
    // senza regole del sito: i simboli accettati quasi ovunque (sottoinsieme di SAFE_SYMBOLS)
    // niente «+»: Winbet (e la sua piattaforma) lo rifiuta con «Password debole»
    const sym = symbols === undefined || symbols === null ? '!?' : symbols;
    const finale = () => (sym ? sym[randInt(sym.length)] : '');
    const cifre = () => (randInt(2) ? String(10 + randInt(90)) : String(100 + randInt(900)));   // 2 o 3 cifre
    const lo = Math.max(1, minLen), hi = Math.max(lo, maxLen);
    for (let i = 0; i < 200; i++) {
      const pw = `${pick(OGGETTI)}${cifre()}${finale()}`;
      if (pw.length >= lo && pw.length <= hi) return pw;
    }
    // Regole insolite (lunghezza minima molto alta o massima molto bassa): due oggetti, oppure accorciato
    let pw = `${pick(OGGETTI)}${pick(OGGETTI)}${cifre()}${finale()}`;
    while (pw.length < lo) pw = `${pick(OGGETTI)}${pw}`;
    if (pw.length > hi) pw = `${pw.slice(0, Math.max(1, hi - 3 - (sym ? 1 : 0)))}${cifre().slice(0, 2)}${finale()}`.slice(0, hi);
    return pw;
  }

  /**
   * Legge i requisiti della password dichiarati dal sito accanto al campo
   * (es. "almeno 8 caratteri fino ad un massimo di 32 … può contenere caratteri speciali (! . , : ; ? + -)").
   */
  function passwordRules(el) {
    let txt = '';
    let node = el.closest('form, section, fieldset') || el.parentElement;
    for (let i = 0; node && i < 5; i++, node = node.parentElement) {
      const t = (node.innerText || node.textContent || '').replace(/\s+/g, ' ');
      if (/password/i.test(t) && /caratter|character/i.test(t)) { txt = t.slice(0, 1500); break; }
      if (i === 4) txt = t.slice(0, 1500);
    }
    const rules = {};
    if (!txt) return rules;

    // Insieme dei caratteri speciali ammessi, elencato fra parentesi
    const sym = txt.match(/caratteri speciali[^([]{0,20}[([]([^)\]]{2,60})[)\]]/i)
      || txt.match(/special characters[^([]{0,20}[([]([^)\]]{2,60})[)\]]/i);
    if (sym) {
      const chars = [...new Set(sym[1].replace(/\s+/g, '').split(''))].filter((c) => /[^\w]/.test(c)).join('');
      // Fra quelli ammessi dal sito preferisci quelli accettati ovunque (in caso di elenco letto male)
      if (chars.length >= 2) rules.symbols = [...chars].filter((c) => SAFE_SYMBOLS.includes(c)).join('') || chars;
    }
    // Vietati del tutto?
    if (/non (può|puo|sono)[^.]{0,40}caratteri speciali/i.test(txt)) rules.symbols = '';

    const min = txt.match(/almeno (\d{1,2}) caratteri/i) || txt.match(/minimo (?:di )?(\d{1,2})/i);
    if (min) rules.min = parseInt(min[1], 10);
    const max = txt.match(/massimo (?:di )?(\d{1,2})/i) || txt.match(/fino a(?:d)? (?:un )?(?:massimo di )?(\d{1,2}) caratteri/i);
    if (max) rules.max = parseInt(max[1], 10);
    return rules;
  }

  /** Restituisce le credenziali per questo sito: riusa l'ultima se richiesto, altrimenti ne genera di nuove. */
  async function getCredentials(profile) {
    // Host della pagina principale anche quando siamo in un iframe (members.bet365.it → bet365.it)
    let host = location.hostname;
    try {
      const top = location.ancestorOrigins && location.ancestorOrigins.length
        ? new URL(location.ancestorOrigins[location.ancestorOrigins.length - 1]).hostname : host;
      host = top || host;
    } catch (_) {}
    host = host.replace(/^www\./, '');
    const res = await chrome.storage.local.get(HISTORY_KEY);
    const history = res[HISTORY_KEY] || [];
    if (profile.reusePerSite !== false) {
      const prev = [...history].reverse().find((e) => e.host === host);
      if (prev) return { ...prev, reused: true };
    }
    return {
      id: `${Date.now()}-${randInt(1e6)}`,
      host,
      url: location.href.split('?')[0],
      nickname: generateNickname(profile),
      password: generatePassword(Math.max(12, profile.pwdLength || 14)),
      email: profile.email || '',
      date: new Date().toISOString(),
      reused: false
    };
  }

  async function saveCredentials(creds) {
    const res = await chrome.storage.local.get(HISTORY_KEY);
    const history = res[HISTORY_KEY] || [];
    const { reused, ...entry } = creds;
    const i = history.findIndex((e) => e.id === creds.id);
    // Aggiorna la voce già presente: le domande segrete possono arrivare in uno step successivo
    if (i >= 0) history[i] = { ...history[i], ...entry };
    else history.push(entry);
    await chrome.storage.local.set({ [HISTORY_KEY]: history });
  }

  /**
   * Registrazioni "un campo per schermata" (Casinò di Venezia, registrazione fast): i campi hanno
   * nomi generici (txtFastFieldBox, ddlFastFieldBox…) e il loro significato sta solo nel titolo
   * dello step ("Provincia di Residenza") e nelle righe sopra ogni campo ("Inserisci il numero
   * civico"). Si scrivono questi testi come aria-label, così il riconoscimento normale funziona.
   */
  function etichettePassoUnico() {
    const pannello = document.querySelector('#divFastMainPanel, .fastPanelContainer');
    if (!pannello) return 0;
    const titoloEl = pannello.querySelector('#lblTitle, .fastTitle');
    const titolo = (titoloEl?.textContent || '').replace(/\s+/g, ' ').trim();
    if (!titolo) return 0;
    const campi = Array.from(pannello.querySelectorAll('input, select, textarea')).filter((el) =>
      !/^(hidden|submit|button|checkbox|radio)$/i.test(el.type || '') && isVisible(el));
    if (!campi.length) return 0;
    const sottotitoli = Array.from(pannello.querySelectorAll('[id^="divFastSubtitle"], .fastSubtitle, [class*="fastSubtitle"]'))
      .filter((el) => isVisible(el) && (el.textContent || '').trim());
    // il sottotitolo più vicino che sta PRIMA del campo
    const sopra = (el) => {
      let best = null;
      for (const st of sottotitoli) {
        if (st.contains(el)) continue;
        if (st.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) best = st;
      }
      return best ? best.textContent.replace(/\s+/g, ' ').trim() : '';
    };
    // "Tipo di documento" → "documento": il sostantivo da aggiungere a "Inserisci il numero"
    const sostantivo = titolo.replace(/^(tipo|numero|data|luogo|scegli|seleziona|inserisci)\s+(di|del|della|dello|il|la|lo|tuo|tua)?\s*/i, '');
    let primo = null;
    campi.forEach((el, i) => {
      const st = sopra(el);
      let etichetta;
      // il primo campo dello step porta il titolo; i successivi la riga che hanno sopra
      const usaRiga = i > 0 && st && !(primo && st === primo);
      if (usaRiga) {
        etichetta = st.replace(/^(inserisci|indica|scrivi|seleziona|scegli)\s+(il|la|lo|l'|i|le|gli)?\s*(tuo|tua|tuoi|tue)?\s*/i, '');
        // "numero" da solo non basta (civico? telefono? documento?): ci si aggiunge il titolo
        if (etichetta.split(/\s+/).filter(Boolean).length <= 1) etichetta += ' ' + sostantivo;
      } else {
        // regole brevi del primo campo ("Lunghezza: 6-15 caratteri, solo lettere e numeri") utili
        // per generare nome utente e password giusti; i testi lunghi confonderebbero il riconoscimento
        etichetta = st && st.length <= 120 && i === 0 ? `${titolo} (${st})` : titolo;
        primo = st;
      }
      if (el.getAttribute('aria-label') !== etichetta) el.setAttribute('aria-label', etichetta);
    });
    return campi.length;
  }

  async function run() {
    const res = await chrome.storage.local.get(STORAGE_KEY);
    const profile = res[STORAGE_KEY];
    if (!profile) { toast('Nessun dato salvato: apri il popup dell\'estensione e compila il profilo.', true); return { filled: 0 }; }

    await enrichProvinces(profile); // provincia di rilascio/nascita/residenza dedotta dal comune

    window.__crManualFields = [];
    // Il report si azzera PRIMA delle mosse preliminari, altrimenti le loro note andrebbero perse
    REPORT.quando = new Date().toLocaleString('it-IT');
    REPORT.indirizzo = location.href.slice(0, 120);
    REPORT.compilati = []; REPORT.nonRiusciti = []; REPORT.nonRiconosciuti = []; REPORT.note = [];
    try { await chiudiBannerCookie(); } catch (e) { segnala('banner cookie', e); }
    // Una scelta può portare a un'altra (Sisal: «Registrati» → pagina della foto del documento →
    // «Preferisci inserire tu i dati? Continua qui»): si ricontrolla la pagina nuova, max 3 volte
    for (let giro = 0; giro < 3; giro++) {
      let scelto = false;
      try { scelto = await scegliMetodoClassico(); } catch (e) { segnala('scelta metodo', e); }
      if (!scelto) break;
      await sleep(600);
    }
    let aperto = false;
    try { aperto = await avviaRegistrazione(); } catch (e) { segnala('apertura modulo', e); }
    // Dopo "Registrati" può comparire un'altra scelta (Sisal/Snai: foto del documento o
    // «Preferisci inserire tu i dati? Continua qui»)
    if (aperto === true) {
      await sleep(800);
      for (let giro = 0; giro < 2; giro++) {
        let scelto = false;
        try { scelto = await scegliMetodoClassico(); } catch (e) { segnala('scelta metodo', e); }
        if (!scelto) break;
        await sleep(600);
      }
    }
    // Credenziali per questo sito (generate solo se la pagina ha davvero campi username/password)
    profile.__creds = await getCredentials(profile);

    try { etichettePassoUnico(); } catch (e) { segnala('etichette passo unico', e); }
    const fields = collectFields();
    try { applicaDocumento(profile, fields); } catch (e) { segnala('scelta documento', e); }
    const plan = planFill(fields, profile);
    const usesCreds = plan.some((p) => ['username', 'password', 'passwordConferma'].includes(p.def.key));

    // Rispetta i requisiti del sito (lunghezza e simboli ammessi) per le credenziali nuove
    if (usesCreds) {
      const pwdFields = plan.filter((p) => p.def.key.startsWith('password'));
      const rules = pwdFields.map((p) => passwordRules(p.d.el)).find((r) => r.symbols !== undefined || r.min || r.max) || {};
      // Una password riusata con caratteri che il sito non accetta non può appartenere a un account
      // già creato qui (il sito l'avrebbe rifiutata): va rigenerata comunque.
      const allowed = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
        + (rules.symbols === undefined ? SAFE_SYMBOLS : rules.symbols);
      const invalid = [...profile.__creds.password].some((c) => !allowed.includes(c));
      if (invalid) { // nessun account può esistere con questa password: rigenerala e salvala come nuova
        profile.__creds.reused = false;
        profile.__creds.id = `${Date.now()}-${randInt(1e6)}`;
        profile.__creds.date = new Date().toISOString();
      }
      if (!profile.__creds.reused) {
      const lungh = profile.__creds.password.length;
      const fuori = (rules.min && lungh < rules.min) || (rules.max && lungh > rules.max);
      if (invalid || fuori) {
        const max = rules.max || Math.max(12, profile.pwdLength || 14, rules.min || 0);
        profile.__creds.password = generatePassword(max, rules.symbols, Math.max(8, rules.min || 8));
        console.log('[Compila Registrazione] password adattata alle regole del sito', rules);
      }
      const maxPwd = Math.min(...pwdFields.filter((p) => p.d.maxLength).map((p) => p.d.maxLength), Infinity);
      if (maxPwd < profile.__creds.password.length) profile.__creds.password = generatePassword(maxPwd, rules.symbols, Math.min(8, maxPwd));
      const maxNick = Math.min(...plan.filter((p) => p.def.key === 'username' && p.d.maxLength).map((p) => p.d.maxLength), Infinity);
      if (maxNick < profile.__creds.nickname.length) profile.__creds.nickname = profile.__creds.nickname.slice(0, maxNick);
      plan.forEach((p) => { if (['username', 'password', 'passwordConferma'].includes(p.def.key)) p.value = p.def.value(profile, p.d); });
      }
    }
    console.groupCollapsed(`[Compila Registrazione] piano: ${plan.length} campi`);
    plan.forEach((p) => console.log(p.def.key, '→', p.value, `(score ${p.score})`, p.d.el));
    console.groupEnd();

    let filled = 0;
    const failed = new Set(); // campi NON riusciti al primo passaggio (es. select le cui opzioni arrivano dopo)
    const selectPieni = [];   // select riempiti da noi: servono per "scuotere" le liste dipendenti
    const valoriScelti = new Map(); // select → valore che abbiamo scelto (per rimetterlo se il sito lo cambia)
    let scosse = 0;           // al massimo due per compilazione, per non allungare i tempi
    const senzaVoci = (el) => el && el.tagName === 'SELECT'
      && !Array.from(el.options).filter((o) => !isPlaceholderOption(o)).length;
    const isEmpty = (el) => {
      if (el.tagName === 'SELECT') return selectVuoto(el);
      if (el.type === 'radio') return !Array.from(el.getRootNode().querySelectorAll(`input[type="radio"][name="${CSS.escape(el.name || '')}"]`)).some((r) => r.checked);
      if (el.__crWidgetSelect) return (el.textContent || '').trim() === el.__crOrigText;
      if (tendinaHaValore(el)) return false;   // ng-select & co.: la scelta non sta nell'input
      return !(el.isContentEditable ? el.textContent : el.value);
    };
    // Campi già compilati da noi in un giro precedente su questa pagina (passo successivo del
    // wizard rimasto sulla stessa pagina, o «Compila» premuto di nuovo): non si rifanno da capo,
    // si lavora solo su quelli vuoti. Se l'utente svuota un campo, quello torna da compilare.
    let saltati = 0;
    for (let i = 0; i < plan.length; i++) {
      const item = plan[i];
      if (RIEMPITI.has(item.d.el) && item.d.el.isConnected && !isEmpty(item.d.el)) { saltati++; continue; }
      if (await fillOne(item)) {
        filled++; window.__crRiempito = true;
        if (item.d.el.tagName === 'SELECT') { selectPieni.push(item.d.el); valoriScelti.set(item.d.el, item.d.el.value); }
        // Tendina a catena: se il campo successivo aspetta la lista che questa scelta fa arrivare
        // (provincia → comune), le si danno fino a 3 secondi invece di passare oltre
        const dopo = plan[i + 1] && plan[i + 1].d.el;
        if (dopo && senzaVoci(dopo)) {
          for (let w = 0; w < 6 && senzaVoci(dopo); w++) await sleep(500);
        }
      } else failed.add(item.d.el);
      await randomDelay();
    }

    // Passaggi successivi: campi comparsi DOPO (step sbloccati) e campi rimasti vuoti perché le loro
    // opzioni si caricano in ritardo (es. "Comune di nascita" che dipende dalla provincia scelta).
    const attempts = new Map(); // elemento → tentativi fatti
    plan.forEach((p) => attempts.set(p.d.el, 1));
    let plan2 = [];
    const scadenzaRitocchi = Date.now() + 15000; // i ritocchi non devono allungare troppo la compilazione
    for (let round = 0; round < 5; round++) {
      if (Date.now() > scadenzaRitocchi) break;
      await sleep(500 * (round + 1)); // attese crescenti: alcune liste (comune di nascita) arrivano dopo secondi
      const candidates = planFill(collectFields(), profile).filter((p) => {
        const n = attempts.get(p.d.el) || 0;
        // ritenta se vuoto OPPURE se era fallito prima (anche se il sito nel frattempo ha preselezionato qualcosa)
        return n < 3 && (isEmpty(p.d.el) || failed.has(p.d.el)) && !['password', 'passwordConferma'].includes(p.def.key);
      });
      if (!candidates.length) break;
      let progressed = false, inAttesa = false;
      for (const item of candidates) {
        // select dipendente ancora vuoto: dagli tempo di caricarsi invece di sprecare un tentativo
        if (item.d.el.tagName === 'SELECT') {
          const attese = round < 3 ? 6 : 2; // nei giri finali si aspetta meno, per non allungare troppo
          for (let w = 0; w < attese && Array.from(item.d.el.options).filter((o) => !isPlaceholderOption(o)).length === 0; w++) await sleep(500);
          // Se le voci non sono ancora arrivate (comune che dipende dalla provincia) non si spreca
          // un tentativo: si riprova al giro dopo, quando la provincia sarà stata scelta
          if (!Array.from(item.d.el.options).filter((o) => !isPlaceholderOption(o)).length) {
            inAttesa = true;
            continue; // la lista arriverà: le cascate bloccate si riparano in fondo, a padri compilati
          }
        }
        attempts.set(item.d.el, (attempts.get(item.d.el) || 0) + 1);
        if (await fillOne(item)) {
          filled++; progressed = true; plan2.push(item); failed.delete(item.d.el);
          if (item.d.el.tagName === 'SELECT') { selectPieni.push(item.d.el); valoriScelti.set(item.d.el, item.d.el.value); }
          window.__crRiempito = true;   // da qui in poi "Registrati" è l'invio finale, non l'ingresso
          const v = String(item.value === undefined ? '' : item.value);
          REPORT.compilati.push(`${item.def.key} = ${item.def.key.startsWith('password') ? '•'.repeat(8) : v.slice(0, 40)}`);
        }
        await randomDelay();
      }
      if (!progressed && !inAttesa && round >= 1) break; // niente di nuovo per due giri (e nessuna lista in arrivo): stop
    }

    // Cascate bloccate: liste che si popolano solo dopo che il campo "padre" è stato scelto
    // (Tombola: i comuni di nascita arrivano solo se la provincia CAMBIA davvero; quelli di
    // residenza arrivano dopo, quando il menu era già stato aperto a vuoto). Qui tutti i padri
    // sono compilati, quindi basta riprovare — e per i select nativi dare una "scossa".
    try {
      const vociVere = (el) => Array.from(el.options || []).filter((o) => !isPlaceholderOption(o)).length;
      const segnaposto = (el) => {
        const t = norm(el.textContent || '');
        return !t || RX_SEGNAPOSTO.test(t);
      };
      for (let giro = 0; giro < 2; giro++) {
        const vuoti = planFill(collectFields(), profile).filter((p) => {
          const el = p.d.el;
          if (el.tagName === 'SELECT') return selectVuoto(el);
          if (['INPUT', 'TEXTAREA'].includes(el.tagName)) return false;
          return segnaposto(el);   // tendine custom rimaste sul "Per favore seleziona"
        });
        if (!vuoti.length) break;
        let mosso = false;
        for (const item of vuoti) {
          const el = item.d.el;
          // Tendina custom: la sua lista (aria-controls) può arrivare con qualche secondo di
          // ritardo dopo la scelta della provincia: conviene aspettarla prima di riprovare
          if (el.tagName !== 'SELECT') {
            const idLista = el.getAttribute && (el.getAttribute('aria-controls') || el.getAttribute('aria-owns'));
            const lista = idLista ? document.getElementById(idLista) : null;
            if (lista) {
              for (let w = 0; w < 8 && lista.querySelectorAll('[role="option"], li').length <= 1; w++) await sleep(400);
            }
          }
          // Select nativo senza voci: si aspetta che la lista arrivi. NON si "scuote" più il
          // campo precedente: su alcuni siti (Tombola) il valore rimesso veniva poi riscritto
          // dal sito con quello sbagliato. Con l'ordine di pagina la scossa non serve.
          if (el.tagName === 'SELECT' && !vociVere(el)) {
            for (let w = 0; w < 8 && !vociVere(el); w++) await sleep(400);
            // Ultima spiaggia: scuotere il campo precedente. Solo per select "veri": se il sito
            // li specchia in una tendina sua (Tombola) il valore rimesso verrebbe riscritto male.
            if (!vociVere(el) && scosse < 2 && await scuotiSelectPrecedente(el, selectPieni)) {
              scosse++;
              for (let w = 0; w < 8 && !vociVere(el); w++) await sleep(400);
            }
            if (!vociVere(el)) continue;
          }
          if (await fillOne(item)) {
            filled++; mosso = true; failed.delete(el);
            if (el.tagName === 'SELECT') { selectPieni.push(el); valoriScelti.set(el, el.value); }
            REPORT.compilati.push(`${item.def.key} = ${String(item.value === undefined ? '' : item.value).slice(0, 40)}`);
          }
        }
        if (!mosso) break;
      }
    } catch (e) { segnala('riparazione cascate', e); }

    // Rete di sicurezza: nessun select deve restare su un valore che non abbiamo scelto noi
    // (una scossa mal riuscita lascerebbe, ad esempio, la provincia sbagliata)
    try {
      for (const [el, atteso] of valoriScelti) {
        if (!el.isConnected || !atteso || el.value === atteso) continue;
        const setter = nativeSetter(el);
        if (setter) setter.call(el, atteso); else el.value = atteso;
        fire(el, 'input'); fire(el, 'change');
        REPORT.note.push(`rimesso ${el.name || el.id || 'un campo'} su "${atteso}"`);
      }
    } catch (e) { segnala('ripristino valori', e); }

    // L'elenco dei campi non riusciti si scrive alla fine: domande segrete, consensi e
    // caricamento documento arrivano dopo e possono aver sistemato il campo nel frattempo.
    const registraNonRiusciti = () => {
      for (const el of failed) {
        // Campi spariti col cambio di passo, o che intanto risultano compilati, non sono problemi
        if (!el.isConnected) continue;
        if (el.tagName === 'SELECT' ? !selectVuoto(el) : String(el.value || '').trim()) continue;
        if (tendinaHaValore(el)) continue;
        // Widget senza value (div di Material UI e simili): se il testo non è più il segnaposto è a posto
        if (!['INPUT', 'SELECT', 'TEXTAREA'].includes(el.tagName)) {
          const testo = norm(el.textContent || '');
          if (testo && !RX_SEGNAPOSTO.test(testo)) continue;
        }
        const d = plan.find((p) => p.d.el === el);
        // L'etichetta è quella letta al momento del piano: dopo un cambio di passo il campo può non esserci più
        REPORT.nonRiusciti.push(d ? `${d.def.key} (${d.etichetta || el.name || el.id || '?'})` : (el.name || el.id || '?'));
      }
    };
    try {
      const riconosciuti = new Set(plan.map((p) => p.d.el));
      for (const el of fields) {
        if (riconosciuti.has(el) || el.type === 'hidden') continue;
        const etichetta = (labelTextFor(el) || el.getAttribute('aria-label') || el.placeholder || el.name || el.id || '').trim();
        if (etichetta) REPORT.nonRiconosciuti.push(`${el.tagName.toLowerCase()} · ${etichetta.slice(0, 40)}`);
      }
    } catch (e) { segnala('elenco campi non riconosciuti', e); }

    // Domande segrete (anche più d'una): le completa e le registra
    let segrete = { coppie: [], filled: 0 };
    try { segrete = await fillDomandeSegrete(profile); } catch (e) { segnala('domande segrete', e); }
    try { if (sessoDaRiquadri(profile)) filled++; } catch (e) { segnala('sesso (riquadri)', e); }
    filled += segrete.filled;

    // Se sono stati compilati username/password, memorizza le credenziali
    const usedCreds2 = usesCreds || plan2.some((p) => ['username', 'password', 'passwordConferma'].includes(p.def.key));
    let credsMsg = '';
    if ((usedCreds2 && filled) || (segrete.coppie.length && profile.__creds)) {
      if (segrete.coppie.length) {
        const vecchie = profile.__creds.domande || [];
        const tutte = [...vecchie];
        for (const c of segrete.coppie) if (!tutte.some((x) => x.domanda === c.domanda && x.risposta === c.risposta)) tutte.push(c);
        profile.__creds.domande = tutte;
      }
      await saveCredentials(profile.__creds);
      credsMsg = profile.__creds.reused
        ? ` · credenziali riusate: ${profile.__creds.nickname}`
        : ` · nuove credenziali salvate: ${profile.__creds.nickname}`;
    }

    // Upload fronte/retro del documento, se la pagina ha campi file
    let uploaded = 0;
    try { uploaded = await uploadDocuments(); } catch (e) { segnala('caricamento documento', e); }
    const docMsg = uploaded ? ` · ${uploaded} file caricati` : '';

    // Caselle di consenso (termini, privacy, maggiore età) e rifiuto dei consensi commerciali
    let consensi = 0;
    try { consensi = await fillConsents(profile); } catch (e) { segnala('consensi', e); }
    const consensiMsg = consensi ? ` · ${consensi} consensi` : '';
    try { registraNonRiusciti(); } catch (e) { segnala('elenco non riusciti', e); }

    // Captcha: non lo tocchiamo mai (va completato a mano), ma lo segnaliamo
    const hasCaptcha = !!document.querySelector('iframe[src*="recaptcha" i], iframe[src*="hcaptcha" i], iframe[src*="turnstile" i], .g-recaptcha, .h-captcha, [class*="captcha" i]');
    // solo un captcha da risolvere davvero: il badge reCAPTCHA invisibile non chiede niente
    if (hasCaptcha && captchaDaRisolvere()) (window.__crManualFields ||= []).push({ el: null, label: 'captcha' });
    // Un campo segnalato prima e poi compilato (es. comune sbloccato dalla scossa) non va più elencato
    const manual = [...new Set((window.__crManualFields || []).filter((m) => {
      const el = m && typeof m === 'object' ? m.el : null;
      if (!el) return true;
      if (!el.isConnected) return false;
      let pieno = contenitoreTendina(el) ? tendinaHaValore(el)
        : (el.tagName === 'SELECT' ? !selectVuoto(el) : !!String(el.value || '').trim());
      if (!pieno && !['INPUT', 'SELECT', 'TEXTAREA'].includes(el.tagName)) {
        const testo = norm(el.textContent || '');
        pieno = !!testo && !RX_SEGNAPOSTO.test(testo);
      }
      if (pieno) { try { el.style.outline = ''; el.style.outlineOffset = ''; } catch (_) {} }
      return !pieno;
    }).map((m) => (typeof m === 'string' ? m : m.label)))];
    window.__crManualFields = (window.__crManualFields || []).filter((m) => {
      const l = typeof m === 'string' ? m : m.label;
      return manual.includes(l);
    });
    const manualMsg = manual.length ? ` · da scegliere a mano: ${manual.join(', ')}` : '';
    const total = filled + uploaded + consensi;
    // Il sito potrebbe ancora svuotare qualcosa (nazione → comune): si sorveglia qualche secondo,
    // SOLO prima del riepilogo. Dopo il messaggio il motore non tocca più niente.
    try { await guardiano(window === window.top ? 3000 : 2000); } catch (_) {}
    return {
      filled: total, uploaded, consensi, manuali: manual,
      nickname: usedCreds2 && profile.__creds ? profile.__creds.nickname : '',
      credentials: usedCreds2 ? profile.__creds : null, credsMsg,
      docMsg: docMsg + consensiMsg + manualMsg + (saltati ? ` · ${saltati} già compilati: lasciati com'erano` : '')
    };
  }

  /** Mostra l'esito aggregato (di tutti i frame) nel frame principale. */
  /** Nome breve e leggibile di un campo, per il riepilogo ("Provincia di residenza"). */
  function nomeBreve(el, togli) {
    if (!el) return '';
    let t = el.getAttribute('aria-label') || labelTextFor(el) || el.getAttribute('placeholder') || '';
    // l'etichetta "trovata" a volte include il messaggio d'errore sotto il campo: via
    if (togli) { const i = t.indexOf(togli.trim()); if (i > 0) t = t.slice(0, i); }
    if (!t.trim()) t = String(el.name || el.id || '').split(/[$.:_\[\]]/).filter(Boolean).pop() || '';
    t = t.replace(/\([^)]*\)/g, ' ').replace(/[*:]+/g, ' ').replace(/\s+/g, ' ').trim();
    // alcune pagine ripetono l'etichetta (label + aria + testo nascosto): "Cellulare Cellulare" → "Cellulare"
    t = t.replace(/^(.{3,40}?)(?:\s+\1)+$/i, '$1').replace(/\b(\S+)(\s+\1\b)+/gi, '$1');
    if (t.length > 30) t = t.slice(0, 29).trim() + '…';
    return t ? t[0].toUpperCase() + t.slice(1) : '';
  }

  /** Motivo dello stop in poche parole, per la prima riga del riepilogo. */
  function motivoBreve(m) {
    const t = norm(m || '');
    if (!t) return '';
    if (/captcha/.test(t)) return 'Captcha da risolvere';
    if (/gia un conto|gia registrat/.test(t)) {
      const q = (m.match(/«[^»]*»/) || [''])[0];
      return 'Dati già registrati su questo sito' + (q ? ` ${q}` : '');
    }
    if (/otp|codice di verifica/.test(t)) return 'Codice di verifica (OTP) da inserire';
    if (/sms|telefono/.test(t)) return 'Verifica del telefono via SMS';
    if (/bonus/.test(t)) return 'Bonus di benvenuto da scegliere';
    if (/fermato da te/.test(t)) return 'Fermato da te';
    if (/non e andato avanti/.test(t)) return 'Il sito non è andato avanti';
    if (/segnala errori/.test(t)) return '';   // gli errori sono elencati uno per uno, con il testo del sito
    if (/ultimo passo/.test(t)) return '';   // non è un problema: è la fine
    if (/a mano|da completare|campi/.test(t)) return '';   // già elencati campo per campo
    return m.length > 50 ? m.slice(0, 49) + '…' : m;
  }

  /**
   * Riepilogo in basso, breve e preciso:
   *   riga 1  ✅ Tutto compilato  |  ⚠ Da fare a mano: Provincia di residenza, Captcha  |  ⛔ Dati già registrati…
   *   riga 2  12 campi · 2 step · 2 file · v1.9.75 · tocca per i dettagli
   */
  function showResultToast(res) {
    if (!res) return;
    const total = res.filled || 0;

    // Cosa resta da fare, campo per campo (senza doppioni, al massimo 4 nomi)
    const daFare = [];
    // "comuneRilascio" (nome interno) e "Comune di rilascio" (etichetta) sono la stessa cosa
    const umano = (x) => { const v = String(x || '').trim(); return /^[a-z]+[A-Z]/.test(v) ? v.replace(/([A-Z])/g, ' $1').toLowerCase().replace(/^./, (c) => c.toUpperCase()) : v; };
    const chiave = (x) => norm(x).replace(/\b(di|del|della|dello|dei|il|la|lo|le|i|gli)\b/g, ' ').replace(/\s+/g, ' ').trim();
    const aggiungi = (x) => { const v = umano(x); if (v && !daFare.some((d) => chiave(d) === chiave(v))) daFare.push(v); };
    try {
      // Prima gli errori che il sito scrive, con le sue parole: «Email già registrata» (Email)
      const err = rilevaErrori();
      err.campi.forEach((c) => aggiungi(`${c.campo || 'Campo'} ${citazione(c.testo)}`));
      err.avvisi.slice(0, 2).forEach((t) => aggiungi(`il sito dice ${citazione(t)}`));
      const conErrore = new Set(err.campi.map((c) => c.el));
      const vuoti = campiObbligatoriVuoti().filter((el) => !tendinaHaValore(el) && !conErrore.has(el));
      vuoti.forEach((el) => aggiungi(nomeBreve(el) || 'un campo obbligatorio'));
      REPORT.note.push(vuoti.length ? `scheda incompleta: ${vuoti.length} campi obbligatori vuoti` : 'scheda completata: nessun campo obbligatorio vuoto');
    } catch (e) { segnala('controllo scheda', e); }
    (res.manuali || []).forEach((m) => { if (/^captcha$/i.test(m)) { if (captchaDaRisolvere()) aggiungi('Captcha'); } else aggiungi(m); });
    REPORT.nonRiusciti.forEach((m) => aggiungi(String(m).replace(/\s*\(.*\)\s*$/, '')));

    let blocco = motivoBreve(res.motivo);
    try {
      // "già registrato" solo se lo dice un messaggio d'errore del sito (non un testo qualunque della pagina)
      if (!blocco) {
        const b = bloccoAvanzamento();
        if (/gia un conto/.test(norm(b))) blocco = motivoBreve(b);
        else if (/captcha/.test(norm(b))) blocco = 'Captcha da risolvere';
      }
    } catch (_) {}
    if (blocco === 'Captcha da risolvere') { const i = daFare.findIndex((d) => /^captcha$/i.test(d)); if (i >= 0) daFare.splice(i, 1); }
    if (REPORT.errori.length) aggiungi(`${REPORT.errori.length} errori del motore`);

    // Riga 1
    let riga1;
    const elenco = daFare.slice(0, 3).join(' · ') + (daFare.length > 3 ? ` · +${daFare.length - 3}` : '');
    if (blocco && /già registrati/.test(blocco)) riga1 = `⛔ ${blocco}`;
    else if (blocco && daFare.length) riga1 = `⚠ ${blocco} · da fare: ${elenco}`;
    else if (blocco) riga1 = `⚠ ${blocco}`;
    else if (daFare.length) riga1 = `⚠ Da fare a mano: ${elenco}`;
    else if (res.wizard && /ultimo passo/.test(norm(res.motivo || ''))) riga1 = '✅ Pronto: controlla e premi tu il pulsante finale';
    else if (total) riga1 = '✅ Tutto compilato';
    else if (/già compilati/.test(res.docMsg || '')) riga1 = '✅ Già tutto compilato: nessun campo vuoto';
    else riga1 = 'Nessun campo da compilare in questa pagina';

    // Riga 2: numeri e versione
    const pezzi = [];
    if (total) pezzi.push(`${total} campi`);
    if (res.passi) pezzi.push(`${res.passi} step`);
    if (res.uploaded) pezzi.push(`${res.uploaded} file`);
    if (res.nickname) pezzi.push(`utente ${res.nickname}`);
    let ver = 'v' + VERSIONE_MOTORE;
    try {
      const m = chrome.runtime.getManifest().version;
      if (m !== VERSIONE_MOTORE) ver += ` (premi ↻ sull'estensione)`;
    } catch (_) {}
    pezzi.push(ver, 'tocca per i dettagli');

    // Nell'app Android il problema viene segnalato anche fuori dalla pagina, con un avviso di sistema
    // ⚠ / ⛔ (escluso «già registrati» e «fermato da te», che non sono difetti del motore)
    if (/^[⚠⛔]/.test(riga1) && !/già registrat|fermato da te|captcha/i.test(riga1)) inviaSegnalazione('riepilogo', riga1);
    inviaSegnalazione('debug fine', riga1 + (res && res.motivo ? ' · motivo: ' + res.motivo : ''), true);
    try {
      if (typeof CRBridge !== 'undefined' && CRBridge) {
        if ((daFare.length || blocco) && CRBridge.reportProblem) CRBridge.reportProblem(riga1.replace(/^[⚠⛔]\s*/, ''));
        if (CRBridge.log) CRBridge.log(testoReport());
      }
    } catch (_) {}
    toast(riga1 + '\n' + pezzi.join(' · '), !total || /^⛔/.test(riga1));
  }

  /* ------------------------------------------------------------------ */
  /*  Domande segrete: ce ne può essere più d'una ("che squadra tifi…")   */
  /*  Le compila tutte e restituisce le coppie domanda/risposta, che      */
  /*  finiscono nella cronologia insieme a nickname e password.           */
  /* ------------------------------------------------------------------ */

  /**
   * Apre una tendina custom e sceglie la prima voce sensata (serve per le domande segrete:
   * l'elenco cambia da sito a sito, quindi va bene qualunque domanda purché la risposta sia salvata).
   * Restituisce il testo scelto, oppure stringa vuota se non è riuscita.
   */
  async function scegliPrimaVoce(el) {
    try {
      const radice = el.closest('.MuiInputBase-root, .MuiSelect-root, .mat-mdc-select, .ant-select');
      const visibile = (radice && radice.querySelector('.MuiSelect-select, .mat-mdc-select-trigger, [role="combobox"], [role="button"]')) || el;
      realClick(visibile);
      await sleep(DROPDOWN_WAIT);
      let opts = findDropdownOptions(el);
      if (!opts.length) { realClick(el); await sleep(DROPDOWN_WAIT); opts = findDropdownOptions(el); }
      const pick = opts.find((o) => norm(o.textContent).length > 3 && !RX_SEGNAPOSTO.test(norm(o.textContent)) && !/select/.test(norm(o.textContent)));
      if (!pick) { fire(el, 'keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27 }); return ''; }
      const testo = (pick.textContent || '').trim();
      pick.scrollIntoView?.({ block: 'nearest' });
      realClick(pick);
      await sleep(250);
      return (String(el.value || '').trim() || testo).slice(0, 120);
    } catch (e) { segnala('domanda segreta (tendina)', e); return ''; }
  }

  /**
   * Sesso scelto con riquadri role="radio" invece di veri radio (PrimeVue SelectButton su Fastbet:
   * <div role="radio" aria-label="Maschio">). Si clicca quello giusto se nessuno è già scelto.
   */
  function sessoDaRiquadri(profile) {
    const s = String(profile.sesso || '').trim().toUpperCase();
    if (!s) return false;
    const vuoleM = /^M/.test(s);
    for (const g of document.querySelectorAll('[role="radiogroup"], [role="group"], .p-selectbutton')) {
      if (!isVisible(g) || nostroElementoSicuro(g)) continue;
      const voci = Array.from(g.querySelectorAll('[role="radio"], .p-button')).filter(isVisible);
      if (voci.length < 2 || voci.length > 3) continue;
      const testo = (v) => norm(v.getAttribute('aria-label') || v.textContent || '');
      const m = voci.find((v) => /^(maschio|maschile|uomo|m|male|man)$/.test(testo(v)));
      const f = voci.find((v) => /^(femmina|femminile|donna|f|female|woman)$/.test(testo(v)));
      if (!m || !f) continue;
      const giaScelto = voci.some((v) => v.getAttribute('aria-checked') === 'true' || v.getAttribute('aria-pressed') === 'true' || /p-highlight|active|selected/.test(String(v.className)));
      if (giaScelto) continue;
      realClick(vuoleM ? m : f);
      REPORT.compilati.push('sesso = ' + (vuoleM ? 'M' : 'F') + ' (riquadri)');
      return true;
    }
    return false;
  }
  function nostroElementoSicuro(n) { try { return !!n.closest('[id^="cr-autofill"], [id^="crtest"]'); } catch (_) { return false; } }

  async function fillDomandeSegrete(profile) {
    const risposta = String(profile.rispostaSegreta || '').trim();
    const campi = collectFields().map((el) => ({ el }));   // collectFields restituisce gli elementi
    const descr = (d) => {
      try {
        return norm(`${labelTextFor(d.el)} ${d.el.name || ''} ${d.el.id || ''} ${d.el.getAttribute('aria-label') || ''} ${d.el.placeholder || ''}`);
      } catch (_) { return ''; }
    };
    const domande = [], risposte = [];
    for (const d of campi) {
      if (!d || !d.el || !d.el.getRootNode) continue;
      const t = descr(d);
      // Alcuni siti (LeoVegas) etichettano male la tendina della domanda: conta anche name/id
      const nomeId = norm(`${d.el.name || ''} ${d.el.id || ''}`).replace(/\s+/g, '');
      const haDomanda = /\b(domanda|question)\b/.test(t) || /secretquestion|domandasegreta|questionid/.test(nomeId);
      const haRisposta = (/\b(risposta|answer)\b/.test(t) || /secretanswer|rispostasegreta/.test(nomeId)) && !haDomanda;
      if (haDomanda) domande.push(d);
      else if (haRisposta) risposte.push(d);
    }
    if (!domande.length && !risposte.length) return { coppie: [], filled: 0 };

    let filled = 0;
    // 1. ogni domanda deve avere una voce scelta (una qualsiasi: conta la risposta)
    const testiDomande = [];
    for (const d of domande) {
      try {
        if (d.el.tagName === 'SELECT') {
          if (!d.el.value || d.el.selectedIndex <= 0) {
            const opt = Array.from(d.el.options).find((o) => o.value && norm(o.text).length > 3);
            if (opt) { d.el.value = opt.value; commitSelect(d.el); filled++; }
          }
          const sel = d.el.options[d.el.selectedIndex];
          testiDomande.push(sel ? sel.text.trim() : '');
        } else if (isCustomSelectToggle(d.el) || !['INPUT', 'TEXTAREA'].includes(d.el.tagName)) {
          // Tendina custom (Material UI e simili): apre il menu e prende la prima voce valida
          const giaScelto = String(d.el.value || '').trim()
            || (d.el.tagName !== 'INPUT' && !RX_SEGNAPOSTO.test(norm(d.el.textContent || '')) && !/select/i.test(d.el.textContent || '') ? (d.el.textContent || '').trim() : '');
          if (giaScelto) testiDomande.push(giaScelto.slice(0, 120));
          else {
            const scelta = await scegliPrimaVoce(d.el);
            if (scelta) filled++;
            testiDomande.push(scelta);
          }
        } else {
          testiDomande.push((d.el.value || labelTextFor(d.el) || '').trim());
        }
      } catch (_) { testiDomande.push(''); }
    }
    // 2. tutte le caselle di risposta ricevono la risposta
    for (const r of risposte) {
      try {
        if (risposta && !String(r.el.value || '').trim()) { setTextValue(r.el, risposta); filled++; }
      } catch (_) {}
    }
    const n = Math.max(testiDomande.length, risposte.length);
    const coppie = [];
    for (let i = 0; i < n; i++) {
      const domanda = testiDomande[i] || (risposte[i] ? labelTextFor(risposte[i].el).trim() : '');
      const valore = risposte[i] ? String(risposte[i].el.value || risposta) : risposta;
      if (domanda || valore) coppie.push({ domanda: domanda.slice(0, 120), risposta: valore });
    }
    if (coppie.length) console.log('[Compila Registrazione] domande segrete:', coppie);
    return { coppie, filled };
  }

  /* ------------------------------------------------------------------ */
  /*  Scelta del metodo di registrazione (SPID / CIE / classica)          */
  /*  Con SPID o CIE i dati li manda l'identità digitale: a noi serve la  */
  /*  registrazione classica, quella con l'inserimento manuale.           */
  /* ------------------------------------------------------------------ */

  const RX_CLASSICA = /\b(registrazione classica|registrazione tradizionale|registrazione manuale|inserimento manuale|compila(zione)? manuale|non hai spid|senza spid|prosegui senza spid|registrati senza spid|modulo di registrazione|hai un documento diverso|un documento diverso|documento diverso dal|documento differente|altro documento|altri documenti)\b/;
  // Alternative "rapide" alla registrazione classica: SPID/CIE, ma anche la scansione del
  // documento con la fotocamera (Fastbet, Zonagioco, Snai) o il riconoscimento video
  const RX_DIGITALE = /\b(spid|cie|carta d identita elettronica|identita digitale|entra con|scansion|scansiona|fotocamera|foto del documento|selfie|riconoscimento (video|facciale)|registrazione veloce|registrazione rapida|ocr)\b/;

  /* ------------------------------------------------------------------ */
  /*  Banner dei cookie: spesso coprono il modulo e bloccano i clic.      */
  /*  Si sceglie sempre l'opzione più rispettosa (solo i necessari);      */
  /*  "Accetta tutti" solo se non c'è alternativa per andare avanti.      */
  /* ------------------------------------------------------------------ */

  const RX_BANNER = /\b(cookie|consenso|privacy|informativa|tracciamento|gdpr)\b/;
  const RX_RIFIUTA = /\b(rifiuta|solo (i )?(cookie )?necessari|solo (i )?tecnici|solo essenziali|essenziali soltanto|continua senza accettare|reject( all)?|necessari soltanto|gestisci.*rifiuta)\b/;
  const RX_ACCETTA = /\b(accetta|accetto|accept|consenti|ho capito|ok, ho capito|chiudi e accetta)\b/;

  async function chiudiBannerCookie() {
    if (window.__crCookie === location.host) return false;
    const pulsanti = Array.from(document.querySelectorAll('button, a[role="button"], [role="button"], input[type="button"], a'))
      .filter((el) => isVisible(el) && !el.disabled)
      .map((el) => ({ el, t: norm(el.innerText || el.value || el.getAttribute('aria-label') || '') }))
      .filter((x) => x.t && x.t.length < 60);
    const inBanner = (el) => {
      for (let n = el, i = 0; n && i < 6; n = n.parentElement, i++) {
        const c = norm(`${n.className || ''} ${n.id || ''}`);
        if (/cookie|consent|privacy|gdpr|cmp|banner/.test(c)) return true;
        if (RX_BANNER.test(norm((n.innerText || '').slice(0, 300))) && (n.innerText || '').length > 60) return true;
      }
      return false;
    };
    const scelta = pulsanti.find((x) => RX_RIFIUTA.test(x.t) && inBanner(x.el))
      || pulsanti.find((x) => RX_ACCETTA.test(x.t) && inBanner(x.el));
    if (!scelta) return false;
    window.__crCookie = location.host;
    console.log('[Compila Registrazione] banner cookie:', scelta.t);
    REPORT.note.push(`banner cookie chiuso con "${scelta.t}"`);
    realClick(scelta.el);
    await sleep(1200);
    return true;
  }

  /**
   * Pagine che prima di mostrare il modulo chiedono di premere "Registrati" / "Apri il tuo conto".
   * Si clicca solo quando NON c'è niente da compilare: senza campi non si può inviare nulla.
   */
  const RX_AVVIO = /\b(registrati|registrati ora|apri (il tuo |un )?conto( gioco)?|crea (il tuo |un )?(conto|account)|inizia (ora|la registrazione)|registrazione online|iscriviti( ora)?|vai alla registrazione)\b/;

  async function avviaRegistrazione() {
    // Solo all'inizio: se in questa pagina abbiamo già compilato qualcosa, un pulsante
    // "Registrati" non è più l'ingresso al modulo ma l'invio finale, e non si tocca.
    if (window.__crRiempito) return false;
    if (collectFields().some((el) => isFillable(el))) return false;   // c'è già un modulo: non toccare nulla
    // Nessun campo di nessun tipo visibile: è una pagina di presentazione, non un passo del modulo
    const controlli = Array.from(document.querySelectorAll('input:not([type=hidden]), select, textarea'))
      .filter((el) => isVisible(el) && !/^(submit|button|image)$/i.test(el.type || ''));
    if (controlli.length) return false;
    if (window.__crAvviato === location.href) return false;
    const voci = [];
    for (const el of document.querySelectorAll('button, a, [role="button"], input[type="button"], input[type="submit"]')) {
      if (!isVisible(el) || el.disabled) continue;
      const t = norm(el.innerText || el.value || el.getAttribute('aria-label') || '');
      if (!t || t.length > 40 || !RX_AVVIO.test(t)) continue;
      if (/accedi|login|punto vendita|ricevuta|spid|cie|app|scarica/.test(t)) continue;
      voci.push(el);
    }
    if (!voci.length) return false;
    window.__crAvviato = location.href;
    console.log('[Compila Registrazione] apro il modulo:', norm(voci[0].innerText || voci[0].value || ''));
    realClick(voci[0]);
    await sleep(2000);
    return true;
  }

  /** Se la pagina chiede come registrarsi, sceglie la via classica. Vero se ha cliccato. */
  async function scegliMetodoClassico() {
    // Se il modulo è già aperto non si sceglie più niente: rifarlo rimanderebbe indietro
    // (BetFlag: la pagina classica contiene ancora la scritta "REGISTRAZIONE CLASSICA")
    const campiVisibili = Array.from(document.querySelectorAll('input:not([type=hidden]), select, textarea'))
      .filter((e) => isVisible(e) && !/^(submit|button|image|reset|radio|checkbox)$/i.test(e.type || '') && !isLoginContext(e));
    // (pallini e caselle non contano: Sisal chiede "quale documento fotografare" con 3 pallini,
    // e la via manuale "Continua qui" è proprio lì sotto)
    if (campiVisibili.length >= 3) return false;

    const testo = norm(((document.body && document.body.innerText) || '').slice(0, 4000));

    // Prima di tutto: la scheda "classica" spesso si riconosce da classe, id o onclick
    // (Betsson: cg-classic-signup-start; Sunbet: handleIntegration('cg-signup-card-classic');
    // BetFlag: id ...ClassicaLink). È il modo più affidabile, perché il testo può ingannare:
    // su Sunbet la scheda classica si intitola "Hai un documento diverso dalla CIE?".
    const perAttributi = Array.from(document.querySelectorAll('a, button, div, li, section, [role="button"]'))
      .filter((el) => {
        if (!isVisible(el) || el.closest('#cr-autofill-panel')) return false;
        const segni = norm(`${el.className || ''} ${el.id || ''} ${el.getAttribute('onclick') || ''} ${el.getAttribute('href') || ''}`);
        if (!/\bclassic|classica|manuale\b/.test(segni)) return false;
        if (/spid|cie|jumio|ocr|scan|selfie|video/.test(segni)) return false;
        return el.getBoundingClientRect().height > 15;
      })
      .sort((a, b) => a.getBoundingClientRect().height - b.getBoundingClientRect().height);
    if (perAttributi.length) {
      const scelta = perAttributi[0];
      REPORT.note.push('scelta la registrazione classica (riconosciuta da classe/onclick)');
      realClick(scelta);
      await sleep(2000);
      return true;
    }

    // Caso a parte: "Preferisci inserire tu i dati richiesti? Continua qui" (Snai, Sisal),
    // cioè l'alternativa alla registrazione fotografando il documento.
    if (/preferisci inserire tu i dati|inserire tu i dati richiesti|inserisci (tu )?i dati (a mano|manualmente)/.test(testo)) {
      const frase = Array.from(document.querySelectorAll('p, div, span, li'))
        .filter((e) => isVisible(e) && /preferisci inserire tu i dati|inserire tu i dati richiesti/.test(norm(e.innerText || '')) && (e.innerText || '').length < 220)
        .pop();
      if (frase) {
        const link = Array.from(frase.querySelectorAll('a, button, [role="button"]')).find((b) => isVisible(b))
          || Array.from(frase.parentElement ? frase.parentElement.querySelectorAll('a, button, [role="button"]') : [])
            .find((b) => isVisible(b) && /\b(continua qui|qui|continua|inserisci|prosegui)\b/.test(norm(b.innerText || '')));
        if (link) {
          console.log('[Compila Registrazione] scelgo l\'inserimento manuale dei dati');
          REPORT.note.push('scelto l\'inserimento manuale dei dati (invece della foto del documento)');
          realClick(link);
          await sleep(1800);
          return true;
        }
      }
    }

    // Schede senza testo (Betsson): si riconoscono dalla classe, es. "cg-classic-signup-start"
    if (!RX_CLASSICA.test(testo)) {
      const perClasse = Array.from(document.querySelectorAll('[class*="classic" i], [id*="classic" i], [class*="manuale" i], [id*="manuale" i]'))
        .filter((el) => isVisible(el) && el.getBoundingClientRect().height > 20 && !el.closest('#cr-autofill-panel'))
        .filter((el) => !/spid|cie/.test(norm(`${el.id || ''}`)))
        .sort((a, b) => a.getBoundingClientRect().height - b.getBoundingClientRect().height);
      if (perClasse.length) {
        console.log('[Compila Registrazione] scelgo la registrazione classica (riconosciuta dalla classe)');
        REPORT.note.push('scelta la registrazione classica (scheda senza testo, riconosciuta dalla classe)');
        realClick(perClasse[0]);
        await sleep(1800);
        return true;
      }
    }

    if (!RX_DIGITALE.test(testo) || !RX_CLASSICA.test(testo)) return false;

    // Prima scelta: chi dice davvero "registrazione classica/manuale" e NON descrive lo SPID.
    // Seconda scelta: i link del tipo "non hai SPID?".
    const RX_SOLO_DIGITALE = /\b(sistema pubblico|identita digitale|entra con spid|accedi con spid|con cie|carta d identita elettronica)\b/;
    // "Hai un documento diverso dalla carta d'identità elettronica? Clicca qui" (Sunbet, William Hill):
    // è l'invito alla registrazione classica, anche se nomina la carta d'identità elettronica.
    const RX_ALTRO_DOC = /\b(hai un documento diverso|un documento diverso|documento diverso dal|documento differente|altro documento|altri documenti)\b/;
    // Testi che descrivono la registrazione con la foto/scansione del documento: NON è la via classica.
    const RX_SCANSIONE = /\b(registrazione veloce|registrazione rapida|carica(ndo)? i (tuoi )?documenti|scansion|scansiona|fotocamera|foto del documento|selfie|riconoscimento (video|facciale)|ocr)\b/;
    const RX_SOLO_SENZA_SPID = /\b(non hai spid|senza spid)\b/;
    const preferiti = [], ripieghi = [], ultimi = [];
    // Anche p/span/label: su LeoVegas l'invito è un <p> "Registrazione manuale? Clicca qui"
    for (const el of document.querySelectorAll('div, a, button, li, section, article, p, span, label, [role="button"]')) {
      if (!isVisible(el) || el.closest('#cr-autofill-panel')) continue;
      const t = norm(el.innerText || '');
      if (!t || t.length > 260 || !RX_CLASSICA.test(t)) continue;
      const altroDoc = RX_ALTRO_DOC.test(t);
      if (RX_SOLO_DIGITALE.test(t) && !altroDoc) continue;           // è la scheda dello SPID
      if (RX_SCANSIONE.test(t) && !altroDoc) continue;               // è la scheda della scansione
      if (altroDoc || /\b(registrazione classica|registrazione tradizionale|registrazione manuale|inserimento manuale|compila manuale|compilazione manuale)\b/.test(t)) preferiti.push(el);
      else if (RX_SOLO_SENZA_SPID.test(t)) {
        // "NON HAI SPID?" da solo non dice che la via è classica: su Sunbet è il titolo della
        // scheda che carica le foto del documento. Vale solo se il riquadro intorno non parla
        // di scansione.
        let dentroScansione = false;
        for (let n = el.parentElement, i = 0; n && i < 4; n = n.parentElement, i++) {
          const tc = norm((n.innerText || '').slice(0, 600));
          if (tc.length <= 600 && RX_SCANSIONE.test(tc)) { dentroScansione = true; break; }
        }
        if (!dentroScansione) ultimi.push(el);
      } else ripieghi.push(el);
    }
    const lista = (preferiti.length ? preferiti : (ripieghi.length ? ripieghi : ultimi))
      .sort((a, b) => (a.innerText || '').length - (b.innerText || '').length);   // il più specifico
    if (!lista.length) return false;

    // Dal testo si risale alla scheda e poi al pulsante che riceve davvero il clic.
    // Attenzione: il link può NON stare dentro il riquadro di testo (BetFlag: il testo è in
    // .card-body, il link __doPostBack è un fratello), quindi a ogni livello si guarda dentro.
    const classi = /card|box|scheda|btn|button|signup|start|classic|metodo|method|option|wrapper|col/;
    const cliccabile = (el) => el && (el.tagName === 'A' || el.tagName === 'BUTTON' || el.getAttribute('role') === 'button');
    // "clicca qui" / "qui": l'invito generico accanto alla frase ("Registrazione manuale? Clicca qui")
    const azione = /\b(registrati|prosegui|continua|scegli|inizia|avanti|seleziona|clicca( qui)?|fai clic|qui)\b/;
    let scelto = null;
    for (let n = lista[0], i = 0; n && i < 5 && !scelto; n = n.parentElement, i++) {
      if (cliccabile(n)) { scelto = n; break; }
      let dentro = Array.from(n.querySelectorAll('button, a, [role="button"], [onclick]'))
        .filter((b) => isVisible(b) && !b.disabled && !RX_SOLO_DIGITALE.test(norm(b.innerText || '')));
      // Sunbet: l'invito è uno <span> senza ruolo né href, cliccabile solo per cursor:pointer
      if (!dentro.length && norm(n.innerText || '').length <= 160) {
        dentro = Array.from(n.querySelectorAll('span, div, strong, u, i, em'))
          .filter((b) => !b.children.length && isVisible(b) && norm(b.innerText || '').length >= 2
            && norm(b.innerText || '').length <= 40
            && getComputedStyle(b).cursor === 'pointer'
            && azione.test(norm(b.innerText || '')));
      }
      scelto = dentro.find((b) => azione.test(norm(b.innerText || b.value || '')))
        || dentro.find((b) => /^(javascript:|#)/i.test(b.getAttribute('href') || '') || b.getAttribute('onclick'))
        || (classi.test(norm(`${n.className || ''} ${n.id || ''}`)) ? dentro[0] : null)
        // frase breve con un solo cliccabile dentro: non c'è ambiguità
        || (dentro.length === 1 && norm(n.innerText || '').length <= 100 ? dentro[0] : null)
        || null;
    }
    if (!scelto) scelto = lista[0];
    console.log('[Compila Registrazione] scelgo la registrazione classica:',
      scelto.tagName + ' href=' + String(scelto.getAttribute && scelto.getAttribute('href') || '-').slice(0, 40),
      norm(scelto.innerText || '').slice(0, 50));
    REPORT.note.push('scelta la registrazione classica (il sito proponeva anche SPID/CIE)');
    const quantiCampi = () => document.querySelectorAll('input:not([type=hidden]), select').length;
    const primaCampi = quantiCampi(), primaTesto = norm((document.body.innerText || '').slice(0, 1500));
    realClick(scelto);
    await sleep(1500);
    // Se la pagina non si è mossa e il link è di tipo "javascript:", lo si fa eseguire alla
    // pagina tramite il service worker: Chrome non lascia partire quei link da un'estensione.
    const fermo = quantiCampi() === primaCampi && norm((document.body.innerText || '').slice(0, 1500)) === primaTesto;
    const href = (scelto.getAttribute && scelto.getAttribute('href')) || '';
    if (fermo && /^javascript:/i.test(href)) {
      REPORT.note.push('la pagina non si è mossa dopo il clic: provo a inviare io il modulo');
      eseguiJavascriptHref(scelto);
      await sleep(2500);
    }
    return true;
  }

  /* ------------------------------------------------------------------ */
  /*  Avanzamento automatico fra gli step del wizard                      */
  /*  Preme "Avanti"/"Continua" finché lo step è completo; si ferma a     */
  /*  captcha, OTP, scelta del bonus, campi mancanti, e MAI sull'invio.   */
  /* ------------------------------------------------------------------ */

  const RX_AVANTI = /\b(avanti|continua|prosegui|procedi|next|continue|step successivo|vai avanti)\b/;
  const RX_FINE = /\b(registrati|registrazione|completa|conferma|invia|submit|apri (il |un )?conto|crea (il |un )?(conto|account)|finalizza|iscriviti|deposita|paga|accetta|firma)\b/;
  const RX_BONUS = /\b(bonus di benvenuto|scegli il (tuo )?bonus|seleziona (il |un )?bonus|welcome bonus|offerta di benvenuto|senza bonus|nessun bonus)\b/;
  const RX_OTP = /\b(codice otp|codice sms|codice di verifica|codice ricevuto|inserisci il codice|verifica il (tuo )?numero|conferma il (tuo )?numero|codice a (4|5|6) cifre)\b/;

  /** I campi obbligatori ancora vuoti o segnalati in errore nella scheda aperta. */
  /** Messaggio d'errore effettivamente mostrato per un campo (stringa vuota se non c'è). */
  /* ------------------------------------------------------------------ */
  /*  Rilevazione degli errori del sito                                  */
  /* ------------------------------------------------------------------ */
  /* Regole (imparate dagli sbagli):
     - un errore è un TESTO visibile (non un'icona: "error-warning-line" di Sportium è un'icona);
     - vicino a un campo conta se ha l'aspetto di un errore: classe d'errore, role=alert,
       aria-describedby del campo, oppure testo rosso;
     - in pagina contano gli avvisi veri (alert, toast, popup), non il testo qualunque: niente
       ricerche di parole su tutta la pagina, che fermavano il motore su banner e testi fissi. */
  const RX_CLASSE_ERRORE = /(^|[\s_-])(error|errors|errore|errori|invalid|is-invalid|has-error|danger|invalid-feedback|field-error|form-error|error-message|errormessage|error-msg|msg-error|mat-error|mat-mdc-form-field-error|validation-message|text-danger|alert-danger|alert-error|toast-error|notification-error|is-danger)([\s_-]|$)/i;
  /**
   * Classi davvero attive: via le varianti condizionali di Tailwind ("group-data-[ui-state=error]:text-…",
   * "peer-invalid:…", "aria-[invalid]:…"), che contengono "error"/"invalid" anche senza nessun errore
   * (Snai, Sisal: le etichette dei campi risultavano errori).
   */
  function classiAttive(cls, el) {
    const out = [];
    for (const c of String(cls || '').split(/\s+/)) {
      if (!c) continue;
      if (!c.includes(':') && !c.includes('[')) { out.push(c); continue; }
      // "group-data-[ui-state=error]:text-…" vale solo se il .group intorno ha data-ui-state="error"
      const m = el && c.match(/^group-data-\[([\w-]+)=([\w-]+)\]:(.+)$/);
      if (m) {
        try {
          const g = el.closest('.group');
          if (g && g.getAttribute('data-' + m[1]) === m[2]) out.push(m[2] + ' ' + m[3]);
        } catch (_) {}
      }
    }
    return out.join(' ');
  }
  const RX_NON_MESSAGGIO = /(^|[\s_-])(icon|ico|svg|line|ri|fa|material-icons|mdi)([\s_-]|$)|^ri-|^fa-|^mdi-/i;
  const RX_PAROLE_ERRORE = /\b(errore|errato|errata|non valid[oa]|non e valid[oa]|non corretto|non corrisponde|non consentit|obbligatori|richiest[oa]|inserisci|inserire|compila|seleziona|gia (registrat|in uso|present|associat|utilizzat|esistent)|impossibile|non e possibile|riprova|scadut|troppo (corto|lungo|breve)|almeno \d+|minimo \d+|massimo \d+|formato|invalid|required|already|wrong|failed|must|cannot)\b/;
  const SEL_CAMPO = '.form-group, .form-field, .form-item, .form-row, .field, .input-wrapper, .input-group, mat-form-field, .mat-form-field, .mat-mdc-form-field, .fh-text-input, .dynamic-form-control, [class*="form-control-wrapper" i]';

  function nostroElemento(n) { return !!(n.closest && n.closest('#cr-autofill-toast, #cr-autofill-panel, #cr-autofill-btn, #cr-autofill-stop')); }

  function testoRosso(n) {
    try {
      const m = getComputedStyle(n).color.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      if (!m) return false;
      const [r, g, b] = m.slice(1).map(Number);
      // rosso pieno, o rosso chiaro/salmone dei temi scuri (Snai: rgb(239,139,136))
      return (r >= 170 && g <= 100 && b <= 100) || (r >= 200 && r - g >= 70 && r - b >= 70);
    } catch (_) { return false; }
  }

  /** Testo che sembra un messaggio (non un asterisco, non una parola sola di etichetta). */
  function sembraMessaggio(t) {
    t = (t || '').replace(/\s+/g, ' ').trim();
    return t.length >= 4 && t.length <= 220 && /[a-zà-ú]{3,}/i.test(t);
  }

  /** Il messaggio d'errore che il sito mostra per questo campo ('' se non c'è). */
  function testoErrore(el) {
    try {
      const doc = el.ownerDocument;
      // 1) collegato al campo dal sito stesso
      const ids = ((el.getAttribute('aria-errormessage') || '') + ' ' + (el.getAttribute('aria-describedby') || '')).split(/\s+/).filter(Boolean);
      for (const id of ids) {
        const n = doc.getElementById(id);
        if (!n || !isVisible(n) || nostroElemento(n)) continue;
        const t = (n.textContent || '').trim();
        const cls = classiAttive(n.className, n);
        if (sembraMessaggio(t) && (RX_CLASSE_ERRORE.test(cls) || n.getAttribute('role') === 'alert' || testoRosso(n)
          || (el.getAttribute('aria-invalid') === 'true' && RX_PAROLE_ERRORE.test(norm(t))))) return t;
      }
      // 2) dentro il riquadro del campo (che contenga solo questo campo)
      let box = null;
      for (let n = el.parentElement, i = 0; n && i < 5; n = n.parentElement, i++) {
        const campi = n.querySelectorAll('input:not([type="hidden"]), select, textarea');
        if (campi.length > 2) break;
        box = n;
        if (n.matches && n.matches(SEL_CAMPO)) break;
      }
      if (!box) return '';
      const etichetta = norm(labelTextFor(el) || '');
      for (const n of box.querySelectorAll('*')) {
        if (n === el || n.contains(el) || n.querySelector('input, select, textarea') || nostroElemento(n)) continue;
        if (!isVisible(n)) continue;
        const cls = classiAttive(n.className && n.className.baseVal !== undefined ? n.className.baseVal : n.className || '', n);
        if (['I', 'SVG', 'PATH', 'USE', 'IMG'].includes(n.tagName.toUpperCase()) || RX_NON_MESSAGGIO.test(cls)) continue;
        // solo il testo "proprio" dell'elemento più interno
        if (Array.from(n.children).some((c) => (c.textContent || '').trim() && isVisible(c) && !['B', 'STRONG', 'EM', 'SPAN', 'A'].includes(c.tagName))) continue;
        const t = (n.textContent || '').replace(/\s+/g, ' ').trim();
        // l'etichetta del campo non è un errore (anche quando labelTextFor la restituisce ripetuta)
        if (!sembraMessaggio(t) || norm(t) === etichetta || (etichetta && etichetta.split(' ').every((w) => norm(t).split(' ').includes(w)) && norm(t).length <= etichetta.length)) continue;
        // Un'etichetta (o un titolo) colorata di rosso non è un messaggio: serve che dica qualcosa
        // d'errore (Fastbet: label rossa "Codice Fiscale" sopra il vero «Il codice fiscale non è valido»)
        if (/^(LABEL|LEGEND|H\d)$/.test(n.tagName) && !RX_PAROLE_ERRORE.test(norm(t))) continue;
        const marcato = RX_CLASSE_ERRORE.test(cls) || n.getAttribute('role') === 'alert' || n.closest('[role="alert"], mat-error, .mat-error, .invalid-feedback, .error, .errors');
        const rosso = n.tagName !== 'LABEL' && testoRosso(n) && RX_PAROLE_ERRORE.test(norm(t));
        if (marcato || rosso) return t;
      }
      return '';
    } catch (_) { return ''; }
  }

  /** Avvisi d'errore della pagina (banner, toast, popup), non legati a un campo. */
  function avvisiPagina() {
    const sel = '[role="alert"], [role="alertdialog"], [aria-live="assertive"], .alert-danger, .alert-error, .alert.error, .toast-error, .notification-error, .notification.is-danger, .swal2-popup, .Toastify__toast--error, .mat-mdc-snack-bar-container, .mat-snack-bar-container, .snackbar, .error-message, .errorMessage, .msg-error, .message-error, .error-box, .errorbox, .validation-summary-errors, .alert-warning';
    const out = [];
    for (const n of document.querySelectorAll(sel)) {
      if (!isVisible(n) || nostroElemento(n) || n.closest(SEL_CAMPO)) continue;
      const t = (n.innerText || n.textContent || '').replace(/\s+/g, ' ').trim();
      if (!sembraMessaggio(t)) continue;
      const cls = classiAttive(n.className, n);
      const marcato = /danger|error|errore|invalid/i.test(cls);
      if (!marcato && !RX_PAROLE_ERRORE.test(norm(t))) continue;   // un avviso qualunque ("Benvenuto!") non è un errore
      if (!out.includes(t)) out.push(t.length > 160 ? t.slice(0, 157) + '…' : t);
    }
    return out;
  }

  /** Tutti gli errori visibili: [{ campo, testo, el }] per i campi, più gli avvisi della pagina. */
  function rilevaErrori() {
    const campi = [];
    for (const el of document.querySelectorAll('input, select, textarea')) {
      if (!isVisible(contenitoreTendina(el) || el) || el.disabled || ['hidden', 'submit', 'button', 'file'].includes(el.type)) continue;
      const t = testoErrore(el);
      const campo = nomeBreve(el, t);
      if (t && !campi.some((c) => c.testo === t && c.campo === campo)) campi.push({ el, campo, testo: t });
    }
    const avvisi = avvisiPagina().filter((t) => !campi.some((c) => c.testo === t));
    return { campi, avvisi, tutti: campi.length + avvisi.length };
  }

  /** "«Email già registrata»" — il testo del sito tra virgolette, corto. */
  const citazione = (t) => `«${(t || '').replace(/\s+/g, ' ').trim().slice(0, 70)}${(t || '').length > 70 ? '…' : ''}»`;

  function campiObbligatoriVuoti() {
    return Array.from(document.querySelectorAll('input[required], select[required], textarea[required], [aria-required="true"], [aria-invalid="true"]'))
      .filter((el) => isVisible(contenitoreTendina(el) || el) && !el.disabled && !['hidden', 'checkbox', 'radio', 'file', 'submit', 'button'].includes(el.type))
      // aria-invalid conta solo se c'è davvero un messaggio d'errore visibile: molti componenti
      // (Tombola) lo lasciano a "true" anche quando il campo è a posto
      .filter((el) => (contenitoreTendina(el) ? !tendinaHaValore(el)
        : el.tagName === 'SELECT' ? selectVuoto(el) : !String(el.value || '').trim())
        || (el.getAttribute('aria-invalid') === 'true' && testoErrore(el)));
  }

  /** I campi che il sito segnala come sbagliati o mancanti (vuoti o no). */
  function campiConErrore() {
    return rilevaErrori().campi.map((c) => c.el);
  }

  /** C'è un captcha DA RISOLVERE? (quello invisibile di Google, col logo in basso, non conta) */
  function captchaDaRisolvere() {
    for (const f of document.querySelectorAll('iframe[src*="recaptcha" i], iframe[src*="hcaptcha" i], iframe[src*="turnstile" i], iframe[title*="captcha" i]')) {
      if (!isVisible(f)) continue;
      const r = f.getBoundingClientRect();
      const src = f.getAttribute('src') || '';
      if (/size=invisible|recaptcha\/api2\/bframe/i.test(src) && !(r.width > 200 && r.height > 200)) continue;
      if (r.width < 60 || r.height < 40) continue;   // badge
      if (f.closest('.grecaptcha-badge')) continue;
      // già risolto?
      const box = f.closest('.g-recaptcha, .h-captcha, .cf-turnstile, form') || document;
      const risposta = box.querySelector('textarea[name="g-recaptcha-response"], textarea[name="h-captcha-response"], input[name="cf-turnstile-response"]');
      if (risposta && risposta.value) continue;
      return true;
    }
    return false;
  }

  function bloccoAvanzamento() {
    if (captchaDaRisolvere()) return "c'è un captcha da risolvere";
    const err = rilevaErrori();
    const testi = [...err.campi.map((c) => c.testo), ...err.avvisi];
    // Il sito dice che quell'identità ha già un conto: inutile insistere
    const gia = testi.find((t) => /\b(gia (associat|registrat|present|in uso|utilizzat|esistent)|risulta gia|already (registered|exists|in use))\b/.test(norm(t)));
    if (gia) return `il sito dice che questi dati hanno già un conto: ${citazione(gia)}`;
    if (err.campi.length) {
      const c = err.campi[0];
      return `il sito segnala errori: ${c.campo ? c.campo + ' ' : ''}${citazione(c.testo)}${err.campi.length > 1 ? ` e altri ${err.campi.length - 1}` : ''}`;
    }
    if (err.avvisi.length) return `il sito segnala errori: ${citazione(err.avvisi[0])}`;
    // Codice OTP / SMS: c'è davvero un campo per il codice o il pulsante per farselo mandare
    const otp = Array.from(document.querySelectorAll('input')).find((el) => isVisible(el) && !el.value
      && (el.autocomplete === 'one-time-code' || /\b(otp|pin|codice (sms|di verifica|ricevuto)|verification code|sms code)\b/.test(norm(`${el.name} ${el.id} ${el.placeholder} ${labelTextFor(el)}`))));
    if (otp) return 'serve il codice di verifica (OTP)';
    const verifica = Array.from(document.querySelectorAll('button, [role="button"], input[type="submit"]'))
      .filter((el) => isVisible(el) && !el.disabled)
      .find((el) => /^(invia (il )?codice|richiedi (il )?codice|verifica (il )?numero|conferma (il )?numero|invia sms)\b/.test(norm(el.innerText || el.value || '')));
    if (verifica) return 'serve la verifica del numero di telefono (il sito manda un SMS)';
    // Bonus: solo se c'è davvero una scelta del bonus ancora da fare
    const bonus = Array.from(document.querySelectorAll('input[type="radio"], select')).find((el) => {
      if (!isVisible(el)) return false;
      const box = el.closest('fieldset, [role="radiogroup"], .form-group, .field') || el.parentElement;
      if (!RX_BONUS.test(norm((box && box.textContent) || '').slice(0, 400)) && !/\bbonus\b/.test(norm(labelTextFor(el)))) return false;
      if (el.type === 'radio') return !document.querySelector(`input[type="radio"][name="${CSS.escape(el.name || '')}"]:checked`);
      return selectVuoto(el);
    });
    if (bonus) return "c'è da scegliere il bonus di benvenuto";
    if (window.__crManualFields && window.__crManualFields.filter((m) => m.el && m.el.isConnected).length) return 'alcune voci vanno scelte a mano';
    const vuoti = campiObbligatoriVuoti();
    if (vuoti.length) {
      const nomi = vuoti.slice(0, 3).map((el) => nomeBreve(el) || '?');
      return `${vuoti.length} campi da completare (${nomi.join(', ')})`;
    }
    return '';
  }

  /** Il pulsante che porta allo step successivo, mai quello che conclude la registrazione. */
  function trovaAvanti() {
    const els = Array.from(document.querySelectorAll('button, input[type="submit"], input[type="button"], a[role="button"], [role="button"], a.btn, a.button'));
    const buoni = [];
    for (const el of els) {
      if (!isVisible(el) || el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
      const t = norm(el.innerText || el.value || el.getAttribute('aria-label') || el.title || '');
      if (!t || t.length > 40) continue;
      if (/indietro|back|annulla|cancel|esci|chiudi|modifica/.test(t)) continue;
      if (!RX_AVANTI.test(t)) continue;
      if (RX_FINE.test(t)) continue;   // "Conferma e continua", "Completa": meglio fermarsi
      buoni.push(el);
    }
    return buoni.length ? buoni[buoni.length - 1] : null;
  }

  /** Impronta dello step: serve per capire se la pagina è davvero cambiata. */
  function firmaStep() {
    // collectFields() restituisce gli elementi (prima qui si leggeva d.el: l'errore faceva sembrare
    // OGNI pagina "cambiata", e il motore ricompilava lo stesso step all'infinito)
    try { return collectFields().filter((el) => isVisible(contenitoreTendina(el) || el)).map((el) => `${el.tagName}:${el.name || el.id || ''}`).join('|').slice(0, 2000); }
    catch (_) { return String(Date.now()); }
  }

  /* Avanzamento automatico: 3 secondi di attesa (con conto alla rovescia sul pulsante) prima di
     ogni "Avanti". Se la pagina si ricarica per passare allo step dopo, un segno in sessionStorage
     fa ripartire il giro da solo. Toccando il pulsante durante l'attesa ci si ferma. */
  const ATTESA_AVANTI_MS = 3000;
  const WIZ_KEY = 'cr-wizard-auto';
  const MAX_RIPRESE = 15;

  function etichettaPulsante(testo) {
    const btn = document.getElementById('cr-autofill-btn');
    const lbl = btn && btn.querySelector('.cr-lbl');
    if (!btn || !lbl) return;
    btn.classList.toggle('cr-busy', !!testo);
    const st = document.getElementById('cr-autofill-stop');
    if (st) st.classList.toggle('cr-vis', !!testo);
    lbl.textContent = testo || 'Compila Form';
  }

  function segnaRipresa() {
    try {
      const prec = JSON.parse(sessionStorage.getItem(WIZ_KEY) || 'null');
      const riprese = prec && prec.scade > Date.now() ? (prec.riprese || 0) : 0;
      sessionStorage.setItem(WIZ_KEY, JSON.stringify({ scade: Date.now() + 30000, riprese }));
    } catch (_) {}
  }
  function togliRipresa() { try { sessionStorage.removeItem(WIZ_KEY); } catch (_) {} }

  /** Attende ms millisecondi mostrando "testo N…"; false se l'utente ha fermato. */
  async function contoAllaRovescia(testo, ms = ATTESA_AVANTI_MS) {
    for (let s = Math.ceil(ms / 1000); s > 0; s--) {
      if (window.__crStop) return false;
      etichettaPulsante(`${testo} ${s}… (tocca per fermare)`);
      await sleep(1000);
    }
    return !window.__crStop;
  }

  /** Compila lo step; se l'avanzamento automatico è attivo prosegue da solo (solo nel frame principale). */
  async function runOrWizard() {
    let auto = true;
    try {
      const res = await chrome.storage.local.get(STORAGE_KEY);
      auto = flagOn(res[STORAGE_KEY] || {}, 'avanzamentoAuto');
    } catch (_) {}
    // Stop visibile per tutta la durata, da qualunque parte parta (pulsante, popup, app)
    window.__crStop = false;
    window.__crInCorso = true;
    fase('avvio compilazione');
    const st = window.top === window && document.getElementById('cr-autofill-stop');
    if (st) st.classList.add('cr-vis');
    try { return await ((auto && window.top === window) ? runWizard() : run()); }
    finally { window.__crInCorso = false; if (st) st.classList.remove('cr-vis'); fase('fine compilazione'); }
  }

  /* ------------------------------------------------------------------ */
  /*  Compila al tocco: tocchi una casella vuota e si riempie solo quella  */
  /* ------------------------------------------------------------------ */
  // Nome utente e password restano alla compilazione completa: lì si generano e si salvano
  // nello storico; qui si rischierebbe una password non registrata da nessuna parte.
  const ESCLUSI_TOCCO = ['username', 'password', 'passwordConferma'];
  async function compilaAlTocco(ev) {
    try {
      const el = ev.target;
      if (!el || !el.tagName || window.__crInCorso || window.__crToccoInCorso) return;
      if (el.closest && el.closest('#cr-autofill-btn, #cr-autofill-toast, #cr-autofill-stop')) return;
      if (!/^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName)) return;
      if (/^(file|checkbox|radio|submit|button|hidden|image|reset|range|color)$/i.test(el.type || '')) return;
      if (el.__crToccato || !campoVuoto(el)) return;
      // Solo se l'ha toccata l'utente: il fuoco automatico del sito al caricamento non conta
      if (Date.now() - ultimoTocco.t > 1500 || !(ultimoTocco.el === el || (ultimoTocco.el && ultimoTocco.el.contains && ultimoTocco.el.contains(el)) || (el.labels && [...el.labels].includes(ultimoTocco.el)))) return;
      const res = await chrome.storage.local.get(STORAGE_KEY);
      const profile = res[STORAGE_KEY];
      if (!profile || !flagOn(profile, 'compilaAlTocco')) return;
      window.__crToccoInCorso = true;
      el.__crToccato = true;   // una volta sola: se l'utente lo svuota, resta a lui
      await enrichProvinces(profile);
      // Riconoscimento sull'intera pagina (come «Compila»): il contesto conta (conferma email, date a pezzi…)
      const tutti = collectFields();
      try { applicaDocumento(profile, tutti); } catch (_) {}
      const item = planFill(tutti, profile).find((m) => m.d && m.d.el === el && !ESCLUSI_TOCCO.includes(m.def.key));
      if (!item) return;
      window.__crStop = false;
      fase(`al tocco: ${item.def.key}`);
      await fillOne(item);
    } catch (e) { segnala('compila al tocco', e); }
    finally { window.__crToccoInCorso = false; }
  }
  const ultimoTocco = { t: 0, el: null };
  document.addEventListener('pointerdown', (ev) => {
    ultimoTocco.t = Date.now();
    ultimoTocco.el = ev.target && ev.target.closest ? (ev.target.closest('label') || ev.target) : ev.target;
  }, true);
  document.addEventListener('focusin', compilaAlTocco, true);

  async function runWizard(maxPassi = 12) {
    let filled = 0, passi = 0, motivo = '', ultimo = {}, schedeOk = 0;
    window.__crStop = false;
    const scadenza = Date.now() + 180000; // mai più di tre minuti filati: meglio fermarsi e dirlo
    for (let i = 0; i <= maxPassi; i++) {
      if (Date.now() > scadenza) { motivo = 'tempo scaduto: controlla la pagina e rilancia'; break; }
      // Banner dei cookie: va tolto di mezzo, altrimenti copre il modulo
      try { if (await chiudiBannerCookie()) await sleep(600); } catch (e) { segnala('banner cookie', e); }
      // Schermata "come vuoi registrarti?": prende la via classica e poi compila
      try { if (await scegliMetodoClassico()) await sleep(800); } catch (e) { segnala('scelta metodo', e); }
      // Pagina di presentazione senza campi: apre il modulo vero
      try { if (await avviaRegistrazione()) await sleep(1200); } catch (e) { segnala('apertura modulo', e); }
      fase(`passo ${i + 1}: compilo`);
      const res = await run();
      fase(`passo ${i + 1}: compilato, controllo prima di Avanti`);
      ultimo = res || {};
      filled += res.filled || 0;
      // Modalità debug: rapporto di questo passo (struttura, compilati, errori del sito), senza valori
      try {
        const err = rilevaErrori();
        const vuoti = campiObbligatoriVuoti().map((el) => nomeBreve(el) || 'campo').slice(0, 8);
        inviaSegnalazione(`debug passo ${i + 1}`, `compilati ${res.filled || 0}` + (vuoti.length ? ` · vuoti: ${vuoti.join(', ')}` : '')
          + (err.tutti ? ` · errori: ${err.campi.map((c) => `${c.campo} «${c.testo}»`).concat(err.avvisi).join(' | ')}` : ''), true);
      } catch (_) {}
      if (!campiObbligatoriVuoti().length) schedeOk++;
      if (i === maxPassi) { motivo = 'raggiunto il limite di step'; break; }
      // Prima di premere "Avanti": captcha, errori del sito, codice SMS, bonus, campi vuoti
      motivo = bloccoAvanzamento();
      if (motivo) break;
      // Alcuni siti (Planetwin365, Goldbet) validano il codice fiscale lato server e
      // sbloccano "Avanti" solo dopo la risposta: conviene riprovare qualche volta.
      let btn = trovaAvanti();
      for (let k = 0; !btn && k < 4; k++) { await sleep(1500); btn = trovaAvanti(); }
      if (!btn) { motivo = 'ultimo passo: pronto, controlla e premi tu il pulsante finale'; break; }
      if (!(await contoAllaRovescia('Avanti tra'))) { motivo = 'fermato da te'; break; }
      // ricontrolla: nei 3 secondi la pagina può essere cambiata
      if (!isVisible(btn) || btn.disabled) { btn = trovaAvanti(); if (!btn) { motivo = '"Avanti" non più disponibile'; break; } }
      etichettaPulsante('Avanti →');
      segnaRipresa(); // se la pagina si ricarica, il giro riparte da solo
      const prima = firmaStep();
      // per le tendine conta il riquadro, non il campo interno (che sparisce quando si chiudono)
      const visibileDavvero = (el) => el.isConnected && isVisible(contenitoreTendina(el) || el);
      const campiPrima = collectFields().filter(visibileDavvero);
      console.log('[Compila Registrazione] avanti →', norm(btn.innerText || btn.value || ''));
      fase(`passo ${i + 1}: premuto Avanti`);
      realClick(btn);
      passi++;
      // "Cambiato" = i campi di prima non ci sono più (o quasi): un menu che si apre o un messaggio
      // d'errore non è uno step nuovo, e non deve far ricompilare tutto da capo
      const ancoraQui = () => campiPrima.filter(visibileDavvero).length;
      const attendiCambio = async (mezziSecondi) => {
        for (let k = 0; k < mezziSecondi; k++) {
          await sleep(500);
          if (firmaStep() !== prima && (!campiPrima.length || ancoraQui() <= campiPrima.length * 0.3)) return 'cambiato';
          if (rilevaErrori().tutti) return 'errori';   // il sito ha rifiutato lo step
        }
        return 'fermo';
      };
      let esito = await attendiCambio(14);
      // Il sito non ha reagito e non dice niente: siti lenti o che vogliono due pressioni
      // (postback ASP.NET, pulsanti che si attivano dopo un controllo). Una seconda prova, poi basta.
      if (esito === 'fermo') {
        const ancora = trovaAvanti();
        if (ancora && !window.__crStop) {
          console.log('[Compila Registrazione] nessun cambio: seconda pressione di Avanti');
          realClick(ancora);
          esito = await attendiCambio(14);
        }
      }
      if (esito !== 'cambiato') {
        const blocco = bloccoAvanzamento();   // perché non è andato avanti? (errori, captcha, OTP…)
        motivo = blocco || 'il sito non è andato avanti dopo "Avanti": controlla la pagina';
        break;
      }
      etichettaPulsante('Compilo…');
      await sleep(600);
    }
    togliRipresa();
    window.__crStop = false;
    etichettaPulsante(null);
    const nota = (passi ? ` · ${passi} step avanzati` : '') + (schedeOk ? ` · ${schedeOk} schede completate ✔` : '');
    return {
      ...ultimo, filled, passi, motivo, wizard: true,
      docMsg: (ultimo.docMsg || '') + nota + (motivo ? ` · fermato: ${motivo}` : ''),
      uploaded: ultimo.uploaded || 0, manuali: ultimo.manuali || [], nickname: ultimo.nickname || ''
    };
  }

  /* ------------------------------------------------------------------ */
  /*  UI in pagina: pulsante flottante + toast                           */
  /* ------------------------------------------------------------------ */

  function toast(msg, isError = false) {
    if (window !== window.top) return; // solo nel frame principale
    let t = document.getElementById('cr-autofill-toast');
    if (!t) {
      t = document.createElement('div');
      t.id = 'cr-autofill-toast';
      document.documentElement.appendChild(t);
    }
    // Riga 1 in evidenza (l'esito), le altre più piccole (numeri, versione)
    const [riga1, ...resto] = String(msg).split('\n');
    const titolo = document.createElement('b'); titolo.className = 'cr-t1'; titolo.textContent = riga1;
    const sotto = document.createElement('span'); sotto.className = 'cr-t2'; sotto.textContent = resto.join('\n');
    t.replaceChildren(titolo, ...(resto.length ? [sotto] : []));
    // Colore di stato: verde = tutto ok, giallo = da controllare, rosso = bloccato
    const stato = /^⛔/.test(riga1) || isError ? 'cr-error' : /^⚠/.test(riga1) ? 'cr-warn' : /^(✅|✔|↻)/.test(riga1) ? 'cr-ok' : 'cr-info';
    t.classList.remove('cr-error', 'cr-warn', 'cr-ok', 'cr-info');
    t.classList.add(stato);
    t.classList.add('cr-show');
    t.style.cursor = 'pointer';
    t.onclick = () => { try { showTextPanel(testoReport()); } catch (e) { console.warn(e); } };
    clearTimeout(toast._t);
    // Se c'è qualcosa da controllare resta in vista più a lungo, così si fa in tempo a toccarlo
    const durata = /⚠/.test(msg) ? 12000 : 6000;
    toast._t = setTimeout(() => t.classList.remove('cr-show'), durata);
  }

  /** Pannello in pagina con i dati salvati (profilo + cronologia credenziali, senza le immagini). */
  async function showProfilePanel() {
    const res = await chrome.storage.local.get([STORAGE_KEY, HISTORY_KEY, DOCS_KEY]);
    const docs = res[DOCS_KEY] || {};
    const data = {
      profilo: res[STORAGE_KEY] || null,
      documentoImmagini: { fronte: docs.fronte ? `${docs.fronte.name} (${Math.round(docs.fronte.size / 1024)} KB)` : null, retro: docs.retro ? `${docs.retro.name} (${Math.round(docs.retro.size / 1024)} KB)` : null },
      registrazioni: res[HISTORY_KEY] || []
    };
    let panel = document.getElementById('cr-autofill-panel');
    if (!panel) {
      panel = document.createElement('div');
      panel.id = 'cr-autofill-panel';
      panel.style.cssText = 'all:initial;position:fixed;right:20px;bottom:72px;z-index:2147483647;width:420px;max-height:70vh;overflow:auto;background:#fff;color:#111;border:1px solid #ccc;border-radius:10px;box-shadow:0 8px 24px rgba(0,0,0,.25);font:12px/1.4 ui-monospace,Menlo,monospace;padding:10px;white-space:pre-wrap;word-break:break-all';
      document.documentElement.appendChild(panel);
    }
    panel.textContent = JSON.stringify(data, null, 2);
    const close = document.createElement('button');
    close.textContent = '✕ chiudi';
    close.style.cssText = 'all:initial;display:block;margin:0 0 10px auto;padding:8px 14px;cursor:pointer;color:#b91c1c;background:#fee2e2;border-radius:8px;font:600 14px system-ui';
    close.onclick = () => panel.remove();
    panel.prepend(close);
  }

  /** Dump diagnostico dei campi di QUESTO frame + piano di riconoscimento (per capire cosa non viene mappato). */
  function dumpFields() {
    const lines = [`### frame ${location.origin}${location.pathname} (${window === window.top ? 'top' : 'iframe'})`];
    let fields = [];
    try { fields = collectFields(); } catch (e) { lines.push('collectFields error: ' + e.message); }
    const matches = matchFields(fields);
    const byEl = new Map(matches.map((m) => [m.d.el, m]));
    for (const el of fields) {
      const d = describe(el);
      const m = byEl.get(el);
      const attrs = ['name', 'id', 'type', 'role', 'placeholder', 'autocomplete', 'maxlength', 'readonly', 'aria-label', 'formcontrolname']
        .filter((k) => el.hasAttribute(k)).map((k) => `${k}=${el.getAttribute(k).slice(0, 30)}`).join(' ');
      const sel = el.tagName === 'SELECT' ? ` OPT${el.options.length}:${Array.from(el.options).slice(0, 3).map((o) => o.value + '=' + o.textContent.trim().slice(0, 14)).join('|')}` : '';
      lines.push(`${el.tagName.toLowerCase()} ${attrs} L="${d.label.slice(0, 40)}" S="${d.section.slice(0, 30)}"${sel} → ${m ? m.def.key + ' (' + m.score + ')' : '—'}`);
    }
    // Elementi "simil-select" non riconosciuti come campi (div/span cliccabili con testo tipo "Seleziona…")
    const extra = Array.from(document.querySelectorAll('[role="button"], [aria-haspopup], .select, .dropdown, [class*="select" i], [class*="dropdown" i]'))
      .filter((n) => !fields.includes(n) && isVisible(n) && /selez|scegli|select|choose/i.test(n.textContent || '') && (n.textContent || '').trim().length < 60)
      .slice(0, 15);
    for (const n of extra) lines.push(`[widget] <${n.tagName.toLowerCase()} class="${(n.className + '').slice(0, 40)}" role=${n.getAttribute('role')}> "${(n.textContent || '').trim().slice(0, 40)}"`);
    return lines.join('\n');
  }

  /** Sonda diagnostica: clicca ogni widget-select e riporta cosa compare nel DOM. */
  async function probeWidgets() {
    const lines = [`### probe ${location.origin}${location.pathname}`];
    const fields = collectFields().filter((el) => el.__crWidgetSelect).slice(0, 4);
    if (!fields.length) return lines.concat('nessun widget-select in questo frame').join('\n');
    const OPT_SEL = 'li, [role="option"], [class*="option" i], [class*="item" i], [class*="row" i]';
    for (const el of fields) {
      const doc = el.ownerDocument;
      lines.push(`\n--- widget <${el.tagName.toLowerCase()} class="${(el.className + '').slice(0, 50)}"> "${(el.textContent || '').trim().slice(0, 40)}"`);
      lines.push(`    html: ${el.outerHTML.slice(0, 250).replace(/\s+/g, ' ')}`);
      const before = new Set(Array.from(doc.querySelectorAll(OPT_SEL)).filter(isVisible));
      try { el.focus(); } catch (_) {}
      realClick(el);
      await sleep(600);
      const after = Array.from(doc.querySelectorAll(OPT_SEL)).filter((n) => isVisible(n) && !before.has(n));
      lines.push(`    voci comparse: ${after.length}`);
      for (const n of after.slice(0, 6)) lines.push(`      + <${n.tagName.toLowerCase()} class="${(n.className + '').slice(0, 40)}"> "${(n.textContent || '').trim().slice(0, 32)}"`);
      fire(el, 'keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27 });
      realClick(el);
      await sleep(200);
    }
    return lines.join('\n');
  }

  /** Sonda 2: apre un widget, trova la voce giusta e prova varie tecniche di click, riportando quale funziona. */
  async function probeClickTechniques(wanted) {
    const lines = [`### probe2 ${location.origin}${location.pathname} (cerco "${wanted}")`];
    const widgets = collectFields().filter((el) => el.__crWidgetSelect);
    if (!widgets.length) return lines.concat('nessun widget-select').join('\n');
    const OPT_SEL = 'li, [role="option"], [class*="option" i], [class*="item" i], [class*="row" i]';
    const el = widgets.find((w) => norm(w.textContent).includes('provincia')) || widgets[0];
    const doc = el.ownerDocument;
    const orig = (el.textContent || '').trim();
    lines.push(`widget: "${orig.slice(0, 40)}"`);
    const before = new Set(Array.from(doc.querySelectorAll(OPT_SEL)).filter(isVisible));
    realClick(el);
    await sleep(700);
    const opts = Array.from(doc.querySelectorAll(OPT_SEL)).filter((n) => isVisible(n) && !before.has(n));
    const nw = norm(wanted);
    const hits = opts.filter((n) => norm(n.textContent).startsWith(nw));
    lines.push(`voci: ${opts.length}, match "${wanted}": ${hits.length}`);
    if (!hits.length) return lines.join('\n');
    const pick = hits.reduce((a, b) => (a.contains(b) ? b : a));
    const row = pick.closest('li, [role="option"]') || pick;
    const radio = row.querySelector('input');
    lines.push(`pick: <${pick.tagName.toLowerCase()} class="${(pick.className + '').slice(0, 40)}">`);
    lines.push(`row:  <${row.tagName.toLowerCase()} class="${(row.className + '').slice(0, 40)}">`);
    lines.push(`radio: ${radio ? '<input type=' + (radio.getAttribute('type') || '(assente)') + ' class="' + (radio.className + '').slice(0, 30) + '">' : 'nessuno'}`);
    const techniques = [
      ['realClick(pick)', () => realClick(pick)],
      ['realClick(row)', () => realClick(row)],
      ['row.click()', () => row.click()],
      ['radio.click()', () => radio && radio.click()],
      ['realClick(radio)', () => radio && realClick(radio)],
      ['pointerdown+up su row', () => { const PE = typeof PointerEvent === 'function' ? PointerEvent : MouseEvent; row.dispatchEvent(new PE('pointerdown', { bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', isPrimary: true })); row.dispatchEvent(new PE('pointerup', { bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', isPrimary: true })); }],
      ['mousedown+mouseup+click su pick', () => { ['mousedown', 'mouseup', 'click'].forEach((t) => pick.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true }))); }],
      ['tastiera: lettere + Enter', () => { try { el.focus(); } catch (_) {} for (const ch of wanted.slice(0, 3)) { fire(doc.activeElement || el, 'keydown', { key: ch }); fire(doc.activeElement || el, 'keypress', { key: ch }); } fire(doc.activeElement || el, 'keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13 }); }]
    ];
    for (const [name, fn] of techniques) {
      try { fn(); } catch (e) { lines.push(`${name} → errore ${e.message}`); continue; }
      await sleep(500);
      const now = (el.textContent || '').trim();
      const stillOpen = Array.from(doc.querySelectorAll(OPT_SEL)).some((n) => isVisible(n) && !before.has(n));
      lines.push(`${name} → widget="${now.slice(0, 30)}" ${now !== orig ? '*** FUNZIONA ***' : ''} lista:${stillOpen ? 'aperta' : 'chiusa'}`);
      if (now !== orig) break;
      if (!stillOpen) { realClick(el); await sleep(500); }
    }
    return lines.join('\n');
  }

  function showTextPanel(text) {
    let panel = document.getElementById('cr-autofill-panel');
    if (!panel) {
      panel = document.createElement('div');
      panel.id = 'cr-autofill-panel';
      // Su telefono occupa quasi tutto lo schermo, su computer resta un riquadro in basso a destra
      const piccolo = window.innerWidth <= 640 || window.matchMedia('(pointer: coarse)').matches;
      panel.style.cssText = piccolo
        ? 'all:initial;position:fixed;left:8px;right:8px;bottom:8px;z-index:2147483647;max-height:72vh;overflow:auto;-webkit-overflow-scrolling:touch;background:#fff;color:#111;border:1px solid #ccc;border-radius:12px;box-shadow:0 8px 24px rgba(0,0,0,.3);font:13px/1.45 ui-monospace,Menlo,monospace;padding:14px;white-space:pre-wrap;overflow-wrap:anywhere'
        : 'all:initial;position:fixed;right:20px;bottom:72px;z-index:2147483647;width:560px;max-height:75vh;overflow:auto;background:#fff;color:#111;border:1px solid #ccc;border-radius:10px;box-shadow:0 8px 24px rgba(0,0,0,.25);font:11px/1.35 ui-monospace,Menlo,monospace;padding:10px;white-space:pre-wrap;word-break:break-all';
      document.documentElement.appendChild(panel);
    }
    panel.textContent = text;
    const close = document.createElement('button');
    close.textContent = '✕ chiudi';
    close.style.cssText = 'all:initial;display:block;margin:0 0 10px auto;padding:8px 14px;cursor:pointer;color:#b91c1c;background:#fee2e2;border-radius:8px;font:600 14px system-ui';
    close.onclick = () => panel.remove();
    panel.prepend(close);
  }

  /** Nell'app: dice al lato Android cosa sta facendo il motore (se la pagina va in crash si sa dove). */
  function fase(testo) {
    try { if (typeof CRBridge !== 'undefined' && CRBridge && CRBridge.fase) CRBridge.fase(String(testo).slice(0, 160)); } catch (_) {}
  }

  /** Ferma tutto: compilazione, avanzamento automatico, conto alla rovescia e ripresa dopo il ricarico. */
  function fermaCompilazione() {
    window.__crStop = true;
    try { togliRipresa(); } catch (_) {}
    try { etichettaPulsante(null); } catch (_) {}
    const b = document.getElementById('cr-autofill-btn');
    if (b) b.classList.remove('cr-busy');
    try { toast('✋ Fermato: non compilo e non vado avanti', 'cr-info'); } catch (_) {}
  }

  function injectButton() {
    if (window !== window.top) return; // il pulsante solo nel frame principale
    if (!document.getElementById('cr-autofill-stop')) {
      // Pulsante Stop accanto alla "C": compare solo mentre il motore lavora (o conta i secondi)
      const stop = document.createElement('button');
      stop.id = 'cr-autofill-stop';
      stop.type = 'button';
      stop.title = 'Ferma la compilazione';
      stop.textContent = '■';
      stop.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); fermaCompilazione(); });
      document.documentElement.appendChild(stop);
    }
    if (document.getElementById('cr-autofill-btn')) return;
    const btn = document.createElement('button');
    btn.id = 'cr-autofill-btn';
    btn.type = 'button';
    // Pulsante compatto: una "C" tonda; al passaggio del mouse si allarga e mostra l'etichetta
    const ico = document.createElement('span'); ico.className = 'cr-ico'; ico.textContent = 'C';
    const lbl = document.createElement('span'); lbl.className = 'cr-lbl'; lbl.textContent = 'Compila Form';
    btn.append(ico, lbl);
    const setBusy = (on) => {
      btn.classList.toggle('cr-busy', on); lbl.textContent = on ? 'Compilo…' : 'Compila Form';
      const st = document.getElementById('cr-autofill-stop'); if (st) st.classList.toggle('cr-vis', on);
    };
    btn.title = 'Compila automaticamente i campi di registrazione';
    try { btn.dataset.ext = chrome.runtime.id; btn.dataset.ver = chrome.runtime.getManifest().version; } catch (_) {}
    btn.addEventListener('click', async (e) => {
      e.preventDefault(); e.stopPropagation();
      // Shift+click REALE (isTrusted): mostra i dati salvati in un pannello. I click sintetici da script non contano.
      if (e.isTrusted && e.shiftKey) { await showProfilePanel(); return; }
      // Alt+click REALE: diagnostica — struttura dei campi di tutti i frame + piano di riconoscimento
      // Ctrl+click REALE: sonda i widget "select" (cosa compare quando li si clicca)
      if (e.isTrusted && e.ctrlKey) {
        let res = null;
        try { res = await chrome.runtime.sendMessage({ type: 'PROBE_ALL' }); } catch (_) {}
        showTextPanel(res && res.dump ? res.dump : await probeWidgets());
        return;
      }
      if (e.isTrusted && e.altKey) {
        let res = null;
        try { res = await chrome.runtime.sendMessage({ type: 'DUMP_ALL' }); } catch (_) {}
        showTextPanel(res && res.dump ? res.dump : dumpFields());
        return;
      }
      if (btn.classList.contains('cr-busy')) {   // già in corsa: un tocco la ferma
        fermaCompilazione(); setBusy(false); lbl.textContent = 'Fermo ✋';
        setTimeout(() => { if (!btn.classList.contains('cr-busy')) lbl.textContent = 'Compila Form'; }, 1500);
        return;
      }
      setBusy(true);
      try {
        // Passa dal service worker: compila in TUTTI i frame (anche iframe cross-origin)
        await chrome.runtime.sendMessage({ type: 'RUN_ALL' }); // il toast arriva via AUTOFILL_TOAST
      } catch (err) {
        // Service worker non raggiungibile (es. estensione appena ricaricata): compila almeno questo frame
        showResultToast(await runOrWizard());
      } finally { setBusy(false); }
    });
    document.documentElement.appendChild(btn);
  }

  // Il pulsante viene (re)iniettato se la SPA sostituisce il body
  injectButton();

  // Ripresa dell'avanzamento automatico dopo un "Avanti" che ha ricaricato la pagina
  (async () => {
    if (window !== window.top) return;
    let stato = null;
    try { stato = JSON.parse(sessionStorage.getItem(WIZ_KEY) || 'null'); } catch (_) {}
    if (!stato || !(stato.scade > Date.now())) { togliRipresa(); return; }
    if ((stato.riprese || 0) >= MAX_RIPRESE) { togliRipresa(); return; }
    try { sessionStorage.setItem(WIZ_KEY, JSON.stringify({ scade: Date.now() + 30000, riprese: (stato.riprese || 0) + 1 })); } catch (_) {}
    if (document.readyState !== 'complete') await new Promise((r) => window.addEventListener('load', r, { once: true }));
    window.__crStop = false;
    if (!(await contoAllaRovescia('Riprendo tra'))) { togliRipresa(); etichettaPulsante(null); return; }
    etichettaPulsante('Compilo…');
    try { await chrome.runtime.sendMessage({ type: 'RUN_ALL' }); }
    catch (_) { showResultToast(await runOrWizard()); }
    etichettaPulsante(null);
  })();
  new MutationObserver(() => { if (!document.getElementById('cr-autofill-btn') || !document.getElementById('cr-autofill-stop')) injectButton(); })
    .observe(document.documentElement, { childList: true });

  // Comando via CustomEvent dalla pagina (debug): document.dispatchEvent(new CustomEvent('cr-autofill-cmd',{detail:'probe'}))
  // detail: 'run' | 'probe' | 'dump' | 'profile'
  document.addEventListener('cr-autofill-cmd', async (ev) => {
    const cmd = (ev.detail && ev.detail.cmd) || ev.detail || 'run';
    try {
      if (cmd === 'stop') return void fermaCompilazione();
      if (cmd === 'profile') return void showProfilePanel();
      if (cmd === 'probe2' || (ev.detail && ev.detail.cmd === 'probe2')) {
        let res = null;
        const wanted = (ev.detail && ev.detail.wanted) || 'Ancona';
        try { res = await chrome.runtime.sendMessage({ type: 'PROBE2_ALL', wanted }); } catch (_) {}
        showTextPanel(res && res.dump ? res.dump : await probeClickTechniques(wanted));
        return;
      }
      // Legge i dati dalla pagina aperta (anche schede di sola lettura) e li salva nel profilo
      if (cmd === 'scrape' || cmd === 'importa') {
        const dati = scrapePage();
        const n = Object.keys(dati).length;
        if (!n) return void showTextPanel('Nessun dato riconosciuto in questa pagina.');
        const res = await chrome.storage.local.get(STORAGE_KEY);
        const prima = res[STORAGE_KEY] || {};
        const letti = dati.__documenti; delete dati.__documenti;
        const profilo = { ...prima, ...dati };
        if (letti || prima.documenti) {
          profilo.documenti = unisciDocumenti(prima, letti || (dati.numeroDocumento ? [Object.fromEntries(CAMPI_DOC.map((k) => [k, dati[k] || '']))] : []));
          const i = profilo.documenti.findIndex((d) => d.numeroDocumento && d.numeroDocumento === profilo.numeroDocumento);
          if (i >= 0) profilo.documentoAttivo = i;
        }
        await chrome.storage.local.set({ [STORAGE_KEY]: profilo });
        showTextPanel(`Importati ${n} dati nel profilo:\n\n` + JSON.stringify(dati, null, 2));
        return;
      }
      if (cmd === 'probe' || cmd === 'dump') {
        const type = cmd === 'probe' ? 'PROBE_ALL' : 'DUMP_ALL';
        let res = null;
        try { res = await chrome.runtime.sendMessage({ type }); } catch (_) {}
        showTextPanel(res && res.dump ? res.dump : (cmd === 'probe' ? await probeWidgets() : dumpFields()));
        return;
      }
      // Senza service worker raggiungibile (o nell'app Android, dove non esiste) compila questo frame
      try { await chrome.runtime.sendMessage({ type: 'RUN_ALL' }); }
      catch (_) { showResultToast(await runOrWizard()); }
    } catch (err) { showTextPanel('errore: ' + err.message); }
  });

  // Comando dal popup
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'AUTOFILL_RUN') {
      runOrWizard().then(sendResponse).catch((e) => sendResponse({ filled: 0, error: String(e) }));
      return true; // risposta asincrona
    }
    if (msg?.type === 'AUTOFILL_SCRAPE') {
      try { sendResponse({ data: scrapePage() }); } catch (e) { sendResponse({ data: {}, error: String(e) }); }
      return false;
    }
    if (msg?.type === 'AUTOFILL_PROBE2') {
      probeClickTechniques(msg.wanted || 'Ancona').then((d) => sendResponse({ dump: d })).catch((e) => sendResponse({ dump: 'probe2 error: ' + e.message }));
      return true;
    }
    if (msg?.type === 'AUTOFILL_PROBE') {
      probeWidgets().then((d) => sendResponse({ dump: d })).catch((e) => sendResponse({ dump: 'probe error: ' + e.message }));
      return true;
    }
    if (msg?.type === 'AUTOFILL_DUMP') {
      try { sendResponse({ dump: dumpFields() }); } catch (e) { sendResponse({ dump: 'dump error: ' + e.message }); }
      return false;
    }
    if (msg?.type === 'AUTOFILL_TOAST') {
      showResultToast(msg.result);
      return false;
    }
  });
})(
  // Motore Firefox dell'app (GeckoView): le API chrome.* arrivano da ponte.js; altrove le solite
  (typeof globalThis !== 'undefined' && globalThis.__crChromeGecko) || chrome
);
