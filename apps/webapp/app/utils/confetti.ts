// The logo's green-to-yellow gradient. On light backgrounds the yellow end is invisible,
// so light themes use the green end and deeper greens.
const DARK_THEME_COLORS = ["#41FF54", "#A8FF53", "#E7FF52"];
const LIGHT_THEME_COLORS = ["#41FF54", "#82D134", "#5E932A"];

const PIECES = 70;
const DURATION_MS = 1600;
const STEPS = 16;
const DRAG = 3;
const GRAVITY = 400;

type Velocity = { vx: number; vy: number };

/** A piece's offsets over the animation: flung sideways, slowed by drag, then falling. */
export function confettiPath({ vx, vy }: Velocity, durationMs = DURATION_MS, steps = STEPS) {
  return Array.from({ length: steps + 1 }, (_, step) => {
    const t = (step / steps) * (durationMs / 1000);
    const travelled = (1 - Math.exp(-DRAG * t)) / DRAG;
    return { x: vx * travelled, y: vy * travelled + 0.5 * GRAVITY * t * t };
  });
}

/** Where the input's text starts and ends on screen, at its vertical middle. */
function textEdges(input: HTMLInputElement) {
  const box = input.getBoundingClientRect();
  const style = getComputedStyle(input);
  const context = document.createElement("canvas").getContext("2d");
  if (context) context.font = style.font;
  const width = context?.measureText(input.value).width ?? 0;
  const left = box.left + parseFloat(style.paddingLeft) + parseFloat(style.borderLeftWidth);
  return { left, right: Math.min(left + width, box.right), y: box.top + box.height / 2 };
}

/**
 * Shoots confetti up and out from both ends of the input's text, towards the top corners.
 * Does nothing for people who prefer less motion.
 */
export function burstConfetti(input: HTMLInputElement) {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

  const theme = document.documentElement.dataset.theme;
  const colors = theme === "light" || theme === "white" ? LIGHT_THEME_COLORS : DARK_THEME_COLORS;
  const edges = textEdges(input);

  for (let i = 0; i < PIECES; i++) {
    const side = i % 2 === 0 ? -1 : 1;
    const size = 5 + Math.random() * 5;
    const piece = document.createElement("span");
    Object.assign(piece.style, {
      position: "fixed",
      left: `${side < 0 ? edges.left : edges.right}px`,
      top: `${edges.y + (Math.random() - 0.5) * 8}px`,
      width: `${size}px`,
      height: `${size * 0.45}px`,
      background: colors[i % colors.length],
      borderRadius: "1px",
      pointerEvents: "none",
      zIndex: "9999",
    });
    document.body.appendChild(piece);

    // 25–70° above the horizontal: up and out, towards the top-left and top-right corners.
    const angle = ((25 + Math.random() * 45) * Math.PI) / 180;
    const speed = 500 + Math.random() * 700;
    const path = confettiPath({ vx: side * speed * Math.cos(angle), vy: -speed * Math.sin(angle) });
    const spin = (Math.random() - 0.5) * 1440;
    const animation = piece.animate(
      path.map(({ x, y }, step) => {
        const progress = step / STEPS;
        return {
          transform: `translate(${x}px, ${y}px) rotate(${spin * progress}deg)`,
          opacity: progress < 0.6 ? 1 : 1 - (progress - 0.6) / 0.4,
        };
      }),
      { duration: DURATION_MS * (0.8 + Math.random() * 0.3), easing: "linear" }
    );
    const remove = () => piece.remove();
    animation.onfinish = remove;
    animation.oncancel = remove;
  }
}
