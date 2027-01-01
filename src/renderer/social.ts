// =====================================================================
// Comunidade / Amigos — Firebase do app mobile (Lunar-ui).
// Parte 1 da comunidade completa: publicar post (texto e foto) e comentar.
// Parte 2: chat entre amigos (friendships/{pair}/msgs, igual ao mobile:
// digitando/lido nos mapas typing/read do próprio users/{uid}, presença
// seen renovada a cada 2 min). Feed/perfis/amigos já existiam.
// Parte 3: chamada de voz entre amigos (calls/{pair}, mesmo protocolo do
// mobile: offer/answer SDP completos sem trickle ICE, só STUN, sem TURN;
// atender = status accepted + answer, recusar/desligar = apagar o doc).
// Parte 4: vincular PC <-> celular por email/senha, o mesmo mecanismo do
// mobile (account_form.dart): criar conta estando anônimo vincula o email
// à conta atual e preserva o uid (accounts:update, equivalente REST do
// linkWithCredential); entrar com a conta do celular troca o uid e traz
// perfil/amigos/posts de lá (signInWithPassword), sem mesclar a conta
// anônima deste PC. Bônus: reações no chat (users/{uid}.reactions).
//
// Como o mobile acessa (lib/session.dart + firestore.rules do Lunar-ui):
//   * Projeto "ryzen-app-9647a", entrada ANÔNIMA (signInAnonymously) e
//     conta email/senha opcional para a Comunidade (AccountGate no app).
//   * Regras: nada é público — toda leitura exige request.auth != null.
//     posts/users/comments: qualquer autenticado lê. friendships: só os
//     dois participantes. chats: dono ou suporte. Por isso o desktop
//     entra do mesmo jeito que o celular: conta anônima via Identity
//     Toolkit REST, e lê o Firestore via REST, sem SDK pesado e sem
//     enfraquecer regra nenhuma.
//   * O refresh token fica no cofre do sistema (safeStorage, pela ponte
//     do Electron); o idToken vive só em memória. A senha do vínculo é
//     digitada no diálogo da conta, vai direto ao Identity Toolkit e
//     nunca é salva nem registrada em log. O login NVIDIA não é tocado.
//   * Atenção honesta: sem vínculo, a conta anônima do PC é um uid NOVO
//     (amigos do celular não vêm junto). Vincular um email aqui preserva
//     este uid; entrar com a conta do celular troca para o uid de lá e a
//     conta anônima deste PC fica para trás, sem mescla. Não há código
//     de pareamento no mobile nem aqui.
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
  constructor(public kind: "config" | "auth" | "permission" | "network" | "other", message: string,
    public status = 0, public code = "") { super(message); }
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
// Estado real da conta (accounts:lookup): vinculada = tem email; anônima =
// sem email. known=false quando o lookup ainda não rodou ou falhou — a tela
// diz isso honestamente em vez de chutar, e o feed não quebra por isso.
interface AccountState { uid: string; email: string; linked: boolean; known: boolean; at: number }
let accountState: AccountState | null = null;
let authGen = 0; // sobe a cada troca de conta: invalida polling/fetch do uid antigo

/** Email parcial para a tela (a***@dominio): nunca o email inteiro no card. */
const maskEmail = (email: string): string => {
  const at = email.indexOf("@");
  if (at < 1) return email ? "•••" : "";
  return `${email[0]}***${email.slice(at)}`;
};

