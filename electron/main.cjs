// Processo principal (PC): HTTP/WebSocket com Origin/User-Agent/subprotocolo livres, cofre de tokens, link de contas e tela cheia.
// HTTP/WebSocket com Origin/User-Agent/subprotocolo livres, cofre de tokens, link de contas e tela cheia.
"use strict";
const { app, BrowserWindow, ipcMain, shell, safeStorage, powerSaveBlocker, session } = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const https = require("node:https");
const http = require("node:http");
const { execFile } = require("node:child_process");
const WebSocket = require("ws");

const ALLOWED_SUFFIXES = ["nvidia.com", "nvidiagrid.net", "geforcenow.com", "geforce.com"];
const hostAllowed = (raw, scheme) => {
  try {
    const u = new URL(raw);
    if (u.protocol !== scheme + ":" || u.username || u.password) return false;
    const h = u.hostname.toLowerCase();
    return ALLOWED_SUFFIXES.some((s) => h === s || h.endsWith("." + s));
  } catch { return false; }
};
const wssAllowed = (raw) => {
  try { const u = new URL(raw); return u.protocol === "wss:" && !!u.hostname && !u.username && !u.password && !u.hash; } catch { return false; }
};

// Modo kiosk (SkyOS): janela sempre em tela cheia dentro do Cage.
const KIOSK = process.env.SKYPRO_KIOSK === "1";
let win = null;
const send = (ch, payload) => { if (win && !win.isDestroyed()) win.webContents.send(ch, payload); };
const isMain = (e) => win && !win.isDestroyed() && e.sender === win.webContents;
const handle = (name, fn) => ipcMain.handle(name, (e, arg) => { if (!isMain(e)) throw new Error("blocked sender"); return fn(arg ?? {}); });

// ---------------------------------------------------------------- HTTP
handle("gfn:http", (o) => new Promise((resolve, reject) => {
  if (!o.url || !hostAllowed(o.url, "https")) return reject(new Error("blocked host"));
  const method = String(o.method || "GET").toUpperCase();
  const headers = {};
  for (const [k, v] of Object.entries(o.headers || {})) {
    const lk = k.toLowerCase();
    if (["host", "content-length", "connection", "accept-encoding"].includes(lk)) continue;
    headers[k] = String(v);
  }
  const hasBody = !(method === "GET" || method === "HEAD");
  const body = hasBody ? Buffer.from(o.body ?? "", "utf8") : undefined;
  if (body) headers["Content-Length"] = String(body.length);
  const req = https.request(o.url, { method, headers, timeout: o.timeoutMs || 30000 }, (res) => {
    const chunks = [];
    res.on("data", (c) => chunks.push(c));
    res.on("end", () => {
      const h = {};
      for (const [k, v] of Object.entries(res.headers)) h[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v);
      resolve({ status: res.statusCode || 0, headers: h, body: Buffer.concat(chunks).toString("utf8") });
    });
    res.on("error", (e) => reject(new Error("read error: " + e.message)));
  });
  req.on("timeout", () => req.destroy(new Error("timeout")));
  req.on("error", (e) => reject(new Error("network error: " + e.message)));
  if (body) req.write(body);
  req.end();
}));

// ---------------------------------------------------------------- WebSocket (signaling)
const sockets = new Map();
handle("gfn:wsOpen", (o) => new Promise((resolve, reject) => {
  if (!o.id || !wssAllowed(o.url)) return reject(new Error("blocked url"));
  const headers = {};
  for (const [k, v] of Object.entries(o.headers || {})) headers[k] = String(v);
  const ws = new WebSocket(o.url, o.protocols && o.protocols.length ? o.protocols : undefined, { headers, handshakeTimeout: o.timeoutMs || 15000 });
  let opened = false;
  ws.on("open", () => { opened = true; sockets.set(o.id, ws); resolve(); });
  ws.on("message", (data) => send("gfn:event", { event: "wsMessage", data: { id: o.id, text: data.toString("utf8") } }));
  ws.on("close", (code) => { sockets.delete(o.id); if (opened) send("gfn:event", { event: "wsClose", data: { id: o.id, code } }); });
  ws.on("error", (e) => { if (!opened) reject(new Error("ws error: " + e.message)); });
}));
handle("gfn:wsSend", (o) => { const ws = sockets.get(o.id); if (ws && ws.readyState === WebSocket.OPEN) ws.send(String(o.text)); });
handle("gfn:wsClose", (o) => { const ws = sockets.get(o.id); if (ws) { sockets.delete(o.id); try { ws.close(1000); } catch { /* ignora */ } } });

