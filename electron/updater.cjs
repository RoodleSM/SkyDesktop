// Atualização remota do RYZEN pelo GitHub Releases (RoodleSM/SkyDesktop).
//
// Por que mecanismo próprio e não electron-updater: no Linux ele só se
// atualiza sozinho em AppImage; o foco aqui é a ISO instalada, onde o app
// vive em /opt/RYZEN instalado via .deb. Então: consultamos a release mais
// recente, baixamos o pacote da plataforma em segundo plano, conferimos
// tamanho + SHA-256 (digest da API do GitHub e/ou arquivo de checksums da
// release) e só instalamos quando o usuário confirmar fora de um jogo.
// Se qualquer passo falhar, o app atual continua abrindo normalmente.
//
// Segurança: só aceitamos releases de github.com/RoodleSM/SkyDesktop e
// downloads desse repositório (redirecionamentos só para os hosts de
// artefatos do próprio GitHub). Nada de outra origem é executado.
"use strict";
const path = require("node:path");
const fs = require("node:fs");
const https = require("node:https");
const crypto = require("node:crypto");
const { execFile, spawn } = require("node:child_process");

const REPO = "RoodleSM/SkyDesktop";
const API_LATEST = `https://api.github.com/repos/${REPO}/releases/latest`;
const DOWNLOAD_PREFIX = `https://github.com/${REPO}/releases/download/`;
const REDIRECT_HOSTS = ["github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"];
const CHECK_EVERY_MS = 6 * 60 * 60 * 1000; // a cada 6 horas
const FIRST_CHECK_MS = 15 * 1000; // logo depois de abrir, sem travar a abertura
const KIOSK = process.env.SKYPRO_KIOSK === "1";

const parseVersion = (raw) => {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(raw || "").trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
};
const cmpVersion = (a, b) => {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
};
const fmtVersion = (v) => v.join(".");

function httpsGet(url, { headers = {}, timeout = 30000, maxBytes = 2 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, { headers: { "User-Agent": "RYZEN-Desktop", ...headers }, timeout }, (res) => {
      const chunks = [];
      let total = 0;
      res.on("data", (c) => {
        total += c.length;
        if (total > maxBytes) { req.destroy(new Error("resposta grande demais")); return; }
        chunks.push(c);
      });
      res.on("end", () => resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("tempo esgotado")));
    req.on("error", reject);
    req.end();
  });
}

// Download com redirecionamento controlado: o GitHub responde 302 para o
// host de artefatos dele; qualquer outro destino é recusado.
function download(url, dest, expectedSize, onProgress, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) return reject(new Error("redirecionamentos demais"));
    const req = https.request(url, { headers: { "User-Agent": "RYZEN-Desktop" }, timeout: 60000 }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode || 0)) {
        res.resume();
        let next;
        try { next = new URL(res.headers.location || ""); } catch { return reject(new Error("redirecionamento inválido")); }
        if (next.protocol !== "https:" || !REDIRECT_HOSTS.includes(next.hostname.toLowerCase())) {
          return reject(new Error("download recusado: destino fora do GitHub"));
        }
        return resolve(download(next.toString(), dest, expectedSize, onProgress, redirects + 1));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`download falhou (HTTP ${res.statusCode})`)); }
      const out = fs.createWriteStream(dest);
      let got = 0;
      let lastPct = -1;
      res.on("data", (c) => {
        got += c.length;
        if (expectedSize > 0) {
          const pct = Math.min(100, Math.floor((got / expectedSize) * 100));
          if (pct !== lastPct) { lastPct = pct; onProgress(pct); }
        }
      });
      res.pipe(out);
      out.on("finish", () => out.close(() => resolve(got)));
      out.on("error", (e) => { try { fs.unlinkSync(dest); } catch { /* ignora */ } reject(e); });
      res.on("error", (e) => { out.destroy(); try { fs.unlinkSync(dest); } catch { /* ignora */ } reject(e); });
    });
    req.on("timeout", () => req.destroy(new Error("tempo esgotado no download")));
    req.on("error", reject);
    req.end();
  });
}

