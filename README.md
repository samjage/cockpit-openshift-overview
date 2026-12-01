# cockpit-openshift-overview

![Release](https://img.shields.io/github/v/tag/samjage/cockpit-openshift-overview?label=release&sort=semver)
![License](https://img.shields.io/github/license/samjage/cockpit-openshift-overview)
![Cockpit](https://img.shields.io/badge/cockpit-%E2%89%A5286-informational)
![Last commit](https://img.shields.io/github/last-commit/samjage/cockpit-openshift-overview)

A [Cockpit](https://cockpit-project.org/) plugin that gives you an
at-a-glance view of one or more OpenShift clusters — node readiness and
resource usage, operator health, firing alerts, pending CSRs with one-click
approve, storage classes, OpenShift Lightspeed model info, and Tailscale
subnet-router checks. Each cluster gets its own isolated tab, with an
**All clusters** overview and a **Settings** tab for adding clusters.

<p align="center">
  <img src="screenshots/all-clusters.png" alt="All clusters overview" width="90%"><br>
  <img src="screenshots/cluster-tab.png" alt="Cluster tab: health, nodes, operators, alerts" width="90%"><br>
  <img src="screenshots/cluster-tab-lower.png" alt="Cluster tab: storage, Lightspeed, Tailscale" width="90%"><br>
  <img src="screenshots/settings.png" alt="Settings: clusters, add a cluster, display" width="90%">
</p>

## Contents

- [Features](#features)
- [Requirements](#requirements)
- [Install](#install)
- [Kubeconfig](#kubeconfig)
- [Multiple clusters](#multiple-clusters)
- [Panel visibility](#panel-visibility)
- [Uninstall](#uninstall)
- [Development](#development)
- [Contributing](#contributing)
- [License](#license)

## Features

| | |
|---|---|
| **Multiple clusters** | One tab per cluster, each isolated with its own kubeconfig; status dot per tab; hidden tabs paused ([details](#multiple-clusters)) |
| **All clusters overview** | Read-only cards per cluster: health, version and updates, node chips, operators, alerts, PVCs, CPU and memory; rows or grid; CSV export and Print / PDF |
| **Settings** | Add clusters from detected kubeconfigs, a pasted kubeconfig, or `oc login`; rename, reorder, remove, test; refresh intervals and panel visibility |
| **Cluster health hero** | Green when all nodes are ready and no operators are degraded, red otherwise |
| **Nodes** | Ready/NotReady status, roles, kubelet version, age, CPU/memory bars, cordon/uncordon buttons |
| **Operators** | Surfaces anything Degraded, Progressing, or not Available |
| **Firing alerts** | Pulled live from Prometheus, `Watchdog` filtered out |
| **Pending CSRs** | Per-row and bulk approve; every write action's confirmation names the cluster |
| **Storage** | Storage classes and per-node free space from TopoLVM annotations |
| **OpenShift Lightspeed** | Model and provider from `OLSConfig`, live running state from the pod |
| **Tailscale** | Advertised subnet routes, masquerade rule, return route |
| **Panel visibility menu** | Show/hide any section from a toolbar menu; choices persist across sessions |
| **Auto-hide** | Lightspeed and Tailscale panels hide themselves when their backends aren't present, and reappear automatically once they are |
| **Auto-refresh** | Every 15 seconds by default (configurable) while the tab is visible, with a "next refresh in" countdown; pauses when the tab is hidden |

## Requirements

- Cockpit 286 or later
- `oc` CLI on the host, configured for the target cluster

## Install

```bash
mkdir -p ~/.local/share/cockpit/openshift-overview
cp manifest.json index.html app.js style.css shell.html shell.js settings.html settings.js overview.html overview.js \
   ~/.local/share/cockpit/openshift-overview/
```

Reload Cockpit (**Ctrl+Shift+R**) after installing.

For a system-wide install:

```bash
sudo make install
```

## Kubeconfig

The plugin runs `oc` from a minimal environment that doesn't inherit your
shell's `KUBECONFIG`. It looks for the kubeconfig in this order:

1. `~/.config/cockpit-openshift-overview/kubeconfig` — if this file exists,
   its contents are used as the path to the kubeconfig
2. `~/.kube/config`
3. `~/install-dir/auth/kubeconfig`
4. `~/.config/kube/config`
5. `/etc/kubernetes/admin.conf`

To point it somewhere else:

```bash
mkdir -p ~/.config/cockpit-openshift-overview
echo /path/to/your/kubeconfig > ~/.config/cockpit-openshift-overview/kubeconfig
```

To see which path was picked, open the browser dev console (F12) and look
for a line beginning with `[kubeconfig]`.

## Multiple clusters

Since 0.2.0 the plugin can show several clusters, one tab each, plus an
**All clusters** overview and a **Settings** tab.

- Add clusters in **Settings**: pick a kubeconfig detected on the host
  (files with several contexts are split, one file per cluster), paste a
  kubeconfig, or log in with `oc login` (token or username/password). A
  cluster is only added once `oc whoami` succeeds against it.
- Each cluster uses **its own kubeconfig file**. Every tab is a separate
  iframe running `index.html?cluster=<name>` with only that file in
  `KUBECONFIG`, so data and actions can't cross between clusters. An unknown
  name or missing file shows an error and runs nothing.
- Every write action (cordon, uncordon, approve) names the cluster in its
  confirmation dialog.
- Hidden tabs are paused. Each tab's status dot comes from a light
  `oc whoami` every 60 seconds.
- **All clusters** is read-only: health, version and updates, node chips,
  operators, alerts, PVCs, CPU and memory per cluster, in rows or a grid,
  with CSV export and Print / PDF.

The cluster list lives in `config.json`:

```json
{
  "clusters": [
    { "name": "lab",  "kubeconfig": "/home/admin/install-dir/auth/kubeconfig" },
    { "name": "prod", "kubeconfig": "/home/admin/kubeconfigs/prod.kubeconfig" }
  ],
  "hostPanels": "first",
  "refreshSeconds": 15,
  "overview": true,
  "overviewSeconds": 60,
  "hidden": []
}
```

With no `clusters`, the plugin works as before on the host's default
kubeconfig (a "This host" tab), and Settings is still available.

After installing or updating to a version that adds files, log out of
Cockpit and back in; Cockpit only picks up new plugin files at login.

## Panel visibility

Use the three-dot button in the top-right of the toolbar to show or hide
panels. Choices are saved to:

```
~/.config/cockpit-openshift-overview/config.json
```

The OpenShift Lightspeed and Tailscale panels auto-hide when their backends
aren't present on the host, and reappear automatically once they are.

## Uninstall

```bash
rm -rf ~/.local/share/cockpit/openshift-overview
rm -rf ~/.config/cockpit-openshift-overview
```

If you installed system-wide:

```bash
sudo rm -rf /usr/local/share/cockpit/openshift-overview
```

## Development

Clone the repo and symlink it into your Cockpit directory so edits are
picked up on reload:

```bash
git clone https://github.com/samjage/cockpit-openshift-overview.git
cd cockpit-openshift-overview
ln -s "$(pwd)" ~/.local/share/cockpit/openshift-overview
```

Cockpit doesn't cache packages in `~/.local/share/cockpit/`, so a browser
reload after each edit is enough.

## Contributing

Issues and pull requests are welcome. When reporting a bug, please include:

- Your Cockpit version (`cockpit-bridge --version`)
- Your OpenShift version (`oc get clusterversion`)
- The browser console output (F12 → Console)

## License

MIT — see [LICENSE](LICENSE).

## Author

Sam Jage — [github.com/samjage](https://github.com/samjage)
