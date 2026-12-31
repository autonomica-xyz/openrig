#!/usr/bin/env bash
set -euo pipefail

python3 - << 'PY'
from pathlib import Path

def append_section_once(path: str, marker: str, addition: str) -> None:
    p = Path(path)
    text = p.read_text(encoding="utf-8")
    if marker in text:
        print(f"SKIP (already present): {path}")
        return
    if not text.endswith("\n"):
        text += "\n"
    p.write_text(text + addition, encoding="utf-8")
    print(f"UPDATED: {path}")

def insert_after_once(path: str, anchor: str, marker: str, addition: str) -> None:
    p = Path(path)
    text = p.read_text(encoding="utf-8")
    if marker in text:
        print(f"SKIP (already present): {path}")
        return
    idx = text.find(anchor)
    if idx == -1:
        raise RuntimeError(f"Anchor not found in {path}: {anchor!r}")
    end = idx + len(anchor)
    p.write_text(text[:end] + addition + text[end:], encoding="utf-8")
    print(f"UPDATED: {path}")

# 1. DEPARTMENT.md
append_section_once(
    "/opt/example-factory/library/department/DEPARTMENT.md",
    "## Preparation helpers and private artifact hygiene",
    """
## Preparation helpers and private artifact hygiene

- Use the shared, tested helper `/opt/example-factory/library/department/tools/factory_prep.py` (importable module and CLI) for OpenRig custody snapshots (`snapshot-custody`), paginated `gh api --paginate` JSON-stream reads (`parse-pages` / `gh_api_paginated`), and explicit named predicate checks (`PredicateSpec` / `evaluate_predicates` with explicit `expect=True|False`) instead of writing ad-hoc per-run inline Python readers.
- Create every private run artifact directory under `~/.factory-artifacts/` with `umask 077` (`0700` dirs, `0600` files) or via `factory_prep.py` (`init-dir`, `write_private_*`, `check-perms`). Never assume login `umask 0002` yields `0600` files.
- Never attach `--wake-watchdog` periodic wake timers to hosted/unroutable members such as `coordinator@rig-a`; parked rows owned by hosted members are picked up on the shepherd's normal pass.
""",
)

# 2. Seat role guidance files
role_bullet = (
    "- Use `/opt/example-factory/library/department/tools/factory_prep.py` for custody snapshots, paginated `gh api` reads, "
    "and explicit named predicate checks (`expect=True|False`), and enforce `0700`/`0600` permissions on private "
    "directories under `~/.factory-artifacts/` (`umask 077` or `factory_prep.py init-dir` / `check-perms`).\n"
)

for role_path in [
    "/opt/example-factory/library/department/agents/builder/guidance/role.md",
    "/opt/example-factory/library/department/agents/reviewer/guidance/role.md",
    "/opt/example-factory/library/department/agents/qa/guidance/role.md",
    "/opt/example-factory/library/department/agents/team-lead/guidance/role.md",
]:
    append_section_once(role_path, "factory_prep.py", role_bullet)

# 3. advisor/AGENTS.md and coordinator/AGENTS.md
hosted_bullet = (
    "\n\n`coordinator@rig-a` is a hosted member with no managed wake target: never arm `--wake-watchdog` timers "
    "targeting `coordinator@rig-a`. Let the shepherd pick up parked `coordinator@rig-a` rows on its normal pass."
)
studio_bullet = (
    "\n\nKeep Studio owner gates on explicit named choices (never a bare `Done` button) so an acknowledgement "
    "is never misrecorded as an approval or decision."
)

for agents_path in [
    "/opt/example-factory/library/department/hermes/advisor/AGENTS.md",
    "/home/factory-user/.hermes/profiles/coordinator/AGENTS.md",
]:
    insert_after_once(
        agents_path,
        "A Slack post or worker claim is not state evidence.",
        "hosted member with no managed wake target",
        hosted_bullet,
    )
    insert_after_once(
        agents_path,
        "Reflect human decisions into the authoritative OpenRig/GitHub record.",
        "Studio owner gates on explicit named choices",
        studio_bullet,
    )

