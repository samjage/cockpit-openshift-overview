"use strict";

/* ---- global error traps ---- */
window.addEventListener("error", function (e) {
    var msg = "[JS error] " + (e.message || String(e)) + " — " +
        (e.filename || "?") + ":" + (e.lineno || "?");
    console.error(msg);
    var sm = document.getElementById("status-msg");
    if (sm) { sm.style.color = "#c62828"; sm.textContent = msg; }
});
window.addEventListener("unhandledrejection", function (e) {
    var r = e.reason;
    var msg = "[Promise rejection] " + (r && r.message ? r.message : String(r));
    console.error(msg, r);
    var sm = document.getElementById("status-msg");
    if (sm) { sm.style.color = "#c62828"; sm.textContent = msg; }
});

/* ---- environment-specific settings ---- */
const LIGHTSPEED_NAMESPACE = "openshift-lightspeed";
const PROMETHEUS_NAMESPACE = "openshift-monitoring";
const PROMETHEUS_LABEL = "app.kubernetes.io/name=prometheus";
let AUTO_REFRESH_MS = 15000;   /* config.json "refreshSeconds" overrides (5-600) */

let OC_ENV = [];
let refreshTimer = null;
let homeDir = null;

/* ---- multi-cluster state ----
   CLUSTER_NAME is set only when the page was opened with ?cluster=<name>.
   OC_BLOCKED fails closed: when true, no oc/shell call may run, so an
   unresolved cluster can never fall back to the default kubeconfig. */
let CLUSTER_NAME = null;
let CLUSTER_ID = null;
let CLUSTER_ERROR = null;
let OC_BLOCKED = false;
let OC_READY = false;   /* false until OC_ENV is resolved; nothing spawns before that */

/* ---- shell (tabs) mode ----
   Inside shell.html (&shell=1) the page starts PAUSED and only runs while the
   shell says it is the visible tab. HOST_PANELS=false skips host-level checks
   (Tailscale/iptables) so they run in one tab, not every tab. */
const PAGE_PARAMS = new URLSearchParams(window.location.search);
const IN_SHELL = PAGE_PARAMS.get("shell") === "1" && window.parent !== window;
const HOST_PANELS = PAGE_PARAMS.get("host") !== "0";
let PAUSED = IN_SHELL;

/* ---- refresh clock (display only; never triggers a refresh) ---- */
let lastRefreshStart = null;
let lastUpdated = null;

function tickClock() {
    var el = document.getElementById("refresh-clock");
    if (!el) return;
    var parts = [];
    if (lastUpdated) parts.push("Updated " + lastUpdated.toLocaleTimeString());
    if (refreshTimer && lastRefreshStart) {
        var left = Math.max(0, Math.ceil((lastRefreshStart + AUTO_REFRESH_MS - Date.now()) / 1000));
        parts.push("next refresh in " + left + "s");
    } else if (OC_READY && !OC_BLOCKED) {
        parts.push("auto-refresh paused");
    }
    el.textContent = parts.join(" · ");
}
window.setInterval(tickClock, 1000);
let configClusters = [];

/* ---- panel visibility state ---- */
let userHidden = new Set();
let autoHidden = new Set();

/* ---- cluster health accumulator ---- */
let healthState = {
    nodesReady: null,
    nodesTotal: null,
    degradedOps: null,
    pendingCsrs: null,
    firingAlerts: null
};

/* ---- panel visibility ---- */

function configPath() {
    return homeDir + "/.config/cockpit-openshift-overview/config.json";
}

function loadConfig() {
    return cockpit.user().then(function (user) {
        homeDir = user.home;
        return cockpit.file(configPath()).read();
    }).then(function (raw) {
        if (raw) {
            try {
                var cfg = JSON.parse(raw);
                if (Array.isArray(cfg.hidden)) userHidden = new Set(cfg.hidden);
                if (Array.isArray(cfg.clusters)) configClusters = cfg.clusters;
                if (typeof cfg.refreshSeconds === "number" && cfg.refreshSeconds >= 5 && cfg.refreshSeconds <= 600) {
                    AUTO_REFRESH_MS = Math.round(cfg.refreshSeconds) * 1000;
                }
            } catch (e) {
                console.warn("[config] parse failed:", e);
            }
        }
        applyPanelVisibility();
        syncMenuCheckboxes();
    }).catch(function () {
        applyPanelVisibility();
        syncMenuCheckboxes();
    });
}

function saveConfig() {
    if (!homeDir) return;
    /* Read-modify-write: change only "hidden", keep "clusters" and any other
       keys, so toggling a panel can never erase the cluster list. */
    var file = cockpit.file(configPath());
    file.read().then(function (raw) {
        var cfg = {};
        if (raw) {
            /* unparseable file: refuse to overwrite it rather than lose clusters */
            cfg = JSON.parse(raw) || {};
        }
        cfg.hidden = Array.from(userHidden);
        return file.replace(JSON.stringify(cfg, null, 2) + "\n");
    }).catch(function (err) { console.warn("[config] save failed:", err); });
}

