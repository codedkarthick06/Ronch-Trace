/* Ronch Trace · shared records.
   Keeps a copy of the live records on this PC, sends scans to the server and
   fetches what the other PCs changed.
   - Every save is first written to this PC's own store (IndexedDB), so a scan
     survives a power cut, a reload or an internet outage, and is sent later.
   - Each save's reply also brings the other PCs' changes, so a busy station
     stays current without extra requests. A quiet one asks every 30 seconds.
   - Tabs and the two halves of a two-station screen pass changes to each other. */
(function(){
"use strict";
var COLS = ["units","boxes","batches","limits","meta"];
var cache = {}, outbox = [], listeners = [], cursor = 0, lastSync = 0, lastUse = Date.now();
var idb = null, user = null, authCb = null, started = false, syncing = null, sending = false, retryMs = 2000, timer = null;
var waiters = {}, onConflict = null, maxBatches = 100;
var chan = window.BroadcastChannel ? new BroadcastChannel("ronch-trace") : null;
COLS.forEach(function(c){ cache[c] = {}; });

function uid(){ return Date.now().toString(36) + "-" + crypto.getRandomValues(new Uint32Array(3)).join("-"); }
function err(code, message){ var e = new Error(message); e.code = code; return e; }

function api(path, body, ms){
  var ctl = new AbortController(), t = setTimeout(function(){ ctl.abort(); }, ms || 25000);
  return fetch("/api/" + path, {method: body ? "POST" : "GET", cache:"no-store", credentials:"same-origin", signal:ctl.signal,
      headers: body ? {"content-type":"application/json"} : {}, body: body ? JSON.stringify(body) : undefined})
    .then(function(r){
      return r.json().catch(function(){ throw err("unavailable", "The site did not answer (" + r.status + ")."); })
        .then(function(j){
          if(r.ok) return j;
          if(r.status === 401 && j.code === "signed-out" && user) signedOut();
          throw err(j.code || "server", j.error || ("Error " + r.status));
        });
    }, function(){ throw err("network", "No connection to the shared database."); })
    .finally(function(){ clearTimeout(t); });
}

/* ---- this PC's own store ---- */
function openIdb(){
  return new Promise(function(ok){
    var r;
    try{ r = indexedDB.open("ronch-trace-shared", 1); }catch(e){ return ok(); }
    r.onupgradeneeded = function(){ r.result.createObjectStore("docs"); r.result.createObjectStore("outbox"); r.result.createObjectStore("kv"); };
    r.onsuccess = function(){ idb = r.result; ok(); };
    r.onerror = r.onblocked = function(){ ok(); };
  });
}
function store(names, fn){
  return new Promise(function(ok, bad){
    if(!idb) return ok();
    try{
      var t = idb.transaction(names, "readwrite"), out = fn(t);
      t.oncomplete = function(){ ok(out && out.result !== undefined ? out.result : undefined); };
      t.onerror = t.onabort = function(){ bad(t.error); };
    }catch(e){ bad(e); }
  });
}
function readAll(name){
  return new Promise(function(ok){
    if(!idb) return ok([]);
    var out = [], c = idb.transaction(name).objectStore(name).openCursor();
    c.onsuccess = function(){ var x = c.result; if(!x) return ok(out); out.push([x.key, x.value]); x.continue(); };
    c.onerror = function(){ ok([]); };
  });
}

/* ---- records as this PC should see them: server copy + scans not yet sent ---- */
function live(col){
  var out = {}, k;
  for(k in cache[col]) if(cache[col][k].d) out[k] = cache[col][k].d;
  outbox.forEach(function(b){ b.ops.forEach(function(o){
    if(o.c !== col) return;
    if(o.del){ delete out[o.i]; return; }
    if(!out[o.i] && !o.isNew) return;
    var d = Object.assign({}, o.isNew ? {} : out[o.i], o.set);
    (o.unset || []).forEach(function(x){ delete d[x]; });
    out[o.i] = d;
  }); });
  return out;
}
var emitting = false, dirty = {};
function changed(col){
  dirty[col] = 1;
  if(emitting) return;
  emitting = true;
  setTimeout(function(){
    emitting = false; var d = dirty; dirty = {};
    if(started) listeners.forEach(function(l){ if(d[l.col]) l.fire(); });
  }, 0);
}

/* Take in records from the server. A copy older than ours is ignored. */
function take(docs, full){
  var puts = [];
  docs.forEach(function(r){
    if(!cache[r.c]) return;
    var had = cache[r.c][r.i];
    if(had && had.r >= r.r) return;
    var gone = r.x || (r.c === "units" && !r.d.open);
    if(gone && !had && full) return;
    // Finished drivers are not kept here; remember only the rev.
    cache[r.c][r.i] = gone ? {r:r.r} : {r:r.r, d:r.d};
    puts.push([r.c + "|" + r.i, gone ? null : cache[r.c][r.i]]);
    changed(r.c);
  });
  return puts;
}
function persist(puts, clear){
  if(!puts.length && !clear && !cursor) return;
  var cur = cursor;
  store(["docs","kv"], function(t){
    var s = t.objectStore("docs");
    if(clear) s.clear();
    puts.forEach(function(p){ if(p[1]) s.put(p[1], p[0]); else s.delete(p[0]); });
    t.objectStore("kv").put(cur, "cursor");
  }).catch(function(){});
}

function applyDelta(since, res){
  if(since > cursor) return false;           // a sibling is ahead; our own sync will catch up
  var puts = take(res.docs);
  if(res.rev > cursor) cursor = res.rev;
  if(!res.more) lastSync = Date.now();
  persist(puts);
  return true;
}
function got(since, res){
  applyDelta(since, res);
  if(chan) chan.postMessage({t:"delta", since:since, res:res});
}

function fullLoad(){
  var all = [];
  function page(after, head){
    return api("sync?since=0&after=" + after + "&head=" + head).then(function(r){
      all = all.concat(r.docs);
      if(r.more) return page(r.after, r.head);
      COLS.forEach(function(c){ cache[c] = {}; changed(c); });
      cursor = r.rev; lastSync = Date.now();
      persist(take(all, true), true);
    });
  }
  return page(0, 0);
}
function sync(){
  if(syncing) return syncing;
  function step(){
    var since = cursor;
    // An empty database has no rev yet, so the first load is simply repeated.
    if(!since) return fullLoad();
    return api("sync?since=" + since).then(function(r){
      if(r.reset){ cursor = 0; return fullLoad(); }
      got(since, r);
      if(r.more) return step();
    });
  }
  syncing = step().finally(function(){ syncing = null; });
  return syncing;
}

/* ---- sending ---- */
function withLock(fn){
  return navigator.locks ? navigator.locks.request("ronch-trace-send", fn) : fn();
}
function settle(ids, e){
  ids.forEach(function(id){ var w = waiters[id]; if(!w) return; delete waiters[id]; if(e) w.bad(e); else w.ok(); });
}
function drop(ids){
  outbox = outbox.filter(function(b){ return ids.indexOf(b.id) < 0; });
  return store(["outbox"], function(t){ ids.forEach(function(id){ t.objectStore("outbox").delete(id); }); }).catch(function(){});
}
function send(){
  if(sending || !user || !outbox.length) return;
  sending = true;
  var part = [];
  withLock(function(){
    // Another tab may have sent these while we waited for our turn.
    part = []; var n = 0;
    outbox.every(function(b){ if(part.length && (n + b.ops.length > 400 || part.length >= maxBatches)) return false; part.push(b); n += b.ops.length; return true; });
    if(!part.length) return;
    var since = cursor;
    return api("write", {since:since, batches:part}).then(function(r){
      var ids = part.map(function(b){ return b.id; });
      (r.conflicts || []).forEach(function(c){ conflict(c, true); });
      if(chan && r.conflicts && r.conflicts.length) chan.postMessage({t:"conflicts", list:r.conflicts});
      if(r.sync && !r.sync.reset) got(since, r.sync);
      else sync().catch(function(){});
      if(r.sync && r.sync.more) sync().catch(function(){});
      return drop(ids).then(function(){
        settle(ids); COLS.forEach(changed);
        if(chan) chan.postMessage({t:"sent", ids:ids});
      });
    });
  }).then(function(){ sending = false; retryMs = 2000; if(outbox.length) send(); else maxBatches = 100; }, function(e){
    sending = false;
    if(e.code === "permission-denied" || e.code === "invalid"){
      // Refused for good: find the one bad save instead of blocking the rest.
      if(part.length === 1){ var id = part[0].id; drop([id]).then(function(){ settle([id], e); if(chan) chan.postMessage({t:"refused", id:id, code:e.code, message:e.message}); COLS.forEach(changed); send(); }); return; }
      maxBatches = 1; return send();
    }
    if(e.code === "signed-out") return;
    // Network or server trouble: everything stays queued and is tried again.
    setTimeout(send, retryMs); retryMs = Math.min(retryMs * 2, 30000);
  });
}
function conflict(c, mine){
  if(c.doc){ delete cache[c.c][c.i]; persist(take([c.doc])); }
  else delete cache[c.c][c.i];
  changed(c.c);
  if(mine && onConflict) setTimeout(function(){ onConflict(c); }, 50);
}

function commit(ops){
  if(!ops.length) return Promise.resolve();
  var b = {id:uid(), at:Date.now(), ops:ops};
  lastUse = Date.now();
  outbox.push(b);
  var p = new Promise(function(ok, bad){ waiters[b.id] = {ok:ok, bad:bad}; });
  store(["outbox"], function(t){ t.objectStore("outbox").put(b, b.id); })
    .catch(function(){}).then(function(){ if(chan) chan.postMessage({t:"queued", b:b}); send(); });
  return p;
}
/* Only the fields that changed are sent, so two stations working on the same
   driver never wipe out each other's results. base = the copy last seen. */
function diff(base, next){
  var set = {}, unset = [], k;
  for(k in next) if(k !== "_ts" && JSON.stringify(next[k]) !== JSON.stringify(base[k])) set[k] = next[k];
  for(k in base) if(k !== "_ts" && !(k in next)) unset.push(k);
  return {set:set, unset:unset};
}

if(chan) chan.onmessage = function(ev){
  var m = ev.data;
  if(m.t === "auth"){ location.reload(); return; }
  if(m.t === "signedin"){ if(!user) location.reload(); return; }
  if(!started) return;
  if(m.t === "delta") applyDelta(m.since, m.res);
  if(m.t === "queued" && !outbox.some(function(b){ return b.id === m.b.id; })){ outbox.push(m.b); m.b.ops.forEach(function(o){ changed(o.c); }); }
  if(m.t === "sent"){ outbox = outbox.filter(function(b){ return m.ids.indexOf(b.id) < 0; }); settle(m.ids); COLS.forEach(changed); }
  if(m.t === "refused"){ outbox = outbox.filter(function(b){ return b.id !== m.id; }); settle([m.id], err(m.code, m.message)); COLS.forEach(changed); }
  if(m.t === "conflicts") m.list.forEach(function(c){ conflict(c, false); });
};

/* A quiet PC asks for news every 30 s; one nobody has touched for a while asks
   less often, which saves Netlify credits overnight. */
["keydown","pointerdown"].forEach(function(n){ window.addEventListener(n, function(){
  var idle = Date.now() - lastUse; lastUse = Date.now();
  if(idle > 6e5 && started && user) sync().catch(function(){});
}, true); });
function pollMs(){ var idle = Date.now() - lastUse; return idle > 36e5 ? 6e5 : idle > 6e5 ? 12e4 : 3e4; }
function tick(){
  if(started && user && Date.now() - lastSync >= pollMs() - 1000 && navigator.onLine){
    // The two halves of one screen would otherwise ask at the same moment.
    setTimeout(function(){ if(Date.now() - lastSync >= pollMs() - 1000) sync().catch(function(){}); }, Math.random() * 1500);
  }
}
window.addEventListener("online", function(){ retryMs = 2000; send(); if(started && user) sync().catch(function(){}); });

/* ---- sign-in ---- */
function signedOut(){ user = null; store(["kv"], function(t){ t.objectStore("kv").delete("user"); }).catch(function(){}); authCb(null); }
function signedIn(name){
  user = name;
  store(["kv"], function(t){ t.objectStore("kv").put(name, "user"); }).catch(function(){});
  authCb(name);
}

function hello(name){
  if(chan) chan.postMessage({t:"signedin"});
  if(!started) return signedIn(name);
  // Signed out in the middle of work: start clean, the unsent scans are kept.
  store(["kv"], function(t){ t.objectStore("kv").put(name, "user"); }).catch(function(){}).then(function(){ location.reload(); });
}

window.TraceCloud = {
  /* cb(name | null, {setup, error}) — called at start and whenever sign-in changes */
  auth: function(cb){
    authCb = cb;
    openIdb().then(function(){ return store(["kv"], function(t){ return t.objectStore("kv").get("user"); }).catch(function(){}); })
      .then(function(saved){
        return api("session", null, 10000).then(function(r){
          if(r.user) signedIn(r.user); else { if(saved) store(["kv"], function(t){ t.objectStore("kv").delete("user"); }).catch(function(){}); cb(null, {setup:r.setup}); }
        }, function(e){
          // No internet at start-up: carry on with this PC's copy.
          if(saved){ user = saved; cb(saved); } else cb(null, {error:e.message});
        });
      });
  },
  signIn: function(name, password){ return api("login", {name:name, password:password}).then(function(r){ hello(r.user); }); },
  setup: function(code, passwords){ return api("setup", {code:code, passwords:passwords}).then(function(r){ hello(r.user); }); },
  changePassword: function(old, password, name){ return api("password", {old:old, password:password, name:name}); },
  signOut: function(){
    if(outbox.length) return Promise.reject(err("busy", outbox.length + " save(s) are still waiting to be sent. Wait until they are sent, then sign out."));
    return api("logout", {}).then(function(){
      return store(["docs","kv"], function(t){ t.objectStore("docs").clear(); t.objectStore("kv").clear(); }).catch(function(){});
    }).then(function(){ if(chan) chan.postMessage({t:"auth"}); });
  },
  /* Load this PC's copy, bring it up to date, then start the listeners. */
  start: function(){
    if(started) return Promise.resolve();
    return Promise.all([readAll("docs"), readAll("outbox"), store(["kv"], function(t){ return t.objectStore("kv").get("cursor"); }).catch(function(){})])
      .then(function(r){
        r[0].forEach(function(x){ var i = x[0].indexOf("|"), c = x[0].slice(0, i); if(cache[c]) cache[c][x[0].slice(i + 1)] = x[1]; });
        outbox = r[1].map(function(x){ return x[1]; }).sort(function(a, b){ return a.at - b.at; });
        cursor = r[2] || 0;
        return sync().catch(function(e){ if(!cursor) throw e; });
      }).then(function(){
        started = true; listeners.forEach(function(l){ l.fire(); });
        timer = timer || setInterval(tick, 5000); send();
      });
  },
  /* opt: {order, desc, limit, keep(d)} ; cb([[id, data], …]) */
  listen: function(col, opt, cb){
    listeners.push({col:col, fire:function(){
      var m = live(col), a = Object.keys(m).map(function(k){ return [k, JSON.parse(JSON.stringify(m[k]))]; });
      if(opt.keep) a = a.filter(function(x){ return opt.keep(x[1]); });
      if(opt.order) a.sort(function(x, y){ var p = x[1][opt.order] || "", q = y[1][opt.order] || ""; return p < q ? 1 : p > q ? -1 : 0; });
      cb(opt.limit ? a.slice(0, opt.limit) : a);
    }});
  },
  commit: commit, diff: diff,
  waiting: function(){ return outbox.length; },
  oldestWaiting: function(){ return outbox.length ? outbox[0].at : 0; },
  retry: function(){ retryMs = 2000; send(); },
  onConflict: function(f){ onConflict = f; },
  /* Before a scan is judged: make sure this PC is not working from old news. */
  fresh: function(maxAge, ms){
    if(!started || Date.now() - lastSync < maxAge || !navigator.onLine) return Promise.resolve();
    return Promise.race([sync().catch(function(){}), new Promise(function(ok){ setTimeout(ok, ms); })]);
  },
  find: function(code){ return api("find?code=" + encodeURIComponent(code), null, 8000).then(function(r){ return r.unit; }); },
  serials: function(part, qty){ return api("serials", {part:part, qty:qty}); },
  units: function(from, to, max){
    var out = [];
    function page(n){
      return api("units?from=" + encodeURIComponent(from || "") + "&to=" + encodeURIComponent(to || "") +
        (n ? "&at=" + encodeURIComponent(n.at) + "&id=" + encodeURIComponent(n.id) : "")).then(function(r){
        out = out.concat(r.units);
        return r.next && out.length < max ? page(r.next) : out.slice(0, max);
      });
    }
    return page(null);
  }
};
})();
