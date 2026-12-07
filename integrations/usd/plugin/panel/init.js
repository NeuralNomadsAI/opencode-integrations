// MIT License — Copyright (c) 2026 NeuralNomadsAI
// USD RTX: native direct-SHM viewport, full 3D navigation, render settings, and USD tree.
const ui = require("@rune/ui")
const codenomad = require("@codenomad")

const INTEGRATION = "usd"

let ctx = codenomad.context()
let state = null
let launcher = { installed: true, installing: false, starting: false, error: null, offers: [], scenes: [] }
let launching = false
let directActive = false
let tree = []
let settingsOpen = false
let inspectorOpen = false
let selectedPrim = null
let stateSeq = 0
// Bumped on each conversation switch: a reply from an earlier visit (even of the same conversation) is ignored.
let visit = 0
let earlyPush = null
// A launch whose reply was lost: said until a read finds a launch or a host, a new launch, or another conversation.
let lostLaunch = null
let dragging = false
let dragMode = "orbit"

function compact(children) {
  return Array.isArray(children) ? children.filter((c) => c != null && c !== false) : []
}

function isFr() {
  return typeof ctx.locale === "string" && ctx.locale.toLowerCase().startsWith("fr")
}

function label(en, fr) {
  return isFr() ? fr : en
}

async function connectState(includeTree, inFollow) {
  if (!codenomad.viewport) return
  const seq = ++stateSeq
  const targetVisit = visit
  try {
    const next = await codenomad.viewport.state({
      integration: INTEGRATION,
      include_tree: !!includeTree,
    })
    // Superseded by a newer read (or another visit): that one decides, this one neither succeeded nor failed.
    if (seq !== stateSeq || visit !== targetVisit) return null
    // No answer at all (a transport error) is a failed read. A bare "unavailable" without launcher status (a
    // refused or failed call) still means no host here, but says nothing about a launch in progress.
    if (!next || typeof next !== "object") return false
    // The host shown stays until the retries fail too (then `unanswered` clears it).
    if (next.status === "unavailable" && !("installed" in next)) return false
    // Every host answer names its offer: anything else is neither a host nor a launcher status.
    if (next.status !== "unavailable" && typeof next.offer_id !== "string") return false
    if (next.status !== "unavailable") {
      state = next
      launcher.error = null
      lostLaunch = null
      directActive = !!(next.direct_stream || next.direct_shm)
      // The stream may have pushed a newer state of this host before this reply was handled.
      const pushed = earlyPush?.visit === visit ? earlyPush.state : null
      earlyPush = null
      const newer =
        pushed &&
        (pushed.revision > next.revision || (pushed.revision === next.revision && pushed.frame_seq > next.frame_seq))
      if (newer && pushed.instance_id && pushed.instance_id === next.instance_id) {
        state = Object.assign({ offer_id: next.offer_id }, pushed)
      }
      if (Array.isArray(next.tree)) {
        tree = next.tree
      }
      if (!directActive) {
        // A missing picture is not a failed state read: the host answered.
        try {
          await fetchFrame(next)
        } catch (_) {
          // Thrown or rejected alike.
        }
      }
    } else {
      state = null
      directActive = false
      applyLauncher(next)
      // A lost launch reply is said by every idle read until a state explains where things stand (a launch found,
      // a host); the state's own error comes first.
      if (launcher.starting) lostLaunch = null
      else if (lostLaunch && !launcher.error) launcher.error = lostLaunch
      // Whatever read finds a launch in progress starts following it (one loop per visit); the loop's own reads
      // do not re-arm it.
      if (launcher.starting && !inFollow) void followLaunch(includeTree, targetVisit)
    }
    return true
  } catch (_) {
    // Keep last known state on transient hiccup; a superseded read decides nothing.
    return seq !== stateSeq || visit !== targetVisit ? null : false
  }
}

// The launcher status a reply carries (no host here).
function applyLauncher(reply) {
  launcher = {
    installed: reply.installed !== false,
    installing: !!reply.installing,
    starting: !!reply.starting,
    launch_id: typeof reply.launch_id === "string" ? reply.launch_id : null,
    error: typeof reply.error === "string" ? reply.error : null,
    offers: Array.isArray(reply.offers) ? reply.offers : [],
    scenes: Array.isArray(reply.scenes) ? reply.scenes : [],
  }
}

