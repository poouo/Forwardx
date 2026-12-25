import crypto from "crypto";
import { DEFAULT_PLAN_ORDER_TIMEOUT_MINUTES, MAX_PLAN_PURCHASE_QUANTITY, planCyclePurchaseTotals } from "../shared/planPurchase";
import { PAYMENT_TYPES, PAYPAL_CURRENCIES, paymentMethodSupportsCurrency, type PaymentType } from "../shared/paymentMethods";
import { accrueAffiliateCommission } from "./repositories/affiliateRepository";
import express from "express";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { adminProcedure, protectedProcedure, router } from "./_core/trpc";
import { appendPanelLog } from "./_core/panelLogger";
import { getConfiguredPanelUrl, resolvePanelUrl } from "./agentPanelUrl";
import * as db from "./db";
import { withKeyedTaskLock, withTrafficBillingUserLock } from "./keyedTaskLock";
import { importPaymentPrivateKey, importPaymentPublicKey, PaymentConfigurationError, paymentOrderFailureMessage } from "./paymentCrypto";
import { alipayTimestamp, fetchPaymentText, normalizePaymentLink, verifyAlipayResponse } from "./paymentProtocol";
import { mapWithConcurrency } from "./asyncPool";
import { createPayPalClient, paypalWebhookEvent, type PayPalConfig, type PayPalOrder } from "./paypal";
import {
  createGmPayOrder,
  getGmPayGatewayInfo,
  GM_PAY_NETWORKS,
  GM_PAY_SIGNATURE_ALGORITHMS,
  normalizeGmPayBase,
  verifyGmPaySignature,
  type GmPayNetwork,
  type GmPaySignatureAlgorithm,
} from "./gmPay";
import {
  appendWxpayH5Redirect,
  buildPaymentFrontendReturnUrl,
  buildPaymentProviderReturnUrl,
  buildPaymentWebhookUrl,
  DEFAULT_PAYMENT_RETURN_PATH,
  firstStringValue,
  isPaymentReturnPath,
  normalizePaymentReturnPath,
  PAYMENT_RETURN_PATHS,
  queryToStringRecord,
  type PaymentProvider,
  type PaymentReturnPath,
} from "./paymentUrls";

const PAYMENT_CONFIG_KEY = "paymentConfig";

type EasyPayConfig = {
  enabled: boolean;
  apiBase: string;
  pid: string;
  pkey: string;
  mode: "redirect" | "api";
  cidAlipay: string;
  cidWxpay: string;
};

type StripeConfig = {
  enabled: boolean;
  secretKey: string;
  publishableKey: string;
  webhookSecret: string;
  currency: string;
};

type GmPayConfig = {
  enabled: boolean;
  apiBase: string;
  pid: string;
  secretKey: string;
  network: GmPayNetwork;
  networks: GmPayNetwork[];
  signatureAlgorithm: GmPaySignatureAlgorithm;
};

type AlipayConfig = {
  enabled: boolean;
  appId: string;
  privateKey: string;
  publicKey: string;
  gateway: string;
  mode: "precreate" | "page" | "wap";
};

type WxpayConfig = {
  enabled: boolean;
  appId: string;
  mchId: string;
  privateKey: string;
  apiV3Key: string;
  certSerial: string;
  publicKey: string;
  publicKeyId: string;
  mode: "native" | "h5" | "jsapi";
  h5AppName: string;
  h5AppUrl: string;
};

type PaymentFeeConfig = {
  enabled: boolean;
  rateBps: number;
  fixedCents: number;
};

type PaymentConfig = {
  enabled: boolean;
  productName: string;
  minAmount: number;
  maxAmount: number;
  orderTimeoutMinutes: number;
  maxPendingOrders: number;
  routes: {
    alipay: "easypay" | "alipay";
    wxpay: "easypay" | "wxpay";
  };
  easypay: EasyPayConfig;
  alipay: AlipayConfig;
  wxpay: WxpayConfig;
  stripe: StripeConfig;
  paypal: PayPalConfig;
  gmpay: GmPayConfig;
  fees: Record<PaymentType, PaymentFeeConfig>;
};

const defaultPaymentFee: PaymentFeeConfig = { enabled: false, rateBps: 0, fixedCents: 0 };

const defaultPaymentConfig: PaymentConfig = {
  enabled: false,
  productName: "ForwardX 充值",
  minAmount: 1,
  maxAmount: 0,
  orderTimeoutMinutes: 30,
  maxPendingOrders: 3,
  routes: {
    alipay: "easypay",
    wxpay: "easypay",
  },
  easypay: {
    enabled: false,
    apiBase: "",
    pid: "",
    pkey: "",
    mode: "redirect",
    cidAlipay: "",
    cidWxpay: "",
  },
  alipay: {
    enabled: false,
    appId: "",
    privateKey: "",
    publicKey: "",
    gateway: "https://openapi.alipay.com/gateway.do",
    mode: "precreate",
  },
  wxpay: {
    enabled: false,
    appId: "",
    mchId: "",
    privateKey: "",
    apiV3Key: "",
    certSerial: "",
    publicKey: "",
    publicKeyId: "",
    mode: "native",
    h5AppName: "",
    h5AppUrl: "",
  },
  stripe: {
    enabled: false,
    secretKey: "",
    publishableKey: "",
    webhookSecret: "",
    currency: "cny",
  },
  paypal: {
    enabled: false,
    environment: "sandbox",
    clientId: "",
    clientSecret: "",
    webhookId: "",
    currency: "USD",
    cnyPerUnit: 0,
  },
  gmpay: {
    enabled: false,
    apiBase: "",
    pid: "",
    secretKey: "",
    network: "tron",
    networks: ["tron"],
    signatureAlgorithm: "md5",
  },
  fees: {
    alipay: { ...defaultPaymentFee },
    wxpay: { ...defaultPaymentFee },
    stripe: { ...defaultPaymentFee },
    paypal: { ...defaultPaymentFee },
    usdt: { ...defaultPaymentFee },
  },
};

const paymentConfigInput = z.object({
  enabled: z.boolean(),
  productName: z.string().trim().min(1).max(80),
  minAmount: z.number().min(0).max(1_000_000),
  maxAmount: z.number().min(0).max(1_000_000),
  orderTimeoutMinutes: z.number().int().min(1).max(1440),
  maxPendingOrders: z.number().int().min(0).max(100),
  routes: z.object({
    alipay: z.enum(["easypay", "alipay"]),
    wxpay: z.enum(["easypay", "wxpay"]),
  }),
  easypay: z.object({
    enabled: z.boolean(),
    apiBase: z.string().trim().max(256),
    pid: z.string().trim().max(128),
    pkey: z.string().max(256).optional(),
    mode: z.enum(["redirect", "api"]),
    cidAlipay: z.string().trim().max(128),
    cidWxpay: z.string().trim().max(128),
  }),
  alipay: z.object({
    enabled: z.boolean(),
    appId: z.string().trim().max(128),
    privateKey: z.string().max(8192).optional(),
    publicKey: z.string().max(8192).optional(),
    gateway: z.string().trim().max(256),
    mode: z.enum(["precreate", "page", "wap"]),
  }),
  wxpay: z.object({
    enabled: z.boolean(),
    appId: z.string().trim().max(128),
    mchId: z.string().trim().max(64),
    privateKey: z.string().max(8192).optional(),
    apiV3Key: z.string().max(128).optional(),
    certSerial: z.string().trim().max(128),
    publicKey: z.string().max(8192).optional(),
    publicKeyId: z.string().trim().max(128),
    mode: z.enum(["native", "h5", "jsapi"]),
    h5AppName: z.string().trim().max(80),
    h5AppUrl: z.string().trim().max(256),
  }),
  stripe: z.object({
    enabled: z.boolean(),
    secretKey: z.string().max(256).optional(),
    publishableKey: z.string().trim().max(256),
    webhookSecret: z.string().max(256).optional(),
    currency: z.string().trim().min(3).max(8),
  }),
  paypal: z.object({
    enabled: z.boolean(),
    environment: z.enum(["sandbox", "live"]),
    clientId: z.string().trim().max(256),
    clientSecret: z.string().max(256).optional(),
    webhookId: z.string().trim().max(128),
    currency: z.enum(PAYPAL_CURRENCIES),
    cnyPerUnit: z.number().min(0).max(1_000_000),
  }).optional(),
  gmpay: z.object({
    enabled: z.boolean(),
    apiBase: z.string().trim().max(512),
    pid: z.string().trim().max(128),
    secretKey: z.string().max(256).optional(),
    network: z.enum(GM_PAY_NETWORKS).optional(),
    networks: z.array(z.enum(GM_PAY_NETWORKS)).min(1).max(GM_PAY_NETWORKS.length).optional(),
    signatureAlgorithm: z.enum(GM_PAY_SIGNATURE_ALGORITHMS).optional(),
  }).optional(),
  fees: z.object({
    alipay: z.object({ enabled: z.boolean(), rateBps: z.number().int().min(0).max(10000), fixedCents: z.number().int().min(0).max(1_000_000) }),
    wxpay: z.object({ enabled: z.boolean(), rateBps: z.number().int().min(0).max(10000), fixedCents: z.number().int().min(0).max(1_000_000) }),
    stripe: z.object({ enabled: z.boolean(), rateBps: z.number().int().min(0).max(10000), fixedCents: z.number().int().min(0).max(1_000_000) }),
    paypal: z.object({ enabled: z.boolean(), rateBps: z.number().int().min(0).max(10000), fixedCents: z.number().int().min(0).max(1_000_000) }).optional(),
    usdt: z.object({ enabled: z.boolean(), rateBps: z.number().int().min(0).max(10000), fixedCents: z.number().int().min(0).max(1_000_000) }),
  }).optional(),
});

const createOrderInput = z.object({
  amount: z.number().min(0.01).max(1_000_000),
  paymentType: z.enum(PAYMENT_TYPES),
  usdtNetwork: z.enum(GM_PAY_NETWORKS).optional(),
  planId: z.number().int().positive().optional(),
  subscriptionId: z.number().int().positive().optional(),
  quantity: z.number().int().min(1).max(MAX_PLAN_PURCHASE_QUANTITY).default(1),
  billingCycleDays: z.number().int().min(0).optional(),
  discountCode: z.string().trim().max(64).optional(),
  orderType: z.enum(["balance", "test"]).optional(),
  returnPath: z.enum(PAYMENT_RETURN_PATHS).optional(),
});

