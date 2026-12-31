#!/usr/bin/env bash
set -euo pipefail

BACKUP_DIR="/home/factory-user/factory-backups/20261229-pre-improvements"
DRY_RUN=0
if [ "${1:-}" = "--dry-run" ]; then
  DRY_RUN=1
  echo "[DRY RUN] Verifying rollback paths and backup integrity only; no files will be modified."
fi

MODIFIED_FILES=(
  "/opt/example-factory/library/INDEX.md"
  "/opt/example-factory/library/department/DEPARTMENT.md"
  "/opt/example-factory/library/department/agents/builder/guidance/role.md"
  "/opt/example-factory/library/department/agents/reviewer/guidance/role.md"
  "/opt/example-factory/library/department/agents/qa/guidance/role.md"
  "/opt/example-factory/library/department/agents/team-lead/guidance/role.md"
  "/opt/example-factory/library/department/hermes/advisor/AGENTS.md"
  "/home/factory-user/.hermes/profiles/coordinator/AGENTS.md"
)

ADDED_FILES=(
  "/opt/example-factory/library/department/tools/factory_prep.py"
  "/opt/example-factory/library/department/tools/test_factory_prep.py"
)

ADDED_DIRS=(
  "/opt/example-factory/library/department/tools/__pycache__"
  "/opt/example-factory/library/department/tools"
)

for f in "${MODIFIED_FILES[@]}"; do
  src="$BACKUP_DIR/files$f"
  if [ ! -f "$src" ]; then
    echo "ERROR: missing backup file $src" >&2
    exit 1
  fi
  if [ "$DRY_RUN" -eq 1 ]; then
    echo "[DRY RUN] would restore: $f <- $src"
  else
    cp -a "$src" "$f"
    echo "Restored: $f"
  fi
done

for f in "${ADDED_FILES[@]}"; do
  if [ "$DRY_RUN" -eq 1 ]; then
    echo "[DRY RUN] would remove added file: $f"
  else
    rm -f "$f"
    echo "Removed added file: $f"
  fi
done

for d in "${ADDED_DIRS[@]}"; do
  if [ "$DRY_RUN" -eq 1 ]; then
    echo "[DRY RUN] would clean dir: $d"
  else
    if [ -d "$d" ]; then
      if [[ "$d" == *"__pycache__" ]]; then
        rm -rf "$d"
      else
        rmdir "$d" 2>/dev/null || echo "Note: $d not empty, left in place"
      fi
    fi
  fi
done

if [ "$DRY_RUN" -eq 1 ]; then
  echo "[DRY RUN] Checking backup file sha256 against sha256-before.txt:"
  while read -r expected path; do
    actual="$(sha256sum "$BACKUP_DIR/files$path" | awk '{print $1}')"
    if [ "$expected" != "$actual" ]; then
      echo "ERROR: backup checksum mismatch for $path" >&2
      exit 1
    fi
  done < "$BACKUP_DIR/sha256-before.txt"
  echo "[DRY RUN] All 8 backup checksums match manifest-before."
else
  echo "Verifying restored files against sha256-before.txt..."
  sha256sum -c "$BACKUP_DIR/sha256-before.txt"
  echo ""
  echo "File rollback complete and verified."
  echo "Note on OpenRig watchdog job EXAMPLE_WATCHDOG_JOB:"
  echo "  It was stopped via rig watchdog stop EXAMPLE_WATCHDOG_JOB (a stopped job cannot be re-enabled in place)."
  echo "  The pre-change SQLite snapshot is at $BACKUP_DIR/openrig.sqlite.bak if a full DB restore is ever needed."
fi