const sha256File = (file) => new Promise((resolve, reject) => {
  const hash = crypto.createHash("sha256");
  const stream = fs.createReadStream(file);
  stream.on("data", (c) => hash.update(c));
  stream.on("end", () => resolve(hash.digest("hex")));
  stream.on("error", reject);
});

const run = (cmd, args, timeout = 300000) => new Promise((resolve) => {
  execFile(cmd, args, { timeout }, (err, stdout, stderr) => {
    resolve({ ok: !err, code: err && typeof err.code === "number" ? err.code : err ? 1 : 0, out: `${stdout || ""}${stderr || ""}`.trim() });
  });
});

// Qual arquivo da release serve para esta instalação.
// - ISO/Linux instalado via .deb: o .deb (foco principal).
// - Linux AppImage: o .AppImage novo substitui o atual.
// - Windows instalado (NSIS): o instalador .exe (silencioso, reabre o app).
// - Windows portátil e macOS: só avisa; a troca é manual (documentado).
function pickAsset(assets) {
  const byExt = (ext) => assets.filter((a) => a.name.toLowerCase().endsWith(ext));
  if (process.platform === "linux" && process.env.APPIMAGE) {
    return { asset: byExt(".appimage")[0], kind: "appimage" };
  }
  if (process.platform === "linux") {
    const debs = byExt(".deb");
    const asset = debs.find((a) => /amd64|x64/i.test(a.name)) || debs[0];
    return { asset, kind: "deb" };
  }
  if (process.platform === "win32") {
    if (process.env.PORTABLE_EXECUTABLE_FILE) return { asset: undefined, kind: "manual" };
    const exes = byExt(".exe");
    const asset = exes.find((a) => /setup/i.test(a.name)) || exes.find((a) => !/portable/i.test(a.name)) || exes[0];
    return { asset, kind: "nsis" };
  }
  return { asset: undefined, kind: "manual" };
}

