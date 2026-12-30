// A Google results experiment adds a second, floating AI composer. Limit
// this local presentation change to a small fixed footer on the results
// page. Never read form values, transmit page text or expose a JS message bridge.
export const hideSearchFooter = `(function () {
  if (window.top !== window || location.protocol !== "https:" ||
      !/^(www\\.)?google\\.com$/.test(location.hostname) || location.pathname !== "/search") return;
  var pending = false;
  function check() {
    pending = false;
    if (location.pathname !== "/search" || !document.body) return;
    var selector = '[placeholder="Ask anything" i],[aria-label="Ask anything" i],[title="Ask anything" i]';
    var h = window.innerHeight;
    var targets = new Set(document.querySelectorAll(selector));
    for (var dy = 20; dy <= 125; dy += 35) {
      for (var elem of document.elementsFromPoint(window.innerWidth/2, h-dy)) {
        if (elem.clientHeight <= 128 && elem.childElementCount < 8 && /^ask anything[.…]*$/i.test(elem.textContent.trim())) targets.add(elem);
      }
    }
    for (var target of targets) {
      for (var el = target; el && el !== document.body; el = el.parentElement) {
        var rect=el.getBoundingClientRect();
        if (rect.height>160) break;
        if (rect.height && rect.top >= h-190 && rect.top<h && /^(fixed|sticky)$/.test(getComputedStyle(el).position)) {
          el.style.setProperty('display','none','important');
          break;
        }
      }
    }
  }
  function schedule() {
    if (!pending) { pending = true; setTimeout(check,120); }
  }
  check();
  new MutationObserver(schedule).observe(document.documentElement,{childList:true,subtree:true});
  addEventListener('resize',schedule);
})();true;`;
