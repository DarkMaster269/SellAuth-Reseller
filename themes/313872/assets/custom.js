/* Custom JavaScript. This file will not be overwritten by theme updates. */

/*
 * Cursor trail v2: a glowing cursor core plus a comet tail of sparkle dots.
 * Desktop pointers only, off for reduced motion, paused while the tab is hidden.
 * Dots are pooled, capped and animated with transform/opacity only.
 */
(() => {
  if (window.__saCursorTrail) return;
  if (!window.matchMedia("(pointer: fine)").matches) return;
  const motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
  if (motionQuery.matches) return;

  const SPACING = 10; // px between dots along the path
  const MAX_DOTS = 36;
  const LIFE = 860; // ms
  const DRIFT = 15; // px of upward travel over a dot's life
  const MAX_STEPS = 12; // spawns per pointer event, keeps fast flicks cheap

  const style = document.createElement("style");
  style.textContent = [
    ".sa-cursor-trail{position:fixed;inset:0;pointer-events:none;z-index:9998;contain:strict}",
    ".sa-cursor-trail-dot{position:absolute;left:0;top:0;width:10px;height:10px;margin:-5px 0 0 -5px;border-radius:50%;pointer-events:none;background:rgb(var(--cl-t-primary, 255 255 255));box-shadow:0 0 9px rgba(var(--cl-t-primary, 255 255 255), .8), 0 0 24px rgba(var(--cl-t-primary, 255 255 255), .35);visibility:hidden;opacity:0}",
    ".sa-cursor-core{position:absolute;left:0;top:0;width:11px;height:11px;margin:-5.5px 0 0 -5.5px;border-radius:50%;pointer-events:none;background:rgb(var(--cl-t-primary, 255 255 255));box-shadow:0 0 12px rgba(var(--cl-t-primary, 255 255 255), 1), 0 0 34px rgba(var(--cl-t-primary, 255 255 255), .5), 0 0 70px rgba(var(--cl-t-primary, 255 255 255), .2);opacity:0;transform:translate3d(-100px,-100px,0);transition:transform .09s linear,opacity .28s ease,scale .2s ease;will-change:transform,opacity}",
    ".sa-cursor-core.is-active{opacity:1}",
    ".sa-cursor-core.is-rest{opacity:.45;scale:.8}"
  ].join("");
  document.head.appendChild(style);

  const layer = document.createElement("div");
  layer.className = "sa-cursor-trail";
  layer.setAttribute("aria-hidden", "true");
  document.body.appendChild(layer);

  const core = document.createElement("span");
  core.className = "sa-cursor-core";
  core.setAttribute("aria-hidden", "true");
  layer.appendChild(core);

  const free = [];
  const live = []; // { el, born, x, y, scale, opacity }
  let rafId = 0;
  let restTimer = 0;
  let corePlaced = false;
  let lastX = null;
  let lastY = null;
  let lastT = 0;
  let smoothedSpeed = 0;

  function acquire() {
    let el = free.pop();
    if (!el) {
      el = document.createElement("span");
      el.className = "sa-cursor-trail-dot";
      layer.appendChild(el);
    }
    el.style.visibility = "visible";
    return el;
  }

  function release(dot) {
    dot.el.style.visibility = "hidden";
    dot.el.style.opacity = "0";
    if (free.length < MAX_DOTS) free.push(dot.el);
  }

  function flush() {
    while (live.length) release(live.pop());
    if (rafId) cancelAnimationFrame(rafId);
    rafId = 0;
    core.classList.remove("is-active", "is-rest");
    if (restTimer) {
      clearTimeout(restTimer);
      restTimer = 0;
    }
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
      const scale = dot.scale * (1 - 0.55 * t);
      const opacity = dot.opacity * Math.pow(1 - t, 0.95);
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
    const fast = Math.min(1, speed / 2.4);
    const dot = {
      el: acquire(),
      born: performance.now(),
      x: Math.round(x * 10) / 10,
      y: Math.round(y * 10) / 10,
      scale: 1 - 0.32 * fast,
      opacity: 1 - 0.35 * fast
    };
    dot.el.style.transform = "translate3d(" + dot.x + "px," + dot.y + "px,0) scale(" + dot.scale + ")";
    dot.el.style.opacity = dot.opacity.toFixed(3);
    live.push(dot);
    if (!rafId) rafId = requestAnimationFrame(frame);
  }

  function moveCore(x, y) {
    if (!corePlaced) {
      core.style.transition = "none";
      core.style.transform = "translate3d(" + x + "px," + y + "px,0)";
      // Force a style flush so the next transform animates from here.
      void core.offsetWidth;
      core.style.transition = "";
      corePlaced = true;
    } else {
      core.style.transform = "translate3d(" + x + "px," + y + "px,0)";
    }
    core.classList.add("is-active");
    core.classList.remove("is-rest");
    if (restTimer) clearTimeout(restTimer);
    restTimer = setTimeout(() => {
      core.classList.remove("is-active");
      core.classList.add("is-rest");
      restTimer = 0;
    }, 240);
  }

  function onMove(event) {
    if (document.hidden || event.pointerType === "touch") return;
    const x = event.clientX;
    const y = event.clientY;
    const t = event.timeStamp || performance.now();

    moveCore(x, y);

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
    core.classList.remove("is-active", "is-rest");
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
