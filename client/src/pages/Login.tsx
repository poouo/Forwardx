import { t as translateText } from "@/i18n";
import { useState, useCallback, useEffect, useRef } from "react";
import LanguageSelector from "@/components/LanguageSelector";
import GoogleLoginButton from "@/components/GoogleLoginButton";
import PasswordRecoveryDialog from "@/components/PasswordRecoveryDialog";
import ImageCaptchaField from "@/components/ImageCaptchaField";
import { normalizeAuthCaptchaProvider } from "@shared/authCaptcha";
import { captureAffiliateReferral, getAffiliateReferral, clearAffiliateReferral } from "@/lib/affiliateReferral";
import { googleAuthMessage } from "@shared/googleAuth";
import "@cap.js/widget";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Eye, EyeOff, Loader2, Sun, Moon, UserPlus, LogIn, Send, Settings as SettingsIcon } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useMotionEnabled } from "@/components/MotionPolicy";
import { toast } from "@/lib/localizedToast";
import { useTheme } from "@/contexts/ThemeContext";
import { useLocation, useSearch } from "wouter";
import { mobileAuth } from "@/lib/mobileAuth";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog";
import { LoginLayout } from "@/components/LoginLayout";
import { useThemeDefinition } from "@/lib/themeRuntime";
import { themeText, type ThemeText } from "@shared/themeViews";
import { getLanguage } from "@/i18n";
import { loginContentMotion } from "@/lib/loginTransition";
import { getTelegramWebAppInitData, initializeTelegramWebAppBridge } from "@/lib/telegramWebApp";
import { ACCOUNT_DISABLED_ERR_MSG } from "@shared/const";

const REGISTRATION_CLOSED_MESSAGE = "当前注册未开放，请联系管理员";

type Mode = "login" | "register";

function isEmail(value: string) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}

function isMobileNetworkError(message: string) {
  return /failed to fetch|fetch failed|networkerror/i.test(message);
}

type MobileTelegramLoginState = {
  code: string;
  pollToken: string;
  telegramUrl: string;
  expiresAt: number;
};

type TwoFactorChallengeState = {
  challengeId: string;
  username: string;
  expiresAt: number;
};

type CaptchaChallengeState = {
  captchaId: string;
  imageDataUrl: string;
  expiresAt: number;
  purpose: "login" | "register";
};

function getTelegramWebAppChallenge() {
  if (typeof window === "undefined") return "";
  return String(new URLSearchParams(window.location.search).get("wa") || "").trim();
}

function isTelegramWebAppRequested() {
  if (typeof window === "undefined") return false;
  const value = String(new URLSearchParams(window.location.search).get("tgWebApp") || "").trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes";
}

function captchaRetryAfterSeconds(message: string) {
  const match = /^CAPTCHA_REFRESH_RATE_LIMITED:(\d+)$/.exec(message);
  return match ? Math.max(1, Number(match[1])) : 0;
}

function CapVerificationField(props: {
  purpose: "login" | "register";
  disabled?: boolean;
  resetKey: number;
  onToken: (token: string) => void;
  onError: (message: string) => void;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const widget = document.createElement("cap-widget");
    const panelBase = mobileAuth.isNative ? mobileAuth.normalizePanelUrl(mobileAuth.getPanelUrl()) : "";
    widget.setAttribute("data-cap-api-endpoint", `${panelBase}/api/auth/cap/${props.purpose}/`);
    widget.setAttribute("data-cap-worker-count", "2");
    widget.setAttribute("data-cap-i18n-initial-state", translateText("点击验证"));
    widget.setAttribute("data-cap-i18n-verifying-label", translateText("验证中..."));
    widget.setAttribute("data-cap-i18n-solved-label", translateText("验证通过"));
    widget.setAttribute("data-cap-i18n-error-label", translateText("验证失败，请重试"));
    widget.setAttribute("data-cap-i18n-verify-aria-label", translateText("点击验证你是真人"));
    widget.setAttribute("data-cap-i18n-group-aria-label", translateText("人机验证"));
    if (props.disabled) {
      widget.setAttribute("aria-disabled", "true");
      widget.style.pointerEvents = "none";
      widget.style.opacity = "0.65";
    }
    const handleSolve = (event: Event) => {
      const token = String((event as CustomEvent<{ token?: string }>).detail?.token || "").trim();
      if (token) props.onToken(token);
    };
    const handleReset = () => props.onToken("");
    const handleError = (event: Event) => {
      props.onToken("");
      props.onError(String((event as CustomEvent<{ message?: string }>).detail?.message || "CAPTCHA_INVALID"));
    };
    widget.addEventListener("solve", handleSolve);
    widget.addEventListener("reset", handleReset);
    widget.addEventListener("error", handleError);
    container.replaceChildren(widget);
    return () => {
      widget.removeEventListener("solve", handleSolve);
      widget.removeEventListener("reset", handleReset);
      widget.removeEventListener("error", handleError);
      widget.remove();
    };
  }, [props.disabled, props.onError, props.onToken, props.purpose, props.resetKey]);

  return (
    <div className="space-y-2">
      <Label>{translateText("人机验证")}</Label>
      <div ref={containerRef} className="min-h-14" aria-live="polite" />
    </div>
  );
}

const LOGIN_WELCOME_TOAST_KEY = "forwardx.loginWelcome";
const LOGIN_NOTICE_TOAST_KEY = "forwardx.loginNotice";
const DISPLAY_NAME_MAX_LENGTH = 24;
const TELEGRAM_WEBAPP_INIT_WAIT_MS = 6000;
const TELEGRAM_WEBAPP_INIT_POLL_MS = 250;

function getWelcomeName(user: any) {
  return String(user?.name || user?.username || translateText("用户")).trim() || translateText("用户");
}

function rememberLoginWelcome(user: any) {
  if (typeof window === "undefined") return;
  window.sessionStorage.setItem(LOGIN_WELCOME_TOAST_KEY, getWelcomeName(user));
}