function applyPanelVisibility() {
    document.querySelectorAll(".panel[data-panel]").forEach(function (el) {
        var name = el.getAttribute("data-panel");
        if (userHidden.has(name) || autoHidden.has(name)) {
            el.classList.add("hidden");
        } else {
            el.classList.remove("hidden");
        }
    });
}

function syncMenuCheckboxes() {
    document.querySelectorAll("#panel-menu input[data-panel]").forEach(function (cb) {
        var name = cb.getAttribute("data-panel");
        cb.checked = !userHidden.has(name);
    });
}

function setupPanelMenu() {
    var btn = document.getElementById("panel-menu-btn");
    var menu = document.getElementById("panel-menu");
    if (!btn || !menu) return;

    menu.querySelectorAll("input[data-panel]").forEach(function (cb) {
        cb.addEventListener("change", function () {
            var name = cb.getAttribute("data-panel");
            if (cb.checked) userHidden.delete(name);
            else userHidden.add(name);
            applyPanelVisibility();
            saveConfig();
        });
    });

    btn.addEventListener("click", function (e) {
        e.stopPropagation();
        menu.classList.toggle("hidden");
    });

    document.addEventListener("click", function (e) {
        if (!menu.classList.contains("hidden") &&
            !menu.contains(e.target) && e.target !== btn) {
            menu.classList.add("hidden");
        }
    });

    document.addEventListener("keydown", function (e) {
        if (e.key === "Escape") menu.classList.add("hidden");
    });
}

/* ---- version footer ----
   Cockpit's bridge consumes manifest.json at startup and does NOT serve it
   as a static file to the browser, so fetch("manifest.json") 404s. We read
   it from disk via cockpit.file() instead, trying the standard install
   locations in order. manifest.json stays the single source of truth. */
function loadVersion() {
    var vEl = document.getElementById("footer-version");
    if (!vEl) return Promise.resolve();

    // Extract the package name from the URL:
    //   .../cockpit/@localhost/openshift-overview/index.html -> openshift-overview
    var segments = window.location.pathname.split("/").filter(Boolean);
    var pkgName = segments[segments.length - 2] || "openshift-overview";

    return cockpit.user().then(function (user) {
        var candidates = [
            user.home + "/.local/share/cockpit/" + pkgName + "/manifest.json",
            "/usr/local/share/cockpit/" + pkgName + "/manifest.json",
            "/usr/share/cockpit/" + pkgName + "/manifest.json"
        ];
        return tryManifestPaths(candidates, vEl);
    }).catch(function (err) {
        console.warn("[version] could not determine home directory:", err);
    });
}

function tryManifestPaths(paths, vEl) {
    if (paths.length === 0) {
        console.warn("[version] manifest.json not found in any standard location");
        return Promise.resolve();
    }
    var path = paths[0];
    return cockpit.file(path).read().then(function (raw) {
        if (raw) {
            try {
                var m = JSON.parse(raw);
                if (m.version) vEl.textContent = m.version;
                return;
            } catch (e) {
                console.warn("[version] parse failed for " + path + ":", e);
            }
        }
        return tryManifestPaths(paths.slice(1), vEl);
    }).catch(function () {
        return tryManifestPaths(paths.slice(1), vEl);
    });
}

/* ---- kubeconfig discovery ---- */

function findKubeconfig() {
    return cockpit.user().then(function (user) {
        var home = user.home;
        var candidates = [
            home + "/.config/cockpit-openshift-overview/kubeconfig",
            home + "/.kube/config",
            home + "/install-dir/auth/kubeconfig",
            home + "/.config/kube/config",
            "/etc/kubernetes/admin.conf"
        ];
        var overridePath = candidates[0];
        return cockpit.file(overridePath).read().then(function (overrideContent) {
            if (overrideContent && overrideContent.trim()) {
                var kc = overrideContent.trim();
                console.log("[kubeconfig] using override: " + kc);
                return ["KUBECONFIG=" + kc];
            }
            return tryCandidates(candidates.slice(1));
        });
    }).catch(function (err) {
        console.warn("[kubeconfig] discovery failed:", err);
        return [];
    });
}

function tryCandidates(paths) {
    if (paths.length === 0) {
        console.log("[kubeconfig] no config found in any candidate path");
        console.log("[kubeconfig] to fix, run: mkdir -p ~/.config/cockpit-openshift-overview && " +
                    "echo /path/to/your/kubeconfig > ~/.config/cockpit-openshift-overview/kubeconfig");
        return [];
    }
    var path = paths[0];
    return cockpit.file(path).read().then(function (content) {
        if (content !== null && content !== undefined) {
            console.log("[kubeconfig] using: " + path);
            return ["KUBECONFIG=" + path];
        }
        return tryCandidates(paths.slice(1));
    }).catch(function () {
        return tryCandidates(paths.slice(1));
    });
}

/* ---- cluster selection (?cluster=<name>) ---- */

function requestedCluster() {
    var v = PAGE_PARAMS.get("cluster");
    return v && v.trim() ? v.trim() : null;
}

/* Resolves to an OC_ENV array, or null (and sets OC_BLOCKED) on any problem.
   Reads the kubeconfig only to prove it exists; contents are never logged. */
