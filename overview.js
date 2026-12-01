"use strict";

/* Overview tab (overview.html, loaded by shell.js): one read-only card per
   cluster. Isolation: fetchCluster(c) builds its own KUBECONFIG env from that
   cluster's entry and returns a result object that is only ever rendered into
   that cluster's card. There is no shared OC_ENV here, and no write actions. */

const PROMETHEUS_NAMESPACE = "openshift-monitoring";
const PROMETHEUS_LABEL = "app.kubernetes.io/name=prometheus";
const REQ_TIMEOUT = "--request-timeout=10s";

const PARAMS = new URLSearchParams(window.location.search);
const IN_SHELL = PARAMS.get("shell") === "1" && window.parent !== window;

let clusters = [];
let results = {};       /* name -> last result */
let inflight = {};      /* name -> true while fetching */
let intervalMs = 60000;
let timer = null;
let paused = IN_SHELL;  /* in the shell, wait for resume like the cluster tabs */

function $(id) { return document.getElementById(id); }

function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
        return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
}

function errText(err) {
    return (err && err.message ? err.message : String(err)).split("\n")[0].slice(0, 200);
}

/* ---- data (per cluster, env built locally) ---- */

function fetchCluster(c) {
    var env = ["KUBECONFIG=" + c.kubeconfig];
    function oc(args, json) {
        return cockpit.spawn(["oc"].concat(args, [REQ_TIMEOUT], json ? ["-o", "json"] : []),
            { err: "message", environ: env })
            .then(function (out) { return json ? JSON.parse(out) : out.trim(); });
    }
    function alerts() {
        return oc(["get", "pods", "-n", PROMETHEUS_NAMESPACE, "-l", PROMETHEUS_LABEL,
            "-o", "jsonpath={.items[0].metadata.name}"], false).then(function (pod) {
            if (!pod) throw new Error("no Prometheus pod");
            return oc(["exec", "-n", PROMETHEUS_NAMESPACE, "-c", "prometheus", pod, "--",
                "curl", "-s", "--max-time", "5", "http://localhost:9090/api/v1/alerts?state=firing"], false);
        }).then(function (raw) {
            var p = JSON.parse(raw);
            var arr = ((p.data && p.data.alerts) || []).filter(function (a) {
                return a.labels && a.labels.alertname !== "Watchdog";
            });
            return {
                critical: arr.filter(function (a) { return a.labels.severity === "critical"; }).length,
                warning: arr.filter(function (a) { return a.labels.severity === "warning"; }).length,
                total: arr.length
            };
        });
    }

    var r = { name: c.name, checked: new Date(), error: null };
    if (typeof c.kubeconfig !== "string" || c.kubeconfig.charAt(0) !== "/") {
        r.error = "No absolute kubeconfig path in config.json";
        return Promise.resolve(r);
    }

    /* cluster version first: if it fails the cluster is unreachable, skip the rest */
    return oc(["get", "clusterversion", "version"], true).then(function (cv) {
        r.clusterID = cv.spec.clusterID || "";
        r.version = cv.status && cv.status.desired ? cv.status.desired.version : "?";
        var prog = (cv.status.conditions || []).find(function (x) { return x.type === "Progressing"; });
        r.updating = !!(prog && prog.status === "True" && cv.status.history &&
            cv.status.history[0] && cv.status.history[0].state === "Partial");
        r.updateMsg = r.updating && prog.message ? prog.message : "";

        return Promise.allSettled([
            oc(["get", "nodes"], true),
            oc(["get", "clusteroperators"], true),
            oc(["get", "csr"], true),
            alerts()
        ]);
    }).then(function (s) {
        if (s[0].status === "fulfilled") {
            r.nodes = s[0].value.items.map(function (n) {
                var ready = (n.status.conditions || []).find(function (x) { return x.type === "Ready"; });
                var roles = Object.keys(n.metadata.labels || {})
                    .filter(function (k) { return k.indexOf("node-role.kubernetes.io/") === 0; })
                    .map(function (k) { return k.split("/")[1]; });
                return {
                    name: n.metadata.name,
                    ready: !!(ready && ready.status === "True"),
                    cordoned: !!n.spec.unschedulable,
                    roles: roles.join(",")
                };
            });
        }
        if (s[1].status === "fulfilled") {
            r.degraded = s[1].value.items.filter(function (op) {
                var d = (op.status.conditions || []).find(function (x) { return x.type === "Degraded"; });
                return d && d.status === "True";
            }).map(function (op) { return op.metadata.name; });
        }
        if (s[2].status === "fulfilled") {
            r.pendingCsrs = s[2].value.items.filter(function (x) {
                return !x.status || Object.keys(x.status).length === 0;
            }).length;
        }
        r.alerts = s[3].status === "fulfilled" ? s[3].value : null;
        return r;
    }).catch(function (err) {
        r.error = errText(err);
        return r;
    });
}

