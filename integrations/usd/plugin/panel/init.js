// MIT License — Copyright (c) 2026 NeuralNomadsAI
// USD RTX: responsive right-panel & floating-window PsychoScript UI for @neuralnomads/opencode-usd.
const ui = require("@rune/ui");
const codenomad = require("@codenomad");

const INTEGRATION = "usd";

let ctx = codenomad.context();
let state = null;
let tree = [];
let inspectorOpen = false;
let selectedPrim = null;
let refreshing = false;
let dragging = false;
let pendingDx = 0;
let pendingDy = 0;
let sendingDrag = false;

function compact(children) {
  return Array.isArray(children) ? children.filter((c) => c != null && c !== false) : [];
}

function isFr() {
  return typeof ctx.locale === "string" && ctx.locale.toLowerCase().startsWith("fr");
}

function label(en, fr) {
  return isFr() ? fr : en;
}

async function refreshAll() {
  if (refreshing || !codenomad.viewport) return;
  refreshing = true;
  try {
    const next = await codenomad.viewport.state({
      integration: INTEGRATION,
      include_tree: true,
    });
    if (next && next.status !== "unavailable") {
      state = next;
      if (Array.isArray(next.tree)) {
        tree = next.tree;
      }
      await codenomad.viewport.frame({ integration: INTEGRATION });
    } else {
      state = null;
    }
  } catch (_) {
    // Keep last known state on transient hiccup.
  } finally {
    refreshing = false;
  }
}

async function sendInput(payload, refreshState) {
  if (!codenomad.viewport) return;
  try {
    const res = await codenomad.viewport.input(
      Object.assign({ integration: INTEGRATION }, payload),
    );
    if (res && res.status !== "unavailable") {
      if (refreshState) {
        await refreshAll();
      } else {
        await codenomad.viewport.frame({ integration: INTEGRATION });
      }
    }
  } catch (_) {
    // Ignore transient input errors while host reloads.
  }
}

async function flushDrag() {
  if (sendingDrag) return;
  sendingDrag = true;
  try {
    while (pendingDx !== 0 || pendingDy !== 0) {
      const dx = pendingDx;
      const dy = pendingDy;
      pendingDx = 0;
      pendingDy = 0;
      await sendInput({ kind: "orbit", dx, dy }, false);
    }
  } finally {
    sendingDrag = false;
  }
}

function handleDrag(ev) {
  if (!ev) return;
  if (ev.phase === "down") {
    dragging = true;
    pendingDx = 0;
    pendingDy = 0;
    return;
  }
  if (ev.phase === "move" && dragging) {
    pendingDx += Number(ev.dx || 0);
    pendingDy += Number(ev.dy || 0);
    void flushDrag();
    return;
  }
  if (ev.phase === "up") {
    dragging = false;
    void refreshAll();
  }
}

function handleZoom(ev) {
  if (!ev) return;
  const factor = Number(ev.factor || 1);
  if (Number.isFinite(factor) && factor > 0) {
    void sendInput({ kind: "zoom", factor }, false);
  }
}

function handlePick(ev) {
  if (!ev) return;
  const x = Number(ev.x);
  const y = Number(ev.y);
  if (Number.isFinite(x) && Number.isFinite(y)) {
    void sendInput({ kind: "pick", x, y }, true);
  }
}

codenomad.contextChanged.Connect((next) => {
  const prevSession = ctx && ctx.sessionId;
  ctx = next || ctx;
  if (ctx.sessionId !== prevSession) {
    void refreshAll();
  }
});

if (codenomad.viewport && codenomad.viewport.changed) {
  codenomad.viewport.changed.Connect((ev) => {
    if (!ev || !ev.integration || ev.integration === INTEGRATION) {
      void refreshAll();
    }
  });
}

void refreshAll();

