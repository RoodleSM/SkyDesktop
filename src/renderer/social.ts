// =====================================================================
// Comunidade / Amigos — Firebase do app mobile (Lunar-ui).
// Parte 1 da comunidade completa: publicar post (texto e foto) e comentar,
// além do feed/perfis/amigos que já existiam.
//
// Como o mobile acessa (lib/session.dart + firestore.rules do Lunar-ui):
//   * Projeto "ryzen-app-9647a", login ANÔNIMO (signInAnonymously).
//     Não existe conta email/senha do usuário no app; a única conta
//     email/senha é a do suporte (atendente nas regras).
//   * Regras: nada é público — toda leitura exige request.auth != null.
//     posts/users/comments: qualquer autenticado lê. friendships: só os
//     dois participantes. chats: dono ou suporte. Por isso o desktop
//     entra do mesmo jeito que o celular: conta anônima via Identity
//     Toolkit REST, e lê o Firestore via REST, sem SDK pesado e sem
//     enfraquecer regra nenhuma.
//   * O refresh token fica no cofre do sistema (safeStorage, pela ponte
//     do Electron); o idToken vive só em memória. Senha nenhuma existe
//     nem é pedida aqui. O login NVIDIA não é tocado.
//   * Atenção honesta: a conta anônima do PC é um uid NOVO. O feed e os
//     perfis são os reais da comunidade, mas os amigos do celular são
//     do uid do celular e não vêm junto até existir vínculo de contas
//     (ex.: vincular email/senha nos dois aparelhos ou código de pareamento).
//
// A apiKey abaixo é a MESMA chave pública de cliente do app Android
// (lib/session.dart do Lunar-ui, já vai dentro do APK). Ela foi testada
// no REST do desktop (securetoken + identitytoolkit com token inválido
// responderam erro de token, não de chave bloqueada), então não está
// restrita ao pacote/SHA do Android. Quem protege os dados são as regras
// do Firestore, não a chave. Ideal futuro: criar um app Web próprio no
// projeto e trocar por uma chave só do desktop, para poder restringir
// cada uma ao seu app.
// =====================================================================

const FIREBASE_PROJECT = "ryzen-app-9647a";
const FIREBASE_API_KEY = "AIzaSyD9k3gmjAbkt1oy7Se1WfC3LyBt5pYIhqs"; // chave pública de cliente, a mesma do app Android (ver cabeçalho)

