#!/bin/bash
# Carica estensione + app su GitHub. Doppio click per lanciarlo.
cd "$(dirname "$0")" || exit 1
REPO="https://github.com/giovannizinco/compila-registrazione-android.git"
echo "== Carico su $REPO =="
command -v git >/dev/null || { echo "Git non è installato. Esegui: xcode-select --install"; read -p "Invio per chiudere"; exit 1; }

git init -q 2>/dev/null
git symbolic-ref HEAD refs/heads/main 2>/dev/null
[ -z "$(git config user.email)" ] && git config user.email "giovannizinco@users.noreply.github.com"
[ -z "$(git config user.name)" ] && git config user.name "giovannizinco"
git remote remove origin 2>/dev/null
git remote add origin "$REPO"

git add -A
git commit -q -m "Estensione Chrome e app Android per la compilazione dei moduli di registrazione" || echo "(niente di nuovo da salvare)"

echo "== Invio a GitHub =="
if ! git push -u origin main 2>/dev/null; then
  echo ""
  echo "Serve un token: GitHub → Settings → Developer settings → Personal access tokens"
  echo "→ Fine-grained → repository compila-registrazione-android → Contents: Read and write."
  read -r -s -p "Incolla qui il token (non si vede mentre scrivi, poi Invio): " TOK; echo
  if [ -n "$TOK" ]; then
    git push -u "https://$TOK@github.com/giovannizinco/compila-registrazione-android.git" main && \
      git remote set-url origin "$REPO"
  fi
fi

if git ls-remote --exit-code origin >/dev/null 2>&1 && [ -n "$(git log --oneline -1 2>/dev/null)" ]; then
  echo ""
  echo "=== FATTO: https://github.com/giovannizinco/compila-registrazione-android ==="
fi
read -p "Premi Invio per chiudere questa finestra"
