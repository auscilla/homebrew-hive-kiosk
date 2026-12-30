/* Silent inactivity reset for the browse grid and game-detail screen only.
   Isolated from app.js: a parse error or failed load of this file cannot stop the kiosk page.
   No UI, no logging, no reload. Old Chromium-safe ES5. */
(function () {
  'use strict';

  try {
    var IDLE_MS = 3 * 60 * 1000;
    var VIDEO_IDLE_MS = 10 * 60 * 1000;
    var POLL_MS = 250;
    var lastActivity = new Date().getTime();
    var wasEligible = false;
    var resetting = false;
    var started = false;
    var lastScreenId = '';
    var lastTimeoutMs = IDLE_MS;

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

    function activeScreenId() {
      var screen = document.querySelector('.screen.active');
      return screen && screen.id ? screen.id : '';
    }

    /* Only the visible detail screen can count as a video page.
       Leftover iframe/video state must not change the list timeout. */
    function detailHasPreviewVideo() {
      var iframe;
      var video;
      if (activeScreenId() !== 'modal-checkout') return false;
      iframe = byId('preview-iframe');
      video = byId('preview-video');
      if (iframe && !iframe.classList.contains('hidden')) return true;
      if (video && !video.classList.contains('hidden')) return true;
      return false;
    }

    function idleTimeoutMs() {
      return detailHasPreviewVideo() ? VIDEO_IDLE_MS : IDLE_MS;
    }

    function overlayBlocks() {
      var i;
      for (i = 0; i < BLOCKING_IDS.length; i++) {
        if (isShown(byId(BLOCKING_IDS[i]))) return true;
      }
      return false;
    }

    function isEligible() {
      var id = activeScreenId();
      if (id !== 'screen-browse' && id !== 'modal-checkout') return false;
      if (overlayBlocks()) return false;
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
      var screenId;
      var timeoutMs;
      try {
        screenId = activeScreenId();
        timeoutMs = idleTimeoutMs();
        /* A screen or timeout change starts a fresh full timer, even with no input. */
        if (screenId !== lastScreenId || timeoutMs !== lastTimeoutMs) {
          lastScreenId = screenId;
          lastTimeoutMs = timeoutMs;
          wasEligible = false;
          markActivity();
          return;
        }
        eligible = isEligible();
        if (!eligible) {
          wasEligible = false;
          markActivity();
          return;
        }
        if (!wasEligible) {
          /* A blocking state just ended: start a fresh full applicable timer. */
          wasEligible = true;
          markActivity();
          return;
        }
        if ((nowMs() - lastActivity) >= timeoutMs) fireReset();
      } catch (e4) {}
    }

    function onInput() {
      try {
        markActivity();
      } catch (e5) {}
    }

    /* First tap into the YouTube player focuses the iframe and blurs this window.
       Count that as activity. Do not focus, blur, preventDefault, or touch leave-guard state. */
    function onWindowBlur() {
      var iframe;
      try {
        iframe = byId('preview-iframe');
        if (!iframe || iframe.classList.contains('hidden')) return;
        if (document.activeElement !== iframe) return;
        markActivity();
      } catch (e8) {}
    }

    function addListen(target, type, handler) {
      try {
        target.addEventListener(type, handler, { capture: true, passive: true });
      } catch (e6) {
        try {
          target.addEventListener(type, handler, true);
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
        addListen(window, events[i], onInput);
        addListen(document, events[i], onInput);
      }
      addListen(window, 'blur', onWindowBlur);
      lastScreenId = activeScreenId();
      lastTimeoutMs = idleTimeoutMs();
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
