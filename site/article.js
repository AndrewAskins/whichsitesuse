// Article pages: builds the "On this page" rail from the numbered section labels, so the page itself
// stays the one source for section names, and marks the section being read. The rail shows on wide screens only (article.css).
(function () {
  var nav = document.querySelector(".article-toc");
  var sections = Array.prototype.slice.call(document.querySelectorAll(".article-section[id]"));
  if (!nav || sections.length < 3) return;

  var inner = document.createElement("div");
  inner.className = "toc-inner";
  var title = document.createElement("p");
  title.className = "label toc-title";
  title.textContent = nav.getAttribute("aria-label");
  var list = document.createElement("ol");
  var links = {};

  sections.forEach(function (section, i) {
    var label = section.querySelector(".rule-label");
    var heading = section.querySelector("h2");
    // "// 01  Side by side" -> number "01", name "Side by side"
    var text = (label ? label.textContent : heading ? heading.textContent : "").replace(/^\/\/\s*/, "").trim();
    var match = /^(\d+)\s+(.+)$/.exec(text);
    var a = document.createElement("a");
    a.href = "#" + section.id;
    var n = document.createElement("span");
    n.className = "toc-n";
    n.textContent = match ? match[1] : String(i + 1).padStart(2, "0");
    var name = document.createElement("span");
    name.textContent = match ? match[2] : text;
    a.appendChild(n);
    a.appendChild(name);
    var li = document.createElement("li");
    li.appendChild(a);
    list.appendChild(li);
    links[section.id] = a;
  });

  inner.appendChild(title);
  inner.appendChild(list);
  nav.appendChild(inner);
  nav.hidden = false;

  if (!("IntersectionObserver" in window)) return;
  var current = null;
  function mark(id) {
    if (id === current) return;
    if (current && links[current]) links[current].removeAttribute("aria-current");
    if (links[id]) links[id].setAttribute("aria-current", "true");
    current = id;
  }
  // A section counts as being read once its top passes the upper third of the screen.
  var observer = new IntersectionObserver(function () {
    var line = window.innerHeight / 3, active = sections[0].id;
    sections.forEach(function (s) { if (s.getBoundingClientRect().top <= line) active = s.id; });
    mark(active);
  }, { rootMargin: "0px 0px -66% 0px", threshold: [0, 1] });
  sections.forEach(function (s) { observer.observe(s); });
})();
