import React from 'react';
import { Check } from 'lucide-react';
import type { PaymentGatewayChoice } from '@/src/lib/moolre';

interface PaymentMethodSelectorProps {
  value: PaymentGatewayChoice;
  onChange: (value: PaymentGatewayChoice) => void;
  variant?: 'light' | 'dark';
  compact?: boolean;
  label?: string;
}

export default function PaymentMethodSelector({
  value,
  onChange,
  variant = 'light',
  compact = false,
  label = 'Payment Method',
}: PaymentMethodSelectorProps) {
  const isDark = variant === 'dark';

  const cardBase = compact
    ? 'p-3 rounded-xl border-2 flex flex-col gap-2 text-left cursor-pointer'
    : 'p-3.5 sm:p-4 rounded-2xl border-2 flex flex-col gap-2.5 text-left cursor-pointer';

  const unselected = isDark
    ? 'border-slate-700 bg-slate-900/70 hover:border-slate-500 text-slate-200'
    : 'border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900 hover:border-amber-400/60 text-foreground';

  const selectedPaystack = isDark
    ? 'border-amber-400 bg-amber-500/15 ring-1 ring-amber-400/60 text-white shadow-sm'
    : 'border-amber-500 bg-amber-500/10 dark:bg-amber-500/20 ring-1 ring-amber-500 shadow-sm';

  const selectedMoolre = isDark
    ? 'border-emerald-400 bg-emerald-500/15 ring-1 ring-emerald-400/60 text-white shadow-sm'
    : 'border-emerald-500 bg-emerald-500/10 dark:bg-emerald-500/20 ring-1 ring-emerald-500 shadow-sm';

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
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
        <button
          type="button"
          onClick={() => onChange('paystack')}
          aria-pressed={value === 'paystack'}
          className={`${cardBase} ${value === 'paystack' ? selectedPaystack : unselected}`}
        >
          <div className="flex items-center justify-between gap-2 w-full">
            <div
              className={`${logoBoxHeight} px-2.5 py-1.5 rounded-lg bg-white border border-slate-200/80 flex items-center justify-center shrink-0 max-w-[140px]`}
            >
              <img
                src="/images/payment/paystack-logo.svg"
                alt="Paystack"
                width={157}
                height={28}
                className="h-full w-auto max-w-full object-contain select-none"
                draggable={false}
              />
            </div>
            <span
              className={`w-5 h-5 rounded-full flex items-center justify-center shrink-0 ${
                value === 'paystack'
                  ? 'bg-amber-400 text-slate-950'
                  : 'opacity-0 pointer-events-none'
              }`}
              aria-hidden={value !== 'paystack'}
            >
              <Check className="w-3 h-3 stroke-[3]" />
            </span>
          </div>
          <div className="min-w-0">
            <p className="font-black text-xs uppercase truncate leading-tight">Paystack</p>
            <p
              className={`text-[10px] font-semibold truncate ${
                isDark ? 'text-slate-400' : 'text-slate-500 dark:text-slate-400'
              }`}
            >
              Card / MoMo
            </p>
          </div>
        </button>

        <button
          type="button"
          onClick={() => onChange('moolre')}
          aria-pressed={value === 'moolre'}
          className={`${cardBase} ${value === 'moolre' ? selectedMoolre : unselected}`}
        >
          <div className="flex items-center justify-between gap-2 w-full">
            <div
              className={`${logoBoxHeight} px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700/80 flex items-center justify-center shrink-0 max-w-[140px]`}
            >
              <img
                src="/images/payment/moolre-logo.png"
                alt="Moolre"
                width={1464}
                height={372}
                className="h-full w-auto max-w-full object-contain select-none"
                draggable={false}
              />
            </div>
            <span
              className={`w-5 h-5 rounded-full flex items-center justify-center shrink-0 ${
                value === 'moolre'
                  ? 'bg-emerald-500 text-white'
                  : 'opacity-0 pointer-events-none'
              }`}
              aria-hidden={value !== 'moolre'}
            >
              <Check className="w-3 h-3 stroke-[3]" />
            </span>
          </div>
          <div className="min-w-0">
            <p className="font-black text-xs uppercase truncate leading-tight">Moolre MoMo</p>
            <p
              className={`text-[10px] font-semibold truncate ${
                isDark ? 'text-slate-400' : 'text-slate-500 dark:text-slate-400'
              }`}
            >
              MTN / Telecel / AT
            </p>
          </div>
        </button>
      </div>
    </div>
  );
}