/* Same rules as the cluster tab's hero, plus warnings for the extra signals. */
function health(r) {
    if (r.error) return { state: "bad", title: "Unreachable", issues: [r.error] };
    var bad = [], warn = [];
    if (r.nodes) {
        var notReady = r.nodes.filter(function (n) { return !n.ready; }).length;
        if (notReady) bad.push(notReady + " node" + (notReady === 1 ? "" : "s") + " not ready");
        var cordoned = r.nodes.filter(function (n) { return n.cordoned; }).length;
        if (cordoned) warn.push(cordoned + " cordoned");
    } else bad.push("nodes unknown");
    if (r.degraded && r.degraded.length) bad.push(r.degraded.length + " degraded operator" + (r.degraded.length === 1 ? "" : "s"));
    if (r.alerts && r.alerts.critical) bad.push(r.alerts.critical + " critical alert" + (r.alerts.critical === 1 ? "" : "s"));
    if (r.alerts && r.alerts.warning) warn.push(r.alerts.warning + " warning alert" + (r.alerts.warning === 1 ? "" : "s"));
    if (r.pendingCsrs) warn.push(r.pendingCsrs + " pending CSR" + (r.pendingCsrs === 1 ? "" : "s"));
    if (r.updating) warn.push("update in progress");
    if (bad.length) return { state: "bad", title: "Needs attention", issues: bad.concat(warn) };
    if (warn.length) return { state: "warn", title: "Healthy with warnings", issues: warn };
    return { state: "ok", title: "Healthy", issues: [] };
}

/* ---- render ---- */

function buildCards() {
    var root = $("ov-cards");
    root.innerHTML = "";
    clusters.forEach(function (c) {
        var card = document.createElement("section");
        card.className = "ov-card";
        card.setAttribute("data-cluster", c.name);
        card.innerHTML = '<div class="health-hero"><span class="health-dot"></span><div>' +
            '<div class="health-title">' + esc(c.name) + " · checking...</div>" +
            '<div class="health-sub"></div></div></div>';
        card.addEventListener("click", function (e) {
            if (IN_SHELL) window.parent.postMessage({ type: "oco-open-tab", name: c.name }, window.location.origin);
        });
        root.appendChild(card);
    });
}

function cardFor(name) {
    var found = null;
    document.querySelectorAll(".ov-card").forEach(function (el) {
        if (el.getAttribute("data-cluster") === name) found = el;
    });
    return found;
}

function renderCard(r) {
    var card = cardFor(r.name);
    if (!card) return;
    var h = health(r);
    var html = '<div class="health-hero ' + h.state + '"><span class="health-dot"></span><div>' +
        '<div class="health-title">' + esc(r.name) + " · " + esc(h.title) + "</div>" +
        '<div class="health-sub">' + esc(h.issues.join(" · ") || "All nodes ready · no degraded operators") + "</div>" +
        "</div></div>";
    if (!r.error) {
        var ready = r.nodes ? r.nodes.filter(function (n) { return n.ready; }).length : "?";
        var total = r.nodes ? r.nodes.length : "?";
        html += '<div class="ov-stats">' +
            stat("Version", r.version + (r.updating ? " (updating)" : "")) +
            stat("Nodes", ready + " / " + total) +
            stat("Degraded ops", r.degraded ? r.degraded.length : "?") +
            stat("Alerts crit/warn", r.alerts ? r.alerts.critical + " / " + r.alerts.warning : "?") +
            stat("Pending CSRs", r.pendingCsrs === undefined ? "?" : r.pendingCsrs) +
            "</div>";
        if (r.updateMsg) html += '<div class="hint">' + esc(r.updateMsg) + "</div>";
        if (r.nodes) {
            html += '<div class="ov-chips">' + r.nodes.map(function (n) {
                var cls = !n.ready ? "notready" : n.cordoned ? "schedulingdisabled" : "ready";
                var label = !n.ready ? "NotReady" : n.cordoned ? "Cordoned" : "Ready";
                return '<span class="badge ' + cls + '" title="' + esc(n.name + " · " + (n.roles || "no role") + " · " + label) + '">' +
                    esc(n.name) + "</span>";
            }).join("") + "</div>";
        }
        if (r.degraded && r.degraded.length) html += '<div class="hint">Degraded: ' + esc(r.degraded.join(", ")) + "</div>";
    }
    html += '<div class="hint ov-meta">' + (r.clusterID ? "Cluster ID " + esc(r.clusterID) + " · " : "") +
        "checked " + r.checked.toLocaleTimeString() + "</div>";
    card.className = "ov-card " + h.state;
    card.innerHTML = html;
}

