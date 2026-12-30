/* Silent inactivity reset for the browse grid and game-detail screen only.
   Isolated from app.js: a parse error or failed load of this file cannot stop the kiosk page.
   No UI, no logging, no reload. Old Chromium-safe ES5. */
(function () {
  'use strict';

  try {
    var IDLE_MS = 3 * 60 * 1000;
    var POLL_MS = 250;
    var lastActivity = new Date().getTime();
    var wasEligible = false;
    var resetting = false;
    var started = false;

    var BLOCKING_IDS = [
      'modal-wishlist-view',
      'modal-lightbox',
      'modal-wishlist-auth',
      'modal-label-email',
      'modal-home-confirm',
      'modal-leave-guard',
      'keyboard-wrapper',
      'reset-pin-container'
    ];

    function nowMs() {
      return new Date().getTime();
    }

    function markActivity() {
      lastActivity = nowMs();
    }

    function byId(id) {
      return document.getElementById(id);
    }

    function isShown(node) {
      var style;
      if (!node) return false;
      if (node.classList && node.classList.contains('hidden')) return false;
      if (node.style && node.style.display === 'none') return false;
      try {
        style = window.getComputedStyle(node);
        if (style && (style.display === 'none' || style.visibility === 'hidden')) return false;
      } catch (e1) {}
      return true;
    }

    function previewBlocks() {
      var iframe = byId('preview-iframe');
      var video = byId('preview-video');
      var titleGuard = byId('preview-title-guard');
      var src;

      /* Previews live on the detail screen. Ignore leftover iframe/video state
         while that screen is hidden, or browse would never be eligible. */
      if (activeScreenId() !== 'modal-checkout') return false;

      if (iframe && !iframe.classList.contains('hidden')) return true;
      if (iframe) {
        src = iframe.getAttribute('src') || iframe.src || '';
        if (src && src !== 'about:blank' && isShown(iframe)) return true;
      }

      /* Visible or playing preview video counts as a game preview. */
      if (video && !video.classList.contains('hidden')) return true;
      if (video) {
        try {
          if (video.paused === false) return true;
        } catch (e2) {}
        if (isShown(video)) return true;
      }

      if (titleGuard && isShown(titleGuard)) return true;
      return false;
    }

    function overlayBlocks() {
      var i;
      for (i = 0; i < BLOCKING_IDS.length; i++) {
        if (isShown(byId(BLOCKING_IDS[i]))) return true;
      }
      return false;
    }

    function activeScreenId() {
      var screen = document.querySelector('.screen.active');
      return screen && screen.id ? screen.id : '';
    }

    function isEligible() {
      var id = activeScreenId();
      if (id !== 'screen-browse' && id !== 'modal-checkout') return false;
      if (overlayBlocks()) return false;
      if (previewBlocks()) return false;
      return true;
    }

    function fireReset() {
      if (resetting) return;
      if (!isEligible()) {
        wasEligible = false;
        markActivity();
        return;
      }
      resetting = true;
      try {
        if (typeof window.returnToKioskHome === 'function') {
          window.returnToKioskHome();
        }
      } catch (e3) {}
      resetting = false;
      wasEligible = false;
      markActivity();
    }

    function tick() {
      var eligible;
      try {
        eligible = isEligible();
        if (!eligible) {
          wasEligible = false;
          markActivity();
          return;
        }
        if (!wasEligible) {
          /* A blocking state just ended: start a fresh full 3 minutes. */
          wasEligible = true;
          markActivity();
          return;
        }
        if ((nowMs() - lastActivity) >= IDLE_MS) fireReset();
      } catch (e4) {}
    }

    function onInput() {
      try {
        markActivity();
      } catch (e5) {}
    }

    function addListen(target, type) {
      try {
        target.addEventListener(type, onInput, { capture: true, passive: true });
      } catch (e6) {
        try {
          target.addEventListener(type, onInput, true);
        } catch (e7) {}
      }
    }

    function start() {
      var events;
      var i;
      if (started) return;
      started = true;
      events = [
        'pointerdown',
        'touchstart',
        'touchmove',
        'mousedown',
        'click',
        'scroll',
        'wheel',
        'keydown',
        'keyup',
        'input'
      ];
      for (i = 0; i < events.length; i++) {
        addListen(window, events[i]);
        addListen(document, events[i]);
      }
      markActivity();
      setInterval(tick, POLL_MS);
    }

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', start);
    } else {
      start();
    }
  } catch (e) {
    /* never let the idle timer affect the kiosk */
  }
})();