async function httpJson(url: string, method: string, body?: unknown, form?: string,
  sendAuth = true): Promise<any> {
  const b = bridge();
  if (!b) throw new SocialError("other", "A ponte do aplicativo não está disponível aqui.");
  let res: { status: number; body: string };
  try {
    res = await b.http({
      url, method, timeoutMs: 20000,
      headers: {
        "Content-Type": form !== undefined ? "application/x-www-form-urlencoded" : "application/json",
        ...(sendAuth && idToken ? { Authorization: `Bearer ${idToken}` } : {}),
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
  // Erros do Identity Toolkit (vínculo email/senha), traduzidos sem
  // expor detalhe interno nem a senha (que nunca entra em mensagem/log).
  const identityErrors: [RegExp, string][] = [
    [/EMAIL_EXISTS/, "Esse email já tem conta. Se a conta é sua (a do celular), use “Entrar com minha conta do celular” com a mesma senha."],
    [/INVALID_LOGIN_CREDENTIALS|INVALID_PASSWORD|EMAIL_NOT_FOUND/, "Email ou senha não conferem. Confira os dois e tente de novo — ou use “Esqueci a senha”."],
    [/TOO_MANY_ATTEMPTS_TRY_LATER/, "Muitas tentativas seguidas. Espere alguns minutos e tente de novo."],
    [/WEAK_PASSWORD/, "Senha fraca demais: use pelo menos 6 caracteres."],
    [/INVALID_EMAIL/, "Esse email não parece válido. Confira e tente de novo."],
    [/USER_DISABLED/, "Esta conta foi desativada no Firebase. Fale com o suporte do RYZEN."],
    [/CREDENTIAL_TOO_OLD_LOGIN_AGAIN|TOKEN_EXPIRED|USER_NOT_FOUND/, "A sessão deste PC expirou. Feche e abra a Comunidade e tente vincular de novo."],
    [/PASSWORD_LOGIN_DISABLED/, "O login com email/senha está desligado no Firebase. Ligue em Authentication → Sign-in method → Email/Password."],
  ];
  for (const [re, text] of identityErrors)
    if (re.test(msg)) throw new SocialError("auth", text, res.status, msg);
  if (/API_KEY|API key/i.test(msg))
    throw new SocialError("config", "A chave pública do Firebase foi recusada (inválida ou restrita a outro app). Confira a apiKey do projeto.", res.status);
  if (/OPERATION_NOT_ALLOWED|ADMIN_ONLY_OPERATION/i.test(msg))
    throw new SocialError("config", "O login anônimo está desligado no Firebase. Ligue em Authentication → Sign-in method → Anonymous.", res.status);
  if (res.status === 401 || /UNAUTHENTICATED/i.test(msg))
    throw new SocialError("auth", "A sessão da comunidade expirou. Tente de novo.", res.status);
  if (res.status === 403 || /PERMISSION_DENIED/i.test(msg))
    throw new SocialError("permission", "O Firebase recusou a operação (permissão). As regras do Firestore podem ter mudado.", res.status);
  throw new SocialError("other", `O Firebase respondeu com erro (${res.status}). Tente de novo em instantes.`, res.status);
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
        if (accountState && accountState.uid !== myUid) accountState = null;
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
  accountState = null; // conta anônima nova: estado ainda não consultado
  idTokenUntil = Date.now() + Math.max(60, Number(r.expiresIn) || 3600) * 1000 - 60_000;
  if (!idToken || !myUid) throw new SocialError("auth", "Não foi possível entrar na comunidade. Tente de novo.");
  if (r.refreshToken) await saveRefresh(String(r.refreshToken), myUid);
  return myUid;
}

// ---------- conta email/senha: vínculo PC <-> celular (parte 4) ----------
// Mesmo mecanismo do mobile (account_form.dart), via Identity Toolkit REST:
//   * criar conta estando anônimo = accounts:update com o idToken atual +
//     email/senha (equivalente ao linkWithCredential): preserva o uid, e
//     amigos/posts/perfil deste PC continuam sendo os mesmos;
//   * entrar com a conta do celular = accounts:signInWithPassword: troca
//     para o uid de lá (perfil/amigos/posts do celular), sem mesclar a
//     conta anônima deste PC, que fica para trás;
//   * esqueci a senha = accounts:sendOobCode PASSWORD_RESET;
//   * estado real = accounts:lookup (email/providerUserInfo).
// A senha só existe no campo do diálogo e no corpo desta chamada: nunca é
// salva, nunca vai para log, e o campo é limpo ao fechar/enviar.
const identityUrl = (op: string): string =>
  `https://identitytoolkit.googleapis.com/v1/accounts:${op}?key=${FIREBASE_API_KEY}`;

/** Consulta (com cache por uid) se a conta atual é anônima ou vinculada. */
async function fetchAccountState(force = false): Promise<AccountState> {
  const uid = await ensureAuth();
  if (!force && accountState?.uid === uid && accountState.known
    && Date.now() - accountState.at < 5 * 60_000) return accountState;
  const gen = authGen;
  try {
    const r = await httpJson(identityUrl("lookup"), "POST", { idToken }, undefined, false);
    const user = Array.isArray(r?.users) ? r.users[0] : null;
    const email = String(user?.email ?? "").trim();
    const providers = Array.isArray(user?.providerUserInfo)
      ? user.providerUserInfo.map((p: any) => String(p?.providerId ?? "")) : [];
    if (gen === authGen && myUid === uid)
      accountState = { uid, email, linked: !!email || providers.includes("password"),
        known: true, at: Date.now() };
  } catch {
    // Lookup falhou (rede/token): estado honestamente desconhecido,
    // sem quebrar feed/chat/chamada. Tenta de novo na próxima abertura.
    if (gen === authGen && myUid === uid && accountState?.uid !== uid)
      accountState = { uid, email: "", linked: false, known: false, at: Date.now() };
  }
  return accountState ?? { uid, email: "", linked: false, known: false, at: Date.now() };
}

/** Resumo curto e real da conta, para Configurações e perfil próprio. */
export function socialAccountSummary(): string {
  if (!socialConfigured())
    return "Aguardando a chave pública do Firebase: Comunidade e Amigos mostram o estado, sem dados inventados";
  const st = accountState;
  if (st?.known && st.linked)
    return `Conta vinculada${st.email ? ` (${maskEmail(st.email)})` : ""}: a mesma conta no PC e no celular — amigos, posts e perfil juntos`;
  if (st?.known)
    return "Conta só neste PC (anônima): vincule um email ou entre com a conta do celular para juntar amigos e posts";
  if (myUid) return "Conta social neste PC: vínculo ainda não confirmado — abra a conta para ver";
  return "Comunidade e Amigos usam a conta social do RYZEN: abra para ver ou vincular com o celular";
}

/**
 * Atualiza o resumo sem criar conta de quem nunca abriu a Comunidade:
 * só autentica se já existe conta salva no cofre (ou sessão aberta).
 */
export async function refreshSocialAccountState(): Promise<string> {
  if (!socialConfigured()) return socialAccountSummary();
  try {
    if (!myUid) {
      const raw = (await bridge()?.secureGet({ key: VAULT_KEY }))?.value;
      if (!raw) return socialAccountSummary(); // nenhuma conta neste PC ainda
    }
    await fetchAccountState();
  } catch { /* resumo continua honesto com o que já se sabe */ }
  return socialAccountSummary();
}

/** Aplica tokens novos (vínculo ou troca) e guarda o refresh no cofre. */
async function applySession(r: any, fallbackEmail = ""): Promise<string> {
  const uid = String(r?.localId ?? "");
  const token = String(r?.idToken ?? "");
  if (!uid || !token)
    throw new SocialError("auth", "O Firebase não devolveu a sessão. Tente de novo.");
  idToken = token;
  myUid = uid;
  idTokenUntil = Date.now() + Math.max(60, Number(r?.expiresIn) || 3600) * 1000 - 60_000;
  if (r?.refreshToken) await saveRefresh(String(r.refreshToken), uid);
  const email = String(r?.email ?? fallbackEmail).trim();
  accountState = { uid, email, linked: !!email, known: !!email, at: Date.now() };
  return uid;
}

/**
 * Criar conta com email estando anônimo: vincula à conta ATUAL e
 * preserva o uid (amigos/posts/perfil deste PC continuam). Depois, no
 * celular, é só entrar com o mesmo email/senha.
 */
async function linkEmailAccount(email: string, password: string): Promise<void> {
  const before = await ensureAuth();
  // Nunca troca o email de uma conta já vinculada por engano: se o estado
  // não confirmar que é anônima, para e pede para tentar de novo.
  const state = await fetchAccountState(true);
  if (state.linked)
    throw new SocialError("other",
      "Esta conta já está vinculada a um email. Para usar outra conta, use “Entrar com outra conta”.");
  if (!state.known)
    throw new SocialError("network",
      "Não deu para confirmar o estado da conta agora, então nada foi alterado. Confira a conexão e tente de novo.");
  const r = await httpJson(identityUrl("update"), "POST",
    { idToken, email, password, returnSecureToken: true }, undefined, false);
  const uid = await applySession(r, email);
  if (uid !== before) { // não deveria acontecer no vínculo; trata como troca
    resetSocialCaches();
  }
  await fetchAccountState(true).catch(() => undefined);
}

/**
 * Entrar com a conta do celular: troca o uid. Antes de trocar, encerra o
 * que é do uid antigo (chat/digitando/polling) e limpa caches, para nada
 * da conta anônima vazar para a conta nova (nem sid de chamada recusada,
 * nem badge, nem foto, nem bundle). Chamada ativa bloqueia a troca.
 */
async function signInEmailAccount(email: string, password: string): Promise<void> {
  if (callState && !callState.ended)
    throw new SocialError("other",
      "Você está em uma chamada de voz. Encerre a chamada antes de trocar de conta.");
  const r = await httpJson(identityUrl("signInWithPassword"), "POST",
    { email, password, returnSecureToken: true }, undefined, false);
  const newUid = String(r?.localId ?? "");
  if (!newUid || !r?.idToken)
    throw new SocialError("auth", "O Firebase não devolveu a sessão. Tente de novo.");
  if (newUid === myUid) { // já é esta conta: só renova a sessão
    await applySession(r, email);
    await fetchAccountState(true).catch(() => undefined);
    return;
  }
  // Limpa o digitando do uid antigo enquanto o token antigo ainda vale.
  if (myUid && openChat) {
    try { await clearOwnMapField(myUid, "typing", pairId(myUid, openChat)); }
    catch { /* expira sozinho em 7 s */ }
  }
  authGen++; // polling/fetch em voo do uid antigo não pinta mais nada
  resetSocialCaches();
  await applySession(r, email);
  await fetchAccountState(true).catch(() => undefined);
}

/** Zera tudo que pertence ao uid anterior (troca de conta). */
function resetSocialCaches(): void {
  stopChatPolling();
  seq++; // renders em voo da conta antiga não pintam por cima
  bundle = null;
  photoCache.clear();
  unreadCache.clear();
  unreadCacheAt = 0;
  handledCallSids.clear();
  pendingCallDeletes.clear();
  profileSynced = false; // loadBundle só preenche campo vazio (ver lá)
  lastSeenTouch = 0;
  openChat = "";
  openProfile = "";
  chatFromProfile = false;
  chatDraft = "";
  chatReply = null;
  chatImgB64 = "";
  query = "";
  tab = "recent";
}

/** Esqueci a senha: email de redefinição do Firebase (mesmo do mobile). */
async function sendPasswordReset(email: string): Promise<void> {
  try {
    await httpJson(identityUrl("sendOobCode"), "POST",
      { requestType: "PASSWORD_RESET", email }, undefined, false);
  } catch (e) {
    // Não confirma nem nega se o email tem conta (anti-enumeração):
    // a tela mostra a mesma confirmação genérica nos dois casos.
    if (e instanceof SocialError && /EMAIL_NOT_FOUND|INVALID_LOGIN_CREDENTIALS/.test(e.code))
      return;
    throw e;
  }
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
    if (e instanceof SocialError && e.status === 404) return null; // documento não existe
    throw e;
  }
}

async function patchDoc(path: string, fields: Record<string, FsValue>, mask: string[], extra = ""): Promise<void> {
  const qs = mask.map((m) => `updateMask.fieldPaths=${encodeURIComponent(m)}`).join("&") + extra;
  await httpJson(`${FS_BASE}/${path}?${qs}`, "PATCH", { fields });
}
const strArr = (xs: string[]): FsValue => ({ arrayValue: { values: xs.map((x) => ({ stringValue: x })) } });

/** Apaga um documento (recusar/desligar chamada no mobile = delete). 404 é sucesso: já não existe. */
async function deleteDoc(path: string): Promise<void> {
  try {
    await httpJson(`${FS_BASE}/${path}`, "DELETE");
  } catch (e) {
    if (e instanceof SocialError && e.status === 404) return;
    throw e;
  }
}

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
const clearOwnMapField = (me: string, field: "typing" | "read" | "reactions", key: string): Promise<void> =>
  commitOwnUpdate(me, [`${field}.${key}`], []);

/** Escrita pontual de valor no próprio users/{me} (ex.: reactions.{msgId}). */
async function commitOwnField(me: string, path: string, value: FsValue): Promise<void> {
  const [head, ...rest] = path.split(".");
  let fields: Record<string, FsValue> = { [rest[rest.length - 1]]: value };
  for (let i = rest.length - 2; i >= 0; i--)
    fields = { [rest[i]]: { mapValue: { fields } } };
  await httpJson(`${FS_BASE}:commit`, "POST", {
    writes: [{
      update: { name: `${FS_DOC_PREFIX}/users/${me}`, fields: { [head]: { mapValue: { fields } } } },
      updateMask: { fieldPaths: [path] },
    }],
  });
}

/** Valor timestamp dentro de um mapa do documento (read/typing do mobile). */
const mapTime = (d: Doc | undefined, field: string, key: string): number => {
  const t = d?.f[field]?.mapValue?.fields?.[key]?.timestampValue;
  const ms = t ? Date.parse(t) : NaN;
  return Number.isFinite(ms) ? ms : 0;
};

/** Reações do chat: users/{uid}.reactions = { msgId: emoji } (parte 4).
 *  Cada um grava só no próprio doc; a do amigo vem na leitura que o chat
 *  já faz para typing/read. Emojis fora da lista são ignorados na tela. */
const REACTION_EMOJIS = ["❤️", "😂", "😮", "👍", "😢", "🔥"];
const reactionsOf = (d: Doc | null | undefined): Map<string, string> => {
  const out = new Map<string, string>();
  const fields = d?.f.reactions?.mapValue?.fields ?? {};
  for (const [msgId, v] of Object.entries(fields)) {
    const emoji = v.stringValue ?? "";
    if (emoji && REACTION_EMOJIS.includes(emoji)) out.set(msgId, emoji);
  }
  return out;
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
    if (uid !== before || uid !== myUid) return; // conta trocou: não marca presença no uid novo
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
  if (!force && bundle && bundle.me === myUid && Date.now() - bundle.at < 60_000) return bundle;
  const gen = authGen;
  const me = await ensureAuth();
  // Estado da conta (anônima/vinculada) em paralelo: se o lookup falhar,
  // fica "desconhecido" e o feed carrega do mesmo jeito.
  void fetchAccountState().catch(() => undefined);
  const syncProfile = !profileSynced;
  if (syncProfile) profileSynced = true;
  const [posts, users, links, myDoc] = await Promise.all([
    runQuery("posts", { orderField: "at", limit: 30 }),
    listUsers(),
    runQuery("friendships", { whereField: "users", whereOp: "ARRAY_CONTAINS", whereValue: me, limit: 100 }),
    // Perfil próprio direto (não depende da lista de 100): é ele que diz
    // se name/color já existem — ex.: conta do celular recém-vinculada.
    syncProfile ? getDoc(`users/${me}`, ["name", "color"]).catch(() => undefined)
      : Promise.resolve(undefined),
  ]);
  if (gen !== authGen || me !== myUid)
    throw new SocialError("auth", "A conta da comunidade trocou. Abra a tela de novo.");
  if (syncProfile) {
    if (myDoc === undefined) {
      profileSynced = false; // não deu para ler: não arrisca sobrescrever
    } else {
      lastSeenTouch = Date.now(); // o patch abaixo já grava o seen
      // Só preenche o que falta: perfil que já existe (celular) mantém
      // nome/cor/foto/banner — o nick NVIDIA e a cor local NÃO passam
      // por cima. Conta nova neste PC ganha nome/cor locais uma vez.
      const fields: Record<string, FsValue> = {
        seen: { timestampValue: new Date().toISOString() },
      };
      const mask = ["seen"];
      if (!myDoc || !sVal(myDoc, "name").trim()) {
        fields.name = { stringValue: opts.displayName.slice(0, 60) || "Jogador" };
        mask.push("name");
      }
      if (!myDoc || myDoc.f.color === undefined) {
        fields.color = { integerValue: String(Math.min(5, Math.max(0, opts.colorIndex))) };
        mask.push("color");
      }
      void patchDoc(`users/${me}`, fields, mask)
        .catch(() => { if (me === myUid) profileSynced = false; });
    }
  }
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
let lastSocialOpts: SocialOpts | null = null; // toast/nome p/ a chamada fora da página social
let lastSocialKind: SocialKind = "community"; // p/ recarregar a página após vincular/trocar
let unreadCacheAt = 0;

export async function renderSocialPage(kind: SocialKind, opts: SocialOpts, force = false): Promise<void> {
  lastSocialOpts = opts;
  lastSocialKind = kind;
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
    startSocialCalls(); // escuta chamadas recebidas (só depois da 1ª autenticação)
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

function identityNote(opts: SocialOpts, b: Bundle): HTMLElement {
  const note = el("div", "rz-soc-note");
  const online = [...b.users.values()].filter((u) => u.id !== b.me && isOnline(u)).length;
  const st = accountState?.uid === b.me ? accountState : null;
  const tail = (sessionOnly
      ? " Neste aparelho o cofre seguro não está disponível, então a conta vale só nesta sessão." : "")
    + (online ? ` Agora há ${online} ${online === 1 ? "pessoa online" : "pessoas online"} na comunidade.` : "");
  let title: string, text: string, btnLabel: string;
  if (st?.known && st.linked) {
    title = "Conta vinculada ao celular";
    text = `Você está na mesma conta do celular${st.email ? ` (${maskEmail(st.email)})` : ""}: ` +
      "amigos, posts, chats e perfil são os mesmos nos dois aparelhos. O login NVIDIA continua separado." + tail;
    btnLabel = "Conta e vínculo";
  } else if (st?.known) {
    title = "Conta só neste PC";
    text = "Você entra como no celular (conta anônima do Firebase, sem tocar no login NVIDIA), " +
      "mas neste PC ela é um perfil social novo: o feed e os perfis são os reais, e os amigos do seu " +
      "celular ainda não vêm junto. Vincule um email ou entre com a conta do celular para juntar tudo." + tail;
    btnLabel = "Vincular com o celular";
  } else {
    title = "Conta da comunidade neste PC";
    text = "Não deu para confirmar agora se esta conta já está vinculada a um email. " +
      "Abra a conta para ver o estado real e vincular com o celular se precisar." + tail;
    btnLabel = "Ver minha conta";
  }
  const btn = el("button", "rz-soc-mini rz-soc-focus", btnLabel);
  btn.type = "button";
  btn.addEventListener("click", () => openSocialAccount(opts));
  note.append(el("b", "", title), el("p", "", text), btn);
  return note;
}

// ---------- diálogo da conta social: vincular PC <-> celular ----------
// Um diálogo só, aberto da nota da Comunidade/Amigos, da seção do perfil
// próprio e de Configurações → Conta. Visual RYZEN/console com accent,
// foco com anel (rz-soc-focus), Esc fecha. A senha vive só no campo:
// limpa ao trocar de modo, ao enviar e ao fechar; nunca é salva/logada.
export function openSocialAccount(opts: SocialOpts, onChanged?: () => void): void {
  document.getElementById("rz-soc-account-overlay")?.remove();
  lastSocialOpts = opts;
  const overlay = el("div", "rz-soc-account-overlay");
  overlay.id = "rz-soc-account-overlay";
  const card = el("section", "rz-soc-account-card");
  card.setAttribute("role", "dialog");
  card.setAttribute("aria-modal", "true");
  card.setAttribute("aria-label", "Conta da comunidade: vincular PC e celular");
  overlay.append(card);
  document.body.append(overlay);

  let mode: "create" | "signin" = "create";
  let email = "";
  let busy = false;
  let error = "";
  let notice = "";
  let understood = false; // confirmação do aviso de troca de conta
  let loading = true;
  let loadError = "";

  const close = (): void => {
    if (busy) return;
    overlay.remove();
    document.removeEventListener("keydown", onKey, true);
  };
  const onKey = (ev: KeyboardEvent): void => {
    if (ev.key === "Escape") { ev.stopPropagation(); close(); }
  };
  document.addEventListener("keydown", onKey, true);
  overlay.addEventListener("click", (ev) => { if (ev.target === overlay) close(); });

  const afterChange = (msg: string): void => {
    notice = msg;
    error = "";
    opts.toast(msg);
    onChanged?.();
    // Recarrega a página social atrás do diálogo (se estiver aberta):
    // feed/amigos/chat já nascem na conta certa, sem cache do uid antigo.
    const page = document.getElementById("page-social");
    if (page && !page.hidden) void renderSocialPage(lastSocialKind, opts, true);
    paint();
  };

  const paint = (): void => {
    const st = accountState;
    const linked = !!(st?.known && st.linked);
    card.replaceChildren();

    const head = el("div", "rz-soc-account-head");
    const headTx = el("div", "rz-soc-account-headtx");
    headTx.append(el("h3", "", "Conta da comunidade"),
      el("p", "", "A mesma conta no PC e no celular, com email e senha — igual ao app. " +
        "O login NVIDIA é separado e não muda."));
    const closeBtn = el("button", "rz-soc-account-close rz-soc-focus", "×");
    closeBtn.type = "button";
    closeBtn.setAttribute("aria-label", "Fechar");
    closeBtn.disabled = busy;
    closeBtn.addEventListener("click", close);
    head.append(headTx, closeBtn);
    card.append(head);

    if (loading) {
      card.append(el("p", "rz-soc-empty", "Consultando o estado real da conta neste PC…"));
      return;
    }
    if (loadError) {
      const err = el("p", "rz-soc-err", loadError);
      err.setAttribute("role", "alert");
      const retry = el("button", "rz-soc-mini rz-soc-focus", "Tentar de novo");
      retry.type = "button";
      retry.addEventListener("click", () => { void load(); });
      card.append(err, retry);
      return;
    }

    // Estado atual, real (lookup): vinculada, anônima ou desconhecido.
    const status = el("div", `rz-soc-account-status${linked ? " on" : ""}`);
    if (linked) {
      status.append(el("b", "", `Conta vinculada${st?.email ? ` · ${maskEmail(st.email)}` : ""}`),
        el("p", "", "Este PC já está na mesma conta do celular: amigos, posts, chats e perfil juntos nos dois aparelhos."));
    } else if (st?.known) {
      status.append(el("b", "", "Conta só neste PC (anônima)"),
        el("p", "", "Sem email ainda: os amigos e posts daqui são só deste PC. Vincule abaixo para juntar com o celular."));
    } else {
      status.append(el("b", "", "Estado do vínculo não confirmado"),
        el("p", "", "Não deu para consultar o Firebase agora. Você ainda pode tentar vincular ou entrar abaixo; " +
          "se já houver email nesta conta, o Firebase avisa."));
    }
    if (sessionOnly)
      status.append(el("p", "", "Neste aparelho o cofre seguro não está disponível: a conta vale só nesta sessão."));
    card.append(status);

    if (notice) {
      const ok = el("p", "rz-soc-account-ok", notice);
      ok.setAttribute("role", "status");
      card.append(ok);
    }
    if (error) {
      const err = el("p", "rz-soc-err", error);
      err.setAttribute("role", "alert");
      card.append(err);
    }

    if (linked) mode = "signin"; // já vinculada: só trocar de conta / reset
    // Modos: criar (vincula preservando) x entrar (troca de conta).
    const tabs = el("div", "rz-soc-account-tabs");
    tabs.setAttribute("role", "tablist");
    const tabDefs: ["create" | "signin", string][] = linked
      ? [["signin", "Entrar com outra conta"]]
      : [["create", "Criar conta com email"], ["signin", "Entrar com minha conta do celular"]];
    for (const [id, label] of tabDefs) {
      const t = el("button", `rz-soc-tab rz-soc-focus${mode === id ? " on" : ""}`, label);
      t.type = "button";
      t.setAttribute("role", "tab");
      t.setAttribute("aria-selected", String(mode === id));
      t.disabled = busy;
      t.addEventListener("click", () => {
        if (mode !== id) { mode = id; error = ""; understood = false; paint(); }
      });
      tabs.append(t);
    }
    card.append(tabs);

    if (mode === "create") {
      card.append(el("p", "rz-soc-account-help",
        "Vincula o email à conta que já está neste PC: amigos, posts e perfil daqui continuam os mesmos. " +
        "Depois, no celular, entre com o mesmo email e senha para ver tudo junto."));
    } else {
      const warn = el("div", "rz-soc-account-warn");
      warn.append(el("b", "", "Atenção: isto troca a conta deste PC"),
        el("p", "", linked
          ? "Você passa a usar a outra conta aqui: amigos, posts, chats e perfil dela. " +
            "Nada se mistura entre as contas; para voltar, é só entrar de novo com o email atual."
          : "Você passa a usar a conta do celular aqui: amigos, posts, chats e perfil de lá. " +
            "A conta anônima atual deste PC fica para trás e não se mistura com a do celular — " +
            "o que foi feito só nela (amigos/posts daqui) não vem junto e não dá para voltar a ela neste PC."));
      card.append(warn);
    }

    const form = el("div", "rz-soc-account-form");
    const emailLabel = el("label", "rz-soc-account-field", "Email");
    const emailInput = el("input");
    emailInput.type = "email";
    emailInput.autocomplete = "username";
    emailInput.inputMode = "email";
    emailInput.placeholder = "voce@email.com";
    emailInput.value = email;
    emailInput.disabled = busy;
    emailInput.setAttribute("aria-label", "Email da conta da comunidade");
    emailInput.addEventListener("input", () => { email = emailInput.value; });
    emailLabel.append(emailInput);

    const passLabel = el("label", "rz-soc-account-field", "Senha");
    const passInput = el("input");
    passInput.type = "password";
    passInput.autocomplete = mode === "create" ? "new-password" : "current-password";
    passInput.placeholder = mode === "create" ? "Pelo menos 6 caracteres" : "Sua senha do app";
    passInput.disabled = busy;
    passInput.setAttribute("aria-label", "Senha da conta da comunidade");
    passLabel.append(passInput);
    form.append(emailLabel, passLabel);

    let confirmInput: HTMLInputElement | null = null;
    if (mode === "create") {
      const confirmLabel = el("label", "rz-soc-account-field", "Confirmar senha");
      confirmInput = el("input");
      confirmInput.type = "password";
      confirmInput.autocomplete = "new-password";
      confirmInput.placeholder = "Repita a senha";
      confirmInput.disabled = busy;
      confirmInput.setAttribute("aria-label", "Confirmar a senha");
      confirmLabel.append(confirmInput);
      form.append(confirmLabel);
    }

    let understandBox: HTMLInputElement | null = null;
    if (mode === "signin" && !linked) {
      const label = el("label", "rz-soc-account-check");
      understandBox = el("input");
      understandBox.type = "checkbox";
      understandBox.checked = understood;
      understandBox.disabled = busy;
      label.append(understandBox,
        el("span", "", "Entendi: a conta anônima deste PC fica para trás, sem mescla."));
      form.append(label);
    }

    const actions = el("div", "rz-soc-account-actions");
    const submit = el("button", "rz-soc-mini rz-soc-focus",
      busy ? "Aguarde…"
        : mode === "create" ? "Criar conta e vincular este PC"
        : linked ? "Entrar com esta conta" : "Entrar e trocar para a conta do celular");
    submit.type = "button";
    const forgot = el("button", "rz-soc-account-link rz-soc-focus", "Esqueci a senha");
    forgot.type = "button";
    forgot.disabled = busy;
    actions.append(submit, forgot);
    form.append(actions);
    card.append(form);

    const validEmail = (): string => {
      const value = emailInput.value.trim().toLowerCase();
      email = emailInput.value;
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
        error = "Digite um email válido, por exemplo voce@email.com.";
        notice = "";
        paint();
        return "";
      }
      return value;
    };

    understandBox?.addEventListener("change", () => {
      understood = !!understandBox?.checked;
      submit.disabled = busy || (mode === "signin" && !linked && !understood);
    });
    submit.disabled = busy || (mode === "signin" && !linked && !understood);

    const doSubmit = async (): Promise<void> => {
      if (busy) return;
      const value = validEmail();
      if (!value) return;
      const password = passInput.value;
      if (password.length < 6) {
        error = "A senha precisa ter pelo menos 6 caracteres.";
        notice = "";
        paint();
        return;
      }
      if (mode === "create" && confirmInput && confirmInput.value !== password) {
        error = "As senhas não são iguais. Confira e tente de novo.";
        notice = "";
        paint();
        return;
      }
      busy = true;
      error = "";
      notice = "";
      paint();
      try {
        if (mode === "create") {
          await linkEmailAccount(value, password);
          busy = false;
          afterChange("Conta criada e vinculada a este PC. No celular, entre com o mesmo email e senha para juntar tudo.");
        } else {
          await signInEmailAccount(value, password);
          busy = false;
          mode = "signin";
          afterChange("Pronto: este PC agora está na conta do celular — amigos, posts e perfil de lá.");
        }
      } catch (e) {
        busy = false;
        error = e instanceof SocialError ? e.message
          : "Não deu certo agora. Confira a conexão e tente de novo.";
        paint(); // campos de senha nascem vazios de novo
      }
    };
    submit.addEventListener("click", () => { void doSubmit(); });
    for (const input of [emailInput, passInput, confirmInput]) {
      input?.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") { ev.preventDefault(); void doSubmit(); }
      });
    }

    forgot.addEventListener("click", async () => {
      if (busy) return;
      const value = validEmail();
      if (!value) return;
      busy = true;
      error = "";
      notice = "";
      paint();
      try {
        await sendPasswordReset(value);
        busy = false;
        notice = "Se existir conta com esse email, enviamos um link para redefinir a senha. " +
          "Confira a caixa de entrada (e o spam) e depois entre aqui com a senha nova.";
        paint();
      } catch (e) {
        busy = false;
        error = e instanceof SocialError ? e.message
          : "Não deu para enviar o email de redefinição. Tente de novo.";
        paint();
      }
    });

    if (!busy) emailInput.focus();
  };

  const load = async (): Promise<void> => {
    loading = true;
    loadError = "";
    paint();
    try {
      const st = await fetchAccountState(true);
      if (!overlay.isConnected) return;
      mode = st.known && st.linked ? "signin" : "create";
      loading = false;
      paint();
    } catch (e) {
      if (!overlay.isConnected) return;
      loading = false;
      loadError = e instanceof SocialError ? e.message
        : "Não foi possível consultar a conta agora. Confira a conexão e tente de novo.";
      paint();
    }
  };
  void load();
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
/** Nome que vai no post/comentário/chamada: o nome do perfil social
 *  (users/{uid} — o do celular, se vinculado); o nick local só entra
 *  quando o perfil ainda não tem nome. Nunca um nome inventado. */
const authorName = (opts: SocialOpts, b: Bundle): string =>
  sVal(b.users.get(b.me) ?? { id: b.me, f: {} }, "name").trim().slice(0, 60)
  || opts.displayName.trim().slice(0, 60) || "Jogador";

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
  main.append(identityNote(opts, b), postComposer(opts, b, feed, mine), tabs,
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
    row.append(unread, callBtn(opts, b, uid), messageBtn(kind, opts, uid));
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
  wrap.append(identityNote(opts, b),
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
  head.append(avatarBtn(b, other, name, goProfile), whoBtn, callBtn(opts, b, other),
    el("span", "rz-soc-badge on", "Amigo"));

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
  let myReactions = new Map<string, string>();
  let otherReactions = new Map<string, string>();
  let reactOpenId = ""; // mensagem com o seletor de emoji aberto
  let reactBusy = false;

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
    const reacts = arr.map((m) =>
      `${myReactions.get(m.id) ?? ""}${otherReactions.get(m.id) ?? ""}`).join(",");
    return arr.map((m) => `${m.id}:${tVal(m, "at")}`).join("|") + "#" + seen + "#" + reacts;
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
      // Reagir (parte 4): seletor com poucos emojis; tocar de novo no
      // mesmo emoji remove a minha reação. Grava só no meu users/{uid}.
      const reactBtn = el("button", "rz-soc-chat-replybtn rz-soc-focus", "Reagir");
      reactBtn.type = "button";
      reactBtn.setAttribute("aria-label", `Reagir à mensagem de ${fromMe ? "você" : name}`);
      reactBtn.setAttribute("aria-expanded", String(reactOpenId === m.id));
      reactBtn.addEventListener("click", () => {
        reactOpenId = reactOpenId === m.id ? "" : m.id;
        paint("auto", nearBottom(), false);
      });
      meta.append(reactBtn);
      bubble.append(meta);
      const mineEmoji = myReactions.get(m.id);
      const otherEmoji = otherReactions.get(m.id);
      if (mineEmoji || otherEmoji) {
        const chips = el("div", "rz-soc-chat-reactions");
        if (mineEmoji && mineEmoji === otherEmoji) {
          const chip = el("span", "rz-soc-chat-reaction mine", `${mineEmoji} 2`);
          chip.title = `Você e ${name} reagiram com ${mineEmoji}`;
          chips.append(chip);
        } else {
          if (mineEmoji) {
            const chip = el("span", "rz-soc-chat-reaction mine", mineEmoji);
            chip.title = `Você reagiu com ${mineEmoji}`;
            chips.append(chip);
          }
          if (otherEmoji) {
            const chip = el("span", "rz-soc-chat-reaction", otherEmoji);
            chip.title = `${name} reagiu com ${otherEmoji}`;
            chips.append(chip);
          }
        }
        bubble.append(chips);
      }
      if (reactOpenId === m.id) {
        const picker = el("div", "rz-soc-chat-reactpicker");
        picker.setAttribute("role", "group");
        picker.setAttribute("aria-label", "Escolher reação");
        for (const emoji of REACTION_EMOJIS) {
          const pick = el("button",
            `rz-soc-chat-reactpick rz-soc-focus${mineEmoji === emoji ? " on" : ""}`, emoji);
          pick.type = "button";
          pick.disabled = reactBusy;
          pick.setAttribute("aria-label",
            mineEmoji === emoji ? `Remover reação ${emoji}` : `Reagir com ${emoji}`);
          pick.addEventListener("click", async () => {
            if (reactBusy) return;
            const previous = myReactions.get(m.id);
            const next = previous === emoji ? undefined : emoji;
            reactBusy = true;
            if (next) myReactions.set(m.id, next); else myReactions.delete(m.id);
            reactOpenId = "";
            lastSig = signature(msgs);
            paint("auto", nearBottom(), false);
            try {
              const uid = await ensureAuth();
              if (uid !== b.me)
                throw new SocialError("auth", "A sessão da comunidade mudou. Abra a conversa de novo.");
              if (next) await commitOwnField(uid, `reactions.${m.id}`, { stringValue: next });
              else await clearOwnMapField(uid, "reactions", m.id);
            } catch (e) {
              if (previous) myReactions.set(m.id, previous); else myReactions.delete(m.id);
              lastSig = signature(msgs);
              if (token === chatToken) paint("auto", nearBottom(), false);
              opts.toast(e instanceof SocialError ? e.message
                : "Não deu para reagir agora. Tente de novo.");
            } finally {
              reactBusy = false;
            }
          });
          picker.append(pick);
        }
        bubble.append(picker);
      }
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
    const [freshDesc, otherDoc, meDoc] = await Promise.all([
      runQuery("msgs", {
        parent: `friendships/${pair}`, orderField: "at", orderDir: "DESCENDING", limit: 100,
      }),
      getDoc(`users/${other}`,
        ["name", "color", "seen", "playingGame", "playingAt", "typing", "read", "reactions"]),
      getDoc(`users/${b.me}`, ["reactions"]).catch(() => null),
    ]);
    if (token !== chatToken || mine !== seq) return;
    if (otherDoc) {
      const old = b.users.get(other);
      b.users.set(other, { id: other, f: { ...(old?.f ?? {}), ...otherDoc.f } });
      otherRead = mapTime(otherDoc, "read", pair);
      otherReactions = reactionsOf(otherDoc);
    }
    if (meDoc) myReactions = reactionsOf(meDoc);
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
    idRow.append(callBtn(opts, b, uid), messageBtn(kind, opts, uid, true));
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

// ---------- Chamada de voz entre amigos (parte 3) ----------
// Mesmo protocolo do mobile (lib/data/calls.dart + CallEngine.kt):
//   * Sinalização no Firestore, coleção calls, doc id = pair ordenado
//     uidA_uidB (o mesmo da amizade). Campos: users [ordenado], from, to,
//     name, sid "{me}-{millis}", status "ringing", offer = SDP completo
//     (string), at = serverTimestamp.
//   * Atender: update status "accepted" + answer = SDP completo.
//     Recusar/desligar/cancelar: apagar o documento.
//   * Sem trickle ICE: espera o ICE gathering completar (ou 3 s) antes de
//     publicar offer/answer, com os candidatos embutidos no SDP.
//   * Só STUN (stun.l.google.com:19302), sem TURN — igual ao mobile. Em
//     redes com NAT restrito a conexão direta pode falhar; a tela diz isso
//     honestamente em vez de fingir que conectou.
//   * Receber: polling leve de calls where users arrayContains me; toca se
//     to == me, status ringing, at < 90 s e sid novo (sid já recusado,
//     encerrado ou perdido nunca toca de novo).
//   * Timeouts iguais aos do mobile: 40 s chamando, 45 s tocando,
//     25 s conectando (faixa 20–30 s do mobile).
//   * Só áudio (o mobile é só voz): getUserMedia audio, sem vídeo.
// Sem listener no REST: polling do doc a cada 1,8 s durante a chamada
// (answer, cancelamento e desligamento do outro lado) e a cada 4,5 s
// para chamada recebida, só depois da primeira autenticação social —
// quem nunca abriu a Comunidade não ganha conta anônima por causa disto
// (mesmo desenho da presença).
const CALL_STUN = "stun:stun.l.google.com:19302";
const CALL_FIELDS = ["users", "from", "to", "name", "sid", "status", "offer", "answer", "at"];

type CallPhase = "calling" | "ringing" | "connecting" | "connected" | "ended";
interface CallState {
  phase: CallPhase;
  pair: string;
  other: string;
  otherName: string;
  sid: string;
  outgoing: boolean;
  pc: RTCPeerConnection | null;
  local: MediaStream | null;
  audio: HTMLAudioElement | null;
  offerSdp: string; // chamada recebida: offer publicado pelo outro lado
  answerApplied: boolean;
  muted: boolean;
  connectedAt: number;
  statusText: string;
  color: number;
  hasDoc: boolean; // existe calls/{pair} desta chamada (criado por mim ou pelo outro)
  ended: boolean;
  pollBusy: boolean;
  pollTimer: number;
  timeoutTimer: number;
  tickTimer: number;
  dismissTimer: number;
  discTimer: number;
}
let callState: CallState | null = null;
let callWatcherTimer = 0;
let callWatcherBusy = false;
const handledCallSids = new Set<string>(); // recusado/encerrado/perdido: não toca de novo
const pendingCallDeletes = new Map<string, Promise<void>>();

function rememberCallSid(sid: string): void {
  if (!sid) return;
  handledCallSids.add(sid);
  while (handledCallSids.size > 50) {
    const oldest = handledCallSids.values().next().value;
    if (oldest === undefined) break;
    handledCallSids.delete(oldest);
  }
}

function newCallState(partial: Partial<CallState> & Pick<CallState, "phase" | "pair" | "other" | "otherName" | "sid" | "outgoing">): CallState {
  return {
    pc: null, local: null, audio: null, offerSdp: "", answerApplied: false,
    muted: false, connectedAt: 0, statusText: "", color: 0, hasDoc: false,
    ended: false, pollBusy: false, pollTimer: 0, timeoutTimer: 0,
    tickTimer: 0, dismissTimer: 0, discTimer: 0, ...partial,
  };
}

/** Limpa o card de chamada encerrada para a próxima chamada poder entrar. */
function clearEndedCall(): void {
  if (callState?.ended) {
    if (callState.dismissTimer) window.clearTimeout(callState.dismissTimer);
    callState = null;
    removeCallOverlay();
  }
}

// ----- toque (WebAudio, sem arquivo externo) -----
let ringCtx: AudioContext | null = null;
let ringGain: GainNode | null = null;
let ringTimer = 0;
function ringBeep(freq: number, at: number, dur: number, vol: number): void {
  if (!ringCtx || !ringGain) return;
  const osc = ringCtx.createOscillator();
  const gain = ringCtx.createGain();
  osc.type = "sine";
  osc.frequency.value = freq;
  gain.gain.setValueAtTime(0, at);
  gain.gain.linearRampToValueAtTime(vol, at + 0.02);
  gain.gain.setValueAtTime(vol, Math.max(at + 0.02, at + dur - 0.03));
  gain.gain.linearRampToValueAtTime(0, at + dur);
  osc.connect(gain);
  gain.connect(ringGain);
  osc.start(at);
  osc.stop(at + dur + 0.05);
}
/** Toque de chamada recebida ("in") ou tom de chamando baixinho ("out"). */
function startRing(kind: "in" | "out"): void {
  stopRing();
  try {
    ringCtx = ringCtx ?? new AudioContext();
    void ringCtx.resume().catch(() => undefined);
    ringGain = ringCtx.createGain();
    ringGain.gain.value = 1;
    ringGain.connect(ringCtx.destination);
  } catch { return; } // sem WebAudio a chamada continua, só sem toque
  const play = (): void => {
    if (!ringCtx || !ringGain) return;
    const t = ringCtx.currentTime + 0.03;
    if (kind === "in") {
      ringBeep(880, t, 0.28, 0.12);
      ringBeep(660, t + 0.34, 0.28, 0.12);
      ringBeep(880, t + 0.68, 0.28, 0.12);
    } else {
      ringBeep(440, t, 0.9, 0.04);
    }
  };
  play();
  ringTimer = window.setInterval(play, kind === "in" ? 2_000 : 3_000);
}
function stopRing(): void {
  if (ringTimer) { window.clearInterval(ringTimer); ringTimer = 0; }
  if (ringGain) {
    try { ringGain.disconnect(); } catch { /* já desconectado */ }
    ringGain = null; // corta na hora qualquer beep já agendado
  }
}

// ----- overlay global da chamada (fora da página social também) -----
function removeCallOverlay(): void {
  document.getElementById("rz-soc-call-overlay")?.remove();
}
const fmtCallDur = (ms: number): string => {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
};
const callStatusLabel = (st: CallState): string =>
  st.phase === "connected" && st.connectedAt
    ? `${st.statusText} · ${fmtCallDur(Date.now() - st.connectedAt)}`
    : st.statusText;

function setCallStatus(st: CallState, text: string): void {
  st.statusText = text;
  if (callState !== st) return;
  const node = document.querySelector(".rz-soc-call-status");
  if (node) node.textContent = callStatusLabel(st);
}

function paintCall(focusFirst = false): void {
  const st = callState;
  if (!st) { removeCallOverlay(); return; }
  let overlay = document.getElementById("rz-soc-call-overlay");
  if (!overlay) {
    overlay = el("div", "rz-soc-call-overlay");
    overlay.id = "rz-soc-call-overlay";
    document.body.append(overlay);
  }
  // Preserva o foco (teclado/controle) ao redesenhar na troca de fase.
  const prevAction = (document.activeElement as HTMLElement | null)?.dataset?.callAction;
  const card = el("section", "rz-soc-call-card");
  card.setAttribute("role", "dialog");
  card.setAttribute("aria-label", `Chamada de voz com ${st.otherName}`);
  const av = el("div", `rz-soc-call-av${st.phase === "ringing" || st.phase === "calling" ? " pulse" : ""}`);
  av.style.background = AVATAR_COLORS[Math.abs(st.color) % AVATAR_COLORS.length];
  av.append(el("b", "", (st.otherName.trim()[0] ?? "?").toUpperCase()));
  const img = el("img"); img.alt = ""; img.hidden = true;
  img.addEventListener("error", () => { img.hidden = true; });
  av.append(img);
  void loadPhoto(st.other, img);
  const name = el("h3", "rz-soc-call-name", st.otherName);
  const status = el("p", "rz-soc-call-status", callStatusLabel(st));
  status.setAttribute("aria-live", "polite");
  const actions = el("div", "rz-soc-call-actions");
  const mkBtn = (action: string, cls: string, text: string, onClick: () => void): HTMLButtonElement => {
    const btn = el("button", `rz-soc-call-act ${cls} rz-soc-focus`, text);
    btn.type = "button";
    btn.dataset.callAction = action;
    btn.addEventListener("click", onClick);
    return btn;
  };
  if (st.phase === "ringing") {
    actions.append(
      mkBtn("accept", "accept", "Atender", () => { void answerCall(st); }),
      mkBtn("decline", "decline", "Recusar", () => declineCall(st)),
    );
  } else if (st.phase === "ended") {
    actions.append(mkBtn("close", "ghost", "Fechar", () => {
      if (callState === st) { clearEndedCall(); }
    }));
  } else {
    const mute = mkBtn("mute", "ghost", st.muted ? "Ativar microfone" : "Silenciar", () => {
      st.muted = !st.muted;
      st.local?.getAudioTracks().forEach((t) => { t.enabled = !st.muted; });
      mute.textContent = st.muted ? "Ativar microfone" : "Silenciar";
      mute.setAttribute("aria-pressed", String(st.muted));
    });
    mute.setAttribute("aria-pressed", String(st.muted));
    mute.disabled = !st.local;
    actions.append(mute, mkBtn("hangup", "decline", "Desligar", () => hangupCall(st)));
  }
  card.append(av, name, status, actions);
  overlay.replaceChildren(card);
  const target = prevAction
    ? actions.querySelector<HTMLButtonElement>(`[data-call-action="${prevAction}"]`)
    : null;
  if (target && !target.disabled) target.focus();
  else if (focusFirst) actions.querySelector("button")?.focus();
}

// ----- encerramento e limpeza (todos os caminhos passam por aqui) -----
/**
 * Apaga calls/{pair} só se o doc ainda for desta chamada (sid confere):
 * se o outro lado já começou outra chamada no mesmo par, não apaga a dele.
 * Registra a promise para uma religação imediata esperar o delete terminar
 * (senão o delete atrasado apagaria a chamada nova).
 */
function deleteCallDoc(pair: string, sid: string): Promise<void> {
  const pending = pendingCallDeletes.get(pair);
  if (pending) return pending;
  const p = (async (): Promise<void> => {
    try {
      const uid = await ensureAuth();
      if (!pair.split("_").includes(uid)) return; // sessão trocou: não é mais meu doc
      let shouldDelete = true;
      try {
        const d = await getDoc(`calls/${pair}`, ["sid"]);
        if (!d) shouldDelete = false;
        else if (sid && sVal(d, "sid") !== sid) shouldDelete = false;
      } catch { /* leitura inconclusiva: tenta apagar mesmo assim (é meu encerramento) */ }
      if (shouldDelete) await deleteDoc(`calls/${pair}`);
    } catch { /* best-effort: doc velho expira e o outro lado tem timeout */ }
  })();
  pendingCallDeletes.set(pair, p);
  void p.finally(() => {
    if (pendingCallDeletes.get(pair) === p) pendingCallDeletes.delete(pair);
  });
  return p;
}

function endCall(st: CallState, message: string,
  opts: { deleteDoc?: boolean; dismissMs?: number } = {}): void {
  if (st.ended) return;
  st.ended = true;
  st.phase = "ended";
  st.statusText = message;
  rememberCallSid(st.sid);
  stopRing();
  if (st.pollTimer) { window.clearInterval(st.pollTimer); st.pollTimer = 0; }
  if (st.timeoutTimer) { window.clearTimeout(st.timeoutTimer); st.timeoutTimer = 0; }
  if (st.tickTimer) { window.clearInterval(st.tickTimer); st.tickTimer = 0; }
  if (st.discTimer) { window.clearTimeout(st.discTimer); st.discTimer = 0; }
  if (st.local) { st.local.getTracks().forEach((t) => t.stop()); st.local = null; }
  if (st.pc) {
    st.pc.oniceconnectionstatechange = null;
    st.pc.ontrack = null;
    try { st.pc.close(); } catch { /* já fechado */ }
    st.pc = null;
  }
  if (st.audio) {
    st.audio.pause();
    st.audio.srcObject = null;
    st.audio.remove();
    st.audio = null;
  }
  if (opts.deleteDoc && st.hasDoc) void deleteCallDoc(st.pair, st.sid);
  if (callState !== st) return;
  const dismissMs = opts.dismissMs ?? 4_000;
  if (dismissMs <= 0) {
    callState = null;
    removeCallOverlay();
    return;
  }
  paintCall();
  st.dismissTimer = window.setTimeout(() => {
    if (callState === st) { callState = null; removeCallOverlay(); }
  }, dismissMs);
}

function declineCall(st: CallState): void {
  // Recusar no mobile = apagar o doc; o outro lado vê "recusada".
  endCall(st, "Chamada recusada.", { deleteDoc: true, dismissMs: 0 });
}
function hangupCall(st: CallState): void {
  const message = st.phase === "calling" ? "Chamada cancelada." : "Chamada encerrada.";
  endCall(st, message, { deleteDoc: true, dismissMs: 2_500 });
}

// ----- microfone e peer connection -----
async function getMic(): Promise<MediaStream> {
  if (!navigator.mediaDevices?.getUserMedia)
    throw new Error("Este aparelho não expôs microfone para o app. Confira o microfone nas configurações do sistema.");
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false,
    });
  } catch (e) {
    const name = (e as DOMException | null)?.name ?? "";
    if (name === "NotAllowedError" || name === "SecurityError")
      throw new Error("Permissão do microfone negada. Libere o microfone para o RYZEN nas configurações do sistema e tente de novo.");
    if (name === "NotFoundError" || name === "OverconstrainedError")
      throw new Error("Nenhum microfone foi encontrado neste aparelho.");
    if (name === "NotReadableError")
      throw new Error("O microfone está ocupado ou indisponível agora. Feche o outro app que está usando e tente de novo.");
    throw new Error("Não foi possível abrir o microfone.");
  }
}

/** Sem trickle ICE (igual ao mobile): espera gathering completo ou 3 s. */
function waitIceGathering(pc: RTCPeerConnection): Promise<void> {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      window.clearTimeout(timer);
      pc.removeEventListener("icegatheringstatechange", check);
      resolve();
    };
    const check = (): void => { if (pc.iceGatheringState === "complete") done(); };
    const timer = window.setTimeout(done, 3_000);
    pc.addEventListener("icegatheringstatechange", check);
  });
}

