import QRCode from "qrcode";
import { StreamSession } from "../engine/stream.js";
import type { AccountConnection, Game, MobileApi, PreparedSession } from "../core/api.js";
import type { StreamSettings } from "../engine/types.js";
import { attachCapture } from "./capture.js";
import { initialsOf, type AuthProfile } from "../core/profile.js";
import { attachMobileControls, type MobileControls } from "./mobileControls.js";
import { safeKV } from "../mobile/api.js";
import { loadPrefs, savePrefs, DEFAULT_PREFS } from "./prefs.js";
import { applyMotion, attachJelly, attachJellyScroll, closeDialog, isShown, placeIndicator, replay, setShown, stagger } from "./motion.js";
import { DEFAULT_SETTINGS } from "../engine/types.js";
import { IpcSignaling } from "./ipcSignaling.js";
import { cleanError, progressText } from "./progress.js";
import { openSignupGuide } from "./signup.js";
import { coverFallbacks, coverInitials, coverHue } from "../core/catalog.js";
import { createQuickMenu, qmEl, QM_ICONS, type QmContent, type QmItem, type QmPanel } from "./quickmenu.js";
import { isGuidePressed, type PadLike } from "./gamepad.js";
import { openSocialAccount, refreshSocialAccountState, renderSocialPage, socialAccountSummary, startSocialCalls, startSocialPresence } from "./social.js";

const api: MobileApi = window.gfn;
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const views = ["library", "launch", "stream"] as const;
const show = (name: (typeof views)[number]) => {
  views.forEach((v) => ($(`view-${v}`).hidden = v !== name));
  if (name === "library") replay($(`view-${name}`), "venter", 600);
};

// ---------- animações (Aparência: "Animações de navegação" e "Modo gelatina") ----------
(function initMotion() {
  const kv = safeKV();
  let p = loadPrefs(kv);
  let saved = false; try { saved = kv.getItem("gfn.ui") !== null; } catch { /* sem armazenamento */ }
  let reduced = false; try { reduced = matchMedia("(prefers-reduced-motion: reduce)").matches; } catch { /* sem matchMedia */ }
  // Primeira abertura com "remover animações" ligado no sistema: começa desligado (dá para ligar nas configurações).
  if (!saved && reduced) { p = { ...p, anim: false, jelly: false }; savePrefs(kv, p); }
  applyMotion(p);
  attachJelly();
})();

let toastTimer: ReturnType<typeof setTimeout> | undefined;
function toast(message: string, action?: [string, () => void]) {
  const el = $("toast");
  el.textContent = message;
  if (action) {
    const b = document.createElement("button"); b.type = "button"; b.className = "toast-act"; b.textContent = action[0];
    b.addEventListener("click", () => { el.hidden = true; action[1](); });
    el.append(b);
  }
  el.hidden = false;
  el.classList.remove("toast-in"); void el.offsetWidth; el.classList.add("toast-in");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 15000);
}


// ---------- conta e perfil ----------
const AV_KEYS = { photo: "skypro.avatar", nick: "skypro.nick", color: "skypro.avatarColor" };
const AV_COLORS: [string, string][] = [["#405882", "#20335a"], ["#405882", "#1e3157"], ["#0ea5e9", "#233457"], ["#10b981", "#064e3b"], ["#f59e0b", "#233964"], ["#405882", "#284173"]];
let signedIn = false;
let profile: AuthProfile | null = null;
const kvGet = (k: string) => { try { return safeKV().getItem(k); } catch { return null; } };
const kvSet = (k: string, v: string) => { try { safeKV().setItem(k, v); } catch { toast("Não foi possível salvar neste aparelho."); } };
const displayName = () => (kvGet(AV_KEYS.nick)?.trim() || profile?.name || profile?.email?.split("@")[0] || "Jogador");
const avatarSrc = () => { const p = kvGet(AV_KEYS.photo); return p && p.startsWith("data:image/") ? p : profile?.picture; };
const avatarColor = () => AV_COLORS[Math.min(AV_COLORS.length - 1, Math.max(0, Number(kvGet(AV_KEYS.color)) || 0))];
function paintAvatars() {
  const src = signedIn ? avatarSrc() : undefined;
  const initial = signedIn ? initialsOf(displayName()) : "?";
  const [c1, c2] = signedIn ? avatarColor() : ["#213152", "#11192a"];
  document.querySelectorAll<HTMLElement>(".avatar").forEach((a) => {
    a.style.setProperty("--av1", c1); a.style.setProperty("--av2", c2);
    const img = a.querySelector("img"), b = a.querySelector("b");
    if (b) b.textContent = initial;
    if (img) { if (src) { img.src = src; img.hidden = false; } else { img.removeAttribute("src"); img.hidden = true; } }
  });
  $("acc-photo-rm").hidden = !kvGet(AV_KEYS.photo);
  const rzName = document.getElementById("rz-name"); if (rzName) rzName.textContent = `${displayName()}!`;
  const accent = kvGet("ryzen.accent"); if (accent && /^#[0-9a-f]{6}$/i.test(accent)) document.documentElement.style.setProperty("--accent", accent);
  document.querySelectorAll<HTMLElement>(".acc-colors button").forEach((b, i) => b.classList.toggle("on", i === (Number(kvGet(AV_KEYS.color)) || 0)));
}
async function refreshAccount() {
  try {
    signedIn = (await api.auth.status()).signedIn;
    profile = signedIn ? await api.auth.profile() : null;
  } catch { signedIn = false; profile = null; }
  $("acc-in").hidden = !signedIn; $("acc-out").hidden = signedIn;
  $("nav-acc").title = signedIn ? displayName() : "Entrar";
  $<HTMLInputElement>("acc-nick").value = signedIn ? displayName() : "";
  $("acc-email").textContent = profile?.email ?? "";
  $("acc-email").hidden = !profile?.email;
  paintAvatars();
}
/** Recorta no centro e reduz para 256x256 (JPEG): fica pequeno e cabe no armazenamento do app. */
async function photoToDataUrl(file: File): Promise<string> {
  const bmp = await createImageBitmap(file);
  const side = Math.min(bmp.width, bmp.height), size = 256;
  const c = document.createElement("canvas"); c.width = c.height = size;
  c.getContext("2d")!.drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) / 2, side, side, 0, 0, size, size);
  bmp.close?.();
  return c.toDataURL("image/jpeg", 0.85);
}
AV_COLORS.forEach(([c1, c2], i) => {
  const b = document.createElement("button"); b.type = "button"; b.setAttribute("aria-label", `Cor ${i + 1}`);
  b.style.background = `linear-gradient(135deg, ${c1}, ${c2})`;
  b.addEventListener("click", () => { kvSet(AV_KEYS.color, String(i)); paintAvatars(); });
  $("acc-colors").append(b);
});
$("acc-photo").addEventListener("click", () => $("acc-file").click());
$("acc-avatar").addEventListener("click", () => $("acc-file").click());
$("acc-file").addEventListener("change", async (e) => {
  const input = e.target as HTMLInputElement; const f = input.files?.[0]; input.value = "";
  if (!f) return;
  if (!f.type.startsWith("image/")) { toast("Escolha um arquivo de imagem."); return; }
  try { kvSet(AV_KEYS.photo, await photoToDataUrl(f)); paintAvatars(); } catch { toast("Não foi possível usar essa imagem."); }
});
$("acc-photo-rm").addEventListener("click", () => { try { safeKV().removeItem(AV_KEYS.photo); } catch { /* ignora */ } paintAvatars(); });
$<HTMLInputElement>("acc-nick").addEventListener("change", (e) => {
  const v = (e.target as HTMLInputElement).value.trim().slice(0, 24);
  if (v) kvSet(AV_KEYS.nick, v); else { try { safeKV().removeItem(AV_KEYS.nick); } catch { /* ignora */ } }
  void refreshAccount();
});
$("acc-games").addEventListener("click", () => $("btn-accounts").click());
$("acc-logout").addEventListener("click", () => void doLogout());
$("tb-avatar").addEventListener("click", () => setPage("acc"));

// ---------- login ----------
let challengeUrl = "";
let autoOpen = false;
api.auth.onChallenge(async (c) => {
  challengeUrl = c.verificationUriComplete;
  // Fluxo de celular: o login já abre no navegador com o código preenchido (sem digitar nem escanear).
  if (autoOpen) { autoOpen = false; void api.openExternal(challengeUrl).catch(() => undefined); }
  $("verify-uri").textContent = c.verificationUri;
  $("user-code").textContent = c.userCode;
  try { $<HTMLImageElement>("qr").src = await QRCode.toDataURL(c.verificationUriComplete, { margin: 1, width: 180 }); } catch { /* sem QR: o código basta */ }
  $("challenge").hidden = false;
});

async function doLogin(resume = false) {
  $<HTMLButtonElement>("btn-login").disabled = true;
  autoOpen = !resume;
  try {
    await api.auth.login(resume);
    $("challenge").hidden = true;
    mineCache = undefined;
    await refreshAccount();
    void refreshRemote();
    setPage("home");
    toast("Login feito. Bem-vindo!");
  } catch (e) {
    const m = cleanError(e);
    if (!/cancel/i.test(m)) toast(`Login falhou: ${m}`);
    $("challenge").hidden = true;
  } finally { $<HTMLButtonElement>("btn-login").disabled = false; }
}
$("btn-login").addEventListener("click", () => void doLogin());
$("btn-signup").addEventListener("click", () => openSignupGuide((u) => api.openExternal(u)));
$("btn-open-login").addEventListener("click", () => void api.openExternal(challengeUrl).catch(() => toast("Não há navegador neste aparelho: use o QR code ou o código.")));
$("btn-copy-code").addEventListener("click", async () => {
  try { await navigator.clipboard.writeText($("user-code").textContent ?? ""); toast("Código copiado."); } catch { toast("Não foi possível copiar; digite o código."); }
});
$("btn-cancel-login").addEventListener("click", () => void api.auth.cancel());
async function doLogout() {
  try { await api.auth.logout(); } catch (e) { toast(cleanError(e)); }
  for (const k of [AV_KEYS.photo, AV_KEYS.nick]) { try { safeKV().removeItem(k); } catch { /* ignora */ } }
  mineCache = undefined;
  await refreshAccount();
  $("resume-banner").hidden = true;
  setPage("acc");
}
$("btn-logout").addEventListener("click", () => { $<HTMLDialogElement>("settings").close(); void doLogout(); });

// ---------- biblioteca ----------
let searchTimer: ReturnType<typeof setTimeout> | undefined;
let searchSeq = 0;

/** Imagem do jogo sem corte feio: capa vertical preenche; imagem larga fica inteira sobre um fundo desfocado da própria arte. */
function artImage(box: HTMLElement, url: string, onFail?: () => void) {
  const img = document.createElement("img");
  img.alt = ""; img.referrerPolicy = "no-referrer"; img.decoding = "async";
  const queue = coverFallbacks(url); // se a arte vertical não existir, tenta as outras antes de desistir
  img.addEventListener("load", () => {
    if (img.naturalWidth / Math.max(1, img.naturalHeight) > 1.1) { box.classList.add("wide"); box.style.setProperty("--art", `url("${img.src.replace(/["\\]/g, "")}")`); }
  });
  img.addEventListener("error", () => { const next = queue.shift(); if (next) { img.src = next; return; } img.remove(); onFail?.(); });
  img.src = url;
  box.append(img);
}
/** Todo jogo tem capa: sem imagem (ou se ela falhar), aparece uma capa gerada com as iniciais e a cor do título. */
function coverPlaceholder(el: HTMLElement, title: string) {
  el.dataset.ini = coverInitials(title);
  el.style.setProperty("--h", String(coverHue(title)));
}


// ---------- favoritos (igual ao mobile: coração no card, chip Favoritos) ----------
const FAV_KEY = "ryzen.favs";
function loadFavs(): Game[] {
  try {
    const raw = JSON.parse(safeKV().getItem(FAV_KEY) ?? "[]");
    return (Array.isArray(raw) ? raw : []).filter((g) => g && g.id && g.title).slice(0, 200);
  } catch { return []; }
}
const isFav = (g: Game) => loadFavs().some((f) => f.id === g.id);
let onFavsChanged: (() => void) | undefined;
function toggleFav(g: Game) {
  const favs = loadFavs();
  const next = favs.some((f) => f.id === g.id) ? favs.filter((f) => f.id !== g.id) : [g, ...favs];
  kvSet(FAV_KEY, JSON.stringify(next.slice(0, 200)));
  if (onFavsChanged && !$("page-account").hidden) onFavsChanged(); else void loadLibrary();
}
/** Possui o jogo? Grátis ou presente na biblioteca da conta (igual ao isOwned do mobile). */
const isOwned = (g: Game) => g.free === true || (mineCache?.some((m) => m.id === g.id) ?? false);
const genreOf = (g: Game) => g.genres?.[0] || "Jogo";

