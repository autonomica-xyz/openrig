set -euo pipefail
B=/home/factory-user/factory-backups/20261231-rigb-fallback
if [ -e "$B" ]; then echo "backup dir exists"; exit 1; fi
umask 077
mkdir -p "$B/files"
chmod 700 "$B"
P=/home/factory-user/.openrig/state/pi
for s in development-builder@rigb quality-qa@rigb review-reviewer@rigb development-builder@rig-a infrastructure-builder@rig-a quality-qa@rig-a review-reviewer@rig-a; do
  for f in extensions/fallback-router.ts models.json settings.json settings.json.bak config.yml models.yml; do
    if [ -e "$P/$s/agent/$f" ]; then
      mkdir -p "$B/files$P/$s/agent/$(dirname $f)"
      cp -p "$P/$s/agent/$f" "$B/files$P/$s/agent/$f"
    fi
  done
done
( cd "$B/files" && find . -type f -printf "%p\n" | sort | while read f; do stat -c "%a %s" "$f" | tr "\n" " "; sha256sum "$f"; done ) > "$B/sha256-before.txt"
ls -la "$B"
cat "$B/sha256-before.txt"
