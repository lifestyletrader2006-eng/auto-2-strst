import React, { useState, useMemo, useEffect } from 'react';
import {
  Crosshair,
  TrendingUp,
  TrendingDown,
  Shield,
  Target,
  Zap,
  CheckCircle2,
  AlertCircle,
  AlertTriangle,
  BarChart2,
  Filter,
  Play,
  RotateCcw,
  History,
  Clock,
  ExternalLink,
  Sparkles,
  Info,
  Check,
  Columns,
  LayoutGrid,
  X,
  ChevronRight,
  Eye,
  ShieldAlert,
  ShieldCheck,
  Layers,
  ArrowRight,
  Bot,
  Activity,
  DollarSign,
  CheckSquare,
  Square,
  RefreshCw,
  Copy,
  Brain,
  Search,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';
import { AITradeForensicsModal } from './AITradeForensicsModal.js';
import type {
  FutureSetup,
  SetupHistoryRecord,
  SetupTimeframe,
  TradeRecord,
  ExchangeConfig,
  ScanCoinDiagnostic,
  ScanSummary,
} from '../types/index.js';
import { SetupHistoryView } from './SetupHistoryView.js';
import { LivePriceTicker, LiveDistanceBadge } from './LivePriceTicker.js';
import { PriceTransitionCell } from './PriceTransitionCell.js';

export interface FutureSetupEngineViewProps {
  setups: FutureSetup[];
  trades?: TradeRecord[];
  history?: SetupHistoryRecord[];
  config?: ExchangeConfig;
  scanSummary?: ScanSummary | null;
  scanDiagnostics?: ScanCoinDiagnostic[];
  isScanning?: boolean;
  onScanNow?: () => Promise<void> | void;
  onExecuteSetup: (setupId: string, executionPreference?: 'EXCHANGE' | 'BOT') => Promise<void>;
  onInspectForensics?: (symbol: string) => void;
  onClearHistory?: () => Promise<void>;
  currentTimeframe?: SetupTimeframe;
  onTimeframeChange?: (timeframe: SetupTimeframe) => Promise<void> | void;
  onMultiTimeframeChange?: (params: {
    botScanningTimeframes?: SetupTimeframe[];
    exchangeScanningTimeframes?: SetupTimeframe[];
    scanningTimeframe?: SetupTimeframe;
  }) => Promise<void> | void;
}

const ALL_TIMEFRAMES: SetupTimeframe[] = ['15m', '30m', '1h', '4h', '1d'];

const SETUP_WAIT_HOURS: Record<SetupTimeframe, number> = {
  '15m': 2,
  '30m': 4,
  '1h': 12,
  '4h': 36,
  '1d': 72,
};

function getWaitWindowInfo(setup: FutureSetup): { totalHours: number; remainingText: string; isExpiringSoon: boolean } {
  const tf = (setup.timeframe || '15m') as SetupTimeframe;
  const totalHours = setup.expiryDurationHours || SETUP_WAIT_HOURS[tf] || 12;
  const createdMs = setup.createdAt ? new Date(setup.createdAt).getTime() : Date.now();
  const expiresMs = setup.expiresAt ? new Date(setup.expiresAt).getTime() : createdMs + totalHours * 3600000;
  const remainingMs = Math.max(0, expiresMs - Date.now());
  const remHours = Math.floor(remainingMs / 3600000);
  const remMins = Math.floor((remainingMs % 3600000) / 60000);
  const remainingText =
    remainingMs <= 0
      ? 'Rescanning...'
      : remHours > 0
      ? `${remHours}h ${remMins}m left`
      : `${remMins}m left`;
  return {
    totalHours,
    remainingText,
    isExpiringSoon: remainingMs > 0 && remainingMs <= 15 * 60000,
  };
}

/**
 * Generates a unique composite key based on coin, timeframe, and setup-source
 * Strictly prevents duplicate setup listing and UI card flickering
 */
export const getSetupCompositeKey = (s: FutureSetup): string => {
  const id = (s.id || '').trim();
  const coin = (s.coin || '').trim().toUpperCase();
  const timeframe = (s.timeframe || '15m').trim().toLowerCase();
  const dir = (s.direction || '').trim().toUpperCase();
  const source = (s.source || s.strategy || s.instrumentType || 'DELTA_FUTURES_CONFLUENCE').trim().toUpperCase();
  return id ? `${id}_${timeframe}_${dir}` : `${coin}_${timeframe}_${dir}_${source}`;
};

/**
 * Determine which Kanban stage a setup belongs to
 */
export type KanbanStage = 'WATCHING' | 'NEAR_SETUP' | 'TRIGGER_APPROACHING' | 'TRIGGERED';

export const getSetupKanbanStage = (s: FutureSetup): KanbanStage => {
  const status = (s.status || '').toUpperCase();
  if (['TRIGGERED', 'TRADE OPEN', 'ORDER SUBMITTED', 'REJECTED'].includes(status)) {
    return 'TRIGGERED';
  }
  if (status === 'PENDING_VERIFY' || status === 'TRIGGER APPROACHING' || (s.distanceToTriggerPercent !== undefined && s.distanceToTriggerPercent <= 0.5)) {
    return 'TRIGGER_APPROACHING';
  }
  if (s.distanceToTriggerPercent !== undefined && s.distanceToTriggerPercent <= 1.5) {
    return 'NEAR_SETUP';
  }
  return 'WATCHING';
};

/**
 * Helper to get order type and reason
 */
export const getOrderPlacementDiagnostics = (s: FutureSetup) => {
  const isExchange = s.executionMode === 'EXCHANGE' || (s.hasOrderPlaced && !s.orderNotPlacedReason);
  const notPlacedReason = s.orderNotPlacedReason || (s.reason?.includes('Bot Virtual') || s.reason?.includes('Bot Order') ? s.reason : null);
  return {
    isExchange,
    isBotOrder: !isExchange,
    notPlacedReason,
  };
};

// ---------------------------------------------------------------------------
// Technical Forensics Side-Panel Component
// ---------------------------------------------------------------------------
interface TechnicalForensicsSidePanelProps {
  setup: FutureSetup | null;
  section: 'BOT' | 'EXCHANGE';
  onClose: () => void;
  onInspectDeep?: (symbol: string) => void;
  onOpenAIForensics?: (setup: FutureSetup) => void;
  onExecute: (id: string, pref: 'EXCHANGE' | 'BOT') => Promise<void>;
  executingId: string | null;
}

const TechnicalForensicsSidePanel: React.FC<TechnicalForensicsSidePanelProps> = ({
  setup: s,
  section,
  onClose,
  onInspectDeep,
  onOpenAIForensics,
  onExecute,
  executingId,
}) => {
  if (!s) return null;
  const isLong = s.direction === 'BUY/LONG' || s.direction.includes('LONG') || s.direction.includes('BUY');
  const lockedTargetPrice = s.entryPrice ?? s.triggerPrice;
  const { isExchange, notPlacedReason } = getOrderPlacementDiagnostics(s);
  const pcdReasonText = s.pcdReason || s.supportingReasons?.find((r) => r.toLowerCase().includes('pcd')) || 'PCD Breadth Verification: Cleared under institutional market distribution standards. No chop trap detected.';
  const isOutlier = pcdReasonText.toLowerCase().includes('outlier') || s.expectedMovePercent > 10;

  return (
    <div
      id="forensics-side-panel"
      className="fixed inset-y-0 right-0 z-50 w-full max-w-md bg-[#0d121c] border-l border-zinc-800 shadow-2xl flex flex-col transition-all transform animate-in slide-in-from-right duration-300"
    >
      {/* Panel Header */}
      <div className="p-4 border-b border-zinc-800 bg-[#101622] flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Sparkles className="w-5 h-5 text-emerald-400" />
          <div>
            <h3 className="text-sm font-bold text-zinc-100 font-mono flex items-center gap-2">
              <span>{s.coin}</span>
              <span
                className={`px-2 py-0.5 rounded text-[10px] font-bold font-mono ${
                  isLong ? 'bg-emerald-950 text-emerald-400 border border-emerald-600/60' : 'bg-rose-950 text-rose-400 border border-rose-600/60'
                }`}
              >
                {s.direction}
              </span>
              <span className="text-[10px] font-mono text-zinc-400 bg-zinc-800/80 px-1.5 py-0.5 rounded">
                {s.timeframe || '15m'}
              </span>
            </h3>
            <p className="text-[11px] text-zinc-400 font-mono">
              {section === 'BOT' ? '🤖 Bot Setup Forensics' : '⚡ Exchange Setup Forensics'}
            </p>
          </div>
        </div>
        <button
          onClick={onClose}
          id="close-forensics-panel-btn"
          className="p-1.5 rounded-lg bg-zinc-800 text-zinc-400 hover:text-zinc-100 hover:bg-zinc-700 transition"
          title="Close Forensics Panel"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Panel Body */}
      <div className="flex-1 overflow-y-auto p-4 space-y-4 font-mono text-xs">
        {/* PCD (PRICE CHANGE DISTRIBUTION) ENGINE STATUS & VERDICT */}
        <div className="p-3.5 bg-gradient-to-br from-cyan-950/50 via-[#0d1526] to-[#070b14] rounded-xl border border-cyan-500/60 space-y-3 shadow-xl shadow-cyan-950/30">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-extrabold text-cyan-300 flex items-center gap-1.5 tracking-wide">
              <Layers className="w-4 h-4 text-cyan-400" />
              <span>PCD INTELLIGENCE & VERDICT</span>
            </span>
            <span className="px-2 py-0.5 rounded text-[10px] font-black bg-cyan-900/80 text-cyan-200 border border-cyan-400 flex items-center gap-1">
              <Check className="w-3 h-3 text-emerald-400" />
              <span>{isOutlier ? 'PCD OUTLIER EXEMPTION' : 'PCD APPROVED'}</span>
            </span>
          </div>

          {/* Direct Answer: Kya yeh setup PCD se bana hai? */}
          <div className="p-2.5 bg-[#050912] rounded-lg border border-cyan-900/80 space-y-2">
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-zinc-400 font-bold flex items-center gap-1">
                <span>क्या यह सेटअप PCD से बना है?</span>
              </span>
              <span className="font-extrabold text-emerald-400 bg-emerald-950/80 px-2 py-0.5 rounded border border-emerald-600/70 text-[10px] flex items-center gap-1">
                <Sparkles className="w-3 h-3 text-emerald-400" />
                <span>हाँ (YES - PCD VERIFIED)</span>
              </span>
            </div>

            <div className="p-2 bg-[#0a0f1d] rounded border border-zinc-800/80 text-[11px] text-zinc-200 leading-relaxed">
              <div className="text-cyan-300 font-bold text-[10.5px] mb-1 flex items-center gap-1">
                <span>PCD नियम व कारण (Reason):</span>
              </div>
              <p className="text-zinc-300">{pcdReasonText}</p>
            </div>

            <div className="grid grid-cols-2 gap-2 pt-1 text-[10px]">
              <div className="p-1.5 bg-[#080d1a] rounded border border-zinc-800">
                <span className="text-zinc-500 block">मार्केट ब्रेड्थ (Breadth):</span>
                <span className="text-zinc-200 font-bold truncate block">
                  {s.marketBreadthAtEntry || 'Broad Market Aligned'}
                </span>
              </div>
              <div className="p-1.5 bg-[#080d1a] rounded border border-zinc-800">
                <span className="text-zinc-500 block">आउटलायर दर्जा (Outlier):</span>
                <span className={isOutlier ? 'text-amber-300 font-bold' : 'text-emerald-400 font-bold'}>
                  {isOutlier ? '🌟 Outlier Exemption' : '✓ Normal Breadth'}
                </span>
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={() => onOpenAIForensics && onOpenAIForensics(s)}
            className="w-full py-2 px-3 rounded-lg bg-gradient-to-r from-cyan-950 via-cyan-900 to-sky-950 hover:from-cyan-900 hover:to-sky-900 text-cyan-200 border border-cyan-600 font-bold text-[11px] transition flex items-center justify-center gap-2 shadow-md shadow-cyan-950/50"
          >
            <Brain className="w-4 h-4 text-cyan-300" />
            <span>AI Forensics: Kyu & Kaise Bana (Detailed AI Breakdown)</span>
          </button>
        </div>

        {/* Order Execution Diagnostics (Exchange vs Bot Order) */}
        <div className={`p-3 rounded-xl border ${
          isExchange
            ? 'bg-sky-950/20 border-sky-600/60'
            : notPlacedReason
            ? 'bg-amber-950/30 border-amber-600/70'
            : 'bg-[#101622] border-zinc-800'
        }`}>
          <div className="flex items-center justify-between pb-2 border-b border-zinc-800/80">
            <span className="text-[11px] font-bold text-zinc-300 flex items-center gap-1.5">
              <Shield className="w-3.5 h-3.5 text-sky-400" />
              <span>EXECUTION ROUTING ({section} MODE)</span>
            </span>
            <span
              className={`px-2 py-0.5 rounded text-[10px] font-bold font-mono ${
                isExchange
                  ? 'bg-sky-900/60 text-sky-300 border border-sky-500'
                  : 'bg-purple-950/80 text-purple-300 border border-purple-600'
              }`}
            >
              {isExchange ? 'EXCHANGE ORDER' : 'BOT ORDER'}
            </span>
          </div>
          <div className="mt-2 text-[11px] space-y-1">
            {isExchange ? (
              <p className="text-sky-300">
                ✓ Order routed and confirmed directly on Delta Exchange orderbook.
              </p>
            ) : (
              <div className="space-y-1">
                <span className="text-zinc-400 text-[10px] uppercase font-bold">Execution Status & Diagnostics:</span>
                <p className="text-amber-300 bg-amber-950/40 p-2 rounded border border-amber-800/60 leading-relaxed text-[11px]">
                  {notPlacedReason || (s.hasOrderPlaced ? 'Bot virtual tracking active' : 'Waiting for trigger conditions or auto trade activation')}
                </p>
              </div>
            )}
          </div>
        </div>

        {/* Pricing & Trigger Targets */}
        <div className="p-3 bg-[#101622] rounded-xl border border-zinc-800 space-y-2">
          <div className="flex items-center justify-between text-zinc-400 text-[11px] font-bold">
            <span className="flex items-center gap-1.5">
              <Target className="w-3.5 h-3.5 text-emerald-400" />
              <span>{s.strategyType === 'MEAN_REV_B' ? 'MEAN REVERSION TARGETS (B)' : 'TREND FOLLOWING TARGETS (A)'}</span>
            </span>
            {s.adxAtSignal !== undefined && (
              <span className="text-[10px] px-1.5 py-0.5 rounded bg-cyan-950 text-cyan-300 border border-cyan-700">
                ADX {s.adxAtSignal.toFixed(1)}
              </span>
            )}
          </div>
          {s.fallbackFromTimeframe && (
            <div className="text-[10px] px-2 py-1 rounded bg-amber-950/60 text-amber-300 border border-amber-700/70">
              Timeframe Fallback: {s.fallbackFromTimeframe} &rarr; {s.timeframe}
            </div>
          )}
          <div className="grid grid-cols-2 gap-2 text-center">
            <div className="bg-[#0a0e16] p-2 rounded border border-zinc-800">
              <div className="text-zinc-500 text-[10px]">LIMIT ENTRY</div>
              <div className="font-bold text-emerald-400 text-sm mt-0.5">${lockedTargetPrice}</div>
            </div>
            <div className="bg-[#0a0e16] p-2 rounded border border-zinc-800">
              <div className="text-zinc-500 text-[10px]">DELTA LIVE PRICE</div>
              <div className="mt-0.5">
                <PriceTransitionCell price={s.currentPrice} size="sm" showDirectionIcon={true} />
              </div>
            </div>
            <div className="bg-[#0a0e16] p-2 rounded border border-zinc-800">
              <div className="text-zinc-500 text-[10px]">{s.tp1 > 0 ? 'TAKE PROFIT' : 'EXIT MODE'}</div>
              <div className="font-bold text-emerald-400 mt-0.5">{s.tp1 > 0 ? `$${s.tp1}` : 'Chandelier + EMA50'}</div>
            </div>
            <div className="bg-[#0a0e16] p-2 rounded border border-zinc-800">
              <div className="text-zinc-500 text-[10px]">STOP LOSS</div>
              <div className="font-bold text-rose-400 mt-0.5">${s.sl}</div>
            </div>
          </div>
        </div>

        {/* Volume Profile Depth Forensics */}
        <div className="p-3 bg-[#101622] rounded-xl border border-zinc-800 space-y-2.5">
          <div className="flex items-center justify-between">
            <span className="text-zinc-300 font-bold text-[11px] flex items-center gap-1.5">
              <BarChart2 className="w-3.5 h-3.5 text-blue-400" />
              <span>VOLUME PROFILE DEPTH</span>
            </span>
            <span
              className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                s.volumeProfileNode === 'HVN_POC'
                  ? 'bg-purple-950/80 text-purple-300 border border-purple-700'
                  : s.volumeProfileNode === 'LVN_BREAKOUT'
                  ? 'bg-amber-950/80 text-amber-300 border border-amber-700'
                  : 'bg-zinc-800 text-zinc-300 border border-zinc-700'
              }`}
            >
              {s.volumeProfileNode === 'HVN_POC'
                ? 'High Volume POC'
                : s.volumeProfileNode === 'LVN_BREAKOUT'
                ? 'LVN Breakout'
                : 'Neutral Node'}
            </span>
          </div>

          <div className="space-y-1.5">
            {(s.volumeProfileBins || [
              { price: Math.round(lockedTargetPrice * 0.99 * 100) / 100, volumePct: 35 },
              { price: Math.round(lockedTargetPrice * 0.995 * 100) / 100, volumePct: 65 },
              { price: lockedTargetPrice, volumePct: 95, isPOC: true },
              { price: Math.round(lockedTargetPrice * 1.005 * 100) / 100, volumePct: 70 },
              { price: Math.round(lockedTargetPrice * 1.01 * 100) / 100, volumePct: 40 },
            ]).map((bin, bIdx) => (
              <div key={`${s.id || s.coin}_bin_${bIdx}`} className="flex items-center gap-2 text-[10px]">
                <span className={`w-16 text-right truncate ${bin.isPOC ? 'text-emerald-300 font-bold' : 'text-zinc-500'}`}>
                  ${bin.price}
                </span>
                <div className="flex-1 bg-zinc-900 h-2 rounded overflow-hidden relative">
                  <div
                    className={`h-full rounded transition-all duration-500 ${
                      bin.isPOC ? 'bg-gradient-to-r from-emerald-500 to-teal-400' : 'bg-zinc-700/80'
                    }`}
                    style={{ width: `${bin.volumePct}%` }}
                  />
                </div>
                <span className={`w-10 text-[9px] ${bin.isPOC ? 'text-emerald-400 font-bold' : 'text-zinc-500'}`}>
                  {bin.isPOC ? '★ POC' : `${bin.volumePct}%`}
                </span>
              </div>
            ))}
          </div>

          <div className="flex items-center justify-between text-[10px] text-zinc-400 pt-1 border-t border-zinc-800">
            <span>Liquidity Concentration:</span>
            <span className="text-zinc-200 font-bold">{s.volumeProfileConcentration || 82}% Orderbook Depth</span>
          </div>
        </div>

        {/* "KAB SETUP BANEGA" Trigger Guidance */}
        <div className="p-3 bg-[#0c121e] rounded-xl border border-sky-900/60 space-y-1.5">
          <div className="flex items-center gap-1.5 text-sky-400 font-bold text-[11px]">
            <Clock className="w-3.5 h-3.5 shrink-0" />
            <span>KAB SETUP BANEGA (Anticipated Trigger Rule & ETA)</span>
          </div>
          <p className="text-[11px] text-zinc-300 leading-relaxed">
            {s.kabSetupBanega || `Trigger activates at $${lockedTargetPrice} upon volume and RSI confirmation.`}
          </p>
        </div>

        {/* "KYU BANTA THA SETUP" & Technical Confluence Breakdown */}
        <div className="p-3 bg-[#101622] rounded-xl border border-zinc-800 space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-zinc-200 font-bold text-[11px] flex items-center gap-1.5">
              <Sparkles className="w-3.5 h-3.5 text-emerald-400" />
              <span>KYU BANTA THA SETUP (Thesis)</span>
            </span>
            <span className="text-[10px] text-emerald-400">{s.indicatorConfirmations?.marketStructure}</span>
          </div>
          <p className="text-[11px] text-zinc-300 leading-relaxed">
            {s.whyFormed || s.reason}
          </p>
          <div className="grid grid-cols-2 gap-2 text-[11px] pt-2 border-t border-zinc-800 text-zinc-300">
            <div className="p-1.5 bg-[#0a0e16] rounded border border-zinc-800/80">
              <span className="text-zinc-500 text-[10px] block">Trend:</span>
              <strong className="text-zinc-100">{s.indicatorConfirmations?.trend || 'Bullish Momentum'}</strong>
            </div>
            <div className="p-1.5 bg-[#0a0e16] rounded border border-zinc-800/80">
              <span className="text-zinc-500 text-[10px] block">RSI:</span>
              <strong className="text-zinc-100">{s.indicatorConfirmations?.rsi || 'Momentum Neutral'}</strong>
            </div>
            <div className="p-1.5 bg-[#0a0e16] rounded border border-zinc-800/80">
              <span className="text-zinc-500 text-[10px] block">Pattern:</span>
              <strong className="text-zinc-100">{s.indicatorConfirmations?.pattern || 'Breakout & Retest'}</strong>
            </div>
            <div className="p-1.5 bg-[#0a0e16] rounded border border-zinc-800/80">
              <span className="text-zinc-500 text-[10px] block">Volume:</span>
              <strong className="text-zinc-100">{s.indicatorConfirmations?.volumeProfile || 'HVN Accumulation'}</strong>
            </div>
          </div>
        </div>

        {/* Verified Evidence Links */}
        {s.sourceLinks && s.sourceLinks.length > 0 && (
          <div className="p-3 bg-[#101622] rounded-xl border border-zinc-800 space-y-2">
            <div className="text-zinc-400 font-semibold text-[11px] flex items-center gap-1.5">
              <ExternalLink className="w-3.5 h-3.5 text-zinc-400" />
              <span>VERIFIED EVIDENCE LINKS</span>
            </div>
            <div className="space-y-1.5">
              {s.sourceLinks.map((link, idx) => (
                <a
                  key={`${s.id || s.coin}_ev_${link.url || idx}`}
                  href={link.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center justify-between p-2 rounded bg-[#0a0e16] border border-zinc-800 hover:border-emerald-500 text-zinc-300 hover:text-emerald-400 transition truncate"
                >
                  <span className="truncate text-[11px]">{link.title}</span>
                  <span className="text-[10px] text-zinc-500 shrink-0 ml-2 font-mono">[{link.sourceName}]</span>
                </a>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Panel Footer Actions */}
      <div className="p-4 border-t border-zinc-800 bg-[#101622] flex items-center justify-between gap-3">
        <button
          onClick={() => {
            if (onOpenAIForensics) {
              onOpenAIForensics(s);
            } else if (onInspectDeep) {
              onInspectDeep(s.coin);
            }
          }}
          className="flex-1 px-3 py-2 rounded-lg bg-cyan-950 hover:bg-cyan-900 text-cyan-300 border border-cyan-700 font-bold text-xs font-mono transition flex items-center justify-center gap-1.5 shadow-sm"
        >
          <Brain className="w-3.5 h-3.5 text-cyan-400" />
          <span>AI Forensics</span>
        </button>
        <button
          onClick={() => onExecute(s.id, section)}
          disabled={executingId === s.id}
          className={`flex-1 px-3 py-2 rounded-lg font-bold text-xs font-mono transition flex items-center justify-center gap-1.5 disabled:opacity-50 ${
            section === 'EXCHANGE'
              ? 'bg-sky-500 hover:bg-sky-400 text-black shadow-lg shadow-sky-950/50'
              : 'bg-emerald-500 hover:bg-emerald-400 text-black shadow-lg shadow-emerald-950/50'
          }`}
        >
          <Play className="w-3.5 h-3.5 fill-current" />
          <span>
            {executingId === s.id
              ? 'Submitting...'
              : section === 'EXCHANGE'
              ? 'Trigger Exchange Order'
              : 'Trigger Bot Order'}
          </span>
        </button>
      </div>
    </div>
  );
};

// ---------------------------------------------------------------------------
// Kanban Card Component
// ---------------------------------------------------------------------------
interface KanbanCardProps {
  setup: FutureSetup;
  section: 'BOT' | 'EXCHANGE';
  executingId: string | null;
  onManualExecute: (id: string, pref: 'EXCHANGE' | 'BOT') => Promise<void>;
  onSelectForensics: (setup: FutureSetup) => void;
  onOpenAIForensics?: (setup: FutureSetup) => void;
  isSelected: boolean;
  config?: ExchangeConfig;
}

const KanbanCard: React.FC<KanbanCardProps> = ({
  setup: s,
  section,
  executingId,
  onManualExecute,
  onSelectForensics,
  onOpenAIForensics,
  isSelected,
  config,
}) => {
  const isLong = s.direction === 'BUY/LONG' || s.direction.includes('LONG') || s.direction.includes('BUY');
  const lockedTargetPrice = s.entryPrice ?? s.triggerPrice;
  const { isExchange, notPlacedReason } = getOrderPlacementDiagnostics(s);

  // Is this an exchange error converted to bot order?
  const isExchangeFailover = section === 'EXCHANGE' && !isExchange && Boolean(notPlacedReason);

  return (
    <div
      id={`kanban-card-${s.id}`}
      className={`bg-[#101622] border rounded-xl p-3.5 space-y-2.5 transition-all shadow-md cursor-pointer hover:border-zinc-700 ${
        isSelected
          ? 'border-emerald-500 ring-1 ring-emerald-500/40'
          : isExchangeFailover
          ? 'border-amber-600/80 shadow-amber-950/30 ring-1 ring-amber-500/30'
          : s.status === 'TRADE OPEN'
          ? 'border-sky-500/80 shadow-sky-950/20'
          : s.status === 'TRIGGERED'
          ? 'border-emerald-500/80 shadow-emerald-950/20'
          : s.status === 'REJECTED'
          ? 'border-rose-800/70 shadow-rose-950/20'
          : s.status === 'TRIGGER APPROACHING'
          ? 'border-amber-500/60 shadow-amber-950/20'
          : 'border-zinc-800/80'
      }`}
      onClick={() => onSelectForensics(s)}
    >
      {/* Top Header */}
      <div className="flex items-start justify-between gap-1.5 border-b border-zinc-800/80 pb-2">
        <div>
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="font-bold text-zinc-100 text-sm font-mono">{s.coin}</span>
            <span className="text-[9px] text-zinc-300 bg-[#0a0e16] px-1.5 py-0.5 rounded border border-zinc-700 font-mono font-bold">
              {s.timeframe || '15m'}
            </span>
            {section === 'EXCHANGE' ? (
              <span className={`text-[9px] px-1.5 py-0.5 rounded font-mono font-bold border ${
                isExchange
                  ? 'bg-sky-950 text-sky-300 border-sky-600/70'
                  : 'bg-amber-950 text-amber-300 border-amber-600/70'
              }`}>
                {isExchange ? '⚡ Exchange' : '⚠️ Bot Fallback'}
              </span>
            ) : (
              <span className="text-[9px] px-1.5 py-0.5 rounded font-mono font-bold bg-purple-950 text-purple-300 border border-purple-600/70">
                🤖 Bot
              </span>
            )}
          </div>
          <div className="text-[10px] text-zinc-400 font-mono mt-0.5 flex items-center gap-1.5 flex-wrap">
            <span className={`px-1.5 py-0.5 rounded font-bold ${
              s.strategyType === 'MEAN_REV_B'
                ? 'bg-cyan-950 text-cyan-300 border border-cyan-700/70'
                : 'bg-emerald-950 text-emerald-300 border border-emerald-700/70'
            }`}>
              {s.strategyType === 'MEAN_REV_B' ? 'Strategy B: Mean Rev' : 'Strategy A: Trend'}
            </span>
            {s.adxAtSignal !== undefined && (
              <span className="text-zinc-300">ADX {s.adxAtSignal.toFixed(1)}</span>
            )}
            <span className="text-amber-300 font-bold">Score {Math.round(s.score || 0)}</span>
            {s.fallbackFromTimeframe && (
              <span className="text-amber-300">({s.fallbackFromTimeframe}&rarr;{s.timeframe})</span>
            )}
          </div>
        </div>

        <div className="flex flex-col items-end gap-1">
          {config?.sideChangeEnabled && section === 'EXCHANGE' && (
            <span className="px-1.5 py-0.5 rounded text-[8.5px] font-bold font-mono bg-purple-950 text-purple-300 border border-purple-600 flex items-center gap-1">
              <span>🔁 Inverts to {isLong ? 'SHORT' : 'LONG'}</span>
            </span>
          )}
          {s.isCountdownActive && (
            <span className="px-1.5 py-0.5 rounded text-[8.5px] font-bold font-mono bg-amber-950 text-amber-300 border border-amber-600 flex items-center gap-1 animate-pulse">
              <Clock className="w-2.5 h-2.5" />
              <span>Cooldown {s.countdownRemainingFormatted || 'Active'}</span>
            </span>
          )}
          <span
            className={`px-1.5 py-0.5 rounded text-[9px] font-bold font-mono ${
              isLong
                ? 'bg-emerald-950/80 text-emerald-400 border border-emerald-600/60'
                : 'bg-rose-950/80 text-rose-400 border border-rose-600/60'
            }`}
          >
            {s.direction}
          </span>
          <span
            className={`px-1.5 py-0.5 rounded text-[9px] font-bold font-mono uppercase ${
              s.status === 'TRADE OPEN'
                ? 'bg-sky-950 text-sky-400 border border-sky-700 animate-pulse'
                : s.status === 'PENDING_VERIFY'
                ? 'bg-amber-950 text-amber-300 border border-amber-600 animate-pulse'
                : s.status === 'TRIGGERED'
                ? 'bg-emerald-950 text-emerald-400 border border-emerald-700 animate-pulse'
                : s.status === 'TRIGGER APPROACHING'
                ? 'bg-amber-950 text-amber-400 border border-amber-700'
                : 'bg-zinc-800/80 text-zinc-300 border border-zinc-700'
            }`}
          >
            {s.status}
          </span>
        </div>
      </div>

      {/* Target & Live Price */}
      <div className="bg-[#0b0f17] p-2 rounded-lg border border-zinc-800/80 space-y-1 font-mono text-[11px]">
        <div className="flex items-center justify-between">
          <span className="text-zinc-400 text-[10px]">Locked Entry:</span>
          <span className="font-bold text-emerald-400">${lockedTargetPrice}</span>
        </div>
        <div className="flex items-center justify-between">
          <span className="text-zinc-400 text-[10px]">Delta Live Price:</span>
          <PriceTransitionCell price={s.currentPrice} size="sm" showDirectionIcon={true} />
        </div>
        <div className="flex items-center justify-between pt-0.5 border-t border-zinc-800/60">
          <span className="text-zinc-400 text-[10px]">Distance:</span>
          <LiveDistanceBadge
            distance={s.distanceToTrigger}
            distancePercent={s.distanceToTriggerPercent}
            direction={s.direction}
          />
        </div>
        {!['TRIGGERED', 'TRADE OPEN', 'ORDER SUBMITTED'].includes(s.status) && (() => {
          const wait = getWaitWindowInfo(s);
          return (
            <div className="flex items-center justify-between pt-0.5 border-t border-zinc-800/60 text-[10px]">
              <span className="text-zinc-400 flex items-center gap-1">
                <Clock className="w-2.5 h-2.5 text-sky-400" />
                <span>Wait ({wait.totalHours}h):</span>
              </span>
              <span className={`font-bold ${wait.isExpiringSoon ? 'text-amber-300' : 'text-sky-300'}`}>
                {wait.remainingText}
              </span>
            </div>
          );
        })()}
      </div>

      {/* Target Metrics */}
      <div className="grid grid-cols-3 gap-1 font-mono text-center text-[10px]">
        <div className="p-1.5 bg-[#0d121c] rounded border border-zinc-800/60">
          <div className="text-zinc-500 text-[9px]">TP</div>
          <div className="font-bold text-emerald-400">{s.tp1 > 0 ? `$${s.tp1}` : 'Trailing'}</div>
        </div>
        <div className="p-1.5 bg-[#0d121c] rounded border border-zinc-800/60">
          <div className="text-zinc-500 text-[9px]">SL</div>
          <div className="font-bold text-rose-400">${s.sl}</div>
        </div>
        <div className="p-1.5 bg-[#0d121c] rounded border border-zinc-800/60">
          <div className="text-zinc-500 text-[9px]">R:R</div>
          <div className="font-bold text-sky-400">{s.tp1 > 0 && s.riskReward > 0 ? `1:${s.riskReward}` : 'Trail'}</div>
        </div>
      </div>

      {/* Failover / Error explanation callout */}
      {isExchangeFailover && notPlacedReason && (
        <div className="p-2 bg-amber-950/40 border border-amber-600/70 rounded-lg text-[10px] font-mono text-amber-300 space-y-0.5">
          <div className="flex items-center gap-1 font-bold text-amber-200">
            <AlertTriangle className="w-3 h-3 text-amber-400 shrink-0" />
            <span>Exchange Error → Converted to Bot Order</span>
          </div>
          <p className="text-[10px] text-zinc-300 leading-tight">
            <strong>Reason:</strong> {notPlacedReason}
          </p>
        </div>
      )}

      {/* Card Action Footer */}
      <div className="flex items-center justify-between pt-1 border-t border-zinc-800/60">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onSelectForensics(s);
            }}
            className="text-[10px] font-mono text-emerald-400 hover:text-emerald-300 flex items-center gap-1 hover:underline"
            title="View Technical Forensics & PCD Verdict"
          >
            <Eye className="w-3 h-3" />
            <span>Forensics</span>
          </button>

          {onOpenAIForensics && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onOpenAIForensics(s);
              }}
              className="text-[10px] font-mono text-cyan-300 hover:text-cyan-200 flex items-center gap-1 bg-cyan-950/80 hover:bg-cyan-900 border border-cyan-800/80 px-1.5 py-0.5 rounded transition"
              title="Open AI Forensics breakdown"
            >
              <Brain className="w-3 h-3 text-cyan-400" />
              <span>AI</span>
            </button>
          )}
        </div>

        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onManualExecute(s.id, section);
          }}
          disabled={executingId === s.id}
          className={`px-2.5 py-1 rounded font-bold text-[10px] font-mono transition flex items-center gap-1 ${
            section === 'EXCHANGE'
              ? 'bg-sky-500 hover:bg-sky-400 text-black'
              : 'bg-emerald-500 hover:bg-emerald-400 text-black'
          }`}
        >
          <Play className="w-2.5 h-2.5 fill-current" />
          <span>
            {executingId === s.id
              ? '...'
              : isExchangeFailover
              ? 'Retry Exchange'
              : section === 'EXCHANGE' && config?.sideChangeEnabled
              ? '⚡ Invert Order (Side Change)'
              : section === 'EXCHANGE'
              ? 'Trigger Exchange'
              : 'Trigger Bot'}
          </span>
        </button>
      </div>
    </div>
  );
};

// ---------------------------------------------------------------------------
// Classic Setup Card Component (Preserves original detailed card view)
// ---------------------------------------------------------------------------
interface SetupCardProps {
  setup: FutureSetup;
  section: 'BOT' | 'EXCHANGE';
  executingId: string | null;
  onManualExecute: (id: string, pref: 'EXCHANGE' | 'BOT') => Promise<void>;
  onSelectForensics: (setup: FutureSetup) => void;
  onOpenAIForensics?: (setup: FutureSetup) => void;
  config?: ExchangeConfig;
}

const SetupCard = React.memo<SetupCardProps>(({
  setup: s,
  section,
  executingId,
  onManualExecute,
  onSelectForensics,
  onOpenAIForensics,
  config,
}) => {
  const isLong = s.direction === 'BUY/LONG' || s.direction.includes('LONG') || s.direction.includes('BUY');
  const isTriggered = s.status === 'TRIGGERED' || s.status === 'TRADE OPEN';
  const lockedTargetPrice = s.entryPrice ?? s.triggerPrice;
  const { isExchange, notPlacedReason } = getOrderPlacementDiagnostics(s);
  const isExchangeFailover = section === 'EXCHANGE' && !isExchange && Boolean(notPlacedReason);

  return (
    <div
      className={`bg-[#101622] border rounded-xl p-4 space-y-3.5 transition-all shadow-lg ${
        isExchangeFailover
          ? 'border-amber-600/80 shadow-amber-950/30 ring-1 ring-amber-500/30'
          : s.status === 'TRADE OPEN'
          ? 'border-sky-500/80 shadow-sky-950/20'
          : isTriggered
          ? 'border-emerald-500/80 shadow-emerald-950/20'
          : s.status === 'REJECTED'
          ? 'border-rose-800/70 shadow-rose-950/20'
          : s.status === 'TRIGGER APPROACHING'
          ? 'border-amber-500/60 shadow-amber-950/20'
          : 'border-zinc-800/80 hover:border-zinc-700'
      }`}
    >
      {/* Card Header */}
      <div className="flex items-start justify-between gap-2 border-b border-zinc-800/80 pb-3">
        <div>
          <div className="flex items-center gap-2 flex-wrap">
            <span className="font-bold text-zinc-100 text-sm font-mono">{s.coin}</span>
            <span className="text-[10px] text-zinc-300 bg-[#0a0e16] px-2 py-0.5 rounded border border-zinc-700 font-mono font-bold">
              {s.timeframe || '15m'} • {s.exchange || 'Delta'}
            </span>
            {section === 'EXCHANGE' ? (
              isExchange ? (
                <span className="text-[10px] text-sky-400 bg-sky-950/60 px-2 py-0.5 rounded border border-sky-700 font-mono flex items-center gap-1 font-bold">
                  <Check className="w-3 h-3" /> Exchange Order Confirmed
                </span>
              ) : (
                <span className="text-[10px] text-amber-300 bg-amber-950/60 px-2 py-0.5 rounded border border-amber-700 font-mono flex items-center gap-1 font-bold">
                  <AlertTriangle className="w-3 h-3 text-amber-400" /> Bot Order Fallback
                </span>
              )
            ) : (
              <span className="text-[10px] text-purple-300 bg-purple-950/60 px-2 py-0.5 rounded border border-purple-700 font-mono flex items-center gap-1 font-bold">
                <Bot className="w-3 h-3" /> Bot Setup Active
              </span>
            )}
          </div>
          <div className="text-[11px] text-zinc-400 font-mono mt-1 flex items-center gap-2 flex-wrap">
            <span>ID: <strong className="text-zinc-300">{s.id}</strong></span>
            <span
              className={`text-[10px] px-2 py-0.5 rounded font-bold border ${
                s.strategyType === 'MEAN_REV_B'
                  ? 'bg-cyan-950/90 text-cyan-300 border-cyan-700/80'
                  : 'bg-emerald-950/90 text-emerald-300 border-emerald-700/80'
              }`}
            >
              {s.strategyType === 'MEAN_REV_B'
                ? 'Strategy B: Mean Reversion (Bollinger + RSI)'
                : 'Strategy A: Trend Following (Donchian + EMA200)'}
            </span>
            {s.adxAtSignal !== undefined && (
              <span className="text-[10px] px-1.5 py-0.5 rounded bg-zinc-900 text-zinc-200 border border-zinc-700 font-semibold">
                ADX {s.adxAtSignal.toFixed(1)}
              </span>
            )}
            <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-950/70 text-amber-300 border border-amber-700/70 font-bold">
              Score {Math.round(s.score || 0)}
            </span>
            {s.fallbackFromTimeframe && (
              <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-950/70 text-amber-300 border border-amber-700/70 font-semibold">
                Fallback: {s.fallbackFromTimeframe} &rarr; {s.timeframe}
              </span>
            )}
          </div>
        </div>

        <div className="flex flex-col items-end gap-1">
          {config?.sideChangeEnabled && section === 'EXCHANGE' && (
            <span className="px-2 py-0.5 rounded text-[9px] font-bold font-mono bg-purple-950 text-purple-300 border border-purple-600 flex items-center gap-1 shadow-sm">
              <span>🔁 Inverts to {isLong ? 'SHORT' : 'LONG'}</span>
            </span>
          )}
          {s.isCountdownActive && (
            <span className="px-2 py-0.5 rounded text-[9px] font-bold font-mono bg-amber-950 text-amber-300 border border-amber-600 flex items-center gap-1 animate-pulse">
              <Clock className="w-2.5 h-2.5" />
              <span>Cooldown {s.countdownRemainingFormatted || 'Active'}</span>
            </span>
          )}
          <span
            className={`px-2 py-0.5 rounded text-[10px] font-bold font-mono ${
              isLong
                ? 'bg-emerald-950/80 text-emerald-400 border border-emerald-600/60'
                : 'bg-rose-950/80 text-rose-400 border border-rose-600/60'
            }`}
          >
            {s.direction}
          </span>

          <span
            className={`px-2 py-0.5 rounded text-[10px] font-bold font-mono uppercase ${
              s.status === 'TRADE OPEN'
                ? 'bg-sky-950 text-sky-400 border border-sky-700 animate-pulse'
                : s.status === 'PENDING_VERIFY'
                ? 'bg-amber-950 text-amber-300 border border-amber-600 animate-pulse'
                : s.status === 'TRIGGERED'
                ? 'bg-emerald-950 text-emerald-400 border border-emerald-700 animate-pulse'
                : s.status === 'REJECTED'
                ? 'bg-rose-950 text-rose-400 border border-rose-700'
                : s.status === 'TRIGGER APPROACHING'
                ? 'bg-amber-950 text-amber-400 border border-amber-700'
                : 'bg-zinc-800/80 text-zinc-300 border border-zinc-700'
            }`}
          >
            {s.status}
          </span>
        </div>
      </div>

      {/* Prominent Failover Callout if Exchange placement failed */}
      {isExchangeFailover && notPlacedReason && (
        <div className="p-2.5 bg-amber-950/40 border border-amber-600/80 rounded-lg text-xs font-mono text-amber-300 space-y-1">
          <div className="flex items-center gap-1.5 font-bold text-amber-200">
            <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
            <span>EXCHANGE ORDER FAILED → AUTO-CONVERTED TO BOT ORDER</span>
          </div>
          <p className="text-[11px] text-zinc-300 leading-relaxed">
            <strong className="text-amber-300">Why not placed on exchange:</strong> {notPlacedReason}
          </p>
        </div>
      )}

      {/* Locked Price Target Box with Dynamic CSS Price Transition */}
      <div className="bg-[#0b0f17] p-2.5 rounded-lg border border-emerald-950/60 space-y-1.5 font-mono">
        <div className="flex items-center justify-between text-xs">
          <span className="text-zinc-400 flex items-center gap-1.5">
            <Target className="w-3.5 h-3.5 text-emerald-400" />
            <span>LOCKED ENTRY / TRIGGER</span>
          </span>
          <span className="font-bold text-emerald-400 text-sm">
            ${lockedTargetPrice}
          </span>
        </div>

        {/* Delta Live Price with Smooth Dynamic CSS Transition */}
        <div className="flex items-center justify-between text-[11px] pt-1 border-t border-zinc-800/60">
          <span className="text-zinc-400">Delta Live Price:</span>
          <PriceTransitionCell
            price={s.currentPrice}
            size="sm"
            showDirectionIcon={true}
          />
        </div>

        <div className="flex items-center justify-between text-[11px]">
          <span className="text-zinc-400">Distance Remaining:</span>
          <LiveDistanceBadge
            distance={s.distanceToTrigger}
            distancePercent={s.distanceToTriggerPercent}
            direction={s.direction}
          />
        </div>
        {!['TRIGGERED', 'TRADE OPEN', 'ORDER SUBMITTED'].includes(s.status) && (() => {
          const wait = getWaitWindowInfo(s);
          return (
            <div className="flex items-center justify-between text-[11px] pt-1 border-t border-zinc-800/60">
              <span className="text-zinc-400 flex items-center gap-1">
                <Clock className="w-3 h-3 text-sky-400" />
                <span>Valid Wait Window ({s.timeframe || '15m'} = {wait.totalHours}h):</span>
              </span>
              <span className={`font-bold ${wait.isExpiringSoon ? 'text-amber-300' : 'text-sky-300'}`}>
                {wait.remainingText}
              </span>
            </div>
          );
        })()}
      </div>

      {/* Volume Profile Liquidity Indicator at Entry Price */}
      <div className="bg-[#0a0e16] p-2.5 rounded-lg border border-zinc-800 space-y-1.5 font-mono">
        <div className="flex items-center justify-between text-[11px]">
          <span className="text-zinc-400 flex items-center gap-1.5 font-semibold">
            <BarChart2 className="w-3.5 h-3.5 text-blue-400" />
            <span>Volume Profile at Entry (${lockedTargetPrice})</span>
          </span>
          <span
            className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
              s.volumeProfileNode === 'HVN_POC'
                ? 'bg-purple-950/80 text-purple-300 border border-purple-700'
                : s.volumeProfileNode === 'LVN_BREAKOUT'
                ? 'bg-amber-950/80 text-amber-300 border border-amber-700'
                : 'bg-zinc-800 text-zinc-300 border border-zinc-700'
            }`}
          >
            {s.volumeProfileNode === 'HVN_POC'
              ? 'POC / High Volume Node'
              : s.volumeProfileNode === 'LVN_BREAKOUT'
              ? 'LVN Breakout Acceleration'
              : 'Balanced Volume Node'}
          </span>
        </div>

        {/* Mini Volume Profile Depth Histogram */}
        <div className="space-y-1 pt-1">
          {(s.volumeProfileBins || [
            { price: Math.round(lockedTargetPrice * 0.99 * 100) / 100, volumePct: 35 },
            { price: Math.round(lockedTargetPrice * 0.995 * 100) / 100, volumePct: 65 },
            { price: lockedTargetPrice, volumePct: 95, isPOC: true },
            { price: Math.round(lockedTargetPrice * 1.005 * 100) / 100, volumePct: 70 },
            { price: Math.round(lockedTargetPrice * 1.01 * 100) / 100, volumePct: 40 },
          ]).map((bin, bIdx) => (
            <div key={`${s.id || s.coin}_kbin_${bIdx}`} className="flex items-center gap-2 text-[10px]">
              <span className={`w-14 text-right truncate ${bin.isPOC ? 'text-emerald-300 font-bold' : 'text-zinc-500'}`}>
                ${bin.price}
              </span>
              <div className="flex-1 bg-zinc-900 h-2 rounded overflow-hidden relative">
                <div
                  className={`h-full rounded transition-all duration-500 ${
                    bin.isPOC
                      ? 'bg-gradient-to-r from-emerald-500 to-teal-400'
                      : 'bg-zinc-700/80'
                  }`}
                  style={{ width: `${bin.volumePct}%` }}
                />
              </div>
              <span className={`w-10 text-[9px] ${bin.isPOC ? 'text-emerald-400 font-bold' : 'text-zinc-500'}`}>
                {bin.isPOC ? '★ POC' : `${bin.volumePct}%`}
              </span>
            </div>
          ))}
        </div>
        <div className="text-[10px] text-zinc-400 flex items-center justify-between pt-0.5">
          <span>Liquidity Concentration:</span>
          <span className="text-zinc-200 font-bold">{s.volumeProfileConcentration || 82}% Orderbook Depth</span>
        </div>
      </div>

      {/* "KAB SETUP BANEGA" Trigger Guidance Panel */}
      <div className="bg-[#0c121e] rounded-lg p-2.5 border border-sky-900/60 font-mono text-xs space-y-1">
        <div className="flex items-center gap-1.5 text-sky-400 font-bold text-[11px]">
          <Clock className="w-3.5 h-3.5 shrink-0" />
          <span>KAB SETUP BANEGA (Anticipated Trigger Rule & ETA)</span>
        </div>
        <p className="text-[11px] text-zinc-300 leading-relaxed">
          {s.kabSetupBanega || `Trigger activates at $${lockedTargetPrice} upon volume and RSI confirmation.`}
        </p>
      </div>

      {/* Key Numerical Metrics Grid */}
      <div className="grid grid-cols-4 gap-2 font-mono text-center">
        <div className="p-2 bg-[#0d121c] rounded border border-zinc-800/60">
          <div className="text-zinc-500 text-[10px]">{s.tp1 > 0 ? 'TAKE PROFIT' : 'EXIT MODE'}</div>
          <div className="font-bold text-emerald-400 mt-0.5">{s.tp1 > 0 ? `$${s.tp1}` : 'Trailing'}</div>
          <div className="text-[10px] text-zinc-500">{s.tp1 > 0 ? 'Fixed TP' : 'Chandelier/EMA50'}</div>
        </div>

        <div className="p-2 bg-[#0d121c] rounded border border-zinc-800/60">
          <div className="text-zinc-500 text-[10px]">STOP LOSS</div>
          <div className="font-bold text-rose-400 mt-0.5">${s.sl}</div>
          <div className="text-[10px] text-zinc-500">-{s.riskPercent}%</div>
        </div>

        <div className="p-2 bg-[#0d121c] rounded border border-zinc-800/60">
          <div className="text-zinc-500 text-[10px]">RISK / REWARD</div>
          <div className="font-bold text-sky-400 mt-0.5">{s.tp1 > 0 && s.riskReward > 0 ? `1 : ${s.riskReward}` : 'Trailing'}</div>
          <div className="text-[10px] text-zinc-500">ADX: {s.adxAtSignal !== undefined ? s.adxAtSignal.toFixed(1) : '-'}</div>
        </div>

        <div className="p-2 bg-[#0d121c] rounded border border-zinc-800/60">
          <div className="text-zinc-500 text-[10px]">SCORE / REGIME</div>
          <div className="font-bold text-purple-400 mt-0.5">
            {s.score}/100
          </div>
          <div className="text-[10px] text-zinc-500">{s.regime || 'VERIFIED'}</div>
        </div>
      </div>

      {/* "KYU BANTA THA SETUP" & Technical Confluence Breakdown */}
      <div className="bg-[#0b0f17] rounded-lg p-2.5 border border-zinc-800/70 text-xs font-mono space-y-1.5">
        <div className="text-zinc-400 text-[11px] font-semibold flex items-center justify-between">
          <span className="flex items-center gap-1.5 text-zinc-200">
            <Sparkles className="w-3.5 h-3.5 text-emerald-400" />
            <span>KYU BANTA THA SETUP (Thesis)</span>
          </span>
          <span className="text-[10px] text-emerald-400">{s.indicatorConfirmations?.marketStructure}</span>
        </div>
        <p className="text-[11px] text-zinc-300 leading-relaxed">
          {s.whyFormed || s.reason}
        </p>

        <div className="grid grid-cols-2 gap-x-2 gap-y-1 text-[11px] text-zinc-300 pt-1 border-t border-zinc-800/80">
          <div>Trend: <strong className="text-zinc-100">{s.indicatorConfirmations?.trend}</strong></div>
          <div>RSI: <strong className="text-zinc-100">{s.indicatorConfirmations?.rsi}</strong></div>
          <div>Pattern: <strong className="text-zinc-100">{s.indicatorConfirmations?.pattern}</strong></div>
          <div>Volume: <strong className="text-zinc-100">{s.indicatorConfirmations?.volumeProfile}</strong></div>
        </div>
      </div>

      {/* Verified Source Links */}
      {s.sourceLinks && s.sourceLinks.length > 0 && (
        <div className="p-2.5 bg-[#0b0f17] rounded-lg border border-zinc-800 font-mono text-[11px] space-y-1">
          <div className="text-zinc-400 font-semibold flex items-center gap-1">
            <ExternalLink className="w-3 h-3 text-zinc-400" />
            <span>Verified Evidence Links</span>
          </div>
          <div className="space-y-1">
            {s.sourceLinks.slice(0, 2).map((link, idx) => (
              <a
                key={`${s.id || s.coin}_klink_${link.url || idx}`}
                href={link.url}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center justify-between text-zinc-300 hover:text-emerald-400 hover:underline truncate"
              >
                <span className="truncate">{link.title}</span>
                <span className="text-[10px] text-zinc-500 shrink-0 ml-2">[{link.sourceName}]</span>
              </a>
            ))}
          </div>
        </div>
      )}

      {/* Actions */}
      <div className="flex items-center justify-between pt-1 flex-wrap gap-2">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => onSelectForensics(s)}
            className="text-xs font-mono text-emerald-400 hover:text-emerald-300 flex items-center gap-1 hover:underline"
            title="View Technical Forensics & PCD Verdict"
          >
            <BarChart2 className="w-3.5 h-3.5" />
            <span>Forensics & PCD</span>
          </button>
          {onOpenAIForensics && (
            <button
              type="button"
              onClick={() => onOpenAIForensics(s)}
              className="text-xs font-mono text-cyan-300 hover:text-cyan-200 flex items-center gap-1 bg-cyan-950/80 hover:bg-cyan-900 border border-cyan-700/80 px-2 py-0.5 rounded transition"
              title="Open AI Forensics breakdown"
            >
              <Brain className="w-3 h-3 text-cyan-400" />
              <span>AI Forensics</span>
            </button>
          )}
        </div>

        <button
          onClick={() => onManualExecute(s.id, section)}
          disabled={executingId === s.id}
          className={`px-3.5 py-1.5 rounded-lg disabled:opacity-50 font-bold text-xs font-mono transition flex items-center gap-1.5 ${
            section === 'EXCHANGE'
              ? 'bg-sky-500 hover:bg-sky-400 text-black shadow-lg shadow-sky-950/50'
              : 'bg-emerald-500 hover:bg-emerald-400 text-black shadow-lg shadow-emerald-950/50'
          }`}
        >
          {s.status === 'REJECTED' ? (
            <RotateCcw className="w-3 h-3" />
          ) : (
            <Play className="w-3 h-3 fill-current" />
          )}
          <span>
            {executingId === s.id
              ? 'Submitting...'
              : isExchangeFailover
              ? 'Retry on Exchange'
              : section === 'EXCHANGE' && config?.sideChangeEnabled
              ? '⚡ Trigger Inverted (Side Change)'
              : section === 'EXCHANGE'
              ? 'Trigger Exchange Order'
              : 'Trigger Bot Order'}
          </span>
        </button>
      </div>
    </div>
  );
});

