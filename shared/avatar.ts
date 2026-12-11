export const AVATAR_MAX_BYTES = 50 * 1024;
export const AVATAR_MAX_DATA_URL_LENGTH = 90 * 1024;
export const BRAND_LOGO_MAX_BYTES = 100 * 1024;
export const BRAND_LOGO_MAX_DATA_URL_LENGTH = 150 * 1024;
export const AVATAAARS_PREFIX = "avataaars:";
export const MULTIAVATAR_PREFIX = "multiavatar:";
export const LEGACY_AVATAR_PRESET_PREFIX = "preset:";
export const AVATAR_DAILY_CHANGE_LIMIT = 3;
export const AVATAR_RANDOM_WINDOW_MS = 60 * 1000;
export const AVATAR_RANDOM_WINDOW_LIMIT = 10;

export const BUILTIN_AVATAR_PREFIX = "builtin:";
export const BUILTIN_AVATARS = [
  { id: "orange-tabby", name: "小橘猫", nameEn: "Orange Tabby" },
  { id: "red-fox", name: "小狐狸", nameEn: "Red Fox" },
  { id: "shiba-inu", name: "柴犬", nameEn: "Shiba Inu" },
  { id: "lop-rabbit", name: "垂耳兔", nameEn: "Lop Rabbit" },
  { id: "chibi-panda", name: "熊猫", nameEn: "Panda" },
  { id: "red-panda", name: "小熊猫", nameEn: "Red Panda" },
  { id: "raccoon", name: "浣熊", nameEn: "Raccoon" },
  { id: "calico-cat", name: "三花猫", nameEn: "Calico Cat" },
  { id: "sea-otter", name: "海獭", nameEn: "Sea Otter" },
  { id: "snowy-owl", name: "雪鸮", nameEn: "Snowy Owl" },
  { id: "jade-dragon", name: "小青龙", nameEn: "Jade Dragon" },
  { id: "penguin-chick", name: "小企鹅", nameEn: "Penguin Chick" },
  { id: "jade-ribbon", name: "绿丝带少女", nameEn: "Jade Ribbon" },
  { id: "round-glasses", name: "圆眼镜少年", nameEn: "Round Glasses" },
  { id: "star-clip", name: "星星发夹", nameEn: "Star Clip" },
  { id: "silver-hair", name: "银发少年", nameEn: "Silver Hair" },
  { id: "copper-freckles", name: "雀斑少女", nameEn: "Copper Freckles" },
  { id: "moon-hairpin", name: "月亮发夹", nameEn: "Moon Hairpin" },
  { id: "yellow-hoodie", name: "黄卫衣少年", nameEn: "Yellow Hoodie" },
  { id: "lilac-beret", name: "紫色贝雷帽", nameEn: "Lilac Beret" },
  { id: "chestnut-curls", name: "栗色卷发", nameEn: "Chestnut Curls" },
  { id: "cockatiel", name: "玄凤鹦鹉", nameEn: "Cockatiel" },
  { id: "lovebird", name: "桃脸牡丹鹦鹉", nameEn: "Peach-Faced Lovebird" },
  { id: "zebra-finch", name: "斑胸草雀", nameEn: "Zebra Finch" },
  { id: "java-sparrow", name: "文鸟", nameEn: "Java Sparrow" },
  { id: "kingfisher", name: "翠鸟", nameEn: "Kingfisher" },
  { id: "duckling", name: "小黄鸭", nameEn: "Duckling" },
  { id: "robin", name: "知更鸟", nameEn: "Robin" },
  { id: "frieren", name: "芙莉莲", nameEn: "Frieren" },
  { id: "maomao", name: "猫猫", nameEn: "Maomao" },
  { id: "okarun", name: "厄卡伦", nameEn: "Okarun" },
  { id: "tanjiro", name: "炭治郎", nameEn: "Tanjiro" },
  { id: "bakugo", name: "爆豪胜己", nameEn: "Katsuki Bakugo" },
  { id: "hu-tao", name: "胡桃", nameEn: "Hu Tao" },
  { id: "march-seventh", name: "三月七", nameEn: "March 7th" },
  { id: "ellen-joe", name: "艾莲", nameEn: "Ellen Joe" },
  { id: "jinhsi", name: "今汐", nameEn: "Jinhsi" },
] as const;

export type BuiltinAvatarId = typeof BUILTIN_AVATARS[number]["id"];

// Keep saved presets usable after replacing their artwork and URLs.
const retiredAvatars: Record<string, BuiltinAvatarId> = {
  "ink-mountains": "snowy-owl",
  "jiangnan-bridge": "sea-otter",
  "hanfu-woman": "maomao",
  "hanfu-man": "silver-hair",
  "crane-moon": "cockatiel",
  "koi": "kingfisher",
  "panda": "chibi-panda",
  "moon-rabbit": "lop-rabbit",
  "celadon-tea": "lovebird",
  "dunhuang-lotus": "jade-ribbon",
  "snow-plum": "lilac-beret",
  "pink-lotus": "march-seventh",
  "ginger-cat": "orange-tabby",
  "blue-dragon": "jade-dragon",
  "starry-peaks": "yellow-hoodie",
  "ginkgo-temple": "robin",
  "paper-swallow": "java-sparrow",
  "porcelain-lotus": "jinhsi",
  "neon-pavilion": "ellen-joe",
  "cloud-sunrise": "duckling",
};
const builtinAvatarIds = new Set<string>(BUILTIN_AVATARS.map(({ id }) => id));

