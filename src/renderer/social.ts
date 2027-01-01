// =====================================================================
// Comunidade / Amigos — Firebase do app mobile (Lunar-ui).
// Parte 1 da comunidade completa: publicar post (texto e foto) e comentar.
// Parte 2: chat entre amigos (friendships/{pair}/msgs, igual ao mobile:
// digitando/lido nos mapas typing/read do próprio users/{uid}, presença
// seen renovada a cada 2 min). Feed/perfis/amigos já existiam.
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
  limit?: number; parent?: string; select?: string[];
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
  if (opts.select?.length) {
    // Só os campos pedidos (ex.: badge de não lidas sem baixar foto base64).
    structuredQuery.select = { fields: opts.select.map((fieldPath) => ({ fieldPath })) };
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


// ---------- presença + campos mapa do próprio usuário (chat) ----------
/**
 * Escrita pontual no próprio users/{me} via :commit: updateMask com o
 * caminho pontilhado (ex.: "typing.{pair}") e transform REQUEST_TIME,
 * o equivalente REST do serverTimestamp() que o mobile grava nos mapas
 * read/typing. Sem fields: o mask+transform é o padrão do Firestore
 * para serverTimestamp em update; sem transform, o mask sozinho apaga
 * só aquele subcampo (limpar o "digitando" sem tocar no resto do mapa).
 * Nunca sobrescreve name/color/foto: o mask limita ao caminho pedido.
 */
async function commitOwnUpdate(me: string, mask: string[], transforms: string[]): Promise<void> {
  await httpJson(`${FS_BASE}:commit`, "POST", {
    writes: [{
      update: { name: `${FS_DOC_PREFIX}/users/${me}`, fields: {} },
      updateMask: { fieldPaths: mask },
      ...(transforms.length
        ? { updateTransforms: transforms.map((fieldPath) => ({ fieldPath, setToServerValue: "REQUEST_TIME" })) }
        : {}),
    }],
  });
}
const setOwnMapTime = (me: string, field: "typing" | "read", pair: string): Promise<void> =>
  commitOwnUpdate(me, [`${field}.${pair}`], [`${field}.${pair}`]);
const clearOwnMapField = (me: string, field: "typing" | "read", pair: string): Promise<void> =>
  commitOwnUpdate(me, [`${field}.${pair}`], []);

/** Valor timestamp dentro de um mapa do documento (read/typing do mobile). */
const mapTime = (d: Doc | undefined, field: string, key: string): number => {
  const t = d?.f[field]?.mapValue?.fields?.[key]?.timestampValue;
  const ms = t ? Date.parse(t) : NaN;
  return Number.isFinite(ms) ? ms : 0;
};

let presenceTimer = 0;
let lastSeenTouch = 0;
/**
 * Renova só o `seen` (presença online < 5 min, igual ao mobile, que
 * renova a cada 2 min). Não toca em name/color nem em nenhum outro
 * campo do perfil. Throttle de 60 s entre renovações.
 */
async function touchSeen(): Promise<void> {
  if (!myUid || Date.now() - lastSeenTouch < 60_000) return;
  lastSeenTouch = Date.now();
  const before = myUid;
  try {
    const uid = await ensureAuth(); // renova o token se a sessão ficou aberta
    if (uid !== before) return; // conta trocou: não marca presença em uid novo
    await commitOwnUpdate(uid, ["seen"], ["seen"]);
  } catch { /* presença é best-effort: falhar aqui não quebra a tela */ }
}
/**
 * Heartbeat de presença a cada 2 min enquanto o app estiver aberto.
 * O renderer chama uma vez na subida; antes da primeira visita à
 * Comunidade/Amigos não há conta ainda e o tick não faz nada (não cria
 * conta anônima de quem nunca abriu a comunidade). Depois que a conta
 * existe, o seen continua renovando mesmo fora da página social.
 */
export function startSocialPresence(): void {
  if (presenceTimer) return;
  presenceTimer = window.setInterval(() => { void touchSeen(); }, 120_000);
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
    lastSeenTouch = Date.now(); // o patch abaixo já grava o seen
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
// Chat (parte 2): vista interna sobre a mesma página social.
let openChat = ""; // uid do amigo da conversa aberta ("" = nenhuma)
let chatKind: SocialKind = "friends";
let chatFromProfile = false; // voltar do chat retorna ao perfil, não à lista
let chatToken = 0; // invalida polling/fetch de uma conversa já fechada
let chatTimer = 0;
let chatDraft = ""; // rascunho sobrevive a refresh/polling da conversa
let chatReply: { name: string; text: string } | null = null;
let chatImgB64 = "";
const unreadCache = new Map<string, number>(); // badge de não lidas por amigo
let unreadCacheAt = 0;

export async function renderSocialPage(kind: SocialKind, opts: SocialOpts, force = false): Promise<void> {
  const mine = ++seq;
  stopChatPolling(); // renderChat religa o polling se a conversa continuar aberta
  if (openChat && kind !== chatKind) {
    if (myUid) clearTyping(pairId(myUid, openChat));
    openChat = ""; chatFromProfile = false;
  }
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
    startSocialPresence();
    void touchSeen(); // presença fresca ao abrir a página (throttle interno)
    if (openChat) {
      if (linkState(b, openChat).state === "accepted") {
        await renderChat(kind, opts, b, openChat, mine);
        return;
      }
      openChat = ""; chatFromProfile = false; // amizade desfeita: volta à lista
    }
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
  row.append(avatarBtn(b, uid, name, open), who);
  if (linkState(b, uid).state === "accepted") {
    // Amigo: badge de não lidas (cache) + botão de conversa no lugar do
    // selo "Amigo" (espaço curto na lateral do feed).
    const unread = el("span", "rz-soc-unread");
    unread.dataset.unread = uid;
    const n = unreadCache.get(uid) ?? 0;
    unread.textContent = n >= 30 ? "30+ novas" : `${n} ${n === 1 ? "nova" : "novas"}`;
    unread.hidden = n <= 0;
    row.append(unread, messageBtn(kind, opts, uid));
  } else {
    row.append(friendAction(opts, b, uid, mine, kind));
  }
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
  void loadUnreadBadges(b, mine); // badges de não lidas, sem travar a lista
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


// ---------- Chat entre amigos (parte 2) ----------
// Mesmo modelo do mobile: a conversa É a amizade. Mensagens em
// friendships/{pair}/msgs (pair = uids ordenados unidos por "_", só com
// status accepted), campos from/text/img?/replyName?/replyText?/at
// (serverTimestamp). Foto sozinha vai com text "📷 Foto". Digitando e
// lido moram no próprio users/{uid}: typing={pair:ts} (<7 s) e
// read={pair:ts}. Sem listener no REST: polling de 3,5 s com a vista
// aberta, re-render só quando a assinatura (ids/at/visto) muda.
const pairId = (a: string, b: string): string => [a, b].sort().join("_");

function messageBtn(kind: SocialKind, opts: SocialOpts, uid: string, fromProfile = false): HTMLButtonElement {
  const btn = el("button", "rz-soc-mini rz-soc-focus", "Mensagem");
  btn.type = "button";
  btn.addEventListener("click", () => openChatView(kind, opts, uid, fromProfile));
  return btn;
}

function openChatView(kind: SocialKind, opts: SocialOpts, uid: string, fromProfile: boolean): void {
  if (openChat !== uid) { chatDraft = ""; chatReply = null; chatImgB64 = ""; }
  openChat = uid;
  chatKind = kind;
  chatFromProfile = fromProfile;
  if (!fromProfile) openProfile = "";
  void renderSocialPage(kind, opts);
}

function stopChatPolling(): void {
  chatToken++;
  if (chatTimer) { window.clearInterval(chatTimer); chatTimer = 0; }
}

/** Limpa meu "digitando" nesta conversa (best-effort, expira em 7 s). */
function clearTyping(pair: string): void {
  if (myUid) void clearOwnMapField(myUid, "typing", pair).catch(() => undefined);
}

function leaveChat(kind: SocialKind, opts: SocialOpts, pair: string): void {
  clearTyping(pair);
  stopChatPolling();
  openChat = "";
  chatReply = null;
  if (!chatFromProfile) openProfile = "";
  chatFromProfile = false;
  void renderSocialPage(kind, opts);
}

const fmtMsgTime = (ms: number): string => {
  if (!ms) return "";
  const d = new Date(ms);
  const hm = d.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
  return d.toDateString() === new Date().toDateString()
    ? hm
    : `${d.toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit" })} ${hm}`;
};

/**
 * Badge de não lidas na lista de amigos: por amigo aceito, últimas 30
 * mensagens só com from/at (select leve, sem foto base64) comparadas ao
 * meu read.{pair}. Cache de 30 s para a busca não refazer as queries.
 */
async function loadUnreadBadges(b: Bundle, mine: number): Promise<void> {
  if (Date.now() - unreadCacheAt < 30_000) return;
  const friends = [...b.users.keys()]
    .filter((u) => u !== b.me && linkState(b, u).state === "accepted")
    .slice(0, 16);
  if (!friends.length) return;
  unreadCacheAt = Date.now();
  try {
    const meDoc = await getDoc(`users/${b.me}`, ["read"]);
    if (mine !== seq) return;
    await Promise.all(friends.map(async (uid) => {
      const pair = pairId(b.me, uid);
      const readAt = mapTime(meDoc ?? undefined, "read", pair);
      try {
        const msgs = await runQuery("msgs", {
          parent: `friendships/${pair}`, orderField: "at", orderDir: "DESCENDING",
          limit: 30, select: ["from", "at"],
        });
        const n = msgs.filter((m) => sVal(m, "from") === uid && tVal(m, "at") > readAt).length;
        unreadCache.set(uid, n);
        if (mine !== seq) return;
        document.querySelectorAll<HTMLElement>(`[data-unread="${uid}"]`).forEach((badge) => {
          badge.textContent = n >= 30 ? "30+ novas" : `${n} ${n === 1 ? "nova" : "novas"}`;
          badge.hidden = n <= 0;
        });
      } catch { /* badge é enfeite: sem ele a lista continua certa */ }
    }));
  } catch { unreadCacheAt = 0; }
}

async function renderChat(kind: SocialKind, opts: SocialOpts, b: Bundle, other: string, mine: number): Promise<void> {
  const pair = pairId(b.me, other);
  const token = ++chatToken;
  const name = userName(b, other);
  $("social-title").textContent = "Mensagens";
  $("social-sub").textContent = `Conversa com ${name}`;

  const body = $("social-body");
  const wrap = el("div", "rz-soc-main rz-soc-chat-wrap");
  body.replaceChildren(wrap);

  const back = el("button", "rz-soc-mini rz-soc-focus", chatFromProfile ? "← Voltar ao perfil" : "← Voltar");
  back.type = "button";
  back.addEventListener("click", () => leaveChat(kind, opts, pair));

  const goProfile = () => {
    clearTyping(pair);
    stopChatPolling();
    openChat = "";
    chatFromProfile = false;
    openProfile = other;
    void renderSocialPage(kind, opts);
  };
  const head = el("section", "rz-soc-chat-head");
  const whoBtn = el("button", "rz-soc-who rz-soc-focus");
  whoBtn.type = "button";
  whoBtn.title = `Ver perfil de ${name}`;
  const statusEl = el("small", "rz-soc-chat-status", "…");
  whoBtn.append(el("b", "", name), statusEl);
  whoBtn.addEventListener("click", goProfile);
  head.append(avatarBtn(b, other, name, goProfile), whoBtn, el("span", "rz-soc-badge on", "Amigo"));

  const list = el("div", "rz-soc-chat-list");
  list.setAttribute("role", "log");
  list.setAttribute("aria-label", `Mensagens da conversa com ${name}`);
  list.append(el("p", "rz-soc-empty", "Carregando mensagens…"));
  const newPill = el("button", "rz-soc-chat-newpill rz-soc-focus", "Novas mensagens ↓");
  newPill.type = "button";
  newPill.hidden = true;

  // --- estado da conversa ---
  let msgs: Doc[] = [];
  let otherRead = 0;
  let lastSig = "";
  let lastReadMarked = 0;
  let sending = false;
  let pollBusy = false;
  let typingActive = false;
  let lastTypingSent = 0;
  let statusTimer = 0;

  const nearBottom = (): boolean =>
    list.scrollHeight - list.scrollTop - list.clientHeight < 140;
  const scrollBottom = (): void => { list.scrollTop = list.scrollHeight; newPill.hidden = true; };
  newPill.addEventListener("click", scrollBottom);
  list.addEventListener("scroll", () => { if (nearBottom()) newPill.hidden = true; });

  const updateStatus = (): void => {
    const u = b.users.get(other);
    const typingAt = mapTime(u, "typing", pair);
    const typing = typingAt > 0 && Date.now() - typingAt < 7_000;
    const playing = playingOf(u);
    statusEl.textContent = typing ? "digitando…"
      : playing ? `jogando ${playing}`
      : isOnline(u) ? "online agora"
      : tVal(u ?? { id: other, f: {} }, "seen") ? `visto ${ago(tVal(u!, "seen"))}` : "offline";
    statusEl.className = `rz-soc-chat-status${typing ? " typing" : isOnline(u) ? " rz-soc-online" : ""}`;
    // "digitando…" some sozinho ao vencer os 7 s, sem esperar o polling.
    if (statusTimer) window.clearTimeout(statusTimer);
    if (typing) {
      statusTimer = window.setTimeout(() => {
        if (token === chatToken) updateStatus();
      }, Math.max(200, 7_100 - (Date.now() - typingAt)));
    }
  };

  const lastMineIdx = (): number => {
    for (let i = msgs.length - 1; i >= 0; i--) if (sVal(msgs[i], "from") === b.me) return i;
    return -1;
  };
  const signature = (arr: Doc[]): string => {
    let lastMineAt = 0;
    for (const m of arr) if (sVal(m, "from") === b.me) lastMineAt = Math.max(lastMineAt, tVal(m, "at"));
    const seen = lastMineAt > 0 && otherRead >= lastMineAt ? "1" : "0";
    return arr.map((m) => `${m.id}:${tVal(m, "at")}`).join("|") + "#" + seen;
  };

  const paint = (mode: "bottom" | "auto", wasNear: boolean, grew: boolean): void => {
    list.replaceChildren();
    if (!msgs.length) {
      list.append(el("p", "rz-soc-empty", `Nenhuma mensagem ainda. Manda a primeira para ${name}!`));
      return;
    }
    const seenIdx = lastMineIdx();
    msgs.forEach((m, idx) => {
      const fromMe = sVal(m, "from") === b.me;
      const row = el("div", `rz-soc-chat-row${fromMe ? " mine" : ""}`);
      const bubble = el("div", "rz-soc-chat-bubble");
      const replyText = sVal(m, "replyText");
      if (replyText) {
        const quote = el("div", "rz-soc-chat-quote");
        quote.append(el("b", "", sVal(m, "replyName") || "Mensagem"), el("p", "", replyText));
        bubble.append(quote);
      }
      const src = imgSrc(sVal(m, "img"));
      if (src) {
        const img = el("img", "rz-soc-chat-img");
        img.src = src;
        img.alt = fromMe ? "Foto que você enviou" : `Foto de ${name}`;
        img.loading = "lazy";
        img.addEventListener("error", () => img.remove());
        img.addEventListener("load", () => { if (mode === "bottom" || wasNear) scrollBottom(); });
        bubble.append(img);
      }
      const text = sVal(m, "text");
      if (text && !(src && text === "📷 Foto")) bubble.append(el("p", "rz-soc-chat-text", text));
      const meta = el("div", "rz-soc-chat-meta");
      meta.append(el("span", "", fmtMsgTime(tVal(m, "at"))));
      if (idx === seenIdx) {
        const seen = otherRead >= tVal(m, "at") && tVal(m, "at") > 0;
        meta.append(el("span", `rz-soc-chat-seen${seen ? " on" : ""}`, seen ? "✓✓ visto" : "✓ enviado"));
      }
      const replyBtn = el("button", "rz-soc-chat-replybtn rz-soc-focus", "Responder");
      replyBtn.type = "button";
      replyBtn.setAttribute("aria-label", `Responder à mensagem de ${fromMe ? "você" : name}`);
      replyBtn.addEventListener("click", () => {
        chatReply = {
          name: fromMe ? authorName(opts, b) : name,
          text: (text || "📷 Foto").slice(0, 120),
        };
        refreshReply();
        input.focus();
      });
      meta.append(replyBtn);
      bubble.append(meta);
      row.append(bubble);
      list.append(row);
    });
    if (mode === "bottom" || wasNear) scrollBottom();
    else if (grew) newPill.hidden = false; // lendo o histórico: não puxa a tela
  };

  const markReadIfNeeded = (): void => {
    let newestOther = 0;
    for (const m of msgs) if (sVal(m, "from") === other) newestOther = Math.max(newestOther, tVal(m, "at"));
    if (newestOther > lastReadMarked) {
      lastReadMarked = newestOther;
      unreadCache.set(other, 0);
      void setOwnMapTime(b.me, "read", pair).catch(() => { lastReadMarked = 0; });
    }
  };

  const fetchChat = async (first = false): Promise<void> => {
    const [freshDesc, otherDoc] = await Promise.all([
      runQuery("msgs", {
        parent: `friendships/${pair}`, orderField: "at", orderDir: "DESCENDING", limit: 100,
      }),
      getDoc(`users/${other}`, ["name", "color", "seen", "playingGame", "playingAt", "typing", "read"]),
    ]);
    if (token !== chatToken || mine !== seq) return;
    if (otherDoc) {
      const old = b.users.get(other);
      b.users.set(other, { id: other, f: { ...(old?.f ?? {}), ...otherDoc.f } });
      otherRead = mapTime(otherDoc, "read", pair);
    }
    updateStatus();
    const fresh = [...freshDesc].reverse(); // desc do servidor -> cronológica
    // Mensagem minha recém-enviada que o polling ainda não viu não some.
    const freshIds = new Set(fresh.map((m) => m.id));
    const extras = msgs.filter((m) => !freshIds.has(m.id) && sVal(m, "from") === b.me);
    const combined = [...fresh, ...extras].sort((x, y) => tVal(x, "at") - tVal(y, "at"));
    const sig = signature(combined);
    if (sig !== lastSig) {
      const wasNear = nearBottom();
      const grew = combined.length > msgs.length;
      msgs = combined;
      lastSig = sig;
      paint(first ? "bottom" : "auto", wasNear, grew);
    } else if (first) {
      paint("bottom", true, false);
    }
    markReadIfNeeded();
  };

  const startPolling = (): void => {
    if (chatTimer) return;
    chatTimer = window.setInterval(() => {
      if (token !== chatToken) return;
      if ($("page-social").hidden) { // saiu da página: para e limpa o digitando
        stopChatPolling();
        clearTyping(pair);
        return;
      }
      if (pollBusy) return;
      pollBusy = true;
      void fetchChat().catch(() => undefined).finally(() => { pollBusy = false; });
    }, 3_500);
  };

  // --- composer: texto, foto (mesmo redimensionamento do post) e citação ---
  const composer = el("section", "rz-soc-chat-composer");
  const replyBar = el("div", "rz-soc-chat-replybar");
  replyBar.hidden = true;
  const replyTx = el("span", "rz-soc-chat-replytx");
  const replyCancel = el("button", "rz-soc-chat-replycancel rz-soc-focus", "×");
  replyCancel.type = "button";
  replyCancel.setAttribute("aria-label", "Cancelar resposta citada");
  replyBar.append(replyTx, replyCancel);
  const refreshReply = (): void => {
    replyBar.hidden = !chatReply;
    if (chatReply) replyTx.textContent = `Respondendo a ${chatReply.name}: ${chatReply.text}`;
  };
  replyCancel.addEventListener("click", () => { chatReply = null; refreshReply(); input.focus(); });

  const preview = el("div", "rz-soc-composer-preview");
  preview.hidden = true;
  const previewImg = el("img", "rz-soc-chat-img");
  previewImg.alt = "Foto escolhida para enviar";
  const removePhoto = el("button", "rz-soc-mini rz-soc-focus", "Remover foto");
  removePhoto.type = "button";
  preview.append(previewImg, removePhoto);

  const err = el("p", "rz-soc-err");
  err.hidden = true;
  err.setAttribute("role", "alert");

  const row = el("div", "rz-soc-chat-rowinput");
  const photoBtn = el("button", "rz-soc-act rz-soc-photo-btn rz-soc-focus", "🖼 Foto");
  photoBtn.type = "button";
  const file = el("input");
  file.type = "file";
  file.accept = "image/*";
  file.hidden = true;
  file.setAttribute("aria-label", "Escolher foto para enviar");
  const input = el("textarea", "rz-soc-chat-input");
  input.maxLength = 1000;
  input.rows = 2;
  input.value = chatDraft;
  input.placeholder = `Mensagem para ${name}…`;
  input.setAttribute("aria-label", `Mensagem para ${name}`);
  const counter = el("span", "rz-soc-counter", `${chatDraft.length}/1000`);
  const send = el("button", "rz-soc-mini rz-soc-focus", "Enviar");
  send.type = "button";
  row.append(photoBtn, file, input, counter, send);
  composer.append(replyBar, preview, err, row);

  const refreshComposer = (): void => {
    counter.textContent = `${chatDraft.length}/1000`;
    send.disabled = sending || (!chatDraft.trim() && !chatImgB64);
    photoBtn.disabled = sending;
    removePhoto.disabled = sending;
    preview.hidden = !chatImgB64;
    if (chatImgB64) previewImg.src = `data:image/jpeg;base64,${chatImgB64}`;
  };
  const showErr = (msg: string): void => { err.textContent = msg; err.hidden = !msg; };

  input.addEventListener("input", () => {
    chatDraft = input.value;
    refreshComposer();
    if (chatDraft.trim()) {
      // "digitando…" com throttle: renova a cada 3 s (vale por 7 s).
      if (Date.now() - lastTypingSent > 3_000) {
        lastTypingSent = Date.now();
        typingActive = true;
        void setOwnMapTime(b.me, "typing", pair).catch(() => undefined);
      }
    } else if (typingActive) {
      typingActive = false;
      clearTyping(pair);
    }
  });
  photoBtn.addEventListener("click", () => file.click());
  removePhoto.addEventListener("click", () => {
    chatImgB64 = "";
    file.value = "";
    previewImg.removeAttribute("src");
    refreshComposer();
    input.focus();
  });
  file.addEventListener("change", async () => {
    const chosen = file.files?.[0];
    file.value = "";
    if (!chosen) return;
    showErr("");
    photoBtn.disabled = true;
    photoBtn.textContent = "Preparando foto…";
    try {
      const prepared = await fileToPostImage(chosen); // 1024px/JPEG/base64 <= 700k, igual ao post
      if (openChat === other) chatImgB64 = prepared; // saiu da conversa: descarta
    } catch (e) {
      showErr(e instanceof Error ? e.message : "Não foi possível usar essa foto.");
    } finally {
      photoBtn.textContent = "🖼 Foto";
      refreshComposer();
      input.focus();
    }
  });

  const submit = async (): Promise<void> => {
    const sentDraft = chatDraft;
    const sentImg = chatImgB64;
    const sentReply = chatReply;
    const text = chatDraft.trim().slice(0, 1000);
    if (sending || (!text && !chatImgB64)) return;
    sending = true;
    showErr("");
    send.textContent = "Enviando…";
    refreshComposer();
    try {
      const uid = await ensureAuth();
      if (uid !== b.me)
        throw new SocialError("auth", "A sessão da comunidade mudou. Volte e abra a conversa de novo.");
      const fields: Record<string, FsValue> = {
        from: { stringValue: uid },
        text: { stringValue: text || "📷 Foto" }, // foto sozinha, igual ao mobile
      };
      if (chatImgB64) fields.img = { stringValue: chatImgB64 };
      if (chatReply) {
        fields.replyName = { stringValue: chatReply.name.slice(0, 60) };
        fields.replyText = { stringValue: chatReply.text.slice(0, 120) };
      }
      const doc = await createDoc(`friendships/${pair}/msgs/${randomDocId()}`, fields);
      // Limpa só o que foi enviado (refresh/troca de conversa no meio do
      // envio não pode apagar rascunho novo nem deixar o enviado p/ duplicar).
      if (chatDraft === sentDraft) { chatDraft = ""; input.value = ""; }
      if (chatImgB64 === sentImg) { chatImgB64 = ""; previewImg.removeAttribute("src"); }
      if (chatReply === sentReply) { chatReply = null; refreshReply(); }
      if (token === chatToken) {
        msgs = [...msgs, doc].sort((x, y) => tVal(x, "at") - tVal(y, "at"));
        lastSig = signature(msgs);
        paint("bottom", true, true);
      }
      if (typingActive) { typingActive = false; clearTyping(pair); }
    } catch (e) {
      // Rascunho, foto e citação ficam para tentar de novo.
      showErr(e instanceof SocialError ? e.message : "Não foi possível enviar. Tente de novo.");
    } finally {
      sending = false;
      send.textContent = "Enviar";
      refreshComposer();
      if (token === chatToken) input.focus();
    }
  };
  send.addEventListener("click", () => void submit());
  input.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && !ev.shiftKey) { ev.preventDefault(); void submit(); }
  });

  wrap.append(back, head, list, newPill, composer);
  refreshReply();
  refreshComposer();
  updateStatus();
  input.focus();

  try {
    await fetchChat(true);
    if (token !== chatToken) return;
    startPolling();
  } catch (e) {
    if (token !== chatToken) return;
    list.replaceChildren();
    const card = el("div", "rz-soc-state");
    card.append(el("h3", "", "Não foi possível abrir a conversa"),
      el("p", "", e instanceof SocialError ? e.message : "Algo deu errado ao carregar as mensagens."));
    const retry = el("button", "rz-prof-btn primary rz-soc-focus", "Tentar de novo");
    retry.type = "button";
    retry.addEventListener("click", () => {
      list.replaceChildren(el("p", "rz-soc-empty", "Carregando mensagens…"));
      void fetchChat(true).then(startPolling).catch(() => {
        list.replaceChildren(el("p", "rz-soc-empty", "Ainda não deu. Confira a conexão e tente de novo."));
      });
    });
    card.append(retry);
    list.append(card);
  }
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
  if (uid !== b.me && linkState(b, uid).state === "accepted")
    idRow.append(messageBtn(kind, opts, uid, true));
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