function mergeConfig(raw: any): PaymentConfig {
  // Older installations stored only gmpay.network. Treat it as a one-item list
  // so existing configurations continue to work without a migration step.
  const configuredNetworks = Array.isArray(raw?.gmpay?.networks)
    ? raw.gmpay.networks.filter((value: unknown): value is GmPayNetwork => (GM_PAY_NETWORKS as readonly string[]).includes(String(value)))
    : raw?.gmpay?.network && (GM_PAY_NETWORKS as readonly string[]).includes(String(raw.gmpay.network))
      ? [raw.gmpay.network as GmPayNetwork]
      : defaultPaymentConfig.gmpay.networks;
  const uniqueNetworks = Array.from(new Set(configuredNetworks)) as GmPayNetwork[];
  const networks = uniqueNetworks.length > 0 ? uniqueNetworks : [...defaultPaymentConfig.gmpay.networks];
  return {
    ...defaultPaymentConfig,
    ...(raw || {}),
    routes: { ...defaultPaymentConfig.routes, ...(raw?.routes || {}) },
    easypay: { ...defaultPaymentConfig.easypay, ...(raw?.easypay || {}) },
    alipay: { ...defaultPaymentConfig.alipay, ...(raw?.alipay || {}) },
    wxpay: { ...defaultPaymentConfig.wxpay, ...(raw?.wxpay || {}) },
    stripe: { ...defaultPaymentConfig.stripe, ...(raw?.stripe || {}) },
    paypal: { ...defaultPaymentConfig.paypal, ...(raw?.paypal || {}) },
    gmpay: {
      ...defaultPaymentConfig.gmpay,
      ...(raw?.gmpay || {}),
      networks,
      network: raw?.gmpay?.network && networks.includes(raw.gmpay.network) ? raw.gmpay.network : networks[0],
    },
    fees: {
      ...defaultPaymentConfig.fees,
      ...(raw?.fees || {}),
      alipay: { ...defaultPaymentConfig.fees.alipay, ...(raw?.fees?.alipay || {}) },
      wxpay: { ...defaultPaymentConfig.fees.wxpay, ...(raw?.fees?.wxpay || {}) },
      stripe: { ...defaultPaymentConfig.fees.stripe, ...(raw?.fees?.stripe || {}) },
      paypal: { ...defaultPaymentConfig.fees.paypal, ...(raw?.fees?.paypal || {}) },
      usdt: { ...defaultPaymentConfig.fees.usdt, ...(raw?.fees?.usdt || {}) },
    },
  };
}

function resolvePaymentProvider(config: PaymentConfig, paymentType: PaymentType): PaymentProvider {
  if (paymentType === "alipay" || paymentType === "wxpay") return config.routes[paymentType];
  return paymentType === "usdt" ? "gmpay" : paymentType;
}

function paymentFeeQuote(config: PaymentConfig, paymentType: PaymentType, amountCents: number, sourceCurrency: string) {
  const provider = resolvePaymentProvider(config, paymentType);
  let currency = sourceCurrency.toUpperCase();
  let baseAmountCents = Math.max(0, Math.round(amountCents));
  if (provider === "stripe") {
    baseAmountCents = normalizedStripeOrderAmountCents(baseAmountCents, config.stripe.currency);
  } else if (provider === "paypal") {
    const paypalCurrency = config.paypal.currency;
    if (!paymentMethodSupportsCurrency({ value: "paypal", currency: paypalCurrency }, currency)) {
      throw new PaymentConfigurationError("该套餐币种不支持使用当前 PayPal 收款配置");
    }
    if (currency !== paypalCurrency) {
      const rateMillionths = Math.round(config.paypal.cnyPerUnit * 1_000_000);
      if (rateMillionths <= 0) throw new PaymentConfigurationError("使用外币收款前请设置 PayPal 人民币换算汇率");
      baseAmountCents = Math.ceil(baseAmountCents * 1_000_000 / rateMillionths);
    }
    currency = paypalCurrency;
  }
  const feeConfig = config.fees[paymentType];
  const feeCents = config.enabled && feeConfig.enabled
    ? Math.ceil(baseAmountCents * feeConfig.rateBps / 10000) + feeConfig.fixedCents
    : 0;
  return {
    enabled: config.enabled && feeConfig.enabled,
    rateBps: feeConfig.rateBps,
    fixedCents: feeConfig.fixedCents,
    ...(provider === "paypal" ? { currency } : {}),
    baseAmountCents,
    feeCents,
    totalAmountCents: baseAmountCents + feeCents,
  };
}

function sanitizeConfig(config: PaymentConfig) {
  return {
    ...config,
    easypay: {
      ...config.easypay,
      pkey: "",
      hasPkey: !!config.easypay.pkey,
    },
    alipay: {
      ...config.alipay,
      privateKey: "",
      publicKey: "",
      hasPrivateKey: !!config.alipay.privateKey,
      hasPublicKey: !!config.alipay.publicKey,
    },
    wxpay: {
      ...config.wxpay,
      privateKey: "",
      apiV3Key: "",
      publicKey: "",
      hasPrivateKey: !!config.wxpay.privateKey,
      hasApiV3Key: !!config.wxpay.apiV3Key,
      hasPublicKey: !!config.wxpay.publicKey,
    },
    stripe: {
      ...config.stripe,
      secretKey: "",
      webhookSecret: "",
      hasSecretKey: !!config.stripe.secretKey,
      hasWebhookSecret: !!config.stripe.webhookSecret,
    },
    paypal: { ...config.paypal, clientSecret: "", hasClientSecret: !!config.paypal.clientSecret },
    gmpay: {
      ...config.gmpay,
      networks: [...config.gmpay.networks],
      secretKey: "",
      hasSecretKey: !!config.gmpay.secretKey,
    },
  };
}

export async function getPaymentConfig(): Promise<PaymentConfig> {
  const raw = await db.getSetting(PAYMENT_CONFIG_KEY);
  if (!raw) return defaultPaymentConfig;
  try {
    return mergeConfig(JSON.parse(raw));
  } catch {
    return defaultPaymentConfig;
  }
}

async function savePaymentConfig(config: PaymentConfig) {
  await db.setSetting(PAYMENT_CONFIG_KEY, JSON.stringify(config));
}

function validateProviderConfig(config: PaymentConfig, provider: PaymentProvider, forExistingOrder = false) {
  const fail = (message: string): never => { throw new PaymentConfigurationError(message); };
  if (!forExistingOrder && !config[provider].enabled) fail("支付渠道未启用");
  if (provider === "easypay") {
    if (!config.easypay.apiBase || !config.easypay.pid || !config.easypay.pkey) fail("易支付配置不完整，请填写网关地址、商户 PID 和商户密钥");
  } else if (provider === "alipay") {
    if (!config.alipay.appId || !config.alipay.privateKey || !config.alipay.publicKey) fail("支付宝官方配置不完整，请填写应用 ID、应用私钥和支付宝公钥");
  } else if (provider === "wxpay") {
    const wx = config.wxpay;
    if (!wx.appId || !wx.mchId || !wx.privateKey || (!forExistingOrder && !wx.apiV3Key) || !wx.certSerial || !wx.publicKey || !wx.publicKeyId) {
      fail("微信支付配置不完整，请填写应用 ID、商户号、商户私钥、APIv3 密钥、商户证书序列号、平台公钥和公钥 ID");
    }
    if (!forExistingOrder && Buffer.byteLength(wx.apiV3Key, "utf8") !== 32) fail("微信 APIv3 密钥必须为 32 字节，请检查商户平台配置");
    if (!forExistingOrder && wx.mode === "jsapi") fail("当前不支持微信 JSAPI，请选择 Native 扫码或 H5 支付");
  } else if (provider === "stripe") {
    if (!config.stripe.secretKey || !config.stripe.webhookSecret) fail("Stripe 配置不完整，请填写 Secret Key 和 Webhook Secret");
  } else if (provider === "paypal") {
    const { clientId, clientSecret, webhookId, currency, cnyPerUnit } = config.paypal;
    if (!clientId || !clientSecret || !webhookId) fail("PayPal 配置不完整，请填写 Client ID、Client Secret 和 Webhook ID");
    if (!forExistingOrder && currency !== "CNY" && !(cnyPerUnit >= 0.000001)) {
      fail("使用外币收款前请设置 PayPal 人民币换算汇率");
    }
  } else if (provider === "gmpay") {
    if (!config.gmpay.apiBase || !config.gmpay.pid || !config.gmpay.secretKey) fail("USDT 支付配置不完整");
  }
  if (provider === "easypay" || provider === "alipay" || provider === "gmpay") {
    const address = provider === "alipay" ? config.alipay.gateway : config[provider].apiBase;
    try {
      const url = new URL(address);
      if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error();
    } catch { fail("支付网关地址必须为完整的 HTTP/HTTPS 地址，且不能包含凭据、查询参数或片段"); }
  }
}

function merchantIdentity(config: PaymentConfig, provider: string) {
  if (provider === "alipay") return JSON.stringify({ appId: config.alipay.appId, gateway: config.alipay.gateway });
  if (provider === "wxpay") return JSON.stringify({ appId: config.wxpay.appId, mchId: config.wxpay.mchId });
  if (provider === "easypay") return JSON.stringify({ pid: config.easypay.pid, apiBase: config.easypay.apiBase });
  if (provider === "paypal") return JSON.stringify({ clientId: config.paypal.clientId, environment: config.paypal.environment });
  if (provider === "gmpay") return JSON.stringify({ pid: config.gmpay.pid, apiBase: config.gmpay.apiBase });
  return null;
}

function assertMerchantIdentity(order: any, identity: string | null | undefined) {
  if (order.merchantIdentity && order.merchantIdentity !== identity) throw new Error(`payment merchant changed order=${order.outTradeNo}`);
}

function normalizeEasyPayBase(apiBase: string) {
  return apiBase.trim().replace(/\/(?:submit|mapi|api)\.php$/i, "").replace(/\/+$/, "");
}

function normalizeGateway(url: string, fallback: string) {
  return (url || fallback).trim().replace(/\/+$/, "");
}

function formatMoney(amountCents: number) {
  return (amountCents / 100).toFixed(2);
}

function earlierGatewayExpiry(local: Date | null, gatewayMs: number) {
  const now = Date.now();
  if (!gatewayMs || gatewayMs <= now || gatewayMs > now + 7 * 24 * 60 * 60 * 1000) return undefined;
  const gateway = new Date(gatewayMs);
  return !local || gateway.getTime() < local.getTime() ? gateway : undefined;
}

function parseAmountCents(value: string | number | undefined | null) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100);
}

function easyPaySign(params: Record<string, string>, pkey: string) {
  const raw = Object.keys(params)
    .filter((key) => key !== "sign" && key !== "sign_type" && params[key] !== "")
    .sort()
    .map((key) => `${key}=${params[key]}`)
    .join("&") + pkey;
  return crypto.createHash("md5").update(raw).digest("hex");
}

function createOutTradeNo() {
  const suffix = crypto.randomBytes(4).toString("hex");
  return `FWX${Date.now()}${suffix}`.toUpperCase();
}

function getClientIp(req: express.Request) {
  return (req.ip || req.socket.remoteAddress || "").replace(/^::ffff:/i, "");
}

function rsaSha256Sign(data: string, privateKey: string, provider: "alipay" | "wxpay", output: BufferEncoding = "base64") {
  return crypto.sign("RSA-SHA256", Buffer.from(data), importPaymentPrivateKey(privateKey, provider)).toString(output);
}

function rsaSha256Verify(data: string, signature: string, publicKey: string, input: BufferEncoding = "base64") {
  try {
    return crypto.verify("RSA-SHA256", Buffer.from(data), importPaymentPublicKey(publicKey, "alipay"), Buffer.from(signature, input));
  } catch {
    return false;
  }
}

function stableJson(value: unknown) {
  return JSON.stringify(value);
}