const ICON_PLAY = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l11-6.5z" fill="currentColor"/></svg>';
const ICON_CART = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 4h2.4l2.2 11.2a1.8 1.8 0 0 0 1.8 1.4h8.4a1.8 1.8 0 0 0 1.8-1.4L21 8H6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><circle cx="10" cy="20.4" r="1.6" fill="currentColor"/><circle cx="17.5" cy="20.4" r="1.6" fill="currentColor"/></svg>';
const ICON_HEART = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20.7C6.4 16.9 3 13.6 3 9.9 3 7.2 5.1 5 7.8 5c1.7 0 3.3.9 4.2 2.3C12.9 5.9 14.5 5 16.2 5 18.9 5 21 7.2 21 9.9c0 3.7-3.4 7-9 10.8z" fill="currentColor"/></svg>';

/** Botão Jogar (accent) ou Adquirir (discreto), como no card da loja mobile. */
function actionBtn(g: Game): HTMLElement {
  const owned = isOwned(g);
  const b = document.createElement("button");
  b.type = "button";
  b.className = `rz-action${owned ? " owned" : ""}`;
  b.innerHTML = owned ? ICON_PLAY : ICON_CART;
  const lbl = document.createElement("span"); lbl.textContent = owned ? "Jogar" : "Adquirir";
  b.append(lbl);
  b.addEventListener("click", (e) => { e.stopPropagation(); void play(g.id, g.title, g.imageUrl, g.altId); });
  return b;
}
function freeBadge(): HTMLElement {
  const s = document.createElement("span"); s.className = "rz-free"; s.textContent = "Grátis"; return s;
}
function artBox(g: Game, cls: string): HTMLElement {
  const art = document.createElement("div");
  art.className = cls;
  coverPlaceholder(art, g.title);
  if (g.imageUrl) artImage(art, g.imageUrl);
  return art;
}

/** Card da grade da Loja: arte 16:9, nome, gênero e botão Jogar/Adquirir. */
function storeCard(g: Game): HTMLElement {
  const card = document.createElement("article");
  card.className = "rz-card";
  const art = artBox(g, "art rz-card-art");
  if (g.free === true) art.append(freeBadge());
  const body = document.createElement("div"); body.className = "rz-card-body";
  const t = document.createElement("div"); t.className = "rz-card-t"; t.textContent = g.title;
  const sub = document.createElement("div"); sub.className = "rz-card-sub"; sub.textContent = genreOf(g);
  body.append(t, sub, actionBtn(g));
  card.append(art, body);
  makeFocusable(card, g);
  return card;
}

/** Card largo do carrossel de destaque da Loja (selo DESTAQUE, gradiente, botão + detalhes). */
function featuredCard(g: Game): HTMLElement {
  const card = document.createElement("article");
  card.className = "rz-feat";
  const art = artBox(g, "art rz-feat-art");
  if (g.free === true) art.append(freeBadge());
  const info = document.createElement("div"); info.className = "rz-feat-info";
  const kick = document.createElement("span"); kick.className = "rz-feat-kick"; kick.textContent = "★ DESTAQUE";
  const t = document.createElement("div"); t.className = "rz-feat-t"; t.textContent = g.title;
  const sub = document.createElement("div"); sub.className = "rz-card-sub"; sub.textContent = genreOf(g);
  const row = document.createElement("div"); row.className = "rz-feat-row";
  const more = document.createElement("button");
  more.type = "button"; more.className = "rz-round"; more.textContent = "···"; more.setAttribute("aria-label", "Detalhes");
  more.addEventListener("click", (e) => { e.stopPropagation(); showDetails(g); });
  row.append(actionBtn(g), more);
  info.append(kick, t, sub, row);
  card.append(art, info);
  makeFocusable(card, g);
  return card;
}

/** Card da Biblioteca: capa vertical 2:3 cheia, coração se favorito (igual ao mobile). */
function libCard(g: Game): HTMLElement {
  const card = document.createElement("article");
  card.className = "rz-lib";
  card.setAttribute("aria-label", g.title);
  const art = artBox(g, "art rz-lib-art");
  if (isFav(g)) { const h = document.createElement("span"); h.className = "rz-heart"; h.innerHTML = ICON_HEART; art.append(h); }
  const t = document.createElement("div"); t.className = "rz-lib-t"; t.textContent = g.title;
  card.append(art, t);
  makeFocusable(card, g);
  card.addEventListener("contextmenu", (e) => { e.preventDefault(); toggleFav(g); });
  return card;
}


/** Card focável estilo console: clique/Enter abre detalhes; setas movem o foco na grade. */
function makeFocusable(card: HTMLElement, g: Game) {
  card.tabIndex = 0;
  card.setAttribute("role", "button");
  card.addEventListener("click", () => showDetails(g));
  card.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); showDetails(g); }
  });
}
document.addEventListener("keydown", (e) => {
  if (!["ArrowRight", "ArrowLeft", "ArrowDown", "ArrowUp"].includes(e.key)) return;
  const cur = document.activeElement as HTMLElement | null;
  if (cur && $("page-social").contains(cur) && !cur.matches("input, textarea, select")) {
    const items = [...$("page-social").querySelectorAll<HTMLElement>(".rz-soc-focus")]
      .filter((c) => c.offsetParent !== null && !(c as HTMLButtonElement).disabled);
    const i = items.indexOf(cur); if (i < 0) return;
    e.preventDefault();
    const fwd = e.key === "ArrowRight" || e.key === "ArrowDown";
    const next = items[Math.min(items.length - 1, Math.max(0, i + (fwd ? 1 : -1)))];
    next?.focus(); next?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    return;
  }
  if (cur && $("page-account").contains(cur) && !cur.matches("input, textarea, select")) {
    const items = [...$("page-account").querySelectorAll<HTMLElement>(".rz-lib, .rz-prof-btn, .rz-prof-link, .rz-prof-av")]
      .filter((c) => c.offsetParent !== null);
    const i = items.indexOf(cur); if (i < 0) return;
    e.preventDefault();
    const fwd = e.key === "ArrowRight" || e.key === "ArrowDown";
    const next = items[Math.min(items.length - 1, Math.max(0, i + (fwd ? 1 : -1)))];
    next?.focus(); next?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    return;
  }
  if (!cur || !$("page-grid").contains(cur) || !cur.matches(".rz-card, .rz-lib, .rz-feat")) return;
  const cards = [...$("page-grid").querySelectorAll<HTMLElement>(".rz-feat, .rz-card, .rz-lib")].filter((c) => c.offsetParent !== null);
  const i = cards.indexOf(cur); if (i < 0) return;
  e.preventDefault();
  const cols = Math.max(1, Math.round(($("grid").clientWidth || 1) / Math.max(1, cur.offsetWidth + 18)));
  const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : e.key === "ArrowDown" ? cols : -cols;
  const next = cards[Math.min(cards.length - 1, Math.max(0, i + step))];
  next?.focus(); next?.scrollIntoView({ block: "nearest", behavior: "smooth" });
});

/** Detalhes do jogo, como o diálogo do mobile: capa, chips, Jogar/Adquirir e Favoritar. */
function showDetails(g: Game) {
  const dlg = $<HTMLDialogElement>("rz-details");
  const owned = isOwned(g);
  const art = $("rz-det-art"); art.replaceChildren(); art.className = "art rz-det-art";
  coverPlaceholder(art, g.title);
  if (g.imageUrl) artImage(art, g.imageUrl);
  $("rz-det-title").textContent = g.title;
  const chips = $("rz-det-chips"); chips.replaceChildren();
  const mkChip = (txt: string, filled: boolean) => {
    const c = document.createElement("span"); c.className = `rz-det-chip${filled ? " filled" : ""}`; c.textContent = txt; chips.append(c);
  };
  mkChip(genreOf(g), true);
  if (g.store) mkChip(g.store, false);
  if (g.free === true) mkChip("Gratuito", false);
  $("rz-det-note").textContent = owned ? "" :
    "Este jogo não está na sua biblioteca. Ao tocar em Adquirir, abrimos a sessão com a loja aberta na página do jogo, para você comprar por lá.";
  const playBtn = $<HTMLButtonElement>("rz-det-play");
  playBtn.innerHTML = owned ? ICON_PLAY : ICON_CART;
  const pl = document.createElement("span"); pl.textContent = owned ? "Jogar" : "Adquirir"; playBtn.append(pl);
  playBtn.onclick = () => { dlg.close(); void play(g.id, g.title, g.imageUrl, g.altId); };
  const favBtn = $<HTMLButtonElement>("rz-det-fav");
  favBtn.innerHTML = ICON_HEART;
  const fl = document.createElement("span"); fl.textContent = isFav(g) ? "Remover" : "Favoritar"; favBtn.append(fl);
  favBtn.onclick = () => { toggleFav(g); showDetails(g); };
  if (!dlg.open) dlg.showModal();
}

type LibMode = "catalog" | "mine";
let libMode: LibMode = "catalog";
let mineCache: Game[] | undefined;
let mineAt = 0;
const MINE_FRESH_MS = 120_000;
let storeAll: Game[] | undefined;
let mineWanted = false;

// ---------- loja ----------
type Chip = "all" | "free" | "favs";
let chip: Chip = "all";
let genre: string | undefined;         // gênero escolhido nos chips
let libChip: "all" | "favs" = "all";   // Biblioteca: Todos/Favoritos (kChips do mobile)
let shown = 0;
let currentList: Game[] = [];
const PAGE_N = 90;

function chipBtn(label: string, on: boolean, fn: () => void): HTMLElement {
  const b = document.createElement("button");
  b.type = "button"; b.className = `chip${on ? " on" : ""}`; b.textContent = label;
  b.addEventListener("click", fn);
  return b;
}
/** Chips da Loja: Todos, Gratuitos, Favoritos e os gêneros reais do catálogo. */
function paintStoreChips(all: Game[]) {
  const row = $("chips"); row.hidden = false;
  const counts = new Map<string, number>();
  for (const g of all) { const x = g.genres?.[0] || "Outros"; counts.set(x, (counts.get(x) ?? 0) + 1); }
  const genres = [...counts.entries()].sort((a, b) => (a[0] === "Outros" ? 1 : b[0] === "Outros" ? -1 : b[1] - a[1])).map(([x]) => x);
  if (genre && !genres.includes(genre)) genres.unshift(genre);
  const items = [
    chipBtn("Todos", chip === "all" && !genre, () => { chip = "all"; genre = undefined; void renderStore(); }),
    chipBtn("Gratuitos", chip === "free" && !genre, () => { chip = "free"; genre = undefined; void renderStore(); }),
  ];
  if (loadFavs().length || chip === "favs")
    items.push(chipBtn("Favoritos", chip === "favs", () => { chip = "favs"; genre = undefined; void renderStore(); }));
  for (const x of genres)
    items.push(chipBtn(x, genre === x, () => { genre = genre === x ? undefined : x; if (genre) chip = "all"; void renderStore(); }));
  row.replaceChildren(...items);
}
/** Chips da Biblioteca: Todos, Favoritos e Atualizar (igual ao mobile). */
function paintLibChips() {
  const row = $("chips"); row.hidden = false;
  row.replaceChildren(
    chipBtn("Todos", libChip === "all", () => { libChip = "all"; void renderMine(); }),
    chipBtn("Favoritos", libChip === "favs", () => { libChip = "favs"; void renderMine(); }),
    chipBtn("Atualizar", false, () => { mineCache = undefined; void renderMine(); }),
  );
}

function applyFilters(all: Game[]): Game[] {
  const q = $<HTMLInputElement>("search").value.trim().toLowerCase();
  const base = chip === "favs" ? loadFavs() : all;
  return base.filter((g) => {
    if (q && !`${g.title} ${g.store} ${(g.genres ?? []).join(" ")}`.toLowerCase().includes(q)) return false;
    if (chip === "free" && g.free !== true) return false;
    if (genre && (g.genres?.[0] || "Outros") !== genre) return false;
    return true;
  });
}

