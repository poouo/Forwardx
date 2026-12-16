import { MotionConfig } from "motion/react";
import { createContext, useContext, useEffect, useLayoutEffect, useState, type ReactNode } from "react";
import { useAuth } from "@/_core/hooks/useAuth";
import { animationLevelOf, applyMotionPreference, canAnimate, type AnimationLevel } from "@/lib/motionPreference";

export const MotionLevelContext = createContext<AnimationLevel>("standard");
export const useMotionLevel = () => useContext(MotionLevelContext);
export const useMotionEnabled = () => useMotionLevel() !== "off";

function motionAllowed(level: AnimationLevel) {
  return typeof document !== "undefined" && canAnimate(level, document.hidden,
    window.matchMedia("(prefers-reduced-motion: reduce)").matches);
}

/** Account preference, OS accessibility and background visibility share one policy. */
export default function MotionPolicy({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const level = animationLevelOf(user);
  const [environmentAllowed, setEnvironmentAllowed] = useState(() => motionAllowed(level));
  const enabled = level !== "off" && environmentAllowed;
  useLayoutEffect(() => {
    const root = document.documentElement;
    applyMotionPreference(root, level);
    return () => {
      root.removeAttribute("data-forwardx-motion-disabled");
      delete root.dataset.forwardxMotion;
    };
  }, [level]);
  useEffect(() => {
    const root = document.documentElement;
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => {
      root.toggleAttribute("data-forwardx-motion-paused", document.hidden);
      setEnvironmentAllowed(motionAllowed(level));
    };
    update();
    document.addEventListener("visibilitychange", update);
    media.addEventListener("change", update);
    return () => {
      document.removeEventListener("visibilitychange", update);
      media.removeEventListener("change", update);
      root.removeAttribute("data-forwardx-motion-paused");
    };
  }, [level]);
  const reduced = !enabled;
  return <MotionConfig reducedMotion={reduced ? "always" : "user"} transition={reduced ? { duration: 0, delay: 0 } : undefined}><MotionLevelContext.Provider value={enabled ? level : "off"}>{children}</MotionLevelContext.Provider></MotionConfig>;
}