async function createEasyPayOrder(config: PaymentConfig, order: {
  outTradeNo: string;
  subject: string;
  amountCents: number;
  paymentType: "alipay" | "wxpay";
  notifyUrl: string;
  returnUrl: string;
  clientIp: string;
}) {
  const ep = config.easypay;
  const apiBase = normalizeEasyPayBase(ep.apiBase);
  if (!ep.enabled || !apiBase || !ep.pid || !ep.pkey) throw new Error("易支付配置不完整");

  const params: Record<string, string> = {
    pid: ep.pid,
    type: order.paymentType,
    out_trade_no: order.outTradeNo,
    notify_url: order.notifyUrl,
    return_url: order.returnUrl,
    name: order.subject,
    money: formatMoney(order.amountCents),
  };
  const cid = order.paymentType === "alipay" ? ep.cidAlipay : ep.cidWxpay;
  if (cid) params.cid = cid;
  if (ep.mode === "api") params.clientip = order.clientIp || "127.0.0.1";

  params.sign = easyPaySign(params, ep.pkey);
  params.sign_type = "MD5";

  if (ep.mode === "redirect") {
    return {
      tradeNo: null,
      payUrl: `${apiBase}/submit.php?${new URLSearchParams(params).toString()}`,
      qrCode: null,
    };
  }

  const body = new URLSearchParams(params);
  const { response: res, text } = await fetchPaymentText(`${apiBase}/mapi.php`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`易支付返回格式异常：${text.slice(0, 120)}`);
  }
  if (!res.ok || Number(data.code) !== 1) {
    throw new Error(data.msg || data.message || `易支付创建订单失败：${res.status}`);
  }
  return {
    tradeNo: data.trade_no || null,
    payUrl: normalizePaymentLink(data.payurl || data.payurl2 || data.qrcode, apiBase),
    qrCode: normalizePaymentLink(data.qrcode, apiBase),
  };
}

function alipaySign(params: Record<string, string>, privateKey: string) {
  const signContent = Object.keys(params)
    .filter((key) => key !== "sign" && params[key] !== "")
    .sort()
    .map((key) => `${key}=${params[key]}`)
    .join("&");
  return rsaSha256Sign(signContent, privateKey, "alipay");
}

function alipaySignContent(params: Record<string, string>) {
  return Object.keys(params)
    .filter((key) => key !== "sign" && key !== "sign_type" && params[key] !== "")
    .sort()
    .map((key) => `${key}=${params[key]}`)
    .join("&");
}

function normalizeAlipayBaseParams(config: PaymentConfig, method: string, urls: { notifyUrl: string; returnUrl: string }) {
  const alipay = config.alipay;
  return {
    app_id: alipay.appId,
    method,
    charset: "utf-8",
    sign_type: "RSA2",
    timestamp: alipayTimestamp(),
    version: "1.0",
    notify_url: urls.notifyUrl,
    return_url: urls.returnUrl,
  };
}

async function callAlipayGateway(
  config: PaymentConfig,
  method: string,
  bizContent: Record<string, unknown>,
  urls: { notifyUrl: string; returnUrl: string },
) {
  const alipay = config.alipay;
  const gateway = normalizeGateway(alipay.gateway, defaultPaymentConfig.alipay.gateway);
  if ((!alipay.enabled && method !== "alipay.trade.query") || !alipay.appId || !alipay.privateKey || !alipay.publicKey) throw new Error("支付宝官方配置不完整");
  const params: Record<string, string> = {
    ...normalizeAlipayBaseParams(config, method, urls),
    biz_content: stableJson(bizContent),
  };
  params.sign = alipaySign(params, alipay.privateKey);
  const { response: res, text } = await fetchPaymentText(gateway, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded;charset=utf-8" },
    body: new URLSearchParams(params),
  });
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`支付宝返回格式异常：${text.slice(0, 120)}`);
  }
  const responseKey = method.replace(/\./g, "_") + "_response";
  const payload = data?.[responseKey];
  const tradeNotCreated = method === "alipay.trade.query"
    && payload?.code === "40004"
    && payload.sub_code === "ACQ.TRADE_NOT_EXIST";
  if (!res.ok || !payload || (payload.code !== "10000" && !tradeNotCreated)) {
    throw new Error(payload?.sub_msg || payload?.msg || `支付宝请求失败：${res.status}`);
  }
  if (!verifyAlipayResponse(text, responseKey, alipay.publicKey)) throw new Error("支付宝响应签名校验失败");
  return tradeNotCreated ? null : payload;
}

async function createAlipayOrder(config: PaymentConfig, order: {
  outTradeNo: string;
  subject: string;
  amountCents: number;
  notifyUrl: string;
  returnUrl: string;
}) {
  const alipay = config.alipay;
  const gateway = normalizeGateway(alipay.gateway, defaultPaymentConfig.alipay.gateway);
  const amount = formatMoney(order.amountCents);
  if (!alipay.enabled || !alipay.appId || !alipay.privateKey || !alipay.publicKey) throw new Error("支付宝官方配置不完整");
  if (alipay.mode === "page" || alipay.mode === "wap") {
    const method = alipay.mode === "wap" ? "alipay.trade.wap.pay" : "alipay.trade.page.pay";
    const productCode = alipay.mode === "wap" ? "QUICK_WAP_WAY" : "FAST_INSTANT_TRADE_PAY";
    const params: Record<string, string> = {
      ...normalizeAlipayBaseParams(config, method, order),
      biz_content: stableJson({
        out_trade_no: order.outTradeNo,
        total_amount: amount,
        subject: order.subject,
        product_code: productCode,
      }),
    };
    params.sign = alipaySign(params, alipay.privateKey);
    return {
      tradeNo: order.outTradeNo,
      payUrl: `${gateway}?${new URLSearchParams(params).toString()}`,
      qrCode: null,
    };
  }

  const payload = await callAlipayGateway(config, "alipay.trade.precreate", {
    out_trade_no: order.outTradeNo,
    total_amount: amount,
    subject: order.subject,
    product_code: "FACE_TO_FACE_PAYMENT",
  }, order);
  return {
    tradeNo: payload.trade_no || order.outTradeNo,
    payUrl: payload.qr_code || null,
    qrCode: payload.qr_code || null,
  };
}

const zeroDecimalCurrencies = new Set([
  "bif", "clp", "djf", "gnf", "jpy", "kmf", "krw", "mga", "pyg", "rwf", "ugx", "vnd", "vuv", "xaf", "xof", "xpf",
]);

function stripeAmountForCurrency(amountCents: number, currency: string) {
  const normalized = currency.toLowerCase();
  return zeroDecimalCurrencies.has(normalized) ? Math.round(amountCents / 100) : amountCents;
}

function stripeAmountToCents(amount: number, currency: string) {
  const normalized = currency.toLowerCase();
  return zeroDecimalCurrencies.has(normalized) ? Math.round(amount * 100) : Math.round(amount);
}

async function createStripeCheckoutOrder(config: PaymentConfig, order: {
  outTradeNo: string;
  subject: string;
  amountCents: number;
  returnUrl: string;
  cancelUrl: string;
}) {
  const stripe = config.stripe;
  if (!stripe.enabled || !stripe.secretKey) throw new Error("Stripe 配置不完整");
  const currency = stripe.currency.trim().toLowerCase();
  const params = new URLSearchParams();
  params.set("mode", "payment");
  params.set("success_url", order.returnUrl);
  params.set("cancel_url", order.cancelUrl);
  params.set("line_items[0][price_data][currency]", currency);
  params.set("line_items[0][price_data][product_data][name]", order.subject);
  params.set("line_items[0][price_data][unit_amount]", String(stripeAmountForCurrency(order.amountCents, currency)));
  params.set("line_items[0][quantity]", "1");
  params.set("metadata[outTradeNo]", order.outTradeNo);
  params.set("payment_intent_data[metadata][outTradeNo]", order.outTradeNo);

  const { response: res, text } = await fetchPaymentText("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${stripe.secretKey}`,
      "Content-Type": "application/x-www-form-urlencoded",
      "Idempotency-Key": `forwardx-${order.outTradeNo}`,
    },
    body: params,
  });
  const data = JSON.parse(text) as any;
  if (!res.ok) {
    throw new Error(data?.error?.message || `Stripe 创建订单失败：${res.status}`);
  }
  if (!data.url) throw new Error("Stripe 未返回 Checkout 链接");
  return {
    tradeNo: data.id || null,
    payUrl: data.url,
    qrCode: null,
  };
}

function wxpayNonce() {
  return crypto.randomBytes(16).toString("hex");
}

function wxpayAuthorization(config: WxpayConfig, method: string, urlPathWithQuery: string, body: string) {
  if (!config.mchId || !config.certSerial || !config.privateKey) throw new Error("微信支付配置不完整");
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const nonce = wxpayNonce();
  const message = `${method}\n${urlPathWithQuery}\n${timestamp}\n${nonce}\n${body}\n`;
  const signature = rsaSha256Sign(message, config.privateKey, "wxpay");
  return `WECHATPAY2-SHA256-RSA2048 mchid="${config.mchId}",nonce_str="${nonce}",timestamp="${timestamp}",serial_no="${config.certSerial}",signature="${signature}"`;
}

async function wxpayRequest(config: WxpayConfig, method: "GET" | "POST", urlPath: string, payload?: Record<string, unknown>) {
  const body = payload ? stableJson(payload) : "";
  const { response: res, text } = await fetchPaymentText(`https://api.mch.weixin.qq.com${urlPath}`, {
    method,
    headers: {
      "Authorization": wxpayAuthorization(config, method, urlPath, body),
      "Wechatpay-Serial": config.publicKeyId,
      "Accept": "application/json",
      "Content-Type": "application/json",
    },
    ...(body ? { body } : {}),
  });
  let data: any = {};
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error(`微信支付返回格式异常：${text.slice(0, 120)}`);
    }
  }
  if (!res.ok) {
    throw new Error(data.message || data.code || `微信支付请求失败：${res.status}`);
  }
  const headers = Object.fromEntries(res.headers.entries());
  if (!verifyWxpaySerial(headers, config.publicKeyId) || !verifyWxpaySignature(text, headers, config.publicKey)) {
    throw new Error("微信支付响应签名校验失败");
  }
  return data;
}

function wxpayAesDecrypt(apiV3Key: string, resource: any) {
  const key = Buffer.from(apiV3Key, "utf8");
  if (key.length !== 32) throw new Error("微信 APIv3 密钥必须为 32 个字符");
  const ciphertext = Buffer.from(resource.ciphertext, "base64");
  const authTag = ciphertext.subarray(ciphertext.length - 16);
  const encrypted = ciphertext.subarray(0, ciphertext.length - 16);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(resource.nonce, "utf8"));
  decipher.setAuthTag(authTag);
  if (resource.associated_data) decipher.setAAD(Buffer.from(resource.associated_data, "utf8"));
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
}

function verifyWxpaySignature(raw: string, headers: express.Request["headers"], publicKey: string) {
  const timestamp = String(headers["wechatpay-timestamp"] || "");
  const nonce = String(headers["wechatpay-nonce"] || "");
  const signature = String(headers["wechatpay-signature"] || "");
  if (!timestamp || !nonce || !signature || !publicKey) return false;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > 5 * 60) return false;
  const message = `${timestamp}\n${nonce}\n${raw}\n`;
  return rsaSha256Verify(message, signature, publicKey);
}

function verifyWxpaySerial(headers: express.Request["headers"], expectedPublicKeyId: string) {
  const serial = String(headers["wechatpay-serial"] || "");
  return !!expectedPublicKeyId && serial === expectedPublicKeyId;
}