function renderControls(s) {
  const isAgent = !s || s.camera_mode !== "user";
  const isPt = !!(s && s.settings && s.settings.render_mode === "PathTracing");
  const studio = !!(s && s.settings && s.settings.studio_light);
  const canUndo = !!(s && s.undo_depth > 0);
  const canRedo = !!(s && s.redo_depth > 0);
  const canBefore = !!(s && s.has_before_frame);
  const statusLine = s
    ? `${s.document || "scene.usda"}${s.unsaved ? "*" : ""} · rev ${s.revision || 0} · ${(s.last_render_ms || 0).toFixed(1)} ms`
    : label("Waiting for usd-previs host…", "En attente d'un hôte usd-previs…");

  return ui.col(
    { gap: 6, pad: 8 },
    compact([
      s && (s.agent_status || s.agent_focus_prim)
        ? ui.text([s.agent_status, s.agent_focus_prim].filter(Boolean).join(" · "))
        : null,
      ui.row({ gap: 6, wrap: true }, [
        ui.button(
          isAgent
            ? label("Camera: Agent", "Caméra : Agent")
            : label("Return to agent", "Rendre à l'agent"),
          {
            disabled: !s || isAgent,
            onPress: () => void sendInput({ kind: "return_to_agent" }, true),
          },
        ),
        ui.button(
          s && s.show_before ? label("Before (on)", "Avant (actif)") : label("Before / After", "Avant / Après"),
          {
            disabled: !canBefore,
            onPress: () => void sendInput({ kind: "toggle_before" }, true),
          },
        ),
        ui.button(label("Undo", "Annuler"), {
          disabled: !canUndo,
          onPress: () => void sendInput({ kind: "undo" }, true),
        }),
        ui.button(label("Redo", "Rétablir"), {
          disabled: !canRedo,
          onPress: () => void sendInput({ kind: "redo" }, true),
        }),
        ui.button(isPt ? "PT" : "RTPT", {
          disabled: !s,
          onPress: () =>
            void sendInput(
              {
                kind: "settings",
                render_mode: isPt ? "RealTimePathTracing" : "PathTracing",
              },
              true,
            ),
        }),
        ui.button("Studio", {
          disabled: !s,
          onPress: () => void sendInput({ kind: "settings", studio_light: !studio }, true),
        }),
        ui.button("USD", {
          onPress: () => {
            inspectorOpen = !inspectorOpen;
            if (inspectorOpen) void refreshAll();
          },
        }),
        ui.button("↻", {
          label: label("Refresh viewport", "Actualiser la vue"),
          onPress: () => void refreshAll(),
        }),
      ]),
      ui.text(statusLine),
    ]),
  );
}

function renderInspector() {
  if (!inspectorOpen) return null;
  const rows = [];
  function walk(nodes, depth) {
    for (const n of nodes || []) {
      if (!n || !n.path) continue;
      const prefix = depth > 0 ? `${"  ".repeat(depth)}· ` : "";
      const caption = `${prefix}${n.name || n.path}${n.type_name ? ` (${n.type_name})` : ""}`;
      rows.push(
        ui.button(caption, {
          onPress: () => {
            selectedPrim = n.path;
            void sendInput({ kind: "focus", prim_path: n.path }, true);
          },
        }),
      );
      if (Array.isArray(n.children) && n.children.length > 0 && rows.length < 64) {
        walk(n.children, depth + 1);
      }
    }
  }
  walk(tree, 0);
  return ui.col(
    { gap: 4, pad: 8 },
    compact([
      ui.text(
        selectedPrim
          ? `${label("USD Tree", "Arbre USD")} · ${selectedPrim}`
          : label("USD Tree", "Arbre USD"),
      ),
      ...(rows.length
        ? rows
        : [ui.text(label("No local prims", "Aucun prim local"))]),
    ]),
  );
}

module.exports = {
  render() {
    const wide = !!(ctx && (ctx.wide || ctx.layout === "floating"));
    const viewport = ui.viewport(
      {
        integration: INTEGRATION,
        label: "USD RTX",
        aspect: 16 / 9,
        onDrag: handleDrag,
        onZoom: handleZoom,
        onPress: handlePick,
      },
      [
        ui.col({ gap: 6, pad: 12 }, [
          ui.text(label("USD RTX viewport", "Vue USD RTX")),
          ui.text(
            label(
              "Start usd-previs and attach it to this conversation.",
              "Lancez usd-previs et attachez-le à cette conversation.",
            ),
          ),
          ui.button(label("Refresh", "Actualiser"), {
            onPress: () => void refreshAll(),
          }),
        ]),
      ],
    );

    const side = ui.col({ gap: 4 }, compact([renderControls(state), renderInspector()]));
    return wide
      ? ui.row({ gap: 8 }, [ui.col({ grow: 1 }, [viewport]), side])
      : ui.col({ gap: 4 }, [viewport, side]);
  },
};
