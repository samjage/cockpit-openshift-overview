"use strict";

/* Settings tab (settings.html, loaded by shell.js).
   Edits ~/.config/cockpit-openshift-overview/config.json: clusters, hostPanels,
   refreshSeconds, hidden. Every new cluster must pass `oc whoami` before it is
   added. Kubeconfig contents are never displayed or logged. */

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
const PANELS = ["nodes", "operators", "alerts", "csrs", "storage", "lightspeed", "tailscale"];

let home = null;
let saved = null;     /* config as last read from disk */
let work = null;      /* editable copy: {clusters, hostPanels, refreshSeconds, hidden} */
let rowStatus = {};   /* index -> {state, text} for the clusters table */

/* ---- helpers ---- */

function $(id) { return document.getElementById(id); }

function cfgPath() { return home + "/.config/cockpit-openshift-overview/config.json"; }
function kcDir() { return home + "/kubeconfigs"; }

function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
        return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
}

/* oc prints klog lines ("E1201 15:54:56.08 ... memcache.go:265] ...") before the
   real error. Keep the last line that is not klog noise. */
function cleanErr(err) {
    var lines = (err && err.message ? err.message : String(err)).split("\n")
        .map(function (l) { return l.trim(); }).filter(Boolean);
    var real = lines.filter(function (l) { return !/^[EWIF]\d{4} \d\d:\d\d:\d\d/.test(l); });
    return (real.length ? real[real.length - 1] : lines[lines.length - 1] || "error");
}

function errText(err) {
    return cleanErr(err).slice(0, 300);
}

function showError(msg) {
    var box = $("error-box");
    box.textContent = msg || "";
    box.style.display = msg ? "block" : "none";
}

function addMsg(msg, bad) {
    var el = $("add-msg");
    el.textContent = msg || "";
    el.className = "add-msg" + (bad ? " bad" : msg ? " ok" : "");
}

/* Run a fixed shell script; user values go in as $1..$n, never into the script text. */
function sh(script, args, input) {
    var proc = cockpit.spawn(["sh", "-c", script, "sh"].concat(args || []), { err: "message" });
    if (input !== undefined) proc.input(input);
    return proc.then(function (o) { return o.trim(); });
}

function oc(kubeconfig, args) {
    return cockpit.spawn(["oc"].concat(args), { err: "message", environ: ["KUBECONFIG=" + kubeconfig] })
        .then(function (o) { return o.trim(); });
}

/* Proves the kubeconfig can reach and authenticate to its cluster. */
function testKubeconfig(path) {
    return oc(path, ["whoami", "--request-timeout=5s"]).then(function (user) {
        return oc(path, ["whoami", "--show-server"]).catch(function () { return ""; })
            .then(function (server) { return { user: user, server: server }; });
    });
}

function listContexts(path) {
    return oc(path, ["config", "get-contexts", "-o", "name"]).then(function (out) {
        return out ? out.split("\n").map(function (s) { return s.trim(); }).filter(Boolean) : [];
    });
}

function serverOf(path, context) {
    var args = ["config", "view", "--minify", "-o", "jsonpath={.clusters[0].cluster.server}"];
    if (context) args.push("--context=" + context);
    return oc(path, args).catch(function () { return ""; });
}

/* Copy one context (with embedded certs) into its own mode-600 file. */
function extractContext(src, context, dest) {
    return sh('umask 077; mkdir -p "$(dirname "$3")" && ' +
        'KUBECONFIG="$1" oc config view --minify --flatten --context="$2" > "$3.tmp" && mv "$3.tmp" "$3"',
        [src, context, dest]);
}

function writePrivate(dest, content) {
    return sh('umask 077; mkdir -p "$(dirname "$1")" && cat > "$1.tmp" && mv "$1.tmp" "$1"', [dest], content);
}

function removeFile(path) {
    return sh('rm -f -- "$1"', [path]).catch(function () {});
}

function fileExists(path) {
    return sh('[ -e "$1" ] && echo yes || echo no', [path]).then(function (o) { return o === "yes"; });
}

function checkNewName(name) {
    if (!NAME_RE.test(name)) return "Name must be 1-40 letters, digits, '.', '_' or '-', starting with a letter or digit";
    if (work.clusters.some(function (c) { return c.name === name; })) return "A cluster named \"" + name + "\" already exists";
    return null;
}

/* ---- load / save ---- */