export function builtinAvatarValue(id: BuiltinAvatarId) {
  return `${BUILTIN_AVATAR_PREFIX}${id}`;
}

function resolveBuiltinAvatarValue(value?: string | null) {
  if (!value?.startsWith(BUILTIN_AVATAR_PREFIX)) return null;
  const id = value.slice(BUILTIN_AVATAR_PREFIX.length);
  if (builtinAvatarIds.has(id)) return value;
  return Object.hasOwn(retiredAvatars, id) ? builtinAvatarValue(retiredAvatars[id]) : null;
}

export function isBuiltinAvatarValue(value?: string | null) {
  return resolveBuiltinAvatarValue(value) !== null;
}

// Map old generated avatars deterministically without rewriting user records.
export function builtinAvatarForSeed(seed: string | number) {
  let hash = 2166136261;
  for (const char of String(seed)) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return builtinAvatarValue(BUILTIN_AVATARS[(hash >>> 0) % BUILTIN_AVATARS.length].id);
}

export function randomBuiltinAvatarValue(exclude?: string | null) {
  const current = resolveBuiltinAvatarValue(exclude);
  const choices = BUILTIN_AVATARS.filter((avatar) => builtinAvatarValue(avatar.id) !== current);
  return builtinAvatarValue(choices[Math.floor(Math.random() * choices.length)].id);
}

export function builtinAvatarPath(value?: string | null, fallback?: string | number | null) {
  const normalized = resolveBuiltinAvatarValue(value) ?? builtinAvatarForSeed(avatarSeedFromValue(value, fallback));
  return `/avatars/${normalized.slice(BUILTIN_AVATAR_PREFIX.length)}.webp`;
}

const AVATAAARS_RE = /^avataaars:[a-z0-9_-]{1,80}$/i;
const MULTIAVATAR_RE = /^multiavatar:[a-z0-9_-]{1,80}$/i;
const LEGACY_PRESET_RE = /^preset:[a-z0-9_-]{1,80}$/i;
const IMAGE_DATA_URL_RE = /^data:image\/(png|jpe?g|webp|gif);base64,/i;

function normalizeSeed(seed: string) {
  return String(seed || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

export function isAvataaarsValue(value?: string | null) {
  return AVATAAARS_RE.test(String(value || ""));
}

export function isMultiavatarValue(value?: string | null) {
  return MULTIAVATAR_RE.test(String(value || ""));
}

export function isLegacyAvatarPreset(value?: string | null) {
  return LEGACY_PRESET_RE.test(String(value || ""));
}

export function migrateLegacyAvatarValue(value?: string | null, fallback?: string | number | null) {
  const text = String(value || "").trim();
  if (IMAGE_DATA_URL_RE.test(text) && isValidAvatarValue(text)) return text;
  return resolveBuiltinAvatarValue(text) ?? builtinAvatarForSeed(avatarSeedFromValue(text, fallback));
}

export function avatarSeedFromValue(value?: string | null, fallback?: string | number | null) {
  const text = String(value || "").trim();
  if (isAvataaarsValue(text)) return text.slice(AVATAAARS_PREFIX.length);
  if (isMultiavatarValue(text)) return text.slice(MULTIAVATAR_PREFIX.length);
  if (isLegacyAvatarPreset(text)) return text.slice(LEGACY_AVATAR_PRESET_PREFIX.length);
  return normalizeSeed(String(fallback || "forwardx"));
}

export const multiavatarSeedFromValue = avatarSeedFromValue;

export function getAvatarDataUrlByteLength(value: string) {
  const text = String(value || "");
  const marker = ";base64,";
  const markerIndex = text.indexOf(marker);
  if (markerIndex < 0) return new TextEncoder().encode(text).length;
  const base64 = text.slice(markerIndex + marker.length).replace(/\s/g, "");
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return Math.floor((base64.length * 3) / 4) - padding;
}

export function isValidAvatarValue(value?: string | null) {
  const text = String(value || "").trim();
  if (!text) return false;
  if (isBuiltinAvatarValue(text)) return true;
  if (isAvataaarsValue(text)) return true;
  if (isMultiavatarValue(text)) return true;
  if (text.length > AVATAR_MAX_DATA_URL_LENGTH) return false;
  if (!IMAGE_DATA_URL_RE.test(text)) return false;
  return getAvatarDataUrlByteLength(text) <= AVATAR_MAX_BYTES;
}

export function normalizeAvatarValue(value?: string | null) {
  const text = String(value || "").trim();
  return resolveBuiltinAvatarValue(text) ?? (isValidAvatarValue(text) ? text : null);
}

export function isValidBrandLogoValue(value?: string | null) {
  const text = String(value || "").trim();
  if (!text) return true;
  if (text.length > BRAND_LOGO_MAX_DATA_URL_LENGTH) return false;
  if (!IMAGE_DATA_URL_RE.test(text)) return false;
  return getAvatarDataUrlByteLength(text) <= BRAND_LOGO_MAX_BYTES;
}
