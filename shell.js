"use strict";

/* Outer shell: one tab per cluster in config.json. Each tab is an iframe
   running index.html?cluster=<name>, so every cluster has its own globals,
   timer, DOM and KUBECONFIG. The shell never runs cluster commands for the
   panels; it only runs a light `oc whoami` per cluster for the status dots. */

const STATUS_CHECK_MS = 60000;
const MSG_PAUSE = "oco-pause";
const MSG_RESUME = "oco-resume";
const MSG_READY = "oco-ready";
const MSG_CONFIG_CHANGED = "oco-config-changed";
const SETTINGS = "\u2699 Settings";   /* tab id for the settings page */
const DEFAULT_TAB = "This host";
const OVERVIEW = "All clusters";      /* shown when no clusters are configured */
const LAST_TAB_KEY = "oco-last-tab";

let clusters = [];          /* [{name, kubeconfig}] from config.json */
let hostPanels = "first";
let showOverview = true;    /* config.json "overview": false turns the tab off */   /* "first" | "all" | "none" */
let frames = {};            /* name -> iframe, created on first click */
let activeName = null;
let checking = {};          /* name -> true while a status check is in flight */

function configPath(home) {
    return home + "/.config/cockpit-openshift-overview/config.json";
}

function loadShellConfig() {
    return cockpit.user().then(function (user) {
        return cockpit.file(configPath(user.home)).read();
    }).then(function (raw) {
        if (!raw) return null;
        try { return JSON.parse(raw); } catch (e) {
            console.warn("[shell] config.json parse failed:", e);
            return null;
        }
    }).catch(function () { return null; });
}

/* Keep only well-formed entries; first one wins on a duplicate name. */
function validClusters(list) {
    var seen = {};
    var out = [];
    (Array.isArray(list) ? list : []).forEach(function (c) {
        if (!c || typeof c.name !== "string" || !c.name.trim()) return;
        var name = c.name.trim();
        if (seen[name]) { console.warn("[shell] duplicate cluster name ignored: " + name); return; }
        if (name === SETTINGS || name === OVERVIEW || name === DEFAULT_TAB) {
            console.warn("[shell] reserved cluster name ignored: " + name); return;
        }
        seen[name] = true;
        out.push({ name: name, kubeconfig: c.kubeconfig });
    });
    return out;
}

function frameUrl(name, index) {
    if (name === SETTINGS) return "settings.html";
    if (name === OVERVIEW) return "overview.html?shell=1";
    /* no clusters: plain page with the original kubeconfig discovery */
    if (name === DEFAULT_TAB) return "index.html?shell=1&host=1";
    var pos = -1;
    clusters.forEach(function (c, i) { if (c.name === name && pos === -1) pos = i; });
    var host = hostPanels === "all" || (hostPanels === "first" && pos === 0);
    return "index.html?cluster=" + encodeURIComponent(name) +
        "&shell=1&host=" + (host ? "1" : "0");
}

/* ---- tabs ---- */

function tabList() {
    var list = clusters.length ? clusters.slice() : [{ name: DEFAULT_TAB, kubeconfig: null }];
    if (clusters.length && showOverview) list.unshift({ name: OVERVIEW, kubeconfig: null });
    return list.concat([{ name: SETTINGS, kubeconfig: null }]);
}

function buildTabs() {
    var bar = document.getElementById("cluster-tabs");
    bar.innerHTML = "";
    tabList().forEach(function (c, i) {
        var btn = document.createElement("button");
        btn.className = "cluster-tab";
        btn.setAttribute("role", "tab");
        btn.setAttribute("data-cluster", c.name);

        if (c.name === SETTINGS) btn.classList.add("settings-tab");
        else if (c.name === OVERVIEW) btn.classList.add("overview-tab");
        else {
            var dot = document.createElement("span");
            dot.className = "status-dot unknown";
            dot.title = c.name === DEFAULT_TAB ? "Default kubeconfig discovery (no clusters configured)" : "Not checked yet";
            btn.appendChild(dot);
        }

        var label = document.createElement("span");
        label.textContent = c.name;

        btn.appendChild(label);
        btn.addEventListener("click", function () { activate(c.name, i); });
        bar.appendChild(btn);
    });
}

function activate(name, index) {
    if (!frames[name]) {
        var f = document.createElement("iframe");
        f.className = "cluster-frame";
        f.setAttribute("data-cluster", name);
        f.src = frameUrl(name, index);
        document.getElementById("cluster-frames").appendChild(f);
        frames[name] = f;
    }
    activeName = name;
    try { window.localStorage.setItem(LAST_TAB_KEY, name); } catch (e) { /* storage unavailable */ }

    Object.keys(frames).forEach(function (n) {
        var isActive = n === name;
        frames[n].classList.toggle("hidden", !isActive);
        send(frames[n], isActive ? MSG_RESUME : MSG_PAUSE);
    });
    document.querySelectorAll(".cluster-tab").forEach(function (t) {
        var on = t.getAttribute("data-cluster") === name;
        t.classList.toggle("active", on);
        t.setAttribute("aria-selected", on ? "true" : "false");
    });
}

