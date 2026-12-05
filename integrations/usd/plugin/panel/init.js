// MIT License — Copyright (c) 2026 NeuralNomadsAI
// USD RTX: responsive right-panel & floating-window PsychoScript UI for @neuralnomads/opencode-usd.
const rune = require("@rune/ui")
const codenomad = require("@codenomad")

function compact(children) {
  return Array.isArray(children) ? children.filter((c) => c != null && c !== false) : []
}

const ui = Object.assign(Object.create(rune), {
  col(props, children) {
    return rune.col(props, compact(children))
  },
  row(props, children) {
    return rune.row(props, compact(children))
  },
})

let state = null
let tree = []
let inspectorOpen = false
let selectedPrim = null

function dispatch(input) {
  if (codenomad.viewport && typeof codenomad.viewport.sendInput === "function") {
    codenomad.viewport.sendInput(input)
  }
}

function renderControls(s) {
  const isAgent = !s || s.camera_mode !== "user"
  const isPt = s && s.settings && s.settings.render_mode === "PathTracing"
  const studio = s && s.settings && s.settings.studio_light
  const canUndo = s && s.undo_depth > 0
  const canRedo = s && s.redo_depth > 0
  const canBefore = s && s.has_before_frame

  return ui.col({ gap: 6, padding: 8 }, [
    s && (s.agent_status || s.agent_focus_prim)
      ? ui.text({
          text: [s.agent_status, s.agent_focus_prim].filter(Boolean).join(" · "),
          tone: "accent",
        })
      : null,
    ui.row({ gap: 6, wrap: true }, [
      ui.button({
        label: isAgent ? "Caméra: Agent" : "Rendre à l'agent",
        active: !isAgent,
        onPress: () => dispatch({ kind: "return_to_agent" }),
      }),
      ui.button({
        label: s && s.show_before ? "Avant (actif)" : "Avant / Après",
        disabled: !canBefore,
        active: !!(s && s.show_before),
        onPress: () => dispatch({ kind: "toggle_before" }),
      }),
      ui.button({
        label: "Undo",
        disabled: !canUndo,
        onPress: () => dispatch({ kind: "undo" }),
      }),
      ui.button({
        label: "Redo",
        disabled: !canRedo,
        onPress: () => dispatch({ kind: "redo" }),
      }),
      ui.button({
        label: isPt ? "PT" : "RTPT",
        active: !!isPt,
        onPress: () =>
          dispatch({
            kind: "settings",
            render_mode: isPt ? "RealTimePathTracing" : "PathTracing",
          }),
      }),
      ui.button({
        label: "Studio",
        active: !!studio,
        onPress: () => dispatch({ kind: "settings", studio_light: !studio }),
      }),
      ui.button({
        label: "USD",
        active: inspectorOpen,
        onPress: () => {
          inspectorOpen = !inspectorOpen
        },
      }),
    ]),
    s
      ? ui.text({
          text: `${s.document || "scene.usda"}${s.unsaved ? "*" : ""} · rev ${s.revision || 0} · ${(s.last_render_ms || 0).toFixed(1)} ms`,
          tone: "muted",
        })
      : ui.text({ text: "En attente d'un hôte usd-previs…", tone: "muted" }),
  ])
}

function renderInspector() {
  if (!inspectorOpen) return null
  const rows = []
  function walk(nodes, depth) {
    for (const n of nodes || []) {
      rows.push(
        ui.button({
          label: `${"  ".repeat(depth)}${n.name}${n.type_name ? ` (${n.type_name})` : ""}`,
          active: selectedPrim === n.path,
          onPress: () => {
            selectedPrim = n.path
            dispatch({ kind: "focus", prim_path: n.path })
          },
        }),
      )
      if (n.children && n.children.length) walk(n.children, depth + 1)
    }
  }
  walk(tree, 0)
  return ui.col({ gap: 2, padding: 8 }, [
    ui.text({ text: "Arbre USD", weight: "semibold" }),
    ...(rows.length ? rows : [ui.text({ text: "Aucun prim local", tone: "muted" })]),
  ])
}

module.exports = {
  render(layout) {
    const wide = layout && layout.width >= 760
    const viewport = ui.viewport
      ? ui.viewport({
          integration: "usd",
          onDrag: (dx, dy, button) => dispatch({ kind: button === 2 ? "pan" : "orbit", dx, dy }),
          onZoom: (factor) => dispatch({ kind: "zoom", factor }),
          onClick: (x, y) => dispatch({ kind: "pick", x, y }),
        })
      : ui.text({ text: "Viewport RTX", tone: "muted" })

    const side = ui.col({ gap: 4 }, [renderControls(state), renderInspector()])
    return wide ? ui.row({ gap: 0, fill: true }, [viewport, side]) : ui.col({ gap: 0, fill: true }, [viewport, side])
  },
  onState(next) {
    state = next
  },
  onTree(nodes) {
    tree = Array.isArray(nodes) ? nodes : []
  },
}
