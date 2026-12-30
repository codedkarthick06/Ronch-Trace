// Whole-line test in real browsers: node tests/e2e.mjs (same DATABASE_URL as serve.mjs)
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const { chromium } = createRequire("/opt/node22/lib/node_modules/")("playwright");
process.env.PORT = "0";
const { server, stats, pool, db } = await import("./serve.mjs");
const base = "http://localhost:" + server.address().port + "/";
const br = await chromium.launch(); const errs = [];
const pw = { production: "prod-pass-1", quality: "qual-pass-1", admin: "admin-pass-1" };
const step = (m) => console.log("ok  " + m);
async function pc(name) {
  const cx = await br.newContext({ viewport: { width: 1366, height: 768 } }), p = await cx.newPage(); p.setDefaultTimeout(12000);
  p.on("pageerror", (e) => errs.push(name + ": " + e.message)); p.on("dialog", (d) => d.accept(d.type() === "prompt" ? "DELETE" : undefined));
  await p.goto(base); p.cx = cx; return p;
}
const signIn = async (p, who) => { await p.waitForSelector("#cloudSignIn:not(.hide)"); await p.selectOption("#loginUser", who); await p.fill("#loginPass", pw[who]); await p.press("#loginPass", "Enter"); await p.waitForSelector("#pick:not(.hide)"); };
const station = async (p, k) => { await p.click(`[data-key=${k}]`); await p.evaluate(() => acceptBadge("OP-1001")); };
const band = (p) => p.evaluate(() => el("bandTitle").textContent + " | " + el("bandBody").textContent);
const scan = async (p, c) => { await p.evaluate((x) => handleScan(x), c); await p.waitForFunction(() => !SCAN_WAITING && !/Checking/.test(el("bandTitle").textContent)); return band(p); };
const quiet = async (p) => { await p.waitForTimeout(400); await p.waitForFunction(() => !TraceCloud.waiting() && !Object.keys(INFLIGHT).length, null, { timeout: 40000 }); };
const pass = (p) => p.evaluate(() => passButton());
// The DTM-1's own line, with the output voltage to be read, and its P or F.
const dtm = (vdc, end = "P") => `#AA<+243.4>BB<0.0767>CC<+18.03>DD<0.9639>EE<+49.96>FF<+${vdc}>GG<+0.4266>HH<+15.55>II<+86.22>SS<+109.1>KK<1.5967>LL<+18.17>$${end}`;
const tester = (p) => p.evaluate(() => { A.connected = true; anCfg().settle = 0.6; });
const read = async (p, vdc = 36.46, end = "P") => { await p.evaluate(() => { el("bandTitle").textContent = ""; }); await (await p.evaluate(() => EMBED) ? pass(p) : p.keyboard.press("Enter"));
  for (let i = 0; i < 30 && !/PASS|FAIL|No result/.test(await band(p)); i++) { await p.evaluate((f) => f && feedAnalyser(f), vdc ? dtm(vdc, end) : ""); await p.waitForTimeout(60); } return band(p); };