function load() {
    return cockpit.user().then(function (u) {
        home = u.home;
        return cockpit.file(cfgPath()).read();
    }).then(function (raw) {
        var cfg = {};
        if (raw) cfg = JSON.parse(raw) || {};   /* parse error -> catch below, Save disabled */
        saved = cfg;
        work = {
            clusters: (Array.isArray(cfg.clusters) ? cfg.clusters : []).map(function (c) {
                return { name: c.name, kubeconfig: c.kubeconfig };
            }),
            hostPanels: ["first", "all", "none"].indexOf(cfg.hostPanels) !== -1 ? cfg.hostPanels : "first",
            refreshSeconds: typeof cfg.refreshSeconds === "number" ? cfg.refreshSeconds : 15,
            overview: cfg.overview !== false,
            overviewSeconds: typeof cfg.overviewSeconds === "number" ? cfg.overviewSeconds : 60,
            hidden: Array.isArray(cfg.hidden) ? cfg.hidden.slice() : []
        };
        rowStatus = {};
        showError("");
        $("save-btn").disabled = false;
        render();
    }).catch(function (err) {
        showError("Cannot read config.json (" + errText(err) + "). Fix the file by hand; Save is disabled so it is not overwritten.");
        $("save-btn").disabled = true;
    });
}

function validateWork() {
    var seen = {};
    for (var i = 0; i < work.clusters.length; i++) {
        var c = work.clusters[i];
        var n = (c.name || "").trim();
        if (!n) return "Cluster " + (i + 1) + " has no name";
        if (seen[n]) return "Duplicate cluster name \"" + n + "\"";
        seen[n] = true;
        c.name = n;
    }
    var r = Number(work.refreshSeconds);
    if (!(r >= 5 && r <= 600)) return "Refresh must be between 5 and 600 seconds";
    work.refreshSeconds = Math.round(r);
    var o = Number(work.overviewSeconds);
    if (!(o >= 15 && o <= 3600)) return "Overview refresh must be between 15 and 3600 seconds";
    work.overviewSeconds = Math.round(o);
    return null;
}

/* Read-modify-write: only our keys change; anything else in the file survives. */
function save() {
    readDisplayInputs();
    var problem = validateWork();
    if (problem) { $("save-msg").textContent = problem; return Promise.reject(new Error(problem)); }
    var file = cockpit.file(cfgPath());
    return file.read().then(function (raw) {
        var cfg = raw ? JSON.parse(raw) || {} : {};
        cfg.clusters = work.clusters;
        cfg.hostPanels = work.hostPanels;
        cfg.refreshSeconds = work.refreshSeconds;
        cfg.overview = work.overview;
        cfg.overviewSeconds = work.overviewSeconds;
        cfg.hidden = work.hidden;
        return sh('mkdir -p "$(dirname "$1")"', [cfgPath()]).then(function () {
            return file.replace(JSON.stringify(cfg, null, 2) + "\n");
        });
    }).then(function () {
        $("save-msg").textContent = "Saved. Reloading tabs...";
        if (window.parent !== window) {
            window.parent.postMessage({ type: "oco-config-changed" }, window.location.origin);
        }
    }).catch(function (err) {
        $("save-msg").textContent = "Save failed: " + errText(err);
        throw err;
    });
}

/* ---- clusters table ---- */

function render() {
    var tbody = document.querySelector("#clusters-table tbody");
    if (work.clusters.length === 0) {
        tbody.innerHTML = '<tr><td colspan="4" class="section-empty">No clusters yet. Add one below; until then the plugin uses this host\'s default kubeconfig.</td></tr>';
    } else {
        tbody.innerHTML = "";
        work.clusters.forEach(function (c, i) {
            var st = rowStatus[i] || { state: "unknown", text: "Not tested" };
            var tr = document.createElement("tr");
            tr.innerHTML =
                '<td><input class="name-input" data-i="' + i + '" value="' + esc(c.name || "") + '"></td>' +
                '<td class="mono">' + esc(c.kubeconfig || "(none)") + "</td>" +
                '<td><span class="status-dot ' + st.state + '"></span> ' + esc(st.text) + "</td>" +
                "<td>" +
                '<button class="small secondary" data-act="test" data-i="' + i + '">Test</button> ' +
                '<button class="small secondary" data-act="up" data-i="' + i + '"' + (i === 0 ? " disabled" : "") + ">&#x2191;</button> " +
                '<button class="small secondary" data-act="down" data-i="' + i + '"' + (i === work.clusters.length - 1 ? " disabled" : "") + ">&#x2193;</button> " +
                '<button class="small danger" data-act="remove" data-i="' + i + '">Remove</button>' +
                "</td>";
            tbody.appendChild(tr);
        });
        tbody.querySelectorAll(".name-input").forEach(function (inp) {
            inp.addEventListener("input", function () {
                work.clusters[+inp.getAttribute("data-i")].name = inp.value;
            });
        });
        tbody.querySelectorAll("button[data-act]").forEach(function (b) {
            b.addEventListener("click", function () { rowAction(b.getAttribute("data-act"), +b.getAttribute("data-i")); });
        });
    }
    $("host-panels").value = work.hostPanels;
    $("refresh-seconds").value = work.refreshSeconds;
    $("overview-on").checked = work.overview;
    $("overview-seconds").value = work.overviewSeconds;
    document.querySelectorAll("#panel-checks input[data-panel]").forEach(function (cb) {
        cb.checked = work.hidden.indexOf(cb.getAttribute("data-panel")) === -1;
    });
}

