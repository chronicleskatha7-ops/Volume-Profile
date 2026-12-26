import { RefreshCw, CheckCircle2, AlertCircle } from 'lucide-react';
import type { HealthResponse } from '../types.ts';

interface SetupPanelProps {
  health: HealthResponse | null;
  refreshing: boolean;
  onRefreshScripMaster: () => void;
}

const REQUIRED_SECRETS = [
  { key: 'ANGEL_API_KEY', label: 'SmartAPI App API Key' },
  { key: 'ANGEL_CLIENT_CODE', label: 'Angel One Client Code' },
  { key: 'ANGEL_MPIN', label: 'Angel One MPIN / PIN' },
  { key: 'ANGEL_TOTP_SECRET', label: 'Base32 TOTP Secret' },
];

export function SetupPanel({ health, refreshing, onRefreshScripMaster }: SetupPanelProps) {
  const missingSet = new Set(health?.angel.missingKeys || REQUIRED_SECRETS.map((s) => s.key));

  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
      <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
        <div>
          <h3 className="text-sm font-semibold text-slate-900">Server-Side Angel One Credentials</h3>
          <p className="text-xs text-slate-500 mt-1">
            Add these four variables inside your AI Studio <strong>Secrets</strong> panel. Credentials stay strictly on the server and are never exposed in the browser or stored in code.
          </p>
        </div>

        <div className="divide-y divide-slate-100 border-t border-slate-100">
          {REQUIRED_SECRETS.map((sec) => {
            const isSet = health ? !missingSet.has(sec.key) : false;
            return (
              <div key={sec.key} className="py-3 flex items-center justify-between gap-3">
                <div>
                  <div className="font-mono text-xs font-medium text-slate-900">{sec.key}</div>
                  <div className="text-xs text-slate-500">{sec.label}</div>
                </div>
                <div className="flex items-center gap-1.5 text-xs font-medium whitespace-nowrap">
                  {isSet ? (
                    <>
                      <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                      <span className="text-emerald-700">Configured</span>
                    </>
                  ) : (
                    <>
                      <AlertCircle className="w-4 h-4 text-amber-600" />
                      <span className="text-amber-700">Missing</span>
                    </>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        <p className="text-xs text-slate-500 pt-1">
          After adding secrets, restart the server so the backend picks up the updated environment variables and enables live 1-minute historical candle fetching.
        </p>
      </div>

      <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h3 className="text-sm font-semibold text-slate-900">OpenAPIScripMaster Live Feed</h3>
            <p className="text-xs text-slate-500 mt-1">
              Front-month NFO futures tokens, rollover expiries, lot sizes, and exchange tick sizes are read dynamically from Angel One (nearest/next months only).
            </p>
          </div>
          <button
            type="button"
            onClick={onRefreshScripMaster}
            disabled={refreshing}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-slate-900 text-white rounded-md hover:bg-slate-800 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>

        <dl className="divide-y divide-slate-100 border-t border-slate-100 text-xs">
          <div className="py-2.5 flex justify-between gap-4">
            <dt className="text-slate-500">Feed state</dt>
            <dd className="font-mono font-medium text-slate-900 capitalize">
              {health?.scripMaster.state || 'checking'}
            </dd>
          </div>
          <div className="py-2.5 flex justify-between gap-4">
            <dt className="text-slate-500">Total master instruments</dt>
            <dd className="font-mono tabular-nums text-slate-900">
              {health?.scripMaster.totalRawCount ? health.scripMaster.totalRawCount.toLocaleString('en-IN') : '—'}
            </dd>
          </div>
          <div className="py-2.5 flex justify-between gap-4">
            <dt className="text-slate-500">Indexed (NFO Futures · front/next)</dt>
            <dd className="font-mono tabular-nums text-slate-900">
              {health?.scripMaster.indexedCount ? health.scripMaster.indexedCount.toLocaleString('en-IN') : '—'}
            </dd>
          </div>
          <div className="py-2.5 flex justify-between gap-4">
            <dt className="text-slate-500">Source last modified</dt>
            <dd className="font-mono text-slate-700 text-right">
              {health?.scripMaster.lastModifiedHeader || '—'}
            </dd>
          </div>
          <div className="py-2.5 flex justify-between gap-4">
            <dt className="text-slate-500">Stored contract caches</dt>
            <dd className="font-mono tabular-nums text-slate-900">
              {health?.cacheContracts ?? 0}
            </dd>
          </div>
          <div className="py-2.5 flex justify-between gap-4">
            <dt className="text-slate-500">Server IST time</dt>
            <dd className="font-mono tabular-nums text-slate-700">
              {health?.serverTimeIst || '—'}
            </dd>
          </div>
        </dl>

        {health?.scripMaster.error && (
          <div className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-md px-3 py-2">
            {health.scripMaster.error}
          </div>
        )}
      </div>
    </div>
  );
}