function onCallConnected(st: CallState): void {
  if (st.ended) return;
  if (!st.connectedAt) st.connectedAt = Date.now();
  st.phase = "connected";
  stopRing();
  if (st.timeoutTimer) { window.clearTimeout(st.timeoutTimer); st.timeoutTimer = 0; }
  if (st.discTimer) { window.clearTimeout(st.discTimer); st.discTimer = 0; }
  setCallStatus(st, "Em chamada");
  paintCall();
  if (!st.tickTimer) {
    st.tickTimer = window.setInterval(() => {
      if (!st.ended && callState === st) setCallStatus(st, st.statusText);
    }, 1_000);
  }
}

const CALL_FAIL_MSG = "A chamada falhou ao conectar. Sem servidor TURN (igual ao app), " +
  "algumas redes com NAT restrito não conseguem ligar direto — tente outra rede ou Wi-Fi.";

function setupPeer(st: CallState, local: MediaStream): RTCPeerConnection {
  const pc = new RTCPeerConnection({ iceServers: [{ urls: CALL_STUN }] });
  st.pc = pc;
  st.local = local;
  for (const track of local.getTracks()) pc.addTrack(track, local);
  const audio = el("audio", "rz-soc-call-audio");
  audio.autoplay = true;
  audio.hidden = true;
  document.body.append(audio);
  st.audio = audio;
  pc.ontrack = (ev) => {
    const stream = ev.streams[0];
    if (stream && st.audio) {
      st.audio.srcObject = stream;
      void st.audio.play().catch(() => undefined);
    }
  };
  pc.oniceconnectionstatechange = () => {
    if (st.ended || callState !== st) return;
    const ice = pc.iceConnectionState;
    if (ice === "connected" || ice === "completed") {
      onCallConnected(st);
    } else if (ice === "disconnected" && st.phase === "connected") {
      setCallStatus(st, "Conexão instável… tentando recuperar");
      if (!st.discTimer) {
        st.discTimer = window.setTimeout(() => {
          st.discTimer = 0;
          if (!st.ended && st.phase === "connected")
            endCall(st, "A chamada caiu (conexão perdida).", { deleteDoc: true, dismissMs: 4_500 });
        }, 15_000);
      }
    } else if (ice === "failed") {
      endCall(st, CALL_FAIL_MSG, { deleteDoc: true, dismissMs: 6_500 });
    }
  };
  return pc;
}

