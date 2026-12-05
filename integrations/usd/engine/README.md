# usd-previs

Moteur natif Rust (zéro Python, zéro serveur web) d'OpenUSD RTX pour CodeNomad Rune et OpenCode, basé sur les API C officielles de NVIDIA **`ovstage` 0.4.0** et **`ovrtx` 0.7.0** (RTX Real-Time 2.0 avec DLSS, Path Tracing, Minimal).

## Lancement

1. _(Une seule fois sur une machine Windows RTX)_ Installer le runtime NVIDIA officiel :

   ```pwsh
   usd-previs install-runtime
   ```

2. Lancer sur n'importe quel fichier `.usda` / `.usd` / `.usdc` :

   ```pwsh
   usd-previs --scene scenes/previs_demo.usda
   ```

## Architecture

- **Viewport natif CodeNomad Rune** : flux binaire RGBA8 direct sur loopback local (`TCP_NODELAY`), coalescence des mouvements souris (orbite, pan, zoom, pick) et affinage progressif automatique dès que la caméra s'arrête.
- **Intégration agent (`@neuralnomads/opencode-usd`)** : OpenCode Link local pour les outils `usd_*` (`usd_context`, `usd_tree`, `usd_inspect`, `usd_apply`, `usd_undo`, `usd_camera`, `usd_pick_screen`, `usd_focus`, `usd_viewport`, `usd_save`) et fallback compressé pour les clients distants (Remote Control).
- **Hot-reload automatique** : toute sauvegarde `.usda`/`.usd` dans le dossier de la scène recharge le stage en direct.
