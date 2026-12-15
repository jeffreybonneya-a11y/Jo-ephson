import React, { useEffect, useRef, useState } from 'react';
import { X, CheckCircle2, ArrowRight, Bell, Tag, Sparkles } from 'lucide-react';
import { Button } from '@/components/ui/button';
import ViewportModal from './ViewportModal';
import {
  POST_PURCHASE_WHATSAPP_EVENT,
  isPostPurchaseWhatsAppSuppressed,
  suppressPostPurchaseWhatsApp,
  openWhatsAppChannelExternally,
} from '@/src/lib/postPurchaseWhatsApp';

export default function PostPurchaseWhatsAppModal() {
  const [isOpen, setIsOpen] = useState(false);
  const [dontShowAgain, setDontShowAgain] = useState(false);
  const [activeReference, setActiveReference] = useState<string>('');
  const handledModalRefs = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const handleVerifiedPayment = (event: Event) => {
      const customEvent = event as CustomEvent<{ reference?: string }>;
      const ref = String(customEvent?.detail?.reference || '').trim();
      if (!ref) return;
      if (isPostPurchaseWhatsAppSuppressed()) return;
      if (handledModalRefs.current.has(ref)) return;

      handledModalRefs.current.add(ref);
      setActiveReference(ref);
      setDontShowAgain(false);
      setIsOpen(true);
    };

    window.addEventListener(POST_PURCHASE_WHATSAPP_EVENT, handleVerifiedPayment);
    return () => {
      window.removeEventListener(POST_PURCHASE_WHATSAPP_EVENT, handleVerifiedPayment);
    };
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    window.dispatchEvent(
      new CustomEvent('DGN_POST_PURCHASE_WHATSAPP_VISIBILITY', {
        detail: { open: isOpen },
      })
    );
  }, [isOpen]);

  const persistOptOutIfChecked = () => {
    if (dontShowAgain) {
      suppressPostPurchaseWhatsApp();
    }
  };

  const handleFollowChannel = () => {
    persistOptOutIfChecked();
    openWhatsAppChannelExternally();
    setIsOpen(false);
  };

  const handleExit = () => {
    persistOptOutIfChecked();
    setIsOpen(false);
  };

  return (
    <ViewportModal
      isOpen={isOpen}
      onClose={handleExit}
      id="post-purchase-whatsapp-overlay"
      zIndexClass="z-[200]"
      ariaLabelledBy="post-purchase-wa-title"
      ariaDescribedBy="post-purchase-wa-description"
      dataAttributes={{ 'data-reference': activeReference }}
      cardClassName="sm:max-w-md bg-[#0B132B] border border-amber-500/35 rounded-3xl p-4 sm:p-6 shadow-[0_20px_60px_rgba(0,0,0,0.85),0_0_32px_rgba(37,211,102,0.16)] text-white"
    >
          {/* Top Brand Accent Bar */}
          <div className="absolute top-0 left-0 right-0 h-1.5 bg-gradient-to-r from-amber-400 via-[#25D366] to-amber-400 rounded-t-3xl" />

          {/* Accessible Close Button */}
          <button
            id="btn-close-post-purchase-wa"
            type="button"
            onClick={handleExit}
            className="absolute top-3 right-3 w-8 h-8 rounded-full bg-slate-800/90 hover:bg-slate-700 text-slate-300 hover:text-white flex items-center justify-center transition-colors border border-slate-700/70 cursor-pointer z-20"
            aria-label="Close WhatsApp channel prompt"
          >
            <X className="w-4 h-4" />
          </button>

          {/* Compact Header + Verified Icon */}
          <div className="flex flex-col items-center text-center pt-1 mb-3">
            <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-500/30 text-emerald-300 text-[10px] font-black tracking-wider uppercase mb-2.5">
              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
              <span>Order Payment Confirmed</span>
            </div>

            <div className="relative w-12 h-12 sm:w-14 sm:h-14 rounded-2xl bg-gradient-to-br from-[#25D366] to-[#1EBE5D] flex items-center justify-center shadow-[0_8px_22px_rgba(37,211,102,0.38)] border border-white/25 mb-2.5">
              <svg
                viewBox="0 0 24 24"
                className="w-7 h-7 sm:w-8 sm:h-8 fill-white drop-shadow-[0_1px_2px_rgba(0,0,0,0.25)]"
                aria-hidden="true"
              >
                <path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413Z" />
              </svg>
            </div>

            <h2
              id="post-purchase-wa-title"
              className="text-lg sm:text-xl font-black bg-gradient-to-r from-amber-200 via-amber-300 to-yellow-400 bg-clip-text text-transparent tracking-tight leading-snug"
            >
              Stay Connected with DataGhanaNow!
            </h2>

            <p
              id="post-purchase-wa-description"
              className="text-xs sm:text-sm text-slate-300 font-medium leading-relaxed mt-1.5"
            >
              Join our official WhatsApp Channel to stay updated on your orders, get exclusive discounts, discover upcoming promotions and never miss an exciting deal!
            </p>
          </div>

          {/* Compact Value Highlights */}
          <div className="bg-[#101C3D] border border-amber-500/20 rounded-2xl p-3 space-y-2 mb-3 text-left">
            <div className="flex items-center gap-2.5">
              <div className="w-6 h-6 rounded-lg bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center shrink-0">
                <Bell className="w-3.5 h-3.5 text-emerald-400" />
              </div>
              <p className="text-xs text-slate-200 leading-snug">
                <strong className="text-emerald-300">Order &amp; Service Updates:</strong> Important announcements and instant delivery alerts.
              </p>
            </div>

            <div className="flex items-center gap-2.5">
              <div className="w-6 h-6 rounded-lg bg-amber-500/15 border border-amber-500/30 flex items-center justify-center shrink-0">
                <Tag className="w-3.5 h-3.5 text-amber-400" />
              </div>
              <p className="text-xs text-slate-200 leading-snug">
                <strong className="text-amber-300">Discounts &amp; Exclusive Offers:</strong> Special price drops, promos, and member deals.
              </p>
            </div>

            <div className="flex items-center gap-2.5">
              <div className="w-6 h-6 rounded-lg bg-sky-500/15 border border-sky-500/30 flex items-center justify-center shrink-0">
                <Sparkles className="w-3.5 h-3.5 text-sky-400" />
              </div>
              <p className="text-xs text-slate-200 leading-snug">
                <strong className="text-sky-300">Upcoming Promotions:</strong> Stay connected with DataGhanaNow anytime.
              </p>
            </div>
          </div>

          {/* Optional Opt-Out Checkbox */}
          <label
            htmlFor="post-purchase-wa-dont-show"
            className="flex items-center gap-2.5 min-h-[40px] px-3 py-1.5 mb-3 rounded-xl bg-slate-900/70 border border-slate-800 hover:border-slate-700 cursor-pointer select-none"
          >
            <input
              id="post-purchase-wa-dont-show"
              type="checkbox"
              checked={dontShowAgain}
              onChange={(e) => setDontShowAgain(e.target.checked)}
              className="w-4 h-4 rounded border-slate-600 bg-slate-950 text-emerald-500 focus:ring-amber-400 focus:ring-offset-0 cursor-pointer shrink-0"
            />
            <span className="text-xs font-medium text-slate-200">
              Don&apos;t show this message again
            </span>
          </label>

          {/* Action Buttons */}
          <div className="space-y-2">
            <Button
              id="btn-post-purchase-follow-channel"
              type="button"
              onClick={handleFollowChannel}
              size="lg"
              className="w-full min-h-[48px] h-12 rounded-2xl font-black text-sm sm:text-base bg-gradient-to-r from-emerald-500 via-[#25D366] to-emerald-600 hover:brightness-110 active:scale-[0.98] text-slate-950 shadow-[0_6px_22px_rgba(37,211,102,0.35)] transition-all flex items-center justify-center gap-2 border border-emerald-300/40 cursor-pointer"
            >
              <span>Okay, Follow Channel</span>
              <ArrowRight className="w-4 h-4 stroke-[2.75]" />
            </Button>

            <Button
              id="btn-post-purchase-already-joined"
              type="button"
              variant="outline"
              onClick={handleExit}
              size="lg"
              className="w-full min-h-[44px] h-11 rounded-2xl font-bold text-xs sm:text-sm bg-slate-900/80 border-slate-700 hover:bg-slate-800 text-slate-200 hover:text-white transition-all cursor-pointer"
            >
              Already Joined, Exit
            </Button>
          </div>
    </ViewportModal>
  );
}
