"use strict";

/* Overview tab (overview.html, loaded by shell.js): one read-only card per
   cluster. Isolation: fetchCluster(c) builds its own KUBECONFIG env from that
   cluster's entry and returns a result object that is only ever rendered into
   that cluster's card. There is no shared OC_ENV here, and no write actions. */

const PROMETHEUS_NAMESPACE = "openshift-monitoring";
const PROMETHEUS_LABEL = "app.kubernetes.io/name=prometheus";
const REQ_TIMEOUT = "--request-timeout=10s";
const VIEW_KEY = "oco-overview-view";

const PARAMS = new URLSearchParams(window.location.search);
const IN_SHELL = PARAMS.get("shell") === "1" && window.parent !== window;

let clusters = [];
let results = {};       /* name -> last result */
let inflight = {};      /* name -> true while fetching */
let intervalMs = 60000;
let timer = null;
let paused = IN_SHELL;  /* in the shell, wait for resume like the cluster tabs */
let lastRefreshStart = null;
let lastUpdated = null;

/* display only; never triggers a refresh */
function tickClock() {
    var el = $("refresh-clock");
    if (!el) return;
    var parts = [];
    if (lastUpdated) parts.push("Updated " + lastUpdated.toLocaleTimeString());
    if (timer && lastRefreshStart) {
        parts.push("next refresh in " + Math.max(0, Math.ceil((lastRefreshStart + intervalMs - Date.now()) / 1000)) + "s");
    } else if (clusters.length) {
        parts.push("auto-refresh paused");
    }
    el.textContent = parts.join(" · ");
}
window.setInterval(tickClock, 1000);

function $(id) { return document.getElementById(id); }

function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
        return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
}

/* oc prints klog lines ("E1201 15:54:56.08 ... memcache.go:265] ...") before the
   real error. Keep the last line that is not klog noise. */
function errText(err) {
    var lines = (err && err.message ? err.message : String(err)).split("\n")
        .map(function (l) { return l.trim(); }).filter(Boolean);
    var real = lines.filter(function (l) { return !/^[EWIF]\d{4} \d\d:\d\d:\d\d/.test(l); });
    return (real.length ? real[real.length - 1] : lines[lines.length - 1] || "error").slice(0, 200);
}

function plural(n, word) { return n + " " + word + (n === 1 ? "" : "s"); }

/* "250m" -> 0.25 cores; "4" -> 4 */
function cpuCores(v) {
    if (!v) return 0;
    v = String(v);
    return /m$/.test(v) ? parseFloat(v) / 1000 : parseFloat(v);
}

/* "16Gi" / "1234Mi" / "1024Ki" / bytes -> bytes */
function memBytes(v) {
    if (!v) return 0;
    var m = String(v).match(/^([\d.]+)(Ki|Mi|Gi|Ti|K|M|G|T)?$/);
    if (!m) return 0;
    var mult = { Ki: 1024, Mi: 1048576, Gi: 1073741824, Ti: 1099511627776, K: 1e3, M: 1e6, G: 1e9, T: 1e12 };
    return parseFloat(m[1]) * (m[2] ? mult[m[2]] : 1);
}

/* ---- data (per cluster, env built locally) ---- */