// ----- timeouts (iguais aos do mobile) -----
function armCallingTimeout(st: CallState): void {
  if (st.timeoutTimer) window.clearTimeout(st.timeoutTimer);
  st.timeoutTimer = window.setTimeout(() => {
    st.timeoutTimer = 0;
    if (!st.ended && st.phase === "calling")
      endCall(st, `Sem resposta de ${st.otherName}.`, { deleteDoc: true, dismissMs: 4_000 });
  }, 40_000);
}
function armConnectingTimeout(st: CallState): void {
  if (st.timeoutTimer) window.clearTimeout(st.timeoutTimer);
  st.timeoutTimer = window.setTimeout(() => {
    st.timeoutTimer = 0;
    if (!st.ended && st.phase === "connecting")
      endCall(st, CALL_FAIL_MSG, { deleteDoc: true, dismissMs: 6_500 });
  }, 25_000);
}

// ----- polling do doc durante a chamada -----
function startCallPolling(st: CallState): void {
  if (st.pollTimer) return;
  st.pollTimer = window.setInterval(() => { void pollCallDoc(st); }, 1_800);
}

async function pollCallDoc(st: CallState): Promise<void> {
  if (st.ended || st.pollBusy) return;
  st.pollBusy = true;
  try {
    await ensureAuth(); // renova o token se a chamada durar
    if (st.ended) return;
    const d = await getDoc(`calls/${st.pair}`, CALL_FIELDS);
    if (st.ended) return;
    if (!d) {
      // O outro lado apagou o doc: recusou, cancelou ou desligou.
      const message = st.phase === "ringing" ? `${st.otherName} cancelou a chamada.`
        : st.phase === "calling" ? `${st.otherName} recusou a chamada.`
        : st.phase === "connected" ? `${st.otherName} encerrou a chamada.`
        : "A chamada foi encerrada pelo outro lado.";
      endCall(st, message, { dismissMs: 3_500 });
      return;
    }
    if (sVal(d, "sid") !== st.sid) {
      // Doc substituído por outra chamada do mesmo par: encerra sem apagar.
      endCall(st, "A chamada foi encerrada.", { dismissMs: 3_000 });
      return;
    }
    if (!st.outgoing && st.phase === "ringing" && sVal(d, "status") === "accepted") {
      endCall(st, "Esta chamada já foi atendida em outro aparelho.", { dismissMs: 3_500 });
      return;
    }
    if (st.outgoing && !st.answerApplied && sVal(d, "status") === "accepted" && sVal(d, "answer")) {
      st.answerApplied = true;
      stopRing();
      st.phase = "connecting";
      setCallStatus(st, "Conectando…");
      paintCall();
      armConnectingTimeout(st);
      try {
        await st.pc?.setRemoteDescription({ type: "answer", sdp: sVal(d, "answer") });
      } catch {
        endCall(st, "Não foi possível conectar (resposta inválida do outro aparelho).",
          { deleteDoc: true, dismissMs: 5_000 });
      }
    }
  } catch {
    // Rede instável: o próximo polling tenta de novo; os timeouts protegem.
  } finally {
    st.pollBusy = false;
  }
}

