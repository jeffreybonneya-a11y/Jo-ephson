import { useState, useEffect, lazy, Suspense } from 'react';
import Navbar from './components/Navbar';
import Hero from './components/Hero';
import BundleList from './components/BundleList';
import HowItWorks from './components/HowItWorks';
import Footer from './components/Footer';
import { Bundle, UserProfile } from './types';
import { Toaster, toast } from 'sonner';
import { auth, db } from './lib/firebase';
import { onAuthStateChanged, getRedirectResult } from 'firebase/auth';
import { syncUserCustomerRecord, ADMIN_EMAILS } from '@/src/lib/userSync';
import { doc, getDoc, onSnapshot, query, collection, where, setDoc, serverTimestamp, limit } from 'firebase/firestore';
import { Zap, Loader2, Crown, AlertTriangle, RefreshCw, ArrowLeft } from 'lucide-react';
import { motion } from 'motion/react';
import { useTheme } from './hooks/useTheme';
import { useBranding } from './hooks/useBranding';
import { getSeoPageData, SeoPageData, SEO_PAGES } from './data/seoPages';
import { BlogPost, getBlogPostBySlug, getBlogPostUrl } from './data/blogPosts';
import { canonicalizeUrl, SEO_CONFIG } from './lib/seoConfig';
import { getApiUrl, getOptionalAuthHeaders } from './lib/api';
import { cleanupMonetagInPagePush } from './lib/monetag';
import { useServiceStatus } from './hooks/useServiceStatus';
import { useChristmasMode } from './hooks/useChristmasMode';
import { ChristmasAmbientAccents } from './components/ChristmasDecorations';
import { notifyPostPurchasePaymentVerified } from './lib/postPurchaseWhatsApp';
import { subscribePublicSetting, logFirestoreNotice, isFirestoreQuotaCoolingDown } from './lib/publicStoreCache';

const CheckoutForm = lazy(() => import('./components/CheckoutForm'));
const AdminDashboard = lazy(() => import('./components/AdminDashboard'));
const MyOrders = lazy(() => import('./components/MyOrders'));
const AgentStore = lazy(() => import('./components/AgentStore'));
const DownloadPage = lazy(() => import('./components/DownloadPage'));
const SeoPageLayout = lazy(() => import('./components/SeoPageLayout'));
const BlogIndexPage = lazy(() => import('./components/BlogIndexPage'));
const BlogArticlePage = lazy(() => import('./components/BlogArticlePage'));
const PriceDropNotifier = lazy(() => import('./components/PriceDropNotifier'));
const GetFreeDataWidget = lazy(() => import('./components/GetFreeDataWidget'));
const WhatsAppChannelButton = lazy(() => import('./components/WhatsAppChannelButton'));
const AppDownloadModal = lazy(() => import('./components/AppDownloadModal'));
const WhatsAppChannelAdModal = lazy(() => import('./components/WhatsAppChannelAdModal'));
const ReferralPromoModal = lazy(() => import('./components/ReferralPromoModal'));
const PostPurchaseWhatsAppModal = lazy(() => import('./components/PostPurchaseWhatsAppModal'));

const PageViewFallback = () => (
  <div className="flex flex-col items-center justify-center min-h-[60vh] gap-3 px-4">
    <Loader2 className="w-9 h-9 text-primary animate-spin" />
    <p className="text-xs font-bold uppercase tracking-widest text-muted-foreground">Loading...</p>
  </div>
);

