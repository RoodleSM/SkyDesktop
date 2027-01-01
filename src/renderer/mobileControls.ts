import type { StreamSession } from "../engine/stream.js";
import type { KV } from "../core/settings.js";
import { attachPads } from "./padInput.js";
import { mountVirtualKeyboard } from "./virtualKeyboard.js";
import { loadPrefs, savePrefs, type UiPrefs } from "./prefs.js";

export interface MobileControls {
  prefs: UiPrefs;
  setPad(on: boolean): void;
  setTrackpad(on: boolean): void;
  setSensitivity(v: number): void;
  setPadOpacity(v: number): void;
  setStretch(on: boolean): void;
  /** Modo gelatina (menus elásticos): vale no app inteiro. */
  setJelly(on: boolean): void;
  /** Teclado virtual (não persistido: começa fechado). */
  setKeyboard(on: boolean): void;
  readonly keyboardOpen: boolean;
  detach(): void;
}

export interface MobileControlsOptions {
  stream: StreamSession;
  /** Contêiner do teclado virtual. */
  keyboardRoot: HTMLElement;
  kv: KV;
  haptic?: (ms: number) => void;
  onGuide?: () => void;
  blocked?: () => boolean;
}

/**
 * Controles da tela de jogo no PC (parte 4): só controle físico (attachPads)
 * + teclado virtual. O trackpad por toque (touch.ts) e o gamepad virtual
 * (virtualPad.ts) saíram do caminho desktop — não são mais importados nem
 * montados, então nem entram no bundle. Teclado/mouse físicos continuam em
 * capture.ts, sem nenhuma mudança. As preferências pad/trackpad/sensibilidade/
 * opacidade seguem salvas (compatibilidade), mas não montam nada aqui.
 */
export function attachMobileControls(o: MobileControlsOptions): MobileControls {
  const prefs = loadPrefs(o.kv);
  let closeKb = () => undefined as void;
  const kb = mountVirtualKeyboard(o.keyboardRoot, (vk, pressed, mods) => o.stream.sendKey(vk, pressed, mods), o.haptic, () => closeKb());
  const detachPads = attachPads(o.stream, { onGuide: o.onGuide, blocked: o.blocked });

  const apply = () => {
    o.keyboardRoot.parentElement?.classList.toggle("stretch", prefs.stretch);
  };
  apply();
  closeKb = () => { kb.setVisible(false); apply(); };
  const save = () => { savePrefs(o.kv, prefs); apply(); };

  return {
    prefs,
    setPad(on) { prefs.pad = on; save(); },
    setTrackpad(on) { prefs.trackpad = on; save(); },
    setSensitivity(v) { prefs.sensitivity = Math.min(4, Math.max(0.5, v)); save(); },
    setStretch(on) { prefs.stretch = on; save(); },
    setJelly(on) { prefs.jelly = on; save(); },
    setPadOpacity(v) { prefs.padOpacity = Math.min(1, Math.max(0.2, v)); save(); },
    setKeyboard(on) { kb.setVisible(on); apply(); },
    get keyboardOpen() { return kb.visible; },
    detach() { detachPads(); kb.destroy(); },
  };
}
