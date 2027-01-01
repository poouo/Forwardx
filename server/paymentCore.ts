import { notifyPayment } from "./paymentNotifications";
import crypto from "crypto";
import { type PaymentType } from "../shared/paymentMethods";
import { accrueAffiliateCommission } from "./repositories/affiliateRepository";
import express from "express";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { protectedProcedure, router } from "./_core/trpc";
import { appendPanelLog } from "./_core/panelLogger";
import { resolvePanelUrl } from "./agentPanelUrl";
import * as db from "./db";
import { withKeyedTaskLock, withTrafficBillingUserLock } from "./keyedTaskLock";
import { importPaymentPrivateKey, importPaymentPublicKey, PaymentConfigurationError } from "./paymentCrypto";
import { alipayTimestamp, fetchPaymentText, verifyAlipayResponse } from "./paymentProtocol";
import { mapWithConcurrency } from "./asyncPool";
import { createPayPalClient, paypalWebhookEvent, type PayPalConfig, type PayPalOrder } from "./paypal";
import {
  GM_PAY_NETWORKS,
  verifyGmPaySignature,
  type GmPayNetwork,
  type GmPaySignatureAlgorithm,
} from "./gmPay";
import {
  buildPaymentFrontendReturnUrl,
  DEFAULT_PAYMENT_RETURN_PATH,
  firstStringValue,
  isPaymentReturnPath,
  normalizePaymentReturnPath,
  queryToStringRecord,
  type PaymentProvider,
  type PaymentReturnPath,
} from "./paymentUrls";

export const PAYMENT_CONFIG_KEY = "paymentConfig";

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

