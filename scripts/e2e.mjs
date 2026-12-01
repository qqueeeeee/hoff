// End-to-end test: drives a HOFF_PROFILE=e2e desktop instance and an Android device/emulator over adb.
//
//   node scripts/e2e.mjs [--only name,name] [--keep]   (run scripts/dev-env.sh first, or set ADB)
//
// Relay: ntfy.sh by default. Set HOFF_E2E_SERVER (as the PC reaches it, e.g. http://127.0.0.1:2586)
// and HOFF_E2E_TOKEN to use your own ntfy server; the phone gets the same address with 127.0.0.1
// swapped for the emulator's 10.0.2.2. Big-file cases expect that server's file limit to be 64 MB
// (see server/README.md) and are skipped on ntfy.sh, whose anonymous limit is 2 MB.
//
// Desktop: launches src-tauri/target-e2e/release/hoff.exe with HOFF_PROFILE=e2e (isolated data dir,
// Downloads\hoff-e2e, no clipboard access) and talks to its loopback-only /debug endpoints.
// Phone: com.hoff.mobile with HoffDebugReceiver (adb-only broadcasts), results read from logcat.
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PROFILE = "e2e";
const PKG = "com.hoff.mobile";
const APPDATA = process.env.APPDATA;
const PROFILE_DIR = path.join(APPDATA, "com.hoff.daemon", "profiles", PROFILE);
const PC_LOG = path.join(PROFILE_DIR, "hoff.log");
const PC_DOWNLOADS = path.join(os.homedir(), "Downloads", `hoff-${PROFILE}`);
const HOFF_EXE = process.env.HOFF_EXE ?? path.join(ROOT, "src-tauri", "target-e2e", "release", "hoff.exe");
const ADB =
  process.env.ADB ?? path.join(process.env.LOCALAPPDATA, "Android", "Sdk", "platform-tools", "adb.exe");
const WORK = path.join(os.tmpdir(), "hoff-e2e");

const args = process.argv.slice(2);
const only = args.includes("--only") ? args[args.indexOf("--only") + 1].split(",") : null;
const keep = args.includes("--keep");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);

// ---------------------------------------------------------------------------------------------
// adb / phone
// ---------------------------------------------------------------------------------------------

function adb(...a) {
  const r = spawnSync(ADB, a, { encoding: "utf8", maxBuffer: 64 << 20 });
  if (r.status !== 0) throw new Error(`adb ${a.join(" ")} -> ${r.status}: ${r.stderr || r.stdout}`);
  return r.stdout;
}
const shQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

let tagSeq = 0;
/** Sends a debug broadcast and waits for its `RESULT <tag>` logcat line. */
async function phone(action, extras = {}, timeoutMs = 60000) {
  const tag = `t${Date.now().toString(36)}${tagSeq++}`;
  const parts = [`am broadcast -a ${PKG}.debug.${action} -n ${PKG}/.HoffDebugReceiver --es tag ${tag}`];
  for (const [k, v] of Object.entries(extras)) {
    parts.push(typeof v === "number" ? `--ei ${k} ${v}` : `--es ${k} ${shQuote(v)}`);
  }
  adb("shell", parts.join(" "));
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const line = phoneLog().split("\n").find((l) => l.includes(`RESULT ${tag} `));
    if (line) {
      const m = line.match(/RESULT \S+ (ok|fail) ?(.*)$/);
      if (m[1] !== "ok") throw new Error(`phone ${action}: ${m[2]}`);
      return m[2].trim();
    }
    await sleep(300);
  }
  throw new Error(`phone ${action}: no RESULT within ${timeoutMs} ms`);
}
const CR = String.fromCharCode(13);
/** hoff log lines, optionally only those at/after device time `since` ("MM-DD hh:mm:ss.mmm"). */
const phoneLog = (since = null) =>
  // One remote shell string so the space in the time survives quoting.
  adb("shell", `logcat -d ${since ? `-T '${since}'` : ""} -s hoff:I`).split(CR).join("");
const phoneLines = (since = null) => phoneLog(since).split(String.fromCharCode(10));

/**
 * Device-clock marker for waitPhoneLog. Line counts don't work as markers: the emulator's log ring
 * buffer is noisy and drops old lines, so counts shrink.
 */
const phoneMark = () => adb("shell", "date '+%m-%d %H:%M:%S.000'").trim();