// An RPC frame comes from the host the toolbar describes, or not at all.
function fetchFrame(shown) {
  if (!shown) return
  const req = { integration: INTEGRATION }
  if (shown.offer_id) req.expected_offer_id = shown.offer_id
  if (shown.instance_id) req.expected_instance_id = shown.instance_id
  return codenomad.viewport.frame(req)
}

async function sendInput(payload, wantRemoteState) {
  // Without a verified state for this conversation there is no host to drive.
  if (!codenomad.viewport || !state) return
  try {
    const req = Object.assign({ integration: INTEGRATION }, payload)
    if (state?.offer_id && !req.expected_offer_id) {
      req.expected_offer_id = state.offer_id
    }
    if (state?.instance_id && !req.expected_instance_id) {
      req.expected_instance_id = state.instance_id
    }
    const targetVisit = visit
    const sentTo = state
    const seqAtSend = stateSeq
    const res = await codenomad.viewport.input(req)
    // The conversation changed meanwhile: its panel refreshes when shown.
    if (visit !== targetVisit) return
    if (res?.direct) {
      // Direct native binary stream pushes frames and state asynchronously with zero HTTP overhead.
      directActive = true
      return
    }
    if (res && res.status !== "unavailable") {
      if (wantRemoteState) {
        await refresh(inspectorOpen)
      } else {
        // A camera move answers with the host's new state (camera mode included): keep it while the panel still
        // shows that same host and has read no newer state since.
        if (
          state &&
          typeof res.revision === "number" &&
          state.offer_id === sentTo.offer_id &&
          state.instance_id === sentTo.instance_id &&
          stateSeq === seqAtSend
        ) {
          state = Object.assign({ offer_id: state.offer_id, instance_id: state.instance_id }, res)
        }
        await fetchFrame(state)
      }
    } else {
      await refresh(inspectorOpen)
    }
  } catch (_) {
    // Ignore transient errors while host reloads.
  }
}

function handleDrag(ev) {
  if (!ev) return
  if (ev.phase === "down") {
    dragging = true
    dragMode = ev.button === "right" || ev.button === "middle" || ev.shift ? "pan" : "orbit"
    return
  }
  if (ev.phase === "move" && dragging) {
    const dx = Number(ev.dx || 0)
    const dy = Number(ev.dy || 0)
    if (dx !== 0 || dy !== 0) {
      const kind = ev.button === "right" || ev.button === "middle" || ev.shift ? "pan" : dragMode
      void sendInput({ kind, dx, dy }, false)
    }
    return
  }
  if (ev.phase === "up") {
    dragging = false
  }
}

function handleZoom(ev) {
  if (!ev) return
  const factor = Number(ev.factor || 1)
  if (Number.isFinite(factor) && factor > 0) {
    void sendInput({ kind: "zoom", factor }, false)
  }
}

function handlePick(ev) {
  if (!ev) return
  const x = Number(ev.x)
  const y = Number(ev.y)
  if (Number.isFinite(x) && Number.isFinite(y)) {
    void sendInput({ kind: "pick", x, y }, true)
  }
}

// Rune keeps enabled panels running while hidden; only a shown panel (render) asks for its conversation's host,
// since that first ask may attach the sole free one.
let discoveredSession
codenomad.contextChanged.Connect((next) => {
  const prevSession = ctx?.sessionId
  ctx = next || ctx
  if (ctx.sessionId !== prevSession) {
    visit += 1
    lostLaunch = null
    state = null
    launcher = {
      installed: launcher.installed,
      installing: false,
      starting: false,
      error: null,
      offers: [],
      scenes: [],
    }
    launching = false
    directActive = false
    tree = []
    selectedPrim = null
    discoveredSession = undefined
  }
})

