import React, { useEffect } from 'react';
import { Check, AlertTriangle, Loader2, RefreshCw } from 'lucide-react';
import type { PaymentGatewayChoice } from '@/src/lib/moolre';
import {
  PAYMENTS_UNAVAILABLE_MESSAGE,
  getOrderedPaymentGateways,
  isGatewayAvailable,
  resolveSelectedGateway,
  type PaymentGatewayAvailability,
} from '@/src/lib/paymentAvailability';
import { usePaymentAvailability } from '@/src/hooks/usePaymentAvailability';

interface PaymentMethodSelectorProps {
  value: PaymentGatewayChoice;
  onChange: (value: PaymentGatewayChoice) => void;
  variant?: 'light' | 'dark';
  compact?: boolean;
  label?: string;
  availabilityOverride?: Pick<PaymentGatewayAvailability, 'paystack' | 'moolre'>;
}

interface GatewayCardMeta {
  id: PaymentGatewayChoice;
  title: string;
  subtitle: string;
  logoSrc: string;
  logoAlt: string;
  logoWidth: number;
  logoHeight: number;
  logoBgClass: string;
  selectedLightClass: string;
  selectedDarkClass: string;
  checkBgClass: string;
}

const GATEWAY_META: Record<PaymentGatewayChoice, GatewayCardMeta> = {
  paystack: {
    id: 'paystack',
    title: 'Paystack',
    subtitle: 'Card / MoMo',
    logoSrc: '/images/payment/paystack-logo.svg',
    logoAlt: 'Paystack',
    logoWidth: 157,
    logoHeight: 28,
    logoBgClass: 'bg-white border border-slate-200/80',
    selectedLightClass:
      'border-amber-500 bg-amber-500/10 dark:bg-amber-500/20 ring-1 ring-amber-500 shadow-sm',
    selectedDarkClass:
      'border-amber-400 bg-amber-500/15 ring-1 ring-amber-400/60 text-white shadow-sm',
    checkBgClass: 'bg-amber-400 text-slate-950',
  },
  moolre: {
    id: 'moolre',
    title: 'Moolre MoMo',
    subtitle: 'MTN / Telecel / AT',
    logoSrc: '/images/payment/moolre-logo.png',
    logoAlt: 'Moolre',
    logoWidth: 1464,
    logoHeight: 372,
    logoBgClass: 'bg-slate-900 border border-slate-700/80',
    selectedLightClass:
      'border-emerald-500 bg-emerald-500/10 dark:bg-emerald-500/20 ring-1 ring-emerald-500 shadow-sm',
    selectedDarkClass:
      'border-emerald-400 bg-emerald-500/15 ring-1 ring-emerald-400/60 text-white shadow-sm',
    checkBgClass: 'bg-emerald-500 text-white',
  },
};