async function waitPhoneLog(re, timeoutMs = 30000, mark = null) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = phoneLines(mark || null).find((l) => re.test(l));
    if (hit) return hit;
    await sleep(500);
  }
  throw new Error(`phone log never matched ${re}`);
}

// ---------------------------------------------------------------------------------------------
// desktop
// ---------------------------------------------------------------------------------------------

let pcProc = null;
let pcPort = 0;

async function startPc() {
  // Only ever kill a previous *test* instance (tracked by pid file), never the user's real hoff.
  mkdirSync(PROFILE_DIR, { recursive: true });
  const pidFile = path.join(PROFILE_DIR, "e2e.pid");
  if (existsSync(pidFile)) {
    const old = Number(readFileSync(pidFile, "utf8"));
    const info = spawnSync("tasklist", ["/FI", `PID eq ${old}`, "/FO", "CSV", "/NH"], { encoding: "utf8" }).stdout;
    if (old && info.includes("hoff.exe")) spawnSync("taskkill", ["/F", "/PID", String(old)], { stdio: "ignore" });
  }
  const before = existsSync(PC_LOG) ? readFileSync(PC_LOG, "utf8").length : 0;
  pcProc = spawn(HOFF_EXE, [], { env: { ...process.env, HOFF_PROFILE: PROFILE }, stdio: "ignore", detached: false });
  writeFileSync(pidFile, String(pcProc.pid));
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    await sleep(300);
    if (!existsSync(PC_LOG)) continue;
    const fresh = readFileSync(PC_LOG, "utf8").slice(before);
    const m = fresh.match(/LAN listening on .*?:(\d+)/) ?? fresh.match(/LAN listening on port (\d+)/);
    if (m && /ntfy connected/.test(fresh)) {
      pcPort = Number(m[1]);
      return;
    }
  }
  throw new Error("desktop test instance did not come up (see " + PC_LOG + ")");
}

function stopPc() {
  if (pcProc && !pcProc.killed) pcProc.kill();
}

async function pc(method, route, body = "") {
  const res = await fetch(`http://127.0.0.1:${pcPort}${route}`, { method, body: method === "GET" ? undefined : body });
  const text = await res.text();
  if (!res.ok) throw new Error(`pc ${route} -> ${res.status}: ${text}`);
  return text;
}

async function waitPcHistory(pred, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = JSON.parse(await pc("GET", "/debug/history")).find(pred);
    if (hit) return hit;
    await sleep(500);
  }
  throw new Error("desktop never recorded the expected handoff");
}

function pcLogSince(mark) {
  return readFileSync(PC_LOG, "utf8").slice(mark);
}
const pcLogMark = () => (existsSync(PC_LOG) ? readFileSync(PC_LOG, "utf8").length : 0);

// ---------------------------------------------------------------------------------------------
// tests
// ---------------------------------------------------------------------------------------------

const LAN_HOST = process.env.HOFF_E2E_LAN_HOST ?? "10.0.2.2"; // emulator's alias for the host
const SERVER = process.env.HOFF_E2E_SERVER ?? "";
const TOKEN = process.env.HOFF_E2E_TOKEN ?? "";
const OWN_SERVER = Boolean(SERVER);
const MB = 1024 * 1024;
/** Test server's attachment limit (server/server.yml run with a 64M override). */
const SERVER_LIMIT = 64 * MB;
const DEAD_PEER = { host: LAN_HOST, port: 9 }; // forces the relay fallback

/**
 * LAN cases pin the PC's address; relay cases switch Wi-Fi direct off on the phone (a dead peer isn't
 * enough: the phone may still discover the PC over mDNS).
 */
async function usePeer(peer) {
  const lan = peer !== DEAD_PEER;
  await phone("SET_LAN", { on: lan ? "1" : "0" });
  await phone("SET_PEER", lan ? peer : lanPeer());
}
const lanPeer = () => ({ host: LAN_HOST, port: pcPort });

async function phoneToPcText(viaLan) {
  await usePeer(viaLan ? lanPeer() : DEAD_PEER);
  const text = `e2e ${viaLan ? "lan" : "relay"} text ${randomBytes(4).toString("hex")} ✓ ünïcode`;
  const mark = phoneMark();
  await phone("SEND_TEXT", { text });
  const id = (await waitPhoneLog(new RegExp(`\\[send\\] text id=\\S+ kind=text_handoff via=${viaLan ? "lan" : "ntfy"}`), 30000, mark)).match(/id=(\S+)/)[1];
  await waitPcHistory((h) => h.direction === "inbound" && h.payload === text);
  return `id=${id}`;
}