function rowAction(act, i) {
    var c = work.clusters[i];
    if (act === "test") return testRow(i);
    if (act === "remove") {
        if (!window.confirm("Remove cluster \"" + c.name + "\" from the list?\n\nThe kubeconfig file is NOT deleted:\n" + c.kubeconfig)) return;
        work.clusters.splice(i, 1);
    } else if (act === "up" && i > 0) {
        work.clusters.splice(i - 1, 0, work.clusters.splice(i, 1)[0]);
    } else if (act === "down" && i < work.clusters.length - 1) {
        work.clusters.splice(i + 1, 0, work.clusters.splice(i, 1)[0]);
    }
    rowStatus = {};   /* indexes moved; results no longer line up */
    $("save-msg").textContent = "Unsaved changes";
    render();
}

function testRow(i) {
    var c = work.clusters[i];
    rowStatus[i] = { state: "unknown", text: "Testing..." };
    render();
    if (typeof c.kubeconfig !== "string" || c.kubeconfig.charAt(0) !== "/") {
        rowStatus[i] = { state: "bad", text: "No absolute kubeconfig path" };
        render();
        return Promise.resolve();
    }
    return testKubeconfig(c.kubeconfig).then(function (r) {
        rowStatus[i] = { state: "ok", text: "OK · " + r.user + (r.server ? " · " + r.server : "") };
    }).catch(function (err) {
        rowStatus[i] = { state: "bad", text: errText(err) };
    }).then(render);
}

/* ---- add: common final step ---- */

/* Test, then add and save. On failure, delete a file we just created (createdFile). */
function testAndAdd(name, kubeconfig, createdFile) {
    addMsg("Testing " + name + "...");
    return testKubeconfig(kubeconfig).then(function (r) {
        work.clusters.push({ name: name, kubeconfig: kubeconfig });
        rowStatus = {};
        render();
        addMsg("Added " + name + " (" + r.user + (r.server ? " · " + r.server : "") + "). Saving...");
        return save();
    }, function (err) {
        addMsg("Not added: test failed for " + name + ": " + errText(err), true);
        if (createdFile) return removeFile(createdFile);
    });
}

/* ---- add: detected ---- */