async function createWxpayOrder(config: PaymentConfig, order: {
  outTradeNo: string;
  subject: string;
  amountCents: number;
  notifyUrl: string;
  returnUrl: string;
  clientIp: string;
}) {
  const wxpay = config.wxpay;
  if (!wxpay.enabled || !wxpay.appId || !wxpay.mchId || !wxpay.privateKey || !wxpay.apiV3Key || !wxpay.certSerial || !wxpay.publicKey || !wxpay.publicKeyId) {
    throw new Error("微信支付配置不完整");
  }
  const basePayload: Record<string, unknown> = {
    appid: wxpay.appId,
    mchid: wxpay.mchId,
    description: order.subject.slice(0, 127),
    out_trade_no: order.outTradeNo,
    notify_url: order.notifyUrl,
    amount: {
      total: order.amountCents,
      currency: "CNY",
    },
  };

  if (wxpay.mode === "h5") {
    const sceneInfo: Record<string, unknown> = {
      payer_client_ip: order.clientIp || "127.0.0.1",
      h5_info: { type: "Wap" },
    };
    if (wxpay.h5AppName) (sceneInfo.h5_info as any).app_name = wxpay.h5AppName;
    if (wxpay.h5AppUrl) (sceneInfo.h5_info as any).app_url = wxpay.h5AppUrl;
    const data = await wxpayRequest(wxpay, "POST", "/v3/pay/transactions/h5", { ...basePayload, scene_info: sceneInfo });
    return {
      tradeNo: order.outTradeNo,
      payUrl: data.h5_url ? appendWxpayH5Redirect(String(data.h5_url), order.returnUrl) : null,
      qrCode: null,
    };
  }

  if (wxpay.mode === "jsapi") {
    throw new Error("微信 JSAPI 需要用户 OpenID，当前版本暂未开放前台 OAuth 流程");
  }

  const data = await wxpayRequest(wxpay, "POST", "/v3/pay/transactions/native", basePayload);
  return {
    tradeNo: order.outTradeNo,
    payUrl: data.code_url || null,
    qrCode: data.code_url || null,
  };
}

function parseRawForm(raw: string) {
  const params = new URLSearchParams(raw);
  const out: Record<string, string> = {};
  for (const [key, value] of params.entries()) out[key] = value;
  return out;
}

function verifyStripeSignature(raw: string, header: string | undefined, secret: string) {
  if (!header || !secret) return false;
  const parts = header.split(",").reduce<{ t?: string; v1: string[] }>((acc, part) => {
    const [key, ...rest] = part.split("=");
    const value = rest.join("=");
    if (key === "t") acc.t = value;
    if (key === "v1") acc.v1.push(value);
    return acc;
  }, { v1: [] });
  if (!parts.t || parts.v1.length === 0) return false;
  const timestamp = Number(parts.t);
  if (!Number.isFinite(timestamp) || Math.abs(Date.now() / 1000 - timestamp) > 5 * 60) return false;
  const expected = crypto
    .createHmac("sha256", secret)
    .update(`${parts.t}.${raw}`)
    .digest("hex");
  return parts.v1.some((sig) => {
    const a = Buffer.from(sig, "hex");
    const b = Buffer.from(expected, "hex");
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  });
}

export async function expireStalePendingOrders(userId?: number) {
  const orders = await db.listExpiredPendingPaymentOrders(Date.now(), userId);
  for (const order of orders) {
    await closePaymentOrderAndReleaseDiscount(order.outTradeNo, "expired");
  }
}

function normalizedStripeOrderAmountCents(amountCents: number, currency: string) {
  return zeroDecimalCurrencies.has(currency.trim().toLowerCase())
    ? Math.max(100, stripeAmountForCurrency(amountCents, currency) * 100)
    : amountCents;
}

async function closePaymentOrderAndReleaseDiscount(outTradeNo: string, status: "expired" | "failed" | "cancelled", rawNotify?: string) {
  await db.withDatabaseTransaction(async () => {
    const order = await db.getPaymentOrderByOutTradeNoForUpdate(outTradeNo);
    // Closing is a one-way transition. In particular, do not rewrite an
    // already paid/processing/completed order when a late provider callback
    // or an order-creation failure races with payment finalization.
    if (!order || order.status !== "pending") return;
    if ((order as any).discountCodeId && (order as any).discountConsumed) {
      await db.releaseDiscountCode(Number((order as any).discountCodeId));
    }
    await db.updatePaymentOrder(outTradeNo, {
      status,
      discountConsumed: false,
      ...(rawNotify !== undefined ? { rawNotify } : {}),
    } as any);
  });
}

type PaidNotification = {
  provider: string;
  tradeNo?: string | null;
  amountCents: number;
  currency: string;
  rawNotify: string;
  merchantIdentity?: string | null;
};

const PROCESSING_STALE_MS = 10 * 60 * 1000;

function sameCurrency(a?: string | null, b?: string | null) {
  return String(a || "").trim().toUpperCase() === String(b || "").trim().toUpperCase();
}

function assertPaidNotificationMatchesOrder(order: any, notification: PaidNotification) {
  assertMerchantIdentity(order, notification.merchantIdentity);
  if (!notification.tradeNo) throw new Error(`missing paid trade number order=${order.outTradeNo}`);
  if (order.paidAt && order.tradeNo && notification.tradeNo !== order.tradeNo) {
    throw new Error(`paid trade number mismatch order=${order.outTradeNo}`);
  }
  const expectedAmount = Number(order.amountCents || 0);
  if (!Number.isFinite(notification.amountCents) || notification.amountCents <= 0) {
    throw new Error(`invalid paid amount order=${order.outTradeNo}`);
  }
  if (notification.amountCents !== expectedAmount) {
    throw new Error(`paid amount mismatch order=${order.outTradeNo} expected=${expectedAmount} got=${notification.amountCents}`);
  }
  if (!sameCurrency(order.currency, notification.currency)) {
    throw new Error(`paid currency mismatch order=${order.outTradeNo} expected=${order.currency} got=${notification.currency}`);
  }
  if (order.provider !== notification.provider) {
    throw new Error(`paid provider mismatch order=${order.outTradeNo} expected=${order.provider} got=${notification.provider}`);
  }
}

async function finalizePaidOrder(outTradeNo: string) {
  let order = await db.claimPaidPaymentOrder(outTradeNo);
  if (!order) {
    const existing = await db.getPaymentOrderByOutTradeNo(outTradeNo);
    if (!existing || existing.status === "completed") return;
    if (existing.status !== "processing") return;
    const staleBefore = new Date(Date.now() - PROCESSING_STALE_MS);
    const reset = await db.resetStaleProcessingPaymentOrder(outTradeNo, staleBefore);
    if (!reset) return;
    order = await db.claimPaidPaymentOrder(outTradeNo);
    if (!order) return;
  }

  try {
    await withTrafficBillingUserLock(order.userId, () => db.withDatabaseTransaction(async () => {
      if (order.orderType !== "test" && !await db.getUserById(order.userId)) {
        throw new Error("paid order owner no longer exists; administrator reconciliation required");
      }
      if (order.orderType === "plan" && !order.planId) throw new Error("paid plan no longer exists; administrator reconciliation required");
      if (order.planId) {
        const existingSubscription = await db.getUserSubscriptionByPaymentOrderNo(outTradeNo);
        if (existingSubscription) {
          if ((order as any).discountCodeId && !(order as any).discountConsumed) {
            await db.consumeDiscountCode(Number((order as any).discountCodeId));
            await db.updatePaymentOrder(outTradeNo, { discountConsumed: true } as any);
          }
          await db.updatePaymentOrder(outTradeNo, { subscriptionId: existingSubscription.id, status: "completed", failureReason: null } as any);
          await accrueAffiliateCommission(outTradeNo);
          return;
        }
        if ((order as any).discountCodeId && !(order as any).discountConsumed) {
          await db.consumeDiscountCode(Number((order as any).discountCodeId));
          await db.updatePaymentOrder(outTradeNo, { discountConsumed: true } as any);
        }
        const result = await db.applySubscriptionToUser(
          order.userId,
          order.planId,
          "payment",
          outTradeNo,
          undefined,
          null,
          order.subscriptionId ? Number(order.subscriptionId) : null,
        );
        await db.recoverUserForwardAccessIfEligible(order.userId);
        await db.updatePaymentOrder(outTradeNo, { subscriptionId: result.subscriptionId, status: "completed", failureReason: null } as any);
        await accrueAffiliateCommission(outTradeNo);
        appendPanelLog("info", `[Plan] subscription ${order.subscriptionId ? "renewed" : "granted"} user=${order.userId} plan=${order.planId} order=${outTradeNo} subscription=${result.subscriptionId} ports=${result.portRangeStart && result.portRangeEnd ? `${result.portRangeStart}-${result.portRangeEnd}` : "unlimited"}`);
        return;
      }
      if ((order as any).orderType === "balance") {
        const existingTransaction = await db.getBalanceTransactionByPaymentOrderNo(outTradeNo);
        if (existingTransaction) {
          await db.updatePaymentOrder(outTradeNo, { status: "completed", failureReason: null } as any);
          return;
        }
        const creditedAmountCents = Number(order.balanceCreditCents ?? (order.baseAmountCents || order.amountCents || 0));
        await db.addUserBalance(order.userId, creditedAmountCents, {
          type: "payment",
          description: `在线充值：${outTradeNo}`,
          paymentOrderNo: outTradeNo,
        } as any);
        await db.recoverUserForwardAccessIfEligible(order.userId);
        await db.updatePaymentOrder(outTradeNo, { status: "completed", failureReason: null } as any);
        appendPanelLog("info", `[Balance] payment recharge user=${order.userId} amount=${creditedAmountCents} fee=${Number((order as any).feeAmountCents || 0)} order=${outTradeNo}`);
        return;
      }
      await db.updatePaymentOrder(outTradeNo, { status: "completed", failureReason: null } as any);
    }));
  } catch (error) {
    // Keep the order in processing so the maintenance worker can retry it;
    // reverting to paid on every permanent error strands paid orders.
    appendPanelLog("error", `[Payment] finalize failed order=${outTradeNo}: ${error instanceof Error ? error.message : String(error)}`);
    await db.recordPaymentOrderFailure(outTradeNo, "已收款，入账失败，请管理员按订单号查看支付日志", ["paid", "processing"]).catch(() => undefined);
    throw error;
  }
}