function showGrid(list: Game[], title: string, card: (g: Game) => HTMLElement) {
  currentList = list; shown = 0;
  $("grid").className = libMode === "mine" ? "grid rz-libgrid" : "grid rz-storegrid";
  $("results-title").textContent = title;
  $("results-count").textContent = list.length ? `${list.length} ${list.length === 1 ? "jogo" : "jogos"}` : "";
  $("grid").replaceChildren();
  $("library-status").textContent = list.length ? "" :
    ($<HTMLInputElement>("search").value.trim() ? "Nada encontrado para essa busca." : "Nenhum jogo por aqui ainda.");
  const more = () => {
    const next = currentList.slice(shown, shown + PAGE_N);
    const first = shown === 0;
    $("grid").append(...next.map(card));
    if (first) stagger($("grid").children);
    shown += next.length;
    $("grid-more").hidden = shown >= currentList.length;
  };
  $<HTMLButtonElement>("grid-more").onclick = more;
  more();
}

async function renderStore() {
  const seq = ++searchSeq;
  $("rz-featured-wrap").hidden = true;
  try {
    $("library-status").textContent = storeAll ? "" : "Carregando…";
    storeAll ??= await api.catalog.list("");
    if (seq !== searchSeq) return;
    // saber o que a conta possui (botão Jogar x Adquirir), sem travar a loja
    if (signedIn && !mineCache && !mineWanted) {
      mineWanted = true;
      void api.library.list().then((l) => { mineCache = l; mineAt = Date.now(); if (libMode === "catalog") void renderStore(); }).catch(() => undefined);
    }
    paintStoreChips(storeAll);
    const q = $<HTMLInputElement>("search").value.trim();
    const games = applyFilters(storeAll);
    // carrossel de destaque: favoritos primeiro, depois a lista atual (some na busca)
    if (!q) {
      const seen = new Set<string>(); const feat: Game[] = [];
      for (const g of [...loadFavs(), ...games]) if (!seen.has(g.id)) { seen.add(g.id); feat.push(g); }
      const top = feat.filter((g) => g.imageUrl).slice(0, 6);
      if (top.length) {
        $("row-featured").replaceChildren(...top.map(featuredCard));
        $("rz-featured-wrap").hidden = false;
        stagger($("row-featured").children);
      }
    }
    const title = q ? "Resultados" : chip === "favs" ? "Favoritos" : genre ?? (chip === "free" ? "Jogos gratuitos" : "Todos os jogos");
    showGrid(games, title, storeCard);
  } catch (e) {
    if (seq !== searchSeq) return;
    $("grid").replaceChildren(); $("grid-more").hidden = true;
    $("library-status").textContent = `Não foi possível carregar o catálogo: ${cleanError(e)}`;
  }
}
async function renderMine() {
  const seq = ++searchSeq;
  $("rz-featured-wrap").hidden = true;
  paintLibChips();
  if (!signedIn) {
    $("grid").replaceChildren(); $("grid-more").hidden = true;
    $("results-title").textContent = "Biblioteca"; $("results-count").textContent = "";
    $("library-status").textContent = "Entre na sua conta NVIDIA (aba Conta) para ver a sua biblioteca.";
    return;
  }
  $("library-status").textContent = mineCache ? "" : "Carregando…";
  try {
    if (!mineCache) { mineCache = await api.library.list(); mineAt = Date.now(); }
    else if (Date.now() - mineAt > MINE_FRESH_MS) {
      mineAt = Date.now();
      void api.library.list().then((l) => { const grew = l.length !== mineCache?.length; mineCache = l; if (grew && libMode === "mine" && seq === searchSeq) void renderMine(); }).catch(() => undefined);
    }
    if (seq !== searchSeq) return;
    const q = $<HTMLInputElement>("search").value.trim().toLowerCase();
    const base = libChip === "favs" ? mineCache.filter(isFav) : mineCache;
    const games = base.filter((g) => !q || `${g.title} ${g.store}`.toLowerCase().includes(q));
    showGrid(games, "Biblioteca", libCard);
    if (!games.length) $("library-status").textContent = q ? "Nada encontrado para essa busca."
      : libChip === "favs" ? "Nenhum favorito ainda. Clique com o botão direito num jogo para favoritar."
      : "Nenhum jogo nas contas conectadas. Vincule suas lojas em Configurações → Conta → Contas de jogos e sincronize.";
  } catch (e) {
    if (seq === searchSeq) { $("library-status").textContent = `Não foi possível carregar a biblioteca: ${cleanError(e)}`; }
  }
}
function loadLibrary(_query?: string) { return libMode === "mine" ? renderMine() : renderStore(); }

type Page = "home" | "store" | "lib" | "community" | "friends" | "acc";
let page: Page = "home";
const NAV: Record<Page, string> = { home: "nav-home", store: "nav-store", lib: "nav-lib", community: "nav-community", friends: "nav-friends", acc: "nav-acc" };
const ORDER: Record<Page, number> = { home: 0, store: 1, lib: 2, community: 3, friends: 4, acc: 5 };
const pill = document.querySelector<HTMLElement>(".pill")!;
function syncNav(animate: boolean, forward: boolean) { placeIndicator($("nav-ind"), pill, $(NAV[page]), "y", animate, forward); }
window.addEventListener("resize", () => syncNav(false, true));
function setPage(p: Page) {
  const prev = page;
  const changed = p !== prev;
  page = p;
  for (const k of Object.keys(NAV) as Page[]) {
    $(NAV[k]).classList.toggle("on", k === p);
    $(NAV[k]).setAttribute("aria-selected", String(k === p));
  }
  $("page-home").hidden = p !== "home";
  $("page-grid").hidden = p !== "lib" && p !== "store";
  $("page-account").hidden = p !== "acc";
  $("page-social").hidden = p !== "community" && p !== "friends";
  const forward = ORDER[p] > ORDER[prev];
  syncNav(changed, forward);
  if (changed) { const pg = p === "home" ? $("page-home") : p === "acc" ? $("page-account") : p === "community" || p === "friends" ? $("page-social") : $("page-grid"); pg.classList.remove("enter-fwd", "enter-back"); replay(pg, forward ? "enter-fwd" : "enter-back"); }
  if (p === "home") { void renderHome(); return; }
  if (p === "acc") { void renderProfile(); return; }
  if (p === "community" || p === "friends") {
    // Comunidade/Amigos (parte 2): Firebase do mobile via social.ts.
    // Nao toca no login NVIDIA nem no iniciar jogos.
    void renderSocialPage(p, socialOpts());
    return;
  }
  libMode = p === "lib" ? "mine" : "catalog";
  if (changed) { $<HTMLInputElement>("search").value = ""; chip = "all"; genre = undefined; libChip = "all"; }
  $("grid-title").textContent = p === "lib" ? "Biblioteca" : "Ryzen Store";
  $("store-scroll").scrollTop = 0;
  void loadLibrary();
}
$("nav-home").addEventListener("click", () => setPage("home"));
$("nav-lib").addEventListener("click", () => setPage("lib"));
$("nav-store").addEventListener("click", () => setPage("store"));
$("nav-acc").addEventListener("click", () => setPage("acc"));
$("nav-community").addEventListener("click", () => setPage("community"));
$("nav-friends").addEventListener("click", () => setPage("friends"));
$("nav-support").addEventListener("click", () => toast("Suporte do RYZEN: em breve no PC, igual ao app."));
// Presença da comunidade (seen a cada 2 min) e escuta de chamada de voz
// recebida enquanto o app estiver aberto; os dois só agem depois que a
// conta social existe (primeira visita a Comunidade/Amigos).
startSocialPresence();
startSocialCalls();
// Conta social (parte 4): mesmo diálogo da Comunidade, aberto do perfil
// próprio e de Configurações. Não toca no login NVIDIA nem em jogar.
const socialOpts = () => ({
  displayName: displayName(),
  colorIndex: Number(kvGet(AV_KEYS.color)) || 0,
  toast,
});
function paintSocialAccountState() {
  const summary = socialAccountSummary();
  const set = document.getElementById("set-social-state");
  if (set) set.textContent = summary;
  const prof = document.getElementById("rz-prof-social-state");
  if (prof) prof.textContent = summary;
  // Atualiza com o estado real (lookup) se já existe conta neste PC,
  // sem criar conta de quem nunca abriu a Comunidade.
  void refreshSocialAccountState().then((fresh) => {
    const s2 = document.getElementById("set-social-state");
    if (s2) s2.textContent = fresh;
    const p2 = document.getElementById("rz-prof-social-state");
    if (p2) p2.textContent = fresh;
  }).catch(() => undefined);
}
$("rz-prof-social").addEventListener("click", () =>
  openSocialAccount(socialOpts(), paintSocialAccountState));
$("rz-search").addEventListener("click", () => { setPage("store"); $<HTMLInputElement>("search").focus(); });
$("rz-friends").addEventListener("click", () => setPage("friends"));
$("rz-notif").addEventListener("click", () => toast("Nenhuma notificação nova."));
$("rz-play").addEventListener("click", () => { if (!$("chero").hidden) $("chero-start").click(); else setPage("lib"); });

// ---------- Perfil (parte 1): so dados reais ja existentes no desktop ----------
// Nick/foto da conta NVIDIA (ou os escolhidos neste aparelho), biblioteca da
// conta, favoritos e recentes locais. Banner/posts/seguidores dependem do
// Firebase do mobile: a interface ja tem o lugar, com estado honesto.
let profileSeq = 0;
function profGrid(gridId: string, emptyId: string, countId: string, games: Game[], emptyText: string) {
  $(gridId).replaceChildren(...games.slice(0, 12).map(libCard));
  $(emptyId).textContent = games.length ? "" : emptyText;
  $(countId).textContent = games.length ? `${games.length} ${games.length === 1 ? "jogo" : "jogos"}` : "";
}
async function renderProfile() {
  const seq = ++profileSeq;
  await refreshAccount();
  if (seq !== profileSeq) return;
  const favs = loadFavs(), recents = loadRecents();
  $("rz-prof-name").textContent = signedIn ? displayName() : "Jogador";
  $("rz-prof-sub").textContent = signedIn
    ? (profile?.email ?? "Conta NVIDIA conectada neste aparelho.")
    : "Entre na sua conta NVIDIA para ver a sua biblioteca e jogar. Favoritos e recentes deste aparelho já aparecem abaixo.";
  $("rz-prof-status").hidden = !signedIn;
  $("rz-stat-favs").textContent = String(favs.length);
  $("rz-stat-recent").textContent = String(recents.length);
  $("rz-stat-sess").textContent = String(Number(kvGet("skypro.sessN")) || 0);
  $("rz-stat-lib").textContent = signedIn && mineCache ? String(mineCache.length) : "—";
  paintSocialAccountState();
  // Banner: arte real do ultimo jogo jogado (ou do primeiro favorito); sem arte, gradiente do tema.
  const bannerGame = recents.find((g) => g.imageUrl) ?? favs.find((g) => g.imageUrl);
  const bannerImg = $<HTMLImageElement>("rz-prof-banner-img");
  const bannerNote = $("rz-prof-banner-note");
  bannerImg.onerror = () => { bannerImg.hidden = true; bannerNote.hidden = true; };
  if (bannerGame?.imageUrl) {
    bannerImg.src = bannerGame.imageUrl; bannerImg.hidden = false;
    bannerNote.textContent = `Arte de ${bannerGame.title}`; bannerNote.hidden = false;
  } else { bannerImg.removeAttribute("src"); bannerImg.hidden = true; bannerNote.hidden = true; }
  profGrid("rz-prof-favs-grid", "rz-prof-favs-empty", "rz-prof-favs-count", favs,
    "Nenhum favorito ainda. Na Loja ou na Biblioteca, abra um jogo e toque em Favoritar (ou clique com o botão direito na Biblioteca).");
  profGrid("rz-prof-recent-grid", "rz-prof-recent-empty", "rz-prof-recent-count", recents,
    "Você ainda não jogou nada neste aparelho. Quando jogar, os jogos aparecem aqui.");
  if (!signedIn) {
    profGrid("rz-prof-lib-grid", "rz-prof-lib-empty", "rz-prof-lib-count", [],
      "Entre na sua conta NVIDIA (logo abaixo) para ver a sua biblioteca aqui.");
    return;
  }
  if (!mineCache) $("rz-prof-lib-empty").textContent = "Carregando a sua biblioteca…";
  try {
    if (!mineCache) { mineCache = await api.library.list(); mineAt = Date.now(); }
    if (seq !== profileSeq) return;
    $("rz-stat-lib").textContent = String(mineCache.length);
    profGrid("rz-prof-lib-grid", "rz-prof-lib-empty", "rz-prof-lib-count", mineCache,
      "Nenhum jogo nas contas conectadas. Vincule suas lojas em Contas de jogos e sincronize.");
  } catch (e) {
    if (seq === profileSeq) {
      $("rz-prof-lib-grid").replaceChildren(); $("rz-prof-lib-count").textContent = "";
      $("rz-prof-lib-empty").textContent = `Não foi possível carregar a biblioteca: ${cleanError(e)}`;
    }
  }
}
onFavsChanged = () => void renderProfile();
$("rz-prof-lib").addEventListener("click", () => setPage("lib"));
$("rz-prof-lib-all").addEventListener("click", () => setPage("lib"));
$("rz-prof-favs").addEventListener("click", () => { setPage("lib"); libChip = "favs"; void renderMine(); });
$("rz-prof-store").addEventListener("click", () => setPage("store"));
$("rz-prof-games").addEventListener("click", () => $("btn-accounts").click());
$("rz-prof-edit").addEventListener("click", () => {
  if (signedIn) { $("acc-in").scrollIntoView({ behavior: "smooth", block: "center" }); $<HTMLInputElement>("acc-nick").focus(); }
  else $("acc-out").scrollIntoView({ behavior: "smooth", block: "center" });
});
$("rz-prof-avatar").addEventListener("click", () => {
  if (signedIn) $("acc-file").click();
  else { $("acc-out").scrollIntoView({ behavior: "smooth", block: "center" }); $<HTMLButtonElement>("btn-login").focus(); }
});
// Esc volta para o Inicio (fora de dialogo, do jogo e de campos de texto).
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || playing || document.querySelector("dialog[open]")) return;
  const t = e.target as HTMLElement | null;
  if (t && t.matches("input, textarea, select")) { t.blur(); return; }
  if (!$("view-library").hidden && page !== "home") { e.preventDefault(); setPage("home"); }
});