function scan() {
    var tbody = document.querySelector("#detect-table tbody");
    tbody.innerHTML = '<tr><td colspan="5" class="section-empty">Scanning...</td></tr>';
    var script =
        'for f in "$HOME/.kube/config" "$HOME"/.kube/*.kubeconfig "$HOME"/.kube/*.yaml "$HOME"/.kube/*.yml ' +
        '"$HOME"/kubeconfigs/* "$HOME"/*/auth/kubeconfig "$HOME"/*/*/auth/kubeconfig; do ' +
        '[ -f "$f" ] && [ -r "$f" ] && readlink -f -- "$f"; done | sort -u';
    return sh(script, []).then(function (out) {
        var files = out ? out.split("\n").filter(Boolean) : [];
        return Promise.all(files.map(function (f) {
            return listContexts(f).then(function (ctxs) {
                return Promise.all(ctxs.map(function (ctx) {
                    return serverOf(f, ctx).then(function (srv) {
                        return { file: f, context: ctx, server: srv, multi: ctxs.length > 1 };
                    });
                }));
            }).catch(function () { return [{ file: f, context: null, server: "", bad: true }]; });
        }));
    }).then(function (groups) {
        var rows = [].concat.apply([], groups);
        if (rows.length === 0) {
            tbody.innerHTML = '<tr><td colspan="5" class="section-empty">No kubeconfig files found. Use Paste or Log in.</td></tr>';
            return;
        }
        var used = work.clusters.map(function (c) { return c.kubeconfig; });
        tbody.innerHTML = "";
        rows.forEach(function (r) {
            var tr = document.createElement("tr");
            var already = !r.multi && used.indexOf(r.file) !== -1;
            var suggested = (r.context || "cluster").split("/")[0].replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 40);
            tr.innerHTML =
                '<td class="mono">' + esc(r.file) + "</td>" +
                "<td>" + esc(r.bad ? "(not a valid kubeconfig)" : r.context + (r.multi ? " (will be split)" : "")) + "</td>" +
                '<td class="mono">' + esc(r.server || "") + "</td>" +
                "<td>" + (r.bad || already ? "" : '<input class="name-input" value="' + esc(suggested) + '">') + "</td>" +
                "<td>" + (r.bad ? "" : already ? '<span class="hint">already added</span>' : '<button class="small">Test and add</button>') + "</td>";
            var btn = tr.querySelector("button");
            if (btn) btn.addEventListener("click", function () {
                addDetected(r, tr.querySelector("input").value.trim(), btn);
            });
            tbody.appendChild(tr);
        });
    }).catch(function (err) {
        tbody.innerHTML = '<tr><td colspan="5" class="section-error">Scan failed: ' + esc(errText(err)) + "</td></tr>";
    });
}

function addDetected(r, name, btn) {
    var problem = checkNewName(name);
    if (problem) { addMsg(problem, true); return; }
    btn.disabled = true;
    var p;
    if (!r.multi) {
        p = testAndAdd(name, r.file, null);   /* single context: use the file in place */
    } else {
        var dest = kcDir() + "/" + name + ".kubeconfig";
        p = fileExists(dest).then(function (exists) {
            if (exists) { addMsg("Not added: " + dest + " already exists", true); return; }
            return extractContext(r.file, r.context, dest).then(function () {
                return testAndAdd(name, dest, dest);
            });
        });
    }
    p.catch(function (err) { addMsg("Not added: " + errText(err), true); })
        .then(function () { btn.disabled = false; });
}

/* ---- add: paste ---- */

let pasteTmp = null;

function pasteCheck() {
    var text = $("paste-text").value;
    var sel = $("paste-context");
    $("paste-add-btn").disabled = true;
    if (!text.trim()) { addMsg("Paste a kubeconfig first", true); return; }
    var tmp = kcDir() + "/.import-" + Date.now() + ".kubeconfig";
    var old = pasteTmp;
    pasteTmp = tmp;
    (old ? removeFile(old) : Promise.resolve()).then(function () {
        return writePrivate(tmp, text);
    }).then(function () {
        return listContexts(tmp);
    }).then(function (ctxs) {
        if (ctxs.length === 0) throw new Error("no contexts found in the pasted kubeconfig");
        return Promise.all(ctxs.map(function (c) { return serverOf(tmp, c); })).then(function (servers) {
            sel.innerHTML = ctxs.map(function (c, i) {
                return '<option value="' + esc(c) + '">' + esc(c + (servers[i] ? " · " + servers[i] : "")) + "</option>";
            }).join("");
            sel.disabled = ctxs.length < 2;
            $("paste-add-btn").disabled = false;
            addMsg(ctxs.length + " context(s) found. Pick one and press Test and add.");
        });
    }).catch(function (err) {
        addMsg("Not a usable kubeconfig: " + errText(err), true);
        removeFile(tmp);
        pasteTmp = null;
    });
}

function pasteAdd() {
    var name = $("paste-name").value.trim();
    var problem = checkNewName(name);
    if (problem) { addMsg(problem, true); return; }
    if (!pasteTmp) { addMsg("Press Check first", true); return; }
    var dest = kcDir() + "/" + name + ".kubeconfig";
    var tmp = pasteTmp;
    $("paste-add-btn").disabled = true;
    fileExists(dest).then(function (exists) {
        if (exists) throw new Error(dest + " already exists");
        return extractContext(tmp, $("paste-context").value, dest);
    }).then(function () {
        /* drop the import copy now; a successful save reloads the page */
        removeFile(tmp);
        pasteTmp = null;
        return testAndAdd(name, dest, dest);
    }).catch(function (err) {
        addMsg("Not added: " + errText(err), true);
    }).then(function () {
        removeFile(tmp);
        pasteTmp = null;
        $("paste-text").value = "";
        $("paste-context").innerHTML = '<option value="">(read after Check)</option>';
        $("paste-context").disabled = true;
    });
}

