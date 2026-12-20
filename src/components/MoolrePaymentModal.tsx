import React, { useEffect, useState, useRef } from 'react';
import ViewportModal from './ViewportModal';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Smartphone,
  ShieldCheck,
  Loader2,
  CheckCircle2,
  AlertTriangle,
  RefreshCw,
  KeyRound,
  XCircle,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  detectGhanaMoolreChannel,
  initializeMoolreCheckout,
  submitMoolreOtp,
  verifyMoolreStatus,
  type MoolreChannel,
  type MoolreInitPayload,
  type MoolrePaymentResponse,
} from '@/src/lib/moolre';

interface MoolrePaymentModalProps {
  isOpen: boolean;
  onClose: () => void;
  productLabel: string;
  displayAmount: number;
  initialPhone?: string;
  basePayload: Omit<MoolreInitPayload, 'payerPhone' | 'moolreNetwork'> | null;
  onPaid?: (result: MoolrePaymentResponse) => void;
  onSwitchToPaystack?: () => void;
}

type ModalStage = 'enter_details' | 'otp_required' | 'awaiting_pin' | 'paid' | 'failed' | 'review_required';

const CHANNELS: Array<{ code: MoolreChannel; label: string; badgeClass: string }> = [
  { code: 'MTN', label: 'MTN MoMo', badgeClass: 'border-amber-400 bg-amber-400/15 text-amber-600 dark:text-amber-300' },
  { code: 'TELECEL', label: 'Telecel Cash', badgeClass: 'border-red-500 bg-red-500/15 text-red-600 dark:text-red-300' },
  { code: 'AT', label: 'AT Money', badgeClass: 'border-blue-500 bg-blue-500/15 text-blue-600 dark:text-blue-300' },
];