// ---------- início: "Continue jogando" + descobertas ----------
const RECENT_KEY = "gfn.recent";
function loadRecents(): Game[] {
  try {
    const raw = JSON.parse(safeKV().getItem(RECENT_KEY) ?? "[]");
    return (Array.isArray(raw) ? raw : []).filter((g) => g && /^\d{1,12}$/.test(String(g.id))).slice(0, 12).map((g) => ({
      id: String(g.id), title: String(g.title ?? "").slice(0, 120) || `App ${g.id}`, store: "",
      imageUrl: typeof g.imageUrl === "string" && g.imageUrl.startsWith("https://") ? g.imageUrl : undefined,
    }));
  } catch { return []; }
}
function rememberRecent(id: string, title: string | undefined, imageUrl: string | undefined) {
  const known = loadRecents().find((g) => g.id === id);
  const entry = { id, title: title ?? known?.title ?? `App ${id}`, imageUrl: imageUrl ?? known?.imageUrl };
  const list = [entry, ...loadRecents().filter((g) => g.id !== id)].slice(0, 12);
  try { safeKV().setItem(RECENT_KEY, JSON.stringify(list)); } catch { /* sem armazenamento */ }
}
const PLAY_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="11" fill="#ffffff"/><path d="M9.6 7.4v9.2l7.4-4.6z" fill="#0a0f18"/></svg>';
function pcard(g: Game, first: boolean, label: string): HTMLElement {
  const b = document.createElement("button");
  b.type = "button";
  b.className = first ? "pcard first" : "pcard";
  b.setAttribute("aria-label", `${label}: ${g.title}`);
  coverPlaceholder(b, g.title);
  if (g.imageUrl) artImage(b, g.imageUrl, () => b.classList.add("noart")); else b.classList.add("noart");
  const nm = document.createElement("div"); nm.className = "nm"; nm.textContent = g.title;
  const go = document.createElement("div"); go.className = "go";
  go.innerHTML = `<div class="pl">${PLAY_ICON}<span></span></div><div class="trk"></div>`;
  (go.querySelector("span") as HTMLElement).textContent = label;
  b.append(nm, go);
  b.addEventListener("click", () => void play(g.id, g.title, g.imageUrl, g.altId));
  return b;
}
const HOME_MAX = 12;
/** Arte do jogo em destaque vira o fundo desfocado da janela (como no OpenNOW). */
function setAmbient(url?: string) {
  const lib = $("view-library");
  if (url) lib.style.setProperty("--amb", `url("${url.replace(/["\\]/g, "")}")`); else lib.style.removeProperty("--amb");
}
/** Card grande "Continuar jogando"; sem jogo, volta o banner de apresentação. */
function showHero(g?: Game, played = false) {
  $("chero").hidden = !g; $("hero").hidden = !!g;
  setAmbient(g?.imageUrl);
  if (!g) return;
  $("chero-kicker").textContent = played ? "CONTINUAR JOGANDO" : "DA SUA BIBLIOTECA";
  $("chero-title").textContent = g.title;
  $("chero-meta").textContent = played ? "Jogado recentemente neste app" : "Pronto para jogar na nuvem";
  const img = $<HTMLImageElement>("chero-img");
  if (g.imageUrl) { img.src = g.imageUrl; img.hidden = false; } else { img.removeAttribute("src"); img.hidden = true; }
  $("chero-start").onclick = () => void play(g.id, g.title, g.imageUrl, g.altId);
  $("chero-details").onclick = () => setPage("lib");
  void api.settings.get().then((st) => {
    const h = Number(String(st.resolution).split("x")[1]) || "";
    $("chero-chip").lastElementChild!.textContent = `${h}p · ${st.fps} fps · ${st.codec}`;
  }).catch(() => undefined);
}
let homeSeq = 0;
function homeHint(text: string, action?: [string, () => void]): HTMLElement {
  const d = document.createElement("div"); d.className = "recent-hint";
  const p = document.createElement("p"); p.textContent = text; d.append(p);
  if (action) { const b = document.createElement("button"); b.type = "button"; b.className = "mini"; b.textContent = action[0]; b.addEventListener("click", action[1]); d.append(b); }
  return d;
}
/** "Continue jogando": só jogos da sua biblioteca, no máximo 5 — os que você jogou aqui primeiro, depois os mais recentes da conta. */
function homeItems(library: Game[]): { items: Game[]; played: number } {
  const order = new Map(loadRecents().map((g, i) => [g.id, i] as const));
  const played = library.filter((g) => order.has(g.id)).sort((x, y) => order.get(x.id)! - order.get(y.id)!);
  const rest = library.filter((g) => !order.has(g.id));
  const items = [...played, ...rest].slice(0, HOME_MAX);
  return { items, played: Math.min(played.length, items.length) };
}
async function renderHome() {
  const seq = ++homeSeq;
  const box = $("recent");
  if (!signedIn) {
    showHero(); $("tb-count").textContent = ""; $("sec-recent").hidden = box.hidden = false;
    box.replaceChildren(homeHint("Entre na sua conta NVIDIA para ver a sua biblioteca e jogar. A Loja já está liberada.", ["Entrar", () => setPage("acc")]));
    return;
  }
  const draw = (library: Game[]) => {
    if (seq !== homeSeq) return;
    $("tb-count").textContent = `${library.length} jogos`;
    const { items, played } = homeItems(library);
    if (!items.length) {
      showHero();
      box.replaceChildren(homeHint("Sua biblioteca está vazia. Vincule suas lojas (Steam, Epic, Ubisoft…) e sincronize para os seus jogos aparecerem aqui.", ["Vincular contas", () => $("btn-accounts").click()]));
      return;
    }
    showHero(items[0], played > 0);
    $("sec-recent").hidden = true; box.hidden = false;
    const lib = document.createElement("button"); lib.type = "button"; lib.className = "pcard rz-libcard";
    lib.setAttribute("aria-label", "Biblioteca");
    lib.innerHTML = `<img src="skypro.png" alt="" /><span class="nm">Biblioteca</span>`;
    lib.addEventListener("click", () => setPage("lib"));
    box.replaceChildren(lib, ...items.map((g, i) => pcard(g, i === 0, i < played ? "Continuar" : "Jogar")));
    stagger(box.children);
  };
  const cached = !!mineCache;
  if (mineCache) draw(mineCache); else { showHero(); $("sec-recent").hidden = box.hidden = false; box.replaceChildren(homeHint("Carregando a sua biblioteca…")); }
  try { if (!mineCache) { mineCache = await api.library.list(); mineAt = Date.now(); } if (!cached) draw(mineCache); }
  catch (e) { if (seq === homeSeq && !mineCache) box.replaceChildren(homeHint(`Não foi possível carregar a sua biblioteca: ${cleanError(e)}`, ["Tentar de novo", () => void renderHome()])); }
}
$("hero").addEventListener("click", () => setPage("store"));
$("tile-cloud").addEventListener("click", () => setPage("store"));
$("tile-hot").addEventListener("click", () => setPage("store"));
$("tile-deals").addEventListener("click", () => toast("Ofertas das suas lojas: em breve."));
$("sec-recent").addEventListener("click", () => setPage("lib"));
$("sec-discover").addEventListener("click", () => setPage("store"));

// ---------- barra de status (relógio, bateria, rede, controle) ----------
function tickStatus() {
  const nowTxt = new Date().toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
  $("st-clock").textContent = nowTxt; const rzClock = document.getElementById("rz-clock"); if (rzClock) rzClock.textContent = nowTxt;
  $("st-wifi").classList.toggle("off", !navigator.onLine);
  $("st-bt").classList.toggle("dim", !(navigator.getGamepads?.() ?? []).some((p) => p));
}
tickStatus();
setInterval(tickStatus, 15000);
void navigator.storage?.estimate?.().then((e) => {
  const used = e.usage ?? 0, total = e.quota ?? 0, gb = (b: number) => (b / 1e9).toFixed(0);
  const fill = document.getElementById("rz-store-fill"), txt = document.getElementById("rz-store-txt");
  if (fill) fill.style.width = total > 0 ? `${Math.min(100, (used / total) * 100)}%` : "0%";
  if (txt) txt.textContent = total > 0 ? `${gb(used)} GB / ${gb(total)} GB` : "-- GB";
}).catch(() => undefined);
window.addEventListener("online", tickStatus); window.addEventListener("offline", tickStatus);
window.addEventListener("gamepadconnected", tickStatus); window.addEventListener("gamepaddisconnected", tickStatus);
try {
  (navigator as any).getBattery?.().then((bt: any) => {
    const paint = () => {
      const pct = Math.round(bt.level * 100);
      $("st-pct").textContent = `${pct}%`;
      ($("st-fill") as HTMLElement).style.width = `${Math.max(8, pct)}%`;
      $("st-fill").parentElement!.parentElement!.classList.toggle("low", pct <= 15 && !bt.charging);
    };
    paint(); bt.addEventListener("levelchange", paint); bt.addEventListener("chargingchange", paint);
  }).catch(() => undefined);
} catch { /* sem Battery API */ }
$<HTMLInputElement>("search").addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { void loadLibrary(); }, 250);
});
$("rz-back").addEventListener("click", () => setPage("home"));
$("rz-grid-avatar").addEventListener("click", () => setPage("acc"));
const playById = () => {
  const id = $<HTMLInputElement>("manual-id").value.trim();
  if (/^\d{1,12}$/.test(id)) { $<HTMLDialogElement>("settings").close(); void play(id, undefined); } else toast("Informe um ID numérico.");
};
$("manual-go").addEventListener("click", playById);
$<HTMLInputElement>("manual-id").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); playById(); } });
// ---------- sessão em segundo plano / retomar ----------
// A sessão fica aberta na nuvem quando o jogo é minimizado ou a conexão cai. Além de perguntar à NVIDIA,
// guardamos um marcador local: se a consulta falhar (rede ainda voltando), o "Retomar" aparece mesmo assim e a consulta é repetida.
const BG_KEY = "gfn.bg";
const BG_MAX_MS = 45 * 60_000;
interface Bg { appId: string; title?: string; imageUrl?: string; at: number; minimized: boolean }
function loadBg(): Bg | undefined {
  try {
    const r = JSON.parse(safeKV().getItem(BG_KEY) ?? "null");
    if (r && /^\d{1,12}$/.test(String(r.appId)) && Number.isFinite(r.at) && Date.now() - r.at < BG_MAX_MS) {
      return { appId: String(r.appId), title: typeof r.title === "string" ? r.title.slice(0, 120) : undefined, imageUrl: typeof r.imageUrl === "string" && r.imageUrl.startsWith("https://") ? r.imageUrl : undefined, at: r.at, minimized: !!r.minimized };
    }
  } catch { /* marcador inválido */ }
  return undefined;
}
const saveBg = (b: Bg) => { try { safeKV().setItem(BG_KEY, JSON.stringify(b)); } catch { /* sem armazenamento */ } };
const clearBg = () => { try { safeKV().removeItem(BG_KEY); safeKV().removeItem("skypro.sess"); } catch { /* ignora */ } };

