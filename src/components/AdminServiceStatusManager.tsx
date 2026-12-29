import React, { useState, useEffect } from "react";
import { db, auth } from "@/src/lib/firebase";
import { collection, onSnapshot, doc, setDoc, serverTimestamp } from "firebase/firestore";
import { getApiUrl } from "@/src/lib/api";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Loader2, ShieldCheck, CheckCircle2, XCircle, RefreshCw, AlertTriangle, CreditCard } from "lucide-react";
import { toast } from "sonner";
import { usePaymentAvailability, updatePaymentAvailabilitySetting } from "@/src/hooks/usePaymentAvailability";
import type { PaymentGatewayChoice } from "@/src/lib/moolre";
import { applyLocalServiceStatusOverride } from "@/src/hooks/useServiceStatus";
import type { ServiceId } from "@/src/lib/serviceStatus";

interface ServiceItem {
  id: string;
  name: string;
  description: string;
  status: "in_stock" | "out_of_stock";
  updatedAt?: any;
  updatedBy?: string;
}

const DEFAULT_SERVICES: ServiceItem[] = [
  { id: "mtn", name: "MTN Data", description: "MTN data bundles and topups", status: "in_stock" },
  { id: "airteltigo", name: "AirtelTigo (AT)", description: "AirtelTigo / AT data bundles", status: "in_stock" },
  { id: "telecel", name: "Telecel", description: "Telecel data bundles and topups", status: "in_stock" },
  { id: "checkers", name: "Checkers", description: "Results checker pins (WAEC, BECE, NOVDEC)", status: "in_stock" },
  { id: "booking_codes", name: "Booking Codes", description: "VIP betting booking codes", status: "in_stock" },
  { id: "game_coins", name: "Game Coins", description: "FC Mobile points and mobile game currency", status: "in_stock" },
  { id: "pc_games", name: "PC Games", description: "PC games digital downloads and setups", status: "in_stock" },
];

