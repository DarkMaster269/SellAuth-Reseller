/* Custom JavaScript. This file will not be overwritten by theme updates. */

/* Cursor trail: small fading dots following the pointer (desktop only). */
(() => {
  if (!window.matchMedia("(pointer: fine)").matches) return;
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const MAX_DOTS = 22;
  const dots = [];
  const style = document.createElement("style");
  style.textContent =
    ".cursor-trail-dot{position:fixed;top:0;left:0;width:8px;height:8px;border-radius:9999px;pointer-events:none;z-index:9999;background:rgba(255,255,255,.85);transform:translate(-50%,-50%);transition:opacity .55s ease-out,transform .55s ease-out}";
  document.head.appendChild(style);
  let lastX = -100;
  let lastY = -100;
  window.addEventListener(
    "mousemove",
    (e) => {
      const dx = e.clientX - lastX;
      const dy = e.clientY - lastY;
      if (dx * dx + dy * dy < 900) return; // ~30px spacing
      lastX = e.clientX;
      lastY = e.clientY;
      const dot = document.createElement("span");
      dot.className = "cursor-trail-dot";
      dot.style.left = e.clientX + "px";
      dot.style.top = e.clientY + "px";
      document.body.appendChild(dot);
      dots.push(dot);
      requestAnimationFrame(() => {
        dot.style.opacity = "0";
        dot.style.transform = "translate(-50%,-50%) scale(.25)";
      });
      setTimeout(() => dot.remove(), 600);
      while (dots.length > MAX_DOTS) {
        const old = dots.shift();
        if (old) old.remove();
      }
    },
    { passive: true }
  );
})();
