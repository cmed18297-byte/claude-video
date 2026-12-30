/* Umrah Ops Room: Supabase backend.
   Gives the app the same small API it used on claude.ai (window.claude.use("db" | "user" | "assets")),
   adds sign-in, an offline cache with a write queue, photo storage, install prompt and the service worker. */
(function () {
  const cfg = window.UMRAH_CONFIG || {};
  const configured = !!(cfg.supabaseUrl && cfg.supabaseKey && window.supabase);
  const CACHE_KEY = "umrah-cache-v1", QUEUE_KEY = "umrah-queue-v1", RESCUE_KEY = "umrah-rescued-v1", URL_KEY = "umrah-photo-urls-v1";
  const ls = {
    get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} },
  };

  /* ---------- service worker + install prompt ---------- */
  if ("serviceWorker" in navigator && location.protocol !== "file:") {
    /* An installed app that is only sent to the background never loads a new version by itself. So look for one
       whenever it comes back to the screen (and every 10 minutes), then reload once nobody is in the middle of something. */
    let reg = null, stale = false, lastLook = 0; const hadOld = !!navigator.serviceWorker.controller;
    const busy = () => { const a = document.activeElement; let open = false; try { open = !!(S.sheet || S.lightbox || S.editDraft); } catch (e) {} return open || !!document.querySelector("#login form") || !!(a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)); };
    const swap = () => { if (stale && !busy()) { stale = false; location.reload(); } };
    const look = () => { swap(); if (reg && navigator.onLine && Date.now() - lastLook > 30000) { lastLook = Date.now(); reg.update().catch(() => {}); } };
    navigator.serviceWorker.addEventListener("controllerchange", () => { if (hadOld) { stale = true; swap(); } });
    window.addEventListener("load", () => navigator.serviceWorker.register("./sw.js", { updateViaCache: "none" }).then(r => { reg = r; lastLook = Date.now(); }).catch(() => {}));
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") look(); });
    window.addEventListener("focus", look); setInterval(swap, 5000); setInterval(look, 600000);
  }
  let deferredInstall = null;
  const standalone = () => window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
  function installBar(html) {
    if (!document.body) return;
    if (standalone() || ls.get("umrah-install-dismissed", false)) return;
    const bar = document.createElement("div");
    bar.className = "installbar";
    bar.innerHTML = html + '<button class="btn small ghost" data-x>Not now</button>';
    bar.querySelector("[data-x]").onclick = () => { ls.set("umrah-install-dismissed", true); bar.remove(); };
    const go = bar.querySelector("[data-install]");
    if (go) go.onclick = async () => { if (!deferredInstall) return; deferredInstall.prompt(); await deferredInstall.userChoice.catch(() => {}); deferredInstall = null; bar.remove(); };
    document.body.appendChild(bar);
  }
  window.addEventListener("beforeinstallprompt", e => { e.preventDefault(); deferredInstall = e; installBar('<span>Install Umrah Ops on this phone</span><button class="btn small primary" data-install>Install</button>'); });
  if (/iphone|ipad|ipod/i.test(navigator.userAgent) && !standalone()) {
    window.addEventListener("load", () => setTimeout(() => installBar("<span>To install: tap Share, then <b>Add to Home Screen</b></span>"), 1500));
  }

  if (!configured) {
    // Not set up yet: run the app on this device only (the app's own local mode).
    window.claude = { use: async () => null };
    return;
  }

  const sb = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseKey, { auth: { persistSession: true, autoRefreshToken: true } });
  let session = null;
  let authResolve; const authed = new Promise(r => { authResolve = r; });

  /* ---------- sign-in screen ---------- */
  function showLogin(msg) {
    if (!document.body) { document.addEventListener("DOMContentLoaded", () => showLogin(msg), { once: true }); return; }
    let el = document.getElementById("login");
    if (!el) { el = document.createElement("div"); el.id = "login"; document.body.appendChild(el); }
    el.innerHTML = `<form class="loginbox" id="loginForm">
      <div class="loginlogo"><img src="icons/icon-192.png" alt="" width="64" height="64"></div>
      <h1 style="margin:0;font-size:1.6rem">Umrah Ops Room</h1>
      <p style="margin:0;color:var(--muted);font-size:.88rem">Sign in with the account the group owner created for you.</p>
      <label class="f" for="lg-e">Email<input id="lg-e" type="email" autocomplete="username" required></label>
      <label class="f" for="lg-p">Password<input id="lg-p" type="password" autocomplete="current-password" required></label>
      ${msg ? `<div class="notice warn" style="font-size:.82rem">${msg}</div>` : ""}
      <button class="btn primary" type="submit" style="width:100%">Sign in</button>
    </form>`;
    el.querySelector("form").onsubmit = async e => {
      e.preventDefault();
      const btn = el.querySelector("button[type=submit]"); btn.disabled = true; btn.textContent = "Signing in…";
      const { data, error } = await sb.auth.signInWithPassword({ email: el.querySelector("#lg-e").value.trim(), password: el.querySelector("#lg-p").value });
      if (error) { showLogin(/invalid/i.test(error.message) ? "Wrong email or password." : navigator.onLine ? "Couldn't sign in: " + error.message : "You're offline. Connect to sign in the first time."); return; }
      session = data.session; el.remove(); authResolve();
    };
  }
  window.umrahSignOut = async () => { await sb.auth.signOut().catch(() => {}); ls.set(CACHE_KEY, {}); ls.set(QUEUE_KEY, []); ls.set(URL_KEY, {}); location.reload(); };
  sb.auth.getSession().then(({ data }) => {
    session = data && data.session;
    if (session) authResolve();
    else if (!navigator.onLine && Object.keys(ls.get(CACHE_KEY, {})).length) authResolve(); // offline with cached data
    else showLogin();
  });
  sb.auth.onAuthStateChange((ev, s) => { session = s; if (ev === "SIGNED_OUT" && !document.getElementById("login")) showLogin(); });

  /* ---------- data: cache + realtime + write queue ---------- */
  const store = ls.get(CACHE_KEY, {});   // { collection: { id: data } }
  let queue = ls.get(QUEUE_KEY, []);     // [{ op, col, id, data }]
  const listeners = {};
  let live = false, lastError = "";
  const SYNC_KEY = "umrah-last-sync-v1";
  let lastSync = ls.get(SYNC_KEY, 0);     // when this phone last got the full data from the server
  // Groups deleted on purpose (settings/deleted). Nothing tied to them is re-sent from a phone's old copy.
  let goneGroups = (store.settings && store.settings.deleted && store.settings.deleted.groups) || [];
  const isGone = (col, id, data) => goneGroups.length > 0 && (
    ((col === "groups" || col === "progress") && goneGroups.includes(id)) ||
    (data && goneGroups.includes(data.groupId)) ||
    (col === "keretapi" && goneGroups.some(g => id.startsWith(g + "-"))));
  let saveT;
  const persist = () => { clearTimeout(saveT); saveT = setTimeout(() => ls.set(CACHE_KEY, store), 300); };
  function snap(col) {
    const m = store[col] || {};
    const docs = Object.keys(m).sort().map(id => ({ id, exists: true, data: () => m[id], metadata: {} }));
    return { docs, size: docs.length, empty: !docs.length, metadata: { fromCache: !live, hasPendingWrites: queue.length > 0 }, docChanges: () => [] };
  }
  function emit(col) { (listeners[col] || []).forEach(fn => { try { fn(snap(col)); } catch (e) { console.error(e); } }); }
  function emitAll() { Object.keys(listeners).forEach(emit); }
  function applyLocal(q) {
    if (q.op === "set") (store[q.col] = store[q.col] || {})[q.id] = q.data;
    else if (store[q.col]) delete store[q.col][q.id];
  }
  async function fetchAll() {
    const fresh = {}; let from = 0;
    for (;;) {
      const { data, error } = await sb.from("docs").select("collection,id,data").order("collection").order("id").range(from, from + 999);
      if (error) throw error;
      data.forEach(r => { (fresh[r.collection] = fresh[r.collection] || {})[r.id] = r.data; });
      if (data.length < 1000) break; from += 1000;
    }
    goneGroups = (fresh.settings && fresh.settings.deleted && fresh.settings.deleted.groups) || [];
    const before = queue.length; queue = queue.filter(q => !isGone(q.col, q.id, q.data)); if (queue.length !== before) ls.set(QUEUE_KEY, queue);
    if (!ls.get(RESCUE_KEY, false)) {
      // Edits made while the server refused writes exist only in this phone's copy. Send them up instead of losing them.
      const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
      let n = 0;
      Object.entries(store).forEach(([col, docs]) => Object.entries(docs || {}).forEach(([id, data]) => {
        if (col === "settings" || isGone(col, id, data)) return;
        const srv = fresh[col] && fresh[col][id];
        if (!srv || !same(srv, data)) { if (!queue.some(q => q.col === col && q.id === id)) { queue.push({ op: "set", col, id, data }); n++; } }
      }));
      ls.set(QUEUE_KEY, queue); ls.set(RESCUE_KEY, true);
      if (n) setTimeout(flush, 0);
    }
    Object.keys(store).forEach(k => delete store[k]); Object.assign(store, fresh);
    queue.forEach(applyLocal); // unsent local changes stay visible
    live = true; lastError = ""; lastSync = Date.now(); ls.set(SYNC_KEY, lastSync); persist(); emitAll();
  }
  let flushing = false;
  async function flush() {
    if (flushing || !queue.length || !navigator.onLine) return;
    flushing = true;
    try {
      while (queue.length) {
        const q = queue[0]; let res;
        if (q.op === "set") res = await sb.from("docs").upsert({ collection: q.col, id: q.id, data: q.data, updated_at: new Date().toISOString() });
        else res = await sb.from("docs").delete().match({ collection: q.col, id: q.id });
        if (res.error) {
          // Offline, or refused by the server (e.g. a permission problem being fixed): keep it and try again later.
          lastError = /fetch|network|Failed/i.test(res.error.message || "") ? "" : res.error.message;
          if (lastError) console.error("Write refused, will retry", res.error);
          break;
        }
        lastError = "";
        queue.shift(); ls.set(QUEUE_KEY, queue);
      }
    } finally { flushing = false; }
  }
  setInterval(flush, 15000);
  window.umrahSync = () => ({ offline: !navigator.onLine, pending: queue.length, live, error: lastError, lastSync });

  /* Phones put an installed app to sleep in the background and the live connection dies quietly.
     Whenever the app comes back to the screen (or the signal returns), send waiting changes,
     reload everything from the server and reconnect the live feed if it dropped. */
  let channel = null, refreshing = null, lastRefresh = 0;
  function refresh(force) {
    if (!navigator.onLine || !session) return Promise.resolve();
    if (refreshing) return refreshing;
    if (!force && Date.now() - lastRefresh < 5000) return Promise.resolve();
    lastRefresh = Date.now();
    refreshing = (async () => {
      try {
        await sb.auth.getSession(); // refreshes an expired token before reading
        if (channel && channel.state !== "joined" && channel.state !== "joining") { sb.removeChannel(channel); channel = null; subscribe(); }
        await flush();
        await fetchAll();
      } catch (e) { lastError = e.message || String(e); emitAll(); }
      finally { refreshing = null; }
    })();
    return refreshing;
  }
  window.umrahRefresh = () => refresh(true);
  window.addEventListener("online", () => refresh(true));
  window.addEventListener("focus", () => refresh());
  window.addEventListener("pageshow", () => refresh());
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") refresh(); });
  // Safety net: while the app is on screen, check the server every 2 minutes even if the live feed looks fine.
  setInterval(() => { if (document.visibilityState === "visible") refresh(); }, 120000);

  function subscribe() {
    channel = sb.channel("docs-live")
      .on("postgres_changes", { event: "*", schema: "public", table: "docs" }, p => {
        const row = p.eventType === "DELETE" ? p.old : p.new; if (!row || !row.collection) return;
        if (queue.some(q => q.col === row.collection && q.id === row.id)) return; // our own pending write wins
        if (p.eventType === "DELETE") { if (store[row.collection]) delete store[row.collection][row.id]; }
        else (store[row.collection] = store[row.collection] || {})[row.id] = row.data;
        lastSync = Date.now(); ls.set(SYNC_KEY, lastSync);
        persist(); emit(row.collection);
      })
      .subscribe(status => {
        if (status === "SUBSCRIBED") fetchAll().catch(e => { lastError = e.message; });
        else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") { live = false; emitAll(); }
      });
  }

  async function start() {
    await authed;
    subscribe();
    fetchAll().catch(e => { lastError = e.message; emitAll(); });
    flush();
  }
  const started = start();

  const db = {
    collection(col) {
      return {
        onSnapshot(next) { (listeners[col] = listeners[col] || []).push(next); setTimeout(() => next(snap(col)), 0); return () => { listeners[col] = (listeners[col] || []).filter(f => f !== next); }; },
        doc(id) {
          const write = q => { applyLocal(q); persist(); queue = queue.filter(x => !(x.col === q.col && x.id === q.id)); queue.push(q); ls.set(QUEUE_KEY, queue); emit(col); flush(); return Promise.resolve(); };
          return { id, set: data => write({ op: "set", col, id, data }), delete: () => write({ op: "del", col, id }) };
        },
      };
    },
  };

  /* ---------- photos (private bucket, signed links) ---------- */
  // Links are asked for in one batch and kept for 6 of their 7 days, so a photo is downloaded once, not on every visit.
  const saved = ls.get(URL_KEY, {}), urls = {}, waiting = {}; let urlT = null;
  Object.entries(saved).forEach(([k, v]) => { if (v && v.t > Date.now()) urls[k] = v.u; else delete saved[k]; });
  async function signBatch() {
    urlT = null; const paths = Object.keys(waiting).filter(p => !waiting[p].busy).slice(0, 200); if (!paths.length) return;
    paths.forEach(p => { waiting[p].busy = true; });
    let rows = []; try { rows = (await sb.storage.from("photos").createSignedUrls(paths, 60 * 60 * 24 * 7)).data || []; } catch (e) {}
    rows.forEach(r => { if (r.signedUrl) { urls[r.path] = r.signedUrl; saved[r.path] = { u: r.signedUrl, t: Date.now() + 864e5 * 6 }; } });
    ls.set(URL_KEY, saved);
    paths.forEach(p => { const cb = waiting[p].cb; delete waiting[p]; if (urls[p] && cb) cb(); });
    if (Object.keys(waiting).length) urlT = setTimeout(signBatch, 30);
  }
  window.umrahPhotoUrl = (path, onReady) => {
    if (urls[path]) return urls[path];
    if (!waiting[path]) { waiting[path] = { cb: onReady }; if (!urlT) urlT = setTimeout(signBatch, 30); }
    return "data:image/gif;base64,R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==";
  };
  const assets = {
    async upload(blob) {
      const ext = (blob.type || "image/jpeg").split("/")[1].replace("jpeg", "jpg");
      const path = (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2)) + "." + ext;
      const { error } = await sb.storage.from("photos").upload(path, blob, { contentType: blob.type || "image/jpeg", cacheControl: "604800" });
      if (error) throw { code: /size|large/i.test(error.message) ? "too_large" : "unavailable", message: error.message };
      return { id: path, url: "" };
    },
    async delete(path) { await sb.storage.from("photos").remove([path]); },
  };
  const user = { can: async () => true, canEdit: async () => true, isOwner: async () => false, id: async () => session && session.user.id };

  window.claude = { use: async name => { await started.catch(() => {}); await authed; return name === "db" ? db : name === "user" ? user : name === "assets" ? assets : null; } };
})();