/* ---- add: oc login ---- */

function loginAdd() {
    var name = $("login-name").value.trim();
    var server = $("login-server").value.trim();
    var mode = document.querySelector('input[name="login-mode"]:checked').value;
    var problem = checkNewName(name);
    if (problem) { addMsg(problem, true); return; }
    if (!/^https:\/\/[^\s]+$/.test(server)) { addMsg("API URL must start with https://", true); return; }

    var dest = kcDir() + "/" + name + ".kubeconfig";
    var args = ["--server=" + server, "--kubeconfig=" + dest, "--request-timeout=15s"];
    if (mode === "token") {
        var token = $("login-token").value.trim();
        if (!token) { addMsg("Enter a token", true); return; }
        args.push("--token=" + token);
    } else {
        var user = $("login-user").value.trim();
        var pass = $("login-pass").value;
        if (!user || !pass) { addMsg("Enter username and password", true); return; }
        args.push("--username=" + user, "--password=" + pass);
    }
    if ($("login-insecure").checked) args.push("--insecure-skip-tls-verify=true");

    var btn = $("login-btn");
    btn.disabled = true;
    addMsg("Logging in to " + server + "...");
    fileExists(dest).then(function (exists) {
        if (exists) { addMsg("Not added: " + dest + " already exists", true); return; }
        /* stdin is closed, so oc cannot hang on an interactive prompt */
        return sh('umask 077; mkdir -p "$(dirname "$1")" && shift && exec oc login "$@" </dev/null',
            [dest].concat(args)).then(function () {
            return testAndAdd(name, dest, dest);
        }, function (err) {
            addMsg("Login failed: " + errText(err), true);
            return removeFile(dest);   /* only reached when we created dest */
        });
    }).catch(function (err) {
        addMsg("Not added: " + errText(err), true);
    }).then(function () {
        $("login-token").value = "";
        $("login-pass").value = "";
        btn.disabled = false;
    });
}

/* ---- display settings ---- */

function readDisplayInputs() {
    work.hostPanels = $("host-panels").value;
    work.refreshSeconds = Number($("refresh-seconds").value);
    work.overview = $("overview-on").checked;
    work.overviewSeconds = Number($("overview-seconds").value);
    work.hidden = PANELS.filter(function (p) {
        var cb = document.querySelector('#panel-checks input[data-panel="' + p + '"]');
        return cb && !cb.checked;
    });
}

/* ---- wiring ---- */

document.addEventListener("DOMContentLoaded", function () {
    document.querySelectorAll(".add-tab").forEach(function (t) {
        t.addEventListener("click", function () {
            var which = t.getAttribute("data-add");
            document.querySelectorAll(".add-tab").forEach(function (x) { x.classList.toggle("active", x === t); });
            document.querySelectorAll(".add-pane").forEach(function (p) {
                p.classList.toggle("hidden", p.getAttribute("data-add") !== which);
            });
            addMsg("");
        });
    });
    document.querySelectorAll('input[name="login-mode"]').forEach(function (r) {
        r.addEventListener("change", function () {
            var tok = document.querySelector('input[name="login-mode"]:checked').value === "token";
            $("login-token-row").classList.toggle("hidden", !tok);
            $("login-pass-row").classList.toggle("hidden", tok);
        });
    });
    $("scan-btn").addEventListener("click", scan);
    $("paste-check-btn").addEventListener("click", pasteCheck);
    $("paste-add-btn").addEventListener("click", pasteAdd);
    $("login-btn").addEventListener("click", loginAdd);
    $("test-all-btn").addEventListener("click", function () {
        work.clusters.forEach(function (c, i) { testRow(i); });
    });
    $("save-btn").addEventListener("click", function () { save().catch(function () {}); });
    $("revert-btn").addEventListener("click", function () { load(); $("save-msg").textContent = ""; });
    ["host-panels", "refresh-seconds", "overview-on", "overview-seconds"].forEach(function (id) {
        $(id).addEventListener("change", function () { $("save-msg").textContent = "Unsaved changes"; });
    });
    document.querySelectorAll("#panel-checks input").forEach(function (cb) {
        cb.addEventListener("change", function () { $("save-msg").textContent = "Unsaved changes"; });
    });
    load();
});

window.addEventListener("beforeunload", function () {
    if (pasteTmp) removeFile(pasteTmp);
});