function resolveCluster(name) {
    var entry = null;
    configClusters.forEach(function (c) {
        if (c && c.name === name && !entry) entry = c;
    });
    if (!entry) {
        return Promise.resolve(failCluster("Unknown cluster \"" + name + "\" (not in config.json clusters)"));
    }
    if (typeof entry.kubeconfig !== "string" || entry.kubeconfig.charAt(0) !== "/") {
        return Promise.resolve(failCluster("Cluster \"" + name + "\" has no absolute kubeconfig path in config.json"));
    }
    return cockpit.file(entry.kubeconfig).read().then(function (content) {
        if (content === null || content === undefined) {
            return failCluster("Kubeconfig for cluster \"" + name + "\" not found: " + entry.kubeconfig);
        }
        console.log("[kubeconfig] cluster \"" + name + "\" using: " + entry.kubeconfig);
        return ["KUBECONFIG=" + entry.kubeconfig];
    }).catch(function (err) {
        return failCluster("Cannot read kubeconfig for cluster \"" + name + "\": " + entry.kubeconfig +
            " (" + (err && err.message ? err.message : err) + ")");
    });
}

function failCluster(msg) {
    OC_BLOCKED = true;
    CLUSTER_ERROR = msg;
    console.error("[cluster] " + msg);
    var box = document.getElementById("error-box");
    if (box) { box.textContent = msg + ". No oc commands were run."; box.style.display = "block"; }
    var sub = document.getElementById("cluster-name");
    if (sub) sub.textContent = (CLUSTER_NAME || "?") + " · not available";
    var sm = document.getElementById("status-msg");
    if (sm) sm.textContent = "";
    return [];
}

function clusterPrefix() {
    return CLUSTER_NAME ? CLUSTER_NAME + " · " : "";
}

/* ---- low-level helpers ---- */

/* Every spawn goes through these three helpers. Each checks OC_BLOCKED first. */
function blockedRejection() {
    return Promise.reject(new Error(CLUSTER_ERROR || "Cluster not resolved yet"));
}

function runOc(args, jsonOutput) {
    if (OC_BLOCKED || !OC_READY) return blockedRejection();
    const fullArgs = ["oc"].concat(args).concat(jsonOutput ? ["-o", "json"] : []);
    return cockpit.spawn(fullArgs, { err: "message", environ: OC_ENV }).then(function (output) {
        return jsonOutput ? JSON.parse(output) : output.trim();
    });
}

function runCmd(args) {
    if (OC_BLOCKED || !OC_READY) return blockedRejection();
    return cockpit.spawn(args, { err: "message", environ: OC_ENV }).then(function (o) { return o.trim(); });
}

function runRoot(args) {
    if (OC_BLOCKED || !OC_READY) return blockedRejection();
    return cockpit.spawn(args, { err: "message", environ: OC_ENV, superuser: "try" }).then(function (o) { return o.trim(); });
}

/* Every write action confirms through here, so every dialog names the cluster.
   Name comes from config.json (?cluster=); single-cluster mode uses the ID. */
function clusterLabelForConfirm() {
    if (CLUSTER_NAME) return "Cluster: " + CLUSTER_NAME + (CLUSTER_ID ? " (" + CLUSTER_ID + ")" : "");
    return "Cluster ID: " + (CLUSTER_ID || "unknown");
}

function confirmAction(msg) {
    return window.confirm("[" + clusterLabelForConfirm() + "]\n\n" + msg);
}

function ageFromTimestamp(ts) {
    const created = new Date(ts).getTime();
    const days = Math.floor((Date.now() - created) / 86400000);
    if (days > 0) return days + "d";
    const hours = Math.floor((Date.now() - created) / 3600000);
    return Math.max(hours, 0) + "h";
}

function pctColor(p) {
    if (p >= 85) return "bad";
    if (p >= 60) return "warn";
    return "ok";
}

function setCard(id, value, status) {
    const el = document.getElementById(id);
    if (!el) return;
    el.querySelector(".value").textContent = value;
    el.className = "card" + (status ? " " + status : "");
}

function sectionError(tbodySelector, colspan, message) {
    const tbody = document.querySelector(tbodySelector);
    if (tbody) tbody.innerHTML = '<tr><td colspan="' + colspan + '" class="section-error">' + message + "</td></tr>";
}

function sectionEmpty(tbodySelector, colspan, message) {
    const tbody = document.querySelector(tbodySelector);
    if (tbody) tbody.innerHTML = '<tr><td colspan="' + colspan + '" class="section-empty">' + message + "</td></tr>";
}

function applyBarWidths(root) {
    root.querySelectorAll(".bar-fill[data-pct]").forEach(function (bar) {
        var p = parseInt(bar.getAttribute("data-pct"), 10) || 0;
        bar.style.width = Math.min(p, 100) + "%";
    });
}

function markPanelAvailable(name) {
    if (autoHidden.has(name)) {
        autoHidden.delete(name);
        applyPanelVisibility();
    }
}

function markPanelUnavailable(name) {
    if (!autoHidden.has(name)) {
        autoHidden.add(name);
        applyPanelVisibility();
    }
}

/* ---- cluster version + nodes + update progress ---- */

