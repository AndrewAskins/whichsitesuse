// Remembers where a visitor first came from (UTM tags, referring site, landing page) and adds it to
// the sign-up and sign-in links, which point at api.whichsitesuse.com, so a new account records its
// source (src/analytics/attribution.ts). Kept in this browser's local storage for 30 days; it's not a
// cookie and goes nowhere else. A visit with a source replaces an earlier one without.
(function () {
  var KEY = "wsu_first_touch";
  var MAX_AGE = 30 * 24 * 3600 * 1000;
  var UTM = ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"];

  function hasSource(t) {
    return Boolean(t && (t.utm_source || t.ref));
  }

  function stored() {
    try {
      var t = JSON.parse(localStorage.getItem(KEY) || "null");
      return t && Date.now() - t.at < MAX_AGE ? t : null;
    } catch (e) {
      return null;
    }
  }

  function thisVisit() {
    var t = { at: Date.now(), landing: location.pathname };
    try {
      var q = new URLSearchParams(location.search);
      UTM.forEach(function (k) {
        var v = q.get(k);
        if (v) t[k] = v.slice(0, 200);
      });
      if (!t.utm_source && q.get("ref")) t.utm_source = q.get("ref").slice(0, 200);
      if (document.referrer) {
        var r = new URL(document.referrer);
        if (!/(^|\.)whichsitesuse\.com$/i.test(r.hostname)) t.ref = r.origin + r.pathname;
      }
    } catch (e) {}
    return t;
  }

  var touch = stored();
  var visit = thisVisit();
  if (!touch || (!hasSource(touch) && hasSource(visit))) {
    touch = visit;
    try {
      localStorage.setItem(KEY, JSON.stringify(touch));
    } catch (e) {}
  }

  function decorate() {
    var links = document.querySelectorAll('a[href^="https://api.whichsitesuse.com/signup"], a[href^="https://api.whichsitesuse.com/login"]');
    for (var i = 0; i < links.length; i++) {
      try {
        var url = new URL(links[i].href);
        UTM.concat(["ref", "landing"]).forEach(function (k) {
          if (touch[k] && !url.searchParams.has(k)) url.searchParams.set(k, touch[k]);
        });
        links[i].href = url.toString();
      } catch (e) {}
    }
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", decorate);
  else decorate();
})();
