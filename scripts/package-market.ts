import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { officialIndex, officialSource, parseMarketIndex } from "../server/marketIndex";
import { catalogArchive } from "../server/themeCatalog";
import type { AppCatalog } from "../shared/panelApps";

const packages: AppCatalog = JSON.parse(readFileSync("dist/app-catalog.json", "utf8"));
const manifest = officialIndex(id => packages[id]);
const directory = "dist/panel/";
mkdirSync(directory, { recursive: true });
for (const theme of manifest.themes) {
  const bytes = await catalogArchive(theme.id);
  Object.assign(theme, { sha256: createHash("sha256").update(bytes).digest("hex") });
  writeFileSync(directory + theme.url, bytes);
}
parseMarketIndex(manifest, officialSource.url);
writeFileSync(directory + "forwardx-market.json", JSON.stringify(manifest, null, 2) + "\n");
console.log("Packaged GitHub market index and " + manifest.themes.length + " themes");