function loadClusterAndNodes() {
    return Promise.all([
        runOc(["get", "clusterversion", "version"], true),
        runOc(["get", "nodes"], true),
        runCmd(["oc", "adm", "top", "nodes", "--no-headers"]).catch(function () { return null; })
    ]).then(function (results) {
        const cv = results[0], nodeList = results[1], topRaw = results[2];

        CLUSTER_ID = cv.spec.clusterID || null;
        document.getElementById("cluster-name").textContent =
            clusterPrefix() + "Cluster ID: " + (cv.spec.clusterID || "unknown");

        const version = cv.status.desired ? cv.status.desired.version : "unknown";
        setCard("card-version", version, "");

        const nodes = nodeList.items;
        const readyCount = nodes.filter(function (n) {
            const cond = (n.status.conditions || []).find(function (c) { return c.type === "Ready"; });
            return cond && cond.status === "True";
        }).length;
        setCard("card-nodes", readyCount + " / " + nodes.length,
            readyCount === nodes.length ? "ok" : "bad");

        healthState.nodesReady = readyCount;
        healthState.nodesTotal = nodes.length;

        renderUpdateBanner(cv);
        renderNodes(nodes, buildUsageMap(topRaw));
        renderNodeStorage(nodes);
    }).catch(function (err) {
        setCard("card-version", "?", "bad");
        setCard("card-nodes", "?", "bad");
        sectionError("#nodes-table tbody", 7, "Failed to load nodes: " + (err.message || err));
        sectionError("#node-storage-table tbody", 2, "Unavailable");
    });
}

function buildUsageMap(topRaw) {
    var usageMap = {};
    if (!topRaw) return usageMap;
    topRaw.split("\n").forEach(function (line) {
        const parts = line.trim().split(/\s+/);
        if (parts.length >= 5) {
            usageMap[parts[0]] = {
                cpuPct: parseInt(parts[2], 10) || 0,
                memPct: parseInt(parts[4], 10) || 0
            };
        }
    });
    return usageMap;
}

function renderUpdateBanner(cv) {
    const banner = document.getElementById("banner");
    const progressing = (cv.status.conditions || []).find(function (c) { return c.type === "Progressing"; });
    if (!progressing || progressing.status !== "True") {
        banner.style.display = "none";
        return;
    }
    banner.style.display = "block";
    document.getElementById("banner-text").textContent = progressing.message || "Update in progress";
    const match = /\((\d+)% complete\)/.exec(progressing.message || "");
    document.getElementById("banner-bar").style.width = (match ? match[1] : 0) + "%";
}

function renderNodes(nodes, usageMap) {
    const tbody = document.querySelector("#nodes-table tbody");
    tbody.innerHTML = "";
    if (nodes.length === 0) {
        sectionEmpty("#nodes-table tbody", 7, "No nodes found");
        return;
    }

    nodes.forEach(function (node) {
        const name = node.metadata.name;
        const conditions = node.status.conditions || [];
        const readyCond = conditions.find(function (c) { return c.type === "Ready"; });
        const isReady = readyCond && readyCond.status === "True";
        const isSchedDisabled = !!node.spec.unschedulable;

        let badgeClass = "ready", badgeText = "Ready";
        if (!isReady) { badgeClass = "notready"; badgeText = "NotReady"; }
        else if (isSchedDisabled) { badgeClass = "schedulingdisabled"; badgeText = "SchedulingDisabled"; }

        const roles = Object.keys(node.metadata.labels || {})
            .filter(function (l) { return l.indexOf("node-role.kubernetes.io/") === 0; })
            .map(function (l) { return l.replace("node-role.kubernetes.io/", ""); })
            .join(", ") || "-";

        const usage = usageMap[name];
        let usageCell = '<span class="usage-none">no metrics</span>';
        if (usage) {
            usageCell =
                '<div class="usage-row"><span class="usage-label">CPU</span>' +
                '<div class="bar-track"><div class="bar-fill ' + pctColor(usage.cpuPct) + '" data-pct="' + usage.cpuPct + '"></div></div>' +
                '<span class="usage-pct">' + usage.cpuPct + "%</span></div>" +
                '<div class="usage-row"><span class="usage-label">Mem</span>' +
                '<div class="bar-track"><div class="bar-fill ' + pctColor(usage.memPct) + '" data-pct="' + usage.memPct + '"></div></div>' +
                '<span class="usage-pct">' + usage.memPct + "%</span></div>";
        }

        const actionLabel = isSchedDisabled ? "Uncordon" : "Cordon";
        const actionClass = isSchedDisabled ? "" : "danger";

        const tr = document.createElement("tr");
        tr.innerHTML =
            "<td>" + name + "</td>" +
            "<td>" + roles + "</td>" +
            '<td><span class="badge ' + badgeClass + '">' + badgeText + "</span></td>" +
            "<td>" + (node.status.nodeInfo.kubeletVersion || "-") + "</td>" +
            "<td>" + ageFromTimestamp(node.metadata.creationTimestamp) + "</td>" +
            '<td class="usage-cell">' + usageCell + "</td>" +
            '<td><button class="small ' + actionClass + '" data-node="' + name + '" data-action="' +
            (isSchedDisabled ? "uncordon" : "cordon") + '">' + actionLabel + "</button></td>";
        tbody.appendChild(tr);
    });

    applyBarWidths(tbody);

    tbody.querySelectorAll("button[data-action]").forEach(function (btn) {
        btn.addEventListener("click", function () {
            const node = btn.getAttribute("data-node");
            const action = btn.getAttribute("data-action");
            if (!confirmAction(action[0].toUpperCase() + action.slice(1) + " node " + node + "?")) return;
            btn.disabled = true;
            runOc(["adm", action, node], false).then(function () {
                loadClusterAndNodes();
            }).catch(function (err) {
                alert("Failed: " + (err.message || err));
                btn.disabled = false;
            });
        });
    });
}