if (codenomad.viewport?.changed) {
  codenomad.viewport.changed.Connect((ev) => {
    if (ev?.integration && ev.integration !== INTEGRATION) return
    if (ev?.state && typeof ev.state === "object") {
      // Pushed states only refresh a host this conversation's verified state already names: a late event from a
      // previous host never restores its controls.
      if (!state) {
        // Kept until the verified state arrives, which decides whether it belongs to the same host.
        earlyPush = { visit, state: ev.state }
        return
      }
      if (!ev.state.instance_id || ev.state.instance_id !== state.instance_id) {
        void refresh(inspectorOpen)
        return
      }
      const prevRev = state.revision
      state = Object.assign({ offer_id: state.offer_id }, ev.state)
      directActive = true
      if (inspectorOpen && prevRev !== state.revision) void refresh(inspectorOpen)
      return
    }
    void refresh(inspectorOpen)
  })
}

function updateSettings(patch) {
  void sendInput(Object.assign({ kind: "settings" }, patch), true)
}

// A launch (with a first install, gigabytes) can outlast many calls: each state call waits for it, so this loop
// paces itself for as long as it runs. It reads once more after the launch ends, in case that read did not
// answer in time, and gives up after a few failed reads in a row (Refresh resumes). One loop per visit.
let following = null
// The read that asked to follow while the loop ran (its `stateSeq` and tree choice), or null.
let followAgain = null
async function followLaunch(includeTree, targetVisit) {
  if (following === targetVisit) {
    // Asked while this visit's loop runs (it may be about to stop): it goes on once it ends, as that read asked.
    followAgain = { seq: stateSeq, includeTree }
    return
  }
  following = targetVisit
  followAgain = null
  try {
    let wasStarting = launcher.starting
    let failures = 0
    // A failed read is retried (up to three in a row) even after the launch was last seen ending.
    while (!state && visit === targetVisit && (launcher.starting || wasStarting || failures > 0) && failures < 3) {
      wasStarting = launcher.starting
      const seq = stateSeq + 1 // connectState takes it synchronously
      const read = await connectState(includeTree, true)
      // Superseded, even after it answered (checked here, where this loop resumes and decides): the newer read
      // decides (and follows the launch again if it still runs).
      if (read === null || seq !== stateSeq) break
      failures = read === false ? failures + 1 : 0
    }
    if (failures >= 3 && visit === targetVisit && !state) unanswered()
  } finally {
    if (following === targetVisit) following = null
  }
  // Only if that read is still the latest: a newer one pending decides (and follows) itself.
  const again = followAgain
  if (again && again.seq === stateSeq && visit === targetVisit && !state && launcher.starting) {
    void followLaunch(again.includeTree, targetVisit)
  }
}

// Said rather than left on "Installing…", the idle launcher or a frozen picture with live-looking controls: a launch
// or a host may well go on, Refresh shows where it stands.
function unanswered() {
  state = null
  directActive = false
  launcher = Object.assign({}, launcher, {
    starting: false,
    installing: false,
    error: lostLaunch ? `${lostLaunch} ${UNANSWERED()}` : UNANSWERED(),
  })
}
const UNANSWERED = () =>
  label(
    "USD RTX did not answer. Refresh to see where it stands.",
    "USD RTX n'a pas répondu. Actualisez pour voir où il en est.",
  )

// Stops this conversation's launch from waiting (an install shared with others goes on).
async function cancelLaunch(launchId) {
  if (!codenomad.viewport) return
  const targetVisit = visit
  try {
    await codenomad.viewport.input({ integration: INTEGRATION, kind: "cancel_launch", launch_id: launchId })
  } catch (_) {
    // The next state read shows where it stands.
  }
  // Another conversation shown meanwhile reads its own state.
  if (visit === targetVisit) await refresh(false)
}

async function refresh(includeTree) {
  const targetVisit = visit
  // A few tries: coming back to a conversation mid-launch, one failed read must not hide the launch.
  let answered = false
  for (let i = 0; i < 3 && visit === targetVisit && answered === false; i++) {
    const seq = stateSeq + 1 // connectState takes it synchronously
    answered = await connectState(includeTree)
    // Superseded even after it answered (checked where this resumes and decides): the newer read decides.
    if (seq !== stateSeq) answered = null
  }
  // Superseded (null): the newer read and its caller decide what is shown. A read that finds a launch follows it.
  if (answered === false && visit === targetVisit) unanswered()
}

