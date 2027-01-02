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
// The DTM-1's own line. It says P (pass) whatever it measures.
const dtm = (vdc, { iac = 0.0767, idc = 0.4266, eff = 86.22 } = {}) => `#AA<+243.4>BB<${iac}>CC<+18.03>DD<0.9639>EE<+49.96>FF<+${vdc}>GG<+${idc}>HH<+15.55>II<+${eff}>KK<1.5967>LL<+18.17>$P`;
const EMPTY = dtm(0, { iac: 0, idc: 0 });
const tester = (p) => p.evaluate(() => { A.connected = true; anCfg().settle = 0.4; });
const line = (p, f) => p.evaluate((x) => feedAnalyser(x), f);
const until = async (p, f, re) => { for (let i = 0; i < 60 && !re.test(await band(p)); i++) { await line(p, f); await p.waitForTimeout(50); } const b = await band(p); assert.match(b, re); return b; };
// Previous driver off, scan, connect the driver: the result must come by itself.
const test = async (p, code, f = dtm(36.46), re = /PASS →/) => { await line(p, EMPTY); assert.match(await scan(p, code), /Connect the driver/); return until(p, f, re); };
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
  await adm.evaluate(() => { for (const m of ["75W 700mA", "15W 700mA"]) { setLimit(m, "PCBA", "PAC", 10, 25); setLimit(m, "PCBA", "VDC", 34, 40); setLimit(m, "PCBA", "EFF", 84, ""); } }); await quiet(adm);
  await tester(P.PCBA); await P.PCBA.evaluate(() => TraceCloud.fresh(0, 5000)); await P.PCBA.waitForFunction(() => db.limits["15W 700mA"]);

  for (const n of [639, 640, 641]) assert.match(await scan(P.MI, B(n)), /MI Line recorded/i);
  await quiet(P.MI);
  await test(P.PCBA, B(639)); await quiet(P.PCBA); step("board scanned at MI is known at PCBA straight away");
  await test(P.PCBA, B(640)); await quiet(P.PCBA);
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
  await test(P.PCBA, B(700)); await quiet(P.PCBA); step("and reaches PCBA after the outage");

  const d = await P.MI.cx.newPage(); d.on("pageerror", (e) => errs.push("dual: " + e.message));
  await d.addInitScript(() => localStorage.setItem("ronch-trace-dual-v1", localStorage.getItem("ronch-trace-dual-v1") || JSON.stringify({ pair: "MI+PCBA" })));
  const fr = async (k) => { const f = await P.MI.cx.newPage(); f.on("pageerror", (e) => errs.push(e.message)); await f.goto(base + `index.html?embed=${k === "MI" ? "L" : "R"}&station=${k}`); await f.waitForSelector("#signin:not(.hide)"); await f.evaluate(() => acceptBadge("OP-7")); return f; };
  const L = await fr("MI"), R = await fr("PCBA"); const before = { ...stats.api };
  await scan(L, B(800)); await quiet(L); await R.waitForFunction((b) => !!db.units[b], B(800), { timeout: 3000 });
  await tester(R); await test(R, B(800)); await quiet(R);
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
  await scan(P.MI, D("B")); await quiet(P.MI); await test(P.PCBA, D("B")); await quiet(P.PCBA);
  await scan(P.HIPOT, D("B")); assert.match(await scan(P.HIPOT, D("E", 1, "")), /differs on deviation/);
  await scan(P.HIPOT, D("B")); await scan(P.HIPOT, D("E")); assert.equal(await P.HIPOT.evaluate(() => pending && pending.board), D("B")); await pass(P.HIPOT); await quiet(P.HIPOT);
  await scan(P.AGEING_IN, D("E")); await quiet(P.AGEING_IN);
  assert.equal(await P.AGEING_IN.evaluate((b) => !!db.units[b].ageingIn, D("B")), true); step("deviation driver reaches ageing; a housing without the letter is refused");
  await adm.evaluate(() => TraceCloud.fresh(0, 5000)); await adm.waitForFunction((b) => !!db.units[b], D("B"));

  // The limits decide at PCBA, and nothing the operator presses or scans can.
  const Q = P.PCBA, doc = async (p, id) => { await quiet(p); return (await db.q(`select data from docs where id=$1`, [id]))[0].data; };
  const V = async (n) => { const x = (await doc(Q, B(n))).stage1; return x && [x.verdict, x.decidedBy, x.failCode, x.measurements.length]; };
  for (let n = 901; n < 910; n++) await scan(P.MI, B(n)); await quiet(P.MI);
  // 639 etc. passed above; the last driver is still connected when the next label is scanned.
  await line(Q, EMPTY); await until(Q, dtm(36.46), /./); await scan(Q, B(901)); await until(Q, dtm(36.46), /PASS →/);
  assert.match(await scan(Q, B(902)), /Change the driver/); for (let i = 0; i < 14; i++) { await line(Q, dtm(36.46)); await Q.waitForTimeout(50); }
  assert.match(await band(Q), /Change the driver/); assert.ok(!(await V(902))); await line(Q, EMPTY);
  assert.match(await until(Q, dtm(12.5), /FAIL ·/), /OUTPUT-VOLTAGE-LOW → repair bench.*Output voltage 12.5 V \(34 to 40\)/);
  assert.deepEqual(await V(901), ["PASS", "limits", null, 12]); assert.deepEqual(await V(902), ["FAIL", "limits", "OUTPUT-VOLTAGE-LOW", 12]);
  const f2 = await doc(Q, B(902)); assert.equal(f2.status, "REWORK"); assert.equal(f2.rejections.length, 1); assert.equal(f2.rejections[0].failCode, "OUTPUT-VOLTAGE-LOW");
  assert.match(await Q.evaluate(() => el("analyserPanel").textContent), /Last result · B-DA17GG326-000902/); assert.match(await scan(Q, B(902)), /repair bench/i);
  step("PCBA: the driver before is never judged for the next one; a fail gets its reason and goes to the repair bench");
  await line(Q, EMPTY); await scan(Q, B(903)); await Q.evaluate(() => { recordVerdict("PASS"); recordVerdict("FAIL", "x"); showFailCodes(); }); await Q.evaluate(() => handleScan("CMD-FAIL"));
  assert.equal(await Q.evaluate(() => failRowOpen()), false); await Q.keyboard.press("Space"); assert.match(await band(Q), /Cancelled/); assert.ok(!(await V(903)));
  await scan(Q, B(903)); for (let i = 0; i < 6; i++) { await line(Q, dtm(20)); await Q.waitForTimeout(50); } await until(Q, dtm(36.46), /PASS →|FAIL ·/); assert.equal((await V(903))[0], "PASS"); // slow start, good on the second reading
  await line(Q, EMPTY); await scan(Q, B(904)); for (let i = 0; i < 12; i++) { await line(Q, EMPTY); await Q.waitForTimeout(50); } assert.match(await band(Q), /Connect the driver/);
  await Q.keyboard.press("Enter"); await until(Q, EMPTY, /FAIL ·/); assert.deepEqual(await V(904), ["FAIL", "limits", "NO-OUTPUT", 12]); // dead driver
  await scan(Q, B(906)); await line(Q, dtm(36.46)); assert.match(await band(Q), /Testing/); await line(Q, EMPTY); assert.match(await band(Q), /disconnected/); await Q.evaluate(() => { A.samples = []; }); await Q.keyboard.press("Enter");
  for (let i = 0; i < 30 && !/No result/.test(await band(Q)); i++) await Q.waitForTimeout(50); assert.match(await band(Q), /no readings/); assert.ok(!(await V(906)));
  await Q.keyboard.press("Escape"); await Q.evaluate(() => { A.connected = false; }); assert.match(await scan(Q, B(906)), /not connected/); await tester(Q);
  await scan(P.MI, "B-DA17CC314-000001"); await quiet(P.MI); await Q.evaluate(() => TraceCloud.fresh(0, 5000)); assert.match(await scan(Q, "B-DA17CC314-000001"), /limits missing.*no limits/);
  step("PCBA: no key or card gives a verdict; slow start, dead driver, lost connection and missing limits are handled");

  // Final testing: the same, once a tester is connected there.
  await P.AGEING_OUT.evaluate(() => TraceCloud.fresh(0, 5000)); await scan(P.AGEING_OUT, D("E")); await pass(P.AGEING_OUT); await quiet(P.AGEING_OUT);
  const F = P.FINAL; await F.evaluate(() => TraceCloud.fresh(0, 5000)); await tester(F);
  await test(F, D("E"), dtm(36.46, { eff: 70 }), /FAIL ·/); const fd = await doc(F, D("B"));
  assert.deepEqual([fd.stage4.verdict, fd.stage4.decidedBy, fd.stage4.failCode, fd.stage4.outOfLimits, fd.status, fd.stage4.measurements.length], ["FAIL", "limits", "EFFICIENCY-LOW", "EFF", "REWORK", 12]);
  assert.match(await F.evaluate(() => { repUnit = null; return lastRejection(db.units["B-DA17NG314C-000001"]).stage; }), /Final/);
  assert.ok(await adm.evaluate(async () => { await TraceCloud.fresh(0, 5000); const w = reportSheets(Object.values(db.units)); return JSON.stringify(w).includes("Decided By"); }));
  assert.deepEqual(await F.evaluate(() => { const a = db.limits; db.limits = JSON.parse(JSON.stringify(a)); db.limits.DA17NG314 = { FINAL: { EFF: { lo: 90, hi: null } } }; const x = [limitsFor("DA17NG314C", "FINAL").EFF.lo, limitsFor("DA17NG314C", "PCBA").EFF.lo, limitsFor("DA17NG314", "HIPOT")]; db.limits = a; return x; }), [90, 84, null]);
  step("Final testing judged by the limits when the tester is connected");

  // The DTM-1's own limit sheet, loaded as a file by one PC and used by another.
  const cols = ["AC-Volt", "AC-Amps", "AC-Watt", "AC-PF", "AC-Freq", "AC-VA", "AC-THDV", "AC-THDA", "DC-V", "DC-A", "DC-W", "DC-Eff"];
  const sheet = (...rows) => ["Hardware Location,Model Name," + cols.map((c) => c + "-Lo," + c + "-Hi").join(","), ...rows, "", "01-02-2026,10:00:00,75W,,,PASS,238.8,0,0,0,50.01,0,5,0,0,0,0,0,"].join("\r\n");
  const row75 = "1,75W 700mA,,,0.01,0.4,,,0.95,,,,,,,,,20,30,36,,,,,,";
  const load = async (t, want) => { await adm.evaluate(() => { el("limitsPanel").classList.remove("hide"); }); await adm.setInputFiles("#limSheet", { name: "s.csv", mimeType: "text/csv", buffer: Buffer.from(t) }); await adm.waitForFunction(want); };
  await adm.evaluate(() => { window.said = ""; const n = notify; notify = (a, b, c) => { window.said = b + " | " + c; return n(a, b, c); }; });
  await load(sheet(row75, "2,35W 700mA,,,,,30,40,,,,,,,,,,,,,,,,,,"), () => db.limits["35W 700mA"]); await quiet(adm);
  assert.deepEqual(await adm.evaluate(() => [db.limits["75W 700mA"].PCBA, dtmModel("DA17GG326"), dtmModel("DB17GG511C"), dtmModel("DA17DG314"), dtmModel("DA17GC326"), limitsFor("DA17GG326", "FINAL").VDC.hi]),
    [{ IAC: { lo: 0.01, hi: 0.4 }, PF: { lo: 0.95, hi: null }, ATHD: { lo: null, hi: 20 }, VDC: { lo: 30, hi: 36 } }, "75W 700mA", "75W 700mA", "35W 700mA", null, 36]);
  await load(sheet("1,75W 700mA,,,9,1" + ",".repeat(20)), () => /not loaded.*AC-Amps/.test(window.said)); await load("a,b", () => /not loaded.*Model Name/.test(window.said));
  for (const [n, c] of [["Input voltage", 2], ["Frequency", 10], ["Apparent power", 13], ["Voltage THD", 15], ["Power factor", 9], ["Efficiency", 25], ["Current THD", 16]]) {
    const f = Array(26).fill(""); f[0] = "1"; f[1] = "75W 700mA"; f[c] = "5"; await adm.evaluate(() => { window.said = ""; }); await load(sheet(f.join(",")), () => window.said); assert.match(await adm.evaluate(() => window.said), new RegExp("not loaded.*" + n + " is (read|minimum|maximum) only")); }
  assert.deepEqual(await adm.evaluate(() => { el("limStation").value = "PCBA"; renderLimits(true, "75W 700mA"); return ["VAC", "FREQ", "VA", "VTHD", "PF", "EFF", "ATHD", "PAC"].map((c) => [el("lo_" + c).disabled, el("hi_" + c).disabled].map(Number).join("")); }), ["11", "11", "11", "11", "01", "01", "10", "00"]);
  assert.equal(await adm.evaluate(() => Object.keys(db.limits).filter(dtmKey).length), 2);
  await load(sheet(row75), () => !db.limits["35W 700mA"]); await quiet(adm);
  assert.deepEqual((await db.q(`select id from docs where col='limits' and not deleted and id like '%mA' order by 1`)).map((x) => x.id), ["75W 700mA"]);
  await Q.evaluate(() => TraceCloud.fresh(0, 5000)); await Q.waitForFunction(() => db.limits["75W 700mA"] && !db.limits["35W 700mA"]);
  await test(Q, B(905), dtm(36.46), /FAIL · OUTPUT-VOLTAGE-HIGH/); assert.deepEqual(await Q.evaluate(() => [A.last.model, A.last.failing, A.last.machineStatus, A.last.measurements.find((m) => m.code === "VA").value]), ["75W 700mA", ["VDC"], null, 18.6688]);
  await quiet(Q); await adm.evaluate(() => TraceCloud.fresh(0, 5000)); await adm.waitForFunction((b) => db.units[b] && db.units[b].stage1, B(905)); step("the limit sheet is loaded as it is and judges every driver of that model");

  // a simulated port: cable errors, a lost port, one that comes back and one that does not
  await Q.evaluate(() => {
    window.keep = { A: { ...A }, AUTO: { ...AUTO } }; A.connected = false; A.port = null; A.drops = A.glitches = 0; A.lostAt = 0;
    window.FP = { opens: 0, gone: false, getInfo: () => ({ usbVendorId: 1, usbProductId: 2 }), setSignals: async () => {}, writable: null, readable: null,
      async open(o) { if (this.gone) throw new Error("gone"); if (this.readable) throw new Error("already open"); this.opens++; this.buf = o.bufferSize; this.mk(); },
      mk() { this.readable = new ReadableStream({ start: (c) => { this.c = c; } }); }, async close() { this.readable = null; },
      send(t) { this.c.enqueue(new TextEncoder().encode(t)); }, glitch(m) { const c = this.c; this.mk(); c.error(new Error(m)); }, lose() { const c = this.c; this.readable = null; this.gone = true; c.error(new Error("The device has been lost.")); } };
    Object.defineProperty(navigator, "serial", { configurable: true, value: { getPorts: async () => [FP], requestPort: async () => FP } });
    return connectAnalyser(); });
  const full = dtm(36.46);
  await Q.evaluate((f) => { AUTO.loaded = true; AUTO.emptySeen = false; AUTO.sampleAt = Date.now() - 9000; FP.send("#AA<+2"); return new Promise((r) => setTimeout(r, 30)).then(() => { FP.glitch("Buffer overrun"); }); }, full);
  await Q.waitForFunction(() => A.glitches === 1); await Q.waitForTimeout(150); await Q.evaluate((f) => FP.send(f), full); await Q.waitForFunction(() => A.lineCount === 1);
  assert.deepEqual(await Q.evaluate(() => [A.connected, FP.opens, FP.buf, A.drops, AUTO.emptySeen]), [true, 1, 16384, 0, false]);
  await Q.evaluate(() => FP.lose()); await Q.waitForFunction(() => !A.connected); assert.deepEqual(await Q.evaluate(() => { const s = station; station = STAGES.find((x) => x.key === "FINAL"); const a = autoJudges(); const l = A.lostAt; A.lostAt = Date.now() - 21000; const m = autoJudges(); A.lostAt = l; station = s; return [analyserReconnecting(), a, m]; }), [true, true, false]);
  await Q.waitForTimeout(1800); assert.equal(await Q.evaluate(() => A.connected), false);
  await Q.evaluate(() => { FP.gone = false; }); await Q.waitForFunction(() => A.connected && FP.opens === 2, null, { timeout: 5000 }); await Q.evaluate((f) => FP.send(f), full); await Q.waitForFunction(() => A.lineCount === 1);
  assert.deepEqual(await Q.evaluate(() => [A.drops, AUTO.emptySeen]), [1, false]);
  await Q.evaluate(() => disconnectAnalyser()); await Q.waitForTimeout(1800); assert.deepEqual(await Q.evaluate(() => [A.connected, FP.opens, analyserReconnecting()]), [false, 2, false]);
  await Q.evaluate(() => connectAnalyser()); assert.deepEqual(await Q.evaluate(() => [A.connected, FP.opens]), [true, 3]); await Q.evaluate(() => disconnectAnalyser()); await Q.evaluate(() => { Object.assign(A, keep.A); Object.assign(AUTO, keep.AUTO); });
  step("cable errors do not disconnect the tester, and a lost port comes back by itself");

  const idle = { ...stats.api }; await new Promise((r) => setTimeout(r, 5000));
  step("calls in 5 s with 10 open screens idle: " + JSON.stringify(Object.entries(stats.api).map(([k, v]) => [k, v - (idle[k] || 0)]).filter((x) => x[1])));
  await adm.evaluate(() => { el("delFrom").value = "2020-01-01"; el("delTo").value = "2099-01-01"; delRun(); }); await quiet(adm);
  assert.equal((await db.q(`select 1 from docs where col='units' and not deleted`)).length, 0); step("admin delete clears the records everywhere");
  assert.deepEqual(errs, []); console.log("ALL PASSED");
} catch (e) { console.log("FAILED", e.message, errs); process.exitCode = 1; }
await br.close(); server.close(); await pool.end();