export async function recoverStaleProcessingPaymentOrders() {
  const orders = await db.listPaymentOrdersForMaintenance(["paid", "processing"], 1000);
  const staleBefore = new Date(Date.now() - PROCESSING_STALE_MS);
  for (const order of orders as any[]) {
    if (order.status === "paid") {
      try { await finalizePaidOrder(order.outTradeNo); } catch { /* Persisted and logged by finalization. */ }
      continue;
    }
    if (!order.updatedAt || new Date(order.updatedAt).getTime() >= staleBefore.getTime()) continue;
    if (await db.resetStaleProcessingPaymentOrder(order.outTradeNo, staleBefore)) {
      try { await finalizePaidOrder(order.outTradeNo); } catch (error) {
        appendPanelLog("error", `[Payment] processing recovery failed order=${order.outTradeNo}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
}

async function processPaidNotification(outTradeNo: string, notification: PaidNotification) {
  try {
    await db.withDatabaseTransaction(async () => {
      const order = await db.getPaymentOrderByOutTradeNoForUpdate(outTradeNo);
      if (!order) throw new Error(`unknown payment order=${outTradeNo}`);
      // Validate even duplicates. Never acknowledge an amount/app mismatch as paid.
      assertPaidNotificationMatchesOrder(order, notification);
      if (["completed", "processing", "paid"].includes(order.status)) return;
      if (paymentRecoveryWindowElapsed(order)) throw new Error(`late payment requires administrator reconciliation order=${outTradeNo}`);
      // Only this fully verified path may recover an expired/cancelled/failed order.
      // A row lock serializes it with expiry and discount reservation release.
      const paid = await db.markPaymentOrderPaid(outTradeNo, {
        tradeNo: notification.tradeNo,
        amountCents: notification.amountCents,
        currency: notification.currency,
        rawNotify: notification.rawNotify,
      }, true);
      if (!paid || !["paid", "processing", "completed"].includes(paid.status)) throw new Error(`cannot claim paid order=${outTradeNo}`);
    });
  } catch (error) {
    appendPanelLog("error", `[Payment] ${notification.provider} payment verification rejected order=${outTradeNo}: ${error instanceof Error ? error.message : String(error)}`);
    await db.recordPaymentOrderFailure(outTradeNo, "付款校验未通过，请管理员按订单号查看支付日志");
    throw error;
  }
  await finalizePaidOrder(outTradeNo);
  const latest = await db.getPaymentOrderByOutTradeNo(outTradeNo);
  appendPanelLog("info", `[Payment] verified payment provider=${notification.provider} order=${outTradeNo} status=${latest?.status}`);
}

const PAYMENT_RECOVERY_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
const PAYMENT_QUERY_INTERVAL_MS = 30_000;

type StoredPaymentOrder = NonNullable<Awaited<ReturnType<typeof db.getPaymentOrderByOutTradeNo>>>;

// Merchant identity contains the gateway base URL. Keep it and callback data
// server-side even when a callback finishes before createOrder returns.
function checkoutResponse(order: StoredPaymentOrder) {
  const { merchantIdentity, rawNotify, clientIp, ...checkout } = order;
  if (order.provider === "gmpay" || order.paymentType === "usdt") {
    checkout.payUrl = null;
    checkout.qrCode = checkout.paymentAddress || null;
  }
  return checkout;
}

function pendingPaymentExpired(order: StoredPaymentOrder) {
  return order.status === "pending" && order.expiresAt != null && new Date(order.expiresAt).getTime() <= Date.now();
}

function paymentRecoveryWindowElapsed(order: StoredPaymentOrder) {
  if (order.orderType === "plan" && order.status === "pending" && order.expiresAt == null) return false;
  return Date.now() > new Date(order.expiresAt || order.createdAt).getTime() + PAYMENT_RECOVERY_GRACE_MS;
}

function assertPayPalOrderMatches(config: PaymentConfig, order: StoredPaymentOrder, remote: PayPalOrder) {
  assertMerchantIdentity(order, merchantIdentity(config, "paypal"));
  const unit = remote.purchase_units[0];
  if (order.provider !== "paypal" || order.tradeNo !== remote.id || order.outTradeNo !== unit.reference_id) {
    throw new Error(`PayPal order reference mismatch order=${order.outTradeNo}`);
  }
  if (unit.amount.cents !== Number(order.amountCents) || !sameCurrency(unit.amount.currency, order.currency)) {
    throw new Error(`PayPal order amount or currency mismatch order=${order.outTradeNo}`);
  }
}

// Capture only a verified approval for a still-open order. A completed
// capture can also restore a local order that expired while payment settled.
async function syncPayPalOrder(
  config: PaymentConfig,
  client: ReturnType<typeof createPayPalClient>,
  order: StoredPaymentOrder,
  remote: PayPalOrder,
  expectedCaptureId?: string,
) {
  assertPayPalOrderMatches(config, order, remote);
  if (!expectedCaptureId && ["completed", "paid", "processing"].includes(order.status)) return;
  if (!expectedCaptureId && remote.status === "APPROVED" && order.status === "pending" &&
      (!order.expiresAt || new Date(order.expiresAt).getTime() > Date.now())) {
    remote = await client.captureOrder(remote.id, order.outTradeNo);
    assertPayPalOrderMatches(config, order, remote);
  }
  const captures = remote.purchase_units[0].payments?.captures ?? [];
  const capture = captures.length === 1 ? captures[0] : undefined;
  if (capture?.status !== "COMPLETED" || capture.final_capture === false) {
    if (expectedCaptureId) throw new Error(`PayPal capture not confirmed order=${order.outTradeNo}`);
    return;
  }
  if (expectedCaptureId && capture.id !== expectedCaptureId) {
    throw new Error(`PayPal capture does not match notification order=${order.outTradeNo}`);
  }
  await processPaidNotification(order.outTradeNo, {
    provider: "paypal",
    tradeNo: remote.id,
    amountCents: capture.amount.cents,
    currency: capture.amount.currency,
    rawNotify: JSON.stringify({ orderId: remote.id, captureId: capture.id, status: capture.status }),
    merchantIdentity: merchantIdentity(config, "paypal"),
  });
}

async function queryProviderPayment(config: PaymentConfig, order: StoredPaymentOrder) {
  const identity = merchantIdentity(config, order.provider);
  assertMerchantIdentity(order, identity);
  validateProviderConfig(config, order.provider as PaymentProvider, true);
  if (order.provider === "paypal") {
    if (!order.tradeNo) return;
    const client = createPayPalClient(config.paypal);
    await syncPayPalOrder(config, client, order, await client.getOrder(order.tradeNo));
    return;
  }
  let notification: PaidNotification | null = null;
  if (order.provider === "alipay") {
    const payload = await callAlipayGateway(config, "alipay.trade.query", { out_trade_no: order.outTradeNo }, { notifyUrl: "", returnUrl: "" });
    // A local page/WAP order can exist before the buyer opens Alipay.
    if (payload === null) return;
    if (payload.out_trade_no !== order.outTradeNo) throw new Error("Alipay query order mismatch");
    if (payload.trade_status === "TRADE_SUCCESS" || payload.trade_status === "TRADE_FINISHED") {
      notification = { provider: "alipay", tradeNo: payload.trade_no, amountCents: parseAmountCents(payload.total_amount), currency: "CNY", rawNotify: JSON.stringify(payload), merchantIdentity: identity };
    }
  } else if (order.provider === "wxpay") {
    const path = `/v3/pay/transactions/out-trade-no/${encodeURIComponent(order.outTradeNo)}?mchid=${encodeURIComponent(config.wxpay.mchId)}`;
    const payload = await wxpayRequest(config.wxpay, "GET", path);
    if (payload.out_trade_no !== order.outTradeNo || payload.appid !== config.wxpay.appId || payload.mchid !== config.wxpay.mchId) throw new Error("WeChat query merchant/order mismatch");
    if (payload.trade_state === "SUCCESS") {
      notification = { provider: "wxpay", tradeNo: payload.transaction_id, amountCents: Number(payload.amount?.total), currency: payload.amount?.currency || "CNY", rawNotify: JSON.stringify(payload), merchantIdentity: identity };
    }
  } else if (order.provider === "easypay") {
    const ep = config.easypay;
    if (new URL(ep.apiBase).protocol !== "https:") throw new Error("EasyPay active queries require HTTPS to protect the merchant secret");
    const params = new URLSearchParams({ act: "order", pid: ep.pid, key: ep.pkey, out_trade_no: order.outTradeNo });
    let text: string;
    try {
      const result = await fetchPaymentText(`${normalizeEasyPayBase(ep.apiBase)}/api.php?${params}`);
      if (!result.response.ok) throw new Error();
      text = result.text;
    } catch {
      // EasyPay puts the secret in the query string. Never log fetch errors/URLs.
      throw new Error("EasyPay order query request failed");
    }
    const payload = JSON.parse(text);
    if (Number(payload.code) !== 1) throw new Error("EasyPay order query rejected");
    if (payload.out_trade_no !== order.outTradeNo || String(payload.pid) !== ep.pid) throw new Error("EasyPay query merchant/order mismatch");
    if (Number(payload.status) === 1) {
      notification = { provider: "easypay", tradeNo: payload.trade_no, amountCents: parseAmountCents(payload.money), currency: "CNY", rawNotify: text, merchantIdentity: identity };
    }
  }
  if (notification) await processPaidNotification(order.outTradeNo, notification);
}

async function reconcilePaymentOrder(outTradeNo: string, config: PaymentConfig) {
  return withKeyedTaskLock(`payment-query:${outTradeNo}`, async () => {
    const order = await db.getPaymentOrderByOutTradeNo(outTradeNo);
    if (!order || !["pending", "expired", "failed", "cancelled"].includes(order.status)) return;
    if (!["alipay", "wxpay", "easypay", "paypal"].includes(order.provider) || (order.provider === "paypal" && !order.tradeNo)) return;
    if (paymentRecoveryWindowElapsed(order)) return;
    if (order.lastPaymentCheckAt && Date.now() - new Date(order.lastPaymentCheckAt).getTime() < PAYMENT_QUERY_INTERVAL_MS) return;
    // Also throttle across multiple panel processes, not just this process's lock.
    if (!await db.claimPaymentOrderCheck(outTradeNo, new Date(Date.now() - PAYMENT_QUERY_INTERVAL_MS))) return;
    try {
      await queryProviderPayment(config, order);
      await db.clearPaymentOrderQueryFailure(outTradeNo);
    } catch (error) {
      appendPanelLog("warn", `[Payment] order query failed provider=${order.provider} order=${outTradeNo}: ${error instanceof Error ? error.message : String(error)}`);
      await db.recordPaymentOrderFailure(outTradeNo, "支付状态核对失败，请管理员按订单号查看支付日志");
    }
  });
}

export async function reconcilePendingPaymentOrders() {
  const config = await getPaymentConfig();
  const orders = await db.listPaymentOrdersForReconciliation(new Date(Date.now() - PAYMENT_RECOVERY_GRACE_MS), 20);
  await mapWithConcurrency(orders, 4, async order => { await reconcilePaymentOrder(order.outTradeNo, config); });
}

export const paymentRouter = router({
  feeQuote: protectedProcedure
    .input(z.object({
      amountCents: z.number().int().min(0).max(100_000_000),
      paymentType: z.enum(PAYMENT_TYPES),
      currency: z.string().trim().regex(/^[a-z]{3}$/i).default("CNY"),
    }))
    .query(async ({ input }) => {
      const config = await getPaymentConfig();
      return paymentFeeQuote(config, input.paymentType, input.amountCents, input.currency);
    }),
  availableMethods: protectedProcedure.query(async () => {
    const config = await getPaymentConfig();
    if (!config.enabled) return [];
    const methods: Array<{ value: PaymentType; label: string; feeEnabled: boolean; rateBps: number; fixedCents: number; currency?: string; networks?: GmPayNetwork[] }> = [];
    const alipayProvider = config.routes.alipay;
    const wxpayProvider = config.routes.wxpay;
    const usable = (provider: PaymentProvider) => {
      try {
        validateProviderConfig(config, provider);
        if (provider === "alipay" || provider === "wxpay") {
          importPaymentPrivateKey(config[provider].privateKey, provider);
          importPaymentPublicKey(config[provider].publicKey, provider);
        }
        return true;
      } catch { return false; }
    };
    const addMethod = (value: PaymentType, label: string, currency?: string) => {
      const fee = config.fees[value];
      methods.push({ value, label, feeEnabled: fee.enabled, rateBps: fee.rateBps, fixedCents: fee.fixedCents, ...(currency ? { currency } : {}) });
    };
    if (usable(alipayProvider)) {
      addMethod("alipay", "支付宝");
    }
    if (usable(wxpayProvider)) {
      addMethod("wxpay", "微信支付");
    }
    if (usable("stripe")) {
      addMethod("stripe", "Stripe");
    }
    if (config.paypal.environment === "live" && usable("paypal")) {
      addMethod("paypal", "PayPal", config.paypal.currency);
    }
    if (usable("gmpay")) {
      addMethod("usdt", "USDT");
      methods[methods.length - 1] = { ...methods[methods.length - 1], networks: [...config.gmpay.networks] };
    }
    return methods;
  }),

  getConfig: adminProcedure.query(async () => {
    const config = await getPaymentConfig();
    return sanitizeConfig(config);
  }),

  updateConfig: adminProcedure
    .input(paymentConfigInput)
    .mutation(async ({ input }) => {
      const previous = await getPaymentConfig();
      const next = mergeConfig({
        ...input,
        easypay: {
          ...input.easypay,
          pkey: input.easypay.pkey?.trim() || previous.easypay.pkey,
          apiBase: normalizeEasyPayBase(input.easypay.apiBase),
        },
        alipay: {
          ...input.alipay,
          privateKey: input.alipay.privateKey?.trim() || previous.alipay.privateKey,
          publicKey: input.alipay.publicKey?.trim() || previous.alipay.publicKey,
          gateway: normalizeGateway(input.alipay.gateway, defaultPaymentConfig.alipay.gateway),
        },
        wxpay: {
          ...input.wxpay,
          privateKey: input.wxpay.privateKey?.trim() || previous.wxpay.privateKey,
          apiV3Key: input.wxpay.apiV3Key?.trim() || previous.wxpay.apiV3Key,
          publicKey: input.wxpay.publicKey?.trim() || previous.wxpay.publicKey,
        },
        stripe: {
          ...input.stripe,
          secretKey: input.stripe.secretKey?.trim() || previous.stripe.secretKey,
          webhookSecret: input.stripe.webhookSecret?.trim() || previous.stripe.webhookSecret,
          currency: input.stripe.currency.trim().toLowerCase(),
        },
        paypal: input.paypal ? {
          ...input.paypal,
          clientSecret: input.paypal.clientSecret?.trim() || previous.paypal.clientSecret,
        } : previous.paypal,
        gmpay: input.gmpay ? {
          ...input.gmpay,
          network: input.gmpay.network ?? previous.gmpay.network,
          networks: input.gmpay.networks?.length ? input.gmpay.networks : previous.gmpay.networks,
          signatureAlgorithm: input.gmpay.signatureAlgorithm ?? previous.gmpay.signatureAlgorithm,
          apiBase: normalizeGmPayBase(input.gmpay.apiBase),
          secretKey: input.gmpay.secretKey?.trim() || previous.gmpay.secretKey,
        } : previous.gmpay,
        fees: { ...previous.fees, ...input.fees },
      });
      if (next.gmpay.enabled && (!next.gmpay.apiBase || !next.gmpay.pid || !next.gmpay.secretKey)) {
        throw new Error("启用 USDT 支付前请完整填写网关地址、商户 PID 和商户密钥");
      }
      try {
        for (const provider of ["easypay", "alipay", "wxpay", "stripe", "paypal", "gmpay"] as const) {
          if (next[provider].enabled) validateProviderConfig(next, provider);
        }
        for (const provider of ["alipay", "wxpay"] as const) {
          if (next[provider].enabled || input[provider].privateKey?.trim()) {
            importPaymentPrivateKey(next[provider].privateKey, provider);
          }
          if ((next[provider].enabled && (provider === "alipay" || next[provider].publicKey)) || input[provider].publicKey?.trim()) {
            importPaymentPublicKey(next[provider].publicKey, provider);
          }
        }
      } catch (cause) {
        throw new TRPCError({ code: "BAD_REQUEST", message: paymentOrderFailureMessage(cause), cause });
      }
      await savePaymentConfig(next);
      appendPanelLog("info", "[Payment] config updated");
      return sanitizeConfig(next);
    }),

  testGmPayGateway: adminProcedure
    .input(z.object({
      apiBase: z.string().trim().min(1).max(512),
      network: z.enum(GM_PAY_NETWORKS),
    }))
    .mutation(async ({ input }) => {
      const info = await getGmPayGatewayInfo(input.apiBase);
      const network = info.supportedAssets.find((asset) => asset.network === input.network);
      const supportsUsdt = !!network?.tokens.includes("USDT");
      appendPanelLog("info", `[Payment] GM Pay gateway checked version=${info.version || "unknown"} network=${input.network} usdt=${supportsUsdt}`);
      return {
        version: info.version,
        supportsUsdt,
        networkLabel: network?.displayName || input.network,
        supportedAssets: info.supportedAssets,
      };
    }),

  stats: adminProcedure.query(async () => {
    await expireStalePendingOrders();
    return db.getPaymentOrderStats();
  }),

  listOrders: adminProcedure
    .input(z.object({ limit: z.number().int().min(1).max(500).default(100) }).optional())
    .query(async ({ input }) => {
      await expireStalePendingOrders();
      return db.listPaymentOrders(input?.limit || 100);
    }),

  myOrders: protectedProcedure
    .input(z.object({ limit: z.number().int().min(1).max(200).default(50) }).optional())
    .query(async ({ input, ctx }) => {
      await expireStalePendingOrders(ctx.user.id);
      return db.listPaymentOrders(input?.limit || 50, ctx.user.id);
    }),
  myOrdersPage: protectedProcedure
    .input(z.object({
      page: z.number().int().positive().default(1),
      pageSize: z.number().int().min(1).max(100).default(20),
      pendingOnly: z.boolean().optional(),
    }))
    .query(async ({ input, ctx }) => {
      await expireStalePendingOrders(ctx.user.id);
      return db.listUserPaymentOrdersPage(ctx.user.id, input);
    }),
  resumeOrder: protectedProcedure
    .input(z.object({ outTradeNo: z.string().min(1).max(64) }))
    .mutation(async ({ input, ctx }) => {
      const order = await db.getPaymentOrderByOutTradeNo(input.outTradeNo);
      if (!order || Number(order.userId) !== Number(ctx.user.id) || order.adminDismissedAt) {
        throw new TRPCError({ code: "NOT_FOUND", message: "订单不存在" });
      }
      const expired = pendingPaymentExpired(order);
      if (expired) await closePaymentOrderAndReleaseDiscount(order.outTradeNo, "expired");
      const checkout = checkoutResponse(order);
      if (expired || order.status !== "pending" || (!checkout.payUrl && !checkout.qrCode)
        || (checkout.paymentType === "usdt" && !(Number(checkout.paymentTokenAmount) > 0))) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "该订单已无法继续支付" });
      }
      const { outTradeNo, subject, payUrl, qrCode, paymentType, paymentNetwork, paymentAddress, paymentTokenAmount, amountCents, baseAmountCents, feeAmountCents, currency, expiresAt } = checkout;
      return { outTradeNo, subject, payUrl, qrCode, paymentType, paymentNetwork, paymentAddress, paymentTokenAmount, amountCents, baseAmountCents, feeAmountCents, currency, expiresAt };
    }),

  // queryOrder：前端轮询订单状态（precreate/native 扫码模式等待支付结果使用）。
  // 只返回当前用户自己的订单状态、单号和核对异常标记，不泄露支付细节。
  queryOrder: protectedProcedure
    .input(z.object({ outTradeNo: z.string().min(1).max(64) }))
    .query(async ({ input, ctx }) => {
      const order = await db.getPaymentOrderByOutTradeNo(input.outTradeNo);
      if (!order || Number(order.userId) !== Number(ctx.user.id)) return null;
      if (pendingPaymentExpired(order)) await closePaymentOrderAndReleaseDiscount(order.outTradeNo, "expired");
      await reconcilePaymentOrder(input.outTradeNo, await getPaymentConfig());
      if (order.status === "paid" || order.status === "processing") await finalizePaidOrder(input.outTradeNo).catch(() => undefined);
      const latest = await db.getPaymentOrderByOutTradeNo(input.outTradeNo);
      return {
        outTradeNo: order.outTradeNo,
        status: latest?.status || order.status,
        reconciliationFailed: latest?.failureReason === "支付状态核对失败，请管理员按订单号查看支付日志",
      };
    }),

  createOrder: protectedProcedure
    .input(createOrderInput)
    .mutation(async ({ input, ctx }) => {
      const config = await getPaymentConfig();
      if (!config.enabled) throw new Error("支付功能未启用");
      let amount = input.amount;
      let sourceCurrency = "CNY";
      let subjectSuffix = ctx.user.username;
      let discountCodeId: number | null = null;
      let discountAmountCents = 0;
      let planDurationDays: number | null = null;
      let renewalSubscriptionId: number | null = null;
      let orderTimeoutMinutes = config.orderTimeoutMinutes;
      if (!input.planId && (input.quantity !== 1 || input.billingCycleDays !== undefined)) throw new Error("购买期数仅适用于套餐订单");
      if (input.subscriptionId && !input.planId) {
        throw new Error("renewal order requires a plan");
      }
      if (input.planId) {
        const { plan, adminSelfRenewal, subscriptionId } = await db.getSubscriptionCheckoutPlan(ctx.user.id, input.planId, input.subscriptionId);
        renewalSubscriptionId = subscriptionId;
        const shopEnabled = (await db.getSetting("storeEnabled")) === "true";
        if (!shopEnabled && !adminSelfRenewal) throw new Error("商店功能未开启");
        sourceCurrency = plan.currency || "CNY";
        orderTimeoutMinutes = plan.orderTimeoutMinutes ?? DEFAULT_PLAN_ORDER_TIMEOUT_MINUTES;
        const totals = planCyclePurchaseTotals(plan, input.quantity, input.billingCycleDays);
        planDurationDays = totals.durationDays;
        let amountCentsForPlan = totals.priceCents;
        if (input.discountCode) {
          if ((await db.getSetting("discountEnabled")) === "false") throw new Error("折扣码功能已关闭");
          const discount = await db.previewDiscount(input.discountCode, amountCentsForPlan, input.planId);
          discountCodeId = discount.discountCodeId;
          discountAmountCents = discount.discountAmountCents;
          amountCentsForPlan = discount.finalAmountCents;
        }
        amount = amountCentsForPlan / 100;
        subjectSuffix = `${plan.name}${input.quantity > 1 ? ` × ${input.quantity} 期` : ""} - ${ctx.user.username}`;
      }
      if (amount < config.minAmount) throw new Error(`最低支付金额为 ${config.minAmount}`);
      if (config.maxAmount > 0 && amount > config.maxAmount) throw new Error(`最高支付金额为 ${config.maxAmount}`);

      if (config.maxPendingOrders > 0 && await db.countUserPendingPaymentOrders(ctx.user.id) >= config.maxPendingOrders) {
        throw new Error("待支付订单过多，请先完成或等待旧订单过期");
      }

      const provider = resolvePaymentProvider(config, input.paymentType);
      if (provider === "alipay" && !config.alipay.enabled) throw new Error("支付宝官方未启用");
      if (provider === "wxpay" && !config.wxpay.enabled) throw new Error("微信支付未启用");
      if (provider === "easypay" && !config.easypay.enabled) throw new Error("易支付未启用");
      if (provider === "stripe" && !config.stripe.enabled) throw new Error("Stripe 未启用");
      if (provider === "gmpay" && !config.gmpay.enabled) throw new Error("USDT 支付未启用");
      const usdtNetwork = provider === "gmpay"
        ? input.usdtNetwork || config.gmpay.networks[0] || config.gmpay.network
        : undefined;
      if (provider === "gmpay" && (!usdtNetwork || !config.gmpay.networks.includes(usdtNetwork))) {
        throw new Error("请选择已配置的 USDT 网络");
      }
      if (provider === "paypal" && config.paypal.environment === "sandbox" &&
          (ctx.user.role !== "admin" || input.orderType !== "test" || input.planId)) {
        throw new TRPCError({ code: "FORBIDDEN", message: "PayPal 沙盒仅支持管理员测试下单" });
      }
      const rawAmountCents = Math.round(amount * 100);
      let fee: ReturnType<typeof paymentFeeQuote>;
      try {
        validateProviderConfig(config, provider);
        fee = paymentFeeQuote(config, input.paymentType, rawAmountCents, sourceCurrency);
      } catch (cause) {
        throw new TRPCError({ code: "BAD_REQUEST", message: paymentOrderFailureMessage(cause), cause });
      }
      const amountCents = fee.totalAmountCents;
      const outTradeNo = createOutTradeNo();
      const panelUrl = await getConfiguredPanelUrl();
      if (!panelUrl) throw new Error("请先配置面板公开访问地址");
      const subject = input.planId ? subjectSuffix : `${config.productName} - ${ctx.user.username}`;
      const expiresAt = orderTimeoutMinutes > 0 ? new Date(Date.now() + orderTimeoutMinutes * 60_000) : null;
      const defaultReturnPath: PaymentReturnPath = input.orderType === "test"
        ? "/payments"
        : input.planId
          ? "/store"
          : DEFAULT_PAYMENT_RETURN_PATH;
      const requestedReturnPath = normalizePaymentReturnPath(input.returnPath, defaultReturnPath);
      const returnPath = requestedReturnPath === "/payments" && ctx.user.role !== "admin"
        ? defaultReturnPath
        : requestedReturnPath;
      const notifyUrl = buildPaymentWebhookUrl(panelUrl, provider);
      const returnUrl = buildPaymentProviderReturnUrl({ panelUrl, provider, returnPath, outTradeNo });
      const cancelUrl = buildPaymentProviderReturnUrl({ panelUrl, provider, returnPath, outTradeNo, cancelled: true });

      const pendingOrder = await db.withDatabaseTransaction(async () => {
        if (discountCodeId) await db.consumeDiscountCode(discountCodeId);
        const created = await db.createPaymentOrder({
          outTradeNo,
          userId: ctx.user.id,
          provider,
          paymentType: input.paymentType,
          status: "pending",
          subject,
          amountCents,
          baseAmountCents: fee.baseAmountCents,
          feeAmountCents: fee.feeCents,
          balanceCreditCents: provider === "paypal" && !input.planId && input.orderType !== "test" ? rawAmountCents : null,
          currency: provider === "stripe" ? config.stripe.currency.toUpperCase() : provider === "paypal" ? config.paypal.currency : "CNY",
          orderType: input.planId ? "plan" : input.orderType || "balance",
          planId: input.planId ?? null,
          planQuantity: input.quantity,
          planDurationDays,
          subscriptionId: renewalSubscriptionId,
          discountCodeId,
          discountConsumed: !!discountCodeId,
          discountAmountCents,
          clientIp: getClientIp(ctx.req),
          merchantIdentity: merchantIdentity(config, provider),
          paymentNetwork: provider === "gmpay" ? usdtNetwork : null,
          expiresAt,
        } as any);
        if (!created) throw new Error("创建本地支付订单失败");
        return created;
      });
      if (!pendingOrder) throw new Error("创建本地支付订单失败");

      try {
        let paymentResult: { tradeNo: string | null; payUrl: string | null; qrCode: string | null; paymentNetwork?: string | null; paymentAddress?: string | null; paymentTokenAmount?: string | null; expiresAt?: Date };
        if (provider === "stripe") {
          paymentResult = await createStripeCheckoutOrder(config, { outTradeNo, subject, amountCents, returnUrl, cancelUrl });
        } else if (provider === "paypal") {
          paymentResult = await createPayPalClient(config.paypal).createOrder({ outTradeNo, subject, amountCents, returnUrl, cancelUrl });
        } else if (provider === "alipay") {
          paymentResult = await createAlipayOrder(config, { outTradeNo, subject, amountCents, notifyUrl, returnUrl });
        } else if (provider === "wxpay") {
          paymentResult = await createWxpayOrder(config, { outTradeNo, subject, amountCents, notifyUrl, returnUrl, clientIp: getClientIp(ctx.req) });
        } else if (provider === "gmpay") {
          const gmPayOrder = await createGmPayOrder(config.gmpay, { outTradeNo, subject, amountCents, notifyUrl, returnUrl, network: usdtNetwork });
          paymentResult = {
            tradeNo: gmPayOrder.tradeId,
            payUrl: null,
            qrCode: gmPayOrder.receiveAddress,
            paymentNetwork: usdtNetwork,
            paymentAddress: gmPayOrder.receiveAddress,
            paymentTokenAmount: String(gmPayOrder.actualAmount),
            expiresAt: earlierGatewayExpiry(expiresAt, gmPayOrder.expirationTime),
          };
        } else {
          paymentResult = await createEasyPayOrder(config, {
            outTradeNo,
            subject,
            amountCents,
            paymentType: input.paymentType as "alipay" | "wxpay",
            notifyUrl,
            returnUrl,
            clientIp: getClientIp(ctx.req),
          });
        }
        if ((!paymentResult.payUrl || typeof paymentResult.payUrl !== "string") && (!paymentResult.qrCode || typeof paymentResult.qrCode !== "string")) {
          throw new Error("支付网关未返回可用的支付链接或二维码");
        }
        const order = await db.setPaymentOrderCheckout(outTradeNo, {
          tradeNo: paymentResult.tradeNo,
          payUrl: paymentResult.payUrl,
          qrCode: paymentResult.qrCode,
          paymentNetwork: paymentResult.paymentNetwork,
          paymentAddress: paymentResult.paymentAddress,
          paymentTokenAmount: paymentResult.paymentTokenAmount,
          ...(paymentResult.expiresAt ? { expiresAt: paymentResult.expiresAt } : {}),
        } as any);
        appendPanelLog("info", `[Payment] order created user=${ctx.user.id} provider=${provider} outTradeNo=${outTradeNo} return=${returnPath}`);
        return checkoutResponse(order || pendingOrder);
      } catch (error: any) {
        // Only a still-pending order may be closed as failed. A provider
        // callback can complete the order while the create request is unwinding.
        await closePaymentOrderAndReleaseDiscount(outTradeNo, "failed").catch(() => undefined);
        const latest = await db.getPaymentOrderByOutTradeNo(outTradeNo);
        if (latest && ["paid", "processing", "completed"].includes(latest.status)) {
          appendPanelLog("warn", `[Payment] create response failed after verified payment order=${outTradeNo} status=${latest.status}`);
          return checkoutResponse(latest);
        }
        await db.recordPaymentOrderFailure(outTradeNo, paymentOrderFailureMessage(error), ["failed"]);
        appendPanelLog("error", `[Payment] order create failed user=${ctx.user.id} provider=${provider} outTradeNo=${outTradeNo}: ${error?.message || error}`);
        throw new TRPCError({ code: "BAD_GATEWAY", message: paymentOrderFailureMessage(error), cause: error });
      }
    }),
});

export const paymentCallbackRouter = express.Router();

async function handleEasyPayNotification(req: express.Request, res: express.Response) {
  try {
    const config = await getPaymentConfig();
    const postRaw = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : "";
    const params = req.method === "GET"
      ? queryToStringRecord(req.query as Record<string, unknown>)
      : parseRawForm(postRaw);
    const raw = postRaw || new URLSearchParams(params).toString();
    if (!config.easypay.pid || !config.easypay.pkey) throw new Error("EasyPay is not configured");
    const expected = easyPaySign(params, config.easypay.pkey);
    if (!params.sign || expected.toLowerCase() !== params.sign.toLowerCase()) {
      appendPanelLog("warn", "[Payment] EasyPay notify signature failed");
      res.status(400).send("fail");
      return;
    }
    if (params.pid !== config.easypay.pid) {
      appendPanelLog("warn", `[Payment] EasyPay notify merchant mismatch expected=${config.easypay.pid} got=${params.pid}`);
      res.status(400).send("fail");
      return;
    }
    if (params.trade_status !== "TRADE_SUCCESS" && params.trade_status !== "TRADE_FINISHED") {
      res.send("success");
      return;
    }
    const outTradeNo = params.out_trade_no;
    if (!outTradeNo) throw new Error("missing out_trade_no");
    await processPaidNotification(outTradeNo, {
      provider: "easypay",
      tradeNo: params.trade_no,
      amountCents: parseAmountCents(params.money),
      currency: "CNY",
      rawNotify: raw,
      merchantIdentity: merchantIdentity(config, "easypay"),
    });
    res.send("success");
  } catch (error: any) {
    appendPanelLog("error", `[Payment] EasyPay notify failed: ${error?.message || error}`);
    res.status(500).send("fail");
  }
}

async function handleGmPayNotification(req: express.Request, res: express.Response) {
  try {
    const config = await getPaymentConfig();
    const raw = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : "";
    const params = JSON.parse(raw || "{}") as Record<string, string | number | null | undefined>;
    if (!config.gmpay.secretKey) throw new Error("GM Pay is not configured");
    if (!verifyGmPaySignature(params, config.gmpay.secretKey, config.gmpay.signatureAlgorithm)) {
      appendPanelLog("warn", `[Payment] GM Pay notify signature failed algorithm=${config.gmpay.signatureAlgorithm}; check gateway version and merchant key`);
      res.status(400).send("fail");
      return;
    }
    const pid = String(params.pid || "").trim();
    if (pid !== config.gmpay.pid) {
      appendPanelLog("warn", `[Payment] GM Pay notify merchant mismatch expected=${config.gmpay.pid} got=${pid}`);
      res.status(400).send("fail");
      return;
    }
    if (Number(params.status) !== 2) {
      res.send("ok");
      return;
    }
    const outTradeNo = String(params.order_id || "").trim();
    const tradeId = String(params.trade_id || "").trim();
    if (!outTradeNo || !tradeId) throw new Error("missing order_id or trade_id");
    const order = await db.getPaymentOrderByOutTradeNo(outTradeNo);
    if (!order) throw new Error(`unknown order=${outTradeNo}`);
    if (order.provider !== "gmpay") throw new Error(`provider mismatch order=${outTradeNo}`);
    if (order.tradeNo && order.tradeNo !== tradeId) throw new Error(`trade id mismatch order=${outTradeNo}`);
    if (String(params.token || "").toUpperCase() !== "USDT") throw new Error(`token mismatch order=${outTradeNo}`);
    await processPaidNotification(outTradeNo, {
      provider: "gmpay",
      tradeNo: tradeId,
      amountCents: parseAmountCents(params.amount),
      currency: "CNY",
      rawNotify: raw,
      merchantIdentity: merchantIdentity(config, "gmpay"),
    });
    res.send("ok");
  } catch (error: any) {
    appendPanelLog("error", `[Payment] GM Pay notify failed: ${error?.message || error}`);
    res.status(500).send("fail");
  }
}

async function inferPaymentReturnPath(outTradeNo: string): Promise<PaymentReturnPath> {
  if (!outTradeNo) return DEFAULT_PAYMENT_RETURN_PATH;
  const order = await db.getPaymentOrderByOutTradeNo(outTradeNo);
  if (order?.orderType === "test") return "/payments";
  if (order?.orderType === "plan") return "/subscriptions";
  return DEFAULT_PAYMENT_RETURN_PATH;
}

async function handlePaymentBrowserReturn(
  req: express.Request,
  res: express.Response,
  provider: PaymentProvider,
) {
  const outTradeNo = firstStringValue(req.query.out_trade_no);
  const cancelled = firstStringValue(req.query.payment_cancelled) === "1";
  const query = new URLSearchParams({ payment_return: provider });
  if (outTradeNo) query.set("out_trade_no", outTradeNo);
  if (cancelled) query.set("payment_cancelled", "1");
  try {
    const returnPath = isPaymentReturnPath(req.query.return_to)
      ? normalizePaymentReturnPath(req.query.return_to)
      : await inferPaymentReturnPath(outTradeNo);
    const panelUrl = await resolvePanelUrl(req);
    const target = panelUrl
      ? buildPaymentFrontendReturnUrl({ panelUrl, provider, returnPath, outTradeNo, cancelled })
      : `${returnPath}?${query.toString()}`;
    res.redirect(303, target);
  } catch (error: any) {
    appendPanelLog("error", `[Payment] ${provider} browser return failed: ${error?.message || error}`);
    res.redirect(303, `${DEFAULT_PAYMENT_RETURN_PATH}?${query.toString()}`);
  }
}

paymentCallbackRouter.get("/api/payment/webhook/easypay", handleEasyPayNotification);
paymentCallbackRouter.post(
  "/api/payment/webhook/easypay",
  express.raw({ type: "*/*", limit: "1mb" }),
  handleEasyPayNotification,
);

paymentCallbackRouter.get("/api/payment/return/easypay", async (req, res) => {
  await handlePaymentBrowserReturn(req, res, "easypay");
});

paymentCallbackRouter.post(
  "/api/payment/webhook/gmpay",
  express.raw({ type: "*/*", limit: "1mb" }),
  handleGmPayNotification,
);

paymentCallbackRouter.get("/api/payment/return/gmpay", async (req, res) => {
  await handlePaymentBrowserReturn(req, res, "gmpay");
});

paymentCallbackRouter.post("/api/payment/webhook/alipay", express.raw({ type: "*/*", limit: "1mb" }), async (req, res) => {
  try {
    const config = await getPaymentConfig();
    const raw = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : "";
    const params = parseRawForm(raw);
    const sign = params.sign || "";
    if (!config.alipay.publicKey || params.sign_type !== "RSA2" || !sign || !rsaSha256Verify(alipaySignContent(params), sign, config.alipay.publicKey)) {
      appendPanelLog("warn", "[Payment] Alipay notify signature failed");
      res.status(400).send("failure");
      return;
    }
    if (!config.alipay.appId || params.app_id !== config.alipay.appId) throw new Error(`Alipay notify app_id mismatch order=${params.out_trade_no || "unknown"}`);
    if (params.trade_status !== "TRADE_SUCCESS" && params.trade_status !== "TRADE_FINISHED") {
      res.send("success");
      return;
    }
    const outTradeNo = params.out_trade_no;
    if (!outTradeNo) throw new Error("missing out_trade_no");
    await processPaidNotification(outTradeNo, {
      provider: "alipay",
      tradeNo: params.trade_no,
      amountCents: parseAmountCents(params.total_amount),
      currency: "CNY",
      rawNotify: raw,
      merchantIdentity: merchantIdentity(config, "alipay"),
    });
    res.send("success");
  } catch (error: any) {
    appendPanelLog("error", `[Payment] Alipay notify failed: ${error?.message || error}`);
    res.status(500).send("failure");
  }
});

paymentCallbackRouter.get("/api/payment/return/alipay", async (req, res) => {
  await handlePaymentBrowserReturn(req, res, "alipay");
});

paymentCallbackRouter.post("/api/payment/webhook/wxpay", express.raw({ type: "*/*", limit: "1mb" }), async (req, res) => {
  try {
    const config = await getPaymentConfig();
    const raw = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : "";
    if (!verifyWxpaySerial(req.headers, config.wxpay.publicKeyId)) {
      appendPanelLog("warn", "[Payment] WeChat Pay notify serial mismatch");
      res.status(400).json({ code: "FAIL", message: "invalid serial" });
      return;
    }
    if (!verifyWxpaySignature(raw, req.headers, config.wxpay.publicKey)) {
      appendPanelLog("warn", "[Payment] WeChat Pay notify signature failed");
      res.status(400).json({ code: "FAIL", message: "invalid signature" });
      return;
    }
    const event = JSON.parse(raw);
    if (event.event_type !== "TRANSACTION.SUCCESS" || !event.resource) {
      res.status(204).end();
      return;
    }
    const decrypted = wxpayAesDecrypt(config.wxpay.apiV3Key, event.resource);
    const transaction = JSON.parse(decrypted);
    if (!config.wxpay.appId || !config.wxpay.mchId || transaction.appid !== config.wxpay.appId || transaction.mchid !== config.wxpay.mchId) {
      throw new Error(`WeChat notify appid/mchid mismatch order=${transaction.out_trade_no || "unknown"}`);
    }
    if (transaction.trade_state !== "SUCCESS") {
      res.status(204).end();
      return;
    }
    const outTradeNo = transaction.out_trade_no;
    if (!outTradeNo) throw new Error("missing out_trade_no");
    await processPaidNotification(outTradeNo, {
      provider: "wxpay",
      tradeNo: transaction.transaction_id,
      amountCents: Number(transaction.amount?.total || 0),
      currency: transaction.amount?.currency || "CNY",
      rawNotify: raw,
      merchantIdentity: merchantIdentity(config, "wxpay"),
    });
    res.status(204).end();
  } catch (error: any) {
    appendPanelLog("error", `[Payment] WeChat Pay notify failed: ${error?.message || error}`);
    res.status(500).json({ code: "FAIL", message: "webhook failed" });
  }
});

paymentCallbackRouter.get("/api/payment/return/wxpay", async (req, res) => {
  await handlePaymentBrowserReturn(req, res, "wxpay");
});

paymentCallbackRouter.post("/api/payment/webhook/stripe", express.raw({ type: "*/*", limit: "1mb" }), async (req, res) => {
  try {
    const config = await getPaymentConfig();
    const raw = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : "";
    const signature = req.headers["stripe-signature"] as string | undefined;
    if (!verifyStripeSignature(raw, signature, config.stripe.webhookSecret)) {
      appendPanelLog("warn", "[Payment] Stripe webhook signature failed");
      res.status(400).json({ error: "invalid signature" });
      return;
    }
    const event = JSON.parse(raw);
    const object = event?.data?.object || {};
    const outTradeNo = object?.metadata?.outTradeNo || object?.metadata?.orderId;
    if (event.type === "checkout.session.completed" && outTradeNo && object.payment_status === "paid") {
      const currency = String(object.currency || config.stripe.currency).toUpperCase();
      await processPaidNotification(outTradeNo, {
        provider: "stripe",
        tradeNo: object.payment_intent || object.id,
        amountCents: stripeAmountToCents(Number(object.amount_total || 0), currency),
        currency,
        rawNotify: raw,
      });
    } else if (event.type === "checkout.session.expired" && outTradeNo) {
      await closePaymentOrderAndReleaseDiscount(outTradeNo, "expired", raw);
    } else if (event.type === "payment_intent.payment_failed" && outTradeNo) {
      await closePaymentOrderAndReleaseDiscount(outTradeNo, "failed", raw);
    }
    res.json({ received: true });
  } catch (error: any) {
    appendPanelLog("error", `[Payment] Stripe webhook failed: ${error?.message || error}`);
    res.status(500).json({ error: "webhook failed" });
  }
});

paymentCallbackRouter.get("/api/payment/return/stripe", async (req, res) => {
  await handlePaymentBrowserReturn(req, res, "stripe");
});

paymentCallbackRouter.post("/api/payment/webhook/paypal", express.raw({ type: "application/json", limit: "1mb" }), async (req, res) => {
  const raw = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : "";
  let event: unknown;
  try { event = JSON.parse(raw); } catch {
    res.status(400).json({ error: "invalid event" });
    return;
  }
  const parsed = paypalWebhookEvent.safeParse(event);
  if (!parsed.success) {
    res.status(400).json({ error: "invalid event" });
    return;
  }
  const { event_type: type, resource } = parsed.data;
  if (type !== "CHECKOUT.ORDER.APPROVED" && type !== "PAYMENT.CAPTURE.COMPLETED") {
    res.json({ received: true });
    return;
  }
  try {
    const config = await getPaymentConfig();
    validateProviderConfig(config, "paypal", true);
    const client = createPayPalClient(config.paypal);
    if (!(await client.verifyWebhook(req.headers, event))) {
      res.status(400).json({ error: "invalid signature" });
      return;
    }
    const approved = type === "CHECKOUT.ORDER.APPROVED";
    const orderId = approved ? resource.id : resource.supplementary_data?.related_ids?.order_id;
    if (!orderId) throw new Error("PayPal webhook missing related order ID");
    const remote = await client.getOrder(orderId);
    if (remote.id !== orderId) throw new Error("PayPal webhook order ID mismatch");
    const order = await db.getPaymentOrderByOutTradeNo(remote.purchase_units[0].reference_id);
    if (order?.provider === "paypal") {
      await syncPayPalOrder(config, client, order, remote, approved ? undefined : resource.id);
    }
    res.json({ received: true });
  } catch (error) {
    appendPanelLog("error", `[Payment] PayPal webhook failed: ${error instanceof Error ? error.message : String(error)}`);
    res.status(500).json({ error: "webhook failed" });
  }
});

paymentCallbackRouter.get("/api/payment/return/paypal", async (req, res) => {
  const outTradeNo = firstStringValue(req.query.out_trade_no);
  const token = firstStringValue(req.query.token);
  const cancelled = firstStringValue(req.query.payment_cancelled) === "1";
  try {
    if (!cancelled && outTradeNo && token) {
      const order = await db.getPaymentOrderByOutTradeNo(outTradeNo);
      if (order?.provider === "paypal" && order.tradeNo === token) {
        const config = await getPaymentConfig();
        await queryProviderPayment(config, order);
      }
    }
  } catch (error) {
    appendPanelLog("warn", `[Payment] PayPal return failed order=${outTradeNo}: ${error instanceof Error ? error.message : String(error)}`);
  }
  await handlePaymentBrowserReturn(req, res, "paypal");
});
