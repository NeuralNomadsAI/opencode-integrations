// CodeNomad Rune panel. Preview frames are served separately from small status responses.
const ui = require("@rune/ui")
const cn = require("@codenomad")
let ctx = cn.context()
let state = null
let error = ""
let busy = false
let queued = false
let pendingMode = ""
let budgetDraft = {}
let advanced = false
let savingBudget = false
let generation = 0
let live = false
let liveInstance = ""
let clock = null
let closing = null
const widths = [640, 960, 1280]
const pictureFraction = 25 / 26
let connecting = false
let streamID = ""
let remote = null
let touchPan = false
const modes = ["WIREFRAME", "SOLID", "MATERIAL"]
let pendingMode3D = ""
let pendingWidth = 0
const navigation = ["orbit", "pan", "zoom", "pick", "focus", "camera", "grid", "refresh", "refine", "quality"]
// One round trip at a time: slower connections naturally skip more playback frames.
async function pull(view) {
  if (view.busy || view !== remote || !live || state?.rendering || state?.viewPending) return
  view.busy = true
  try {
    do {
      // Keep a refused batch separate from later gestures (32 per request).
      // A replacement stream gets a new view and cannot inherit the retry.
      const commands = view.retry || view.commands
      if (view.retry) view.retry = null
      else view.commands = []
      // Playback polls continuously. Only dim for an actual interaction, not
      // for each successive playback frame.
      const freeze = view.playing && commands.length === 1 && commands[0].kind === "pause"
      const refining = commands.length === 1 && commands[0].kind === "refine"
      view.updating = !freeze && !refining && (!view.playing || commands.length > 0)
      const moving = !!drag?.moved || !!drag?.seek
      // Navigation does not change the timeline. Send the gesture with the
      // binary image request instead of waiting for a separate input reply.
      if (
        view.combined &&
        clock &&
        !view.playing &&
        commands.length &&
        commands.every((c) => navigation.includes(c.kind))
      ) {
        const frame = await cn.viewport.frame({ integration: "blender", streamID, commands, moving })
        if (view !== remote || !live) return
        if (!frame?.width || frame.status === "unavailable") throw new Error()
        if (frame.frame_seq === 0) {
          view.retry = commands
          view.paused = true
          return
        }
        acceptClock({ ...clock, quality: frame.width })
        if (view.stop) break
        continue
      }
      let result = await cn.viewport.input({
        integration: "blender",
        kind: "batch",
        streamID,
        commands,
        moving,
        freeze,
      })
      while (view === remote && live && result?.status === "preparing") {
        view.preparing = true
        result = await cn.viewport.input({
          integration: "blender",
          kind: "batch",
          streamID,
          resume: true,
          commands: [],
        })
      }
      if (view !== remote || !live) return
      if (result?.status === "paused") {
        if (result.accepted === false && commands.length) view.retry = commands
        view.paused = true
        view.preparing = false
        pendingWidth = 0
        pendingMode3D = ""
        return
      }
      if (!result?.clock) throw new Error()
      view.playing = result.playing
      if (!result.frozen || result.clock.frame !== clock?.frame) {
        const frame = await cn.viewport.frame({ integration: "blender", streamID })
        if (view !== remote || !live) return
        if (!frame || frame.status === "unavailable") throw new Error()
      }
      acceptClock(result.clock)
      view.preparing = false
      if (view.stop) break
    } while (!state?.rendering && (view.playing || view.commands.length))
  } catch (_) {
    if (view === remote) {
      live = false
      error = t("Remote view interrupted. Reconnect.", "Vue distante interrompue. Reconnecte la vue.")
    }
  } finally {
    view.busy = false
    view.updating = false
    if (view === remote && view.stop) void stream(false)
    else if (view === remote && live && (!drag || view.paused)) void act("status")
  }
}
async function stream(enable: boolean) {
  if (connecting) return
  if (!enable && remote?.busy) {
    remote.stop = true
    return
  }
  remote = null
  drag = null
  touchPan = false
  pendingMode3D = ""
  pendingWidth = 0
  const seq = generation
  const instance = state?.instanceID
  connecting = true
  clock = null
  error = ""
  try {
    const response = await cn.viewport.state({ integration: "blender", live: enable, streamID })
    if (
      seq !== generation ||
      instance !== state?.instanceID ||
      (response?.instance_id && response.instance_id !== instance)
    )
      return
    streamID = response?.streamID || ""
    live = enable && (!!response?.direct_stream || !!streamID)
    liveInstance = instance
    if (live && !response.direct_stream) {
      remote = { commands: [], playing: false, busy: false, stop: false, combined: response.combined === true }
      void pull(remote)
    }
    if (enable && !live) error = t("Live view unavailable", "Vue directe indisponible")
  } catch (_) {
    if (seq === generation) error = t("Live connection failed", "Connexion à la vue directe impossible")
  } finally {
    if (seq === generation) connecting = false
  }
}
function acceptClock(next) {
  clock = next
  if (pendingWidth === next.quality) pendingWidth = 0
}
cn.viewport?.changed?.Connect((e) => {
  if (e?.integration !== "blender") return
  if (e.disconnected && !remote) live = false
  if (!remote && e.state?.fps > 0 && widths.includes(e.state.quality)) acceptClock(e.state)
})
const t = (en: string, fr: string) => (ctx.locale?.startsWith("fr") ? fr : en)
const sceneName = (item) => {
  const label = item?.label || item?.name || "Blender"
  return label.startsWith("Untitled · ") ? t(label, `Sans titre · ${label.slice(11)}`) : label
}

