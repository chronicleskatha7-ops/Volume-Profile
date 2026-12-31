import { useCallback, useEffect, useState } from 'react';
import { AlertCircle, Bell, CheckCircle2, Loader2, Send, X } from 'lucide-react';
import type { ChartTimeframe } from '../lib/cvd.ts';

interface TelegramAlertConfig {
  enabled: boolean;
  enableSlope: boolean;
  enablePivot: boolean;
  timeframes: ChartTimeframe[];
  minR2: number;
  cooldownSec: number;
  sendInvalidations: boolean;
  marketHoursOnly: boolean;
}

interface TelegramAlertLogItem {
  id: string;
  sentAtIso: string;
  istTime: string;
  sessionDate: string;
  timeframe: ChartTimeframe | null;
  source: 'SLOPE' | 'PIVOT' | 'TEST';
  side: 'BULLISH' | 'BEARISH' | 'INFO';
  label: string;
  priceText: string;
  status: 'SENT' | 'FAILED' | 'SKIPPED';
  detail: string;
}

interface TelegramStatusSnapshot {
  configured: boolean;
  missingKeys: string[];
  config: TelegramAlertConfig;
  symbol: string;
  marketPhase: string;
  seededForDay: string | null;
  sentCountToday: number;
  lastSentIst: string | null;
  lastError: string | null;
  lastCheckIst: string | null;
  activeQueueSize: number;
  recentAlerts: TelegramAlertLogItem[];
}

const ALL_TIMEFRAMES: ChartTimeframe[] = [1, 3, 5, 15, 30, 60];

function tfLabel(tf: ChartTimeframe): string {
  return tf === 60 ? '1h' : `${tf}m`;
}