// ----- ligar -----
function callBtn(opts: SocialOpts, b: Bundle, uid: string): HTMLButtonElement {
  const btn = el("button", "rz-soc-mini rz-soc-call-btn rz-soc-focus", "Ligar");
  btn.type = "button";
  btn.title = `Ligar por voz para ${userName(b, uid)}`;
  btn.setAttribute("aria-label", `Ligar por voz para ${userName(b, uid)}`);
  btn.addEventListener("click", () => { void startCall(opts, b, uid); });
  return btn;
}

/** O que fazer com um calls/{pair} que já existe ao tentar ligar. */
function existingCallVerdict(d: Doc, me: string): "incoming" | "busy" | "stale" {
  const status = sVal(d, "status");
  const at = tVal(d, "at");
  const age = Date.now() - at;
  if (status === "ringing") {
    if (at > 0 && age < 90_000) return sVal(d, "to") === me ? "incoming" : "busy";
    return "stale"; // tocando velho: o mobile já parou de tocar (90 s)
  }
  if (status === "accepted") {
    // Sem heartbeat no protocolo não dá para saber se ainda está em chamada;
    // só trata como velho depois de 6 h (doc esquecido de um crash).
    return at > 0 && age < 6 * 3_600_000 ? "busy" : "stale";
  }
  return "stale";
}

