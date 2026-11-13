# Compila Registrazione

Due cose che condividono lo stesso motore: un'estensione per Chrome e un'app Android.
Servono a compilare in automatico i moduli di registrazione dei bookmaker ADM con i
propri dati, su siti dinamici, form a più passi e menu a tendina costruiti a mano.

## estensione/
Estensione Manifest V3 per Chrome / Brave / Edge.
`chrome://extensions` → Modalità sviluppatore → **Carica estensione non pacchettizzata** → scegli questa cartella.

- `content.js` — il motore: riconosce i campi (attributi, etichette, contesto), aggira la
  validazione di React/Vue/Angular, gestisce select native, combobox e tendine finte,
  genera nickname e password rispettando le regole del sito, spunta i consensi.
- `popup.html` / `popup.js` — profilo (anagrafica, nascita, residenza, documento con foto,
  credenziali, limite di deposito), cronologia delle registrazioni, copia/incolla e import/export JSON.
- `background.js` — compila anche dentro gli iframe di altri domini.
- `comuni.json` — 7897 comuni → sigla provincia, per dedurre la provincia dal comune.

## android/
App che apre i siti in una WebView e ci inietta lo **stesso** `content.js`, con uno strato
(`shim.js`) che ricrea le API `chrome.storage` / `chrome.runtime` sopra un ponte nativo.
Aprire la cartella con Android Studio, oppure compilare da riga di comando con Gradle.

Per aggiornare l'app dopo una modifica all'estensione basta ricopiare `content.js`,
`popup.html`, `popup.js` e `comuni.json` in `android/app/src/main/assets/`.

## apk/
`CompilaRegistrazione.apk` — l'ultima versione compilata, pronta da installare sul telefono
(Android chiederà il permesso per le fonti sconosciute). Viene rigenerata e ricaricata qui
automaticamente a ogni compilazione.

## Come si aggiorna tutto
Doppio click su `build-apk.command` (nella cartella del progetto): compila l'APK e poi
aggiorna da solo questo repository con estensione, sorgenti dell'app e APK nuovo.
Per aggiornare soltanto i file, senza ricompilare: `push-github.command`.

## Limiti noti
- I captcha non vengono toccati.
- L'ultimo pulsante di conferma non viene mai premuto: l'invio resta all'utente.
- Alcuni siti (bet365) accettano solo click reali: quei campi vengono evidenziati e si scelgono a mano.
- Nell'app, i moduli dentro iframe di altri domini non vengono compilati.