async function act(action: string, payload = {}) {
  if (!ctx.sessionId) return
  if (busy) {
    if (action === "render_scene" || action === "render_auto") pendingMode = action
    queued = true
    return
  }
  const seq = generation
  busy = true
  savingBudget = action === "budget"
  if (action !== "status") error = ""
  try {
    const response = await cn.plugin.action({
      action,
      payload:
        state?.instanceID &&
        [
          "select",
          "stop",
          "save",
          "incremental",
          "save_close",
          "discard_close",
          "snapshot",
          "restore",
          "open",
          "transfer",
          "apply_camera",
          "key_camera",
        ].includes(action)
          ? { ...payload, expectedInstance: state.instanceID }
          : payload,
    })
    if (generation !== seq) return
    if (!response?.result) {
      error = t("Plugin unavailable", "Plugin indisponible")
      return
    }
    if (response.result.error) {
      error = response.result.error
      return
    }
    const previous = state?.worker
    if (state?.instanceID !== response.result.instanceID) {
      remote = null
      drag = null
      closing = null
      clock = null
      streamID = ""
      pendingWidth = 0
      pendingMode3D = ""
      live = false
    }
    const resume = state?.rendering || state?.viewPending || remote?.paused
    state = response.result
    if (state.rendering) {
      drag = null
      pendingWidth = 0
      pendingMode3D = ""
    }
    if (action === "budget" || !state.budget?.active) {
      budgetDraft = {}
    }
    if (!state.budget?.active) advanced = false
    const worker = state.worker
    if (worker?.nativeError || pendingMode3D === worker?.shading) pendingMode3D = ""
    if (
      closing &&
      (!worker?.dirty ||
        worker.pid !== closing.pid ||
        worker.revision !== closing.revision ||
        worker.file !== closing.file)
    )
      closing = null
    if (state.instanceID !== liveInstance || state.mode !== "headless") live = false
    if (
      live &&
      remote &&
      !state.rendering &&
      !state.viewPending &&
      (resume ||
        previous?.revision !== worker.revision ||
        (!remote.playing && previous?.frame !== worker.frame && clock?.frame !== worker.frame))
    ) {
      remote.paused = false
      void pull(remote)
    }
    if (
      action !== "status" ||
      error === t("Plugin unavailable", "Plugin indisponible") ||
      error === t("Cannot reach Blender", "Connexion à Blender impossible")
    )
      error = ""
  } catch (_) {
    if (seq === generation) error = t("Cannot reach Blender", "Connexion à Blender impossible")
  } finally {
    if (seq === generation) {
      busy = false
      savingBudget = false
      if (queued) {
        queued = false
        const next = pendingMode || "status"
        pendingMode = ""
        void act(next)
      }
    }
  }
}