let remoteApp: string | undefined;
let remoteInfo: { appId: string; title?: string; imageUrl?: string } | null = null;
let remoteTimer: ReturnType<typeof setTimeout> | undefined;
function setRemote(info: { appId: string; title?: string; imageUrl?: string } | null) {
  const banner = $("resume-banner");
  const wasHidden = banner.hidden;
  remoteInfo = info; remoteApp = info?.appId;
  banner.hidden = !info;
  if (!info) return;
  $("resume-text").textContent = `${info.title ?? `App ${info.appId}`} está aberto em segundo plano na nuvem. Retome de onde parou ou encerre para liberar.`;
  if (wasHidden) replay(banner, "pulse", 3000);
}
async function refreshRemote(attempt = 0): Promise<void> {
  clearTimeout(remoteTimer);
  if (playing) { $("resume-banner").hidden = true; return; }
  const bg = loadBg();
  let r: { appId: string; phase: string } | null = null;
  let failed = false;
  try { r = await api.session.remote(); } catch { failed = true; }
  if (playing) return;
  if (r) {
    const known = loadRecents().find((g) => g.id === r!.appId);
    const same = bg?.appId === r.appId ? bg : undefined;
    setRemote({ appId: r.appId, title: same?.title ?? known?.title, imageUrl: same?.imageUrl ?? known?.imageUrl });
    return;
  }
  if (bg && (failed || attempt < 3)) {
    // A consulta falhou (rede voltando) ou a nuvem ainda não listou a sessão: mostra o Retomar pelo marcador e tenta de novo.
    setRemote(bg);
    if (attempt < 15) remoteTimer = setTimeout(() => void refreshRemote(attempt + 1), failed ? 4000 : 3000);
    return;
  }
  if (!failed) clearBg();
  else if (!bg && signedIn && attempt < 3) remoteTimer = setTimeout(() => void refreshRemote(attempt + 1), 4000);
  setRemote(null);
}
const resumeRemote = () => { if (remoteApp) void play(remoteApp, remoteInfo?.title ?? loadRecents().find((g) => g.id === remoteApp)?.title, remoteInfo?.imageUrl); };
const endRemote = async () => {
  clearBg(); setRemote(null);
  try { await api.session.endRemote(); toast("Sessão encerrada."); } catch (e) { toast(cleanError(e)); await refreshRemote(); }
};
$("resume-go").addEventListener("click", resumeRemote);
$("resume-end").addEventListener("click", () => void endRemote());
window.addEventListener("online", () => { if (signedIn && !playing) void refreshRemote(); });
async function enterLibrary() { await refreshAccount(); show("library"); if (signedIn) void refreshRemote(); setPage(page); }

// ---------- configurações ----------
const dlg = $<HTMLDialogElement>("settings");
const form = $<HTMLFormElement>("settings-form");
const BITRATES = [5000, 8000, 10000, 12000, 15000, 20000, 35000, 50000, 75000, 100000, 150000];
const uiVal = (id: string) => $<HTMLInputElement>(id);
function fillBitrate(v: number) {
  const sel = $<HTMLSelectElement>("set-bitrate");
  const list = [...new Set([...BITRATES, v])].sort((x, y) => x - y);
  sel.replaceChildren(...list.map((n) => { const o = document.createElement("option"); o.value = o.textContent = String(n); return o; }));
  sel.value = String(v);
}
const tabsBox = dlg.querySelector<HTMLElement>(".sd-tabs")!;
const panesBox = dlg.querySelector<HTMLElement>(".sd-panes")!;
const tabInd = document.createElement("i"); tabInd.className = "tab-ind"; tabInd.setAttribute("aria-hidden", "true"); tabsBox.prepend(tabInd);
let tabIdx = 0;
function placeTab(animate: boolean, forward = true) {
  const t = tabsBox.querySelector<HTMLElement>(".stab.on");
  if (dlg.open && t) placeIndicator(tabInd, tabsBox, t, "y", animate, forward);
}
function showTab(k: string) {
  const tabs = [...dlg.querySelectorAll<HTMLElement>(".stab")];
  tabs.forEach((t) => { const on = t.dataset.tab === k; t.classList.toggle("on", on); t.setAttribute("aria-selected", String(on)); });
  dlg.querySelectorAll<HTMLElement>(".spane").forEach((p) => (p.hidden = p.dataset.pane !== k));
  const idx = Math.max(0, tabs.findIndex((t) => t.dataset.tab === k));
  const forward = idx >= tabIdx, changed = idx !== tabIdx;
  tabIdx = idx;
  panesBox.scrollTop = 0;
  placeTab(changed, forward);
}
attachJellyScroll(panesBox, () => [...dlg.querySelectorAll<HTMLElement>(".spane:not([hidden]) > *")]);
dlg.querySelectorAll<HTMLElement>(".stab").forEach((t) => t.addEventListener("click", () => showTab(t.dataset.tab!)));
function fillUi(p: ReturnType<typeof loadPrefs>) {
  uiVal("set-stretch").checked = p.stretch; uiVal("set-hints").checked = p.hints;
  uiVal("set-pad").checked = p.pad; uiVal("set-trackpad").checked = p.trackpad;
  uiVal("set-sens").value = String(p.sensitivity); uiVal("set-opacity").value = String(p.padOpacity);
  uiVal("set-anim").checked = p.anim; uiVal("set-jelly").checked = p.jelly;
  uiVal("set-perf").checked = p.perf;
}
// Prévia ao vivo: o efeito aparece na hora; "Cancelar" volta ao que estava salvo.
const previewMotion = () => applyMotion({ anim: uiVal("set-anim").checked, jelly: uiVal("set-jelly").checked });
uiVal("set-anim").addEventListener("change", previewMotion);
uiVal("set-jelly").addEventListener("change", previewMotion);
dlg.addEventListener("close", () => applyMotion(loadPrefs(safeKV())));
dlg.addEventListener("cancel", (e) => { e.preventDefault(); closeDialog(dlg, "cancel"); });
dlg.querySelector<HTMLButtonElement>('button[value="cancel"]')!.addEventListener("click", (e) => { e.preventDefault(); closeDialog(dlg, "cancel"); });
function fillStream(s: StreamSettings) {
  for (const k of ["resolution", "fps", "codec", "colorQuality", "keyboardLayout", "gameLanguage"]) {
    const el = form.elements.namedItem(k) as HTMLSelectElement | null;
    if (!el) continue;
    el.value = String((s as any)[k]);
    if (!el.value) { const o = document.createElement("option"); o.value = o.textContent = String((s as any)[k]); el.append(o); el.value = o.value; } // valor salvo fora da lista: mantém, sem trocar escondido
  }
  fillBitrate(Number(s.maxBitrateKbps) || 15000);
  uiVal("set-gsync").checked = s.cloudGsync;
  uiVal("set-persist").checked = s.enablePersistingInGameSettings;
}

// ---------- Configurações (parte 3): cor do tema, conta e sistema ----------
// A cor usa a mesma chave que a interface já lia (ryzen.accent) e a variável
// --accent: aplica na hora em toda a tela e fica salva neste aparelho.
const ACCENT_KEY = "ryzen.accent";
const ACCENT_DEFAULT = "#0a84ff";
const ACCENTS: [string, string][] = [["Azul RYZEN", "#0a84ff"], ["Roxo", "#7c5cff"], ["Rosa", "#e0457b"], ["Laranja", "#ff8a3d"], ["Verde", "#1faa6b"], ["Cinza", "#4a4f66"]];
const currentAccent = () => { const v = kvGet(ACCENT_KEY); return v && /^#[0-9a-f]{6}$/i.test(v) ? v.toLowerCase() : ACCENT_DEFAULT; };
function applyAccent(hex: string, save = true) {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) return;
  const v = hex.toLowerCase();
  document.documentElement.style.setProperty("--accent", v);
  if (save) kvSet(ACCENT_KEY, v);
  document.querySelectorAll<HTMLElement>("#set-accent-swatches button").forEach((b) => {
    const on = b.dataset.hex === v;
    b.classList.toggle("on", on); b.setAttribute("aria-pressed", String(on));
  });
  const custom = document.getElementById("set-accent-custom") as HTMLInputElement | null;
  if (custom && custom.value.toLowerCase() !== v) custom.value = v;
  const label = document.getElementById("set-accent-hex");
  if (label) label.textContent = v;
}
(function initAccent() {
  const box = document.getElementById("set-accent-swatches");
  if (box) for (const [name, hex] of ACCENTS) {
    const b = document.createElement("button");
    b.type = "button"; b.dataset.hex = hex; b.title = name; b.setAttribute("aria-label", `Cor do tema: ${name}`);
    b.style.background = hex;
    b.addEventListener("click", () => applyAccent(hex));
    box.append(b);
  }
  const custom = document.getElementById("set-accent-custom") as HTMLInputElement | null;
  custom?.addEventListener("input", () => applyAccent(custom.value));
  applyAccent(currentAccent(), false);
})();

/** Estado real da conta NVIDIA, do perfil social e dos atalhos do sistema. */
function fillAccountSystem() {
  $("set-acc-state").textContent = signedIn
    ? `Conectado como ${displayName()}${profile?.email ? ` · ${profile.email}` : ""}`
    : "Desconectado neste aparelho";
  $<HTMLButtonElement>("set-acc-login").hidden = signedIn;
  $<HTMLButtonElement>("btn-logout").hidden = !signedIn;
  paintSocialAccountState();
  const sysRow = (btnId: string, noteId: string, targetId: string, onNote: string, offNote: string) => {
    const btn = $<HTMLButtonElement>(btnId);
    const available = !!document.getElementById(targetId);
    btn.disabled = !available;
    $(noteId).textContent = available ? onNote : offNote;
  };
  sysRow("set-sys-wifi", "set-sys-wifi-note", "btn-wifi", "Redes sem fio deste aparelho", "Indisponível aqui: só no RYZEN (ISO) com Wi-Fi");
  sysRow("set-sys-bt", "set-sys-bt-note", "btn-bt", "Controles, fones e outros acessórios", "Indisponível aqui: só no RYZEN (ISO) com Bluetooth");
  sysRow("set-sys-browser", "set-sys-browser-note", "btn-browser", "Abre o navegador do RYZEN", "Só na ISO do RYZEN");
  sysRow("set-sys-installer", "set-sys-installer-note", "btn-installer", "Instala o RYZEN neste aparelho (Calamares)", "Instalador (Calamares), só na ISO");
  $<HTMLButtonElement>("set-sys-full").disabled = !api.toggleFullscreen;
  if (!api.toggleFullscreen) $("set-sys-full-note").textContent = "Indisponível neste aparelho";
}
$("set-acc-login").addEventListener("click", () => { closeDialog(dlg, "cancel"); setPage("acc"); $<HTMLButtonElement>("btn-login").click(); });
$("set-social-go").addEventListener("click", () => { closeDialog(dlg, "cancel"); setPage("community"); });
$("set-social-account").addEventListener("click", () => {
  closeDialog(dlg, "cancel");
  openSocialAccount(socialOpts(), paintSocialAccountState);
});
// Rede/sistema: reaproveita as telas que já existem (src/desktop injeta os botões).
const openSys = (id: string) => () => document.getElementById(id)?.click();
$("set-sys-wifi").addEventListener("click", openSys("btn-wifi"));
$("set-sys-bt").addEventListener("click", openSys("btn-bt"));
$("set-sys-browser").addEventListener("click", openSys("btn-browser"));
$("set-sys-installer").addEventListener("click", openSys("btn-installer"));
$("set-sys-vol").addEventListener("click", () => {
  if (window.dispatchEvent(new CustomEvent("skypro:volume", { cancelable: true }))) toast("Volume do sistema indisponível aqui: só no RYZEN (ISO).");
});
$("set-sys-full").addEventListener("click", () => api.toggleFullscreen?.());