function renderNodeStorage(nodes) {
    const tbody = document.querySelector("#node-storage-table tbody");
    const rows = [];
    nodes.forEach(function (node) {
        const annotations = node.metadata.annotations || {};
        const capKey = Object.keys(annotations).find(function (k) { return k.indexOf("capacity.topolvm.io/") === 0; });
        if (capKey) {
            const bytes = parseInt(annotations[capKey], 10);
            if (!isNaN(bytes)) {
                const gb = (bytes / 1e9).toFixed(0);
                rows.push("<tr><td>" + node.metadata.name + "</td><td>" + gb + " GB</td></tr>");
            }
        }
    });
    tbody.innerHTML = rows.length ? rows.join("") :
        '<tr><td colspan="2" class="section-empty">No topolvm capacity annotations found</td></tr>';
}

/* ---- operators ---- */

function loadOperators() {
    return runOc(["get", "co"], true).then(function (list) {
        const operators = list.items;
        const degradedCount = operators.filter(function (op) {
            const deg = (op.status.conditions || []).find(function (c) { return c.type === "Degraded"; });
            return deg && deg.status === "True";
        }).length;
        setCard("card-operators", degradedCount, degradedCount === 0 ? "ok" : "bad");
        healthState.degradedOps = degradedCount;
        renderOperators(operators);
    }).catch(function (err) {
        setCard("card-operators", "?", "bad");
        sectionError("#operators-table tbody", 5, "Failed to load operators: " + (err.message || err));
    });
}

function renderOperators(operators) {
    const tbody = document.querySelector("#operators-table tbody");
    const needsAttention = operators.filter(function (op) {
        const conds = op.status.conditions || [];
        const get = function (t) {
            const c = conds.find(function (c) { return c.type === t; });
            return c ? c.status : "Unknown";
        };
        return get("Available") !== "True" || get("Progressing") === "True" || get("Degraded") === "True";
    });

    if (needsAttention.length === 0) {
        sectionEmpty("#operators-table tbody", 5, "All operators healthy");
        return;
    }

    tbody.innerHTML = needsAttention.map(function (op) {
        const conds = op.status.conditions || [];
        const get = function (t) {
            const c = conds.find(function (c) { return c.type === t; });
            return c ? { status: c.status, message: c.message || "" } : { status: "?", message: "" };
        };
        const avail = get("Available"), prog = get("Progressing"), deg = get("Degraded");
        const message = deg.message || prog.message || avail.message || "";
        return "<tr><td>" + op.metadata.name + "</td><td>" + avail.status + "</td><td>" + prog.status +
            "</td><td>" + deg.status + "</td><td>" + message.substring(0, 120) + "</td></tr>";
    }).join("");
}

/* ---- firing alerts ---- */

function loadAlerts() {
    return runOc(["get", "pods", "-n", PROMETHEUS_NAMESPACE, "-l", PROMETHEUS_LABEL,
        "-o", "jsonpath={.items[0].metadata.name}"], false)
        .then(function (podName) {
            if (!podName) throw new Error("No Prometheus pod found with label " + PROMETHEUS_LABEL);
            return runOc(["exec", "-n", PROMETHEUS_NAMESPACE, "-c", "prometheus", podName, "--",
                "curl", "-s", "--max-time", "5",
                "http://localhost:9090/api/v1/alerts?state=firing"], false);
        })
        .then(function (raw) {
            const parsed = JSON.parse(raw);
            const arr = (parsed.data && parsed.data.alerts) || (Array.isArray(parsed.data) ? parsed.data : []);
            const alerts = arr.filter(function (a) {
                return a.labels && a.labels.alertname !== "Watchdog";
            });
            setCard("card-alerts", alerts.length, alerts.length === 0 ? "ok" : "warn");
            healthState.firingAlerts = alerts.length;
            renderAlerts(alerts);
        }).catch(function (err) {
            setCard("card-alerts", "?", "");
            sectionError("#alerts-table tbody", 4, "Prometheus unavailable: " + (err.message || err));
        });
}

function renderAlerts(alerts) {
    if (alerts.length === 0) {
        sectionEmpty("#alerts-table tbody", 4, "No alerts firing");
        return;
    }
    const tbody = document.querySelector("#alerts-table tbody");
    tbody.innerHTML = alerts.map(function (a) {
        const severity = a.labels.severity || "info";
        const summary = (a.annotations && (a.annotations.summary || a.annotations.description)) || "-";
        return "<tr><td>" + a.labels.alertname + '</td><td><span class="badge ' + severity + '">' + severity +
            "</span></td><td>" + (a.labels.namespace || "-") + "</td><td>" + summary.substring(0, 140) + "</td></tr>";
    }).join("");
}

