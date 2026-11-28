#!/bin/bash
# Aggiorna il repository GitHub con estensione, app e APK. Doppio click per lanciarlo.
# Con l'argomento "auto" non aspetta Invio alla fine (lo usa build-apk.command).
cd "$(dirname "$0")" || exit 1
REPO="https://github.com/giovannizinco/compila-registrazione-android.git"
EST="$HOME/Developer/compila-registrazione/autofill-registrazione"
APP="$HOME/Developer/compila-registrazione/CompilaRegistrazione"
APK="$HOME/Developer/compila-registrazione/CompilaRegistrazione.apk"

command -v git >/dev/null || { echo "Git non è installato. Esegui: xcode-select --install"; read -p "Invio per chiudere"; exit 1; }

# --- 1. riallinea il contenuto del repository a quello che c'è nelle cartelle di lavoro ---
echo "== Aggiorno i file =="
mkdir -p estensione android apk
for f in manifest.json background.js content.js popup.html popup.js styles.css comuni.json; do
  [ -f "$EST/$f" ] && cp -f "$EST/$f" "estensione/$f"
done
if [ -d "$APP" ]; then
  rsync -a --delete \
    --exclude 'build/' --exclude '.gradle/' --exclude 'local.properties' \
    --exclude '*.log' --exclude 'build-apk.command' --exclude '.DS_Store' \
    "$APP/" android/ 2>/dev/null || {
      # senza rsync: copia a mano i sorgenti
      cp -f "$APP"/*.kts "$APP"/gradle.properties android/ 2>/dev/null
      mkdir -p android/app && cp -f "$APP/app/build.gradle.kts" android/app/ 2>/dev/null
      mkdir -p android/app/src && cp -R "$APP/app/src" android/app/ 2>/dev/null
    }
fi
[ -f "$APK" ] && cp -f "$APK" apk/CompilaRegistrazione.apk && \
  echo "APK incluso ($(du -h "$APK" | cut -f1), del $(date -r "$APK" '+%d/%m %H:%M'))"

# --- 2. commit ---
git init -q 2>/dev/null
git symbolic-ref HEAD refs/heads/main 2>/dev/null
[ -z "$(git config user.email)" ] && git config user.email "giovannizinco@users.noreply.github.com"
[ -z "$(git config user.name)" ] && git config user.name "giovannizinco"
git remote get-url origin >/dev/null 2>&1 || git remote add origin "$REPO"

VER=$(grep -o '"version": *"[^"]*"' estensione/manifest.json | head -1 | sed 's/.*"\([0-9.]*\)"/\1/')
git add -A
if git diff --cached --quiet; then
  echo "Niente di cambiato dall'ultima volta."
else
  git commit -q -m "Aggiornamento ${VER:-} del $(date '+%d/%m/%Y %H:%M')"
fi

# --- 3. push ---
echo "== Invio a GitHub =="
if ! git push -u origin main 2>/dev/null; then
  echo ""
  echo "Serve un token: GitHub → Settings → Developer settings → Personal access tokens"
  echo "→ Fine-grained → repository compila-registrazione-android → Contents: Read and write."
  read -r -s -p "Incolla qui il token (non si vede mentre scrivi, poi Invio): " TOK; echo
  if [ -n "$TOK" ]; then
    git push -u "https://$TOK@github.com/giovannizinco/compila-registrazione-android.git" main
    git remote set-url origin "$REPO"
    git config branch.main.remote origin
  fi
fi
echo ""
echo "=== https://github.com/giovannizinco/compila-registrazione-android ==="
[ "$1" = "auto" ] || read -p "Premi Invio per chiudere questa finestra"