// ---------------------------------------------------------------- Cofre (safeStorage: DPAPI / Keychain / libsecret)
const vaultFile = () => path.join(app.getPath("userData"), "vault.json");
const readVault = () => { try { return JSON.parse(fs.readFileSync(vaultFile(), "utf8")); } catch { return {}; } };
const writeVault = (v) => { fs.mkdirSync(path.dirname(vaultFile()), { recursive: true }); fs.writeFileSync(vaultFile(), JSON.stringify(v), { mode: 0o600 }); };
handle("gfn:secureGet", (o) => {
  const raw = readVault()[o.key];
  if (!raw || !safeStorage.isEncryptionAvailable()) return { value: null };
  try { return { value: safeStorage.decryptString(Buffer.from(raw, "base64")) }; } catch { return { value: null }; }
});
handle("gfn:secureSet", (o) => {
  if (!safeStorage.isEncryptionAvailable()) throw new Error("secure storage unavailable");
  const v = readVault(); v[o.key] = safeStorage.encryptString(String(o.value)).toString("base64"); writeVault(v);
});
handle("gfn:secureRemove", (o) => { const v = readVault(); delete v[o.key]; writeVault(v); });

// ---------------------------------------------------------------- Navegador e vínculo de contas
const NVIDIA_OPEN = (raw) => { try { const u = new URL(raw); return u.protocol === "https:" && !u.username && !u.password && (u.hostname === "nvidia.com" || u.hostname.endsWith(".nvidia.com")); } catch { return false; } };
handle("gfn:openExternal", async (o) => { if (!NVIDIA_OPEN(o.url)) throw new Error("blocked url"); await shell.openExternal(o.url); });
handle("gfn:openLoginPage", async (o) => {
  let u; try { u = new URL(o.url); } catch { throw new Error("blocked url"); }
  if (u.protocol !== "https:" || !u.hostname || u.username || u.password) throw new Error("blocked url");
  await shell.openExternal(u.toString());
});

let linkServer = null;
let linkTimer = null;
const stopLink = () => { if (linkTimer) clearTimeout(linkTimer); linkTimer = null; if (linkServer) { try { linkServer.close(); } catch { /* ignora */ } linkServer = null; } };
handle("gfn:linkListen", async (o) => {
  stopLink();
  for (const port of o.ports || []) {
    if (!Number.isInteger(port) || port < 1024 || port > 65535) continue;
    const ok = await new Promise((resolve) => {
      const srv = http.createServer((req, res) => {
        const u = new URL(req.url || "/", "http://localhost");
        const platform = u.searchParams.get("platform");
        const error = u.searchParams.get("error");
        if (platform === null && error === null && u.searchParams.get("display_name") === null && u.searchParams.get("expires_in") === null) { res.writeHead(204, { Connection: "close" }); res.end(); return; }
        const safe = platform && /^[A-Za-z0-9_]{1,32}$/.test(platform) ? platform : "";
        res.writeHead(302, { Location: `https://static-als.nvidia.com/result?platform=${safe}&ui_locales=en_US${error !== null ? "&error=accountlink_fail" : ""}`, Connection: "close", "Content-Length": "0" });
        res.end();
        const ev = {}; if (safe) ev.platform = safe; if (error !== null) ev.error = error.slice(0, 64);
        send("gfn:event", { event: "linkCallback", data: ev });
      });
      srv.once("error", () => resolve(false));
      srv.listen(port, "127.0.0.1", () => { linkServer = srv; resolve(true); });
    });
    if (ok) { linkTimer = setTimeout(stopLink, 5 * 60_000); return { port }; }
  }
  throw new Error("no free callback port");
});
handle("gfn:linkStop", () => stopLink());