export default function MoolrePaymentModal({
  isOpen,
  onClose,
  productLabel,
  displayAmount,
  initialPhone = '',
  basePayload,
  onPaid,
  onSwitchToPaystack,
}: MoolrePaymentModalProps) {
  const [payerPhone, setPayerPhone] = useState(initialPhone);
  const [channel, setChannel] = useState<MoolreChannel>('MTN');
  const [stage, setStage] = useState<ModalStage>('enter_details');
  const [isBusy, setIsBusy] = useState(false);
  const [isCheckingStatus, setIsCheckingStatus] = useState(false);
  const [statusMessage, setStatusMessage] = useState('');
  const [otpCode, setOtpCode] = useState('');
  const [orderId, setOrderId] = useState('');
  const [externalref, setExternalref] = useState('');
  const [accessToken, setAccessToken] = useState('');
  const [confirmedAmount, setConfirmedAmount] = useState<number>(displayAmount);
  const paidCallbackFiredRef = useRef(false);

  // Reset modal cleanly on open
  useEffect(() => {
    if (isOpen) {
      const cleaned = (initialPhone || '').replace(/\D/g, '').slice(0, 10);
      setPayerPhone(cleaned);
      const detected = detectGhanaMoolreChannel(cleaned);
      setChannel(detected || 'MTN');
      setStage('enter_details');
      setIsBusy(false);
      setIsCheckingStatus(false);
      setStatusMessage('');
      setOtpCode('');
      setOrderId('');
      setExternalref('');
      setAccessToken('');
      setConfirmedAmount(displayAmount);
      paidCallbackFiredRef.current = false;
    }
  }, [isOpen, initialPhone, displayAmount]);

  const handlePhoneChange = (val: string) => {
    const cleaned = val.replace(/\D/g, '').slice(0, 12);
    setPayerPhone(cleaned);
    const detected = detectGhanaMoolreChannel(cleaned);
    if (detected) {
      setChannel(detected);
    }
  };

  const applyServerResult = (data: MoolrePaymentResponse) => {
    if (data.orderId) setOrderId(data.orderId);
    if (data.externalref) setExternalref(data.externalref);
    if (data.orderAccessToken) setAccessToken(data.orderAccessToken);
    if (typeof data.amount === 'number' && data.amount > 0) setConfirmedAmount(data.amount);
    if (data.message) setStatusMessage(data.message);

    if (data.stage === 'paid' || data.paymentStatus === 'success') {
      if (data.paymentReviewRequired) {
        setStage('review_required');
        toast.warning('Payment confirmed and flagged for admin review.');
      } else {
        setStage('paid');
        toast.success('Moolre Mobile Money payment confirmed!');
        if (!paidCallbackFiredRef.current && onPaid) {
          paidCallbackFiredRef.current = true;
          onPaid(data);
        }
      }
      return;
    }

    if (data.stage === 'otp_required') {
      setStage('otp_required');
      toast.info(data.message || 'Enter the SMS verification code sent to your phone.');
      return;
    }

    if (data.stage === 'awaiting_pin' || data.stage === 'pending') {
      setStage('awaiting_pin');
      return;
    }

    if (data.stage === 'failed' || data.paymentStatus === 'failed') {
      setStage('failed');
      return;
    }
  };

  const handleStartPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!basePayload || isBusy) return;

    const clean = payerPhone.replace(/\D/g, '');
    if (!/^(0\d{9}|233\d{9})$/.test(clean)) {
      toast.error('Please enter a valid Ghanaian Mobile Money number (e.g. 0241234567).');
      return;
    }

    setIsBusy(true);
    setStatusMessage('');
    try {
      const { ok, data } = await initializeMoolreCheckout({
        ...basePayload,
        payerPhone: clean,
        moolreNetwork: channel,
      });

      if (!ok || !data.success) {
        setStatusMessage(data.error || data.message || 'Could not initiate Moolre payment.');
        if (data.orderId) setOrderId(data.orderId);
        if (data.externalref) setExternalref(data.externalref);
        toast.error(data.error || data.message || 'Could not initiate Moolre payment.');
        setStage('failed');
        return;
      }

      applyServerResult(data);
    } catch (err: any) {
      const msg = err?.message || 'Unable to connect to Moolre right now.';
      setStatusMessage(msg);
      toast.error(msg);
      setStage('failed');
    } finally {
      setIsBusy(false);
    }
  };

  const handleVerifyOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!orderId || isBusy) return;
    const cleanOtp = otpCode.trim();
    if (cleanOtp.length < 4) {
      toast.error('Please enter the SMS verification code.');
      return;
    }

    setIsBusy(true);
    try {
      const { ok, data } = await submitMoolreOtp({
        orderId,
        otpcode: cleanOtp,
        orderAccessToken: accessToken,
      });

      if (!ok && data.stage !== 'otp_required') {
        setStatusMessage(data.error || data.message || 'Could not verify code.');
        toast.error(data.error || data.message || 'Could not verify code.');
        if (data.stage === 'failed') setStage('failed');
        return;
      }

      if (!data.success && data.stage === 'otp_required') {
        setStatusMessage(data.message || 'Invalid verification code. Please try again.');
        toast.error(data.message || 'Invalid verification code.');
        return;
      }

      applyServerResult(data);
    } catch (err: any) {
      toast.error(err?.message || 'Failed to verify OTP code.');
    } finally {
      setIsBusy(false);
    }
  };

  const checkStatusOnce = async (silent = false) => {
    if (!orderId || isCheckingStatus) return;
    setIsCheckingStatus(true);
    try {
      const { ok, data } = await verifyMoolreStatus({
        orderId,
        orderAccessToken: accessToken,
      });
      if (ok && data) {
        applyServerResult(data);
        if (!silent && data.stage === 'awaiting_pin') {
          toast.info('Still waiting for your Mobile Money PIN confirmation.');
        }
      } else if (!silent) {
        toast.error(data?.error || 'Could not check payment status right now.');
      }
    } catch {
      if (!silent) toast.error('Network error while checking status.');
    } finally {
      setIsCheckingStatus(false);
    }
  };

  // Gentle polling while waiting for customer to approve USSD PIN prompt
  useEffect(() => {
    if (!isOpen || stage !== 'awaiting_pin' || !orderId) return;
    const timer = window.setInterval(() => {
      checkStatusOnce(true);
    }, 5000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, stage, orderId, accessToken]);

  return (
    <ViewportModal
      isOpen={isOpen}
      onClose={onClose}
      id="moolre-payment-modal-overlay"
      zIndexClass="z-[200]"
      overlayClassName="bg-black/65 backdrop-blur-sm"
      closeOnBackdrop={!isBusy}
      closeOnEscape={!isBusy}
      ariaLabel="Moolre Mobile Money Payment"
      dataAttributes={{ 'data-moolre-modal': 'true' }}
      cardClassName="sm:max-w-md w-full rounded-3xl bg-white dark:bg-slate-950 border-2 border-slate-200 dark:border-slate-800 shadow-2xl p-6 sm:p-8"
    >
      <button
        type="button"
        onClick={onClose}
        aria-label="Close"
        className="absolute top-4 right-4 z-20 inline-flex h-8 w-8 items-center justify-center rounded-full text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-white transition-colors cursor-pointer"
      >
        <X className="w-4 h-4" />
      </button>

      <div className="space-y-4">
        <div className="text-center space-y-2">
          <div className="mx-auto w-12 h-12 rounded-2xl bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 flex items-center justify-center">
            {stage === 'paid' ? (
              <CheckCircle2 className="w-6 h-6" />
            ) : stage === 'failed' ? (
              <XCircle className="w-6 h-6 text-red-500" />
            ) : stage === 'otp_required' ? (
              <KeyRound className="w-6 h-6 text-amber-500" />
            ) : (
              <Smartphone className="w-6 h-6" />
            )}
          </div>
          <h2 className="text-xl font-black uppercase tracking-tight text-foreground dark:text-white">
            {stage === 'enter_details' && 'Moolre Mobile Money'}
            {stage === 'otp_required' && 'Verify Your Phone'}
            {stage === 'awaiting_pin' && 'Approve On Your Phone'}
            {stage === 'paid' && 'Payment Confirmed!'}
            {stage === 'review_required' && 'Payment Under Review'}
            {stage === 'failed' && 'Payment Not Completed'}
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 font-medium">
            {productLabel} &bull;{' '}
            <span className="font-black text-foreground dark:text-white font-mono">
              GH₵ {Number(confirmedAmount || displayAmount).toFixed(2)}
            </span>
          </p>
        </div>

        {stage === 'enter_details' && (
          <form onSubmit={handleStartPayment} className="space-y-5 pt-2">
            <div className="space-y-2">
              <Label className="text-[10px] font-black uppercase tracking-wider text-slate-500 dark:text-slate-400">
                Select Mobile Money Network
              </Label>
              <div className="grid grid-cols-3 gap-2">
                {CHANNELS.map((c) => (
                  <button
                    key={c.code}
                    type="button"
                    onClick={() => setChannel(c.code)}
                    className={`py-2.5 px-2 rounded-xl border-2 text-xs font-black transition-all cursor-pointer ${
                      channel === c.code
                        ? `${c.badgeClass} shadow-sm`
                        : 'border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-900 text-slate-600 dark:text-slate-400'
                    }`}
                  >
                    {c.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="moolre-payer-phone" className="text-[10px] font-black uppercase tracking-wider text-slate-500 dark:text-slate-400">
                Mobile Money Wallet Number
              </Label>
              <Input
                id="moolre-payer-phone"
                type="tel"
                value={payerPhone}
                onChange={(e) => handlePhoneChange(e.target.value)}
                placeholder="e.g. 0241234567"
                className="h-12 rounded-xl font-mono text-base font-bold bg-slate-50 dark:bg-slate-900 border-2 border-slate-200 dark:border-slate-800"
                required
              />
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                A Mobile Money payment prompt will be sent to this wallet. First-time payers may receive a short SMS code first.
              </p>
            </div>

            <div className="flex items-center gap-2 text-[11px] text-emerald-700 dark:text-emerald-300 bg-emerald-500/10 border border-emerald-500/20 rounded-xl p-3 font-semibold">
              <ShieldCheck className="w-4 h-4 shrink-0" />
              <span>Your order stays pending until Moolre confirms successful payment.</span>
            </div>

            <Button
              type="submit"
              disabled={isBusy}
              className="w-full h-12 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-black uppercase tracking-wider text-sm cursor-pointer"
            >
              {isBusy ? (
                <>
                  <Loader2 className="w-4 h-4 mr-2 animate-spin" /> Sending Prompt...
                </>
              ) : (
                `Pay GH₵ ${Number(displayAmount).toFixed(2)} via Moolre`
              )}
            </Button>

            {onSwitchToPaystack && (
              <button
                type="button"
                onClick={onSwitchToPaystack}
                className="w-full text-center text-xs font-bold text-slate-500 hover:text-amber-500 cursor-pointer"
              >
                Prefer Card or Paystack? Switch to Paystack
              </button>
            )}
          </form>
        )}

        {stage === 'otp_required' && (
          <form onSubmit={handleVerifyOtp} className="space-y-4 pt-2">
            <div className="p-3.5 rounded-xl bg-amber-500/10 border border-amber-500/30 text-xs text-amber-800 dark:text-amber-200 font-medium">
              {statusMessage || 'Moolre sent a one-time verification code to your phone via SMS.'}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="moolre-otp-input" className="text-[10px] font-black uppercase tracking-wider text-slate-500">
                SMS Verification Code (OTP)
              </Label>
              <Input
                id="moolre-otp-input"
                type="text"
                inputMode="numeric"
                value={otpCode}
                onChange={(e) => setOtpCode(e.target.value.replace(/\s/g, '').slice(0, 10))}
                placeholder="Enter code"
                className="h-12 text-center tracking-[0.35em] font-mono text-xl font-black rounded-xl border-2 border-amber-400/60"
                autoFocus
                required
              />
            </div>

            <Button
              type="submit"
              disabled={isBusy}
              className="w-full h-12 rounded-xl bg-amber-400 hover:bg-amber-500 text-slate-950 font-black uppercase tracking-wider text-sm cursor-pointer"
            >
              {isBusy ? (
                <>
                  <Loader2 className="w-4 h-4 mr-2 animate-spin" /> Verifying Code...
                </>
              ) : (
                'Verify & Send Payment Prompt'
              )}
            </Button>
          </form>
        )}

        {stage === 'awaiting_pin' && (
          <div className="space-y-5 pt-2 text-center">
            <div className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-900 border-2 border-emerald-500/30 space-y-2">
              <Loader2 className="w-8 h-8 animate-spin text-emerald-500 mx-auto" />
              <p className="text-sm font-black text-foreground dark:text-white">
                Check {payerPhone} ({channel})
              </p>
              <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                {statusMessage || 'Enter your Mobile Money PIN on the prompt sent to your phone. This window updates automatically once Moolre confirms payment.'}
              </p>
            </div>

            <div className="text-[11px] font-mono text-slate-400 flex justify-between px-2">
              <span>Ref:</span>
              <span className="font-bold text-slate-600 dark:text-slate-300">{externalref || orderId}</span>
            </div>

            <Button
              type="button"
              onClick={() => checkStatusOnce(false)}
              disabled={isCheckingStatus}
              className="w-full h-11 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-black uppercase text-xs tracking-wider cursor-pointer"
            >
              {isCheckingStatus ? (
                <>
                  <Loader2 className="w-4 h-4 mr-2 animate-spin" /> Checking Moolre...
                </>
              ) : (
                <>
                  <RefreshCw className="w-4 h-4 mr-2" /> I Have Approved — Check Status
                </>
              )}
            </Button>
          </div>
        )}

        {stage === 'paid' && (
          <div className="space-y-4 pt-2 text-center">
            <div className="p-4 rounded-2xl bg-emerald-500/10 border border-emerald-500/30 space-y-1.5">
              <p className="text-sm font-black text-emerald-700 dark:text-emerald-300">
                Order Received &amp; Payment Verified
              </p>
              <p className="text-xs text-slate-600 dark:text-slate-300">
                Your order is now awaiting fulfillment by our team. You can track live updates in My Orders.
              </p>
            </div>
            <div className="bg-slate-50 dark:bg-slate-900 rounded-xl p-3 text-xs font-mono space-y-1 text-left border border-slate-200 dark:border-slate-800">
              <div className="flex justify-between">
                <span className="text-slate-400">Order ID</span>
                <span className="font-bold text-foreground dark:text-white">{orderId}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400">Moolre Ref</span>
                <span className="font-bold text-foreground dark:text-white">{externalref}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400">Amount Paid</span>
                <span className="font-bold text-emerald-600">GH₵ {Number(confirmedAmount).toFixed(2)}</span>
              </div>
            </div>
            <Button
              type="button"
              onClick={onClose}
              className="w-full h-12 rounded-xl bg-primary text-secondary font-black uppercase tracking-wider text-sm cursor-pointer"
            >
              Done
            </Button>
          </div>
        )}

        {stage === 'review_required' && (
          <div className="space-y-4 pt-2 text-center">
            <div className="p-4 rounded-2xl bg-amber-500/10 border border-amber-500/30 flex items-start gap-2.5 text-left text-xs text-amber-800 dark:text-amber-200">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-500" />
              <p>{statusMessage || 'Payment was confirmed and flagged for manual admin review.'}</p>
            </div>
            <Button type="button" onClick={onClose} className="w-full h-11 rounded-xl font-black uppercase text-xs">
              Close
            </Button>
          </div>
        )}

        {stage === 'failed' && (
          <div className="space-y-4 pt-2 text-center">
            <div className="p-4 rounded-2xl bg-red-500/10 border border-red-500/30 text-xs text-red-700 dark:text-red-300 font-medium">
              {statusMessage || 'The payment request could not be completed. Please try again or use Paystack.'}
            </div>
            <div className="flex flex-col gap-2">
              <Button
                type="button"
                onClick={() => setStage('enter_details')}
                className="w-full h-11 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-black uppercase text-xs cursor-pointer"
              >
                Try Moolre Again
              </Button>
              {onSwitchToPaystack && (
                <Button
                  type="button"
                  variant="outline"
                  onClick={onSwitchToPaystack}
                  className="w-full h-11 rounded-xl font-black uppercase text-xs cursor-pointer"
                >
                  Pay with Paystack Instead
                </Button>
              )}
              <Button type="button" variant="ghost" onClick={onClose} className="text-xs text-slate-500 cursor-pointer">
                Close
              </Button>
            </div>
          </div>
        )}
      </div>
    </ViewportModal>
  );
}