export function TelegramAlertsPanel({ onClose }: { onClose: () => void }) {
  const [status, setStatus] = useState<TelegramStatusSnapshot | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const loadStatus = useCallback(async () => {
    try {
      const res = await fetch('/api/telegram/status', { cache: 'no-store' });
      if (res.ok) {
        setStatus((await res.json()) as TelegramStatusSnapshot);
      }
    } catch {
      // keep existing state
    }
  }, []);

  useEffect(() => {
    void loadStatus();
    const timer = setInterval(() => {
      void loadStatus();
    }, 10_000);
    return () => clearInterval(timer);
  }, [loadStatus]);

  const patchConfig = useCallback(async (patch: Partial<TelegramAlertConfig>) => {
    setSaving(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/telegram/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const data = (await res.json().catch(() => null)) as (TelegramStatusSnapshot & { error?: string }) | null;
      if (!res.ok || !data) {
        setFeedback({ kind: 'err', text: data?.error || 'Could not update alert settings.' });
        return;
      }
      setStatus(data);
    } catch {
      setFeedback({ kind: 'err', text: 'Network error updating alert settings.' });
    } finally {
      setSaving(false);
    }
  }, []);

  const toggleTimeframe = (tf: ChartTimeframe) => {
    if (!status) return;
    const exists = status.config.timeframes.includes(tf);
    if (exists && status.config.timeframes.length === 1) return;
    const next = exists
      ? status.config.timeframes.filter((t) => t !== tf)
      : [...status.config.timeframes, tf].sort((a, b) => a - b);
    void patchConfig({ timeframes: next });
  };

  const handleSendTest = async () => {
    setTesting(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/telegram/test', { method: 'POST' });
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        error?: string;
        status?: TelegramStatusSnapshot;
      } | null;
      if (data?.status) setStatus(data.status);
      if (res.ok && data?.ok) {
        setFeedback({ kind: 'ok', text: 'Test alert delivered to your Telegram chat.' });
      } else {
        setFeedback({ kind: 'err', text: data?.error || 'Failed to send test alert.' });
      }
    } catch {
      setFeedback({ kind: 'err', text: 'Network error sending test alert.' });
    } finally {
      setTesting(false);
    }
  };

  return (
    <aside className="w-full lg:w-[340px] shrink-0 bg-white border border-slate-200 rounded-lg flex flex-col max-h-[calc(100vh-76px)] overflow-hidden">
      <div className="px-3.5 py-2.5 border-b border-slate-200 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <Bell className="w-4 h-4 text-sky-600 shrink-0" />
          <div className="min-w-0">
            <h2 className="text-xs font-bold text-slate-900 truncate">NIFTY Telegram Alerts</h2>
            <p className="text-[11px] font-mono text-slate-500 truncate">
              {status?.symbol ?? 'NIFTY1!'} · Slope &amp; Pivot
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close Telegram alerts panel"
          className="p-1 text-slate-400 hover:text-slate-700 rounded hover:bg-slate-100 cursor-pointer"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <div className="p-3.5 space-y-3 overflow-y-auto text-xs">
        {!status ? (
          <div className="py-8 flex items-center justify-center gap-2 text-slate-500">
            <Loader2 className="w-4 h-4 animate-spin" />
            <span>Loading Telegram alert status...</span>
          </div>
        ) : (
          <>
            {!status.configured ? (
              <div className="bg-amber-50 border border-amber-200 rounded-md p-2.5 space-y-1.5 text-amber-900">
                <div className="flex items-center gap-1.5 font-semibold">
                  <AlertCircle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                  <span>Telegram secrets required</span>
                </div>
                <p className="text-[11px] leading-relaxed text-amber-800">
                  Add <span className="font-mono font-semibold">{status.missingKeys.join(', ')}</span> in AI Studio Secrets so the server can deliver NIFTY slope &amp; pivot alerts privately.
                </p>
              </div>
            ) : (
              <div className="bg-emerald-50 border border-emerald-200 rounded-md px-2.5 py-2 flex items-center justify-between gap-2 text-emerald-900">
                <div className="flex items-center gap-1.5 font-semibold">
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                  <span>Bot connected</span>
                </div>
                <span className="text-[11px] font-mono tabular-nums text-emerald-800">
                  {status.sentCountToday} sent today
                </span>
              </div>
            )}

            {/* Master & Signal Type Toggles */}
            <div className="space-y-2 border border-slate-200 rounded-md p-2.5 bg-slate-50/50">
              <label className="flex items-center justify-between gap-2 cursor-pointer">
                <span className="font-semibold text-slate-800">Enable Live Alerts</span>
                <input
                  type="checkbox"
                  checked={status.config.enabled}
                  disabled={saving}
                  onChange={(e) => void patchConfig({ enabled: e.target.checked })}
                  className="h-4 w-4 accent-sky-600 cursor-pointer"
                />
              </label>

              <div className="h-px bg-slate-200" />

              <label className="flex items-center justify-between gap-2 cursor-pointer">
                <div>
                  <span className="font-medium text-slate-800">Slope Signals</span>
                  <span className="block text-[10.5px] text-slate-500">SLOPE↑ / SLOPE↓ absorption</span>
                </div>
                <input
                  type="checkbox"
                  checked={status.config.enableSlope}
                  disabled={saving}
                  onChange={(e) => void patchConfig({ enableSlope: e.target.checked })}
                  className="h-4 w-4 accent-sky-600 cursor-pointer"
                />
              </label>

              <label className="flex items-center justify-between gap-2 cursor-pointer">
                <div>
                  <span className="font-medium text-slate-800">Pivot Signals</span>
                  <span className="block text-[10.5px] text-slate-500">Absorption &amp; exhaustion pivots</span>
                </div>
                <input
                  type="checkbox"
                  checked={status.config.enablePivot}
                  disabled={saving}
                  onChange={(e) => void patchConfig({ enablePivot: e.target.checked })}
                  className="h-4 w-4 accent-emerald-600 cursor-pointer"
                />
              </label>

              <label className="flex items-center justify-between gap-2 cursor-pointer">
                <span className="text-slate-700">Live Market Hours Only</span>
                <input
                  type="checkbox"
                  checked={status.config.marketHoursOnly}
                  disabled={saving}
                  onChange={(e) => void patchConfig({ marketHoursOnly: e.target.checked })}
                  className="h-4 w-4 accent-slate-800 cursor-pointer"
                />
              </label>

              <label className="flex items-center justify-between gap-2 cursor-pointer">
                <span className="text-slate-700">Notify When Broken</span>
                <input
                  type="checkbox"
                  checked={status.config.sendInvalidations}
                  disabled={saving}
                  onChange={(e) => void patchConfig({ sendInvalidations: e.target.checked })}
                  className="h-4 w-4 accent-amber-600 cursor-pointer"
                />
              </label>
            </div>

            {/* Timeframes */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="font-semibold text-slate-700">Monitored Timeframes</span>
                <span className="text-[10.5px] text-slate-500">NIFTY futures</span>
              </div>
              <div className="grid grid-cols-6 gap-1">
                {ALL_TIMEFRAMES.map((tf) => {
                  const active = status.config.timeframes.includes(tf);
                  return (
                    <button
                      key={tf}
                      type="button"
                      disabled={saving}
                      onClick={() => toggleTimeframe(tf)}
                      className={`py-1.5 text-[11px] font-mono font-semibold rounded border cursor-pointer transition-colors ${
                        active
                          ? 'bg-slate-900 border-slate-900 text-white'
                          : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'
                      }`}
                    >
                      {tfLabel(tf)}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Filters */}
            <div className="grid grid-cols-2 gap-2">
              <label className="space-y-1">
                <span className="text-[11px] font-medium text-slate-600">Min Slope R²</span>
                <input
                  type="number"
                  min={0}
                  max={0.99}
                  step={0.05}
                  value={status.config.minR2}
                  disabled={saving}
                  onChange={(e) => void patchConfig({ minR2: Number(e.target.value) })}
                  className="w-full px-2 py-1 text-xs font-mono border border-slate-200 rounded bg-white text-slate-900"
                />
              </label>
              <label className="space-y-1">
                <span className="text-[11px] font-medium text-slate-600">Cooldown (sec)</span>
                <input
                  type="number"
                  min={0}
                  max={3600}
                  step={30}
                  value={status.config.cooldownSec}
                  disabled={saving}
                  onChange={(e) => void patchConfig({ cooldownSec: Number(e.target.value) })}
                  className="w-full px-2 py-1 text-xs font-mono border border-slate-200 rounded bg-white text-slate-900"
                />
              </label>
            </div>

            {/* Test Button */}
            <button
              type="button"
              onClick={() => void handleSendTest()}
              disabled={testing || !status.configured}
              className="w-full py-2 px-3 rounded-md bg-sky-600 hover:bg-sky-700 disabled:opacity-45 text-white font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer transition-colors"
            >
              {testing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
              <span>{testing ? 'Sending test...' : 'Send Test Alert'}</span>
            </button>

            {feedback && (
              <div
                className={`rounded-md px-2.5 py-2 text-[11px] border ${
                  feedback.kind === 'ok'
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                    : 'bg-rose-50 border-rose-200 text-rose-800'
                }`}
              >
                {feedback.text}
              </div>
            )}

            {status.lastError && !feedback && (
              <div className="rounded-md px-2.5 py-2 text-[11px] bg-rose-50 border border-rose-200 text-rose-800">
                {status.lastError}
              </div>
            )}

            {/* Recent Alert Log */}
            <div className="space-y-1.5 pt-1 border-t border-slate-200">
              <div className="flex items-center justify-between text-[11px]">
                <span className="font-semibold text-slate-700">Recent Alerts</span>
                <span className="font-mono text-slate-400">
                  {status.lastCheckIst ? `Scan ${status.lastCheckIst}` : 'Waiting for data'}
                </span>
              </div>

              {status.recentAlerts.length === 0 ? (
                <p className="text-[11px] text-slate-500 py-3 text-center">
                  No alerts delivered yet. Existing signals on startup are baseline-seeded to prevent spam.
                </p>
              ) : (
                <div className="space-y-1.5 max-h-60 overflow-y-auto pr-0.5">
                  {status.recentAlerts.map((item) => (
                    <div
                      key={item.id}
                      className="border border-slate-200 rounded px-2.5 py-1.5 bg-white space-y-0.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span
                          className={`font-semibold ${
                            item.side === 'BULLISH'
                              ? 'text-emerald-700'
                              : item.side === 'BEARISH'
                                ? 'text-rose-700'
                                : 'text-sky-700'
                          }`}
                        >
                          {item.label}
                          {item.timeframe ? ` · ${tfLabel(item.timeframe)}` : ''}
                        </span>
                        <span
                          className={`text-[10px] font-mono font-bold px-1.5 py-0.5 rounded border ${
                            item.status === 'SENT'
                              ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                              : item.status === 'SKIPPED'
                                ? 'bg-slate-50 text-slate-600 border-slate-200'
                                : 'bg-rose-50 text-rose-700 border-rose-200'
                          }`}
                        >
                          {item.status}
                        </span>
                      </div>
                      <div className="flex items-center justify-between text-[10.5px] font-mono text-slate-500">
                        <span>{item.priceText}</span>
                        <span>{item.istTime} IST</span>
                      </div>
                      {item.status !== 'SENT' && (
                        <p className="text-[10.5px] text-slate-500 truncate">{item.detail}</p>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </aside>
  );
}