export default function AdminServiceStatusManager() {
  const [services, setServices] = useState<ServiceItem[]>(DEFAULT_SERVICES);
  const [loading, setLoading] = useState(true);
  const [updatingId, setUpdatingId] = useState<string | null>(null);
  const [statusQuotaExceeded, setStatusQuotaExceeded] = useState(false);
  const [updatingGateway, setUpdatingGateway] = useState<PaymentGatewayChoice | null>(null);
  const {
    availability: paymentAvailability,
    loading: paymentLoading,
    bothUnavailable: allPaymentsUnavailable,
  } = usePaymentAvailability();

  useEffect(() => {
    // 1. Initial REST fetch
    const fetchStatuses = async () => {
      try {
        const res = await fetch(getApiUrl("/api/service-status"));
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.success && data.statuses) {
          if (data.quotaExceeded) setStatusQuotaExceeded(true);
          const updated = DEFAULT_SERVICES.map((def) => {
            const remote = data.statuses[def.id];
            if (remote) {
              return {
                ...def,
                status: remote.status === "out_of_stock" ? "out_of_stock" : "in_stock",
                updatedAt: remote.updatedAt,
              };
            }
            return def;
          });
          setServices(updated);
        }
      } catch (err) {
        console.warn("[Service Status] Fetch error:", err);
      } finally {
        setLoading(false);
      }
    };

    fetchStatuses();

    // 2. Real-time Firestore snapshot listener
    let unsubscribe: (() => void) | undefined;
    try {
      const colRef = collection(db, "service_status");
      unsubscribe = onSnapshot(
        colRef,
        (snap) => {
          setStatusQuotaExceeded(false);
          const map: Record<string, any> = {};
          snap.docs.forEach((d) => {
            map[d.id] = d.data();
          });
          setServices((prev) =>
            prev.map((def) => {
              const remote = map[def.id];
              if (remote) {
                return {
                  ...def,
                  status: remote.status === "out_of_stock" ? "out_of_stock" : "in_stock",
                  updatedAt: remote.updatedAt,
                  updatedBy: remote.updatedBy,
                };
              }
              return def;
            })
          );
          setLoading(false);
        },
        (err) => {
          const msg = String((err as any)?.message || err || "").toLowerCase();
          if (msg.includes("quota") || String((err as any)?.code || "").toLowerCase().includes("resource-exhausted")) {
            setStatusQuotaExceeded(true);
          }
          console.warn("[Service Status] Snapshot listener notice:", err?.message || err);
        }
      );
    } catch (e) {
      setLoading(false);
    }

    return () => {
      if (unsubscribe) unsubscribe();
    };
  }, []);

  const handleToggleStatus = async (serviceId: string, currentStatus: "in_stock" | "out_of_stock") => {
    const newStatus = currentStatus === "in_stock" ? "out_of_stock" : "in_stock";
    setUpdatingId(serviceId);

    try {
      const targetSvc = services.find((s) => s.id === serviceId);
      await setDoc(
        doc(db, "service_status", serviceId),
        {
          serviceId,
          serviceName: targetSvc?.name || serviceId,
          status: newStatus,
          updatedAt: serverTimestamp(),
          updatedBy: auth.currentUser?.email || "Admin",
        },
        { merge: true }
      );

      if (serviceId === "checkers") {
        await setDoc(
          doc(db, "settings", "results_checker"),
          {
            inStock: newStatus === "in_stock",
            isOutOfStock: newStatus === "out_of_stock",
            outOfStock: newStatus === "out_of_stock",
            updatedAt: serverTimestamp(),
          },
          { merge: true }
        ).catch((syncErr) => {
          console.warn("[Service Status] Legacy results_checker sync notice:", syncErr);
        });
      }

      // Sync immediately into shared client store + cache so storefront reflects change right away
      applyLocalServiceStatusOverride(serviceId as ServiceId, newStatus, targetSvc?.name);

      // Invalidate server-side service_status & bootstrap caches immediately (avoid 45-60s stale reads)
      const token = await auth.currentUser?.getIdToken().catch(() => null);
      if (token) {
        fetch(getApiUrl("/api/admin/cache/invalidate"), {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ scope: "settings" }),
        }).catch(() => {});
      }

      // Optimistic state update
      setServices((prev) =>
        prev.map((s) => (s.id === serviceId ? { ...s, status: newStatus } : s))
      );

      toast.success(
        `${targetSvc?.name || serviceId} marked as ${newStatus === "in_stock" ? "In Stock 🟢" : "Out of Stock 🔴"}`
      );
    } catch (err: any) {
      const msg = String(err?.message || err || "");
      const isQuota = msg.toLowerCase().includes("quota") || String(err?.code || "").toLowerCase().includes("resource-exhausted");
      if (isQuota) setStatusQuotaExceeded(true);
      console.error("[Service Status Update Error]:", err);
      toast.error(
        isQuota
          ? "Firestore daily quota exceeded. Service status could not be updated until quota resets at midnight Pacific."
          : msg || "Failed to update service status in database"
      );
    } finally {
      setUpdatingId(null);
    }
  };

  const handleTogglePaymentMethod = async (gateway: PaymentGatewayChoice) => {
    const currentEnabled = gateway === "paystack" ? paymentAvailability.paystack : paymentAvailability.moolre;
    const nextEnabled = !currentEnabled;
    const label = gateway === "paystack" ? "Paystack" : "Moolre MoMo";
    setUpdatingGateway(gateway);

    try {
      await updatePaymentAvailabilitySetting({ [gateway]: nextEnabled });
      toast.success(
        `${label} marked as ${nextEnabled ? "Available" : "Unavailable"}`
      );
    } catch (err: any) {
      console.error("[Payment Method Availability Update Error]:", err);
      toast.error(err?.message || `Failed to update ${label} availability`);
    } finally {
      setUpdatingGateway(null);
    }
  };

  const paymentMethodCards: Array<{
    id: PaymentGatewayChoice;
    name: string;
    subtitle: string;
    available: boolean;
    logoSrc: string;
    logoAlt: string;
    logoWidth: number;
    logoHeight: number;
    logoBgClass: string;
  }> = [
    {
      id: "paystack",
      name: "Paystack",
      subtitle: "Card / Mobile Money online checkout",
      available: paymentAvailability.paystack,
      logoSrc: "/images/payment/paystack-logo.svg",
      logoAlt: "Paystack",
      logoWidth: 157,
      logoHeight: 28,
      logoBgClass: "bg-white border border-slate-200/80",
    },
    {
      id: "moolre",
      name: "Moolre MoMo",
      subtitle: "Direct MTN / Telecel / AT Mobile Money",
      available: paymentAvailability.moolre,
      logoSrc: "/images/payment/moolre-logo.png",
      logoAlt: "Moolre",
      logoWidth: 1464,
      logoHeight: 372,
      logoBgClass: "bg-slate-900 border border-slate-700/80",
    },
  ];

  return (
    <div className="space-y-6">
      {/* Payment Methods Availability Controls */}
      <Card className="rounded-3xl border-2 bg-white dark:bg-slate-950 dark:border-slate-800 shadow-sm overflow-hidden">
        <CardHeader className="p-6 sm:p-8 bg-slate-50 dark:bg-slate-900/50 border-b dark:border-slate-800">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div>
              <CardTitle className="text-xl sm:text-2xl font-black text-slate-900 dark:text-white flex items-center gap-2.5">
                <CreditCard className="w-6 h-6 text-primary" />
                Payment Methods
              </CardTitle>
              <CardDescription className="text-xs sm:text-sm font-semibold text-slate-500 dark:text-slate-400 mt-1">
                Switch Paystack or Moolre MoMo on or off across every checkout instantly. Disabling a gateway stops only new payments while in-progress payments, callbacks, verification, and order tracking continue normally.
              </CardDescription>
            </div>
          </div>
        </CardHeader>

        <CardContent className="p-6 sm:p-8 space-y-4">
          {allPaymentsUnavailable && (
            <div className="p-4 rounded-2xl border-2 border-red-500/40 bg-red-500/10 dark:bg-red-950/20 flex items-start gap-3">
              <AlertTriangle className="w-5 h-5 text-red-600 dark:text-red-400 shrink-0 mt-0.5" />
              <div className="text-xs sm:text-sm">
                <p className="font-black text-red-700 dark:text-red-300 uppercase tracking-tight">
                  All payment methods are currently unavailable
                </p>
                <p className="font-medium text-red-700/90 dark:text-red-200/90 mt-0.5">
                  New purchases are paused across the website until at least one gateway is switched back to Available.
                </p>
              </div>
            </div>
          )}

          {paymentLoading ? (
            <div className="flex flex-col items-center justify-center py-10">
              <Loader2 className="w-7 h-7 animate-spin text-primary mb-2" />
              <p className="text-xs font-bold uppercase tracking-widest text-slate-400">
                Loading payment methods...
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {paymentMethodCards.map((method) => {
                const isUpdating = updatingGateway === method.id;
                return (
                  <div
                    key={method.id}
                    className={`rounded-2xl border-2 p-5 transition-all flex flex-col justify-between gap-4 ${
                      method.available
                        ? "border-emerald-500/30 bg-emerald-500/5 dark:bg-emerald-950/10"
                        : "border-red-500/40 bg-red-500/10 dark:bg-red-950/20"
                    }`}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="space-y-2.5 min-w-0">
                        <div className={`h-9 px-2.5 py-1.5 rounded-lg inline-flex items-center justify-center max-w-[148px] ${method.logoBgClass}`}>
                          <img
                            src={method.logoSrc}
                            alt={method.logoAlt}
                            width={method.logoWidth}
                            height={method.logoHeight}
                            className="h-full w-auto max-w-full object-contain select-none"
                            draggable={false}
                          />
                        </div>
                        <div className="space-y-1">
                          <div className="flex items-center gap-2 flex-wrap">
                            <h3 className="text-base font-black text-slate-900 dark:text-white uppercase tracking-tight">
                              {method.name}
                            </h3>
                            <Badge
                              className={`font-black text-[9px] uppercase px-2 py-0.5 rounded-lg ${
                                method.available
                                  ? "bg-emerald-500 text-white"
                                  : "bg-red-600 text-white"
                              }`}
                            >
                              {method.available ? "Available" : "Unavailable"}
                            </Badge>
                          </div>
                          <p className="text-xs font-medium text-slate-600 dark:text-slate-300">
                            {method.subtitle}
                          </p>
                        </div>
                      </div>

                      <div className="flex items-center gap-2 shrink-0">
                        {isUpdating && <Loader2 className="w-4 h-4 animate-spin text-primary" />}
                        <Switch
                          checked={method.available}
                          disabled={isUpdating}
                          onCheckedChange={() => handleTogglePaymentMethod(method.id)}
                          className="data-[state=checked]:bg-emerald-600 cursor-pointer"
                          aria-label={`Toggle availability for ${method.name}`}
                        />
                      </div>
                    </div>

                    <div className="flex items-center justify-between pt-3 border-t border-slate-200/60 dark:border-slate-800 text-[11px] font-semibold text-slate-500">
                      <span className="flex items-center gap-1">
                        {method.available ? (
                          <>
                            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-500" />
                            <span>Accepting new customer payments</span>
                          </>
                        ) : (
                          <>
                            <XCircle className="w-3.5 h-3.5 text-red-500" />
                            <span>New payments paused; existing orders safe</span>
                          </>
                        )}
                      </span>
                      <span className="font-mono text-[10px]">ID: {method.id}</span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>

      <Card className="rounded-3xl border-2 bg-white dark:bg-slate-950 dark:border-slate-800 shadow-sm overflow-hidden">
      <CardHeader className="p-6 sm:p-8 bg-slate-50 dark:bg-slate-900/50 border-b dark:border-slate-800">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <CardTitle className="text-xl sm:text-2xl font-black text-slate-900 dark:text-white flex items-center gap-2.5">
              <ShieldCheck className="w-6 h-6 text-primary" />
              Service Status
            </CardTitle>
            <CardDescription className="text-xs sm:text-sm font-semibold text-slate-500 dark:text-slate-400 mt-1">
              Manage the availability of services displayed on your storefront. Out-of-stock services display a badge and block new customer purchases instantly.
            </CardDescription>
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => window.location.reload()}
            className="h-9 px-4 rounded-xl text-xs font-bold gap-1.5 cursor-pointer self-start sm:self-auto"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Reload
          </Button>
        </div>
      </CardHeader>

      <CardContent className="p-6 sm:p-8 space-y-4">
        {statusQuotaExceeded && (
          <div className="p-4 rounded-2xl border-2 border-amber-500/40 bg-amber-500/10 flex items-start gap-3">
            <AlertTriangle className="w-5 h-5 text-amber-500 shrink-0 mt-0.5" />
            <div className="text-xs sm:text-sm">
              <p className="font-black text-amber-700 dark:text-amber-300 uppercase tracking-tight">
                Firestore daily read quota reached
              </p>
              <p className="font-medium text-amber-800/90 dark:text-amber-200/90 mt-0.5">
                Live stock status cannot be re-read from Firestore right now, so changes may not sync to other visitors until the free daily quota resets at midnight Pacific.{" "}
                <a
                  href="https://console.firebase.google.com/project/gen-lang-client-0995971216/firestore/databases/ai-studio-a987bde9-8b24-4701-9f29-ec4c734ab001/data?openUpgradeDialog=true"
                  target="_blank"
                  rel="noreferrer"
                  className="underline font-bold"
                >
                  Upgrade database quota
                </a>
              </p>
            </div>
          </div>
        )}
        {loading ? (
          <div className="flex flex-col items-center justify-center py-16">
            <Loader2 className="w-8 h-8 animate-spin text-primary mb-3" />
            <p className="text-xs font-bold uppercase tracking-widest text-slate-400">Loading service availability...</p>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {services.map((svc) => {
              const isInStock = svc.status === "in_stock";
              const isUpdating = updatingId === svc.id;

              return (
                <div
                  key={svc.id}
                  className={`rounded-2xl border-2 p-5 transition-all flex flex-col justify-between gap-4 ${
                    isInStock
                      ? "border-emerald-500/30 bg-emerald-500/5 dark:bg-emerald-950/10"
                      : "border-red-500/40 bg-red-500/10 dark:bg-red-950/20"
                  }`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="space-y-1">
                      <div className="flex items-center gap-2">
                        <h3 className="text-base font-black text-slate-900 dark:text-white uppercase tracking-tight">
                          {svc.name}
                        </h3>
                        <Badge
                          className={`font-black text-[9px] uppercase px-2 py-0.5 rounded-lg ${
                            isInStock
                              ? "bg-emerald-500 text-white"
                              : "bg-red-600 text-white"
                          }`}
                        >
                          {isInStock ? "In Stock" : "Out of Stock"}
                        </Badge>
                      </div>
                      <p className="text-xs font-medium text-slate-600 dark:text-slate-300">
                        {svc.description}
                      </p>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      {isUpdating && <Loader2 className="w-4 h-4 animate-spin text-primary" />}
                      <Switch
                        checked={isInStock}
                        disabled={isUpdating}
                        onCheckedChange={() => handleToggleStatus(svc.id, svc.status)}
                        className="data-[state=checked]:bg-emerald-600 cursor-pointer"
                        aria-label={`Toggle availability for ${svc.name}`}
                      />
                    </div>
                  </div>

                  <div className="flex items-center justify-between pt-3 border-t border-slate-200/60 dark:border-slate-800 text-[11px] font-semibold text-slate-500">
                    <span className="flex items-center gap-1">
                      {isInStock ? (
                        <>
                          <CheckCircle2 className="w-3.5 h-3.5 text-emerald-500" />
                          <span>Storefront purchasing active</span>
                        </>
                      ) : (
                        <>
                          <XCircle className="w-3.5 h-3.5 text-red-500" />
                          <span>Purchases blocked &amp; badged</span>
                        </>
                      )}
                    </span>
                    <span className="font-mono text-[10px]">ID: {svc.id}</span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </CardContent>
    </Card>
    </div>
  );
}