function initUpdater({ app, send, handle }) {
  const current = parseVersion(app.getVersion()) || [0, 0, 0];
  let state = {
    status: "idle", // idle|checking|uptodate|available|downloading|ready|installing|error
    currentVersion: fmtVersion(current),
    latestVersion: null,
    progress: 0,
    message: "",
    canInstall: false,
    releaseUrl: `https://github.com/${REPO}/releases/latest`,
  };
  let pending = null; // { version, file, kind, assetName }
  let busy = false;

  const setState = (patch) => {
    state = { ...state, ...patch };
    send("gfn:event", { event: "updateState", data: state });
    return state;
  };

  const updatesDir = () => {
    const dir = path.join(app.getPath("userData"), "updates");
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };

  async function expectedSha256(release, asset) {
    // 1) digest que a própria API do GitHub publica para o artefato.
    if (typeof asset.digest === "string" && /^sha256:[0-9a-f]{64}$/i.test(asset.digest)) {
      return asset.digest.slice("sha256:".length).toLowerCase();
    }
    // 2) arquivo de checksums anexado à release (SHA256SUMS.txt ou *.sha256).
    const sums = (release.assets || []).find((a) => /sha256sums|checksums|\.sha256$/i.test(a.name)
      && typeof a.browser_download_url === "string" && a.browser_download_url.startsWith(DOWNLOAD_PREFIX));
    if (!sums) return null;
    try {
      // O download do checksum também passa pelo download() controlado.
      const tmp = path.join(updatesDir(), "checksums.txt");
      await download(sums.browser_download_url, tmp, sums.size || 0, () => {});
      const text = fs.readFileSync(tmp, "utf8");
      for (const line of text.split(/\r?\n/)) {
        const m = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line.trim());
        if (m && path.basename(m[2].trim()) === asset.name) return m[1].toLowerCase();
      }
      // Arquivo .sha256 de um artefato só: primeira linha com o hash.
      const single = /([0-9a-f]{64})/i.exec(text);
      if (/\.sha256$/i.test(sums.name) && single) return single[1].toLowerCase();
    } catch { /* sem checksum utilizável: segue só com tamanho + origem */ }
    return null;
  }

  async function checkAndDownload() {
    if (busy || state.status === "ready" || state.status === "installing") return state;
    busy = true;
    try {
      setState({ status: "checking", message: "Verificando atualizações…", progress: 0 });
      const res = await httpsGet(API_LATEST, { headers: { Accept: "application/vnd.github+json" } });
      if (res.status === 404) { // nenhuma release publicada ainda
        return setState({ status: "uptodate", message: "Você já está na versão mais recente.", latestVersion: state.currentVersion });
      }
      if (res.status !== 200) throw new Error(`GitHub respondeu HTTP ${res.status}`);
      const release = JSON.parse(res.body.toString("utf8"));
      const latest = parseVersion(release.tag_name);
      if (!latest || release.draft || release.prerelease) {
        return setState({ status: "uptodate", message: "Você já está na versão mais recente." });
      }
      const latestVersion = fmtVersion(latest);
      if (cmpVersion(latest, current) <= 0) {
        return setState({ status: "uptodate", latestVersion, message: "Você já está na versão mais recente." });
      }
      const assets = (release.assets || []).filter((a) => typeof a.browser_download_url === "string"
        && a.browser_download_url.startsWith(DOWNLOAD_PREFIX));
      const { asset, kind } = pickAsset(assets);
      if (!asset) {
        return setState({
          status: "available", latestVersion, canInstall: false,
          message: `Versão ${latestVersion} disponível. Nesta instalação a atualização é manual: baixe na página de releases.`,
        });
      }
      const file = path.join(updatesDir(), asset.name);
      // Já baixado e íntegro de uma verificação anterior? Reaproveita.
      const wantSha = await expectedSha256(release, asset);
      let reusable = false;
      try {
        if (fs.statSync(file).size === asset.size) {
          reusable = !wantSha || (await sha256File(file)) === wantSha;
        }
      } catch { reusable = false; }
      if (!reusable) {
        setState({ status: "downloading", latestVersion, progress: 0, message: `Baixando a versão ${latestVersion}…` });
        const got = await download(asset.browser_download_url, file, asset.size || 0,
          (pct) => setState({ status: "downloading", progress: pct }));
        if (asset.size && got !== asset.size) {
          try { fs.unlinkSync(file); } catch { /* ignora */ }
          throw new Error("o download veio incompleto; nada foi instalado");
        }
        if (wantSha && (await sha256File(file)) !== wantSha) {
          try { fs.unlinkSync(file); } catch { /* ignora */ }
          throw new Error("a conferência de integridade (SHA-256) falhou; nada foi instalado");
        }
      }
      pending = { version: latestVersion, file, kind, assetName: asset.name };
      return setState({
        status: "ready", latestVersion, progress: 100, canInstall: true,
        message: `Versão ${latestVersion} pronta para instalar.`,
      });
    } catch (e) {
      // Falha de rede/GitHub não é erro do usuário: fica honesto e quieto.
      return setState({ status: "error", message: `Não foi possível verificar atualizações agora (${e.message}).` });
    } finally {
      busy = false;
    }
  }

  async function installDeb(file) {
    // Confere o pacote antes de pedir privilégio: nome e versão esperados.
    const fields = await run("dpkg-deb", ["-f", file, "Package", "Version", "Architecture"], 30000);
    if (!fields.ok) throw new Error("o pacote baixado não é um .deb válido; nada foi instalado");
    const pkg = (/^Package:\s*(.+)$/m.exec(fields.out) || [])[1]?.trim().toLowerCase();
    const ver = parseVersion((/^Version:\s*(.+)$/m.exec(fields.out) || [])[1]?.trim());
    if (!["skypro", "ryzen"].includes(pkg || "") || !ver || cmpVersion(ver, current) <= 0) {
      throw new Error("o pacote baixado não é uma versão nova do RYZEN; nada foi instalado");
    }
    // Caminho principal (ISO instalada): helper root restrito, sudo sem senha
    // só para ele (ver /etc/sudoers.d/ryzen-update na ISO). O helper valida
    // de novo pacote/versão/caminho antes de instalar.
    if (fs.existsSync("/usr/local/bin/ryzen-update-install")) {
      const r = await run("sudo", ["-n", "/usr/local/bin/ryzen-update-install", file]);
      if (r.ok) return;
      throw new Error(`a instalação falhou e a versão atual foi mantida (${r.out.split("\n").pop() || "erro desconhecido"})`);
    }
    // Linux comum fora da ISO: sudo sem senha se existir; senão, honesto.
    const r = await run("sudo", ["-n", "apt-get", "install", "-y", file]);
    if (!r.ok) {
      throw new Error("não consegui instalar sem senha neste Linux. A versão atual foi mantida; instale o .deb da página de releases quando puder.");
    }
  }

  async function installAppImage(file) {
    const target = process.env.APPIMAGE;
    if (!target) throw new Error("AppImage atual não localizado; nada foi instalado");
    const backup = `${target}.old`;
    fs.copyFileSync(target, backup);
    try {
      fs.copyFileSync(file, target);
      fs.chmodSync(target, 0o755);
    } catch (e) {
      try { fs.copyFileSync(backup, target); } catch { /* mantém o que der */ }
      throw new Error(`a troca do AppImage falhou e a versão atual foi mantida (${e.message})`);
    }
  }

  async function install(o) {
    if (o && o.inGame) {
      return setState({ message: "Atualização pronta, mas não no meio do jogo: encerre a sessão e atualize." });
    }
    if (!pending || state.status !== "ready") return state;
    setState({ status: "installing", message: `Instalando a versão ${pending.version}…` });
    try {
      if (pending.kind === "deb") await installDeb(pending.file);
      else if (pending.kind === "appimage") await installAppImage(pending.file);
      else if (pending.kind === "nsis") {
        // Instalador NSIS silencioso que reabre o app ao terminar.
        const child = spawn(pending.file, ["/S", "--force-run"], { detached: true, stdio: "ignore" });
        child.unref();
        setState({ status: "installing", message: "Instalando e reiniciando o RYZEN…" });
        setTimeout(() => app.exit(0), 800);
        return state;
      } else {
        return setState({ status: "available", canInstall: false, message: "Nesta instalação a atualização é manual: baixe na página de releases." });
      }
      const doneVersion = pending.version;
      pending = null;
      setState({ status: "installing", message: `Versão ${doneVersion} instalada. Reiniciando o RYZEN…` });
      setTimeout(() => {
        // Na ISO, sair com código 42 faz a sessão relançar o app novo
        // (código 0 desligaria o computador). Fora da ISO, relaunch normal.
        if (KIOSK) app.exit(42);
        else { app.relaunch(); app.exit(0); }
      }, 800);
      return state;
    } catch (e) {
      // Fallback: pacote continua baixado para tentar de novo; app atual intacto.
      return setState({ status: "ready", canInstall: true, message: e.message });
    }
  }

  handle("gfn:updateStatus", () => state);
  handle("gfn:updateCheck", () => checkAndDownload());
  handle("gfn:updateInstall", (o) => install(o));

  // Verificação automática: logo após abrir e depois a cada 6 horas.
  // Só baixa em segundo plano; instalar é sempre decisão do usuário.
  setTimeout(() => { void checkAndDownload(); }, FIRST_CHECK_MS);
  setInterval(() => { void checkAndDownload(); }, CHECK_EVERY_MS);

  return { checkAndDownload, getState: () => state };
}

module.exports = { initUpdater };
