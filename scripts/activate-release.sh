#!/bin/bash
# Executed via ssh stdin by publish.py. Never execute uploaded files.
set -Eeuo pipefail
stage=$1
version=$2
expected=$3
checks=$4
web=/var/www/shledy-alpha-0101
[[ $stage =~ ^/tmp/shledy-[a-zA-Z0-9]{12}$ && $version =~ ^0\.1\.0-alpha\.[1-9][0-9]*$ ]]
exec 9>/var/lock/shledy-release
flock -n 9
cd "$web"
echo "$expected  releases/alpha.json" | sha256sum -c -
backup=$(mktemp -d /var/backups/shledy-release-XXXXXXXX)
echo "Backup: $backup"
mkdir "$backup/new"
pages=(index.html app.js docs.html guides.js style.css shledy.svg install.ps1)
assets=(shledy-"$version"-win-x64.zip shledy-"$version"-win-x64.tar.xz)
for f in "${pages[@]}" "${assets[@]}" SHA256SUMS.txt alpha.json checks; do
  [[ -f "$stage/$f" && ! -L "$stage/$f" ]]
  install -m644 "$stage/$f" "$backup/new/$f"
done
(cd "$backup/new"; echo "$checks  checks" | sha256sum -c -; sha256sum -c checks; sha256sum -c SHA256SUMS.txt)
mkdir "$backup/releases"
cp -p "${pages[@]}" "$backup/"
cp -p releases/{alpha.json,SHA256SUMS.txt} "$backup/releases/"
put(){ install -m644 "$1" "$2.next"; mv -f "$2.next" "$2"; }
restore(){
  trap - ERR
  for f in releases/alpha.json releases/SHA256SUMS.txt "${pages[@]}"; do put "$backup/$f" "$f"; done
  echo "Restored previous release" >&2
  exit 1
}
for f in "${assets[@]}"; do
  if [[ -e releases/$f ]]; then cmp "$backup/new/$f" "releases/$f"; else put "$backup/new/$f" "releases/$f"; fi
done
(cd releases && sha256sum -c "$backup/new/SHA256SUMS.txt")
trap restore ERR
put "$backup/new/SHA256SUMS.txt" releases/SHA256SUMS.txt
for f in "${pages[@]}"; do put "$backup/new/$f" "$f"; done
check(){ curl --max-time 20 -fsS --resolve shledy.com:443:127.0.0.1 "https://shledy.com/$1" | cmp - "$backup/new/$2"; }
check install.ps1 install.ps1
check "" index.html
check guides.js guides.js
check releases/SHA256SUMS.txt SHA256SUMS.txt
put "$backup/new/alpha.json" releases/alpha.json
check releases/alpha.json alpha.json
trap - ERR
for f in "${assets[@]}"; do unlink "$backup/new/$f"; done
echo "Published $version"