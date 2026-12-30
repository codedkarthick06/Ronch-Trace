import test, { after } from "node:test";
import assert from "node:assert/strict";
process.env.PORT = "0";
const { server, pool, db } = await import("./serve.mjs");
const base = "http://localhost:" + server.address().port + "/api/";
after(async () => { server.close(); await pool.end(); });
let n = 0;
const pc = () => {
  let cookie = "";
  return async (path, body) => {
    const r = await fetch(base + path, { method: body ? "POST" : "GET", headers: { cookie, ...(body ? { "content-type": "application/json" } : {}) }, body: body && JSON.stringify(body) });
    const c = r.headers.get("set-cookie"); if (c) cookie = c.split(";")[0];
    return { status: r.status, ...(await r.json()) };
  };
};
const save = (p, ops, since = 0, id = "b" + n++) => p("write", { since, batches: [{ id, ops }] });
const unit = (b, x = {}) => ({ c: "units", i: b, isNew: 1, set: { board: b, open: true, createdAt: "2026-12-30T10:00:0" + (n % 10), ...x } });
const pw = { production: "prod-pass-1", quality: "qual-pass-1", admin: "admin-pass-1" };
const a = pc(), b = pc(), q = pc();

test("setup once, sign in, roles", async () => {
  assert.equal((await a("session")).setup, true);
  assert.equal((await a("sync?since=0")).status, 401);
  assert.equal((await a("setup", { code: "nope", passwords: pw })).status, 403);
  assert.equal((await a("setup", { code: "test-code", passwords: { ...pw, quality: "x" } })).status, 400);
  assert.equal((await a("setup", { code: "test-code", passwords: pw })).status, 200);
  assert.equal((await pc()("setup", { code: "test-code", passwords: pw })).status, 400);
  assert.equal((await b("login", { name: "production", password: "bad" })).status, 401);
  assert.equal((await b("login", { name: "production", password: pw.production })).status, 200);
  assert.equal((await q("login", { name: "quality", password: pw.quality })).status, 200);
  assert.equal((await save(q, [unit("Q1")])).status, 403);
  assert.equal((await save(q, [{ c: "limits", i: "P1", isNew: 1, set: { part: "P1" } }])).status, 200);
  assert.equal((await save(b, [{ c: "units", i: "Q1", del: 1 }])).status, 403);
  assert.equal((await save(b, [{ c: "meta", i: "serials", isNew: 1, set: {} }])).status, 403);
});
test("two stations change one driver without wiping each other", async () => {
  await save(b, [unit("B1")]);
  const at = (await a("sync?since=0")).rev;
  await save(b, [{ c: "units", i: "B1", set: { stage1: { verdict: "PASS" } } }]);
  await save(a, [{ c: "units", i: "B1", set: { stage2: { verdict: "PASS" } } }]);
  const d = (await a("sync?since=" + at)).docs.find((x) => x.i === "B1").d;
  assert.equal(d.stage1.verdict, "PASS"); assert.equal(d.stage2.verdict, "PASS");
});
test("duplicate board, used enclosure, deleted driver are refused", async () => {
  let r = await save(a, [unit("B1", { createdAt: "2027" })]);
  assert.equal(r.conflicts[0].doc.d.stage1.verdict, "PASS");
  await save(b, [{ c: "units", i: "B1", set: { enclosure: "E1" } }, unit("B2")]);
  r = await save(b, [{ c: "units", i: "B2", set: { enclosure: "E1" } }]);
  assert.equal(r.conflicts[0].other, "B1");
  assert.equal((await a("find?code=E1")).unit.board, "B1");
  await save(a, [{ c: "units", i: "B2", del: 1 }]);
  r = await save(b, [{ c: "units", i: "B2", set: { stage1: {} } }]);
  assert.equal(r.conflicts[0].gone, true);
});
test("a repeated save is applied once", async () => {
  await save(b, [{ c: "units", i: "B1", set: { x: 1 } }], 0, "same");
  await save(b, [{ c: "units", i: "B1", set: { x: 2 } }]);
  await save(b, [{ c: "units", i: "B1", set: { x: 1 } }], 0, "same");
  assert.equal((await a("find?code=B1")).unit.x, 2);
});
test("serials never overlap", async () => {
  const rs = await Promise.all(Array.from({ length: 12 }, () => b("serials", { part: "DC11EF313", qty: 5 })));
  assert.deepEqual(rs.map((r) => r.from).sort((x, y) => x - y), Array.from({ length: 12 }, (_, i) => i * 5 + 1));
  // A deviation (tenth letter A-E) is its own part code with its own numbers.
  assert.equal((await b("serials", { part: "DC11EF313A", qty: 5 })).from, 1);
  for (const part of ["DC11EF313F", "DC11EF3131", "DC11EF313AB"]) assert.notEqual((await b("serials", { part, qty: 5 })).status, undefined);
});
test("nobody misses a change while many PCs save, and paging works", async () => {
  let since = (await a("sync?since=0")).rev, done = false; const seen = new Set();
  const reader = (async () => { while (!done || !(await pull())) await pull(); })();
  async function pull() { const r = await a("sync?since=" + since); r.docs.forEach((d) => seen.add(d.i)); since = r.rev; return !r.docs.length; }
  await Promise.all(Array.from({ length: 200 }, (_, i) => save(b, [unit("M" + i)])));
  done = true; await reader;
  for (let i = 0; i < 200; i++) assert.ok(seen.has("M" + i), "M" + i);
  await db.q(`insert into docs select 'units','L'||g, jsonb_build_object('board','L'||g,'open',true,'createdAt','2026-11-01T'||lpad(g::text,6,'0')), nextval('rev_seq') from generate_series(1,4000) g`);
  const got = new Set(); let r, after = 0, head = 0;
  do { r = await a(`sync?since=0&after=${after}&head=${head}`); r.docs.forEach((d) => got.add(d.i)); after = r.after; head = r.head; } while (r.more);
  assert.ok([...got].filter((x) => x[0] === "L").length === 4000);
  let c = 0, u = "units?from=2026-11&to=2026-12", next = null;
  do { r = await a(u + (next ? `&at=${encodeURIComponent(next.at)}&id=${next.id}` : "")); c += r.units.length; next = r.next; } while (next);
  assert.equal(c, 4000);
});
test("password change", async () => {
  assert.equal((await b("password", { name: "admin", old: pw.production, password: "newpass-22" })).status, 403);
  assert.equal((await a("password", { name: "production", old: pw.admin, password: "newpass-22" })).status, 200);
  assert.equal((await pc()("login", { name: "production", password: "newpass-22" })).status, 200);
  assert.equal((await b("logout", {})).status, 200);
  assert.equal((await b("sync?since=0")).status, 401);
});