async function launchEngine(opts) {
  // A click from a launcher drawn before a host was confirmed launches nothing.
  if (launching || state || !codenomad.viewport) return
  launching = true
  let clicked = false
  launcher.error = null
  lostLaunch = null
  const targetVisit = visit
  const seq = stateSeq
  try {
    let res = null
    let failed = null
    try {
      res = await codenomad.viewport.input(Object.assign({ integration: INTEGRATION, kind: "launch" }, opts || {}))
    } catch (err) {
      failed = String(err?.message || err || "")
    }
    if (visit !== targetVisit) return
    // No launch status in the reply (rejected, empty, or a bare refusal): the launch may still have been accepted,
    // the state says.
    if (!res || typeof res !== "object" || !("installed" in res)) {
      // Handed to whichever read decides next (see connectState), shown unless the state explains where things stand;
      // a state read since the click already said (a launch it found, or a Cancel), so it is not re-armed.
      if (seq === stateSeq && !state) lostLaunch = failed || label("Failed to start USD RTX.", "Échec du démarrage.")
    }
    // The reply carries the launch's status (starting or installing, its ID) or a refusal: shown at once, unless a
    // state read since says newer. Then the state says where it stands, follows the launch, says when nothing answers.
    // A host confirmed meanwhile (even by a read asked before the click) stays shown.
    else if (!state && seq === stateSeq) {
      state = null
      directActive = false
      applyLauncher(res)
    }
    // The click is answered: from here the launch (if any) shows as `starting`, a refusal as the idle launcher (a
    // new click may start meanwhile).
    launching = false
    clicked = true
    await refresh(inspectorOpen)
  } finally {
    if (!clicked && visit === targetVisit) launching = false
  }
}

async function attachOffer(offerId) {
  if (!codenomad.viewport || !offerId) return
  const targetVisit = visit
  try {
    await codenomad.viewport.input({ integration: INTEGRATION, kind: "attach_offer", offer_id: offerId })
    if (visit !== targetVisit) return
    await refresh(inspectorOpen)
  } catch (_) {
    // Ignore transient attach error.
  }
}

async function stopEngine() {
  if (!codenomad.viewport) return
  const targetVisit = visit
  try {
    // Stop is never a direct-stream input: the plugin checks this conversation's binding and the expected host.
    const req = { integration: INTEGRATION, kind: "stop" }
    if (state?.offer_id) req.expected_offer_id = state.offer_id
    if (state?.instance_id) req.expected_instance_id = state.instance_id
    await codenomad.viewport.input(req)
  } catch (_) {
    // Ignore transient disconnect while process exits.
  }
  if (visit !== targetVisit) return
  // The host itself stays until a read says it is gone (a refused or unanswered Stop leaves it attached).
  settingsOpen = false
  inspectorOpen = false
  selectedPrim = null
  tree = []
  await refresh(false)
}

