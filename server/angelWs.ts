import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { angelClient, type AngelExchange } from './angelClient.ts';

const SMART_WS_URL = 'wss://smartapisocket.angelone.in/smart-stream';
const HEARTBEAT_INTERVAL_MS = 10_000;
const STALE_CONNECTION_MS = 30_000;

export type WsConnectionState = 'CONNECTED' | 'CONNECTING' | 'DISCONNECTED' | 'PAUSED_CLOSED';

export interface SmartWsTarget {
  exchange: AngelExchange;
  token: string;
  symbol: string;
}

export interface SmartWsTick {
  subscriptionMode: number;
  exchangeType: number;
  token: string;
  sequenceNumber: number;
  exchangeTimestampMs: number;
  ltp: number;
  ltq: number;
  atp: number;
  volumeForDay: number;
}

const EXCHANGE_TYPE_MAP: Record<AngelExchange, number> = {
  NSE: 1,
  NFO: 2,
  BSE: 3,
  BFO: 4,
  MCX: 5,
  CDS: 13,
};

const BACKOFF_STEPS_MS = [2_000, 5_000, 10_000, 20_000, 30_000];

/**
 * Parses an Angel One SmartWebSocket V2 binary Quote (mode 2) or SnapQuote (mode 3) packet.
 * All multi-byte fields are little-endian signed integers per Angel One SmartAPI V2 docs.
 */
export function parseSmartWsQuotePacket(buffer: Buffer): SmartWsTick | null {
  if (!Buffer.isBuffer(buffer) || buffer.length < 75) {
    return null;
  }

  const subscriptionMode = buffer.readUInt8(0);
  if (subscriptionMode !== 2 && subscriptionMode !== 3) {
    return null;
  }

  const exchangeType = buffer.readUInt8(1);
  const token = buffer
    .subarray(2, 27)
    .toString('utf8')
    .replace(/\0.*$/g, '')
    .trim();

  if (!token) return null;

  const sequenceNumber = Number(buffer.readBigInt64LE(27));
  const rawTimestamp = Number(buffer.readBigInt64LE(35));
  const rawLtp = Number(buffer.readBigInt64LE(43));
  const ltq = Number(buffer.readBigInt64LE(51));
  const rawAtp = Number(buffer.readBigInt64LE(59));
  const volumeForDay = Number(buffer.readBigInt64LE(67));

  if (
    !Number.isFinite(rawTimestamp) ||
    rawTimestamp <= 0 ||
    !Number.isFinite(rawLtp) ||
    rawLtp <= 0 ||
    !Number.isFinite(ltq) ||
    ltq < 0 ||
    !Number.isFinite(rawAtp) ||
    !Number.isFinite(volumeForDay) ||
    volumeForDay < 0
  ) {
    return null;
  }

  // Handle second vs millisecond epoch defensively
  const exchangeTimestampMs = rawTimestamp < 1_000_000_000_000 ? rawTimestamp * 1000 : rawTimestamp;
  const ltp = rawLtp / 100;
  const atp = rawAtp > 0 ? rawAtp / 100 : 0;

  return {
    subscriptionMode,
    exchangeType,
    token,
    sequenceNumber: Number.isFinite(sequenceNumber) ? sequenceNumber : 0,
    exchangeTimestampMs,
    ltp,
    ltq,
    atp,
    volumeForDay,
  };
}

export class AngelWebSocketClient extends EventEmitter {
  private ws: WebSocket | null = null;
  private target: SmartWsTarget | null = null;
  private extraTargets = new Map<string, SmartWsTarget>();
  private shouldRun = false;
  private forceReloginNext = false;
  private state: WsConnectionState = 'PAUSED_CLOSED';
  private reconnectTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private lastMessageAtMs = 0;
  private consecutiveFailures = 0;
  private reconnectCount = 0;
  private hasConnectedOnce = false;
  private connectInFlight = false;
  private lastTickSeq = new Map<string, { ts: number; seq: number }>();

  getState(): WsConnectionState {
    return this.state;
  }

  getFailureCount(): number {
    return this.consecutiveFailures;
  }

  getReconnectCount(): number {
    return this.reconnectCount;
  }

  getLastMessageAtMs(): number {
    return this.lastMessageAtMs;
  }

  getSubscribedTokenCount(): number {
    const tokens = new Set<string>();
    if (this.target) tokens.add(`${this.target.exchange}:${this.target.token}`);
    for (const k of this.extraTargets.keys()) tokens.add(k);
    return tokens.size;
  }

  private setState(next: WsConnectionState) {
    if (this.state !== next) {
      this.state = next;
      this.emit('status', next);
    }
  }