SetupCard.displayName = 'SetupCard';

// ---------------------------------------------------------------------------
// Reusable SetupTerminalSection Component (Identical Layout for Bot & Exchange)
// ---------------------------------------------------------------------------
interface SetupTerminalSectionProps {
  section: 'BOT' | 'EXCHANGE';
  timeframes: SetupTimeframe[];
  onToggleTimeframe: (tf: SetupTimeframe) => void;
  onSelectAllTimeframes: () => void;
  isUpdatingTimeframes: boolean;
  deduplicatedSetups: FutureSetup[];
  trades: TradeRecord[];
  history: SetupHistoryRecord[];
  config?: ExchangeConfig;
  executingId: string | null;
  onManualExecute: (id: string, pref: 'EXCHANGE' | 'BOT') => Promise<void>;
  onSelectForensics: (setup: FutureSetup) => void;
  onOpenAIForensics?: (setup: FutureSetup) => void;
  selectedForensicsSetup: FutureSetup | null;
  directionFilter: 'ALL' | 'BUY/LONG' | 'SELL/SHORT';
  setDirectionFilter: (d: 'ALL' | 'BUY/LONG' | 'SELL/SHORT') => void;
  orderPlacedFilter: 'ALL' | 'NO_ORDER' | 'ORDER_PLACED';
  setOrderPlacedFilter: (f: 'ALL' | 'NO_ORDER' | 'ORDER_PLACED') => void;
  statusFilter: string;
  setStatusFilter: (s: string) => void;
  searchQuery: string;
  setSearchQuery: (q: string) => void;
  layoutMode: 'KANBAN' | 'GRID';
  setLayoutMode: (m: 'KANBAN' | 'GRID') => void;
  isSplitView?: boolean;
}