// Teclado estilo console nas Configurações: setas movem o foco (anel branco
// no CSS), Enter confirma/alterna, Esc volta (handler de cancel já existente).
dlg.addEventListener("keydown", (e) => {
  const cur = document.activeElement as HTMLElement | null;
  if (!cur || !dlg.contains(cur)) return;
  if (e.key === "Enter" && cur.matches('input[type="checkbox"]')) { e.preventDefault(); (cur as HTMLInputElement).click(); return; }
  if (!["ArrowDown", "ArrowUp", "ArrowRight", "ArrowLeft"].includes(e.key)) return;
  if (cur.matches("select, textarea") || (cur.matches("input") && !cur.matches('input[type="checkbox"]'))) return;
  const items = [...dlg.querySelectorAll<HTMLElement>(".stab, .spane:not([hidden]) button, .spane:not([hidden]) select, .spane:not([hidden]) input, .sd-foot button")]
    .filter((el) => el.offsetParent !== null && !(el as HTMLButtonElement).disabled);
  const i = items.indexOf(cur); if (i < 0) return;
  e.preventDefault();
  const fwd = e.key === "ArrowDown" || e.key === "ArrowRight";
  const next = items[Math.min(items.length - 1, Math.max(0, i + (fwd ? 1 : -1)))];
  next?.focus(); next?.scrollIntoView({ block: "nearest", behavior: "smooth" });
});

$("btn-settings").addEventListener("click", async () => {
  fillStream(await api.settings.get());
  fillUi(loadPrefs(safeKV()));
  applyAccent(currentAccent(), false);
  await refreshAccount();
  fillAccountSystem();
  showTab("look");
  dlg.showModal();
  placeTab(false);
  dlg.querySelector<HTMLElement>(".stab.on")?.focus();
});
$("set-reset").addEventListener("click", () => { fillStream(DEFAULT_SETTINGS); fillUi(DEFAULT_PREFS); previewMotion(); applyAccent(ACCENT_DEFAULT); toast("Padrões restaurados (a cor já foi aplicada). Toque em Salvar para aplicar o resto."); });
form.addEventListener("submit", async (e) => {
  const action = (e.submitter as HTMLButtonElement | null)?.value;
  if (action !== "ok") return;
  e.preventDefault();                       // salva primeiro e fecha com animação
  const d = new FormData(form);
  // Sem "codec": o motor ainda não aplica essa escolha (marcada "em breve" na
  // tela), então o valor salvo fica como está em vez de fingir efeito.
  const partial: Partial<StreamSettings> = {
    resolution: String(d.get("resolution")), fps: Number(d.get("fps")), maxBitrateKbps: Number(d.get("maxBitrateKbps")),
    colorQuality: d.get("colorQuality") as StreamSettings["colorQuality"],
    cloudGsync: uiVal("set-gsync").checked,
    keyboardLayout: String(d.get("keyboardLayout")), gameLanguage: String(d.get("gameLanguage")),
    enablePersistingInGameSettings: uiVal("set-persist").checked,
  };
  try { await api.settings.set(partial); } catch (err) { toast(cleanError(err)); return; }
  savePrefs(safeKV(), {
    ...loadPrefs(safeKV()),
    stretch: uiVal("set-stretch").checked, hints: uiVal("set-hints").checked,
    pad: uiVal("set-pad").checked, trackpad: uiVal("set-trackpad").checked,
    sensitivity: Math.min(4, Math.max(0.5, Number(uiVal("set-sens").value) || DEFAULT_PREFS.sensitivity)),
    padOpacity: Math.min(1, Math.max(0.2, Number(uiVal("set-opacity").value) || DEFAULT_PREFS.padOpacity)),
    anim: uiVal("set-anim").checked, jelly: uiVal("set-jelly").checked,
    perf: uiVal("set-perf").checked,
  });
  previewMotion();
  closeDialog(dlg, "ok");
});

// ---------- contas de jogos ----------
const accDlg = $<HTMLDialogElement>("accounts");
let accBusy = false;

function accStatus(a: AccountConnection): string {
  if (!a.isConnected) return a.supportsLinking ? "Não conectada" : "Vincule pelo site/app oficial do GeForce NOW";
  if (a.status === "expired") return "Vínculo expirado — reconecte";
  const who = a.displayName ? `Conectada como ${a.displayName}` : "Conectada";
  const n = a.syncedGames ? ` · ${a.syncedGames} jogos sincronizados` : "";
  const when = a.syncDate && !Number.isNaN(Date.parse(a.syncDate)) ? ` · ${new Date(a.syncDate).toLocaleDateString("pt-BR")}` : "";
  return `${who}${n}${when}${a.status === "sync_error" ? " · erro na última sincronização" : ""}`;
}

async function accAction(label: string, run: () => Promise<unknown>) {
  if (accBusy) return;
  accBusy = true;
  accDlg.querySelectorAll("button").forEach((b) => ((b as HTMLButtonElement).disabled = true));
  $("acc-list").dataset.busy = label;
  try { await run(); mineCache = undefined; toast(`${label}: pronto`); }
  catch (e) { const m = cleanError(e); if (!/cancel/i.test(m)) toast(`${label}: ${m}`); }
  finally { accBusy = false; delete $("acc-list").dataset.busy; await renderAccounts(); }
}

async function renderAccounts() {
  const list = $("acc-list");
  list.textContent = "Carregando…";
  let accounts: AccountConnection[];
  try { accounts = await api.accounts.list(); } catch (e) { list.textContent = `Não foi possível carregar as contas: ${cleanError(e)}`; accDlg.querySelectorAll("button").forEach((b) => ((b as HTMLButtonElement).disabled = false)); return; }
  list.replaceChildren(...accounts.map((a) => {
    const row = document.createElement("div"); row.className = "acc";
    const info = document.createElement("div"); info.className = "acc-info";
    const name = document.createElement("div"); name.className = "acc-name"; name.textContent = a.label;
    const st = document.createElement("div"); st.className = `acc-st ${a.status}`; st.textContent = accStatus(a);
    info.append(name, st);
    const btns = document.createElement("div"); btns.className = "acc-btns";
    const add = (text: string, fn: () => void) => { const b = document.createElement("button"); b.type = "button"; b.textContent = text; b.addEventListener("click", fn); btns.append(b); };
    if ((!a.isConnected || a.status === "expired") && a.supportsLinking) add(a.status === "expired" ? "Reconectar" : "Conectar", () => {
      toast("Abrindo o login da loja no navegador…");
      void accAction(`Conectar ${a.label}`, () => api.accounts.link(a.provider));
    });
    if (a.isConnected && a.supportsSync) add("Sincronizar", () => void accAction(`Sincronizar ${a.label}`, async () => {
      const r = await api.accounts.sync(a.provider);
      if (r.phase === "failed") throw new Error("a loja reportou falha na sincronização");
      if (r.phase === "timed_out") toast("Ainda sincronizando; veja de novo em instantes.");
    }));
    if (a.isConnected && a.supportsLinking) add("Desconectar", () => void accAction(`Desconectar ${a.label}`, () => api.accounts.unlink(a.provider)));
    row.append(info, btns);
    return row;
  }));
  accDlg.querySelectorAll("button").forEach((b) => ((b as HTMLButtonElement).disabled = false));
}
$("btn-accounts").addEventListener("click", () => { dlg.close(); accDlg.showModal(); void renderAccounts(); });
$("acc-refresh").addEventListener("click", () => void renderAccounts());
$("acc-close").addEventListener("click", () => { void api.accounts.cancelLink(); closeDialog(accDlg); if (libMode === "mine") void loadLibrary($<HTMLInputElement>("search").value); });

// ---------- jogar ----------
let playing = false;
let backAction: (() => void) | undefined;   // definido durante launch/stream
api.onBack(() => {
  if (accDlg.hasAttribute("open")) { $("acc-close").click(); return; }
  if ($("settings").hasAttribute("open")) { closeDialog(dlg, "cancel"); return; }
  if (backAction) backAction(); else if (page !== "home") setPage("home"); else api.exitApp();
});
$("btn-cancel-launch").addEventListener("click", () => void api.session.cancel());
const offProgress = api.session.onProgress((p) => {
  const t = progressText(p);
  $("launch-title").textContent = t.title;
  $("launch-detail").textContent = t.detail;
});
void offProgress;

/** Jogo que a conta não possui: a GFN recusa (ENTITLEMENT). Como no OpenNOW, abre o cliente da Steam na nuvem para instalar/jogar por lá. */
async function viaStoreClient(err: unknown, title?: string): Promise<PreparedSession> {
  if (!/ENTITLEMENT|HTTP 403/i.test(cleanError(err))) throw err;
  let c: { id: string; title: string };
  try { c = await api.library.storeClient(); } catch (e) { throw new Error(`[Etapa 2: achar a Steam] ${cleanError(e)}`); }
  toast(`${title ?? "Este jogo"} não está na sua biblioteca. Abrindo a Steam na nuvem (ID ${c.id})…`);
  try { return await api.session.prepare(c.id, c.title); } catch (e) { throw new Error(`[Etapa 3: sessão da Steam, ID ${c.id}] ${cleanError(e)}`); }
}

/** Tela de carregamento: capa do jogo em destaque, fundo desfocado com a mesma arte e barra animada. */
function prepareLaunchScreen(appId: string, title: string | undefined, imageUrl: string | undefined) {
  const known = loadRecents().find((g) => g.id === appId);
  const name = title ?? known?.title ?? "Seu jogo";
  const art = imageUrl ?? known?.imageUrl;
  $("lc-game").textContent = name;
  $("lc-initial").textContent = art ? "" : name.trim().charAt(0).toUpperCase();
  for (const id of ["lc-img", "lc-bg"]) {
    const img = $<HTMLImageElement>(id);
    img.onerror = () => { img.removeAttribute("src"); $("lc-initial").textContent = name.trim().charAt(0).toUpperCase(); };
    if (art) img.src = art; else img.removeAttribute("src");
  }
}

let curGame: { appId: string; title: string; imageUrl?: string } | undefined;
let streamCtl: { minimize(): void; end(): void; keyboard(): void; stats(): void; options(): void; keyboardOn(): boolean } | undefined;
let minimizedByUser = false;

