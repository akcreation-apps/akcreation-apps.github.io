(function () {
  'use strict';

  // ============== CONFIG ==============
  // Midnight of 29 Nov 2026 local time.
  var REVEAL_AT = new Date(2026, 10, 29, 0, 0, 0).getTime();

  var gate       = document.getElementById('countdown-gate');
  var experience = document.getElementById('experience');
  var cdH        = document.getElementById('cd-h');
  var cdM        = document.getElementById('cd-m');
  var cdS        = document.getElementById('cd-s');
  var peekBtn    = document.getElementById('peek-btn');

  function pad(n) { return (n < 10 ? '0' : '') + n; }

  function reveal() {
    if (!gate.classList.contains('hidden')) {
      gate.classList.add('hidden');
      gate.style.transition = 'opacity .6s ease';
      gate.style.opacity = '0';
      setTimeout(function () { gate.style.display = 'none'; }, 650);
    }
    experience.hidden = false;
    fireConfetti();
    initReveal();
  }

  function tick() {
    var diff = REVEAL_AT - Date.now();
    if (diff <= 0) { reveal(); return; }
    var h = Math.floor(diff / 3600000);
    var m = Math.floor((diff % 3600000) / 60000);
    var s = Math.floor((diff % 60000) / 1000);
    cdH.textContent = pad(h);
    cdM.textContent = pad(m);
    cdS.textContent = pad(s);
  }

  // ============== CONFETTI ==============
  function fireConfetti() {
    if (typeof confetti !== 'function') return;
    var colors = ['#ff4d8d', '#ff7ab8', '#ffb703', '#ffffff'];
    confetti({ particleCount: 120, spread: 80, origin: { y: .6 }, colors: colors });
    setTimeout(function () {
      confetti({ particleCount: 80, spread: 100, origin: { x: 0, y: .7 }, colors: colors });
      confetti({ particleCount: 80, spread: 100, origin: { x: 1, y: .7 }, colors: colors });
    }, 400);
  }

  // ============== SCROLL REVEAL ==============
  function miniBurst(el) {
    if (typeof confetti !== 'function') return;
    var r = el.getBoundingClientRect();
    var x = (r.left + r.width / 2) / window.innerWidth;
    var y = (r.top + r.height / 3) / window.innerHeight;
    confetti({
      particleCount: 24, spread: 55, startVelocity: 28, gravity: .9,
      scalar: .7, ticks: 90,
      origin: { x: x, y: y },
      colors: ['#ff4d8d', '#ff7ab8', '#ffb703', '#ffffff']
    });
  }

  function initReveal() {
    var items = document.querySelectorAll('.reveal');
    if (!('IntersectionObserver' in window)) {
      items.forEach(function (el) { el.classList.add('in'); });
      return;
    }
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (e) {
        if (e.isIntersecting) {
          e.target.classList.add('in');
          // mini confetti when timeline items or gift section enter
          if (e.target.classList.contains('t-item') || e.target.classList.contains('gift')) {
            miniBurst(e.target);
          }
          io.unobserve(e.target);
        }
      });
    }, { threshold: .18, rootMargin: '0px 0px -40px 0px' });
    items.forEach(function (el) { io.observe(el); });

    initTilt();
    initProgress();
  }

  // ============== SCROLL PROGRESS BAR ==============
  function initProgress() {
    var bar = document.querySelector('#scroll-progress > span');
    if (!bar) return;
    var ticking = false;
    function update() {
      var h = document.documentElement;
      var max = h.scrollHeight - h.clientHeight;
      var p = max > 0 ? (h.scrollTop / max) * 100 : 0;
      bar.style.width = p + '%';
      ticking = false;
    }
    window.addEventListener('scroll', function () {
      if (!ticking) { requestAnimationFrame(update); ticking = true; }
    }, { passive: true });
    update();
  }

  // ============== 3D PHOTO TILT (desktop pointer only) ==============
  function initTilt() {
    if (window.matchMedia('(hover: none)').matches) return;
    document.querySelectorAll('.t-photo').forEach(function (card) {
      var baseRotate = parseFloat(card.closest('.t-item') && card.closest('.t-item').getAttribute('data-reveal') === 'right' ? 1.8 : -1.5);
      card.addEventListener('mousemove', function (e) {
        var r = card.getBoundingClientRect();
        var x = (e.clientX - r.left) / r.width  - .5;
        var y = (e.clientY - r.top)  / r.height - .5;
        card.style.transform = 'perspective(800px) rotateX(' + (-y * 8) + 'deg) rotateY(' + (x * 10) + 'deg) scale(1.04)';
      });
      card.addEventListener('mouseleave', function () {
        card.style.transform = '';
      });
    });
  }

  // ============== FLIP CARDS ==============
  document.addEventListener('click', function (e) {
    var card = e.target.closest('.card');
    if (card) card.classList.toggle('flipped');
  });

  // ============== GIFT BOX ==============
  var giftBox = document.getElementById('gift-box');
  if (giftBox) {
    giftBox.addEventListener('click', function () {
      if (giftBox.classList.contains('opened')) return;
      playMusic(); // fresh user-gesture — autoplay-safe
      fireConfetti();
      setTimeout(function () {
        giftBox.classList.add('opened');
        setTimeout(function () {
          var msg = document.getElementById('gift-message');
          msg.hidden = false;
          msg.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }, 500);
      }, 120);
    });
  }

  // ============== MUSIC TOGGLE ==============
  var musicBtn = document.getElementById('music-toggle');
  var audio    = document.getElementById('bg-music');

  var TARGET_VOLUME = 0.25; // soft background — feel, don't shout
  // iOS Safari ignores audio.volume (always 1.0). Detect and skip fades there.
  var IS_IOS = /iPad|iPhone|iPod/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  var CAN_FADE = !IS_IOS;

  function fadeTo(target, ms) {
    if (!audio || !CAN_FADE) { if (audio) audio.volume = target; return; }
    var start = audio.volume;
    var t0 = performance.now();
    function step(now) {
      var k = Math.min(1, (now - t0) / ms);
      audio.volume = start + (target - start) * k;
      if (k < 1) requestAnimationFrame(step);
    }
    requestAnimationFrame(step);
  }

  function playMusic() {
    if (!audio) return;
    if (CAN_FADE) audio.volume = 0;
    var p = audio.play();
    if (p && typeof p.then === 'function') {
      p.then(function () {
        if (musicBtn) musicBtn.classList.add('playing');
        fadeTo(TARGET_VOLUME, 1200);
      }).catch(function () { /* no music.mp3 yet or blocked */ });
    } else if (musicBtn) {
      musicBtn.classList.add('playing');
      fadeTo(TARGET_VOLUME, 1200);
    }
  }
  function pauseMusic() {
    if (!audio) return;
    fadeTo(0, 400);
    setTimeout(function () { audio.pause(); audio.volume = TARGET_VOLUME; }, 420);
    if (musicBtn) musicBtn.classList.remove('playing');
  }
  if (audio) {
    audio.addEventListener('play',  function () { if (musicBtn) musicBtn.classList.add('playing'); });
    audio.addEventListener('pause', function () { if (musicBtn) musicBtn.classList.remove('playing'); });
    audio.addEventListener('ended', function () { if (musicBtn) musicBtn.classList.remove('playing'); });
  }
  if (musicBtn && audio) {
    musicBtn.addEventListener('click', function () {
      if (audio.paused) playMusic(); else pauseMusic();
    });
  }

  // Auto-start music on first gesture — fresh user gesture, autoplay-safe (incl. iOS Safari).
  // iOS requires the play() call to be synchronous inside the gesture handler, and the
  // audio element to have been "touched" (load()) during that gesture.
  var musicArmed = false;
  function armMusic() {
    if (musicArmed || !audio) return;
    musicArmed = true;
    try {
      // iOS: priming the element inside the gesture unlocks it for later async play.
      if (audio.readyState < 2) { audio.load(); }
      audio.muted = false;
      if (CAN_FADE) audio.volume = 0;
      var p = audio.play();
      if (p && typeof p.then === 'function') {
        p.then(function () {
          if (musicBtn) musicBtn.classList.add('playing');
          fadeTo(TARGET_VOLUME, 1200);
        }).catch(function () {
          // if blocked, allow re-arm on next real tap
          musicArmed = false;
        });
      } else {
        if (musicBtn) musicBtn.classList.add('playing');
        fadeTo(TARGET_VOLUME, 1200);
      }
    } catch (e) {
      musicArmed = false;
    }
    if (musicArmed) {
      window.removeEventListener('scroll',      armMusic);
      window.removeEventListener('wheel',       armMusic);
      window.removeEventListener('touchstart',  armMusic);
      window.removeEventListener('touchend',    armMusic);
      window.removeEventListener('pointerdown', armMusic);
      window.removeEventListener('click',       armMusic);
      window.removeEventListener('keydown',     armMusic);
    }
  }
  // Cover every gesture type — touch, pointer, mouse, keyboard, scroll.
  window.addEventListener('touchstart',  armMusic, { passive: true });
  window.addEventListener('touchend',    armMusic, { passive: true });
  window.addEventListener('pointerdown', armMusic, { passive: true });
  window.addEventListener('click',       armMusic, { passive: true });
  window.addEventListener('wheel',       armMusic, { passive: true });
  window.addEventListener('scroll',      armMusic, { passive: true });
  window.addEventListener('keydown',     armMusic);

  // ============== PEEK BUTTON ==============
  if (peekBtn) {
    peekBtn.addEventListener('click', reveal);
  }

  // ============== BOOT ==============
  if (Date.now() >= REVEAL_AT) {
    reveal();
  } else {
    tick();
    setInterval(tick, 1000);
  }
})();
