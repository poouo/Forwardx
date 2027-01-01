import { notifyPayment } from "./paymentNotifications";
import { appEnabled } from "./panelApps";
import crypto from "crypto";
import { DEFAULT_PLAN_ORDER_TIMEOUT_MINUTES, MAX_PLAN_PURCHASE_QUANTITY, planCyclePurchaseTotals } from "../shared/planPurchase";
import { PAYMENT_TYPES, PAYPAL_CURRENCIES, paymentMethodSupportsCurrency, type PaymentType } from "../shared/paymentMethods";
import express from "express";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { adminProcedure, protectedProcedure, router } from "./_core/trpc";
import { appendPanelLog } from "./_core/panelLogger";
import { getConfiguredPanelUrl } from "./agentPanelUrl";
import * as db from "./db";
import { importPaymentPrivateKey, importPaymentPublicKey, PaymentConfigurationError, paymentOrderFailureMessage } from "./paymentCrypto";
import { fetchPaymentText, normalizePaymentLink } from "./paymentProtocol";
import { createPayPalClient } from "./paypal";
import {
  createGmPayOrder,
  getGmPayGatewayInfo,
  GM_PAY_NETWORKS,
  GM_PAY_SIGNATURE_ALGORITHMS,
  normalizeGmPayBase,
  type GmPayNetwork,
} from "./gmPay";
import {
  appendWxpayH5Redirect,
  buildPaymentProviderReturnUrl,
  buildPaymentWebhookUrl,
  DEFAULT_PAYMENT_RETURN_PATH,
  normalizePaymentReturnPath,
  PAYMENT_RETURN_PATHS,
  type PaymentProvider,
  type PaymentReturnPath,
} from "./paymentUrls";

import {
  PAYMENT_CONFIG_KEY,
  type PaymentConfig,
  defaultPaymentConfig,
  mergeConfig,
  getPaymentConfig,
  validateProviderConfig,
  merchantIdentity,
  normalizeEasyPayBase,
  normalizeGateway,
  formatMoney,
  easyPaySign,
  stableJson,
  alipaySign,
  normalizeAlipayBaseParams,
  callAlipayGateway,
  stripeAmountForCurrency,
  wxpayRequest,
  expireStalePendingOrders,
  normalizedStripeOrderAmountCents,
  closePaymentOrderAndReleaseDiscount,
  checkoutResponse,
  paymentHistoryRouter,
} from "./paymentCore";
export { paymentCallbackRouter, getPaymentConfig, expireStalePendingOrders, recoverStaleProcessingPaymentOrders, reconcilePendingPaymentOrders } from "./paymentCore";

const paymentConfigInput = z.object({
  channelErrorNotifyEnabled: z.boolean().optional(),
  receiptNotifyEnabled: z.boolean().optional(),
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
    currency: z.string().trim().regex(/^[a-z]{3}$/i),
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

function resolvePaymentProvider(config: PaymentConfig, paymentType: PaymentType): PaymentProvider {
  if (paymentType === "alipay" || paymentType === "wxpay") return config.routes[paymentType];
  return paymentType === "usdt" ? "gmpay" : paymentType;
}

function paymentFeeQuote(config: PaymentConfig, paymentType: PaymentType, amountCents: number, sourceCurrency: string) {
  const provider = resolvePaymentProvider(config, paymentType);
  let currency = sourceCurrency.toUpperCase();
  let baseAmountCents = Math.max(0, Math.round(amountCents));
  if (provider !== "paypal" && !paymentMethodSupportsCurrency(
    { value: paymentType, currency: provider === "stripe" ? config.stripe.currency : "CNY" }, currency,
  )) throw new PaymentConfigurationError("当前支付渠道与订单币种不一致，请选择相同币种的支付渠道");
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
  if (provider === "stripe") normalizedStripeOrderAmountCents(baseAmountCents + feeCents, config.stripe.currency);
  return {
    enabled: config.enabled && feeConfig.enabled,
    rateBps: feeConfig.rateBps,
    fixedCents: feeConfig.fixedCents,
    ...(["stripe", "paypal"].includes(provider) ? { currency } : {}),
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

async function savePaymentConfig(config: PaymentConfig) {
  await db.setSetting(PAYMENT_CONFIG_KEY, JSON.stringify(config));
}

function earlierGatewayExpiry(local: Date | null, gatewayMs: number) {
  const now = Date.now();
  if (!gatewayMs || gatewayMs <= now || gatewayMs > now + 7 * 24 * 60 * 60 * 1000) return undefined;
  const gateway = new Date(gatewayMs);
  return !local || gateway.getTime() < local.getTime() ? gateway : undefined;
}

function createOutTradeNo() {
  const suffix = crypto.randomBytes(4).toString("hex");
  return `FWX${Date.now()}${suffix}`.toUpperCase();
}

function getClientIp(req: express.Request) {
  return (req.ip || req.socket.remoteAddress || "").replace(/^::ffff:/i, "");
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

export const paymentRouter = router({
  ...paymentHistoryRouter._def.record,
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
    if (!await appEnabled("payments")) return [];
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
      addMethod("stripe", "Stripe", config.stripe.currency.toUpperCase());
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
        channelErrorNotifyEnabled: input.channelErrorNotifyEnabled ?? previous.channelErrorNotifyEnabled,
        receiptNotifyEnabled: input.receiptNotifyEnabled ?? previous.receiptNotifyEnabled,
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

  createOrder: protectedProcedure
    .input(createOrderInput)
    .mutation(async ({ input, ctx }) => {
      const config = await getPaymentConfig();
      if (!config.enabled) throw new Error("支付功能未启用");
      let amount = input.amount;
      // An administrator's standalone test has no wallet or product to credit.
      let sourceCurrency = input.orderType === "test" && ctx.user.role === "admin" && !input.planId && input.paymentType === "stripe"
        ? config.stripe.currency : "CNY";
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
        void notifyPayment({ kind: "error", provider, stage: "配置" }, config);
        throw new TRPCError({ code: "BAD_REQUEST", message: paymentOrderFailureMessage(cause), cause });
      }
      const amountCents = fee.totalAmountCents;
      const outTradeNo = createOutTradeNo();
      const panelUrl = await getConfiguredPanelUrl();
      if (!panelUrl) {
        void notifyPayment({ kind: "error", provider, stage: "配置" }, config);
        throw new Error("请先配置面板公开访问地址");
      }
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
        void notifyPayment({ kind: "error", provider, stage: "下单", outTradeNo }, config);
        await db.recordPaymentOrderFailure(outTradeNo, paymentOrderFailureMessage(error), ["failed"]);
        appendPanelLog("error", `[Payment] order create failed user=${ctx.user.id} provider=${provider} outTradeNo=${outTradeNo}: ${error?.message || error}`);
        throw new TRPCError({ code: "BAD_GATEWAY", message: paymentOrderFailureMessage(error), cause: error });
      }
    }),
});