async function play(appId: string, title: string | undefined, imageUrl?: string, altId?: string) {
  if (playing) return;
  if (!signedIn) { setPage("acc"); toast("Entre na sua conta NVIDIA para jogar."); return; }
  playing = true;
  document.body.classList.add("playing"); // UI quieta durante o jogo (sem animação/blur roubando CPU)
  minimizedByUser = false;
  clearTimeout(remoteTimer);
  $("resume-banner").hidden = true;
  rememberRecent(appId, title, imageUrl);
  const shownTitle = title ?? loadRecents().find((g) => g.id === appId)?.title ?? `App ${appId}`;
  const shownArt = imageUrl ?? loadRecents().find((g) => g.id === appId)?.imageUrl;
  let sessionApp = appId;
  curGame = { appId, title: shownTitle, imageUrl: shownArt };
  show("launch");
  backAction = () => void api.session.cancel();
  $("launch-title").textContent = "Conectando…";
  $("launch-detail").textContent = "";
  prepareLaunchScreen(appId, title, imageUrl);
  let keep = false;
  try {
    let prepared: PreparedSession;
    try { prepared = await api.session.prepare(appId, title); } catch (e) {
      // ID de catálogo recusado (ENTITLEMENT): tenta o ID alternativo (Steam) antes de desistir.
      if (altId && /ENTITLEMENT|HTTP 403/i.test(cleanError(e))) {
        try { prepared = await api.session.prepare(altId, title); } catch (e2) { prepared = await viaStoreClient(e2, title); }
      } else prepared = await viaStoreClient(e, title);
    }
    sessionApp = prepared.appId || appId;
    const saved = await api.settings.get();
    // Modo desempenho (automático em hardware fraco): teto de 720p/60/12 Mbps
    // na sessão, sem apagar a escolha salva — decode e rede fracos agradecem.
    const settings = loadPrefs(safeKV()).perf
      ? { ...saved, resolution: Number(String(saved.resolution).split("x")[1]) > 720 ? "1280x720" : saved.resolution, fps: Math.min(saved.fps, 60), maxBitrateKbps: Math.min(saved.maxBitrateKbps, 12000) }
      : saved;
    keep = (await runStream(prepared, settings)) === "dropped";
  } catch (e) {
    const m = cleanError(e);
    if (!/cancel/i.test(m)) toast(m);
  } finally {
    // Queda de conexão/segundo plano: a sessão fica aberta na nuvem para retomar depois. Saída pelo usuário: encerra.
    if (!keep) { await api.session.stop().catch(() => undefined); clearBg(); }
    else {
      await api.session.release().catch(() => undefined);
      saveBg({ appId: sessionApp, title: shownTitle, imageUrl: shownArt, at: Date.now(), minimized: minimizedByUser });
    }
    playing = false;
    document.body.classList.remove("playing");
    curGame = undefined;
    qm.close();
    api.setFullscreen(false);
    backAction = undefined;
    await enterLibrary();
    if (keep) toast(minimizedByUser ? `${shownTitle} ficou em segundo plano.` : "Conexão perdida. Sua sessão continua aberta.", ["Retomar", resumeRemote]);
  }
}

function runStream(prepared: PreparedSession, settings: StreamSettings): Promise<"exit" | "dropped"> {
  return new Promise<"exit" | "dropped">((resolve, reject) => {
    const video = $<HTMLVideoElement>("video");
    const hint = $("hint");
    if ((window as any).gfnDesktop) hint.textContent = "Clique no vídeo para capturar o mouse · F1 menu · F3 estatísticas · F11 tela cheia · Ctrl+Shift+Q sair";
    const stats = $("stats");
    let detach: (() => void) | undefined;
    let statsTimer: ReturnType<typeof setInterval> | undefined;
    let lastBytes = 0;
    let lastAt = 0;
    let controls: MobileControls | undefined;
    let finished = false;
    let dropped = false;

    const stream = new StreamSession({
      session: { sessionId: prepared.sessionId, iceServers: prepared.iceServers },
      createPeerConnection: (cfg) => new RTCPeerConnection(cfg) as any,
      settings,
      signalingFactory: (ev) => new IpcSignaling(api, ev),
    });

    const finish = (err?: Error) => {
      if (finished) return;
      finished = true;
      detach?.();
      controls?.detach();
      streamCtl = undefined;
      qm.close();
      toggleMenu(false);
      clearInterval(statsTimer);
      $("confirm").hidden = true;
      stats.hidden = true;
      video.srcObject = null;
      stream.close("done");
      err ? reject(err) : resolve(dropped ? "dropped" : "exit");
    };

    stream.on("track", (ev: any) => {
      try { if (ev.receiver) { ev.receiver.jitterBufferTarget = 0; ev.receiver.playoutDelayHint = 0; } } catch { /* opcional */ }
      const ms = (video.srcObject as MediaStream | null) ?? new MediaStream();
      if (!ms.getTracks().includes(ev.track)) ms.addTrack(ev.track);
      video.srcObject = ms;
      void video.play().catch(() => undefined);
    });
    stream.on("input-ready", () => {
      show("stream");
      api.setFullscreen(true);
      backAction = () => {
        if (controls?.keyboardOpen) { controls.setKeyboard(false); $("btn-kb").classList.remove("active"); return; }
        toggleMenu(false); confirm.hidden = !confirm.hidden;
      };
      hint.classList.remove("fade");
      setTimeout(() => hint.classList.add("fade"), controls?.prefs.hints === false ? 0 : 6000);
      video.focus();
    });
    stream.on("error", (e) => toast(`Erro no stream: ${e.message}`));
    stream.on("closed", (reason) => {
      if (reason !== "done") {
        const ended = reason === "bye" || reason === "peer-removed";
        dropped = !ended;
        if (ended) toast("A sessão foi encerrada pelo servidor.");   // queda de conexão: o aviso com "Retomar" aparece ao voltar para o início
      }
      finish();
    });

    const confirm = $("confirm");
    const menu = $("menu");
    const toggleMenu = (on = !isShown(menu)) => setShown(menu, on);
    attachJellyScroll(menu, () => [...menu.children] as HTMLElement[]);
    $("btn-exit-yes").onclick = () => finish();
    $("btn-exit-no").onclick = () => { confirm.hidden = true; };
    $("btn-menu").onclick = () => qm.toggle();
    const minimize = () => { minimizedByUser = true; dropped = true; finish(); };
    $("btn-menu-bg").onclick = () => { toggleMenu(false); minimize(); };
    markSession(curGame?.appId ?? "app");
    streamCtl = {
      minimize, end: () => finish(),
      keyboard: () => { controls?.setKeyboard(!controls.keyboardOpen); $("btn-kb").classList.toggle("active", !!controls?.keyboardOpen); },
      stats: () => toggleStats(),
      options: () => toggleMenu(true),
      keyboardOn: () => !!controls?.keyboardOpen,
    };
    $("btn-kb").onclick = () => { toggleMenu(false); controls?.setKeyboard(!controls.keyboardOpen); $("btn-kb").classList.toggle("active", !!controls?.keyboardOpen); };
    $("btn-menu-exit").onclick = () => { toggleMenu(false); confirm.hidden = false; };
    const toggleStats = () => {
      stats.hidden = !stats.hidden;
      if (stats.hidden) { clearInterval(statsTimer); return; }
      lastBytes = 0; lastAt = 0;
      statsTimer = setInterval(async () => {
        const s = await stream.videoStats();
        if (!s) return;
        const now = performance.now();
        const kbps = lastAt ? Math.round(((s.bytes - lastBytes) * 8) / (now - lastAt)) : 0;
        lastBytes = s.bytes; lastAt = now;
        stats.textContent = `${s.width ?? "?"}x${s.height ?? "?"} @ ${Math.round(s.fps ?? 0)} fps\n${kbps} kbps · perdidos ${s.packetsLost}\njitter ${s.jitterMs?.toFixed(1) ?? "?"} ms`;
      }, 2000);
    };
    // Teclado/mouse físicos (capture) + controle físico e teclado virtual (sem toque/gamepad virtual no PC).
    detach = attachCapture(stream, video, { toggleStats, toggleFullscreen() { api.toggleFullscreen?.(); /* no celular é sempre imersivo */ }, requestExit() { confirm.hidden = !confirm.hidden; } });
    controls = attachMobileControls({ stream, keyboardRoot: $("kb-root"), kv: safeKV(), haptic: (ms) => api.vibrate(ms), onGuide: () => qm.toggle(), blocked: () => qm.isOpen });
    const sync = () => {
      const p = controls!.prefs;
      $<HTMLInputElement>("opt-stretch").checked = p.stretch;
      $<HTMLInputElement>("opt-pad").checked = p.pad;
      $<HTMLInputElement>("opt-trackpad").checked = p.trackpad;
      $<HTMLInputElement>("opt-sens").value = String(p.sensitivity);
      $<HTMLInputElement>("opt-opacity").value = String(p.padOpacity);
      $<HTMLInputElement>("opt-jelly").checked = p.jelly;
    };
    sync();
    $<HTMLInputElement>("opt-stretch").onchange = (e) => controls!.setStretch((e.target as HTMLInputElement).checked);
    $<HTMLInputElement>("opt-pad").onchange = (e) => controls!.setPad((e.target as HTMLInputElement).checked);
    $<HTMLInputElement>("opt-trackpad").onchange = (e) => controls!.setTrackpad((e.target as HTMLInputElement).checked);
    $<HTMLInputElement>("opt-sens").oninput = (e) => controls!.setSensitivity(Number((e.target as HTMLInputElement).value));
    $<HTMLInputElement>("opt-opacity").oninput = (e) => controls!.setPadOpacity(Number((e.target as HTMLInputElement).value));
    $<HTMLInputElement>("opt-jelly").onchange = (e) => { controls!.setJelly((e.target as HTMLInputElement).checked); applyMotion(controls!.prefs); };
    $("opt-stats").onclick = () => { toggleStats(); toggleMenu(false); };

    stream.start().catch((e) => { finished || (detach?.(), finish(e as Error)); });
  });
}

// ---------- menu rápido (estilo PS5): dentro e fora do jogo ----------
const click = (id: string) => () => document.getElementById(id)?.click();
// Temporizador da sessão: 1 h a partir do início do stream (guardado, para continuar ao retomar).
const SESS_KEY = "skypro.sess", SESS_N = "skypro.sessN", SESS_H = "skypro.sessH", HOUR_MS = 3_600_000;
type SessInfo = { appId: string; at: number; done?: boolean };
const sessInfo = (): SessInfo | null => { try { const v = JSON.parse(kvGet(SESS_KEY) ?? "null"); return v && typeof v.at === "number" ? v : null; } catch { return null; } };
const bumpCount = (k: string) => { try { safeKV().setItem(k, String((Number(kvGet(k)) || 0) + 1)); } catch { /* ignora */ } };
function markSession(appId: string) {
  const cur = sessInfo();
  if (cur && cur.appId === appId) return;
  try { safeKV().setItem(SESS_KEY, JSON.stringify({ appId, at: Date.now() })); } catch { /* ignora */ }
  bumpCount(SESS_N);
}
function clearSession() { try { safeKV().removeItem(SESS_KEY); } catch { /* ignora */ } }
function sessionLeft(): { active: boolean; ms: number } {
  const i = sessInfo();
  if (!i) return { active: false, ms: HOUR_MS };
  const ms = Math.max(0, HOUR_MS - (Date.now() - i.at));
  if (ms === 0 && !i.done) { try { safeKV().setItem(SESS_KEY, JSON.stringify({ ...i, done: true })); } catch { /* ignora */ } bumpCount(SESS_H); }
  return { active: true, ms };
}
const fmtLeft = (ms: number) => { const t = Math.ceil(ms / 1000); const f = (n: number) => String(n).padStart(2, "0"); return `${f(Math.floor(t / 3600))}:${f(Math.floor((t % 3600) / 60))}:${f(t % 60)}`; };

// ---- Apps abertos (Navegador rodando em segundo plano) ----
type UpdateState = { status: string; currentVersion: string; latestVersion: string | null; progress: number; message: string; canInstall: boolean };
type Desk = { launchApp?(o: { name: string }): Promise<{ ok: boolean; already?: boolean }>; appsState?(): Promise<Record<string, boolean>>; on?(ev: string, cb: (d: any) => void): () => void; updateStatus?(): Promise<UpdateState>; updateCheck?(): Promise<UpdateState>; updateInstall?(o: { inGame: boolean }): Promise<UpdateState> };
const desk = () => (window as unknown as { gfnDesktop?: Desk }).gfnDesktop;
const running = new Set<string>();
const openApp = (name: string, label: string, web?: string) => () => {
  const d = desk();
  if (!d?.launchApp) { if (web) window.open(web, "_blank", "noopener"); else toast(`${label} indisponível aqui.`); return; }
  void d.launchApp({ name }).then((r) => { if (!r.ok) toast(`${label} indisponível aqui.`); else if (r.already) toast(`Voltando ao ${label}…`); }).catch(() => toast(`${label} indisponível aqui.`));
};
const openBrowser = openApp("browser", "Navegador", "https://www.google.com");