async function phoneToPcFile(viaLan, size) {
  await usePeer(viaLan ? lanPeer() : DEAD_PEER);
  const name = `e2e-${viaLan ? "lan" : "relay"}-${size}-${randomBytes(3).toString("hex")}.bin`;
  const big = size > 4 * MB;
  const res = await phone("SEND_FILE", { size, name }, 180000);
  if (viaLan !== res.includes("Wi-Fi")) throw new Error(`unexpected transport: ${res}`);
  const sent = res.match(/sha256=([0-9a-f]{64})/)[1];
  const rec = await waitPcHistory((h) => h.direction === "inbound" && h.actionPath?.endsWith(name), big ? 180000 : 60000);
  if (sha256(readFileSync(rec.actionPath)) !== sent) throw new Error("desktop file differs from what the phone sent");
  return res.replace(/ sha256=\S+/, "");
}

/** ntfy's poll endpoint can lag the live stream by a moment; retry the feed briefly. */
async function feedWith(id, tries = 10) {
  let feed = "";
  for (let i = 0; i < tries; i++) {
    feed = await phone("FEED");
    if (feed.includes(id)) return feed;
    await sleep(1000);
  }
  throw new Error(`feed does not contain ${id}: ${feed.slice(0, 300)}`);
}

async function pcToPhoneText(kind) {
  const text =
    kind === "url" ? `https://example.com/e2e/${randomBytes(4).toString("hex")}` : `e2e pc text ${randomBytes(4).toString("hex")}`;
  const mark = phoneMark();
  await pc("POST", "/debug/send-text", text);
  const line = await waitPhoneLog(new RegExp(`recv id=\\S+ kind=${kind === "url" ? "url_handoff" : "text_handoff"}`), 30000, mark);
  const id = line.match(/id=(\S+)/)[1];
  await feedWith(id);
  return `id=${id}`;
}

async function pcToPhoneFile(size) {
  mkdirSync(WORK, { recursive: true });
  const name = `e2e-pc-${size}-${randomBytes(3).toString("hex")}.bin`;
  const local = path.join(WORK, name);
  const data = randomBytes(size);
  writeFileSync(local, data);
  const mark = phoneMark();
  const viaLan = OWN_SERVER && size > SERVER_LIMIT;
  await pc("POST", "/debug/send-file", local);
  const line = await waitPhoneLog(new RegExp(`recv id=\\S+ kind=file_handoff via=${viaLan ? "lan" : "attachment"}`), 180000, mark);
  const id = line.match(/id=(\S+)/)[1];
  await feedWith(id);
  const saved = await phone("SAVE", { id }, 240000);
  const m = saved.match(/size=(\d+) sha256=([0-9a-f]+)/);
  if (!m || Number(m[1]) !== size || m[2] !== sha256(data)) throw new Error(`phone saved wrong bytes: ${saved}`);
  // Saving again must reuse the first download (the phone remembers it), not fetch a second copy.
  const again = await phone("SAVE", { id }, 60000);
  const uri = (t) => t.match(/uri=(\S+)/)?.[1];
  if (uri(again) !== uri(saved)) throw new Error(`second save downloaded again: ${uri(saved)} vs ${uri(again)}`);
  return saved.replace(/uri=\S+ /, "");
}

async function wifiOffFallsBack() {
  await usePeer(lanPeer());
  adb("shell", "svc wifi disable");
  try {
    await sleep(4000);
    const text = `e2e cellular ${randomBytes(4).toString("hex")}`;
    const mark = phoneMark();
    await phone("SEND_TEXT", { text });
    await waitPhoneLog(/\[lan\] skip: not on Wi-Fi/, 30000, mark);
    await waitPcHistory((h) => h.direction === "inbound" && h.payload === text);
  } finally {
    adb("shell", "svc wifi enable");
    await sleep(4000);
  }
  return "sent over relay with Wi-Fi off";
}

async function linkCheck() {
  // PAIR already sent a hello; the PC must record the phone and answer with its own hello.
  await waitPhoneLog(/\[sync\] hello from PC/, 30000, 0);
  const status = await phone("STATUS");
  if (!/link=\S+@[1-9]/.test(status)) throw new Error(`phone has no link: ${status}`);
  const snap = readFileSync(PC_LOG, "utf8");
  if (!/hello from mob_/.test(snap)) throw new Error("desktop never logged the phone's hello");
  return status.match(/link=\S+/)[0];
}

