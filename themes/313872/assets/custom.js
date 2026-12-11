/* Custom JavaScript. This file will not be overwritten by theme updates. */

/*
 * Cursor follower: a single soft glowing dot that trails the pointer.
 * No trail particles. The dot stays exactly where the pointer was left;
 * when idle it only dims/scales in place (never recenters).
 * Desktop pointers only, off for reduced motion, paused while hidden.
 */
(() => {
  if (window.__saCursorDot) return;
  if (!window.matchMedia("(pointer: fine)").matches) return;
  const motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
  if (motionQuery.matches) return;

  const style = document.createElement("style");
  style.textContent =
    ".sa-cursor-dot{position:fixed;left:0;top:0;width:11px;height:11px;margin:-5.5px 0 0 -5.5px;border-radius:50%;pointer-events:none;z-index:9999;background:rgb(var(--cl-t-primary, 255 255 255));box-shadow:0 0 12px rgba(var(--cl-t-primary, 255 255 255), 1), 0 0 34px rgba(var(--cl-t-primary, 255 255 255), .5), 0 0 70px rgba(var(--cl-t-primary, 255 255 255), .2);opacity:0;will-change:transform,opacity}";
  document.head.appendChild(style);

  const dot = document.createElement("span");
  dot.className = "sa-cursor-dot";
  dot.setAttribute("aria-hidden", "true");
  document.body.appendChild(dot);

  let rafId = 0;
  let restTimer = 0;
  let shown = false;
  let curX = -100;
  let curY = -100;
  let targetX = -100;
  let targetY = -100;

  function render(scale, opacity) {
    dot.style.transform =
      "translate3d(" + curX.toFixed(1) + "px," + curY.toFixed(1) + "px,0) scale(" + scale + ")";
    dot.style.opacity = String(opacity);
  }

  function frame() {
    rafId = 0;
    const dx = targetX - curX;
    const dy = targetY - curY;
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) {
      curX = targetX;
      curY = targetY;
      render(1, 1);
      return; // settled: stop the loop, dot stays put
    }
    curX += dx * 0.35;
    curY += dy * 0.35;
    render(1, 1);
    rafId = requestAnimationFrame(frame);
  }

  function onMove(event) {
    if (document.hidden || event.pointerType === "touch") return;
    targetX = event.clientX;
    targetY = event.clientY;
    if (!shown) {
      // First sighting: appear exactly at the pointer, no fly-in from elsewhere.
      curX = targetX;
      curY = targetY;
      shown = true;
      render(1, 1);
    }
    dot.style.transition = "opacity .28s ease";
    dot.style.scale = "1";
    render(1, 1);
    if (!rafId) rafId = requestAnimationFrame(frame);
    if (restTimer) clearTimeout(restTimer);
    restTimer = setTimeout(() => {
      // Idle: dim/shrink IN PLACE at the last pointer position.
      dot.style.transition = "opacity .28s ease, scale .2s ease";
      dot.style.scale = ".8";
      dot.style.opacity = ".45";
      restTimer = 0;
    }, 240);
  }

  function onLeave(event) {
    if (event.relatedTarget) return; // still inside the document
    shown = false;
    if (restTimer) clearTimeout(restTimer);
    restTimer = 0;
    if (rafId) cancelAnimationFrame(rafId);
    rafId = 0;
    dot.style.opacity = "0";
  }

  function onEnter(event) {
    // Re-entry: snap to the pointer so the dot never flies across the screen.
    shown = false;
    onMove(event);
  }

  function onVisibility() {
    if (document.hidden) {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = 0;
      dot.style.opacity = "0";
      shown = false;
    }
  }

  function onMotionChange() {
    if (motionQuery.matches) destroy();
  }

  function destroy() {
    window.removeEventListener("mousemove", onMove);
    document.removeEventListener("mouseenter", onEnter);
    document.removeEventListener("mouseout", onLeave);
    document.removeEventListener("visibilitychange", onVisibility);
    if (motionQuery.removeEventListener) motionQuery.removeEventListener("change", onMotionChange);
    if (rafId) cancelAnimationFrame(rafId);
    if (restTimer) clearTimeout(restTimer);
    dot.remove();
    style.remove();
    window.__saCursorDot = null;
  }

  window.addEventListener("mousemove", onMove, { passive: true });
  document.addEventListener("mouseenter", onEnter, { passive: true });
  document.addEventListener("mouseout", onLeave, { passive: true });
  document.addEventListener("visibilitychange", onVisibility, { passive: true });
  if (motionQuery.addEventListener) motionQuery.addEventListener("change", onMotionChange);

  window.__saCursorDot = { destroy };
})();