const FS_BASE = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT}/databases/(default)/documents`;
const VAULT_KEY = "ryzen.social.v1";
const AVATAR_COLORS = ["#0a84ff", "#7c5cff", "#e0457b", "#ff8a3d", "#1faa6b", "#4a4f66"]; // kAvatarColors do mobile

/** O Firebase já foi configurado neste build? (só o estado; a chave não sai daqui) */
export const socialConfigured = (): boolean => FIREBASE_API_KEY.length > 0;

export type SocialKind = "community" | "friends";
export interface SocialOpts { displayName: string; colorIndex: number; toast: (msg: string) => void }

// ---------- ponte do Electron (main.cjs): HTTP com allowlist + cofre ----------
interface Bridge {
  http(o: { url: string; method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number }):
    Promise<{ status: number; headers: Record<string, string>; body: string }>;
  secureGet(o: { key: string }): Promise<{ value: string | null }>;
  secureSet(o: { key: string; value: string }): Promise<void>;
  secureRemove(o: { key: string }): Promise<void>;
}
const bridge = (): Bridge | undefined =>
  (window as unknown as { gfnDesktop?: Bridge }).gfnDesktop;

class SocialError extends Error {
  constructor(public kind: "config" | "auth" | "permission" | "network" | "other", message: string) { super(message); }
}

// ---------- valores do Firestore REST ----------
type FsValue = {
  stringValue?: string; integerValue?: string; doubleValue?: number;
  booleanValue?: boolean; timestampValue?: string; nullValue?: null;
  arrayValue?: { values?: FsValue[] };
  mapValue?: { fields?: Record<string, FsValue> };
};
interface Doc { id: string; f: Record<string, FsValue> }
const sVal = (d: Doc, k: string): string => d.f[k]?.stringValue ?? "";
const nVal = (d: Doc, k: string): number => Number(d.f[k]?.integerValue ?? d.f[k]?.doubleValue ?? 0) || 0;
const aVal = (d: Doc, k: string): string[] =>
  (d.f[k]?.arrayValue?.values ?? []).map((v) => v.stringValue ?? "").filter(Boolean);
const tVal = (d: Doc, k: string): number => {
  const t = d.f[k]?.timestampValue; const ms = t ? Date.parse(t) : NaN;
  return Number.isFinite(ms) ? ms : 0;
};
const docOf = (raw: { name?: string; fields?: Record<string, FsValue> }): Doc => ({
  id: String(raw.name ?? "").split("/").pop() ?? "",
  f: raw.fields ?? {},
});
/** Imagem guardada como base64 no documento (photo/banner/img do mobile). */
const imgSrc = (b64: string): string | undefined =>
  b64 && b64.length <= 700_000 && /^[A-Za-z0-9+/=]+$/.test(b64)
    ? `data:image/jpeg;base64,${b64}` : undefined;

// ---------- HTTP / autenticação anônima ----------
let idToken = "";
let idTokenUntil = 0;
let myUid = "";
let sessionOnly = false; // cofre indisponível: a conta vale só nesta sessão

async function httpJson(url: string, method: string, body?: unknown, form?: string): Promise<any> {
  const b = bridge();
  if (!b) throw new SocialError("other", "A ponte do aplicativo não está disponível aqui.");
  let res: { status: number; body: string };
  try {
    res = await b.http({
      url, method, timeoutMs: 20000,
      headers: {
        "Content-Type": form !== undefined ? "application/x-www-form-urlencoded" : "application/json",
        ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}),
      },
      body: form ?? (body === undefined ? undefined : JSON.stringify(body)),
    });
  } catch {
    throw new SocialError("network", "Sem conexão com o Firebase. Confira a internet e tente de novo.");
  }
  let data: any = null;
  try { data = JSON.parse(res.body); } catch { /* corpo vazio ou não-JSON */ }
  if (res.status >= 200 && res.status < 300) return data;
  const msg = String(data?.error?.message ?? data?.error?.status ?? "");
  if (/API_KEY|API key/i.test(msg))
    throw new SocialError("config", "A chave pública do Firebase foi recusada (inválida ou restrita a outro app). Confira a apiKey do projeto.");
  if (/OPERATION_NOT_ALLOWED|ADMIN_ONLY_OPERATION/i.test(msg))
    throw new SocialError("config", "O login anônimo está desligado no Firebase. Ligue em Authentication → Sign-in method → Anonymous.");
  if (res.status === 401 || /UNAUTHENTICATED/i.test(msg))
    throw new SocialError("auth", "A sessão da comunidade expirou. Tente de novo.");
  if (res.status === 403 || /PERMISSION_DENIED/i.test(msg))
    throw new SocialError("permission", "O Firebase recusou a operação (permissão). As regras do Firestore podem ter mudado.");
  throw new SocialError("other", `O Firebase respondeu com erro (${res.status}). Tente de novo em instantes.`);
}

async function saveRefresh(refreshToken: string, uid: string): Promise<void> {
  try { await bridge()?.secureSet({ key: VAULT_KEY, value: JSON.stringify({ refreshToken, uid }) }); }
  catch { sessionOnly = true; } // sem cofre, não grava token em texto puro em lugar nenhum
}

async function ensureAuth(): Promise<string> {
  if (!FIREBASE_API_KEY) throw new SocialError("config", "config-pendente");
  if (idToken && myUid && Date.now() < idTokenUntil) return myUid;
  // 1) Reaproveita a conta anônima já criada neste PC (refresh token no cofre).
  try {
    const raw = (await bridge()?.secureGet({ key: VAULT_KEY }))?.value;
    const saved = raw ? JSON.parse(raw) as { refreshToken?: string; uid?: string } : null;
    if (saved?.refreshToken) {
      const form = `grant_type=refresh_token&refresh_token=${encodeURIComponent(saved.refreshToken)}`;
      const keep = idToken; idToken = "";
      try {
        const r = await httpJson(`https://securetoken.googleapis.com/v1/token?key=${FIREBASE_API_KEY}`, "POST", undefined, form);
        idToken = String(r.id_token ?? "");
        myUid = String(r.user_id ?? saved.uid ?? "");
        idTokenUntil = Date.now() + Math.max(60, Number(r.expires_in) || 3600) * 1000 - 60_000;
        if (r.refresh_token && r.refresh_token !== saved.refreshToken) await saveRefresh(String(r.refresh_token), myUid);
        if (idToken && myUid) return myUid;
      } catch (e) {
        idToken = keep;
        if (e instanceof SocialError && (e.kind === "config" || e.kind === "network")) throw e;
        // refresh revogado/inválido: cai para uma conta anônima nova, como o app faria sem login salvo.
        try { await bridge()?.secureRemove({ key: VAULT_KEY }); } catch { /* ignora */ }
      }
    }
  } catch (e) {
    if (e instanceof SocialError) throw e;
    /* cofre ilegível: segue para conta nova */
  }
  // 2) Conta anônima nova — o mesmo signInAnonymously() do celular.
  idToken = "";
  const r = await httpJson(
    `https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=${FIREBASE_API_KEY}`,
    "POST", { returnSecureToken: true });
  idToken = String(r.idToken ?? "");
  myUid = String(r.localId ?? "");
  idTokenUntil = Date.now() + Math.max(60, Number(r.expiresIn) || 3600) * 1000 - 60_000;
  if (!idToken || !myUid) throw new SocialError("auth", "Não foi possível entrar na comunidade. Tente de novo.");
  if (r.refreshToken) await saveRefresh(String(r.refreshToken), myUid);
  return myUid;
}

// ---------- leitura/escrita no Firestore (REST) ----------
async function runQuery(collection: string, opts: {
  whereField?: string; whereOp?: string; whereValue?: string;
  orderField?: string; orderDir?: "ASCENDING" | "DESCENDING";
  limit?: number; parent?: string;
} = {}): Promise<Doc[]> {
  const structuredQuery: Record<string, unknown> = {
    from: [{ collectionId: collection }],
    limit: opts.limit ?? 50,
  };
  if (opts.whereField && opts.whereValue !== undefined) {
    structuredQuery.where = {
      fieldFilter: {
        field: { fieldPath: opts.whereField },
        op: opts.whereOp ?? "EQUAL",
        value: { stringValue: opts.whereValue },
      },
    };
  }
  if (opts.orderField) {
    structuredQuery.orderBy = [{ field: { fieldPath: opts.orderField }, direction: opts.orderDir ?? "DESCENDING" }];
  }
  const url = opts.parent ? `${FS_BASE}/${opts.parent}:runQuery` : `${FS_BASE}:runQuery`;
  const rows = await httpJson(url, "POST", { structuredQuery });
  if (!Array.isArray(rows)) return [];
  return rows.filter((r: any) => r?.document).map((r: any) => docOf(r.document));
}

async function getDoc(path: string, mask: string[]): Promise<Doc | null> {
  const qs = mask.map((m) => `mask.fieldPaths=${encodeURIComponent(m)}`).join("&");
  try {
    const data = await httpJson(`${FS_BASE}/${path}?${qs}`, "GET");
    return data?.name ? docOf(data) : null;
  } catch (e) {
    if (e instanceof SocialError && e.kind === "other") return null; // 404: documento não existe
    throw e;
  }
}

async function patchDoc(path: string, fields: Record<string, FsValue>, mask: string[], extra = ""): Promise<void> {
  const qs = mask.map((m) => `updateMask.fieldPaths=${encodeURIComponent(m)}`).join("&") + extra;
  await httpJson(`${FS_BASE}/${path}?${qs}`, "PATCH", { fields });
}
const strArr = (xs: string[]): FsValue => ({ arrayValue: { values: xs.map((x) => ({ stringValue: x })) } });

const FS_DOC_PREFIX = `projects/${FIREBASE_PROJECT}/databases/(default)/documents`;

