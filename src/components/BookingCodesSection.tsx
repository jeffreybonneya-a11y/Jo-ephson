import React, { useState, useEffect } from "react";
import {
  collection,
  onSnapshot,
  query,
  orderBy,
  where,
  limit,
} from "firebase/firestore";
import { db, auth } from "@/src/lib/firebase";
import { isFirestoreQuotaCoolingDown, logFirestoreNotice } from "@/src/lib/publicStoreCache";
import { BookingCode, BookingCodePurchase, UserProfile } from "@/src/types";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import {
  DollarSign,
  Flame,
  Clock,
  CheckCircle2,
  Copy,
  ExternalLink,
  ShieldCheck,
  Eye,
  Lock,
  Search,
  Sparkles,
  Ticket,
  Trophy,
  History,
  Check,
  Zap,
  Gift,
  AlertTriangle,
  Loader2,
} from "lucide-react";
import { toast } from "sonner";
import { motion, AnimatePresence } from "motion/react";
import { getApiUrl, getOptionalAuthHeaders, getRequiredAuthHeaders } from "@/src/lib/api";
import { openPaystackPopup } from "@/src/lib/paystack";
import { notifyPostPurchasePaymentVerified } from "@/src/lib/postPurchaseWhatsApp";
import PaymentMethodSelector from "@/src/components/PaymentMethodSelector";
import MoolrePaymentModal from "@/src/components/MoolrePaymentModal";
import type { PaymentGatewayChoice, MoolreInitPayload } from "@/src/lib/moolre";
import { useServiceStatus } from "@/src/hooks/useServiceStatus";
import { usePaymentAvailability, fetchLivePaymentAvailability } from "@/src/hooks/usePaymentAvailability";
import { getGatewayUnavailableMessage, isGatewayAvailable, resolveSelectedGateway, PAYMENTS_UNAVAILABLE_MESSAGE } from "@/src/lib/paymentAvailability";
import { MOOLRE_PAYMENT_CHARGE, MOOLRE_PAYMENT_CHARGE_LABEL, roundMoney } from "@/src/lib/paymentFees";
import {
  PlatformLogo,
  PLATFORMS_CONFIG,
  PlatformConfig,
} from "./BookingCodePlatformLogos";

interface BookingCodesSectionProps {
  profile?: UserProfile | null;
  agentContext?: any;
  onOpenAuth?: () => void;
}