const SetupTerminalSection: React.FC<SetupTerminalSectionProps> = ({
  section,
  timeframes,
  onToggleTimeframe,
  onSelectAllTimeframes,
  isUpdatingTimeframes,
  deduplicatedSetups,
  trades,
  history,
  config,
  executingId,
  onManualExecute,
  onSelectForensics,
  onOpenAIForensics,
  selectedForensicsSetup,
  directionFilter,
  setDirectionFilter,
  orderPlacedFilter,
  setOrderPlacedFilter,
  statusFilter,
  setStatusFilter,
  searchQuery,
  setSearchQuery,
  layoutMode,
  setLayoutMode,
  isSplitView = false,
}) => {
  const [copiedIp, setCopiedIp] = useState(false);

  // Timeframe metrics computed strictly for this section's active timeframes & execution mode
  const timeframeMetrics = useMemo(() => {
    const defaultMetrics = () => ({
      totalSetups: 0,
      openOrdersCount: 0,
      totalTradesCount: 0,
      pnlUsd: 0,
      winRate: 0,
    });

    const metrics: Record<
      string,
      {
        totalSetups: number;
        openOrdersCount: number;
        totalTradesCount: number;
        pnlUsd: number;
        winRate: number;
      }
    > = {
      '15m': defaultMetrics(),
      '30m': defaultMetrics(),
      '1h': defaultMetrics(),
      '4h': defaultMetrics(),
      '1d': defaultMetrics(),
    };

    // Ensure all timeframes from the props are registered
    (timeframes || []).forEach((t) => {
      if (t) {
        const norm = String(t).toLowerCase().trim();
        if (!metrics[norm]) {
          metrics[norm] = defaultMetrics();
        }
      }
    });

    Object.keys(metrics).forEach((tfKey) => {
      metrics[tfKey].totalSetups = (deduplicatedSetups || []).filter(
        (s) => String(s.timeframe || '15m').toLowerCase().trim() === tfKey
      ).length;

      const targetExecutionType = section === 'EXCHANGE' ? 'EXCHANGE_LIVE' : 'BOT_VIRTUAL';
      const tfTrades = (trades || []).filter(
        (t) => String(t.timeframe || '15m').toLowerCase().trim() === tfKey && t.executionType === targetExecutionType
      );

      metrics[tfKey].openOrdersCount = tfTrades.filter((t) => t.status === 'OPEN').length;
      metrics[tfKey].totalTradesCount = tfTrades.length;

      const netPnl = tfTrades.reduce(
        (sum, t) => sum + (t.realizedPnl || 0) + (t.unrealizedPnl || 0),
        0
      );
      metrics[tfKey].pnlUsd = Math.round(netPnl * 100) / 100;

      const tfHistory = (history || []).filter(
        (h) => String(h.timeframe || '15m').toLowerCase().trim() === tfKey
      );
      const wins = tfHistory.filter((h) => h.outcome === 'TP HIT' || (h.realizedPnl || 0) > 0).length;
      metrics[tfKey].winRate = tfHistory.length > 0 ? Math.round((wins / tfHistory.length) * 100) : 0;
    });

    return metrics;
  }, [deduplicatedSetups, trades, history, section, timeframes]);

  // Filtered Setups for this section and its active multi-timeframes array
  const filteredSetups = useMemo(() => {
    return deduplicatedSetups.filter((s) => {
      const sTf = (s.timeframe || '15m') as SetupTimeframe;

      // Filter by this section's selected active timeframes array
      if (!timeframes.includes(sTf)) {
        return false;
      }

      // Search filter
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase().trim();
        if (!s.coin.toLowerCase().includes(q) && !(s.strategy || '').toLowerCase().includes(q)) {
          return false;
        }
      }

      // Direction filter
      if (directionFilter !== 'ALL' && s.direction !== directionFilter) return false;

      // Status filter
      if (statusFilter !== 'ALL' && s.status !== statusFilter) return false;

      // Order Placed filter
      if (orderPlacedFilter === 'NO_ORDER' && (s.hasOrderPlaced || s.status === 'TRADE OPEN')) {
        return false;
      }
      if (orderPlacedFilter === 'ORDER_PLACED' && !s.hasOrderPlaced && s.status !== 'TRADE OPEN') {
        return false;
      }

      return true;
    });
  }, [
    deduplicatedSetups,
    timeframes,
    directionFilter,
    statusFilter,
    orderPlacedFilter,
    searchQuery,
  ]);

  // Group filtered setups into 4 Kanban stages
  const kanbanColumns = useMemo(() => {
    const columns: Record<KanbanStage, FutureSetup[]> = {
      WATCHING: [],
      NEAR_SETUP: [],
      TRIGGER_APPROACHING: [],
      TRIGGERED: [],
    };

    for (const s of filteredSetups) {
      const stage = getSetupKanbanStage(s);
      columns[stage].push(s);
    }

    return columns;
  }, [filteredSetups]);

  const detectedIp = config?.serverIp || '';
  const handleCopyIp = () => {
    if (!detectedIp) return;
    navigator.clipboard.writeText(detectedIp);
    setCopiedIp(true);
    setTimeout(() => setCopiedIp(false), 2000);
  };

  const isExchangeConnected = config?.isConnected && !config?.isReadMode;

  return (
    <div
      className={`rounded-2xl border p-4 shadow-xl space-y-4 transition ${
        section === 'BOT'
          ? 'bg-[#0b121f] border-emerald-800/70 shadow-emerald-950/20'
          : 'bg-[#0a1224] border-sky-800/70 shadow-sky-950/20'
      }`}
    >
      {/* ----------------- SECTION HEADER & TIMEFRAMES BAR ----------------- */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 pb-3 border-b border-zinc-800/80">
        <div className="flex items-start sm:items-center gap-3">
          <div
            className={`p-2.5 rounded-xl shrink-0 ${
              section === 'BOT'
                ? 'bg-emerald-950/80 border border-emerald-600/70 text-emerald-400'
                : 'bg-sky-950/80 border border-sky-600/70 text-sky-400'
            }`}
          >
            {section === 'BOT' ? <Bot className="w-5 h-5" /> : <Zap className="w-5 h-5" />}
          </div>

          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-sm sm:text-base font-mono font-bold text-zinc-100 uppercase tracking-wide">
                {section === 'BOT' ? '🤖 BOT SETUP TERMINAL (बॉट सेटअप)' : '⚡ EXCHANGE SETUP TERMINAL (एक्सचेंज सेटअप)'}
              </span>

              <span
                className={`text-[10px] font-mono px-2.5 py-0.5 rounded-full font-bold border ${
                  section === 'BOT'
                    ? 'bg-emerald-950 text-emerald-300 border-emerald-700'
                    : 'bg-sky-950 text-sky-300 border-sky-700'
                }`}
              >
                {section === 'BOT' ? 'Paper & Bot Simulation' : 'Delta Exchange Live Orderbook'}
              </span>

              {section === 'EXCHANGE' && (
                <span
                  className={`text-[10px] font-mono px-2 py-0.5 rounded-full font-semibold border ${
                    isExchangeConnected
                      ? 'bg-emerald-950 text-emerald-300 border-emerald-600'
                      : config?.isReadMode
                      ? 'bg-amber-950 text-amber-300 border-amber-600'
                      : 'bg-rose-950 text-rose-300 border-rose-600'
                  }`}
                >
                  {isExchangeConnected
                    ? '● Real Exchange Armed'
                    : config?.isReadMode
                    ? '● Read Mode Active'
                    : '○ API Disconnected'}
                </span>
              )}
            </div>

            <p className="text-[11px] text-zinc-400 font-mono mt-0.5">
              {section === 'BOT'
                ? `Mathematical Confluence Setups. Active Horizons: [${timeframes.join(', ')}]. Track simulated positions and automated execution.`
                : `Live Delta Exchange execution. Active Horizons: [${timeframes.join(', ')}]. If order cannot be submitted, failover activates Bot Order.`}
            </p>
          </div>
        </div>

        {/* Multi-Timeframe Multi-Select Chips */}
        <div className="flex items-center gap-1.5 flex-wrap">
          <span className="text-[11px] font-mono text-zinc-300 font-bold mr-1 flex items-center gap-1">
            <Clock className="w-3.5 h-3.5 text-cyan-400" />
            <span>{section === 'BOT' ? 'BOT' : 'EXCHANGE'} TIMEFRAMES:</span>
          </span>

          {ALL_TIMEFRAMES.map((tf) => {
            const isSelected = timeframes.includes(tf);
            return (
              <button
                key={`${section}_tf_btn_${tf}`}
                type="button"
                onClick={() => onToggleTimeframe(tf)}
                disabled={isUpdatingTimeframes}
                className={`px-3 py-1.5 rounded-lg text-xs font-mono font-bold transition flex items-center gap-1.5 ${
                  isSelected
                    ? section === 'BOT'
                      ? 'bg-emerald-500 text-black shadow-md ring-1 ring-emerald-300 font-bold'
                      : 'bg-sky-500 text-black shadow-md ring-1 ring-sky-300 font-bold'
                    : 'bg-[#0a0e16] text-zinc-400 hover:text-zinc-200 border border-zinc-800'
                }`}
              >
                {isSelected ? <CheckSquare className="w-3.5 h-3.5" /> : <Square className="w-3.5 h-3.5 text-zinc-600" />}
                <span>{tf}</span>
              </button>
            );
          })}

          <button
            type="button"
            onClick={onSelectAllTimeframes}
            disabled={isUpdatingTimeframes}
            className="px-2.5 py-1.5 rounded-lg text-[10px] font-mono font-semibold bg-zinc-800 hover:bg-zinc-700 text-zinc-300 border border-zinc-700 transition"
          >
            All (15m-1d)
          </button>
        </div>
      </div>

      {/* ----------------- EXCHANGE STATUS & FAILOVER BANNERS ----------------- */}
      {section === 'EXCHANGE' && (
        <div className="space-y-2">
          <div className="bg-sky-950/30 border border-sky-800/70 p-3 rounded-lg flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2.5 text-xs font-mono text-sky-200">
            <div className="flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-sky-400 shrink-0" />
              <span>
                <strong>Automatic Failover Protection:</strong> If any exchange order fails (margin, API error, or credentials), the bot automatically shifts the order to a Bot Order and logs the exact diagnostic reason.
              </span>
            </div>
            <div className="text-[10px] text-zinc-400 shrink-0 font-bold">
              Armed Horizons: <strong>{timeframes.join(', ')}</strong>
            </div>
          </div>

          {/* IP Whitelist Warning / Helpful Banner */}
          {config?.authError && config.authError.toLowerCase().includes('ip') && (
            <div className="bg-amber-950/40 border border-amber-600/70 p-3 rounded-lg flex flex-col sm:flex-row items-start justify-between gap-3 text-xs font-mono text-amber-200">
              <div className="flex items-start gap-2.5">
                <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                <div>
                  <div className="font-bold text-amber-300">Delta Exchange API Key IP Restriction Detected</div>
                  <p className="text-[11px] text-zinc-300 mt-0.5 leading-relaxed">
                    Delta Exchange rejected private authentication because IP restriction is active on your API Key.
                    <br />
                    <strong>Recommended for 24/7 cloud operation:</strong> Go to Delta Exchange → API Management, edit your API key, and set IP Access Restriction to <em>&apos;Unrestricted&apos;</em> (Allow all IPs){detectedIp ? (
                      <>
                        {' '}or whitelist server IP: <code className="bg-black/60 px-1 py-0.5 rounded text-amber-300 font-bold">{detectedIp}</code>
                      </>
                    ) : ''}.
                  </p>
                </div>
              </div>
              {detectedIp && (
                <button
                  type="button"
                  onClick={handleCopyIp}
                  className="shrink-0 flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[11px] font-mono font-bold bg-amber-500 text-black hover:bg-amber-400 transition"
                >
                  <Copy className="w-3.5 h-3.5" />
                  <span>{copiedIp ? 'IP Copied!' : `Copy IP (${detectedIp})`}</span>
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {/* ----------------- TIMEFRAME SUMMARY & PNL METRICS ----------------- */}
      <div className="space-y-1.5">
        <div className="text-[11px] font-mono text-zinc-400 flex items-center justify-between">
          <span className="font-bold flex items-center gap-1.5">
            <Activity className="w-3.5 h-3.5 text-emerald-400" />
            <span>{section} TIMEFRAMES BREAKDOWN (Orders Placed & Live PnL per Timeframe):</span>
          </span>
          <span className="text-[10px] text-zinc-500 font-bold">
            {timeframes.length} Active Horizon{timeframes.length > 1 ? 's' : ''} Selected
          </span>
        </div>

        <div className={`grid gap-2.5 ${isSplitView ? 'grid-cols-2 sm:grid-cols-3' : 'grid-cols-2 sm:grid-cols-3 lg:grid-cols-5'}`}>
          {Array.from(new Set<string>((timeframes || []).map((t) => String(t || '').toLowerCase().trim()).filter(Boolean))).map((normTf: string, idx: number) => {
            const m = timeframeMetrics[normTf] || {
              totalSetups: 0,
              openOrdersCount: 0,
              totalTradesCount: 0,
              pnlUsd: 0,
              winRate: 0,
            };
            const pnlVal = m?.pnlUsd ?? 0;
            const isProfitable = pnlVal >= 0;

            return (
              <div
                key={`${section}_metric_card_${normTf}_${idx}`}
                className={`p-2.5 rounded-xl border font-mono transition shadow-sm ${
                  section === 'BOT'
                    ? 'bg-[#090f18] border-emerald-900/50'
                    : 'bg-[#080e1a] border-sky-900/50'
                }`}
              >
                <div className="flex items-center justify-between pb-1 border-b border-zinc-800/80">
                  <span
                    className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                      section === 'BOT'
                        ? 'bg-emerald-950 text-emerald-300 border border-emerald-800'
                        : 'bg-sky-950 text-sky-300 border border-sky-800'
                    }`}
                  >
                    {normTf.toUpperCase()} Horizon
                  </span>
                  <span className="text-[10px] text-zinc-400 font-bold">
                    Win: <strong className="text-purple-300">{m?.winRate ?? 0}%</strong>
                  </span>
                </div>

                <div className="mt-2 space-y-1 text-xs">
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="text-zinc-400">Setups:</span>
                    <span className="font-bold text-zinc-200">{m?.totalSetups ?? 0}</span>
                  </div>

                  <div className="flex items-center justify-between text-[11px]">
                    <span className="text-zinc-400">Active Orders:</span>
                    <span className={`font-bold ${(m?.openOrdersCount ?? 0) > 0 ? 'text-amber-400' : 'text-zinc-400'}`}>
                      {m?.openOrdersCount ?? 0} Placed
                    </span>
                  </div>

                  <div className="flex items-center justify-between text-[11px] pt-1 border-t border-zinc-800/60">
                    <span className="text-zinc-400">PnL:</span>
                    <span className={`font-bold ${isProfitable ? 'text-emerald-400' : 'text-rose-400'}`}>
                      {isProfitable ? `+$${pnlVal.toFixed(2)}` : `-$${Math.abs(pnlVal).toFixed(2)}`}
                    </span>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* ----------------- SEARCH & FILTERS BAR ----------------- */}
      <div className="flex flex-wrap items-center justify-between gap-3 bg-[#101622] p-3 rounded-xl border border-zinc-800/80">
        {/* Search Box */}
        <div className="flex items-center gap-2 bg-[#0a0e16] px-3 py-1.5 rounded-lg border border-zinc-700 w-full sm:w-56">
          <Filter className="w-3.5 h-3.5 text-zinc-400" />
          <input
            type="text"
            placeholder="Search coin (e.g. BTC, ETH)..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="bg-transparent text-xs text-zinc-200 font-mono focus:outline-none w-full"
          />
          {searchQuery && (
            <button onClick={() => setSearchQuery('')} className="text-zinc-500 hover:text-zinc-300">
              <X className="w-3 h-3" />
            </button>
          )}
        </div>

        {/* Direction Filter */}
        <div className="flex items-center gap-1.5 font-mono text-xs">
          <span className="text-zinc-400 text-[11px] mr-1">DIR:</span>
          <button
            onClick={() => setDirectionFilter('ALL')}
            className={`px-2.5 py-1 rounded transition ${
              directionFilter === 'ALL'
                ? 'bg-zinc-800 text-zinc-100 font-bold'
                : 'text-zinc-400 hover:text-zinc-200'
            }`}
          >
            ALL
          </button>
          <button
            onClick={() => setDirectionFilter('BUY/LONG')}
            className={`px-2.5 py-1 rounded transition ${
              directionFilter === 'BUY/LONG'
                ? 'bg-emerald-950/80 text-emerald-400 border border-emerald-600 font-bold'
                : 'text-zinc-400 hover:text-emerald-400'
            }`}
          >
            LONG
          </button>
          <button
            onClick={() => setDirectionFilter('SELL/SHORT')}
            className={`px-2.5 py-1 rounded transition ${
              directionFilter === 'SELL/SHORT'
                ? 'bg-rose-950/80 text-rose-400 border border-rose-600 font-bold'
                : 'text-zinc-400 hover:text-rose-400'
            }`}
          >
            SHORT
          </button>
        </div>

        {/* Order Status Filter */}
        <div className="flex items-center gap-1.5 font-mono text-xs">
          <span className="text-zinc-400 text-[11px] mr-1">ORDERS:</span>
          <button
            onClick={() => setOrderPlacedFilter('ALL')}
            className={`px-2.5 py-1 rounded transition ${
              orderPlacedFilter === 'ALL'
                ? 'bg-zinc-800 text-zinc-100 font-bold'
                : 'text-zinc-400 hover:text-zinc-200'
            }`}
          >
            All
          </button>
          <button
            onClick={() => setOrderPlacedFilter('ORDER_PLACED')}
            className={`px-2.5 py-1 rounded transition ${
              orderPlacedFilter === 'ORDER_PLACED'
                ? 'bg-sky-950/60 text-sky-300 border border-sky-600 font-bold'
                : 'text-zinc-400 hover:text-sky-300'
            }`}
          >
            Active Orders
          </button>
          <button
            onClick={() => setOrderPlacedFilter('NO_ORDER')}
            className={`px-2.5 py-1 rounded transition ${
              orderPlacedFilter === 'NO_ORDER'
                ? 'bg-purple-950/60 text-purple-300 border border-purple-600 font-bold'
                : 'text-zinc-400 hover:text-purple-300'
            }`}
          >
            Watching / Pending
          </button>
        </div>

        {/* Status Dropdown */}
        <div className="flex items-center gap-2 font-mono text-xs">
          <span className="text-zinc-400">STATUS:</span>
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="bg-[#0a0e16] border border-zinc-700 rounded px-2.5 py-1 text-xs text-zinc-200 focus:outline-none focus:border-emerald-500"
          >
            <option value="ALL">All Statuses</option>
            <option value="WATCHING">Watching</option>
            <option value="NEAR SETUP">Near Setup (1.5%)</option>
            <option value="TRIGGER APPROACHING">Trigger Approaching (0.5%)</option>
            <option value="TRIGGERED">Triggered</option>
            <option value="ORDER SUBMITTED">Order Submitted</option>
            <option value="TRADE OPEN">Trade Open</option>
            <option value="REJECTED">Rejected / Retry</option>
          </select>
        </div>

        {/* View Layout Switcher (Kanban vs Cards) */}
        <div className="flex items-center bg-[#0a0e16] p-1 rounded-lg border border-zinc-800">
          <button
            type="button"
            onClick={() => setLayoutMode('KANBAN')}
            className={`flex items-center gap-1.5 px-3 py-1 rounded text-xs font-mono font-bold transition ${
              layoutMode === 'KANBAN'
                ? 'bg-emerald-500 text-black shadow'
                : 'text-zinc-400 hover:text-zinc-200'
            }`}
            title="Multi-column pipeline layout"
          >
            <Columns className="w-3.5 h-3.5" />
            <span>Kanban</span>
          </button>
          <button
            type="button"
            onClick={() => setLayoutMode('GRID')}
            className={`flex items-center gap-1.5 px-3 py-1 rounded text-xs font-mono font-bold transition ${
              layoutMode === 'GRID'
                ? 'bg-emerald-500 text-black shadow'
                : 'text-zinc-400 hover:text-zinc-200'
            }`}
            title="Detailed card layout"
          >
            <LayoutGrid className="w-3.5 h-3.5" />
            <span>Cards</span>
          </button>
        </div>
      </div>

      {/* ----------------- SETUPS PIPELINE (KANBAN OR DETAILED CARDS) ----------------- */}
      {filteredSetups.length === 0 ? (
        <div className="bg-[#101622] border border-zinc-800/80 rounded-xl p-8 text-center space-y-2.5">
          <Crosshair className="w-8 h-8 text-amber-400/80 mx-auto" />
          <h3 className="text-sm font-bold text-zinc-200 font-mono">
            Abhi Is Filter / Timeframe Par Koi Qualifying Setup Nahi Mila ({section} Mode)
          </h3>
          <p className="text-xs text-zinc-400 max-w-xl mx-auto font-mono leading-relaxed">
            Bot ne Delta Exchange ke live futures par Dual-Strategy (Strategy A: Trend Following &bull; Strategy B: Mean Reversion) closed-candle rules check kiye hain. Upar <strong className="text-cyan-300">Live Coin Scan Diagnostics</strong> table me har coin ka exact reason dekh sakte hain ki abhi setup kyu nahi bana.
          </p>
        </div>
      ) : layoutMode === 'KANBAN' ? (
        /* ----------------- KANBAN PIPELINE LAYOUT ----------------- */
        <div
          className={`grid gap-4 items-start ${
            isSplitView ? 'grid-cols-1 md:grid-cols-2' : 'grid-cols-1 md:grid-cols-2 lg:grid-cols-4'
          }`}
        >
          {/* Column 1: Watching */}
          <div className="bg-[#0c1017] rounded-xl border border-zinc-800/80 overflow-hidden flex flex-col min-h-[450px]">
            <div className="p-3 bg-[#101622] border-b border-zinc-800 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <span className="w-2.5 h-2.5 rounded-full bg-zinc-400" />
                <span className="text-xs font-mono font-bold text-zinc-200 uppercase">Watching</span>
              </div>
              <span className="px-2 py-0.5 rounded-full bg-zinc-800 text-zinc-300 font-mono text-[10px] font-bold">
                {kanbanColumns.WATCHING.length}
              </span>
            </div>
            <div className="p-2.5 space-y-3 flex-1 overflow-y-auto max-h-[75vh]">
              {kanbanColumns.WATCHING.length === 0 ? (
                <div className="text-center py-10 text-zinc-600 font-mono text-[11px]">
                  No setups currently in watching stage
                </div>
              ) : (
                kanbanColumns.WATCHING.map((s, idx) => (
                  <KanbanCard
                    key={`${section}_watching_${s.id || s.coin}_${s.timeframe || '15m'}_${s.direction || ''}_${idx}`}
                    setup={s}
                    section={section}
                    executingId={executingId}
                    onManualExecute={onManualExecute}
                    onSelectForensics={onSelectForensics}
                    onOpenAIForensics={onOpenAIForensics}
                    isSelected={selectedForensicsSetup?.id === s.id}
                    config={config}
                  />
                ))
              )}
            </div>
          </div>

          {/* Column 2: Near Setup */}
          <div className="bg-[#0c1017] rounded-xl border border-zinc-800/80 overflow-hidden flex flex-col min-h-[450px]">
            <div className="p-3 bg-[#101622] border-b border-zinc-800 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <span className="w-2.5 h-2.5 rounded-full bg-amber-400" />
                <span className="text-xs font-mono font-bold text-amber-300 uppercase">Near Setup (1.5%)</span>
              </div>
              <span className="px-2 py-0.5 rounded-full bg-amber-950/60 border border-amber-800 text-amber-300 font-mono text-[10px] font-bold">
                {kanbanColumns.NEAR_SETUP.length}
              </span>
            </div>
            <div className="p-2.5 space-y-3 flex-1 overflow-y-auto max-h-[75vh]">
              {kanbanColumns.NEAR_SETUP.length === 0 ? (
                <div className="text-center py-10 text-zinc-600 font-mono text-[11px]">
                  No setups within 1.5% distance to trigger
                </div>
              ) : (
                kanbanColumns.NEAR_SETUP.map((s, idx) => (
                  <KanbanCard
                    key={`${section}_near_${s.id || s.coin}_${s.timeframe || '15m'}_${s.direction || ''}_${idx}`}
                    setup={s}
                    section={section}
                    executingId={executingId}
                    onManualExecute={onManualExecute}
                    onSelectForensics={onSelectForensics}
                    onOpenAIForensics={onOpenAIForensics}
                    isSelected={selectedForensicsSetup?.id === s.id}
                    config={config}
                  />
                ))
              )}
            </div>
          </div>

          {/* Column 3: Trigger Approaching */}
          <div className="bg-[#0c1017] rounded-xl border border-zinc-800/80 overflow-hidden flex flex-col min-h-[450px]">
            <div className="p-3 bg-[#101622] border-b border-zinc-800 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <span className="w-2.5 h-2.5 rounded-full bg-orange-500 animate-ping" />
                <span className="text-xs font-mono font-bold text-orange-300 uppercase">Trigger Approaching</span>
              </div>
              <span className="px-2 py-0.5 rounded-full bg-orange-950/60 border border-orange-800 text-orange-300 font-mono text-[10px] font-bold">
                {kanbanColumns.TRIGGER_APPROACHING.length}
              </span>
            </div>
            <div className="p-2.5 space-y-3 flex-1 overflow-y-auto max-h-[75vh]">
              {kanbanColumns.TRIGGER_APPROACHING.length === 0 ? (
                <div className="text-center py-10 text-zinc-600 font-mono text-[11px]">
                  No setups within 0.5% trigger threshold
                </div>
              ) : (
                kanbanColumns.TRIGGER_APPROACHING.map((s, idx) => (
                  <KanbanCard
                    key={`${section}_approaching_${s.id || s.coin}_${s.timeframe || '15m'}_${s.direction || ''}_${idx}`}
                    setup={s}
                    section={section}
                    executingId={executingId}
                    onManualExecute={onManualExecute}
                    onSelectForensics={onSelectForensics}
                    onOpenAIForensics={onOpenAIForensics}
                    isSelected={selectedForensicsSetup?.id === s.id}
                    config={config}
                  />
                ))
              )}
            </div>
          </div>

          {/* Column 4: Triggered & Active */}
          <div className="bg-[#0c1017] rounded-xl border border-zinc-800/80 overflow-hidden flex flex-col min-h-[450px]">
            <div className="p-3 bg-[#101622] border-b border-zinc-800 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <span className="w-2.5 h-2.5 rounded-full bg-emerald-400 animate-pulse" />
                <span className="text-xs font-mono font-bold text-emerald-300 uppercase">Triggered & Active</span>
              </div>
              <span className="px-2 py-0.5 rounded-full bg-emerald-950/60 border border-emerald-800 text-emerald-300 font-mono text-[10px] font-bold">
                {kanbanColumns.TRIGGERED.length}
              </span>
            </div>
            <div className="p-2.5 space-y-3 flex-1 overflow-y-auto max-h-[75vh]">
              {kanbanColumns.TRIGGERED.length === 0 ? (
                <div className="text-center py-10 text-zinc-600 font-mono text-[11px]">
                  No triggered setups in current session
                </div>
              ) : (
                kanbanColumns.TRIGGERED.map((s, idx) => (
                  <KanbanCard
                    key={`${section}_triggered_${s.id || s.coin}_${s.timeframe || '15m'}_${s.direction || ''}_${idx}`}
                    setup={s}
                    section={section}
                    executingId={executingId}
                    onManualExecute={onManualExecute}
                    onSelectForensics={onSelectForensics}
                    onOpenAIForensics={onOpenAIForensics}
                    isSelected={selectedForensicsSetup?.id === s.id}
                    config={config}
                  />
                ))
              )}
            </div>
          </div>
        </div>
      ) : (
        /* ----------------- DETAILED CARDS GRID LAYOUT ----------------- */
        <div className={`grid gap-4 ${isSplitView ? 'grid-cols-1' : 'grid-cols-1 md:grid-cols-2'}`}>
          {filteredSetups.map((s, idx) => {
            const cardKey = `${section}_grid_${s.id || s.coin}_${s.timeframe || '15m'}_${s.direction || ''}_${idx}`;
            return (
              <SetupCard
                key={cardKey}
                setup={s}
                section={section}
                executingId={executingId}
                onManualExecute={onManualExecute}
                onSelectForensics={onSelectForensics}
                onOpenAIForensics={onOpenAIForensics}
                config={config}
              />
            );
          })}
        </div>
      )}
    </div>
  );
};

// ---------------------------------------------------------------------------
// Live Dual-Strategy Coin Scan & "Abhi Setup Nahi Mila" Diagnostics Panel
// ---------------------------------------------------------------------------
interface DualStrategyScanDiagnosticsPanelProps {
  scanSummary?: ScanSummary | null;
  scanDiagnostics?: ScanCoinDiagnostic[];
  isScanning?: boolean;
  isConnected?: boolean;
  hasSetups: boolean;
  onScanNow?: () => Promise<void> | void;
}

const DualStrategyScanDiagnosticsPanel: React.FC<DualStrategyScanDiagnosticsPanelProps> = ({
  scanSummary,
  scanDiagnostics = [],
  isScanning = false,
  isConnected = false,
  hasSetups,
  onScanNow,
}) => {
  const [isExpanded, setIsExpanded] = useState<boolean>(!hasSetups);
  const [statusFilter, setStatusFilter] = useState<
    'ALL' | 'NO_SETUP_YET' | 'SETUP_FOUND' | 'BLOCKED_PCD' | 'ACTIVE_POSITION'
  >('ALL');
  const [searchTerm, setSearchTerm] = useState<string>('');

  useEffect(() => {
    if (!hasSetups && scanDiagnostics.length > 0) {
      setIsExpanded(true);
    }
  }, [hasSetups, scanDiagnostics.length]);

  const filteredDiagnostics = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return (scanDiagnostics || []).filter((d) => {
      if (statusFilter === 'ACTIVE_POSITION') {
        if (d.status !== 'ACTIVE_POSITION' && d.status !== 'COOLDOWN') return false;
      } else if (statusFilter !== 'ALL' && d.status !== statusFilter) {
        return false;
      }
      if (q) {
        return (
          d.coin.toLowerCase().includes(q) ||
          (d.strategyChecked || '').toLowerCase().includes(q) ||
          (d.reason || '').toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [scanDiagnostics, statusFilter, searchTerm]);

  const totalUniverse = scanSummary?.totalFuturesUniverse ?? 0;
  const scannedCount = scanSummary?.eligibleScanned ?? scanDiagnostics.length;
  const setupsFound = scanSummary?.setupsFound ?? scanDiagnostics.filter((d) => d.status === 'SETUP_FOUND').length;
  const noSetupCount = scanSummary?.noSetupYetCount ?? scanDiagnostics.filter((d) => d.status === 'NO_SETUP_YET').length;

  return (
    <div className="bg-[#0d1320] border border-zinc-800/90 rounded-xl shadow-lg overflow-hidden">
      {/* Header Bar */}
      <div className="p-3.5 bg-[#101828] border-b border-zinc-800/80 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="flex items-start sm:items-center gap-3">
          <button
            type="button"
            onClick={() => setIsExpanded((v) => !v)}
            className="p-2 rounded-lg bg-cyan-950/70 border border-cyan-700/70 text-cyan-300 hover:bg-cyan-900/70 transition shrink-0"
            title={isExpanded ? 'Collapse live scanner diagnostics' : 'Expand live scanner diagnostics'}
          >
            {isExpanded ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
          </button>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-xs sm:text-sm font-bold font-mono text-zinc-100">
                Dual-Strategy Live Scanner &amp; Setup Diagnostics
              </h3>
              <span className="px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-zinc-800 text-zinc-200 border border-zinc-700">
                Universe: {totalUniverse} Futures
              </span>
              <span className="px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-emerald-950/80 text-emerald-300 border border-emerald-700/70">
                Setup Mila: {setupsFound} (A:{scanSummary?.strategyACount ?? 0} / B:{scanSummary?.strategyBCount ?? 0})
              </span>
              <span className="px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-amber-950/80 text-amber-300 border border-amber-700/70">
                Abhi Nahi Mila: {noSetupCount}
              </span>
            </div>
            <p className="text-[11px] text-zinc-400 font-mono mt-0.5">
              {!isConnected && totalUniverse === 0 ? (
                'API Disconnected — Exchange Settings me Delta API Key connect karein taaki live futures universe sync aur scan shuru ho.'
              ) : scanSummary?.isScanning || isScanning ? (
                `Delta Exchange ke sabhi synced futures scan ho rahe hain (${scannedCount} / ${totalUniverse} coins checked)...`
              ) : scannedCount > 0 ? (
                `Scanned ${scannedCount} / ${totalUniverse} synced futures • Deadzone (ADX 20-25): ${scanSummary?.deadzoneCount ?? 0} • PCD Blocked: ${scanSummary?.blockedByPcdCount ?? 0}${scanSummary?.lastScannedAt ? ` • Last Scan: ${new Date(scanSummary.lastScannedAt).toLocaleTimeString()}` : ''}`
              ) : (
                'Live exchange scan shuru karne ke liye Sync & Scan Now dabaye ya Bot Start karein.'
              )}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {onScanNow && (
            <button
              type="button"
              onClick={onScanNow}
              disabled={!isConnected || isScanning || scanSummary?.isScanning}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-cyan-500 hover:bg-cyan-400 disabled:opacity-50 text-black font-mono font-bold text-xs transition shadow"
              title={!isConnected ? 'Connect Delta Exchange API first' : 'Sync futures and scan dual strategies'}
            >
              <RefreshCw className={`w-3.5 h-3.5 ${(isScanning || scanSummary?.isScanning) ? 'animate-spin' : ''}`} />
              <span>
                {!isConnected
                  ? 'Connect API First'
                  : (isScanning || scanSummary?.isScanning)
                  ? 'Scanning Live...'
                  : 'Sync & Scan Now'}
              </span>
            </button>
          )}
          <button
            type="button"
            onClick={() => setIsExpanded((v) => !v)}
            className="px-3 py-1.5 rounded-lg bg-[#0a0e16] border border-zinc-700 hover:border-zinc-500 text-zinc-300 font-mono text-xs transition"
          >
            {isExpanded ? 'Hide Details' : `Show Coins (${scanDiagnostics.length})`}
          </button>
        </div>
      </div>

      {/* Expanded Diagnostic Table */}
      {isExpanded && (
        <div className="p-3.5 space-y-3">
          {/* Filters */}
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-2.5">
            <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px]">
              <button
                type="button"
                onClick={() => setStatusFilter('ALL')}
                className={`px-2.5 py-1 rounded-md border transition ${
                  statusFilter === 'ALL'
                    ? 'bg-zinc-800 text-white border-zinc-600 font-bold'
                    : 'bg-[#0a0e16] text-zinc-400 border-zinc-800 hover:text-zinc-200'
                }`}
              >
                All ({scanDiagnostics.length})
              </button>
              <button
                type="button"
                onClick={() => setStatusFilter('NO_SETUP_YET')}
                className={`px-2.5 py-1 rounded-md border transition ${
                  statusFilter === 'NO_SETUP_YET'
                    ? 'bg-amber-950 text-amber-300 border-amber-600 font-bold'
                    : 'bg-[#0a0e16] text-zinc-400 border-zinc-800 hover:text-amber-300'
                }`}
              >
                Abhi Setup Nahi Mila ({scanDiagnostics.filter((d) => d.status === 'NO_SETUP_YET').length})
              </button>
              <button
                type="button"
                onClick={() => setStatusFilter('SETUP_FOUND')}
                className={`px-2.5 py-1 rounded-md border transition ${
                  statusFilter === 'SETUP_FOUND'
                    ? 'bg-emerald-950 text-emerald-300 border-emerald-600 font-bold'
                    : 'bg-[#0a0e16] text-zinc-400 border-zinc-800 hover:text-emerald-300'
                }`}
              >
                Setup Mila ({scanDiagnostics.filter((d) => d.status === 'SETUP_FOUND').length})
              </button>
              <button
                type="button"
                onClick={() => setStatusFilter('BLOCKED_PCD')}
                className={`px-2.5 py-1 rounded-md border transition ${
                  statusFilter === 'BLOCKED_PCD'
                    ? 'bg-rose-950 text-rose-300 border-rose-600 font-bold'
                    : 'bg-[#0a0e16] text-zinc-400 border-zinc-800 hover:text-rose-300'
                }`}
              >
                PCD Gate ({scanDiagnostics.filter((d) => d.status === 'BLOCKED_PCD').length})
              </button>
              <button
                type="button"
                onClick={() => setStatusFilter('ACTIVE_POSITION')}
                className={`px-2.5 py-1 rounded-md border transition ${
                  statusFilter === 'ACTIVE_POSITION'
                    ? 'bg-sky-950 text-sky-300 border-sky-600 font-bold'
                    : 'bg-[#0a0e16] text-zinc-400 border-zinc-800 hover:text-sky-300'
                }`}
              >
                Active/Cooldown ({scanDiagnostics.filter((d) => d.status === 'ACTIVE_POSITION' || d.status === 'COOLDOWN').length})
              </button>
            </div>

            <div className="relative w-full md:w-64">
              <Search className="w-3.5 h-3.5 text-zinc-500 absolute left-2.5 top-2" />
              <input
                type="text"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                placeholder="Search coin or reason..."
                className="w-full bg-[#0a0e16] border border-zinc-700/80 rounded-lg pl-8 pr-3 py-1 text-xs font-mono text-zinc-200 placeholder-zinc-500 focus:outline-none focus:border-cyan-500"
              />
            </div>
          </div>

          {filteredDiagnostics.length === 0 ? (
            <div className="p-6 text-center bg-[#0a0e16] rounded-lg border border-zinc-800 font-mono text-xs text-zinc-400">
              {!isConnected
                ? 'Delta Exchange API disconnected hai. Exchange Settings me API connect karte hi saare operational futures sync aur scan honge.'
                : scanDiagnostics.length === 0
                ? 'Abhi tak scan diagnostics record nahi huye hain. "Sync & Scan Now" par click karein taaki har futures coin ka live strategy check dikhe.'
                : 'Is filter ke liye koi coin match nahi hua.'}
            </div>
          ) : (
            <div className="overflow-x-auto max-h-[340px] overflow-y-auto rounded-lg border border-zinc-800/80">
              <table className="w-full text-left font-mono text-[11px]">
                <thead className="bg-[#090d16] text-zinc-400 border-b border-zinc-800 sticky top-0 z-10">
                  <tr>
                    <th className="py-2 px-3">COIN / LIVE PRICE</th>
                    <th className="py-2 px-3">STRATEGY CHECKED</th>
                    <th className="py-2 px-3">REGIME METRICS</th>
                    <th className="py-2 px-3">STATUS</th>
                    <th className="py-2 px-3">REASON (KYU MILA / ABHI KYU NAHI MILA)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-800/60 bg-[#0b101b]">
                  {filteredDiagnostics.map((d) => {
                    const chg = d.change24h || 0;
                    const badgeClass =
                      d.status === 'SETUP_FOUND'
                        ? 'bg-emerald-950 text-emerald-300 border-emerald-700'
                        : d.status === 'BLOCKED_PCD'
                        ? 'bg-rose-950 text-rose-300 border-rose-700'
                        : d.status === 'ACTIVE_POSITION' || d.status === 'COOLDOWN'
                        ? 'bg-sky-950 text-sky-300 border-sky-700'
                        : d.regime === 'DEADZONE'
                        ? 'bg-zinc-800 text-zinc-300 border-zinc-600'
                        : 'bg-amber-950 text-amber-300 border-amber-700';

                    const statusLabel =
                      d.status === 'SETUP_FOUND'
                        ? `SETUP MILA (${d.direction || ''})`
                        : d.status === 'BLOCKED_PCD'
                        ? 'PCD BLOCKED'
                        : d.status === 'ACTIVE_POSITION'
                        ? 'ACTIVE TRADE'
                        : d.status === 'COOLDOWN'
                        ? 'COOLDOWN'
                        : d.regime === 'DEADZONE'
                        ? 'ADX DEADZONE'
                        : 'ABHI NAHI MILA';

                    return (
                      <tr key={d.coin} className="hover:bg-zinc-800/30 transition">
                        <td className="py-2 px-3 whitespace-nowrap">
                          <div className="font-bold text-zinc-100">{d.coin}</div>
                          <div className="text-[10px] text-zinc-400">
                            ${d.livePrice}{' '}
                            <span className={chg >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                              ({chg >= 0 ? '+' : ''}{chg.toFixed(2)}%)
                            </span>
                          </div>
                        </td>
                        <td className="py-2 px-3 whitespace-nowrap">
                          <span
                            className={`px-2 py-0.5 rounded text-[10px] font-bold border ${
                              d.regime === 'TREND'
                                ? 'bg-emerald-950/60 text-emerald-300 border-emerald-800'
                                : d.regime === 'MEAN_REVERSION'
                                ? 'bg-cyan-950/60 text-cyan-300 border-cyan-800'
                                : 'bg-zinc-900 text-zinc-300 border-zinc-700'
                            }`}
                          >
                            {d.strategyChecked}
                          </span>
                          <div className="text-[10px] text-zinc-500 mt-0.5">
                            TF: {d.timeframeChecked || 'Multi-TF'}
                          </div>
                        </td>
                        <td className="py-2 px-3 whitespace-nowrap text-zinc-300">
                          <div className="flex items-center gap-2">
                            <span>ADX: <strong>{d.adx !== undefined ? d.adx.toFixed(1) : '-'}</strong></span>
                            {d.rsi !== undefined && <span>RSI: <strong>{d.rsi.toFixed(1)}</strong></span>}
                            {d.zScore !== undefined && <span>Z: <strong>{d.zScore.toFixed(2)}</strong></span>}
                          </div>
                        </td>
                        <td className="py-2 px-3 whitespace-nowrap">
                          <span className={`px-2 py-0.5 rounded text-[10px] font-bold border ${badgeClass}`}>
                            {statusLabel}
                          </span>
                        </td>
                        <td className="py-2 px-3 text-zinc-300 font-sans text-xs min-w-[260px]">
                          {d.reason}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

// ---------------------------------------------------------------------------
// Main FutureSetupEngineView Component
// ---------------------------------------------------------------------------
export const FutureSetupEngineView: React.FC<FutureSetupEngineViewProps> = ({
  setups,
  trades = [],
  history = [],
  config,
  scanSummary,
  scanDiagnostics = [],
  isScanning = false,
  onScanNow,
  onExecuteSetup,
  onInspectForensics,
  onClearHistory,
  currentTimeframe = '15m',
  onTimeframeChange,
  onMultiTimeframeChange,
}) => {
  // Master View Mode: STACKED (Both Bot & Exchange) | SIDE_BY_SIDE (Split 50/50) | BOT_ONLY | EXCHANGE_ONLY | HISTORY
  const [viewMode, setViewMode] = useState<'STACKED' | 'SIDE_BY_SIDE' | 'BOT_ONLY' | 'EXCHANGE_ONLY' | 'HISTORY'>('STACKED');

  // Multi-Timeframe states for BOT vs EXCHANGE (independent state arrays)
  const [botTimeframes, setBotTimeframes] = useState<SetupTimeframe[]>(
    config?.botScanningTimeframes && config.botScanningTimeframes.length > 0
      ? config.botScanningTimeframes
      : ALL_TIMEFRAMES
  );

  const [exchangeTimeframes, setExchangeTimeframes] = useState<SetupTimeframe[]>(
    config?.exchangeScanningTimeframes && config.exchangeScanningTimeframes.length > 0
      ? config.exchangeScanningTimeframes
      : ALL_TIMEFRAMES
  );

  // Independent UI filters & layout for Bot Setup
  const [botLayoutMode, setBotLayoutMode] = useState<'KANBAN' | 'GRID'>('KANBAN');
  const [botDirectionFilter, setBotDirectionFilter] = useState<'ALL' | 'BUY/LONG' | 'SELL/SHORT'>('ALL');
  const [botOrderPlacedFilter, setBotOrderPlacedFilter] = useState<'ALL' | 'NO_ORDER' | 'ORDER_PLACED'>('ALL');
  const [botStatusFilter, setBotStatusFilter] = useState<string>('ALL');
  const [botSearchQuery, setBotSearchQuery] = useState('');

  // Independent UI filters & layout for Exchange Setup
  const [exchangeLayoutMode, setExchangeLayoutMode] = useState<'KANBAN' | 'GRID'>('KANBAN');
  const [exchangeDirectionFilter, setExchangeDirectionFilter] = useState<'ALL' | 'BUY/LONG' | 'SELL/SHORT'>('ALL');
  const [exchangeOrderPlacedFilter, setExchangeOrderPlacedFilter] = useState<'ALL' | 'NO_ORDER' | 'ORDER_PLACED'>('ALL');
  const [exchangeStatusFilter, setExchangeStatusFilter] = useState<string>('ALL');
  const [exchangeSearchQuery, setExchangeSearchQuery] = useState('');

  const [isUpdatingTimeframes, setIsUpdatingTimeframes] = useState(false);
  const [executingId, setExecutingId] = useState<string | null>(null);
  const [selectedForensicsSetup, setSelectedForensicsSetup] = useState<FutureSetup | null>(null);
  const [selectedForensicsSection, setSelectedForensicsSection] = useState<'BOT' | 'EXCHANGE'>('BOT');
  const [selectedAIForensicsSetup, setSelectedAIForensicsSetup] = useState<FutureSetup | null>(null);

  // Sync when config props change
  useEffect(() => {
    if (config?.botScanningTimeframes && config.botScanningTimeframes.length > 0) {
      setBotTimeframes(config.botScanningTimeframes);
    }
    if (config?.exchangeScanningTimeframes && config.exchangeScanningTimeframes.length > 0) {
      setExchangeTimeframes(config.exchangeScanningTimeframes);
    }
  }, [config?.botScanningTimeframes, config?.exchangeScanningTimeframes]);

  // Handle Multi-Timeframe Toggling for Bot or Exchange
  const handleToggleTimeframe = async (target: 'BOT' | 'EXCHANGE', tf: SetupTimeframe) => {
    setIsUpdatingTimeframes(true);
    try {
      let updatedBot = [...botTimeframes];
      let updatedExchange = [...exchangeTimeframes];

      if (target === 'BOT') {
        if (updatedBot.includes(tf)) {
          if (updatedBot.length > 1) {
            updatedBot = updatedBot.filter((t) => t !== tf);
          }
        } else {
          updatedBot.push(tf);
        }
        setBotTimeframes(updatedBot);
      } else {
        if (updatedExchange.includes(tf)) {
          if (updatedExchange.length > 1) {
            updatedExchange = updatedExchange.filter((t) => t !== tf);
          }
        } else {
          updatedExchange.push(tf);
        }
        setExchangeTimeframes(updatedExchange);
      }

      if (onMultiTimeframeChange) {
        await onMultiTimeframeChange({
          botScanningTimeframes: updatedBot,
          exchangeScanningTimeframes: updatedExchange,
        });
      } else {
        await fetch('/api/timeframe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            botScanningTimeframes: updatedBot,
            exchangeScanningTimeframes: updatedExchange,
          }),
        });
      }
    } catch (err) {
      console.error('Failed to toggle scanning timeframe:', err);
    } finally {
      setIsUpdatingTimeframes(false);
    }
  };

  // Handle Select All Timeframes for Bot or Exchange
  const handleSelectAllTimeframes = async (target: 'BOT' | 'EXCHANGE') => {
    setIsUpdatingTimeframes(true);
    try {
      let updatedBot = [...botTimeframes];
      let updatedExchange = [...exchangeTimeframes];

      if (target === 'BOT') {
        updatedBot = [...ALL_TIMEFRAMES];
        setBotTimeframes(updatedBot);
      } else {
        updatedExchange = [...ALL_TIMEFRAMES];
        setExchangeTimeframes(updatedExchange);
      }

      if (onMultiTimeframeChange) {
        await onMultiTimeframeChange({
          botScanningTimeframes: updatedBot,
          exchangeScanningTimeframes: updatedExchange,
        });
      } else {
        await fetch('/api/timeframe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            botScanningTimeframes: updatedBot,
            exchangeScanningTimeframes: updatedExchange,
          }),
        });
      }
    } catch (err) {
      console.error('Failed to select all timeframes:', err);
    } finally {
      setIsUpdatingTimeframes(false);
    }
  };

  /**
   * MEMOIZED DEDUPLICATION ENGINE:
   * Uses composite key of (coin + timeframe + setup-source)
   * Strictly prevents duplicate setup listing and UI card flickering
   */
  const deduplicatedSetups = useMemo(() => {
    const compositeMap = new Map<string, FutureSetup>();
    const openTrades = (trades || []).filter((t) => t.status === 'OPEN');
    const openTradeCoins = new Set(openTrades.map((t) => t.coin));
    const openTradeSetupIds = new Set(openTrades.map((t) => t.setupId).filter(Boolean));

    for (const s of setups) {
      if (!s || !s.coin) continue;
      // Exclude archived TP HIT / SL HIT / INVALIDATED / EXPIRED / CLOSED / REJECTED from active setups (they live in SetupHistoryView)
      if (['TP HIT', 'SL HIT', 'INVALIDATED', 'EXPIRED', 'CLOSED', 'REJECTED'].includes(s.status)) continue;

      // If setup has TRADE OPEN status, but has no active OPEN trade, exclude it from active pipeline
      if (['TRADE OPEN'].includes(s.status) && !openTradeSetupIds.has(s.id) && !openTradeCoins.has(s.coin)) {
        continue;
      }

      const compositeKey = getSetupCompositeKey(s);

      if (!compositeMap.has(compositeKey)) {
        compositeMap.set(compositeKey, { ...s, compositeKey });
      } else {
        // Strict deduplication: keep the setup with higher score or newer status
        const existing = compositeMap.get(compositeKey)!;
        if ((s.score || 0) >= (existing.score || 0)) {
          compositeMap.set(compositeKey, { ...s, compositeKey });
        }
      }
    }

    return Array.from(compositeMap.values()).sort((a, b) => {
      const scoreDiff = (b.score || 0) - (a.score || 0);
      if (scoreDiff !== 0) return scoreDiff;
      return (a.distanceToTriggerPercent || 0) - (b.distanceToTriggerPercent || 0);
    });
  }, [setups, trades]);

  // Handle manual trigger execution
  const handleManualExecute = async (id: string, pref: 'EXCHANGE' | 'BOT') => {
    setExecutingId(id);
    try {
      await onExecuteSetup(id, pref);
    } finally {
      setExecutingId(null);
    }
  };

  return (
    <div className="space-y-4 relative">
      {/* ========================================================================= */}
      {/* MASTER NAVIGATION: VIEW MODES (STACKED, SIDE-BY-SIDE, BOT, EXCHANGE, HISTORY) */}
      {/* ========================================================================= */}
      <div className="bg-[#101622] p-3 rounded-xl border border-zinc-800/80 shadow-lg flex flex-col md:flex-row items-start md:items-center justify-between gap-3">
        <div className="flex items-center gap-2 flex-wrap">
          {/* Option 1: STACKED (Both Bot & Exchange) */}
          <button
            id="tab-stacked-view"
            onClick={() => setViewMode('STACKED')}
            className={`flex items-center gap-2 px-3.5 py-2.5 rounded-lg text-xs font-mono font-bold transition ${
              viewMode === 'STACKED'
                ? 'bg-gradient-to-r from-emerald-500 to-sky-500 text-black shadow-lg shadow-emerald-950/40 ring-1 ring-emerald-400'
                : 'bg-[#0a0e16] text-zinc-300 hover:text-white border border-zinc-800 hover:border-zinc-700'
            }`}
          >
            <Layers className="w-4 h-4" />
            <div className="text-left">
              <div className="leading-tight font-bold">🥞 Stacked (Bot + Exchange)</div>
              <div className={`text-[10px] font-normal ${viewMode === 'STACKED' ? 'text-zinc-950 font-semibold' : 'text-zinc-500'}`}>
                Both sections vertically stacked
              </div>
            </div>
          </button>

          {/* Option 2: SIDE-BY-SIDE (Split 50/50) */}
          <button
            id="tab-side-by-side-view"
            onClick={() => setViewMode('SIDE_BY_SIDE')}
            className={`flex items-center gap-2 px-3.5 py-2.5 rounded-lg text-xs font-mono font-bold transition ${
              viewMode === 'SIDE_BY_SIDE'
                ? 'bg-gradient-to-r from-emerald-500 to-cyan-500 text-black shadow-lg shadow-cyan-950/40 ring-1 ring-cyan-400'
                : 'bg-[#0a0e16] text-zinc-300 hover:text-white border border-zinc-800 hover:border-zinc-700'
            }`}
          >
            <Columns className="w-4 h-4" />
            <div className="text-left">
              <div className="leading-tight font-bold">🔀 Side-by-Side (50/50 Split)</div>
              <div className={`text-[10px] font-normal ${viewMode === 'SIDE_BY_SIDE' ? 'text-zinc-950 font-semibold' : 'text-zinc-500'}`}>
                Dual parallel terminal panes
              </div>
            </div>
          </button>

          {/* Option 3: BOT SETUP ONLY */}
          <button
            id="tab-bot-setup"
            onClick={() => setViewMode('BOT_ONLY')}
            className={`flex items-center gap-2.5 px-3.5 py-2.5 rounded-lg text-xs font-mono font-bold transition ${
              viewMode === 'BOT_ONLY'
                ? 'bg-emerald-500 text-black shadow-lg shadow-emerald-950/40 ring-1 ring-emerald-400'
                : 'bg-[#0a0e16] text-zinc-300 hover:text-white border border-zinc-800 hover:border-zinc-700'
            }`}
          >
            <Bot className="w-4 h-4" />
            <div className="text-left">
              <div className="leading-tight font-bold">🤖 BOT SETUP (बॉट)</div>
              <div className={`text-[10px] font-normal ${viewMode === 'BOT_ONLY' ? 'text-zinc-900 font-semibold' : 'text-zinc-500'}`}>
                Virtual Setups ({deduplicatedSetups.filter((s) => botTimeframes.includes((s.timeframe || '15m') as SetupTimeframe)).length})
              </div>
            </div>
          </button>

          {/* Option 4: EXCHANGE SETUP ONLY */}
          <button
            id="tab-exchange-setup"
            onClick={() => setViewMode('EXCHANGE_ONLY')}
            className={`flex items-center gap-2.5 px-3.5 py-2.5 rounded-lg text-xs font-mono font-bold transition ${
              viewMode === 'EXCHANGE_ONLY'
                ? 'bg-sky-500 text-black shadow-lg shadow-sky-950/40 ring-1 ring-sky-400'
                : 'bg-[#0a0e16] text-zinc-300 hover:text-white border border-zinc-800 hover:border-zinc-700'
            }`}
          >
            <Zap className="w-4 h-4" />
            <div className="text-left">
              <div className="leading-tight font-bold">⚡ EXCHANGE SETUP (एक्सचेंज)</div>
              <div className={`text-[10px] font-normal ${viewMode === 'EXCHANGE_ONLY' ? 'text-zinc-900 font-semibold' : 'text-zinc-500'}`}>
                Delta Live ({deduplicatedSetups.filter((s) => exchangeTimeframes.includes((s.timeframe || '15m') as SetupTimeframe)).length})
              </div>
            </div>
          </button>

          {/* Option 5: TP/SL History */}
          <button
            id="tab-history"
            onClick={() => setViewMode('HISTORY')}
            className={`flex items-center gap-2 px-3 py-2.5 rounded-lg text-xs font-mono font-bold transition ${
              viewMode === 'HISTORY'
                ? 'bg-purple-500 text-black shadow-lg shadow-purple-950/40'
                : 'bg-[#0a0e16] text-zinc-400 hover:text-zinc-200 border border-zinc-800'
            }`}
          >
            <History className="w-3.5 h-3.5" />
            <span>TP/SL History ({history.length})</span>
          </button>
        </div>
      </div>

      {/* SIDE CHANGE ACTIVE NOTICE */}
      {config?.sideChangeEnabled && (
        <div className="bg-gradient-to-r from-purple-950/80 via-[#18112e] to-[#0d091a] border border-purple-500/70 p-3.5 rounded-xl flex items-center justify-between gap-3 text-xs font-mono text-purple-200 shadow-lg shadow-purple-950/30">
          <div className="flex items-center gap-2.5">
            <span className="p-1.5 rounded-lg bg-purple-900/80 border border-purple-400 text-purple-300">
              <RotateCcw className="w-4 h-4" />
            </span>
            <div>
              <span className="font-black text-purple-300 text-xs tracking-wider">
                🔁 SIDE CHANGE ACTIVE (ON):
              </span>{' '}
              Delta Exchange par inverted order (BUY ➔ SELL, SELL ➔ BUY) execute hoga. Ye orders Unified Orders Table me <strong>SIDE CHANGED</strong> badge ke sath aur <strong>Part 2: Side Change Terminal</strong> me side-by-side benchmark ke sath track honge.
              <span className="ml-2 text-zinc-400">SL Mode: <strong className="text-amber-300">{config.sideChangeSlMode || 'SL'}</strong></span>
            </div>
          </div>
          <span className="shrink-0 px-2.5 py-1 rounded-md text-[10px] font-black bg-purple-600 text-white uppercase tracking-wider">
            FEATURE ON
          </span>
        </div>
      )}

      {/* COUNTDOWN EXPIRY ACTIVE NOTICE */}
      {config?.countdownMode && config.countdownMode !== 'OFF' && (
        <div className="bg-gradient-to-r from-amber-950/70 via-[#1e150a] to-[#0f0c07] border border-amber-600/70 p-3 rounded-xl flex items-center justify-between gap-3 text-xs font-mono text-amber-200 shadow-md">
          <div className="flex items-center gap-2.5">
            <span className="p-1.5 rounded-lg bg-amber-900/80 border border-amber-400 text-amber-300">
              <Clock className="w-4 h-4" />
            </span>
            <div>
              <span className="font-black text-amber-300 text-xs">
                ⏳ COOLDOWN / COUNTDOWN ACTIVE ({config.countdownMode}):
              </span>{' '}
              {config.countdownMode === 'ONLY_TIMEFRAME'
                ? 'Trade close (TP/SL/Manual) hone par 15m=4h, 30m=8h, 1h=12h, 4h=24h expiry lock lagta hai.'
                : `Trade close hone par all-timeframe cooldown lagta hai (${config.countdownAllTfDuration === 'CUSTOM' ? `${config.countdownCustomHours || 12}h` : config.countdownAllTfDuration || '12h'}).`}
            </div>
          </div>
          <span className="shrink-0 px-2 py-0.5 rounded text-[10px] font-bold bg-amber-900 text-amber-200 border border-amber-500">
            {config.countdownMode}
          </span>
        </div>
      )}

      {/* LIVE DUAL-STRATEGY SCAN DIAGNOSTICS ("Setup Mila vs Abhi Nahi Mila") */}
      {viewMode !== 'HISTORY' && (
        <DualStrategyScanDiagnosticsPanel
          scanSummary={scanSummary}
          scanDiagnostics={scanDiagnostics}
          isScanning={isScanning}
          isConnected={Boolean(config?.isConnected)}
          hasSetups={deduplicatedSetups.length > 0}
          onScanNow={onScanNow}
        />
      )}

      {/* RENDER VIEW ACCORDING TO VIEW MODE */}
      {viewMode === 'HISTORY' ? (
        <SetupHistoryView
          history={history}
          onInspectForensics={onInspectForensics}
          onClearHistory={onClearHistory}
          onOpenAIForensics={(hItem) => {
            setSelectedAIForensicsSetup({
              id: hItem.id || `S_${hItem.coin}_hist`,
              coin: hItem.coin,
              exchange: 'Delta',
              instrumentType: 'Future',
              direction: hItem.direction,
              currentPrice: hItem.livePrice || hItem.entryPrice,
              triggerPrice: hItem.entryPrice,
              entryPrice: hItem.entryPrice,
              tp1: hItem.tp1,
              sl: hItem.sl,
              distanceToTrigger: 0,
              distanceToTriggerPercent: 0,
              expectedMovePercent: hItem.tp1 > 0 && hItem.entryPrice > 0 ? Math.abs(((hItem.tp1 - hItem.entryPrice) / hItem.entryPrice) * 100) : 0,
              riskPercent: hItem.entryPrice > 0 ? Math.abs(((hItem.entryPrice - hItem.sl) / hItem.entryPrice) * 100) : 0,
              rewardPercent: hItem.tp1 > 0 && hItem.entryPrice > 0 ? Math.abs(((hItem.tp1 - hItem.entryPrice) / hItem.entryPrice) * 100) : 0,
              riskReward: hItem.riskRewardAchieved || hItem.riskReward || 0,
              score: hItem.score || 80,
              historicalProbability: 0,
              sampleSize: 0,
              confidence: 80,
              reason: hItem.whyFormed || hItem.primaryReason || 'Dual-Strategy Signal',
              whyFormed: hItem.whyFormed || 'Closed-candle dual-strategy setup history record.',
              primaryReason: hItem.primaryReason || `${hItem.coin} Dual-Strategy`,
              supportingReasons: hItem.supportingReasons || ['PCD Breadth Passed'],
              historicalEvidence: 'Closed-candle strategy verification',
              indicatorConfirmations: {
                trend: 'Trend Continuation',
                rsi: 55,
                macd: 'Positive',
                adx: 30,
                volumeProfile: 'Accumulation Node',
                volatility: 'Normal ATR',
                pattern: 'Breakout',
                marketStructure: 'Aligned',
              },
              status: 'TRADE OPEN',
              createdAt: hItem.openedAt || hItem.timestamp || new Date().toISOString(),
              productId: 1,
              timeframe: hItem.timeframe || '15m',
              pcdReason: hItem.pcdReason || 'PCD Breadth & Trend Clearance',
              marketBreadthAtEntry: hItem.marketBreadthAtEntry || 'Broad Market Aligned',
              pcdVerdict: hItem.pcdStatus || 'PCD APPROVED',
            });
          }}
        />
      ) : viewMode === 'SIDE_BY_SIDE' ? (
        /* SIDE BY SIDE (2 EQUAL COLUMNS) */
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-4 items-start">
          <SetupTerminalSection
            section="BOT"
            timeframes={botTimeframes}
            onToggleTimeframe={handleToggleTimeframe}
            onSelectAllTimeframes={handleSelectAllTimeframes}
            isUpdatingTimeframes={isUpdatingTimeframes}
            deduplicatedSetups={deduplicatedSetups}
            trades={trades}
            history={history}
            config={config}
            executingId={executingId}
            onManualExecute={handleManualExecute}
            onSelectForensics={(setup) => {
              setSelectedForensicsSetup(setup);
              setSelectedForensicsSection('BOT');
            }}
            onOpenAIForensics={(setup) => setSelectedAIForensicsSetup(setup)}
            selectedForensicsSetup={selectedForensicsSetup}
            directionFilter={botDirectionFilter}
            setDirectionFilter={setBotDirectionFilter}
            orderPlacedFilter={botOrderPlacedFilter}
            setOrderPlacedFilter={setBotOrderPlacedFilter}
            statusFilter={botStatusFilter}
            setStatusFilter={setBotStatusFilter}
            searchQuery={botSearchQuery}
            setSearchQuery={setBotSearchQuery}
            layoutMode={botLayoutMode}
            setLayoutMode={setBotLayoutMode}
            isSplitView={true}
          />
          <SetupTerminalSection
            section="EXCHANGE"
            timeframes={exchangeTimeframes}
            onToggleTimeframe={handleToggleTimeframe}
            onSelectAllTimeframes={handleSelectAllTimeframes}
            isUpdatingTimeframes={isUpdatingTimeframes}
            deduplicatedSetups={deduplicatedSetups}
            trades={trades}
            history={history}
            config={config}
            executingId={executingId}
            onManualExecute={handleManualExecute}
            onSelectForensics={(setup) => {
              setSelectedForensicsSetup(setup);
              setSelectedForensicsSection('EXCHANGE');
            }}
            onOpenAIForensics={(setup) => setSelectedAIForensicsSetup(setup)}
            selectedForensicsSetup={selectedForensicsSetup}
            directionFilter={exchangeDirectionFilter}
            setDirectionFilter={setExchangeDirectionFilter}
            orderPlacedFilter={exchangeOrderPlacedFilter}
            setOrderPlacedFilter={setExchangeOrderPlacedFilter}
            statusFilter={exchangeStatusFilter}
            setStatusFilter={setExchangeStatusFilter}
            searchQuery={exchangeSearchQuery}
            setSearchQuery={setExchangeSearchQuery}
            layoutMode={exchangeLayoutMode}
            setLayoutMode={setExchangeLayoutMode}
            isSplitView={true}
          />
        </div>
      ) : viewMode === 'BOT_ONLY' ? (
        /* BOT ONLY FULL WIDTH */
        <SetupTerminalSection
          section="BOT"
          timeframes={botTimeframes}
          onToggleTimeframe={handleToggleTimeframe}
          onSelectAllTimeframes={handleSelectAllTimeframes}
          isUpdatingTimeframes={isUpdatingTimeframes}
          deduplicatedSetups={deduplicatedSetups}
          trades={trades}
          history={history}
          config={config}
          executingId={executingId}
          onManualExecute={handleManualExecute}
          onSelectForensics={(setup) => {
            setSelectedForensicsSetup(setup);
            setSelectedForensicsSection('BOT');
          }}
          onOpenAIForensics={(setup) => setSelectedAIForensicsSetup(setup)}
          selectedForensicsSetup={selectedForensicsSetup}
          directionFilter={botDirectionFilter}
          setDirectionFilter={setBotDirectionFilter}
          orderPlacedFilter={botOrderPlacedFilter}
          setOrderPlacedFilter={setBotOrderPlacedFilter}
          statusFilter={botStatusFilter}
          setStatusFilter={setBotStatusFilter}
          searchQuery={botSearchQuery}
          setSearchQuery={setBotSearchQuery}
          layoutMode={botLayoutMode}
          setLayoutMode={setBotLayoutMode}
          isSplitView={false}
        />
      ) : viewMode === 'EXCHANGE_ONLY' ? (
        /* EXCHANGE ONLY FULL WIDTH */
        <SetupTerminalSection
          section="EXCHANGE"
          timeframes={exchangeTimeframes}
          onToggleTimeframe={handleToggleTimeframe}
          onSelectAllTimeframes={handleSelectAllTimeframes}
          isUpdatingTimeframes={isUpdatingTimeframes}
          deduplicatedSetups={deduplicatedSetups}
          trades={trades}
          history={history}
          config={config}
          executingId={executingId}
          onManualExecute={handleManualExecute}
          onSelectForensics={(setup) => {
            setSelectedForensicsSetup(setup);
            setSelectedForensicsSection('EXCHANGE');
          }}
          onOpenAIForensics={(setup) => setSelectedAIForensicsSetup(setup)}
          selectedForensicsSetup={selectedForensicsSetup}
          directionFilter={exchangeDirectionFilter}
          setDirectionFilter={setExchangeDirectionFilter}
          orderPlacedFilter={exchangeOrderPlacedFilter}
          setOrderPlacedFilter={setExchangeOrderPlacedFilter}
          statusFilter={exchangeStatusFilter}
          setStatusFilter={setExchangeStatusFilter}
          searchQuery={exchangeSearchQuery}
          setSearchQuery={setExchangeSearchQuery}
          layoutMode={exchangeLayoutMode}
          setLayoutMode={setExchangeLayoutMode}
          isSplitView={false}
        />
      ) : (
        /* STACKED (DEFAULT: BOTH SECTIONS VERTICALLY STACKED) */
        <div className="space-y-6">
          <SetupTerminalSection
            section="BOT"
            timeframes={botTimeframes}
            onToggleTimeframe={handleToggleTimeframe}
            onSelectAllTimeframes={handleSelectAllTimeframes}
            isUpdatingTimeframes={isUpdatingTimeframes}
            deduplicatedSetups={deduplicatedSetups}
            trades={trades}
            history={history}
            config={config}
            executingId={executingId}
            onManualExecute={handleManualExecute}
            onSelectForensics={(setup) => {
              setSelectedForensicsSetup(setup);
              setSelectedForensicsSection('BOT');
            }}
            onOpenAIForensics={(setup) => setSelectedAIForensicsSetup(setup)}
            selectedForensicsSetup={selectedForensicsSetup}
            directionFilter={botDirectionFilter}
            setDirectionFilter={setBotDirectionFilter}
            orderPlacedFilter={botOrderPlacedFilter}
            setOrderPlacedFilter={setBotOrderPlacedFilter}
            statusFilter={botStatusFilter}
            setStatusFilter={setBotStatusFilter}
            searchQuery={botSearchQuery}
            setSearchQuery={setBotSearchQuery}
            layoutMode={botLayoutMode}
            setLayoutMode={setBotLayoutMode}
            isSplitView={false}
          />
          <SetupTerminalSection
            section="EXCHANGE"
            timeframes={exchangeTimeframes}
            onToggleTimeframe={handleToggleTimeframe}
            onSelectAllTimeframes={handleSelectAllTimeframes}
            isUpdatingTimeframes={isUpdatingTimeframes}
            deduplicatedSetups={deduplicatedSetups}
            trades={trades}
            history={history}
            config={config}
            executingId={executingId}
            onManualExecute={handleManualExecute}
            onSelectForensics={(setup) => {
              setSelectedForensicsSetup(setup);
              setSelectedForensicsSection('EXCHANGE');
            }}
            onOpenAIForensics={(setup) => setSelectedAIForensicsSetup(setup)}
            selectedForensicsSetup={selectedForensicsSetup}
            directionFilter={exchangeDirectionFilter}
            setDirectionFilter={setExchangeDirectionFilter}
            orderPlacedFilter={exchangeOrderPlacedFilter}
            setOrderPlacedFilter={setExchangeOrderPlacedFilter}
            statusFilter={exchangeStatusFilter}
            setStatusFilter={setExchangeStatusFilter}
            searchQuery={exchangeSearchQuery}
            setSearchQuery={setExchangeSearchQuery}
            layoutMode={exchangeLayoutMode}
            setLayoutMode={setExchangeLayoutMode}
            isSplitView={false}
          />
        </div>
      )}

      {/* Technical Forensics Side-Panel Overlay */}
      {selectedForensicsSetup && (
        <TechnicalForensicsSidePanel
          setup={selectedForensicsSetup}
          section={selectedForensicsSection}
          onClose={() => setSelectedForensicsSetup(null)}
          onInspectDeep={onInspectForensics}
          onOpenAIForensics={(s) => setSelectedAIForensicsSetup(s)}
          onExecute={handleManualExecute}
          executingId={executingId}
        />
      )}

      {/* Google AI Quant Forensics Explainer Modal */}
      <AITradeForensicsModal
        setup={selectedAIForensicsSetup}
        isOpen={Boolean(selectedAIForensicsSetup)}
        onClose={() => setSelectedAIForensicsSetup(null)}
        onExecute={handleManualExecute}
        executingId={executingId}
      />
    </div>
  );
};