cn.contextChanged.Connect((next) => {
  if (ctx.sessionId !== next.sessionId) {
    generation++
    remote = null
    streamID = ""
    drag = null
    live = false
    clock = null
    closing = null
    state = null
    error = ""
    connecting = false
    busy = queued = false
    pendingMode = ""
    budgetDraft = {}
    savingBudget = advanced = false
  }
  ctx = next
  void act("status")
})
cn.plugin.changed.Connect((event) => {
  if ((event.sessionId ?? event.sessionID) === ctx.sessionId) void act("status")
})
void act("status")

function button(label: string, action: string, disabled = false) {
  return ui.button(label, { disabled: busy || disabled, onPress: () => void act(action) })
}
function closeControls(w) {
  const disabled = busy || !!state.rendering || connecting || !["ready", "closed"].includes(w.phase)
  if (!closing || w.phase === "closed")
    return [
      ui.button(t("Stop background instance", "Arrêter l’instance sans interface"), {
        disabled,
        onPress: () => {
          if (w.phase === "ready" && w.dirty) closing = { pid: w.pid, revision: w.revision, file: w.file }
          else void act("stop", { pid: w.pid })
        },
      }),
    ]
  return [
    ui.text(t("Save changes before closing?", "Enregistrer les modifications avant de fermer ?")),
    note(w.file || t("Untitled · Save in the project folder", "Sans titre · Enregistrement dans le dossier du projet")),
    ui.button(t("Save and close", "Enregistrer et fermer"), {
      disabled: disabled || !!w.playing,
      onPress: () => void act("save_close", closing),
    }),
    ui.button(t("Close without saving", "Fermer sans enregistrer"), {
      disabled,
      onPress: () => void act("discard_close", closing),
    }),
    ui.button(t("Cancel", "Annuler"), {
      disabled: busy,
      onPress: () => {
        closing = null
      },
    }),
  ]
}
const note = (text: string) => ui.text(text, { size: 12, color: "muted" })
function timecode(seconds: number) {
  const ms = Math.round(seconds * 1000)
  const min = String(Math.floor(ms / 60000)).padStart(2, "0")
  const sec = String(Math.floor(ms / 1000) % 60).padStart(2, "0")
  return `${min}:${sec}.${String(ms % 1000).padStart(3, "0")}`
}
function qualityChoice() {
  return ui.choice({
    label: t("Preview quality", "Qualité de la vue"),
    disabled: !!state.rendering,
    options: widths.map((width) => `${width} × ${(width * 5) / 8}`),
    selected: widths.indexOf(pendingWidth || clock?.quality || (remote ? 640 : 960)),
    onChange: ({ index }) => {
      if (state.rendering || !clock || pendingWidth || widths[index] === clock.quality) return
      pendingWidth = widths[index]
      input("quality", { quality: pendingWidth })
    },
  })
}
function iconButton(
  key: string,
  icon: string,
  label: string,
  selected: boolean,
  onPress: () => void,
  disabled = false,
) {
  return ui.box(
    {
      key,
      role: "button",
      label,
      help: label,
      selected,
      w: 32,
      h: 30,
      center: true,
      radius: 5,
      fill: selected ? "accent" : "control",
      hover: selected ? "accent" : "hover",
      cursor: "pointer",
      focusable: true,
      disabled: !!state.rendering || !clock || disabled,
      onPress,
    },
    [ui.text(icon, { size: 18, color: selected ? "background" : "text" })],
  )
}
function viewArea(w) {
  const active = pendingMode3D || w.shading || "SOLID"
  const labels = [t("Wireframe", "Filaire"), t("Solid", "Solide"), t("Material preview", "Matériaux")]
  const loading =
    state.rendering || !clock || !!pendingMode3D || !!pendingWidth || remote?.updating || remote?.preparing
  const message = state.rendering
    ? t("Rendering · View paused", "Rendu · Vue en pause")
    : remote?.stop
      ? t("Closing…", "Fermeture…")
      : pendingMode3D === "MATERIAL"
        ? t("Loading materials…", "Chargement des matériaux…")
        : !clock
          ? t("Loading 3D view…", "Chargement de la vue…")
          : t("Updating…", "Actualisation…")
  const tools = w.nativeError
    ? []
    : modes.map((mode, index) => {
        const selected = mode === active
        return iconButton(
          mode,
          ["◎", "●", "◐"][index],
          labels[index],
          selected,
          () => {
            if (!clock || pendingMode3D || selected) return
            pendingMode3D = mode
            input("shading", { mode })
          },
          !!pendingMode3D,
        )
      })
  return ui.col({ gap: 4 }, [
    ui.row({ align: "center", gap: 3 }, [
      ui.text(
        loading
          ? `◷  ${message}`
          : w.nativeError
            ? t("Compatibility view", "Vue de compatibilité")
            : labels[modes.indexOf(active)],
        { size: 12, grow: 1, shrink: true, truncate: true, color: loading ? "accent" : "muted" },
      ),
      ...(!w.nativeError
        ? [
            iconButton(
              "grid",
              "▦",
              t("Grid", "Grille"),
              !!w.grid && !w.cameraView,
              () => input("grid"),
              !!w.cameraView,
            ),
            ui.spacer({ w: 4 }),
          ]
        : []),
      ...tools,
    ]),
    // Keep the viewport mounted and its aspect fixed, even before JPEG decode.
    ui.col({ key: "picture", w: "full", aspect: 640 / 416, fill: ui.hex("#676a70"), clip: true }, [
      ui.col({ w: "full", opacity: loading && clock ? 0.46 : 1 }, [
        ui.viewport(
          {
            integration: "blender",
            aspect: 640 / 416,
            label: "Blender",
            onDrag,
            onZoom,
          },
          [ui.box({ w: "full", aspect: 640 / 416, fill: "inset", center: true }, [note(t("Loading…", "Chargement…"))])],
        ),
      ]),
    ]),
  ])
}
function playbackInfo() {
  const { frame, first, last, fps } = clock
  const elapsed = timecode(Math.max(0, frame - first) / fps)
  const total = timecode((last - first + 1) / fps)
  return ui.row({ align: "center", justify: "between", gap: 6 }, [
    note(`${t("Time:", "Temps :")} ${elapsed} / ${total}`),
    note(`${t("Frames:", "Frames :")} ${frame} / ${last}`),
    note(`${Number(fps.toFixed(3))} fps`),
  ])
}
function duration(seconds: number) {
  const n = Math.round(seconds)
  return [Math.floor(n / 3600), Math.floor(n / 60) % 60, n % 60].map((v) => String(v).padStart(2, "0")).join(":")
}
function metric(label: string, value: string) {
  return ui.row({ align: "center", justify: "between" }, [note(label), ui.text(value)])
}
function budgetControls() {
  const b = state.budget
  if (!b) return []
  const enabled = !!b.active
  const title = t("Production budget", "Budget de production")
  const thumb = ui.box({ w: 16, h: 16, radius: 8, fill: ui.hex("#ffffff") }, [])
  const space = ui.box({ w: 12, h: 16 }, [])
  const track = ui.row(
    { w: 32, h: 20, radius: 10, pad: 2, gap: 0, align: "center", fill: enabled ? "accent" : "muted" },
    enabled ? [space, thumb] : [thumb, space],
  )
  const rows = [
    ui.row({ align: "center", justify: "between" }, [
      ui.text(title),
      ui.box(
        {
          key: "budget-toggle",
          role: "switch",
          label: enabled ? t("Disable budget", "Désactiver le budget") : t("Enable budget", "Activer le budget"),
          w: 44,
          h: 40,
          center: true,
          cursor: "pointer",
          focusable: true,
          disabled: busy,
          onPress: () => void act("budget", { enabled: !enabled }),
        },
        [track],
      ),
    ]),
  ]
  if (!enabled) return rows
  const changes = {}
  let invalid = ""
  const unlimited = t("Unlimited", "Illimité")
  // Rune routes a press anywhere in a textbox container to its one editor.
  // Keep the label/unit inside that same hit area, without a second focus target.
  const hitArea = (key) => ({ key: `budget-slot-${key}`, role: "textbox", cursor: "text" })
  const field = (key, label, value, placeholder = unlimited) =>
    ui.field({
      key: `${key}-${ctx.sessionId}`,
      label,
      rows: 1,
      disabled: savingBudget,
      value: budgetDraft[key] ?? String(value ?? ""),
      placeholder,
      onChange: ({ text }) => {
        budgetDraft[key] = text
      },
    })
  const titleTime = t("Agent work duration", "Durée de travail de l’agent")
  const remaining = b.until ? Math.max(0, Math.ceil((b.until - Date.now()) / 1000)) : undefined
  const total = b.maximum?.seconds ?? remaining
  const parts =
    total == null ? ["", "", ""] : [Math.floor(total / 3600), Math.floor(total / 60) % 60, total % 60].map(String)
  const units = ["h", "min", "s"]
  const names = [t("Hours", "Heures"), t("Minutes", "Minutes"), t("Seconds", "Secondes")]
  const timeRow = []
  for (let i = 0; i < 3; i++) {
    const key = units[i]
    timeRow.push(
      ui.row({ ...hitArea(key), grow: 1, w: 0, minW: 0, align: "center", gap: 4 }, [
        ui.box({ grow: 1, w: 0, minW: 0 }, [field(key, names[i], parts[i], "00")]),
        ui.text(key),
      ]),
    )
  }
  if (units.some((key) => budgetDraft[key] !== undefined)) {
    const values = units.map((key, i) => String(budgetDraft[key] ?? parts[i]).trim())
    const seconds = Number(values[0]) * 3600 + Number(values[1]) * 60 + Number(values[2])
    if (values.some((v, i) => v && (!/^\d+$/.test(v) || (i > 0 && Number(v) > 59))) || seconds > 604800)
      invalid = t("Maximum 168 h. Minutes and seconds: 0–59.", "Maximum 168 h. Minutes et secondes : 0 à 59.")
    changes.seconds = seconds || null
  }
  rows.push(
    note(t("Blank = unlimited", "Vide = illimité")),
    ui.text(titleTime),
    ui.row({ key: "budget-duration", align: "center", gap: 4 }, timeRow),
    note(t("Starts on Apply, including idle time.", "Décompte dès l’application, pauses comprises.")),
  )
  if (remaining != null) rows.push(metric(t("Time left", "Temps restant"), duration(remaining)))
  const fields = [
    ["renders", t("Max render jobs", "Nombre de rendus max."), 1],
    ["frames", t("Max frames", "Nombre d’images max."), 1],
    ["memory_mo", t("RAM usage (MB)", "Utilisation de la RAM (Mo)"), 68, 1099511],
    ["pixel_samples", t("Pixel × samples", "Pixels × échantillons"), 1],
  ]
  for (const [key, label, min, max] of fields) {
    const raw = budgetDraft[key]
    if (raw !== undefined) {
      const text = raw.trim()
      const n = Number(text)
      if (text && (!/^\d+$/.test(text) || !Number.isSafeInteger(n) || n < min || (max && n > max)))
        invalid = `${label} : ${min}${max ? ` – ${max}` : "+"}`
      changes[key] = text ? n : null
    }
    if (key === "pixel_samples") {
      rows.push(
        ui.button(
          `${advanced ? "▾" : "▸"} ${t("Advanced", "Avancé")}${b.pixel_samples != null ? ` · ${b.pixel_samples}` : ""}`,
          {
            onPress: () => {
              advanced = !advanced
            },
          },
        ),
      )
      if (!advanced) continue
      rows.push(
        note(
          t(
            "Local work: width × height × samples × frames.",
            "Calcul local : largeur × hauteur × échantillons × images.",
          ),
        ),
      )
    }
    const current =
      key === "memory_mo" && b.memory_mb != null ? Math.round(b.memory_mb * 1.048576) : (b.maximum?.[key] ?? b[key])
    rows.push(ui.col({ ...hitArea(key), gap: 10 }, [ui.text(label), field(key, label, current)]))
    if (b[key] != null && b[key] !== current) rows.push(metric(t("Remaining", "Restant"), String(b[key])))
  }
  if (invalid) rows.push(ui.text(invalid, { color: "danger" }))
  rows.push(
    ui.button(t("Apply limits", "Appliquer les limites"), {
      disabled: busy || !!invalid || !Object.keys(changes).length,
      onPress: () => void act("budget", changes),
    }),
  )
  return rows
}
function renderState(state: string) {
  return (
    {
      queued: t("Queued", "En attente"),
      rendering: t("Rendering", "En cours"),
      encoding: t("Encoding", "Encodage"),
      done: t("Done", "Terminé"),
      cancelled: t("Cancelled", "Annulé"),
      failed: t("Failed", "Échec"),
    }[state] || state
  )
}
const dragScale = 0.25
function input(kind: string, data = {}) {
  if (!live || state?.rendering) return
  if (!remote) {
    void cn.viewport.input({ integration: "blender", kind, ...data })
    return
  }
  const queue = remote.commands
  const last = queue[queue.length - 1]
  const next = { kind, ...data }
  if (last?.kind === kind && ["orbit", "pan", "zoom", "seek", "quality", "shading"].includes(kind)) {
    if (kind === "orbit" || kind === "pan") {
      for (const k of kind === "orbit" ? ["dx", "dy"] : ["x", "y"]) next[k] += last[k]
    } else if (kind === "zoom") next.factor *= last.factor
    queue.pop()
  }
  if (queue.length < 32) queue.push(next)
  void pull(remote)
}
function viewButton(icon: string, kind: string, label = icon, selected = false) {
  return iconButton(kind, icon, label, selected, () => input(kind))
}
// Keep the gesture origin across panel redraws. Each travelled pixel counts once.
let drag = null
function onDrag(e) {
  if (state?.rendering) return
  if (e.phase === "down") {
    drag = {
      x: 0,
      y: 0,
      moved: false,
      button: e.button,
      shift: e.shift,
      pan: touchPan || e.shift || e.button !== "left",
      seek: e.y >= pictureFraction,
    }
    if (drag.seek) input("seek", { x: e.x })
    return
  }
  const last = drag
  if (e.phase === "up") drag = null
  if (!last || e.cancelled || !e.width || !e.height) return
  if (last.seek) {
    input("seek", { x: e.x })
    return
  }
  if (!last.moved && Math.abs(e.totalDx) + Math.abs(e.totalDy) < 4) {
    // Rune already normalizes pointer coordinates; only drag distances are in pixels.
    if (e.phase === "up" && last.button === "left")
      input("pick", { x: e.x, y: e.y / pictureFraction, extend: last.shift })
    return
  }
  const dx = e.totalDx - last.x
  const dy = e.totalDy - last.y
  last.x = e.totalDx
  last.y = e.totalDy
  last.moved = true
  if (!dx && !dy) {
    if (remote && e.phase === "up") input("refine")
    return
  }
  if (last.pan) input("pan", { x: dx / e.width, y: dy / e.height / pictureFraction })
  else input("orbit", { dx: dx * dragScale, dy: dy * dragScale })
}
function onZoom(e) {
  if (live && Number.isFinite(e.factor) && e.factor > 0) input("zoom", { factor: 1 / e.factor })
}
module.exports = {
  badge() {
    return state?.worker?.phase === "ready" ? "3D" : null
  },
  render() {
    if (!ctx.sessionId) return note(t("Select a conversation", "Sélectionne une conversation"))
    const w = state?.worker
    const selected = state?.mode === "headless"
    const rows = [
      ui.row({ align: "center", justify: "between" }, [
        ui.badge(selected ? "Headless" : state?.interactive ? t("Desktop", "Graphique") : "Auto", {
          tone: selected ? "accent" : "neutral",
        }),
        button(t("Refresh", "Actualiser"), "status"),
      ]),
    ]
    if (error) rows.push(ui.text(error, { color: "danger" }))
    const capacity = state?.capacity
    if (capacity) {
      rows.push(
        note(
          `Headless ${capacity.workers}/${capacity.max_workers} · ${t("Render slots", "Places de rendu")} ${capacity.renders}/${capacity.max_renders} · Link ${capacity.desktop.offered}`,
        ),
      )
      if (capacity.waiting_here) rows.push(note(t("Waiting for a worker…", "En attente d’un worker…")))
      if (capacity.waiting_renders)
        rows.push(note(`${t("Queued renders", "Rendus en attente")} · ${capacity.waiting_renders}`))
    }
    const other = t("Other session", "Autre session")
    if (state?.desktopFrame != null)
      rows.push(ui.text(`${t("Desktop render", "Rendu graphique")} · ${t("Frame", "Image")} ${state.desktopFrame}`))
    for (const w of state?.workerRenders || []) {
      const source = w.local ? sceneName(state.workers.find((item) => item.slot === w.slot)) : other
      rows.push(
        ui.text(
          `${source} · ${renderState("rendering")}${w.frame != null ? ` · ${t("Frame", "Image")} ${w.frame}` : ""}`,
        ),
      )
    }
    for (const r of state?.renderJobs ?? (state?.render ? [state.render] : [])) {
      const source = r.local === false ? other : sceneName(r.origin)
      const count = r.frames.total > 1
      const progress = Math.floor((100 * r.frames.done) / Math.max(1, r.frames.total))
      rows.push(ui.text(`${source} · ${renderState(r.state)}${count ? ` · ${progress} %` : ""}`))
      if (count) {
        rows.push(ui.box({ fill: "control", h: 5 }, [ui.box({ fill: "accent", w: `${progress}%`, h: 5 })]))
        rows.push(metric(t("Frames", "Images"), `${r.frames.done} / ${r.frames.total}`))
      }
      if (r.state === "rendering" && r.samples) rows.push(metric(t("Samples", "Échantillons"), r.samples))
      rows.push(metric(t("Elapsed", "Temps écoulé"), duration(r.elapsed)))
      if (r.state === "rendering" && count && Number.isFinite(r.remaining))
        rows.push(metric(t("Remaining", "Temps restant"), `≈ ${duration(Math.max(1, r.remaining))}`))
      if (r.output) rows.push(note(r.output.split(/[\\/]/).pop()))
      if (r.error) rows.push(ui.text(r.error, { color: "danger" }))
      if (r.cancellable)
        rows.push(
          ui.button(t("Cancel render", "Annuler le rendu"), {
            disabled: busy,
            onPress: () => void act("cancel", { task: r.task }),
          }),
        )
    }
    if (!selected)
      rows.push(
        note(state?.interactive?.label || t("No interactive Blender attached", "Aucun Blender interactif associé")),
      )
    if (state) {
      const user = state.useUserSettings !== false
      const profileLabel = t("Scene settings", "Paramètres de la scène")
      rows.push(
        ui.text(profileLabel),
        ui.choice({
          label: profileLabel,
          options: [t("Automatic", "Automatique"), t("Scene", "Scène")],
          selected: state.renderMode === "scene" ? 1 : 0,
          onChange: ({ index }) => void act(index === 1 ? "render_scene" : "render_auto"),
        }),
        button(
          `${user ? "☑" : "☐"} ${t("Next instance: my settings", "Prochaine instance : mes paramètres")}`,
          user ? "prefer_factory" : "prefer_user",
        ),
      )
      if (!w)
        rows.push(
          note(
            user
              ? t("Saved preferences and enabled add-ons.", "Préférences enregistrées et extensions activées.")
              : t("Factory settings for this conversation.", "Réglages d’usine pour cette conversation."),
          ),
          button(t("Start background Blender", "Démarrer Blender sans interface"), "start"),
        )
    }
    if (w) {
      const split = state.agent && state.agent.instanceID !== state.instanceID
      rows.push(
        ui.text(
          split
            ? `${t("View", "Vue")} : ${sceneName(state)} · Agent : ${sceneName(state.agent)}`
            : `${sceneName(state)} · Blender ${w.version || ""}`,
        ),
      )
      rows.push(
        ui.button(t("New instance", "Nouvelle instance"), {
          disabled: busy || connecting,
          onPress: () => void act("start", { name: `scene-${Date.now()}` }),
        }),
      )
      for (const other of state.workers || [])
        if (other.name !== state.name)
          rows.push(
            ui.button(
              `${t("View", "Voir")} · ${sceneName(other)} · ${other.profile === "factory" ? t("Factory", "Usine") : t("User", "Utilisateur")}`,
              {
                disabled: busy || connecting,
                onPress: () => void act("select", { name: other.name, choiceID: other.instanceID }),
              },
            ),
          )
      if (w.failure) rows.push(ui.text(w.failure, { color: "danger" }))
      if (w.phase === "ready") {
        if (w.addons) {
          rows.push(
            note(
              `${w.profile === "factory" ? t("Factory", "Usine") : t("User", "Utilisateur")} · ${w.addons.length} ${t("add-ons", "extensions")}`,
            ),
          )
          if (w.failedAddons?.length)
            rows.push(ui.text(`${t("Not loaded", "Non chargées")} : ${w.failedAddons.join(", ")}`, { color: "danger" }))
        }
        rows.push(note(w.file || t("Untitled", "Sans titre")))
        rows.push(
          note(`${w.engine}   ·   ${w.objects} ${t("objects", "objets")}   ·   ${t("Frame", "Image")} ${w.frame}`),
        )
        if (w.dirty) rows.push(ui.badge(t("Unsaved", "Non enregistré"), { tone: "warning" }))
        if (selected) {
          rows.push(
            ui.button(
              connecting
                ? t("Connecting…", "Connexion…")
                : live
                  ? t("Stop live view", "Arrêter la vue directe")
                  : t("Live 3D", "Vue 3D directe"),
              {
                disabled: busy || connecting || state.rendering,
                onPress: () => void stream(!live),
              },
            ),
          )
          if (live) rows.push(qualityChoice(), viewArea(w))
          if (live)
            rows.push(
              ...(clock ? [playbackInfo()] : []),
              ...(remote
                ? [
                    ui.row({ gap: 6 }, [
                      ui.button(touchPan ? t("Pan", "Déplacer") : t("Orbit", "Orbite"), {
                        disabled: !!state.rendering,
                        onPress: () => {
                          touchPan = !touchPan
                        },
                      }),
                      ui.button("−", {
                        disabled: !!state.rendering,
                        label: "Zoom −",
                        onPress: () => input("zoom", { factor: 0.8 }),
                      }),
                      ui.button("+", {
                        disabled: !!state.rendering,
                        label: "Zoom +",
                        onPress: () => input("zoom", { factor: 1.25 }),
                      }),
                    ]),
                  ]
                : []),
              ui.row({ align: "center", justify: "between", gap: 10 }, [
                ui.row({ gap: 3, fill: "inset", pad: 3, radius: 7 }, [
                  viewButton("⏮", "rewind", t("Go to start", "Début")),
                  w.reverse
                    ? viewButton("⏸", "pause", "Pause")
                    : viewButton("◀", "reverse", t("Play backwards", "Lecture inversée")),
                  w.playing && !w.reverse
                    ? viewButton("⏸", "pause", "Pause")
                    : viewButton("▶", "play", t("Play", "Lecture")),
                  viewButton("⏭", "end", t("Go to end", "Fin")),
                ]),
                ui.row({ gap: 3, fill: "inset", pad: 3, radius: 7 }, [
                  viewButton("⌖", "focus", t("Frame selection", "Cadrer la sélection")),
                  viewButton("↺", "refresh", t("Reset", "Réinitialiser")),
                  viewButton(
                    "▣",
                    "camera",
                    w.cameraView ? t("Free view", "Vue libre") : t("Camera view", "Vue caméra"),
                    !!w.cameraView,
                  ),
                ]),
              ]),
              w.selection
                ? ui.badge(`${w.selection}${w.selectedCount > 1 ? ` + ${w.selectedCount - 1}` : ""}`, {
                    tone: "accent",
                  })
                : note(
                    t(
                      "Shift-click: multiple selection · Shift-drag: pan",
                      "Maj + clic : sélection multiple · Maj + glisser : déplacer",
                    ),
                  ),
            )
          rows.push(button(t("Save", "Enregistrer"), "save", !!w.playing))
          rows.push(button(t("Save Incremental", "Sauvegarde incrémentale"), "incremental", !w.file || !!w.playing))
          if (state.checkpoints?.length)
            rows.push(button(t("Restore last snapshot", "Restaurer la dernière copie"), "restore", !!state.rendering))
          if (state.snapshot) rows.push(note(state.snapshot))
          rows.push(
            button(
              t("Transfer to desktop Blender", "Transférer vers Blender"),
              "transfer",
              !!state.rendering || w.playing || !!split,
            ),
          )
          rows.push(
            note(
              t(
                "Closes this instance only after the desktop connects.",
                "Ferme cette instance après connexion de Blender graphique.",
              ),
            ),
          )
        }
      } else if (state.suspended) rows.push(button(t("Resume scene", "Reprendre la scène"), "resume"))
      else rows.push(note(w.phase))
      rows.push(...closeControls(w))
    }
    if (state?.budget) rows.push(ui.col({ key: `budget-${ctx.sessionId}`, gap: 10 }, budgetControls()))
    return ui.col({ gap: 10, pad: 12, scrollY: true }, rows)
  },
}
