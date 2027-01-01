import React, { useState, useEffect, Suspense, lazy } from "react";
import { db, auth } from "@/src/lib/firebase";
import { getApiUrl } from "@/src/lib/api";
import {
  subscribePublicSetting,
  subscribePublicBundles,
  isFirestoreQuotaCoolingDown,
  isFirestoreQuotaError,
  logFirestoreNotice,
  invalidatePublicCatalogCaches,
  getBundleOfferKey,
  isBundleActiveAndValid,
} from "@/src/lib/publicStoreCache";
import {
  collection,
  onSnapshot,
  query,
  orderBy,
  limit,
  addDoc,
  updateDoc,
  doc,
  deleteDoc,
  getDoc,
  setDoc,
  serverTimestamp,
  Timestamp,
  increment,
  getDocs,
  where,
} from "firebase/firestore";
import {
  Bundle,
  Order,
  Network,
  UserProfile,
  Message,
  StreamAccess,
  Complaint,
} from "@/src/types";
import { getProductImage } from "@/src/lib/images";
import {
  deduplicateOrdersList,
  purgeDuplicateOrdersFromFirestore,
  isFcOrCoinsOrder,
  isOrderSuccessfullyPaid,
} from "@/src/lib/orderDeduplication";
import {
  isOrderArchivedOrDeleted,
  evaluateOrderDeletionEligibility,
  type OrderDeletionEligibility,
} from "@/src/lib/orderArchive";
import { evaluateOrderPaymentGate, type PaymentGateResult } from "@/src/lib/orderPaymentGate";
import {
  getOrderProductCategory,
  shouldShowFcDetails,
  getResultsCheckerDisplay,
  getBookingCodeDisplay,
  getEFootballDisplay,
  getPcGameDisplay,
} from "@/src/lib/orderDisplay";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Trash2,
  Check,
  RefreshCw,
  ShoppingBag,
  MessageSquare,
  Mail as MailIcon,
  Trophy,
  Zap,
  PhoneCall,
  Users,
  Star,
  CheckCircle,
  XCircle,
  Wallet,
  Crown,
  Box,
  AlertTriangle,
  Copy,
  Lock,
  LockOpen,
  RotateCcw,
  Search,
  Gift,
  Loader2,
  Sparkles,
  Palette,
  Image as ImageIcon,
  Calendar,
  Clock,
  ArrowUpDown,
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  ShieldCheck,
  UserCheck,
  Globe,
  DollarSign,
  Smartphone,
  Coins,
  Share2,
} from "lucide-react";
import { toast } from "sonner";
const AdminBrandingManager = lazy(() => import("./AdminBrandingManager"));
const AdminBookingCodesManager = lazy(() => import("./AdminBookingCodesManager"));
const AdminDownloadsManager = lazy(() => import("./AdminDownloadsManager"));
const AdminEFootballTab = lazy(() => import("./AdminEFootballTab"));
const AdminServiceStatusManager = lazy(() => import("./AdminServiceStatusManager"));
const AdminChristmasManager = lazy(() => import("./AdminChristmasManager"));
import { CloudinaryImageUploader } from "@/src/components/CloudinaryImageUploader";

function AdminTabFallback() {
  return (
    <div className="rounded-3xl border-2 bg-white dark:bg-slate-950 dark:border-slate-800 p-10 flex items-center justify-center gap-3 text-slate-500 font-bold text-sm">
      <Loader2 className="w-5 h-5 animate-spin text-primary" />
      Loading panel...
    </div>
  );
}

const parseDataAmountToMB = (amountStr: string): number => {
  if (!amountStr) return 0;
  const norm = amountStr.trim().toLowerCase();
  const numMatch = norm.match(/([\d.,]+)/);
  if (!numMatch) return 0;
  const val = parseFloat(numMatch[1].replace(/,/g, ""));
  if (norm.includes("m")) {
    return val;
  }
  if (norm.includes("t")) {
    return val * 1024 * 1024;
  }
  // Default to GB
  return val * 1024;
};

export const getCleanAdminBundles = (rawBundles: Bundle[]): Bundle[] => {
  if (!Array.isArray(rawBundles)) return [];

  // 1. Filter out inactive, deleted, obsolete, and Telecel <10GB offers via shared catalog rules
  const validOffers = rawBundles.filter((b) => isBundleActiveAndValid(b));

  // 2. Clean deduplication using shared strict offer identity key
  const seenMap = new Map<string, Bundle>();
  for (const b of validOffers) {
    const key = getBundleOfferKey(b);
    if (!seenMap.has(key)) {
      seenMap.set(key, b);
    }
  }

  const result = Array.from(seenMap.values());

  // Sort by category order then capacity / price
  result.sort((a, b) => {
    const catA = (a.category || a.network || "").trim();
    const catB = (b.category || b.network || "").trim();
    const networkOrder: Record<string, number> = {
      MTN: 1,
      Telecel: 2,
      AirtelTigo: 3,
      "FC Mobile Points": 4,
      "FC Mobile Silver": 5,
    };
    const orderA = networkOrder[catA] || 99;
    const orderB = networkOrder[catB] || 99;
    if (orderA !== orderB) return orderA - orderB;

    const mbA = parseDataAmountToMB(a.dataAmount);
    const mbB = parseDataAmountToMB(b.dataAmount);
    if (mbA !== mbB) return mbA - mbB;
    return Number(a.price) - Number(b.price);
  });

  return result;
};

const formatCustomerDateTime = (val: any): string => {
  if (!val) return "Not Recorded";
  try {
    let date: Date | null = null;
    if (val?.toDate && typeof val.toDate === "function") {
      date = val.toDate();
    } else if (val?.seconds) {
      date = new Date(val.seconds * 1000);
    } else if (typeof val?.toMillis === "function") {
      date = new Date(val.toMillis());
    } else if (val instanceof Date) {
      date = val;
    } else if (typeof val === "number") {
      date = new Date(val);
    } else if (typeof val === "string") {
      const parsed = Date.parse(val);
      if (!isNaN(parsed) && parsed > 0) {
        date = new Date(parsed);
      }
    }
    if (!date || isNaN(date.getTime())) return "Not Recorded";
    return date.toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "Not Recorded";
  }
};

const getCustomerTimestampMillis = (val: any): number => {
  if (!val) return 0;
  try {
    if (val?.seconds) return val.seconds * 1000;
    if (typeof val?.toMillis === "function") return val.toMillis();
    if (val instanceof Date) return val.getTime();
    if (typeof val === "number") return val;
    if (typeof val === "string") {
      const parsed = Date.parse(val);
      if (!isNaN(parsed) && parsed > 0) return parsed;
    }
  } catch {
    return 0;
  }
  return 0;
};

export default function AdminDashboard() {
  const [bundles, setBundles] = useState<Bundle[]>([]);
  const [orders, setOrders] = useState<any[]>([]);
  const [messages, setMessages] = useState<Message[]>([]);
  const [users, setUsers] = useState<UserProfile[]>([]);
  const [complaints, setComplaints] = useState<Complaint[]>([]);
  const [complaintFilter, setComplaintFilter] = useState<"all" | "open" | "in_progress" | "resolved">("all");
  const [isRefreshingComplaints, setIsRefreshingComplaints] = useState(false);
  const [loading, setLoading] = useState(true);
  const [ordersQuotaExceeded, setOrdersQuotaExceeded] = useState(false);
  const [ordersLoadError, setOrdersLoadError] = useState<string | null>(null);
  const [editingBundle, setEditingBundle] = useState<Bundle | null>(null);


  // Agents Hub
  const [agents, setAgents] = useState<any[]>([]);
  const [profitRequests, setProfitRequests] = useState<any[]>([]);
  const [activeAdminTab, setActiveAdminTab] = useState<string>("tracking");
  const [orderSourceFilter, setOrderSourceFilter] = useState<'all' | 'direct' | 'agent' | 'freedata' | 'airtime'>('all');
  const [orderSearchQuery, setOrderSearchQuery] = useState("");
  const [orderPage, setOrderPage] = useState(1);
  const [ordersPerPage, setOrdersPerPage] = useState(50);
  const [deleteSearchQuery, setDeleteSearchQuery] = useState("");

  // Customer Management States
  const [rawAllOrders, setRawAllOrders] = useState<any[]>([]);
  const [updatingOrderIds, setUpdatingOrderIds] = useState<Record<string, boolean>>({});
  const [deletingOrderIds, setDeletingOrderIds] = useState<Record<string, boolean>>({});
  const deletingOrderIdsRef = React.useRef<Set<string>>(new Set());
  const recentlyDeletedOrArchivedIdsRef = React.useRef<Set<string>>(new Set());
  const [deleteDialogState, setDeleteDialogState] = useState<{
    order: any;
    contextLabel: string;
    targetDocId: string;
    requestedOrderId: string;
    eligibility: OrderDeletionEligibility;
    serverBlockReason?: string;
  } | null>(null);
  const [isConfirmingOrderDelete, setIsConfirmingOrderDelete] = useState(false);
  const [unmatchedPayments, setUnmatchedPayments] = useState<any[]>([]);
  const rawOrdersRef = React.useRef<any[]>([]);
  rawOrdersRef.current = rawAllOrders;
  const hasLoadedOrdersSnapshotRef = React.useRef(false);
  const didInitialPaymentSyncRef = React.useRef(false);
  const syncPendingPaymentsRef = React.useRef<((force?: boolean) => Promise<void>) | null>(null);
  const [customerSearchQuery, setCustomerSearchQuery] = useState("");
  const [customerRoleFilter, setCustomerRoleFilter] = useState<'all' | 'user' | 'agent' | 'admin'>('all');
  const [customerProviderFilter, setCustomerProviderFilter] = useState<'all' | 'google' | 'password' | 'gmail' | 'guest'>('all');
  const [customerSortBy, setCustomerSortBy] = useState<'newest' | 'oldest' | 'lastActive' | 'balance' | 'orders' | 'name'>('newest');
  const [customerPage, setCustomerPage] = useState(1);
  const [customersPerPage, setCustomersPerPage] = useState(100);
  const [isRefreshingCustomers, setIsRefreshingCustomers] = useState(false);
  const [editingBalanceUserId, setEditingBalanceUserId] = useState<string | null>(null);
  const [tempBalanceValue, setTempBalanceValue] = useState("");

  const [pricePerChecker, setPricePerChecker] = useState<number>(25);
  const [rcWholesalePrice, setRcWholesalePrice] = useState<number>(19);
  const [rcOutOfStock, setRcOutOfStock] = useState<boolean>(false);
  const [agentStorePrice, setAgentStorePrice] = useState<number>(50);
  const [isUpdatingAgentStorePrice, setIsUpdatingAgentStorePrice] = useState<boolean>(false);
  const [isUpdatingPrice, setIsUpdatingPrice] = useState<boolean>(false);
  const [isUpdatingRcStock, setIsUpdatingRcStock] = useState<boolean>(false);
  const [isFreeDataDisabled, setIsFreeDataDisabled] = useState<boolean>(false);
  const [freeDataPrice, setFreeDataPrice] = useState<number>(1);
  const [isReferralPromoDisabled, setIsReferralPromoDisabled] = useState<boolean>(false);
  const [referralRewardText, setReferralRewardText] = useState<string>("Invite friends to buy data and earn free data rewards!");
  const [referralRewardTiers, setReferralRewardTiers] = useState<string>("1 friend = 1GB, 3 friends = 3GB, 5 friends = 5GB, 10 friends = 10GB");
  const [isUpdatingReferralPromo, setIsUpdatingReferralPromo] = useState<boolean>(false);
  const [allReferralsList, setAllReferralsList] = useState<any[]>([]);

  // Fast Delivery Settings (Separated Customer vs Agent)
  const [customerFastDeliveryEnabled, setCustomerFastDeliveryEnabled] = useState<boolean>(true);
  const [customerFastDeliveryFee, setCustomerFastDeliveryFee] = useState<number>(1.50);
  const [customerFastDeliveryFeeInput, setCustomerFastDeliveryFeeInput] = useState<number>(1.50);
  const [isUpdatingCustomerFastDelivery, setIsUpdatingCustomerFastDelivery] = useState<boolean>(false);

  const [agentFastDeliveryEnabled, setAgentFastDeliveryEnabled] = useState<boolean>(true);
  const [agentFastDeliveryFee, setAgentFastDeliveryFee] = useState<number>(1.00);
  const [agentFastDeliveryFeeInput, setAgentFastDeliveryFeeInput] = useState<number>(1.00);
  const [isUpdatingAgentFastDelivery, setIsUpdatingAgentFastDelivery] = useState<boolean>(false);

  // Airtime Settings
  const [airtimeEnabled, setAirtimeEnabled] = useState<boolean>(true);
  const [airtimeServiceFee, setAirtimeServiceFee] = useState<number>(1.00);
  const [airtimeServiceFeeInput, setAirtimeServiceFeeInput] = useState<number>(1.00);
  const [isUpdatingAirtimeSettings, setIsUpdatingAirtimeSettings] = useState<boolean>(false);

  // Hidden Charges / Gateway Fees settings states (Retail vs Wholesale separated)
  const [hiddenRetailMTNCharge, setHiddenRetailMTNCharge] = useState<number>(0);
  const [hiddenRetailTelecelCharge, setHiddenRetailTelecelCharge] = useState<number>(0);
  const [hiddenRetailAirtelTigoCharge, setHiddenRetailAirtelTigoCharge] = useState<number>(0);
  const [hiddenRetailGameCharge, setHiddenRetailGameCharge] = useState<number>(0);
  const [hiddenRetailResultsCheckerCharge, setHiddenRetailResultsCheckerCharge] = useState<number>(0);

  const [hiddenWholesaleMTNCharge, setHiddenWholesaleMTNCharge] = useState<number>(0);
  const [hiddenWholesaleTelecelCharge, setHiddenWholesaleTelecelCharge] = useState<number>(0);
  const [hiddenWholesaleAirtelTigoCharge, setHiddenWholesaleAirtelTigoCharge] = useState<number>(0);
  const [hiddenWholesaleGameCharge, setHiddenWholesaleGameCharge] = useState<number>(0);
  const [hiddenWholesaleResultsCheckerCharge, setHiddenWholesaleResultsCheckerCharge] = useState<number>(0);
  const [hiddenAgentStoreCharge, setHiddenAgentStoreCharge] = useState<number>(0);

  const [isUpdatingHiddenCharges, setIsUpdatingHiddenCharges] = useState<boolean>(false);

  const [wholesaleInputs, setWholesaleInputs] = useState<Record<string, string>>({});
  const [retailHiddenInputs, setRetailHiddenInputs] = useState<Record<string, string>>({});
  const [wholesaleHiddenInputs, setWholesaleHiddenInputs] = useState<Record<string, string>>({});
  const [wholesaleSearch, setWholesaleSearch] = useState("");
  const [wholesaleCategoryFilter, setWholesaleCategoryFilter] = useState("ALL");
  const [notifierCount, setNotifierCount] = useState(0);
  const [isSavingWholesale, setIsSavingWholesale] = useState(false);
  const [isPurgingDuplicates, setIsPurgingDuplicates] = useState(false);

  const calculateDefaultWholesale = (bundle: any): number => {
    const isFCPackage =
      bundle.category === 'FC Mobile Points' ||
      bundle.category === 'FC Mobile Silver' ||
      bundle.network === 'FC Mobile Points' ||
      bundle.network === 'FC Mobile Silver';
    const amountStr = String(bundle.dataAmount || bundle.name || "");
    const gbMatch = amountStr.match(/(\d+(?:\.\d+)?)\s*GB/i);
    const gbValue = gbMatch ? parseFloat(gbMatch[1]) : 0;
    const isTelecelReduced = bundle.network === 'Telecel' && ((gbValue >= 1 && gbValue <= 5) || (gbValue >= 10 && gbValue <= 100));
    const wholesaleDeduction = isFCPackage ? 1.00 : (isTelecelReduced ? 1.00 : 2.00);
    let wholesale = Math.max(0, Number(bundle.price || 0) - wholesaleDeduction);

    if (bundle.network === "MTN" && gbValue >= 1 && gbValue <= 6) {
      wholesale += 2.0;
    }
    if (bundle.network === "MTN") {
      wholesale = Math.max(0, wholesale - 0.30);
    }
    return wholesale;
  };

  const [announcement, setAnnouncement] = useState({
    id: "discount-bar",
    text: "",
    active: false,
    type: "discount" as "discount" | "info" | "alert",
    color: "primary"
  });

  const [bundleForm, setBundleForm] = useState({
    name: "",
    dataAmount: "",
    price: "",
    wholesalePrice: "",
    retailHiddenFee: "",
    wholesaleHiddenFee: "",
    network: "MTN" as Network,
    active: true,
    offerSlug: "",
    volume: "",
    category: "MTN",
    description: "",
    imageUrl: "",
  });



  const notifyAdminCacheInvalidation = React.useCallback((scope: 'all' | 'bundles' | 'settings' = 'all') => {
    invalidatePublicCatalogCaches(scope);
    const currentUser = auth.currentUser;
    if (!currentUser) return;
    currentUser
      .getIdToken()
      .then((token) =>
        fetch(getApiUrl('/api/admin/cache/invalidate'), {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ scope }),
        })
      )
      .catch(() => {});
  }, []);

  useEffect(() => {
    const handleReset = () => {
      setNotifierCount(0);
    };
    window.addEventListener('RESET_ADMIN_NOTIFIER', handleReset);

    // 1. Subscribe Announcement via shared cache + live admin listener
    const unsubAnnouncement = subscribePublicSetting(
      "announcement",
      (data) => {
        if (data) setAnnouncement(data as any);
      },
      { live: true }
    );

    // 2. Subscribe Bundles via shared cache + live admin listener
    const unsubBundles = subscribePublicBundles(
      (fetchedRaw) => {
        const fetched = [...fetchedRaw] as Bundle[];
        fetched.sort((a, b) => {
          const networkOrder: Record<string, number> = { MTN: 1, Telecel: 2, AirtelTigo: 3 };
          const orderA = networkOrder[a.network] || 99;
          const orderB = networkOrder[b.network] || 99;
          if (orderA !== orderB) return orderA - orderB;

          const mbA = parseDataAmountToMB(a.dataAmount);
          const mbB = parseDataAmountToMB(b.dataAmount);
          if (mbA !== mbB) return mbA - mbB;
          return Number(a.price) - Number(b.price);
        });
        setBundles(fetched);
        setLoading(false);
      },
      { live: true }
    );

    const quotaBlocked = isFirestoreQuotaCoolingDown();
    const noop = () => {};
    if (quotaBlocked) {
      setOrdersQuotaExceeded(true);
    }

    // 3. Listen for Orders (bounded to 150 most recent orders to preserve daily read quota)
    const unsubOrders = quotaBlocked
      ? noop
      : onSnapshot(
          query(collection(db, "orders"), orderBy("createdAt", "desc"), limit(150)),
          (snapshot) => {
            setOrdersQuotaExceeded(false);
            setOrdersLoadError(null);
            const allOrders = snapshot.docs.map((doc) => ({
              ...(doc.data() as any),
              id: doc.id,
              firestoreDocId: doc.id,
            }));
            rawOrdersRef.current = allOrders;
            hasLoadedOrdersSnapshotRef.current = true;
            setRawAllOrders(allOrders);
            const activeOrders = allOrders.filter(
              (o) => !isOrderArchivedOrDeleted(o) && !recentlyDeletedOrArchivedIdsRef.current.has(String(o.id))
            );
            const cleanOrders = deduplicateOrdersList(activeOrders);

            const getOrderTime = (o: any) => {
              if (!o) return Date.now();
              if (o.createdAt?.seconds) return o.createdAt.seconds * 1000;
              if (typeof o.createdAt?.toMillis === 'function') return o.createdAt.toMillis();
              if (o.createdAt instanceof Date) return o.createdAt.getTime();
              if (typeof o.createdAt === 'number') return o.createdAt;
              if (typeof o.createdAt === 'string') {
                const parsed = Date.parse(o.createdAt);
                if (!isNaN(parsed) && parsed > 0) return parsed;
              }
              return Date.now();
            };

            cleanOrders.sort((a, b) => getOrderTime(b) - getOrderTime(a));

            const resetTimeStr = localStorage.getItem('admin_notifier_reset_time');
            const resetTime = resetTimeStr ? parseInt(resetTimeStr, 10) : 0;
            const unreadNewOrders = cleanOrders.filter((o) => {
              const orderTime = getOrderTime(o);
              return orderTime > resetTime;
            }).length;

            setNotifierCount(unreadNewOrders);
            setOrders(cleanOrders);

            if (!didInitialPaymentSyncRef.current) {
              didInitialPaymentSyncRef.current = true;
              syncPendingPaymentsRef.current?.(true).catch(() => {});
            }
          },
          (err: any) => {
            if (isFirestoreQuotaError(err)) {
              setOrdersQuotaExceeded(true);
            } else {
              setOrdersLoadError(err?.message || String(err));
            }
            logFirestoreNotice("[Admin Orders]", err);
          }
        );

    const handleResetNotifierEvent = () => {
      setNotifierCount(0);
    };
    window.addEventListener('RESET_ADMIN_NOTIFIER', handleResetNotifierEvent);

    // 9. Listen for Results Checker Settings (shared cache)
    const unsubResultsChecker = subscribePublicSetting(
      "results_checker",
      (data) => {
        if (data) {
          if (typeof data.pricePerChecker === "number") {
            setPricePerChecker(data.pricePerChecker);
          }
          if (typeof data.wholesalePrice === "number") {
            setRcWholesalePrice(data.wholesalePrice);
          }
          if (typeof data.inStock === "boolean") {
            setRcOutOfStock(!data.inStock);
          } else if (typeof data.isOutOfStock === "boolean") {
            setRcOutOfStock(data.isOutOfStock);
          } else if (typeof data.outOfStock === "boolean") {
            setRcOutOfStock(data.outOfStock);
          } else {
            setRcOutOfStock(false);
          }
        }
      },
      { live: true }
    );

    // 10. Listen for Get Free Data Service Settings (shared cache)
    const unsubFreeData = subscribePublicSetting(
      "free_data",
      (data) => {
        if (data) {
          setIsFreeDataDisabled(!!data.disabled);
          if (data.price !== undefined && data.price !== null) {
            setFreeDataPrice(Number(data.price));
          } else {
            setFreeDataPrice(1);
          }
        } else {
          setIsFreeDataDisabled(false);
          setFreeDataPrice(1);
        }
      },
      { live: true }
    );

    // 10b. Listen for Referral Promo Settings (shared cache)
    const unsubReferralPromo = subscribePublicSetting(
      "referral_promo",
      (data) => {
        if (data) {
          setIsReferralPromoDisabled(Boolean(data.disabled));
          if (data.rewardDescription) {
            setReferralRewardText(data.rewardDescription);
          }
          if (data.rewardTiers) {
            setReferralRewardTiers(data.rewardTiers);
          }
        } else {
          setIsReferralPromoDisabled(false);
        }
      },
      { live: true }
    );

    // 11. Listen for General Agent Store Wholesale / Creation Price Setting (shared cache)
    const unsubAgentStoreSetting = subscribePublicSetting(
      "agent_store",
      (data) => {
        if (data && typeof data.price === "number") {
          setAgentStorePrice(data.price);
        }
      },
      { live: true }
    );

    // 12. Listen for Configurable Hidden Charges / Gateway Fees Setting (shared cache)
    const unsubHiddenChargesSetting = subscribePublicSetting(
      "hidden_charges",
      (data) => {
        if (data) {
          if (typeof data.agentStoreCharge === "number") {
            setHiddenAgentStoreCharge(data.agentStoreCharge);
          }

          if (typeof data.retailMTNCharge === "number") setHiddenRetailMTNCharge(data.retailMTNCharge);
          else if (typeof data.mtnCharge === "number") setHiddenRetailMTNCharge(data.mtnCharge);
          else if (typeof data.mainStoreMTNCharge === "number") setHiddenRetailMTNCharge(data.mainStoreMTNCharge);

          if (typeof data.retailTelecelCharge === "number") setHiddenRetailTelecelCharge(data.retailTelecelCharge);
          else if (typeof data.telecelCharge === "number") setHiddenRetailTelecelCharge(data.telecelCharge);
          else if (typeof data.mainStoreTelecelCharge === "number") setHiddenRetailTelecelCharge(data.mainStoreTelecelCharge);

          if (typeof data.retailAirtelTigoCharge === "number") setHiddenRetailAirtelTigoCharge(data.retailAirtelTigoCharge);
          else if (typeof data.airteltigoCharge === "number") setHiddenRetailAirtelTigoCharge(data.airteltigoCharge);

          if (typeof data.retailGameCharge === "number") setHiddenRetailGameCharge(data.retailGameCharge);
          else if (typeof data.gameCharge === "number") setHiddenRetailGameCharge(data.gameCharge);
          else if (typeof data.mainStoreGameCharge === "number") setHiddenRetailGameCharge(data.mainStoreGameCharge);

          if (typeof data.retailResultsCheckerCharge === "number") setHiddenRetailResultsCheckerCharge(data.retailResultsCheckerCharge);
          else if (typeof data.resultsCheckerCharge === "number") setHiddenRetailResultsCheckerCharge(data.resultsCheckerCharge);

          if (typeof data.wholesaleMTNCharge === "number") setHiddenWholesaleMTNCharge(data.wholesaleMTNCharge);
          if (typeof data.wholesaleTelecelCharge === "number") setHiddenWholesaleTelecelCharge(data.wholesaleTelecelCharge);
          if (typeof data.wholesaleAirtelTigoCharge === "number") setHiddenWholesaleAirtelTigoCharge(data.wholesaleAirtelTigoCharge);
          if (typeof data.wholesaleGameCharge === "number") setHiddenWholesaleGameCharge(data.wholesaleGameCharge);
          if (typeof data.wholesaleResultsCheckerCharge === "number") setHiddenWholesaleResultsCheckerCharge(data.wholesaleResultsCheckerCharge);
        }
      },
      { live: true }
    );

    // 13. Listen for Fast Delivery Settings (shared cache)
    const unsubFastDelivery = subscribePublicSetting(
      "fast_delivery",
      (data) => {
        if (data) {
          const cEnabled = data.customerEnabled !== undefined ? Boolean(data.customerEnabled) : true;
          let cFee = 1.50;
          if (data.customerFee != null) {
            const parsed = Number(data.customerFee);
            if (!isNaN(parsed) && parsed >= 0) cFee = parsed;
          } else if (data.fee != null) {
            const parsed = Number(data.fee);
            if (!isNaN(parsed) && parsed >= 0) cFee = parsed;
          }
          setCustomerFastDeliveryEnabled(cEnabled);
          setCustomerFastDeliveryFee(cFee);
          setCustomerFastDeliveryFeeInput(cFee);

          const aEnabled = data.agentEnabled !== undefined ? Boolean(data.agentEnabled) : true;
          let aFee = 1.00;
          if (data.agentFee != null) {
            const parsed = Number(data.agentFee);
            if (!isNaN(parsed) && parsed >= 0) aFee = parsed;
          }
          setAgentFastDeliveryEnabled(aEnabled);
          setAgentFastDeliveryFee(aFee);
          setAgentFastDeliveryFeeInput(aFee);
        } else {
          setCustomerFastDeliveryEnabled(true);
          setCustomerFastDeliveryFee(1.50);
          setCustomerFastDeliveryFeeInput(1.50);
          setAgentFastDeliveryEnabled(true);
          setAgentFastDeliveryFee(1.00);
          setAgentFastDeliveryFeeInput(1.00);
        }
      },
      { live: true }
    );

    // 14. Listen for Airtime Settings (shared cache)
    const unsubAirtime = subscribePublicSetting(
      "airtime",
      (data) => {
        if (data) {
          const enabled = data.enabled !== undefined ? Boolean(data.enabled) : true;
          let fee = 1.00;
          if (data.serviceCharge != null) {
            const parsed = Number(data.serviceCharge);
            if (!isNaN(parsed) && parsed >= 0) fee = parsed;
          }
          setAirtimeEnabled(enabled);
          setAirtimeServiceFee(fee);
          setAirtimeServiceFeeInput(fee);
        } else {
          setAirtimeEnabled(true);
          setAirtimeServiceFee(1.00);
          setAirtimeServiceFeeInput(1.00);
        }
      },
      { live: true }
    );

    return () => {
      window.removeEventListener('RESET_ADMIN_NOTIFIER', handleResetNotifierEvent);
      unsubAnnouncement();
      unsubBundles();
      unsubOrders();
      unsubResultsChecker();
      unsubFreeData();
      unsubReferralPromo();
      unsubAgentStoreSetting();
      unsubHiddenChargesSetting();
      unsubFastDelivery();
      unsubAirtime();
    };
  }, []);

  // Lazy-load secondary admin collections only when their tab is opened (prevents burning daily read quota)
  useEffect(() => {
    if (isFirestoreQuotaCoolingDown()) return;
    if (activeAdminTab === "users") {
      const unsubUsers = onSnapshot(
        query(collection(db, "users"), limit(200)),
        (snapshot) => {
          setUsers(
            snapshot.docs.map(
              (d) => ({ id: d.id, ...d.data() }) as any as UserProfile,
            ),
          );
        },
        (err: any) => logFirestoreNotice("[Admin Users]", err)
      );
      return () => unsubUsers();
    }
    if (activeAdminTab === "complaints") {
      const unsubComplaints = onSnapshot(
        query(collection(db, "complaints"), orderBy("createdAt", "desc"), limit(150)),
        (snapshot) => {
          setComplaints(
            snapshot.docs.map((d) => ({ id: d.id, ...d.data() }) as Complaint),
          );
        },
        (err: any) => logFirestoreNotice("[Admin Complaints]", err)
      );
      const unsubMessages = onSnapshot(
        query(collection(db, "messages"), orderBy("createdAt", "desc"), limit(100)),
        (snapshot) => {
          setMessages(
            snapshot.docs.map((d) => ({ id: d.id, ...d.data() }) as Message),
          );
        },
        (err: any) => logFirestoreNotice("[Admin Messages]", err)
      );
      return () => {
        unsubComplaints();
        unsubMessages();
      };
    }
    if (activeAdminTab === "agents") {
      const syncedAgentStoreIds = new Set<string>();
      let didSessionAgentSync = false;
      try {
        didSessionAgentSync = sessionStorage.getItem('dgn_agent_stores_synced_v1') === '1';
      } catch {}
      const unsubAgents = onSnapshot(
        query(collection(db, "agents"), limit(150)),
        (snapshot) => {
          const list = snapshot.docs.map((d) => ({ id: d.id, ...d.data() }));
          setAgents(list);
          if (!didSessionAgentSync) {
            didSessionAgentSync = true;
            try { sessionStorage.setItem('dgn_agent_stores_synced_v1', '1'); } catch {}
            list.forEach((ag: any) => {
              if (!ag?.id || !ag?.agent_slug || !ag?.agent_name || syncedAgentStoreIds.has(ag.id)) return;
              syncedAgentStoreIds.add(ag.id);
              setDoc(
                doc(db, "agent_stores", ag.id),
                {
                  id: ag.id,
                  agent_name: String(ag.agent_name).trim(),
                  agent_slug: String(ag.agent_slug).trim(),
                  prices: ag.prices || {},
                  updated_at: serverTimestamp(),
                },
                { merge: true }
              ).catch(() => {});
            });
          }
        },
        (err: any) => logFirestoreNotice("[Admin Agents]", err)
      );
      const unsubProfitRequests = onSnapshot(
        query(collection(db, "profit_requests"), limit(150)),
        (snapshot) => {
          setProfitRequests(snapshot.docs.map((d) => ({ id: d.id, ...d.data() })));
        },
        (err: any) => logFirestoreNotice("[Admin Profit Requests]", err)
      );
      const unsubUnmatchedPayments = onSnapshot(
        query(collection(db, "unmatched_payments"), limit(50)),
        (snapshot) => {
          const list = snapshot.docs
            .map((d) => ({ id: d.id, ...d.data() }))
            .sort((a: any, b: any) => {
              const aMs = getCustomerTimestampMillis(a.detectedAt || a.createdAtIso || a.updatedAt);
              const bMs = getCustomerTimestampMillis(b.detectedAt || b.createdAtIso || b.updatedAt);
              return bMs - aMs;
            });
          setUnmatchedPayments(list);
        },
        (err: any) => logFirestoreNotice("[Admin Unmatched Payments]", err)
      );
      return () => {
        unsubAgents();
        unsubProfitRequests();
        unsubUnmatchedPayments();
      };
    }
    if (activeAdminTab === "disable_free_data") {
      const unsubAllReferrals = onSnapshot(
        query(collection(db, "referrals"), limit(150)),
        (snapshot) => {
          setAllReferralsList(snapshot.docs.map((d) => ({ id: d.id, ...d.data() })));
        },
        (err) => logFirestoreNotice("[Admin Referrals]", err)
      );
      return () => unsubAllReferrals();
    }
  }, [activeAdminTab]);

  const ordersRef = React.useRef<any[]>([]);
  ordersRef.current = orders;
  const paymentSyncInFlightRef = React.useRef(false);
  const lastPaymentSyncAtRef = React.useRef(0);
  const seenPendingIdsRef = React.useRef<Set<string>>(new Set());

  const syncPendingPaymentsWithBackend = React.useCallback(async (force = false) => {
    const currentUser = auth.currentUser;
    if (!currentUser || paymentSyncInFlightRef.current || !hasLoadedOrdersSnapshotRef.current) return;

    const now = Date.now();
    if (!force && now - lastPaymentSyncAtRef.current < 2500) return;

    const currentOrders = ordersRef.current || [];
    const allKnownOrders = rawOrdersRef.current && rawOrdersRef.current.length > 0 ? rawOrdersRef.current : currentOrders;
    const knownOrderIds = allKnownOrders.map((o) => String(o.id)).filter(Boolean);
    const pendingOrders = currentOrders
      .filter((o) => {
        const s = String(o.status || "").toLowerCase().trim();
        const ps = String(o.paymentStatus || "").toLowerCase().trim();
        const isTerminalOrPaid =
          s === "delivered" ||
          s === "completed" ||
          s === "declined" ||
          s === "cancelled" ||
          s === "failed" ||
          s === "paid" ||
          s === "success" ||
          s === "successful" ||
          ps === "success" ||
          ps === "paid";
        return !isTerminalOrPaid;
      })
      .slice(0, 30)
      .map((o) => ({
        id: o.id,
        reference: o.reference || o.id,
        paymentReference: o.paymentReference || "",
        amount: o.amount,
        paymentMethod: o.paymentMethod || "",
        payment_provider: o.payment_provider || "",
        momoSentClicked: Boolean(o.momoSentClicked),
        createdAtMs: getCustomerTimestampMillis(o.createdAt) || now,
      }));

    paymentSyncInFlightRef.current = true;
    lastPaymentSyncAtRef.current = now;

    const ACTIVE_FULFILLMENT = new Set([
      "processing",
      "accepted",
      "delivered",
      "completed",
      "declined",
      "cancelled",
      "failed",
    ]);

    try {
      const token = await currentUser.getIdToken();
      const res = await fetch(getApiUrl("/api/admin/sync-payments"), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ pendingOrders, knownOrderIds }),
      });

      if (!res.ok) return;
      const data = await res.json().catch(() => ({}));
      if (!data?.success) return;

      const verifiedUpdates: any[] = Array.isArray(data.verifiedUpdates) ? data.verifiedUpdates : [];
      for (const u of verifiedUpdates) {
        if (!u?.orderId) continue;
        if (recentlyDeletedOrArchivedIdsRef.current.has(String(u.orderId))) continue;
        // Re-read latest order snapshot state in case admin updated status while sync was in-flight
        const existing = (rawOrdersRef.current || []).find((o) => o.id === u.orderId) || currentOrders.find((o) => o.id === u.orderId);
        if (isOrderArchivedOrDeleted(existing)) continue;
        const curStatus = String(existing?.status || "").toLowerCase().trim();
        const curFulfill = String(existing?.fulfillmentStatus || existing?.adminStatus || "").toLowerCase().trim();
        const preservedFulfillment =
          ACTIVE_FULFILLMENT.has(curStatus) || ACTIVE_FULFILLMENT.has(curFulfill);

        if (preservedFulfillment && String(existing?.paymentStatus || "").toLowerCase().trim() === "success") {
          continue;
        }

        const nextStatus = preservedFulfillment ? existing.status : (u.status || "paid");

        const resolvedProvider =
          u.payment_provider ||
          existing?.payment_provider ||
          (String(u.paymentMethod || existing?.paymentMethod || "").toLowerCase().includes("moolre") ? "moolre" : "paystack");
        const resolvedMethod =
          u.paymentMethod ||
          existing?.paymentMethod ||
          (resolvedProvider === "moolre" ? "Moolre" : "Paystack");

        const isDeclinedOrCancelled = curStatus === "declined" || curStatus === "cancelled" || curFulfill === "declined" || curFulfill === "cancelled";

        await setDoc(
          doc(db, "orders", u.orderId),
          {
            ...(preservedFulfillment ? {} : { status: nextStatus }),
            paymentStatus: "success",
            paymentMethod: resolvedMethod,
            payment_provider: resolvedProvider,
            paymentReference: u.paymentReference || existing?.paymentReference || u.orderId,
            ...(isDeclinedOrCancelled
              ? {
                  paymentReviewRequired: true,
                  paymentReviewReason: existing?.paymentReviewReason || "paid_after_declined",
                }
              : {}),
            ...(u.amountPaid != null ? { amountPaid: Number(u.amountPaid) } : {}),
            ...(u.paymentTimestamp ? { paymentTimestamp: u.paymentTimestamp } : {}),
            currency: "GHS",
            verifiedByBackend: true,
            updatedAt: serverTimestamp(),
          },
          { merge: true }
        );

        if (existing?.isAgentOrder || existing?.agentId || existing?.agent_id) {
          try {
            const agentRef = doc(db, "agent_orders", u.orderId);
            const agentSnap = await getDoc(agentRef);
            if (agentSnap.exists()) {
              const agentData = agentSnap.data() || {};
              const agentStatus = String(agentData.status || "").toLowerCase().trim();
              const agentProvider =
                u.payment_provider ||
                agentData.payment_provider ||
                existing?.payment_provider ||
                (String(u.paymentMethod || agentData.paymentMethod || existing?.paymentMethod || "").toLowerCase().includes("moolre") ? "moolre" : "paystack");
              const agentMethod =
                u.paymentMethod ||
                agentData.paymentMethod ||
                existing?.paymentMethod ||
                (agentProvider === "moolre" ? "Moolre" : "Paystack");
              await updateDoc(agentRef, {
                ...(ACTIVE_FULFILLMENT.has(agentStatus) ? {} : { status: "success" }),
                paymentStatus: "success",
                paymentMethod: agentMethod,
                payment_provider: agentProvider,
                paymentReference: u.paymentReference || u.orderId,
              });
            }
          } catch {}
        }

        if ((existing?.bundle === "AGENT ACCESS UNLOCK" || existing?.serviceType === "agent_unlock") && existing?.userId) {
          await updateDoc(doc(db, "users", existing.userId), { isAgent: true }).catch(() => {});
        }
      }

      const reviewUpdates: any[] = Array.isArray(data.reviewUpdates) ? data.reviewUpdates : [];
      for (const r of reviewUpdates) {
        if (!r?.orderId) continue;
        if (recentlyDeletedOrArchivedIdsRef.current.has(String(r.orderId))) continue;
        const existing = (rawOrdersRef.current || []).find((o) => o.id === r.orderId) || currentOrders.find((o) => o.id === r.orderId);
        if (isOrderArchivedOrDeleted(existing)) continue;
        const curStatus = String(existing?.status || "").toLowerCase().trim();
        const curPs = String(existing?.paymentStatus || "").toLowerCase().trim();
        if (curPs === "success" || ACTIVE_FULFILLMENT.has(curStatus)) continue;
        await setDoc(
          doc(db, "orders", r.orderId),
          {
            status: "requires_review",
            paymentStatus: "requires_review",
            fulfillmentStatus: "REQUIRES_REVIEW",
            adminStatus: "REQUIRES_REVIEW",
            paymentReviewRequired: true,
            paymentReviewReason: r.paymentReviewReason || "amount_mismatch",
            failureReason: r.failureReason || "Payment amount requires manual review.",
            paymentReference: r.paymentReference || existing?.paymentReference || r.orderId,
            ...(r.amountPaid != null ? { amountPaid: Number(r.amountPaid) } : {}),
            currency: r.currency || "GHS",
            verifiedByBackend: false,
            updatedAt: serverTimestamp(),
          },
          { merge: true }
        );
      }

      // Durable deletion protection: never recreate deleted Firestore orders from cached server ledger data.
      // (Server sync-payments also no longer returns missingOrders.)
    } catch (syncErr) {
      console.warn("Notice: pending payment sync skipped:", syncErr);
    } finally {
      paymentSyncInFlightRef.current = false;
    }
  }, []);

  syncPendingPaymentsRef.current = syncPendingPaymentsWithBackend;

  useEffect(() => {
    const interval = setInterval(() => {
      if (isFirestoreQuotaCoolingDown()) {
        return;
      }
      const hasAnyPending = (ordersRef.current || []).some((o) => {
        const s = String(o.status || "").toLowerCase().trim();
        const ps = String(o.paymentStatus || "").toLowerCase().trim();
        return s !== "delivered" && s !== "completed" && s !== "declined" && s !== "cancelled" && s !== "failed" && s !== "paid" && s !== "success" && s !== "successful" && ps !== "success" && ps !== "paid";
      });
      // Throttle background sync to 90s when there are zero pending orders
      if (!hasAnyPending && Date.now() - lastPaymentSyncAtRef.current < 90000) {
        return;
      }
      syncPendingPaymentsWithBackend(false);
    }, 30000);
    return () => clearInterval(interval);
  }, [syncPendingPaymentsWithBackend]);

  useEffect(() => {
    const newPendingIds: string[] = [];
    for (const o of orders) {
      const s = String(o.status || "").toLowerCase().trim();
      const ps = String(o.paymentStatus || "").toLowerCase().trim();
      const isPending =
        s !== "delivered" &&
        s !== "completed" &&
        s !== "declined" &&
        s !== "cancelled" &&
        s !== "failed" &&
        s !== "paid" &&
        s !== "success" &&
        s !== "successful" &&
        ps !== "success" &&
        ps !== "paid";
      if (isPending && o.id && !seenPendingIdsRef.current.has(o.id)) {
        seenPendingIdsRef.current.add(o.id);
        newPendingIds.push(o.id);
      }
    }
    if (newPendingIds.length > 0) {
      syncPendingPaymentsWithBackend(true);
    }
  }, [orders, syncPendingPaymentsWithBackend]);

  const handleSaveAirtimeSettings = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (isNaN(airtimeServiceFeeInput) || airtimeServiceFeeInput < 0) {
      toast.error("Please enter a valid Airtime service charge amount.");
      return;
    }
    setIsUpdatingAirtimeSettings(true);
    try {
      await setDoc(
        doc(db, "settings", "airtime"),
        {
          enabled: airtimeEnabled,
          serviceCharge: Number(airtimeServiceFeeInput),
          updatedAt: serverTimestamp(),
        },
        { merge: true }
      );
      notifyAdminCacheInvalidation('settings');
      toast.success("Airtime settings saved successfully! 📞👑");
    } catch (err: any) {
      toast.error("Failed to save Airtime settings.");
    } finally {
      setIsUpdatingAirtimeSettings(false);
    }
  };

  const handleSaveCustomerFastDelivery = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (isNaN(customerFastDeliveryFeeInput) || customerFastDeliveryFeeInput < 0) {
      toast.error("Please enter a valid Customer Fast Delivery fee amount.");
      return;
    }
    setIsUpdatingCustomerFastDelivery(true);
    try {
      await setDoc(
        doc(db, "settings", "fast_delivery"),
        {
          customerEnabled: customerFastDeliveryEnabled,
          customerFee: Number(customerFastDeliveryFeeInput),
          fee: Number(customerFastDeliveryFeeInput),
        },
        { merge: true }
      );
      notifyAdminCacheInvalidation('settings');
      toast.success("Customer Fast Delivery settings saved successfully! ⚡");
    } catch (err: any) {
      toast.error("Failed to save Customer Fast Delivery settings.");
    } finally {
      setIsUpdatingCustomerFastDelivery(false);
    }
  };

  const handleSaveAgentFastDelivery = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (isNaN(agentFastDeliveryFeeInput) || agentFastDeliveryFeeInput < 0) {
      toast.error("Please enter a valid Agent Fast Delivery fee amount.");
      return;
    }
    setIsUpdatingAgentFastDelivery(true);
    try {
      await setDoc(
        doc(db, "settings", "fast_delivery"),
        {
          agentEnabled: agentFastDeliveryEnabled,
          agentFee: Number(agentFastDeliveryFeeInput),
        },
        { merge: true }
      );
      notifyAdminCacheInvalidation('settings');
      toast.success("Agent Fast Delivery settings saved successfully! ⚡👨‍💼");
    } catch (err: any) {
      toast.error("Failed to save Agent Fast Delivery settings.");
    } finally {
      setIsUpdatingAgentFastDelivery(false);
    }
  };

  const handleSaveFreeDataSettings = async (disabled: boolean, price: number) => {
    try {
      setIsUpdatingPrice(true);
      await setDoc(doc(db, "settings", "free_data"), { disabled, price: Number(price) }, { merge: true });
      setIsFreeDataDisabled(disabled);
      setFreeDataPrice(Number(price));
      notifyAdminCacheInvalidation('settings');
      toast.success("Free Data settings updated successfully! 🎁");
    } catch (err) {
      logFirestoreNotice("[Admin Save Free Data]", err);
      toast.error("Failed to update Free Data setting.");
    } finally {
      setIsUpdatingPrice(false);
    }
  };

  const handleSaveReferralPromoSettings = async (disabled: boolean, rewardText?: string, tiersText?: string) => {
    try {
      setIsUpdatingReferralPromo(true);
      await setDoc(
        doc(db, "settings", "referral_promo"),
        {
          disabled,
          rewardDescription: rewardText !== undefined ? rewardText : referralRewardText,
          rewardTiers: tiersText !== undefined ? tiersText : referralRewardTiers,
          updatedAt: serverTimestamp(),
        },
        { merge: true }
      );
      setIsReferralPromoDisabled(disabled);
      if (rewardText !== undefined) setReferralRewardText(rewardText);
      if (tiersText !== undefined) setReferralRewardTiers(tiersText);
      notifyAdminCacheInvalidation('settings');
      toast.success("Referral & Share Promo settings updated! 👑");
    } catch (err) {
      logFirestoreNotice("[Admin Save Referral Promo]", err);
      toast.error("Failed to update Referral Promo settings.");
    } finally {
      setIsUpdatingReferralPromo(false);
    }
  };

  // Core bundle seeding moved to the concurrency-safe server endpoint POST /api/admin/seed-bundles
  // (browser-local localStorage guards and limit(50) client queries removed to prevent duplicates).

  const handleSaveBundle = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const parsedPrice = Number(bundleForm.price);
      if (isNaN(parsedPrice) || parsedPrice <= 0) {
        toast.error("Please enter a valid retail price greater than 0.");
        return;
      }

      const data: any = {
        name: bundleForm.name,
        dataAmount: bundleForm.dataAmount,
        price: parsedPrice,
        wholesalePrice: bundleForm.wholesalePrice !== "" ? Number(bundleForm.wholesalePrice) : null,
        retailHiddenFee: bundleForm.retailHiddenFee !== "" ? Number(bundleForm.retailHiddenFee) : null,
        wholesaleHiddenFee: bundleForm.wholesaleHiddenFee !== "" ? Number(bundleForm.wholesaleHiddenFee) : null,
        category: bundleForm.category,
        description: bundleForm.description,
        imageUrl: bundleForm.imageUrl || "",
        active: bundleForm.active,
        updatedAt: serverTimestamp(),
      };

      if (["MTN", "Telecel", "AirtelTigo"].includes(data.category)) {
        data.network = data.category;
      } else {
        data.network = data.category;
      }

      // Check Telecel minimum 10GB rule
      const targetNet = (data.network || data.category || "").trim().toLowerCase();
      if (targetNet === "telecel" && data.active) {
        const mb = parseDataAmountToMB(data.dataAmount || "");
        if (mb < 10 * 1024) {
          toast.error("Telecel active data bundles must start at 10GB. 1GB–5GB offers are disabled.");
          return;
        }
      }

      if (editingBundle) {
        await updateDoc(doc(db, "bundles", editingBundle.id), data);
        notifyAdminCacheInvalidation('bundles');
        toast.success("Product updated successfully!");
      } else {
        // Prevent duplicate active bundle creation using shared offer identity key
        const candidateKey = getBundleOfferKey(data);
        const activeClean = getCleanAdminBundles(bundles);
        const duplicateExists = activeClean.some((b) => getBundleOfferKey(b) === candidateKey);

        if (duplicateExists) {
          toast.error(`An active ${data.network || data.category} offer for ${data.dataAmount || data.name} already exists! Please edit the existing offer instead.`);
          return;
        }

        await addDoc(collection(db, "bundles"), {
          ...data,
          createdAt: serverTimestamp(),
        });
        notifyAdminCacheInvalidation('bundles');
        toast.success("Product created successfully!");
      }
      setEditingBundle(null);
      setBundleForm({
        name: "",
        dataAmount: "",
        price: "",
        wholesalePrice: "",
        retailHiddenFee: "",
        wholesaleHiddenFee: "",
        network: "MTN" as Network,
        active: true,
        offerSlug: "",
        volume: "",
        category: "MTN",
        description: "",
        imageUrl: "",
      });
    } catch (error: any) {
      toast.error(error.message);
    }
  };

  const startEditBundle = (bundle: Bundle) => {
    setEditingBundle(bundle);
    setBundleForm({
      name: bundle.name,
      dataAmount: bundle.dataAmount || "",
      price: String(bundle.price),
      wholesalePrice: bundle.wholesalePrice != null ? String(bundle.wholesalePrice) : "",
      retailHiddenFee: bundle.retailHiddenFee != null ? String(bundle.retailHiddenFee) : "",
      wholesaleHiddenFee: bundle.wholesaleHiddenFee != null ? String(bundle.wholesaleHiddenFee) : "",
      network: bundle.network,
      active: bundle.active ?? true,
      offerSlug: bundle.offerSlug || "",
      volume: bundle.volume || "",
      category: bundle.category || bundle.network,
      description: bundle.description || "",
      imageUrl: bundle.imageUrl || "",
    });
  };

  const handleSaveSingleWholesale = async (bundleId: string) => {
    try {
      const val = wholesaleInputs[bundleId];
      const parsed = val !== "" && val !== undefined ? Number(val) : null;
      if (parsed !== null && (isNaN(parsed) || parsed < 0)) {
        toast.error("Please enter a valid wholesale price.");
        return;
      }

      const retailHiddenVal = retailHiddenInputs[bundleId];
      const parsedRetailHidden = retailHiddenVal !== "" && retailHiddenVal !== undefined ? Number(retailHiddenVal) : null;

      const wholesaleHiddenVal = wholesaleHiddenInputs[bundleId];
      const parsedWholesaleHidden = wholesaleHiddenVal !== "" && wholesaleHiddenVal !== undefined ? Number(wholesaleHiddenVal) : null;

      const updateData: any = {
        wholesalePrice: parsed,
        updatedAt: serverTimestamp(),
      };

      if (retailHiddenVal !== undefined) {
        updateData.retailHiddenFee = parsedRetailHidden;
      }
      if (wholesaleHiddenVal !== undefined) {
        updateData.wholesaleHiddenFee = parsedWholesaleHidden;
      }

      await updateDoc(doc(db, "bundles", bundleId), updateData);
      notifyAdminCacheInvalidation('bundles');
      toast.success("Package pricing and hidden fees saved successfully! 🏷️");
    } catch (err: any) {
      toast.error(`Failed to update package pricing: ${err.message}`);
    }
  };

  const handleResetSingleWholesale = async (bundleId: string) => {
    try {
      await updateDoc(doc(db, "bundles", bundleId), {
        wholesalePrice: null,
        retailHiddenFee: null,
        wholesaleHiddenFee: null,
        updatedAt: serverTimestamp(),
      });
      notifyAdminCacheInvalidation('bundles');
      setWholesaleInputs((prev) => {
        const next = { ...prev };
        delete next[bundleId];
        return next;
      });
      setRetailHiddenInputs((prev) => {
        const next = { ...prev };
        delete next[bundleId];
        return next;
      });
      setWholesaleHiddenInputs((prev) => {
        const next = { ...prev };
        delete next[bundleId];
        return next;
      });
      toast.success("Reset package prices and hidden charges to defaults! 🔄");
    } catch (err: any) {
      toast.error(`Failed to reset package pricing: ${err.message}`);
    }
  };

  const handleSaveAllWholesale = async () => {
    setIsSavingWholesale(true);
    try {
      let count = 0;
      for (const b of bundles) {
        const val = wholesaleInputs[b.id];
        const retailHiddenVal = retailHiddenInputs[b.id];
        const wholesaleHiddenVal = wholesaleHiddenInputs[b.id];

        if (val !== undefined || retailHiddenVal !== undefined || wholesaleHiddenVal !== undefined) {
          const updateData: any = { updatedAt: serverTimestamp() };

          if (val !== undefined) {
            const parsed = val !== "" ? Number(val) : null;
            if (parsed === null || (!isNaN(parsed) && parsed >= 0)) {
              updateData.wholesalePrice = parsed;
            }
          }

          if (retailHiddenVal !== undefined) {
            const parsedRH = retailHiddenVal !== "" ? Number(retailHiddenVal) : null;
            if (parsedRH === null || (!isNaN(parsedRH) && parsedRH >= 0)) {
              updateData.retailHiddenFee = parsedRH;
            }
          }

          if (wholesaleHiddenVal !== undefined) {
            const parsedWH = wholesaleHiddenVal !== "" ? Number(wholesaleHiddenVal) : null;
            if (parsedWH === null || (!isNaN(parsedWH) && parsedWH >= 0)) {
              updateData.wholesaleHiddenFee = parsedWH;
            }
          }

          await updateDoc(doc(db, "bundles", b.id), updateData);
          count++;
        }
      }

      // Also ensure Agent Store wholesale access price is saved
      await setDoc(
        doc(db, "settings", "agent_store"),
        {
          price: Number(agentStorePrice),
          updatedAt: serverTimestamp(),
        },
        { merge: true },
      );

      notifyAdminCacheInvalidation('all');
      toast.success(`Updated pricing for ${count} package(s) and Agent Store price! 🏷️`);
    } catch (err: any) {
      toast.error(`Error saving wholesale prices: ${err.message}`);
    } finally {
      setIsSavingWholesale(false);
    }
  };

  const handleSaveAgentStorePrice = async () => {
    setIsUpdatingAgentStorePrice(true);
    try {
      await setDoc(
        doc(db, "settings", "agent_store"),
        {
          price: Number(agentStorePrice),
          updatedAt: serverTimestamp(),
        },
        { merge: true },
      );
      notifyAdminCacheInvalidation('settings');
      toast.success(`General Agent Store price updated to GHS ${Number(agentStorePrice).toFixed(2)}! 👑`);
    } catch (err: any) {
      toast.error(`Failed to update Agent Store price: ${err.message}`);
    } finally {
      setIsUpdatingAgentStorePrice(false);
    }
  };

  const handleSaveHiddenCharges = async () => {
    setIsUpdatingHiddenCharges(true);
    try {
      await setDoc(
        doc(db, "settings", "hidden_charges"),
        {
          retailMTNCharge: Number(hiddenRetailMTNCharge) || 0,
          retailTelecelCharge: Number(hiddenRetailTelecelCharge) || 0,
          retailAirtelTigoCharge: Number(hiddenRetailAirtelTigoCharge) || 0,
          retailGameCharge: Number(hiddenRetailGameCharge) || 0,
          retailResultsCheckerCharge: Number(hiddenRetailResultsCheckerCharge) || 0,

          wholesaleMTNCharge: Number(hiddenWholesaleMTNCharge) || 0,
          wholesaleTelecelCharge: Number(hiddenWholesaleTelecelCharge) || 0,
          wholesaleAirtelTigoCharge: Number(hiddenWholesaleAirtelTigoCharge) || 0,
          wholesaleGameCharge: Number(hiddenWholesaleGameCharge) || 0,
          wholesaleResultsCheckerCharge: Number(hiddenWholesaleResultsCheckerCharge) || 0,
          agentStoreCharge: Number(hiddenAgentStoreCharge) || 0,

          mtnCharge: Number(hiddenRetailMTNCharge) || 0,
          mainStoreMTNCharge: Number(hiddenRetailMTNCharge) || 0,
          telecelCharge: Number(hiddenRetailTelecelCharge) || 0,
          mainStoreTelecelCharge: Number(hiddenRetailTelecelCharge) || 0,
          airteltigoCharge: Number(hiddenRetailAirtelTigoCharge) || 0,
          gameCharge: Number(hiddenRetailGameCharge) || 0,
          mainStoreGameCharge: Number(hiddenRetailGameCharge) || 0,
          resultsCheckerCharge: Number(hiddenRetailResultsCheckerCharge) || 0,

          updatedAt: serverTimestamp(),
        },
        { merge: true },
      );
      notifyAdminCacheInvalidation('settings');
      toast.success("Retail and Wholesale checkout charges saved independently! 💳✨");
    } catch (err: any) {
      toast.error(`Failed to save checkout charges: ${err.message}`);
    } finally {
      setIsUpdatingHiddenCharges(false);
    }
  };

  const handleRemoveAllHiddenCharges = async () => {
    setIsUpdatingHiddenCharges(true);
    try {
      setHiddenRetailMTNCharge(0);
      setHiddenRetailTelecelCharge(0);
      setHiddenRetailAirtelTigoCharge(0);
      setHiddenRetailGameCharge(0);
      setHiddenRetailResultsCheckerCharge(0);

      setHiddenWholesaleMTNCharge(0);
      setHiddenWholesaleTelecelCharge(0);
      setHiddenWholesaleAirtelTigoCharge(0);
      setHiddenWholesaleGameCharge(0);
      setHiddenWholesaleResultsCheckerCharge(0);
      setHiddenAgentStoreCharge(0);

      await setDoc(
        doc(db, "settings", "hidden_charges"),
        {
          retailMTNCharge: 0,
          retailTelecelCharge: 0,
          retailAirtelTigoCharge: 0,
          retailGameCharge: 0,
          retailResultsCheckerCharge: 0,

          wholesaleMTNCharge: 0,
          wholesaleTelecelCharge: 0,
          wholesaleAirtelTigoCharge: 0,
          wholesaleGameCharge: 0,
          wholesaleResultsCheckerCharge: 0,
          agentStoreCharge: 0,

          mtnCharge: 0,
          mainStoreMTNCharge: 0,
          telecelCharge: 0,
          mainStoreTelecelCharge: 0,
          airteltigoCharge: 0,
          gameCharge: 0,
          mainStoreGameCharge: 0,
          resultsCheckerCharge: 0,

          updatedAt: serverTimestamp(),
        },
        { merge: true },
      );
      notifyAdminCacheInvalidation('settings');
      toast.success("All hidden charges set to 0.00 GHS (Zero Extra Charges)! 🛡️");
    } catch (err: any) {
      toast.error(`Failed to zero charges: ${err.message}`);
    } finally {
      setIsUpdatingHiddenCharges(false);
    }
  };

  const handleSaveRCWholesale = async () => {
    try {
      await setDoc(
        doc(db, "settings", "results_checker"),
        {
          wholesalePrice: Number(rcWholesalePrice),
        },
        { merge: true },
      );
      notifyAdminCacheInvalidation('settings');
      toast.success("Results Checker wholesale price updated! 🎓");
    } catch (err: any) {
      toast.error(`Failed to update Results Checker wholesale price: ${err.message}`);
    }
  };

  const applyConfirmedOrderToLocalState = React.useCallback((orderId: string, confirmedOrder: Record<string, any>) => {
    const patchItem = (item: any) => {
      if (!item || item.id !== orderId) return item;
      return {
        ...item,
        ...confirmedOrder,
        id: orderId,
        createdAt: item.createdAt ?? confirmedOrder.createdAt,
      };
    };
    setRawAllOrders((prev) => {
      const next = prev.map(patchItem);
      rawOrdersRef.current = next;
      return next;
    });
    setOrders((prev) => prev.map(patchItem));
  }, []);

  const persistOrderStatusViaBackend = React.useCallback(
    async (
      orderId: string,
      status: string,
      orderData?: any,
      options?: { agentUnlockAction?: "grant" | "relock"; revertAgentProfit?: boolean }
    ) => {
      const currentUser = auth.currentUser;
      if (!currentUser) {
        throw new Error("Admin authentication required. Please sign in again.");
      }
      const token = await currentUser.getIdToken();
      const res = await fetch(getApiUrl(`/api/admin/orders/${encodeURIComponent(orderId)}/status`), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          status,
          baseFulfillmentUpdatedAtMs: Number(orderData?.fulfillmentUpdatedAtMs || 0),
          ...(options?.agentUnlockAction ? { agentUnlockAction: options.agentUnlockAction } : {}),
          ...(options?.revertAgentProfit ? { revertAgentProfit: true } : {}),
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (res.status === 409 && data?.order) {
        applyConfirmedOrderToLocalState(orderId, data.order);
      }
      if (!res.ok || !data?.success || !data?.confirmed || !data?.order) {
        throw new Error(data?.error || `Failed to save status update (${res.status})`);
      }

      applyConfirmedOrderToLocalState(orderId, data.order);
      return data;
    },
    [applyConfirmedOrderToLocalState]
  );

  const handleUpdateOrderStatus = async (
    orderId: string,
    status: string,
    orderData?: any,
  ) => {
    if (updatingOrderIds[orderId]) return;
    if (
      orderData &&
      (status === "accepted" || status === "processing" || status === "delivered" || status === "completed")
    ) {
      const gate = evaluateOrderPaymentGate(orderData, { orderId });
      if (!gate.allowed) {
        toast.error(`Action blocked (${gate.badge}): ${gate.reason}`);
        return;
      }
    }
    setUpdatingOrderIds((prev) => ({ ...prev, [orderId]: true }));
    try {
      const result = await persistOrderStatusViaBackend(orderId, status, orderData);

      if (result.agentUnlocked) {
        toast.success(`Agent access granted to ${orderData?.email || result.order?.email || "user"}! 👑`);
      }

      if (Number(result.profitCredited || 0) > 0) {
        toast.success(
          `Agent profit GHS ${Number(result.profitCredited).toFixed(2)} credited to agent store! 👑`,
        );
      }

      if (status === "accepted" || status === "processing") {
        toast.success("Order Accepted! Status set to Processing ⏳");
      } else if (status === "delivered") {
        toast.success("Order Delivered ✅");
      } else if (status === "declined") {
        toast.success("Order Declined ❌");
      } else {
        toast.success(`Order marked as ${status}!`);
      }
    } catch (error: any) {
      toast.error(`Update failed: ${error.message || "Could not save status"}`);
    } finally {
      setUpdatingOrderIds((prev) => {
        const next = { ...prev };
        delete next[orderId];
        return next;
      });
    }
  };

  const handleRevertAgentProfit = async (orderId: string, orderData: any) => {
    try {
      const agentIdVal = orderData?.agent_id || orderData?.agentId;
      const agentProfitVal = Number(
        orderData?.agent_profit || orderData?.profit || 0,
      );

      if (!agentIdVal) {
        toast.error("No Agent ID found for this order.");
        return;
      }
      if (agentProfitVal <= 0) {
        toast.error("No profit recorded to revert.");
        return;
      }

      const confirmRevert = window.confirm(
        `Are you sure you want to revert this agent profit of GHS ${agentProfitVal.toFixed(
          2,
        )}? This will deduct the amount from their balance and mark the order status back to Accepted.`,
      );
      if (!confirmRevert) return;

      setUpdatingOrderIds((prev) => ({ ...prev, [orderId]: true }));
      await persistOrderStatusViaBackend(orderId, "accepted", orderData, {
        revertAgentProfit: true,
      });

      toast.success(
        `Agent profit of GHS ${agentProfitVal.toFixed(
          2,
        )} reverted successfully! Order status set back to Accepted. ↩️`,
      );
    } catch (error: any) {
      toast.error(`Revert failed: ${error.message}`);
    } finally {
      setUpdatingOrderIds((prev) => {
        const next = { ...prev };
        delete next[orderId];
        return next;
      });
    }
  };

  const handlePurgeDuplicates = async (onlyFc: boolean = false) => {
    const targetLabel = onlyFc
      ? "FC Mobile Points, Silver & Game Coins"
      : "ALL services across the store";
    
    const confirmPurge = window.confirm(
      `👑 ROYAL CLEANUP: Do you want to permanently scan and delete duplicate orders for ${targetLabel} from the database?\n\n` +
      `• The verified/best order will ALWAYS be preserved safely.\n` +
      `• Redundant duplicate submissions will be deleted from Firestore.\n\n` +
      `Click OK to proceed.`
    );
    if (!confirmPurge) return;

    setIsPurgingDuplicates(true);
    toast.info("Royal duplicate scan initiated... 🧹");

    try {
      const result = await purgeDuplicateOrdersFromFirestore(db, { onlyFcAndCoins: onlyFc });
      if (result.totalRemoved > 0) {
        toast.success(
          `🎉 Royal Clean Complete! Removed ${result.totalRemoved} duplicate order(s) (${result.fcRemoved} FC Mobile/Coins duplicates) from ${result.totalScanned} scanned orders! 👑`,
          { duration: 6000 }
        );
      } else {
        toast.info(
          `✨ Database is 100% clean! No duplicate orders found among ${result.totalScanned} orders. 👑`,
          { duration: 4000 }
        );
      }
    } catch (err: any) {
      console.error("Purge error:", err);
      toast.error(`Cleanup failed: ${err.message || "Unknown error"}`);
    } finally {
      setIsPurgingDuplicates(false);
    }
  };

  const handleDeleteOrder = (orderOrId: any, contextLabel = "order") => {
    const targetDocId = String(
      typeof orderOrId === "string"
        ? orderOrId
        : orderOrId?.firestoreDocId || orderOrId?.id || ""
    ).trim();
    const requestedOrderId = String(
      typeof orderOrId === "string"
        ? orderOrId
        : orderOrId?.id || targetDocId
    ).trim();

    if (!targetDocId) {
      toast.error("Could not delete order: missing order ID.");
      return;
    }

    if (deletingOrderIdsRef.current.has(targetDocId) || deletingOrderIds[targetDocId]) {
      return;
    }

    const orderObj =
      typeof orderOrId === "object" && orderOrId !== null
        ? orderOrId
        : rawOrdersRef.current.find(
            (o) =>
              String(o?.firestoreDocId || o?.id || "").trim() === targetDocId ||
              String(o?.id || "").trim() === requestedOrderId
          ) || { id: requestedOrderId, firestoreDocId: targetDocId };

    const eligibility = evaluateOrderDeletionEligibility(orderObj, null, {
      docId: targetDocId,
    });

    setDeleteDialogState({
      order: orderObj,
      contextLabel,
      targetDocId,
      requestedOrderId,
      eligibility,
    });
  };

  const confirmPermanentOrderDelete = async () => {
    if (!deleteDialogState || isConfirmingOrderDelete) return;
    const { targetDocId, requestedOrderId, contextLabel, eligibility } = deleteDialogState;

    if (!eligibility.eligible || deleteDialogState.serverBlockReason) {
      return;
    }

    if (deletingOrderIdsRef.current.has(targetDocId) || deletingOrderIds[targetDocId]) {
      return;
    }

    const currentUser = auth.currentUser;
    if (!currentUser) {
      toast.error("Admin authentication required. Please sign in again.");
      return;
    }

    setIsConfirmingOrderDelete(true);
    deletingOrderIdsRef.current.add(targetDocId);
    setDeletingOrderIds((prev) => ({ ...prev, [targetDocId]: true }));

    try {
      const token = await currentUser.getIdToken();
      const res = await fetch(getApiUrl(`/api/admin/orders/${encodeURIComponent(targetDocId)}`), {
        method: "DELETE",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          firestoreDocId: targetDocId,
          requestedOrderId,
          reason: contextLabel === "agent order" ? "admin_deleted_agent_order" : "admin_deleted_order",
        }),
      });

      const data = await res.json().catch(() => ({}));

      if (res.status === 409 && data?.blocked) {
        const blockMsg =
          data?.error ||
          "This order is protected and cannot be permanently deleted.";
        setDeleteDialogState((prev) =>
          prev ? { ...prev, serverBlockReason: blockMsg } : null
        );
        toast.error(blockMsg);
        return;
      }

      if (!res.ok || !data?.success || !data?.confirmed || !data?.deleted) {
        throw new Error(
          data?.error ||
            `Server rejected deletion (HTTP ${res.status}). Order was not removed.`
        );
      }

      const confirmedKeys = [
        targetDocId,
        requestedOrderId,
        String(data.firestoreDocId || "").trim(),
        String(data.orderId || "").trim(),
        String(data.agentOrderDocId || "").trim(),
        String(deleteDialogState.order?.paymentReference || "").trim(),
        String(deleteDialogState.order?.paystackReference || "").trim(),
      ].filter(Boolean);
      for (const k of confirmedKeys) {
        recentlyDeletedOrArchivedIdsRef.current.add(k);
      }

      // Update local UI strictly AFTER confirmed database deletion
      setRawAllOrders((prev) => {
        const next = prev.filter(
          (item) =>
            !confirmedKeys.includes(String(item?.firestoreDocId || "").trim()) &&
            !confirmedKeys.includes(String(item?.id || "").trim())
        );
        rawOrdersRef.current = next;
        return next;
      });
      setOrders((prev) =>
        prev.filter(
          (item) =>
            !confirmedKeys.includes(String(item?.firestoreDocId || "").trim()) &&
            !confirmedKeys.includes(String(item?.id || "").trim())
        )
      );

      setDeleteDialogState(null);
      if (data.action === "already_deleted") {
        toast.success("Order was already permanently deleted.");
      } else {
        toast.success("Order permanently deleted.");
      }
    } catch (error: any) {
      toast.error(
        `Delete failed: ${error?.message || "Could not permanently delete order. Please try again."}`
      );
    } finally {
      setIsConfirmingOrderDelete(false);
      deletingOrderIdsRef.current.delete(targetDocId);
      setDeletingOrderIds((prev) => {
        const next = { ...prev };
        delete next[targetDocId];
        return next;
      });
    }
  };

  const handleDeleteAgentOrder = (orderOrId: any) => handleDeleteOrder(orderOrId, "agent order");

  const handleRelockStore = async (userId: string, orderId?: string) => {
    if (orderId && updatingOrderIds[orderId]) return;
    if (orderId) {
      setUpdatingOrderIds((prev) => ({ ...prev, [orderId]: true }));
    }
    try {
      if (orderId) {
        await persistOrderStatusViaBackend(orderId, "declined", undefined, {
          agentUnlockAction: "relock",
        });
      } else {
        await updateDoc(doc(db, "users", userId), { isAgent: false });
      }
      if (userId) {
        setUsers((prev) =>
          prev.map((u: any) =>
            u.id === userId || u.uid === userId ? { ...u, isAgent: false } : u
          )
        );
      }
      toast.success("Agent store relocked successfully! 👑");
    } catch (e: any) {
      toast.error(`Update failed: ${e.message}`);
    } finally {
      if (orderId) {
        setUpdatingOrderIds((prev) => ({ ...prev, [orderId]: false }));
      }
    }
  };

  const handleUnlockStore = async (userId: string, orderId?: string, currentStatus?: string) => {
    if (orderId && updatingOrderIds[orderId]) return;
    const isReopen = String(currentStatus || "").toLowerCase() === "declined";
    const isRetryUnlock = String(currentStatus || "").toLowerCase() === "delivered";
    const confirmed = window.confirm(
      isReopen
        ? "Reopen this customer's Agent Store and mark the order delivered?"
        : isRetryUnlock
          ? "Activate Agent Access for this customer now? This ensures their user profile exists and sets isAgent to true."
          : "Manually unlock Agent Access for this customer? This marks the order as delivered and activates their Agent Store even if payment is not complete."
    );
    if (!confirmed) return;

    if (orderId) {
      setUpdatingOrderIds((prev) => ({ ...prev, [orderId]: true }));
    }
    try {
      if (orderId) {
        await persistOrderStatusViaBackend(orderId, "delivered", undefined, {
          agentUnlockAction: "grant",
        });
      } else {
        await updateDoc(doc(db, "users", userId), { isAgent: true });
      }
      if (userId) {
        setUsers((prev) => {
          const exists = prev.some((u: any) => u.id === userId || u.uid === userId);
          if (exists) {
            return prev.map((u: any) =>
              u.id === userId || u.uid === userId ? { ...u, isAgent: true } : u
            );
          }
          return [...prev, { id: userId, uid: userId, isAgent: true }];
        });
      }
      toast.success(
        isReopen
          ? "Agent store reopened successfully! 👑"
          : "Agent Access unlocked manually! 👑"
      );
    } catch (e: any) {
      toast.error(`Update failed: ${e.message}`);
    } finally {
      if (orderId) {
        setUpdatingOrderIds((prev) => ({ ...prev, [orderId]: false }));
      }
    }
  };

  const handleUpdateBalance = async (userId: string, newBalance: number) => {
    if (isNaN(newBalance) || newBalance < 0) {
      toast.error("Please enter a valid positive number for wallet balance!");
      return;
    }
    try {
      await updateDoc(doc(db, "users", userId), { walletBalance: newBalance });
      toast.success("Wallet balance updated successfully! 🪙");
      setEditingBalanceUserId(null);
    } catch (e: any) {
      toast.error(`Update failed: ${e.message}`);
    }
  };

  const handleToggleAgentStatus = async (userId: string, currentIsAgent: boolean) => {
    try {
      await updateDoc(doc(db, "users", userId), { isAgent: !currentIsAgent });
      toast.success(`Agent status ${!currentIsAgent ? "enabled" : "disabled"} successfully! 👑`);
    } catch (e: any) {
      toast.error(`Toggle agent failed: ${e.message}`);
    }
  };

  const handleApproveStream = async (orderId: string) => {
    try {
      await updateDoc(doc(db, "orders", orderId), {
        streamStatus: "approved",
        status: "approved",
      });
      toast.success("Royal System: Stream Approved! 👑");
    } catch (e) {
      toast.error("Failed to approve stream");
    }
  };

  const handleRejectStream = async (orderId: string) => {
    try {
      await updateDoc(doc(db, "orders", orderId), {
        streamStatus: "rejected",
        status: "failed",
      });
      toast.error("Royal System: Stream Rejected.");
    } catch (e) {
      toast.error("Failed to reject stream");
    }
  };

  const handleRelockStream = async (orderId: string) => {
    try {
      await updateDoc(doc(db, "orders", orderId), {
        streamStatus: "pending",
        status: "pending",
      });
      toast.info("Royal System: Stream Re-locked. 👑");
    } catch (e) {
      toast.error("Failed to lock stream");
    }
  };

  const renderPaymentMethodBadge = (paymentMethod?: string, paymentProvider?: string) => {
    const provider = String(paymentProvider || "").toLowerCase().trim();
    const method = String(paymentMethod || "").toLowerCase().trim();
    const isMoolre = provider === "moolre" || method.includes("moolre");
    const isPaystack = provider === "paystack" || method.includes("paystack");

    if (isMoolre) {
      return (
        <Badge
          variant="outline"
          className="w-fit bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-900/20 dark:text-emerald-400 dark:border-emerald-800/60 font-bold text-[9px] uppercase tracking-wider"
        >
          Moolre MoMo
        </Badge>
      );
    }
    if (isPaystack) {
      return (
        <Badge
          variant="outline"
          className="w-fit bg-indigo-50 text-indigo-700 border-indigo-200 dark:bg-indigo-900/20 dark:text-indigo-300 dark:border-indigo-800/60 font-bold text-[9px] uppercase tracking-wider"
        >
          Paystack
        </Badge>
      );
    }
    if (!paymentMethod && !paymentProvider) return null;
    return (
      <Badge
        variant="outline"
        className="w-fit bg-slate-50 text-slate-600 border-slate-200 dark:bg-slate-800/40 dark:text-slate-300 dark:border-slate-700 font-bold text-[9px] uppercase tracking-wider"
      >
        {paymentMethod || paymentProvider}
      </Badge>
    );
  };

  const renderPaymentVerificationDetails = (record: any) => {
    if (!record || record.type === "stream") return null;
    const statusLower = String(record.status || "").toLowerCase().trim();
    if (statusLower === "delivered" || statusLower === "completed") return null;
    const gate: PaymentGateResult = evaluateOrderPaymentGate(record, { orderId: record.id });
    if (gate.allowed) return null;
    const isUnderpaid = gate.badge === "UNDERPAID" || gate.badge === "REQUIRES REVIEW";
    return (
      <div className="flex flex-col gap-0.5 mt-0.5">
        <Badge
          variant="outline"
          title={gate.reason}
          className={`w-fit font-black text-[9px] uppercase ${
            isUnderpaid
              ? "bg-red-50 text-red-700 border-red-300 dark:bg-red-900/30 dark:text-red-300 dark:border-red-700/60"
              : "bg-amber-50 text-amber-700 border-amber-300 dark:bg-amber-900/20 dark:text-amber-300 dark:border-amber-700/60"
          }`}
        >
          {gate.badge}
        </Badge>
        {(gate.expectedAmount !== null || gate.paidAmount !== null) && (
          <span className="text-[9px] font-mono text-slate-600 dark:text-slate-300">
            Exp: GHS {gate.expectedAmount !== null ? gate.expectedAmount.toFixed(2) : "—"}
            {gate.paidAmount !== null ? ` • Paid: GHS ${gate.paidAmount.toFixed(2)}` : ""}
          </span>
        )}
      </div>
    );
  };

  const getStatusBadge = (status: string, paymentStatus?: string, fulfillmentStatus?: string) => {
    const s = (status || "").toLowerCase().trim();
    const ps = (paymentStatus || "").toLowerCase().trim();
    const fs = (fulfillmentStatus || "").toLowerCase().trim();

    const effectiveFulfillment =
      (s === "delivered" || fs === "delivered") ? "delivered" :
      (s === "completed" || fs === "completed") ? "completed" :
      (s === "processing" || fs === "processing") ? "processing" :
      (s === "accepted" || fs === "accepted") ? "accepted" :
      (s === "declined" || fs === "declined") ? "declined" :
      (s === "cancelled" || fs === "cancelled") ? "cancelled" :
      (s === "failed" || fs === "failed") ? "failed" :
      "";

    if (effectiveFulfillment === "delivered") {
      return (
        <Badge
          variant="outline"
          className="bg-green-50 text-green-700 border-green-200 dark:bg-green-900/20 dark:text-green-400 dark:border-green-900/50 font-bold"
        >
          DELIVERED ✅
        </Badge>
      );
    }
    if (effectiveFulfillment === "completed") {
      return (
        <Badge
          variant="outline"
          className="bg-purple-50 text-purple-700 border-purple-200 dark:bg-purple-900/20 dark:text-purple-400 dark:border-purple-900/50 font-black tracking-widest"
        >
          COMPLETED ✅
        </Badge>
      );
    }
    if (effectiveFulfillment === "processing") {
      return (
        <Badge
          variant="outline"
          className="bg-blue-50 text-blue-700 border-blue-200 font-black dark:bg-blue-900/20 dark:text-blue-400 dark:border-blue-900/50"
        >
          PROCESSING ⚡
        </Badge>
      );
    }
    if (effectiveFulfillment === "accepted") {
      return (
        <Badge
          variant="outline"
          className="bg-indigo-50 text-indigo-700 border-indigo-200 font-bold dark:bg-indigo-900/20 dark:text-indigo-400 dark:border-indigo-900/50"
        >
          ACCEPTED ✅
        </Badge>
      );
    }
    if (effectiveFulfillment === "declined") {
      return (
        <Badge
          variant="outline"
          className="bg-red-50 text-red-700 border-red-200 font-black dark:bg-red-900/20 dark:text-red-400 dark:border-red-900/50"
        >
          DECLINED ❌
        </Badge>
      );
    }
    if (effectiveFulfillment === "cancelled") {
      return (
        <Badge
          variant="outline"
          className="bg-red-50 text-red-700 border-red-200 font-bold dark:bg-red-900/20 dark:text-red-400 dark:border-red-900/50"
        >
          CANCELLED ❌
        </Badge>
      );
    }
    if (effectiveFulfillment === "failed") {
      return (
        <Badge
          variant="outline"
          className="bg-red-50 text-red-700 border-red-200 font-bold dark:bg-red-900/20 dark:text-red-400 dark:border-red-900/50"
        >
          FAILED ❌
        </Badge>
      );
    }

    // Incorrect / mismatched payment amount quarantined for manual review
    if (s === "requires_review" || ps === "requires_review" || fs === "requires_review") {
      return (
        <Badge
          variant="outline"
          className="bg-red-50 text-red-700 border-red-300 font-black dark:bg-red-900/30 dark:text-red-300 dark:border-red-700/60"
        >
          REQUIRES REVIEW ⚠️
        </Badge>
      );
    }

    // Paid / successful awaiting fulfillment
    if (s === "paid" || s === "success" || s === "successful" || ps === "success" || ps === "paid") {
      return (
        <Badge
          variant="outline"
          className="bg-emerald-50 text-emerald-700 border-emerald-300 font-black dark:bg-emerald-900/30 dark:text-emerald-400 dark:border-emerald-800"
        >
          SUCCESSFUL ✅
        </Badge>
      );
    }

    switch (s) {
      case "unpaid":
      case "pending_payment":
      case "checkout_unpaid":
        return (
          <Badge
            variant="outline"
            className="bg-red-50 text-red-700 border-red-200 font-bold dark:bg-red-900/20 dark:text-red-400 dark:border-red-900/50"
          >
            UNPAID
          </Badge>
        );
      case "pending":
        return (
          <Badge
            variant="outline"
            className="bg-yellow-50 text-yellow-700 border-yellow-200 dark:bg-yellow-900/20 dark:text-yellow-400 dark:border-yellow-900/50"
          >
            PENDING
          </Badge>
        );
      case "pending_verification":
        return (
          <Badge
            variant="outline"
            className="bg-amber-100 text-amber-800 border-amber-300 font-black dark:bg-amber-900/30 dark:text-amber-300 dark:border-amber-800"
          >
            PENDING VERIFICATION
          </Badge>
        );
      case "approved":
        return (
          <Badge
            variant="outline"
            className="bg-green-50 text-green-700 border-green-200 font-black dark:bg-green-900/20 dark:text-green-400 dark:border-green-900/50"
          >
            APPROVED
          </Badge>
        );
      case "accepted":
        return (
          <Badge
            variant="outline"
            className="bg-indigo-50 text-indigo-700 border-indigo-200 font-bold dark:bg-indigo-900/20 dark:text-indigo-400 dark:border-indigo-900/50"
          >
            ACCEPTED
          </Badge>
        );
      case "processing":
        return (
          <Badge
            variant="outline"
            className="bg-blue-50 text-blue-700 border-blue-200 font-black dark:bg-blue-900/20 dark:text-blue-400 dark:border-blue-900/50"
          >
            PROCESSING
          </Badge>
        );
      case "delivered":
        return (
          <Badge
            variant="outline"
            className="bg-green-50 text-green-700 border-green-200 dark:bg-green-900/20 dark:text-green-400 dark:border-green-900/50"
          >
            DELIVERED
          </Badge>
        );
      case "failed":
        return (
          <Badge
            variant="outline"
            className="bg-red-50 text-red-700 border-red-200 font-bold dark:bg-red-900/20 dark:text-red-400 dark:border-red-900/50"
          >
            FAILED
          </Badge>
        );
      case "completed":
        return (
          <Badge
            variant="outline"
            className="bg-purple-50 text-purple-700 border-purple-200 dark:bg-purple-900/20 dark:text-purple-400 dark:border-purple-900/50 font-black tracking-widest"
          >
            COMPLETED
          </Badge>
        );
      case "declined":
        return (
          <Badge
            variant="outline"
            className="bg-red-50 text-red-700 border-red-200 font-bold dark:bg-red-900/20 dark:text-red-400 dark:border-red-900/50"
          >
            DECLINED
          </Badge>
        );
      case "abandoned":
        return (
          <Badge
            variant="outline"
            className="bg-slate-100 text-slate-700 border-slate-200 font-bold dark:bg-slate-800 dark:text-slate-300"
          >
            ABANDONED
          </Badge>
        );
      case "cancelled":
        return (
          <Badge
            variant="outline"
            className="bg-slate-100 text-slate-700 border-slate-200 font-bold dark:bg-slate-800 dark:text-slate-300"
          >
            CANCELLED
          </Badge>
        );
      default:
        return (
          <Badge
            variant="outline"
            className="dark:border-slate-800 dark:text-slate-400"
          >
            {(status || "UNKNOWN").toUpperCase()}
          </Badge>
        );
    }
  };

  const handleMarkSeenProfitRequest = async (requestId: string) => {
    try {
      const requestDoc = profitRequests.find((r) => r.id === requestId);
      if (!requestDoc) return;

      const agentRef = doc(db, "agents", requestDoc.agent_id);
      const agentDoc = await getDoc(agentRef);
      if (agentDoc.exists()) {
        const currentProfit = agentDoc.data().profit_balance || 0;
        await updateDoc(agentRef, {
          profit_balance: currentProfit - Number(requestDoc.withdrawal_amount),
        });
      }

      await updateDoc(doc(db, "profit_requests", requestId), {
        status: "seen",
      });
      toast.success(
        "Withdrawal request marked as SEEN and balance updated! 👑",
      );
    } catch (err: any) {
      toast.error(`Operation failed: ${err.message}`);
    }
  };

  const handleUpdateComplaintStatus = async (
    complaintId: string,
    newStatus: "open" | "in_progress" | "resolved",
  ) => {
    try {
      let updatedViaBackend = false;
      if (auth.currentUser) {
        try {
          const token = await auth.currentUser.getIdToken();
          const res = await fetch(getApiUrl(`/api/admin/support/tickets/${encodeURIComponent(complaintId)}`), {
            method: "PATCH",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ status: newStatus }),
          });
          if (res.ok) updatedViaBackend = true;
        } catch {}
      }
      if (!updatedViaBackend) {
        await updateDoc(doc(db, "complaints", complaintId), {
          status: newStatus,
          updatedAt: serverTimestamp(),
          ...(newStatus === "resolved" ? { resolvedAt: serverTimestamp() } : {}),
        });
      }
      setComplaints((prev) =>
        prev.map((c) => (c.id === complaintId ? { ...c, status: newStatus } : c))
      );
      toast.success(
        newStatus === "resolved"
          ? "Support ticket marked as RESOLVED! 👑"
          : newStatus === "in_progress"
            ? "Support ticket marked as IN PROGRESS"
            : "Support ticket reopened"
      );
    } catch (error: any) {
      toast.error(`Update failed: ${error.message}`);
    }
  };

  const handleResolveComplaint = async (complaintId: string) => {
    return handleUpdateComplaintStatus(complaintId, "resolved");
  };

  const handleRefreshComplaints = async () => {
    if (!auth.currentUser) return;
    setIsRefreshingComplaints(true);
    try {
      const token = await auth.currentUser.getIdToken();
      const res = await fetch(getApiUrl("/api/admin/support/tickets"), {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success && Array.isArray(data.tickets)) {
        setComplaints(data.tickets);
        toast.success("Support tickets refreshed");
      }
    } catch (err: any) {
      toast.error(err?.message || "Failed to refresh tickets");
    } finally {
      setIsRefreshingComplaints(false);
    }
  };

  const handleDeleteComplaint = async (complaintId: string) => {
    try {
      await deleteDoc(doc(db, "complaints", complaintId));
      toast.success("Message cleared! 👑");
    } catch (error: any) {
      toast.error(`Clear failed: ${error.message}`);
    }
  };

  const handleUpdateAnnouncement = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await updateDoc(doc(db, "settings", "announcement"), announcement);
      notifyAdminCacheInvalidation('settings');
      toast.success("Announcement updated! 👑");
    } catch (error: any) {
      toast.error(`Failed: ${error.message}`);
    }
  };

  const handleToggleRcStock = async (newOutOfStockState: boolean) => {
    setIsUpdatingRcStock(true);
    try {
      await setDoc(doc(db, "settings", "results_checker"), {
        inStock: !newOutOfStockState,
        isOutOfStock: newOutOfStockState,
        outOfStock: newOutOfStockState,
      }, { merge: true });
      await setDoc(doc(db, "service_status", "checkers"), {
        serviceId: "checkers",
        serviceName: "Checkers",
        status: newOutOfStockState ? "out_of_stock" : "in_stock",
        updatedAt: serverTimestamp(),
        updatedBy: auth.currentUser?.email || "admin",
      }, { merge: true });
      setRcOutOfStock(newOutOfStockState);
      notifyAdminCacheInvalidation('settings');
      toast.success(newOutOfStockState ? "Results Checker marked as OUT OF STOCK 🚫" : "Results Checker marked as IN STOCK ✅");
    } catch (error: any) {
      toast.error(`Failed to update stock status: ${error.message}`);
    } finally {
      setIsUpdatingRcStock(false);
    }
  };

  const handleUpdatePricePerChecker = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsUpdatingPrice(true);
    try {
      await setDoc(doc(db, "settings", "results_checker"), {
        pricePerChecker: Number(pricePerChecker),
        inStock: !rcOutOfStock,
        isOutOfStock: rcOutOfStock,
        outOfStock: rcOutOfStock,
      }, { merge: true });
      notifyAdminCacheInvalidation('settings');
      toast.success("Results Checker settings updated ✅");
    } catch (error: any) {
      toast.error(`Failed to update price: ${error.message}`);
    } finally {
      setIsUpdatingPrice(false);
    }
  };

  // Customers tab statistics and filtering (consolidating all registered users, Google accounts, and orders)
  const allCustomers = React.useMemo(() => {
    const userMap = new Map<string, any>();
    const emailIndex = new Map<string, string>(); // normalized email -> userMap key
    const uidIndex = new Map<string, string>();   // uid -> userMap key

    const registerOrMerge = (candidate: {
      uid?: string;
      id?: string;
      email?: string;
      gmail?: string;
      fullName?: string;
      displayName?: string;
      username?: string;
      phoneNumber?: string;
      photoURL?: string;
      authProvider?: string;
      providerId?: string;
      createdAt?: any;
      lastLoginAt?: any;
      lastSignInTime?: any;
      updatedAt?: any;
      walletBalance?: number;
      role?: string;
      isAgent?: boolean;
    }) => {
      const rawEmail = (candidate.email || candidate.gmail || "").trim();
      const cleanEmail = rawEmail.toLowerCase();
      const isGmail = cleanEmail.includes("@gmail.com");
      const uid = (candidate.uid || candidate.id || "").trim();

      if (!cleanEmail && !uid) return;

      // Check if candidate already has an established record
      let existingKey: string | undefined;
      if (cleanEmail && emailIndex.has(cleanEmail)) {
        existingKey = emailIndex.get(cleanEmail);
      } else if (uid && uidIndex.has(uid)) {
        existingKey = uidIndex.get(uid);
      }

      const primaryKey = existingKey || cleanEmail || uid;
      const existing = existingKey ? userMap.get(existingKey) : null;

      const derivedFullName = candidate.fullName || candidate.displayName || existing?.fullName || (cleanEmail ? cleanEmail.split("@")[0] : "Customer");
      const derivedUsername = candidate.username || existing?.username || (cleanEmail ? cleanEmail.split("@")[0].toLowerCase().replace(/\s+/g, "_") : "customer");
      const photoURL = candidate.photoURL || existing?.photoURL || "";
      const phoneNumber = candidate.phoneNumber || existing?.phoneNumber || "";

      let authProvider = candidate.authProvider || existing?.authProvider || "";
      if (!authProvider) {
        if (candidate.providerId?.toLowerCase().includes("google") || isGmail) {
          authProvider = "Google";
        } else if (candidate.providerId?.toLowerCase().includes("password")) {
          authProvider = "Email/Password";
        } else {
          authProvider = isGmail ? "Google" : "Email/Password";
        }
      } else if (authProvider.toLowerCase().includes("google") || isGmail) {
        authProvider = "Google";
      }

      const merged = {
        ...existing,
        ...candidate,
        id: existing?.id || uid || primaryKey,
        uid: existing?.uid || uid || primaryKey,
        email: cleanEmail || existing?.email || "",
        gmail: isGmail ? (cleanEmail || existing?.email) : (existing?.gmail || ""),
        fullName: derivedFullName,
        displayName: derivedFullName,
        username: derivedUsername,
        photoURL,
        phoneNumber,
        authProvider,
        createdAt: existing?.createdAt || candidate.createdAt || null,
        lastLoginAt: candidate.lastLoginAt || candidate.lastSignInTime || existing?.lastLoginAt || candidate.createdAt || null,
        lastSignInTime: candidate.lastSignInTime || candidate.lastLoginAt || existing?.lastSignInTime || candidate.createdAt || null,
        walletBalance: typeof candidate.walletBalance === "number" ? candidate.walletBalance : (existing?.walletBalance || 0),
        role: candidate.role || existing?.role || "user",
        isAgent: candidate.isAgent !== undefined ? !!candidate.isAgent : (!!existing?.isAgent),
      };

      userMap.set(primaryKey, merged);
      if (cleanEmail) emailIndex.set(cleanEmail, primaryKey);
      if (uid) uidIndex.set(uid, primaryKey);
    };

    // 1. Process all registered users from Firestore users collection
    users.forEach((u: any) => {
      registerOrMerge({
        ...u,
        uid: u.uid || u.id,
        id: u.id || u.uid,
        email: u.email || u.gmail,
        fullName: u.fullName || u.displayName,
        phoneNumber: u.phoneNumber || u.phone,
        walletBalance: Number(u.walletBalance) || 0,
        role: u.role || "user",
        isAgent: !!u.isAgent,
      });
    });

    // 2. Process all orders (from rawAllOrders and orders collection)
    const combinedOrders = [...rawAllOrders, ...orders];
    combinedOrders.forEach((o: any) => {
      const orderEmail = (o.email || o.userEmail || o.customerEmail || o.customerGmail || o.gmail || o.buyerEmail || o.paystackEmail || o.customerDetails?.email || "").trim();
      const orderUserId = (o.userId || o.uid || "").trim();
      if (!orderEmail && !orderUserId) return;

      registerOrMerge({
        uid: orderUserId,
        id: orderUserId,
        email: orderEmail,
        fullName: o.customerName || o.recipientUsername || o.name || (orderEmail ? orderEmail.split("@")[0] : "Customer"),
        phoneNumber: o.recipientPhone || o.customerPhone || o.phone || "",
        authProvider: orderEmail.toLowerCase().includes("@gmail.com") ? "Google" : "Order Guest",
        createdAt: o.createdAt || null,
        lastLoginAt: o.createdAt || null,
      });
    });

    // 3. Process all agents
    agents.forEach((a: any) => {
      const agentEmail = (a.ownerEmail || a.email || a.userEmail || a.agentEmail || "").trim();
      const agentUserId = (a.userId || a.ownerId || a.id || "").trim();
      if (!agentEmail && !agentUserId) return;

      registerOrMerge({
        uid: agentUserId,
        id: agentUserId,
        email: agentEmail,
        fullName: a.agent_name || a.agentName || a.name || a.ownerName || "Agent Store Owner",
        phoneNumber: a.phone || a.phoneNumber || "",
        isAgent: true,
        role: "agent",
        createdAt: a.createdAt || null,
      });
    });

    // 4. Process all complaints
    complaints.forEach((c: any) => {
      const cEmail = (c.userEmail || c.email || c.gmail || "").trim();
      const cUid = (c.userId || "").trim();
      if (!cEmail && !cUid) return;
      registerOrMerge({
        uid: cUid,
        email: cEmail,
        fullName: c.userName || c.fullName,
        createdAt: c.createdAt || null,
      });
    });

    // 5. Process all messages
    messages.forEach((m: any) => {
      const mEmail = (m.userEmail || m.email || m.gmail || "").trim();
      const mUid = (m.userId || "").trim();
      if (!mEmail && !mUid) return;
      registerOrMerge({
        uid: mUid,
        email: mEmail,
        fullName: m.userName || m.fullName,
        createdAt: m.createdAt || null,
      });
    });

    // 6. Process profit requests
    profitRequests.forEach((p: any) => {
      const pEmail = (p.email || p.userEmail || "").trim();
      const pUid = (p.agent_id || p.userId || "").trim();
      if (!pEmail && !pUid) return;
      registerOrMerge({
        uid: pUid,
        email: pEmail,
        fullName: p.agent_name || p.momo_name,
        createdAt: p.created_at || null,
      });
    });

    return Array.from(userMap.values());
  }, [users, rawAllOrders, orders, agents, complaints, messages, profitRequests]);

  // Precomputed O(N) stats for orders and customers
  const dashboardStats = React.useMemo(() => {
    let directCount = 0;
    let agentCount = 0;
    let freeDataCount = 0;
    let airtimeCount = 0;
    let completedCount = 0;
    let directPendingBadge = 0;
    let agentPendingBadge = 0;

    const pendingSet = new Set(["paid", "processing", "success", "pending", "accepted", "pending_verification"]);
    const paidSet = new Set(["paid", "completed", "success", "delivered"]);

    const countByUid = new Map<string, { count: number; totalSpent: number }>();
    const countByEmail = new Map<string, { count: number; totalSpent: number }>();

    for (const o of orders) {
      const s = String(o.status || "").toLowerCase();
      const isAirtime = !!(o.serviceType === 'airtime' || o.category === 'Airtime' || (o.bundle && String(o.bundle).toLowerCase().includes('airtime')));
      const isAgentSide = !!(o.agent_id || o.agentId || o.isAgentOrder || o.bundle === "AGENT ACCESS UNLOCK" || o.serviceType === "agent_unlock");
      const isFreeData = !!(o.isFreeDataWin || o.serviceType === "Free Data Win" || o.network === "Free Data");

      if (isAirtime) airtimeCount++;
      if (isAgentSide) agentCount++;
      else if (isFreeData) freeDataCount++;
      else if (!isAirtime) directCount++;

      if (paidSet.has(s)) completedCount++;
      if (pendingSet.has(s)) {
        if (isAgentSide) agentPendingBadge++;
        else directPendingBadge++;
      }

      const amt = paidSet.has(s) ? (Number(o.amount) || Number(o.amountSent) || 0) : 0;
      const oUid = String(o.userId || "").trim();
      const oEmail = String(o.email || "").trim().toLowerCase();

      if (oUid) {
        const cur = countByUid.get(oUid) || { count: 0, totalSpent: 0 };
        cur.count += 1;
        cur.totalSpent += amt;
        countByUid.set(oUid, cur);
      }
      if (oEmail) {
        const cur = countByEmail.get(oEmail) || { count: 0, totalSpent: 0 };
        cur.count += 1;
        cur.totalSpent += amt;
        countByEmail.set(oEmail, cur);
      }
    }

    let googleCustomers = 0;
    let totalAgentsCount = 0;
    let totalWallet = 0;
    for (const u of users) {
      // unused loop replaced below by allCustomers
    }
    void totalAgentsCount;

    for (const u of allCustomers) {
      if (u.authProvider === 'Google' || (u.email && u.email.toLowerCase().includes('@gmail.com'))) {
        googleCustomers++;
      }
      if (u.isAgent) totalAgentsCount++;
      totalWallet += (u.walletBalance || 0);
    }

    return {
      directCount,
      agentCount,
      freeDataCount,
      airtimeCount,
      completedCount,
      directPendingBadge,
      agentPendingBadge,
      googleCustomers,
      totalAgentsCount,
      totalWallet,
      countByUid,
      countByEmail,
    };
  }, [orders, allCustomers, users]);

  const totalRegistered = allCustomers.length;
  const totalGoogleCustomers = dashboardStats.googleCustomers;
  const totalAgents = dashboardStats.totalAgentsCount;
  const totalWalletBalances = dashboardStats.totalWallet;
  const totalCompletedOrders = dashboardStats.completedCount;

  const getCustomerStats = React.useCallback(
    (u: any) => {
      const uid1 = String(u.id || "").trim();
      const uid2 = String(u.uid || "").trim();
      const email = String(u.email || "").trim().toLowerCase();
      return (
        (uid1 && dashboardStats.countByUid.get(uid1)) ||
        (uid2 && dashboardStats.countByUid.get(uid2)) ||
        (email && dashboardStats.countByEmail.get(email)) ||
        { count: 0, totalSpent: 0 }
      );
    },
    [dashboardStats]
  );

  const filteredTrackingOrders = React.useMemo(() => {
    const q = orderSearchQuery.toLowerCase().trim();
    return orders.filter((o) => {
      if (orderSourceFilter === 'airtime' && !(o.serviceType === 'airtime' || o.category === 'Airtime' || (o.bundle && String(o.bundle).toLowerCase().includes('airtime')))) {
        return false;
      }
      if (orderSourceFilter === 'direct' && (o.agent_id || o.agentId || o.isAgentOrder || o.bundle === "AGENT ACCESS UNLOCK" || o.serviceType === "agent_unlock" || o.isFreeDataWin || o.serviceType === "Free Data Win" || o.network === "Free Data" || o.serviceType === "airtime")) {
        return false;
      }
      if (orderSourceFilter === 'agent' && !(o.agent_id || o.agentId || o.isAgentOrder || o.bundle === "AGENT ACCESS UNLOCK" || o.serviceType === "agent_unlock")) {
        return false;
      }
      if (orderSourceFilter === 'freedata' && !(o.isFreeDataWin || o.serviceType === "Free Data Win" || o.network === "Free Data")) {
        return false;
      }
      if (q) {
        const hay = `${o.id || ''} ${o.reference || ''} ${o.customerName || ''} ${o.email || ''} ${o.phone || ''} ${o.bundle || ''} ${o.network || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [orders, orderSourceFilter, orderSearchQuery]);

  const totalOrderPages = Math.max(1, Math.ceil(filteredTrackingOrders.length / ordersPerPage));
  const safeOrderPage = Math.min(orderPage, totalOrderPages);
  const paginatedTrackingOrders = React.useMemo(() => {
    const start = (safeOrderPage - 1) * ordersPerPage;
    return filteredTrackingOrders.slice(start, start + ordersPerPage);
  }, [filteredTrackingOrders, safeOrderPage, ordersPerPage]);

  const filteredUsers = React.useMemo(() => {
    const list = allCustomers.filter((u) => {
      const q = customerSearchQuery.toLowerCase().trim();
      const matchesSearch =
        !q ||
        (u.fullName || "").toLowerCase().includes(q) ||
        (u.displayName || "").toLowerCase().includes(q) ||
        (u.username || "").toLowerCase().includes(q) ||
        (u.email || "").toLowerCase().includes(q) ||
        (u.gmail || "").toLowerCase().includes(q) ||
        (u.phoneNumber || "").toLowerCase().includes(q) ||
        (u.uid || "").toLowerCase().includes(q) ||
        (u.id || "").toLowerCase().includes(q);

      if (!matchesSearch) return false;

      if (customerRoleFilter === "admin" && u.role !== "admin") return false;
      if (customerRoleFilter === "agent" && !u.isAgent) return false;
      if (customerRoleFilter === "user" && (u.role === "admin" || u.isAgent)) return false;

      const userEmailLower = (u.email || u.gmail || "").toLowerCase();
      if (customerProviderFilter === "google" && u.authProvider !== "Google" && !userEmailLower.includes("@gmail.com")) return false;
      if (customerProviderFilter === "password" && u.authProvider !== "Email/Password") return false;
      if (customerProviderFilter === "gmail" && !userEmailLower.includes("@gmail.com")) return false;
      if (customerProviderFilter === "guest" && u.authProvider !== "Order Guest") return false;

      return true;
    });

    list.sort((a, b) => {
      if (customerSortBy === "newest") {
        return getCustomerTimestampMillis(b.createdAt) - getCustomerTimestampMillis(a.createdAt);
      }
      if (customerSortBy === "oldest") {
        return getCustomerTimestampMillis(a.createdAt) - getCustomerTimestampMillis(b.createdAt);
      }
      if (customerSortBy === "lastActive") {
        const timeA = getCustomerTimestampMillis(a.lastLoginAt || a.lastSignInTime || a.createdAt);
        const timeB = getCustomerTimestampMillis(b.lastLoginAt || b.lastSignInTime || b.createdAt);
        return timeB - timeA;
      }
      if (customerSortBy === "balance") {
        return (b.walletBalance || 0) - (a.walletBalance || 0);
      }
      if (customerSortBy === "orders") {
        return getCustomerStats(b).count - getCustomerStats(a).count;
      }
      if (customerSortBy === "name") {
        return (a.fullName || a.email || "").localeCompare(b.fullName || b.email || "");
      }
      return 0;
    });

    return list;
  }, [allCustomers, customerSearchQuery, customerRoleFilter, customerProviderFilter, customerSortBy, getCustomerStats]);

  const totalCustomerPages = Math.max(1, Math.ceil(filteredUsers.length / customersPerPage));
  const safeCustomerPage = Math.min(customerPage, totalCustomerPages);
  const paginatedCustomers = React.useMemo(() => {
    const start = (safeCustomerPage - 1) * customersPerPage;
    return filteredUsers.slice(start, start + customersPerPage);
  }, [filteredUsers, safeCustomerPage, customersPerPage]);

  const handleCopyAllCustomerEmails = () => {
    const validEmails = filteredUsers
      .map((u) => (u.email || u.gmail || "").trim())
      .filter((e) => e && e.includes("@"));
    
    // Deduplicate emails
    const uniqueEmails = Array.from(new Set(validEmails));

    if (uniqueEmails.length === 0) {
      toast.error("No customer emails found in current filtered results.");
      return;
    }

    navigator.clipboard.writeText(uniqueEmails.join(", "));
    toast.success(`Copied ${uniqueEmails.length} customer email(s) to clipboard! 📋`, {
      description: "Comma-separated list ready for support or email announcements.",
    });
  };

  const handleRefreshCustomers = () => {
    setIsRefreshingCustomers(true);
    setTimeout(() => {
      setIsRefreshingCustomers(false);
      toast.success("Customer list refreshed with live Firestore accounts! 👑", {
        description: `Total registered accounts: ${totalRegistered}`,
      });
    }, 500);
  };

  const filteredWholesaleBundles = getCleanAdminBundles(bundles).filter((b) => {
    const matchesCat =
      wholesaleCategoryFilter === "ALL" ||
      b.category === wholesaleCategoryFilter ||
      b.network === wholesaleCategoryFilter;
    const matchesSearch =
      !wholesaleSearch.trim() ||
      b.name.toLowerCase().includes(wholesaleSearch.toLowerCase()) ||
      (b.dataAmount && b.dataAmount.toLowerCase().includes(wholesaleSearch.toLowerCase()));
    return matchesCat && matchesSearch;
  });

  return (
    <div className="container mx-auto px-4 py-8">
      <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-6 mb-12">
        <div>
          <h2 className="text-4xl font-black tracking-tight mb-2">
            ROYAL COMMAND CENTER 👑
          </h2>
          <p className="text-slate-500 font-medium italic">
            Order Fulfillment Dashboard
          </p>
        </div>

        <div className="flex items-center gap-3">
          <Button
            onClick={() => {
              localStorage.setItem('admin_notifier_reset_time', Date.now().toString());
              window.dispatchEvent(new Event('RESET_ADMIN_NOTIFIER'));
              setNotifierCount(0);
              toast.success("Notifier counter reset to zero! 👑");
            }}
            variant="outline"
            className="h-10 px-4 rounded-xl border-amber-400/50 hover:border-amber-500 font-bold text-xs uppercase tracking-wider flex items-center gap-2 shadow-sm cursor-pointer relative"
          >
            <RotateCcw className="w-4 h-4 text-amber-500" />
            Reset Notifier ({notifierCount})
            {notifierCount > 0 && (
              <span className="absolute -top-1.5 -right-1.5 bg-red-600 text-white text-[10px] min-w-[20px] h-5 px-1 flex items-center justify-center rounded-full font-black shadow-lg">
                {notifierCount}
              </span>
            )}
          </Button>
        </div>
      </div>

      <Tabs value={activeAdminTab} onValueChange={setActiveAdminTab} className="space-y-6">
        <div className="overflow-x-auto pb-2 -mx-4 px-4 scrollbar-hide">
          <TabsList className="inline-flex h-auto gap-2 p-1 rounded-xl bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-800 min-w-max">
            <TabsTrigger
              value="tracking"
              className="h-9 px-4 rounded-lg font-black text-[10px] uppercase tracking-widest data-[state=active]:bg-white dark:data-[state=active]:bg-slate-800 data-[state=active]:text-primary data-[state=active]:shadow-sm transition-all focus-visible:ring-0 relative"
            >
              TRACKING 👑
              {dashboardStats.directPendingBadge > 0 && (
                <span className="absolute -top-1.5 -right-1 bg-red-600 text-white text-[8px] w-4.5 h-4.5 flex items-center justify-center rounded-full font-black shadow-lg">
                  {dashboardStats.directPendingBadge}
                </span>
              )}
            </TabsTrigger>
            <TabsTrigger
              value="service_status"
              className="h-9 px-4 rounded-lg font-black text-[10px] uppercase tracking-widest data-[state=active]:bg-emerald-600 data-[state=active]:text-white data-[state=active]:shadow-sm transition-all focus-visible:ring-0 flex items-center gap-1"
            >
              <ShieldCheck className="w-3.5 h-3.5" />
              STATUS ⚙️
            </TabsTrigger>
            <TabsTrigger
              value="bundles"
              className="h-9 px-4 rounded-lg font-black text-[10px] uppercase tracking-widest data-[state=active]:bg-white dark:data-[state=active]:bg-slate-800 data-[state=active]:text-primary data-[state=active]:shadow-sm transition-all focus-visible:ring-0"
            >
              BUNDLES
            </TabsTrigger>
            <TabsTrigger
              value="wholesale"
              className="h-9 px-4 rounded-lg font-black text-[10px] uppercase tracking-widest data-[state=active]:bg-white dark:data-[state=active]:bg-slate-800 data-[state=active]:text-primary data-[state=active]:shadow-sm transition-all focus-visible:ring-0"
            >
              WHOLESALE 🏷️
            </TabsTrigger>
            <TabsTrigger
              value="announcement"
              className="h-9 px-4 rounded-lg font-black text-[10px] uppercase tracking-widest data-[state=active]:bg-white dark:data-[state=active]:bg-slate-800 data-[state=active]:text-primary data-[state=active]:shadow-sm transition-all focus-visible:ring-0"
            >
              NOTIFY
            </TabsTrigger>
            <TabsTrigger
              value="results_checker"
              className="h-9 px-4 rounded-lg font-black text-[10px] uppercase tracking-widest data-[state=active]:bg-white dark:data-[state=active]:bg-slate-800 data-[state=active]:text-primary data-[state=active]:shadow-sm transition-all focus-visible:ring-0"
            >
              RESULTS CHECKER
            </TabsTrigger>
            <TabsTrigger
              value="disable_free_data"
              className="h-9 px-4 rounded-lg font-black text-[10px] uppercase tracking-widest data-[state=active]:bg-[#0B132B] data-[state=active]:text-amber-400 data-[state=active]:shadow-sm transition-all focus-visible:ring-0"
            >
              FREE DATA SETTINGS 🎁
            </TabsTrigger>
            <TabsTrigger
              value="fast_delivery"
              className="h-9 px-4 rounded-lg font-black text-[10px] uppercase tracking-widest data-[state=active]:bg-amber-400 data-[state=active]:text-slate-950 data-[state=active]:shadow-sm transition-all focus-visible:ring-0 flex items-center gap-1.5"
            >
              <Zap className="w-3.5 h-3.5 text-amber-500 fill-amber-500" />
              FAST DELIVERY ⚡
            </TabsTrigger>
            <TabsTrigger
              value="airtime_settings"
              className="h-9 px-4 rounded-lg font-black text-[10px] uppercase tracking-widest data-[state=active]:bg-[#0B132B] data-[state=active]:text-amber-400 data-[state=active]:shadow-sm transition-all focus-visible:ring-0 flex items-center gap-1.5"
            >
              <PhoneCall className="w-3.5 h-3.5 text-amber-400" />
              AIRTIME 📞
            </TabsTrigger>
            <TabsTrigger
              value="users"
              className="h-9 px-4 rounded-lg font-black text-[10px] uppercase tracking-widest data-[state=active]:bg-white dark:data-[state=active]:bg-slate-800 data-[state=active]:text-primary data-[state=active]:shadow-sm transition-all focus-visible:ring-0"
            >
              CUSTOMERS
            </TabsTrigger>
            <TabsTrigger
              value="agents"
              className="h-9 px-4 rounded-lg font-black text-[10px] uppercase tracking-widest data-[state=active]:bg-white dark:data-[state=active]:bg-slate-800 data-[state=active]:text-primary data-[state=active]:shadow-sm transition-all focus-visible:ring-0 relative"
            >
              AGENTS HUB 👑
              {profitRequests.filter((r) => r.status === "pending").length + dashboardStats.agentPendingBadge > 0 && (
                <span className="absolute -top-1.5 -right-1 bg-primary text-secondary text-[8px] w-4.5 h-4.5 flex items-center justify-center rounded-full font-black shadow-lg">
                  {profitRequests.filter((r) => r.status === "pending").length + dashboardStats.agentPendingBadge}
                </span>
              )}
            </TabsTrigger>
            <TabsTrigger
              value="booking_codes"
              className="h-9 px-4 rounded-lg font-black text-[10px] uppercase tracking-widest data-[state=active]:bg-gradient-to-r data-[state=active]:from-amber-400 data-[state=active]:via-yellow-300 data-[state=active]:to-amber-500 data-[state=active]:text-slate-950 data-[state=active]:shadow-sm transition-all focus-visible:ring-0 flex items-center gap-1"
            >
              <DollarSign className="w-3.5 h-3.5" />
              BOOKING CODES $
            </TabsTrigger>
            <TabsTrigger
              value="downloads"
              className="h-9 px-4 rounded-lg font-black text-[10px] uppercase tracking-widest data-[state=active]:bg-gradient-to-r data-[state=active]:from-amber-400 data-[state=active]:via-yellow-300 data-[state=active]:to-amber-500 data-[state=active]:text-slate-950 data-[state=active]:shadow-sm transition-all focus-visible:ring-0 flex items-center gap-1.5"
            >
              <Smartphone className="w-3.5 h-3.5" />
              DOWNLOADS 📱
            </TabsTrigger>
            <TabsTrigger
              value="efootball"
              className="h-9 px-4 rounded-lg font-black text-[10px] uppercase tracking-widest data-[state=active]:bg-gradient-to-r data-[state=active]:from-blue-600 data-[state=active]:to-blue-800 data-[state=active]:text-yellow-400 data-[state=active]:shadow-sm transition-all focus-visible:ring-0 flex items-center gap-1.5"
            >
              <Coins className="w-3.5 h-3.5 text-yellow-400" />
              EFOOTBALL ⚽
            </TabsTrigger>
            <TabsTrigger
              value="branding"
              className="h-9 px-4 rounded-lg font-black text-[10px] uppercase tracking-widest data-[state=active]:bg-gradient-to-r data-[state=active]:from-amber-400 data-[state=active]:via-yellow-300 data-[state=active]:to-amber-500 data-[state=active]:text-slate-950 data-[state=active]:shadow-sm transition-all focus-visible:ring-0"
            >
              LOGO & BRANDING 🎨
            </TabsTrigger>
            <TabsTrigger
              value="complaints"
              className="h-9 px-4 rounded-lg font-black text-[10px] uppercase tracking-widest data-[state=active]:bg-red-600 data-[state=active]:text-white data-[state=active]:shadow-md relative transition-all focus-visible:ring-0"
            >
              ISSUES
              {complaints.filter((c) => c.status === "open" || c.status === "in_progress").length > 0 && (
                <span className="absolute -top-1 -right-1 bg-white text-red-600 text-[8px] w-4 h-4 flex items-center justify-center rounded-full font-black border border-red-600">
                  {complaints.filter((c) => c.status === "open" || c.status === "in_progress").length}
                </span>
              )}
            </TabsTrigger>
            <TabsTrigger
              value="christmas"
              className="h-9 px-4 rounded-lg font-black text-[10px] uppercase tracking-widest data-[state=active]:bg-emerald-700 data-[state=active]:text-amber-300 data-[state=active]:shadow-sm transition-all focus-visible:ring-0 flex items-center gap-1.5"
            >
              <Sparkles className="w-3.5 h-3.5" />
              CHRISTMAS 🎄
            </TabsTrigger>
          </TabsList>
        </div>

        <TabsContent value="tracking" className="mt-0 outline-none">
          <Card className="rounded-3xl border-2 overflow-hidden bg-white dark:bg-slate-950 dark:border-slate-800 shadow-sm">
            <CardHeader className="bg-slate-50 dark:bg-slate-900/50 border-b dark:border-slate-800 p-6">
              <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
                <CardTitle className="text-xl font-black flex items-center gap-2 text-slate-900 dark:text-white">
                  <Trophy className="w-5 h-5 text-primary" />
                  Orders Activity👑
                </CardTitle>
                
                {/* Unified Filter Pills & Search */}
                <div className="flex flex-wrap items-center gap-2">
                  <div className="relative w-full sm:w-56">
                    <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-slate-400" />
                    <Input
                      placeholder="Search ID, phone, email..."
                      value={orderSearchQuery}
                      onChange={(e) => {
                        setOrderSearchQuery(e.target.value);
                        setOrderPage(1);
                      }}
                      className="pl-8 h-8 rounded-xl text-xs bg-white dark:bg-slate-950"
                    />
                  </div>
                  <div className="flex items-center gap-1 bg-slate-100 dark:bg-slate-900 p-1 rounded-xl border dark:border-slate-800">
                    <button
                      type="button"
                      onClick={() => { setOrderSourceFilter('all'); setOrderPage(1); }}
                      className={`px-3 py-1.5 rounded-lg font-black text-[9px] uppercase tracking-wider transition-all cursor-pointer ${
                        orderSourceFilter === 'all'
                          ? 'bg-primary text-secondary shadow-sm'
                          : 'text-slate-500 hover:text-slate-900 dark:hover:text-white'
                      }`}
                    >
                      All ({orders.length})
                    </button>
                    <button
                      type="button"
                      onClick={() => { setOrderSourceFilter('direct'); setOrderPage(1); }}
                      className={`px-3 py-1.5 rounded-lg font-black text-[9px] uppercase tracking-wider transition-all cursor-pointer ${
                        orderSourceFilter === 'direct'
                          ? 'bg-primary text-secondary shadow-sm'
                          : 'text-slate-500 hover:text-slate-900 dark:hover:text-white'
                      }`}
                    >
                      Direct Shop ({dashboardStats.directCount})
                    </button>
                    <button
                      type="button"
                      onClick={() => { setOrderSourceFilter('agent'); setOrderPage(1); }}
                      className={`px-3 py-1.5 rounded-lg font-black text-[9px] uppercase tracking-wider transition-all cursor-pointer ${
                        orderSourceFilter === 'agent'
                          ? 'bg-primary text-secondary shadow-sm'
                          : 'text-slate-500 hover:text-slate-900 dark:hover:text-white'
                      }`}
                    >
                      Agent Stores ({dashboardStats.agentCount})
                    </button>
                    <button
                      type="button"
                      onClick={() => { setOrderSourceFilter('freedata'); setOrderPage(1); }}
                      className={`px-3 py-1.5 rounded-lg font-black text-[9px] uppercase tracking-wider transition-all cursor-pointer ${
                        orderSourceFilter === 'freedata'
                          ? 'bg-amber-500 text-slate-950 shadow-sm'
                          : 'text-slate-500 hover:text-slate-900 dark:hover:text-white'
                      }`}
                    >
                      Free Data Wins ({dashboardStats.freeDataCount})
                    </button>
                    <button
                      type="button"
                      onClick={() => { setOrderSourceFilter('airtime'); setOrderPage(1); }}
                      className={`px-3 py-1.5 rounded-lg font-black text-[9px] uppercase tracking-wider transition-all cursor-pointer ${
                        orderSourceFilter === 'airtime'
                          ? 'bg-amber-400 text-slate-950 shadow-sm'
                          : 'text-slate-500 hover:text-slate-900 dark:hover:text-white'
                      }`}
                    >
                      Airtime ({dashboardStats.airtimeCount})
                    </button>
                  </div>

                  <div className="flex items-center gap-1.5">
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={isPurgingDuplicates}
                      className="h-8 px-3 rounded-xl border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/40 text-amber-800 dark:text-amber-300 hover:bg-amber-100 font-black text-[9px] uppercase tracking-wider shadow-sm flex items-center gap-1.5 transition-all cursor-pointer"
                      title="Remove duplicate orders for FC Mobile Points, Silver & Game Coins"
                      onClick={() => handlePurgeDuplicates(true)}
                    >
                      {isPurgingDuplicates ? (
                        <Loader2 className="w-3 h-3 animate-spin" />
                      ) : (
                        <Trash2 className="w-3 h-3 text-amber-600" />
                      )}
                      Clean FC Mobile/Coins Duplicates 🧹
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={isPurgingDuplicates}
                      className="h-8 px-2.5 rounded-xl border-red-200 dark:border-red-900/50 bg-red-50 dark:bg-red-950/30 text-red-700 dark:text-red-300 hover:bg-red-100 font-black text-[9px] uppercase tracking-wider shadow-sm flex items-center gap-1 transition-all cursor-pointer"
                      title="Scan and delete all duplicate orders across the entire platform"
                      onClick={() => handlePurgeDuplicates(false)}
                    >
                      Purge All Duplicates 🗑️
                    </Button>
                  </div>
                </div>
              </div>
            </CardHeader>
            <CardContent className="p-0 overflow-x-auto">
              <Table>
                <TableHeader className="bg-slate-50 dark:bg-slate-900">
                  <TableRow className="border-b dark:border-slate-800">
                    <TableHead className="font-black text-[10px] uppercase tracking-wider p-4 text-slate-600 dark:text-slate-200">
                      Customer Info
                    </TableHead>
                    <TableHead className="font-black text-[10px] uppercase tracking-wider text-slate-600 dark:text-slate-200">
                      Service Details
                    </TableHead>
                    <TableHead className="font-black text-[10px] uppercase tracking-wider text-slate-600 dark:text-slate-200">
                      Royal Price
                    </TableHead>
                    <TableHead className="font-black text-[10px] uppercase tracking-wider text-slate-600 dark:text-slate-200">
                      Current Status
                    </TableHead>
                    <TableHead className="font-black text-[10px] uppercase tracking-wider text-slate-600 dark:text-slate-200">
                      Control Actions
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filteredTrackingOrders.length === 0 ? (
                    <TableRow>
                      <TableCell
                        colSpan={5}
                        className="h-36 text-center dark:bg-slate-950 p-6"
                      >
                        {ordersQuotaExceeded ? (
                          <div className="max-w-lg mx-auto space-y-2 text-amber-700 dark:text-amber-300">
                            <div className="flex items-center justify-center gap-2 font-black text-sm uppercase">
                              <AlertTriangle className="w-5 h-5 text-amber-500 shrink-0" />
                              Firestore daily read quota exceeded
                            </div>
                            <p className="text-xs font-medium text-amber-800/90 dark:text-amber-200/90 leading-relaxed">
                              Your orders are safe in the database, but today&apos;s free-tier daily read limit has been reached (HTTP 429). Quota resets at midnight Pacific, or you can upgrade the database limit directly in Firebase Console.
                            </p>
                            <a
                              href="https://console.firebase.google.com/project/gen-lang-client-0995971216/firestore/databases/ai-studio-a987bde9-8b24-4701-9f29-ec4c734ab001/data?openUpgradeDialog=true"
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex items-center gap-1.5 text-xs font-black underline hover:opacity-80"
                            >
                              Open Firebase Quota &amp; Upgrade <ExternalLink className="w-3.5 h-3.5" />
                            </a>
                          </div>
                        ) : ordersLoadError ? (
                          <div className="max-w-lg mx-auto space-y-1 text-red-600 dark:text-red-400">
                            <p className="font-black text-sm uppercase">Could not load orders</p>
                            <p className="text-xs font-medium opacity-90">{ordersLoadError}</p>
                          </div>
                        ) : (
                          <span className="text-slate-400 font-bold">
                            No matching paid orders found. Successfully paid orders will appear here in real time 👑
                          </span>
                        )}
                      </TableCell>
                    </TableRow>
                  ) : (
                    paginatedTrackingOrders.map((order) => (
                        <TableRow
                          key={order.id}
                          className="hover:bg-primary/5 transition-colors group dark:border-slate-800"
                        >
                          <TableCell className="p-4">
                            <div className="flex flex-col min-w-[150px]">
                              <div className="flex items-center gap-2 flex-wrap">
                                <span className="font-bold text-slate-900 dark:text-slate-100 leading-tight">
                                  {order.customerName || "Royal Customer"}
                                </span>
                                {(order.source === "ussd" || order.channel === "USSD") && (
                                  <Badge className="bg-blue-600 hover:bg-blue-700 text-white font-black text-[8px] uppercase px-1.5 py-0.5 rounded-md leading-none h-4">
                                    📱 USSD
                                  </Badge>
                                )}
                                {(order.agent_id || order.agentId) && (
                                  <Badge className="bg-amber-500 hover:bg-amber-600 text-white font-black text-[8px] uppercase px-1.5 py-0.5 rounded-md leading-none h-4">
                                    Agent Store
                                  </Badge>
                                )}
                                {(order.isFreeDataWin || order.serviceType === "Free Data Win" || order.network === "Free Data") && (
                                  <Badge className="bg-emerald-500 hover:bg-emerald-600 text-slate-950 font-black text-[8px] uppercase px-1.5 py-0.5 rounded-md leading-none h-4">
                                    Free Data Win 🎁
                                  </Badge>
                                )}
                              </div>
                              <div className="flex items-center gap-1.5 mt-1">
                                <span className="text-[10px] text-slate-500 dark:text-slate-400 font-mono font-bold tracking-tight truncate max-w-[180px]" title={order.email}>
                                  {order.email || "No email"}
                                </span>
                                {order.email && (
                                  <Button
                                    size="sm"
                                    variant="ghost"
                                    title="Copy Customer Email"
                                    className="h-5 w-5 p-0 hover:bg-slate-200 dark:hover:bg-slate-800 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 rounded cursor-pointer"
                                    onClick={() => {
                                      navigator.clipboard.writeText(order.email);
                                      toast.success(`Copied Email: ${order.email} 👑`);
                                    }}
                                  >
                                    <Copy className="w-3 h-3" />
                                  </Button>
                                )}
                              </div>
                              {(order.agentName || order.agent_name) && (
                                <span className="text-[9px] text-amber-600 dark:text-amber-500 font-black mt-1 uppercase tracking-tighter">
                                  Agent: {order.agentName || order.agent_name}
                                </span>
                              )}
                            </div>
                          </TableCell>
                          <TableCell>
                            <div className="flex flex-col gap-1">
                              {order.type === "stream" ? (
                                <>
                                  <Badge
                                    className={`w-fit mb-1 ${order.streamType === "live" ? "bg-purple-500" : "bg-pink-500"} text-white font-black text-[10px] px-2`}
                                  >
                                    STREAM:{" "}
                                    {order.streamType === "live"
                                      ? "LIVE ACCESS"
                                      : "ONE-TIME"}
                                  </Badge>
                                  <span className="text-xs font-bold text-slate-500 dark:text-slate-400">
                                    Status:{" "}
                                    <span className="uppercase text-primary">
                                      {order.streamStatus || "unknown"}
                                    </span>
                                  </span>
                                </>
                              ) : (
                                <>
                                  <Badge className="w-fit mb-1 bg-secondary text-white font-black text-[10px] px-2">
                                    {order.network}
                                  </Badge>
                                  <div className="flex flex-col gap-1">
                                    <div className="flex items-center gap-2">
                                      <span className="font-mono text-sm font-black text-primary bg-primary/10 px-2 py-0.5 rounded-md w-fit dark:bg-primary/20">
                                        {order.phone || "NO PHONE"}
                                      </span>
                                      {order.phone && (
                                        <Button
                                          size="sm"
                                          variant="outline"
                                          className="h-6 w-16 p-0 text-[9px] font-black uppercase text-slate-500 dark:text-slate-400 rounded-md border dark:border-slate-800 text-center shadow-sm hover:bg-primary/10 hover:text-primary transition-all cursor-pointer"
                                          onClick={() => {
                                            navigator.clipboard.writeText(
                                              order.phone,
                                            );
                                            toast.success(
                                              `Copied: ${order.phone} 👑`,
                                            );
                                          }}
                                        >
                                          Copy
                                        </Button>
                                      )}
                                    </div>
                                  {shouldShowFcDetails(order) && (
                                      <div className="bg-[#00FF87]/10 p-2 rounded-md border border-[#00FF87]/30 flex flex-col gap-1 mt-1">
                                        <span className="text-[10px] font-black text-emerald-700 dark:text-[#00FF87] uppercase tracking-tighter">
                                          FC Details:
                                        </span>
                                        <div className="flex flex-wrap gap-4 items-center">
                                          {order.fcUserId && (
                                            <div className="flex items-center gap-1">
                                              <span className="text-[10px] font-bold text-slate-900 dark:text-white">
                                                ID: {order.fcUserId}
                                              </span>
                                              <Button
                                                size="sm"
                                                variant="ghost"
                                                className="h-5 w-5 p-0 hover:bg-[#00FF87]/20 hover:text-emerald-700 dark:hover:text-[#00FF87] text-slate-700 dark:text-white transition-all rounded-sm"
                                                onClick={() => {
                                                  navigator.clipboard.writeText(order.fcUserId);
                                                  toast.success(`Copied ID: ${order.fcUserId}`);
                                                }}
                                              >
                                                <Copy className="w-3 h-3" />
                                              </Button>
                                            </div>
                                          )}
                                          {order.fcUsername && (
                                            <div className="flex items-center gap-1">
                                              <span className="text-[10px] font-bold text-slate-900 dark:text-white">
                                                User: {order.fcUsername}
                                              </span>
                                              <Button
                                                size="sm"
                                                variant="ghost"
                                                className="h-5 w-5 p-0 hover:bg-[#00FF87]/20 hover:text-emerald-700 dark:hover:text-[#00FF87] text-slate-700 dark:text-white transition-all rounded-sm"
                                                onClick={() => {
                                                  navigator.clipboard.writeText(order.fcUsername);
                                                  toast.success(`Copied User: ${order.fcUsername}`);
                                                }}
                                              >
                                                <Copy className="w-3 h-3" />
                                              </Button>
                                            </div>
                                          )}
                                        </div>
                                      </div>
                                    )}
                                  </div>
                                  <div className="flex flex-wrap items-center gap-1.5 mt-1">
                                    <span className="text-[10px] font-black text-slate-500 dark:text-slate-400 uppercase tracking-tight">
                                      {order.bundle}
                                    </span>
                                    {order.fastDelivery && (
                                      <span className="inline-flex items-center gap-1 bg-amber-400 text-slate-950 font-black text-[9px] uppercase px-1.5 py-0.5 rounded shadow-sm">
                                        <Zap className="w-2.5 h-2.5 fill-slate-950 text-slate-950" />
                                        Fast Delivery: ON ⚡ (+GH₵{(order.fastDeliveryFee ?? (order.fastDeliveryType === "agent" || order.agent_id ? 1.0 : 1.5)).toFixed(2)})
                                      </span>
                                    )}
                                  </div>
                                  {(() => {
                                    const productCat = getOrderProductCategory(order);
                                    if (productCat === "agent_unlock") {
                                      return (
                                        <div className="mt-1.5 p-2 rounded-lg bg-amber-500/10 border border-amber-500/30 text-[10px] space-y-0.5 max-w-xs">
                                          <div className="font-black text-amber-700 dark:text-amber-400 uppercase text-[9px]">
                                            Agent Registration
                                          </div>
                                          <div className="text-slate-700 dark:text-slate-200 font-semibold">
                                            Product: <span className="font-black">Agent Access</span>
                                          </div>
                                          <div className="text-slate-700 dark:text-slate-200 font-semibold">
                                            Order Type: <span className="font-black">{order.orderType || "Agent Registration"}</span>
                                          </div>
                                          {(() => {
                                            const ps = String(order.paymentStatus || "").toLowerCase().trim();
                                            const isPaid = ps === "success" || ps === "paid" || order.verifiedByBackend === true;
                                            if (isPaid) {
                                              return (
                                                <div className="text-emerald-700 dark:text-emerald-400 font-black text-[9px] uppercase">
                                                  Payment: Paid ✓
                                                </div>
                                              );
                                            }
                                            if (ps === "cancelled") {
                                              return (
                                                <div className="text-amber-700 dark:text-amber-400 font-black text-[9px] uppercase">
                                                  Payment: Not Completed (Cancelled)
                                                </div>
                                              );
                                            }
                                            if (ps === "failed") {
                                              return (
                                                <div className="text-red-700 dark:text-red-400 font-black text-[9px] uppercase">
                                                  Payment: Failed
                                                </div>
                                              );
                                            }
                                            return (
                                              <div className="text-amber-700 dark:text-amber-400 font-black text-[9px] uppercase">
                                                Payment: Unpaid / Pending
                                              </div>
                                            );
                                          })()}
                                          {order.lastPaymentError && (
                                            <div className="text-[9px] text-slate-500 dark:text-slate-400 italic leading-tight">
                                              {order.lastPaymentError}
                                            </div>
                                          )}
                                          <div className="flex items-center gap-1 text-slate-600 dark:text-slate-300 font-mono text-[9px]">
                                            <span className="truncate max-w-[190px]" title={order.id || order.reference}>
                                              Order ID: {order.id || order.reference}
                                            </span>
                                            {(order.id || order.reference) && (
                                              <Button
                                                size="sm"
                                                variant="ghost"
                                                className="h-4 w-4 p-0 hover:bg-amber-500/20 text-slate-700 dark:text-white rounded-sm cursor-pointer"
                                                title="Copy Order ID"
                                                onClick={() => {
                                                  navigator.clipboard.writeText(String(order.id || order.reference));
                                                  toast.success("Copied Order ID");
                                                }}
                                              >
                                                <Copy className="w-2.5 h-2.5" />
                                              </Button>
                                            )}
                                          </div>
                                          {Number(order.paymentCharge || 0) > 0 && (
                                            <div className="text-emerald-700 dark:text-emerald-400 font-semibold text-[9px]">
                                              Base: GH₵{Number(order.basePrice ?? Math.max(0, Number(order.amount || 0) - Number(order.paymentCharge || 0))).toFixed(2)} + Charge: GH₵{Number(order.paymentCharge || 0).toFixed(2)}
                                            </div>
                                          )}
                                        </div>
                                      );
                                    }
                                    if (productCat === "results_checker") {
                                      const rc = getResultsCheckerDisplay(order);
                                      return (
                                        <div className="mt-1.5 p-2 rounded-lg bg-blue-500/10 border border-blue-500/25 text-[10px] space-y-0.5 max-w-xs">
                                          <div className="font-black text-blue-700 dark:text-blue-400 uppercase text-[9px]">
                                            Result Checker Details
                                          </div>
                                          <div className="text-slate-700 dark:text-slate-200 font-semibold">
                                            Exam Type: <span className="font-black">{rc.examType}</span>
                                          </div>
                                          {rc.quantity != null && (
                                            <div className="text-slate-700 dark:text-slate-200 font-semibold">
                                              Quantity: <span className="font-mono font-black">{rc.quantity}</span>
                                            </div>
                                          )}
                                        </div>
                                      );
                                    }
                                    if (productCat === "booking_code") {
                                      const bc = getBookingCodeDisplay(order);
                                      return (
                                        <div className="mt-1.5 p-2 rounded-lg bg-purple-500/10 border border-purple-500/25 text-[10px] space-y-0.5 max-w-xs">
                                          <div className="font-black text-purple-700 dark:text-purple-400 uppercase text-[9px]">
                                            Booking Code Details
                                          </div>
                                          {bc.bookmaker && (
                                            <div className="text-slate-700 dark:text-slate-200 font-semibold">
                                              Bookmaker: <span className="font-black">{bc.bookmaker}</span>
                                            </div>
                                          )}
                                          {bc.title && (
                                            <div className="text-slate-700 dark:text-slate-200 font-semibold">
                                              Product: <span className="font-black">{bc.title}</span>
                                            </div>
                                          )}
                                          {bc.bookingCodeId && (
                                            <div className="text-slate-600 dark:text-slate-300 font-mono text-[9px]">
                                              ID: {bc.bookingCodeId}
                                            </div>
                                          )}
                                        </div>
                                      );
                                    }
                                    if (productCat === "efootball") {
                                      const ef = getEFootballDisplay(order);
                                      if (!ef.identifier && !ef.platform && ef.coinAmount == null) return null;
                                      return (
                                        <div className="mt-1.5 p-2 rounded-lg bg-yellow-500/10 border border-yellow-500/25 text-[10px] space-y-0.5 max-w-xs">
                                          <div className="font-black text-yellow-700 dark:text-yellow-400 uppercase text-[9px]">
                                            eFootball Order Details
                                          </div>
                                          {ef.identifier && (
                                            <div className="flex items-center gap-1 text-slate-900 dark:text-white font-semibold">
                                              <span>{ef.identifierLabel}:</span>
                                              <span className="font-mono font-black">{ef.identifier}</span>
                                              <Button
                                                size="sm"
                                                variant="ghost"
                                                className="h-4 w-4 p-0 hover:bg-yellow-500/20 text-slate-700 dark:text-white rounded-sm"
                                                onClick={() => {
                                                  navigator.clipboard.writeText(ef.identifier);
                                                  toast.success(`Copied ${ef.identifierLabel}`);
                                                }}
                                              >
                                                <Copy className="w-2.5 h-2.5" />
                                              </Button>
                                            </div>
                                          )}
                                          {ef.platform && (
                                            <div className="text-slate-700 dark:text-slate-200 font-semibold">
                                              Platform: <span className="font-black">{ef.platform}</span>
                                            </div>
                                          )}
                                          {ef.coinAmount != null && (
                                            <div className="text-slate-700 dark:text-slate-200 font-semibold">
                                              Coins: <span className="font-mono font-black">{ef.coinAmount.toLocaleString()}</span>
                                            </div>
                                          )}
                                        </div>
                                      );
                                    }
                                    if (productCat === "pc_game") {
                                      const pc = getPcGameDisplay(order);
                                      return (
                                        <div className="mt-1.5 p-2 rounded-lg bg-indigo-500/10 border border-indigo-500/25 text-[10px] space-y-0.5 max-w-xs">
                                          <div className="font-black text-indigo-700 dark:text-indigo-400 uppercase text-[9px]">
                                            PC Game Details
                                          </div>
                                          <div className="text-slate-700 dark:text-slate-200 font-semibold">
                                            Game: <span className="font-black">{pc.gameName}</span>
                                          </div>
                                          {pc.category && pc.category !== "PC Games" && (
                                            <div className="text-slate-700 dark:text-slate-200 font-semibold">
                                              Category: <span className="font-black">{pc.category}</span>
                                            </div>
                                          )}
                                        </div>
                                      );
                                    }
                                    return null;
                                  })()}
                                  {(order.serviceType === "airtime" || order.category === "Airtime") && (
                                    <div className="mt-1.5 p-2.5 rounded-xl bg-amber-500/10 border border-amber-500/30 text-[10px] space-y-1 max-w-xs">
                                      <div className="flex items-center justify-between font-black text-amber-600 dark:text-amber-400 uppercase text-[9px]">
                                        <span className="flex items-center gap-1">
                                          <PhoneCall className="w-3 h-3 text-amber-500" />
                                          MTN Airtime Top-Up 🇬🇭
                                        </span>
                                        <span className="font-mono text-[11px] font-black text-slate-900 dark:text-white">
                                          GH₵{Number(order.airtimeAmount || order.basePrice || order.amount || 0).toFixed(2)}
                                        </span>
                                      </div>
                                      <div className="flex items-center justify-between text-slate-600 dark:text-slate-300 font-semibold text-[9px]">
                                        <span>Service Charge:</span>
                                        <span className="font-mono font-bold text-amber-600 dark:text-amber-400">
                                          GH₵{Number(order.serviceFee ?? 1.00).toFixed(2)}
                                        </span>
                                      </div>
                                      <div className="flex items-center justify-between text-slate-900 dark:text-white font-black border-t border-amber-500/20 pt-1 text-[10px]">
                                        <span>Total Paid:</span>
                                        <span className="font-mono text-secondary dark:text-primary">
                                          GH₵{Number(order.amount || 0).toFixed(2)}
                                        </span>
                                      </div>
                                    </div>
                                  )}
                                  {order.fastDelivery && (
                                    <div className="mt-1.5 p-2 rounded-lg bg-amber-500/10 border border-amber-500/25 text-[10px] space-y-0.5 max-w-xs">
                                      <div className="flex items-center gap-1 font-black text-amber-600 dark:text-amber-400 uppercase text-[9px]">
                                        <Zap className="w-3 h-3 fill-amber-500 text-amber-500 shrink-0" />
                                        Fast Delivery: ON ⚡
                                      </div>
                                      <div className="text-slate-600 dark:text-slate-300 font-semibold">
                                        Type: <span className="font-black text-slate-900 dark:text-white uppercase">{order.fastDeliveryType === "agent" || order.agent_id || order.agentId ? "Agent" : "Customer"}</span>
                                      </div>
                                      <div className="text-slate-600 dark:text-slate-300 font-semibold">
                                        {order.fastDeliveryType === "agent" || order.agent_id || order.agentId ? "Agent Selling Price" : "Base Price"}: <span className="font-mono font-bold text-slate-900 dark:text-white">GH₵{(order.basePrice ?? Math.max(0, (order.amount || 0) - (order.fastDeliveryFee || (order.fastDeliveryType === "agent" || order.agent_id ? 1.0 : 1.5)))).toFixed(2)}</span>
                                      </div>
                                      <div className="text-amber-700 dark:text-amber-300 font-semibold">
                                        Fast Delivery Fee: <span className="font-mono font-bold text-amber-600 dark:text-amber-400">GH₵{(order.fastDeliveryFee ?? (order.fastDeliveryType === "agent" || order.agent_id ? 1.0 : 1.5)).toFixed(2)}</span>
                                      </div>
                                      <div className="text-slate-900 dark:text-white font-black border-t border-amber-500/20 pt-0.5">
                                        Final Price: <span className="font-mono text-secondary dark:text-primary">GH₵{(order.finalPrice || order.amount || 0).toFixed(2)}</span>
                                      </div>
                                    </div>
                                  )}
                                </>
                              )}
                            </div>
                          </TableCell>
                          <TableCell>
                            <div>
                              <div className="flex items-center gap-1 font-black text-secondary">
                                <Wallet className="w-4 h-4 text-primary" />
                                <span className="dark:text-slate-300">
                                  GHS {(order.amount || 0).toFixed(2)}
                                </span>
                              </div>
                              {order.fastDelivery && (
                                <div className="text-[9px] font-bold text-amber-600 dark:text-amber-400">
                                  Base: GH₵{(order.basePrice ?? Math.max(0, (order.amount || 0) - (order.fastDeliveryFee || 1.5))).toFixed(2)}
                                </div>
                              )}
                            </div>
                          </TableCell>
                          <TableCell>
                            <div className="flex flex-col gap-1">
                              {getStatusBadge(order.status, order.paymentStatus, order.fulfillmentStatus)}
                              {renderPaymentMethodBadge(order.paymentMethod, order.payment_provider)}
                              {renderPaymentVerificationDetails(order)}
                              {order.paymentReviewRequired && (
                                <Badge
                                  variant="outline"
                                  className="w-fit bg-amber-50 text-amber-700 border-amber-300 dark:bg-amber-900/20 dark:text-amber-300 dark:border-amber-700/60 font-bold text-[9px] uppercase"
                                >
                                  Payment Review
                                </Badge>
                              )}
                              {order.createdAt && (
                                <span className="text-[9px] font-mono text-slate-400 dark:text-slate-500">
                                  {formatCustomerDateTime(order.createdAt)}
                                </span>
                              )}
                            </div>
                          </TableCell>
                          <TableCell>
                            <div className="flex gap-2">
                              {order.type === "stream" ? (
                                order.streamStatus === "pending_approval" ||
                                order.streamStatus === "pending" ? (
                                  <div className="flex gap-2">
                                    <Button
                                      size="sm"
                                      className="h-9 px-4 rounded-xl bg-green-600 hover:bg-green-700 text-white font-black uppercase text-[10px]"
                                      onClick={() =>
                                        handleApproveStream(order.id)
                                      }
                                    >
                                      Approve
                                    </Button>
                                    <Button
                                      size="sm"
                                      variant="destructive"
                                      className="h-9 px-4 rounded-xl font-black uppercase text-[10px]"
                                      onClick={() =>
                                        handleRejectStream(order.id)
                                      }
                                    >
                                      Reject
                                    </Button>
                                  </div>
                                ) : order.streamStatus === "approved" ? (
                                  <Button
                                    size="sm"
                                    variant="outline"
                                    className="h-9 px-4 rounded-xl border-slate-300 text-slate-600 font-black uppercase text-[10px] hover:bg-slate-100"
                                    onClick={() => handleRelockStream(order.id)}
                                  >
                                    Re-lock Access
                                  </Button>
                                ) : null
                              ) : (
                                <>
                                  {(order.status === "pending" || order.status === "pending_verification" || order.status === "paid" || order.status === "success" || order.status === "successful" || ((order.bundle === "AGENT ACCESS UNLOCK" || order.serviceType === "agent_unlock") && (order.status === "cancelled" || order.status === "failed"))) && (() => {
                                    const gate = evaluateOrderPaymentGate(order, { orderId: order.id });
                                    const actionBlocked = !gate.allowed;
                                    return (
                                      <div className="flex flex-col items-end gap-1">
                                        <div className="flex flex-wrap items-center justify-end gap-1.5">
                                          <Button
                                            size="sm"
                                            title={actionBlocked ? gate.reason : "Accept and mark order Processing"}
                                            disabled={Boolean(updatingOrderIds[order.id]) || actionBlocked}
                                            className="h-8 px-3 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-black uppercase text-[10px] shadow-sm flex items-center gap-1.5 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                                            onClick={() =>
                                              handleUpdateOrderStatus(
                                                order.id,
                                                "processing",
                                                order,
                                              )
                                            }
                                          >
                                            {updatingOrderIds[order.id] ? <Loader2 className="w-3 h-3 animate-spin" /> : <Check className="w-3 h-3" />}
                                            Accept ✅
                                          </Button>
                                          <Button
                                            size="sm"
                                            title={actionBlocked ? gate.reason : "Deliver order now"}
                                            disabled={Boolean(updatingOrderIds[order.id]) || actionBlocked}
                                            className="h-8 px-3 rounded-xl bg-green-600 hover:bg-green-700 text-white font-black uppercase text-[10px] shadow-sm flex items-center gap-1.5 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                                            onClick={() => {
                                              if (window.confirm("Deliver this order now? 🚚")) {
                                                handleUpdateOrderStatus(
                                                  order.id,
                                                  "delivered",
                                                  order,
                                                );
                                              }
                                            }}
                                          >
                                            {updatingOrderIds[order.id] ? <Loader2 className="w-3 h-3 animate-spin" /> : <CheckCircle className="w-3 h-3" />}
                                            Deliver 🚚
                                          </Button>
                                          <Button
                                            size="sm"
                                            variant="destructive"
                                            disabled={Boolean(updatingOrderIds[order.id])}
                                            className="h-8 px-3 rounded-xl font-black uppercase text-[10px] shadow-sm flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
                                            onClick={() =>
                                              handleUpdateOrderStatus(
                                                order.id,
                                                "declined",
                                                order,
                                              )
                                            }
                                          >
                                            {updatingOrderIds[order.id] ? <Loader2 className="w-3 h-3 animate-spin" /> : <XCircle className="w-3 h-3" />}
                                            Decline ❌
                                          </Button>
                                        </div>
                                        {actionBlocked && (
                                          <span className="text-[9px] font-semibold text-red-600 dark:text-red-400 max-w-[260px] text-right leading-tight">
                                            {gate.reason}
                                          </span>
                                        )}
                                      </div>
                                    );
                                  })()}
                                  {(order.status === "accepted" || order.status === "processing") && (() => {
                                    const gate = evaluateOrderPaymentGate(order, { orderId: order.id });
                                    const actionBlocked = !gate.allowed;
                                    return (
                                      <div className="flex flex-col items-end gap-1">
                                        <Button
                                          size="sm"
                                          title={actionBlocked ? gate.reason : "Deliver this order"}
                                          disabled={Boolean(updatingOrderIds[order.id]) || actionBlocked}
                                          className="h-9 px-4 rounded-xl bg-green-600 hover:bg-green-700 text-white font-black uppercase text-[10px] shadow-sm flex items-center gap-2 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                                          onClick={() => {
                                            if (window.confirm("Deliver this order? 🚚")) {
                                              handleUpdateOrderStatus(
                                                order.id,
                                                "delivered",
                                                order,
                                              );
                                            }
                                          }}
                                        >
                                          {updatingOrderIds[order.id] ? <Loader2 className="w-3 h-3 animate-spin" /> : <CheckCircle className="w-3 h-3" />}
                                          Deliver 🚚
                                        </Button>
                                        {actionBlocked && (
                                          <span className="text-[9px] font-semibold text-red-600 dark:text-red-400 max-w-[240px] text-right leading-tight">
                                            {gate.reason}
                                          </span>
                                        )}
                                      </div>
                                    );
                                  })()}
                                  {order.status === "delivered" && (
                                    <div className="flex flex-col gap-1.5 items-end">
                                      <Badge className="bg-green-100 text-green-800 border-green-200 dark:bg-green-900/20 dark:text-green-400 dark:border-green-900/50 opacity-60 pointer-events-none px-3 py-1.5 rounded-xl font-black uppercase text-[10px]">
                                        Delivered ✅
                                      </Badge>
                                      {(order.agent_id || order.agentId) && (order.profit_credited === true || order.profitAwarded === true) && (
                                        <Button
                                          size="sm"
                                          variant="outline"
                                          className="h-8 px-2.5 rounded-lg border-amber-200 bg-amber-50 hover:bg-amber-100 dark:bg-amber-950/20 dark:border-amber-900/50 text-amber-700 dark:text-amber-400 font-black uppercase text-[9px] shadow-sm flex items-center gap-1 cursor-pointer transition-all hover:scale-105"
                                          onClick={() => handleRevertAgentProfit(order.id, order)}
                                        >
                                          <RotateCcw className="w-3 h-3 text-amber-600 dark:text-amber-400" />
                                          Revert Profit ↩️
                                        </Button>
                                      )}
                                    </div>
                                  )}
                                  {order.status === "declined" && (
                                    <Badge className="bg-red-100 text-red-800 border-red-200 dark:bg-red-900/20 dark:text-red-400 dark:border-red-900/50 opacity-60 pointer-events-none px-3 py-1.5 rounded-xl font-black uppercase text-[10px]">
                                      Declined ❌
                                    </Badge>
                                  )}
                                  {order.status === "delivered" && order.network === "PC Games" && (
                                    <Button
                                      size="sm"
                                      className="h-9 px-4 rounded-xl bg-purple-600 hover:bg-purple-700 text-white font-black uppercase text-[10px] shadow-sm flex items-center gap-2"
                                      onClick={() => handleUpdateOrderStatus(order.id, "completed", order)}
                                    >
                                      <XCircle className="w-3 h-3" />
                                      Close Download
                                    </Button>
                                  )}
                                  <Button
                                    size="sm"
                                    variant="outline"
                                    disabled={Boolean(deletingOrderIds[String(order.firestoreDocId || order.id)])}
                                    className="h-9 w-9 p-0 rounded-xl border-2 border-slate-100 dark:border-slate-800 text-red-500 hover:bg-red-50 dark:hover:bg-red-950/30 transition-all shadow-sm disabled:opacity-50"
                                    title="Delete / Archive Order"
                                    onClick={() => handleDeleteOrder(order, "order")}
                                  >
                                    {deletingOrderIds[String(order.firestoreDocId || order.id)] ? (
                                      <Loader2 className="w-4 h-4 animate-spin" />
                                    ) : (
                                      <Trash2 className="w-4 h-4" />
                                    )}
                                  </Button>
                                  {order.status === "delivered" &&
                                    (order.bundle === "AGENT ACCESS UNLOCK" || order.serviceType === "agent_unlock") &&
                                    order.userId && (
                                      <>
                                        {!agents.some((a: any) => a.id === order.userId) &&
                                          !users.some((u: any) => (u.id === order.userId || u.uid === order.userId) && u.isAgent === true) && (
                                            <Button
                                              size="sm"
                                              disabled={Boolean(updatingOrderIds[order.id])}
                                              className="h-9 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-black uppercase text-[10px] shadow-sm flex items-center gap-2 cursor-pointer disabled:opacity-60"
                                              onClick={() =>
                                                handleUnlockStore(
                                                  order.userId || "",
                                                  order.id,
                                                  order.status,
                                                )
                                              }
                                            >
                                              {updatingOrderIds[order.id] ? (
                                                <Loader2 className="w-3 h-3 animate-spin" />
                                              ) : (
                                                <LockOpen className="w-3 h-3" />
                                              )}
                                              Unlock Access
                                            </Button>
                                          )}
                                        <Button
                                          size="sm"
                                          variant="destructive"
                                          disabled={Boolean(updatingOrderIds[order.id])}
                                          className="h-9 px-4 rounded-xl font-black uppercase text-[10px] shadow-sm flex items-center gap-2 cursor-pointer disabled:opacity-60"
                                          onClick={() =>
                                            handleRelockStore(
                                              order.userId || "",
                                              order.id,
                                            )
                                          }
                                        >
                                          <Lock className="w-3 h-3" />
                                          Relock Store
                                        </Button>
                                      </>
                                    )}
                                  {order.status !== "delivered" &&
                                    (order.bundle === "AGENT ACCESS UNLOCK" || order.serviceType === "agent_unlock") &&
                                    order.userId && (
                                      <Button
                                        size="sm"
                                        disabled={Boolean(updatingOrderIds[order.id])}
                                        className={`h-9 px-4 rounded-xl text-white font-black uppercase text-[10px] shadow-sm flex items-center gap-2 cursor-pointer disabled:opacity-60 ${
                                          order.status === "declined"
                                            ? "bg-blue-600 hover:bg-blue-700"
                                            : "bg-emerald-600 hover:bg-emerald-700"
                                        }`}
                                        onClick={() =>
                                          handleUnlockStore(
                                            order.userId || "",
                                            order.id,
                                            order.status,
                                          )
                                        }
                                      >
                                        {updatingOrderIds[order.id] ? (
                                          <Loader2 className="w-3 h-3 animate-spin" />
                                        ) : (
                                          <LockOpen className="w-3 h-3" />
                                        )}
                                        {order.status === "declined" ? "Reopen Store" : "Unlock Access"}
                                      </Button>
                                    )}
                                </>
                              )}
                            </div>
                          </TableCell>
                        </TableRow>
                      ))
                  )}
                </TableBody>
              </Table>
              {filteredTrackingOrders.length > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 border-t dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/40 text-xs">
                  <div className="text-slate-500 font-bold">
                    Showing {Math.min((safeOrderPage - 1) * ordersPerPage + 1, filteredTrackingOrders.length)}–
                    {Math.min(safeOrderPage * ordersPerPage, filteredTrackingOrders.length)} of {filteredTrackingOrders.length} orders
                  </div>
                  <div className="flex items-center gap-2">
                    <select
                      aria-label="Orders per page"
                      value={ordersPerPage}
                      onChange={(e) => {
                        setOrdersPerPage(Number(e.target.value));
                        setOrderPage(1);
                      }}
                      className="h-8 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 text-xs font-bold"
                    >
                      <option value={25}>25 / page</option>
                      <option value={50}>50 / page</option>
                      <option value={100}>100 / page</option>
                      <option value={250}>250 / page</option>
                    </select>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={safeOrderPage <= 1}
                      onClick={() => setOrderPage((p) => Math.max(1, p - 1))}
                      className="h-8 px-2.5 rounded-lg"
                    >
                      <ChevronLeft className="w-4 h-4" />
                    </Button>
                    <span className="font-black px-1">
                      {safeOrderPage} / {totalOrderPages}
                    </span>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={safeOrderPage >= totalOrderPages}
                      onClick={() => setOrderPage((p) => Math.min(totalOrderPages, p + 1))}
                      className="h-8 px-2.5 rounded-lg"
                    >
                      <ChevronRight className="w-4 h-4" />
                    </Button>
                  </div>
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="bundles" className="mt-0 outline-none">
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
            <Card className="lg:col-span-1 rounded-3xl border-2 bg-white dark:bg-slate-950 dark:border-slate-800 h-fit">
              <CardHeader className="p-8">
                <CardTitle className="text-xl font-black text-slate-900 dark:text-white">
                  {editingBundle ? "EDIT DATA BUNDLE" : "ADD NEW DATA BUNDLE"}
                </CardTitle>
              </CardHeader>
              <CardContent className="p-8 pt-0">
                <form onSubmit={handleSaveBundle} className="space-y-4">
                  <div className="space-y-1">
                    <Label className="text-[10px] font-black uppercase text-slate-500 dark:text-slate-400">
                      Bundle Name
                    </Label>
                    <Input
                      value={bundleForm.name}
                      onChange={(e) =>
                        setBundleForm({ ...bundleForm, name: e.target.value })
                      }
                      placeholder="e.g. MTN Royal 10GB"
                      required
                      className="rounded-xl border-2 dark:bg-slate-900 dark:border-slate-800 dark:text-white"
                    />
                  </div>

                  <div className="space-y-1">
                    <Label className="text-[10px] font-black uppercase text-slate-500 dark:text-slate-400">
                      Network
                    </Label>
                    <Select
                      value={bundleForm.category}
                      onValueChange={(v: any) =>
                        setBundleForm({ ...bundleForm, category: v })
                      }
                    >
                      <SelectTrigger className="rounded-xl border-2 dark:bg-slate-900 dark:border-slate-800 dark:text-white">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent className="dark:bg-slate-900 dark:border-slate-800">
                        <SelectItem value="MTN">MTN Data</SelectItem>
                        <SelectItem value="Telecel">Telecel Data</SelectItem>
                        <SelectItem value="AirtelTigo">
                          AirtelTigo Data
                        </SelectItem>
                        <SelectItem value="FC Mobile Points">
                          FC Mobile Points
                        </SelectItem>
                        <SelectItem value="FC Mobile Silver">
                          FC Mobile Silver
                        </SelectItem>
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="grid grid-cols-2 gap-4">
                    <div className="space-y-1">
                      <Label className="text-[10px] font-black uppercase text-slate-500 dark:text-slate-300">
                        Amount / Vol
                      </Label>
                      <Input
                        value={bundleForm.dataAmount}
                        onChange={(e) =>
                          setBundleForm({
                            ...bundleForm,
                            dataAmount: e.target.value,
                          })
                        }
                        placeholder="e.g. 10GB"
                        className="rounded-xl border-2 dark:bg-slate-900 dark:border-slate-800 dark:text-white"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label className="text-[10px] font-black uppercase text-slate-500 dark:text-slate-300">
                        Retail Price (GHS)
                      </Label>
                      <Input
                        type="number"
                        step="0.01"
                        value={bundleForm.price}
                        onChange={(e) =>
                          setBundleForm({
                            ...bundleForm,
                            price: e.target.value,
                          })
                        }
                        placeholder="20"
                        required
                        className="rounded-xl border-2 dark:bg-slate-900 dark:border-slate-800 dark:text-white"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-4">
                    <div className="space-y-1">
                      <Label className="text-[10px] font-black uppercase text-slate-500 dark:text-slate-300">
                        Wholesale Price (GHS)
                      </Label>
                      <Input
                        type="number"
                        step="0.01"
                        value={bundleForm.wholesalePrice}
                        onChange={(e) =>
                          setBundleForm({
                            ...bundleForm,
                            wholesalePrice: e.target.value,
                          })
                        }
                        placeholder="Auto formula if empty"
                        className="rounded-xl border-2 dark:bg-slate-900 dark:border-slate-800 dark:text-white"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label className="text-[10px] font-black uppercase text-blue-600 dark:text-blue-400">
                        Retail Hidden Fee (GHS)
                      </Label>
                      <Input
                        type="number"
                        step="0.01"
                        value={bundleForm.retailHiddenFee}
                        onChange={(e) =>
                          setBundleForm({
                            ...bundleForm,
                            retailHiddenFee: e.target.value,
                          })
                        }
                        placeholder="Global default if empty"
                        className="rounded-xl border-2 border-blue-200 dark:bg-slate-900 dark:border-blue-900/50 dark:text-white"
                      />
                    </div>
                  </div>

                  <div className="space-y-1">
                    <Label className="text-[10px] font-black uppercase text-amber-600 dark:text-amber-400">
                      Wholesale Hidden Fee (GHS)
                    </Label>
                    <Input
                      type="number"
                      step="0.01"
                      value={bundleForm.wholesaleHiddenFee}
                      onChange={(e) =>
                        setBundleForm({
                          ...bundleForm,
                          wholesaleHiddenFee: e.target.value,
                        })
                      }
                      placeholder="Global default if empty"
                      className="rounded-xl border-2 border-amber-200 dark:bg-slate-900 dark:border-amber-900/50 dark:text-white"
                    />
                  </div>

                  <div className="space-y-1">
                    <Label className="text-[10px] font-black uppercase text-slate-500 dark:text-slate-400">
                      Validity Description
                    </Label>
                    <Input
                      value={bundleForm.description}
                      onChange={(e) =>
                        setBundleForm({
                          ...bundleForm,
                          description: e.target.value,
                        })
                      }
                      placeholder="e.g. Valid for 30 days"
                      className="rounded-xl border-2 dark:bg-slate-900 dark:border-slate-800 dark:text-white"
                    />
                  </div>

                  {/* Cloudinary Image Upload for Bundle */}
                  <div className="pt-1">
                    <CloudinaryImageUploader
                      label="Product / Bundle Image (Cloudinary)"
                      description="Upload custom graphic or icon for this item."
                      currentImageUrl={bundleForm.imageUrl}
                      folder="products"
                      onImageUploaded={(url) =>
                        setBundleForm((prev) => ({ ...prev, imageUrl: url }))
                      }
                      onImageRemoved={() =>
                        setBundleForm((prev) => ({ ...prev, imageUrl: "" }))
                      }
                      previewAspectRatio="square"
                    />
                  </div>

                  <Button
                    type="submit"
                    className="w-full h-12 rounded-xl font-black bg-secondary text-white hover:bg-primary uppercase shadow-lg cursor-pointer"
                  >
                    {editingBundle ? "Save Changes" : "Create Data Bundle"}
                  </Button>
                  {editingBundle && (
                    <Button
                      type="button"
                      variant="ghost"
                      onClick={() => {
                        setEditingBundle(null);
                        setBundleForm({
                          name: "",
                          dataAmount: "",
                          price: "",
                          network: "MTN" as Network,
                          active: true,
                          offerSlug: "",
                          volume: "",
                          category: "MTN",
                          description: "",
                          imageUrl: "",
                        });
                      }}
                      className="w-full dark:text-slate-400 cursor-pointer"
                    >
                      Cancel
                    </Button>
                  )}
                </form>
              </CardContent>
            </Card>

            <Card className="lg:col-span-2 rounded-3xl border-2 bg-white dark:bg-slate-950 dark:border-slate-800 overflow-hidden shadow-sm">
              <CardHeader className="p-8 bg-slate-50 dark:bg-slate-900/50 border-b dark:border-slate-800">
                <CardTitle className="text-xl font-black flex items-center gap-2 text-slate-900 dark:text-white">
                  <Box className="w-5 h-5 text-primary" />
                  ACTIVE PRODUCTS & BUNDLES
                </CardTitle>
              </CardHeader>
              <CardContent className="p-0 overflow-x-auto">
                <Table>
                  <TableHeader className="bg-slate-50 dark:bg-slate-900">
                    <TableRow className="border-b dark:border-slate-800">
                      <TableHead className="font-black text-[10px] uppercase tracking-wider p-6 text-slate-600 dark:text-slate-200">
                        Info
                      </TableHead>
                      <TableHead className="font-black text-[10px] uppercase tracking-wider text-center text-slate-600 dark:text-slate-200">
                        Category
                      </TableHead>
                      <TableHead className="font-black text-[10px] uppercase tracking-wider text-right text-slate-600 dark:text-slate-200">
                        Price
                      </TableHead>
                      <TableHead className="font-black text-[10px] uppercase tracking-wider text-right p-6 text-slate-600 dark:text-slate-200">
                        Actions
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {getCleanAdminBundles(bundles)
                      .filter((b) =>
                        [
                          "MTN",
                          "Telecel",
                          "AirtelTigo",
                          "FC Mobile Points",
                          "FC Mobile Silver",
                        ].includes(b.category || b.network || ""),
                      )
                      .map((b) => (
                        <TableRow key={b.id} className="dark:border-slate-800">
                          <TableCell className="p-6">
                            <div className="flex items-center gap-3">
                              <div className="flex flex-col min-w-[120px]">
                                <span className="font-black text-slate-900 dark:text-slate-100">
                                  {b.name}
                                </span>
                                <span className="text-xs text-slate-400 font-bold">
                                  {b.dataAmount || "No specific amount"}
                                </span>
                              </div>
                            </div>
                          </TableCell>
                          <TableCell className="text-center">
                            <Badge
                              variant="outline"
                              className="border-2 font-black uppercase dark:border-slate-800 dark:text-slate-300"
                            >
                              {b.category || b.network}
                            </Badge>
                          </TableCell>
                          <TableCell className="text-right font-black text-secondary font-mono">
                            GHS {Number(b.price || 0).toFixed(2)}
                          </TableCell>
                          <TableCell className="text-right p-6">
                            <div className="flex justify-end gap-2">
                              <Button
                                size="sm"
                                variant="outline"
                                className="h-8 px-3 rounded-xl font-bold uppercase text-[10px] dark:border-slate-800 dark:text-slate-400 cursor-pointer flex items-center gap-1.5"
                                onClick={() => startEditBundle(b)}
                              >
                                <RefreshCw className="w-3 h-3" /> Edit
                              </Button>
                              <Button
                                size="sm"
                                variant="outline"
                                className="h-8 px-3 rounded-xl font-bold uppercase text-[10px] border-red-200 text-red-500 hover:bg-red-50 dark:border-red-900/40 dark:hover:bg-red-950/30 cursor-pointer flex items-center gap-1.5"
                                onClick={async () => {
                                  try {
                                    await deleteDoc(doc(db, "bundles", b.id));
                                    notifyAdminCacheInvalidation('bundles');
                                    toast.success("Bundle deleted successfully");
                                  } catch (err: any) {
                                    toast.error(err?.message || "Failed to delete bundle");
                                  }
                                }}
                              >
                                <Trash2 className="w-3 h-3" /> Delete
                              </Button>
                            </div>
                          </TableCell>
                        </TableRow>
                      ))}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          </div>
        </TabsContent>

        <TabsContent value="wholesale" className="mt-0 outline-none">
          <div className="space-y-6">
            {/* Header Banner */}
            <Card className="rounded-3xl border-2 border-slate-200 dark:border-slate-800 bg-gradient-to-r from-slate-900 via-slate-950 to-slate-900 text-white overflow-hidden shadow-md">
              <CardContent className="p-6 sm:p-8 flex flex-col md:flex-row items-start md:items-center justify-between gap-6">
                <div className="space-y-2">
                  <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-primary/20 text-primary border border-primary/30 text-xs font-black uppercase tracking-wider">
                    <span>🏷️ Wholesale Control Hub</span>
                  </div>
                  <h2 className="text-2xl sm:text-3xl font-black text-white">
                    Set Wholesale Prices Manually
                  </h2>
                  <p className="text-sm text-slate-300 max-w-2xl font-medium">
                    Customize baseline wholesale prices for data bundles and services. Saved wholesale prices immediately reflect across agent stores and wholesale reseller checkouts. Leave blank to rely on default formula calculation.
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-3 shrink-0">
                  <Button
                    onClick={handleSaveAllWholesale}
                    disabled={isSavingWholesale}
                    className="h-12 px-6 rounded-2xl font-black bg-primary text-secondary hover:bg-primary/90 uppercase tracking-wider shadow-lg flex items-center gap-2 cursor-pointer"
                  >
                    {isSavingWholesale ? (
                      <RefreshCw className="w-4 h-4 animate-spin" />
                    ) : (
                      <CheckCircle className="w-4 h-4" />
                    )}
                    Save All Wholesale Prices
                  </Button>
                </div>
              </CardContent>
            </Card>

            {/* General Agent Store Creation & Wholesale Access Fee Section */}
            <Card className="rounded-3xl border-2 border-amber-200 dark:border-amber-900/40 bg-amber-50/60 dark:bg-amber-950/20 shadow-sm overflow-hidden">
              <CardContent className="p-6 sm:p-8 flex flex-col md:flex-row items-start md:items-center justify-between gap-6">
                <div className="space-y-1">
                  <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-amber-500/20 border border-amber-500/30 text-amber-900 dark:text-amber-300 text-[10px] font-black uppercase tracking-wider">
                    <Crown className="w-3 h-3 text-amber-600 dark:text-amber-400" />
                    Agent Store Wholesale Access
                  </div>
                  <h3 className="text-lg font-black text-amber-950 dark:text-amber-200 flex items-center gap-2">
                    <span>👑 General Agent Store Price</span>
                  </h3>
                  <p className="text-xs text-amber-800/80 dark:text-amber-300/80 font-medium max-w-xl">
                    Configure the one-time unlock / registration price for users to open their wholesale Agent Store (previously hardcoded to 50 GHS). Set any price you desire.
                  </p>
                </div>
                <div className="flex items-center gap-3 w-full sm:w-auto">
                  <div className="relative">
                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-xs font-bold text-slate-400">GHS</span>
                    <Input
                      type="number"
                      step="0.50"
                      min="0"
                      value={agentStorePrice}
                      onChange={(e) => setAgentStorePrice(Number(e.target.value))}
                      className="pl-12 w-32 h-11 rounded-xl font-black text-sm border-2 border-amber-300 dark:border-amber-800 bg-white dark:bg-slate-900 text-slate-900 dark:text-white"
                      placeholder="50"
                    />
                  </div>
                  <Button
                    onClick={handleSaveAgentStorePrice}
                    disabled={isUpdatingAgentStorePrice}
                    className="h-11 px-5 rounded-xl font-black text-xs uppercase bg-amber-500 hover:bg-amber-600 text-slate-950 shadow-md cursor-pointer flex items-center gap-1.5"
                  >
                    {isUpdatingAgentStorePrice ? (
                      <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <CheckCircle className="w-3.5 h-3.5" />
                    )}
                    Save Store Price
                  </Button>
                </div>
              </CardContent>
            </Card>

            {/* Paystack Checkout Hidden Charges & Gateway Fees Configuration */}
            <Card className="rounded-3xl border-2 border-emerald-200 dark:border-emerald-900/40 bg-emerald-50/40 dark:bg-emerald-950/20 shadow-sm overflow-hidden">
              <CardContent className="p-6 sm:p-8 space-y-6">
                <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b border-emerald-100 dark:border-emerald-900/40 pb-4">
                  <div className="space-y-1">
                    <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-emerald-500/20 border border-emerald-500/30 text-emerald-900 dark:text-emerald-300 text-[10px] font-black uppercase tracking-wider">
                      <span>💳 Checkout Hidden Charges Control</span>
                    </div>
                    <h3 className="text-xl font-black text-emerald-950 dark:text-emerald-200 flex items-center gap-2">
                      Paystack Gateway & Hidden Surcharges (GHS)
                    </h3>
                    <p className="text-xs text-emerald-800/80 dark:text-emerald-300/80 font-medium max-w-2xl">
                      Control any extra hidden charges added on top of the base price during Paystack checkout. Set to <span className="font-bold underline">0.00 GHS</span> to ensure customers pay exactly the base price without extra fees.
                    </p>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <Button
                      variant="outline"
                      onClick={handleRemoveAllHiddenCharges}
                      disabled={isUpdatingHiddenCharges}
                      className="h-10 px-4 rounded-xl font-black text-xs border-emerald-300 dark:border-emerald-800 text-emerald-800 dark:text-emerald-300 hover:bg-emerald-100/50 cursor-pointer"
                    >
                      Clear All (0.00 GHS)
                    </Button>
                    <Button
                      onClick={handleSaveHiddenCharges}
                      disabled={isUpdatingHiddenCharges}
                      className="h-10 px-5 rounded-xl font-black text-xs uppercase bg-emerald-600 hover:bg-emerald-700 text-white shadow-md cursor-pointer flex items-center gap-1.5"
                    >
                      {isUpdatingHiddenCharges ? (
                        <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <CheckCircle className="w-3.5 h-3.5" />
                      )}
                      Save Charges
                    </Button>
                  </div>
                </div>

                <div className="space-y-6">
                  {/* SECTION 1: RETAIL / MAIN STORE HIDDEN CHARGES */}
                  <div className="space-y-3">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-black text-blue-950 dark:text-blue-200">
                        🛒 Main Store Retail Charges (Non-Agents / Main Site Visitors)
                      </span>
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-blue-100 dark:bg-blue-950 text-blue-700 dark:text-blue-300">
                        Independent Retail Extra Fees
                      </span>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                      {/* MTN Retail */}
                      <div className="p-4 rounded-2xl bg-white dark:bg-slate-900 border-2 border-blue-100 dark:border-blue-900/30 space-y-2">
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-black text-slate-800 dark:text-slate-200">🟡 MTN Retail Charge</span>
                          <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-blue-100 dark:bg-blue-950 text-blue-700 dark:text-blue-300">
                            {hiddenRetailMTNCharge === 0 ? "Zero Fee" : `+GHS ${hiddenRetailMTNCharge.toFixed(2)}`}
                          </span>
                        </div>
                        <p className="text-[11px] text-slate-500 font-medium">
                          Extra fee on MTN data for non-agent retail store visitors.
                        </p>
                        <div className="relative pt-1">
                          <span className="absolute left-3 top-3.5 text-xs font-bold text-slate-400">GHS</span>
                          <Input
                            type="number"
                            step="0.10"
                            min="0"
                            value={hiddenRetailMTNCharge}
                            onChange={(e) => setHiddenRetailMTNCharge(Number(e.target.value))}
                            className="pl-12 h-10 rounded-xl font-black text-xs border-slate-200 dark:border-slate-800"
                            placeholder="0.00"
                          />
                        </div>
                      </div>

                      {/* Telecel Retail */}
                      <div className="p-4 rounded-2xl bg-white dark:bg-slate-900 border-2 border-blue-100 dark:border-blue-900/30 space-y-2">
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-black text-slate-800 dark:text-slate-200">🔴 Telecel Retail Charge</span>
                          <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-blue-100 dark:bg-blue-950 text-blue-700 dark:text-blue-300">
                            {hiddenRetailTelecelCharge === 0 ? "Zero Fee" : `+GHS ${hiddenRetailTelecelCharge.toFixed(2)}`}
                          </span>
                        </div>
                        <p className="text-[11px] text-slate-500 font-medium">
                          Extra fee on Telecel data for non-agent retail store visitors.
                        </p>
                        <div className="relative pt-1">
                          <span className="absolute left-3 top-3.5 text-xs font-bold text-slate-400">GHS</span>
                          <Input
                            type="number"
                            step="0.10"
                            min="0"
                            value={hiddenRetailTelecelCharge}
                            onChange={(e) => setHiddenRetailTelecelCharge(Number(e.target.value))}
                            className="pl-12 h-10 rounded-xl font-black text-xs border-slate-200 dark:border-slate-800"
                            placeholder="0.00"
                          />
                        </div>
                      </div>

                      {/* AirtelTigo Retail */}
                      <div className="p-4 rounded-2xl bg-white dark:bg-slate-900 border-2 border-blue-100 dark:border-blue-900/30 space-y-2">
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-black text-slate-800 dark:text-slate-200">🔵 AirtelTigo Retail Charge</span>
                          <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-blue-100 dark:bg-blue-950 text-blue-700 dark:text-blue-300">
                            {hiddenRetailAirtelTigoCharge === 0 ? "Zero Fee" : `+GHS ${hiddenRetailAirtelTigoCharge.toFixed(2)}`}
                          </span>
                        </div>
                        <p className="text-[11px] text-slate-500 font-medium">
                          Extra fee on AirtelTigo data for non-agent retail store visitors.
                        </p>
                        <div className="relative pt-1">
                          <span className="absolute left-3 top-3.5 text-xs font-bold text-slate-400">GHS</span>
                          <Input
                            type="number"
                            step="0.10"
                            min="0"
                            value={hiddenRetailAirtelTigoCharge}
                            onChange={(e) => setHiddenRetailAirtelTigoCharge(Number(e.target.value))}
                            className="pl-12 h-10 rounded-xl font-black text-xs border-slate-200 dark:border-slate-800"
                            placeholder="0.00"
                          />
                        </div>
                      </div>

                      {/* Game Retail */}
                      <div className="p-4 rounded-2xl bg-white dark:bg-slate-900 border-2 border-blue-100 dark:border-blue-900/30 space-y-2">
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-black text-slate-800 dark:text-slate-200">🎮 Games Retail Charge</span>
                          <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-blue-100 dark:bg-blue-950 text-blue-700 dark:text-blue-300">
                            {hiddenRetailGameCharge === 0 ? "Zero Fee" : `+GHS ${hiddenRetailGameCharge.toFixed(2)}`}
                          </span>
                        </div>
                        <p className="text-[11px] text-slate-500 font-medium">
                          Extra fee on Game Top-ups for non-agent retail store visitors.
                        </p>
                        <div className="relative pt-1">
                          <span className="absolute left-3 top-3.5 text-xs font-bold text-slate-400">GHS</span>
                          <Input
                            type="number"
                            step="0.10"
                            min="0"
                            value={hiddenRetailGameCharge}
                            onChange={(e) => setHiddenRetailGameCharge(Number(e.target.value))}
                            className="pl-12 h-10 rounded-xl font-black text-xs border-slate-200 dark:border-slate-800"
                            placeholder="0.00"
                          />
                        </div>
                      </div>

                      {/* Results Checker Retail */}
                      <div className="p-4 rounded-2xl bg-white dark:bg-slate-900 border-2 border-blue-100 dark:border-blue-900/30 space-y-2">
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-black text-slate-800 dark:text-slate-200">🎓 Results Checker Retail</span>
                          <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-blue-100 dark:bg-blue-950 text-blue-700 dark:text-blue-300">
                            {hiddenRetailResultsCheckerCharge === 0 ? "Zero Fee" : `+GHS ${hiddenRetailResultsCheckerCharge.toFixed(2)}`}
                          </span>
                        </div>
                        <p className="text-[11px] text-slate-500 font-medium">
                          Extra fee per Results Checker pin for non-agent retail visitors.
                        </p>
                        <div className="relative pt-1">
                          <span className="absolute left-3 top-3.5 text-xs font-bold text-slate-400">GHS</span>
                          <Input
                            type="number"
                            step="0.10"
                            min="0"
                            value={hiddenRetailResultsCheckerCharge}
                            onChange={(e) => setHiddenRetailResultsCheckerCharge(Number(e.target.value))}
                            className="pl-12 h-10 rounded-xl font-black text-xs border-slate-200 dark:border-slate-800"
                            placeholder="0.00"
                          />
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* SECTION 2: WHOLESALE / AGENT STORE HIDDEN CHARGES */}
                  <div className="space-y-3 pt-4 border-t border-emerald-100 dark:border-emerald-900/30">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-black text-amber-950 dark:text-amber-200">
                        🏷️ Wholesale & Agent Store Charges (Agents / Reseller Links)
                      </span>
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-950 text-amber-700 dark:text-amber-300">
                        Independent Wholesale Extra Fees
                      </span>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                      {/* Agent Store Customer Orders */}
                      <div className="p-4 rounded-2xl bg-white dark:bg-slate-900 border-2 border-amber-100 dark:border-amber-900/30 space-y-2">
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-black text-slate-800 dark:text-slate-200">👑 Agent Store Link Fee</span>
                          <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-950 text-amber-700 dark:text-amber-300">
                            {hiddenAgentStoreCharge === 0 ? "Zero Fee" : `+GHS ${hiddenAgentStoreCharge.toFixed(2)}`}
                          </span>
                        </div>
                        <p className="text-[11px] text-slate-500 font-medium">
                          Extra fee applied when purchases go through Agent Store custom links.
                        </p>
                        <div className="relative pt-1">
                          <span className="absolute left-3 top-3.5 text-xs font-bold text-slate-400">GHS</span>
                          <Input
                            type="number"
                            step="0.10"
                            min="0"
                            value={hiddenAgentStoreCharge}
                            onChange={(e) => setHiddenAgentStoreCharge(Number(e.target.value))}
                            className="pl-12 h-10 rounded-xl font-black text-xs border-slate-200 dark:border-slate-800"
                            placeholder="0.00"
                          />
                        </div>
                      </div>

                      {/* MTN Wholesale */}
                      <div className="p-4 rounded-2xl bg-white dark:bg-slate-900 border-2 border-amber-100 dark:border-amber-900/30 space-y-2">
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-black text-slate-800 dark:text-slate-200">🟡 MTN Wholesale Charge</span>
                          <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-950 text-amber-700 dark:text-amber-300">
                            {hiddenWholesaleMTNCharge === 0 ? "Zero Fee" : `+GHS ${hiddenWholesaleMTNCharge.toFixed(2)}`}
                          </span>
                        </div>
                        <p className="text-[11px] text-slate-500 font-medium">
                          Extra fee on MTN data for wholesale agents and agent store checkouts.
                        </p>
                        <div className="relative pt-1">
                          <span className="absolute left-3 top-3.5 text-xs font-bold text-slate-400">GHS</span>
                          <Input
                            type="number"
                            step="0.10"
                            min="0"
                            value={hiddenWholesaleMTNCharge}
                            onChange={(e) => setHiddenWholesaleMTNCharge(Number(e.target.value))}
                            className="pl-12 h-10 rounded-xl font-black text-xs border-slate-200 dark:border-slate-800"
                            placeholder="0.00"
                          />
                        </div>
                      </div>

                      {/* Telecel Wholesale */}
                      <div className="p-4 rounded-2xl bg-white dark:bg-slate-900 border-2 border-amber-100 dark:border-amber-900/30 space-y-2">
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-black text-slate-800 dark:text-slate-200">🔴 Telecel Wholesale Charge</span>
                          <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-950 text-amber-700 dark:text-amber-300">
                            {hiddenWholesaleTelecelCharge === 0 ? "Zero Fee" : `+GHS ${hiddenWholesaleTelecelCharge.toFixed(2)}`}
                          </span>
                        </div>
                        <p className="text-[11px] text-slate-500 font-medium">
                          Extra fee on Telecel data for wholesale agents and agent store checkouts.
                        </p>
                        <div className="relative pt-1">
                          <span className="absolute left-3 top-3.5 text-xs font-bold text-slate-400">GHS</span>
                          <Input
                            type="number"
                            step="0.10"
                            min="0"
                            value={hiddenWholesaleTelecelCharge}
                            onChange={(e) => setHiddenWholesaleTelecelCharge(Number(e.target.value))}
                            className="pl-12 h-10 rounded-xl font-black text-xs border-slate-200 dark:border-slate-800"
                            placeholder="0.00"
                          />
                        </div>
                      </div>

                      {/* AirtelTigo Wholesale */}
                      <div className="p-4 rounded-2xl bg-white dark:bg-slate-900 border-2 border-amber-100 dark:border-amber-900/30 space-y-2">
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-black text-slate-800 dark:text-slate-200">🔵 AirtelTigo Wholesale</span>
                          <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-950 text-amber-700 dark:text-amber-300">
                            {hiddenWholesaleAirtelTigoCharge === 0 ? "Zero Fee" : `+GHS ${hiddenWholesaleAirtelTigoCharge.toFixed(2)}`}
                          </span>
                        </div>
                        <p className="text-[11px] text-slate-500 font-medium">
                          Extra fee on AirtelTigo data for wholesale agents and agent store checkouts.
                        </p>
                        <div className="relative pt-1">
                          <span className="absolute left-3 top-3.5 text-xs font-bold text-slate-400">GHS</span>
                          <Input
                            type="number"
                            step="0.10"
                            min="0"
                            value={hiddenWholesaleAirtelTigoCharge}
                            onChange={(e) => setHiddenWholesaleAirtelTigoCharge(Number(e.target.value))}
                            className="pl-12 h-10 rounded-xl font-black text-xs border-slate-200 dark:border-slate-800"
                            placeholder="0.00"
                          />
                        </div>
                      </div>

                      {/* Game Wholesale */}
                      <div className="p-4 rounded-2xl bg-white dark:bg-slate-900 border-2 border-amber-100 dark:border-amber-900/30 space-y-2">
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-black text-slate-800 dark:text-slate-200">🎮 Games Wholesale Charge</span>
                          <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-950 text-amber-700 dark:text-amber-300">
                            {hiddenWholesaleGameCharge === 0 ? "Zero Fee" : `+GHS ${hiddenWholesaleGameCharge.toFixed(2)}`}
                          </span>
                        </div>
                        <p className="text-[11px] text-slate-500 font-medium">
                          Extra fee on Game Top-ups for wholesale agents and agent store checkouts.
                        </p>
                        <div className="relative pt-1">
                          <span className="absolute left-3 top-3.5 text-xs font-bold text-slate-400">GHS</span>
                          <Input
                            type="number"
                            step="0.10"
                            min="0"
                            value={hiddenWholesaleGameCharge}
                            onChange={(e) => setHiddenWholesaleGameCharge(Number(e.target.value))}
                            className="pl-12 h-10 rounded-xl font-black text-xs border-slate-200 dark:border-slate-800"
                            placeholder="0.00"
                          />
                        </div>
                      </div>

                      {/* Results Checker Wholesale */}
                      <div className="p-4 rounded-2xl bg-white dark:bg-slate-900 border-2 border-amber-100 dark:border-amber-900/30 space-y-2">
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-black text-slate-800 dark:text-slate-200">🎓 Results Checker Wholesale</span>
                          <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-950 text-amber-700 dark:text-amber-300">
                            {hiddenWholesaleResultsCheckerCharge === 0 ? "Zero Fee" : `+GHS ${hiddenWholesaleResultsCheckerCharge.toFixed(2)}`}
                          </span>
                        </div>
                        <p className="text-[11px] text-slate-500 font-medium">
                          Extra fee per Results Checker pin for wholesale agents and agent store checkouts.
                        </p>
                        <div className="relative pt-1">
                          <span className="absolute left-3 top-3.5 text-xs font-bold text-slate-400">GHS</span>
                          <Input
                            type="number"
                            step="0.10"
                            min="0"
                            value={hiddenWholesaleResultsCheckerCharge}
                            onChange={(e) => setHiddenWholesaleResultsCheckerCharge(Number(e.target.value))}
                            className="pl-12 h-10 rounded-xl font-black text-xs border-slate-200 dark:border-slate-800"
                            placeholder="0.00"
                          />
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </CardContent>
            </Card>

            {/* Results Checker Wholesale Section */}
            <Card className="rounded-3xl border-2 border-indigo-200 dark:border-indigo-900/40 bg-indigo-50/50 dark:bg-indigo-950/20 shadow-sm overflow-hidden">
              <CardContent className="p-6 sm:p-8 flex flex-col md:flex-row items-start md:items-center justify-between gap-6">
                <div className="space-y-1">
                  <h3 className="text-lg font-black text-indigo-950 dark:text-indigo-200 flex items-center gap-2">
                    <span>🎓 WAEC Results Checker Wholesale Price</span>
                  </h3>
                  <p className="text-xs text-indigo-700/80 dark:text-indigo-300/80 font-medium">
                    Retail price is GHS {pricePerChecker.toFixed(2)}. Wholesale cost determines agent profit margin.
                  </p>
                </div>
                <div className="flex items-center gap-3 w-full sm:w-auto">
                  <div className="relative">
                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-xs font-bold text-slate-400">GHS</span>
                    <Input
                      type="number"
                      step="0.01"
                      min="0"
                      value={rcWholesalePrice}
                      onChange={(e) => setRcWholesalePrice(Number(e.target.value))}
                      className="pl-12 w-32 h-11 rounded-xl font-black text-sm border-2 border-indigo-200 dark:border-indigo-800 bg-white dark:bg-slate-900"
                    />
                  </div>
                  <Button
                    onClick={handleSaveRCWholesale}
                    className="h-11 px-5 rounded-xl font-black text-xs uppercase bg-indigo-600 text-white hover:bg-indigo-700 shadow-md cursor-pointer"
                  >
                    Save RC Wholesale
                  </Button>
                </div>
              </CardContent>
            </Card>

            {/* Data Bundles Wholesale Controls */}
            <Card className="rounded-3xl border-2 bg-white dark:bg-slate-950 dark:border-slate-800 shadow-sm overflow-hidden">
              <CardHeader className="p-6 bg-slate-50 dark:bg-slate-900/50 border-b dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div>
                  <CardTitle className="text-lg font-black text-slate-900 dark:text-white flex items-center gap-2">
                    <span>Packages & Bundles List</span>
                    <Badge variant="outline" className="text-xs font-bold px-2 py-0.5 rounded-full">
                      {filteredWholesaleBundles.length} items
                    </Badge>
                  </CardTitle>
                </div>
                <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
                  <div className="relative">
                    <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                    <Input
                      value={wholesaleSearch}
                      onChange={(e) => setWholesaleSearch(e.target.value)}
                      placeholder="Search package name..."
                      className="pl-9 h-10 w-full sm:w-60 rounded-xl border-2 dark:bg-slate-900 dark:border-slate-800 dark:text-white text-xs font-bold"
                    />
                  </div>
                  <Select
                    value={wholesaleCategoryFilter}
                    onValueChange={setWholesaleCategoryFilter}
                  >
                    <SelectTrigger className="h-10 rounded-xl border-2 text-xs font-bold dark:bg-slate-900 dark:border-slate-800 dark:text-white min-w-[150px]">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent className="dark:bg-slate-900 dark:border-slate-800">
                      <SelectItem value="ALL">All Categories</SelectItem>
                      <SelectItem value="MTN">MTN Data</SelectItem>
                      <SelectItem value="Telecel">Telecel Data</SelectItem>
                      <SelectItem value="AirtelTigo">AirtelTigo Data</SelectItem>
                      <SelectItem value="FC Mobile Points">FC Mobile Points</SelectItem>
                      <SelectItem value="FC Mobile Silver">FC Mobile Silver</SelectItem>
                      <SelectItem value="PC Games">PC Games</SelectItem>
                      <SelectItem value="Premium Apps">Premium Apps</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </CardHeader>
              <CardContent className="p-0">
                <div className="overflow-x-auto">
                  <Table>
                    <TableHeader className="bg-slate-50/50 dark:bg-slate-900/20">
                      <TableRow>
                        <TableHead className="font-black text-[10px] uppercase p-4 sm:p-6">Package Name</TableHead>
                        <TableHead className="font-black text-[10px] uppercase">Retail Price</TableHead>
                        <TableHead className="font-black text-[10px] uppercase">Default Formula</TableHead>
                        <TableHead className="font-black text-[10px] uppercase min-w-[160px]">Manual Wholesale (GHS)</TableHead>
                        <TableHead className="font-black text-[10px] uppercase min-w-[140px]">Retail Extra Fee (GHS)</TableHead>
                        <TableHead className="font-black text-[10px] uppercase min-w-[140px]">Wholesale Extra Fee (GHS)</TableHead>
                        <TableHead className="font-black text-[10px] uppercase text-right p-4 sm:p-6">Actions</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {filteredWholesaleBundles.length === 0 ? (
                        <TableRow>
                          <TableCell colSpan={7} className="text-center py-12 text-slate-500 font-bold">
                            No packages found matching search or filter.
                          </TableCell>
                        </TableRow>
                      ) : (
                        filteredWholesaleBundles.map((b) => {
                          const defaultWholesale = calculateDefaultWholesale(b);
                          const currentInput = wholesaleInputs[b.id] !== undefined
                            ? wholesaleInputs[b.id]
                            : (b.wholesalePrice != null ? String(b.wholesalePrice) : "");
                          const isCustom = b.wholesalePrice != null && b.wholesalePrice > 0;

                          const currentRetailHidden = retailHiddenInputs[b.id] !== undefined
                            ? retailHiddenInputs[b.id]
                            : (b.retailHiddenFee != null ? String(b.retailHiddenFee) : "");

                          const currentWholesaleHidden = wholesaleHiddenInputs[b.id] !== undefined
                            ? wholesaleHiddenInputs[b.id]
                            : (b.wholesaleHiddenFee != null ? String(b.wholesaleHiddenFee) : "");

                          return (
                            <TableRow key={b.id} className="hover:bg-slate-50/50 dark:hover:bg-slate-900/30">
                              <TableCell className="p-4 sm:p-6 font-bold">
                                <div className="flex items-center gap-3">
                                  <Badge className="text-[9px] font-black uppercase px-2 py-0.5 rounded-md">
                                    {b.network || b.category}
                                  </Badge>
                                  <div>
                                    <p className="text-sm font-black text-slate-900 dark:text-white">{b.name}</p>
                                    {b.dataAmount && <p className="text-xs text-slate-500 font-semibold">{b.dataAmount}</p>}
                                  </div>
                                </div>
                              </TableCell>
                              <TableCell className="font-extrabold text-sm text-slate-900 dark:text-slate-100">
                                GHS {Number(b.price).toFixed(2)}
                              </TableCell>
                              <TableCell className="text-xs font-bold text-slate-500">
                                GHS {defaultWholesale.toFixed(2)}
                              </TableCell>
                              <TableCell>
                                <div className="flex items-center gap-2">
                                  <div className="relative flex-1">
                                    <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[10px] font-bold text-slate-400">GHS</span>
                                    <Input
                                      type="number"
                                      step="0.01"
                                      placeholder={defaultWholesale.toFixed(2)}
                                      value={currentInput}
                                      onChange={(e) => {
                                        const val = e.target.value;
                                        setWholesaleInputs((prev) => ({
                                          ...prev,
                                          [b.id]: val,
                                        }));
                                      }}
                                      className="pl-9 h-9 rounded-xl text-xs font-black border-2 dark:bg-slate-900 dark:border-slate-800"
                                    />
                                  </div>
                                  {isCustom && (
                                    <Badge className="bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20 text-[9px] font-black uppercase px-1.5 py-0.5 shrink-0">
                                      Manual
                                    </Badge>
                                  )}
                                </div>
                              </TableCell>
                              <TableCell>
                                <div className="relative">
                                  <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[10px] font-bold text-slate-400">GHS</span>
                                  <Input
                                    type="number"
                                    step="0.10"
                                    min="0"
                                    placeholder="Global"
                                    value={currentRetailHidden}
                                    onChange={(e) => {
                                      const val = e.target.value;
                                      setRetailHiddenInputs((prev) => ({
                                        ...prev,
                                        [b.id]: val,
                                      }));
                                    }}
                                    className="pl-9 h-9 rounded-xl text-xs font-black border-2 dark:bg-slate-900 dark:border-slate-800"
                                  />
                                </div>
                              </TableCell>
                              <TableCell>
                                <div className="relative">
                                  <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[10px] font-bold text-slate-400">GHS</span>
                                  <Input
                                    type="number"
                                    step="0.10"
                                    min="0"
                                    placeholder="Global"
                                    value={currentWholesaleHidden}
                                    onChange={(e) => {
                                      const val = e.target.value;
                                      setWholesaleHiddenInputs((prev) => ({
                                        ...prev,
                                        [b.id]: val,
                                      }));
                                    }}
                                    className="pl-9 h-9 rounded-xl text-xs font-black border-2 dark:bg-slate-900 dark:border-slate-800"
                                  />
                                </div>
                              </TableCell>
                              <TableCell className="text-right p-4 sm:p-6">
                                <div className="flex items-center justify-end gap-1.5">
                                  <Button
                                    size="sm"
                                    onClick={() => handleSaveSingleWholesale(b.id)}
                                    className="h-8 px-3 rounded-lg text-[10px] font-black uppercase bg-primary text-secondary hover:bg-primary/90 cursor-pointer"
                                  >
                                    Save
                                  </Button>
                                  {isCustom && (
                                    <Button
                                      size="sm"
                                      variant="ghost"
                                      onClick={() => handleResetSingleWholesale(b.id)}
                                      className="h-8 px-2 rounded-lg text-[10px] font-bold text-slate-500 hover:text-red-600 hover:bg-red-50 dark:hover:bg-red-950/30 cursor-pointer"
                                      title="Reset to default formula"
                                    >
                                      Reset
                                    </Button>
                                  )}
                                </div>
                              </TableCell>
                            </TableRow>
                          );
                        })
                      )}
                    </TableBody>
                  </Table>
                </div>
              </CardContent>
            </Card>
          </div>
        </TabsContent>

        <TabsContent value="announcement" className="mt-0 outline-none">
          <Card className="rounded-3xl border-2 bg-white dark:bg-slate-950 dark:border-slate-800 overflow-hidden shadow-sm">
            <CardHeader className="p-8 border-b dark:border-slate-800 bg-slate-50 dark:bg-slate-900/50">
              <CardTitle className="text-2xl font-black text-slate-900 dark:text-white">
                Discount Settings 👑
              </CardTitle>
            </CardHeader>
            <CardContent className="p-8 pt-6">
              <form
                onSubmit={handleUpdateAnnouncement}
                className="space-y-6 max-w-2xl"
              >
                <div className="space-y-2">
                  <Label className="font-bold underline underline-offset-4 text-slate-700 dark:text-slate-300">
                    Top Bar Text
                  </Label>
                  <Input
                    value={announcement.text}
                    onChange={(e) =>
                      setAnnouncement({ ...announcement, text: e.target.value })
                    }
                    placeholder="e.g. 👑 MASSIVE DISCOUNT: Get 10GB for only GHS 10 today!"
                    className="rounded-xl h-12 border-2 dark:bg-slate-900 dark:border-slate-800 dark:text-white"
                  />
                </div>

                <div className="space-y-2">
                  <Label className="font-bold underline underline-offset-4 text-slate-700 dark:text-slate-300">
                    Background Color
                  </Label>
                  <select
                    value={announcement.color || "primary"}
                    onChange={(e) =>
                      setAnnouncement({ ...announcement, color: e.target.value })
                    }
                    className="flex h-12 w-full items-center justify-between rounded-xl border-2 border-slate-200 bg-white px-3 py-2 text-sm placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-slate-950 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-800 dark:bg-slate-950 dark:ring-offset-slate-950 dark:placeholder:text-slate-400 dark:focus:ring-slate-300"
                  >
                    <option value="primary">Primary (Blue/Purple)</option>
                    <option value="red">Red</option>
                    <option value="yellow">Yellow</option>
                    <option value="green">Green</option>
                    <option value="blue">Blue</option>
                  </select>
                </div>

                <div className="flex items-center gap-6 p-6 bg-slate-50 dark:bg-slate-900/50 rounded-2xl border-2 dark:border-slate-800">
                  <div className="flex-1">
                    <h4 className="font-black text-sm uppercase text-slate-900 dark:text-slate-100">
                      Active Status
                    </h4>
                    <p className="text-xs text-slate-500 dark:text-slate-400 font-medium">
                      When active, the top bar appears and dynamic pricing is
                      applied.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      setAnnouncement({
                        ...announcement,
                        active: !announcement.active,
                      })
                    }
                    className={`w-16 h-8 rounded-full transition-all relative ${announcement.active ? "bg-primary" : "bg-slate-200 dark:bg-slate-800"}`}
                  >
                    <div
                      className={`absolute top-1 w-6 h-6 bg-white rounded-full transition-all transform ${announcement.active ? "left-9" : "left-1"}`}
                    />
                  </button>
                </div>

                <Button
                  type="submit"
                  className="h-14 px-10 rounded-2xl font-black text-lg bg-secondary text-white shadow-lg hover:bg-primary transition-all"
                >
                  SAVE ROYAL STATUS 👑
                </Button>
              </form>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="results_checker" className="mt-0 outline-none">
          <Card className="rounded-3xl border-2 bg-white dark:bg-slate-950 dark:border-slate-800 overflow-hidden shadow-sm">
            <CardHeader className="p-8 border-b dark:border-slate-800 bg-slate-50 dark:bg-slate-900/50">
              <CardTitle className="text-2xl font-black text-slate-900 dark:text-white">
                Results Checker Settings 👑
              </CardTitle>
            </CardHeader>
            <CardContent className="p-8 space-y-8">
              {/* Inventory Stock Status Toggle */}
              <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-6 p-6 rounded-2xl border-2 border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/40">
                <div className="space-y-1 max-w-xl">
                  <h4 className="font-black text-lg text-slate-900 dark:text-white flex items-center gap-2">
                    Inventory Stock Status:{" "}
                    {rcOutOfStock ? (
                      <span className="text-red-500 font-extrabold uppercase bg-red-500/10 px-3 py-1 rounded-full text-xs">
                        Out of Stock 🚫
                      </span>
                    ) : (
                      <span className="text-emerald-500 font-extrabold uppercase bg-emerald-500/10 px-3 py-1 rounded-full text-xs">
                        In Stock & Active ✅
                      </span>
                    )}
                  </h4>
                  <p className="text-sm text-slate-500 dark:text-slate-400 font-medium">
                    When marked as Out of Stock, the Results Checker section will show a sold-out notice and disable purchases for all customers and agents.
                  </p>
                </div>

                <div className="flex items-center gap-3 w-full sm:w-auto">
                  <Button
                    type="button"
                    disabled={isUpdatingRcStock}
                    onClick={() => handleToggleRcStock(!rcOutOfStock)}
                    className={`h-12 px-6 rounded-xl font-black text-sm uppercase transition-all flex items-center gap-2 shadow-md ${
                      rcOutOfStock
                        ? "bg-emerald-600 hover:bg-emerald-700 text-white"
                        : "bg-red-600 hover:bg-red-700 text-white"
                    }`}
                  >
                    {isUpdatingRcStock ? (
                      "UPDATING..."
                    ) : rcOutOfStock ? (
                      "✅ Mark As IN STOCK"
                    ) : (
                      "🚫 Mark As OUT OF STOCK"
                    )}
                  </Button>
                </div>
              </div>

              <form
                onSubmit={handleUpdatePricePerChecker}
                className="space-y-6 max-w-2xl pt-2"
              >
                <div className="space-y-2">
                  <Label className="font-bold underline underline-offset-4 text-slate-700 dark:text-slate-300">
                    Price per Voucher (GHS)
                  </Label>
                  <Input
                    type="number"
                    min="1"
                    step="0.01"
                    value={pricePerChecker}
                    onChange={(e) => setPricePerChecker(Number(e.target.value))}
                    placeholder="e.g. 25"
                    className="rounded-xl h-12 border-2 dark:bg-slate-900 dark:border-slate-800 dark:text-white"
                  />
                  <p className="text-xs text-slate-500 dark:text-slate-400 font-medium">
                    This price is applied to WASSCE, BECE, and NOVDEC checkers dynamically.
                  </p>
                </div>

                <Button
                  type="submit"
                  disabled={isUpdatingPrice}
                  className="h-14 px-10 rounded-2xl font-black text-lg bg-secondary text-white shadow-lg hover:bg-primary transition-all flex items-center gap-2"
                >
                  {isUpdatingPrice ? "UPDATING... 👑" : "SAVE SETTINGS 👑"}
                </Button>
              </form>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="disable_free_data" className="mt-0 outline-none">
          <Card className="rounded-3xl border-2 bg-white dark:bg-slate-950 dark:border-slate-800 overflow-hidden shadow-sm">
            <CardHeader className="p-8 border-b dark:border-slate-800 bg-slate-50 dark:bg-slate-900/50">
              <CardTitle className="text-2xl font-black text-slate-900 dark:text-white flex items-center gap-3">
                <Gift className="w-7 h-7 text-amber-500" />
                Get Free Data Promo Settings 🎁
              </CardTitle>
            </CardHeader>
            <CardContent className="p-8 space-y-8">
              {/* Feature Toggle Status */}
              <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-6 p-6 rounded-2xl border-2 border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/40">
                <div className="space-y-1 max-w-xl">
                  <h4 className="font-black text-lg text-slate-900 dark:text-white flex items-center gap-2">
                    Service Status:{" "}
                    {isFreeDataDisabled ? (
                      <span className="text-red-500 font-extrabold uppercase bg-red-500/10 px-3 py-1 rounded-full text-xs">
                        Disabled (Hidden)
                      </span>
                    ) : (
                      <span className="text-emerald-500 font-extrabold uppercase bg-emerald-500/10 px-3 py-1 rounded-full text-xs">
                        Active / Enabled (Live)
                      </span>
                    )}
                  </h4>
                  <p className="text-xs text-slate-500 dark:text-slate-400 font-medium leading-relaxed">
                    Toggle switch ON (Disabled) to hide the floating "Get free data" widget across the entire live site. Toggle OFF to make the promo widget active for customers.
                  </p>
                </div>
                <div className="flex items-center gap-4 bg-white dark:bg-slate-800 p-4 rounded-xl border dark:border-slate-700 shadow-sm shrink-0">
                  <span className="text-xs font-black uppercase text-slate-700 dark:text-slate-300">
                    Disable Service
                  </span>
                  <Switch
                    checked={isFreeDataDisabled}
                    onCheckedChange={(checked) => handleSaveFreeDataSettings(checked, freeDataPrice)}
                  />
                </div>
              </div>

              {/* Service Price Configuration (Free vs Paid) */}
              <div className="p-6 rounded-2xl border-2 border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-6">
                <div className="space-y-1">
                  <h4 className="font-black text-lg text-slate-900 dark:text-white flex items-center gap-2">
                    Service Entry Fee / Spin Price (GHS) 💳
                  </h4>
                  <p className="text-xs text-slate-500 dark:text-slate-400 font-medium leading-relaxed">
                    Set the spin gate price for customers. Set to <span className="font-extrabold text-amber-500">GH₵ 0.00</span> to make the service <span className="font-bold text-emerald-500">100% FREE</span> (no Paystack payment required). Set a price above 0 (e.g. <span className="font-bold text-amber-500">GH₵ 1.00</span>) to require Paystack payment before spinning.
                  </p>
                </div>

                {/* Price Quick Presets */}
                <div className="flex flex-wrap items-center gap-3">
                  <span className="text-xs font-black uppercase text-slate-500 dark:text-slate-400">Quick Presets:</span>
                  <Button
                    type="button"
                    variant={freeDataPrice === 0 ? "default" : "outline"}
                    onClick={() => setFreeDataPrice(0)}
                    className={`h-9 px-4 rounded-xl font-black text-xs transition-all ${freeDataPrice === 0 ? "bg-emerald-500 text-slate-950 font-black shadow-md" : "hover:bg-emerald-500/10 text-emerald-600 border-emerald-500/30"}`}
                  >
                    🎁 100% FREE (GH₵ 0.00)
                  </Button>
                  <Button
                    type="button"
                    variant={freeDataPrice === 1 ? "default" : "outline"}
                    onClick={() => setFreeDataPrice(1)}
                    className={`h-9 px-4 rounded-xl font-black text-xs transition-all ${freeDataPrice === 1 ? "bg-amber-500 text-slate-950 font-black shadow-md" : ""}`}
                  >
                    💳 GH₵ 1.00
                  </Button>
                  <Button
                    type="button"
                    variant={freeDataPrice === 2 ? "default" : "outline"}
                    onClick={() => setFreeDataPrice(2)}
                    className={`h-9 px-4 rounded-xl font-black text-xs transition-all ${freeDataPrice === 2 ? "bg-amber-500 text-slate-950 font-black shadow-md" : ""}`}
                  >
                    💳 GH₵ 2.00
                  </Button>
                  <Button
                    type="button"
                    variant={freeDataPrice === 5 ? "default" : "outline"}
                    onClick={() => setFreeDataPrice(5)}
                    className={`h-9 px-4 rounded-xl font-black text-xs transition-all ${freeDataPrice === 5 ? "bg-amber-500 text-slate-950 font-black shadow-md" : ""}`}
                  >
                    💳 GH₵ 5.00
                  </Button>
                </div>

                {/* Custom Price Input */}
                <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-4 max-w-md pt-2">
                  <div className="relative flex-1">
                    <span className="absolute left-4 top-1/2 -translate-y-1/2 font-black text-slate-400 text-sm">
                      GH₵
                    </span>
                    <Input
                      type="number"
                      step="0.5"
                      min="0"
                      value={freeDataPrice}
                      onChange={(e) => setFreeDataPrice(Math.max(0, parseFloat(e.target.value) || 0))}
                      placeholder="0.00"
                      className="h-14 pl-14 pr-4 rounded-2xl border-2 font-mono text-lg font-black dark:border-slate-700 bg-slate-50 dark:bg-slate-800"
                    />
                  </div>

                  <Button
                    type="button"
                    disabled={isUpdatingPrice}
                    onClick={() => handleSaveFreeDataSettings(isFreeDataDisabled, freeDataPrice)}
                    className="h-14 px-8 rounded-2xl font-black text-sm bg-amber-500 hover:bg-amber-600 text-slate-950 shadow-md transition-all flex items-center justify-center gap-2 shrink-0 cursor-pointer"
                  >
                    {isUpdatingPrice ? (
                      <>
                        <Loader2 className="w-5 h-5 animate-spin" /> SAVING...
                      </>
                    ) : (
                      <>
                        SAVE SETTINGS 🎁
                      </>
                    )}
                  </Button>
                </div>

                {/* Mode Indicator Banner */}
                <div className={`p-4 rounded-xl border flex items-center gap-3 text-xs font-bold ${freeDataPrice <= 0 ? "bg-emerald-500/10 border-emerald-500/30 text-emerald-600 dark:text-emerald-400" : "bg-amber-500/10 border-amber-500/30 text-amber-600 dark:text-amber-400"}`}>
                  <Sparkles className="w-5 h-5 shrink-0" />
                  <span>
                    {freeDataPrice <= 0 ? (
                      <>Current Mode: <strong className="uppercase">100% Free Promo</strong>. Customers spin directly without paying.</>
                    ) : (
                      <>Current Mode: <strong className="uppercase">Paid Promo (GH₵{freeDataPrice.toFixed(2)})</strong>. Customers pay GH₵{freeDataPrice.toFixed(2)} via Paystack before spinning.</>
                    )}
                  </span>
                </div>
              </div>
            </CardContent>
          </Card>

          {/* Referral & Share Promo Settings Card */}
          <Card className="rounded-3xl border-2 bg-white dark:bg-slate-950 dark:border-slate-800 overflow-hidden shadow-sm mt-6">
            <CardHeader className="p-8 border-b dark:border-slate-800 bg-slate-50 dark:bg-slate-900/50">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <CardTitle className="text-2xl font-black text-slate-900 dark:text-white flex items-center gap-3">
                  <Share2 className="w-7 h-7 text-amber-500" />
                  Referral & Share Promo Settings 👑
                </CardTitle>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => window.dispatchEvent(new CustomEvent('OPEN_REFERRAL_MODAL'))}
                  className="rounded-xl border-amber-500/40 text-amber-600 dark:text-amber-400 font-bold text-xs hover:bg-amber-500/10 cursor-pointer self-start sm:self-auto"
                >
                  <Sparkles className="w-3.5 h-3.5 mr-1.5" />
                  Preview Promo Modal
                </Button>
              </div>
            </CardHeader>
            <CardContent className="p-8 space-y-8">
              {/* Feature Toggle Status */}
              <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-6 p-6 rounded-2xl border-2 border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/40">
                <div className="space-y-1 max-w-xl">
                  <h4 className="font-black text-lg text-slate-900 dark:text-white flex items-center gap-2">
                    Referral Promo Status:{" "}
                    {isReferralPromoDisabled ? (
                      <span className="text-red-500 font-extrabold uppercase bg-red-500/10 px-3 py-1 rounded-full text-xs">
                        Disabled (Hidden)
                      </span>
                    ) : (
                      <span className="text-emerald-500 font-extrabold uppercase bg-emerald-500/10 px-3 py-1 rounded-full text-xs">
                        Active / Enabled (Live)
                      </span>
                    )}
                  </h4>
                  <p className="text-xs text-slate-500 dark:text-slate-400 font-medium leading-relaxed">
                    Toggle switch ON (Disabled) to hide the Referral & Share Promo popup and banners across the site. Toggle OFF to make the referral promotion active for customers.
                  </p>
                </div>
                <div className="flex items-center gap-4 bg-white dark:bg-slate-800 p-4 rounded-xl border dark:border-slate-700 shadow-sm shrink-0">
                  <span className="text-xs font-black uppercase text-slate-700 dark:text-slate-300">
                    Disable Promo
                  </span>
                  <Switch
                    checked={isReferralPromoDisabled}
                    onCheckedChange={(checked) => handleSaveReferralPromoSettings(checked, referralRewardText)}
                  />
                </div>
              </div>

              {/* Promo Reward Text Customization & Reward Tiers */}
              <div className="p-6 rounded-2xl border-2 border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-6">
                <div className="space-y-1">
                  <h4 className="font-black text-lg text-slate-900 dark:text-white flex items-center gap-2">
                    Promotional Reward Description 📢
                  </h4>
                  <p className="text-xs text-slate-500 dark:text-slate-400 font-medium leading-relaxed">
                    Customize the message shown to customers inside the popup explaining what they earn by referring friends.
                  </p>
                </div>

                <div className="space-y-3">
                  <Input
                    type="text"
                    value={referralRewardText}
                    onChange={(e) => setReferralRewardText(e.target.value)}
                    placeholder="e.g. Invite your friends to buy data from DATAGHANAnow and earn FREE DATA!"
                    className="h-12 px-4 rounded-xl border-2 font-medium text-sm dark:border-slate-700 bg-slate-50 dark:bg-slate-800"
                  />
                </div>

                {/* Reward Levels & Thresholds Configuration */}
                <div className="pt-2 border-t dark:border-slate-800 space-y-3">
                  <div className="space-y-1">
                    <h4 className="font-black text-sm text-slate-900 dark:text-white flex items-center gap-2">
                      <Gift className="w-4 h-4 text-amber-500" />
                      Referral Reward Tiers & Thresholds (Editable) 👑
                    </h4>
                    <p className="text-xs text-slate-500 dark:text-slate-400 font-medium leading-relaxed">
                      Configure reward thresholds and reward amounts shown to customers (e.g. 1 friend = 1GB FREE DATA, 3 friends = 3GB FREE DATA, 5 friends = 5GB FREE DATA, 10 friends = 10GB FREE DATA).
                    </p>
                  </div>
                  <Input
                    type="text"
                    value={referralRewardTiers}
                    onChange={(e) => setReferralRewardTiers(e.target.value)}
                    placeholder="1 friend = 1GB, 3 friends = 3GB, 5 friends = 5GB, 10 friends = 10GB"
                    className="h-12 px-4 rounded-xl border-2 font-medium text-sm dark:border-slate-700 bg-slate-50 dark:bg-slate-800"
                  />
                </div>

                <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 pt-2">
                  <div className="text-xs text-slate-500 dark:text-slate-400 font-medium">
                    Base Website: <strong className="font-mono text-amber-500">www.dataghananow.com</strong> | Link format: <span className="font-mono">https://www.dataghananow.com/?ref=UNIQUE_CODE</span>
                  </div>

                  <Button
                    type="button"
                    disabled={isUpdatingReferralPromo}
                    onClick={() => handleSaveReferralPromoSettings(isReferralPromoDisabled, referralRewardText, referralRewardTiers)}
                    className="h-11 px-6 rounded-xl font-black text-xs bg-amber-500 hover:bg-amber-600 text-slate-950 shadow-md transition-all flex items-center justify-center gap-2 shrink-0 cursor-pointer"
                  >
                    {isUpdatingReferralPromo ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin" /> SAVING...
                      </>
                    ) : (
                      <>
                        SAVE REFERRAL SETTINGS 👑
                      </>
                    )}
                  </Button>
                </div>
              </div>

              {/* Referrals & Rewards Ledger Table */}
              <div className="p-6 rounded-2xl border-2 border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 space-y-4">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  <div>
                    <h4 className="font-black text-lg text-slate-900 dark:text-white flex items-center gap-2">
                      <Users className="w-5 h-5 text-amber-500" />
                      Recorded Referrals & Rewards ({allReferralsList.length}) 👑
                    </h4>
                    <p className="text-xs text-slate-500 dark:text-slate-400 font-medium">
                      Audit referring customers, referred customers, qualifying purchases, and reward delivery status.
                    </p>
                  </div>
                </div>

                {allReferralsList.length === 0 ? (
                  <div className="p-8 text-center text-slate-400 font-medium text-xs bg-slate-50 dark:bg-slate-800/40 rounded-xl border border-dashed border-slate-300 dark:border-slate-700">
                    No referral purchases recorded yet. When referred visitors complete paid data orders, they will appear here.
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs border-collapse">
                      <thead>
                        <tr className="border-b dark:border-slate-800 text-slate-400 font-bold uppercase text-[10px]">
                          <th className="py-2.5 px-3">Referrer Code</th>
                          <th className="py-2.5 px-3">Referred Customer</th>
                          <th className="py-2.5 px-3">Order Bundle</th>
                          <th className="py-2.5 px-3">Reward Status</th>
                          <th className="py-2.5 px-3 text-right">Action</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y dark:divide-slate-800">
                        {allReferralsList.map((ref) => (
                          <tr key={ref.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/50">
                            <td className="py-3 px-3 font-mono font-bold text-amber-500">{ref.referrerCode || "CODE"}</td>
                            <td className="py-3 px-3 font-medium text-slate-900 dark:text-slate-200">
                              <div>{ref.purchaserEmail || ref.purchaserName || "Customer"}</div>
                              <div className="text-[10px] text-slate-400 font-mono">UID: {ref.purchaserUid?.slice(0, 8)}</div>
                            </td>
                            <td className="py-3 px-3 text-slate-600 dark:text-slate-300">
                              <div>{ref.bundle || "Data Bundle"}</div>
                              <div className="text-[10px] text-emerald-500 font-bold">GH₵{ref.orderAmount || 0}</div>
                            </td>
                            <td className="py-3 px-3">
                              <span className={`px-2 py-0.5 rounded-full text-[10px] font-black uppercase ${
                                ref.rewardDelivered
                                  ? "bg-emerald-500/10 text-emerald-500 border border-emerald-500/30"
                                  : "bg-amber-500/10 text-amber-500 border border-amber-500/30"
                              }`}>
                                {ref.rewardDelivered ? "Delivered" : "Pending Reward"}
                              </span>
                            </td>
                            <td className="py-3 px-3 text-right">
                              {!ref.rewardDelivered ? (
                                <Button
                                  size="sm"
                                  onClick={async () => {
                                    try {
                                      await updateDoc(doc(db, "referrals", ref.id), {
                                        rewardDelivered: true,
                                        rewardStatus: "delivered",
                                        deliveredAt: serverTimestamp(),
                                      });
                                      toast.success("Reward marked as delivered! 👑");
                                    } catch (e) {
                                      toast.error("Could not update reward status.");
                                    }
                                  }}
                                  className="h-7 px-2.5 rounded-lg text-[10px] font-bold bg-emerald-500 hover:bg-emerald-600 text-white"
                                >
                                  Mark Delivered
                                </Button>
                              ) : (
                                <span className="text-[10px] text-slate-400 font-bold">✓ Complete</span>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="fast_delivery" className="mt-0 outline-none space-y-6">
          <Card className="rounded-3xl border-2 bg-white dark:bg-slate-950 dark:border-slate-800 overflow-hidden shadow-sm">
            <CardHeader className="p-6 md:p-8 border-b dark:border-slate-800 bg-slate-50 dark:bg-slate-900/50">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div>
                  <CardTitle className="text-2xl font-black text-slate-900 dark:text-white flex items-center gap-3">
                    <Zap className="w-7 h-7 text-amber-500 fill-amber-500" />
                    FAST DELIVERY SETTINGS ⚡
                  </CardTitle>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 font-bold">
                    Independent Fast Delivery controls for normal customers and agents (MTN only).
                  </p>
                </div>

                {/* Status overview */}
                <div className="flex flex-wrap gap-2.5">
                  <div className="px-3.5 py-2 rounded-xl border bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 text-xs font-black flex items-center gap-2 shadow-sm">
                    <span className="text-slate-500 uppercase text-[10px] tracking-wider">Customer Fast Delivery:</span>
                    <span className={customerFastDeliveryEnabled ? "text-amber-500 font-black" : "text-slate-400 font-bold"}>
                      {customerFastDeliveryEnabled ? "ON" : "OFF"}
                    </span>
                    <span className="text-slate-300 dark:text-slate-700">|</span>
                    <span className="text-slate-900 dark:text-white font-mono font-black">
                      GH₵{customerFastDeliveryFee.toFixed(2)}
                    </span>
                  </div>
                  <div className="px-3.5 py-2 rounded-xl border bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 text-xs font-black flex items-center gap-2 shadow-sm">
                    <span className="text-slate-500 uppercase text-[10px] tracking-wider">Agent Fast Delivery:</span>
                    <span className={agentFastDeliveryEnabled ? "text-amber-500 font-black" : "text-slate-400 font-bold"}>
                      {agentFastDeliveryEnabled ? "ON" : "OFF"}
                    </span>
                    <span className="text-slate-300 dark:text-slate-700">|</span>
                    <span className="text-slate-900 dark:text-white font-mono font-black">
                      GH₵{agentFastDeliveryFee.toFixed(2)}
                    </span>
                  </div>
                </div>
              </div>
            </CardHeader>

            <CardContent className="p-6 md:p-8 space-y-8">
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-8">
                {/* A. CUSTOMER SETTINGS */}
                <div className="p-6 rounded-2xl border-2 border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-900/40 flex flex-col justify-between space-y-6">
                  <div className="space-y-4">
                    <div className="flex items-center justify-between border-b pb-3 dark:border-slate-800">
                      <div>
                        <h3 className="text-lg font-black text-slate-900 dark:text-white flex items-center gap-2">
                          <Zap className="w-5 h-5 text-amber-500 fill-amber-500" />
                          Customer Fast Delivery ⚡
                        </h3>
                        <p className="text-[11px] font-bold text-slate-500 dark:text-slate-400 mt-0.5">
                          Controls Fast Delivery for normal retail customers (MTN only).
                        </p>
                      </div>
                      <Badge className={customerFastDeliveryEnabled ? "bg-amber-400 text-slate-950 font-black" : "bg-slate-200 dark:bg-slate-800 text-slate-500 font-bold"}>
                        {customerFastDeliveryEnabled ? "ENABLED" : "DISABLED"}
                      </Badge>
                    </div>

                    {/* Enable Customer Fast Delivery Switch */}
                    <div className="flex items-center justify-between p-4 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                      <div>
                        <Label className="font-black text-sm text-slate-900 dark:text-white">
                          Enable Customer Fast Delivery
                        </Label>
                        <p className="text-xs text-slate-500 dark:text-slate-400 font-medium">
                          Show Fast Delivery toggle on MTN data bundles in customer store
                        </p>
                      </div>
                      <button
                        type="button"
                        id="toggle-customer-fast-delivery-admin"
                        onClick={() => setCustomerFastDeliveryEnabled(!customerFastDeliveryEnabled)}
                        className={`relative inline-flex h-7 w-14 items-center rounded-full transition-colors focus:outline-none cursor-pointer ${
                          customerFastDeliveryEnabled ? "bg-amber-400" : "bg-slate-300 dark:bg-slate-700"
                        }`}
                        aria-label="Toggle Customer Fast Delivery"
                      >
                        <span
                          className={`inline-block h-5 w-5 transform rounded-full bg-slate-950 transition-transform ${
                            customerFastDeliveryEnabled ? "translate-x-8" : "translate-x-1"
                          }`}
                        />
                      </button>
                    </div>

                    {/* Customer Fast Delivery Fee Input */}
                    <div className="space-y-2">
                      <Label className="font-bold uppercase tracking-wider text-xs text-slate-700 dark:text-slate-300">
                        Customer Fast Delivery Fee
                      </Label>
                      <div className="relative">
                        <span className="absolute left-4 top-1/2 -translate-y-1/2 font-black text-slate-400">GH₵</span>
                        <Input
                          type="number"
                          min="0"
                          step="0.05"
                          value={customerFastDeliveryFeeInput}
                          onChange={(e) => setCustomerFastDeliveryFeeInput(Number(e.target.value))}
                          placeholder="1.50"
                          className="rounded-xl h-12 pl-14 font-black text-base border-2 dark:bg-slate-900 dark:border-slate-800 dark:text-white"
                        />
                      </div>
                      <p className="text-xs text-slate-500 dark:text-slate-400 font-medium">
                        Current configured fee: <span className="font-black text-amber-500">GH₵ {customerFastDeliveryFee.toFixed(2)}</span>
                      </p>
                    </div>
                  </div>

                  <Button
                    type="button"
                    onClick={handleSaveCustomerFastDelivery}
                    disabled={isUpdatingCustomerFastDelivery}
                    className="w-full h-12 rounded-xl font-black text-sm bg-amber-400 hover:bg-amber-300 text-slate-950 shadow-md transition-all flex items-center justify-center gap-2 cursor-pointer"
                  >
                    {isUpdatingCustomerFastDelivery ? "SAVING..." : "Save Customer Settings ⚡"}
                  </Button>
                </div>

                {/* B. AGENT SETTINGS */}
                <div className="p-6 rounded-2xl border-2 border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-900/40 flex flex-col justify-between space-y-6">
                  <div className="space-y-4">
                    <div className="flex items-center justify-between border-b pb-3 dark:border-slate-800">
                      <div>
                        <h3 className="text-lg font-black text-slate-900 dark:text-white flex items-center gap-2">
                          <Zap className="w-5 h-5 text-amber-500 fill-amber-500" />
                          Agent Fast Delivery ⚡👨‍💼
                        </h3>
                        <p className="text-[11px] font-bold text-slate-500 dark:text-slate-400 mt-0.5">
                          Controls Fast Delivery for Agent Stores and wholesale agents (MTN only).
                        </p>
                      </div>
                      <Badge className={agentFastDeliveryEnabled ? "bg-amber-400 text-slate-950 font-black" : "bg-slate-200 dark:bg-slate-800 text-slate-500 font-bold"}>
                        {agentFastDeliveryEnabled ? "ENABLED" : "DISABLED"}
                      </Badge>
                    </div>

                    {/* Enable Agent Fast Delivery Switch */}
                    <div className="flex items-center justify-between p-4 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                      <div>
                        <Label className="font-black text-sm text-slate-900 dark:text-white">
                          Enable Agent Fast Delivery
                        </Label>
                        <p className="text-xs text-slate-500 dark:text-slate-400 font-medium">
                          Show Fast Delivery toggle on MTN data bundles in Agent Stores
                        </p>
                      </div>
                      <button
                        type="button"
                        id="toggle-agent-fast-delivery-admin"
                        onClick={() => setAgentFastDeliveryEnabled(!agentFastDeliveryEnabled)}
                        className={`relative inline-flex h-7 w-14 items-center rounded-full transition-colors focus:outline-none cursor-pointer ${
                          agentFastDeliveryEnabled ? "bg-amber-400" : "bg-slate-300 dark:bg-slate-700"
                        }`}
                        aria-label="Toggle Agent Fast Delivery"
                      >
                        <span
                          className={`inline-block h-5 w-5 transform rounded-full bg-slate-950 transition-transform ${
                            agentFastDeliveryEnabled ? "translate-x-8" : "translate-x-1"
                          }`}
                        />
                      </button>
                    </div>

                    {/* Agent Fast Delivery Fee Input */}
                    <div className="space-y-2">
                      <Label className="font-bold uppercase tracking-wider text-xs text-slate-700 dark:text-slate-300">
                        Agent Fast Delivery Fee
                      </Label>
                      <div className="relative">
                        <span className="absolute left-4 top-1/2 -translate-y-1/2 font-black text-slate-400">GH₵</span>
                        <Input
                          type="number"
                          min="0"
                          step="0.05"
                          value={agentFastDeliveryFeeInput}
                          onChange={(e) => setAgentFastDeliveryFeeInput(Number(e.target.value))}
                          placeholder="1.00"
                          className="rounded-xl h-12 pl-14 font-black text-base border-2 dark:bg-slate-900 dark:border-slate-800 dark:text-white"
                        />
                      </div>
                      <p className="text-xs text-slate-500 dark:text-slate-400 font-medium">
                        Current configured fee: <span className="font-black text-amber-500">GH₵ {agentFastDeliveryFee.toFixed(2)}</span>
                      </p>
                    </div>
                  </div>

                  <Button
                    type="button"
                    onClick={handleSaveAgentFastDelivery}
                    disabled={isUpdatingAgentFastDelivery}
                    className="w-full h-12 rounded-xl font-black text-sm bg-amber-400 hover:bg-amber-300 text-slate-950 shadow-md transition-all flex items-center justify-center gap-2 cursor-pointer"
                  >
                    {isUpdatingAgentFastDelivery ? "SAVING..." : "Save Agent Settings ⚡"}
                  </Button>
                </div>
              </div>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="airtime_settings" className="mt-0 outline-none space-y-6">
          <Card className="rounded-3xl border-2 overflow-hidden bg-white dark:bg-slate-950 dark:border-slate-800 shadow-sm">
            <CardHeader className="bg-slate-50 dark:bg-slate-900/50 border-b dark:border-slate-800 p-6">
              <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
                <div>
                  <CardTitle className="text-xl font-black flex items-center gap-2 text-slate-900 dark:text-white">
                    <PhoneCall className="w-5 h-5 text-amber-500" />
                    MTN Airtime Service Settings 📞🇬🇭
                  </CardTitle>
                  <CardDescription className="text-xs font-bold text-slate-500 dark:text-slate-400 mt-1">
                    Control the customer-facing direct MTN airtime top-up service, live availability, and platform service charge.
                  </CardDescription>
                </div>
                <Badge className={airtimeEnabled ? "bg-amber-400 text-slate-950 font-black" : "bg-slate-200 dark:bg-slate-800 text-slate-500 font-bold"}>
                  {airtimeEnabled ? "SERVICE ACTIVE 🟢" : "SERVICE PAUSED 🔴"}
                </Badge>
              </div>
            </CardHeader>
            <CardContent className="p-6 space-y-8">
              {/* Stat Summary Cards */}
              <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
                <div className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800">
                  <p className="text-[10px] font-black uppercase tracking-wider text-slate-500 dark:text-slate-400">Total Airtime Orders</p>
                  <h4 className="text-2xl font-black text-slate-900 dark:text-white mt-1">
                    {orders.filter(o => o.serviceType === 'airtime' || o.category === 'Airtime').length}
                  </h4>
                  <span className="text-[10px] text-slate-400 font-bold">All-time transactions</span>
                </div>
                <div className="p-4 rounded-2xl bg-amber-500/10 border border-amber-500/30">
                  <p className="text-[10px] font-black uppercase tracking-wider text-amber-700 dark:text-amber-400">Awaiting Delivery</p>
                  <h4 className="text-2xl font-black text-amber-600 dark:text-amber-400 mt-1">
                    {orders.filter(o => (o.serviceType === 'airtime' || o.category === 'Airtime') && (o.status === 'paid' || o.status === 'processing' || o.status === 'pending' || o.status === 'accepted')).length}
                  </h4>
                  <span className="text-[10px] text-amber-700/70 dark:text-amber-400/70 font-bold">Pending admin dispatch</span>
                </div>
                <div className="p-4 rounded-2xl bg-emerald-500/10 border border-emerald-500/30">
                  <p className="text-[10px] font-black uppercase tracking-wider text-emerald-700 dark:text-emerald-400">Delivered Top-Ups</p>
                  <h4 className="text-2xl font-black text-emerald-600 dark:text-emerald-400 mt-1">
                    {orders.filter(o => (o.serviceType === 'airtime' || o.category === 'Airtime') && (o.status === 'delivered' || o.status === 'completed')).length}
                  </h4>
                  <span className="text-[10px] text-emerald-700/70 dark:text-emerald-400/70 font-bold">Fulfilled successfully</span>
                </div>
                <div className="p-4 rounded-2xl bg-[#0B132B] text-white border border-amber-500/30">
                  <p className="text-[10px] font-black uppercase tracking-wider text-amber-400">Current Service Fee</p>
                  <h4 className="text-2xl font-black text-white mt-1">
                    GH₵ {airtimeServiceFee.toFixed(2)}
                  </h4>
                  <span className="text-[10px] text-slate-400 font-bold">Per airtime purchase</span>
                </div>
              </div>

              {/* Main Configuration Grid */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                {/* 1. Availability Card */}
                <div className="p-6 rounded-2xl border-2 border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-900/40 space-y-6">
                  <div>
                    <h3 className="text-base font-black text-slate-900 dark:text-white flex items-center gap-2">
                      <Zap className="w-4 h-4 text-amber-500 fill-amber-500" />
                      Live Service Toggle
                    </h3>
                    <p className="text-[11px] font-bold text-slate-500 dark:text-slate-400 mt-0.5">
                      Enable or temporarily disable the Airtime top-up option across the website.
                    </p>
                  </div>

                  <div className="flex items-center justify-between p-4 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
                    <div>
                      <Label className="font-black text-sm text-slate-900 dark:text-white">
                        Airtime Service Status
                      </Label>
                      <p className="text-xs text-slate-500 dark:text-slate-400">
                        {airtimeEnabled ? "Customers can purchase airtime instantly" : "Service is paused (orders disabled)"}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => setAirtimeEnabled(!airtimeEnabled)}
                      className={`relative inline-flex h-7 w-14 items-center rounded-full transition-colors cursor-pointer ${
                        airtimeEnabled ? "bg-emerald-500" : "bg-slate-300 dark:bg-slate-700"
                      }`}
                    >
                      <span
                        className={`inline-block h-5 w-5 transform rounded-full bg-white transition-transform ${
                          airtimeEnabled ? "translate-x-8" : "translate-x-1"
                        }`}
                      />
                    </button>
                  </div>

                  <div className="p-4 rounded-xl bg-amber-500/10 border border-amber-500/20 text-xs text-amber-900 dark:text-amber-200 space-y-1">
                    <p className="font-bold flex items-center gap-1.5">
                      <PhoneCall className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
                      MTN Ghana Direct Top-Up
                    </p>
                    <p className="text-[11px] opacity-90 leading-relaxed">
                      Customers enter their MTN phone number (024, 025, 053, 054, 055, 059) and any amount between GH₵1 and GH₵500.
                    </p>
                  </div>
                </div>

                {/* 2. Service Charge Fee Card */}
                <div className="p-6 rounded-2xl border-2 border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-900/40 space-y-6">
                  <div>
                    <h3 className="text-base font-black text-slate-900 dark:text-white flex items-center gap-2">
                      <DollarSign className="w-4 h-4 text-emerald-500" />
                      Service Charge Configuration
                    </h3>
                    <p className="text-[11px] font-bold text-slate-500 dark:text-slate-400 mt-0.5">
                      The fixed fee added on top of the airtime amount (e.g. GH₵10 Airtime + GH₵1 Fee = GH₵11 Total).
                    </p>
                  </div>

                  <div className="space-y-2">
                    <Label className="font-black text-xs uppercase tracking-wider text-slate-700 dark:text-slate-300">
                      Service Charge Fee (GH₵)
                    </Label>
                    <div className="relative">
                      <span className="absolute left-4 top-1/2 -translate-y-1/2 font-black text-slate-400">GH₵</span>
                      <Input
                        type="number"
                        min="0"
                        step="0.10"
                        value={airtimeServiceFeeInput}
                        onChange={(e) => setAirtimeServiceFeeInput(Number(e.target.value))}
                        placeholder="1.00"
                        className="rounded-xl h-12 pl-14 font-black text-base border-2 dark:bg-slate-900 dark:border-slate-800 dark:text-white"
                      />
                    </div>
                    <p className="text-xs text-slate-500 dark:text-slate-400 font-medium">
                      Currently active fee: <span className="font-black text-amber-500">GH₵ {airtimeServiceFee.toFixed(2)}</span>
                    </p>
                  </div>

                  <Button
                    type="button"
                    onClick={handleSaveAirtimeSettings}
                    disabled={isUpdatingAirtimeSettings}
                    className="w-full h-12 rounded-xl font-black text-sm bg-amber-400 hover:bg-amber-300 text-slate-950 shadow-md transition-all flex items-center justify-center gap-2 cursor-pointer"
                  >
                    {isUpdatingAirtimeSettings ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin" />
                        SAVING AIRTIME SETTINGS...
                      </>
                    ) : (
                      "Save Airtime Settings 📞👑"
                    )}
                  </Button>
                </div>
              </div>

              {/* Processing Workflow Guide */}
              <div className="p-6 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/40">
                <h4 className="text-sm font-black text-slate-900 dark:text-white uppercase tracking-wider mb-2 flex items-center gap-2">
                  <ShieldCheck className="w-4 h-4 text-primary" />
                  Manual Airtime Order Processing Workflow
                </h4>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 text-xs text-slate-600 dark:text-slate-400">
                  <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/50 border dark:border-slate-700/50">
                    <span className="font-black text-amber-500 block mb-1">1. Payment & Queue</span>
                    Customer pays securely via Paystack. Order appears in real time under <strong>Orders Activity 👑</strong> (click the <strong>Airtime</strong> filter pill).
                  </div>
                  <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/50 border dark:border-slate-700/50">
                    <span className="font-black text-amber-500 block mb-1">2. Copy & Top-Up</span>
                    Click <strong>Copy</strong> next to the customer's MTN number and transfer the requested airtime amount via your MTN MoMo / merchant line.
                  </div>
                  <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/50 border dark:border-slate-700/50">
                    <span className="font-black text-amber-500 block mb-1">3. Deliver</span>
                    Click <strong>Deliver 🚚</strong> to mark the order as delivered. The customer sees their order completed instantly in their account order history.
                  </div>
                </div>
              </div>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="users" className="mt-0 outline-none">
          {/* Customer Stats Cards */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-6 mb-8">
            <Card className="rounded-2xl border bg-white dark:bg-slate-900 shadow-sm p-6 flex items-center gap-4">
              <div className="p-3 rounded-xl bg-primary/10 text-primary">
                <Users className="w-6 h-6" />
              </div>
              <div>
                <p className="text-[10px] font-black uppercase tracking-wider text-slate-500 dark:text-slate-400">Total Registered Customers</p>
                <h3 className="text-xl font-black text-slate-900 dark:text-white mt-1">{totalRegistered}</h3>
                <span className="text-[10px] text-slate-400 font-bold">Unique customer accounts</span>
              </div>
            </Card>

            <Card className="rounded-2xl border bg-white dark:bg-slate-900 shadow-sm p-6 flex items-center gap-4">
              <div className="p-3 rounded-xl bg-red-500/10 text-red-500">
                <Globe className="w-6 h-6" />
              </div>
              <div>
                <p className="text-[10px] font-black uppercase tracking-wider text-slate-500 dark:text-slate-400">Google / Gmail Accounts</p>
                <h3 className="text-xl font-black text-slate-900 dark:text-white mt-1">{totalGoogleCustomers}</h3>
                <span className="text-[10px] text-red-500/80 font-bold">
                  {totalRegistered > 0 ? `${((totalGoogleCustomers / totalRegistered) * 100).toFixed(0)}% of total users` : "0%"}
                </span>
              </div>
            </Card>

            <Card className="rounded-2xl border bg-white dark:bg-slate-900 shadow-sm p-6 flex items-center gap-4">
              <div className="p-3 rounded-xl bg-emerald-500/10 text-emerald-500">
                <Wallet className="w-6 h-6" />
              </div>
              <div>
                <p className="text-[10px] font-black uppercase tracking-wider text-slate-500 dark:text-slate-400">Total Wallet Balances</p>
                <h3 className="text-xl font-black text-slate-900 dark:text-white mt-1">GHS {totalWalletBalances.toFixed(2)}</h3>
                <span className="text-[10px] text-emerald-600 dark:text-emerald-400 font-bold">Live customer funds</span>
              </div>
            </Card>

            <Card className="rounded-2xl border bg-white dark:bg-slate-900 shadow-sm p-6 flex items-center gap-4">
              <div className="p-3 rounded-xl bg-indigo-500/10 text-indigo-500">
                <ShoppingBag className="w-6 h-6" />
              </div>
              <div>
                <p className="text-[10px] font-black uppercase tracking-wider text-slate-500 dark:text-slate-400">Successful Orders</p>
                <h3 className="text-xl font-black text-slate-900 dark:text-white mt-1">{totalCompletedOrders}</h3>
                <span className="text-[10px] text-indigo-500 font-bold">{totalAgents} active agent stores</span>
              </div>
            </Card>
          </div>

          {/* Search, Filters & Action Controls */}
          <div className="flex flex-col gap-4 mb-6 p-5 bg-slate-50 dark:bg-slate-900/40 rounded-3xl border dark:border-slate-800">
            <div className="flex flex-col lg:flex-row gap-4 items-stretch lg:items-center justify-between">
              {/* Search Bar */}
              <div className="relative flex-1">
                <Search className="absolute left-3.5 top-3.5 h-4 w-4 text-slate-400" />
                <Input
                  placeholder="Search customer by email, Gmail, name, phone, or User ID / UID..."
                  value={customerSearchQuery}
                  onChange={(e) => {
                    setCustomerSearchQuery(e.target.value);
                    setCustomerPage(1);
                  }}
                  className="pl-10 h-11 rounded-xl bg-white dark:bg-slate-950 focus-visible:ring-primary border-slate-200 dark:border-slate-800 font-medium text-sm"
                />
                {customerSearchQuery && (
                  <button
                    onClick={() => {
                      setCustomerSearchQuery("");
                      setCustomerPage(1);
                    }}
                    className="absolute right-3.5 top-3.5 text-xs text-slate-400 hover:text-slate-600 font-bold"
                  >
                    Clear
                  </button>
                )}
              </div>

              {/* Action Buttons */}
              <div className="flex items-center gap-2.5 shrink-0 flex-wrap">
                <Button
                  onClick={handleCopyAllCustomerEmails}
                  variant="outline"
                  className="h-11 rounded-xl bg-white dark:bg-slate-950 border-slate-200 dark:border-slate-800 font-bold text-xs flex items-center gap-2 hover:bg-primary/10 hover:text-primary transition-colors cursor-pointer"
                  title="Copy all customer emails in current filter"
                >
                  <Copy className="w-4 h-4" />
                  <span>Copy All Filtered Emails</span>
                  <Badge className="bg-primary/20 text-primary hover:bg-primary/20 text-[10px] px-1.5 py-0 font-mono">
                    {filteredUsers.length}
                  </Badge>
                </Button>

                <Button
                  onClick={handleRefreshCustomers}
                  disabled={isRefreshingCustomers}
                  variant="outline"
                  className="h-11 rounded-xl bg-white dark:bg-slate-950 border-slate-200 dark:border-slate-800 font-bold text-xs flex items-center gap-2 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                  title="Refresh customer database"
                >
                  <RefreshCw className={`w-4 h-4 ${isRefreshingCustomers ? "animate-spin text-primary" : ""}`} />
                  <span>Refresh</span>
                </Button>
              </div>
            </div>

            {/* Filter & Sorting Controls */}
            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-3 pt-2 border-t dark:border-slate-800/60">
              {/* Role Filter */}
              <div>
                <label className="text-[10px] font-black uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1 block">
                  Customer Role
                </label>
                <Select
                  value={customerRoleFilter}
                  onValueChange={(val: any) => {
                    setCustomerRoleFilter(val);
                    setCustomerPage(1);
                  }}
                >
                  <SelectTrigger className="h-10 rounded-xl bg-white dark:bg-slate-950 border-slate-200 dark:border-slate-800 font-bold text-xs">
                    <SelectValue placeholder="Filter Role" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All Roles ({allCustomers.length})</SelectItem>
                    <SelectItem value="user">Regular Customers ({allCustomers.filter(u => u.role === 'user' && !u.isAgent).length})</SelectItem>
                    <SelectItem value="agent">Agents Only ({allCustomers.filter(u => u.isAgent).length})</SelectItem>
                    <SelectItem value="admin">Admins Only ({allCustomers.filter(u => u.role === 'admin').length})</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              {/* Provider Filter */}
              <div>
                <label className="text-[10px] font-black uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1 block">
                  Auth Provider / Email Type
                </label>
                <Select
                  value={customerProviderFilter}
                  onValueChange={(val: any) => {
                    setCustomerProviderFilter(val);
                    setCustomerPage(1);
                  }}
                >
                  <SelectTrigger className="h-10 rounded-xl bg-white dark:bg-slate-950 border-slate-200 dark:border-slate-800 font-bold text-xs">
                    <SelectValue placeholder="Filter Provider" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All Providers ({allCustomers.length})</SelectItem>
                    <SelectItem value="google">Google Auth ({allCustomers.filter(u => u.authProvider === 'Google' || (u.email && u.email.toLowerCase().includes('@gmail.com'))).length})</SelectItem>
                    <SelectItem value="gmail">Gmail Addresses ({allCustomers.filter(u => (u.email || '').toLowerCase().includes('@gmail.com')).length})</SelectItem>
                    <SelectItem value="password">Email & Password ({allCustomers.filter(u => u.authProvider === 'Email/Password').length})</SelectItem>
                    <SelectItem value="guest">Order Guests ({allCustomers.filter(u => u.authProvider === 'Order Guest').length})</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              {/* Sort By */}
              <div>
                <label className="text-[10px] font-black uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-1 block">
                  Sort Customers By
                </label>
                <Select
                  value={customerSortBy}
                  onValueChange={(val: any) => {
                    setCustomerSortBy(val);
                    setCustomerPage(1);
                  }}
                >
                  <SelectTrigger className="h-10 rounded-xl bg-white dark:bg-slate-950 border-slate-200 dark:border-slate-800 font-bold text-xs">
                    <SelectValue placeholder="Sort Customers" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="newest">📅 Newest Registered First</SelectItem>
                    <SelectItem value="oldest">⏳ Oldest Registered First</SelectItem>
                    <SelectItem value="lastActive">⚡ Recently Signed In / Active</SelectItem>
                    <SelectItem value="balance">💰 Highest Wallet Balance</SelectItem>
                    <SelectItem value="orders">📦 Most Orders Placed</SelectItem>
                    <SelectItem value="name">🔤 Customer Name (A-Z)</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>
            {/* Quick Filter Tags */}
            <div className="flex items-center gap-2 pt-2 border-t dark:border-slate-800/60 overflow-x-auto pb-1">
              <span className="text-[10px] font-black uppercase tracking-wider text-slate-400 shrink-0">Quick Filter:</span>
              <button
                onClick={() => {
                  setCustomerProviderFilter("all");
                  setCustomerRoleFilter("all");
                  setCustomerSearchQuery("");
                  setCustomerPage(1);
                }}
                className={`px-3 py-1 rounded-lg text-xs font-bold transition-all shrink-0 cursor-pointer ${
                  customerProviderFilter === "all" && customerRoleFilter === "all" && !customerSearchQuery
                    ? "bg-primary text-secondary shadow-sm"
                    : "bg-slate-200/70 dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-300 dark:hover:bg-slate-700"
                }`}
              >
                All Customers ({allCustomers.length})
              </button>
              <button
                onClick={() => {
                  setCustomerProviderFilter("gmail");
                  setCustomerRoleFilter("all");
                  setCustomerPage(1);
                }}
                className={`px-3 py-1 rounded-lg text-xs font-bold transition-all shrink-0 cursor-pointer flex items-center gap-1.5 ${
                  customerProviderFilter === "gmail"
                    ? "bg-red-500 text-white shadow-sm"
                    : "bg-red-500/10 text-red-600 dark:text-red-400 hover:bg-red-500/20"
                }`}
              >
                <span>Gmail Accounts Only ✉️</span>
                <span className="text-[10px] px-1.5 py-0.2 rounded-full bg-black/15 font-mono">
                  {allCustomers.filter(u => (u.email || u.gmail || "").toLowerCase().includes("@gmail.com")).length}
                </span>
              </button>
              <button
                onClick={() => {
                  setCustomerProviderFilter("google");
                  setCustomerRoleFilter("all");
                  setCustomerPage(1);
                }}
                className={`px-3 py-1 rounded-lg text-xs font-bold transition-all shrink-0 cursor-pointer flex items-center gap-1.5 ${
                  customerProviderFilter === "google"
                    ? "bg-red-600 text-white shadow-sm"
                    : "bg-red-600/10 text-red-600 dark:text-red-400 hover:bg-red-600/20"
                }`}
              >
                <span>Google Auth 🌐</span>
                <span className="text-[10px] px-1.5 py-0.2 rounded-full bg-black/15 font-mono">
                  {allCustomers.filter(u => u.authProvider === "Google" || (u.email && u.email.toLowerCase().includes("@gmail.com"))).length}
                </span>
              </button>
              <button
                onClick={() => {
                  setCustomerRoleFilter("agent");
                  setCustomerProviderFilter("all");
                  setCustomerPage(1);
                }}
                className={`px-3 py-1 rounded-lg text-xs font-bold transition-all shrink-0 cursor-pointer flex items-center gap-1.5 ${
                  customerRoleFilter === "agent"
                    ? "bg-primary text-secondary shadow-sm"
                    : "bg-primary/10 text-primary hover:bg-primary/20"
                }`}
              >
                <span>Agents 👑</span>
                <span className="text-[10px] px-1.5 py-0.2 rounded-full bg-black/15 font-mono">
                  {allCustomers.filter(u => u.isAgent).length}
                </span>
              </button>
              <button
                onClick={() => {
                  setCustomersPerPage(1000);
                  setCustomerPage(1);
                }}
                className={`px-3 py-1 rounded-lg text-xs font-bold transition-all shrink-0 cursor-pointer flex items-center gap-1 ${
                  customersPerPage >= 1000
                    ? "bg-emerald-600 text-white shadow-sm"
                    : "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 hover:bg-emerald-500/20"
                }`}
              >
                <span>Show All {allCustomers.length} on 1 Page 🚀</span>
              </button>
            </div>
          </div>

          {/* Customers Table Card */}
          <Card className="rounded-3xl border-2 bg-white dark:bg-slate-950 dark:border-slate-800 shadow-sm overflow-hidden mb-6">
            <CardHeader className="p-6 sm:p-8 bg-slate-50 dark:bg-slate-900/50 border-b dark:border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div>
                <CardTitle className="text-xl font-black flex items-center gap-2 text-slate-900 dark:text-white">
                  <Users className="w-5 h-5 text-primary" />
                  Registered Customers & Gmail Directory 👑
                </CardTitle>
                <p className="text-xs text-slate-500 dark:text-slate-400 font-medium mt-1">
                  Displaying {filteredUsers.length} of {allCustomers.length} customer account{allCustomers.length === 1 ? "" : "s"} (Google / Gmail accounts).
                </p>
              </div>

              {/* Rows Per Page */}
              <div className="flex items-center gap-2 self-end sm:self-auto">
                <span className="text-xs font-bold text-slate-500">Rows:</span>
                <Select
                  value={customersPerPage.toString()}
                  onValueChange={(val) => {
                    setCustomersPerPage(parseInt(val, 10));
                    setCustomerPage(1);
                  }}
                >
                  <SelectTrigger className="h-9 min-w-28 rounded-xl bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 font-bold text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="15">15 / page</SelectItem>
                    <SelectItem value="25">25 / page</SelectItem>
                    <SelectItem value="50">50 / page</SelectItem>
                    <SelectItem value="100">100 / page</SelectItem>
                    <SelectItem value="250">250 / page</SelectItem>
                    <SelectItem value="1000">Show All ({allCustomers.length})</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </CardHeader>
            <CardContent className="p-0 overflow-x-auto">
              <Table>
                <TableHeader className="bg-slate-50 dark:bg-slate-900">
                  <TableRow className="border-b dark:border-slate-800">
                    <TableHead className="p-5 font-black text-[10px] uppercase tracking-wider text-slate-600 dark:text-slate-200">
                      Customer & Identification
                    </TableHead>
                    <TableHead className="font-black text-[10px] uppercase tracking-wider text-slate-600 dark:text-slate-200">
                      Email / Gmail & Provider
                    </TableHead>
                    <TableHead className="font-black text-[10px] uppercase tracking-wider text-slate-600 dark:text-slate-200">
                      Registered & Last Sign-In
                    </TableHead>
                    <TableHead className="font-black text-[10px] uppercase tracking-wider text-slate-600 dark:text-slate-200">
                      Orders & Spending
                    </TableHead>
                    <TableHead className="font-black text-[10px] uppercase tracking-wider text-slate-600 dark:text-slate-200">
                      Wallet Balance
                    </TableHead>
                    <TableHead className="font-black text-[10px] uppercase tracking-wider text-right p-5 text-slate-600 dark:text-slate-200">
                      Actions
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filteredUsers.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={6} className="p-12 text-center text-sm font-bold text-slate-400">
                        No customer accounts found matching your search and filter criteria. 👑
                      </TableCell>
                    </TableRow>
                  ) : (
                    paginatedCustomers.map((u) => {
                      const stats = getCustomerStats(u);
                      const ordersCount = stats.count;
                      const totalSpent = stats.totalSpent;

                      const isEditingBalance = editingBalanceUserId === (u.id || u.uid);
                      const displayEmail = (u.gmail || u.email || "").trim();
                      const isGmailAddress = displayEmail.toLowerCase().includes("@gmail.com");
                      const displayUsername = u.username || (u.displayName ? u.displayName.toLowerCase().replace(/\s+/g, '_') : (displayEmail ? displayEmail.split('@')[0] : "customer"));
                      const userId = u.uid || u.id || "";
                      const shortUserId = userId ? (userId.length > 14 ? `${userId.substring(0, 8)}...${userId.substring(userId.length - 4)}` : userId) : "N/A";

                      const authProviderLabel = u.authProvider === 'Google'
                        ? 'Google 🌐'
                        : u.authProvider === 'Email/Password'
                        ? 'Email/Pass 🔑'
                        : u.authProvider === 'Order Guest'
                        ? 'Order Guest 📦'
                        : isGmailAddress
                        ? 'Google 🌐'
                        : (u.authProvider || 'Google 🌐');

                      const createdDateStr = formatCustomerDateTime(u.createdAt);
                      const lastSignInStr = formatCustomerDateTime(u.lastLoginAt || u.lastSignInTime || u.createdAt);

                      return (
                        <TableRow
                          key={userId || displayEmail}
                          className="hover:bg-slate-50/50 transition-colors dark:border-slate-800 animate-fade-in"
                        >
                          {/* 1. Customer & User Identification */}
                          <TableCell className="p-5 min-w-[240px]">
                            <div className="flex items-center gap-3">
                              {u.photoURL ? (
                                <img
                                  src={u.photoURL}
                                  alt={u.fullName || "User"}
                                  referrerPolicy="no-referrer"
                                  className="w-10 h-10 rounded-full object-cover shrink-0 shadow-sm border border-primary/20"
                                />
                              ) : (
                                <div className="w-10 h-10 rounded-full bg-primary/10 text-primary flex items-center justify-center font-black text-xs shrink-0 shadow-sm border border-primary/20">
                                  {(u.fullName || u.displayName || "Customer").split(" ").map((n: string) => n[0]).join("").substring(0, 2).toUpperCase()}
                                </div>
                              )}
                              <div className="space-y-1">
                                <div className="font-black text-slate-900 dark:text-slate-100 flex items-center gap-1.5 flex-wrap">
                                  <span className="text-sm">{u.fullName || u.displayName || "Customer"}</span>
                                  {u.role === "admin" ? (
                                    <Badge className="bg-red-500 hover:bg-red-600 text-white font-black text-[8px] tracking-widest px-1.5 py-0.5 rounded-md uppercase">
                                      Admin
                                    </Badge>
                                  ) : u.isAgent ? (
                                    <Badge className="bg-primary text-secondary font-black text-[8px] tracking-widest px-1.5 py-0.5 rounded-md uppercase flex items-center gap-0.5">
                                      <Crown className="w-2.5 h-2.5" /> Agent
                                    </Badge>
                                  ) : (
                                    <Badge variant="outline" className="text-[8px] font-bold px-1.5 py-0 text-emerald-600 dark:text-emerald-400 border-emerald-300 dark:border-emerald-800">
                                      Active
                                    </Badge>
                                  )}
                                </div>
                                <div className="flex items-center gap-1.5 flex-wrap">
                                  <Badge variant="outline" className="bg-slate-100 dark:bg-slate-900 text-slate-700 dark:text-slate-300 font-mono text-[10px] px-1.5 py-0">
                                    @{displayUsername}
                                  </Badge>
                                  {userId && (
                                    <button
                                      onClick={() => {
                                        navigator.clipboard.writeText(userId);
                                        toast.success("Firebase UID copied to clipboard! 📋", {
                                          description: userId,
                                        });
                                      }}
                                      className="text-[9px] text-slate-400 hover:text-primary font-mono flex items-center gap-0.5 transition-colors cursor-pointer"
                                      title={`Click to copy full UID: ${userId}`}
                                    >
                                      <span>UID: {shortUserId}</span>
                                      <Copy className="w-2.5 h-2.5" />
                                    </button>
                                  )}
                                </div>
                              </div>
                            </div>
                          </TableCell>

                          {/* 2. Contact, Email & Provider */}
                          <TableCell className="min-w-[240px]">
                            <div className="flex flex-col gap-1.5">
                              <div className="flex items-center gap-1.5 flex-wrap">
                                {displayEmail ? (
                                  <>
                                    <a
                                      href={`mailto:${displayEmail}`}
                                      className="font-mono text-xs font-bold text-slate-900 dark:text-slate-100 hover:text-primary transition-colors select-all"
                                      title="Send Email"
                                    >
                                      {displayEmail}
                                    </a>
                                    {isGmailAddress && (
                                      <Badge className="bg-red-100 dark:bg-red-950/60 text-red-700 dark:text-red-300 font-black text-[8px] px-1.5 py-0 border border-red-300 dark:border-red-800">
                                        Gmail ✉️
                                      </Badge>
                                    )}
                                    <button
                                      onClick={() => {
                                        navigator.clipboard.writeText(displayEmail);
                                        toast.success("Email copied to clipboard! 📋", {
                                          description: displayEmail,
                                        });
                                      }}
                                      className="text-slate-400 hover:text-primary transition-colors p-0.5 cursor-pointer"
                                      title="Copy Email Address"
                                    >
                                      <Copy className="w-3 h-3" />
                                    </button>
                                  </>
                                ) : (
                                  <span className="text-slate-400 dark:text-slate-500 italic text-xs font-medium">
                                    Email unavailable
                                  </span>
                                )}
                              </div>
                              <div className="flex items-center gap-2 flex-wrap">
                                <Badge variant="secondary" className="text-[9px] font-bold px-1.5 py-0 tracking-tight">
                                  {authProviderLabel}
                                </Badge>
                                {u.phoneNumber && (
                                  <span className="text-[10px] font-bold text-slate-500 dark:text-slate-400 flex items-center gap-1 font-mono">
                                    📞 {u.phoneNumber}
                                  </span>
                                )}
                              </div>
                            </div>
                          </TableCell>

                          {/* 3. Account Creation & Last Sign-In Date */}
                          <TableCell className="min-w-[180px]">
                            <div className="flex flex-col gap-1 text-[11px]">
                              <div className="flex items-center gap-1 text-slate-700 dark:text-slate-300 font-semibold" title="Account Creation Date">
                                <Calendar className="w-3 h-3 text-slate-400 shrink-0" />
                                <span className="font-mono text-[10px]">{createdDateStr}</span>
                              </div>
                              <div className="flex items-center gap-1 text-slate-500 dark:text-slate-400 font-medium" title="Last Sign-in / Active Timestamp">
                                <Clock className="w-3 h-3 text-amber-500 shrink-0" />
                                <span className="font-mono text-[10px]">Active: {lastSignInStr}</span>
                              </div>
                            </div>
                          </TableCell>

                          {/* 4. Orders Stats & Total Spending */}
                          <TableCell className="min-w-[140px]">
                            <div className="flex flex-col gap-0.5">
                              <span className="text-xs font-black text-slate-800 dark:text-slate-200 flex items-center gap-1">
                                <ShoppingBag className="w-3 h-3 text-primary" />
                                {ordersCount} {ordersCount === 1 ? "order" : "orders"}
                              </span>
                              <span className="text-[11px] font-black text-emerald-600 dark:text-emerald-400">
                                Spent: GHS {totalSpent.toFixed(2)}
                              </span>
                            </div>
                          </TableCell>

                          {/* 5. Wallet Balance (with Inline Editing) */}
                          <TableCell className="p-5 min-w-[190px]">
                            <div className="flex items-center gap-2">
                              {isEditingBalance ? (
                                <div className="flex items-center gap-1 bg-slate-100 dark:bg-slate-900 p-1 rounded-xl border dark:border-slate-800">
                                  <span className="text-xs font-bold pl-2 text-slate-500">GHS</span>
                                  <Input
                                    type="number"
                                    step="0.01"
                                    min="0"
                                    value={tempBalanceValue}
                                    onChange={(e) => setTempBalanceValue(e.target.value)}
                                    className="h-8 w-20 bg-white dark:bg-slate-950 font-bold text-xs rounded-lg px-2 py-0 border-0 focus-visible:ring-0"
                                    autoFocus
                                    onKeyDown={(e) => {
                                      if (e.key === "Enter") {
                                        handleUpdateBalance(userId, parseFloat(tempBalanceValue));
                                      } else if (e.key === "Escape") {
                                        setEditingBalanceUserId(null);
                                      }
                                    }}
                                  />
                                  <Button
                                    size="icon"
                                    variant="ghost"
                                    onClick={() => handleUpdateBalance(userId, parseFloat(tempBalanceValue))}
                                    className="w-7 h-7 rounded-lg text-emerald-600 hover:text-emerald-700 hover:bg-emerald-50 dark:hover:bg-emerald-950/30 cursor-pointer"
                                  >
                                    <Check className="w-3.5 h-3.5" />
                                  </Button>
                                  <Button
                                    size="icon"
                                    variant="ghost"
                                    onClick={() => setEditingBalanceUserId(null)}
                                    className="w-7 h-7 rounded-lg text-red-600 hover:text-red-700 hover:bg-red-50 dark:hover:bg-red-950/30 cursor-pointer"
                                  >
                                    <XCircle className="w-3.5 h-3.5" />
                                  </Button>
                                </div>
                              ) : (
                                <>
                                  <span className="font-black text-sm text-primary">
                                    GHS {(u.walletBalance || 0).toFixed(2)}
                                  </span>
                                  <Button
                                    size="icon"
                                    variant="ghost"
                                    onClick={() => {
                                      setEditingBalanceUserId(userId);
                                      setTempBalanceValue((u.walletBalance || 0).toString());
                                    }}
                                    className="w-7 h-7 rounded-lg text-slate-400 hover:text-primary hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                                    title="Edit Wallet Balance"
                                  >
                                    <Wallet className="w-3.5 h-3.5" />
                                  </Button>
                                </>
                              )}
                            </div>
                          </TableCell>

                          {/* 6. Action Controls */}
                          <TableCell className="p-5 text-right min-w-[160px]">
                            <div className="flex items-center justify-end gap-1.5">
                              {displayEmail && (
                                <a
                                  href={`mailto:${displayEmail}`}
                                  className="inline-flex items-center justify-center h-8 w-8 rounded-xl bg-slate-100 dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:bg-primary/10 hover:text-primary transition-colors"
                                  title={`Send Email to ${displayEmail}`}
                                >
                                  <MailIcon className="w-3.5 h-3.5" />
                                </a>
                              )}

                              {u.role !== "admin" && (
                                <Button
                                  size="sm"
                                  variant={u.isAgent ? "destructive" : "outline"}
                                  onClick={() => handleToggleAgentStatus(userId, !!u.isAgent)}
                                  className="h-8 font-black text-[9px] uppercase tracking-wider rounded-xl px-2.5 flex items-center gap-1 cursor-pointer"
                                >
                                  {u.isAgent ? (
                                    <>
                                      <Lock className="w-3 h-3" /> Relock
                                    </>
                                  ) : (
                                    <>
                                      <LockOpen className="w-3 h-3" /> Unlock Store
                                    </>
                                  )}
                                </Button>
                              )}
                            </div>
                          </TableCell>
                        </TableRow>
                      );
                    })
                  )}
                </TableBody>
              </Table>
            </CardContent>

            {/* Pagination Controls */}
            {filteredUsers.length > 0 && (
              <div className="p-4 sm:p-6 bg-slate-50 dark:bg-slate-900/50 border-t dark:border-slate-800 flex flex-col sm:flex-row items-center justify-between gap-4">
                <div className="text-xs text-slate-500 font-bold">
                  Showing <span className="text-slate-900 dark:text-white font-black">{Math.min(filteredUsers.length, (safeCustomerPage - 1) * customersPerPage + 1)}</span> to{" "}
                  <span className="text-slate-900 dark:text-white font-black">{Math.min(filteredUsers.length, safeCustomerPage * customersPerPage)}</span> of{" "}
                  <span className="text-slate-900 dark:text-white font-black">{filteredUsers.length}</span> customer{filteredUsers.length === 1 ? "" : "s"}
                </div>

                <div className="flex items-center gap-1.5">
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={safeCustomerPage <= 1}
                    onClick={() => setCustomerPage(prev => Math.max(1, prev - 1))}
                    className="h-8 rounded-lg font-bold text-xs px-2.5 cursor-pointer disabled:opacity-40"
                  >
                    <ChevronLeft className="w-4 h-4 mr-1" />
                    Previous
                  </Button>

                  <div className="px-3 py-1 bg-white dark:bg-slate-950 rounded-lg border dark:border-slate-800 font-mono font-bold text-xs text-slate-700 dark:text-slate-300">
                    Page {safeCustomerPage} of {totalCustomerPages}
                  </div>

                  <Button
                    variant="outline"
                    size="sm"
                    disabled={safeCustomerPage >= totalCustomerPages}
                    onClick={() => setCustomerPage(prev => Math.min(totalCustomerPages, prev + 1))}
                    className="h-8 rounded-lg font-bold text-xs px-2.5 cursor-pointer disabled:opacity-40"
                  >
                    Next
                    <ChevronRight className="w-4 h-4 ml-1" />
                  </Button>
                </div>
              </div>
            )}
          </Card>
        </TabsContent>

        <TabsContent value="agents" className="mt-0 outline-none">
          <Card className="rounded-3xl border-2 bg-white dark:bg-slate-950 dark:border-slate-800 shadow-sm overflow-hidden">
            <CardHeader className="p-6 sm:p-8 bg-slate-50 dark:bg-slate-900/50 border-b dark:border-slate-800 flex flex-col md:flex-row md:items-center justify-between gap-4">
              <div>
                <CardTitle className="text-xl font-black flex items-center gap-2 text-slate-900 dark:text-white">
                  <Crown className="w-5 h-5 text-primary" />
                  AGENTS COMMAND CENTER 👑
                </CardTitle>
                <p className="text-xs text-slate-500 font-medium mt-1">
                  Manage agent requests, storefronts, and unlock fees.
                </p>
              </div>

              {/* Quick Agent Store Unlock Price Setting */}
              <div className="flex flex-wrap items-center gap-2.5 p-2 rounded-2xl bg-amber-500/10 border border-amber-500/20">
                <div className="flex items-center gap-1.5 px-2 text-amber-900 dark:text-amber-300 text-xs font-black">
                  <span>👑 Unlock Fee:</span>
                </div>
                <div className="relative">
                  <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[10px] font-bold text-slate-400">GHS</span>
                  <Input
                    type="number"
                    step="0.50"
                    min="0"
                    value={agentStorePrice}
                    onChange={(e) => setAgentStorePrice(Number(e.target.value))}
                    className="pl-10 w-24 h-8 rounded-lg font-black text-xs border-amber-300 dark:border-amber-800 bg-white dark:bg-slate-900 text-slate-900 dark:text-white"
                  />
                </div>
                <Button
                  size="sm"
                  onClick={handleSaveAgentStorePrice}
                  disabled={isUpdatingAgentStorePrice}
                  className="h-8 px-3 rounded-lg font-black text-[10px] uppercase bg-amber-500 hover:bg-amber-600 text-slate-950 shadow-sm cursor-pointer flex items-center gap-1"
                >
                  {isUpdatingAgentStorePrice ? (
                    <RefreshCw className="w-3 h-3 animate-spin" />
                  ) : (
                    <CheckCircle className="w-3 h-3" />
                  )}
                  Save Price
                </Button>
              </div>
            </CardHeader>
            <CardContent className="p-6">
              <Tabs defaultValue="requests" className="space-y-6">
                <TabsList className="bg-slate-100 dark:bg-slate-900 p-1 rounded-xl flex w-full max-w-lg h-auto mb-6">
                  <TabsTrigger
                    value="requests"
                    className="flex-1 rounded-lg py-2 font-black text-[10px] uppercase relative flex items-center justify-center gap-1.5 transition-all"
                  >
                    <span>Profit Requests</span>
                    {profitRequests.filter((r) => r.status === "pending")
                      .length > 0 && (
                      <span className="bg-primary text-secondary text-[8px] px-1.5 py-0.5 rounded-full font-black">
                        {
                          profitRequests.filter((r) => r.status === "pending")
                            .length
                        }
                      </span>
                    )}
                  </TabsTrigger>
                  <TabsTrigger
                    value="list"
                    className="flex-1 rounded-lg py-2 font-black text-[10px] uppercase"
                  >
                    List of Agents
                  </TabsTrigger>
                  <TabsTrigger
                    value="orders"
                    className="flex-1 rounded-lg py-2 font-black text-[10px] uppercase relative flex items-center justify-center gap-1.5 transition-all"
                  >
                    <span>Agent Orders</span>
                    {orders.filter(
                      (o) =>
                        (o.status === "pending" || o.status === "pending_verification" || o.status === "paid" || o.status === "processing") &&
                        (o.agent_id || o.agentId || o.isAgentOrder || o.bundle === "AGENT ACCESS UNLOCK" || o.serviceType === "agent_unlock"),
                    ).length > 0 && (
                      <span className="bg-blue-600 text-white text-[8px] px-1.5 py-0.5 rounded-full font-black">
                        {
                          orders.filter(
                            (o) =>
                              (o.status === "pending" || o.status === "pending_verification" || o.status === "paid" || o.status === "processing") &&
                              (o.agent_id || o.agentId || o.isAgentOrder || o.bundle === "AGENT ACCESS UNLOCK" || o.serviceType === "agent_unlock"),
                          ).length
                        }
                      </span>
                    )}
                  </TabsTrigger>
                  <TabsTrigger
                    value="delete"
                    className="flex-1 rounded-lg py-2 font-black text-[10px] uppercase relative flex items-center justify-center gap-1.5 transition-all text-red-500 hover:text-red-600 dark:hover:text-red-400"
                  >
                    <span>Delete Orders 🗑️</span>
                  </TabsTrigger>
                </TabsList>

                {/* 1. Profit Requests Tab Content */}
                <TabsContent value="requests" className="outline-none">
                  <div className="overflow-x-auto border rounded-2xl">
                    <Table>
                      <TableHeader className="bg-slate-50 dark:bg-slate-900">
                        <TableRow className="border-b">
                          <TableHead className="p-4 font-bold text-[10px] uppercase">
                            Agent Details
                          </TableHead>
                          <TableHead className="font-bold text-[10px] uppercase">
                            MoMo Channel
                          </TableHead>
                          <TableHead className="font-bold text-[10px] uppercase">
                            Request Amount
                          </TableHead>
                          <TableHead className="font-bold text-[10px] uppercase">
                            Submitted Date
                          </TableHead>
                          <TableHead className="font-bold text-[10px] uppercase text-right p-4">
                            Actions
                          </TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {profitRequests.length === 0 ? (
                          <TableRow>
                            <TableCell
                              colSpan={5}
                              className="h-32 text-center text-slate-400 font-bold"
                            >
                              No withdrawal requests found.
                            </TableCell>
                          </TableRow>
                        ) : (
                          [...profitRequests]
                            .sort((a, b) => {
                              if (
                                a.status === "pending" &&
                                b.status !== "pending"
                              )
                                return -1;
                              if (
                                a.status !== "pending" &&
                                b.status === "pending"
                              )
                                return 1;
                              return 0;
                            })
                            .map((req) => (
                              <TableRow
                                key={req.id}
                                className="hover:bg-slate-50/50 dark:border-slate-800"
                              >
                                <TableCell className="p-4">
                                  <span className="font-extrabold text-foreground">
                                    {req.agent_name}
                                  </span>
                                </TableCell>
                                <TableCell>
                                  <div className="text-xs">
                                    <p className="font-bold">{req.momo_name}</p>
                                    <div className="flex items-center space-x-2">
                                      <p className="font-mono text-slate-500">
                                        {req.momo_number}
                                      </p>
                                      <Button
                                        variant="ghost"
                                        size="sm"
                                        title="Copy Number"
                                        className="h-5 w-5 p-0 hover:bg-slate-200 dark:hover:bg-slate-700 rounded text-slate-400 hover:text-slate-600 dark:hover:text-slate-300"
                                        onClick={() => {
                                          navigator.clipboard.writeText(
                                            req.momo_number || "",
                                          );
                                          toast.success("Momo number copied!");
                                        }}
                                      >
                                        <Copy className="w-3 h-3" />
                                      </Button>
                                    </div>
                                  </div>
                                </TableCell>
                                <TableCell className="font-black text-primary">
                                  GHS {Number(req.withdrawal_amount).toFixed(2)}
                                </TableCell>
                                <TableCell className="text-xs text-slate-500 font-medium">
                                  {req.created_at
                                    ? new Date(
                                        req.created_at.seconds * 1000,
                                      ).toLocaleString()
                                    : "Just now"}
                                </TableCell>
                                <TableCell className="text-right p-4">
                                  {req.status === "pending" ? (
                                    <Button
                                      size="sm"
                                      className="h-8 bg-green-600 hover:bg-green-700 font-black text-[9px] uppercase rounded-lg shadow-sm"
                                      onClick={() =>
                                        handleMarkSeenProfitRequest(req.id)
                                      }
                                    >
                                      <CheckCircle className="w-3 h-3 mr-1" />
                                      SEEN & DISBURSE
                                    </Button>
                                  ) : (
                                    <Badge className="bg-slate-100 text-slate-500 uppercase text-[8px] font-black tracking-wider py-1">
                                      DISBURSED
                                    </Badge>
                                  )}
                                </TableCell>
                              </TableRow>
                            ))
                        )}
                      </TableBody>
                    </Table>
                  </div>
                </TabsContent>

                {/* 2. List of Agents Tab Content */}
                <TabsContent value="list" className="outline-none">
                  <div className="overflow-x-auto border rounded-2xl">
                    <Table>
                      <TableHeader className="bg-slate-50 dark:bg-slate-900">
                        <TableRow className="border-b">
                          <TableHead className="p-4 font-bold text-[10px] uppercase">
                            Agent / Slug
                          </TableHead>
                          <TableHead className="font-bold text-[10px] uppercase">
                            MoMo Withdrawal Link
                          </TableHead>
                          <TableHead className="font-bold text-[10px] uppercase text-right p-4">
                            Available Profit Balance
                          </TableHead>
                          <TableHead className="font-bold text-[10px] uppercase text-right p-4">
                            Actions
                          </TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {agents.length === 0 ? (
                          <TableRow>
                            <TableCell
                              colSpan={4}
                              className="h-32 text-center text-slate-400 font-bold"
                            >
                              No registered partners found.
                            </TableCell>
                          </TableRow>
                        ) : (
                          agents.map((ag) => (
                            <TableRow
                              key={ag.id}
                              className="hover:bg-slate-50/50 dark:border-slate-800"
                            >
                              <TableCell className="p-4">
                                <div className="flex flex-col">
                                  <span className="font-black text-foreground">
                                    {ag.agent_name}
                                  </span>
                                  <span className="text-[10px] text-primary font-bold lowercase">
                                    /store/{ag.agent_slug}
                                  </span>
                                </div>
                              </TableCell>
                              <TableCell>
                                <div className="text-xs">
                                  <p className="font-semibold">
                                    {ag.momo_name}
                                  </p>
                                  <p className="font-mono text-slate-500">
                                    {ag.momo_number}
                                  </p>
                                </div>
                              </TableCell>
                              <TableCell className="text-right p-4 font-black text-green-600">
                                GHS {Number(ag.profit_balance || 0).toFixed(2)}
                              </TableCell>
                              <TableCell className="text-right p-4">
                                <Button
                                  size="sm"
                                  variant="destructive"
                                  className="h-8 px-3 rounded-lg font-black uppercase text-[9px] shadow-sm flex items-center gap-1 ml-auto cursor-pointer"
                                  onClick={() => handleRelockStore(ag.id)}
                                >
                                  <Lock className="w-3 h-3" />
                                  Relock Store
                                </Button>
                              </TableCell>
                            </TableRow>
                          ))
                        )}
                      </TableBody>
                    </Table>
                  </div>
                </TabsContent>

                {/* 3. Agent Orders Tab Content */}
                <TabsContent value="orders" className="outline-none">
                  <div className="overflow-x-auto border rounded-2xl">
                    <Table>
                      <TableHeader className="bg-slate-50 dark:bg-slate-900">
                        <TableRow className="border-b">
                          <TableHead className="p-4 font-bold text-[10px] uppercase">
                            Order ID / Date
                          </TableHead>
                          <TableHead className="font-bold text-[10px] uppercase">
                            Package & Number
                          </TableHead>
                          <TableHead className="font-bold text-[10px] uppercase">
                            Agent Origin
                          </TableHead>
                          <TableHead className="font-bold text-[10px] uppercase">
                            Wholesale Price
                          </TableHead>
                          <TableHead className="font-bold text-[10px] uppercase">
                            Agent Price
                          </TableHead>
                          <TableHead className="font-bold text-[10px] uppercase">
                            Agent Profit
                          </TableHead>
                          <TableHead className="font-bold text-[10px] uppercase text-right p-4">
                            Status
                          </TableHead>
                          <TableHead className="font-bold text-[10px] uppercase text-right p-4">
                            Control Actions
                          </TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {orders.filter((o) => o.agent_id || o.agentId || o.bundle === "AGENT ACCESS UNLOCK" || o.serviceType === "agent_unlock")
                          .length === 0 ? (
                          <TableRow>
                            <TableCell
                              colSpan={8}
                              className="h-32 text-center text-slate-400 font-bold"
                            >
                              No agent sales generated yet.
                            </TableCell>
                          </TableRow>
                        ) : (
                          orders
                            .filter((o) => o.agent_id || o.agentId || o.bundle === "AGENT ACCESS UNLOCK" || o.serviceType === "agent_unlock")
                            .map((o) => (
                              <TableRow
                                key={o.id}
                                className="hover:bg-slate-50/50 dark:border-slate-800"
                              >
                                <TableCell className="p-4">
                                  <span className="font-mono text-xs font-bold uppercase">
                                    {o.id.slice(-8)}
                                  </span>
                                  <p className="text-[9px] text-slate-400 font-medium">
                                    {o.createdAt
                                      ? new Date(
                                          o.createdAt.seconds * 1000,
                                        ).toLocaleString()
                                      : "Just now"}
                                  </p>
                                </TableCell>
                                <TableCell>
                                  <div className="text-xs">
                                    <div className="flex items-center space-x-2">
                                      <p className="font-extrabold">
                                        {o.bundle}
                                      </p>
                                      <Button
                                        variant="ghost"
                                        size="sm"
                                        title="Copy Package"
                                        className="h-5 w-5 p-0 hover:bg-slate-200 dark:hover:bg-slate-700 rounded text-slate-400 hover:text-slate-600 dark:hover:text-slate-300"
                                        onClick={() => {
                                          navigator.clipboard.writeText(
                                            o.bundle || "",
                                          );
                                          toast.success("Package name copied!");
                                        }}
                                      >
                                        <Copy className="w-3 h-3" />
                                      </Button>
                                    </div>
                                    <div className="flex items-center space-x-2 mt-1">
                                      <div className="flex flex-col gap-1">
                                        <p className="font-mono text-primary font-black bg-primary/10 px-2 py-0.5 rounded-md w-fit m-0">
                                          {o.phone || "NO PHONE"}
                                        </p>
                                      </div>
                                      {o.phone && (
                                        <Button
                                          variant="ghost"
                                          size="sm"
                                          title="Copy Number"
                                          className="h-5 w-5 p-0 hover:bg-slate-200 dark:hover:bg-slate-700 rounded text-slate-400 hover:text-slate-600 dark:hover:text-slate-300"
                                          onClick={() => {
                                            navigator.clipboard.writeText(
                                              o.phone || "",
                                            );
                                            toast.success(
                                              "Phone number copied!",
                                            );
                                          }}
                                        >
                                          <Copy className="w-3 h-3" />
                                        </Button>
                                      )}
                                    </div>
                                    <div className="mt-2 pt-1.5 border-t border-dashed border-slate-200 dark:border-slate-800 flex flex-col gap-0.5">
                                      <p className="text-[10px] font-bold text-slate-400 uppercase tracking-tight">Customer Detail:</p>
                                      <p className="text-[11px] font-extrabold text-slate-700 dark:text-slate-200 uppercase leading-none">
                                        {o.customerName || "Royal Customer"}
                                      </p>
                                      <div className="flex items-center gap-1.5 mt-0.5">
                                        <p className="text-[10px] font-mono font-bold text-slate-400 truncate max-w-[180px]" title={o.email}>
                                          {o.email || "No email provided"}
                                        </p>
                                        {o.email && (
                                          <Button
                                            variant="ghost"
                                            size="sm"
                                            title="Copy Customer Email"
                                            className="h-4 w-4 p-0 hover:bg-slate-200 dark:hover:bg-slate-800 text-slate-400 hover:text-slate-600 dark:hover:text-slate-300 rounded cursor-pointer"
                                            onClick={() => {
                                              navigator.clipboard.writeText(o.email);
                                              toast.success(`Copied Email: ${o.email} 👑`);
                                            }}
                                          >
                                            <Copy className="w-2.5 h-2.5" />
                                          </Button>
                                        )}
                                      </div>
                                    </div>
                                    {shouldShowFcDetails(o) && (
                                      <div className="bg-[#00FF87]/10 p-2 rounded-md border border-[#00FF87]/30 flex flex-col gap-1 mt-2 max-w-xs">
                                        <span className="text-[10px] font-black text-emerald-700 dark:text-[#00FF87] uppercase tracking-tighter">
                                          FC Details:
                                        </span>
                                        <div className="flex flex-col gap-2">
                                          {o.fcUserId && (
                                            <div className="flex items-center justify-between">
                                              <span className="text-[10px] font-bold text-slate-900 dark:text-white">
                                                ID: {o.fcUserId}
                                              </span>
                                              <Button
                                                size="sm"
                                                variant="ghost"
                                                className="h-5 w-5 p-0 hover:bg-[#00FF87]/20 hover:text-emerald-700 dark:hover:text-[#00FF87] text-slate-700 dark:text-white transition-all rounded-sm"
                                                onClick={() => {
                                                  navigator.clipboard.writeText(o.fcUserId);
                                                  toast.success(`Copied ID: ${o.fcUserId}`);
                                                }}
                                              >
                                                <Copy className="w-3 h-3" />
                                              </Button>
                                            </div>
                                          )}
                                          {o.fcUsername && (
                                            <div className="flex items-center justify-between">
                                              <span className="text-[10px] font-bold text-slate-900 dark:text-white">
                                                User: {o.fcUsername}
                                              </span>
                                              <Button
                                                size="sm"
                                                variant="ghost"
                                                className="h-5 w-5 p-0 hover:bg-[#00FF87]/20 hover:text-emerald-700 dark:hover:text-[#00FF87] text-slate-700 dark:text-white transition-all rounded-sm"
                                                onClick={() => {
                                                  navigator.clipboard.writeText(o.fcUsername);
                                                  toast.success(`Copied User: ${o.fcUsername}`);
                                                }}
                                              >
                                                <Copy className="w-3 h-3" />
                                              </Button>
                                            </div>
                                          )}
                                        </div>
                                      </div>
                                    )}
                                    {(() => {
                                      const cat = getOrderProductCategory(o);
                                      if (cat === "results_checker") {
                                        const rc = getResultsCheckerDisplay(o);
                                        return (
                                          <p className="text-[10px] font-bold text-blue-700 dark:text-blue-400 mt-1">
                                            {rc.examType}{rc.quantity != null ? ` × ${rc.quantity}` : ""}
                                          </p>
                                        );
                                      }
                                      if (cat === "booking_code") {
                                        const bc = getBookingCodeDisplay(o);
                                        return (
                                          <p className="text-[10px] font-bold text-purple-700 dark:text-purple-400 mt-1">
                                            {bc.bookmaker ? `${bc.bookmaker}: ` : ""}{bc.title}
                                          </p>
                                        );
                                      }
                                      if (cat === "efootball") {
                                        const ef = getEFootballDisplay(o);
                                        if (!ef.identifier) return null;
                                        return (
                                          <p className="text-[10px] font-bold text-yellow-700 dark:text-yellow-400 mt-1 font-mono">
                                            {ef.identifierLabel}: {ef.identifier}
                                          </p>
                                        );
                                      }
                                      if (cat === "pc_game") {
                                        const pc = getPcGameDisplay(o);
                                        return (
                                          <p className="text-[10px] font-bold text-indigo-700 dark:text-indigo-400 mt-1">
                                            PC Game: {pc.gameName}
                                          </p>
                                        );
                                      }
                                      return null;
                                    })()}
                                  </div>
                                </TableCell>
                                <TableCell>
                                  <span className="font-extrabold text-foreground">
                                    {o.agent_name || o.agentName || "N/A"}
                                  </span>
                                </TableCell>
                                <TableCell className="font-mono text-xs">
                                  GHS{" "}
                                  {Number(
                                    o.wholesale_price || o.wholesalePrice || 0,
                                  ).toFixed(2)}
                                </TableCell>
                                <TableCell className="font-mono text-xs font-bold">
                                  GHS{" "}
                                  {Number(
                                    o.agent_price || o.agentPrice || 0,
                                  ).toFixed(2)}
                                </TableCell>
                                <TableCell className="font-mono text-xs font-black text-green-600">
                                  GHS{" "}
                                  {Number(
                                    o.agent_profit || o.profit || 0,
                                  ).toFixed(2)}
                                </TableCell>
                                <TableCell className="text-right p-4">
                                  <div className="flex flex-col items-end gap-1">
                                    {getStatusBadge(o.status, o.paymentStatus, o.fulfillmentStatus)}
                                    {renderPaymentMethodBadge(o.paymentMethod, o.payment_provider)}
                                    {renderPaymentVerificationDetails(o)}
                                  </div>
                                </TableCell>
                                <TableCell className="text-right p-4">
                                  <div className="flex justify-end gap-2">
                                    {(o.status === "pending" || o.status === "pending_verification" || o.status === "paid" || o.status === "success" || o.status === "successful") && (() => {
                                      const gate = evaluateOrderPaymentGate(o, { orderId: o.id });
                                      const actionBlocked = !gate.allowed;
                                      return (
                                        <div className="flex flex-col items-end gap-1">
                                          <div className="flex gap-1.5">
                                            <Button
                                              size="sm"
                                              title={actionBlocked ? gate.reason : "Accept and mark order Processing"}
                                              disabled={Boolean(updatingOrderIds[o.id]) || actionBlocked}
                                              className="h-8 px-3 rounded-lg bg-blue-600 hover:bg-blue-700 text-white font-black uppercase text-[9px] shadow-sm flex items-center gap-1 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                                              onClick={() =>
                                                handleUpdateOrderStatus(
                                                  o.id,
                                                  "processing",
                                                  o,
                                                )
                                              }
                                            >
                                              {updatingOrderIds[o.id] ? <Loader2 className="w-3 h-3 animate-spin" /> : <Check className="w-3 h-3" />}
                                              Accept ✅
                                            </Button>
                                            <Button
                                              size="sm"
                                              title={actionBlocked ? gate.reason : "Deliver agent order now"}
                                              disabled={Boolean(updatingOrderIds[o.id]) || actionBlocked}
                                              className="h-8 px-3 rounded-lg bg-green-600 hover:bg-green-700 text-white font-black uppercase text-[9px] shadow-sm flex items-center gap-1 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                                              onClick={() => {
                                                if (window.confirm("Deliver this agent order now? 🚚")) {
                                                  handleUpdateOrderStatus(
                                                    o.id,
                                                    "delivered",
                                                    o,
                                                  );
                                                }
                                              }}
                                            >
                                              {updatingOrderIds[o.id] ? <Loader2 className="w-3 h-3 animate-spin" /> : <CheckCircle className="w-3 h-3" />}
                                              Deliver 🚚
                                            </Button>
                                            <Button
                                              size="sm"
                                              variant="destructive"
                                              disabled={Boolean(updatingOrderIds[o.id])}
                                              className="h-8 px-3 rounded-lg font-black uppercase text-[9px] shadow-sm flex items-center gap-1 cursor-pointer disabled:opacity-60"
                                              onClick={() =>
                                                handleUpdateOrderStatus(
                                                  o.id,
                                                  "declined",
                                                  o,
                                                )
                                              }
                                            >
                                              {updatingOrderIds[o.id] ? <Loader2 className="w-3 h-3 animate-spin" /> : <XCircle className="w-3 h-3" />}
                                              Decline ❌
                                            </Button>
                                          </div>
                                          {actionBlocked && (
                                            <span className="text-[9px] font-semibold text-red-600 dark:text-red-400 max-w-[240px] text-right leading-tight">
                                              {gate.reason}
                                            </span>
                                          )}
                                        </div>
                                      );
                                    })()}
                                    {(o.status === "accepted" || o.status === "processing") && (() => {
                                      const gate = evaluateOrderPaymentGate(o, { orderId: o.id });
                                      const actionBlocked = !gate.allowed;
                                      return (
                                        <div className="flex flex-col items-end gap-1">
                                          <Button
                                            size="sm"
                                            title={actionBlocked ? gate.reason : "Deliver this order"}
                                            disabled={Boolean(updatingOrderIds[o.id]) || actionBlocked}
                                            className="h-8 px-3 rounded-lg bg-green-600 hover:bg-green-700 text-white font-black uppercase text-[9px] shadow-sm flex items-center gap-1 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                                            onClick={() => {
                                              if (window.confirm("Deliver this order? 🚚")) {
                                                handleUpdateOrderStatus(
                                                  o.id,
                                                  "delivered",
                                                  o,
                                                );
                                              }
                                            }}
                                          >
                                            {updatingOrderIds[o.id] ? <Loader2 className="w-3 h-3 animate-spin" /> : <CheckCircle className="w-3 h-3" />}
                                            Deliver 🚚
                                          </Button>
                                          {actionBlocked && (
                                            <span className="text-[9px] font-semibold text-red-600 dark:text-red-400 max-w-[220px] text-right leading-tight">
                                              {gate.reason}
                                            </span>
                                          )}
                                        </div>
                                      );
                                    })()}
                                    {o.status !== "delivered" &&
                                      (o.bundle === "AGENT ACCESS UNLOCK" || o.serviceType === "agent_unlock") &&
                                      o.userId && (
                                        <Button
                                          size="sm"
                                          disabled={Boolean(updatingOrderIds[o.id])}
                                          className="h-8 px-3 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-black uppercase text-[9px] shadow-sm flex items-center gap-1 cursor-pointer disabled:opacity-60"
                                          onClick={() =>
                                            handleUnlockStore(
                                              o.userId || "",
                                              o.id,
                                              o.status,
                                            )
                                          }
                                        >
                                          {updatingOrderIds[o.id] ? <Loader2 className="w-3 h-3 animate-spin" /> : <LockOpen className="w-3 h-3" />}
                                          {o.status === "declined" ? "Reopen Store" : "Unlock Access"}
                                        </Button>
                                      )}
                                    {o.status === "delivered" && (
                                      <div className="flex flex-col gap-1.5 items-end">
                                        <Badge className="bg-green-100 text-green-800 border-green-200 dark:bg-green-900/20 dark:text-green-400 dark:border-green-900/50 opacity-60 pointer-events-none text-[9px]">
                                          Delivered ✅
                                        </Badge>
                                        {(o.profit_credited === true || o.profitAwarded === true) && (
                                          <Button
                                            size="sm"
                                            variant="outline"
                                            className="h-8 px-2.5 rounded-lg border-amber-200 bg-amber-50 hover:bg-amber-100 dark:bg-amber-950/20 dark:border-amber-900/50 text-amber-700 dark:text-amber-400 font-black uppercase text-[9px] shadow-sm flex items-center gap-1 cursor-pointer transition-all hover:scale-105"
                                            onClick={() => handleRevertAgentProfit(o.id, o)}
                                          >
                                            <RotateCcw className="w-3 h-3 text-amber-600 dark:text-amber-400" />
                                            Revert Profit ↩️
                                          </Button>
                                        )}
                                      </div>
                                    )}
                                    {o.status === "declined" && (
                                      <Badge className="bg-red-100 text-red-800 border-red-200 dark:bg-red-900/20 dark:text-red-400 dark:border-red-900/50 opacity-60 pointer-events-none text-[9px]">
                                        Declined ❌
                                      </Badge>
                                    )}
                                  </div>
                                </TableCell>
                              </TableRow>
                            ))
                        )}
                      </TableBody>
                    </Table>
                  </div>
                </TabsContent>

                {/* 4. Delete Agent Orders Tab Content */}
                <TabsContent value="delete" className="outline-none">
                  {/* Unmatched Delayed Payments Review Panel */}
                  {unmatchedPayments.length > 0 && (
                    <div className="mb-6 p-5 rounded-2xl bg-red-50 dark:bg-red-950/30 border-2 border-red-300 dark:border-red-800 space-y-3">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <AlertTriangle className="w-5 h-5 text-red-600 dark:text-red-400" />
                          <h4 className="font-black text-sm uppercase text-red-700 dark:text-red-300 tracking-wide">
                            Unmatched Payments Requiring Review ({unmatchedPayments.length})
                          </h4>
                        </div>
                        <Badge variant="destructive" className="text-[10px] font-bold uppercase">
                          Manual Review
                        </Badge>
                      </div>
                      <p className="text-xs text-red-700/90 dark:text-red-200/90">
                        Successful Paystack payments arrived for previously deleted orders. No order was recreated, delivered, or credited with commission. Review and refund or fulfill manually.
                      </p>
                      <div className="overflow-x-auto rounded-xl border border-red-200 dark:border-red-900 bg-white dark:bg-slate-950">
                        <Table>
                          <TableHeader>
                            <TableRow>
                              <TableHead className="text-[10px] font-bold uppercase">Reference</TableHead>
                              <TableHead className="text-[10px] font-bold uppercase">Deleted Order ID</TableHead>
                              <TableHead className="text-[10px] font-bold uppercase">Amount</TableHead>
                              <TableHead className="text-[10px] font-bold uppercase">Customer</TableHead>
                              <TableHead className="text-[10px] font-bold uppercase">Source / Reason</TableHead>
                              <TableHead className="text-[10px] font-bold uppercase">Status</TableHead>
                            </TableRow>
                          </TableHeader>
                          <TableBody>
                            {unmatchedPayments.map((p: any) => (
                              <TableRow key={p.id}>
                                <TableCell className="font-mono text-xs font-bold">
                                  {p.paymentReference || p.id}
                                </TableCell>
                                <TableCell className="font-mono text-xs">
                                  {p.orderId || "—"}
                                </TableCell>
                                <TableCell className="font-mono text-xs font-bold text-red-700 dark:text-red-300">
                                  {p.currency || "GHS"} {Number(p.amountPaid || 0).toFixed(2)}
                                </TableCell>
                                <TableCell className="text-xs">
                                  <div>{p.customerEmail || "—"}</div>
                                  {p.customerPhone && (
                                    <div className="text-[10px] text-slate-500 font-mono">{p.customerPhone}</div>
                                  )}
                                </TableCell>
                                <TableCell className="text-xs">
                                  <div className="font-semibold">{p.source || "paystack"}</div>
                                  <div className="text-[10px] text-slate-500">{p.reason || "paid_after_deleted"}</div>
                                </TableCell>
                                <TableCell>
                                  <Badge variant="outline" className="text-[10px] uppercase font-bold">
                                    {p.status || "requires_review"}
                                  </Badge>
                                </TableCell>
                              </TableRow>
                            ))}
                          </TableBody>
                        </Table>
                      </div>
                    </div>
                  )}

                  {/* Duplicate Orders Cleanup Center Card */}
                  <div className="mb-6 p-5 rounded-2xl bg-gradient-to-r from-amber-500/10 via-red-500/10 to-purple-500/10 border-2 border-amber-500/30 dark:border-amber-500/20 flex flex-col md:flex-row items-start md:items-center justify-between gap-4 shadow-sm">
                    <div className="space-y-1">
                      <div className="flex items-center gap-2">
                        <Trash2 className="w-5 h-5 text-amber-600 dark:text-amber-400" />
                        <h4 className="font-black text-sm uppercase text-slate-900 dark:text-white tracking-wide">
                          Duplicate Orders Cleanup Center 👑
                        </h4>
                      </div>
                      <p className="text-xs text-slate-600 dark:text-slate-300 font-medium">
                        Instantly scan and remove duplicate order submissions (especially for <span className="font-bold text-amber-600 dark:text-amber-400">FC Mobile Points</span>, <span className="font-bold text-slate-700 dark:text-slate-300">FC Silver</span> & <span className="font-bold text-yellow-600 dark:text-yellow-400">Game Coins</span>). Verified active orders are always kept safe.
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 w-full md:w-auto">
                      <Button
                        size="sm"
                        disabled={isPurgingDuplicates}
                        onClick={() => handlePurgeDuplicates(true)}
                        className="h-10 px-4 rounded-xl bg-amber-600 hover:bg-amber-700 text-white font-black text-xs uppercase tracking-wider shadow-md flex items-center gap-2 transition-all cursor-pointer flex-1 md:flex-initial"
                      >
                        {isPurgingDuplicates ? (
                          <Loader2 className="w-4 h-4 animate-spin" />
                        ) : (
                          <Sparkles className="w-4 h-4" />
                        )}
                        Clean FC Mobile & Silver Duplicates 🧹
                      </Button>
                      <Button
                        size="sm"
                        variant="destructive"
                        disabled={isPurgingDuplicates}
                        onClick={() => handlePurgeDuplicates(false)}
                        className="h-10 px-4 rounded-xl font-black text-xs uppercase tracking-wider shadow-md flex items-center gap-2 transition-all cursor-pointer flex-1 md:flex-initial"
                      >
                        {isPurgingDuplicates ? (
                          <Loader2 className="w-4 h-4 animate-spin" />
                        ) : (
                          <Trash2 className="w-4 h-4" />
                        )}
                        Purge All Duplicates 🗑️
                      </Button>
                    </div>
                  </div>

                  <div className="mb-6 flex flex-col md:flex-row justify-between items-start md:items-center gap-4 bg-slate-50 dark:bg-slate-900 p-4 rounded-2xl border dark:border-slate-800">
                    <div className="flex-1 w-full max-w-md relative">
                      <Search className="absolute left-3 top-2.5 h-4 w-4 text-slate-400" />
                      <Input
                        placeholder="Search orders by ID, Phone, Customer or Agent..."
                        className="pl-9 h-10 rounded-xl"
                        value={deleteSearchQuery}
                        onChange={(e) => setDeleteSearchQuery(e.target.value)}
                      />
                    </div>
                    <p className="text-[10px] font-bold text-slate-500 uppercase tracking-wider">
                      Showing {
                        orders.filter((o) => o.agent_id || o.agentId)
                          .filter((o) => {
                            const query = deleteSearchQuery.toLowerCase().trim();
                            if (!query) return true;
                            return (
                              o.id?.toLowerCase().includes(query) ||
                              o.phone?.toLowerCase().includes(query) ||
                              o.customerName?.toLowerCase().includes(query) ||
                              o.agent_name?.toLowerCase().includes(query) ||
                              o.agentName?.toLowerCase().includes(query) ||
                              o.bundle?.toLowerCase().includes(query)
                            );
                          }).length
                      } agent orders
                    </p>
                  </div>

                  <div className="overflow-x-auto border rounded-2xl">
                    <Table>
                      <TableHeader className="bg-slate-50 dark:bg-slate-900">
                        <TableRow className="border-b">
                          <TableHead className="p-4 font-bold text-[10px] uppercase">
                            Order ID / Date
                          </TableHead>
                          <TableHead className="font-bold text-[10px] uppercase">
                            Package & Number
                          </TableHead>
                          <TableHead className="font-bold text-[10px] uppercase">
                            Agent Origin
                          </TableHead>
                          <TableHead className="font-bold text-[10px] uppercase">
                            Agent Profit
                          </TableHead>
                          <TableHead className="font-bold text-[10px] uppercase">
                            Status
                          </TableHead>
                          <TableHead className="font-bold text-[10px] uppercase text-right p-4">
                            Actions
                          </TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {orders.filter((o) => o.agent_id || o.agentId)
                          .filter((o) => {
                            const query = deleteSearchQuery.toLowerCase().trim();
                            if (!query) return true;
                            return (
                              o.id?.toLowerCase().includes(query) ||
                              o.phone?.toLowerCase().includes(query) ||
                              o.customerName?.toLowerCase().includes(query) ||
                              o.agent_name?.toLowerCase().includes(query) ||
                              o.agentName?.toLowerCase().includes(query) ||
                              o.bundle?.toLowerCase().includes(query)
                            );
                          }).length === 0 ? (
                          <TableRow>
                            <TableCell
                              colSpan={6}
                              className="h-32 text-center text-slate-400 font-bold"
                            >
                              No matching agent orders found to delete.
                            </TableCell>
                          </TableRow>
                        ) : (
                          orders
                            .filter((o) => o.agent_id || o.agentId)
                            .filter((o) => {
                              const query = deleteSearchQuery.toLowerCase().trim();
                              if (!query) return true;
                              return (
                                o.id?.toLowerCase().includes(query) ||
                                o.phone?.toLowerCase().includes(query) ||
                                o.customerName?.toLowerCase().includes(query) ||
                                o.agent_name?.toLowerCase().includes(query) ||
                                o.agentName?.toLowerCase().includes(query) ||
                                o.bundle?.toLowerCase().includes(query)
                              );
                            })
                            .map((o) => (
                              <TableRow
                                key={o.id}
                                className="hover:bg-red-50/10 dark:border-slate-800"
                              >
                                <TableCell className="p-4">
                                  <span className="font-mono text-xs font-bold uppercase">
                                    {o.id.slice(-8)}
                                  </span>
                                  <p className="text-[9px] text-slate-400 font-medium">
                                    {o.createdAt
                                      ? new Date(
                                          o.createdAt.seconds * 1000,
                                        ).toLocaleString()
                                      : "Just now"}
                                  </p>
                                </TableCell>
                                <TableCell>
                                  <div className="text-xs">
                                    <p className="font-extrabold">{o.bundle}</p>
                                    <p className="font-mono text-primary font-black bg-primary/10 px-2 py-0.5 rounded-md w-fit mt-1">
                                      {o.phone || "NO PHONE"}
                                    </p>
                                    <p className="text-[10px] text-slate-500 mt-1 uppercase font-bold">
                                      {o.customerName || "Royal Customer"}
                                    </p>
                                  </div>
                                </TableCell>
                                <TableCell>
                                  <span className="font-extrabold text-foreground text-xs">
                                    {o.agent_name || o.agentName || "N/A"}
                                  </span>
                                </TableCell>
                                <TableCell className="font-mono text-xs font-black text-green-600">
                                  GHS{" "}
                                  {Number(
                                    o.agent_profit || o.profit || 0,
                                  ).toFixed(2)}
                                </TableCell>
                                <TableCell>
                                  <div className="flex flex-col gap-1">
                                    {getStatusBadge(o.status, o.paymentStatus, o.fulfillmentStatus)}
                                    {renderPaymentMethodBadge(o.paymentMethod, o.payment_provider)}
                                  </div>
                                </TableCell>
                                <TableCell className="text-right p-4">
                                  <div className="flex justify-end gap-2 items-center">
                                    {(o.profit_credited === true || o.profitAwarded === true) && (
                                      <span className="text-[10px] text-amber-600 dark:text-amber-400 font-black uppercase bg-amber-500/10 px-2 py-1 rounded-md mr-1 border border-amber-500/20">
                                        Profit Awarded ⚠️
                                      </span>
                                    )}
                                    <Button
                                      size="sm"
                                      variant="destructive"
                                      disabled={Boolean(deletingOrderIds[String(o.firestoreDocId || o.id)])}
                                      className="h-8 px-3 rounded-lg font-black uppercase text-[10px] shadow-sm flex items-center gap-1 cursor-pointer hover:scale-105 transition-all disabled:opacity-50 disabled:hover:scale-100"
                                      onClick={() => handleDeleteAgentOrder(o)}
                                    >
                                      {deletingOrderIds[String(o.firestoreDocId || o.id)] ? (
                                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                      ) : (
                                        <Trash2 className="w-3.5 h-3.5" />
                                      )}
                                      {deletingOrderIds[String(o.firestoreDocId || o.id)] ? "Removing..." : "Delete Order"}
                                    </Button>
                                  </div>
                                </TableCell>
                              </TableRow>
                            ))
                        )}
                      </TableBody>
                    </Table>
                  </div>
                </TabsContent>
              </Tabs>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="complaints" className="mt-0 outline-none">
          <Card className="rounded-3xl border-2 bg-white dark:bg-slate-950 dark:border-slate-800 shadow-sm overflow-hidden">
            <CardHeader className="p-6 sm:p-8 bg-slate-50 dark:bg-slate-900/50 border-b dark:border-slate-800">
              <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
                <div>
                  <CardTitle className="text-xl font-black text-red-600 flex items-center gap-2">
                    <MessageSquare className="w-5 h-5 text-red-600" />
                    Customer Support &amp; Complaints 👑
                  </CardTitle>
                  <CardDescription className="text-xs font-semibold text-slate-500 dark:text-slate-400 mt-1">
                    {complaints.filter((c) => c.status === "open").length} Open • {complaints.filter((c) => c.status === "in_progress").length} In Progress • {complaints.filter((c) => c.status === "resolved").length} Resolved
                  </CardDescription>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {(["all", "open", "in_progress", "resolved"] as const).map((statusTab) => (
                    <Button
                      key={statusTab}
                      type="button"
                      size="sm"
                      variant={complaintFilter === statusTab ? "default" : "outline"}
                      onClick={() => setComplaintFilter(statusTab)}
                      className="h-8 px-3 text-[10px] font-black uppercase rounded-lg cursor-pointer"
                    >
                      {statusTab === "in_progress" ? "In Progress" : statusTab}
                    </Button>
                  ))}
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={handleRefreshComplaints}
                    disabled={isRefreshingComplaints}
                    className="h-8 px-3 text-[10px] font-black uppercase rounded-lg gap-1 cursor-pointer"
                  >
                    <RefreshCw className={`w-3 h-3 ${isRefreshingComplaints ? "animate-spin" : ""}`} />
                    Refresh
                  </Button>
                </div>
              </div>
            </CardHeader>
            <CardContent className="p-0 overflow-x-auto">
              <Table>
                <TableHeader className="bg-slate-50 dark:bg-slate-900">
                  <TableRow className="border-b dark:border-slate-800">
                    <TableHead className="p-6 font-black text-[10px] uppercase tracking-wider text-slate-600 dark:text-slate-200">
                      Ticket &amp; Customer Contact
                    </TableHead>
                    <TableHead className="font-black text-[10px] uppercase tracking-wider text-slate-600 dark:text-slate-200">
                      Category &amp; Order Ref
                    </TableHead>
                    <TableHead className="font-black text-[10px] uppercase tracking-wider text-slate-600 dark:text-slate-200">
                      Full Issue Description
                    </TableHead>
                    <TableHead className="font-black text-[10px] uppercase tracking-wider text-slate-600 dark:text-slate-200">
                      Status
                    </TableHead>
                    <TableHead className="font-black text-[10px] uppercase tracking-wider text-right p-6 text-slate-600 dark:text-slate-200">
                      Actions
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {(() => {
                    const filteredComplaints = complaints.filter((c) => {
                      if (complaintFilter === "all") return true;
                      return (c.status || "open") === complaintFilter;
                    });
                    if (filteredComplaints.length === 0) {
                      return (
                        <TableRow>
                          <TableCell
                            colSpan={5}
                            className="h-48 text-center text-slate-400 font-bold dark:bg-slate-950"
                          >
                            <div className="flex flex-col items-center gap-2">
                              <CheckCircle className="w-8 h-8 text-green-500 opacity-20" />
                              No support tickets in this view.
                            </div>
                          </TableCell>
                        </TableRow>
                      );
                    }
                    return filteredComplaints.map((c: any) => {
                      const phoneVal = (c.phone || c.userPhone || "").trim();
                      const emailVal = (c.email || c.userEmail || "").trim();
                      const ticketRef = c.ticketRef || `TKT-${String(c.id).slice(-6).toUpperCase()}`;
                      const orderRefVal = (c.orderRef || c.orderId || "").trim();
                      const createdMs = c.createdAtIso
                        ? Date.parse(c.createdAtIso)
                        : getCustomerTimestampMillis(c.createdAt);
                      const createdLabel = createdMs > 0
                        ? new Date(createdMs).toLocaleString("en-GB", {
                            day: "2-digit",
                            month: "short",
                            year: "numeric",
                            hour: "2-digit",
                            minute: "2-digit",
                          })
                        : "Recent";

                      return (
                        <TableRow
                          key={c.id}
                          className="hover:bg-red-50/10 transition-colors dark:border-slate-800 align-top"
                        >
                          <TableCell className="p-6 min-w-[210px]">
                            <div className="flex flex-col gap-1.5">
                              <div className="flex items-center gap-2">
                                <span className="font-mono font-black text-xs px-2 py-0.5 rounded-md bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/30">
                                  {ticketRef}
                                </span>
                                {c.isGuest && (
                                  <Badge variant="outline" className="text-[9px] font-bold uppercase px-1.5 py-0">
                                    Guest
                                  </Badge>
                                )}
                              </div>

                              <span className="text-xs font-bold text-slate-900 dark:text-slate-100">
                                {c.userName || "Customer"}
                              </span>

                              {/* Phone Number (Strictly separate from Email) */}
                              <div className="flex items-center gap-1.5 text-xs font-mono font-bold text-emerald-700 dark:text-emerald-400">
                                <PhoneCall className="w-3.5 h-3.5 shrink-0" />
                                <span>{phoneVal || "No phone"}</span>
                              </div>

                              {/* Email Address (Strictly separate from Phone) */}
                              {emailVal && (
                                <div className="flex items-center gap-1.5 text-[11px] font-medium text-slate-600 dark:text-slate-300 break-all">
                                  <MailIcon className="w-3 h-3 shrink-0" />
                                  <span>{emailVal}</span>
                                </div>
                              )}

                              <span className="text-[10px] text-slate-400 font-medium flex items-center gap-1">
                                <Clock className="w-3 h-3" />
                                {createdLabel}
                              </span>
                            </div>
                          </TableCell>

                          <TableCell className="py-5 min-w-[160px]">
                            <div className="flex flex-col gap-1.5">
                              <Badge variant="outline" className="w-fit text-[10px] font-black uppercase bg-slate-100 dark:bg-slate-900">
                                {c.category || c.subject || "General Support"}
                              </Badge>
                              {c.subject &&
                                (c.subject.includes("[Agent Report]") ||
                                  c.subject.includes("--- AGENT REPORT ---")) && (
                                  <Badge className="w-fit bg-red-600 text-white text-[8px] font-black uppercase tracking-widest px-2 py-0.5 rounded-md flex items-center gap-1">
                                    <AlertTriangle className="w-3 h-3 text-white" />
                                    AGENT DISPUTE 👑
                                  </Badge>
                                )}
                              <span className="text-[11px] text-slate-500 dark:text-slate-400 font-mono">
                                Order Ref: <strong>{orderRefVal || "N/A"}</strong>
                              </span>
                            </div>
                          </TableCell>

                          <TableCell className="py-5 min-w-[260px] max-w-md">
                            <div className="text-xs max-h-48 overflow-y-auto whitespace-pre-line bg-slate-50 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-800 p-3 rounded-xl leading-relaxed text-slate-700 dark:text-slate-300">
                              {c.message}
                            </div>
                          </TableCell>

                          <TableCell className="py-5">
                            <Badge
                              className={`font-black text-[9px] uppercase px-2.5 py-1 rounded-md ${
                                c.status === "open"
                                  ? "bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400"
                                  : c.status === "in_progress"
                                    ? "bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300"
                                    : "bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400"
                              }`}
                            >
                              {c.status === "in_progress" ? "IN PROGRESS" : (c.status || "open")}
                            </Badge>
                          </TableCell>

                          <TableCell className="text-right p-6">
                            <div className="flex flex-wrap justify-end gap-2">
                              {c.status === "open" && (
                                <Button
                                  size="sm"
                                  variant="outline"
                                  className="h-8 font-black uppercase text-[10px] rounded-lg border-amber-400 text-amber-600 hover:bg-amber-50 cursor-pointer"
                                  onClick={() => handleUpdateComplaintStatus(c.id, "in_progress")}
                                >
                                  In Progress
                                </Button>
                              )}
                              {c.status !== "resolved" && (
                                <Button
                                  size="sm"
                                  className="h-8 bg-green-600 hover:bg-green-700 font-black uppercase text-[10px] rounded-lg shadow-sm cursor-pointer"
                                  onClick={() => handleResolveComplaint(c.id)}
                                >
                                  <CheckCircle className="w-3 h-3 mr-1" /> Resolve
                                </Button>
                              )}
                              {c.status === "resolved" && (
                                <Button
                                  size="sm"
                                  variant="outline"
                                  className="h-8 font-black uppercase text-[10px] rounded-lg cursor-pointer"
                                  onClick={() => handleUpdateComplaintStatus(c.id, "open")}
                                >
                                  Reopen
                                </Button>
                              )}
                              <Button
                                size="sm"
                                variant="destructive"
                                className="h-8 font-black uppercase text-[10px] rounded-lg shadow-sm cursor-pointer"
                                onClick={() => handleDeleteComplaint(c.id)}
                              >
                                <Trash2 className="w-3 h-3 mr-1" /> Clear
                              </Button>
                            </div>
                          </TableCell>
                        </TableRow>
                      );
                    });
                  })()}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="branding" className="mt-0 outline-none">
          {activeAdminTab === "branding" && (
            <Suspense fallback={<AdminTabFallback />}>
              <AdminBrandingManager />
            </Suspense>
          )}
        </TabsContent>

        <TabsContent value="free_data_toggle" className="mt-0 outline-none">
          <Card className="rounded-3xl border-2 bg-white dark:bg-slate-950 dark:border-slate-800 shadow-sm overflow-hidden">
            <CardHeader className="p-8 bg-slate-50 dark:bg-slate-900/50 border-b dark:border-slate-800">
              <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
                <div>
                  <CardTitle className="text-xl font-black text-amber-500 flex items-center gap-2">
                    <Gift className="w-5 h-5 text-amber-500" />
                    Disable Get Free Data Service 🎁
                  </CardTitle>
                  <CardDescription className="text-xs font-semibold text-slate-500 dark:text-slate-400 mt-1">
                    Toggle whether the "Get free data" floating widget and spin service is active or disabled for customers on the live site.
                  </CardDescription>
                </div>
              </div>
            </CardHeader>
            <CardContent className="p-8 space-y-6">
              <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between p-6 rounded-2xl border-2 border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/50 gap-6">
                <div className="space-y-1">
                  <div className="flex items-center gap-3">
                    <h4 className="font-black text-base text-slate-900 dark:text-white">
                      Service Status:
                    </h4>
                    {isFreeDataDisabled ? (
                      <span className="px-3 py-1 rounded-full text-xs font-black uppercase bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-400 border border-red-300 dark:border-red-800">
                        DISABLED (HIDDEN ON LIVE SITE)
                      </span>
                    ) : (
                      <span className="px-3 py-1 rounded-full text-xs font-black uppercase bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-400 border border-emerald-300 dark:border-emerald-800">
                        ENABLED (ACTIVE ON LIVE SITE)
                      </span>
                    )}
                  </div>
                  <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
                    Toggled ON (disabled) = Floating widget disappears from live site and customers cannot access spin.<br />
                    Toggled OFF (enabled) = Floating widget is visible and fully operational.
                  </p>
                </div>

                <div className="flex items-center gap-3">
                  <label className="relative inline-flex items-center cursor-pointer">
                    <input
                      type="checkbox"
                      checked={isFreeDataDisabled}
                      onChange={(e) => handleSaveFreeDataSettings(e.target.checked, freeDataPrice)}
                      className="sr-only peer"
                    />
                    <div className="w-14 h-7 bg-slate-300 peer-focus:outline-none rounded-full peer dark:bg-slate-700 peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-0.5 after:left-[2px] after:bg-white after:border-slate-300 after:border after:rounded-full after:h-6 after:w-6 after:transition-all dark:after:border-slate-600 peer-checked:bg-red-600"></div>
                  </label>
                </div>
              </div>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="booking_codes" className="mt-0 outline-none">
          {activeAdminTab === "booking_codes" && (
            <Suspense fallback={<AdminTabFallback />}>
              <AdminBookingCodesManager />
            </Suspense>
          )}
        </TabsContent>

        <TabsContent value="downloads" className="mt-0 outline-none">
          {activeAdminTab === "downloads" && (
            <Suspense fallback={<AdminTabFallback />}>
              <AdminDownloadsManager />
            </Suspense>
          )}
        </TabsContent>

        <TabsContent value="efootball" className="mt-0 outline-none">
          {activeAdminTab === "efootball" && (
            <Suspense fallback={<AdminTabFallback />}>
              <AdminEFootballTab />
            </Suspense>
          )}
        </TabsContent>

        <TabsContent value="service_status" className="mt-0 outline-none">
          {activeAdminTab === "service_status" && (
            <Suspense fallback={<AdminTabFallback />}>
              <AdminServiceStatusManager />
            </Suspense>
          )}
        </TabsContent>

        <TabsContent value="christmas" className="mt-0 outline-none">
          {activeAdminTab === "christmas" && (
            <Suspense fallback={<AdminTabFallback />}>
              <AdminChristmasManager />
            </Suspense>
          )}
        </TabsContent>
      </Tabs>

      {/* In-App Permanent Order Deletion Confirmation / Protection Modal */}
      <Dialog
        open={Boolean(deleteDialogState)}
        onOpenChange={(open) => {
          if (!open && !isConfirmingOrderDelete) {
            setDeleteDialogState(null);
          }
        }}
      >
        <DialogContent className="sm:max-w-md" showCloseButton={!isConfirmingOrderDelete}>
          {deleteDialogState &&
            (() => {
              const isBlocked =
                !deleteDialogState.eligibility.eligible ||
                Boolean(deleteDialogState.serverBlockReason);
              const blockReason =
                deleteDialogState.serverBlockReason ||
                deleteDialogState.eligibility.reason;
              const ord = deleteDialogState.order || {};
              const displayAmount = Number(ord.amount ?? ord.price ?? ord.totalAmount ?? 0);

              return (
                <>
                  <DialogHeader>
                    <DialogTitle className={isBlocked ? "text-amber-600 dark:text-amber-400 flex items-center gap-2" : "text-destructive flex items-center gap-2"}>
                      <AlertTriangle className="w-5 h-5 shrink-0" />
                      {isBlocked ? "Order cannot be deleted" : "Permanently delete this order?"}
                    </DialogTitle>
                    <DialogDescription>
                      {isBlocked
                        ? blockReason
                        : "This action cannot be undone. The eligible order will be permanently removed from the database."}
                    </DialogDescription>
                  </DialogHeader>

                  <div className="rounded-lg border bg-muted/40 p-3 text-xs space-y-1.5">
                    <div className="flex justify-between gap-3">
                      <span className="text-muted-foreground">Order ID</span>
                      <span className="font-mono font-semibold break-all text-right">
                        {deleteDialogState.requestedOrderId}
                      </span>
                    </div>
                    {ord.network && (
                      <div className="flex justify-between gap-3">
                        <span className="text-muted-foreground">Network</span>
                        <span className="font-semibold">{ord.network}</span>
                      </div>
                    )}
                    {ord.bundle && (
                      <div className="flex justify-between gap-3">
                        <span className="text-muted-foreground">Bundle</span>
                        <span className="font-semibold text-right">{ord.bundle}</span>
                      </div>
                    )}
                    {Number.isFinite(displayAmount) && displayAmount > 0 && (
                      <div className="flex justify-between gap-3">
                        <span className="text-muted-foreground">Amount</span>
                        <span className="font-mono font-semibold">GHS {displayAmount.toFixed(2)}</span>
                      </div>
                    )}
                    <div className="flex justify-between gap-3">
                      <span className="text-muted-foreground">Order Status</span>
                      <span className="font-semibold capitalize">{String(ord.status || "pending")}</span>
                    </div>
                    <div className="flex justify-between gap-3">
                      <span className="text-muted-foreground">Payment Status</span>
                      <span className="font-semibold capitalize">{String(ord.paymentStatus || "unverified")}</span>
                    </div>
                  </div>

                  {!isBlocked && (
                    <p className="text-xs text-muted-foreground">
                      Reason eligible: {deleteDialogState.eligibility.reason}
                    </p>
                  )}

                  <DialogFooter>
                    {isBlocked ? (
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() => setDeleteDialogState(null)}
                      >
                        Close
                      </Button>
                    ) : (
                      <>
                        <Button
                          type="button"
                          variant="outline"
                          disabled={isConfirmingOrderDelete}
                          onClick={() => setDeleteDialogState(null)}
                        >
                          Cancel
                        </Button>
                        <Button
                          type="button"
                          variant="destructive"
                          disabled={isConfirmingOrderDelete}
                          onClick={confirmPermanentOrderDelete}
                        >
                          {isConfirmingOrderDelete ? (
                            <>
                              <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                              Deleting...
                            </>
                          ) : (
                            "Permanently Delete"
                          )}
                        </Button>
                      </>
                    )}
                  </DialogFooter>
                </>
              );
            })()}
        </DialogContent>
      </Dialog>
    </div>
  );
}