async function startCall(opts: SocialOpts, b: Bundle, other: string): Promise<void> {
  if (callState && !callState.ended) {
    opts.toast(`Você já está em uma chamada com ${callState.otherName}.`);
    return;
  }
  clearEndedCall();
  lastSocialOpts = opts;
  const pair = pairId(b.me, other);
  const st = newCallState({
    phase: "calling", pair, other, otherName: userName(b, other),
    sid: `${b.me}-${Date.now()}`, outgoing: true,
    statusText: "Preparando chamada…",
    color: nVal(b.users.get(other) ?? { id: other, f: {} }, "color"),
  });
  callState = st;
  paintCall(true);
  try {
    const uid = await ensureAuth();
    if (st.ended) return;
    if (uid !== b.me)
      throw new Error("A sessão da comunidade mudou. Abra a conversa de novo para ligar.");
    const pendingDelete = pendingCallDeletes.get(pair);
    if (pendingDelete) await pendingDelete; // delete da chamada anterior termina antes
    if (st.ended) return;
    const existing = await getDoc(`calls/${pair}`, CALL_FIELDS);
    if (st.ended) return;
    if (existing) {
      const verdict = existingCallVerdict(existing, b.me);
      if (verdict === "incoming") {
        endCall(st, `${st.otherName} já está te ligando — atenda pela chamada recebida.`,
          { dismissMs: 2_500 });
        void checkIncomingCalls();
        return;
      }
      if (verdict === "busy") {
        endCall(st, `Já existe uma chamada em andamento com ${st.otherName}.`,
          { dismissMs: 4_000 });
        return;
      }
      await deleteCallDoc(pair, sVal(existing, "sid")); // doc velho: apaga e recria
      if (st.ended) return;
    }
    setCallStatus(st, "Abrindo microfone…");
    const local = await getMic();
    if (st.ended) { local.getTracks().forEach((t) => t.stop()); return; }
    const pc = setupPeer(st, local);
    setCallStatus(st, `Chamando ${st.otherName}…`);
    paintCall();
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitIceGathering(pc);
    if (st.ended) return;
    const sdp = pc.localDescription?.sdp ?? "";
    if (!sdp) throw new Error("Não foi possível preparar a chamada. Tente de novo.");
    try {
      await createDoc(`calls/${pair}`, {
        users: strArr([b.me, other].sort()),
        from: { stringValue: b.me },
        to: { stringValue: other },
        name: { stringValue: authorName(opts, b) },
        sid: { stringValue: st.sid },
        status: { stringValue: "ringing" },
        offer: { stringValue: sdp },
      });
    } catch (e) {
      // Corrida: o doc apareceu entre a leitura e a criação (ex.: ele ligou
      // ao mesmo tempo). Relê e trata como chamada existente, sem apagar nada.
      const now = await getDoc(`calls/${pair}`, CALL_FIELDS).catch(() => null);
      if (now && sVal(now, "sid") !== st.sid) {
        const verdict = existingCallVerdict(now, b.me);
        if (verdict === "incoming") {
          endCall(st, `${st.otherName} já está te ligando — atenda pela chamada recebida.`,
            { dismissMs: 2_500 });
          void checkIncomingCalls();
          return;
        }
        if (verdict === "busy") {
          endCall(st, `Já existe uma chamada em andamento com ${st.otherName}.`,
            { dismissMs: 4_000 });
          return;
        }
      }
      throw e;
    }
    st.hasDoc = true;
    if (st.ended) { void deleteCallDoc(pair, st.sid); return; } // desligou criando
    startRing("out");
    startCallPolling(st);
    armCallingTimeout(st);
  } catch (e) {
    if (st.ended) return;
    const message = e instanceof SocialError
      ? e.kind === "permission"
        ? "O Firebase recusou a chamada. Confira se vocês ainda são amigos no app."
        : e.message
      : e instanceof Error ? e.message : "Não foi possível ligar. Tente de novo.";
    endCall(st, message, { deleteDoc: st.hasDoc, dismissMs: 5_500 });
  }
}