export default function BookingCodesSection({
  profile,
  agentContext = null,
  onOpenAuth,
}: BookingCodesSectionProps) {
  const [bookingCodes, setBookingCodes] = useState<BookingCode[]>([]);
  const [purchasedCodes, setPurchasedCodes] = useState<BookingCodePurchase[]>([]);
  const [loading, setLoading] = useState(true);
  const [activeTab, setActiveTab] = useState<"available" | "my_codes">("available");
  const { isOutOfStock } = useServiceStatus();
  const {
    isChecking: isCheckingPayments,
    isReady: isPaymentReady,
    isError: isPaymentError,
    checkingMessage,
    errorMessage: paymentErrorMessage,
    bothUnavailable: arePaymentsUnavailable,
  } = usePaymentAvailability();
  const isBookingOutOfStock = isOutOfStock("booking_codes");

  // Filters
  const [selectedBookmaker, setSelectedBookmaker] = useState<string>("ALL");
  const [selectedCategory, setSelectedCategory] = useState<string>("ALL");
  const [searchQuery, setSearchQuery] = useState<string>("");

  // Modals & Active Selections
  const [previewSlipCode, setPreviewSlipCode] = useState<BookingCode | null>(null);
  const [checkoutCode, setCheckoutCode] = useState<BookingCode | null>(null);
  const [customerPhone, setCustomerPhone] = useState<string>("");
  const [customerEmail, setCustomerEmail] = useState<string>("");
  const [isProcessingPayment, setIsProcessingPayment] = useState(false);
  const [paystackAuthUrl, setPaystackAuthUrl] = useState<string | null>(null);
  const [selectedPaymentMethod, setSelectedPaymentMethod] = useState<PaymentGatewayChoice>("paystack");
  const [moolreModalOpen, setMoolreModalOpen] = useState(false);
  const [moolreBasePayload, setMoolreBasePayload] = useState<Omit<MoolreInitPayload, "payerPhone" | "moolreNetwork"> | null>(null);

  // Success / Revealed Code Modal
  const [revealedCodeData, setRevealedCodeData] = useState<{
    code: string;
    title: string;
    bookmaker: string;
    odds: number;
    reference: string;
    price: number;
    officialUrl?: string;
  } | null>(null);

  const [isVerifyingPayment, setIsVerifyingPayment] = useState<boolean>(false);
  const [isWhatsAppModalOpen, setIsWhatsAppModalOpen] = useState<boolean>(false);

  // Current time state for live countdowns
  const [now, setNow] = useState<number>(Date.now());

  useEffect(() => {
    const timer = setInterval(() => {
      setNow(Date.now());
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    const handleVisibility = (event: Event) => {
      const custom = event as CustomEvent<{ open?: boolean }>;
      setIsWhatsAppModalOpen(Boolean(custom?.detail?.open));
    };
    window.addEventListener("DGN_POST_PURCHASE_WHATSAPP_VISIBILITY", handleVisibility);
    return () => window.removeEventListener("DGN_POST_PURCHASE_WHATSAPP_VISIBILITY", handleVisibility);
  }, []);

  // Pre-fill user details if logged in
  useEffect(() => {
    if (profile?.email || auth.currentUser?.email) {
      setCustomerEmail(profile?.email || auth.currentUser?.email || "");
    }
    if (profile?.phoneNumber || profile?.phone) {
      setCustomerPhone(profile?.phoneNumber || profile?.phone || "");
    }
  }, [profile, auth.currentUser]);

  // Listen for Paystack redirect verification and automatic code reveal
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const ref = params.get("reference") || params.get("trxref") || params.get("orderId");
    const service = params.get("service");

    if (ref && (service === "booking_codes" || ref.startsWith("BC_"))) {
      const verifyAndReveal = async () => {
        setIsVerifyingPayment(true);
        const toastId = toast.loading("Verifying your Paystack payment directly with backend...");
        try {
          const verifyHeaders = await getOptionalAuthHeaders();
          const res = await fetch(getApiUrl("/api/verify-payment"), {
            method: "POST",
            headers: verifyHeaders,
            body: JSON.stringify({ reference: ref, orderId: ref }),
          });
          const data = await res.json();
          if (res.ok && data.success && data.verified && data.bookingCode) {
            toast.dismiss(toastId);
            toast.success("Payment Confirmed! Your Booking Code is ready");
            notifyPostPurchasePaymentVerified(ref);
            const pCfg = getPlatformConfig(data.bookingCode.bookmaker || "SportyBet");
            setRevealedCodeData({
              code: data.bookingCode.code,
              title: data.bookingCode.title,
              bookmaker: data.bookingCode.bookmaker,
              odds: Number(data.bookingCode.odds) || 1.0,
              reference: ref,
              price: Number(data.bookingCode.price) || 0,
              officialUrl: pCfg?.officialUrl,
            });
            window.history.replaceState({}, document.title, window.location.pathname);
          } else {
            toast.dismiss(toastId);
            toast.error(
              data.error || "Payment was not completed. Your booking code has not been released."
            );
            window.history.replaceState({}, document.title, window.location.pathname);
          }
        } catch (err: any) {
          toast.dismiss(toastId);
          toast.error("Unable to verify payment with backend. Please check your purchased codes.");
          window.history.replaceState({}, document.title, window.location.pathname);
        } finally {
          setIsVerifyingPayment(false);
        }
      };
      verifyAndReveal();
    }

    // Global event listener for revealed booking codes
    const handleRevealedEvent = (e: any) => {
      const bc = e.detail;
      if (bc && bc.code) {
        const pCfg = getPlatformConfig(bc.bookmaker || "SportyBet");
        setRevealedCodeData({
          code: bc.code,
          title: bc.title,
          bookmaker: bc.bookmaker,
          odds: Number(bc.odds) || 1.0,
          reference: bc.reference || "",
          price: Number(bc.price) || 0,
          officialUrl: pCfg?.officialUrl,
        });
      }
    };

    window.addEventListener("BOOKING_CODE_REVEALED", handleRevealedEvent as EventListener);
    return () => {
      window.removeEventListener("BOOKING_CODE_REVEALED", handleRevealedEvent as EventListener);
    };
  }, []);

  // Listen to active booking codes in real-time from Firestore
  useEffect(() => {
    if (isFirestoreQuotaCoolingDown()) {
      setLoading(false);
      return;
    }
    const q = query(collection(db, "booking_codes"), orderBy("createdAt", "desc"), limit(100));
    const unsubscribe = onSnapshot(
      q,
      (snapshot) => {
        const list: BookingCode[] = snapshot.docs.map((docSnap) => {
          const data = docSnap.data();
          return {
            id: docSnap.id,
            title: data.title || "VIP Betting Slip",
            bookmaker: data.bookmaker || "SportyBet",
            code: data.code || "",
            odds: Number(data.odds) || 1.0,
            price: Number(data.price) || 0,
            expiresAt: data.expiresAt || null,
            description: data.description || "",
            previewImageUrl: data.previewImageUrl || "",
            sport: data.sport || "Football",
            category: data.category || "VIP Banker",
            active: data.active !== false,
            totalPurchases: Number(data.totalPurchases) || 0,
            createdAt: data.createdAt,
            updatedAt: data.updatedAt,
          };
        });
        setBookingCodes(list);
        setLoading(false);
      },
      (err) => {
        logFirestoreNotice("[BookingCodes]", err);
        setLoading(false);
      }
    );

    return () => unsubscribe();
  }, []);

  // Listen to current user's purchased booking codes
  useEffect(() => {
    const uid = auth.currentUser?.uid || profile?.uid || "";

    if (!uid || isFirestoreQuotaCoolingDown()) {
      if (!uid) setPurchasedCodes([]);
      return;
    }

    const qPurchases = query(
      collection(db, "booking_code_purchases"),
      where("userId", "==", uid),
      limit(100)
    );

    const unsubscribe = onSnapshot(
      qPurchases,
      (snapshot) => {
        const userPurchases: BookingCodePurchase[] = snapshot.docs.map((docSnap) => {
          const p = docSnap.data();
          return {
            id: docSnap.id,
            bookingCodeId: p.bookingCodeId || "",
            userId: p.userId || "",
            customerName: p.customerName || "",
            customerEmail: p.customerEmail || p.email || "",
            customerPhone: p.customerPhone || p.phone || "",
            title: p.title || "Purchased Booking Code",
            bookmaker: p.bookmaker || "SportyBet",
            code: p.code || "",
            odds: Number(p.odds) || 1.0,
            price: Number(p.price) || 0,
            paymentMethod: p.paymentMethod || "Paystack",
            paymentReference: p.paymentReference || p.reference || docSnap.id,
            status: "paid",
            createdAt: p.createdAt,
          };
        });
        userPurchases.sort((a: any, b: any) => {
          const timeA = a.createdAt?.toMillis?.() || (a.createdAt?.seconds ? a.createdAt.seconds * 1000 : 0);
          const timeB = b.createdAt?.toMillis?.() || (b.createdAt?.seconds ? b.createdAt.seconds * 1000 : 0);
          return timeB - timeA;
        });
        setPurchasedCodes(userPurchases);
      },
      (err) => {
        logFirestoreNotice("[BookingCodes Purchases]", err);
      }
    );

    return () => unsubscribe();
  }, [profile, auth.currentUser]);

  // Helper to parse expiry time to epoch ms
  const getExpiryEpoch = (expiresAt: any): number => {
    if (!expiresAt) return 0;
    if (typeof expiresAt === "number") return expiresAt;
    if (expiresAt?.toMillis && typeof expiresAt.toMillis === "function") {
      return expiresAt.toMillis();
    }
    if (expiresAt?.seconds) {
      return expiresAt.seconds * 1000;
    }
    if (typeof expiresAt === "string") {
      const parsed = Date.parse(expiresAt);
      if (!isNaN(parsed)) return parsed;
    }
    if (expiresAt instanceof Date) {
      return expiresAt.getTime();
    }
    return 0;
  };

  // Helper to format remaining time
  const getRemainingTime = (expiresAt: any) => {
    const expiryMs = getExpiryEpoch(expiresAt);
    if (!expiryMs) return { isExpired: false, label: "Active" };

    const diff = expiryMs - now;
    if (diff <= 0) {
      return { isExpired: true, label: "Expired ⚠️" };
    }

    const hours = Math.floor(diff / (1000 * 60 * 60));
    const minutes = Math.floor((diff % (1000 * 60 * 60)) / (1000 * 60));
    const seconds = Math.floor((diff % (1000 * 60)) / 1000);

    if (hours > 24) {
      const days = Math.floor(hours / 24);
      return { isExpired: false, label: `Expires in ${days}d ${hours % 24}h` };
    }
    if (hours > 0) {
      return { isExpired: false, label: `Expires in ${hours}h ${minutes}m` };
    }
    return { isExpired: false, label: `Expires in ${minutes}m ${seconds}s` };
  };

  const platformKeys = ["ALL", "SportyBet", "Betway", "1xBet", "Mozzart", "22Bet", "Bet9ja"];
  const categories = ["ALL", "VIP Banker", "Mega Odds", "Daily 2+ Odds", "Daily 5+ Odds", "Weekend Special"];

  // Filtered booking codes
  const filteredCodes = bookingCodes.filter((bc) => {
    if (!bc.active) return false;

    // Filter by bookmaker
    if (selectedBookmaker !== "ALL" && bc.bookmaker.toLowerCase() !== selectedBookmaker.toLowerCase()) {
      return false;
    }

    // Filter by category
    if (selectedCategory !== "ALL" && bc.category?.toLowerCase() !== selectedCategory.toLowerCase()) {
      return false;
    }

    // Search query
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase().trim();
      const matchTitle = bc.title.toLowerCase().includes(q);
      const matchBookmaker = bc.bookmaker.toLowerCase().includes(q);
      const matchDesc = (bc.description || "").toLowerCase().includes(q);
      const matchCategory = (bc.category || "").toLowerCase().includes(q);
      if (!matchTitle && !matchBookmaker && !matchDesc && !matchCategory) {
        return false;
      }
    }

    return true;
  });

  const getPlatformConfig = (name: string): PlatformConfig => {
    const key = Object.keys(PLATFORMS_CONFIG).find(
      (k) => k.toLowerCase() === name.toLowerCase()
    );
    return key ? PLATFORMS_CONFIG[key] : PLATFORMS_CONFIG.SportyBet;
  };

  const handleOpenCheckout = (code: BookingCode) => {
    if (isBookingOutOfStock) {
      toast.error("Booking Codes is temporarily Out of Stock.", {
        description: "Purchases for Booking Codes are paused until stock is restored.",
      });
      return;
    }

    const expiryStatus = getRemainingTime(code.expiresAt);
    if (expiryStatus.isExpired) {
      toast.error("This booking code has expired and can no longer be purchased.");
      return;
    }

    const activeUser = auth.currentUser;
    if (!activeUser) {
      toast.error("Please sign in with Google or create an account to purchase booking codes!", {
        description: "Your purchased codes will be saved securely to your royal account.",
      });
      if (onOpenAuth) {
        onOpenAuth();
      } else {
        window.dispatchEvent(new CustomEvent("OPEN_AUTH_MODAL"));
      }
      return;
    }

    setCheckoutCode(code);
  };

  // Execute payment via Paystack Popup or direct hosted checkout
  const handleProceedToPayment = async () => {
    if (!checkoutCode) return;
    if (isBookingOutOfStock) {
      toast.error("Booking Codes is temporarily Out of Stock.");
      return;
    }

    const emailToUse = (customerEmail || profile?.email || auth.currentUser?.email || "").trim();
    const phoneToUse = (customerPhone || profile?.phoneNumber || profile?.phone || "").trim();

    if (!emailToUse || !emailToUse.includes("@")) {
      toast.error("Please enter a valid email address to receive your booking code.");
      return;
    }

    // Safety check: is it expired?
    const expiryStatus = getRemainingTime(checkoutCode.expiresAt);
    if (expiryStatus.isExpired) {
      toast.error("This booking code just expired. Purchase was aborted.");
      setCheckoutCode(null);
      return;
    }

    if (Number(checkoutCode.price) > 0) {
      const liveAvailability = await fetchLivePaymentAvailability();
      if (!liveAvailability) {
        toast.error(paymentErrorMessage);
        return;
      }
      if (!isGatewayAvailable(selectedPaymentMethod, liveAvailability)) {
        const fallback = resolveSelectedGateway(selectedPaymentMethod, liveAvailability);
        if (fallback) {
          setSelectedPaymentMethod(fallback);
        }
        toast.error(getGatewayUnavailableMessage(selectedPaymentMethod, liveAvailability));
        return;
      }
    }

    if (Number(checkoutCode.price) > 0 && selectedPaymentMethod === "moolre") {
      setMoolreBasePayload({
        productType: "booking_code",
        bookingCodeId: checkoutCode.id,
        customerEmail: emailToUse,
        recipientPhone: phoneToUse,
      });
      setMoolreModalOpen(true);
      return;
    }

    setIsProcessingPayment(true);
    setPaystackAuthUrl(null);

    // CHECK IF FREE BOOKING CODE (price === 0) -> UNLOCK VIA AUTHENTICATED BACKEND ENDPOINT
    if (Number(checkoutCode.price) <= 0) {
      const loadingToast = toast.loading("Unlocking your free booking code...");
      try {
        const headers = await getRequiredAuthHeaders();
        const claimRes = await fetch(getApiUrl("/api/booking-codes/free-claim"), {
          method: "POST",
          headers,
          body: JSON.stringify({
            bookingCodeId: checkoutCode.id,
            email: emailToUse,
            phone: phoneToUse,
          }),
        });
        const claimData = await claimRes.json().catch(() => ({}));
        if (!claimRes.ok || !claimData.success || !claimData.bookingCode) {
          throw new Error(claimData.error || "Could not claim free booking code.");
        }

        const pCfg = getPlatformConfig(claimData.bookingCode.bookmaker || checkoutCode.bookmaker || "SportyBet");

        toast.dismiss(loadingToast);
        toast.success("Free VIP Booking Code Unlocked! ");

        setRevealedCodeData({
          code: claimData.bookingCode.code,
          title: claimData.bookingCode.title || checkoutCode.title,
          bookmaker: claimData.bookingCode.bookmaker || checkoutCode.bookmaker,
          odds: Number(claimData.bookingCode.odds) || Number(checkoutCode.odds) || 1.0,
          reference: claimData.reference || "",
          price: 0,
          officialUrl: pCfg?.officialUrl,
        });

        setCheckoutCode(null);
      } catch (err: any) {
        toast.dismiss(loadingToast);
        console.error("Error unlocking free code:", err);
        toast.error(`Could not claim free code: ${err.message}`);
      } finally {
        setIsProcessingPayment(false);
      }
      return;
    }

    // Create authoritative pending booking code order on backend (never reveals secret code pre-payment)
    let orderRefId = "";
    let authoritativeAmount = Number(checkoutCode.price);
    let authoritativeEmail = emailToUse;
    try {
      const headers = await getRequiredAuthHeaders();
      const createRes = await fetch(getApiUrl("/api/booking-codes/create-order"), {
        method: "POST",
        headers,
        body: JSON.stringify({
          bookingCodeId: checkoutCode.id,
          email: emailToUse,
          phone: phoneToUse,
        }),
      });
      const createData = await createRes.json().catch(() => ({}));
      if (!createRes.ok || !createData.success || !createData.reference) {
        throw new Error(createData.error || "Could not initialize booking code order.");
      }
      orderRefId = createData.reference;
      authoritativeAmount = Number(createData.amount ?? checkoutCode.price);
      authoritativeEmail = createData.customerEmail || emailToUse;
    } catch (dbErr: any) {
      console.error("Could not create booking code order:", dbErr);
      toast.error(dbErr.message || "Could not create booking code order. Please try again.");
      setIsProcessingPayment(false);
      return;
    }

    const amountInPesewas = Math.round(authoritativeAmount * 100);

    // Retrieve public key
    let publicKey = "pk_live_1a324af248d2bb1e2f784e7c27981f58f7d66b2c";
    try {
      const pkRes = await fetch(getApiUrl("/api/paystack-public-key"));
      if (pkRes.ok) {
        const pkData = await pkRes.json();
        if (pkData.publicKey) {
          publicKey = pkData.publicKey;
        }
      }
    } catch (pkErr) {
      console.warn("Could not fetch Paystack public key, using default:", pkErr);
    }

    // Attempt 1: Try Paystack Inline Popup directly in browser (works seamlessly across all domains & mobile)
    try {
      toast.info("Opening Paystack Checkout...");
      await openPaystackPopup({
        key: publicKey,
        email: authoritativeEmail,
        amount: amountInPesewas,
        currency: "GHS",
        ref: orderRefId,
        onSuccess: async (verifiedRef: string) => {
          const finalRef = verifiedRef || orderRefId;
          toast.success("Payment completed successfully! Revealing code...");
          setIsProcessingPayment(true);

          // Attempt direct verification & immediate modal reveal
          try {
            const verifyHeaders = await getOptionalAuthHeaders();
            const res = await fetch(getApiUrl("/api/verify-payment"), {
              method: "POST",
              headers: verifyHeaders,
              body: JSON.stringify({ reference: finalRef, orderId: finalRef }),
            });
            const data = await res.json();
            if (res.ok && data.success && data.verified !== false && data.bookingCode) {
              notifyPostPurchasePaymentVerified(finalRef);
              const pCfg = getPlatformConfig(data.bookingCode.bookmaker || checkoutCode.bookmaker || "SportyBet");
              setRevealedCodeData({
                code: data.bookingCode.code,
                title: data.bookingCode.title || checkoutCode.title,
                bookmaker: data.bookingCode.bookmaker || checkoutCode.bookmaker,
                odds: Number(data.bookingCode.odds) || Number(checkoutCode.odds) || 1.0,
                reference: finalRef,
                price: Number(data.bookingCode.price) || Number(checkoutCode.price) || 0,
                officialUrl: pCfg?.officialUrl,
              });
              setCheckoutCode(null);
              setIsProcessingPayment(false);
              return;
            }
          } catch (vErr) {
            console.warn("Direct verification notice:", vErr);
          }

          const targetUrl = `${window.location.origin}/?reference=${finalRef}&service=booking_codes`;
          window.location.href = targetUrl;
        },
        onClose: () => {
          toast.info("Payment window closed.");
          setIsProcessingPayment(false);
        },
      });
      return;
    } catch (popupErr) {
      console.warn("[BookingCodes] Popup could not open, falling back to hosted checkout URL:", popupErr);
    }

    // Attempt 2: Fallback to Server-Side Paystack Hosted URL
    try {
      const initHeaders = await getOptionalAuthHeaders();
      const initRes = await fetch(getApiUrl("/api/paystack-initialize"), {
        method: "POST",
        headers: initHeaders,
        body: JSON.stringify({
          email: authoritativeEmail,
          amount: amountInPesewas,
          reference: orderRefId,
          callback_url: `${window.location.origin}/?reference=${orderRefId}&service=booking_codes`,
          currency: "GHS",
          bookingCodeId: checkoutCode.id,
          userId: auth.currentUser?.uid || profile?.uid || "",
          customerName: profile?.fullName || auth.currentUser?.displayName || "Royal Customer",
          customerPhone: phoneToUse || undefined,
        }),
      });

      const initData = await initRes.json();
      if (initData.success && initData.authorization_url) {
        const authUrl = initData.authorization_url;
        setPaystackAuthUrl(authUrl);
        toast.success("Paystack checkout ready! Redirecting...", { duration: 3000 });

        let navigated = false;

        // 1. If inside an iframe (e.g. preview), attempt top-level navigation
        if (window.self !== window.top) {
          try {
            window.top.location.href = authUrl;
            navigated = true;
          } catch (topErr) {
            console.warn("[BookingCodes] Top navigation blocked:", topErr);
          }
        }

        // 2. Open new tab/window
        if (!navigated) {
          try {
            const win = window.open(authUrl, "_blank", "noopener,noreferrer");
            if (win && !win.closed) {
              navigated = true;
            }
          } catch (winErr) {
            console.warn("[BookingCodes] window.open blocked:", winErr);
          }
        }

        // 3. Fallback to direct location assignment
        if (!navigated) {
          window.location.href = authUrl;
        }
      } else {
        throw new Error(initData.error || "Payment could not be initialized. Please try again.");
      }
    } catch (err: any) {
      console.error("[BookingCodes] Payment error:", err);
      toast.error(err.message || "Payment could not be initialized. Please try again.");
      setIsProcessingPayment(false);
    }
  };

  const copyToClipboard = (text: string, label: string = "Code") => {
    navigator.clipboard.writeText(text);
    toast.success(`Copied ${label}: ${text} 📋`, {
      description: "Paste it directly in your official betting app slip loader.",
    });
  };

  return (
    <div id="booking-codes-section" className="space-y-6 sm:space-y-8 py-2 sm:py-4 max-w-7xl mx-auto w-full px-2 sm:px-4">
      {/* 1. HERO BANNER FOR BOOKING CODES */}
      <div className="relative overflow-hidden rounded-3xl bg-gradient-to-br from-[#0B132B] via-[#111C38] to-[#1C1A35] border border-amber-500/30 p-5 sm:p-8 md:p-10 shadow-2xl text-white">
        {/* Glow Effects */}
        <div className="absolute top-0 right-0 w-96 h-96 bg-amber-500/10 rounded-full blur-3xl pointer-events-none" />
        <div className="absolute bottom-0 left-0 w-72 h-72 bg-emerald-500/10 rounded-full blur-2xl pointer-events-none" />

        <div className="relative z-10 flex flex-col md:flex-row items-start md:items-center justify-between gap-6">
          <div className="space-y-3 max-w-2xl">
            <div className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-amber-500/20 border border-amber-400/40 text-amber-300 text-xs font-black uppercase tracking-widest shadow-inner">
              <DollarSign className="w-4 h-4 text-amber-400" />
              <span>OFFICIAL BOOKING CODES & SLIPS</span>
              <DollarSign className="w-4 h-4 text-amber-400" />
            </div>

            <h2 className="text-2xl sm:text-4xl md:text-5xl font-serif font-black tracking-tight leading-tight">
              Royal Booking Codes{" "}
              <span className="bg-gradient-to-r from-amber-300 via-yellow-200 to-amber-500 bg-clip-text text-transparent">
                & Banker Slips
              </span>
            </h2>

            <p className="text-xs sm:text-sm md:text-base text-slate-300 leading-relaxed font-medium">
              Get instant, verified high-odds booking codes for SportyBet, Betway, 1xBet, Mozzart, 22Bet, and Bet9ja. Handpicked analysis, real-time expiration countdowns, and instant code reveal after payment.
            </p>

            {/* Micro Feature Badges */}
            <div className="flex flex-wrap items-center gap-2 sm:gap-3 pt-1">
              <div className="flex items-center gap-1.5 text-[11px] sm:text-xs font-bold text-emerald-400 bg-emerald-950/40 border border-emerald-500/30 px-2.5 py-1 rounded-lg">
                <CheckCircle2 className="w-3.5 h-3.5" />
                <span>Instant Auto-Reveal</span>
              </div>
              <div className="flex items-center gap-1.5 text-[11px] sm:text-xs font-bold text-amber-400 bg-amber-950/40 border border-amber-500/30 px-2.5 py-1 rounded-lg">
                <Clock className="w-3.5 h-3.5" />
                <span>Live Expiration Protection</span>
              </div>
              <div className="flex items-center gap-1.5 text-[11px] sm:text-xs font-bold text-sky-400 bg-sky-950/40 border border-sky-500/30 px-2.5 py-1 rounded-lg">
                <ShieldCheck className="w-3.5 h-3.5" />
                <span>Verified Odds</span>
              </div>
            </div>
          </div>

          {/* Action Tabs: Available vs My Codes */}
          <div className="flex flex-col sm:flex-row md:flex-col gap-3 w-full md:w-auto shrink-0">
            <div className="bg-[#070D1E]/90 p-1.5 rounded-2xl border border-amber-500/20 flex gap-1 shadow-inner w-full">
              <button
                onClick={() => setActiveTab("available")}
                className={`flex-1 flex items-center justify-center gap-2 px-3 sm:px-5 py-2.5 rounded-xl font-black text-xs uppercase tracking-wider transition-all cursor-pointer ${
                  activeTab === "available"
                    ? "bg-gradient-to-r from-amber-400 via-amber-300 to-yellow-500 text-slate-950 shadow-md scale-[1.02]"
                    : "text-slate-400 hover:text-white"
                }`}
              >
                <DollarSign className="w-4 h-4" />
                <span>Available ({filteredCodes.length})</span>
              </button>

              <button
                onClick={() => {
                  if (!auth.currentUser) {
                    toast.info("Please login to view your purchased booking codes.");
                    if (onOpenAuth) onOpenAuth();
                    else window.dispatchEvent(new CustomEvent("OPEN_AUTH_MODAL"));
                    return;
                  }
                  setActiveTab("my_codes");
                }}
                className={`flex-1 flex items-center justify-center gap-2 px-3 sm:px-5 py-2.5 rounded-xl font-black text-xs uppercase tracking-wider transition-all cursor-pointer ${
                  activeTab === "my_codes"
                    ? "bg-gradient-to-r from-amber-400 via-amber-300 to-yellow-500 text-slate-950 shadow-md scale-[1.02]"
                    : "text-slate-400 hover:text-white"
                }`}
              >
                <History className="w-4 h-4" />
                <span>My Codes ({purchasedCodes.length})</span>
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* 2. PLATFORM LOGOS SELECTOR & FILTERS */}
      {activeTab === "available" && (
        <div className="space-y-4">
          {isBookingOutOfStock && (
            <div className="rounded-2xl bg-red-500/10 border-2 border-red-500/40 p-4 sm:p-5 flex items-start gap-3.5 text-red-100 shadow-sm">
              <div className="w-10 h-10 rounded-xl bg-red-500/20 flex items-center justify-center text-red-400 shrink-0">
                <AlertTriangle className="w-5 h-5" />
              </div>
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h4 className="text-sm sm:text-base font-black uppercase tracking-wide text-red-300">
                    Booking Codes Temporarily Unavailable
                  </h4>
                  <span className="px-2 py-0.5 rounded-full text-[10px] font-black uppercase bg-red-600 text-white tracking-wider">
                    Out of Stock
                  </span>
                </div>
                <p className="text-xs text-red-200/90 font-medium leading-relaxed">
                  Booking Codes is temporarily out of stock and cannot be purchased right now. Your previously purchased codes remain accessible under My Codes, and other services remain available.
                </p>
              </div>
            </div>
          )}

          {/* Header row with search */}
          <div className="flex flex-col sm:flex-row gap-3 justify-between items-start sm:items-center">
            <div className="flex items-center gap-2">
              <div className="p-1.5 rounded-lg bg-amber-400/20 text-amber-400">
                <Trophy className="w-4 h-4" />
              </div>
              <div>
                <h3 className="text-sm font-black uppercase tracking-wider text-slate-200">
                  Select Betting Platform
                </h3>
                <p className="text-[11px] text-slate-400">
                  Tap any official bookmaker logo to filter codes
                </p>
              </div>
            </div>

            {/* Search Input */}
            <div className="relative w-full sm:w-72 shrink-0">
              <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
              <Input
                type="text"
                placeholder="Search odds, league, title..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="pl-10 h-10 bg-slate-900/80 border-slate-700 text-white rounded-xl placeholder:text-slate-500 text-xs focus-visible:ring-amber-400"
              />
            </div>
          </div>

          {/* OFFICIAL PLATFORM LOGOS GRID (Mobile-First, Responsive, Touch-Friendly) */}
          <div className="grid grid-cols-2 xs:grid-cols-3 sm:grid-cols-4 md:grid-cols-7 gap-2 sm:gap-2.5">
            {platformKeys.map((pKey) => {
              const cfg = PLATFORMS_CONFIG[pKey] || PLATFORMS_CONFIG.SportyBet;
              const isSelected = selectedBookmaker.toLowerCase() === pKey.toLowerCase();

              return (
                <button
                  key={pKey}
                  type="button"
                  onClick={() => setSelectedBookmaker(pKey)}
                  aria-pressed={isSelected}
                  aria-label={`Filter by ${cfg.name}`}
                  className={`group relative flex flex-col items-center justify-center p-2.5 sm:p-3 rounded-2xl transition-all duration-200 cursor-pointer text-center select-none border min-h-[72px] sm:min-h-[82px] ${
                    isSelected
                      ? "bg-slate-900/90 border-amber-400 ring-2 ring-amber-400/60 shadow-[0_0_20px_rgba(245,158,11,0.25)] scale-[1.02]"
                      : "bg-[#0F172A]/70 hover:bg-[#162238] border-slate-700/70 hover:border-slate-500 text-slate-300"
                  }`}
                >
                  {/* Selected Indicator Checkmark badge */}
                  {isSelected && (
                    <div className="absolute top-1.5 right-1.5 w-4 h-4 rounded-full bg-amber-400 text-slate-950 flex items-center justify-center text-[10px] font-black shadow-sm">
                      <Check className="w-2.5 h-2.5 stroke-[3]" />
                    </div>
                  )}

                  {/* Primary Visual Element: Real Brand Logo */}
                  <div className="w-full flex items-center justify-center h-8 sm:h-9 px-1">
                    <PlatformLogo
                      platform={pKey}
                      className="h-6 sm:h-7 w-auto max-w-full object-contain filter drop-shadow-sm transition-transform group-hover:scale-105"
                    />
                  </div>

                  {/* Platform text label under logo */}
                  <span
                    className={`mt-1.5 text-[10px] sm:text-[11px] font-extrabold uppercase tracking-tight truncate max-w-full px-1 ${
                      isSelected ? "text-amber-300" : "text-slate-400 group-hover:text-slate-200"
                    }`}
                  >
                    {pKey === "ALL" ? "All Platforms" : cfg.name}
                  </span>
                </button>
              );
            })}
          </div>

          {/* Category Filter Chips */}
          <div className="flex items-center gap-1.5 sm:gap-2 overflow-x-auto pb-1 scrollbar-hide pt-1">
            <span className="text-[11px] font-bold uppercase text-slate-400 shrink-0 mr-1">
              Category:
            </span>
            {categories.map((cat) => (
              <button
                key={cat}
                type="button"
                onClick={() => setSelectedCategory(cat)}
                className={`px-3 py-1.5 rounded-xl text-xs font-bold whitespace-nowrap transition-all cursor-pointer border ${
                  selectedCategory === cat
                    ? "bg-amber-400 text-slate-950 border-amber-400 font-black shadow-sm"
                    : "bg-slate-900/60 hover:bg-slate-800 text-slate-300 border-slate-700/60"
                }`}
              >
                {cat}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* 3. CONTENT AREA: AVAILABLE CODES GRID */}
      {activeTab === "available" ? (
        loading ? (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5 sm:gap-6 py-8">
            {[1, 2, 3].map((i) => (
              <div
                key={i}
                className="h-80 rounded-3xl bg-slate-900/50 border border-slate-800 animate-pulse p-6"
              />
            ))}
          </div>
        ) : filteredCodes.length === 0 ? (
          <Card className="rounded-3xl border-2 border-dashed border-slate-800 bg-[#0B132B]/40 p-8 sm:p-12 text-center">
            <div className="w-16 h-16 bg-amber-500/10 border border-amber-500/30 rounded-2xl flex items-center justify-center mx-auto mb-4 text-amber-400">
              <DollarSign className="w-8 h-8" />
            </div>
            <h3 className="text-xl font-black text-white mb-2">No Active Booking Codes Found</h3>
            <p className="text-slate-400 max-w-md mx-auto text-xs sm:text-sm mb-6 leading-relaxed">
              {searchQuery || selectedBookmaker !== "ALL" || selectedCategory !== "ALL"
                ? "No booking codes match your current platform or category filters. Try resetting the filters above."
                : "New daily booking codes and weekend banker slips are being analyzed and will be posted shortly. Check back soon!"}
            </p>
            {(searchQuery || selectedBookmaker !== "ALL" || selectedCategory !== "ALL") && (
              <Button
                variant="outline"
                onClick={() => {
                  setSelectedBookmaker("ALL");
                  setSelectedCategory("ALL");
                  setSearchQuery("");
                }}
                className="rounded-xl border-amber-500/40 text-amber-400 hover:bg-amber-500/10 font-black text-xs cursor-pointer"
              >
                Reset Platform & Filters
              </Button>
            )}
          </Card>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5 sm:gap-6">
            {filteredCodes.map((code) => {
              const expiry = getRemainingTime(code.expiresAt);
              const pCfg = getPlatformConfig(code.bookmaker);

              return (
                <motion.div
                  key={code.id}
                  initial={{ opacity: 0, y: 15 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.25 }}
                  className="flex"
                >
                  <Card className="relative overflow-hidden rounded-3xl border-2 border-slate-800 bg-[#0F172A] hover:border-amber-500/50 transition-all hover:shadow-2xl flex flex-col justify-between group w-full">
                    {/* Top Bookmaker Accent Header Banner with Official Brand Logo */}
                    <div
                      className={`px-4 py-2.5 sm:py-3 bg-gradient-to-r ${pCfg.accentGradient} flex items-center justify-between shadow-sm`}
                    >
                      <div className="flex items-center gap-2">
                        <PlatformLogo platform={code.bookmaker} className="h-5 sm:h-6 w-auto max-w-[120px]" />
                      </div>
                      <Badge className="bg-black/50 text-white font-black text-[10px] uppercase px-2 py-0.5 rounded-md border border-white/20">
                        {code.category || "VIP Banker"}
                      </Badge>
                    </div>

                    <CardContent className="p-4 sm:p-6 space-y-4 flex-1 flex flex-col justify-between">
                      <div className="space-y-3">
                        {/* Title & Sport */}
                        <div>
                          <div className="flex items-center justify-between mb-1">
                            <span className="text-[10px] font-black uppercase text-amber-400 tracking-wider">
                              {code.sport || "Football / Soccer"}
                            </span>
                            <span className="text-[10px] text-slate-400 font-mono font-bold">
                              Verified Slip
                            </span>
                          </div>
                          <h3 className="font-serif font-black text-base sm:text-lg text-white tracking-tight leading-snug group-hover:text-amber-300 transition-colors">
                            {code.title}
                          </h3>
                        </div>

                        {/* Slip Preview Image if available */}
                        {code.previewImageUrl && (
                          <div
                            onClick={() => setPreviewSlipCode(code)}
                            className="relative rounded-2xl overflow-hidden border border-slate-700/80 bg-black/60 max-h-40 sm:max-h-48 cursor-pointer group/img flex items-center justify-center"
                          >
                            <img
                              src={code.previewImageUrl}
                              alt={`${code.title} betting slip preview`}
                              loading="lazy"
                              className="object-contain max-h-40 sm:max-h-48 w-full group-hover/img:scale-105 transition-transform duration-300"
                            />
                            <div className="absolute inset-0 bg-slate-950/40 opacity-0 group-hover/img:opacity-100 transition-opacity flex items-center justify-center gap-1.5 text-white text-xs font-bold backdrop-blur-[2px]">
                              <Eye className="w-4 h-4 text-amber-400" />
                              <span>Click to Preview Slip</span>
                            </div>
                          </div>
                        )}

                        {/* Description / Matches preview */}
                        {code.description && (
                          <p className="text-xs text-slate-300 line-clamp-2 leading-relaxed font-normal">
                            {code.description}
                          </p>
                        )}

                        {/* Odds & Expiration Display */}
                        <div className="grid grid-cols-2 gap-2 pt-1">
                          {/* Odds Card */}
                          <div className="bg-[#1E293B]/70 rounded-2xl p-2.5 sm:p-3 border border-slate-700/60 flex flex-col">
                            <span className="text-[10px] font-black uppercase tracking-wider text-slate-400">
                              Total Odds
                            </span>
                            <div className="flex items-center gap-1 mt-0.5">
                              <Flame className="w-4 h-4 text-amber-400 shrink-0" />
                              <span className="text-base sm:text-lg font-black text-amber-400 tracking-tight">
                                {Number(code.odds).toFixed(2)}x
                              </span>
                            </div>
                          </div>

                          {/* Expiration Countdown */}
                          <div
                            className={`rounded-2xl p-2.5 sm:p-3 border flex flex-col ${
                              expiry.isExpired
                                ? "bg-red-950/40 border-red-500/40 text-red-300"
                                : "bg-[#1E293B]/70 border-slate-700/60 text-slate-300"
                            }`}
                          >
                            <span className="text-[10px] font-black uppercase tracking-wider text-slate-400 flex items-center gap-1">
                              <Clock className="w-3 h-3" /> Expiration
                            </span>
                            <span
                              className={`text-xs font-black mt-1 truncate ${
                                expiry.isExpired ? "text-red-400 font-black" : "text-emerald-400"
                              }`}
                            >
                              {expiry.label}
                            </span>
                          </div>
                        </div>

                        {/* Protected Slip Code Box */}
                        <div className="bg-[#111C38] rounded-xl p-2.5 border border-amber-500/20 flex items-center justify-between">
                          <div className="flex items-center gap-2">
                            <div className="w-6 h-6 rounded-lg bg-amber-500/20 flex items-center justify-center text-amber-400">
                              <Lock className="w-3.5 h-3.5" />
                            </div>
                            <span className="text-[11px] font-mono font-bold text-slate-300 tracking-wider">
                              CODE: ••••••••
                            </span>
                          </div>
                          {code.previewImageUrl ? (
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => setPreviewSlipCode(code)}
                              className="h-7 px-2.5 text-[10px] font-black uppercase tracking-wider text-amber-400 hover:text-amber-300 hover:bg-amber-500/10 cursor-pointer"
                            >
                              <Eye className="w-3 h-3 mr-1" /> View Slip
                            </Button>
                          ) : (
                            <span className="text-[10px] font-black text-slate-400 uppercase">
                              Instant Reveal
                            </span>
                          )}
                        </div>
                      </div>

                      {/* Pricing & Buy Button */}
                      <div className="pt-3 border-t border-slate-800 flex items-center justify-between gap-3">
                        <div>
                          <span className="text-[9px] font-black uppercase tracking-wider text-slate-400 block">
                            Price
                          </span>
                          {Number(code.price) === 0 ? (
                            <div className="flex items-center gap-1.5 mt-0.5">
                              <Badge className="bg-emerald-500/20 text-emerald-400 border border-emerald-500/40 font-black text-xs px-2.5 py-0.5 shadow-sm">
                                FREE
                              </Badge>
                            </div>
                          ) : (
                            <span className="text-lg sm:text-xl font-black text-white">
                              GH₵ {Number(code.price).toFixed(2)}
                            </span>
                          )}
                        </div>

                        {expiry.isExpired ? (
                          <Button
                            disabled
                            className="rounded-xl bg-slate-800 text-slate-500 font-black text-xs uppercase px-4 h-10 border border-slate-700"
                          >
                            Expired ⚠️
                          </Button>
                        ) : isBookingOutOfStock ? (
                          <Button
                            disabled
                            className="rounded-xl bg-slate-800 text-red-400 font-black text-xs uppercase px-4 h-10 border border-red-500/40 cursor-not-allowed"
                          >
                            Out of Stock
                          </Button>
                        ) : Number(code.price) === 0 ? (
                          <Button
                            onClick={() => handleOpenCheckout(code)}
                            className="rounded-xl bg-gradient-to-r from-emerald-400 via-green-400 to-teal-400 text-slate-950 hover:brightness-110 font-black text-xs uppercase tracking-wider px-4 sm:px-5 h-10 shadow-[0_2px_15px_rgba(16,185,129,0.25)] border border-emerald-300/40 cursor-pointer flex items-center gap-1.5 active:scale-95 transition-all"
                          >
                            <Gift className="w-4 h-4 text-slate-950" />
                            <span>Get Free Code</span>
                          </Button>
                        ) : (
                          <Button
                            onClick={() => handleOpenCheckout(code)}
                            className="rounded-xl bg-gradient-to-r from-amber-400 via-amber-300 to-yellow-500 text-slate-950 hover:brightness-110 font-black text-xs uppercase tracking-wider px-4 sm:px-5 h-10 shadow-[0_2px_15px_rgba(245,158,11,0.25)] border border-amber-300/40 cursor-pointer flex items-center gap-1.5 active:scale-95 transition-all"
                          >
                            <DollarSign className="w-4 h-4 fill-slate-950" />
                            <span>Buy Code</span>
                          </Button>
                        )}
                      </div>
                    </CardContent>
                  </Card>
                </motion.div>
              );
            })}
          </div>
        )
      ) : (
        /* 4. MY PURCHASED BOOKING CODES TAB */
        <div className="space-y-4">
          <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2 pb-2 border-b border-slate-800">
            <div>
              <h3 className="text-xl sm:text-2xl font-black text-white flex items-center gap-2">
                <History className="w-5 h-5 text-amber-400" />
                My Purchased Booking Codes
              </h3>
              <p className="text-xs text-slate-400 font-medium mt-0.5">
                All booking codes you have bought are saved here with one-click copy and official links.
              </p>
            </div>
            <Badge className="bg-amber-500 text-slate-950 font-black px-3 py-1 rounded-lg">
              {purchasedCodes.length} CODES BOUGHT
            </Badge>
          </div>

          {purchasedCodes.length === 0 ? (
            <Card className="rounded-3xl border-2 border-dashed border-slate-800 bg-[#0B132B]/40 p-8 sm:p-12 text-center">
              <div className="w-16 h-16 bg-slate-800 rounded-2xl flex items-center justify-center mx-auto mb-4 text-slate-400">
                <Ticket className="w-8 h-8" />
              </div>
              <h4 className="text-lg font-black text-white mb-2">No Purchased Codes Yet</h4>
              <p className="text-slate-400 text-xs max-w-sm mx-auto mb-6 font-medium">
                When you buy any booking codes, they will automatically appear here with full codes and instructions.
              </p>
              <Button
                onClick={() => setActiveTab("available")}
                className="bg-amber-400 hover:bg-amber-300 text-slate-950 font-black rounded-xl px-6 text-xs uppercase cursor-pointer"
              >
                Browse Available Codes
              </Button>
            </Card>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {purchasedCodes.map((item) => {
                const pCfg = getPlatformConfig(item.bookmaker);
                return (
                  <Card
                    key={item.id}
                    className="rounded-3xl border-2 border-amber-500/30 bg-[#0F172A] p-4 sm:p-6 shadow-xl space-y-4"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div>
                        <div className="flex items-center gap-2">
                          <PlatformLogo platform={item.bookmaker} className="h-5 w-auto max-w-[100px]" />
                          <Badge className="bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 font-black text-[10px] uppercase">
                            {item.odds}x Odds
                          </Badge>
                        </div>
                        <h4 className="font-serif font-black text-base sm:text-lg text-white mt-2">
                          {item.title}
                        </h4>
                      </div>
                      <span className="text-xs font-mono font-bold text-slate-400">
                        GH₵ {Number(item.price).toFixed(2)}
                      </span>
                    </div>

                    {/* High Contrast Monospace Revealed Code Box */}
                    <div className="bg-[#070D1E] rounded-2xl p-3.5 sm:p-4 border border-amber-500/40 flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3">
                      <div>
                        <span className="text-[10px] font-black uppercase text-amber-400 tracking-wider block">
                          {item.bookmaker.toUpperCase()} BOOKING CODE
                        </span>
                        <span className="font-mono text-xl sm:text-2xl font-black text-white tracking-widest select-all">
                          {item.code}
                        </span>
                      </div>

                      <div className="flex items-center gap-2">
                        <Button
                          size="sm"
                          onClick={() => copyToClipboard(item.code, `${item.bookmaker} Code`)}
                          className="h-10 px-4 rounded-xl bg-amber-400 hover:bg-amber-300 text-slate-950 font-black uppercase text-xs flex items-center gap-1.5 cursor-pointer shadow-md flex-1 sm:flex-none justify-center"
                        >
                          <Copy className="w-4 h-4" />
                          <span>Copy</span>
                        </Button>

                        {pCfg.officialUrl && pCfg.officialUrl !== "#" && (
                          <a
                            href={pCfg.officialUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="h-10 px-3 rounded-xl bg-slate-800 hover:bg-slate-700 text-white font-bold text-xs flex items-center gap-1 border border-slate-700"
                            title={`Open official ${item.bookmaker} website`}
                          >
                            <ExternalLink className="w-3.5 h-3.5 text-amber-400" />
                            <span className="hidden sm:inline">Open</span>
                          </a>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center justify-between text-[11px] text-slate-400 font-medium pt-1">
                      <span className="truncate max-w-[180px]">Ref: {item.paymentReference || item.id}</span>
                      <span>
                        {item.createdAt?.seconds
                          ? new Date(item.createdAt.seconds * 1000).toLocaleDateString()
                          : "Verified Purchase"}
                      </span>
                    </div>
                  </Card>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* 5. CHECKOUT & PAYMENT MODAL */}
      <Dialog open={!!checkoutCode} onOpenChange={(open) => !open && setCheckoutCode(null)}>
        <DialogContent className="sm:max-w-md w-full rounded-3xl bg-[#0F172A] border border-slate-700 text-white p-5 sm:p-8 max-h-full overflow-y-auto overflow-x-hidden overscroll-contain">
          <DialogHeader className="space-y-2 text-left">
            <div className={`inline-flex items-center gap-2 px-3 py-1 rounded-full text-xs font-black uppercase w-fit ${
              Number(checkoutCode?.price) === 0
                ? "bg-emerald-500/20 border border-emerald-500/30 text-emerald-400"
                : "bg-amber-500/20 border border-amber-500/30 text-amber-400"
            }`}>
              {Number(checkoutCode?.price) === 0 ? (
                <>
                  <Gift className="w-3.5 h-3.5" />
                  <span>Claim Free Booking Code</span>
                </>
              ) : (
                <>
                  <DollarSign className="w-3.5 h-3.5" />
                  <span>Purchase Booking Code</span>
                </>
              )}
            </div>
            <DialogTitle className="text-xl sm:text-2xl font-black text-white">
              {checkoutCode?.title}
            </DialogTitle>
            <DialogDescription className="text-slate-400 text-xs">
              {Number(checkoutCode?.price) === 0
                ? "Enter your details to instantly unlock and copy this free verified booking code."
                : "Complete your payment to instantly reveal and copy your booking code."}
            </DialogDescription>
          </DialogHeader>

          {checkoutCode && (
            <div className="space-y-4 pt-2">
              {isBookingOutOfStock && (
                <div className="p-3.5 rounded-2xl bg-red-500/15 border border-red-500/40 flex items-start gap-2.5 text-red-200 text-xs">
                  <AlertTriangle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                  <div>
                    <p className="font-black uppercase text-red-300">Booking Codes Out of Stock</p>
                    <p className="opacity-90">This service is temporarily unavailable and cannot be purchased right now.</p>
                  </div>
                </div>
              )}

              {/* Slip Summary Info */}
              <div className="bg-[#111C38] rounded-2xl p-4 border border-slate-700/80 space-y-2.5">
                <div className="flex justify-between items-center text-xs">
                  <span className="text-slate-400 font-bold uppercase">Platform:</span>
                  <div className="flex items-center gap-1.5">
                    <PlatformLogo platform={checkoutCode.bookmaker} className="h-5 w-auto" />
                  </div>
                </div>
                <div className="flex justify-between items-center text-xs">
                  <span className="text-slate-400 font-bold uppercase">Total Odds:</span>
                  <span className="font-black text-emerald-400">{Number(checkoutCode.odds).toFixed(2)}x Odds</span>
                </div>
                <div className="flex justify-between items-center text-xs">
                  <span className="text-slate-400 font-bold uppercase">Expiration:</span>
                  <span className="font-bold text-slate-200">
                    {getRemainingTime(checkoutCode.expiresAt).label}
                  </span>
                </div>
                {Number(checkoutCode.price) > 0 && selectedPaymentMethod === "moolre" && (
                  <>
                    <div className="flex justify-between items-center text-xs">
                      <span className="text-slate-400 font-bold uppercase">Code Price:</span>
                      <span className="font-mono font-bold text-slate-200">
                        GH₵ {Number(checkoutCode.price).toFixed(2)}
                      </span>
                    </div>
                    <div className="flex justify-between items-center text-xs">
                      <span className="text-emerald-400 font-bold uppercase">{MOOLRE_PAYMENT_CHARGE_LABEL}:</span>
                      <span className="font-mono font-black text-emerald-400">
                        + GH₵ {MOOLRE_PAYMENT_CHARGE.toFixed(2)}
                      </span>
                    </div>
                  </>
                )}
                <div className="border-t border-slate-700/80 pt-2 flex justify-between items-center">
                  <span className="text-xs font-black text-white uppercase">Total Price:</span>
                  {Number(checkoutCode.price) === 0 ? (
                    <Badge className="bg-emerald-500/20 text-emerald-400 border border-emerald-500/40 font-black text-sm px-3 py-1">
                      FREE (GH₵ 0.00)
                    </Badge>
                  ) : (
                    <span className="text-xl font-black text-amber-400">
                      GH₵ {roundMoney(Number(checkoutCode.price) + (selectedPaymentMethod === "moolre" ? MOOLRE_PAYMENT_CHARGE : 0)).toFixed(2)}
                    </span>
                  )}
                </div>
              </div>

              {/* Customer Inputs */}
              <div className="space-y-3">
                <div>
                  <Label className="text-xs font-bold text-slate-300">Email Address (for Code Delivery)</Label>
                  <Input
                    type="email"
                    value={customerEmail}
                    onChange={(e) => setCustomerEmail(e.target.value)}
                    placeholder="e.g. yourname@gmail.com"
                    className="mt-1 h-11 bg-slate-900 border-slate-700 text-white rounded-xl text-sm"
                  />
                  <span className="text-[10px] text-slate-400 mt-0.5 block">
                    Your code will be revealed instantly and saved to your account.
                  </span>
                </div>

                <div>
                  <Label className="text-xs font-bold text-slate-300">
                    MoMo / Phone Number <span className="text-slate-400 font-normal">(Optional)</span>
                  </Label>
                  <Input
                    type="tel"
                    value={customerPhone}
                    onChange={(e) => setCustomerPhone(e.target.value)}
                    placeholder="e.g. 0541234567 (optional)"
                    className="mt-1 h-11 bg-slate-900 border-slate-700 text-white rounded-xl text-sm font-mono"
                  />
                  <span className="text-[10px] text-slate-400 mt-0.5 block">
                    Optional contact number for fast reference.
                  </span>
                </div>
              </div>

              {/* Action Buttons / Paystack Redirect Fallback */}
              {paystackAuthUrl ? (
                <div className="pt-2 flex flex-col gap-2.5">
                  <div className="p-3.5 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-300 text-xs space-y-1 text-center">
                    <p className="font-bold">Paystack Checkout is ready!</p>
                    <p className="text-[11px] text-slate-300">
                      If your browser did not automatically open Paystack, tap below to proceed:
                    </p>
                  </div>

                  <a
                    href={paystackAuthUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="h-12 w-full flex items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-amber-400 via-amber-300 to-yellow-500 text-slate-950 font-black text-xs sm:text-sm uppercase tracking-wider hover:brightness-110 shadow-lg border border-amber-300/40 cursor-pointer text-center"
                  >
                    <span>Proceed to Paystack &rarr;</span>
                  </a>

                  <Button
                    variant="ghost"
                    onClick={() => {
                      setCheckoutCode(null);
                      setPaystackAuthUrl(null);
                      setIsProcessingPayment(false);
                    }}
                    className="text-xs text-slate-400 hover:text-white rounded-xl cursor-pointer"
                  >
                    Close
                  </Button>
                </div>
              ) : (
                <div className="pt-2 flex flex-col gap-3">
                  {Number(checkoutCode.price) > 0 && (
                    <PaymentMethodSelector
                      value={selectedPaymentMethod}
                      onChange={setSelectedPaymentMethod}
                      variant="dark"
                      compact
                    />
                  )}
                  <Button
                    onClick={handleProceedToPayment}
                    disabled={isProcessingPayment || isBookingOutOfStock || (Number(checkoutCode.price) > 0 && (!isPaymentReady || arePaymentsUnavailable))}
                    className={`h-12 w-full rounded-xl font-black text-xs sm:text-sm uppercase tracking-wider shadow-lg ${
                      isBookingOutOfStock || (Number(checkoutCode.price) > 0 && (!isPaymentReady || arePaymentsUnavailable))
                        ? "bg-slate-800 text-red-400 border border-red-500/40 cursor-not-allowed"
                        : Number(checkoutCode.price) === 0
                        ? "bg-gradient-to-r from-emerald-400 via-green-400 to-teal-400 text-slate-950 border border-emerald-300/40 shadow-[0_2px_20px_rgba(16,185,129,0.3)] hover:brightness-110 cursor-pointer"
                        : selectedPaymentMethod === "moolre"
                        ? "bg-emerald-600 hover:bg-emerald-700 text-white border border-emerald-400/40 cursor-pointer"
                        : "bg-gradient-to-r from-amber-400 via-amber-300 to-yellow-500 text-slate-950 border border-amber-300/40 shadow-[0_2px_20px_rgba(245,158,11,0.25)] hover:brightness-110 cursor-pointer"
                    }`}
                  >
                    {isBookingOutOfStock
                      ? "Out of Stock"
                      : Number(checkoutCode.price) > 0 && isCheckingPayments
                      ? (
                        <span className="inline-flex items-center gap-2 text-slate-200">
                          <Loader2 className="w-4 h-4 animate-spin" />
                          <span>{checkingMessage}</span>
                        </span>
                      )
                      : Number(checkoutCode.price) > 0 && isPaymentError
                      ? "Payment Availability Unavailable"
                      : Number(checkoutCode.price) > 0 && arePaymentsUnavailable
                      ? PAYMENTS_UNAVAILABLE_MESSAGE
                      : isProcessingPayment
                      ? Number(checkoutCode.price) === 0
                        ? "Unlocking Free Code..."
                        : selectedPaymentMethod === "moolre"
                        ? "Connecting to Moolre..."
                        : "Connecting to Paystack..."
                      : Number(checkoutCode.price) === 0
                      ? "Claim & Reveal Code Free"
                      : selectedPaymentMethod === "moolre"
                      ? `Pay GH₵ ${roundMoney(Number(checkoutCode.price) + MOOLRE_PAYMENT_CHARGE).toFixed(2)} via Moolre`
                      : `Pay GH₵ ${Number(checkoutCode.price).toFixed(2)} & Reveal Code`}
                  </Button>

                  <Button
                    variant="ghost"
                    onClick={() => {
                      setCheckoutCode(null);
                      setPaystackAuthUrl(null);
                    }}
                    className="text-xs text-slate-400 hover:text-white rounded-xl cursor-pointer"
                  >
                    Cancel
                  </Button>
                </div>
              )}
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* 6. REVEALED CODE SUCCESS MODAL */}
      <Dialog
        open={!!revealedCodeData}
        modal={!isWhatsAppModalOpen}
        onOpenChange={(open) => {
          if (!open && !isWhatsAppModalOpen && !document.getElementById("post-purchase-whatsapp-overlay")) {
            setRevealedCodeData(null);
          }
        }}
      >
        <DialogContent className="sm:max-w-md w-full rounded-3xl bg-[#0B132B] border-2 border-amber-400/50 text-white p-5 sm:p-8 shadow-[0_0_50px_rgba(245,158,11,0.3)] max-h-full overflow-y-auto overflow-x-hidden overscroll-contain">
          <DialogHeader className="space-y-2 text-center">
            <div className={`w-14 h-14 sm:w-16 sm:h-16 rounded-full text-slate-950 flex items-center justify-center mx-auto shadow-lg ${
              revealedCodeData?.price === 0
                ? "bg-gradient-to-br from-emerald-400 via-green-300 to-teal-400"
                : "bg-gradient-to-br from-amber-400 via-yellow-300 to-amber-500"
            }`}>
              {revealedCodeData?.price === 0 ? (
                <Gift className="w-7 h-7 sm:w-8 sm:h-8 text-slate-950" />
              ) : (
                <Trophy className="w-7 h-7 sm:w-8 sm:h-8" />
              )}
            </div>
            <DialogTitle className="text-xl sm:text-2xl font-serif font-black text-white">
              {revealedCodeData?.price === 0 ? "Free Code Unlocked!" : "Payment Successful!"}
            </DialogTitle>
            <DialogDescription className="text-slate-300 text-xs">
              {revealedCodeData?.price === 0
                ? "Here is your free verified booking code. Copy and load it into your betting app now."
                : "Here is your verified booking code. Copy and load it into your betting app now."}
            </DialogDescription>
          </DialogHeader>

          {revealedCodeData && (
            <div className="space-y-4 pt-2">
              {/* Platform Logo & Details */}
              <div className="flex items-center justify-center">
                <PlatformLogo platform={revealedCodeData.bookmaker} className="h-7 w-auto" />
              </div>

              {/* The Big Monospace Code Display */}
              <div className="bg-[#070D1E] rounded-3xl p-5 sm:p-6 border-2 border-amber-400 flex flex-col items-center justify-center text-center space-y-1.5 shadow-inner">
                <span className="text-[10px] sm:text-xs font-black uppercase tracking-widest text-amber-400">
                  {revealedCodeData.bookmaker.toUpperCase()} BOOKING CODE
                </span>
                <span className="font-mono text-2xl sm:text-3xl font-black text-white tracking-[0.2em] select-all py-1">
                  {revealedCodeData.code}
                </span>
                <span className="text-[11px] font-bold text-emerald-400">
                  {revealedCodeData.odds}x Total Odds Verified
                </span>
              </div>

              {/* One-Click Copy Button */}
              <Button
                size="lg"
                onClick={() => copyToClipboard(revealedCodeData.code, `${revealedCodeData.bookmaker} Code`)}
                className="w-full h-12 rounded-xl bg-gradient-to-r from-amber-400 via-amber-300 to-yellow-500 text-slate-950 font-black text-xs sm:text-sm uppercase tracking-wider hover:brightness-110 shadow-lg cursor-pointer flex items-center justify-center gap-2"
              >
                <Copy className="w-5 h-5" />
                <span>Copy Booking Code</span>
              </Button>

              {/* Official Platform Direct Jump Button */}
              {revealedCodeData.officialUrl && revealedCodeData.officialUrl !== "#" && (
                <a
                  href={revealedCodeData.officialUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="w-full h-11 rounded-xl bg-[#111C38] hover:bg-[#1A2A54] border border-amber-500/30 text-amber-300 font-bold text-xs uppercase tracking-wider flex items-center justify-center gap-2 transition-all"
                >
                  <span>Open {revealedCodeData.bookmaker} Official Platform</span>
                  <ExternalLink className="w-3.5 h-3.5 text-amber-400" />
                </a>
              )}

              {/* Instructions on Loading the code */}
              <div className="bg-[#111C38] rounded-2xl p-4 border border-slate-700/80 text-left space-y-2 text-xs">
                <span className="font-bold text-amber-300 uppercase tracking-wider block">
                  How to Load Code in {revealedCodeData.bookmaker}:
                </span>
                <ol className="list-decimal list-inside space-y-1 text-slate-300 font-medium">
                  <li>Open your <strong>{revealedCodeData.bookmaker}</strong> App or Website.</li>
                  <li>Click on your Betslip / Tap <strong>"Load Bet"</strong> or <strong>"Booking Code"</strong>.</li>
                  <li>Paste <strong>{revealedCodeData.code}</strong> and tap Load.</li>
                  <li>Enter your stake and place your bet!</li>
                </ol>
              </div>

              <Button
                variant="outline"
                onClick={() => {
                  setRevealedCodeData(null);
                  setActiveTab("my_codes");
                }}
                className="w-full rounded-xl border-slate-700 text-slate-300 hover:text-white text-xs font-bold"
              >
                View in My Purchased Codes
              </Button>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* 7. SLIP PREVIEW MODAL */}
      <Dialog open={!!previewSlipCode} onOpenChange={(open) => !open && setPreviewSlipCode(null)}>
        <DialogContent className="sm:max-w-lg w-full rounded-3xl bg-[#0F172A] border border-slate-700 text-white p-5 sm:p-6 max-h-full overflow-y-auto overflow-x-hidden overscroll-contain">
          <DialogHeader className="space-y-1 text-left">
            <div className="flex items-center gap-2">
              <PlatformLogo platform={previewSlipCode?.bookmaker || ""} className="h-5 w-auto" />
              <Badge className="bg-amber-500 text-slate-950 font-black text-[10px] uppercase">
                {previewSlipCode?.odds}x Odds
              </Badge>
            </div>
            <DialogTitle className="text-lg sm:text-xl font-black text-white">
              {previewSlipCode?.title} — Slip Preview
            </DialogTitle>
            <DialogDescription className="text-slate-400 text-xs">
              Preview verified slip details. The actual booking code is unlocked upon purchase.
            </DialogDescription>
          </DialogHeader>

          {previewSlipCode && (
            <div className="space-y-4 pt-2">
              {previewSlipCode.previewImageUrl ? (
                <div className="relative rounded-2xl overflow-hidden border border-slate-700 bg-black/60 max-h-[350px] flex items-center justify-center">
                  <img
                    src={previewSlipCode.previewImageUrl}
                    alt={previewSlipCode.title}
                    className="object-contain max-h-[350px] w-full"
                  />
                  {/* Subtle security watermark */}
                  <div className="absolute inset-0 pointer-events-none flex items-center justify-center">
                    <span className="text-white/20 font-black text-2xl sm:text-3xl font-mono -rotate-12 select-none uppercase">
                      DATAGHANANOW PREVIEW
                    </span>
                  </div>
                </div>
              ) : (
                <div className="p-6 sm:p-8 text-center bg-slate-900/60 rounded-2xl border border-slate-800">
                  <Eye className="w-8 h-8 text-slate-500 mx-auto mb-2" />
                  <p className="text-xs text-slate-400">
                    Verified match list included in slip: {previewSlipCode.description || "Analysis & predictions verified."}
                  </p>
                </div>
              )}

              <div className="flex justify-between items-center pt-2">
                {Number(previewSlipCode.price) === 0 ? (
                  <Badge className="bg-emerald-500/20 text-emerald-400 border border-emerald-500/40 font-black text-xs px-3 py-1">
                    FREE
                  </Badge>
                ) : (
                  <span className="text-base sm:text-lg font-black text-white">
                    GH₵ {Number(previewSlipCode.price).toFixed(2)}
                  </span>
                )}
                <Button
                  disabled={isBookingOutOfStock}
                  onClick={() => {
                    if (isBookingOutOfStock) {
                      toast.error("Booking Codes is temporarily Out of Stock.");
                      return;
                    }
                    const c = previewSlipCode;
                    setPreviewSlipCode(null);
                    handleOpenCheckout(c);
                  }}
                  className={`rounded-xl font-black text-xs uppercase px-5 ${
                    isBookingOutOfStock
                      ? "bg-slate-800 text-red-400 border border-red-500/40 cursor-not-allowed"
                      : Number(previewSlipCode.price) === 0
                      ? "bg-emerald-400 hover:bg-emerald-300 text-slate-950 cursor-pointer"
                      : "bg-amber-400 hover:bg-amber-300 text-slate-950 cursor-pointer"
                  }`}
                >
                  {isBookingOutOfStock
                    ? "Out of Stock"
                    : Number(previewSlipCode.price) === 0
                    ? "Get Free Code"
                    : "Buy Code Now"}
                </Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
      <MoolrePaymentModal
        isOpen={moolreModalOpen}
        onClose={() => setMoolreModalOpen(false)}
        productLabel={checkoutCode ? `${checkoutCode.bookmaker} - ${checkoutCode.title}` : "Booking Code"}
        displayAmount={Number(checkoutCode?.price || 0) > 0 ? roundMoney(Number(checkoutCode?.price || 0) + MOOLRE_PAYMENT_CHARGE) : 0}
        initialPhone={customerPhone || profile?.phoneNumber || profile?.phone || ""}
        basePayload={moolreBasePayload}
        onPaid={(res) => {
          setMoolreModalOpen(false);
          if (res.bookingCode) {
            if (res.orderId) notifyPostPurchasePaymentVerified(res.orderId);
            const pCfg = getPlatformConfig(res.bookingCode.bookmaker || checkoutCode?.bookmaker || "SportyBet");
            setRevealedCodeData({
              code: res.bookingCode.code,
              title: res.bookingCode.title || checkoutCode?.title || "Booking Code",
              bookmaker: res.bookingCode.bookmaker || checkoutCode?.bookmaker || "SportyBet",
              odds: Number(res.bookingCode.odds || checkoutCode?.odds || 1),
              reference: res.bookingCode.reference || res.orderId || "",
              price: Number(res.bookingCode.price || checkoutCode?.price || 0),
              officialUrl: pCfg?.officialUrl,
            });
            setCheckoutCode(null);
          }
        }}
        onSwitchToPaystack={() => {
          setMoolreModalOpen(false);
          setSelectedPaymentMethod("paystack");
        }}
      />
    </div>
  );
}