export default function App() {
  const { branding } = useBranding();
  const { christmasEnabled } = useChristmasMode();
  const { isProductOutOfStock, getServiceIdForProduct, getServiceName } = useServiceStatus();
  const [currentSeoPage, setCurrentSeoPage] = useState<SeoPageData | null>(() => {
    if (typeof window !== 'undefined') {
      const p = window.location.pathname;
      if (p === '/' || p === '' || p === '/index.html' || p.startsWith('/blog') || p.startsWith('/tutorials')) {
        return null;
      }
      return getSeoPageData(p);
    }
    return null;
  });
  const [blogRoute, setBlogRoute] = useState<{ mode: 'index' | 'tutorials' | 'article'; post?: BlogPost } | null>(() => {
    if (typeof window === 'undefined') return null;
    const p = window.location.pathname.replace(/\/+$/, '') || '/';
    if (p === '/blog') return { mode: 'index' };
    if (p === '/tutorials') return { mode: 'tutorials' };
    if (p.startsWith('/blog/')) {
      const found = getBlogPostBySlug(p.slice('/blog/'.length));
      if (found) return { mode: 'article', post: found };
    }
    return null;
  });
  const [selectedBundle, setSelectedBundle] = useState<Bundle | null>(null);
  const [isAdminView, setIsAdminView] = useState(false);
  const [isHistoryView, setIsHistoryView] = useState(false);
  const [isStreamView, setIsStreamView] = useState(false);
  const [user, setUser] = useState<any>(null);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [isAdmin, setIsAdmin] = useState(false);
  const [announcement, setAnnouncement] = useState<{text: string, active: boolean, type: string, color?: string} | null>(null);
  const [isAuthLoading, setIsAuthLoading] = useState(true);

  // Download page state
  const [downloadReadyUrl, setDownloadReadyUrl] = useState<string | null>(null);
  const [isDownloadView, setIsDownloadView] = useState(false);
  const [isAppDownloadOpen, setIsAppDownloadOpen] = useState(false);

  // Agent store context
  const [agentContext, setAgentContext] = useState<any>(null);
  const [isAgentStoreView, setIsAgentStoreView] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    const p = window.location.pathname;
    const sp = new URLSearchParams(window.location.search);
    return /^\/store\/[a-zA-Z0-9_\-]+$/.test(p) || Boolean(sp.get('agent'));
  });
  const [agentStoreLoading, setAgentStoreLoading] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    const p = window.location.pathname;
    const sp = new URLSearchParams(window.location.search);
    return /^\/store\/[a-zA-Z0-9_\-]+$/.test(p) || Boolean(sp.get('agent'));
  });
  const [agentStoreError, setAgentStoreError] = useState<string | null>(null);
  const [agentStoreRetryKey, setAgentStoreRetryKey] = useState(0);
  const [hasRegisteredAgent, setHasRegisteredAgent] = useState(false);

  // Theme management
  const { settings } = useTheme();

  useEffect(() => {
    const handleOpenAppDownload = () => setIsAppDownloadOpen(true);
    window.addEventListener('OPEN_APP_DOWNLOAD_MODAL', handleOpenAppDownload);
    return () => window.removeEventListener('OPEN_APP_DOWNLOAD_MODAL', handleOpenAppDownload);
  }, []);

  useEffect(() => {
    const updateMeta = (title: string, desc: string, canonicalUrl: string) => {
      document.title = title;
      const canonical = document.querySelector("link[rel='canonical']") as HTMLLinkElement;
      if (canonical) canonical.href = canonicalUrl;
      const metaDesc = document.querySelector("meta[name='description']") as HTMLMetaElement;
      if (metaDesc) metaDesc.content = desc;
    };

    const handleRouteCheck = () => {
      const rawPath = window.location.pathname;
      const p = rawPath.replace(/\/+$/, '') || '/';
      const isRoot = p === '/' || p === '/index.html';

      if (p === '/blog') {
        setCurrentSeoPage(null);
        setBlogRoute({ mode: 'index' });
        updateMeta(
          `Blog & Data Guides for Ghana | ${SEO_CONFIG.brandName}`,
          'Original mobile data guides, MTN/Telecel/AT price comparisons, Mobile Money tutorials, WAEC checker help, and reseller tips for Ghana.',
          canonicalizeUrl('/blog')
        );
        return;
      }

      if (p === '/tutorials') {
        setCurrentSeoPage(null);
        setBlogRoute({ mode: 'tutorials' });
        updateMeta(
          `Data & Mobile Money Tutorials | ${SEO_CONFIG.brandName}`,
          'Step-by-step Ghana tutorials on checking MTN, Telecel, and AT data balances, buying data with Mobile Money, tracking orders, and ordering without login.',
          canonicalizeUrl('/tutorials')
        );
        return;
      }

      if (p.startsWith('/blog/')) {
        const post = getBlogPostBySlug(p.slice('/blog/'.length));
        if (post) {
          setCurrentSeoPage(null);
          setBlogRoute({ mode: 'article', post });
          updateMeta(post.metaTitle, post.metaDescription, getBlogPostUrl(post.slug));
          return;
        }
      }

      setBlogRoute(null);
      const page = isRoot ? null : getSeoPageData(p);
      setCurrentSeoPage(page);
      if (page) {
        updateMeta(page.metaTitle, page.metaDescription, page.canonicalUrl);
      } else {
        const homeSeo = SEO_PAGES['home'];
        updateMeta(
          homeSeo?.metaTitle || SEO_CONFIG.homeTitle,
          homeSeo?.metaDescription || SEO_CONFIG.homeDescription,
          homeSeo?.canonicalUrl || canonicalizeUrl('/')
        );
        const netParam = new URLSearchParams(window.location.search).get('network')?.toLowerCase().trim();
        const mappedNetwork =
          netParam === 'mtn'
            ? 'MTN'
            : netParam === 'airteltigo' || netParam === 'at'
            ? 'AirtelTigo'
            : netParam === 'telecel'
            ? 'Telecel'
            : null;
        if (mappedNetwork) {
          setIsHistoryView(false);
          setIsAdminView(false);
          setIsStreamView(false);
          setIsDownloadView(false);
          window.setTimeout(() => {
            window.dispatchEvent(new CustomEvent('SELECT_BUNDLE_TAB', { detail: { tab: mappedNetwork, scroll: true } }));
          }, 0);
        }
      }
    };

    handleRouteCheck();
    window.addEventListener('popstate', handleRouteCheck);
    return () => window.removeEventListener('popstate', handleRouteCheck);
  }, []);

  const handleNavigateToStore = (targetCategory?: string, targetTab?: string) => {
    window.history.pushState({}, '', '/');
    setCurrentSeoPage(null);
    setBlogRoute(null);
    if (targetTab) {
      sessionStorage.setItem('preferred_bundle_tab', targetTab);
      window.dispatchEvent(new CustomEvent('SELECT_BUNDLE_TAB', { detail: { tab: targetTab, category: targetCategory } }));
    }
  };

  useEffect(() => {
    if (blogRoute?.mode === 'article' && blogRoute.post) {
      document.title = blogRoute.post.metaTitle;
    } else if (blogRoute?.mode === 'tutorials') {
      document.title = `Data & Mobile Money Tutorials | ${SEO_CONFIG.brandName}`;
    } else if (blogRoute?.mode === 'index') {
      document.title = `Blog & Data Guides for Ghana | ${SEO_CONFIG.brandName}`;
    } else {
      document.title = currentSeoPage ? currentSeoPage.metaTitle : SEO_CONFIG.homeTitle;
    }
    const activeLogo = branding.logoUrl || '/dataghananow-logo.png';
    if (activeLogo) {
      let link = document.querySelector("link[rel~='icon']") as HTMLLinkElement;
      if (!link) {
        link = document.createElement('link');
        link.rel = 'icon';
        document.head.appendChild(link);
      }
      link.href = activeLogo;
    }
  }, [branding, currentSeoPage, blogRoute]);

  useEffect(() => {
    const handleRefreshProfile = async () => {
      const current = auth.currentUser;
      if (!current || current.isAnonymous || isFirestoreQuotaCoolingDown()) return;
      try {
        const [userSnap, agentSnap] = await Promise.all([
          getDoc(doc(db, 'users', current.uid)),
          getDoc(doc(db, 'agents', current.uid)),
        ]);
        if (userSnap.exists()) setProfile(userSnap.data() as UserProfile);
        setHasRegisteredAgent(agentSnap.exists());
      } catch (err) {
        logFirestoreNotice('App refresh profile', err);
      }
    };
    window.addEventListener('REFRESH_USER_PROFILE', handleRefreshProfile);
    return () => window.removeEventListener('REFRESH_USER_PROFILE', handleRefreshProfile);
  }, []);

  useEffect(() => {

    // Check for payment cancellation
    if (window.location.pathname.includes('/payment-cancelled')) {
      toast.warning("Payment was cancelled or not completed.");
      window.history.replaceState({}, document.title, "/");
    }

    // 1. Check for Paystack Reference in URL
    const params = new URLSearchParams(window.location.search);
    const reference = params.get('reference') || params.get('trxref') || params.get('orderId') || params.get('order_id');
    const methodParam = (params.get('method') || '').trim().toLowerCase();

    // Check for Referral Link ?ref=... or ?referrer=...
    const refParam = params.get('ref') || params.get('referrer');
    if (refParam) {
      const cleanRef = refParam.trim().toUpperCase();
      localStorage.setItem('dgn_referred_by', cleanRef);
      sessionStorage.setItem('dgn_referred_by', cleanRef);
      console.log(`[Referral Promo] Captured referral code from URL: ${cleanRef}`);
    }

    if (reference) {
        const cleanHistoryUrl = () => {
            try {
                if (window.location.hostname !== 'kingjdeals.site' && window.location.hostname !== 'www.kingjdeals.site' && window.location.hostname !== 'dataghananow.com') {
                    window.history.replaceState({}, document.title, window.location.pathname);
                } else {
                    window.history.replaceState({}, document.title, "/");
                }
            } catch (histErr) {
                console.warn("[Payment Verification] History state update notice:", histErr);
            }
        };

        const trimmedReference = reference.trim();
        const isLegacyKorapayCallback =
            methodParam === 'korapay' || trimmedReference.toUpperCase().startsWith('KORA');

        if (isLegacyKorapayCallback) {
            console.info(`[Payment Verification] Skipping Paystack verification for legacy Korapay callback: ${trimmedReference}`);
            toast.info("This link belongs to a legacy Korapay payment. Historical order records remain preserved in My Orders.");
            cleanHistoryUrl();
        } else {
            toast.info("Verifying your payment, please wait...", { duration: 5000 });

            const verifyPayment = async (attempt = 1): Promise<void> => {
                const maxAttempts = 3;
                try {
                    const verifyEndpoint = '/api/verify-payment';
                    const apiUrl = getApiUrl(verifyEndpoint);
                    console.log(`[Payment Verification] Attempt ${attempt}/${maxAttempts} sending verification request to: ${apiUrl} for reference: ${reference}`);

                const headers = await getOptionalAuthHeaders();
                const storedRefCode = typeof window !== 'undefined'
                    ? (localStorage.getItem('dgn_referred_by') || sessionStorage.getItem('dgn_referred_by') || '')
                    : '';

                const response = await fetch(apiUrl, {
                    method: 'POST',
                    headers,
                    body: JSON.stringify({
                        reference,
                        orderId: reference,
                        ...(storedRefCode ? { referredBy: storedRefCode } : {})
                    })
                });

                const resData = await response.json().catch((jsonErr) => {
                    console.error("[Payment Verification] Failed to parse backend JSON response:", jsonErr);
                    return {};
                });

                console.log("[Payment Verification] Backend verification response:", resData);

                // Retry automatically on transient gateway errors (503) or in-flight/pending MoMo confirmations (202)
                if ((response.status === 202 || response.status === 503 || resData.retryable === true || resData.pending === true) && attempt < maxAttempts) {
                    await new Promise((r) => setTimeout(r, 1800));
                    return verifyPayment(attempt + 1);
                }

                if (response.ok && resData.success && resData.verified !== false) {
                    if (
                        resData.verifiedPayment &&
                        auth.currentUser?.emailVerified &&
                        auth.currentUser?.email &&
                        ADMIN_EMAILS.includes(auth.currentUser.email.trim().toLowerCase())
                    ) {
                        const vp = resData.verifiedPayment;
                        const targetOrderId = vp.orderId || reference;
                        const orderRef = doc(db, 'orders', targetOrderId);
                        getDoc(orderRef)
                            .then((existingSnap) => {
                                const existingData = existingSnap.exists() ? existingSnap.data() : null;
                                const existingStatus = String(existingData?.status || '').toLowerCase().trim();
                                const activeFulfillment = new Set([
                                    'processing', 'accepted', 'delivered', 'completed', 'declined', 'cancelled', 'failed'
                                ]);
                                const nextStatus = activeFulfillment.has(existingStatus)
                                    ? existingData!.status
                                    : (vp.status || 'paid');
                                return setDoc(
                                    orderRef,
                                    {
                                        status: nextStatus,
                                        paymentStatus: 'success',
                                        paymentMethod: vp.paymentMethod || existingData?.paymentMethod || 'Paystack',
                                        payment_provider: 'paystack',
                                        paymentReference: vp.paymentReference || reference,
                                        ...(vp.amountPaid != null ? { amountPaid: Number(vp.amountPaid) } : {}),
                                        ...(vp.paymentTimestamp ? { paymentTimestamp: vp.paymentTimestamp } : {}),
                                        verifiedByBackend: true,
                                        updatedAt: serverTimestamp(),
                                    },
                                    { merge: true }
                                );
                            })
                            .catch(() => {});
                    }

                    if (resData.unlockedAgent) {
                        toast.success("Agent Access Unlocked! Welcome");
                    }

                    toast.success("Payment Successful ✅");
                    notifyPostPurchasePaymentVerified(trimmedReference);
                    if (resData.bookingCode) {
                        window.dispatchEvent(new CustomEvent("BOOKING_CODE_REVEALED", { detail: resData.bookingCode }));
                    }
                    if (!reference.startsWith("BC_") && params.get("service") !== "booking_codes") {
                        setIsHistoryView(true); // Take user to view their orders for standard data/bundle orders
                    }
                    cleanHistoryUrl();
                } else if (resData.cancelled || resData.status === 'cancelled') {
                    console.info("[Payment Verification] Checkout was cancelled before completion:", resData);
                    toast.info(resData.error || "Payment was cancelled before completion.");
                    cleanHistoryUrl();
                } else if (response.status === 202 || response.status === 503 || resData.pending || resData.retryable) {
                    console.info("[Payment Verification] Payment still pending confirmation:", resData);
                    toast.info("Payment confirmation is still processing. Check your My Orders page shortly.");
                    cleanHistoryUrl();
                } else {
                    // Authoritative failure from backend — do NOT blindly mutate Firestore on the client
                    console.warn("[Payment Verification] Backend reported payment not completed:", resData);
                    toast.error(resData.error || "Payment was unsuccessful.");
                    cleanHistoryUrl();
                }
            } catch (err: any) {
                if (attempt < maxAttempts) {
                    await new Promise((r) => setTimeout(r, 1800));
                    return verifyPayment(attempt + 1);
                }
                console.error("[Payment Verification Error] Request failed:", err.message || err);
                toast.info("We could not confirm your payment right now. Check My Orders in a moment — your order status has been preserved.");
                cleanHistoryUrl();
            }
            };

            verifyPayment();
        }
    }

    let profileUnsubscribe: (() => void) | undefined;
    let agentUnsubscribe: (() => void) | undefined;

    // Shared announcement subscription (hydrated from bootstrap cache, 0 extra reads)
    const unsubAnnouncement = subscribePublicSetting('announcement', (data) => {
      if (data) setAnnouncement(data as any);
    });

    // Check for returning redirect auth credential ONLY when a redirect sign-in was initiated
    // outside an iframe. Calling getRedirectResult unconditionally opens Firebase's hidden auth
    // iframe, whose ping times out with auth/network-request-failed in preview iframes/strict browsers.
    let shouldCheckRedirect = false;
    try {
      const inIframe = window.self !== window.top;
      shouldCheckRedirect = !inIframe && sessionStorage.getItem('dgn_auth_redirect_pending') === '1';
    } catch {
      shouldCheckRedirect = false;
    }

    if (shouldCheckRedirect) {
      getRedirectResult(auth)
        .then((res) => {
          if (res?.user && !res.user.isAnonymous) {
            console.log("[App Auth] Redirect result resolved:", res.user.email);
            setUser(res.user);
            setIsAuthLoading(false);
            try {
              localStorage.setItem('dgn_authenticated_user', 'true');
              localStorage.setItem('dgn_auth_uid', res.user.uid);
              if (res.user.email) localStorage.setItem('dgn_auth_email', res.user.email);
            } catch {}
            syncUserCustomerRecord(res.user).catch(console.warn);
          }
        })
        .catch((err) => {
          if (err?.code && err.code !== 'auth/popup-closed-by-user') {
            console.warn("[App Auth] getRedirectResult notice:", err);
          }
        })
        .finally(() => {
          try {
            sessionStorage.removeItem('dgn_auth_redirect_pending');
          } catch {}
        });
    }

    const authUnsubscribe = onAuthStateChanged(auth, async (authUser) => {
      // Prioritize active auth instance or restore from currentUser
      const activeUser = authUser || (auth.currentUser && !auth.currentUser.isAnonymous ? auth.currentUser : null);
      
      if (activeUser && !activeUser.isAnonymous) {
        setUser(activeUser);
        setIsAuthLoading(false);
        const userIsAdmin = Boolean(
          activeUser.emailVerified &&
          activeUser.email &&
          ADMIN_EMAILS.includes(activeUser.email.trim().toLowerCase())
        );
        setIsAdmin(userIsAdmin);

        // Record persistent session marker so iPhone/Safari reload never flashes unauthenticated screen
        try {
          localStorage.setItem('dgn_authenticated_user', 'true');
          localStorage.setItem('dgn_auth_uid', activeUser.uid);
          if (activeUser.email) localStorage.setItem('dgn_auth_email', activeUser.email);
        } catch {}

        if (profileUnsubscribe) {
          profileUnsubscribe();
          profileUnsubscribe = undefined;
        }
        if (agentUnsubscribe) {
          agentUnsubscribe();
          agentUnsubscribe = undefined;
        }

        // Ensure user profile and email in Firestore safely with zero damage
        syncUserCustomerRecord(activeUser).catch((err) => {
          console.warn("[App Auth] Non-blocking customer email sync notice:", err);
        });

        // Real-time profile listener with quota-safe error handler
        if (!isFirestoreQuotaCoolingDown()) {
          profileUnsubscribe = onSnapshot(
            doc(db, 'users', activeUser.uid),
            async (docSnapshot) => {
              if (docSnapshot.exists()) {
                const data = docSnapshot.data() as UserProfile;
                setProfile(data);
                const isEmailAdmin = Boolean(
                  activeUser.emailVerified &&
                  ADMIN_EMAILS.includes((activeUser.email || '').trim().toLowerCase())
                );
                setIsAdmin(isEmailAdmin);
              }
            },
            (err) => {
              logFirestoreNotice('User Profile', err);
            }
          );

          // Real-time agent listener with quota-safe error handler
          agentUnsubscribe = onSnapshot(
            doc(db, 'agents', activeUser.uid),
            (docSnapshot) => {
              setHasRegisteredAgent(docSnapshot.exists());
            },
            (error: any) => {
              logFirestoreNotice('Agent Listener', error);
            }
          );
        }
      } else {
        // If authUser is null, verify if the user explicitly clicked logout
        const isPersisted = typeof window !== 'undefined' && (localStorage.getItem('dgn_authenticated_user') === 'true' || localStorage.getItem('kingj_authenticated_user') === 'true');
        
        // If not manually logged out, check if auth.currentUser is available or token is renewing
        if (auth.currentUser && !auth.currentUser.isAnonymous) {
          setUser(auth.currentUser);
          setIsAuthLoading(false);
        } else if (isPersisted) {
          // If persisted marker exists on iPhone, give Firebase time to restore rather than logging out
          console.log("[App Auth] Session token restoring from local persistence...");
          // We keep user state if we had one previously
          setUser((prev: any) => prev || null);
          setIsAuthLoading(false);
        } else {
          setUser(null);
          setProfile(null);
          setIsAdmin(false);
          setHasRegisteredAgent(false);
          setIsAuthLoading(false);
        }
      }
    });

    // Handle iOS Safari tab resume / wake from sleep
    // Ensures Firebase Auth maintains active connection and does not log out when phone is unlocked after 5+ minutes
    const handleVisibilityOrFocus = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        const currentUser = auth.currentUser;
        if (currentUser && !currentUser.isAnonymous) {
          setUser(currentUser);
          setIsAuthLoading(false);
        }
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityOrFocus);
    window.addEventListener('focus', handleVisibilityOrFocus);

    return () => {
      authUnsubscribe();
      unsubAnnouncement();
      if (profileUnsubscribe) profileUnsubscribe();
      if (agentUnsubscribe) agentUnsubscribe();
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
      window.removeEventListener('focus', handleVisibilityOrFocus);
    };
  }, []);

  // Ensure Monetag In-Page Push is completely removed whenever user is authenticated
  useEffect(() => {
    if (user) {
      cleanupMonetagInPagePush();

      // Sweeps to eliminate delayed elements spawned by Monetag timeouts
      const timer1 = setTimeout(() => cleanupMonetagInPagePush(), 500);
      const timer2 = setTimeout(() => cleanupMonetagInPagePush(), 1500);
      const timer3 = setTimeout(() => cleanupMonetagInPagePush(), 3000);

      return () => {
        clearTimeout(timer1);
        clearTimeout(timer2);
        clearTimeout(timer3);
      };
    }
  }, [user, isAdminView, isHistoryView, isStreamView, isDownloadView, currentSeoPage]);

  // Listen for PC Games delivery (bounded + quota-safe error handler)
  useEffect(() => {
    let ordersUnsub: (() => void) | undefined;
    if (user && !isFirestoreQuotaCoolingDown()) {
      const q = query(
        collection(db, 'orders'),
        where('userId', '==', user.uid),
        where('network', '==', 'PC Games'),
        limit(25)
      );

      ordersUnsub = onSnapshot(
        q,
        (snapshot) => {
          let hasDelivered = false;
          snapshot.docs.forEach((docSnap) => {
            const data = docSnap.data();
            if (data.status === 'delivered') {
              if (data.network === "PC Games" || (data.bundle && data.bundle.includes("FC 26"))) {
                hasDelivered = true;
              }
            }
          });

          if (hasDelivered) {
            setDownloadReadyUrl("https://mega.nz/folder/8VxmSKwa#UmP1qPm5PaSvMfGTbBFvCQ");
            setIsDownloadView((prev) => (!downloadReadyUrl ? true : prev));
          } else {
            setDownloadReadyUrl(null);
            setIsDownloadView(false);
          }
        },
        (err) => {
          logFirestoreNotice('PC Games Delivery', err);
        }
      );
    }
    return () => {
      if (ordersUnsub) ordersUnsub();
    };
  }, [user, isAdminView]);

  // Navigation and Agent Store check effect
  useEffect(() => {
    const handleHomeNav = () => {
      setIsAdminView(false);
      setIsHistoryView(false);
      setIsStreamView(false);
      setIsDownloadView(false);
      setIsAgentStoreView(false);
      setAgentContext(null);
      setAgentStoreError(null);
      setAgentStoreLoading(false);
      if (typeof window !== 'undefined' && (window.location.pathname.startsWith('/store/') || new URLSearchParams(window.location.search).has('agent'))) {
        window.history.pushState({}, '', '/');
      }
      window.scrollTo({ top: 0, behavior: 'smooth' });
    };

    const handleHistoryNav = () => {
      setIsHistoryView(true);
      setIsAdminView(false);
      setIsStreamView(false);
      setIsDownloadView(false);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    };

    const handleAgentStoreNav = () => {
      if (user) {
        setIsStreamView(true);
        setIsAdminView(false);
        setIsHistoryView(false);
        setIsDownloadView(false);
      } else {
        window.dispatchEvent(new Event('OPEN_AUTH_MODAL'));
      }
      window.scrollTo({ top: 0, behavior: 'smooth' });
    };

    window.addEventListener('NAVIGATE_TO_HOME', handleHomeNav);
    window.addEventListener('NAVIGATE_TO_HISTORY', handleHistoryNav);
    window.addEventListener('NAVIGATE_TO_AGENT_STORE', handleAgentStoreNav);

    return () => {
      window.removeEventListener('NAVIGATE_TO_HOME', handleHomeNav);
      window.removeEventListener('NAVIGATE_TO_HISTORY', handleHistoryNav);
      window.removeEventListener('NAVIGATE_TO_AGENT_STORE', handleAgentStoreNav);
    };
  }, [user]);

  useEffect(() => {
    const path = window.location.pathname;
    const match = path.match(/^\/store\/([a-zA-Z0-9_\-]+)$/);
    const searchParams = new URLSearchParams(window.location.search);
    const slug = (match ? match[1] : searchParams.get('agent'))?.trim() || '';

    if (!slug) {
      setIsAgentStoreView(false);
      setAgentStoreLoading(false);
      setAgentStoreError(null);
      return;
    }

    // Avoid re-flashing loading state when auth finishes resolving if this slug is already loaded
    if (
      agentContext &&
      String(agentContext.agent_slug || '').toLowerCase() === slug.toLowerCase() &&
      agentStoreRetryKey === 0
    ) {
      setIsAgentStoreView(true);
      setAgentStoreLoading(false);
      setAgentStoreError(null);
      return;
    }

    let cancelled = false;
    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), 15000);

    setIsAgentStoreView(true);
    setAgentStoreLoading(true);
    setAgentStoreError(null);

    const loadAgentStore = async () => {
      try {
        const headers = await getOptionalAuthHeaders();
        const res = await fetch(getApiUrl(`/api/agent-store/${encodeURIComponent(slug)}`), {
          headers,
          signal: controller.signal,
        });
        const data = await res.json().catch(() => ({}));

        if (res.ok && data?.success && data?.agent && data.agent.agent_name) {
          if (!cancelled) {
            setAgentContext(data.agent);
            setAgentStoreError(null);
          }
          return;
        }

        // Fallback if signed-in agent/owner opens their own storefront before public catalog sync
        const activeUser = auth.currentUser;
        if (activeUser && !activeUser.isAnonymous) {
          try {
            const ownSnap = await getDoc(doc(db, 'agents', activeUser.uid));
            if (ownSnap.exists()) {
              const ownData = ownSnap.data() || {};
              const ownSlug = String(ownData.agent_slug || '').trim();
              if (ownSlug && ownSlug.toLowerCase() === slug.toLowerCase()) {
                const sanitized = {
                  id: ownSnap.id,
                  agent_name: String(ownData.agent_name || 'Agent'),
                  agent_slug: ownSlug,
                  prices: ownData.prices || {},
                };
                // Best-effort sync to public /agent_stores catalog
                setDoc(
                  doc(db, 'agent_stores', ownSnap.id),
                  {
                    ...sanitized,
                    updated_at: serverTimestamp(),
                  },
                  { merge: true }
                ).catch(() => {});
                if (!cancelled) {
                  setAgentContext(sanitized);
                  setAgentStoreError(null);
                }
                return;
              }
            }
          } catch (ownerFallbackErr) {
            console.warn('[Agent Store] Signed-in owner fallback notice:', ownerFallbackErr);
          }
        }

        if (!cancelled) {
          setAgentContext(null);
          setAgentStoreError(
            res.status === 404
              ? 'This agent storefront could not be found or is no longer active.'
              : data?.error || 'Could not load this agent storefront right now. Please try again.'
          );
        }
      } catch (err: any) {
        if (!cancelled) {
          console.error('Agent store fetch notice:', err);
          setAgentContext(null);
          setAgentStoreError(
            err?.name === 'AbortError'
              ? 'Loading the agent storefront timed out. Please check your connection and retry.'
              : 'Network error while loading this agent storefront. Please try again.'
          );
        }
      } finally {
        window.clearTimeout(timeoutId);
        if (!cancelled) {
          setAgentStoreLoading(false);
        }
      }
    };

    loadAgentStore();

    return () => {
      cancelled = true;
      window.clearTimeout(timeoutId);
      controller.abort();
    };
  }, [user, agentStoreRetryKey]);

  const [activeService, setActiveService] = useState('data');

  const handleSelectBundle = (bundle: Bundle) => {
    const sid = getServiceIdForProduct(bundle);
    if (sid && isProductOutOfStock(bundle)) {
      toast.error(`${getServiceName(sid)} is temporarily Out of Stock.`, {
        description: 'Purchases for this service are paused until stock is restored.',
      });
      return;
    }
    // Guest shoppers can select and purchase bundles directly without login
    setSelectedBundle(bundle);
  };

  if (blogRoute?.mode === 'article' && blogRoute.post) {
    return (
      <>
        <Toaster position="top-center" richColors />
        <ChristmasAmbientAccents enabled={christmasEnabled} />
        <Suspense fallback={<PageViewFallback />}>
          <BlogArticlePage post={blogRoute.post} onNavigateToStore={handleNavigateToStore} />
          <WhatsAppChannelAdModal />
          <PostPurchaseWhatsAppModal />
        </Suspense>
      </>
    );
  }

  if (blogRoute?.mode === 'index' || blogRoute?.mode === 'tutorials') {
    return (
      <>
        <Toaster position="top-center" richColors />
        <ChristmasAmbientAccents enabled={christmasEnabled} />
        <Suspense fallback={<PageViewFallback />}>
          <BlogIndexPage
            mode={blogRoute.mode === 'tutorials' ? 'tutorials' : 'blog'}
            onNavigateToStore={handleNavigateToStore}
          />
          <WhatsAppChannelAdModal />
          <PostPurchaseWhatsAppModal />
        </Suspense>
      </>
    );
  }

  if (currentSeoPage) {
    return (
      <>
        <Toaster position="top-center" richColors />
        <ChristmasAmbientAccents enabled={christmasEnabled} />
        <Suspense fallback={<PageViewFallback />}>
          <SeoPageLayout
            data={currentSeoPage}
            onNavigateToStore={handleNavigateToStore}
            user={user}
          />
          <WhatsAppChannelAdModal />
          <PostPurchaseWhatsAppModal />
        </Suspense>
      </>
    );
  }

  const isSharedAgentStoreRoute = isAgentStoreView && !(isDownloadView && downloadReadyUrl);

  return (
    <div className="min-h-screen bg-background font-sans antialiased">
      <Toaster position="top-center" richColors />
      <ChristmasAmbientAccents enabled={christmasEnabled && !(isAdminView && isAdmin)} />
      
      {announcement?.active && (
        <motion.div 
          initial={{ height: 0, opacity: 0 }}
          animate={{ height: 'auto', opacity: 1 }}
          className={`py-2 px-4 text-center font-bold text-sm relative z-[60] shadow-sm ${
            announcement.color === 'red' ? 'bg-red-500 text-white' :
            announcement.color === 'yellow' ? 'bg-yellow-500 text-black' :
            announcement.color === 'green' ? 'bg-green-500 text-white' :
            announcement.color === 'blue' ? 'bg-blue-500 text-white' :
            announcement.color === 'primary' ? 'bg-primary text-primary-foreground' :
            announcement.type === 'discount' ? 'bg-primary text-white' :
            announcement.type === 'alert' ? 'bg-red-500 text-white' :
            'bg-blue-500 text-white'
          }`}
        >
          <div className="container mx-auto flex items-center justify-center gap-2">
            <Zap className="w-4 h-4" />
            <span>{announcement.text}</span>
            <Zap className="w-4 h-4" />
          </div>
        </motion.div>
      )}

      {!isSharedAgentStoreRoute && (
        <Navbar 
          onAdminView={(v) => { setIsAdminView(v); setIsHistoryView(false); setIsStreamView(false); setIsDownloadView(false); }} 
          onHistoryView={(v) => { setIsHistoryView(v); setIsAdminView(false); setIsStreamView(false); setIsDownloadView(false); }}
          onStreamView={(v) => { setIsStreamView(v); setIsAdminView(false); setIsHistoryView(false); setIsDownloadView(false); }}
          onDownloadView={(v) => { setIsDownloadView(v); setIsAdminView(false); setIsHistoryView(false); setIsStreamView(false); }}
          isAdminView={isAdminView}
          isHistoryView={isHistoryView}
          isStreamView={isStreamView}
          isDownloadView={isDownloadView}
          downloadReady={!!downloadReadyUrl}
          isAdmin={isAdmin}
          user={user}
          profile={profile}
          isAuthLoading={isAuthLoading}
          agentContext={agentContext}
        />
      )}
      
      <main>
        <Suspense fallback={<PageViewFallback />}>
          {isDownloadView && downloadReadyUrl ? (
            <DownloadPage
              url={downloadReadyUrl}
              onBack={() => setIsDownloadView(false)}
            />
          ) : isAgentStoreView ? (
            agentStoreLoading && !agentContext ? (
              <div className="flex flex-col items-center justify-center min-h-[70vh] gap-4 px-4">
                <Loader2 className="w-12 h-12 text-primary animate-spin" />
                <p className="text-slate-500 font-black text-xs tracking-[0.2em]">LOADING AGENT STORE...👑</p>
              </div>
            ) : agentContext ? (
              <div className="min-h-screen">
                <div className="pt-8 sm:pt-10 pb-10 px-4 text-center bg-gradient-to-b from-primary/5 to-transparent">
                  <div className="inline-flex items-center gap-2 px-6 py-2 rounded-full bg-slate-900 text-white text-xs font-black uppercase tracking-widest mb-6 shadow-lg">
                    <Crown className="w-4 h-4 text-primary" />
                    VERIFIED ROYAL AGENT
                  </div>
                  <h2 className="text-4xl md:text-6xl font-black mb-4 dark:text-white uppercase tracking-tight">
                    {(agentContext.agent_name || 'AGENT').toUpperCase()}'S DEALS
                  </h2>
                  <p className="text-slate-500 font-bold max-w-xl mx-auto text-base md:text-lg">
                    Welcome to my store! Tap any bundle below to purchase with instant auto-delivery.
                  </p>
                </div>
                <BundleList onSelectBundle={handleSelectBundle} agentContext={agentContext} />
              </div>
            ) : (
              <div className="flex flex-col items-center justify-center min-h-[70vh] px-4 py-10">
                <div className="max-w-md w-full bg-white dark:bg-slate-950 rounded-[2rem] p-8 text-center border-2 border-slate-200 dark:border-slate-800 shadow-xl space-y-5">
                  <div className="w-16 h-16 rounded-2xl bg-amber-500/10 text-amber-500 flex items-center justify-center mx-auto">
                    <AlertTriangle className="w-8 h-8" />
                  </div>
                  <div className="space-y-2">
                    <h2 className="text-xl font-black uppercase tracking-tight dark:text-white">
                      Agent Storefront Unavailable
                    </h2>
                    <p className="text-sm font-semibold text-slate-500 dark:text-slate-400">
                      {agentStoreError || 'We could not load this agent storefront right now.'}
                    </p>
                  </div>
                  <div className="flex flex-col sm:flex-row gap-3 pt-2">
                    <button
                      type="button"
                      onClick={() => setAgentStoreRetryKey((k) => k + 1)}
                      className="flex-1 h-11 px-4 rounded-xl bg-primary text-secondary font-black text-xs uppercase tracking-wider inline-flex items-center justify-center gap-2 cursor-pointer hover:opacity-90 transition"
                    >
                      <RefreshCw className="w-4 h-4" />
                      Retry
                    </button>
                    <button
                      type="button"
                      onClick={() => window.dispatchEvent(new Event('NAVIGATE_TO_HOME'))}
                      className="flex-1 h-11 px-4 rounded-xl bg-slate-100 dark:bg-slate-900 text-foreground dark:text-white font-black text-xs uppercase tracking-wider inline-flex items-center justify-center gap-2 cursor-pointer hover:bg-slate-200 dark:hover:bg-slate-800 transition"
                    >
                      <ArrowLeft className="w-4 h-4" />
                      Main Store
                    </button>
                  </div>
                </div>
              </div>
            )
          ) : isAdminView && isAdmin ? (
            <AdminDashboard />
          ) : isHistoryView ? (
            <MyOrders user={user} profile={profile} onBackHome={() => setIsHistoryView(false)} />
          ) : isStreamView && user ? (
            <AgentStore profile={profile} onSelectBundle={handleSelectBundle} />
          ) : (
            <>
              <Hero />
              <BundleList onSelectBundle={handleSelectBundle} isAgentUser={hasRegisteredAgent || !!profile?.isAgent} profile={profile} />
            </>
          )}
        </Suspense>
      </main>

      {selectedBundle && (
        <Suspense fallback={null}>
          <CheckoutForm
            bundle={selectedBundle}
            onClose={() => setSelectedBundle(null)}
            profile={profile}
            agentContext={agentContext}
            isAgentUser={hasRegisteredAgent || !!profile?.isAgent}
          />
        </Suspense>
      )}

      <Footer />

      <Suspense fallback={null}>
        {user && <PriceDropNotifier />}
        <GetFreeDataWidget />
        <WhatsAppChannelButton />
        {isAppDownloadOpen && (
          <AppDownloadModal
            isOpen={isAppDownloadOpen}
            onClose={() => setIsAppDownloadOpen(false)}
          />
        )}
        <WhatsAppChannelAdModal />
        <ReferralPromoModal user={user} profile={profile} />
        <PostPurchaseWhatsAppModal />
      </Suspense>
    </div>
  );
}