export type PaymentConfig = {
  channelErrorNotifyEnabled: boolean;
  receiptNotifyEnabled: boolean;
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

export const defaultPaymentConfig: PaymentConfig = {
  channelErrorNotifyEnabled: false,
  receiptNotifyEnabled: false,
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

export function mergeConfig(raw: any): PaymentConfig {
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
    channelErrorNotifyEnabled: raw?.channelErrorNotifyEnabled === true,
    receiptNotifyEnabled: raw?.receiptNotifyEnabled === true,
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

export async function getPaymentConfig(): Promise<PaymentConfig> {
  const raw = await db.getSetting(PAYMENT_CONFIG_KEY);
  if (!raw) return defaultPaymentConfig;
  try {
    return mergeConfig(JSON.parse(raw));
  } catch {
    return defaultPaymentConfig;
  }
}

export function validateProviderConfig(config: PaymentConfig, provider: PaymentProvider, forExistingOrder = false) {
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

export function merchantIdentity(config: PaymentConfig, provider: string) {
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

export function normalizeEasyPayBase(apiBase: string) {
  return apiBase.trim().replace(/\/(?:submit|mapi|api)\.php$/i, "").replace(/\/+$/, "");
}

export function normalizeGateway(url: string, fallback: string) {
  return (url || fallback).trim().replace(/\/+$/, "");
}

export function formatMoney(amountCents: number) {
  return (amountCents / 100).toFixed(2);
}

function parseAmountCents(value: string | number | undefined | null) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100);
}

export function easyPaySign(params: Record<string, string>, pkey: string) {
  const raw = Object.keys(params)
    .filter((key) => key !== "sign" && key !== "sign_type" && params[key] !== "")
    .sort()
    .map((key) => `${key}=${params[key]}`)
    .join("&") + pkey;
  return crypto.createHash("md5").update(raw).digest("hex");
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

export function stableJson(value: unknown) {
  return JSON.stringify(value);
}

export function alipaySign(params: Record<string, string>, privateKey: string) {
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

export function normalizeAlipayBaseParams(config: PaymentConfig, method: string, urls: { notifyUrl: string; returnUrl: string }) {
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

export async function callAlipayGateway(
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

const zeroDecimalCurrencies = new Set([
  "bif", "clp", "djf", "gnf", "jpy", "kmf", "krw", "mga", "pyg", "rwf", "vnd", "vuv", "xaf", "xof", "xpf",
]);

export function stripeAmountForCurrency(amountCents: number, currency: string) {
  const normalized = currency.trim().toLowerCase();
  normalizedStripeOrderAmountCents(amountCents, currency);
  return zeroDecimalCurrencies.has(normalized) ? amountCents / 100 : amountCents;
}

function stripeAmountToCents(amount: number, currency: string) {
  const normalized = currency.trim().toLowerCase();
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error("Invalid Stripe charge amount");
  return normalizedStripeOrderAmountCents(zeroDecimalCurrencies.has(normalized) ? amount * 100 : amount, normalized);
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

export async function wxpayRequest(config: WxpayConfig, method: "GET" | "POST", urlPath: string, payload?: Record<string, unknown>) {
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

export function normalizedStripeOrderAmountCents(amountCents: number, currency: string) {
  const code = currency.trim().toLowerCase();
  // Stripe keeps two minor digits for ISK/UGX, but all charges must be whole units.
  if (!/^[a-z]{3}$/.test(code) || !Number.isSafeInteger(amountCents) || amountCents < 0 ||
      (new Intl.NumberFormat("en", { style: "currency", currency: code }).resolvedOptions().maximumFractionDigits ?? 2) > 2 ||
      ((zeroDecimalCurrencies.has(code) || code === "isk" || code === "ugx") && amountCents % 100 !== 0)) {
    throw new PaymentConfigurationError("Stripe 收款币种与金额精度不匹配，请检查商品金额和手续费");
  }
  return amountCents;
}

export async function closePaymentOrderAndReleaseDiscount(outTradeNo: string, status: "expired" | "failed" | "cancelled", rawNotify?: string) {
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
        // A legacy notification can match an incorrectly denominated order.
        // Reconcile the product as well, before granting new entitlements.
        const paidPlan = await db.getSubscriptionPlanById(order.planId);
        if (!paidPlan || (!sameCurrency(paidPlan.currency || "CNY", order.currency) &&
            !(order.provider === "paypal" && sameCurrency(paidPlan.currency || "CNY", "CNY")))) {
          throw new Error("Paid plan currency requires administrator reconciliation");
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
        if (!sameCurrency(order.currency, "CNY") && !(order.provider === "paypal" && Number(order.balanceCreditCents) > 0)) {
          throw new Error("Paid wallet currency requires administrator reconciliation");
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
    void notifyPayment({ kind: "error", provider: order.provider, stage: "入账", outTradeNo }, getPaymentConfig);
    // Keep the order in processing so the maintenance worker can retry it;
    // reverting to paid on every permanent error strands paid orders.
    appendPanelLog("error", `[Payment] finalize failed order=${outTradeNo}: ${error instanceof Error ? error.message : String(error)}`);
    await db.recordPaymentOrderFailure(outTradeNo, "已收款，入账失败，请管理员按订单号查看支付日志", ["paid", "processing"]).catch(() => undefined);
    throw error;
  }
  // Only the worker that claimed the order may notify, and only after commit.
  void notifyPayment({
    kind: "receipt", provider: order.provider, orderType: order.orderType, outTradeNo,
    userId: order.userId, amountCents: order.amountCents, currency: order.currency,
  }, getPaymentConfig);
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
    void notifyPayment({ kind: "error", provider: notification.provider, stage: "付款校验", outTradeNo }, getPaymentConfig);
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
export function checkoutResponse(order: StoredPaymentOrder) {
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
      void notifyPayment({ kind: "error", provider: order.provider, stage: "查单", outTradeNo }, config);
      await db.recordPaymentOrderFailure(outTradeNo, "支付状态核对失败，请管理员按订单号查看支付日志");
    }
  });
}

export async function reconcilePendingPaymentOrders() {
  const config = await getPaymentConfig();
  const orders = await db.listPaymentOrdersForReconciliation(new Date(Date.now() - PAYMENT_RECOVERY_GRACE_MS), 20);
  await mapWithConcurrency(orders, 4, async order => { await reconcilePaymentOrder(order.outTradeNo, config); });
}

export const paymentHistoryRouter = router({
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
      // A merchant can change the configured currency after checkout.
      // Only the signed session and the stored order determine settlement.
      const currency = String(object.currency || "").toUpperCase();
      if (!/^[A-Z]{3}$/.test(currency)) {
        res.status(400).json({ error: "invalid currency" });
        return;
      }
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