function renderToolbar(s, wide) {
  const isAgent = s?.camera_mode !== "user"
  const studio = !!s?.settings?.studio_light
  const canUndo = !!(s && s.undo_depth > 0)
  const canRedo = !!(s && s.redo_depth > 0)
  const canBefore = !!s?.has_before_frame
  const pickedPath = s?.picked?.hit && s.picked.prim_path ? s.picked.prim_path : null
  const w = s?.settings?.width || 1280
  const h = s?.settings?.height || 720
  const acc = s?.accumulated_frames ? ` · ${s.accumulated_frames} spp` : ""
  const statusLine = s
    ? `${s.document || "scene.usda"}${s.unsaved ? "*" : ""} · rev ${s.revision || 0} · ${w}×${h} · ${(s.last_render_ms || 0).toFixed(1)} ms${acc}`
    : label("Waiting for usd-previs host…", "En attente d'un hôte usd-previs…")

  const primaryButtons = [
    ui.button(isAgent ? label("Camera: Agent", "Caméra : Agent") : label("Return to agent", "Rendre à l'agent"), {
      disabled: !s || isAgent,
      onPress: () => void sendInput({ kind: "return_to_agent" }, true),
    }),
    ui.button(s?.show_before ? label("Before (on)", "Avant (actif)") : label("Before / After", "Avant / Après"), {
      disabled: !canBefore,
      onPress: () => void sendInput({ kind: "toggle_before" }, true),
    }),
    ui.button(label("Undo", "Annuler"), {
      disabled: !canUndo,
      onPress: () => void sendInput({ kind: "undo" }, true),
    }),
    ui.button(label("Redo", "Rétablir"), {
      disabled: !canRedo,
      onPress: () => void sendInput({ kind: "redo" }, true),
    }),
  ]
  const mode = s?.settings?.render_mode || "RealTimePathTracing"
  const modeLabel = mode === "PathTracing" ? "PT" : mode === "MinimalRendering" ? "Min" : "RTX2"
  const nextMode =
    mode === "RealTimePathTracing" ? "PathTracing" : mode === "PathTracing" ? "MinimalRendering" : "RealTimePathTracing"
  const secondaryButtons = [
    ui.button(modeLabel, {
      disabled: !s,
      onPress: () => updateSettings({ render_mode: nextMode }),
    }),
    ui.button(studio ? "Studio ✓" : "Studio", {
      disabled: !s,
      onPress: () => updateSettings({ studio_light: !studio }),
    }),
    ui.button(settingsOpen ? label("Render ✓", "Rendu ✓") : label("Render", "Rendu"), {
      disabled: !s,
      onPress: () => {
        settingsOpen = !settingsOpen
      },
    }),
    ui.button(inspectorOpen ? "USD ✓" : "USD", {
      disabled: !s,
      onPress: () => {
        inspectorOpen = !inspectorOpen
        if (inspectorOpen) void refresh(true)
      },
    }),
    ui.button("↻", {
      label: label("Reconnect viewport", "Reconnecter la vue"),
      onPress: () => void refresh(inspectorOpen),
    }),
    ui.button(label("Stop", "Arrêter"), {
      disabled: !s,
      onPress: () => void stopEngine(),
    }),
  ]

  const toolbarRows = wide
    ? [ui.row({ gap: 6 }, [...primaryButtons, ...secondaryButtons])]
    : [ui.row({ gap: 4 }, primaryButtons), ui.row({ gap: 4 }, secondaryButtons)]

  return ui.col(
    { gap: 6, pad: 8 },
    compact([
      s && (s.agent_status || s.agent_focus_prim)
        ? ui.text([s.agent_status, s.agent_focus_prim].filter(Boolean).join(" · "))
        : null,
      ...toolbarRows,
      ui.text(statusLine),
      pickedPath ? ui.text(`${label("Picked", "Sélection")}: ${pickedPath}`) : null,
    ]),
  )
}

