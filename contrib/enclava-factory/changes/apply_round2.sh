#!/usr/bin/env bash
set -euo pipefail

python3 - << 'PY'
from pathlib import Path

TOP_RULE_MARKER = "## Identity-first rule (mandatory after every pickup, wake, restore, split, or compaction)"
TOP_RULE = (
    "## Identity-first rule (mandatory after every pickup, wake, restore, split, or compaction)\n\n"
    "1. **First tool call:** run `rig whoami --json` **alone** (no other command in the same turn).\n"
    "2. **Second tool call:** run `rig queue list --owned --json` **before** reading guidance, roadmap, or repository files.\n"
    "3. **Display & preparation helper:** use `/opt/example-factory/library/department/tools/factory_prep.py` (`display`, `intake-summary`, `snapshot-custody`, `parse-pages`, `init-dir`, `check-perms`) instead of ad-hoc `jq`/Python one-offs. Treat any display-only formatting error as **non-fatal** (never a STOP or administrative hand-back).\n"
    "4. **Private artifacts & Studio gates:** keep private directories under `~/.factory-artifacts/` at `0700`/`0600` (`umask 077` or `factory_prep.py init-dir`/`check-perms`), and keep Studio owner gates on explicit named choices (never a bare `Done` button).\n\n"
)

def prepend_once(path: str, marker: str, block: str) -> None:
    p = Path(path)
    text = p.read_text(encoding="utf-8")
    if marker in text:
        print(f"SKIP (already present): {path}")
        return
    p.write_text(block + text, encoding="utf-8")
    print(f"PREPENDED: {path}")

def append_once(path: str, marker: str, block: str) -> None:
    p = Path(path)
    text = p.read_text(encoding="utf-8")
    if marker in text:
        print(f"SKIP (already present): {path}")
        return
    if not text.endswith("\n"):
        text += "\n"
    p.write_text(text + block, encoding="utf-8")
    print(f"APPENDED: {path}")

# 1. Always-loaded seat instruction files (7 Pi AGENTS.md + 2 Claude lead CLAUDE.md) -> prepend at top so it survives compaction
always_loaded = [
    "/home/factory-user/.openrig/state/pi/development-builder@rigb/agent/AGENTS.md",
    "/home/factory-user/.openrig/state/pi/quality-qa@rigb/agent/AGENTS.md",
    "/home/factory-user/.openrig/state/pi/review-reviewer@rigb/agent/AGENTS.md",
    "/home/factory-user/.openrig/state/pi/development-builder@rig-a/agent/AGENTS.md",
    "/home/factory-user/.openrig/state/pi/infrastructure-builder@rig-a/agent/AGENTS.md",
    "/home/factory-user/.openrig/state/pi/quality-qa@rig-a/agent/AGENTS.md",
    "/home/factory-user/.openrig/state/pi/review-reviewer@rig-a/agent/AGENTS.md",
    "/opt/example-factory/library/department/rigs/rigb/lead/CLAUDE.md",
    "/opt/example-factory/library/department/rigs/rig-a/CLAUDE.md",
]
for path in always_loaded:
    prepend_once(path, TOP_RULE_MARKER, TOP_RULE)

# 2. Canonical rig CULTURE.md files -> prepend so future OpenRig projections inherit it
for path in [
    "/opt/example-factory/library/department/rigs/rigb/CULTURE.md",
    "/opt/example-factory/library/department/rigs/rig-a/CULTURE.md",
]:
    prepend_once(path, TOP_RULE_MARKER, TOP_RULE)

# 3. Rig-B README.md -> append operational helper note
append_once(
    "/opt/example-factory/library/department/rigs/rigb/README.md",
    "factory_prep.py",
    "\n## Shared preparation helper & identity-first rule\n\n"
    "- After any pickup, wake, restore, split, or compaction, every seat runs `rig whoami --json` alone first, then `rig queue list --owned --json` before reading guidance or repo files.\n"
    "- Use `/opt/example-factory/library/department/tools/factory_prep.py` (`display`, `intake-summary`, `snapshot-custody`, `parse-pages`, `init-dir`, `check-perms`) for read-only queue/event displays, custody snapshots, and `0700`/`0600` private-artifact hygiene. Display-only errors are non-fatal (never a STOP).\n"
    "- Keep Studio owner gates on explicit named choices, never a bare `Done` button.\n",
)