const longText = (label) =>
  `e2e long ${label} ${randomBytes(4).toString("hex")}\n` + "lorem ipsum dolor sit amet ".repeat(220);

async function phoneToPcLongText(viaLan) {
  await usePeer(viaLan ? lanPeer() : DEAD_PEER);
  const text = longText(viaLan ? "lan" : "relay");
  await phone("SEND_TEXT", { text }, 90000);
  await waitPcHistory((h) => h.direction === "inbound" && h.payload === text.trim(), 45000);
  return `${text.length} chars`;
}

async function pcToPhoneLongText() {
  const text = longText("pc");
  const mark = phoneMark();
  await pc("POST", "/debug/send-text", text);
  const line = await waitPhoneLog(/recv id=\S+ kind=text_handoff via=attachment/, 45000, mark);
  const id = line.match(/id=(\S+)/)[1];
  await waitPhoneLog(/notified kind=text_handoff/, 20000, mark);
  const feed = await feedWith(id);
  const item = feed.replace(/^.*?items=/, "").split(";").find((i) => i.startsWith(id));
  if (!item || !item.endsWith(`,${text.trim().length}`)) throw new Error(`long text not resolved in feed: ${item}`);
  return `id=${id}`;
}

async function shareSheetText() {
  await usePeer(lanPeer());
  const text = `e2e shared ${randomBytes(4).toString("hex")}`;
  adb(
    "shell",
    `am start -W -a android.intent.action.SEND -t text/plain --es android.intent.extra.TEXT ${shQuote(text)} -n ${PKG}/.HoffShareActivity`,
  );
  await waitPcHistory((h) => h.direction === "inbound" && h.payload === text, 30000);
  return "share sheet -> PC";
}

async function survivesUiKill() {
  const pid = adb("shell", `pidof ${PKG}`).trim();
  if (pid) adb("shell", `run-as ${PKG} kill ${pid} 2>/dev/null || am kill ${PKG}`);
  await sleep(1500);
  const syncPid = adb("shell", `pidof ${PKG}:sync`).trim();
  if (!syncPid) throw new Error("background listener died with the UI");
  return pcToPhoneText("text");
}

/** Wi-Fi direct off on the phone: even with the PC reachable, a file goes through the relay. */
async function lanOffUsesRelay() {
  await usePeer(lanPeer());
  await phone("SET_LAN", { on: "0" });
  try {
    const name = `e2e-lanoff-${randomBytes(3).toString("hex")}.bin`;
    const res = await phone("SEND_FILE", { size: 200 * 1024, name }, 120000);
    if (res.includes("Wi-Fi")) throw new Error(`went over Wi-Fi with Wi-Fi direct off: ${res}`);
    await waitPcHistory((h) => h.direction === "inbound" && h.actionPath?.endsWith(name), 60000);
  } finally {
    await phone("SET_LAN", { on: "1" });
  }
  return "relay";
}