function renderSettingsPanel(s) {
  if (!settingsOpen || !s?.settings) return null
  const cfg = s.settings
  const mode = cfg.render_mode || "RealTimePathTracing"
  const dlss = (cfg.dlss_mode || "auto").toLowerCase()
  const ev = Number(cfg.exposure || 0)
  const focal = Math.round(Number(s.camera?.focal_length_mm || 35))
  const maxSpp = Number(cfg.max_samples || 16)
  const denoiser = cfg.denoiser !== false
  const tc = Math.round(Number(cfg.time_code || 0))
  const tStart = Math.round(Number(cfg.start_time_code || 0))
  const tEnd = Math.round(Number(cfg.end_time_code || 0))

  const rows = [
    ui.text(label("Render & Camera Settings", "Réglages Rendu & Caméra")),
    ui.row({ gap: 4 }, [
      ui.text(label("Engine:", "Moteur :")),
      ui.button(mode === "RealTimePathTracing" ? "RTX 2.0 ✓" : "RTX 2.0", {
        onPress: () => updateSettings({ render_mode: "RealTimePathTracing" }),
      }),
      ui.button(mode === "PathTracing" ? "PathTracing ✓" : "PathTracing", {
        onPress: () => updateSettings({ render_mode: "PathTracing" }),
      }),
      ui.button(mode === "MinimalRendering" ? "Minimal ✓" : "Minimal", {
        onPress: () => updateSettings({ render_mode: "MinimalRendering" }),
      }),
    ]),
    ui.row({ gap: 4 }, [
      ui.text("DLSS :"),
      ...[
        ["auto", "Auto"],
        ["performance", "Perf"],
        ["balanced", "Bal"],
        ["quality", "Qual"],
      ].map(([id, caption]) =>
        ui.button(dlss === id ? `${caption} ✓` : caption, {
          onPress: () => updateSettings({ dlss_mode: id }),
        }),
      ),
      ui.button(denoiser ? label("Denoiser ✓", "Débruiteur ✓") : label("Denoiser Off", "Débruiteur Off"), {
        onPress: () => updateSettings({ denoiser: !denoiser }),
      }),
    ]),
    ui.row({ gap: 4 }, [
      ui.text(label("Res:", "Rés. :")),
      ui.button(cfg.width === 960 ? "540p ✓" : "540p", {
        onPress: () => updateSettings({ width: 960, height: 540 }),
      }),
      ui.button(cfg.width === 1280 ? "720p ✓" : "720p", {
        onPress: () => updateSettings({ width: 1280, height: 720 }),
      }),
      ui.button(cfg.width === 1920 ? "1080p ✓" : "1080p", {
        onPress: () => updateSettings({ width: 1920, height: 1080 }),
      }),
    ]),
    ui.row({ gap: 4 }, [
      ui.text(`${label("Exposure", "Exposition")}: ${ev >= 0 ? "+" : ""}${ev.toFixed(1)} EV`),
      ui.button("-0.5", { onPress: () => updateSettings({ exposure: Math.round((ev - 0.5) * 10) / 10 }) }),
      ui.button("0", { onPress: () => updateSettings({ exposure: 0 }) }),
      ui.button("+0.5", { onPress: () => updateSettings({ exposure: Math.round((ev + 0.5) * 10) / 10 }) }),
    ]),
    ui.row({ gap: 4 }, [
      ui.text(`${label("Lens", "Focale")}: ${focal} mm`),
      ...[24, 35, 50, 85].map((mm) =>
        ui.button(focal === mm ? `${mm} ✓` : `${mm}`, {
          onPress: () => updateSettings({ focal_length_mm: mm }),
        }),
      ),
    ]),
    ui.row({ gap: 4 }, [
      ui.text(`${label("Samples", "Passes")}: ${maxSpp}`),
      ...[4, 16, 32, 64].map((spp) =>
        ui.button(maxSpp === spp ? `${spp} ✓` : `${spp}`, {
          onPress: () => updateSettings({ max_samples: spp }),
        }),
      ),
    ]),
    ui.row({ gap: 4 }, [
      ui.text(label("Camera:", "Caméra :")),
      ...["reset", "hero", "iso", "front", "top"].map((preset) =>
        ui.button(preset[0].toUpperCase() + preset.slice(1), {
          onPress: () => void sendInput({ kind: "camera_preset", preset }, true),
        }),
      ),
    ]),
  ]

  if (tEnd > tStart) {
    const clampT = (v) => Math.max(tStart, Math.min(tEnd, v))
    rows.push(
      ui.row({ gap: 4 }, [
        ui.text(`Frame ${tc}/${tEnd}`),
        ui.button("-5", { onPress: () => void sendInput({ kind: "set_time", time_code: clampT(tc - 5) }, true) }),
        ui.button("-1", { onPress: () => void sendInput({ kind: "set_time", time_code: clampT(tc - 1) }, true) }),
        ui.button("+1", { onPress: () => void sendInput({ kind: "set_time", time_code: clampT(tc + 1) }, true) }),
        ui.button("+5", { onPress: () => void sendInput({ kind: "set_time", time_code: clampT(tc + 5) }, true) }),
      ]),
    )
  }

  return ui.col({ gap: 6, pad: 8 }, rows)
}

