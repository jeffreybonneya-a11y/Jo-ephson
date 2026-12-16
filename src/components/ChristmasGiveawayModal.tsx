import React, { useEffect, useRef, useState } from 'react';
import { Gift, ArrowRight, X, MessageCircle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import ViewportModal from './ViewportModal';
import {
  CHRISTMAS_GIVEAWAY_DELAY_MS,
  openChristmasWhatsAppChannel,
  setChristmasGiveawayOptOut,
  markChristmasGiveawayDismissedInSession,
  shouldScheduleChristmasGiveawayPopup,
  isChristmasGiveawayOptedOut,
  isChristmasGiveawayDismissedInSession,
} from '@/src/lib/christmasGiveawayPromo';

interface ChristmasGiveawayModalProps {
  enabled: boolean;
}

export default function ChristmasGiveawayModal({ enabled }: ChristmasGiveawayModalProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [dontShowAgain, setDontShowAgain] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined') return;

    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }

    if (!enabled || isOpen || !shouldScheduleChristmasGiveawayPopup()) {
      return;
    }

    timerRef.current = setTimeout(() => {
      timerRef.current = null;

      if (isChristmasGiveawayOptedOut() || isChristmasGiveawayDismissedInSession()) {
        return;
      }

      if (typeof document !== 'undefined' && document.querySelector('[role="dialog"]')) {
        return;
      }

      markChristmasGiveawayDismissedInSession();
      setDontShowAgain(false);
      setIsOpen(true);
    }, CHRISTMAS_GIVEAWAY_DELAY_MS);

    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [enabled, isOpen]);

  const handleToggleDontShowAgain = (checked: boolean) => {
    setDontShowAgain(checked);
    setChristmasGiveawayOptOut(checked);
  };

  const finalizeClose = () => {
    markChristmasGiveawayDismissedInSession();
    if (dontShowAgain) {
      setChristmasGiveawayOptOut(true);
    }
    setIsOpen(false);
  };

  const handleFollowChannel = () => {
    openChristmasWhatsAppChannel();
    finalizeClose();
  };

  const handleAlreadyFollower = () => {
    finalizeClose();
  };

  const handleCloseX = () => {
    finalizeClose();
  };

  return (
    <ViewportModal
      isOpen={isOpen}
      onClose={handleCloseX}
      id="christmas-giveaway-modal-overlay"
      zIndexClass="z-[118]"
      ariaLabelledBy="christmas-giveaway-title"
      ariaDescribedBy="christmas-giveaway-description"
      cardClassName="sm:max-w-md bg-[#0B132B] border border-amber-500/40 rounded-3xl p-5 sm:p-6 shadow-[0_24px_64px_rgba(0,0,0,0.88),0_0_36px_rgba(220,38,38,0.16)] text-white"
    >
      {/* Festive red, green & gold ribbon bar */}
      <div
        aria-hidden="true"
        className="absolute top-0 left-0 right-0 h-1.5 bg-gradient-to-r from-red-600 via-amber-400 to-emerald-600 rounded-t-3xl"
      />

      {/* Top-right Close Button */}
      <button
        id="btn-close-christmas-giveaway-x"
        type="button"
        onClick={handleCloseX}
        className="absolute top-3.5 right-3.5 w-9 h-9 rounded-full bg-slate-800/90 hover:bg-slate-700 text-slate-200 hover:text-white flex items-center justify-center transition-colors border border-slate-700/80 cursor-pointer z-20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
        aria-label="Close Christmas data giveaway popup"
      >
        <X className="w-4 h-4" />
      </button>

      {/* Festive Gift & WhatsApp Header Visual */}
      <div className="flex flex-col items-center text-center pt-2 mb-4">
        <div className="relative flex items-center justify-center mb-3.5">
          <div className="w-14 h-14 sm:w-16 sm:h-16 rounded-2xl bg-gradient-to-br from-red-600 via-red-700 to-emerald-700 flex items-center justify-center border border-amber-400/50 shadow-[0_8px_24px_rgba(220,38,38,0.35)]">
            <Gift className="w-7 h-7 sm:w-8 sm:h-8 text-amber-200" aria-hidden="true" />
          </div>
          <div
            aria-hidden="true"
            className="absolute -bottom-1.5 -right-2 w-7 h-7 rounded-full bg-[#25D366] border-2 border-[#0B132B] flex items-center justify-center shadow-md"
          >
            <MessageCircle className="w-3.5 h-3.5 text-slate-950 fill-slate-950" />
          </div>
        </div>

        <p className="text-xs font-semibold tracking-wider uppercase text-amber-300 mb-1.5">
          DataGhanaNow · Christmas Promo
        </p>

        <h2
          id="christmas-giveaway-title"
          className="text-xl sm:text-2xl font-black tracking-tight leading-tight text-balance bg-gradient-to-r from-amber-200 via-yellow-300 to-amber-400 bg-clip-text text-transparent"
        >
          🎄 CHRISTMAS DATA GIVEAWAY!
        </h2>
      </div>

      {/* Main Promotional Copy */}
      <div
        id="christmas-giveaway-description"
        className="text-center space-y-2.5 pb-4 mb-4 border-b border-white/10"
      >
        <p className="text-sm sm:text-base font-bold text-emerald-300">
          Christmas Promo Is Ongoing!
        </p>
        <p className="text-sm sm:text-[15px] font-semibold text-white leading-snug">
          Follow our official WhatsApp Channel for a chance to receive{' '}
          <span className="text-amber-300 font-extrabold">FREE 5GB – 10GB data!</span>
        </p>
        <p className="text-xs sm:text-sm text-slate-300 leading-relaxed">
          Stay connected, follow our channel and don&apos;t miss out on our exciting Christmas giveaways, special discounts and upcoming promotions.
        </p>
      </div>

      {/* Don't Show This Again Preference */}
      <label
        htmlFor="christmas-giveaway-dont-show"
        className="flex items-center gap-2.5 min-h-[44px] px-3 py-2 mb-3.5 rounded-xl bg-slate-900/75 border border-slate-800 hover:border-slate-700 cursor-pointer select-none transition-colors"
      >
        <input
          id="christmas-giveaway-dont-show"
          type="checkbox"
          checked={dontShowAgain}
          onChange={(e) => handleToggleDontShowAgain(e.target.checked)}
          className="w-4 h-4 rounded border-slate-600 bg-slate-950 text-emerald-500 focus:ring-amber-400 focus:ring-offset-0 cursor-pointer shrink-0"
        />
        <span className="text-xs sm:text-sm font-medium text-slate-200">
          Don&apos;t show this again
        </span>
      </label>

      {/* Action Buttons */}
      <div className="space-y-2.5">
        <Button
          id="btn-christmas-follow-whatsapp"
          type="button"
          onClick={handleFollowChannel}
          size="lg"
          className="w-full min-h-[48px] h-12 rounded-2xl font-black text-sm sm:text-base bg-gradient-to-r from-emerald-500 via-[#25D366] to-emerald-600 hover:brightness-110 active:scale-[0.98] text-slate-950 shadow-[0_6px_22px_rgba(37,211,102,0.35)] transition-all flex items-center justify-center gap-2 border border-emerald-300/40 cursor-pointer whitespace-nowrap"
        >
          <span>Follow WhatsApp Channel</span>
          <ArrowRight className="w-4 h-4 stroke-[2.75]" />
        </Button>

        <Button
          id="btn-christmas-already-follower"
          type="button"
          variant="outline"
          onClick={handleAlreadyFollower}
          size="lg"
          className="w-full min-h-[44px] h-11 rounded-2xl font-bold text-xs sm:text-sm bg-slate-900/80 border-slate-700 hover:bg-slate-800 text-slate-200 hover:text-white transition-all cursor-pointer whitespace-nowrap"
        >
          Already a Follower
        </Button>
      </div>
    </ViewportModal>
  );
}