/** ID aleatório seguro (20 chars, como o ID automático do Firestore). */
function randomDocId(): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const out: string[] = [];
  while (out.length < 20) {
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    for (const byte of bytes) {
      if (byte >= 248) continue; // 248 = 62*4: sem viés de módulo
      out.push(alphabet[byte % alphabet.length]);
      if (out.length === 20) break;
    }
  }
  return out.join("");
}

/**
 * Cria um documento novo com `at` = hora do SERVIDOR (REQUEST_TIME no
 * :commit), o equivalente REST do serverTimestamp() do mobile. Sem
 * updateMask: documento inteiro e novo (currentDocument.exists=false,
 * colisão de ID vira erro em vez de sobrescrever post de alguém).
 * Devolve o Doc já com o timestamp que o servidor gravou.
 */
async function createDoc(path: string, fields: Record<string, FsValue>): Promise<Doc> {
  const res = await httpJson(`${FS_BASE}:commit`, "POST", {
    writes: [{
      update: { name: `${FS_DOC_PREFIX}/${path}`, fields },
      updateTransforms: [{ fieldPath: "at", setToServerValue: "REQUEST_TIME" }],
      currentDocument: { exists: false },
    }],
  });
  const ts = res?.writeResults?.[0]?.transformResults?.[0]?.timestampValue;
  return {
    id: path.split("/").pop() ?? "",
    f: { ...fields, at: { timestampValue: typeof ts === "string" && ts ? ts : new Date().toISOString() } },
  };
}

/**
 * Curtir/descurtir sem corrida: appendMissingElements/removeAllFromArray
 * mexem só no meu uid dentro de `likes`, no servidor. O PATCH da lista
 * inteira apagava curtida de quem curtiu ao mesmo tempo.
 */
async function toggleLike(postId: string, uid: string, liked: boolean): Promise<void> {
  await httpJson(`${FS_BASE}:commit`, "POST", {
    writes: [{
      transform: {
        document: `${FS_DOC_PREFIX}/posts/${postId}`,
        fieldTransforms: [{
          fieldPath: "likes",
          ...(liked
            ? { removeAllFromArray: { values: [{ stringValue: uid }] } }
            : { appendMissingElements: { values: [{ stringValue: uid }] } }),
        }],
      },
      currentDocument: { exists: true },
    }],
  });
}

// ---------- dados da tela ----------
interface Bundle {
  me: string;
  posts: Doc[];
  users: Map<string, Doc>;
  links: Doc[]; // friendships das quais eu participo
  following: Set<string>;
  at: number;
}
let bundle: Bundle | null = null;
let profileSynced = false;
const photoCache = new Map<string, string | undefined>();

async function loadBundle(opts: SocialOpts, force: boolean): Promise<Bundle> {
  if (!force && bundle && Date.now() - bundle.at < 60_000) return bundle;
  const me = await ensureAuth();
  if (!profileSynced) {
    profileSynced = true;
    // Mesmo perfil que o mobile publica em users/{uid} (nome/cor/presença),
    // sem apagar foto/banner/following que já existam neste uid.
    void patchDoc(`users/${me}`, {
      name: { stringValue: opts.displayName.slice(0, 60) || "Jogador" },
      color: { integerValue: String(Math.min(5, Math.max(0, opts.colorIndex))) },
      seen: { timestampValue: new Date().toISOString() },
    }, ["name", "color", "seen"]).catch(() => undefined);
  }
  const [posts, users, links] = await Promise.all([
    runQuery("posts", { orderField: "at", limit: 30 }),
    listUsers(),
    runQuery("friendships", { whereField: "users", whereOp: "ARRAY_CONTAINS", whereValue: me, limit: 100 }),
  ]);
  const following = new Set(aVal(users.get(me) ?? { id: me, f: {} }, "following"));
  bundle = { me, posts, users, links, following, at: Date.now() };
  return bundle;
}

/**
 * Perfis com máscara de campos leves. photo/banner são base64 grandes e
 * ficam de fora: a foto de cada pessoa é buscada sob demanda (loadPhoto).
 */
async function listUsers(): Promise<Map<string, Doc>> {
  const fields = ["name", "bio", "color", "seen", "playingGame", "playingAt", "following"];
  const qs = fields.map((f) => `mask.fieldPaths=${f}`).join("&");
  const data = await httpJson(`${FS_BASE}/users?pageSize=100&${qs}`, "GET");
  const docs: Doc[] = (Array.isArray(data?.documents) ? data.documents : []).map(docOf);
  return new Map(docs.map((d) => [d.id, d] as const));
}

/** Foto do perfil sob demanda (cache por uid), sem baixar a de todo mundo. */
async function loadPhoto(uid: string, img: HTMLImageElement): Promise<void> {
  if (photoCache.has(uid)) {
    const src = photoCache.get(uid);
    if (src) { img.src = src; img.hidden = false; }
    return;
  }
  try {
    const d = await getDoc(`users/${uid}`, ["photo"]);
    const src = d ? imgSrc(sVal(d, "photo")) : undefined;
    photoCache.set(uid, src);
    if (src && img.isConnected) { img.src = src; img.hidden = false; }
  } catch { photoCache.set(uid, undefined); }
}