function send(frame, type) {
    if (frame && frame.contentWindow) {
        frame.contentWindow.postMessage({ type: type }, window.location.origin);
    }
}

/* A frame that just loaded asks whether it may run. Only the active one may.
   This covers pause messages sent before the frame's listener existed. */
window.addEventListener("message", function (e) {
    if (e.origin !== window.location.origin) return;
    if (!e.data) return;
    if (e.data.type === MSG_CONFIG_CHANGED && frames[SETTINGS] &&
        frames[SETTINGS].contentWindow === e.source) {
        /* settings saved: rebuild everything from the new config */
        window.location.reload();
        return;
    }
    if (e.data.type === "oco-open-tab" && frames[OVERVIEW] &&
        frames[OVERVIEW].contentWindow === e.source) {
        /* a card on the overview was clicked: open that cluster's tab */
        var tabs = tabList();
        tabs.forEach(function (t, i) { if (t.name === e.data.name && clusters.some(function (c) { return c.name === t.name; })) activate(t.name, i); });
        return;
    }
    if (e.data.type !== MSG_READY) return;
    Object.keys(frames).forEach(function (n) {
        if (frames[n].contentWindow === e.source) {
            send(frames[n], n === activeName ? MSG_RESUME : MSG_PAUSE);
        }
    });
});

/* ---- status dots ---- */

/* oc prints klog lines ("E1201 15:54:56.08 ... memcache.go:265] ...") before the
   real error. Keep the last line that is not klog noise. */
function cleanErr(err) {
    var lines = (err && err.message ? err.message : String(err)).split("\n")
        .map(function (l) { return l.trim(); }).filter(Boolean);
    var real = lines.filter(function (l) { return !/^[EWIF]\d{4} \d\d:\d\d:\d\d/.test(l); });
    return (real.length ? real[real.length - 1] : lines[lines.length - 1] || "error");
}


function setDot(name, state, title) {
    var tab = document.querySelector('.cluster-tab[data-cluster="' + cssEscape(name) + '"]');
    if (!tab) return;
    var dot = tab.querySelector(".status-dot");
    dot.className = "status-dot " + state;
    dot.title = title;
}

function cssEscape(s) {
    return window.CSS && CSS.escape ? CSS.escape(s) : s.replace(/["\\]/g, "\\$&");
}

function checkCluster(c) {
    if (checking[c.name]) return Promise.resolve();
    if (typeof c.kubeconfig !== "string" || c.kubeconfig.charAt(0) !== "/") {
        setDot(c.name, "bad", "No absolute kubeconfig path in config.json");
        return Promise.resolve();
    }
    checking[c.name] = true;
    var env = ["KUBECONFIG=" + c.kubeconfig];
    return cockpit.spawn(["oc", "whoami", "--request-timeout=5s"], { err: "message", environ: env })
        .then(function () {
            return cockpit.spawn(["oc", "whoami", "--show-server"], { err: "message", environ: env })
                .catch(function () { return ""; });
        })
        .then(function (server) {
            setDot(c.name, "ok", "Online" + (server ? " · " + server.trim() : "") +
                " · checked " + new Date().toLocaleTimeString());
        })
        .catch(function (err) {
            var msg = cleanErr(err).slice(0, 200);
            setDot(c.name, "bad", "Offline · " + msg + " · checked " + new Date().toLocaleTimeString());
        })
        .then(function () { checking[c.name] = false; });
}

function checkAll() {
    clusters.forEach(checkCluster);
}

/* ---- start ---- */

document.addEventListener("DOMContentLoaded", function () {
    loadShellConfig().then(function (cfg) {
        clusters = validClusters(cfg && cfg.clusters);
        if (cfg && ["first", "all", "none"].indexOf(cfg.hostPanels) !== -1) hostPanels = cfg.hostPanels;
        if (cfg && cfg.overview === false) showOverview = false;

        buildTabs();
        var tabs = tabList();
        var last = null;
        try { last = window.localStorage.getItem(LAST_TAB_KEY); } catch (e) { /* storage unavailable */ }
        var idx = 0;
        tabs.forEach(function (t, i) { if (t.name === last) idx = i; });
        activate(tabs[idx].name, idx);
        checkAll();
        window.setInterval(checkAll, STATUS_CHECK_MS);
    });
});