# 4. DEPARTMENT.md & 4 seat role.md files -> append identity-first + non-fatal display rule
dept_add = (
    "- **Identity-first after compaction/restore/wake:** always run `rig whoami --json` alone as the first tool call, then `rig queue list --owned --json`, before reading guidance or repository files.\n"
    "- **Safe read-only displays:** use `factory_prep.py display` / `intake-summary` (handles both object rows and arrays without `jq` type crashes); treat any display-only formatting error as non-fatal rather than a STOP or administrative hand-back.\n"
)
append_once("/opt/example-factory/library/department/DEPARTMENT.md", "Identity-first after compaction/restore/wake", dept_add)

role_add = (
    "- After any pickup, wake, restore, split, or compaction, run `rig whoami --json` alone first, then `rig queue list --owned --json`, before reading guidance. Use `factory_prep.py display` / `intake-summary` instead of ad-hoc `jq`/Python displays, and treat display-only errors as non-fatal (never a STOP).\n"
)
for role_path in [
    "/opt/example-factory/library/department/agents/builder/guidance/role.md",
    "/opt/example-factory/library/department/agents/reviewer/guidance/role.md",
    "/opt/example-factory/library/department/agents/qa/guidance/role.md",
    "/opt/example-factory/library/department/agents/team-lead/guidance/role.md",
]:
    append_once(role_path, "factory_prep.py display", role_add)
PY

BACKUP_DIR="/home/factory-user/factory-backups/20261230-round2"

echo "=== BUILDING rollback.sh ==="
cat << 'RB_EOF' > "$BACKUP_DIR/rollback.sh"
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
RB_EOF
chmod 700 "$BACKUP_DIR/rollback.sh"

echo "=== VALIDATING rollback.sh ==="
bash -n "$BACKUP_DIR/rollback.sh"
"$BACKUP_DIR/rollback.sh" --dry-run

echo "=== GENERATING CHANGELOG.md ==="
{
  echo "# Factory Process Improvements (Round 2) — 2026-12-30"
  echo ""
  echo "- Backup directory: $BACKUP_DIR"
  echo "- One-command rollback: $BACKUP_DIR/rollback.sh"
  echo "- Dry-run verification: $BACKUP_DIR/rollback.sh --dry-run"
  echo ""
  echo "## Summary of Changes"
  echo ""
  echo "1. Extended /opt/example-factory/library/department/tools/factory_prep.py (+ test_factory_prep.py, 11/11 tests passing) with summarize_queue_rows, summarize_transitions, summarize_intake, and never-fail display + intake-summary CLI subcommands."
  echo "2. Applied hard Identity-First rule (rig whoami --json alone first, then rig queue list --owned --json before reading guidance) + factory_prep.py display + 0700/0600 + named Studio choices to the TOP of all 9 always-loaded seat instruction files (7 Pi AGENTS.md + 2 Claude lead CLAUDE.md) across both rigb and rig-a."
  echo "3. Updated canonical source files (rigb/CULTURE.md, rigb/README.md, rig-a/CULTURE.md, DEPARTMENT.md, and all 4 agents/*/guidance/role.md) so future OpenRig re-projections inherit all Round 2 rules."
  echo ""
  echo "## Unified Diffs (Before -> After)"
  echo ""
  while read -r _ path; do
    echo "### $path"
    echo '```diff'
    diff -u "$BACKUP_DIR/files$path" "$path" || true
    echo '```'
    echo ""
  done < "$BACKUP_DIR/sha256-before.txt"
} > "$BACKUP_DIR/CHANGELOG.md"
chmod 600 "$BACKUP_DIR/CHANGELOG.md"

echo "=== VERIFYING ALWAYS-LOADED SEAT FILES & LIVE PIDS ==="
for f in \
  /home/factory-user/.openrig/state/pi/development-builder@rigb/agent/AGENTS.md \
  /home/factory-user/.openrig/state/pi/quality-qa@rigb/agent/AGENTS.md \
  /home/factory-user/.openrig/state/pi/review-reviewer@rigb/agent/AGENTS.md \
  /home/factory-user/.openrig/state/pi/development-builder@rig-a/agent/AGENTS.md \
  /home/factory-user/.openrig/state/pi/infrastructure-builder@rig-a/agent/AGENTS.md \
  /home/factory-user/.openrig/state/pi/quality-qa@rig-a/agent/AGENTS.md \
  /home/factory-user/.openrig/state/pi/review-reviewer@rig-a/agent/AGENTS.md \
  /opt/example-factory/library/department/rigs/rigb/lead/CLAUDE.md \
  /opt/example-factory/library/department/rigs/rig-a/CLAUDE.md; do
  printf "%s -> top=%s | factory_prep=%s\n" "$f" "$(head -n 1 "$f")" "$(grep -c factory_prep.py "$f")"
done

echo "--- Live PIDs ---"
ps -eo pid,ppid,lstart,comm | grep -E "1001|1002" | grep -v grep || true
ls -lh "$BACKUP_DIR"
