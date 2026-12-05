# @neuralnomads/opencode-usd

OpenCode integration for the zero-Python OpenUSD RTX agentic host (`usd-previs`, backed by NVIDIA `ovstage` and `ovrtx`).

## Tools

- `usd_hosts` — discover, attach, or detach live `usd-previs` hosts.
- `usd_context` — read live scene state, camera ownership (`agent` / `user`), selection, visible prims in screen space, bookmarks, and revision.
- `usd_tree` / `usd_inspect` — traverse the USD prim hierarchy and inspect transforms, attributes, bindings, and references.
- `usd_camera` — frame prims, orbit, apply presets, or manage camera bookmarks (agent drives the camera by default; respects user takeover).
- `usd_pick_screen` — raycast normalized screen coordinates `(x, y)` directly into the RTX viewport.
- `usd_focus` — highlight a prim with the RTX outline, publish agent status, or show numbered 3D disambiguation markers.
- `usd_apply` / `usd_undo` / `usd_save` — revision-checked, idempotent transactional USD edits with full undo/redo and before/after capture.
- `usd_viewport` — take live RTX PNG snapshots, toggle `RTPT`/`PathTracing`, studio light, timeline, or open/reload scenes.