// ----- atender -----
async function answerCall(st: CallState): Promise<void> {
  if (st.ended || st.phase !== "ringing") return;
  stopRing();
  st.phase = "connecting";
  setCallStatus(st, "Conectando…");
  paintCall();
  try {
    const uid = await ensureAuth();
    if (st.ended) return;
    if (!st.pair.split("_").includes(uid))
      throw new Error("A sessão da comunidade mudou. Peça para ligarem de novo.");
    setCallStatus(st, "Abrindo microfone…");
    const local = await getMic();
    if (st.ended) { local.getTracks().forEach((t) => t.stop()); return; }
    const pc = setupPeer(st, local);
    setCallStatus(st, "Conectando…");
    paintCall();
    await pc.setRemoteDescription({ type: "offer", sdp: st.offerSdp });
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    await waitIceGathering(pc);
    if (st.ended) return;
    const sdp = pc.localDescription?.sdp ?? "";
    if (!sdp) throw new Error("Não foi possível preparar a resposta da chamada. Tente de novo.");
    // Confirma que ainda é a mesma chamada antes de aceitar.
    const d = await getDoc(`calls/${st.pair}`, ["sid", "status"]);
    if (st.ended) return;
    if (!d || sVal(d, "sid") !== st.sid) {
      endCall(st, `${st.otherName} cancelou a chamada.`, { dismissMs: 3_000 });
      return;
    }
    if (sVal(d, "status") === "accepted") {
      endCall(st, "Esta chamada já foi atendida em outro aparelho.", { dismissMs: 3_500 });
      return;
    }
    await patchDoc(`calls/${st.pair}`,
      { status: { stringValue: "accepted" }, answer: { stringValue: sdp } },
      ["status", "answer"], "&currentDocument.exists=true");
    if (st.ended) { void deleteCallDoc(st.pair, st.sid); return; } // desligou aceitando
    armConnectingTimeout(st);
    // O polling já roda desde o toque e detecta o outro desligando.
  } catch (e) {
    if (st.ended) return;
    const message = e instanceof SocialError
      ? e.kind === "permission"
        ? "O Firebase recusou atender a chamada. As regras podem ter mudado."
        : e.message
      : e instanceof Error ? e.message : "Não foi possível atender. Tente de novo.";
    // Apaga o doc: para quem ligou, vira chamada recusada/encerrada.
    endCall(st, message, { deleteDoc: true, dismissMs: 5_500 });
  }
}

