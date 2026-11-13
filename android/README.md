# Compila Registrazione — app Android

Browser con dentro lo stesso motore dell'estensione Chrome: si apre il sito del bookmaker,
si tocca **⚡ Compila form** e il modulo di registrazione viene riempito con i dati del profilo.

## Come si installa
1. Android Studio → **Open** → scegli questa cartella (`android`).
2. Alla richiesta "Gradle wrapper non trovato" lascia che lo crei, oppure Studio userà il suo Gradle.
3. Collega il telefono (Debug USB attivo) e premi ▶ **Run**, oppure
   **Build → Build Bundle(s)/APK(s) → Build APK(s)** e copia l'APK sul telefono.

## Come si usa
- **Profilo**: stessa schermata del popup dell'estensione (anagrafica, nascita, residenza,
  documento con foto fronte/retro, credenziali, limite di deposito, consensi).
  I dati si salvano da soli mentre scrivi.
- **Browser**: scrivi l'indirizzo del bookmaker, arrivi al modulo e tocchi ⚡.
  C'è anche il pulsante fluttuante ⚡ dentro la pagina, come su computer.
- I dati sono solo sul telefono (`files/store.json` dell'app), non escono da lì.

## Com'è fatta
- `assets/content.js` — il motore, copia identica a quella dell'estensione: ogni correzione
  fatta sull'estensione si porta qui copiando il file.
- `assets/shim.js` — ricrea `chrome.storage` / `chrome.runtime` / `chrome.tabs` appoggiandosi
  al bridge nativo, così `content.js` e `popup.js` girano senza modifiche.
- `assets/popup.html` + `popup.js` — la schermata del profilo, identica all'estensione.
- `assets/comuni.json` — tabella comuni → provincia (per la provincia di rilascio/nascita).
- `JsBridge.kt` / `Store.kt` — ponte JavaScript ↔ Kotlin e archivio su file JSON.

## Limiti
- I moduli dentro **iframe di altri domini** non vengono compilati: nella WebView lo script
  entra solo nella pagina principale (su Chrome ci pensa il service worker). Riguarda pochi
  siti, bet365 in primis.
- I captcha non vengono toccati: vanno risolti a mano.
- L'ultimo pulsante di conferma non viene mai premuto dall'app.
