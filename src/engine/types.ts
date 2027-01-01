export interface StreamSettings {
  /** "1920x1080" */
  resolution: string;
  fps: number;
  /** kbps máximos pedidos no SDP nvst (padrão 50000) */
  maxBitrateKbps: number;
  codec: "H264" | "H265";
  colorQuality: "8bit_420" | "10bit_420";
  keyboardLayout: string;
  gameLanguage: string;
  enablePersistingInGameSettings: boolean;
  cloudGsync: boolean;
  screenDpi?: number;
}

export const DEFAULT_SETTINGS: StreamSettings = {
  // Padrão leve de propósito: a ISO roda em notebook modesto (tela 1366x768,
  // decode fraco, Wi-Fi fraco). 1080p/50 Mbps nesses aparelhos vira delay
  // injogável; quem tem hardware/rede melhores sobe nas Configurações.
  resolution: "1280x720",
  fps: 60,
  maxBitrateKbps: 15_000,
  codec: "H264",
  colorQuality: "8bit_420",
  keyboardLayout: "en-US",
  gameLanguage: "en_US",
  enablePersistingInGameSettings: true,
  cloudGsync: false,
};

export interface AuthTokens {
  accessToken: string;
  refreshToken?: string;
  idToken?: string;
  /** epoch ms */
  expiresAt: number;
}

export interface DeviceChallenge {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
  intervalSeconds: number;
  expiresAt: number;
}

export type DevicePollResult =
  | { status: "pending"; retryAfterMs: number }
  | { status: "slow_down"; retryAfterMs: number }
  | { status: "authorized"; tokens: AuthTokens }
  | { status: "expired" | "access_denied" | "error"; error: string };

export type SessionPhase = "requesting" | "preparing" | "ready" | "streaming" | "paused" | "resuming" | "finished" | "failed";

export interface IceServer { urls: string[]; username?: string; credential?: string }

export interface SessionInfo {
  sessionId: string;
  status: number;
  phase: SessionPhase;
  appId: string;
  /** base de controle (origin) usada para poll/stop */
  controlBase: string;
  queuePosition?: number;
  seatSetupStep?: number;
  /** wss://host[:port]/path do signaling quando a sessão está pronta */
  signalingUrl?: string;
  /** IP/porta de mídia (usage 2/17), quando informado */
  media?: { ip: string; port: number };
  iceServers: IceServer[];
  raw: unknown;
}

export class EngineError extends Error {
  constructor(public code: string, message: string) {
    super(message);
    this.name = "EngineError";
  }
}