// ----- chamada recebida (polling global leve) -----
/**
 * Escuta chamada recebida a cada 4,5 s enquanto o app estiver aberto.
 * O renderer chama uma vez na subida; antes da primeira visita à
 * Comunidade/Amigos não há conta ainda e o tick não faz nada (não cria
 * conta anônima de quem nunca abriu a comunidade). A página social
 * também chama ao abrir, garantindo a escuta depois da autenticação.
 */
export function startSocialCalls(): void {
  if (callWatcherTimer) return;
  callWatcherTimer = window.setInterval(() => { void checkIncomingCalls(); }, 4_500);
  void checkIncomingCalls();
}

async function checkIncomingCalls(): Promise<void> {
  if (callWatcherBusy || !myUid) return;
  if (callState && !callState.ended) return; // ocupado: não toca por cima
  callWatcherBusy = true;
  const gen = authGen;
  try {
    const uid = await ensureAuth();
    if (gen !== authGen || uid !== myUid) return; // conta trocou no meio
    if (callState && !callState.ended) return;
    const docs = await runQuery("calls", {
      whereField: "users", whereOp: "ARRAY_CONTAINS", whereValue: uid,
      limit: 10, select: CALL_FIELDS,
    });
    if (gen !== authGen || uid !== myUid) return;
    if (callState && !callState.ended) return;
    const now = Date.now();
    const doc = docs.find((d) => {
      const from = sVal(d, "from");
      const sid = sVal(d, "sid");
      const at = tVal(d, "at");
      return sVal(d, "to") === uid && !!from && from !== uid
        && sVal(d, "status") === "ringing" && !!sid && !handledCallSids.has(sid)
        && !!sVal(d, "offer") && at > 0 && now - at < 90_000
        && d.id === pairId(uid, from);
    });
    if (doc) startIncomingCall(doc);
  } catch {
    // Rede/permissão: tenta de novo no próximo ciclo, sem quebrar a tela.
  } finally {
    callWatcherBusy = false;
  }
}

function startIncomingCall(doc: Doc): void {
  clearEndedCall();
  const from = sVal(doc, "from");
  const st = newCallState({
    phase: "ringing", pair: doc.id, other: from,
    otherName: sVal(doc, "name").trim() || userName(bundle ?? { me: myUid, posts: [], users: new Map(), links: [], following: new Set(), at: 0 }, from),
    sid: sVal(doc, "sid"), outgoing: false,
    offerSdp: sVal(doc, "offer"), hasDoc: true,
    statusText: "Chamada de voz recebida",
    color: bundle ? nVal(bundle.users.get(from) ?? { id: from, f: {} }, "color") : 0,
  });
  callState = st;
  paintCall(true);
  startRing("in");
  startCallPolling(st); // detecta o outro cancelando enquanto toca
  const at = tVal(doc, "at");
  const ringMs = Math.max(5_000, Math.min(45_000, at + 90_000 - Date.now()));
  st.timeoutTimer = window.setTimeout(() => {
    st.timeoutTimer = 0;
    if (!st.ended && st.phase === "ringing") {
      // Não apaga o doc: quem ligou tem o próprio timeout de 40 s e apaga.
      // O sid fica marcado e esta chamada não toca de novo.
      endCall(st, `Chamada perdida de ${st.otherName}.`, { dismissMs: 4_000 });
      lastSocialOpts?.toast(`Chamada perdida de ${st.otherName}.`);
    }
  }, ringMs);
  // Nome/cor reais do perfil (o doc da chamada só traz o nome de quem ligou).
  void getDoc(`users/${from}`, ["name", "color"]).then((d) => {
    if (!d || st.ended || callState !== st) return;
    const realName = sVal(d, "name").trim();
    if (realName) st.otherName = realName;
    st.color = nVal(d, "color");
    const nameNode = document.querySelector(".rz-soc-call-name");
    if (nameNode) nameNode.textContent = st.otherName;
    const avNode = document.querySelector<HTMLElement>(".rz-soc-call-av");
    if (avNode) {
      avNode.style.background = AVATAR_COLORS[Math.abs(st.color) % AVATAR_COLORS.length];
      const ini = avNode.querySelector("b");
      if (ini) ini.textContent = (st.otherName.trim()[0] ?? "?").toUpperCase();
    }
  }).catch(() => undefined);
}
