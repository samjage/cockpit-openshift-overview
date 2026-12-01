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
- Settings tab (gear): add clusters from detected kubeconfigs (multi-context
  files are split per context), pasted kubeconfigs, or `oc login` (token or
  username/password); a cluster is only added after `oc whoami` passes.
  Rename, reorder, remove (never deletes the kubeconfig file), test, Tailscale
  placement, refresh interval and panel visibility.
- "All clusters" overview tab (first tab, read-only): per-cluster health hero,
  version/update state, node chips (Ready / NotReady / Cordoned), degraded
  operators, critical/warning alerts, pending CSRs. Click a card to open that
  cluster's tab. Rows (full width, default) or Grid layout. Segmented bars for
  nodes, operators, alerts and PVCs; CPU and memory meters (used/allocatable);
  channel, available updates, API URL, top alerts. Export CSV, or Print / PDF
  via the browser. Refreshes every
  `overviewSeconds` (15-3600, default 60) only while open; `overview: false`
  hides the tab.
- Refresh clock next to Refresh on cluster tabs and the overview: last update
  time and a countdown to the next one ("auto-refresh paused" when hidden).
  Manual Refresh restarts the interval.
- `refreshSeconds` setting (5-600, default 15).
- With no clusters configured the shell shows a "This host" tab (original
  kubeconfig discovery) plus Settings.
- Shell remembers the last open tab.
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
