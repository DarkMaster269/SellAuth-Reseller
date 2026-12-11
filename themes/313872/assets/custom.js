/* Custom JavaScript. This file will not be overwritten by theme updates. */

/*
 * Cursor trail: interpolated dots along the pointer path.
 * Desktop pointers only, off for reduced motion, paused while the tab is hidden.
 * Dots are pooled, capped and animated with transform/opacity only.
 */
(() => {
  if (window.__saCursorTrail) return;
  if (!window.matchMedia("(pointer: fine)").matches) return;
  const motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
  if (motionQuery.matches) return;

  const SPACING = 14; // px between dots along the path
  const MAX_DOTS = 28;
  const LIFE = 720; // ms
  const DRIFT = 11; // px of upward travel over a dot's life
  const MAX_STEPS = 10; // spawns per pointer event, keeps fast flicks cheap

  const style = document.createElement("style");
  style.textContent = [
    ".sa-cursor-trail{position:fixed;inset:0;pointer-events:none;z-index:9998;contain:strict}",
    ".sa-cursor-trail-dot{position:absolute;left:0;top:0;width:7px;height:7px;margin:-3.5px 0 0 -3.5px;border-radius:50%;pointer-events:none;background:rgb(var(--cl-t-primary, 245 245 244));box-shadow:0 0 6px rgba(var(--cl-t-primary, 245 245 244), .45), 0 0 14px rgba(var(--cl-t-primary, 245 245 244), .16);will-change:transform,opacity}"
  ].join("");
  document.head.appendChild(style);

  const layer = document.createElement("div");
  layer.className = "sa-cursor-trail";
  layer.setAttribute("aria-hidden", "true");
  document.body.appendChild(layer);

  const free = [];
  const live = []; // { el, born, x, y, scale, opacity }
  let rafId = 0;
  let lastX = null;
  let lastY = null;
  let lastT = 0;
  let smoothedSpeed = 0;

  function acquire() {
    const el = free.pop() || document.createElement("span");
    el.className = "sa-cursor-trail-dot";
    layer.appendChild(el);
    return el;
  }

  function release(dot) {
    dot.el.remove();
    if (free.length < MAX_DOTS) free.push(dot.el);
  }

  function flush() {
    while (live.length) release(live.pop());
    if (rafId) cancelAnimationFrame(rafId);
    rafId = 0;
  }

  function frame(now) {
    rafId = 0;
    for (let i = live.length - 1; i >= 0; i--) {
      const dot = live[i];
      const t = (now - dot.born) / LIFE;
      if (t >= 1) {
        live.splice(i, 1);
        release(dot);
        continue;
      }
      const eased = 1 - (1 - t) * (1 - t); // ease-out for the drift
      const scale = dot.scale * (1 - 0.62 * t);
      const opacity = dot.opacity * (1 - t) * (1 - t * 0.25);
      dot.el.style.transform =
        "translate3d(" + dot.x + "px," + (dot.y - DRIFT * eased) + "px,0) scale(" + scale + ")";
      dot.el.style.opacity = opacity.toFixed(3);
    }
    if (live.length) rafId = requestAnimationFrame(frame);
  }

  function spawn(x, y, speed) {
    if (document.hidden) return;
    if (live.length >= MAX_DOTS) release(live.shift());
    // 0 = slow, 1 = fast flick; faster dots start smaller and fainter.
    const fast = Math.min(1, speed / 2.6);
    const dot = {
      el: acquire(),
      born: performance.now(),
      x: Math.round(x * 10) / 10,
      y: Math.round(y * 10) / 10,
      scale: 1 - 0.34 * fast,
      opacity: 0.92 - 0.42 * fast
    };
    dot.el.style.transform = "translate3d(" + dot.x + "px," + dot.y + "px,0) scale(" + dot.scale + ")";
    dot.el.style.opacity = dot.opacity.toFixed(3);
    live.push(dot);
    if (!rafId) rafId = requestAnimationFrame(frame);
  }

  function onMove(event) {
    if (document.hidden || event.pointerType === "touch") return;
    const x = event.clientX;
    const y = event.clientY;
    const t = event.timeStamp || performance.now();

    if (lastX === null) {
      lastX = x;
      lastY = y;
      lastT = t;
      return;
    }

    const dt = Math.max(1, t - lastT);
    const dist = Math.hypot(x - lastX, y - lastY);
    if (dist < 0.5) return;

    const speed = dist / dt;
    smoothedSpeed += (speed - smoothedSpeed) * 0.3;

    if (dist >= SPACING) {
      const steps = Math.min(MAX_STEPS, Math.floor(dist / SPACING));
      for (let i = 1; i <= steps; i++) {
        const k = (i * SPACING) / dist;
        spawn(lastX + (x - lastX) * k, lastY + (y - lastY) * k, smoothedSpeed);
      }
      // Continue from the last spawned dot so spacing survives event boundaries.
      const used = steps * SPACING;
      const k = used / dist;
      lastX += (x - lastX) * k;
      lastY += (y - lastY) * k;
    }

    lastT = t;
  }

  function onLeave(event) {
    if (event.relatedTarget) return; // still inside the document
    lastX = null;
    lastY = null;
    smoothedSpeed = 0;
  }

  function onVisibility() {
    if (document.hidden) flush();
  }

  function onMotionChange() {
    if (motionQuery.matches) destroy();
  }

  function destroy() {
    window.removeEventListener("mousemove", onMove);
    document.removeEventListener("mouseout", onLeave);
    document.removeEventListener("visibilitychange", onVisibility);
    if (motionQuery.removeEventListener) motionQuery.removeEventListener("change", onMotionChange);
    flush();
    layer.remove();
    style.remove();
    window.__saCursorTrail = null;
  }

  window.addEventListener("mousemove", onMove, { passive: true });
  document.addEventListener("mouseout", onLeave, { passive: true });
  document.addEventListener("visibilitychange", onVisibility, { passive: true });
  if (motionQuery.addEventListener) motionQuery.addEventListener("change", onMotionChange);

  window.__saCursorTrail = { destroy };
})();
