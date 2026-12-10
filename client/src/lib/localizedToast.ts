import { toast as originalToast } from "sonner";
import type { CSSProperties } from "react";
import { translateErrorNotificationText, translateNotificationText } from "../i18n/messages";

function translateArgs(args: unknown[], isError = false) {
  const [message, options, ...rest] = args;
  const translate = isError ? translateErrorNotificationText : translateNotificationText;
  let translatedOptions = options;
  if (options && typeof options === "object") {
    const toastOptions = options as NonNullable<Parameters<typeof originalToast>[1]>;
    translatedOptions = {
      ...toastOptions,
      ...(typeof toastOptions.description === "string" && { description: translate(toastOptions.description) }),
      ...(toastOptions.duration && { style: { ...toastOptions.style, ...toastCountdownStyle(toastOptions.duration) } }),
    };
  }
  return [typeof message === "string" ? translate(message) : message, translatedOptions, ...rest];
}

export function toastCountdownStyle(duration: number): CSSProperties {
  const timed = Number.isFinite(duration) && duration > 0;
  return {
    "--forwardx-toast-countdown-display": timed ? "block" : "none",
    ...(timed && { "--forwardx-toast-duration": `${duration}ms` }),
  } as CSSProperties;
}

// Only presentation methods are translated. dismiss IDs, promise results,
// custom React content and unknown Agent/plugin diagnostics stay untouched.
const methods = new Set(["success", "error", "info", "warning", "loading", "message"]);
export const toast: typeof originalToast = new Proxy(originalToast, {
  apply(target, thisArg, args) { return Reflect.apply(target, thisArg, translateArgs(args)); },
  get(target, property, receiver) {
    const member = Reflect.get(target, property, receiver);
    return methods.has(String(property)) && typeof member === "function"
      ? (...args: unknown[]) => Reflect.apply(member, target, translateArgs(args, property === "error"))
      : member;
  },
});