/* ---- certificate signing requests ---- */

function loadCsrs() {
    return runOc(["get", "csr"], true).then(function (list) {
        const items = list.items;
        const pending = items.filter(function (c) { return !c.status || Object.keys(c.status).length === 0; });
        setCard("card-csr", pending.length, pending.length === 0 ? "ok" : "warn");
        healthState.pendingCsrs = pending.length;
        renderCsrs(items, pending);
    }).catch(function (err) {
        setCard("card-csr", "?", "");
        sectionError("#csr-table tbody", 5, "Failed to load CSRs: " + (err.message || err));
        document.getElementById("approve-all-btn").style.display = "none";
    });
}

function renderCsrs(items, pending) {
    const tbody = document.querySelector("#csr-table tbody");
    const approveAllBtn = document.getElementById("approve-all-btn");

    if (pending.length === 0) {
        approveAllBtn.style.display = "none";
    } else {
        approveAllBtn.style.display = "inline-block";
        approveAllBtn.onclick = function () {
            if (!confirmAction("Approve all " + pending.length + " pending CSRs?")) return;
            approveAllBtn.disabled = true;
            const names = pending.map(function (c) { return c.metadata.name; });
            runOc(["adm", "certificate", "approve"].concat(names), false).then(function () {
                loadCsrs();
            }).catch(function (err) {
                alert("Failed: " + (err.message || err));
                approveAllBtn.disabled = false;
            });
        };
    }

    if (items.length === 0) {
        sectionEmpty("#csr-table tbody", 5, "No certificate requests");
        return;
    }

    const sorted = items.slice().sort(function (a, b) {
        const aPending = !a.status || Object.keys(a.status).length === 0;
        const bPending = !b.status || Object.keys(b.status).length === 0;
        return (bPending ? 1 : 0) - (aPending ? 1 : 0);
    }).slice(0, 25);

    tbody.innerHTML = "";
    sorted.forEach(function (csr) {
        const isPending = !csr.status || Object.keys(csr.status).length === 0;
        const requestor = csr.spec.username || "-";
        const tr = document.createElement("tr");
        tr.innerHTML =
            "<td>" + csr.metadata.name + "</td>" +
            "<td>" + requestor + "</td>" +
            "<td>" + ageFromTimestamp(csr.metadata.creationTimestamp) + "</td>" +
            '<td><span class="badge ' + (isPending ? "pending" : "ok") + '">' + (isPending ? "Pending" : "Approved") + "</span></td>" +
            "<td>" + (isPending ? '<button class="small" data-csr="' + csr.metadata.name + '">Approve</button>' : "-") + "</td>";
        tbody.appendChild(tr);
    });

    tbody.querySelectorAll("button[data-csr]").forEach(function (btn) {
        btn.addEventListener("click", function () {
            const name = btn.getAttribute("data-csr");
            if (!confirmAction("Approve CSR " + name + "?")) return;
            btn.disabled = true;
            runOc(["adm", "certificate", "approve", name], false).then(function () {
                loadCsrs();
            }).catch(function (err) {
                alert("Failed: " + (err.message || err));
                btn.disabled = false;
            });
        });
    });
}

/* ---- storage classes ---- */

function loadStorage() {
    return Promise.all([
        runOc(["get", "sc"], true),
        runOc(["get", "pvc", "-A"], true)
    ]).then(function (results) {
        const scList = results[0], pvcList = results[1];

        const bound = pvcList.items.filter(function (p) { return p.status.phase === "Bound"; }).length;
        setCard("card-pvc", bound + " / " + pvcList.items.length,
            bound === pvcList.items.length ? "ok" : "warn");

        const tbody = document.querySelector("#storageclass-table tbody");
        if (scList.items.length === 0) {
            sectionEmpty("#storageclass-table tbody", 3, "No storage classes");
            return;
        }
        tbody.innerHTML = scList.items.map(function (sc) {
            const isDefault = (sc.metadata.annotations || {})["storageclass.kubernetes.io/is-default-class"] === "true";
            return "<tr><td>" + sc.metadata.name + "</td><td>" + sc.provisioner + "</td><td>" +
                (isDefault ? '<span class="badge ok">Default</span>' : "-") + "</td></tr>";
        }).join("");
    }).catch(function (err) {
        setCard("card-pvc", "?", "");
        sectionError("#storageclass-table tbody", 3, "Failed to load storage: " + (err.message || err));
    });
}

/* ---- OpenShift Lightspeed ---- */

