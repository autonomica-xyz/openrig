#!/usr/bin/env bash
set -euo pipefail

BACKUP_DIR="/home/factory-user/factory-backups/20261230-round2"
DRY_RUN=0
if [ "${1:-}" = "--dry-run" ]; then
  DRY_RUN=1
  echo "[DRY RUN] Verifying Round 2 rollback paths and backup integrity only; no files will be modified."
fi

while read -r expected path; do
  src="$BACKUP_DIR/files$path"
  if [ ! -f "$src" ]; then
    echo "ERROR: missing backup file $src" >&2
    exit 1
  fi
  if [ "$DRY_RUN" -eq 1 ]; then
    actual="$(sha256sum "$src" | awk '{print $1}')"
    if [ "$expected" != "$actual" ]; then
      echo "ERROR: backup checksum mismatch for $path" >&2
      exit 1
    fi
    echo "[DRY RUN] ok: $path"
  else
    cp -a "$src" "$path"
    echo "Restored: $path"
  fi
done < "$BACKUP_DIR/sha256-before.txt"

if [ "$DRY_RUN" -eq 1 ]; then
  echo "[DRY RUN] All 19 Round 2 backup checksums match sha256-before.txt."
else
  echo "Verifying restored files against sha256-before.txt..."
  sha256sum -c "$BACKUP_DIR/sha256-before.txt"
  echo "Round 2 rollback complete and verified."
fi