export default function PaymentMethodSelector({
  value,
  onChange,
  variant = 'light',
  compact = false,
  label = 'Payment Method',
  availabilityOverride,
}: PaymentMethodSelectorProps) {
  const {
    availability: liveAvailability,
    isChecking,
    isReady,
    isError,
    checkingMessage,
    errorMessage,
    retry,
  } = usePaymentAvailability();
  const availability = availabilityOverride ?? liveAvailability;
  const effectiveReady = Boolean(availabilityOverride) || isReady;
  const effectiveChecking = !availabilityOverride && isChecking;
  const effectiveError = !availabilityOverride && isError;
  const isDark = variant === 'dark';

  const orderedGateways = getOrderedPaymentGateways(availability);
  const bothUnavailable = effectiveReady && !availability.paystack && !availability.moolre;

  // Automatically switch selection only after payment settings load:
  // selects the sole available gateway or switches away from an unavailable one.
  useEffect(() => {
    if (!effectiveReady) return;
    const resolved = resolveSelectedGateway(value, availability);
    if (resolved && resolved !== value) {
      onChange(resolved);
    }
  }, [effectiveReady, value, availability.paystack, availability.moolre, onChange]);

  const cardBase = compact
    ? 'p-3 rounded-xl border-2 flex flex-col gap-2 text-left'
    : 'p-3.5 sm:p-4 rounded-2xl border-2 flex flex-col gap-2.5 text-left';

  const unselected = isDark
    ? 'border-slate-700 bg-slate-900/70 hover:border-slate-500 text-slate-200 cursor-pointer'
    : 'border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900 hover:border-amber-400/60 text-foreground cursor-pointer';

  const disabledStyle = isDark
    ? 'border-slate-800 bg-slate-900/40 text-slate-500 opacity-60 cursor-not-allowed'
    : 'border-slate-200 dark:border-slate-800 bg-slate-100/80 dark:bg-slate-900/40 text-slate-400 dark:text-slate-500 opacity-65 cursor-not-allowed';

  const logoBoxHeight = compact ? 'h-8' : 'h-9';

  return (
    <div className="space-y-2">
      <p
        className={`text-[9px] sm:text-[10px] font-black uppercase tracking-[0.18em] ml-1 ${
          isDark ? 'text-slate-400' : 'text-slate-500 dark:text-slate-400'
        }`}
      >
        {label}
      </p>

      {effectiveChecking ? (
        <div
          role="status"
          aria-live="polite"
          className={`p-3.5 rounded-2xl border-2 flex items-center gap-2.5 text-xs font-bold ${
            isDark
              ? 'border-slate-700 bg-slate-900/70 text-slate-200'
              : 'border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900 text-slate-700 dark:text-slate-200'
          }`}
        >
          <Loader2 className="w-4 h-4 animate-spin shrink-0 text-amber-500" />
          <span>{checkingMessage}</span>
        </div>
      ) : effectiveError ? (
        <div
          role="alert"
          className={`p-3.5 rounded-2xl border flex items-center justify-between gap-3 text-xs font-semibold ${
            isDark
              ? 'bg-red-950/50 border-red-500/40 text-red-200'
              : 'bg-red-50 dark:bg-red-950/30 border-red-200 dark:border-red-500/40 text-red-700 dark:text-red-300'
          }`}
        >
          <div className="flex items-start gap-2 min-w-0">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-red-500" />
            <span>{errorMessage}</span>
          </div>
          <button
            type="button"
            onClick={() => void retry()}
            className={`px-3 py-1.5 rounded-lg text-[11px] font-black uppercase tracking-wider shrink-0 transition-colors cursor-pointer inline-flex items-center gap-1.5 ${
              isDark
                ? 'bg-red-500/20 hover:bg-red-500/30 text-white border border-red-400/50'
                : 'bg-white hover:bg-red-100 text-red-700 border border-red-300 dark:bg-red-900/50 dark:hover:bg-red-900 dark:text-red-100 dark:border-red-500/50'
            }`}
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Retry
          </button>
        </div>
      ) : (
        <>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            {orderedGateways.map((gatewayId) => {
              const meta = GATEWAY_META[gatewayId];
              const available = isGatewayAvailable(gatewayId, availability);
              const isSelected = available && value === gatewayId;
              const selectedClass = isDark ? meta.selectedDarkClass : meta.selectedLightClass;

              return (
                <button
                  key={gatewayId}
                  type="button"
                  disabled={!available}
                  onClick={() => {
                    if (!available) return;
                    onChange(gatewayId);
                  }}
                  aria-pressed={isSelected}
                  aria-disabled={!available}
                  className={`${cardBase} ${
                    !available ? disabledStyle : isSelected ? `${selectedClass} cursor-pointer` : unselected
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 w-full">
                    <div
                      className={`${logoBoxHeight} px-2.5 py-1.5 rounded-lg flex items-center justify-center shrink-0 max-w-[140px] ${
                        meta.logoBgClass
                      } ${!available ? 'grayscale opacity-75' : ''}`}
                    >
                      <img
                        src={meta.logoSrc}
                        alt={meta.logoAlt}
                        width={meta.logoWidth}
                        height={meta.logoHeight}
                        className="h-full w-auto max-w-full object-contain select-none"
                        draggable={false}
                      />
                    </div>
                    {available ? (
                      <span
                        className={`w-5 h-5 rounded-full flex items-center justify-center shrink-0 ${
                          isSelected
                            ? meta.checkBgClass
                            : 'opacity-0 pointer-events-none'
                        }`}
                        aria-hidden={!isSelected}
                      >
                        <Check className="w-3 h-3 stroke-[3]" />
                      </span>
                    ) : (
                      <span
                        className={`text-[9px] font-black uppercase tracking-wider px-2 py-0.5 rounded-md shrink-0 ${
                          isDark
                            ? 'bg-slate-800 text-slate-300 border border-slate-700'
                            : 'bg-slate-200 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
                        }`}
                      >
                        Unavailable
                      </span>
                    )}
                  </div>
                  <div className="min-w-0">
                    <p className="font-black text-xs uppercase truncate leading-tight">
                      {meta.title}
                    </p>
                    <p
                      className={`text-[10px] font-semibold truncate ${
                        isDark ? 'text-slate-400' : 'text-slate-500 dark:text-slate-400'
                      }`}
                    >
                      {available ? meta.subtitle : 'Unavailable'}
                    </p>
                  </div>
                </button>
              );
            })}
          </div>

          {bothUnavailable && (
            <div
              role="alert"
              className={`p-3 rounded-xl border flex items-start gap-2 text-xs font-semibold ${
                isDark
                  ? 'bg-red-950/50 border-red-500/40 text-red-200'
                  : 'bg-red-50 dark:bg-red-950/30 border-red-200 dark:border-red-500/40 text-red-700 dark:text-red-300'
              }`}
            >
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-red-500" />
              <span>{PAYMENTS_UNAVAILABLE_MESSAGE}</span>
            </div>
          )}
        </>
      )}
    </div>
  );
}
