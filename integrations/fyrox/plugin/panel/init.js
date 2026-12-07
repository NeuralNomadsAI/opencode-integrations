// MIT License — Copyright (c) 2026 NeuralNomadsAI
// Fyrox: the editor's scene view streamed from the attached editor, its main actions and the scene tree.
const ui = require("@rune/ui")
const codenomad = require("@codenomad")

const INTEGRATION = "fyrox"

let ctx = codenomad.context()
let state = null
let tree = null
let treeOpen = false
let dragging = false
// Numbers each state request: only the latest one, for the conversation it was sent for, is applied.
let stateSeq = 0

const fr = () => typeof ctx.locale === "string" && ctx.locale.toLowerCase().startsWith("fr")
const label = (en, french) => (fr() ? french : en)

async function refresh() {
  if (!codenomad.viewport) return
  const seq = ++stateSeq
  const session = ctx?.sessionId
  try {
    const next = await codenomad.viewport.state({ integration: INTEGRATION, include_tree: treeOpen })
    if (seq !== stateSeq || ctx?.sessionId !== session) return
    state = next && next.status !== "unavailable" ? next : null
    if (state && treeOpen) tree = state.tree || null
    if (state && !state.direct_stream) await codenomad.viewport.frame({ integration: INTEGRATION })
  } catch (_) {
    // Keep the last state while the editor restarts.
  }
}

async function send(command) {
  if (!codenomad.viewport) return
  try {
    const result = await codenomad.viewport.input(Object.assign({ integration: INTEGRATION }, command))
    // The direct stream pushes frames and state by itself.
    if (result && !result.direct && result.status !== "unavailable") await refresh()
  } catch (_) {
    // The editor may be reloading.
  }
}

function onDrag(ev) {
  if (!ev) return
  if (ev.phase === "down") dragging = true
  if (ev.phase === "up") dragging = false
  if (ev.phase !== "move" || !dragging || (!ev.dx && !ev.dy)) return
  const kind = ev.button === "right" || ev.button === "middle" || ev.shift ? "pan" : "orbit"
  void send({ kind, dx: Number(ev.dx), dy: Number(ev.dy), width: ev.width, height: ev.height })
}

function onZoom(ev) {
  const factor = Number(ev?.factor)
  if (Number.isFinite(factor) && factor > 0) void send({ kind: "zoom", factor })
}

function onPress(ev) {
  const x = Number(ev?.x)
  const y = Number(ev?.y)
  if (Number.isFinite(x) && Number.isFinite(y)) void send({ kind: "pick", x, y })
}

codenomad.contextChanged.Connect((next) => {
  const session = ctx?.sessionId
  ctx = next || ctx
  if (ctx.sessionId === session) return
  state = null
  tree = null
  void refresh()
})

codenomad.viewport?.changed?.Connect((ev) => {
  if (ev?.integration && ev.integration !== INTEGRATION) return
  const revision = state?.revision
  if (ev?.state && typeof ev.state === "object") state = Object.assign({}, state, ev.state)
  if (treeOpen && state?.revision !== revision) void refresh()
})

void refresh()

function toolbar() {
  const s = state
  const playing = s?.mode === "play" || s?.mode === "build"
  const scene = s?.scene ? String(s.scene).split(/[\\/]/).pop() : null
  const status = s
    ? `${scene || label("unsaved scene", "scène non enregistrée")}${s.unsaved ? "*" : ""} · rev ${s.revision || 0} · ${s.mode}`
    : label("Waiting for a Fyrox editor…", "En attente d'un éditeur Fyrox…")
  return ui.col({ gap: 4, pad: 8 }, [
    ui.row({ gap: 4 }, [
      ui.button(label("Undo", "Annuler"), {
        disabled: !s?.undo_depth,
        onPress: () => void send({ kind: "undo" }),
      }),
      ui.button(label("Redo", "Rétablir"), { disabled: !s, onPress: () => void send({ kind: "redo" }) }),
      ui.button(label("Save", "Enregistrer"), { disabled: !s?.unsaved, onPress: () => void send({ kind: "save" }) }),
      ui.button(playing ? label("Stop", "Arrêter") : label("Play", "Jouer"), {
        disabled: !s,
        onPress: () => void send({ kind: playing ? "stop" : "play" }),
      }),
      ui.button(label("Frame", "Cadrer"), { disabled: !s, onPress: () => void send({ kind: "frame" }) }),
      ui.button(treeOpen ? label("Scene ✓", "Scène ✓") : label("Scene", "Scène"), {
        disabled: !s,
        onPress: () => {
          treeOpen = !treeOpen
          if (treeOpen) void refresh()
        },
      }),
      ui.button("↻", { label: label("Reconnect", "Reconnecter"), onPress: () => void refresh() }),
    ]),
    ui.text(status),
  ])
}

function sceneTree() {
  if (!treeOpen) return null
  const selected = new Set(state?.selection || [])
  const rows = []
  const walk = (node, depth) => {
    if (!node?.node || rows.length >= 120) return
    const mark = selected.has(node.node) ? "▸ " : ""
    rows.push(
      ui.button(`${"  ".repeat(depth)}${mark}${node.name} (${node.type})`, {
        onPress: () => {
          void send({ kind: "select", node: node.node })
          void send({ kind: "frame", node: node.node })
        },
      }),
    )
    for (const child of node.children || []) walk(child, depth + 1)
  }
  for (const child of tree?.children || []) walk(child, 0)
  return ui.col({ gap: 2, pad: 8 }, rows.length ? rows : [ui.text(label("Empty scene", "Scène vide"))])
}

module.exports = {
  render() {
    const wide = !!(ctx && (ctx.wide || ctx.layout === "floating"))
    const view = ui.viewport({ integration: INTEGRATION, label: "Fyrox", aspect: 16 / 9, onDrag, onZoom, onPress }, [
      ui.col({ gap: 6, pad: 12 }, [
        ui.text(label("Fyrox scene view", "Vue de la scène Fyrox")),
        ui.text(
          label(
            "Open the game project's editor; the conversation attaches to it.",
            "Ouvrez l'éditeur du projet de jeu ; la conversation s'y rattache.",
          ),
        ),
        ui.button(label("Refresh", "Actualiser"), { onPress: () => void refresh() }),
      ]),
    ])
    const main = ui.col({ grow: 1, gap: 4 }, [view, toolbar()])
    const side = sceneTree()
    if (!side) return main
    return wide ? ui.row({ gap: 8 }, [main, side]) : ui.col({ gap: 4 }, [main, side])
  },
}