function loadLightspeed() {
    const box = document.getElementById("lightspeed-box");

    return Promise.all([
        runOc(["get", "olsconfigs.ols.openshift.io", "cluster"], true)
            .catch(function () { return null; }),
        runOc(["get", "pods", "-n", LIGHTSPEED_NAMESPACE], true)
            .catch(function () { return null; }),
        runCmd(["oc", "adm", "top", "pod", "-n", LIGHTSPEED_NAMESPACE, "--no-headers"])
            .catch(function () { return null; })
    ]).then(function (results) {
        const cfg = results[0], podList = results[1], topRaw = results[2];

        if (!cfg && (!podList || !podList.items || podList.items.length === 0)) {
            markPanelUnavailable("lightspeed");
            return;
        }
        markPanelAvailable("lightspeed");

        const pods = (podList && podList.items) || [];
        const running = pods.filter(function (p) { return p.status.phase === "Running"; });
        const appPod = running.find(function (p) {
            return (p.metadata.name || "").indexOf("lightspeed-app-server") === 0;
        }) || running[0];

        let statusBadge;
        if (appPod) {
            statusBadge = '<span class="badge ok">Running</span>';
        } else if (pods.length > 0) {
            statusBadge = '<span class="badge warn">' + (pods[0].status.phase || "Unknown") + "</span>";
        } else {
            statusBadge = '<span class="badge bad">Not running</span>';
        }

        let model = "-", providerName = "-", providerType = "-";
        if (cfg && cfg.spec) {
            const ols = cfg.spec.ols || {};
            model = ols.defaultModel || "-";
            providerName = ols.defaultProvider || "-";
            const providers = (cfg.spec.llm && cfg.spec.llm.providers) || [];
            const match = providers.find(function (p) { return p.name === providerName; });
            if (match && match.type) providerType = match.type;
        }

        let usageRow = "";
        if (topRaw && appPod) {
            const line = topRaw.split("\n").find(function (l) {
                return l.trim().indexOf(appPod.metadata.name) === 0;
            });
            if (line) {
                const parts = line.trim().split(/\s+/);
                if (parts.length >= 3) {
                    usageRow = '<div class="info-row"><span class="k">Pod usage</span><span class="v">' +
                        parts[1] + " CPU / " + parts[2] + "</span></div>";
                }
            }
        }

        box.innerHTML =
            '<div class="info-title">OpenShift Lightspeed ' + statusBadge + "</div>" +
            '<div class="info-row"><span class="k">Model</span><span class="v">' + model + "</span></div>" +
            '<div class="info-row"><span class="k">Provider</span><span class="v">' +
                providerName + (providerType !== "-" ? ' <span class="badge info">' + providerType + "</span>" : "") +
            "</span></div>" +
            (appPod ? '<div class="info-row"><span class="k">Pod</span><span class="v">' + appPod.metadata.name + "</span></div>" : "") +
            usageRow;
    }).catch(function (err) {
        box.innerHTML = '<div class="info-title">OpenShift Lightspeed <span class="badge bad">Error</span></div>' +
            '<div class="section-error">' + (err.message || err) + "</div>";
    });
}

/* ---- Tailscale ---- */

function loadTailscale() {
    const box = document.getElementById("tailscale-box");

    return Promise.all([
        runCmd(["tailscale", "status", "--json"]).catch(function () { return null; }),
        runRoot(["iptables", "-t", "nat", "-L", "POSTROUTING", "-n"]).catch(function () { return null; }),
        runCmd(["ip", "rule", "list"]).catch(function () { return null; })
    ]).then(function (results) {
        const statusRaw = results[0], natRaw = results[1], ipRuleRaw = results[2];

        if (!statusRaw) {
            markPanelUnavailable("tailscale");
            return;
        }
        markPanelAvailable("tailscale");

        const status = JSON.parse(statusRaw);
        const self = status.Self || {};
        const routes = self.PrimaryRoutes || [];
        const masqOk = !!(natRaw && natRaw.indexOf("100.64.0.0/10") !== -1);
        const ipRuleOk = !!(ipRuleRaw && ipRuleRaw.indexOf("100.64.0.0/10") !== -1);

        box.innerHTML =
            '<div class="info-title">Tailscale <span class="badge ' + (self.Online !== false ? "ok" : "bad") + '">' +
            (self.Online !== false ? "Connected" : "Offline") + "</span></div>" +
            '<div class="info-row"><span class="k">Hostname</span><span class="v">' + (self.HostName || "-") + '</span></div>' +
            '<div class="info-row"><span class="k">Advertised subnet routes</span><span class="v">' +
                (routes.length > 0 ? routes.join(", ") : "None") + "</span></div>" +
            '<div class="info-row"><span class="k">Masquerade rule present</span><span class="v badge ' +
            (masqOk ? "ok" : (natRaw === null ? "warn" : "bad")) + '">' +
            (natRaw === null ? "Unknown (no root)" : (masqOk ? "Yes" : "No")) + "</span></div>" +
            '<div class="info-row"><span class="k">Return route present</span><span class="v badge ' +
            (ipRuleOk ? "ok" : "bad") + '">' + (ipRuleOk ? "Yes" : "No") + "</span></div>";
    }).catch(function (err) {
        box.innerHTML = '<div class="info-title">Tailscale <span class="badge bad">Error</span></div>' +
            '<div class="section-error">' + (err.message || err) + "</div>";
    });
}

/* ---- console link ---- */

function loadConsoleLink() {
    return runCmd(["oc", "whoami", "--show-console"]).then(function (url) {
        const link = document.getElementById("console-link");
        link.href = url;
        link.style.display = "inline-block";
    }).catch(function () {
        document.getElementById("console-link").style.display = "none";
    });
}