/** Over the server's limit with Wi-Fi direct off: the phone must say why, not fail silently. */
async function tooBigSaysSo() {
  await usePeer(DEAD_PEER);
  await phone("SET_LAN", { on: "0" });
  try {
    await phone("SEND_FILE", { size: SERVER_LIMIT + 4 * MB, name: `e2e-toobig-${randomBytes(3).toString("hex")}.bin` }, 180000);
  } catch (e) {
    if (/Too big for \S+ \(limit 64/.test(e.message)) return e.message.replace(/^phone SEND_FILE: /, "");
    throw e;
  } finally {
    await phone("SET_LAN", { on: "1" });
  }
  throw new Error("an oversized file was accepted");
}

const ownServerOnly = (fn) => () => (OWN_SERVER ? fn() : "skipped (needs HOFF_E2E_SERVER)");

const TESTS = [
  ["link check (hello)", () => linkCheck()],
  ["phone->pc text (lan)", () => phoneToPcText(true)],
  ["phone->pc text (relay)", () => phoneToPcText(false)],
  ["pc->phone text", () => pcToPhoneText("text")],
  ["pc->phone link", () => pcToPhoneText("url")],
  ["phone->pc file 300KB (lan)", () => phoneToPcFile(true, 300 * 1024)],
  ["phone->pc file 300KB (relay)", () => phoneToPcFile(false, 300 * 1024)],
  ["phone->pc file 20MB (lan)", () => phoneToPcFile(true, 20 * 1024 * 1024)],
  ["pc->phone file 300KB (relay)", () => pcToPhoneFile(300 * 1024)],
  ["phone->pc file 40MB (relay)", ownServerOnly(() => phoneToPcFile(false, 40 * MB))],
  ["pc->phone file 40MB (relay)", ownServerOnly(() => pcToPhoneFile(40 * MB))],
  ["pc->phone file 70MB (over limit -> lan pull)", ownServerOnly(() => pcToPhoneFile(70 * MB))],
  ["phone->pc over limit, Wi-Fi direct off -> clear error", ownServerOnly(() => tooBigSaysSo())],
  ["Wi-Fi direct off -> relay", () => lanOffUsesRelay()],
  ["phone->pc long text (lan)", () => phoneToPcLongText(true)],
  ["phone->pc long text (relay)", () => phoneToPcLongText(false)],
  ["pc->phone long text", () => pcToPhoneLongText()],
  ["share sheet text", () => shareSheetText()],
  ["wifi off -> relay", () => wifiOffFallsBack()],
  ["pc->phone after reconnect", () => pcToPhoneText("text")],
  ["listener survives UI kill", () => survivesUiKill()],
];

async function main() {
  log(`adb: ${adb("devices").trim().split("\n").slice(1).join(", ") || "no devices"}`);
  rmSync(WORK, { recursive: true, force: true });
  adb("logcat", "-G", "16M");
  adb("logcat", "-c");
  await startPc();
  log(`desktop e2e instance up on port ${pcPort}`);

  // Relay: our own server if given (the PC checks it answers), else ntfy.sh. Wi-Fi direct on both
  // sides; individual cases turn it off.
  const relayMark = pcLogMark();
  let uri = (await pc("POST", "/debug/set-server", `${SERVER}\n${TOKEN}`)).trim();
  if (OWN_SERVER) {
    // Only a changed server reconnects (the profile may already have this one saved).
    const deadline = Date.now() + 20000;
    while (/relay server changed/.test(pcLogSince(relayMark)) && !/relay server changed[^]*ntfy connected/.test(pcLogSince(relayMark))) {
      if (Date.now() > deadline) throw new Error("desktop never connected to " + SERVER);
      await sleep(300);
    }
    // The emulator reaches the host's loopback as 10.0.2.2.
    uri = uri.replace(/(&s=http%3A%2F%2F)(127\.0\.0\.1|localhost)/, `$1${LAN_HOST}`);
  }
  log(`relay: ${SERVER || "ntfy.sh"}`);
  await pc("POST", "/debug/set-lan", "1");

  // Pair the phone with the test instance and make sure its listener is running.
  adb("shell", `am start -n ${PKG}/.MainActivity`);
  await sleep(2500);
  await phone("SET_LAN", { on: "1" });
  await phone("PAIR", { uri });
  await phone("START_SYNC");
  for (let i = 0; ; i++) {
    if ((await phone("STATUS")).includes('"connected":true')) break;
    if (i > 40) throw new Error("phone listener never connected to the relay");
    await sleep(750);
  }
  adb("shell", "input keyevent KEYCODE_HOME"); // background the UI so notifications are exercised

  let failed = 0;
  for (const [name, fn] of TESTS) {
    if (only && !only.some((o) => name.includes(o))) continue;
    const t0 = Date.now();
    try {
      const detail = await fn();
      log(`PASS ${name} (${Date.now() - t0} ms) ${detail ?? ""}`);
    } catch (e) {
      failed++;
      log(`FAIL ${name} (${Date.now() - t0} ms): ${e.message}`);
    }
  }

  writeFileSync(path.join(ROOT, "scripts", ".e2e-phone.log"), phoneLog());
  log(`phone log -> scripts/.e2e-phone.log, desktop log -> ${PC_LOG}`);
  if (!keep) {
    stopPc();
    for (const f of existsSync(PC_DOWNLOADS) ? readdirSync(PC_DOWNLOADS) : []) {
      if (f.startsWith("e2e-")) rmSync(path.join(PC_DOWNLOADS, f), { force: true });
    }
  }
  log(failed ? `${failed} FAILED` : "ALL PASSED");
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  stopPc();
  process.exit(2);
});
