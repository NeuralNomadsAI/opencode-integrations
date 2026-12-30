# OpenCode for Blender — changes

## 0.6.1 (unreleased) — worker capacity and render progress

- Separate conversation workers from daemon capacity and desktop offers.
  Queue worker starts and isolated renders for up to 60 seconds by default
  (`NEURALNOMADS_BLENDER_WAIT_MS`). A missed heartbeat alone never frees a slot.
- Let an unbound automatic request use a verified desktop offer while waiting.
  Show service handshake failures in OpenCode Link preferences.
- Show concurrent renders in the CodeNomad panel, including read-only progress
  from other conversations in the same project. Report in-process render frames
  without a live viewport. Desktop frame reporting requires OpenCode Link 0.6.1.

## 0.6.0 (unreleased) — private Blender sessions and CodeNomad

Desktop users should update OpenCode Link to 0.6.0. Background workers
load the bundled add-on. The Rune panel has its own version in `panel/manifest.json`.

### User-facing changes

- Background jobs report `committed:true` after an edit commits, even when
  cancellation arrives during the recovery capture or iteration.
- Non-rendering saved checks join the private read queue. Scripts accept
  `readonly` as an alias of `read_only` and reject conflicting values.
- Verification evaluates only the requested comparison, preserves measurements
  on comparison errors and identifies invalid expressions by criterion index.

- Official Blender 5.3+ can run without a window. Automatic selection prefers
  a compatible desktop session. Named workers support user or factory settings,
  incremental saves, snapshots, recovery and desktop handoff.
- The CodeNomad panel adds live navigation, selection, shading, timeline
  playback, render profiles, task progress and per-conversation budgets.
- Visual drafts run in session. Final renders run separately, with optional
  persistent stills, GPU selection, fallback and render analysis.
- The eleven original tools are the default. `blender_hosts` lists production
  actions on demand. Seven domain aliases are opt-in (`domainTools:true`).
- Repeated `auto` keeps the target. Stale panel operations, concurrent desktop
  writers, changed open files and overlapping render outputs are checked.
- Panel 0.11.8 retries input refused during edits on the same stream only.
- Panel 0.11.7 separates the viewed scene from the agent's work, names
  workers by document or untitled number and identifies render origins.
  Prompts, jobs, permissions and journal entries track the source instance.
- Project tools include reusable inputs, SHA-256 checked deliveries, review,
  journals and diagnostics. See [the reference](README.md#tools-by-domain).

### Reliability and compatibility

- Shared subprocess settings for rendering, saved-file checks and comparisons.
  Incomplete log markers cannot confirm an old output as a finished render.
- Unified rollback and delivery integrity checks. Background waits release
  their timers on completion; cancelling a wait is distinct from cancelling work.
- Desktop use requires Link. Third-party extensions that depend on a window
  may not work in a private worker. Memory ceilings require Windows or Linux.
- Pending validation: native field focus with CodeNomad fix
  [#2552](https://github.com/NeuralNomadsAI/CodeNomad/pull/2552), live-view
  dimming in Rune and real-device touch controls.