export default function Login() {
  const themeLogin = useThemeDefinition()?.manifest.views?.login;
  const themeCopy = (value: ThemeText | undefined, fallback: string) => themeText(value, getLanguage(), fallback);
  const [location, navigate] = useLocation();
  const search = useSearch();
  const [referralCode, setReferralCode] = useState("");
  useEffect(() => { captureAffiliateReferral(search); setReferralCode(getAffiliateReferral() || ""); }, [search]);
  const mode: Mode = new URLSearchParams(search).get("mode") === "register" ? "register" : "login";
  const setMode = (next: Mode) => {
    const params = new URLSearchParams(search);
    if (next === "register") params.set("mode", "register");
    else params.delete("mode");
    const query = params.toString();
    navigate(query ? `${location}?${query}` : location, { replace: true });
  };
  const [username, setUsername] = useState(() => mobileAuth.getUsername());
  const [password, setPassword] = useState(() => mobileAuth.getPassword());
  const [confirmPassword, setConfirmPassword] = useState("");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [emailCode, setEmailCode] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [passwordRecoveryOpen, setPasswordRecoveryOpen] = useState(false);
  const [captchaAnswer, setCaptchaAnswer] = useState("");
  const [captchaChallenge, setCaptchaChallenge] = useState<CaptchaChallengeState | null>(null);
  const [captchaResetKey, setCaptchaResetKey] = useState(0);
  const [loginCaptchaRequiredFor, setLoginCaptchaRequiredFor] = useState<string | null>(null);
  const [captchaCooldownUntil, setCaptchaCooldownUntil] = useState(0);
  const [telegramLoginCode, setTelegramLoginCode] = useState<string | null>(null);
  const [mobileTelegramLogin, setMobileTelegramLogin] = useState<MobileTelegramLoginState | null>(null);
  const [twoFactorChallenge, setTwoFactorChallenge] = useState<TwoFactorChallengeState | null>(null);
  const [twoFactorCode, setTwoFactorCode] = useState("");
  const [panelUrlDraft, setPanelUrlDraft] = useState(() => mobileAuth.getPanelUrl());
  const [showPanelSettings, setShowPanelSettings] = useState(false);
  const { resolvedTheme, setTheme } = useTheme();
  const hasMobilePanelUrl = !mobileAuth.isNative || mobileAuth.hasPanelUrl();
  const telegramWebAppAutoLoginTriedRef = useRef(false);
  const telegramWebAppChallengeRetriedRef = useRef(false);
  const captchaRequestIdRef = useRef(0);
  const captchaRequestPendingRef = useRef(false);
  const captchaAutoRequestKeyRef = useRef<string | null>(null);
  const telegramWebAppLoginRetryMutateRef = useRef((payload: { initData: string; challenge?: string; mobile?: boolean }) => {
    void payload;
  });

  useEffect(() => {
    if (typeof window === "undefined") return;
    const message = window.sessionStorage.getItem(LOGIN_NOTICE_TOAST_KEY);
    if (!message) return;
    window.sessionStorage.removeItem(LOGIN_NOTICE_TOAST_KEY);
    toast.error(message);
  }, []);

  const utils = trpc.useUtils();
  const googleResultHandled = useRef(false);
  const finishGoogle = trpc.google.finishTwoFactor.useMutation({
    onSuccess: data => {
      setTwoFactorChallenge({ challengeId: data.challengeId, username: data.username, expiresAt: Date.now() + data.expiresInSeconds * 1000 });
      setTwoFactorCode("");
      toast.info(translateText("请输入双重验证验证码"));
    },
    onError: error => toast.error(error.message),
  });
  useEffect(() => {
    const result = new URLSearchParams(search).get("google");
    if (!result || googleResultHandled.current) return;
    googleResultHandled.current = true;
    if (result === "two_factor") finishGoogle.mutate();
    else toast.error(translateText(googleAuthMessage(result)));
    const url = new URL(window.location.href); url.searchParams.delete("google");
    window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
  }, [search, finishGoogle.mutate]);
  const { data: emailConfig } = trpc.auth.emailConfig.useQuery(undefined, {
    enabled: hasMobilePanelUrl && mode === "register",
    retry: false,
    refetchOnWindowFocus: true,
  });
  const { data: publicInfo } = trpc.system.publicInfo.useQuery(undefined, {
    enabled: hasMobilePanelUrl, retry: false, staleTime: 60_000, refetchOnWindowFocus: false,
  });
  const registrationEnabled = (emailConfig?.registrationEnabled ?? publicInfo?.registrationEnabled) !== false;
  const referralStatus = trpc.affiliates.registrationStatus.useQuery(undefined, { enabled: !!publicInfo && publicInfo.enabledApps?.includes("affiliates") !== false && hasMobilePanelUrl && mode === "register", staleTime: 30_000 });
  const registrationCaptchaEnabled = emailConfig?.authCaptchaEnabled !== false;
  const siteTitle = publicInfo?.siteTitle?.trim() || "ForwardX";
  const reduceMotion = !useMotionEnabled();

  useEffect(() => {
    if (mode === "register" && !registrationEnabled) {
      toast.info(REGISTRATION_CLOSED_MESSAGE);
      setMode("login");
    }
  }, [mode, registrationEnabled]);

  const normalizedUsername = username.trim().toLowerCase();
  const captchaStatusQuery = trpc.auth.needsCaptcha.useQuery({ username: normalizedUsername }, {
    enabled: hasMobilePanelUrl && mode === "login" && !!normalizedUsername,
    retry: false,
    refetchOnWindowFocus: true,
    staleTime: 0,
  });
  const serverRequiresLoginCaptcha = captchaStatusQuery.data?.required === true;
  const loginCaptchaRequired = captchaStatusQuery.data?.enabled !== false && (serverRequiresLoginCaptcha || loginCaptchaRequiredFor === normalizedUsername);
  const captchaProvider = normalizeAuthCaptchaProvider(mode === "register"
    ? emailConfig?.authCaptchaProvider ?? publicInfo?.authCaptchaProvider
    : captchaStatusQuery.data?.provider ?? publicInfo?.authCaptchaProvider);
  const verificationVisible = !twoFactorChallenge && (mode === "register" ? registrationCaptchaEnabled : loginCaptchaRequired);
  const captchaVisible = captchaProvider === "image" && verificationVisible;
  const captchaPurpose = mode === "register" ? "register" as const : "login" as const;
  const panelCaptchaUrl = mobileAuth.isNative ? mobileAuth.getPanelUrl() : "";
  const refreshCaptchaConfig = useCallback(() => {
    void utils.auth.emailConfig.invalidate();
    void utils.auth.needsCaptcha.invalidate();
    void utils.system.publicInfo.invalidate();
  }, [utils]);
  const handleCapError = useCallback(() => {
    refreshCaptchaConfig();
  }, [refreshCaptchaConfig]);

  useEffect(() => {
    ++captchaRequestIdRef.current;
    captchaRequestPendingRef.current = false;
    captchaAutoRequestKeyRef.current = null;
    setCaptchaChallenge(null);
    setCaptchaAnswer("");
  }, [captchaProvider, captchaPurpose, panelCaptchaUrl, verificationVisible]);

  const createCaptchaMutation = trpc.auth.createCaptcha.useMutation();
  const requestCaptcha = useCallback((purpose: "login" | "register") => {
    if (!hasMobilePanelUrl) {
      setCaptchaAnswer("");
      return;
    }
    if (Date.now() < captchaCooldownUntil || captchaRequestPendingRef.current) return;
    const requestId = ++captchaRequestIdRef.current;
    captchaRequestPendingRef.current = true;
    setCaptchaChallenge(null);
    setCaptchaAnswer("");
    createCaptchaMutation.mutate({ purpose }, {
      onSuccess: (data) => {
        if (requestId !== captchaRequestIdRef.current) return;
        captchaRequestPendingRef.current = false;
        setCaptchaChallenge({
          captchaId: data.captchaId,
          imageDataUrl: data.imageDataUrl,
          expiresAt: Date.now() + data.expiresInSeconds * 1000,
          purpose,
        });
        setCaptchaAnswer("");
        setCaptchaCooldownUntil(0);
      },
      onError: (error) => {
        if (requestId !== captchaRequestIdRef.current) return;
        captchaRequestPendingRef.current = false;
        if (error.message === "验证码方式已更改，请刷新页面") refreshCaptchaConfig();
        const retryAfter = captchaRetryAfterSeconds(error.message || "");
        if (retryAfter > 0) {
          setCaptchaCooldownUntil(Date.now() + retryAfter * 1000);
          toast.error(translateText("验证码刷新过于频繁，请 {0} 秒后重试", [retryAfter]));
          return;
        }
        if (mobileAuth.isNative && isMobileNetworkError(error.message || "")) {
          toast.error(translateText("无法连接面板，请检查右上角面板地址"));
          return;
        }
        toast.error(error.message || translateText("验证码加载失败"));
      },
    });
  }, [captchaCooldownUntil, createCaptchaMutation, hasMobilePanelUrl, refreshCaptchaConfig]);

  useEffect(() => {
    if (!captchaVisible || !hasMobilePanelUrl) return;
    const challengeReady = captchaChallenge?.purpose === captchaPurpose && captchaChallenge.expiresAt > Date.now();
    const key = `${panelCaptchaUrl}:${captchaPurpose}:${captchaResetKey}`;
    if (challengeReady || captchaRequestPendingRef.current || Date.now() < captchaCooldownUntil || captchaAutoRequestKeyRef.current === key) return;
    // Failed requests do not automatically loop and exhaust the refresh limit.
    captchaAutoRequestKeyRef.current = key;
    requestCaptcha(captchaPurpose);
  }, [captchaChallenge, captchaCooldownUntil, captchaPurpose, captchaVisible, captchaResetKey, panelCaptchaUrl, hasMobilePanelUrl, requestCaptcha]);

  useEffect(() => {
    if (captchaPurpose !== "register" || !captchaVisible) return;
    const refreshRestoredPage = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      ++captchaRequestIdRef.current;
      captchaRequestPendingRef.current = false;
      setCaptchaChallenge(null);
      setCaptchaAnswer("");
      setCaptchaResetKey(value => value + 1);
    };
    window.addEventListener("pageshow", refreshRestoredPage);
    return () => window.removeEventListener("pageshow", refreshRestoredPage);
  }, [captchaPurpose, captchaVisible]);

  useEffect(() => {
    if (!captchaChallenge || !captchaVisible) return;
    const timer = window.setTimeout(() => {
      setCaptchaChallenge(null);
      setCaptchaAnswer("");
      setCaptchaResetKey(value => value + 1);
    }, Math.max(0, captchaChallenge.expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [captchaChallenge, captchaVisible]);

  useEffect(() => {
    if (captchaCooldownUntil <= Date.now()) return;
    const timeout = window.setTimeout(() => setCaptchaCooldownUntil(0), captchaCooldownUntil - Date.now() + 50);
    return () => window.clearTimeout(timeout);
  }, [captchaCooldownUntil]);

  // 登录 mutation
  const loginMutation = trpc.auth.login.useMutation({
    onSuccess: (data) => {
      if (data.twoFactorRequired) {
        setLoginCaptchaRequiredFor(null);
        setCaptchaChallenge(null);
        setCaptchaAnswer("");
        setTwoFactorChallenge({
          challengeId: data.challengeId,
          username: data.username,
          expiresAt: Date.now() + data.expiresInSeconds * 1000,
        });
        setTwoFactorCode("");
        toast.info(translateText("请输入双重验证验证码"));
        return;
      }
      if (mobileAuth.isNative) {
        mobileAuth.setCredentials(username, password);
        mobileAuth.setToken(data.mobileToken);
      }
      rememberLoginWelcome(data);
      utils.auth.me.invalidate();
      window.location.href = "/";
    },
    onError: (error, variables) => {
      const msg = error.message || "";
      setCaptchaChallenge(null);
      setCaptchaAnswer("");
      if (variables.captchaId) setCaptchaResetKey(value => value + 1);
      refreshCaptchaConfig();
      if (mobileAuth.isNative && isMobileNetworkError(msg)) {
        toast.error(translateText("无法连接面板，请检查右上角面板地址"));
        setShowPanelSettings(true);
        return;
      }
      if (msg === "CAPTCHA_REQUIRED" || msg === "CAPTCHA_REQUIRED_AFTER_FAIL") {
        setLoginCaptchaRequiredFor(variables.username.trim().toLowerCase());
        setCaptchaAnswer("");
        setCaptchaResetKey((value) => value + 1);
        if (msg === "CAPTCHA_REQUIRED_AFTER_FAIL") {
          toast.error(translateText("用户名或密码错误，请输入验证码后重试"));
        } else {
          toast.error(translateText("请输入验证码"));
        }
      } else if (msg === "CAPTCHA_INVALID") {
        setLoginCaptchaRequiredFor(variables.username.trim().toLowerCase());
        toast.error(translateText("验证码错误或已过期，请重新输入"));
        setCaptchaAnswer("");
        setCaptchaResetKey((value) => value + 1);
      } else {
        toast.error(msg || translateText("登录失败"));
        if (msg === ACCOUNT_DISABLED_ERR_MSG && mobileAuth.isNative) {
          mobileAuth.clear();
        }
        if (variables.captchaId && !msg.startsWith("LOGIN_RATE_LIMITED:")) {
          setLoginCaptchaRequiredFor(null);
          setCaptchaChallenge(null);
          setCaptchaAnswer("");
          void captchaStatusQuery.refetch();
        }
      }
    },
  });

  const telegramLoginMutation = trpc.telegram.login.useMutation({
    onSuccess: (data) => {
      if (mobileAuth.isNative) {
        mobileAuth.setToken(data.mobileToken);
      }
      rememberLoginWelcome(data);
      utils.auth.me.invalidate();
      window.location.href = "/";
    },
    onError: (error) => {
      if (error.message === ACCOUNT_DISABLED_ERR_MSG && mobileAuth.isNative) mobileAuth.clear();
      toast.error(error.message || translateText("Telegram 登录失败"));
    },
  });
  const { data: discordLoginStatus } = trpc.discord.loginStatus.useQuery(undefined, { enabled: !!publicInfo && publicInfo.enabledApps?.includes("messaging") !== false });
  const discordLoginTried = useRef("");
  const discordLoginMutation = trpc.discord.login.useMutation({
    onSuccess: (data) => {
      if (mobileAuth.isNative) mobileAuth.setToken(data.mobileToken);
      rememberLoginWelcome(data);
      void utils.auth.me.invalidate();
      window.location.href = "/";
    },
    onError: (error) => toast.error(error.message || translateText("Discord 登录失败")),
  });
  useEffect(() => {
    const code = new URLSearchParams(search).get("discord");
    if (!code || discordLoginTried.current === code) return;
    discordLoginTried.current = code;
    discordLoginMutation.mutate({ code, mobile: mobileAuth.isNative });
  }, [search, discordLoginMutation.mutate]);

  const telegramWebAppLoginMutation = trpc.telegram.loginWithWebApp.useMutation({
    onSuccess: (data) => {
      if (mobileAuth.isNative) {
        mobileAuth.setToken(data.mobileToken);
      }
      rememberLoginWelcome(data);
      utils.auth.me.invalidate();
      window.location.href = "/";
    },
    onError: (error, variables) => {
      if (error.message === ACCOUNT_DISABLED_ERR_MSG && mobileAuth.isNative) mobileAuth.clear();
      const msg = error.message || "";
      if (msg === "TELEGRAM_NOT_BOUND") {
        toast.info(translateText("当前 Telegram 未绑定面板账号，请先使用账号密码登录并在面板完成绑定。"));
        return;
      }
      if (msg === "TELEGRAM_WEBAPP_REPLAYED") {
        toast.info(translateText("自动登录请求已失效，请返回机器人重新打开 WebApp。"));
        return;
      }
      if (msg === "TELEGRAM_WEBAPP_CHALLENGE_INVALID") {
        const initData = String((variables as any)?.initData || "").trim();
        const hasChallenge = !!String((variables as any)?.challenge || "").trim();
        if (initData && hasChallenge && !telegramWebAppChallengeRetriedRef.current) {
          telegramWebAppChallengeRetriedRef.current = true;
          telegramWebAppLoginRetryMutateRef.current({
            initData,
            mobile: !!(variables as any)?.mobile,
          });
          return;
        }
        toast.info(translateText("登录入口已失效，请返回机器人重新点击“打开面板”。"));
        return;
      }
      if (msg === "TELEGRAM_WEBAPP_VERIFY_FAILED") {
        toast.error(translateText("Telegram 自动登录校验失败，请在机器人中重新打开 WebApp。"));
        return;
      }
      if (msg === "TELEGRAM_LOGIN_DISABLED") {
        toast.error(translateText("Telegram 登录未启用，请改用账号密码登录。"));
        return;
      }
      toast.error(msg || translateText("Telegram 自动登录失败，请使用账号密码登录。"));
    },
  });

  useEffect(() => {
    telegramWebAppLoginRetryMutateRef.current = telegramWebAppLoginMutation.mutate;
  }, [telegramWebAppLoginMutation.mutate]);

  const mobileTelegramStatusMutation = trpc.telegram.mobileLoginStatus.useMutation({
    onSuccess: (data) => {
      if (data.status !== "success") return;
      mobileAuth.setToken(data.mobileToken);
      setMobileTelegramLogin(null);
      rememberLoginWelcome(data);
      utils.auth.me.invalidate();
      window.location.href = "/";
    },
    onError: (error) => {
      setMobileTelegramLogin(null);
      if (error.message === ACCOUNT_DISABLED_ERR_MSG) mobileAuth.clear();
      toast.error(error.message || translateText("Telegram 登录失败"));
    },
    onSettled: () => {
      mobileTelegramStatusPendingRef.current = false;
    },
  });

  const verifyTwoFactorLoginMutation = trpc.auth.verifyTwoFactorLogin.useMutation({
    onSuccess: (data) => {
      if (mobileAuth.isNative) {
        mobileAuth.setCredentials(username, password);
        mobileAuth.setToken(data.mobileToken);
      }
      rememberLoginWelcome(data);
      utils.auth.me.invalidate();
      window.location.href = "/";
    },
    onError: (error) => {
      if (error.message === ACCOUNT_DISABLED_ERR_MSG && mobileAuth.isNative) mobileAuth.clear();
      toast.error(error.message || translateText("双重验证失败"));
    },
  });
  const mobileTelegramStatusPendingRef = useRef(false);
  const mobileTelegramStatusMutateRef = useRef(mobileTelegramStatusMutation.mutate);

  useEffect(() => {
    mobileTelegramStatusPendingRef.current = mobileTelegramStatusMutation.isPending;
  }, [mobileTelegramStatusMutation.isPending]);

  useEffect(() => {
    mobileTelegramStatusMutateRef.current = mobileTelegramStatusMutation.mutate;
  }, [mobileTelegramStatusMutation.mutate]);

  const startMobileTelegramLoginMutation = trpc.telegram.startMobileLogin.useMutation({
    onSuccess: async (data) => {
      const openedAt = Date.now();
      setMobileTelegramLogin({
        code: data.code,
        pollToken: data.pollToken,
        telegramUrl: data.telegramUrl,
        expiresAt: openedAt + data.expiresInSeconds * 1000,
      });
      if (mobileAuth.isNative) {
        window.location.href = data.telegramUrl;
      } else {
        window.open(data.telegramUrl, "_blank", "noopener,noreferrer");
      }
      toast.success(translateText("已打开 Telegram"));
    },
    onError: (error) => {
      const msg = error.message || "";
      if (mobileAuth.isNative && isMobileNetworkError(msg)) {
        toast.error(translateText("无法连接面板，请检查右上角面板地址"));
        setShowPanelSettings(true);
        return;
      }
      toast.error(msg || translateText("无法发起 Telegram 登录"));
    },
  });

  // 注册 mutation
  const registerMutation = trpc.auth.register.useMutation({
    onSuccess: (data) => {
      clearAffiliateReferral();
      toast.success(data.message || translateText("注册成功"));
      setMode("login");
      setConfirmPassword("");
      setName("");
      setCaptchaAnswer("");
      setCaptchaChallenge(null);
    },
    onError: (error) => {
      const msg = error.message || "";
      if (mobileAuth.isNative && isMobileNetworkError(msg)) {
        toast.error(translateText("无法连接面板，请检查右上角面板地址"));
        setShowPanelSettings(true);
        return;
      }
      toast.error(translateText(msg === "CAPTCHA_INVALID" ? "验证码错误或已过期，请重新输入" : msg || "注册失败"));
      setCaptchaAnswer("");
      setCaptchaChallenge(null);
      setCaptchaResetKey((value) => value + 1);
      refreshCaptchaConfig();
    },
  });

  const sendEmailCodeMutation = trpc.auth.sendEmailCode.useMutation({
    onSuccess: () => toast.success(translateText("验证码已发送，5 分钟内有效")),
    onError: (error) => {
      const msg = error.message || "";
      if (mobileAuth.isNative && isMobileNetworkError(msg)) {
        toast.error(translateText("无法连接面板，请检查右上角面板地址"));
        setShowPanelSettings(true);
        return;
      }
      toast.error(msg || translateText("发送验证码失败"));
    },
  });

  useEffect(() => {
    if (telegramWebAppAutoLoginTriedRef.current || telegramWebAppLoginMutation.isPending) return;
    if (!isTelegramWebAppRequested() && !getTelegramWebAppInitData()) return;

    initializeTelegramWebAppBridge();
    const challenge = getTelegramWebAppChallenge();
    let cancelled = false;
    let intervalId: number | null = null;
    let timeoutId: number | null = null;

    const tryAutoLogin = () => {
      if (cancelled || telegramWebAppAutoLoginTriedRef.current || telegramWebAppLoginMutation.isPending) return true;
      const initData = getTelegramWebAppInitData();
      if (!initData) return false;
      telegramWebAppAutoLoginTriedRef.current = true;
      telegramWebAppChallengeRetriedRef.current = false;
      telegramWebAppLoginMutation.mutate({
        initData,
        ...(challenge ? { challenge } : {}),
        mobile: mobileAuth.isNative,
      });
      return true;
    };

    if (!tryAutoLogin()) {
      intervalId = window.setInterval(() => {
        if (!tryAutoLogin()) return;
        if (intervalId) window.clearInterval(intervalId);
        if (timeoutId) window.clearTimeout(timeoutId);
      }, TELEGRAM_WEBAPP_INIT_POLL_MS);
      timeoutId = window.setTimeout(() => {
        if (cancelled || telegramWebAppAutoLoginTriedRef.current) return;
        if (intervalId) window.clearInterval(intervalId);
        toast.info(translateText("未获取到 Telegram 登录凭证，请返回机器人重新点击“打开面板”。"));
      }, TELEGRAM_WEBAPP_INIT_WAIT_MS);
    }

    return () => {
      cancelled = true;
      if (intervalId) window.clearInterval(intervalId);
      if (timeoutId) window.clearTimeout(timeoutId);
    };
  }, [search, telegramWebAppLoginMutation.isPending, telegramWebAppLoginMutation.mutate]);

  useEffect(() => {
    if (getTelegramWebAppInitData()) return;
    const code = new URLSearchParams(search).get("tg");
    if (!code || telegramLoginCode === code || telegramLoginMutation.isPending) return;
    setTelegramLoginCode(code);
    telegramLoginMutation.mutate({ code, mobile: mobileAuth.isNative });
  }, [search, telegramLoginCode, telegramLoginMutation]);

  useEffect(() => {
    if (!mobileTelegramLogin) return;
    let cancelled = false;
    const poll = () => {
      if (cancelled) return;
      if (Date.now() >= mobileTelegramLogin.expiresAt) {
        setMobileTelegramLogin(null);
        toast.error(translateText("Telegram 登录已超时，请重新尝试"));
        return;
      }
      if (!mobileTelegramStatusPendingRef.current) {
        mobileTelegramStatusPendingRef.current = true;
        mobileTelegramStatusMutateRef.current({
          code: mobileTelegramLogin.code,
          pollToken: mobileTelegramLogin.pollToken,
        });
      }
    };
    poll();
    const interval = window.setInterval(poll, 2000);
    const handleFocus = () => poll();
    const handleVisibility = () => {
      if (document.visibilityState === "visible") poll();
    };
    window.addEventListener("focus", handleFocus);
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
      window.removeEventListener("focus", handleFocus);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [mobileTelegramLogin?.code, mobileTelegramLogin?.pollToken, mobileTelegramLogin?.expiresAt]);

  const handleVerifyTwoFactorLogin = (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!twoFactorChallenge) return;
    if (!twoFactorCode.trim()) {
      toast.error(translateText("请输入双重验证验证码"));
      return;
    }
    verifyTwoFactorLoginMutation.mutate({
      challengeId: twoFactorChallenge.challengeId,
      code: twoFactorCode.trim(),
      mobile: mobileAuth.isNative,
    });
  };

  const handleLogin = (e: React.FormEvent) => {
    e.preventDefault();
    if (mobileAuth.isNative) {
      if (!mobileAuth.hasPanelUrl()) {
        toast.error(translateText("请先点击右上角设置按钮添加服务器地址"));
        return;
      }
    }
    if (!username.trim() || !password.trim()) {
      toast.error(translateText("请输入用户名和密码"));
      return;
    }
    if (loginCaptchaRequired) {
      if (!captchaAnswer.trim() || (captchaProvider === "image" && (!captchaChallenge || captchaChallenge.purpose !== "login" || captchaChallenge.expiresAt <= Date.now()))) {
        toast.error(translateText("请先完成人机验证"));
        return;
      }
      loginMutation.mutate({
        username: username.trim(),
        password,
        ...(captchaProvider === "image" ? { captchaId: captchaChallenge!.captchaId, captchaAnswer: captchaAnswer.trim() } : { capToken: captchaAnswer.trim() }),
        mobile: mobileAuth.isNative,
      });
    } else {
      loginMutation.mutate({
        username: username.trim(),
        password,
        mobile: mobileAuth.isNative,
      });
    }
  };

  const handleRegister = (e: React.FormEvent) => {
    e.preventDefault();
    if (mobileAuth.isNative && !mobileAuth.hasPanelUrl()) {
      toast.error(translateText("请先点击右上角设置按钮添加服务器地址"));
      return;
    }
    if (!registrationEnabled) {
      toast.info(REGISTRATION_CLOSED_MESSAGE);
      setMode("login");
      return;
    }
    if (!username.trim() || !password.trim()) {
      toast.error(translateText("请输入用户名和密码"));
      return;
    }
    if (password !== confirmPassword) {
      toast.error(translateText("两次输入的密码不一致"));
      return;
    }
    if (password.length < 6) {
      toast.error(translateText("密码至少6个字符"));
      return;
    }
    if (!isEmail(username)) {
      toast.error(translateText("注册用户名必须是邮箱格式"));
      return;
    }
    if (emailConfig?.verifyRegistration) {
      if (!email.trim()) {
        toast.error(translateText("请填写邮箱地址"));
        return;
      }
      if (!emailCode.trim()) {
        toast.error(translateText("请输入邮箱验证码"));
        return;
      }
    }
    if (registrationCaptchaEnabled && (!captchaAnswer.trim() || (captchaProvider === "image" && (!captchaChallenge || captchaChallenge.purpose !== "register" || captchaChallenge.expiresAt <= Date.now())))) {
      toast.error(translateText("请先完成人机验证"));
      return;
    }
    if (name.trim().length > DISPLAY_NAME_MAX_LENGTH) {
      toast.error(translateText("显示名称最多 {0} 个字符", [DISPLAY_NAME_MAX_LENGTH]));
      return;
    }
    registerMutation.mutate({
      referralCode: /^[a-zA-Z0-9]{6,32}$/.test(referralCode.trim()) ? referralCode.trim() : undefined,
      username: username.trim(),
      password,
      name: name.trim() || undefined,
      email: email.trim() || undefined,
      emailCode: emailCode.trim() || undefined,
      ...(registrationCaptchaEnabled ? captchaProvider === "image"
        ? { captchaId: captchaChallenge!.captchaId, captchaAnswer: captchaAnswer.trim() }
        : { capToken: captchaAnswer.trim() } : {}),
    });
  };

  const toggleTheme = () => {
    setTheme(resolvedTheme === "dark" ? "light" : "dark");
  };

  const savePanelUrl = () => {
    const normalized = mobileAuth.normalizePanelUrl(panelUrlDraft);
    if (!mobileAuth.isValidPanelUrl(normalized)) {
      toast.error(translateText("请输入完整面板地址，例如 https://panel.example.com"));
      return;
    }
    mobileAuth.setPanelUrl(normalized);
    setPanelUrlDraft(normalized);
    setShowPanelSettings(false);
    setCaptchaAnswer("");
    void utils.invalidate();
    toast.success(translateText("面板地址已保存"));
  };

  const handleMobileTelegramLogin = () => {
    if (mobileAuth.isNative && !mobileAuth.hasPanelUrl()) {
      toast.error(translateText("请先点击右上角设置按钮添加服务器地址"));
      setShowPanelSettings(true);
      return;
    }
    startMobileTelegramLoginMutation.mutate();
  };

  const cancelTwoFactorLogin = () => {
    setTwoFactorChallenge(null);
    setTwoFactorCode("");
    setPassword("");
  };

  const isPending = loginMutation.isPending || registerMutation.isPending || telegramWebAppLoginMutation.isPending || discordLoginMutation.isPending;
  const isTwoFactorPending = verifyTwoFactorLoginMutation.isPending;
  const isTelegramPending = telegramLoginMutation.isPending || telegramWebAppLoginMutation.isPending;
  const isMobileTelegramWaiting = startMobileTelegramLoginMutation.isPending || !!mobileTelegramLogin;
  const showTelegramLoginSlot = mode === "login" && hasMobilePanelUrl && publicInfo?.telegramLoginEnabled === true && !getTelegramWebAppInitData();
  const captchaCooldownSeconds = Math.max(0, Math.ceil((captchaCooldownUntil - Date.now()) / 1000));
  const activeCaptchaImage = captchaChallenge?.purpose === captchaPurpose ? captchaChallenge.imageDataUrl : undefined;
  const captchaRefreshTitle = captchaCooldownSeconds > 0
    ? translateText("{0} 秒后可刷新", [captchaCooldownSeconds])
    : translateText("刷新验证码");

  return (
    <>
      <PasswordRecoveryDialog open={passwordRecoveryOpen} onOpenChange={setPasswordRecoveryOpen} defaultIdentifier={username} onPasswordReset={() => { setPassword(""); setConfirmPassword(""); mobileAuth.setCredentials(username, ""); mobileAuth.clear(); }} />
      <LoginLayout
        siteTitle={siteTitle}
        logo={publicInfo?.siteLogoDataUrl}
        version={publicInfo?.version}
        mode={mode}
        subtitle={isTelegramPending ? translateText("正在通过 Telegram 登录") : mode === "login" ? translateText("登录账号以继续") : translateText("使用邮箱创建账户")}
        toolbar={<>
        <LanguageSelector compact />
        {mobileAuth.isNative && (
          <button
            onClick={() => {
              setPanelUrlDraft(mobileAuth.getPanelUrl());
              setShowPanelSettings(true);
            }}
            className="flex h-9 w-9 items-center justify-center rounded-lg bg-background/80 text-foreground shadow-sm ring-1 ring-border/60 transition-colors hover:bg-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            aria-label={translateText("设置面板地址")}
            title={translateText("设置面板地址")}
          >
            <SettingsIcon className={mobileAuth.hasPanelUrl() ? "h-5 w-5 text-muted-foreground" : "h-5 w-5 text-amber-500"} />
          </button>
        )}
        <button
          onClick={toggleTheme}
          className="flex h-9 w-9 items-center justify-center rounded-lg bg-background/80 text-foreground shadow-sm ring-1 ring-border/60 transition-colors hover:bg-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          aria-label={translateText("切换主题")}
          title={resolvedTheme === "dark" ? translateText("切换到白天模式") : translateText("切换到黑夜模式")}
        >
          {resolvedTheme === "dark" ? (
            <Sun className="h-5 w-5 text-muted-foreground" />
          ) : (
            <Moon className="h-5 w-5 text-muted-foreground" />
          )}
        </button>
        </>}
      >
          <AnimatePresence mode="popLayout" initial={false}>
          <motion.div
            key={mode}
            className="auth-mode-panel"
            {...loginContentMotion(!!reduceMotion)}
          >
          {isTelegramPending ? (
            <div className="flex flex-col items-center justify-center gap-3 py-8 text-sm text-muted-foreground">
              <Loader2 className="h-6 w-6 animate-spin text-primary" />
              <span>{telegramWebAppLoginMutation.isPending ? translateText("正在验证 Telegram 登录...") : translateText("正在验证一次性登录码...")}</span>
            </div>
          ) : mode === "login" ? (
            <form onSubmit={handleLogin} className="space-y-4">
              {mobileAuth.isNative && !hasMobilePanelUrl && (
                <button
                  type="button"
                  onClick={() => setShowPanelSettings(true)}
                  className="w-full rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-left text-sm text-amber-700 transition-colors hover:bg-amber-500/15 dark:text-amber-300"
                >{translateText("未添加服务器地址，请点击右上角设置按钮添加")}</button>
              )}
              <div className="space-y-2">
                <Label htmlFor="username">{themeCopy(themeLogin?.usernameLabel, translateText("用户名或邮箱"))}</Label>
                <Input
                  id="username"
                  type="text"
                  placeholder={themeCopy(themeLogin?.usernamePlaceholder, translateText("请输入用户名或邮箱"))}
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  autoComplete="username"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  autoFocus={!mobileAuth.isNative || hasMobilePanelUrl}
                  disabled={isPending}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="password">{themeCopy(themeLogin?.passwordLabel, translateText("密码"))}</Label>
                <div className="relative">
                  <Input
                    id="password"
                    type={showPassword ? "text" : "password"}
                    placeholder={themeCopy(themeLogin?.passwordPlaceholder, translateText("请输入密码"))}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    autoComplete="current-password"
                    disabled={isPending}
                    className="pr-10"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword(!showPassword)}
                    className="auth-password-toggle"
                    aria-label={translateText(showPassword ? "隐藏密码" : "显示密码")}
                    aria-pressed={showPassword}
                    disabled={isPending}
                  >
                    {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </div>
              {loginCaptchaRequired && (
                captchaProvider === "cap" ? <CapVerificationField key={panelCaptchaUrl} purpose="login" disabled={isPending} resetKey={captchaResetKey} onToken={setCaptchaAnswer} onError={handleCapError} /> :
                <ImageCaptchaField
                  id="captcha"
                  value={captchaAnswer}
                  imageDataUrl={activeCaptchaImage}
                  loading={createCaptchaMutation.isPending}
                  refreshDisabled={createCaptchaMutation.isPending || captchaCooldownSeconds > 0}
                  refreshTitle={captchaRefreshTitle}
                  disabled={isPending}
                  onChange={setCaptchaAnswer}
                  onRefresh={() => requestCaptcha("login")}
                />
              )}

              <Button
                type="submit"
                className="auth-login-submit w-full"
                size="lg"
                disabled={isPending}
              >
                {loginMutation.isPending ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />{translateText("登录中...")}</>
                ) : (
                  <>
                    <LogIn className="mr-2 h-4 w-4" />{themeCopy(themeLogin?.loginButton, translateText("登录"))}</>
                )}
              </Button>

              <GoogleLoginButton disabled={isPending} />
              <div className="text-center">
                <button type="button" className="auth-login-switch-link" disabled={isPending || !hasMobilePanelUrl} onClick={() => setPasswordRecoveryOpen(true)}>{translateText("忘记密码？")}</button>
              </div>
              {mode === "login" && discordLoginStatus?.enabled && discordLoginStatus.botId && (
                <div className="space-y-2 rounded-lg border p-3 text-center"><p className="text-sm">{translateText("Discord 快捷登录")}</p><p className="text-xs text-muted-foreground">{translateText("在已绑定的机器人私聊中发送 /login，打开一次性登录链接。")}</p><Button variant="outline" asChild><a href={`https://discord.com/users/${discordLoginStatus.botId}`} target="_blank" rel="noopener noreferrer">{translateText("打开 Discord")}</a></Button></div>
              )}
              {showTelegramLoginSlot && !discordLoginStatus?.enabled && (
                <div className="auth-telegram-slot space-y-3">
                  <div className="relative flex items-center justify-center">
                    <div className="absolute inset-x-0 top-1/2 h-px bg-border" />
                    <span className="relative bg-card px-3 text-xs text-muted-foreground">{translateText("或")}</span>
                  </div>
                  <div className="rounded-xl border border-border/50 bg-muted/20 p-3 transition-colors">
                    <div className="mb-3 flex items-center justify-center gap-2 text-sm font-medium">
                      <Send className="h-4 w-4 text-primary" />{translateText("Telegram 快捷登录")}</div>
                    <div className="space-y-2">
                      <Button
                        type="button"
                        variant="outline"
                        className="w-full gap-2"
                        onClick={handleMobileTelegramLogin}
                        disabled={!hasMobilePanelUrl || isMobileTelegramWaiting}
                      >
                        {isMobileTelegramWaiting ? (
                          <>
                            <Loader2 className="h-4 w-4 animate-spin" />{translateText("等待 Telegram 确认")}</>
                        ) : (
                          <>
                            <Send className="h-4 w-4" />{translateText("打开 Telegram 登录")}</>
                        )}
                      </Button>
                      {mobileTelegramLogin ? (
                        <div className="space-y-2">
                          <p className="text-center text-xs leading-5 text-muted-foreground">{translateText("请在 Telegram 中确认登录。")}</p>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="w-full text-xs"
                            onClick={() => setMobileTelegramLogin(null)}
                          >{translateText("取消本次登录")}</Button>
                        </div>
                      ) : (
                        <p className="text-center text-xs leading-5 text-muted-foreground">{translateText("已绑定账户可用，点击后再连接后端校验。")}</p>
                      )}
                    </div>
                  </div>
                </div>
              )}

              <div className="text-center">
                <button type="button" className="auth-login-switch-link" disabled={isPending || isTelegramPending}
                  onClick={() => {
                    if (!registrationEnabled) { toast.info(REGISTRATION_CLOSED_MESSAGE); return; }
                    setMode("register");
                    setCaptchaAnswer("");
                  }}>{themeCopy(themeLogin?.registerLink, translateText("没有账号？点击注册"))}</button>
              </div>
            </form>
          ) : (
            <form onSubmit={handleRegister} className="space-y-4">
              <GoogleLoginButton disabled={isPending} />
              {mobileAuth.isNative && !hasMobilePanelUrl && (
                <button
                  type="button"
                  onClick={() => setShowPanelSettings(true)}
                  className="w-full rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-left text-sm text-amber-700 transition-colors hover:bg-amber-500/15 dark:text-amber-300"
                >{translateText("未添加服务器地址，请点击右上角设置按钮添加")}</button>
              )}
              <div className="space-y-2">
                <Label htmlFor="reg-username">{themeCopy(themeLogin?.usernameLabel, translateText("用户名"))}</Label>
                <Input
                  id="reg-username"
                  type="text"
                  placeholder={themeCopy(mode === "register" ? themeLogin?.registerUsernamePlaceholder : themeLogin?.usernamePlaceholder, translateText("请输入邮箱作为用户名"))}
                  value={username}
                  onChange={(e) => {
                    setUsername(e.target.value);
                    if (!email || email === username) setEmail(e.target.value);
                  }}
                  autoComplete="username"
                  autoFocus
                  disabled={isPending || !hasMobilePanelUrl}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="reg-name">{themeCopy(themeLogin?.nicknameLabel, translateText("昵称（选填）"))}</Label>
                <Input
                  id="reg-name"
                  type="text"
                  placeholder={themeCopy(themeLogin?.nicknamePlaceholder, translateText("显示名称"))}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  maxLength={DISPLAY_NAME_MAX_LENGTH}
                  disabled={isPending}
                />
              </div>
              {referralStatus.data?.enabled && <div className="space-y-2"><Label htmlFor="reg-referral">{translateText("邀请码（选填）")}</Label><Input id="reg-referral" value={referralCode} maxLength={32} autoComplete="off" disabled={isPending} onChange={e => { setReferralCode(e.target.value); clearAffiliateReferral(); captureAffiliateReferral(`ref=${encodeURIComponent(e.target.value.trim())}`); }} /></div>}
              {emailConfig?.verifyRegistration && (
                <div className="space-y-2">
                  <Label htmlFor="reg-email">{themeCopy(themeLogin?.emailLabel, translateText("邮箱"))}</Label>
                  <div className="flex gap-2">
                    <Input
                      id="reg-email"
                      type="email"
                      placeholder={themeCopy(themeLogin?.emailPlaceholder, translateText("用于接收验证码"))}
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      disabled={isPending}
                    />
                    <Button
                      type="button"
                      variant="outline"
                      disabled={!hasMobilePanelUrl || !email.trim() || sendEmailCodeMutation.isPending}
                      onClick={() => sendEmailCodeMutation.mutate({ email: email.trim() })}
                    >
                      {sendEmailCodeMutation.isPending ? translateText("发送中") : translateText("发送验证码")}
                    </Button>
                  </div>
                  <Input
                    type="text"
                    inputMode="numeric"
                    placeholder={translateText("请输入邮箱验证码")}
                    value={emailCode}
                    onChange={(e) => setEmailCode(e.target.value)}
                    disabled={isPending}
                  />
                </div>
              )}
              <div className="space-y-2">
                <Label htmlFor="reg-password">{themeCopy(themeLogin?.passwordLabel, translateText("密码"))}</Label>
                <div className="relative">
                  <Input
                    id="reg-password"
                    type={showPassword ? "text" : "password"}
                    placeholder={themeCopy(themeLogin?.registerPasswordPlaceholder, translateText("至少6个字符"))}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    autoComplete="new-password"
                    disabled={isPending}
                    className="pr-10"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword(!showPassword)}
                    className="auth-password-toggle"
                    aria-label={translateText(showPassword ? "隐藏密码" : "显示密码")}
                    aria-pressed={showPassword}
                    disabled={isPending}
                  >
                    {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </div>
              <div className="space-y-2">
                <Label htmlFor="reg-confirm">{themeCopy(themeLogin?.confirmPasswordLabel, translateText("确认密码"))}</Label>
                <Input
                  id="reg-confirm"
                  type="password"
                  placeholder={themeCopy(themeLogin?.confirmPasswordPlaceholder, translateText("再次输入密码"))}
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  autoComplete="new-password"
                  disabled={isPending}
                />
              </div>

              {registrationCaptchaEnabled && (captchaProvider === "cap"
                ? <CapVerificationField key={panelCaptchaUrl} purpose="register" disabled={isPending || !hasMobilePanelUrl} resetKey={captchaResetKey} onToken={setCaptchaAnswer} onError={handleCapError} />
                : <ImageCaptchaField
                id="reg-captcha"
                value={captchaAnswer}
                imageDataUrl={activeCaptchaImage}
                loading={createCaptchaMutation.isPending}
                refreshDisabled={createCaptchaMutation.isPending || captchaCooldownSeconds > 0}
                refreshTitle={captchaRefreshTitle}
                disabled={isPending || !hasMobilePanelUrl}
                onChange={setCaptchaAnswer}
                onRefresh={() => requestCaptcha("register")}
              />)}

              <Button
                type="submit"
                className="auth-login-submit w-full"
                size="lg"
                disabled={isPending}
              >
                {registerMutation.isPending ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />{translateText("注册中...")}</>
                ) : (
                  <>
                    <UserPlus className="mr-2 h-4 w-4" />{themeCopy(themeLogin?.registerButton, translateText("注册"))}</>
                )}
              </Button>

              <div className="text-center">
                <button type="button" className="auth-login-switch-link" disabled={isPending}
                  onClick={() => { setMode("login"); setCaptchaAnswer(""); }}>
                  {themeCopy(themeLogin?.loginLink, translateText("已有账号？返回登录"))}
                </button>
              </div>
              <p className="text-xs text-muted-foreground text-center">{themeCopy(themeLogin?.registrationNote, translateText("注册后默认开启转发权限，可用资源以实际授权为准。"))}</p>
            </form>
          )}
          </motion.div>
          </AnimatePresence>
      </LoginLayout>

      {mobileAuth.isNative && (
        <Dialog open={showPanelSettings} onOpenChange={setShowPanelSettings}>
          <DialogContent className="w-[calc(100vw-2rem)] max-w-sm">
            <DialogTitle>{translateText("面板地址")}</DialogTitle>
            <DialogDescription>{translateText("APP 将连接这个面板地址。")}</DialogDescription>
            <div className="space-y-2">
              <Label htmlFor="mobile-panel-url">{translateText("服务器地址")}</Label>
              <Input
                id="mobile-panel-url"
                type="url"
                placeholder="https://panel.example.com"
                value={panelUrlDraft}
                onChange={(e) => setPanelUrlDraft(e.target.value)}
                autoComplete="url"
                autoFocus
              />
            </div>
            <DialogFooter className="gap-2">
              <Button className="w-full sm:w-auto" variant="outline" onClick={() => setShowPanelSettings(false)}>{translateText("取消")}</Button>
              <Button className="w-full sm:w-auto" onClick={savePanelUrl}>{translateText("保存")}</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}

      <Dialog
        open={!!twoFactorChallenge}
        onOpenChange={(open) => {
          if (!open && !isTwoFactorPending) cancelTwoFactorLogin();
        }}
      >
        <DialogContent className="w-[calc(100vw-2rem)] max-w-sm">
          <DialogTitle>{translateText("双重验证")}</DialogTitle>
          <DialogDescription>{translateText("请输入 2FA 软件中当前显示的动态验证码。")}</DialogDescription>
          <form onSubmit={handleVerifyTwoFactorLogin} className="space-y-4">
            <div className="rounded-lg border border-border/50 bg-muted/20 p-3 text-sm">
              <p className="font-medium">{twoFactorChallenge?.username}</p>
            </div>
            <div className="space-y-2">
              <Label htmlFor="two-factor-code">{translateText("动态验证码")}</Label>
              <Input
                id="two-factor-code"
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                maxLength={6}
                placeholder={translateText("请输入 6 位验证码")}
                value={twoFactorCode}
                onChange={(e) => setTwoFactorCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
                autoComplete="one-time-code"
                autoFocus
                disabled={isTwoFactorPending}
              />
            </div>
            <DialogFooter className="gap-2">
              <Button type="button" variant="outline" className="w-full sm:w-auto" onClick={cancelTwoFactorLogin} disabled={isTwoFactorPending}>{translateText("返回")}</Button>
              <Button type="submit" className="w-full sm:w-auto" disabled={isTwoFactorPending || twoFactorCode.length < 6}>
                {isTwoFactorPending ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />{translateText("验证中...")}</>
                ) : (
                  <>
                    <LogIn className="mr-2 h-4 w-4" />{translateText("验证并登录")}</>
                )}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}