  private clearTimers() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  /**
   * Registers additional futures tokens (e.g., ~220 stock universe for the Proximity Radar)
   * on the same single SmartWebSocket V2 connection (Angel One allows up to 1,000 tokens/socket).
   */
  setAdditionalTargets(targets: SmartWsTarget[]) {
    const nextMap = new Map<string, SmartWsTarget>();
    for (const t of targets) {
      nextMap.set(`${t.exchange}:${t.token}`, t);
    }

    const toSubscribe: SmartWsTarget[] = [];
    for (const [k, t] of nextMap.entries()) {
      if (!this.extraTargets.has(k)) {
        toSubscribe.push(t);
      }
    }

    const primaryKey = this.target ? `${this.target.exchange}:${this.target.token}` : null;
    const toUnsubscribe: SmartWsTarget[] = [];
    for (const [k, t] of this.extraTargets.entries()) {
      if (!nextMap.has(k) && k !== primaryKey) {
        toUnsubscribe.push(t);
      }
    }

    this.extraTargets = nextMap;

    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      if (toUnsubscribe.length > 0) {
        try {
          this.sendUnsubscribeBatch(this.ws, toUnsubscribe);
        } catch {
          // non-fatal
        }
      }
      if (toSubscribe.length > 0) {
        this.sendSubscribeBatch(this.ws, toSubscribe);
      }
    }
  }

  private getAllTargets(primary: SmartWsTarget): SmartWsTarget[] {
    const merged = new Map<string, SmartWsTarget>();
    merged.set(`${primary.exchange}:${primary.token}`, primary);
    for (const [k, t] of this.extraTargets.entries()) {
      merged.set(k, t);
    }
    return Array.from(merged.values());
  }

  connect(target: SmartWsTarget) {
    const sameTarget =
      this.target &&
      this.target.exchange === target.exchange &&
      this.target.token === target.token;

    if (sameTarget && this.shouldRun && (this.state === 'CONNECTED' || this.state === 'CONNECTING')) {
      return;
    }

    this.disconnect('PAUSED_CLOSED');
    this.target = target;
    this.shouldRun = true;
    this.consecutiveFailures = 0;
    this.hasConnectedOnce = false;
    this.lastTickSeq.clear();
    void this.openSocket();
  }

  disconnect(finalState: WsConnectionState = 'PAUSED_CLOSED') {
    this.shouldRun = false;
    this.connectInFlight = false;
    this.clearTimers();

    if (this.ws) {
      const sock = this.ws;
      this.ws = null;
      try {
        if (sock.readyState === WebSocket.OPEN && this.target) {
          this.sendUnsubscribeBatch(sock, this.getAllTargets(this.target));
        }
      } catch {
        // ignore unsubscribe errors on teardown
      }
      try {
        sock.removeAllListeners();
        if (sock.readyState === WebSocket.OPEN || sock.readyState === WebSocket.CONNECTING) {
          sock.close(1000, 'Client disconnect');
        }
      } catch {
        try {
          sock.terminate();
        } catch {
          // ignore
        }
      }
    }

    this.setState(finalState);
  }

  private scheduleReconnect(reason: string) {
    if (!this.shouldRun || !this.target) return;
    if (this.reconnectTimer) return;

    const delayMs = BACKOFF_STEPS_MS[Math.min(this.consecutiveFailures, BACKOFF_STEPS_MS.length - 1)];
    this.consecutiveFailures++;
    this.reconnectCount++;
    this.emit('log', 'warn', `SmartWebSocket disconnected (${reason}). Reconnecting in ${Math.round(delayMs / 1000)}s.`);
    this.setState('DISCONNECTED');

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.shouldRun && this.target) {
        void this.openSocket();
      }
    }, delayMs);
  }

  private groupByExchangeType(targets: SmartWsTarget[]): Array<{ exchangeType: number; tokens: string[] }> {
    const grouped = new Map<number, string[]>();
    for (const t of targets) {
      const exType = EXCHANGE_TYPE_MAP[t.exchange];
      if (!exType) continue;
      let list = grouped.get(exType);
      if (!list) {
        list = [];
        grouped.set(exType, list);
      }
      list.push(t.token);
    }
    return Array.from(grouped.entries()).map(([exchangeType, tokens]) => ({
      exchangeType,
      tokens,
    }));
  }

  private sendSubscribeBatch(sock: WebSocket, targets: SmartWsTarget[]) {
    if (targets.length === 0) return;
    // Chunk defensively at 400 tokens per subscribe frame (Angel One supports up to 1,000 per socket)
    for (let i = 0; i < targets.length; i += 400) {
      const slice = targets.slice(i, i + 400);
      const tokenList = this.groupByExchangeType(slice);
      if (tokenList.length === 0) continue;
      const msg = {
        correlationID: `pc_sub_${i}_${Date.now()}`,
        action: 1,
        params: {
          mode: 2, // Quote mode (LTP, LTQ, ATP, day volume, exchange timestamp)
          tokenList,
        },
      };
      sock.send(JSON.stringify(msg));
    }
  }

  private sendUnsubscribeBatch(sock: WebSocket, targets: SmartWsTarget[]) {
    if (targets.length === 0) return;
    for (let i = 0; i < targets.length; i += 400) {
      const slice = targets.slice(i, i + 400);
      const tokenList = this.groupByExchangeType(slice);
      if (tokenList.length === 0) continue;
      const msg = {
        correlationID: `pc_unsub_${i}_${Date.now()}`,
        action: 0,
        params: {
          mode: 2,
          tokenList,
        },
      };
      sock.send(JSON.stringify(msg));
    }
  }

  private sendSubscribe(sock: WebSocket, target: SmartWsTarget) {
    this.sendSubscribeBatch(sock, this.getAllTargets(target));
  }

  private async openSocket() {
    if (!this.shouldRun || !this.target || this.connectInFlight) return;
    this.connectInFlight = true;
    this.setState('CONNECTING');

    const activeTarget = this.target;
    const forceRelogin = this.forceReloginNext;
    this.forceReloginNext = false;

    try {
      const creds = await angelClient.getStreamCredentials(forceRelogin);
      if (!this.shouldRun || this.target !== activeTarget) {
        this.connectInFlight = false;
        return;
      }

      const sock = new WebSocket(SMART_WS_URL, {
        headers: {
          Authorization: `Bearer ${creds.jwtToken}`,
          'x-api-key': creds.apiKey,
          'x-client-code': creds.clientCode,
          'x-feed-token': creds.feedToken,
        },
        handshakeTimeout: 15_000,
      });

      this.ws = sock;
      this.connectInFlight = false;

      sock.on('open', () => {
        if (this.ws !== sock || !this.shouldRun) return;
        this.lastMessageAtMs = Date.now();
        this.consecutiveFailures = 0;
        const isReconnect = this.hasConnectedOnce;
        this.hasConnectedOnce = true;

        this.setState('CONNECTED');
        this.sendSubscribe(sock, activeTarget);
        this.emit('log', 'info', `SmartWebSocket V2 connected and subscribed to ${activeTarget.symbol} (Quote mode).`);

        if (isReconnect) {
          this.emit('reconnected', activeTarget);
        }

        if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = setInterval(() => {
          if (this.ws !== sock || sock.readyState !== WebSocket.OPEN) return;
          if (Date.now() - this.lastMessageAtMs > STALE_CONNECTION_MS) {
            this.emit('log', 'warn', 'SmartWebSocket heartbeat timed out. Resetting socket.');
            try {
              sock.terminate();
            } catch {
              // ignore
            }
            return;
          }
          try {
            sock.send('ping');
          } catch {
            // handled by close/error listener
          }
        }, HEARTBEAT_INTERVAL_MS);
      });

      sock.on('message', (data: WebSocket.RawData, isBinary: boolean) => {
        if (this.ws !== sock) return;
        this.lastMessageAtMs = Date.now();

        if (!isBinary) {
          const text = data.toString();
          if (text === 'pong' || text === 'heartbeat') {
            return;
          }
          return;
        }

        const buf = Buffer.isBuffer(data)
          ? data
          : Array.isArray(data)
            ? Buffer.concat(data)
            : Buffer.from(data);

        const tick = parseSmartWsQuotePacket(buf);
        if (!tick) return;

        // Guard against duplicate or out-of-order replay packets
        const prev = this.lastTickSeq.get(tick.token);
        if (prev) {
          if (tick.exchangeTimestampMs < prev.ts) {
            return;
          }
          if (tick.exchangeTimestampMs === prev.ts && tick.sequenceNumber > 0 && tick.sequenceNumber <= prev.seq) {
            return;
          }
        }
        this.lastTickSeq.set(tick.token, { ts: tick.exchangeTimestampMs, seq: tick.sequenceNumber });
        this.emit('tick', tick);
      });

      sock.on('unexpected-response', (_req, res) => {
        if (this.ws !== sock) return;
        const code = res.statusCode ?? 0;
        if (code === 401 || code === 403) {
          this.forceReloginNext = true;
        }
        this.clearHeartbeat();
        this.ws = null;
        this.scheduleReconnect(`HTTP ${code}`);
      });

      sock.on('error', (err) => {
        if (this.ws !== sock) return;
        this.emit('log', 'warn', `SmartWebSocket error: ${err.message}`);
      });

      sock.on('close', (code, reasonBuf) => {
        if (this.ws !== sock) return;
        this.clearHeartbeat();
        this.ws = null;
        const reasonText = reasonBuf?.toString() || `code ${code}`;
        if (code === 1008 || code === 4001 || code === 4401) {
          this.forceReloginNext = true;
        }
        if (this.shouldRun) {
          this.scheduleReconnect(reasonText);
        } else {
          this.setState('PAUSED_CLOSED');
        }
      });
    } catch (err) {
      this.connectInFlight = false;
      const msg = err instanceof Error ? err.message : 'Unable to obtain Angel One stream credentials.';
      this.scheduleReconnect(msg);
    }
  }

  private clearHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }
}

export const angelWs = new AngelWebSocketClient();
