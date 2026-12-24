import React, { useState, useRef, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { motion } from 'motion/react';
import { Gift, Sparkles, X, Trophy, RefreshCw, CheckCircle2, Loader2, Crown, Zap, Clock, AlertTriangle } from 'lucide-react';
import { toast } from 'sonner';
import { auth } from '../lib/firebase';
import { openPaystackPopup } from '../lib/paystack';
import { getApiUrl, getOptionalAuthHeaders } from '../lib/api';
import { usePaymentAvailability, fetchLivePaymentAvailability } from '../hooks/usePaymentAvailability';
import { PAYMENTS_UNAVAILABLE_MESSAGE } from '../lib/paymentAvailability';
import ViewportModal from './ViewportModal';

const getTodayKey = () => {
  const d = new Date();
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

const checkHasSpunToday = (uid?: string | null): boolean => {
  if (typeof window === 'undefined') return false;
  try {
    const today = getTodayKey();
    const guestSpin = localStorage.getItem('free_data_spin_guest');
    if (guestSpin === today) return true;
    if (uid) {
      const userSpin = localStorage.getItem(`free_data_spin_${uid}`);
      if (userSpin === today) return true;
    }
  } catch (e) {
    console.warn("Daily check error:", e);
  }
  return false;
};

const saveSpinForToday = (uid?: string | null) => {
  if (typeof window === 'undefined') return;
  try {
    const today = getTodayKey();
    localStorage.setItem('free_data_spin_guest', today);
    if (uid) {
      localStorage.setItem(`free_data_spin_${uid}`, today);
    }
  } catch (e) {
    console.warn("Daily save error:", e);
  }
};

const getTimeUntilMidnight = (): string => {
  const now = new Date();
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 0);
  const diffMs = tomorrow.getTime() - now.getTime();
  const hours = Math.floor(diffMs / (1000 * 60 * 60));
  const mins = Math.floor((diffMs % (1000 * 60 * 60)) / (1000 * 60));
  return `${hours}h ${mins}m`;
};

interface FreeDataFloatingWidgetProps {
  // Optional props if needed
}

export default function FreeDataFloatingWidget(_props: FreeDataFloatingWidgetProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [step, setStep] = useState<'payment' | 'spinning' | 'won' | 'lost' | 'daily_limit'>('payment');
  const [isPaying, setIsPaying] = useState(false);
  const [paymentRef, setPaymentRef] = useState<string>('');
  const [hasSpunToday, setHasSpunToday] = useState(false);
  const [timeUntilReset, setTimeUntilReset] = useState(getTimeUntilMidnight());
  
  // Wheel state
  const [isSpinning, setIsSpinning] = useState(false);
  const [wheelRotation, setWheelRotation] = useState(0);
  const [spinCompleted, setSpinCompleted] = useState(false);
  
  // Claim state
  const [phone, setPhone] = useState('');
  const [network, setNetwork] = useState('MTN');
  const [isSubmittingClaim, setIsSubmittingClaim] = useState(false);
  const [claimSubmitted, setClaimSubmitted] = useState(false);

  useEffect(() => {
    setHasSpunToday(checkHasSpunToday(auth.currentUser?.uid));
    const interval = setInterval(() => {
      setTimeUntilReset(getTimeUntilMidnight());
      setHasSpunToday(checkHasSpunToday(auth.currentUser?.uid));
    }, 30000);
    return () => clearInterval(interval);
  }, []);

  // Drag vs Click detection
  const dragStartPos = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const isDraggingRef = useRef(false);

  const handlePointerDown = (e: React.PointerEvent) => {
    dragStartPos.current = { x: e.clientX, y: e.clientY };
    isDraggingRef.current = false;
  };

  const handlePointerUp = (e: React.PointerEvent) => {
    const dist = Math.hypot(e.clientX - dragStartPos.current.x, e.clientY - dragStartPos.current.y);
    if (dist > 6) {
      isDraggingRef.current = true;
    }
  };

  const handleWidgetClick = () => {
    if (isDraggingRef.current) return;
    const already = checkHasSpunToday(auth.currentUser?.uid);
    setHasSpunToday(already);
    setIsOpen(true);
    if (already) {
      setStep('daily_limit');
    } else {
      setStep('payment');
    }
  };

  const {
    isChecking: isCheckingPayments,
    isReady: isPaymentReady,
    isError: isPaymentError,
    isPaystackAvailable,
    checkingMessage,
    errorMessage: paymentErrorMessage,
    retry: retryPaymentAvailability,
  } = usePaymentAvailability();

  // Step 1: Process Paystack Payment of GH₵1
  const handlePaystackPayment = async () => {
    if (checkHasSpunToday(auth.currentUser?.uid)) {
      toast.error("You've already used your daily spin for today! Come back tomorrow");
      setStep('daily_limit');
      return;
    }
    const liveAvailability = await fetchLivePaymentAvailability();
    if (!liveAvailability) {
      toast.error(paymentErrorMessage);
      return;
    }
    if (!liveAvailability.paystack) {
      toast.error("Paystack is temporarily unavailable. Please try again later.");
      return;
    }
    setIsPaying(true);
    try {
      const activeUser = auth.currentUser;
      const userEmail = (activeUser?.email && activeUser.email.includes("@"))
        ? activeUser.email
        : "customer@dataghananow.com";

      let publicKey = "pk_live_1a324af248d2bb1e2f784e7c27981f58f7d66b2c";
      try {
        const pkRes = await fetch(getApiUrl("/api/paystack-public-key"));
        const pkData = await pkRes.json();
        if (pkData?.publicKey) {
          publicKey = pkData.publicKey;
        }
      } catch (e) {
        console.warn("Using default Paystack public key:", e);
      }

      const generatedRef = `FREE_DATA_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

      await openPaystackPopup({
        key: publicKey,
        email: userEmail,
        amount: 100, // 100 pesewas = GH₵1.00
        currency: "GHS",
        ref: generatedRef,
        onSuccess: (ref) => {
          setIsPaying(false);
          setPaymentRef(ref || generatedRef);
          setStep('spinning');
          toast.success("Payment confirmed! Your spin is unlocked");
        },
        onClose: () => {
          setIsPaying(false);
          toast.info("Payment popup closed.");
        }
      });
    } catch (err) {
      console.error("Paystack error:", err);
      setIsPaying(false);
      toast.error("Failed to start Paystack payment. Please try again.");
    }
  };

  // Step 2: Trigger spin (1 Spin / Day & virtually all tries fall on Try Again)
  const handleSpinWheel = () => {
    if (isSpinning || spinCompleted) return;

    if (checkHasSpunToday(auth.currentUser?.uid)) {
      toast.error("You have already used your 1 daily spin for today!");
      setStep('daily_limit');
      return;
    }

    setIsSpinning(true);
    saveSpinForToday(auth.currentUser?.uid);
    setHasSpunToday(true);

    // Rule: "no one wins. but hardly wins some. All tried effort must fall on try again."
    const isWin = Math.random() < 0.005;

    // Wheel segments (8 segments total, alternating Win and Try Again)
    // Even indices (0, 2, 4, 6) = Win 🎉
    // Odd indices (1, 3, 5, 7) = Try again 🥲
    const winSegments = [0, 2, 4, 6];
    const lossSegments = [1, 3, 5, 7];

    const chosenSegmentList = isWin ? winSegments : lossSegments;
    const targetSegment = chosenSegmentList[Math.floor(Math.random() * chosenSegmentList.length)];

    // Calculate rotation: 5 full spins (1800 deg) + target angle offset
    const segmentAngle = 45;
    const offset = segmentAngle * targetSegment + 22.5;
    const totalRotation = wheelRotation + 1800 + (360 - (offset % 360));

    setWheelRotation(totalRotation);

    setTimeout(() => {
      setIsSpinning(false);
      setSpinCompleted(true);
      if (isWin) {
        setStep('won');
        toast.success("WINNER! You won free data!");
      } else {
        setStep('lost');
      }
    }, 3800);
  };

  // Step 3: Handle Claim submission for Winners
  const handleClaimSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!phone.trim() || phone.trim().length < 9) {
      toast.error("Please enter a valid phone number.");
      return;
    }

    setIsSubmittingClaim(true);
    try {
      const cleanPhone = phone.trim();
      const headers = await getOptionalAuthHeaders();
      const claimRes = await fetch(getApiUrl('/api/free-data/claim'), {
        method: 'POST',
        headers,
        body: JSON.stringify({
          phone: cleanPhone,
          network,
          paymentRef,
        }),
      });
      const claimData = await claimRes.json().catch(() => ({}));
      if (!claimRes.ok || !claimData.success) {
        throw new Error(claimData.error || 'Failed to submit claim. Please try again.');
      }

      setClaimSubmitted(true);
      toast.success("Free Data Order submitted to Admin!");
    } catch (err: any) {
      console.error("Error submitting claim:", err);
      toast.error(err.message || "Failed to submit claim. Please try again.");
    } finally {
      setIsSubmittingClaim(false);
    }
  };

  const resetModal = () => {
    setIsOpen(false);
    // Delay resetting steps slightly so closing animation looks smooth
    setTimeout(() => {
      setStep('payment');
      setIsPaying(false);
      setPaymentRef('');
      setIsSpinning(false);
      setSpinCompleted(false);
      setPhone('');
      setClaimSubmitted(false);
    }, 300);
  };

  const floatingPill = (
      <motion.div
        drag
        dragElastic={0.1}
        dragMomentum={false}
        initial={{ right: 24, bottom: 24 }}
        className="fixed z-[90] touch-none select-none cursor-move"
        style={{ touchAction: 'none' }}
      >
        <div
          onPointerDown={handlePointerDown}
          onPointerUp={handlePointerUp}
          onClick={handleWidgetClick}
          className="flex items-center gap-2.5 px-4 py-2.5 rounded-full shadow-[0_10px_30px_rgba(11,19,43,0.5)] border-2 border-amber-400 bg-[#0B132B] text-amber-300 hover:scale-105 active:scale-95 transition-all group"
        >
          <div className="relative flex items-center justify-center w-7 h-7 rounded-full bg-amber-400/20 text-amber-300">
            <Gift className="w-4 h-4" />
          </div>
          <div className="flex flex-col text-left">
            <span className="text-[11px] font-black uppercase tracking-wider text-amber-300 group-hover:text-amber-200">
              Get Free Data
            </span>
            <span className="text-[9px] font-bold text-amber-400/80 -mt-0.5">
              Spin to Win!
            </span>
          </div>
        </div>
      </motion.div>
  );

  return (
    <>
      {typeof document !== 'undefined' ? createPortal(floatingPill, document.body) : floatingPill}

      {/* 2. Modal Popup */}
      <ViewportModal
        isOpen={isOpen}
        onClose={resetModal}
        id="free-data-floating-modal-overlay"
        zIndexClass="z-[150]"
        overlayClassName="bg-slate-950/70 backdrop-blur-sm"
        ariaLabel="Get Free Data"
        cardClassName="sm:max-w-md flex flex-col rounded-3xl border-2 border-amber-400/40 bg-[#0B132B] text-white shadow-2xl"
      >
              {/* Header bar */}
              <div className="flex items-center justify-between p-4 sm:p-5 border-b border-amber-400/20 bg-[#070D1E] shrink-0">
                <div className="flex items-center gap-2.5">
                  <div className="p-2 rounded-xl bg-amber-400/20 text-amber-300">
                    <Gift className="w-5 h-5" />
                  </div>
                  <div>
                    <h3 className="font-black text-base text-amber-300 uppercase tracking-wide">
                      Get Free Data
                    </h3>
                    <p className="text-[10px] font-bold text-slate-400">
                      Pay GH₵1 Paystack to Spin & Win!
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={resetModal}
                  aria-label="Close Get Free Data modal"
                  className="w-8 h-8 rounded-xl hover:bg-white/10 text-slate-300 hover:text-white flex items-center justify-center transition-all cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              {/* Modal Body */}
              <div className="p-4 sm:p-6 overflow-y-auto overscroll-contain flex-1">
                {/* STEP 1: PAYMENT GATE */}
                {step === 'payment' && (
                  <div className="flex flex-col items-center text-center space-y-5">
                    <div className="w-20 h-20 rounded-full bg-amber-400/10 border-2 border-amber-400/30 flex items-center justify-center text-amber-300 shadow-inner">
                      <Zap className="w-10 h-10 text-amber-400" />
                    </div>

                    <div className="space-y-2">
                      <h4 className="text-xl font-black text-white">
                        Unlock Your Lucky Spin 🎡
                      </h4>
                      <p className="text-xs text-slate-300 leading-relaxed px-4">
                        Pay a small fee of <span className="text-amber-300 font-bold">GH₵1.00</span> via Paystack to unlock a genuinely random spin wheel for a chance to win free data!
                      </p>
                    </div>

                    <div className="w-full p-4 rounded-2xl bg-slate-900/80 border border-amber-400/20 flex items-center justify-between text-left">
                      <div>
                        <span className="text-[10px] font-black uppercase text-slate-400">Entry Ticket</span>
                        <p className="font-black text-sm text-white">1x Lucky Spin Wheel</p>
                      </div>
                      <span className="text-lg font-black text-amber-300">GH₵ 1.00</span>
                    </div>

                    {isPaymentError && (
                      <div
                        role="alert"
                        className="w-full p-3.5 rounded-2xl bg-red-950/50 border border-red-500/40 text-red-200 flex items-center justify-between gap-3 text-left text-xs font-semibold"
                      >
                        <div className="flex items-start gap-2 min-w-0">
                          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-red-400" />
                          <span>{paymentErrorMessage}</span>
                        </div>
                        <button
                          type="button"
                          onClick={() => void retryPaymentAvailability()}
                          className="px-3 py-1.5 rounded-lg text-[11px] font-black uppercase tracking-wider shrink-0 bg-red-500/20 hover:bg-red-500/30 text-white border border-red-400/50 inline-flex items-center gap-1.5 cursor-pointer"
                        >
                          <RefreshCw className="w-3.5 h-3.5" />
                          Retry
                        </button>
                      </div>
                    )}

                    <button
                      type="button"
                      disabled={isPaying || !isPaymentReady || !isPaystackAvailable}
                      onClick={handlePaystackPayment}
                      className="w-full h-13 rounded-2xl bg-amber-400 hover:bg-amber-300 text-slate-950 font-black uppercase text-sm tracking-wider flex items-center justify-center gap-2 shadow-lg shadow-amber-400/20 transition-all active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                    >
                      {isCheckingPayments ? (
                        <>
                          <Loader2 className="w-4 h-4 animate-spin" />
                          <span className="text-xs px-2">{checkingMessage}</span>
                        </>
                      ) : isPaymentError ? (
                        <span className="text-xs px-2">Payment Availability Unavailable</span>
                      ) : !isPaystackAvailable ? (
                        <span className="text-xs px-2">{PAYMENTS_UNAVAILABLE_MESSAGE}</span>
                      ) : isPaying ? (
                        <>
                          <Loader2 className="w-5 h-5 animate-spin" /> Processing Payment...
                        </>
                      ) : (
                        <>
                          Pay GH₵1 via Paystack & Spin
                        </>
                      )}
                    </button>
                  </div>
                )}

                {/* STEP 2: SPIN WHEEL */}
                {step === 'spinning' && (
                  <div className="flex flex-col items-center text-center space-y-5">
                    <div className="space-y-1">
                      <span className="text-[10px] font-black uppercase tracking-widest text-amber-400">
                        Payment Verified ✅
                      </span>
                      <h4 className="text-xl font-black text-white">
                        Spin the Lucky Wheel! 🎡
                      </h4>
                    </div>

                    {/* Wheel Container */}
                    <div className="relative w-56 h-56 my-2 flex items-center justify-center">
                      {/* Wheel Pointer */}
                      <div className="absolute -top-3 left-1/2 -translate-x-1/2 z-20 w-0 h-0 border-l-[10px] border-l-transparent border-r-[10px] border-r-transparent border-t-[18px] border-t-amber-400 drop-shadow-md" />

                      {/* Rotating Wheel */}
                      <div
                        className="w-full h-full rounded-full border-4 border-amber-400 shadow-[0_0_30px_rgba(251,191,36,0.3)] transition-all duration-[3500ms] cubic-bezier(0.15, 0.9, 0.2, 1) overflow-hidden relative bg-[#070D1E]"
                        style={{ transform: `rotate(${wheelRotation}deg)` }}
                      >
                        {/* 8 Wheel Segments */}
                        {[
                          { text: "Win", bg: "#FBBF24", color: "#0B132B" },
                          { text: "Try again", bg: "#1E293B", color: "#F8FAFC" },
                          { text: "Win", bg: "#FBBF24", color: "#0B132B" },
                          { text: "Try again", bg: "#1E293B", color: "#F8FAFC" },
                          { text: "Win", bg: "#FBBF24", color: "#0B132B" },
                          { text: "Try again", bg: "#1E293B", color: "#F8FAFC" },
                          { text: "Win", bg: "#FBBF24", color: "#0B132B" },
                          { text: "Try again", bg: "#1E293B", color: "#F8FAFC" },
                        ].map((seg, idx) => (
                          <div
                            key={idx}
                            className="absolute top-0 left-0 w-full h-full origin-center flex items-center justify-center"
                            style={{
                              transform: `rotate(${idx * 45}deg)`,
                              clipPath: "polygon(50% 50%, 50% 0%, 85.35% 14.65%)",
                              backgroundColor: seg.bg,
                            }}
                          >
                            <span
                              className="absolute top-6 font-black text-[11px] uppercase tracking-tighter"
                              style={{
                                color: seg.color,
                                transform: "rotate(22.5deg)",
                              }}
                            >
                              {seg.text}
                            </span>
                          </div>
                        ))}

                        {/* Center Hub */}
                        <div className="absolute inset-0 m-auto w-12 h-12 rounded-full bg-[#0B132B] border-2 border-amber-400 shadow-md flex items-center justify-center z-10">
                          <Sparkles className="w-5 h-5 text-amber-400" />
                        </div>
                      </div>
                    </div>

                    <button
                      disabled={isSpinning || spinCompleted}
                      onClick={handleSpinWheel}
                      className="w-full h-13 rounded-2xl bg-amber-400 hover:bg-amber-300 text-slate-950 font-black uppercase text-sm tracking-wider flex items-center justify-center gap-2 shadow-lg transition-all active:scale-95 disabled:opacity-50 cursor-pointer"
                    >
                      {isSpinning ? (
                        <>
                          <Loader2 className="w-5 h-5 animate-spin" /> Spinning Wheel...
                        </>
                      ) : (
                        <>
                          <Sparkles className="w-5 h-5" /> SPIN NOW! 🎡
                        </>
                      )}
                    </button>
                  </div>
                )}

                {/* STEP 3: WON */}
                {step === 'won' && (
                  <div className="space-y-5 text-center">
                    <div className="w-16 h-16 mx-auto rounded-full bg-emerald-500/20 border-2 border-emerald-400 flex items-center justify-center text-emerald-400 shadow-lg">
                      <Trophy className="w-9 h-9" />
                    </div>

                    <div className="space-y-1">
                      <h4 className="text-2xl font-black text-amber-300 uppercase tracking-tight">
                        Congratulations!
                      </h4>
                      <p className="text-xs text-slate-300 font-medium">
                        You won Free Data! Enter your recipient phone number below to claim your prize.
                      </p>
                    </div>

                    {!claimSubmitted ? (
                      <form onSubmit={handleClaimSubmit} className="space-y-4 text-left">
                        <div>
                          <label className="block text-[10px] font-black uppercase tracking-wider text-slate-400 mb-1.5">
                            Select Network
                          </label>
                          <div className="grid grid-cols-3 gap-2">
                            {['MTN', 'Telecel', 'AirtelTigo'].map((net) => (
                              <button
                                key={net}
                                type="button"
                                onClick={() => setNetwork(net)}
                                className={`py-2 rounded-xl text-xs font-black uppercase border-2 transition-all cursor-pointer ${
                                  network === net
                                    ? 'border-amber-400 bg-amber-400/20 text-amber-300'
                                    : 'border-slate-800 bg-slate-900 text-slate-400 hover:text-white'
                                }`}
                              >
                                {net}
                              </button>
                            ))}
                          </div>
                        </div>

                        <div>
                          <label className="block text-[10px] font-black uppercase tracking-wider text-slate-400 mb-1.5">
                            Phone Number
                          </label>
                          <input
                            type="tel"
                            placeholder="e.g. 0551234567"
                            value={phone}
                            onChange={(e) => setPhone(e.target.value)}
                            required
                            className="w-full h-12 px-4 rounded-xl bg-slate-900 border-2 border-slate-800 text-white font-mono text-sm focus:border-amber-400 focus:outline-none transition-all"
                          />
                        </div>

                        <button
                          type="submit"
                          disabled={isSubmittingClaim}
                          className="w-full h-13 rounded-2xl bg-amber-400 hover:bg-amber-300 text-slate-950 font-black uppercase text-xs tracking-wider flex items-center justify-center gap-2 shadow-lg transition-all active:scale-95 disabled:opacity-50 cursor-pointer"
                        >
                          {isSubmittingClaim ? (
                            <>
                              <Loader2 className="w-4 h-4 animate-spin" /> Submitting Claim...
                            </>
                          ) : (
                            <>
                              <CheckCircle2 className="w-4 h-4" /> Claim Free Data Now
                            </>
                          )}
                        </button>
                      </form>
                    ) : (
                      <div className="p-5 rounded-2xl bg-emerald-950/40 border-2 border-emerald-500/30 text-emerald-300 space-y-3">
                        <CheckCircle2 className="w-8 h-8 mx-auto text-emerald-400" />
                        <h5 className="font-black text-base uppercase">Order Created!</h5>
                        <p className="text-xs text-emerald-200/80 leading-relaxed">
                          Your Free Data order for <span className="font-bold">{phone}</span> ({network}) has been logged in the admin dashboard and will be fulfilled shortly.
                        </p>
                        <button
                          onClick={resetModal}
                          className="w-full py-2.5 rounded-xl bg-emerald-500 text-slate-950 font-black uppercase text-xs tracking-wider hover:bg-emerald-400 transition-all cursor-pointer"
                        >
                          Done
                        </button>
                      </div>
                    )}
                  </div>
                )}

                {/* STEP: DAILY LIMIT REACHED */}
                {step === 'daily_limit' && (
                  <div className="flex flex-col items-center text-center space-y-4 py-3">
                    <div className="w-14 h-14 rounded-2xl bg-amber-500/15 border-2 border-amber-400/40 text-amber-300 flex items-center justify-center shadow-lg">
                      <Clock className="w-7 h-7" />
                    </div>
                    <div>
                      <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-amber-500/10 border border-amber-500/30 text-amber-300 text-[10px] font-black uppercase tracking-wider mb-2">
                        <Sparkles className="w-3 h-3 text-amber-400" />
                        Daily Limit
                      </div>
                      <h4 className="text-xl font-black text-amber-300 uppercase tracking-tight">
                        1 Spin Per Day
                      </h4>
                      <p className="text-xs text-slate-300 mt-1 font-medium">
                        You have already used your lucky spin for today! Each customer is allowed 1 spin per day.
                      </p>
                    </div>
                    <div className="w-full bg-slate-900 border border-slate-800 rounded-xl p-3 text-xs text-left space-y-1">
                      <div className="flex justify-between text-slate-400">
                        <span>Today's Spin:</span>
                        <span className="text-amber-400 font-bold">Used</span>
                      </div>
                      <div className="flex justify-between text-slate-400">
                        <span>Next Spin Resets In:</span>
                        <span className="font-mono text-amber-300 font-bold">{timeUntilReset}</span>
                      </div>
                    </div>
                    <button
                      onClick={resetModal}
                      className="w-full h-12 rounded-2xl bg-amber-400 hover:bg-amber-300 text-slate-950 font-black uppercase text-xs tracking-wider transition-all cursor-pointer"
                    >
                      Come Back Tomorrow 🌙
                    </button>
                  </div>
                )}

                {/* STEP 4: LOST */}
                {step === 'lost' && (
                  <div className="flex flex-col items-center text-center space-y-5 py-4">
                    <div className="text-5xl">🥲</div>
                    <div className="space-y-2">
                      <h4 className="text-xl font-black text-amber-300 uppercase tracking-tight">
                        Try Again
                      </h4>
                      <p className="text-sm font-bold text-slate-300">
                        better luck next time bud🥲
                      </p>
                      <div className="mt-3 p-3 rounded-xl bg-slate-900 border border-slate-800 text-xs text-slate-400">
                        <p className="font-semibold text-slate-300">
                          Daily limit: 1 spin per customer per day.
                        </p>
                        <p className="mt-1 text-[11px] text-amber-400 font-mono">
                          Resets tomorrow (in {timeUntilReset})
                        </p>
                      </div>
                    </div>
                    <button
                      onClick={resetModal}
                      className="w-full h-12 rounded-2xl bg-slate-800 hover:bg-slate-700 text-white font-black uppercase text-xs tracking-wider transition-all cursor-pointer"
                    >
                      Close
                    </button>
                  </div>
                )}
              </div>
      </ViewportModal>
    </>
  );
}