// ---------- apresentação ----------
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text?: string): HTMLElementTagNameMap[K] => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};
const ago = (ms: number): string => {
  if (!ms) return "agora mesmo";
  const min = Math.floor((Date.now() - ms) / 60_000);
  if (min < 1) return "agora mesmo";
  if (min < 60) return `há ${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return `há ${h} h`;
  const d = Math.floor(h / 24);
  return d < 7 ? `há ${d} d` : `há ${Math.floor(d / 7)} sem`;
};
const isOnline = (u?: Doc): boolean => !!u && Date.now() - tVal(u, "seen") < 5 * 60_000;
const playingOf = (u?: Doc): string => {
  if (!u || !isOnline(u)) return "";
  const g = sVal(u, "playingGame").trim();
  const at = tVal(u, "playingAt");
  return g && at && Date.now() - at < 6 * 3_600_000 ? g : "";
};
const userName = (b: Bundle, uid: string, fallback = "Jogador"): string =>
  sVal(b.users.get(uid) ?? { id: uid, f: {} }, "name").trim() || fallback;

function avatarBtn(b: Bundle, uid: string, name: string, onOpen: () => void, big = false): HTMLButtonElement {
  const btn = el("button", `rz-soc-av${big ? " big" : ""} rz-soc-focus`);
  btn.type = "button";
  btn.title = `Ver perfil de ${name}`;
  btn.setAttribute("aria-label", `Ver perfil de ${name}`);
  const color = AVATAR_COLORS[Math.abs(nVal(b.users.get(uid) ?? { id: uid, f: {} }, "color")) % AVATAR_COLORS.length];
  btn.style.background = color;
  const ini = el("b", "", (name.trim()[0] ?? "?").toUpperCase());
  const img = el("img"); img.alt = ""; img.hidden = true; img.referrerPolicy = "no-referrer";
  img.addEventListener("error", () => { img.hidden = true; });
  btn.append(ini, img);
  if (isOnline(b.users.get(uid))) btn.append(el("i", "rz-soc-dot"));
  btn.addEventListener("click", onOpen);
  void loadPhoto(uid, img);
  return btn;
}

let seq = 0;
let tab: "recent" | "hot" | "friends" = "recent";
let query = "";
let openProfile = "";

export async function renderSocialPage(kind: SocialKind, opts: SocialOpts, force = false): Promise<void> {
  const mine = ++seq;
  const title = $("social-title"), sub = $("social-sub"), state = $("social-state"), body = $("social-body");
  title.textContent = kind === "community" ? "Comunidade" : "Amigos";
  sub.textContent = kind === "community"
    ? "Posts reais da comunidade RYZEN, os mesmos do app."
    : "Amigos, pedidos e pessoas da comunidade RYZEN.";
  $("social-refresh").onclick = () => void renderSocialPage(kind, opts, true);
  state.replaceChildren(); body.replaceChildren();
  body.setAttribute("aria-busy", "true");
  state.append(loadingCard(kind));
  try {
    const b = await loadBundle(opts, force);
    if (mine !== seq) return;
    state.replaceChildren();
    body.removeAttribute("aria-busy");
    if (openProfile) { await renderProfile(kind, opts, b, openProfile, mine); return; }
    if (kind === "community") renderFeed(opts, b, mine);
    else renderFriends(opts, b, mine);
  } catch (e) {
    if (mine !== seq) return;
    body.removeAttribute("aria-busy");
    state.replaceChildren(errorCard(kind, opts, e));
  }
}

function loadingCard(kind: SocialKind): HTMLElement {
  const card = el("div", "rz-soc-state");
  const spin = el("div", "spinner"); spin.setAttribute("aria-hidden", "true");
  card.append(spin, el("h3", "", kind === "community" ? "Carregando a comunidade…" : "Carregando seus amigos…"),
    el("p", "", "Buscando os dados reais no Firebase do RYZEN."));
  return card;
}

function errorCard(kind: SocialKind, opts: SocialOpts, e: unknown): HTMLElement {
  const card = el("div", "rz-soc-state");
  const err = e instanceof SocialError ? e : new SocialError("other", "Algo deu errado ao carregar.");
  if (err.kind === "config" && err.message === "config-pendente") {
    card.append(el("h3", "", "Falta um passo para ligar a comunidade"),
      el("p", "", "A tela está pronta e usa os dados reais do Firebase do app (projeto ryzen-app-9647a), " +
        "mas ainda falta a chave pública do app Web desse projeto. Sem ela, o PC não entra na comunidade — " +
        "e nada aqui é inventado enquanto isso."),
      el("p", "rz-soc-small", "Para ligar: no console do Firebase, em Configurações do projeto → Seus apps, " +
        "adicione um app Web e copie a apiKey dele para FIREBASE_API_KEY em src/renderer/social.ts. " +
        "O login anônimo já é o mesmo que o celular usa; nenhuma regra de segurança precisa mudar."));
  } else {
    card.append(el("h3", "", "Não foi possível carregar"),
      el("p", "", err.message));
  }
  const retry = el("button", "rz-prof-btn primary rz-soc-focus", "Tentar de novo");
  retry.type = "button";
  retry.addEventListener("click", () => { bundle = null; void renderSocialPage(kind, opts, true); });
  card.append(retry);
  return card;
}

function identityNote(b: Bundle): HTMLElement {
  const note = el("div", "rz-soc-note");
  const online = [...b.users.values()].filter((u) => u.id !== b.me && isOnline(u)).length;
  note.append(el("b", "", "Conta da comunidade neste PC"),
    el("p", "", "Você entra como no celular: conta anônima do Firebase, sem senha e sem tocar no login NVIDIA. " +
      "Neste PC ela é um perfil social novo — o feed e os perfis são os reais, mas os amigos do seu celular " +
      "ainda não vêm junto. Vincular as contas é uma próxima etapa." +
      (sessionOnly ? " Neste aparelho o cofre seguro não está disponível, então a conta vale só nesta sessão." : "") +
      (online ? ` Agora há ${online} ${online === 1 ? "pessoa online" : "pessoas online"} na comunidade.` : "")));
  return note;
}

function searchRow(placeholder: string, onInput: (q: string) => void): HTMLElement {
  const label = el("label", "search rz-soc-search");
  const input = el("input"); input.type = "search"; input.placeholder = placeholder;
  input.autocomplete = "off"; input.value = query;
  input.setAttribute("aria-label", placeholder);
  input.addEventListener("input", () => { query = input.value.trim().toLowerCase(); onInput(query); });
  label.append(input);
  return label;
}

// ---------- publicar: composer do feed + foto ----------
/** Nome que vai no post/comentário: o nome social atual (o mesmo que
 *  loadBundle publica em users/{uid}), nunca um nome inventado. */
const authorName = (opts: SocialOpts, b: Bundle): string =>
  opts.displayName.trim().slice(0, 60) || userName(b, b.me);

/**
 * Foto do post igual ao mobile: lado maior até 1024px, JPEG ~0.6 e
 * base64 até 700 mil chars (o teto das regras). Se ainda passar, baixa
 * a qualidade e depois o tamanho até caber — sem estourar a regra.
 */
async function fileToPostImage(file: File): Promise<string> {
  if (!file.type.startsWith("image/")) throw new Error("Escolha um arquivo de imagem.");
  let bmp: ImageBitmap;
  try { bmp = await createImageBitmap(file); }
  catch { throw new Error("Não foi possível abrir essa imagem. Tente outra foto."); }
  try {
    let scale = Math.min(1, 1024 / Math.max(bmp.width, bmp.height));
    for (let round = 0; round < 6; round++) {
      const w = Math.max(1, Math.round(bmp.width * scale));
      const h = Math.max(1, Math.round(bmp.height * scale));
      const canvas = el("canvas"); canvas.width = w; canvas.height = h;
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("Não foi possível preparar a foto neste aparelho.");
      ctx.fillStyle = "#ffffff"; // JPEG não tem transparência: fundo branco, não preto
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(bmp, 0, 0, w, h);
      for (const quality of [0.6, 0.5, 0.4, 0.32, 0.25]) {
        const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
        if (!blob) continue;
        const bytes = new Uint8Array(await blob.arrayBuffer());
        let bin = "";
        for (let i = 0; i < bytes.length; i += 0x8000)
          bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        const b64 = btoa(bin);
        if (b64.length <= 700_000) return b64;
      }
      scale *= 0.75; // ainda grande: encolhe e tenta de novo
    }
    throw new Error("Essa foto ficou grande demais para o post. Tente uma imagem menor.");
  } finally { bmp.close(); }
}

function postComposer(opts: SocialOpts, b: Bundle, feed: HTMLElement, mine: number): HTMLElement {
  const box = el("section", "rz-soc-composer");
  const head = el("div", "rz-soc-post-head");
  const myName = authorName(opts, b);
  const who = el("div", "rz-soc-composer-who");
  who.append(el("b", "", myName), el("small", "", "Publicar na comunidade"));
  head.append(avatarBtn(b, b.me, myName, () => {
    openProfile = b.me; void renderSocialPage("community", opts);
  }), who);

  const text = el("textarea", "rz-soc-composer-text");
  text.maxLength = 500; text.rows = 3;
  text.placeholder = "O que você quer compartilhar com a comunidade?";
  text.setAttribute("aria-label", "Texto do post");

  const preview = el("div", "rz-soc-composer-preview");
  preview.hidden = true;
  const previewImg = el("img", "rz-soc-img"); previewImg.alt = "Foto escolhida para o post";
  const removePhoto = el("button", "rz-soc-mini rz-soc-focus", "Remover foto");
  removePhoto.type = "button";
  preview.append(previewImg, removePhoto);

  const err = el("p", "rz-soc-err"); err.hidden = true; err.setAttribute("role", "alert");

  const foot = el("div", "rz-soc-composer-foot");
  const photoBtn = el("button", "rz-soc-act rz-soc-photo-btn rz-soc-focus", "🖼 Foto");
  photoBtn.type = "button";
  const file = el("input"); file.type = "file"; file.accept = "image/*"; file.hidden = true;
  file.setAttribute("aria-label", "Escolher foto do post");
  const counter = el("span", "rz-soc-counter", "0/500");
  const publish = el("button", "rz-soc-mini rz-soc-focus", "Publicar");
  publish.type = "button";

  let imgB64 = "";
  let sending = false;
  const refresh = () => {
    counter.textContent = `${text.value.length}/500`;
    publish.disabled = sending || (!text.value.trim() && !imgB64);
    photoBtn.disabled = sending;
    removePhoto.disabled = sending;
    text.disabled = sending;
  };
  const showErr = (msg: string) => { err.textContent = msg; err.hidden = !msg; };

  text.addEventListener("input", refresh);
  photoBtn.addEventListener("click", () => file.click());
  removePhoto.addEventListener("click", () => {
    imgB64 = ""; file.value = ""; preview.hidden = true; previewImg.removeAttribute("src");
    refresh();
  });
  file.addEventListener("change", async () => {
    const chosen = file.files?.[0];
    file.value = "";
    if (!chosen) return;
    showErr("");
    photoBtn.disabled = true; photoBtn.textContent = "Preparando foto…";
    try {
      imgB64 = await fileToPostImage(chosen);
      previewImg.src = `data:image/jpeg;base64,${imgB64}`;
      preview.hidden = false;
    } catch (e) {
      showErr(e instanceof Error ? e.message : "Não foi possível usar essa foto.");
    } finally {
      photoBtn.textContent = "🖼 Foto";
      refresh();
    }
  });

  publish.addEventListener("click", async () => {
    const body = text.value.trim().slice(0, 500);
    if (sending || (!body && !imgB64)) return;
    sending = true; showErr("");
    publish.textContent = "Publicando…";
    refresh();
    try {
      const uid = await ensureAuth(); // renova o token se o composer ficou aberto
      if (uid !== b.me) b.me = uid;
      const fields: Record<string, FsValue> = {
        uid: { stringValue: uid },
        name: { stringValue: authorName(opts, b) },
        text: { stringValue: body },
        likes: strArr([]),
      };
      if (imgB64) fields.img = { stringValue: imgB64 };
      const doc = await createDoc(`posts/${randomDocId()}`, fields);
      b.posts.unshift(doc);
      text.value = ""; imgB64 = ""; preview.hidden = true; previewImg.removeAttribute("src");
      // Entra no topo do feed na hora, sem recarregar a tela inteira.
      feed.querySelector(".rz-soc-state")?.remove();
      feed.prepend(postCard(opts, b, doc, mine));
      opts.toast("Post publicado na comunidade.");
    } catch (e) {
      // Texto e foto ficam no composer para tentar de novo.
      showErr(e instanceof SocialError ? e.message : "Não foi possível publicar. Tente de novo.");
    } finally {
      sending = false;
      publish.textContent = "Publicar";
      refresh();
    }
  });

  foot.append(photoBtn, file, counter, publish);
  box.append(head, text, preview, err, foot);
  refresh();
  return box;
}

// ---------- Comunidade: feed ----------
function renderFeed(opts: SocialOpts, b: Bundle, mine: number): void {
  const body = $("social-body");
  const layout = el("div", "rz-soc-layout");
  const main = el("div", "rz-soc-main");
  const side = el("aside", "rz-soc-side");
  layout.append(main, side);
  body.replaceChildren(layout);

  const tabs = el("div", "rz-soc-tabs");
  tabs.setAttribute("role", "tablist");
  const tabDefs: [typeof tab, string][] = [["recent", "Recentes"], ["hot", "Em alta"], ["friends", "Amigos e seguindo"]];
  for (const [id, label] of tabDefs) {
    const t = el("button", `rz-soc-tab rz-soc-focus${tab === id ? " on" : ""}`, label);
    t.type = "button"; t.setAttribute("role", "tab"); t.setAttribute("aria-selected", String(tab === id));
    t.addEventListener("click", () => { tab = id; renderFeed(opts, b, mine); });
    tabs.append(t);
  }
  const feed = el("div", "rz-soc-feed");
  main.append(identityNote(b), postComposer(opts, b, feed, mine), tabs,
    searchRow("Buscar posts ou pessoas…", () => paintFeed(opts, b, feed, mine)), feed);
  paintFeed(opts, b, feed, mine);

  // Lateral: pessoas reais (online primeiro), sem inventar ninguém.
  side.append(el("h3", "rz-soc-side-t", "Pessoas da comunidade"));
  const people = [...b.users.values()].filter((u) => u.id !== b.me)
    .sort((x, y) => Number(isOnline(y)) - Number(isOnline(x)) || tVal(y, "seen") - tVal(x, "seen"))
    .slice(0, 12);
  if (!people.length) side.append(el("p", "rz-soc-empty", "Ainda não há outros perfis para mostrar."));
  for (const u of people) side.append(personRow(opts, b, u.id, mine));
}

function paintFeed(opts: SocialOpts, b: Bundle, feed: HTMLElement, mine: number): void {
  const friendIds = new Set<string>();
  for (const l of b.links) {
    if (sVal(l, "status") === "accepted")
      for (const u of aVal(l, "users")) if (u !== b.me) friendIds.add(u);
  }
  let posts = [...b.posts];
  if (tab === "hot") posts.sort((x, y) => aVal(y, "likes").length - aVal(x, "likes").length);
  if (tab === "friends") posts = posts.filter((p) => {
    const author = sVal(p, "uid");
    return author === b.me || friendIds.has(author) || b.following.has(author);
  });
  if (query) posts = posts.filter((p) =>
    `${userName(b, sVal(p, "uid"), sVal(p, "name"))} ${sVal(p, "text")}`.toLowerCase().includes(query));
  feed.replaceChildren();
  if (!posts.length) {
    feed.append(el("div", "rz-soc-state",
      undefined));
    const card = feed.firstElementChild as HTMLElement;
    card.append(el("h3", "", query ? "Nada encontrado" : tab === "friends" ? "Nenhum post por aqui ainda" : "Ainda não há posts"),
      el("p", "", query ? "Tente outra busca."
        : tab === "friends" ? "Posts seus, dos seus amigos e de quem você segue aparecem aqui. Adicione amigos na aba Amigos."
        : "Quando a comunidade publicar no app, os posts aparecem aqui."));
    return;
  }
  for (const p of posts) feed.append(postCard(opts, b, p, mine));
}

function commentRow(opts: SocialOpts, b: Bundle, c: Doc): HTMLElement {
  const row = el("div", "rz-soc-comment");
  const cName = userName(b, sVal(c, "uid"), sVal(c, "name") || "Jogador");
  row.append(avatarBtn(b, sVal(c, "uid"), cName, () => {
    openProfile = sVal(c, "uid"); void renderSocialPage("community", opts);
  }));
  const tx = el("div", "rz-soc-comment-tx");
  tx.append(el("b", "", cName), el("small", "", ` · ${ago(tVal(c, "at"))}`),
    el("p", "", sVal(c, "text")));
  row.append(tx);
  return row;
}

function postCard(opts: SocialOpts, b: Bundle, p: Doc, mine: number): HTMLElement {
  const author = sVal(p, "uid");
  const name = userName(b, author, sVal(p, "name") || "Jogador");
  const card = el("article", "rz-soc-post");
  const head = el("div", "rz-soc-post-head");
  const who = el("button", "rz-soc-who rz-soc-focus");
  who.type = "button";
  who.append(el("b", "", author === b.me ? `${name} (você)` : name),
    el("small", "", ago(tVal(p, "at"))));
  const open = () => { openProfile = author; void renderSocialPage("community", opts); };
  who.addEventListener("click", open);
  head.append(avatarBtn(b, author, name, open), who);
  card.append(head);
  const text = sVal(p, "text").trim();
  if (text) card.append(el("p", "rz-soc-text", text));
  const src = imgSrc(sVal(p, "img"));
  if (src) {
    const img = el("img", "rz-soc-img"); // proporção real da foto, sem corte forçado
    img.src = src; img.alt = `Foto do post de ${name}`; img.loading = "lazy";
    img.addEventListener("error", () => img.remove());
    card.append(img);
  }
  const actions = el("div", "rz-soc-actions");
  const likes = aVal(p, "likes");
  const liked = likes.includes(b.me);
  const likeBtn = el("button", `rz-soc-act rz-soc-focus${liked ? " on" : ""}`,
    `${liked ? "♥" : "♡"} ${likes.length}`);
  likeBtn.type = "button";
  likeBtn.setAttribute("aria-label", liked ? "Descurtir" : "Curtir");
  likeBtn.addEventListener("click", async () => {
    likeBtn.disabled = true;
    try {
      const uid = await ensureAuth();
      await toggleLike(p.id, uid, liked);
      // Contagem real depois da escrita (outra pessoa pode ter curtido junto).
      let next = liked ? likes.filter((u) => u !== uid) : [...likes, uid];
      try {
        const fresh = await getDoc(`posts/${p.id}`, ["likes"]);
        if (fresh) next = aVal(fresh, "likes");
      } catch { /* fica a contagem local */ }
      p.f.likes = strArr(next);
      if (mine === seq) card.replaceWith(postCard(opts, b, p, mine));
    } catch (e) {
      opts.toast(e instanceof SocialError ? e.message : "Não deu para curtir. Tente de novo.");
      likeBtn.disabled = false;
    }
  });

  // Comentários: ordem cronológica crescente (igual ao mobile), com
  // composer no fim da caixa. O rascunho sobrevive a fechar/abrir.
  const commentsBox = el("div", "rz-soc-comments");
  commentsBox.hidden = true;
  const comBtn = el("button", "rz-soc-act rz-soc-focus", "💬 Comentários");
  comBtn.type = "button";
  let draft = "";
  let sendingComment = false;

  const commentComposer = (list: HTMLElement, empty: HTMLElement | null): HTMLElement => {
    const wrap = el("div", "rz-soc-comment-composer");
    const input = el("textarea", "rz-soc-comment-text");
    input.maxLength = 500; input.rows = 2; input.value = draft;
    input.placeholder = "Escrever um comentário…";
    input.setAttribute("aria-label", "Texto do comentário");
    const err = el("p", "rz-soc-err"); err.hidden = true; err.setAttribute("role", "alert");
    const foot = el("div", "rz-soc-composer-foot");
    const counter = el("span", "rz-soc-counter", `${draft.length}/500`);
    const send = el("button", "rz-soc-mini rz-soc-focus", "Enviar");
    send.type = "button";
    const refresh = () => {
      counter.textContent = `${input.value.length}/500`;
      send.disabled = sendingComment || !input.value.trim();
      input.disabled = sendingComment;
    };
    input.addEventListener("input", () => { draft = input.value; refresh(); });
    const submit = async () => {
      const body = input.value.trim().slice(0, 500);
      if (sendingComment || !body) return;
      sendingComment = true; err.hidden = true;
      send.textContent = "Enviando…";
      refresh();
      try {
        const uid = await ensureAuth();
        if (uid !== b.me) b.me = uid;
        const doc = await createDoc(`posts/${p.id}/comments/${randomDocId()}`, {
          uid: { stringValue: uid },
          name: { stringValue: authorName(opts, b) },
          text: { stringValue: body },
        });
        empty?.remove();
        list.append(commentRow(opts, b, doc)); // fim da lista: ordem crescente
        const shown = list.querySelectorAll(".rz-soc-comment").length;
        comBtn.textContent = `💬 ${shown}`;
        draft = ""; input.value = "";
      } catch (e) {
        err.textContent = e instanceof SocialError ? e.message
          : "Não foi possível comentar. Tente de novo.";
        err.hidden = false;
      } finally {
        sendingComment = false;
        send.textContent = "Enviar";
        refresh();
      }
    };
    send.addEventListener("click", () => void submit());
    input.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !ev.shiftKey) { ev.preventDefault(); void submit(); }
    });
    foot.append(counter, send);
    wrap.append(input, err, foot);
    refresh();
    return wrap;
  };

  comBtn.addEventListener("click", async () => {
    if (!commentsBox.hidden) { commentsBox.hidden = true; return; }
    commentsBox.hidden = false;
    commentsBox.replaceChildren(el("p", "rz-soc-empty", "Carregando comentários…"));
    const list = el("div", "rz-soc-comment-list");
    let empty: HTMLElement | null = null;
    try {
      const comments = await runQuery("comments", {
        parent: `posts/${p.id}`, orderField: "at", orderDir: "ASCENDING", limit: 100,
      });
      comBtn.textContent = `💬 ${comments.length}`;
      if (!comments.length) {
        empty = el("p", "rz-soc-empty", "Nenhum comentário ainda. Seja o primeiro.");
        list.append(empty);
      }
      for (const c of comments) list.append(commentRow(opts, b, c));
    } catch (e) {
      empty = el("p", "rz-soc-empty",
        e instanceof SocialError ? e.message : "Não foi possível carregar os comentários.");
      list.append(empty);
    }
    if (commentsBox.hidden) return; // fechou enquanto carregava
    commentsBox.replaceChildren(list, commentComposer(list, empty));
  });
  actions.append(likeBtn, comBtn);
  card.append(actions, commentsBox);
  return card;
}

// ---------- Amigos / pessoas ----------
type LinkState = "none" | "accepted" | "sent" | "received";
function linkState(b: Bundle, other: string): { state: LinkState; doc?: Doc } {
  const doc = b.links.find((l) => aVal(l, "users").includes(other));
  if (!doc) return { state: "none" };
  if (sVal(doc, "status") === "accepted") return { state: "accepted", doc };
  return { state: sVal(doc, "from") === b.me ? "sent" : "received", doc };
}

function friendAction(opts: SocialOpts, b: Bundle, other: string, mine: number, kind: SocialKind): HTMLElement {
  const { state, doc } = linkState(b, other);
  if (other === b.me) return el("span", "rz-soc-badge", "Você");
  if (state === "accepted") return el("span", "rz-soc-badge on", "Amigo");
  if (state === "sent") return el("span", "rz-soc-badge", "Pedido enviado");
  const btn = el("button", "rz-soc-mini rz-soc-focus", state === "received" ? "Aceitar" : "Adicionar");
  btn.type = "button";
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    try {
      if (state === "received" && doc) {
        await patchDoc(`friendships/${doc.id}`,
          { status: { stringValue: "accepted" } }, ["status"], "&currentDocument.exists=true");
        doc.f.status = { stringValue: "accepted" };
        opts.toast(`Agora você e ${userName(b, other)} são amigos.`);
      } else {
        const pair = [b.me, other].sort();
        await patchDoc(`friendships/${pair.join("_")}`, {
          users: strArr(pair),
          from: { stringValue: b.me },
          status: { stringValue: "pending" },
        }, ["users", "from", "status"], "&currentDocument.exists=false");
        b.links.push({ id: pair.join("_"), f: {
          users: strArr(pair), from: { stringValue: b.me }, status: { stringValue: "pending" },
        } });
        opts.toast(`Pedido enviado para ${userName(b, other)}.`);
      }
      if (mine === seq) void renderSocialPage(kind, opts);
    } catch (e) {
      opts.toast(e instanceof SocialError ? e.message : "Não deu certo. Tente de novo.");
      btn.disabled = false;
    }
  });
  return btn;
}

function personRow(opts: SocialOpts, b: Bundle, uid: string, mine: number, kind: SocialKind = "community"): HTMLElement {
  const u = b.users.get(uid);
  const name = userName(b, uid);
  const row = el("div", "rz-soc-person");
  const open = () => { openProfile = uid; void renderSocialPage(kind, opts); };
  const who = el("button", "rz-soc-who rz-soc-focus");
  who.type = "button";
  const playing = playingOf(u);
  const status = playing ? `jogando ${playing}` : isOnline(u) ? "online"
    : tVal(u ?? { id: uid, f: {} }, "seen") ? `visto ${ago(tVal(u!, "seen"))}` : "offline";
  who.append(el("b", "", name), el("small", isOnline(u) ? "rz-soc-online" : "", status));
  who.addEventListener("click", open);
  row.append(avatarBtn(b, uid, name, open), who, friendAction(opts, b, uid, mine, kind));
  return row;
}

function renderFriends(opts: SocialOpts, b: Bundle, mine: number): void {
  const body = $("social-body");
  const wrap = el("div", "rz-soc-main rz-soc-narrow");
  body.replaceChildren(wrap);
  const list = el("div", "rz-soc-list");
  wrap.append(identityNote(b),
    searchRow("Buscar pessoas…", () => paintFriends(opts, b, list, mine)), list);
  paintFriends(opts, b, list, mine);
}

function paintFriends(opts: SocialOpts, b: Bundle, list: HTMLElement, mine: number): void {
  list.replaceChildren();
  const others = [...b.users.keys()].filter((u) => u !== b.me);
  const byState = (st: LinkState) => others.filter((u) => linkState(b, u).state === st);
  const match = (u: string) => !query || userName(b, u).toLowerCase().includes(query);
  const section = (title: string, uids: string[], empty: string) => {
    const shown = uids.filter(match)
      .sort((x, y) => Number(isOnline(b.users.get(y))) - Number(isOnline(b.users.get(x)))
        || userName(b, x).localeCompare(userName(b, y), "pt-BR"));
    list.append(el("h3", "rz-soc-sec-t", `${title}${uids.length ? ` · ${uids.length}` : ""}`));
    if (!shown.length) list.append(el("p", "rz-soc-empty", query ? "Nada encontrado para essa busca." : empty));
    for (const u of shown) list.append(personRow(opts, b, u, mine, "friends"));
  };
  section("Pedidos recebidos", byState("received"), "Nenhum pedido esperando você.");
  section("Amigos", byState("accepted"),
    "Você ainda não tem amigos nesta conta do PC. Adicione pessoas abaixo — no celular, seus amigos continuam lá.");
  section("Pedidos enviados", byState("sent"), "Nenhum pedido enviado esperando resposta.");
  section("Pessoas da comunidade", byState("none"), "Ainda não há outras pessoas para mostrar.");
}

// ---------- Perfil de uma pessoa ----------
async function renderProfile(kind: SocialKind, opts: SocialOpts, b: Bundle, uid: string, mine: number): Promise<void> {
  const body = $("social-body");
  const wrap = el("div", "rz-soc-main rz-soc-narrow");
  body.replaceChildren(wrap);
  const back = el("button", "rz-soc-mini rz-soc-focus", "← Voltar");
  back.type = "button";
  back.addEventListener("click", () => { openProfile = ""; void renderSocialPage(kind, opts); });
  const u = b.users.get(uid);
  const name = userName(b, uid);
  const hero = el("section", "rz-soc-hero");
  const banner = el("div", "rz-soc-banner");
  const bannerImg = el("img"); bannerImg.alt = ""; bannerImg.hidden = true;
  bannerImg.addEventListener("error", () => { bannerImg.hidden = true; });
  banner.append(bannerImg);
  const idRow = el("div", "rz-soc-hero-id");
  const who = el("div", "rz-soc-hero-who");
  const playing = playingOf(u);
  who.append(el("h3", "", uid === b.me ? `${name} (você)` : name),
    el("p", isOnline(u) ? "rz-soc-online" : "rz-soc-dim",
      playing ? `jogando ${playing}` : isOnline(u) ? "online agora"
        : tVal(u ?? { id: uid, f: {} }, "seen") ? `visto ${ago(tVal(u!, "seen"))}` : "offline"));
  const bio = sVal(u ?? { id: uid, f: {} }, "bio").trim();
  if (bio) who.append(el("p", "rz-soc-bio", bio));
  idRow.append(avatarBtn(b, uid, name, () => undefined, true), who, friendAction(opts, b, uid, mine, kind));
  hero.append(banner, idRow);
  const postsBox = el("div", "rz-soc-feed");
  postsBox.append(el("p", "rz-soc-empty", "Carregando posts…"));
  wrap.append(back, hero, el("h3", "rz-soc-sec-t", "Posts"), postsBox);
  // Banner sob demanda (base64 grande, igual à foto).
  void getDoc(`users/${uid}`, ["banner"]).then((d) => {
    const src = d ? imgSrc(sVal(d, "banner")) : undefined;
    if (src && bannerImg.isConnected) { bannerImg.src = src; bannerImg.hidden = false; }
  }).catch(() => undefined);
  try {
    const posts = await runQuery("posts", { whereField: "uid", whereValue: uid, limit: 30 });
    if (mine !== seq) return;
    posts.sort((x, y) => tVal(y, "at") - tVal(x, "at"));
    postsBox.replaceChildren();
    if (!posts.length) postsBox.append(el("p", "rz-soc-empty", "Nenhum post ainda."));
    for (const p of posts) postsBox.append(postCard(opts, b, p, mine));
  } catch (e) {
    if (mine === seq) postsBox.replaceChildren(el("p", "rz-soc-empty",
      e instanceof SocialError ? e.message : "Não foi possível carregar os posts."));
  }
}
