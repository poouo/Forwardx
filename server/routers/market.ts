import { z } from "zod";
import { adminProcedure, router } from "../_core/trpc";
import { changeSource, marketListing, marketModule, marketSelection, marketSources, marketTheme, marketFilter, sourceInput, batchInput } from "../market";
import { installTheme } from "../repositories/themeRepository";
import { appIds } from "../../shared/panelApps";
import { packageInfo } from "../appPackages";

const themeChoice = marketSelection.extend({ id: z.string().regex(/^[a-z][a-z0-9-]{2,63}$/) });
async function validatedTheme(input: z.infer<typeof themeChoice>) {
  const { bytes, entry } = await marketTheme(input);
  const theme = await (await import("../themePackage")).parseThemePackage(bytes);
  if (theme.manifest.id !== entry.id || theme.manifest.version !== entry.version) throw new Error("主题包与市场目录不匹配");
  return { theme, bytes };
}

export const marketRouter = router({
  sources: adminProcedure.query(() => marketSources()),
  save: adminProcedure.input(sourceInput).mutation(({ input }) => changeSource(input)),
  addMany: adminProcedure.input(batchInput).mutation(({ input }) => changeSource(input)),
  remove: adminProcedure.input(z.string().uuid()).mutation(({ input }) => changeSource({ id: input })),
  list: adminProcedure.input(marketFilter).query(({ input }) => marketListing(input)),
  refresh: adminProcedure.input(marketFilter).mutation(({ input }) => marketListing(input, true)),
  preview: adminProcedure.input(themeChoice).mutation(async ({ input }) => (await validatedTheme(input)).theme),
  installTheme: adminProcedure.input(themeChoice.extend({ replace: z.boolean().default(false) })).mutation(async ({ input }) => {
    const { bytes, entry, origin } = await marketTheme(input);
    return installTheme(bytes, input.replace, entry, origin);
  }),
  download: adminProcedure.input(z.union([
    themeChoice.extend({ kind: z.literal("theme") }),
    marketSelection.extend({ kind: z.literal("module"), id: z.enum(appIds) }),
  ])).mutation(async ({ input }) => {
    if (input.kind === "module") {
      return { filename: packageInfo(input.id).name, data: (await marketModule(input, input.id)).bytes.toString("base64") };
    }
    const { theme, bytes } = await validatedTheme(input);
    const extension = bytes[0] === 0x50 && bytes[1] === 0x4b ? "zip"
      : bytes[0] === 0x1f && bytes[1] === 0x8b ? "tar.gz" : bytes.subarray(0, 4).toString() === "Rar!" ? "rar" : "tar";
    return { filename: theme.manifest.id + "." + extension, data: bytes.toString("base64") };
  }),
});
