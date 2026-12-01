import React, { useState } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Sparkles, Loader2, CheckCircle2, EyeOff } from "lucide-react";
import { toast } from "sonner";
import { updateChristmasModeSetting, useChristmasMode } from "@/src/hooks/useChristmasMode";

export default function AdminChristmasManager() {
  const { christmasEnabled, updatedAt, updatedBy } = useChristmasMode();
  const [isUpdating, setIsUpdating] = useState(false);

  const handleToggleChristmas = async (nextChecked: boolean) => {
    if (isUpdating) return;
    setIsUpdating(true);

    try {
      const confirmed = await updateChristmasModeSetting(nextChecked);
      toast.success(
        confirmed.christmasEnabled
          ? "Christmas Decorations enabled on customer storefront."
          : "Christmas Decorations disabled. Original site appearance restored."
      );
    } catch (err: any) {
      console.error("[Admin Christmas Toggle Error]:", err);
      toast.error(err?.message || "Failed to update Christmas Decorations setting. Previous state preserved.");
    } finally {
      setIsUpdating(false);
    }
  };

  return (
    <Card className="rounded-3xl border-2 bg-white dark:bg-slate-950 dark:border-slate-800 shadow-sm overflow-hidden">
      <CardHeader className="p-6 sm:p-8 bg-slate-50 dark:bg-slate-900/50 border-b dark:border-slate-800">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <CardTitle className="text-xl sm:text-2xl font-black text-slate-900 dark:text-white flex items-center gap-2.5">
              <Sparkles className="w-6 h-6 text-amber-500" />
              Christmas Decorations
            </CardTitle>
            <CardDescription className="text-xs sm:text-sm font-semibold text-slate-500 dark:text-slate-400 mt-1">
              Enable seasonal Christmas garlands, subtle header lights, and festive accents across the customer-facing website, or disable them cleanly at any time.
            </CardDescription>
          </div>
          <Badge
            data-testid="christmas-status-badge"
            className={`font-black text-xs uppercase px-3 py-1.5 rounded-xl self-start sm:self-auto ${
              christmasEnabled
                ? "bg-emerald-600 text-white"
                : "bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-300"
            }`}
          >
            Status: {christmasEnabled ? "ON" : "OFF"}
          </Badge>
        </div>
      </CardHeader>

      <CardContent className="p-6 sm:p-8 space-y-6">
        <div
          className={`rounded-2xl border-2 p-6 transition-all flex flex-col sm:flex-row sm:items-center justify-between gap-6 ${
            christmasEnabled
              ? "border-amber-500/45 bg-amber-500/5 dark:bg-amber-950/15"
              : "border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/40"
          }`}
        >
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-3">
              <label
                htmlFor="christmas-decorations-toggle"
                className="font-black text-base text-slate-900 dark:text-white cursor-pointer"
              >
                Christmas Decorations
              </label>
              <span
                className={`inline-flex items-center gap-1.5 text-xs font-extrabold uppercase px-2.5 py-0.5 rounded-lg ${
                  christmasEnabled
                    ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30"
                    : "bg-slate-200/80 text-slate-600 dark:bg-slate-800 dark:text-slate-300 border border-slate-300 dark:border-slate-700"
                }`}
              >
                {christmasEnabled ? (
                  <>
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    ON — Active on Storefront
                  </>
                ) : (
                  <>
                    <EyeOff className="w-3.5 h-3.5" />
                    OFF — Original Layout
                  </>
                )}
              </span>
            </div>

            <p className="text-xs sm:text-sm font-medium text-slate-600 dark:text-slate-300 max-w-2xl">
              {christmasEnabled
                ? "Tasteful gold and evergreen Christmas decorations are currently displayed on the customer website."
                : "Turning this on displays tasteful Christmas decorations on the customer-facing website without changing prices, checkout, or product layout."}
            </p>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            {isUpdating && (
              <span className="inline-flex items-center gap-1.5 text-xs font-bold text-amber-500">
                <Loader2 className="w-4 h-4 animate-spin" />
                Saving...
              </span>
            )}
            <Switch
              id="christmas-decorations-toggle"
              checked={christmasEnabled}
              disabled={isUpdating}
              onCheckedChange={handleToggleChristmas}
              aria-label="Christmas Decorations"
              className="data-[state=checked]:bg-emerald-600 cursor-pointer"
            />
          </div>
        </div>

        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 px-4 py-3 rounded-xl bg-slate-100/80 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800 text-xs text-slate-500 dark:text-slate-400 font-medium">
          <span>
            Updates sync in real time across all customer browsers without page refresh.
          </span>
          {updatedAt && (
            <span className="font-mono text-[11px]">
              Last updated: {new Date(updatedAt).toLocaleString()}
              {updatedBy ? ` (${updatedBy})` : ""}
            </span>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