const B = (n) => "B-DA17GG326-" + String(n).padStart(6, "0"), E = (n) => "E-DA17GG326-" + String(n).padStart(6, "0");
try {
  const adm = await pc("admin");
  await adm.waitForSelector("#cloudSetup:not(.hide)");
  await adm.screenshot({ path: (process.env.SHOTS || "/tmp") + "/setup.png" });
  await adm.fill("#setupCode", "test-code"); for (const k in pw) await adm.fill("#setup_" + k, pw[k]);
  await adm.click("text=Save and start"); await adm.waitForSelector("#pick:not(.hide)"); step("first-time setup");
  const P = {}; for (const k of ["MI", "PCBA", "HIPOT", "AGEING_IN", "AGEING_OUT", "FINAL", "PACKING"]) { P[k] = await pc(k); await signIn(P[k], "production"); await station(P[k], k); }
  await adm.evaluate(() => { db.settings.minAgeingMinutes = 0; db.settings.boxQuantity = 2; save(); }); await quiet(adm);
  step("8 PCs signed in");
  await scan(P.MI, B(639)); await quiet(P.MI); await tester(P.PCBA);
  assert.match(await scan(P.PCBA, B(639)), /Test limits missing.*no limits/);
  await adm.evaluate(() => { for (const p of ["DA17GG326", "DA17NG314"]) setLimit(p, "PCBA", "VAC", 220, 250); }); await quiet(adm); await P.PCBA.evaluate(() => TraceCloud.fresh(0, 5000));
  await P.PCBA.waitForFunction(() => db.limits.DA17GG326); assert.match(await scan(P.PCBA, B(639)), /no output limit/);
  await adm.evaluate(() => { for (const p of ["DA17GG326", "DA17NG314"]) { setLimit(p, "PCBA", "VDC", 34, 40); setLimit(p, "PCBA", "EFF", 84, ""); } }); await quiet(adm); await P.PCBA.evaluate(() => TraceCloud.fresh(0, 5000));
  await P.PCBA.waitForFunction(() => db.limits.DA17GG326.PCBA.EFF); step("PCBA refuses a model without input and output limits");

  for (const n of [640, 641]) assert.match(await scan(P.MI, B(n)), /MI Line recorded/i);
  await quiet(P.MI);
  assert.match(await scan(P.PCBA, B(639)), /(?!not)/); assert.equal(await P.PCBA.evaluate(() => pending && pending.board), B(639));
  assert.match(await read(P.PCBA), /PASS/); await quiet(P.PCBA); step("board scanned at MI is known at PCBA straight away");
  await scan(P.PCBA, B(640)); assert.match(await read(P.PCBA), /PASS/); await quiet(P.PCBA);
  for (const n of [639, 640]) { await scan(P.HIPOT, B(n)); await scan(P.HIPOT, E(n)); assert.equal(await P.HIPOT.evaluate(() => pending && pending.board), B(n), await band(P.HIPOT)); await pass(P.HIPOT); await quiet(P.HIPOT); }
  for (const n of [639, 640]) await scan(P.AGEING_IN, E(n)); await quiet(P.AGEING_IN);
  await P.AGEING_OUT.evaluate(() => { ageingMinsForUnit = () => 0; });
  for (const k of ["AGEING_OUT", "FINAL"]) for (const n of [639, 640]) { await scan(P[k], E(n)); assert.ok(await P[k].evaluate(() => pending), k + " " + await band(P[k])); await pass(P[k]); await quiet(P[k]); }
  await P.PACKING.evaluate(() => TraceCloud.fresh(0, 5000));
  await P.PACKING.waitForFunction(() => db.settings.boxQuantity === 2);
  for (const n of [639, 640]) await scan(P.PACKING, E(n)); await quiet(P.PACKING);
  const u = (await db.q(`select data from docs where id=$1`, [B(639)]))[0].data;
  assert.ok(u.packing && u.stage1 && u.stage2 && u.ageingResult && u.stage4 && u.open === false, JSON.stringify(u)); step("two drivers go from MI to packed box, every stage kept: " + u.packing.boxId);

  assert.match(await scan(P.MI, B(639)), /Already recorded/);
  await P.MI.evaluate(async (b) => { await TraceCloud.fresh(0, 5000); await new Promise((r) => setTimeout(r, 100)); delete db.units[b]; delete SHADOW.units[b]; }, B(639));
  await scan(P.MI, B(639)); await P.MI.waitForFunction(() => /DUPLICATE/.test(el("bandTitle").textContent)); step("packed serial scanned again at MI: " + await band(P.MI));
  await scan(P.HIPOT, B(641)); assert.match(await band(P.HIPOT), /PCBA not passed/); step("gate still blocks an untested board");

  stats.down = true;
  await scan(P.MI, B(700)); await P.MI.waitForTimeout(600);
  await P.MI.reload(); await P.MI.waitForSelector("#signin:not(.hide)", { timeout: 20000 }).catch(async (e) => { console.log(await P.MI.evaluate(() => document.body.innerText.slice(0, 300))); throw e; });
  assert.equal(await P.MI.evaluate((b) => !!db.units[b] && TraceCloud.waiting(), B(700)), 1); step("outage: scan survives a page reload on the PC");
  stats.down = false; await P.MI.evaluate(() => TraceCloud.retry()); await quiet(P.MI);
  await scan(P.PCBA, B(700)); assert.equal(await P.PCBA.evaluate(() => pending && pending.board), B(700)); assert.match(await read(P.PCBA), /PASS/); await quiet(P.PCBA); step("and reaches PCBA after the outage");

  const d = await P.MI.cx.newPage(); d.on("pageerror", (e) => errs.push("dual: " + e.message));
  await d.addInitScript(() => localStorage.setItem("ronch-trace-dual-v1", localStorage.getItem("ronch-trace-dual-v1") || JSON.stringify({ pair: "MI+PCBA" })));
  const fr = async (k) => { const f = await P.MI.cx.newPage(); f.on("pageerror", (e) => errs.push(e.message)); await f.goto(base + `index.html?embed=${k === "MI" ? "L" : "R"}&station=${k}`); await f.waitForSelector("#signin:not(.hide)"); await f.evaluate(() => acceptBadge("OP-7")); return f; };
  const L = await fr("MI"), R = await fr("PCBA"); const before = { ...stats.api };
  await scan(L, B(800)); await quiet(L); await R.waitForFunction((b) => !!db.units[b], B(800), { timeout: 3000 });
  await tester(R); await R.evaluate(() => { document.body.focus(); }); await scan(R, B(800)); assert.match(await read(R), /PASS/); await quiet(R);
  await L.waitForFunction((b) => db.units[b]?.stage1, B(800), { timeout: 3000 });
  step("two halves of one PC share instantly; server calls used: " + JSON.stringify(Object.fromEntries(Object.entries(stats.api).map(([k, v]) => [k, v - (before[k] || 0)]).filter((x) => x[1]))));

  await adm.evaluate(() => new Promise((ok) => loadRange("2020", "2099", (n, e) => ok([n, e])))).then((r) => { assert.equal(r[1], null); assert.ok(r[0] >= 5); step("report loads packed drivers too: " + r[0]); });
  await adm.evaluate(() => new Promise((ok) => allocateCloud("DA17GG326", 12, ok))).then((b) => assert.equal(b.from, 1)); await quiet(adm);
  assert.equal(await adm.evaluate(() => TraceCloud.fresh(0, 5000).then(() => nextSerial("DA17GG326"))), 13); step("QR serials reserved on the server");

  // Deviation letter: labels made from the drop-downs run through the line like any other.
  await adm.evaluate(() => { el("qrPanel").classList.remove("hide"); renderQr(); });
  for (const [i, v] of [..."DA1NGG314"].entries()) if (i !== 3) await adm.evaluate(([i, v]) => { el("qrPick" + i).value = v; }, [i, v]);
  await adm.evaluate(() => { el("qrPick3").value = "7"; el("qrPick4").value = "N"; el("qrPick9").value = "C"; qrPicked(); });
  assert.equal(await adm.evaluate(() => el("qrPart").value), "DA-17-NG-314-C");
  assert.match(await adm.evaluate(() => el("qrInfo").textContent), /15 W.*Deviation C/);
  await adm.evaluate(() => { el("qrQty").value = 2; qrGenerate(); }); await adm.waitForFunction(() => LAST_BATCH && LAST_BATCH.batch.part === "DA17NG314C");
  assert.deepEqual(await adm.evaluate(() => batchCodes(LAST_BATCH.batch, "both").slice(0, 2).map((x) => x.code)), ["B-DA17NG314C-000001", "E-DA17NG314C-000001"]);
  await adm.evaluate(() => { el("qrPart").value = "DB-13-FH-513"; qrPickSync(); });
  assert.equal(await adm.evaluate(() => el("qrPick1").value + el("qrPick8").value + el("qrPick9").value), "B3");
  assert.deepEqual(await adm.evaluate(() => ["B-DA17NG314C-000001", "BDA17NG314000001", "B-DA17NG314F-000001"].map((x) => { const c = classify(x); return [c.partCode, c.wellFormed]; })),
    [["DA17NG314C", true], ["DA17NG314", true], ["DA17NG314", false]]);
  assert.deepEqual(await adm.evaluate(() => { const a = db.ageingMins, l = db.limits; db.ageingMins = { DA17NG314: 45, DA17NG314D: 90 }; db.limits = { DA17NG314: { PCBA: { VAC: { lo: 1, hi: 2 } } } };
    const r = [ageingMinsFor("DA17NG314C"), ageingMinsFor("DA17NG314D"), !!limitsFor("DA17NG314C", "PCBA"), limitsFor("DB17NG314C", "PCBA")]; db.ageingMins = a; db.limits = l; return r; }), [45, 90, true, null]);
  await quiet(adm); step("deviation codes built from the drop-downs, standard codes read as before");
  const D = (k, n = 1, dev = "C") => `${k}-DA17NG314${dev}-00000${n}`;
  await scan(P.MI, D("B")); await quiet(P.MI); await scan(P.PCBA, D("B")); assert.match(await read(P.PCBA), /PASS/); await quiet(P.PCBA);
  await scan(P.HIPOT, D("B")); assert.match(await scan(P.HIPOT, D("E", 1, "")), /differs on deviation/);
  await scan(P.HIPOT, D("B")); await scan(P.HIPOT, D("E")); assert.equal(await P.HIPOT.evaluate(() => pending && pending.board), D("B")); await pass(P.HIPOT); await quiet(P.HIPOT);
  await scan(P.AGEING_IN, D("E")); await quiet(P.AGEING_IN);
  assert.equal(await P.AGEING_IN.evaluate((b) => !!db.units[b].ageingIn, D("B")), true); step("deviation driver reaches ageing; a housing without the letter is refused");
  await adm.evaluate(() => TraceCloud.fresh(0, 5000)); await adm.waitForFunction((b) => !!db.units[b], D("B"));

  // The limits decide; nothing the operator presses or scans can.
  const Q = P.PCBA, seen = () => Q.evaluate((b) => db.units[b].stage1, B(641)); await Q.evaluate(() => { A.samples = []; });
  await scan(Q, B(641)); await Q.evaluate(() => { recordVerdict("PASS"); recordVerdict("FAIL", "x"); showFailCodes(); }); await Q.evaluate(() => handleScan("CMD-FAIL")); await Q.keyboard.press("1"); await Q.evaluate(() => resetScanBuffer());
  assert.equal(await seen(), null); assert.equal(await Q.evaluate(() => failRowOpen()), false);
  await Q.evaluate((f) => feedAnalyser(f), dtm(36.46)); assert.match(await read(Q, 0), /No result.*no readings/); assert.equal(await seen(), null);
  await Q.keyboard.press("Space"); assert.match(await band(Q), /Cancelled/); assert.equal(await seen(), null); step("no reading, cancel, or operator key gives no verdict; the previous driver's reading is not used");
  await scan(Q, B(641)); assert.match(await read(Q, 12.5, "P"), /FAIL.*Output voltage 12.5 V \(limit 34 to 40\)/); await quiet(Q);
  const f1 = (await db.q(`select data from docs where id=$1`, [B(641)]))[0].data;
  assert.deepEqual([f1.stage1.verdict, f1.stage1.decidedBy, f1.stage1.machineStatus, f1.stage1.failCode, f1.stage1.measurements.length, f1.status], ["FAIL", "limits", "PASS", "LIMIT-VDC", 12, "REWORK"]);
  const g = (await db.q(`select data from docs where id=$1`, [B(700)]))[0].data.stage1; assert.deepEqual([g.verdict, g.decidedBy, g.measurements.length], ["PASS", "limits", 12]); step("limits decide PCBA pass and fail; readings and status are stored");

  const idle = { ...stats.api }; await new Promise((r) => setTimeout(r, 5000));
  step("calls in 5 s with 10 open screens idle: " + JSON.stringify(Object.entries(stats.api).map(([k, v]) => [k, v - (idle[k] || 0)]).filter((x) => x[1])));
  await adm.evaluate(() => { el("delFrom").value = "2020-01-01"; el("delTo").value = "2099-01-01"; delRun(); }); await quiet(adm);
  assert.equal((await db.q(`select 1 from docs where col='units' and not deleted`)).length, 0); step("admin delete clears the records everywhere");
  assert.deepEqual(errs, []); console.log("ALL PASSED");
} catch (e) { console.log("FAILED", e.message, errs); process.exitCode = 1; }
await br.close(); server.close(); await pool.end();
