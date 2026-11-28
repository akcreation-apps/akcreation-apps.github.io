/* ===== Anil Kumar Sahoo — Portfolio script ===== */

const WA_NUM = "917749984274";
const WA_MSG = "Hi Anil! I came across your portfolio and would like to connect.";

function wa() {
  window.location.href = "https://wa.me/" + WA_NUM + "?text=" + encodeURIComponent(WA_MSG);
}
window.wa = wa;

document.addEventListener("DOMContentLoaded", () => {
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  /* Hamburger / drawer */
  const hamburger = document.getElementById("hamburger");
  const drawer    = document.getElementById("navDrawer");
  if (hamburger && drawer) {
    hamburger.addEventListener("click", () => {
      drawer.classList.toggle("open");
      hamburger.querySelector("i").className = drawer.classList.contains("open") ? "fas fa-times" : "fas fa-bars";
    });
  }
  window.closeNav = function () {
    if (!drawer || !hamburger) return;
    drawer.classList.remove("open");
    hamburger.querySelector("i").className = "fas fa-bars";
  };

  /* Scroll progress + navbar state */
  const navbar = document.getElementById("navbar");
  const progress = document.getElementById("scrollProgress");
  let ticking = false;
  function onScroll() {
    const h = document.documentElement;
    const scrolled = h.scrollTop;
    const max = h.scrollHeight - h.clientHeight;
    if (progress) progress.style.width = (max > 0 ? (scrolled / max * 100) : 0) + "%";
    if (navbar) navbar.classList.toggle("scrolled", scrolled > 60);
    ticking = false;
  }
  window.addEventListener("scroll", () => {
    if (!ticking) { requestAnimationFrame(onScroll); ticking = true; }
  }, { passive: true });
  onScroll();

  /* Rotating headline typewriter */
  (function typewriter(){
    const el = document.getElementById("rotator");
    if (!el || reducedMotion) return;
    const words = [
      "scalable backends",
      "serverless systems",
      "LLM pipelines",
      "AI workflows",
      "cloud-native APIs"
    ];
    let wi = 0, ci = 0, deleting = false;
    function tick() {
      const word = words[wi];
      if (!deleting) {
        ci++;
        el.textContent = word.slice(0, ci);
        if (ci === word.length) { deleting = true; return setTimeout(tick, 1600); }
      } else {
        ci--;
        el.textContent = word.slice(0, ci);
        if (ci === 0) { deleting = false; wi = (wi + 1) % words.length; return setTimeout(tick, 220); }
      }
      setTimeout(tick, deleting ? 40 : 80);
    }
    tick();
  })();

  /* 3D tilt on hover */
  (function tilt(){
    if (reducedMotion || !window.matchMedia('(hover: hover)').matches) return;
    document.querySelectorAll('.tilt').forEach(card => {
      card.addEventListener('mousemove', (e) => {
        const r = card.getBoundingClientRect();
        const x = e.clientX - r.left;
        const y = e.clientY - r.top;
        const rx = ((y / r.height) - 0.5) * -5;
        const ry = ((x / r.width) - 0.5) * 5;
        card.style.transform = `translateY(-6px) perspective(900px) rotateX(${rx}deg) rotateY(${ry}deg)`;
        card.style.setProperty('--mx', x + 'px');
        card.style.setProperty('--my', y + 'px');
      });
      card.addEventListener('mouseleave', () => { card.style.transform = ''; });
    });
  })();

  /* Scroll-in animations */
  const io = new IntersectionObserver((entries) => {
    entries.forEach((entry, i) => {
      if (entry.isIntersecting) {
        setTimeout(() => entry.target.classList.add("on"), i * 70);
        io.unobserve(entry.target);
      }
    });
  }, { threshold: 0.08 });
  document.querySelectorAll(".fi").forEach(el => io.observe(el));

  /* Stat counter animation */
  (function counters(){
    const nums = document.querySelectorAll('.stat-num[data-count]');
    if (!nums.length) return;
    const co = new IntersectionObserver((entries) => {
      entries.forEach(entry => {
        if (!entry.isIntersecting) return;
        const el = entry.target;
        const target = parseInt(el.dataset.count, 10);
        const suffix = el.dataset.suffix || '';
        const dur = reducedMotion ? 0 : 1200;
        const start = performance.now();
        function step(now) {
          const p = Math.min(1, (now - start) / Math.max(1, dur));
          const v = Math.round(target * (1 - Math.pow(1 - p, 3)));
          el.textContent = v + suffix;
          if (p < 1) requestAnimationFrame(step);
        }
        requestAnimationFrame(step);
        co.unobserve(el);
      });
    }, { threshold: 0.4 });
    nums.forEach(n => co.observe(n));
  })();
});