// ---------------------------------------------------------------- Wi-Fi (NetworkManager / nmcli, só no Linux)
// O renderer interpreta a saída (src/core/wifi.ts); aqui só rodamos o nmcli, sem shell e com argumentos validados.
const nmcli = (args, timeout = 20000) => new Promise((resolve) => {
  execFile("nmcli", args, { timeout, env: { ...process.env, LC_ALL: "C" } }, (err, stdout, stderr) => resolve({
    ok: !err, missing: !!(err && err.code === "ENOENT"), out: String(stdout || ""), err: String(stderr || (err && err.message) || "").trim(),
  }));
});
handle("gfn:wifiStatus", async () => {
  if (process.platform !== "linux") return { available: false };
  const [dev, radio] = await Promise.all([
    nmcli(["-t", "-f", "DEVICE,TYPE,STATE,CONNECTION", "device"], 8000),
    nmcli(["radio", "wifi"], 8000),
  ]);
  if (dev.missing || !dev.ok) return { available: false };
  return { available: true, devices: dev.out, radio: radio.out };
});
handle("gfn:wifiScan", async (o) => {
  const r = await nmcli(["-t", "-f", "IN-USE,SSID,SIGNAL,SECURITY", "device", "wifi", "list", "--rescan", o.rescan === false ? "no" : "yes"], 25000);
  return { ok: r.ok, out: r.out, err: r.err };
});
handle("gfn:wifiConnect", async (o) => {
  const ssid = String(o.ssid ?? "");
  const password = o.password == null ? "" : String(o.password);
  if (!ssid || Buffer.byteLength(ssid) > 32 || ssid.startsWith("-") || /[\0\n\r]/.test(ssid)) return { ok: false, err: "invalid ssid" };
  if (password.length > 128 || /[\0\n\r]/.test(password)) return { ok: false, err: "invalid password" };
  const args = ["--wait", "40", "device", "wifi", "connect", ssid];
  if (password) args.push("password", password);
  const r = await nmcli(args, 60000);
  // Senha errada deixa um perfil quebrado salvo: remove, para a próxima tentativa começar limpa.
  if (!r.ok) await nmcli(["connection", "delete", "id", ssid], 8000);
  return { ok: r.ok, err: r.err || r.out };
});
handle("gfn:wifiRadio", async (o) => { const r = await nmcli(["radio", "wifi", o.on ? "on" : "off"], 8000); return { ok: r.ok, err: r.err }; });

// ---------------------------------------------------------------- Janela
let blockerId = null;
const setImmersive = (on) => {
  if (!win || win.isDestroyed()) return;
  win.setFullScreen(!!on);
  if (on && blockerId === null) blockerId = powerSaveBlocker.start("prevent-display-sleep");
  if (!on && blockerId !== null) { powerSaveBlocker.stop(blockerId); blockerId = null; }
};
handle("gfn:setImmersive", (o) => setImmersive(!!o.on));
handle("gfn:toggleFullscreen", () => { if (!KIOSK && win && !win.isDestroyed()) win.setFullScreen(!win.isFullScreen()); });
handle("gfn:exit", () => app.quit());

function createWindow() {
  win = new BrowserWindow({
    width: 1280, height: 720, minWidth: 800, minHeight: 500, backgroundColor: "#0b0d10", title: "SKYPRO", autoHideMenuBar: true, fullscreen: KIOSK,
    webPreferences: { preload: path.join(__dirname, "preload.cjs"), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, autoplayPolicy: "no-user-gesture-required" },
  });
  win.removeMenu();
  win.loadFile(path.join(__dirname, "..", "www-desktop", "index.html"));
  // Nada de navegar para fora do app nem abrir janelas novas.
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.on("closed", () => { win = null; });
}

const lock = app.requestSingleInstanceLock();
if (!lock) app.quit();
else {
  app.on("second-instance", () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  app.whenReady().then(() => {
    // Sem chaveiro (gnome-keyring/kwallet) no SkyOS: guarda o token no cofre local em vez de falhar.
    if (KIOSK && process.platform === "linux") { try { safeStorage.setUsePlainTextEncryption(true); } catch { /* versão sem a API */ } }
    // Só o necessário: mouse capturado, tela cheia e gamepad. Câmera/microfone/etc. negados.
    session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => cb(["pointerLock", "fullscreen"].includes(permission)));
    createWindow();
    app.on("activate", () => { if (!BrowserWindow.getAllWindows().length) createWindow(); });
  });
  app.on("window-all-closed", () => { stopLink(); if (process.platform !== "darwin") app.quit(); });
}
