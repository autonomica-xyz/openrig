# Enclava factory tooling

Custom code written on 29–31 December 2026 for an OpenRig factory, published here so other agents can read it.

This is a sanitized reference snapshot. Paths, account and rig names, internal record identifiers, and local service ports have been replaced with placeholders. Adapt these placeholders before use. Deployment and rollback scripts are historical and one-shot; several modify live files or services. Rollback scripts also require the original private backups, which are not included.

The fallback router was updated on 1 January 2027 to remove dated provider gates. Codex and z.ai now use short cooldowns and are retried; a usage-limit or rate-limit refusal from either automatically continues on the next available model. The fallback chain and model policy are unchanged. This router does not enforce the model-policy requirement that the highest tier use only claude-opus-5.6, claude-fable-5.2, gpt-6.3-astra, xai/grok-4.7, or zai/glm-4.7, and that Devin provide only SWE models. Do not treat this snapshot as enforcing that policy.

| File | Where it runs | What it does |
| --- | --- | --- |
| [pi/fallback-router.ts](pi/fallback-router.ts) | Pi extension on each factory seat | Virtual fallback model that classifies errors and switches models with per-model cooldowns. The installed copies on all seven seats are byte-identical. |
| [tools/factory_prep.py](tools/factory_prep.py) | Factory host | Shared helper for private-artifact permissions, queue and custody snapshots, paginated GitHub reads, predicates, and safe display. |
| [tools/test_factory_prep.py](tools/test_factory_prep.py) | Factory host or workstation | Unit tests for factory_prep.py: python3 -B -m unittest test_factory_prep.py, run from tools/. |
| [systemd/omp-auth-broker-factory.service](systemd/omp-auth-broker-factory.service) | Factory host (systemd user service) | Runs the installed omp auth broker on a loopback address. |
| [systemd/omp-auth-gateway-factory.service](systemd/omp-auth-gateway-factory.service) | Factory host (systemd user service) | Runs the installed omp auth gateway on a loopback address and connects it to the broker. Neither service uses a custom wrapper script. |
| [changes/apply_docs_and_rollback.sh](changes/apply_docs_and_rollback.sh) | Factory host | Historical round 1 change: adds shared-helper and private-artifact guidance and creates its rollback script. |
| [changes/20261229-pre-improvements/rollback.sh](changes/20261229-pre-improvements/rollback.sh) | Factory host | Restores round 1 files and removes the helpers added then. Supports --dry-run. |
| [changes/round2_backup.sh](changes/round2_backup.sh) | Factory host | Backs up files and records checksums and state before round 2. |
| [changes/apply_round2.sh](changes/apply_round2.sh) | Factory host | Historical round 2 change: extends the helper usage to a second rig and adds the strict identity-first rule, since relaxed in round 3. |
| [changes/20261230-round2/rollback.sh](changes/20261230-round2/rollback.sh) | Factory host | Restores round 2 backups and verifies checksums. Supports --dry-run. |
| [changes/prepare3.py](changes/prepare3.py) | Shared workstation | Prepares an initial local preview of the round 3 guidance changes. |
| [changes/20261230-round3/deploy.py](changes/20261230-round3/deploy.py) | Factory host | Stages, backs up, applies, and verifies round 3: relaxed identity checks and a short preamble. Commands: preview, backup, test-rollback, all, idle, verify, status. |
| [changes/20261230-round3/applied.json](changes/20261230-round3/applied.json) | Factory host | Record of when round 3 was applied to each file. |
| [changes/20261230-round3/waiter.py](changes/20261230-round3/waiter.py) | Factory host | First round 3 waiter: applies all changes once every seat is idle, up to a deadline. |
| [changes/20261230-round3/waiter2.py](changes/20261230-round3/waiter2.py) | Factory host | Second round 3 waiter: applies pending changes per rig as that rig becomes idle. |
| [changes/20261230-round3/waiter4.py](changes/20261230-round3/waiter4.py) | Factory host | Later round 3 waiter with a shorter activity window for deciding whether a seat is busy. |
| [changes/20261230-round3/overnight-waiter.py](changes/20261230-round3/overnight-waiter.py) | Factory host | Applies remaining round 3 changes overnight while respecting pinned guidance and previous rollbacks. |
| [changes/20261230-round3/rollback.sh](changes/20261230-round3/rollback.sh) | Factory host | Python script that restores round 3 files and checks for later changes. Supports --dry-run, --force, and --test-root. |
| [changes/r3-tmp.py](changes/r3-tmp.py) | Factory host | Prints round 3 deployment status, waiter state, and recent relevant queue transitions. |
| [changes/20261231-rig-b-fallback/rollback.sh](changes/20261231-rig-b-fallback/rollback.sh) | Factory host | Python script that restores seat fallback configuration and stops the two omp user services. |
| [fallback-setup/mkmodels.py](fallback-setup/mkmodels.py) | Factory host | Creates an isolated test model configuration with the omp gateway, reading the token from a local file. |
| [fallback-setup/pitest.sh](fallback-setup/pitest.sh) | Factory host | Tests individual omp gateway models in an isolated Pi directory. |
| [fallback-setup/tooltest.sh](fallback-setup/tooltest.sh) | Factory host | Tests that gateway models can call a Pi tool to read a file. |
| [fallback-setup/backup.sh](fallback-setup/backup.sh) | Factory host | Backs up seat routers and model settings before the fallback change. |
| [fallback-setup/units.sh](fallback-setup/units.sh) | Factory host | Installs and starts the two omp user services, stopping previously started manual test processes. |
| [fallback-setup/apply.sh](fallback-setup/apply.sh) | Factory host | Installs the fallback router and configures the omp provider on the seats; restores settings renamed by an earlier accidental migration. |
| [fallback-setup/manifest.sh](fallback-setup/manifest.sh) | Factory host | Records before and after checksums for the fallback rollback. |
| [fallback-setup/fbtest.sh](fallback-setup/fbtest.sh) | Factory host | Runs the virtual fallback model in an isolated Pi directory and prints routing events. |
| [fallback-setup/fb3.sh](fallback-setup/fb3.sh) | Factory host | Starts a new isolated fallback test with invalid credentials on selected providers. |
| [fallback-setup/fb4.sh](fallback-setup/fb4.sh) | Factory host | Tests fallback in a continued isolated session with invalid credentials on selected providers. |
| [fallback-setup/fb5.sh](fallback-setup/fb5.sh) | Factory host | Tests continued-session fallback using a separately written test authentication file. |
| [fallback-setup/fb6.sh](fallback-setup/fb6.sh) | Factory host | Tests multiple continued turns of the fallback router in an isolated session. |
| [fallback-setup/check.sh](fallback-setup/check.sh) | Factory host | Shows recent seat terminal output and fallback routing state. |
| [fallback-setup/sess.sh](fallback-setup/sess.sh) | Factory host | Shows recent messages and terminal output for two builder seats. |
| [fallback-setup/measure.sh](fallback-setup/measure.sh) | Factory host | Classifies seat turns into work, reminders, recovery checks, and polling, and counts simple turns. |
| [analysis/measure_factory.py](analysis/measure_factory.py) | Factory host | Read-only comparison of factory throughput, stops, identity checks, failed wakes, and token usage across time windows. |
| [analysis/analyze_waste.py](analysis/analyze_waste.py) | Factory host | Analyzes 72 hours of queue churn, stop causes, and attributed Pi token usage. |
| [analysis/token_waste.py](analysis/token_waste.py) | Factory host | Reports 72-hour Pi usage and cost per seat and ranks wasted usage with stricter stop classification. |
| [analysis/waste2.py](analysis/waste2.py) | Factory host | Variant of the 72-hour waste analysis with normalized timestamp handling. |
| [analysis/waste3.py](analysis/waste3.py) | Factory host | Combines Pi and Claude lead session logs for the 72-hour token-waste analysis. |
| [analysis/remote-current.py](analysis/remote-current.py) | Factory host | Prints selected lines from the installed OpenRig managed-block implementation. |
| [analysis/round3/hourly.sh](analysis/round3/hourly.sh) | Factory host | Runs measure_factory.py over hourly windows and prints compact metrics. |
| [analysis/round3/q.py](analysis/round3/q.py) | Factory host | Lists schemas of operational database tables and finds identity or checksum transition notes. |
| [analysis/round3/q2.py](analysis/round3/q2.py) | Factory host | Extracts snippets about checksum mismatches and identity-order lapses. |
| [analysis/round3/q3.py](analysis/round3/q3.py) | Factory host | Finds stop or blocked transitions associated with identity or checksum issues. |
| [analysis/round3/q4.py](analysis/round3/q4.py) | Factory host | Reads transitions for a selected queue item and later checksum, stop, and identity notes. |
| [analysis/round3/q5.py](analysis/round3/q5.py) | Factory host | Finds notes about pinned department guidance and a selected range of transitions. |
| [analysis/round3/q6.py](analysis/round3/q6.py) | Factory host | Finds notes about pin drift, stops before claiming work, and governing documents. |
| [analysis/round3/q7.py](analysis/round3/q7.py) | Factory host | Finds round 3 transitions mentioning drift or digests. |
| [analysis/round3/q8.py](analysis/round3/q8.py) | Factory host | Finds round 3 identity-related transitions that stopped, blocked, or finished work. |
| [analysis/round3/q9.py](analysis/round3/q9.py) | Factory host | Reads selected transitions and finds provider-limit, quota, and fallback notes. |
| [analysis/round3/q10.py](analysis/round3/q10.py) | Factory host | Reports daemon lifecycle, seat starts, runtime switches, and queue items created per rig. |
| [analysis/round3/q11.py](analysis/round3/q11.py) | Factory host | Reports provider usage readings and usage-limit notes. |
| [analysis/round3/q12.py](analysis/round3/q12.py) | Factory host | Finds stops or blocks specifically caused by identity-order lapses in a fixed time window. |
| [diagnostics/model-policy/avail.sh](diagnostics/model-policy/avail.sh) | Factory host | Queries the available Z.ai models and lists the schema of the omp model database. |
| [diagnostics/model-policy/ctx.py](diagnostics/model-policy/ctx.py) | Factory host | Extracts assistant-message snippets mentioning selected models. |
| [diagnostics/model-policy/custom.py](diagnostics/model-policy/custom.py) | Factory host | Summarizes custom session events and errors mentioning selected models. |
| [diagnostics/model-policy/gw.sh](diagnostics/model-policy/gw.sh) | Factory host | Queries the local omp gateway endpoints and shows its recent service journal. |
| [diagnostics/model-policy/gwlog.sh](diagnostics/model-policy/gwlog.sh) | Factory host | Summarizes omp gateway requests and searches coordinator configuration for model settings. |
| [diagnostics/model-policy/mentions.py](diagnostics/model-policy/mentions.py) | Factory host | Counts and locates session messages mentioning selected models. |
| [diagnostics/model-policy/redact.py](diagnostics/model-policy/redact.py) | Factory host | Prints a JSON file given as an argument, hiding values whose keys suggest credentials. |
| [diagnostics/model-policy/sessions.py](diagnostics/model-policy/sessions.py) | Factory host | Summarizes recent models, errors, and model changes per seat. |
| [diagnostics/model-policy/vms.py](diagnostics/model-policy/vms.py) | Factory host | Summarizes recorded virtual-model routing state per seat. |
| [issues/check.py](issues/check.py) | Factory host | Counts Devin models exposed by the local gateway and prints seat compaction state. |
| [issues/run.py](issues/run.py) | Shared workstation | Checks, creates, and links GitHub issues and comments for the model-routing plan, using local input files that are not included here. The create and comments modes write to GitHub. |
| [README.md](README.md) | — | This index. |
