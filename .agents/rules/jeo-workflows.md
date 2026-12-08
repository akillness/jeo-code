---
description: Per-prompt workflow order - openspace, rtk, semble, jev, then project memory
alwaysApply: true
---
<!-- JEO-WORKFLOWS:START -->
# Workflow Rules (openspace → rtk → semble → jev, then project memory)

Applies to every prompt in every project. Written and refreshed by
`scripts/setup-workspace.py`; re-running the installer updates this block in place.

## Per-prompt order

Run in this order. If a tool is missing, say so in one line and continue.

1. **openspace** — skill-router prior. With a Jev profile enabled it is only a weighted
   prior fed into Jev (`~/.agents/venvs/openspace/bin/python ~/.agents/skills/openspace/scripts/route_prompt.py --json "<prompt>"`).
   With NO Jev profile it is the standalone router: load the skill named by any hook
   note, or run `~/.agents/venvs/openspace/bin/python ~/.agents/skills/openspace/scripts/route_prompt.py --explain "<prompt>"`
   (the system `python3` lacks the `openspace` module) and load the top match.
2. **rtk** — every shell command goes through the rtk hook; where the hook is not
   active, prefix the command with `rtk`.
3. **semble** — discovery before reading: `semble search "<query>" <path>`, then
   `semble find-related <file> <line> <path>`. No grep-and-read of whole files.
4. **jev** — only after steps 2 and 3 both ran for this prompt, and only when a Jev
   profile is enabled (`node ~/.agents/jev/jev-harness.mjs --profile "$JEV_PROFILE" status`).
   Then `route-skills --prefilter bm25 --top-k 2 "<task>"` is the unified skill router
   and, before a risky action, `review` / `gate-tool`. Never run jev before rtk and
   semble; skip silently when no profile is enabled. Details: `jev-control-plane.md`.
5. **Route by query type** (below).

## Context budget

Overrides the order above; context stays available and is loaded on demand.

- Steps 1-4 are for discovery when the exact file or symbol is unknown. Skip them when
  the user names the file or the turn is conversational.
- A pre-prompt hook note already carries the Jev result: do not re-run `route-skills`
  for the same prompt, only when no note is present or the task changes materially.
- Never run `mex-agent graph scope` and `semble search` for the same question. Cap
  exploratory output (`| head -80`, `--limit`), read files by line range, and do not
  re-read a file or re-load a skill whose body is already in context.

## Route by query type

- **Knowledge, past decisions, notes** → repo-local `knowledge/` (`knowledge/index.md`,
  `knowledge/work/active/`, paired to code via `.mex/context/knowledge-pairings.md`)
  and second-brain vault `/Users/jangyoung/vaults/jeo-second-brain`. Read `knowledge/index.md` or vault `index.md`
  first; `raw/**` is immutable. If neither is initialised, say "second-brain pending"
  and fall back to normal search. Direct CRUD & search:
  `second-brain save|update|delete|search|init-indexes`.
- **Code structure, callers, impact, project conventions** → mex. Read
  `.mex/ROUTER.md` first when it exists (an empty `.mex/` means mex has not run:
  say so and use semble), then `mex-agent wiki for-code <nodeId>`,
  `mex-agent graph query ...`, and `mex-agent impact <symbol|file>` before editing.
  Use `mex-agent`, never bare `mex` (TeX Live ships a `mex`).
- **Meaning-based search when the exact name is unknown (Context Gate)** →
  - Past queries/work/concepts: `zg query "<q>" -g 'knowledge/**' -g '!knowledge/raw/**' -g '!knowledge/work/archive/**' --preview none --limit 5`, then read matched line ranges only.
  - Code only: `zg query "<q>" -g '!knowledge/**' --preview none --limit 8`, then confirm with `rg` or a file read. Exact identifiers go to `rg`, not `zg`.
  If `zg status --check-ready` fails, run `zg index` (incremental), then query.
- **Code graph / DB fallback (jeox)** — when `.mex/` is missing or mex is unavailable;
  `.jeo/db/jeo.db` is managed exclusively by `../jeo-code`:
  `jeo jeox who-calls|what-calls|where-defined|impact <name>`, `jeo jeox query "<q>" -g GLOB...`,
  `jeo jeox build` to refresh (MCP hosts: the `jeox` server).
- **RDF / OWL / SHACL / ontology work** → the `open-ontologies` skill, via its CLI
  `batch -` mode (`open-ontologies --no-connect --pretty batch -`) and `jeo-ontology save|update|delete|search`.
  Start no network listener and register no MCP server on your own.
- **Improving this agent harness (rules, prompts, skills, hooks)** → harness2 method
  mode. `.harness2/workspace.json` maps the eight harness components to real files.

## Global default vs project override

Global defaults live in `~/.agents/rules/jeo-workflows.md` and `~/.agents/harness/workspace.json`.
A project isolates its own order, Jev profile and skill root with `"workflow": {"custom": true, ...}`
in `.harness2/workspace.json` (`scripts/setup-workspace.py --custom-workflow`); global
refreshes preserve it.

## Staying current

After meaningful work: `mex-agent log "<note>"`, `mex-agent check`, `zg index`. Git
post-commit hooks and second-brain cron schedules refresh memory on their own; re-running
the installer refreshes rules, `.mex/`, the zvec index and the `.harness2/` manifest.
<!-- JEO-WORKFLOWS:END -->