# 4. /opt/example-factory/library/INDEX.md
append_section_once(
    "/opt/example-factory/library/INDEX.md",
    "factory_prep.py",
    "\n- Shared factory preparation & private-artifact helper: `/opt/example-factory/library/department/tools/factory_prep.py` (unit tests: `test_factory_prep.py`).\n",
)
PY

BACKUP_DIR="/home/factory-user/factory-backups/20261229-pre-improvements"

echo "=== BUILDING rollback.sh ==="
cat << 'RB_EOF' > "$BACKUP_DIR/rollback.sh"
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
RB_EOF
chmod 700 "$BACKUP_DIR/rollback.sh"

echo "=== VALIDATING rollback.sh ==="
bash -n "$BACKUP_DIR/rollback.sh"
"$BACKUP_DIR/rollback.sh" --dry-run

echo "=== GENERATING CHANGELOG.md ==="
{
  echo "# Factory Process Improvements — 2026-12-29"
  echo ""
  echo "- Backup directory: $BACKUP_DIR"
  echo "- One-command file rollback: $BACKUP_DIR/rollback.sh"
  echo "- Dry-run verification: $BACKUP_DIR/rollback.sh --dry-run"
  echo "- Pre-change SQLite snapshot: $BACKUP_DIR/openrig.sqlite.bak"
  echo ""
  echo "## Summary of Changes"
  echo ""
  echo "1. Shared preparation & coordination-reader helper (A + B): Added /opt/example-factory/library/department/tools/factory_prep.py and test_factory_prep.py (8/8 unit tests passing + live snapshot-custody smoke test passing). Enforces deterministic 0700/0600 private-artifact permissions even under login umask 0002, provides OpenRig custody snapshot/verification helpers, paginated gh api JSON-stream parsing, and explicit PredicateSpec(expect=True|False) evaluation."
  echo "2. Stopped undeliverable watchdog retries (C): Ran rig watchdog stop EXAMPLE_WATCHDOG_JOB targeting hosted member coordinator@rig-a (1,460 failed delivery attempts since 2026-12-24). Parked row qitem-example-parked remains intact for normal shepherd pickup. Zero active watchdog jobs now target coordinator@rig-a."
  echo "3. Department, seat guidance & Coordinator instructions (D): Updated DEPARTMENT.md, all 4 seat role.md guidance files, advisor/AGENTS.md, coordinator/AGENTS.md, and INDEX.md to standardize on factory_prep.py, 0700/0600 private-artifact hygiene, no --wake-watchdog timers on hosted coordinator@rig-a, and explicit named choices on Studio owner gates."
  echo ""
  echo "## Unified Diffs (Before -> After)"
  echo ""
  for f in \
    "/opt/example-factory/library/INDEX.md" \
    "/opt/example-factory/library/department/DEPARTMENT.md" \
    "/opt/example-factory/library/department/agents/builder/guidance/role.md" \
    "/opt/example-factory/library/department/agents/reviewer/guidance/role.md" \
    "/opt/example-factory/library/department/agents/qa/guidance/role.md" \
    "/opt/example-factory/library/department/agents/team-lead/guidance/role.md" \
    "/opt/example-factory/library/department/hermes/advisor/AGENTS.md" \
    "/home/factory-user/.hermes/profiles/coordinator/AGENTS.md"; do
    echo "### $f"
    echo '```diff'
    diff -u "$BACKUP_DIR/files$f" "$f" || true
    echo '```'
    echo ""
  done
} > "$BACKUP_DIR/CHANGELOG.md"
chmod 600 "$BACKUP_DIR/CHANGELOG.md"

echo "=== FINAL CHECKS ==="
ls -lh "$BACKUP_DIR"
echo "--- Verifying live OpenRig daemon & Hermes still healthy ---"
ps -ef | grep -E "openrig/cli/daemon/dist/index.js|hermes" | grep -v grep | head -n 10
