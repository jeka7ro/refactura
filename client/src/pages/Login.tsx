import { useState, useEffect } from "react";
import { useLocation, Link } from "wouter";
import {
  AlertCircle,
  CheckCircle2,
  Loader2,
  Lock,
  Mail,
  ArrowRight,
  Layers,
  Eye,
  EyeOff,
  Fingerprint,
  ScanFace,
} from "lucide-react";
import { trpc } from "@/lib/trpc";
import {
  formatWebAuthnError,
  getBiometricMethodLabel,
  getPasskeysAndTeamTrpc,
  isMobileOrTabletOrStandalonePwa,
  isWebAuthnSupported,
  markBiometricSessionUnlocked,
  startBrowserPasskeyAuthentication,
} from "@/lib/webauthnClient";
import { Button } from "@/components/ui/button";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@/components/ui/input-group";
import { toast } from "sonner";
import { GoogleLogin } from "@react-oauth/google";
import { cleanErrorMessage } from "@/lib/utils";
import { FacturaSpvLogo } from "@/components/FacturaSpvLogo";

const LOGO_URL = "/gettsapp_logo_ver2.png";
const APP_NAME = "GetApp Refactura";

export default function Login() {
  const [, setLocation] = useLocation();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [rememberMe, setRememberMe] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [isPasskeyLoading, setIsPasskeyLoading] = useState(false);
  const [isForgotPassword, setIsForgotPassword] = useState(false);
  const [forgotPasswordSuccess, setForgotPasswordSuccess] = useState(false);

  const loginMutation = trpc.auth.login.useMutation();
  const forgotPasswordMutation = trpc.auth.forgotPassword.useMutation();
  const googleLoginMutation = trpc.auth.googleLogin.useMutation();
  const passkeysTrpc = getPasskeysAndTeamTrpc(trpc);
  const beginPasskeyLoginMutation = passkeysTrpc.beginPasskeyLogin.useMutation();
  const finishPasskeyLoginMutation = passkeysTrpc.finishPasskeyLogin.useMutation();

  const webAuthnAvailable = isWebAuthnSupported();
  const isMobileOrPwa = isMobileOrTabletOrStandalonePwa();
  const biometric = getBiometricMethodLabel();
  const BiometricIcon = biometric.kind === "faceId" ? ScanFace : Fingerprint;

  useEffect(() => {
    // Dacă utilizatorul are deja un token (sesiune activă), redirecționează-l automat
    const token = localStorage.getItem("authToken");
    if (token) {
      setLocation("/dashboard");
      return;
    }

    const saved = localStorage.getItem("savedCredentials");
    if (saved) {
      try {
        const parsed = JSON.parse(saved);
        const savedEmail = typeof parsed?.email === "string" ? parsed.email : "";
        setEmail(savedEmail);
        setRememberMe(Boolean(savedEmail));
        // Clean up any legacy stored password immediately
        if (parsed && "password" in parsed) {
          localStorage.setItem("savedCredentials", JSON.stringify({ email: savedEmail }));
        }
      } catch {}
    }
  }, [setLocation]);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    setIsLoading(true);
    try {
      const result = await loginMutation.mutateAsync({ email, password });
      if (result.success) {
        localStorage.setItem("authToken", result.token);
        sessionStorage.clear();
        if (result.account?.id) {
          markBiometricSessionUnlocked(result.account.id);
        }
        if (rememberMe) {
          localStorage.setItem(
            "savedCredentials",
            JSON.stringify({ email })
          );
        } else {
          localStorage.removeItem("savedCredentials");
        }
        window.location.href = "/dashboard";
      }
    } catch (err) {
      setError(cleanErrorMessage(err, "Autentificare eșuată."));
    } finally {
      setIsLoading(false);
    }
  };

  const handleGoogleSuccess = async (credentialResponse: any) => {
    if (!credentialResponse.credential) {
      setError("Autentificare Google eșuată. Lipsesc date.");
      return;
    }
    setError("");
    setIsLoading(true);
    try {
      const result = await googleLoginMutation.mutateAsync({
        credential: credentialResponse.credential,
      });
      if (result.success) {
        localStorage.setItem("authToken", result.token);
        sessionStorage.clear();
        if ((result as any)?.account?.id) {
          markBiometricSessionUnlocked((result as any).account.id);
        }
        window.location.href = "/dashboard";
      }
    } catch (err) {
      setError(cleanErrorMessage(err, "Eroare la autentificarea cu Google."));
    } finally {
      setIsLoading(false);
    }
  };

  const handleForgotPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    setIsLoading(true);
    try {
      await forgotPasswordMutation.mutateAsync({ email });
      setForgotPasswordSuccess(true);
    } catch (err) {
      setError(cleanErrorMessage(err, "A apărut o eroare."));
    } finally {
      setIsLoading(false);
    }
  };

  const handlePasskeyLogin = async () => {
    setError("");
    setIsPasskeyLoading(true);
    try {
      const cleanEmail = email.trim();
      const options = await beginPasskeyLoginMutation.mutateAsync({
        email: cleanEmail || undefined,
      });
      const assertion = await startBrowserPasskeyAuthentication(options);
      const result = await finishPasskeyLoginMutation.mutateAsync(assertion);
      if (result.success) {
        localStorage.setItem("authToken", result.token);
        sessionStorage.clear();
        if (result.account?.id) {
          markBiometricSessionUnlocked(result.account.id);
        }
        if (rememberMe && result.account?.email) {
          localStorage.setItem(
            "savedCredentials",
            JSON.stringify({ email: result.account.email })
          );
        }
        window.location.href = "/dashboard";
      }
    } catch (err) {
      const parsed = formatWebAuthnError(
        err,
        "Autentificarea biometrică a eșuat."
      );
      if (parsed.cancelled) {
        toast.info(parsed.message);
      } else {
        setError(cleanErrorMessage(err, parsed.message));
      }
    } finally {
      setIsPasskeyLoading(false);
    }
  };

  return (
    <div className="h-screen flex overflow-hidden bg-background">
      {/* Left panel - branding */}
      <div className="hidden md:flex md:flex-1 bg-blue-50 flex-col justify-between p-8 relative overflow-hidden">
        <div className="absolute top-0 right-0 w-96 h-96 bg-blue-300/20 rounded-full blur-[120px] pointer-events-none" />
        <div className="absolute bottom-0 left-0 w-80 h-80 bg-indigo-300/20 rounded-full blur-[100px] pointer-events-none" />

        <Link href="/">
          <div className="flex items-center relative z-10 cursor-pointer hover:opacity-90 transition-opacity w-fit">
            <FacturaSpvLogo size="lg" theme="light" />
          </div>
        </Link>

        <div className="relative z-10 mt-6">
          <h2 className="text-3xl font-black text-slate-900 leading-tight mb-4">
            E-Factura &
            <br />
            <span className="text-blue-600">Bonuri de consum.</span>
          </h2>
          <p className="text-slate-600 text-sm leading-relaxed max-w-sm mb-4">
            Preluare automată SPV, generare bonuri de consum și rapoarte contabile. Totul gata în 2 minute.
          </p>

          <div className="flex flex-col gap-3 mb-4">
            {[
              "Integrare completă e-Factura SPV",
              "Generare automată Bonuri de Consum",
              "Rapoarte contabile & centre de cost",
            ].map(b => (
              <div key={b} className="flex items-center gap-3">
                <CheckCircle2 className="w-5 h-5 text-blue-500 flex-shrink-0" />
                <span className="text-slate-700 text-sm font-medium">{b}</span>
              </div>
            ))}
          </div>

          {/* Professional Dashboard Image */}
          <div className="relative rounded-2xl overflow-hidden shadow-2xl border border-white/20 mt-2 group">
            <img 
              src="https://images.unsplash.com/photo-1460925895917-afdab827c52f?auto=format&fit=crop&w=800&q=80" 
              alt="Dashboard Contabilitate" 
              className="w-full max-h-48 object-cover opacity-90 group-hover:opacity-100 group-hover:scale-105 transition-all duration-700"
            />
            <div className="absolute inset-0 bg-gradient-to-t from-blue-900/40 to-transparent pointer-events-none mix-blend-overlay"></div>
          </div>
        </div>

        <div className="relative z-10 flex items-center gap-4">
          <p className="text-slate-500 text-base">
            © {new Date().getFullYear()} SmartInvoice · facturaspv.ro
          </p>
          <div className="bg-slate-900 px-3 py-1.5 rounded-xl shadow-xs border border-slate-800 flex items-center">
            <img src="/gettsapp_logo_ver2.png" alt="GettsApp" className="h-7 w-auto object-contain" />
          </div>
        </div>
      </div>

      {/* Right panel - login form */}
      <div className="flex-1 flex items-center justify-center p-8 bg-slate-900 overflow-y-auto">
        <div className="w-full max-w-sm">
          {/* Mobile logo */}
          <Link href="/">
            <div className="flex items-center mb-10 lg:hidden cursor-pointer w-fit">
              <FacturaSpvLogo size="md" theme="dark" />
            </div>
          </Link>

          <h1 className="text-3xl font-black text-white mb-1 text-center">
            {isForgotPassword ? "Resetare Parolă" : "Bun venit înapoi"}
          </h1>
          <p className="text-slate-300 text-sm mb-8 text-center">
            {isForgotPassword 
              ? "Introdu adresa de email pentru a primi linkul de resetare." 
              : "Intră în contul tău pentru a continua."}
          </p>

          <div className="bg-white p-8 rounded-[24px] shadow-xl shadow-slate-950/30 border border-slate-100">
            {error && (
              <div className="mb-5 p-4 bg-red-50 border border-red-200 rounded-2xl flex gap-3 items-start">
                <AlertCircle className="h-5 w-5 text-red-500 flex-shrink-0 mt-0.5" />
                <p className="text-sm text-red-700 font-medium">{error}</p>
              </div>
            )}
            {forgotPasswordSuccess && (
              <div className="mb-5 p-4 bg-green-50 border border-green-200 rounded-2xl flex gap-3 items-start">
                <AlertCircle className="h-5 w-5 text-green-500 flex-shrink-0 mt-0.5" />
                <p className="text-sm text-green-700 font-medium">Link-ul de resetare a fost trimis! Verifică-ți adresa de email.</p>
              </div>
            )}

            {!isForgotPassword ? (
            <form
              onSubmit={handleLogin}
              className="space-y-4"
              autoComplete="on"
            >
              {webAuthnAvailable && isMobileOrPwa && (
                <div className="md:hidden space-y-4">
                  <button
                    type="button"
                    onClick={handlePasskeyLogin}
                    disabled={isLoading || isPasskeyLoading}
                    className="w-full h-12 px-5 rounded-full bg-[#1d1d1f] hover:bg-[#2c2c2e] active:scale-[0.99] text-white text-[14.5px] font-semibold inline-flex items-center justify-center gap-2.5 shadow-md transition-all disabled:opacity-60 cursor-pointer touch-manipulation"
                  >
                    {isPasskeyLoading ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin" />
                        <span>Verificare {biometric.shortLabel}...</span>
                      </>
                    ) : (
                      <>
                        <BiometricIcon className="w-4.5 h-4.5 text-[#64d2ff]" />
                        <span>{biometric.buttonLoginLabel}</span>
                      </>
                    )}
                  </button>

                  <div className="relative py-1">
                    <div className="absolute inset-0 flex items-center">
                      <div className="w-full border-t border-slate-200"></div>
                    </div>
                    <div className="relative flex justify-center text-xs">
                      <span className="px-3 bg-white text-slate-500">
                        sau cu email și parolă
                      </span>
                    </div>
                  </div>
                </div>
              )}

              <div>
                <label
                  htmlFor="login-email"
                  className="block text-sm font-semibold text-slate-700 mb-2 pl-2"
                >
                  Adresă email
                </label>
                <InputGroup className="bg-white !rounded-full overflow-hidden border-slate-200 shadow-sm px-2">
                  <InputGroupAddon>
                    <Mail className="w-4 h-4 text-slate-400" />
                  </InputGroupAddon>
                  <InputGroupInput
                    id="login-email"
                    name="email"
                    type="email"
                    autoComplete="username webauthn"
                    required
                    value={email}
                    onChange={e => setEmail(e.target.value)}
                    placeholder="email@companie.ro"
                    disabled={isLoading || isPasskeyLoading}
                    className="py-6 rounded-full text-[16px] sm:text-[13.5px]"
                  />
                </InputGroup>
              </div>

              <div>
                <div className="flex items-center justify-between mb-2">
                  <label
                    htmlFor="login-password"
                    className="block text-sm font-semibold text-slate-700"
                  >
                    Parolă
                  </label>
                  <button
                    type="button"
                    onClick={() => {
                      setIsForgotPassword(true);
                      setError("");
                      setForgotPasswordSuccess(false);
                    }}
                    className="text-xs text-primary hover:text-primary/80 font-semibold"
                  >
                    Ai uitat parola?
                  </button>
                </div>
                <InputGroup className="bg-white pr-2 !rounded-full overflow-hidden border-slate-200 shadow-sm px-2">
                  <InputGroupAddon>
                    <Lock className="w-4 h-4 text-slate-400" />
                  </InputGroupAddon>
                  <InputGroupInput
                    id="login-password"
                    name="password"
                    type={showPassword ? "text" : "password"}
                    autoComplete="current-password"
                    required
                    value={password}
                    onChange={e => setPassword(e.target.value)}
                    placeholder="••••••••"
                    disabled={isLoading || isPasskeyLoading}
                    className="py-6 rounded-full text-[16px] sm:text-[13.5px]"
                  />
                  <button
                    type="button"
                    aria-label={showPassword ? "Ascunde parola" : "Arată parola"}
                    onClick={() => setShowPassword(!showPassword)}
                    className="w-8 h-8 rounded-full inline-flex items-center justify-center text-slate-400 hover:text-slate-600 hover:bg-slate-100 transition-colors flex-shrink-0 focus-visible:ring-2 focus-visible:ring-primary/40 outline-none"
                  >
                    {showPassword ? (
                      <EyeOff className="w-4 h-4" />
                    ) : (
                      <Eye className="w-4 h-4" />
                    )}
                  </button>
                </InputGroup>
              </div>

              <div className="flex items-center gap-3 pl-2">
                <button
                  type="button"
                  id="remember-me"
                  onClick={() => setRememberMe(!rememberMe)}
                  className={`w-5 h-5 rounded-md border-2 flex items-center justify-center transition-all flex-shrink-0 ${
                    rememberMe
                      ? "bg-primary border-primary"
                      : "border-slate-300 bg-white hover:border-primary/50"
                  }`}
                >
                  {rememberMe && (
                    <svg
                      className="w-3 h-3 text-white"
                      fill="none"
                      viewBox="0 0 24 24"
                      stroke="currentColor"
                      strokeWidth={3}
                    >
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        d="M5 13l4 4L19 7"
                      />
                    </svg>
                  )}
                </button>
                <label
                  htmlFor="remember-me"
                  onClick={() => setRememberMe(!rememberMe)}
                  className="text-sm text-slate-600 cursor-pointer select-none"
                >
                  Ține-mă minte pe acest dispozitiv
                </label>
              </div>

              <Button
                type="submit"
                disabled={isLoading || isPasskeyLoading}
                className="w-full py-6 mt-2 text-base font-bold shadow-lg shadow-primary/20 !rounded-full"
              >
                {isLoading ? (
                  <>
                    <Loader2 className="w-4 h-4 mr-2 animate-spin" /> Se
                    autentifică...
                  </>
                ) : (
                  <>
                    Intră în cont <ArrowRight className="w-4 h-4 ml-2" />
                  </>
                )}
              </Button>

              <div className="relative my-4">
                <div className="absolute inset-0 flex items-center">
                  <div className="w-full border-t border-slate-200"></div>
                </div>
                <div className="relative flex justify-center text-sm">
                  <span className="px-4 bg-white text-slate-500">
                    sau continuă cu
                  </span>
                </div>
              </div>

              <div className="flex flex-col gap-3">

                <div className="flex justify-center w-full">
                  <GoogleLogin
                    onSuccess={handleGoogleSuccess}
                    onError={() => {
                      setError("Eroare la autentificarea cu Google (Client side)");
                    }}
                    useOneTap
                    shape="pill"
                    text="signin_with"
                    theme="outline"
                  />
                </div>
              </div>
            </form>
            ) : (
            <form onSubmit={handleForgotPassword} className="space-y-4">
              <div>
                <label
                  htmlFor="reset-email"
                  className="block text-sm font-semibold text-slate-700 mb-2 pl-2"
                >
                  Adresă email
                </label>
                <InputGroup className="bg-white !rounded-full overflow-hidden border-slate-200 shadow-sm px-2">
                  <InputGroupAddon>
                    <Mail className="w-4 h-4 text-slate-400" />
                  </InputGroupAddon>
                  <InputGroupInput
                    id="reset-email"
                    name="email"
                    type="email"
                    required
                    value={email}
                    onChange={e => setEmail(e.target.value)}
                    placeholder="email@companie.ro"
                    disabled={isLoading || forgotPasswordSuccess}
                    className="py-6 rounded-full text-[16px] sm:text-[13.5px]"
                  />
                </InputGroup>
              </div>
              
              <Button
                type="submit"
                disabled={isLoading || forgotPasswordSuccess}
                className="w-full py-6 mt-4 text-base font-bold shadow-lg shadow-primary/20 !rounded-full"
              >
                {isLoading ? (
                  <>
                    <Loader2 className="w-4 h-4 mr-2 animate-spin" /> Se trimite...
                  </>
                ) : (
                  "Trimite link resetare"
                )}
              </Button>
              
              <div className="text-center mt-6">
                <button
                  type="button"
                  onClick={() => setIsForgotPassword(false)}
                  className="text-sm font-semibold text-slate-500 hover:text-slate-800 transition-colors"
                >
                  Înapoi la autentificare
                </button>
              </div>
            </form>
            )}
          </div>

          <p className="text-sm text-slate-400 text-center mt-8">
            Nu ai cont?{" "}
            <Link
              href="/register"
              className="text-primary font-bold hover:underline"
            >
              Creează cont gratuit
            </Link>
          </p>

        </div>
      </div>
    </div>
  );
}
