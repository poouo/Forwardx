export type AnimationLevel = "off" | "standard" | "enhanced";

/** Compatibility helper for callers that only need the previous boolean. */
export function areAnimationsEnabled(user: { animationLevel?: string | null; animationsEnabled?: boolean | null } | null | undefined) {
  return animationLevelOf(user) !== "off";
}

export function animationLevelOf(user: { animationLevel?: string | null; animationsEnabled?: boolean | null } | null | undefined): AnimationLevel {
  if (user?.animationLevel === "off" || user?.animationLevel === "standard" || user?.animationLevel === "enhanced") {
    return user.animationLevel;
  }
  return user?.animationsEnabled === false ? "off" : "standard";
}

export function animationLevelClass(level: AnimationLevel) {
  return level === "off" ? "off" : level === "enhanced" ? "enhanced" : "standard";
}

export function canAnimate(level: AnimationLevel | boolean, hidden: boolean, reducedMotion: boolean) {
  return (typeof level === "boolean" ? level : level !== "off") && !hidden && !reducedMotion;
}

export function applyMotionPreference(root: HTMLElement, level: AnimationLevel | boolean) {
  if (typeof level === "boolean") level = level ? "enhanced" : "off";
  if (root.dataset) root.dataset.forwardxMotion = animationLevelClass(level);
  root.toggleAttribute("data-forwardx-motion-disabled", level === "off");
}
