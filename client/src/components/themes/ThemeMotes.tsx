import { memo, useEffect, useRef } from "react";
import { useMotionEnabled } from "../MotionPolicy";

// Transform-only animation. The same stylesheet is scoped to the preview iframe when editing.
const particleStyle = `
.fx-lucent { position:fixed; inset:0; z-index:18; overflow:hidden; pointer-events:none; contain:strict; }
.fx-lucent i { position:absolute; top:103%; animation:fx-mote-drift linear infinite; }
.fx-lucent i::before { display:block; content:""; width:100%; height:100%; border-radius:50%;
  background:#bffff7; box-shadow:0 0 6px 2px #0ce8e5a1; animation:fx-mote-glint 3.5s ease-in-out infinite alternate; }
.fx-lucent i:nth-child(3n)::before { background:linear-gradient(135deg,#009fa9,#fff 48%,#6bffe8);
  clip-path:polygon(50% 0,60% 39%,100% 50%,60% 58%,50% 100%,40% 58%,0 50%,40% 39%); animation-duration:2.4s; }
.fx-lucent i:nth-child(2n)::before { animation-direction:alternate-reverse; animation-delay:-1.8s; }
@keyframes fx-mote-drift {
  0% { transform:translate3d(0,0,0); }
  40% { transform:translate3d(-7vw,-43vh,0); }
  75% { transform:translate3d(-4vw,-80vh,0); }
  100% { transform:translate3d(-11vw,-108vh,0); }
}
@keyframes fx-mote-glint {
  0% { opacity:.12; transform:scale(.45) rotate(-30deg); }
  100% { opacity:1; transform:scale(1) rotate(20deg); }
}
.fx-butterflies { position:fixed; inset:0; pointer-events:none; z-index:2147483646; overflow:hidden; }
.fx-butterflies b { position:absolute; width:0; height:0; }
.fx-butterflies i { position:absolute; display:block; filter:drop-shadow(0 1px 2px #08487582); animation:fx-wing-rise .78s ease-out both; }
.fx-butterflies i::before {
  content:""; display:block; width:21px; height:19px; margin:-10px;
  background:linear-gradient(120deg,#037791,#7dfff2 40%,#ffffeb 60%,#00b9d4);
  clip-path:var(--lucent-wings,polygon(50% 42%,0 0,20% 55%,10% 80%,35% 90%,50% 65%,65% 90%,90% 80%,80% 55%,100% 0));
  animation:fx-wing-flap .15s ease-in-out infinite alternate;
}
.fx-butterflies i:nth-child(2) { --dx:-36px; --dy:-42px; --angle:-36deg; animation-duration:.63s; }
.fx-butterflies i:nth-child(3) { --dx:45px; --dy:-27px; --angle:42deg; animation-duration:.58s; }
@keyframes fx-wing-flap { to { transform:scaleX(.35); } }
@keyframes fx-wing-rise {
  from { opacity:0; transform:scale(.3); }
  20% { opacity:1; }
  to { opacity:0; transform:translate(var(--dx,12px),var(--dy,-77px)) rotate(var(--angle,18deg)) scale(.75); }
}
@media (prefers-reduced-motion:reduce) { .fx-butterflies, .fx-lucent { display:none; } }
@media (max-width:767px) { .fx-lucent i:nth-child(n+14) { display:none; } }
`;

export default memo(function ThemeMotes({ preview = false }: { preview?: boolean }) {
  const enabled = useMotionEnabled();
  const layer = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const target = layer.current;
    if (!enabled || preview || !target) return;
    const flutter = (event: MouseEvent) => {
      if (event.button !== 0 || event.detail < 1) return;
      const burst = document.createElement("b");
      burst.style.left = event.clientX + "px";
      burst.style.top = event.clientY + "px";
      for (let i = 0; i < 3; i++) burst.append(document.createElement("i"));
      if (target.childElementCount >= 5) target.firstElementChild?.remove();
      target.append(burst);
      const timer = window.setTimeout(() => burst.remove(), 850);
      burst.firstElementChild?.addEventListener("animationend", () => {
        window.clearTimeout(timer);
        burst.remove();
      }, { once: true });
    };
    document.addEventListener("click", flutter, true);
    return () => document.removeEventListener("click", flutter, true);
  }, [enabled, preview]);
  if (!enabled) return null;
  return <>
    {!preview && <div className="fx-butterflies" ref={layer} aria-hidden="true" />}
    <div className="fx-lucent" aria-hidden="true">
      <style>{particleStyle}</style>
      {Array.from({ length: preview ? 12 : 32 }, (_, i) => {
        const size = ((i % 3 === 2 ? 9 : 2) + i * 7 % 4) * (preview ? .58 : 1);
        const duration = 15 + i * 13 % 10;
        return <i key={i} style={{
          left: (i * 37 % 110) + "%", width: size, height: size, opacity: .45 + (i * 11 % 40) / 100,
          animationDuration: duration + "s", animationDelay: -(i * 0.618 % 1) * duration + "s",
        }} />;
      })}
    </div>
  </>;
});