function renderInspector() {
  if (!inspectorOpen) return null
  const rows = []
  function walk(nodes, depth) {
    for (const n of nodes || []) {
      if (!n?.path) continue
      const prefix = depth > 0 ? `${"  ".repeat(depth)}· ` : ""
      const caption = `${prefix}${n.name || n.path}${n.type_name ? ` (${n.type_name})` : ""}`
      rows.push(
        ui.button(caption, {
          onPress: () => {
            selectedPrim = n.path
            void sendInput({ kind: "focus", prim_path: n.path }, true)
          },
        }),
      )
      if (Array.isArray(n.children) && n.children.length > 0 && rows.length < 64) {
        walk(n.children, depth + 1)
      }
    }
  }
  walk(tree, 0)
  return ui.col(
    { gap: 4, pad: 8 },
    compact([
      ui.text(selectedPrim ? `${label("USD Tree", "Arbre USD")} · ${selectedPrim}` : label("USD Tree", "Arbre USD")),
      ...(rows.length ? rows : [ui.text(label("No local prims", "Aucun prim local"))]),
    ]),
  )
}

function renderLauncher() {
  const busy = launching || launcher.starting
  const children = [ui.text(label("USD RTX", "USD RTX"))]

  if (busy) {
    // Cancel names the launch shown when it was drawn, not whatever is current at the click.
    const shownLaunch = launcher.launch_id
    children.push(
      ui.text(
        launcher.installing
          ? label("Installing the USD RTX engine…", "Installation du moteur USD RTX…")
          : label("Starting USD RTX…", "Démarrage d'USD RTX…"),
      ),
    )
    children.push(
      ui.row(
        { gap: 6 },
        compact([
          // Offered once the server reports the launch, so there is always something to cancel.
          launcher.starting
            ? ui.button(label("Cancel", "Annuler"), { onPress: () => void cancelLaunch(shownLaunch) })
            : null,
          launching ? null : ui.button(label("Refresh", "Actualiser"), { onPress: () => void refresh(false) }),
        ]),
      ),
    )
    // E.g. another scene refused while this launch goes on.
    if (launcher.error) children.push(ui.text(launcher.error))
    return ui.col({ gap: 6, pad: 12 }, children)
  }

  if (launcher.offers.length > 0) {
    for (const offer of launcher.offers.slice(0, 4)) {
      children.push(
        ui.button(`${label("Attach", "Attacher")} · ${offer.label}`, {
          onPress: () => void attachOffer(offer.offerID),
        }),
      )
    }
  }

  if (!launcher.installed) {
    children.push(
      ui.text(
        label(
          "The USD RTX engine installs itself on first launch.",
          "Le moteur USD RTX s'installe au premier lancement.",
        ),
      ),
    )
  }
  children.push(
    ui.row({ gap: 6 }, [
      ui.button(label("New scene", "Nouvelle scène"), {
        onPress: () => void launchEngine({ new_scene: true }),
      }),
      ui.button(label("Refresh", "Actualiser"), {
        onPress: () => void refresh(false),
      }),
    ]),
  )
  if (launcher.scenes.length > 0) {
    children.push(ui.text(label("Project scenes", "Scènes du projet")))
    for (const scene of launcher.scenes.slice(0, 8)) {
      children.push(
        ui.button(scene.label, {
          onPress: () => void launchEngine({ scene: scene.path }),
        }),
      )
    }
  }

  if (launcher.error) {
    children.push(ui.text(launcher.error))
  }

  return ui.col({ gap: 6, pad: 12 }, children)
}

module.exports = {
  render() {
    if (discoveredSession !== ctx?.sessionId) {
      discoveredSession = ctx?.sessionId
      void refresh(inspectorOpen)
    }
    // No confirmed host: the launcher itself, not a viewport that may still hold a previous host's last picture.
    if (!state) return renderLauncher()
    const wide = !!(ctx && (ctx.wide || ctx.layout === "floating"))
    const aspect =
      state?.settings?.width && state?.settings?.height ? state.settings.width / state.settings.height : 16 / 9
    const viewport = ui.viewport(
      {
        integration: INTEGRATION,
        label: "USD RTX",
        aspect,
        onDrag: handleDrag,
        onZoom: handleZoom,
        onPress: handlePick,
      },
      [],
    )

    const sidebars = compact([renderSettingsPanel(state), renderInspector()])
    const main = ui.col({ grow: 1, gap: 4 }, [viewport, renderToolbar(state, wide)])
    if (!sidebars.length) return main
    const drawer = ui.col({ gap: 6 }, sidebars)
    return wide ? ui.row({ gap: 8 }, [main, drawer]) : ui.col({ gap: 4 }, [main, drawer])
  },
}