function stat(label, value) {
    return '<div class="ov-stat"><div class="label">' + esc(label) + '</div><div class="value">' + esc(value) + "</div></div>";
}

/* ---- refresh loop ---- */

function refreshAll() {
    if (paused) return;
    clusters.forEach(function (c) {
        if (inflight[c.name]) return;
        inflight[c.name] = true;
        fetchCluster(c).then(function (r) {
            results[c.name] = r;
            renderCard(r);
        }).then(function () { inflight[c.name] = false; updateSub(); });
    });
}

function updateSub() {
    var n = Object.keys(results).length;
    $("ov-sub").textContent = clusters.length + " cluster" + (clusters.length === 1 ? "" : "s") +
        " · refreshes every " + Math.round(intervalMs / 1000) + "s while this tab is open" +
        (n ? " · last update " + new Date().toLocaleTimeString() : "");
}

function start() {
    if (paused || timer) return;
    refreshAll();
    timer = window.setInterval(refreshAll, intervalMs);
}

function stop() {
    if (timer) { window.clearInterval(timer); timer = null; }
}

window.addEventListener("message", function (e) {
    if (!IN_SHELL || e.source !== window.parent || e.origin !== window.location.origin || !e.data) return;
    if (e.data.type === "oco-pause") { paused = true; stop(); }
    else if (e.data.type === "oco-resume") { paused = false; start(); }
});

/* ---- export ---- */

function csvCell(v) {
    var s = v === undefined || v === null ? "" : String(v);
    if (/^[=+\-@]/.test(s)) s = "'" + s;   /* stop spreadsheet formula injection */
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function exportCsv() {
    var head = ["cluster", "status", "issues", "version", "updating", "cluster_id", "nodes_ready", "nodes_total",
        "not_ready_nodes", "cordoned_nodes", "degraded_operators", "critical_alerts", "warning_alerts",
        "pending_csrs", "checked"];
    var rows = clusters.map(function (c) {
        var r = results[c.name] || { name: c.name, error: "not checked yet", checked: null };
        var h = health(r);
        var nodes = r.nodes || [];
        return [c.name, h.state, h.issues.join("; "), r.version, r.updating ? "yes" : "no", r.clusterID,
            r.nodes ? nodes.filter(function (n) { return n.ready; }).length : "",
            r.nodes ? nodes.length : "",
            nodes.filter(function (n) { return !n.ready; }).map(function (n) { return n.name; }).join(" "),
            nodes.filter(function (n) { return n.cordoned; }).map(function (n) { return n.name; }).join(" "),
            (r.degraded || []).join(" "),
            r.alerts ? r.alerts.critical : "", r.alerts ? r.alerts.warning : "",
            r.pendingCsrs, r.checked ? r.checked.toISOString() : ""];
    });
    var csv = [head].concat(rows).map(function (row) { return row.map(csvCell).join(","); }).join("\n") + "\n";
    var a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
    a.download = "openshift-clusters-" + new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-") + ".csv";
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(function () { URL.revokeObjectURL(a.href); }, 5000);
}

/* ---- start ---- */

document.addEventListener("DOMContentLoaded", function () {
    $("ov-refresh-btn").addEventListener("click", function () {
        var was = paused; paused = false; refreshAll(); paused = was;
    });
    $("ov-csv-btn").addEventListener("click", exportCsv);
    $("ov-pdf-btn").addEventListener("click", function () { window.print(); });

    cockpit.user().then(function (u) {
        return cockpit.file(u.home + "/.config/cockpit-openshift-overview/config.json").read();
    }).then(function (raw) {
        var cfg = raw ? JSON.parse(raw) || {} : {};
        clusters = (Array.isArray(cfg.clusters) ? cfg.clusters : []).filter(function (c) {
            return c && typeof c.name === "string" && c.name.trim();
        });
        if (typeof cfg.overviewSeconds === "number" && cfg.overviewSeconds >= 15 && cfg.overviewSeconds <= 3600) {
            intervalMs = Math.round(cfg.overviewSeconds) * 1000;
        }
        buildCards();
        updateSub();
        if (IN_SHELL) window.parent.postMessage({ type: "oco-ready" }, window.location.origin);
        else { paused = false; start(); }
    }).catch(function (err) {
        $("ov-sub").textContent = "Cannot read config.json: " + errText(err);
    });
});
