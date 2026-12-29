import { useState, useEffect } from 'react';
import { auth } from '@/src/lib/firebase';
import { syncUserCustomerRecord } from '@/src/lib/userSync';
import { 
  GoogleAuthProvider,
  signInWithPopup,
  signInWithCredential,
  signInWithRedirect,
  browserPopupRedirectResolver
} from 'firebase/auth';
import { FirebaseAuthentication } from '@capacitor-firebase/authentication';
import { isNativeApp, isAndroidNative } from '@/src/lib/platform';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Loader2, Chrome, Crown, ShieldCheck } from 'lucide-react';
import { toast } from 'sonner';
import BrandWordmark from './BrandWordmark';

interface AuthModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export default function AuthModal({ isOpen, onClose }: AuthModalProps) {
  const [isLoading, setIsLoading] = useState(false);
  const [isIframe, setIsIframe] = useState(false);

  useEffect(() => {
    // Detect if running inside an iframe
    try {
      setIsIframe(window.self !== window.top);
    } catch (e) {
      setIsIframe(true);
    }
  }, []);

  const handleGoogleLogin = async () => {
    setIsLoading(true);

    // 1. Native Android / iOS Authentication Flow
    if (isNativeApp() || isAndroidNative()) {
      try {
        console.log("[AuthModal Native Auth] Initiating native Google Sign-in with Credential Manager...");
        let result;
        try {
          // Attempt modern Credential Manager first
          result = await FirebaseAuthentication.signInWithGoogle({ useCredentialManager: true });
        } catch (cmError: any) {
          const cmMsg = cmError?.message || String(cmError);
          // If Credential Manager is unsupported on this device, fall back to Google Play Services Sign-in
          if (
            cmMsg.includes("Credential Manager") || 
            cmMsg.includes("credential provider") || 
            cmMsg.includes("No credential") ||
            cmMsg.includes("unsupported") ||
            cmError?.code === "17"
          ) {
            console.warn("[AuthModal Native Auth] Credential Manager not supported or unavailable on this device, falling back to Google Play Services...", cmError);
            result = await FirebaseAuthentication.signInWithGoogle({ useCredentialManager: false });
          } else {
            throw cmError;
          }
        }
        console.log("[AuthModal Native Auth] Google Sign-in result:", result);
        
        // Retrieve ID token and Access token from credential
        let idToken = result.credential?.idToken;
        const accessToken = result.credential?.accessToken;

        if (!idToken) {
          try {
            const tokenResult = await FirebaseAuthentication.getIdToken({ forceRefresh: true });
            idToken = tokenResult?.token;
          } catch (tErr) {
            console.warn("[AuthModal Native Auth] Secondary ID token fetch:", tErr);
          }
        }

        if (idToken) {
          const credential = GoogleAuthProvider.credential(idToken, accessToken || undefined);
          const userCredential = await signInWithCredential(auth, credential);
          const user = userCredential.user;

          if (user) {
            await syncUserCustomerRecord(user);
          }
        } else if (result.user?.uid) {
          // In case native auth signed in without raw ID token, verify current Firebase user
          if (auth.currentUser) {
            await syncUserCustomerRecord(auth.currentUser);
          }
        }

        toast.success("Logged in with Google!");
        onClose();
      } catch (nativeError: any) {
        console.error("[AuthModal Native Auth] Full Login Error:", {
          message: nativeError?.message,
          code: nativeError?.code,
          error: nativeError
        });
        const errMsg = nativeError?.message || String(nativeError);
        const errCode = nativeError?.code;

        // Developer / Configuration / Web Client ID mismatch errors
        if (
          errMsg.includes('10:') || 
          errMsg.includes('DEVELOPER_ERROR') || 
          errMsg.includes('developer error') ||
          errMsg.includes('default_web_client_id')
        ) {
          toast.error(
            "Google Sign-In configuration error (Code 10 / Developer Error): Ensure your Web Client ID and SHA-1 are configured in Firebase Console.",
            { duration: 8000 }
          );
          return;
        }

        // Credential / OAuth token cancellation (often triggered when serverClientId / Web Client ID does not match Firebase)
        if (
          errMsg.includes('GET_CREDENTIAL_CANCELED') ||
          errMsg.includes('GetCredentialCancellationException') ||
          errMsg.includes('16') ||
          errMsg.includes('12501')
        ) {
          toast.error(
            "Google Sign-In was cancelled or failed to verify credentials with Google. If you selected an account, verify that the Web Client ID in google-services.json matches your Firebase Console.",
            { duration: 8000 }
          );
          return;
        }

        // Network / Connectivity errors
        if (
          errMsg.includes('network') || 
          errMsg.includes('offline') || 
          errCode === 'auth/network-request-failed'
        ) {
          toast.error("Network connection error. Please check your internet connection.", { duration: 5000 });
          return;
        }

        toast.error(`Sign in error: ${errMsg || "Please try again."}`, { duration: 7000 });
      } finally {
        setIsLoading(false);
      }
      return; // CRITICAL: Stop here, never fall through to web flow
    }

    // 2. Web Authentication Flow (signInWithPopup)
    const provider = new GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });

    try {
      console.log("[AuthModal] Initiating Google Sign-In with popup...");
      const result = await signInWithPopup(auth, provider, browserPopupRedirectResolver);
      const user = result.user;

      if (user) {
        try {
          localStorage.setItem('dgn_authenticated_user', 'true');
          localStorage.setItem('dgn_auth_uid', user.uid);
          if (user.email) localStorage.setItem('dgn_auth_email', user.email);
        } catch {}

        // Non-blocking sync to avoid masking a successful login
        syncUserCustomerRecord(user).catch((syncErr) => {
          console.warn("[AuthModal] Background customer sync notice:", syncErr);
        });

        toast.success("Logged in with Google!");
        onClose();
      }
    } catch (error: any) {
      if (
        error?.code === 'auth/popup-closed-by-user' || 
        error?.message?.includes('popup-closed-by-user') ||
        error?.code === 'auth/cancelled-popup-request' ||
        error?.message?.includes('cancelled-popup-request')
      ) {
        toast.info("Google sign-in was closed.");
        return;
      }

      if (error?.code === 'auth/popup-blocked' || error?.message?.includes('popup-blocked')) {
        console.warn("[AuthModal] Pop-up blocked by browser policy. Attempting redirect fallback...");
        if (!isIframe) {
          try {
            sessionStorage.setItem('dgn_auth_redirect_pending', '1');
            await signInWithRedirect(auth, provider);
            return;
          } catch (redirectErr) {
            try {
              sessionStorage.removeItem('dgn_auth_redirect_pending');
            } catch {}
            console.warn("[AuthModal] Redirect fallback notice:", redirectErr);
          }
        }
        toast.warning(
          isIframe 
            ? "Google Sign-In pop-up was blocked inside the preview frame. Click 'Open App in New Tab 🔗' below to log in!"
            : "Login pop-up was blocked by your browser. Please allow popups or tap Continue with Google again!",
          { duration: 7000 }
        );
        return;
      }

      console.error(`[AuthModal Error] Code: ${error?.code || 'unknown'} | Message: ${error?.message || error}`);
      let errorMessage = "Google sign-in could not be completed. Please try again.";
      
      if (error.code === 'auth/unauthorized-domain' || error.message?.includes('unauthorized-domain')) {
        const currentDomain = typeof window !== 'undefined' ? window.location.hostname : 'dataghananow.com';
        errorMessage = `Domain (${currentDomain}) is not authorized in Firebase Console. Add "${currentDomain}" to Authentication → Settings → Authorized domains.`;
      } else if (error.code === 'auth/operation-not-supported-in-this-environment') {
        errorMessage = "Pop-up login is not supported in this browser. Please open in Chrome or Safari directly.";
      } else if (error.code === 'auth/internal-error' || error.message?.includes('internal-error')) {
        errorMessage = isIframe 
          ? "Google login encountered an iframe restriction. Please click 'Open App in New Tab 🔗' below to sign in!"
          : "Google login encountered an internal error. Please try again!";
      } else if (error.code === 'auth/network-request-failed' || error.message?.includes('network-request-failed')) {
        errorMessage = isIframe
          ? "Google Sign-In could not reach Firebase inside the preview frame. Click 'Open App in New Tab' below to sign in, or check your connection/ad-blocker."
          : "Network connection error. Please check your internet connection or disable ad-blockers and try again.";
      } else if (error.code === 'auth/invalid-credential' || error.message?.includes('invalid-credential')) {
        errorMessage = "Invalid or expired Google credential. Please try again!";
      } else if (error.code) {
        errorMessage = `Google login failed (${error.code}). Please try again!`;
      }
      
      toast.error(errorMessage, { duration: 6000 });
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <Dialog open={isOpen} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-[420px] p-0 border-none bg-white dark:bg-slate-950 max-h-full overflow-y-auto overflow-x-hidden overscroll-contain">
        <div className="bg-secondary p-6 text-white relative overflow-hidden">
          <div className="absolute top-0 right-0 w-32 h-32 bg-primary/20 blur-3xl rounded-full translate-x-1/2 -translate-y-1/2" />
          <DialogHeader className="relative z-10">
            <div className="flex justify-center mb-3">
              <BrandWordmark size="lg" />
            </div>
            <DialogTitle className="text-xl sm:text-2xl font-black text-center tracking-tight">
              ADMIN & AGENT ACCESS
            </DialogTitle>
            <DialogDescription className="text-center text-slate-300 text-xs mt-1">
              Sign in with your authorized administrator or agent Google account.
            </DialogDescription>
          </DialogHeader>
        </div>

        <div className="p-6 space-y-4">
          <div className="text-center space-y-2 py-2">
            <h3 className="text-lg font-black text-slate-900 dark:text-white">ADMIN / AGENT PORTAL</h3>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Customer purchases require no login. Simply enter your phone number at checkout.
            </p>
          </div>

          <Button 
            className="w-full h-14 font-black text-lg bg-white dark:bg-slate-900 text-slate-900 dark:text-white border-2 border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800/50 rounded-2xl shadow-sm transition-all active:scale-95 flex items-center justify-center gap-3" 
            onClick={handleGoogleLogin} 
            disabled={isLoading}
          >
            {isLoading ? (
              <Loader2 className="h-5 w-5 animate-spin" />
            ) : (
              <>
                <Chrome className="h-6 w-6 text-blue-500" />
                Continue with Google
              </>
            )}
          </Button>

          {isIframe && !isNativeApp() ? (
            <div className="bg-amber-50 dark:bg-amber-950/20 border border-amber-200 dark:border-amber-900/30 p-4 rounded-xl space-y-2 text-xs text-amber-800 dark:text-amber-200">
              <p className="font-black flex items-center gap-1.5">
                <ShieldCheck className="w-4 h-4 text-amber-600 dark:text-amber-500" />
                Running in Preview IFrame
              </p>
              <p className="leading-relaxed text-[11px]">
                Google sign-in popups are often blocked by browser privacy restrictions inside iframes.
              </p>
              <div className="flex flex-col gap-2 pt-1">
                <Button 
                  type="button" 
                  variant="outline" 
                  size="sm" 
                  className="w-full h-9 text-xs font-black border-amber-300 dark:border-amber-800 text-amber-900 dark:text-amber-300 hover:bg-amber-100 dark:hover:bg-amber-900/40 bg-transparent"
                  onClick={() => window.open(window.location.href, '_blank')}
                >
                  Open App in New Tab 🔗
                </Button>
              </div>
            </div>
          ) : (
            <div className="bg-amber-50 dark:bg-amber-900/10 border border-amber-200 dark:border-amber-900/30 p-3 rounded-xl flex items-start gap-2.5">
              <ShieldCheck className="w-4 h-4 text-amber-600 dark:text-amber-500 mt-0.5" />
              <p className="text-[11px] text-amber-800 dark:text-amber-200 leading-relaxed">
                Your data is safe with us. We only use your Google account to verify your identity and manage your wallet.
              </p>
            </div>
          )}

          <p className="text-center text-[9px] text-slate-400 mt-4 px-4">
            By continuing, you agree to DATAGHANAnow Terms of Service and Privacy Policy.
          </p>
        </div>
      </DialogContent>
    </Dialog>
  );
}

