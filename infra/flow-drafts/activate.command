#!/bin/zsh
set -eu
set -o pipefail
cd "${0:A:h}"
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
echo "HandleFast — connexion des deux comptes Flowpallet au navigateur serveur."
echo "Les mots de passe sont masqués et envoyés dans les secrets Cloudflare."
echo "Utilise de préférence des comptes limités au SAV avec accès aux deux formulaires."
for account in PERSONAL COMPANY; do
  if [[ "$account" = PERSONAL ]]; then
    echo "Compte personnel (La Combi Bébé et Mundo Joyero)"
  else
    echo "Compte société (sept autres boutiques)"
  fi
  read -r 'mail?E-mail Flowpallet (Entrée pour ignorer) > '
  [[ -n "$mail" ]] || continue
  read -rs 'pw?Mot de passe Flowpallet > '
  echo
  [[ -n "$pw" ]] || exit 1
  { print -r -- "$mail"; print -rn -- "$pw"; } |
    node -e 'const s=require("fs").readFileSync(0,"utf8"),i=s.indexOf("\n");process.stdout.write(JSON.stringify({email:s.slice(0,i),password:s.slice(i+1)}))' |
    ../../node_modules/.bin/wrangler secret put "$account" --config wrangler.jsonc
  unset pw
  echo "Vérification de la connexion depuis le serveur…"
  (cd ../..; node_modules/.bin/convex run --prod flowpallet:draftHealth "{\"scope\":\"${account:l}\",\"login\":true}")
done
echo "Terminé. Seul le résultat authenticated confirme la connexion."
