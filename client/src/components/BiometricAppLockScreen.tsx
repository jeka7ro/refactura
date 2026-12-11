import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Building2,
  Eye,
  EyeOff,
  Fingerprint,
  KeyRound,
  Loader2,
  Lock,
  LogOut,
  ScanFace,
  ShieldCheck,
  User,
} from "lucide-react";
import { trpc } from "@/lib/trpc";
import {
  formatWebAuthnError,
  getBiometricMethodLabel,
  getPasskeysAndTeamTrpc,
  isWebAuthnSupported,
  startBrowserPasskeyAuthentication,
  startBrowserPasskeyRegistration,
} from "@/lib/webauthnClient";
import { FacturaSpvLogo } from "@/components/FacturaSpvLogo";
import { cleanErrorMessage } from "@/lib/utils";
import { toast } from "sonner";

interface BiometricAppLockScreenProps {
  accountId: number;
  userEmail?: string;
  companyName: string;
  companySubtitle?: string;
  companyLogo?: string;
  logoHasBackground?: boolean;
  logoBgColor?: string;
  isPf?: boolean;
  themeColor?: string;
  pinEnabled?: boolean;
  onUnlocked: () => void;
  onUseCompanyPin?: () => void;
  onLogout: () => void;
}

export function BiometricAppLockScreen({
  userEmail,
  companyName,
  companySubtitle,
  companyLogo,
  logoHasBackground,
  logoBgColor,
  isPf,
  themeColor = "#0071e3",
  pinEnabled = false,
  onUnlocked,
  onUseCompanyPin,
  onLogout,
}: BiometricAppLockScreenProps) {
  const biometric = useMemo(() => getBiometricMethodLabel(), []);
  const webAuthnAvailable = useMemo(() => isWebAuthnSupported(), []);
  const BiometricIcon = biometric.kind === "faceId" ? ScanFace : Fingerprint;

  const passkeysTrpc = getPasskeysAndTeamTrpc(trpc);
  const trpcUtils = trpc.useUtils();
  const beginUnlockMutation = passkeysTrpc.beginBiometricUnlock.useMutation();
  const finishUnlockMutation = passkeysTrpc.finishBiometricUnlock.useMutation();
  const beginRegMutation = passkeysTrpc.beginPasskeyRegistration.useMutation();
  const finishRegMutation =
    passkeysTrpc.finishPasskeyRegistration.useMutation();
  const unlockWithPasswordMutation =
    passkeysTrpc.unlockWithPassword.useMutation();

  const [isVerifyingBio, setIsVerifyingBio] = useState(false);
  const [showPasswordFallback, setShowPasswordFallback] = useState(
    () => !webAuthnAvailable
  );
  const [enrollThisDeviceOnUnlock, setEnrollThisDeviceOnUnlock] =
    useState(false);
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [isVerifyingPassword, setIsVerifyingPassword] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const [logoError, setLogoError] = useState(false);

  const inFlightRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const abortPendingWebAuthn = () => {
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    inFlightRef.current = false;
    setIsVerifyingBio(false);
  };

  const runBiometricUnlock = async () => {
    if (!webAuthnAvailable || inFlightRef.current) return;
    inFlightRef.current = true;
    setIsVerifyingBio(true);
    setErrorMsg("");

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const options = await beginUnlockMutation.mutateAsync();
      const assertion = await startBrowserPasskeyAuthentication(
        options,
        controller.signal
      );
      const res = await finishUnlockMutation.mutateAsync(assertion);
      if (res.success) {
        onUnlocked();
      }
    } catch (err) {
      if (controller.signal.aborted) {
        return;
      }
      const parsed = formatWebAuthnError(
        err,
        `Verificarea ${biometric.shortLabel} nu a reușit.`
      );
      if (parsed.cancelled) {
        setErrorMsg("");
      } else {
        setErrorMsg(cleanErrorMessage(err, parsed.message));
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      inFlightRef.current = false;
      setIsVerifyingBio(false);
    }
  };

  const handlePasswordUnlock = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = password.trim();
    if (!trimmed) {
      setErrorMsg("Introdu parola contului.");
      return;
    }
    setErrorMsg("");
    setIsVerifyingPassword(true);
    try {
      const res = await unlockWithPasswordMutation.mutateAsync({
        password,
      });
      if (res.success) {
        setPassword("");
        if (webAuthnAvailable && enrollThisDeviceOnUnlock) {
          try {
            const regOpts = await beginRegMutation.mutateAsync({
              deviceName: biometric.deviceDefaultName,
            });
            const att = await startBrowserPasskeyRegistration(regOpts);
            await finishRegMutation.mutateAsync({
              ...att,
              deviceName: biometric.deviceDefaultName,
            });
            await trpcUtils.auth.me.invalidate();
            toast.success(
              `${biometric.shortLabel} a fost activat pe acest dispozitiv!`
            );
          } catch (regErr) {
            const parsed = formatWebAuthnError(regErr);
            if (!parsed.cancelled) {
              toast.info(parsed.message);
            }
          }
        } else {
          toast.success("Sesiunea a fost deblocată.");
        }
        onUnlocked();
      }
    } catch (err) {
      setErrorMsg(cleanErrorMessage(err, "Parola introdusă este incorectă."));
    } finally {
      setIsVerifyingPassword(false);
    }
  };

  return (
    <div
      data-testid="biometric-app-lock-screen"
      className="fixed inset-0 z-[100] app-shell-height apple-canvas flex flex-col items-center justify-between overflow-y-auto overscroll-contain px-4 select-none"
      style={{
        paddingTop: "max(calc(env(safe-area-inset-top, 0px) + 18px), 24px)",
        paddingBottom:
          "max(calc(env(safe-area-inset-bottom, 0px) + 18px), 24px)",
      }}
    >
      {/* Top Brand Lockup */}
      <div className="w-full flex items-center justify-center pt-1 shrink-0">
        <FacturaSpvLogo size="md" />
      </div>

      {/* Main Apple Surface Card */}
      <div className="w-full max-w-[384px] my-auto py-4">
        <div className="apple-surface rounded-[28px] p-6 sm:p-7 border border-black/[0.06] dark:border-white/[0.10] shadow-[0_20px_50px_-12px_rgba(15,23,42,0.14)] dark:shadow-[0_24px_60px_-12px_rgba(0,0,0,0.68)] space-y-5">
          {/* Active Workspace Pill (zero sensitive financial numbers shown) */}
          <div className="flex items-center gap-3 px-3.5 py-2.5 rounded-2xl bg-[#f2f2f7]/80 dark:bg-[#2c2c2e]/80 border border-black/[0.04] dark:border-white/[0.07] min-w-0">
            <div
              className="w-9 h-9 rounded-xl bg-white dark:bg-[#1c1c1e] flex items-center justify-center shrink-0 overflow-hidden border border-black/[0.06] dark:border-white/[0.08]"
              style={
                companyLogo && !logoError && logoHasBackground && logoBgColor
                  ? { backgroundColor: logoBgColor }
                  : undefined
              }
            >
              {companyLogo && !logoError ? (
                <img
                  src={companyLogo}
                  alt={companyName}
                  onError={() => setLogoError(true)}
                  className="w-full h-full object-contain p-0.5"
                />
              ) : isPf ? (
                <User className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
              ) : (
                <Building2 className="w-4 h-4 text-[#636366] dark:text-[#98989d]" />
              )}
            </div>
            <div className="min-w-0 flex-1">
              <div className="text-[13.5px] font-semibold text-[#1d1d1f] dark:text-[#f5f5f7] truncate">
                {companyName}
              </div>
              <div className="text-[11.5px] text-[#6e6e73] dark:text-[#98989d] font-sans tabular-nums truncate">
                {userEmail || companySubtitle || "Sesiune securizată"}
              </div>
            </div>
            <ShieldCheck
              className="w-4 h-4 shrink-0"
              style={{ color: themeColor }}
              aria-hidden="true"
            />
          </div>

          {/* Center Biometric Emblem & Heading */}
          <div className="flex flex-col items-center text-center pt-1 space-y-3">
            <div
              className="w-16 h-16 rounded-[20px] flex items-center justify-center shadow-xs border border-black/[0.05] dark:border-white/[0.10] transition-transform"
              style={{
                backgroundColor: `${themeColor}14`,
                color: themeColor,
              }}
            >
              {isVerifyingBio ? (
                <Loader2 className="w-8 h-8 animate-spin" />
              ) : (
                <BiometricIcon className="w-8 h-8 stroke-[1.8px]" />
              )}
            </div>
            <div className="space-y-1">
              <div className="text-[18px] font-bold text-[#1d1d1f] dark:text-[#f5f5f7] tracking-[-0.015em]">
                Protejat cu {biometric.shortLabel}
              </div>
              <p className="text-[13px] text-[#6e6e73] dark:text-[#98989d] leading-snug">
                Confirmă identitatea pentru a accesa datele firmei.
              </p>
            </div>
          </div>

          {errorMsg && (
            <div
              role="alert"
              className="p-3 rounded-2xl bg-rose-500/10 border border-rose-500/20 flex items-start gap-2.5 text-left"
            >
              <AlertCircle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
              <span className="text-[12.5px] font-medium text-rose-700 dark:text-rose-300 leading-snug">
                {errorMsg}
              </span>
            </div>
          )}

          {/* Primary Prominent Action: 1-Tap Face ID / Touch ID Unlock */}
          {webAuthnAvailable && (
            <button
              type="button"
              data-testid="biometric-unlock-primary-btn"
              onClick={() => void runBiometricUnlock()}
              disabled={isVerifyingBio || isVerifyingPassword}
              style={{ backgroundColor: themeColor }}
              className="w-full min-h-[48px] px-5 rounded-full text-white text-[15px] font-semibold inline-flex items-center justify-center gap-2.5 shadow-md active:scale-[0.99] transition-all disabled:opacity-65 cursor-pointer touch-manipulation"
            >
              {isVerifyingBio ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin shrink-0" />
                  <span>Verificare {biometric.shortLabel}...</span>
                </>
              ) : (
                <>
                  <BiometricIcon className="w-4 h-4 shrink-0" />
                  <span>{biometric.buttonUnlockLabel}</span>
                </>
              )}
            </button>
          )}

          {/* Optional Password Fallback Form */}
          {showPasswordFallback ? (
            <form
              onSubmit={handlePasswordUnlock}
              className="pt-1 space-y-2.5 border-t border-black/[0.06] dark:border-white/[0.08]"
            >
              <label
                htmlFor="biometric-fallback-password"
                className="block text-[12px] font-medium text-[#6e6e73] dark:text-[#98989d]"
              >
                Deblocare cu parola contului
              </label>
              <div className="relative flex items-center">
                <Lock className="w-4 h-4 text-[#8e8e93] absolute left-3.5 pointer-events-none" />
                <input
                  id="biometric-fallback-password"
                  type={showPassword ? "text" : "password"}
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Parola contului"
                  disabled={isVerifyingPassword}
                  className="w-full h-11 pl-10 pr-11 rounded-full text-[16px] sm:text-[13.5px] bg-[#f2f2f7] dark:bg-[#2c2c2e] border border-black/[0.07] dark:border-white/[0.10] text-[#1d1d1f] dark:text-[#f5f5f7] placeholder:text-[#8e8e93] outline-none focus:ring-2 focus:ring-[#0071e3]/35"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
                  aria-label={showPassword ? "Ascunde parola" : "Arată parola"}
                  title={showPassword ? "Ascunde parola" : "Arată parola"}
                  className="absolute right-1.5 w-8 h-8 rounded-full inline-flex items-center justify-center text-[#6e6e73] hover:text-[#1d1d1f] dark:text-[#98989d] dark:hover:text-white transition-colors cursor-pointer touch-manipulation"
                >
                  {showPassword ? (
                    <EyeOff className="w-4 h-4" />
                  ) : (
                    <Eye className="w-4 h-4" />
                  )}
                </button>
              </div>
              {webAuthnAvailable && (
                <label className="flex items-center gap-2 pt-0.5 text-[12px] text-[#3a3a3c] dark:text-[#d1d1d6] cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={enrollThisDeviceOnUnlock}
                    onChange={(e) =>
                      setEnrollThisDeviceOnUnlock(e.target.checked)
                    }
                    className="w-4 h-4 rounded accent-[#0071e3] shrink-0"
                  />
                  <span>
                    Salvează {biometric.shortLabel} și pe acest dispozitiv
                  </span>
                </label>
              )}
              <button
                type="submit"
                disabled={isVerifyingPassword}
                className="w-full min-h-[44px] px-4 rounded-full bg-[#1d1d1f] hover:bg-[#2c2c2e] dark:bg-white dark:hover:bg-[#e5e5ea] text-white dark:text-[#1d1d1f] text-[13.5px] font-semibold inline-flex items-center justify-center gap-2 transition-colors disabled:opacity-60 cursor-pointer touch-manipulation"
              >
                {isVerifyingPassword ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Se verifică...</span>
                  </>
                ) : (
                  <>
                    <KeyRound className="w-4 h-4" />
                    <span>Deblochează cu parola</span>
                  </>
                )}
              </button>
            </form>
          ) : (
            <div className="flex flex-col items-center gap-1 pt-0.5">
              <button
                type="button"
                data-testid="biometric-use-password-btn"
                onClick={() => {
                  abortPendingWebAuthn();
                  setShowPasswordFallback(true);
                  setErrorMsg("");
                }}
                className="min-h-[38px] px-3 rounded-full text-[12.5px] font-medium text-[#6e6e73] hover:text-[#1d1d1f] dark:text-[#98989d] dark:hover:text-white inline-flex items-center gap-1.5 transition-colors cursor-pointer touch-manipulation"
              >
                <KeyRound className="w-3.5 h-3.5" />
                <span>Folosește parola contului</span>
              </button>

              {pinEnabled && onUseCompanyPin && (
                <button
                  type="button"
                  onClick={onUseCompanyPin}
                  className="min-h-[36px] px-3 rounded-full text-[12.5px] font-medium text-[#6e6e73] hover:text-[#1d1d1f] dark:text-[#98989d] dark:hover:text-white inline-flex items-center gap-1.5 transition-colors cursor-pointer touch-manipulation"
                >
                  <Lock className="w-3.5 h-3.5" />
                  <span>Folosește codul PIN al firmei</span>
                </button>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Footer Logout / Switch Account */}
      <div className="w-full flex items-center justify-center pb-1 shrink-0">
        <button
          type="button"
          onClick={onLogout}
          className="min-h-[40px] px-4 rounded-full text-[12.5px] font-medium text-[#6e6e73] hover:text-rose-600 dark:text-[#98989d] dark:hover:text-rose-400 inline-flex items-center gap-1.5 transition-colors cursor-pointer touch-manipulation"
        >
          <LogOut className="w-3.5 h-3.5" />
          <span>Deconectare / Schimbă contul</span>
        </button>
      </div>
    </div>
  );
}