function fetchCluster(c) {
    var env = ["KUBECONFIG=" + c.kubeconfig];
    /* the timeout goes before args: after "--" it would be handed to the exec'd command */
    function oc(args, json) {
        return cockpit.spawn(["oc", REQ_TIMEOUT].concat(args, json ? ["-o", "json"] : []),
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
            function sev(s) { return arr.filter(function (a) { return a.labels.severity === s; }); }
            var crit = sev("critical"), warn = sev("warning");
            return {
                critical: crit.length,
                warning: warn.length,
                info: arr.length - crit.length - warn.length,
                top: crit.concat(warn).slice(0, 4).map(function (a) {
                    return a.labels.alertname + (a.labels.namespace ? " (" + a.labels.namespace + ")" : "");
                })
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
        var st = cv.status || {};
        r.clusterID = cv.spec.clusterID || "";
        r.channel = cv.spec.channel || "";
        r.version = st.desired ? st.desired.version : "?";
        r.updatesAvailable = (st.availableUpdates || []).length;
        var prog = (st.conditions || []).find(function (x) { return x.type === "Progressing"; });
        r.updating = !!(prog && prog.status === "True" && st.history && st.history[0] && st.history[0].state === "Partial");
        r.updateMsg = r.updating && prog.message ? prog.message : "";

        return Promise.allSettled([
            oc(["get", "nodes"], true),
            oc(["get", "clusteroperators"], true),
            oc(["get", "csr"], true),
            alerts(),
            oc(["adm", "top", "nodes", "--no-headers"], false),
            oc(["get", "pvc", "-A"], true),
            oc(["whoami", "--show-server"], false)
        ]);
    }).then(function (s) {
        var ok = function (i) { return s[i].status === "fulfilled" ? s[i].value : null; };

        var nodeList = ok(0), top = ok(4);
        if (nodeList) {
            var usage = {};
            (top || "").split("\n").forEach(function (line) {
                var p = line.trim().split(/\s+/);
                if (p.length >= 5) usage[p[0]] = { cpu: cpuCores(p[1]), cpuPct: parseInt(p[2], 10), mem: memBytes(p[3]), memPct: parseInt(p[4], 10) };
            });
            var cpuUsed = 0, cpuCap = 0, memUsed = 0, memCap = 0;
            r.nodes = nodeList.items.map(function (n) {
                var ready = (n.status.conditions || []).find(function (x) { return x.type === "Ready"; });
                var roles = Object.keys(n.metadata.labels || {})
                    .filter(function (k) { return k.indexOf("node-role.kubernetes.io/") === 0; })
                    .map(function (k) { return k.split("/")[1]; });
                var u = usage[n.metadata.name];
                var alloc = n.status.allocatable || {};
                if (u) {
                    cpuUsed += u.cpu; cpuCap += cpuCores(alloc.cpu);
                    memUsed += u.mem; memCap += memBytes(alloc.memory);
                }
                return {
                    name: n.metadata.name,
                    ready: !!(ready && ready.status === "True"),
                    cordoned: !!n.spec.unschedulable,
                    roles: roles.join(","),
                    cpuPct: u ? u.cpuPct : null,
                    memPct: u ? u.memPct : null,
                    kubelet: n.status.nodeInfo ? n.status.nodeInfo.kubeletVersion : ""
                };
            });
            if (cpuCap > 0) r.cpuPct = Math.round(cpuUsed / cpuCap * 100);
            if (memCap > 0) r.memPct = Math.round(memUsed / memCap * 100);
            if (cpuCap > 0) r.cpuText = cpuUsed.toFixed(1) + " / " + cpuCap.toFixed(0) + " cores";
            if (memCap > 0) r.memText = (memUsed / 1073741824).toFixed(0) + " / " + (memCap / 1073741824).toFixed(0) + " GiB";
        }

        var ops = ok(1);
        if (ops) {
            r.operators = { total: ops.items.length, degraded: [], progressing: [], unavailable: [] };
            ops.items.forEach(function (op) {
                var cond = {};
                (op.status.conditions || []).forEach(function (x) { cond[x.type] = x.status; });
                if (cond.Degraded === "True") r.operators.degraded.push(op.metadata.name);
                else if (cond.Available === "False") r.operators.unavailable.push(op.metadata.name);
                else if (cond.Progressing === "True") r.operators.progressing.push(op.metadata.name);
            });
        }

        var csr = ok(2);
        if (csr) r.pendingCsrs = csr.items.filter(function (x) { return !x.status || Object.keys(x.status).length === 0; }).length;

        r.alerts = ok(3);

        var pvc = ok(5);
        if (pvc) {
            r.pvcs = { Bound: 0, Pending: 0, Lost: 0 };
            pvc.items.forEach(function (p) {
                var ph = p.status && p.status.phase;
                if (r.pvcs[ph] !== undefined) r.pvcs[ph]++;
            });
        }
        r.server = ok(6) || "";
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
        if (notReady) bad.push(plural(notReady, "node") + " not ready");
        var cordoned = r.nodes.filter(function (n) { return n.cordoned; }).length;
        if (cordoned) warn.push(cordoned + " cordoned");
    } else bad.push("nodes unknown");
    if (r.operators && r.operators.degraded.length) bad.push(plural(r.operators.degraded.length, "degraded operator"));
    if (r.operators && r.operators.unavailable.length) bad.push(plural(r.operators.unavailable.length, "unavailable operator"));
    if (r.alerts && r.alerts.critical) bad.push(plural(r.alerts.critical, "critical alert"));
    if (r.alerts && r.alerts.warning) warn.push(plural(r.alerts.warning, "warning alert"));
    if (r.pendingCsrs) warn.push(plural(r.pendingCsrs, "pending CSR"));
    if (r.pvcs && (r.pvcs.Pending || r.pvcs.Lost)) warn.push((r.pvcs.Pending + r.pvcs.Lost) + " PVCs not bound");
    if (r.updating) warn.push("update in progress");
    if (bad.length) return { state: "bad", title: "Needs attention", issues: bad.concat(warn) };
    if (warn.length) return { state: "warn", title: "Healthy with warnings", issues: warn };
    return { state: "ok", title: "Healthy", issues: [] };
}

/* ---- chart pieces (plain HTML; counts always printed, never color alone) ---- */

/* Segmented bar: one whole split into a few status parts, each labeled with its count. */
function segBar(title, parts, unknownText) {
    var total = parts.reduce(function (a, p) { return a + p.n; }, 0);
    var html = '<div class="ov-seg"><div class="ov-seg-head"><span class="label">' + esc(title) + "</span>" +
        '<span class="ov-seg-total">' + (unknownText ? "?" : total) + "</span></div>";
    if (unknownText) return html + '<div class="hint">' + esc(unknownText) + "</div></div>";
    html += '<div class="ov-seg-bar" role="img" aria-label="' + esc(title + ": " + parts.map(function (p) { return p.n + " " + p.label; }).join(", ")) + '">';
    if (total === 0) html += '<span class="ov-seg-part empty" data-flex="1" title="none"></span>';
    parts.forEach(function (p) {
        if (p.n > 0) html += '<span class="ov-seg-part ' + p.cls + '" data-flex="' + p.n + '" title="' + esc(p.n + " " + p.label + (p.names && p.names.length ? ": " + p.names.join(", ") : "")) + '"></span>';
    });
    html += '</div><div class="ov-seg-legend">' + parts.map(function (p) {
        return '<span class="' + (p.n ? "" : "zero") + '"><i class="sw ' + p.cls + '"></i>' + p.n + " " + esc(p.label) + "</span>";
    }).join("") + "</div></div>";
    return html;
}

/* Meter: one ratio against its limit. */
function meter(title, pct, detail) {
    if (pct === undefined || pct === null) {
        return '<div class="ov-meter"><div class="ov-seg-head"><span class="label">' + esc(title) + '</span><span class="ov-seg-total">?</span></div><div class="hint">metrics unavailable</div></div>';
    }
    var cls = pct >= 85 ? "bad" : pct >= 60 ? "warn" : "ok";
    return '<div class="ov-meter"><div class="ov-seg-head"><span class="label">' + esc(title) + "</span>" +
        '<span class="ov-seg-total">' + pct + "%</span></div>" +
        '<div class="bar-track" title="' + esc(title + " " + pct + "% · " + (detail || "")) + '"><div class="bar-fill ' + cls + '" data-pct="' + Math.min(pct, 100) + '"></div></div>' +
        '<div class="hint">' + esc(detail || "") + "</div></div>";
}

/* ---- render ---- */

function buildCards() {
    var root = $("ov-cards");
    root.innerHTML = "";
    if (clusters.length === 0) {
        root.innerHTML = '<div class="hint">No clusters configured. Add some in Settings.</div>';
        return;
    }
    clusters.forEach(function (c) {
        var card = document.createElement("section");
        card.className = "ov-card";
        card.setAttribute("data-cluster", c.name);
        card.innerHTML = '<div class="health-hero"><span class="health-dot"></span><div>' +
            '<div class="health-title">' + esc(c.name) + " · checking...</div>" +
            '<div class="health-sub"></div></div></div>';
        card.addEventListener("click", function (e) {
            if (e.target.closest && e.target.closest("a")) return;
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
        '<div class="health-sub">' + esc(h.issues.join(" · ") || "All nodes ready · operators healthy · no alerts") + "</div>" +
        "</div></div>";

    if (!r.error) {
        var nodes = r.nodes || [];
        var ready = nodes.filter(function (n) { return n.ready && !n.cordoned; });
        var cord = nodes.filter(function (n) { return n.ready && n.cordoned; });
        var notReady = nodes.filter(function (n) { return !n.ready; });
        var names = function (list) { return list.map(function (n) { return n.name; }); };
        var op = r.operators;

        html += '<div class="ov-body">';

        /* left: identity */
        html += '<div class="ov-col ov-info">' +
            info("Version", r.version + (r.updating ? " (updating)" : "")) +
            info("Channel", r.channel || "-") +
            info("Updates", r.updatesAvailable ? r.updatesAvailable + " available" : "none available") +
            info("API", r.server || "-") +
            info("Cluster ID", r.clusterID || "-") +
            (r.updateMsg ? '<div class="hint">' + esc(r.updateMsg) + "</div>" : "") +
            "</div>";

        /* middle: part-to-whole bars and meters */
        html += '<div class="ov-col ov-charts">' +
            segBar("Nodes", [
                { n: ready.length, label: "ready", cls: "ok", names: names(ready) },
                { n: cord.length, label: "cordoned", cls: "warn", names: names(cord) },
                { n: notReady.length, label: "not ready", cls: "bad", names: names(notReady) }
            ], r.nodes ? null : "unavailable") +
            segBar("Operators", op ? [
                { n: op.total - op.degraded.length - op.unavailable.length - op.progressing.length, label: "healthy", cls: "ok" },
                { n: op.progressing.length, label: "progressing", cls: "info", names: op.progressing },
                { n: op.degraded.length + op.unavailable.length, label: "degraded / unavailable", cls: "bad", names: op.degraded.concat(op.unavailable) }
            ] : [], op ? null : "unavailable") +
            segBar("Firing alerts", r.alerts ? [
                { n: r.alerts.critical, label: "critical", cls: "bad" },
                { n: r.alerts.warning, label: "warning", cls: "warn" },
                { n: r.alerts.info, label: "info", cls: "info" }
            ] : [], r.alerts ? null : "Prometheus unavailable") +
            segBar("PVCs", r.pvcs ? [
                { n: r.pvcs.Bound, label: "bound", cls: "ok" },
                { n: r.pvcs.Pending, label: "pending", cls: "warn" },
                { n: r.pvcs.Lost, label: "lost", cls: "bad" }
            ] : [], r.pvcs ? null : "unavailable") +
            meter("CPU (used / allocatable)", r.cpuPct, r.cpuText) +
            meter("Memory (used / allocatable)", r.memPct, r.memText) +
            "</div>";

        /* right: nodes and top problems */
        html += '<div class="ov-col ov-detail"><div class="label">Nodes</div><div class="ov-chips">' +
            nodes.map(function (n) {
                var cls = !n.ready ? "notready" : n.cordoned ? "schedulingdisabled" : "ready";
                var state = !n.ready ? "NotReady" : n.cordoned ? "Cordoned" : "Ready";
                var use = n.cpuPct !== null ? " · CPU " + n.cpuPct + "% · Mem " + n.memPct + "%" : "";
                return '<span class="badge ' + cls + '" title="' + esc(n.name + " · " + (n.roles || "no role") + " · " + state + use + (n.kubelet ? " · " + n.kubelet : "")) + '">' +
                    esc(n.name) + (cls === "ready" ? "" : " · " + state) + "</span>";
            }).join("") + "</div>";
        if (r.alerts && r.alerts.top.length) {
            html += '<div class="label ov-gap">Top alerts</div><ul class="ov-list">' +
                r.alerts.top.map(function (a) { return "<li>" + esc(a) + "</li>"; }).join("") + "</ul>";
        }
        if (op && (op.degraded.length || op.unavailable.length)) {
            html += '<div class="label ov-gap">Degraded / unavailable operators</div><div class="hint">' +
                esc(op.degraded.concat(op.unavailable).join(", ")) + "</div>";
        }
        if (r.pendingCsrs) html += '<div class="label ov-gap">Pending CSRs</div><div class="hint">' + r.pendingCsrs + " waiting · approve in the " + esc(r.name) + " tab</div>";
        html += "</div></div>";
    }
    html += '<div class="hint ov-meta">checked ' + r.checked.toLocaleTimeString() + " · click to open " + esc(r.name) + "</div>";
    card.className = "ov-card " + h.state;
    card.innerHTML = html;
    applySizes(card);
}

/* Cockpit's Content-Security-Policy blocks inline style="" attributes in HTML,
   so sizes travel as data-* and are set through the DOM (allowed by CSP). */
function applySizes(root) {
    root.querySelectorAll("[data-flex]").forEach(function (el) {
        el.style.flexGrow = el.getAttribute("data-flex");
        el.style.flexBasis = "0";
    });
    root.querySelectorAll("[data-pct]").forEach(function (el) {
        el.style.width = el.getAttribute("data-pct") + "%";
    });
}

function info(k, v) {
    return '<div class="ov-info-row"><span class="k">' + esc(k) + '</span><span class="v">' + esc(v) + "</span></div>";
}

/* ---- view toggle (per viewer, browser storage) ---- */

function setView(v) {
    $("ov-cards").className = "ov-cards " + (v === "grid" ? "grid" : "rows");
    document.querySelectorAll("[data-view]").forEach(function (b) {
        b.classList.toggle("active", b.getAttribute("data-view") === v);
    });
    try { window.localStorage.setItem(VIEW_KEY, v); } catch (e) { /* storage unavailable */ }
}

/* ---- refresh loop ---- */

function refreshAll() {
    if (paused) return;
    lastRefreshStart = Date.now();
    clusters.forEach(function (c) {
        if (inflight[c.name]) return;
        inflight[c.name] = true;
        fetchCluster(c).then(function (r) {
            results[c.name] = r;
            renderCard(r);
            lastUpdated = new Date();
            tickClock();
        }).then(function () { inflight[c.name] = false; updateSub(); });
    });
}

function updateSub() {
    var n = Object.keys(results).length;
    var counts = { ok: 0, warn: 0, bad: 0 };
    Object.keys(results).forEach(function (k) { counts[health(results[k]).state]++; });
    $("ov-sub").textContent = plural(clusters.length, "cluster") +
        (n ? " · " + counts.ok + " healthy, " + counts.warn + " with warnings, " + counts.bad + " need attention" : "") +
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
    tickClock();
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
    var head = ["cluster", "status", "issues", "version", "channel", "updates_available", "updating", "api", "cluster_id",
        "nodes_ready", "nodes_total", "not_ready_nodes", "cordoned_nodes", "operators_total", "degraded_operators",
        "progressing_operators", "critical_alerts", "warning_alerts", "info_alerts", "pending_csrs",
        "pvc_bound", "pvc_pending", "pvc_lost", "cpu_pct", "mem_pct", "checked"];
    var rows = clusters.map(function (c) {
        var r = results[c.name] || { name: c.name, error: "not checked yet", checked: null };
        var h = health(r);
        var nodes = r.nodes || [];
        var op = r.operators, al = r.alerts, pv = r.pvcs;
        return [c.name, h.state, h.issues.join("; "), r.version, r.channel, r.updatesAvailable, r.updating ? "yes" : "no",
            r.server, r.clusterID,
            r.nodes ? nodes.filter(function (n) { return n.ready; }).length : "", r.nodes ? nodes.length : "",
            nodes.filter(function (n) { return !n.ready; }).map(function (n) { return n.name; }).join(" "),
            nodes.filter(function (n) { return n.cordoned; }).map(function (n) { return n.name; }).join(" "),
            op ? op.total : "", op ? op.degraded.concat(op.unavailable).join(" ") : "", op ? op.progressing.join(" ") : "",
            al ? al.critical : "", al ? al.warning : "", al ? al.info : "", r.pendingCsrs,
            pv ? pv.Bound : "", pv ? pv.Pending : "", pv ? pv.Lost : "", r.cpuPct, r.memPct,
            r.checked ? r.checked.toISOString() : ""];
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
        if (timer) { stop(); start(); }
        else { var was = paused; paused = false; refreshAll(); paused = was; }
    });
    $("ov-csv-btn").addEventListener("click", exportCsv);
    $("ov-pdf-btn").addEventListener("click", function () { window.print(); });
    document.querySelectorAll("[data-view]").forEach(function (b) {
        b.addEventListener("click", function () { setView(b.getAttribute("data-view")); });
    });
    var view = "rows";
    try { view = window.localStorage.getItem(VIEW_KEY) || "rows"; } catch (e) { /* storage unavailable */ }
    setView(view);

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
