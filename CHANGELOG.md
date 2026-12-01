# Changelog

## 0.2.0 - 2026-12-01

Multi-cluster support. With no `clusters` in config.json the plugin behaves
exactly as before.

### Added

- `clusters` list in `~/.config/cockpit-openshift-overview/config.json`
  (`[{"name": "...", "kubeconfig": "/abs/path"}]`), one kubeconfig file per cluster.
- `shell.html` / `shell.js`: one tab per cluster, each an isolated iframe running
  `index.html?cluster=<name>`; frames load on first click.
- Hidden tabs are paused by the shell (postMessage handshake); only the visible
  tab refreshes.
- Status dot per tab from `oc whoami --request-timeout=5s` every 60s.
- `hostPanels` setting (`first` default, `all`, `none`) for the host-level
  Tailscale panel.
- Cluster name shown in the header and in every write-action confirm dialog;
  single-CSR Approve now asks for confirmation.

### Fixed

- Unknown cluster, missing path or missing kubeconfig fails closed: error shown,
  no commands run, no fallback to the default kubeconfig.
- Saving panel visibility no longer erases other keys in config.json.

## 0.1.2 - 2026-09-25

First fully-packaged release.

### Added

- Version footer at the bottom of the plugin page.
- Kubeconfig discovery chain covering common OpenShift layouts.
- Panel visibility menu (three-dot button) with persisted preferences.
- Auto-hide for Lightspeed and Tailscale panels when absent.
- RPM packaging (spec + Makefile target).

### Fixed

- Footer version reads from `manifest.json` instead of a placeholder.
- Prometheus pod resolved by label, not hardcoded name.
- Tailscale panel reports advertised routes dynamically.