function buildQm(): QmContent {
  const e = qmEl;
  const has = (id: string) => !!document.getElementById(id);
  const ctl = streamCtl;
  const inGame = !!(ctl && curGame);
  const pg = (p: Page) => () => setPage(p);
  const pads = [...(navigator.getGamepads?.() ?? [])].filter((p): p is Gamepad => !!p);
  const last = loadRecents()[0];
  const resume = signedIn && !inGame && !playing && remoteInfo;
  const g = inGame ? curGame! : resume ? remoteInfo! : playing ? curGame : signedIn ? last : undefined;
  const gImg = g && "imageUrl" in g ? g.imageUrl : undefined;
  const gTitle = g ? (("title" in g && g.title) || `App ${(g as { appId?: string }).appId ?? ""}`) : "";
  const gRun = inGame ? () => $("video").focus() : resume ? resumeRemote : playing ? () => void api.session.cancel() : last ? () => void play(last.id, last.title, last.imageUrl) : pg("store");
  const gKick = inGame || playing ? "Jogando agora" : resume ? "Em segundo plano" : g ? "Continuar jogo" : "Nenhum jogo recente";
  const gBtn = inGame ? "Voltar" : resume ? "Retomar" : playing ? "Cancelar" : g ? "Jogar" : "Abrir Loja";

  const head = (card: HTMLElement, icon: string, title: string, dot = false) => {
    const ic = e("span", "qm-pic"); ic.innerHTML = icon; if (dot) ic.append(e("i", "qm-dot alert"));
    card.append(ic, e("span", "qm-ptitle", title));
  };
  const notes: string[] = [];
  if (!signedIn) notes.push("Entre na conta NVIDIA para jogar.");
  if (resume) notes.push(`${gTitle} está aberto na nuvem.`);
  if (inGame && sessionLeft().ms < 300_000) notes.push("Restam menos de 5 minutos de sessão.");

  const panels: QmPanel[] = [
    { cls: "qm-game", run: gRun, fill(c) {
      if (gImg) { const im = e("img"); im.alt = ""; im.referrerPolicy = "no-referrer"; im.src = gImg; im.addEventListener("error", () => im.remove()); c.append(im); }
      const pad = e("span", "qm-gpad"); pad.innerHTML = QM_ICONS.pad;
      const txt = e("span", "qm-gtxt");
      txt.append(e("small", "", gKick), e("b", "", g ? gTitle : "Escolha um jogo"), e("small", "qm-when", g ? "Agora mesmo" : "Biblioteca e Loja"), e("span", "qm-play", gBtn));
      c.append(e("span", "qm-shade"), pad, txt);
    } },
    { cls: "qm-ach", fill(c) {
      head(c, QM_ICONS.trophy, "Conquistas");
      c.append(e("span", "qm-big qm-timer", fmtLeft(HOUR_MS)), e("span", "qm-track"), e("span", "qm-psub qm-tlabel", "Tempo restante"));
      const row = e("span", "qm-meds");
      const gold = Number(kvGet(SESS_H)) || 0;
      const meds: [string, number][] = [["plat", Math.floor(gold / 10)], ["gold", gold], ["silver", Number(kvGet(SESS_N)) || 0], ["bronze", loadRecents().length]];
      for (const [k, n] of meds) { const m = e("span", `qm-med ${k}`); m.innerHTML = QM_ICONS.trophy; m.append(e("b", "", String(n))); row.append(m); }
      c.append(row);
    }, tick(c) {
      const t = sessionLeft();
      c.querySelector(".qm-timer")!.textContent = fmtLeft(t.ms);
      (c.querySelector(".qm-track") as HTMLElement).style.setProperty("--p", `${(100 * (HOUR_MS - t.ms)) / HOUR_MS}%`);
      c.querySelector(".qm-tlabel")!.textContent = !t.active ? "Aguardando sessão" : t.ms === 0 ? "Tempo esgotado" : "Tempo restante";
    } },
    { cls: "qm-notes", run: resume ? () => void endRemote() : undefined, fill(c) {
      head(c, QM_ICONS.bell, "Notificações", notes.length > 0);
      c.append(e("span", "qm-big", notes.length ? `${notes.length} ${notes.length === 1 ? "nova" : "novas"}` : "Nenhuma"));
      const row = e("span", "qm-note");
      const logo = e("span", "qm-nlogo"); logo.innerHTML = QM_ICONS.play;
      const t = e("span", "qm-ntxt"); t.append(e("b", "", "RYZEN"), e("span", "", notes[0] ?? "Tudo em dia."), e("small", "", resume ? "Toque para encerrar a sessão" : "Agora mesmo"));
      row.append(logo, t); c.append(row);
    } },
    { cls: "qm-acc", run: has("btn-bt") ? click("btn-bt") : undefined, fill(c) {
      head(c, QM_ICONS.headset, "Acessórios");
      const art = e("span", "qm-art"); art.innerHTML = QM_ICONS.headset;
      const on = pads.length > 0;
      const st = e("span", "qm-status"); st.append(e("i", `qm-dot ${on ? "online" : "off"} inline`), document.createTextNode(on ? "Conectado" : "Nenhum conectado"));
      c.append(art, e("span", "qm-aname", on ? (pads[0].id.replace(/\s*\(.*$/, "").slice(0, 26) || "Controle") : "Controle"), st);
    } },
  ];

  const mk = (label: string, icon: string, run: () => void, o: Partial<QmItem> = {}): QmItem => ({ label, icon, run, ...o });
  const sys = (id: string, label: string, icon: string, o: Partial<QmItem> = {}) => mk(label, icon, has(id) ? click(id) : () => toast(`${label} indisponível aqui.`), o);
  // Eventos tratados em src/desktop (volume). Se ninguém tratar (ex.: navegador comum), usa o plano B.
  const ask = (ev: string, fallback: () => void) => () => { if (window.dispatchEvent(new CustomEvent(ev, { cancelable: true }))) fallback(); };
  const volume = mk("Volume", QM_ICONS.volume, ask("skypro:volume", () => { const v = $<HTMLVideoElement>("video"); v.muted = !v.muted; toast(v.muted ? "Som desligado." : "Som ligado."); }));
  const browser = mk("Navegador", QM_ICONS.browser, openBrowser, { dot: running.has("browser") ? "online" : undefined });
  const items: QmItem[] = inGame ? [
    mk("Voltar ao jogo", QM_ICONS.home, () => $("video").focus(), { active: true }),
    mk("Minimizar jogo", QM_ICONS.minimize, ctl!.minimize),
    mk("Teclado", QM_ICONS.keyboard, ctl!.keyboard, { active: ctl!.keyboardOn() }),
    mk("Estatísticas", QM_ICONS.stats, ctl!.stats),
    mk("Ajustes do jogo", QM_ICONS.pad, ctl!.options, { dot: pads.length ? "online" : undefined }),
    browser,
    volume,
    mk("Configurações", QM_ICONS.gear, click("btn-settings")),
    mk("Encerrar jogo", QM_ICONS.power, ctl!.end, { danger: true, confirm: "Toque de novo" }),
  ] : [
    mk("Início", QM_ICONS.home, pg("home"), { active: page === "home" }),
    mk("Biblioteca", QM_ICONS.apps, pg("lib"), { active: page === "lib" }),
    browser,
    sys("btn-wifi", "Wi-Fi", QM_ICONS.wifi),
    sys("btn-bt", "Bluetooth", QM_ICONS.bt),
    volume,
    mk("Configurações", QM_ICONS.gear, click("btn-settings")),
    mk("Conta", QM_ICONS.user, pg("acc"), { active: page === "acc", avatar: { src: signedIn ? avatarSrc() : undefined, c1: signedIn ? avatarColor()[0] : "#213152", c2: signedIn ? avatarColor()[1] : "#11192a" }, dot: signedIn ? "online" : undefined }),
    playing ? mk("Cancelar conexão", QM_ICONS.power, () => void api.session.cancel(), { danger: true }) : mk("Sair", QM_ICONS.power, () => api.exitApp(), { danger: true, confirm: "Toque de novo" }),
  ];
  return { bg: gImg, panels, items };
}
const qm = createQuickMenu($("qm"), buildQm, {
  canOpen: () => !document.querySelector("dialog[open]"),
  onOpen: () => { if (document.pointerLockElement) document.exitPointerLock(); },
  onClose: () => { if (streamCtl) $("video").focus(); },
});
// F1 global: o sway captura a tecla com qualquer app na frente e avisa o RYZEN (electron/main.cjs → skyos-ctl).
desk()?.on?.("menuKey", () => qm.toggle());
desk()?.on?.("appState", (d: { name: string; running: boolean }) => { if (d.running) running.add(d.name); else running.delete(d.name); });
void desk()?.appsState?.().then((st) => { for (const [k, v] of Object.entries(st ?? {})) if (v) running.add(k); }).catch(() => undefined);
$("st-menu").addEventListener("click", () => qm.toggle());
// Fora do jogo o botão Guide do controle abre o menu (dentro do jogo quem trata é o attachPads).
let guideHeld = false;
setInterval(() => {
  if (streamCtl) { guideHeld = true; return; }
  const down = [...(navigator.getGamepads?.() ?? [])].some((p) => !!p && p.mapping === "standard" && isGuidePressed(p as unknown as PadLike));
  if (down && !guideHeld) qm.toggle();
  guideHeld = down;
}, 100);


// ---------- atualização remota (GitHub Releases) ----------
// O processo principal verifica/baixa em segundo plano; aqui só mostramos o
// estado e pedimos a instalação quando o usuário confirma FORA de um jogo.
let updateDismissed = false;
function paintUpdate(st: UpdateState | undefined) {
  if (!st) return;
  const ver = document.getElementById("set-app-version");
  if (ver && st.currentVersion) ver.textContent = `v${st.currentVersion}`;
  const note = document.getElementById("set-update-state");
  if (note) note.textContent = st.message || "Verificação automática pelo GitHub Releases.";
  const checkBtn = document.getElementById("set-update-check") as HTMLButtonElement | null;
  if (checkBtn) checkBtn.disabled = ["checking", "downloading", "installing"].includes(st.status);
  const installBtn = document.getElementById("set-update-install") as HTMLButtonElement | null;
  if (installBtn) {
    installBtn.hidden = !(st.status === "ready" && st.canInstall);
    installBtn.disabled = playing;
    installBtn.textContent = playing ? "Encerre o jogo para atualizar" : "Atualizar e reiniciar";
  }
  const card = document.getElementById("update-card");
  if (card) {
    const showCard = !updateDismissed && !playing && st.status === "ready" && st.canInstall;
    card.hidden = !showCard;
    if (showCard) {
      const title = document.getElementById("update-card-title");
      const msg = document.getElementById("update-card-msg");
      if (title) title.textContent = `Atualização disponível — v${st.latestVersion ?? ""}`;
      if (msg) msg.textContent = "Já baixada e conferida. Instala e reinicia o RYZEN, sem fechar nada à força.";
    }
  }
}
async function requestUpdateInstall() {
  const d = desk();
  if (!d?.updateInstall) { toast("Atualização automática indisponível aqui."); return; }
  if (playing) { toast("Encerre o jogo para atualizar."); return; }
  paintUpdate(await d.updateInstall({ inGame: playing }).catch(() => undefined));
}
desk()?.on?.("updateState", (st: UpdateState) => paintUpdate(st));
void desk()?.updateStatus?.().then(paintUpdate).catch(() => undefined);
document.getElementById("set-update-check")?.addEventListener("click", () => {
  updateDismissed = false;
  void desk()?.updateCheck?.().then(paintUpdate).catch(() => toast("Não foi possível verificar atualizações agora."));
});
document.getElementById("set-update-install")?.addEventListener("click", () => void requestUpdateInstall());
document.getElementById("update-card-install")?.addEventListener("click", () => void requestUpdateInstall());
document.getElementById("update-card-later")?.addEventListener("click", () => {
  updateDismissed = true;
  const card = document.getElementById("update-card");
  if (card) card.hidden = true;
});
// Se uma atualização ficar pronta durante o jogo, o card só aparece depois
// que a sessão termina (nunca por cima do stream).
setInterval(() => { if (!playing) void desk()?.updateStatus?.().then(paintUpdate).catch(() => undefined); }, 30000);

// ---------- início ----------
const bootAt = performance.now();
(async () => {
  try {
    await enterLibrary();
    // O app pode ter recarregado enquanto você aprovava o código no navegador: continua de onde parou.
    if (!signedIn && await api.auth.hasPending()) { setPage("acc"); void doLogin(true); }
  } catch (e) { show("library"); toast(cleanError(e)); }
  // Abertura: some com um fade depois de um instante mínimo, para não piscar.
  const boot = document.getElementById("boot");
  setTimeout(() => { boot?.classList.add("out"); setTimeout(() => boot?.remove(), 600); }, Math.max(0, 2200 - (performance.now() - bootAt)));
})();