/* ---- cluster health hero ---- */

function renderHealth() {
    const hero = document.getElementById("health-hero");
    const title = document.getElementById("health-title");
    const sub = document.getElementById("health-sub");
    if (!hero) return;

    if (healthState.nodesReady === null && healthState.degradedOps === null) {
        hero.className = "health-hero";
        title.textContent = "Cluster health unknown";
        sub.textContent = "Couldn't read cluster state — check the sections below.";
        return;
    }

    const issues = [];

    if (healthState.degradedOps !== null && healthState.degradedOps > 0) {
        issues.push(healthState.degradedOps + " degraded operator" +
            (healthState.degradedOps === 1 ? "" : "s"));
    }
    if (healthState.nodesReady !== null && healthState.nodesTotal !== null &&
        healthState.nodesReady < healthState.nodesTotal) {
        const notReady = healthState.nodesTotal - healthState.nodesReady;
        issues.push(notReady + " node" + (notReady === 1 ? "" : "s") + " not ready");
    }

    if (issues.length === 0) {
        hero.className = "health-hero ok";
        title.textContent = "Cluster healthy";
        sub.textContent =
            healthState.nodesReady + " / " + healthState.nodesTotal + " nodes ready · " +
            "no degraded operators";
    } else {
        hero.className = "health-hero bad";
        title.textContent = "Cluster needs attention";
        sub.textContent = issues.join(" · ");
    }
}

/* ---- orchestration ---- */

function refresh() {
    /* blocked cluster: keep the error visible, never start a refresh cycle */
    if (OC_BLOCKED) { failCluster(CLUSTER_ERROR); return; }
    if (!OC_READY || PAUSED) return;
    document.getElementById("error-box").style.display = "none";
    document.getElementById("status-msg").textContent = "Refreshing...";
    lastRefreshStart = Date.now();

    healthState = {
        nodesReady: null,
        nodesTotal: null,
        degradedOps: null,
        pendingCsrs: null,
        firingAlerts: null
    };

    Promise.allSettled([
        loadClusterAndNodes(),
        loadOperators(),
        loadAlerts(),
        loadCsrs(),
        loadStorage(),
        loadLightspeed(),
        HOST_PANELS ? loadTailscale() : Promise.resolve(markPanelUnavailable("tailscale")),
        loadConsoleLink()
    ]).then(function () {
        renderHealth();
        lastUpdated = new Date();
        tickClock();
        document.getElementById("status-msg").textContent =
            "Last updated " + new Date().toLocaleTimeString();
    }).catch(function (err) {
        var sm = document.getElementById("status-msg");
        if (sm) { sm.style.color = "#c62828"; sm.textContent = "refresh() failed: " + (err.message || err); }
    });
}

document.addEventListener("DOMContentLoaded", function () {
    var btn = document.getElementById("refresh-btn");
    /* manual refresh restarts the interval so the countdown stays truthful */
    if (btn) btn.addEventListener("click", function () {
        if (refreshTimer) { stopRefreshing(); startRefreshing(); } else refresh();
    });

    setupPanelMenu();
    loadVersion();

    CLUSTER_NAME = requestedCluster();
    if (CLUSTER_NAME) {
        document.title = CLUSTER_NAME + " - OpenShift Cluster";
        document.getElementById("cluster-name").textContent = CLUSTER_NAME + " · Loading...";
    }

    /* Config first (it holds the cluster list), then pick the kubeconfig.
       No ?cluster= keeps the original discovery chain unchanged. */
    loadConfig().then(function () {
        return CLUSTER_NAME ? resolveCluster(CLUSTER_NAME) : findKubeconfig();
    }).then(function (env) {
        OC_ENV = env;
        if (OC_BLOCKED) return;
        OC_READY = true;
        if (IN_SHELL) {
            /* ask the shell whether this tab may run; it answers resume or pause */
            window.parent.postMessage({ type: "oco-ready" }, window.location.origin);
            return;
        }
        startRefreshing();
    });
});

function startRefreshing() {
    if (OC_BLOCKED || !OC_READY || PAUSED || refreshTimer) return;
    refresh();
    refreshTimer = window.setInterval(refresh, AUTO_REFRESH_MS);
    tickClock();
}

function stopRefreshing() {
    if (refreshTimer) { window.clearInterval(refreshTimer); refreshTimer = null; }
    tickClock();
}

/* pause/resume from shell.js; only trust our own parent on our own origin */
window.addEventListener("message", function (e) {
    if (!IN_SHELL || e.source !== window.parent || e.origin !== window.location.origin) return;
    if (!e.data) return;
    if (e.data.type === "oco-pause") {
        PAUSED = true;
        stopRefreshing();
    } else if (e.data.type === "oco-resume") {
        PAUSED = false;
        startRefreshing();
    }
});

document.addEventListener("visibilitychange", function () {
    /* a hidden tab stays paused even when the browser tab regains focus */
    if (OC_BLOCKED || !OC_READY || PAUSED) return;
    if (document.hidden) stopRefreshing();
    else startRefreshing();
});

window.addEventListener("beforeunload", function () {
    if (refreshTimer) window.clearInterval(refreshTimer);
});
