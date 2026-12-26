(function () {
  "use strict";

  // ---------- State ----------
  const HL_ALL = "bqf-all";
  const HL_CUR = "bqf-current";
  const MAX_MATCHES = 10000;
  const hasHighlightApi =
    typeof Highlight !== "undefined" &&
    typeof CSS !== "undefined" &&
    !!CSS.highlights;

  let matches = []; // Range[]
  let currentIndex = 0; // 1-based
  let caseSensitive = false;
  let entireWord = false;
  let isBarOpen = false;
  let searchTimeout = null;

  // Website activation settings. Default: enabled everywhere unless blacklisted.
  let siteFilterMode = "blacklist";
  let siteFilterDomains = [];

  function normalizeDomain(value) {
    let candidate = String(value || "").trim().toLowerCase();
    if (!candidate) return "";
    candidate = candidate.replace(/^\*\./, "").replace(/^\./, "");
    try {
      const url = new URL(candidate.includes("://") ? candidate : `https://${candidate}`);
      return url.hostname.replace(/\.$/, "");
    } catch (e) {
      return candidate.split(/[/?#]/)[0].replace(/:\d+$/, "").replace(/\.$/, "");
    }
  }

  function domainMatches(hostname, domain) {
    return hostname === domain || hostname.endsWith(`.${domain}`);
  }

  function isSiteEnabled() {
    const host = String(location.hostname || "").toLowerCase();
    const matches = siteFilterDomains.some((entry) => {
      const domain = normalizeDomain(entry);
      return domain && domainMatches(host, domain);
    });

    if (siteFilterMode === "whitelist") {
      return matches;
    }
    return !matches;
  }

  // Read saved settings and react immediately when the user changes them in the popup.
  try {
    browser.storage.local.get({
      siteFilterMode: "blacklist",
      siteFilterDomains: []
    }).then((settings) => {
      siteFilterMode = settings.siteFilterMode === "whitelist" ? "whitelist" : "blacklist";
      siteFilterDomains = Array.isArray(settings.siteFilterDomains) ? settings.siteFilterDomains : [];
    }).catch(() => {});
    browser.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== "local") return;
      if (changes.siteFilterMode) {
        siteFilterMode = changes.siteFilterMode.newValue === "whitelist" ? "whitelist" : "blacklist";
      }
      if (changes.siteFilterDomains) {
        siteFilterDomains = Array.isArray(changes.siteFilterDomains.newValue)
          ? changes.siteFilterDomains.newValue
          : [];
      }
      if (!isSiteEnabled() && isBarOpen) hideBar();
    });
  } catch (e) {}

  // ---------- UI ----------
  const bar = document.createElement("div");
  bar.id = "better-find-bar";
  bar.classList.add("hidden");
  const msg = (key, fallback, substitutions = []) => {
    try {
      // Firefox's i18n API performs $1, $2, etc. substitution itself.
      // Passing no substitutions for matchCount causes the placeholders to
      // become "null", so always pass the values when formatting the counter.
      const translated = browser.i18n.getMessage(key, substitutions);
      if (translated) return translated;
    } catch (e) {}

    // Keep a useful fallback if the i18n API is unavailable.
    let result = fallback;
    substitutions.forEach((value, index) => {
      result = result.replaceAll(`$${index + 1}`, String(value));
    });
    return result;
  };

  bar.innerHTML = `
    <input type="text" id="better-find-input" autocomplete="off" spellcheck="false">
    <button id="better-find-prev">←</button>
    <button id="better-find-next">→</button>
    <span id="better-find-count"></span>
    <div id="better-find-options">
      <label><input type="checkbox" id="better-find-case"> <span id="better-find-case-label"></span></label>
      <label><input type="checkbox" id="better-find-word"> <span id="better-find-word-label"></span></label>
    </div>
    <button id="better-find-close">×</button>
  `;
  document.documentElement.appendChild(bar);

  const input = bar.querySelector("#better-find-input");
  const prevBtn = bar.querySelector("#better-find-prev");
  const nextBtn = bar.querySelector("#better-find-next");
  const countEl = bar.querySelector("#better-find-count");
  const caseCb = bar.querySelector("#better-find-case");
  const wordCb = bar.querySelector("#better-find-word");
  const closeBtn = bar.querySelector("#better-find-close");

  input.placeholder = msg("findPlaceholder", "Find in page…");
  prevBtn.title = msg("previousTitle", "Previous (←, Shift+Tab or Shift+Enter)");
  nextBtn.title = msg("nextTitle", "Next (→, Tab or Enter)");
  closeBtn.title = msg("closeTitle", "Close (Esc)");
  bar.querySelector("#better-find-case-label").textContent = msg("caseLabel", "Case");
  bar.querySelector("#better-find-word-label").textContent = msg("wholeWordLabel", "Whole word");

  function updateCount(error) {
    const count = matches.length;
    if (error) {
      countEl.textContent = msg("error", "Error");
      countEl.title = error;
    } else if (count === 0) {
      countEl.textContent = msg("zeroCount", "0 of 0");
      countEl.title = "";
    } else {
      countEl.textContent = msg("matchCount", "$1 of $2", [String(currentIndex), String(count)]);
      countEl.title = "";
    }
    prevBtn.disabled = count === 0;
    nextBtn.disabled = count === 0;
  }

  // ---------- Highlighting (own implementation, no browser.find) ----------
  const highlightDocuments = new Set([document]);

  function removeHighlights() {
    for (const doc of highlightDocuments) {
      const view = doc.defaultView;
      try {
        if (view && view.CSS && view.CSS.highlights) {
          view.CSS.highlights.delete(HL_ALL);
          view.CSS.highlights.delete(HL_CUR);
        }
      } catch (e) {}
      try {
        const sel = view && view.getSelection();
        if (sel) sel.removeAllRanges();
      } catch (e) {}
    }
    highlightDocuments.clear();
    highlightDocuments.add(document);
  }

  function ensureHighlightStyles(scope) {
    if (!scope) return;
    try {
      if (scope.querySelector && scope.querySelector("#better-find-highlight-styles")) return;
      const doc = scope.nodeType === Node.DOCUMENT_NODE ? scope : scope.ownerDocument;
      if (!doc) return;
      const style = doc.createElement("style");
      style.id = "better-find-highlight-styles";
      style.textContent = `
        ::highlight(bqf-all) { background-color: #ffe900; color: #15141a; }
        ::highlight(bqf-current) { background-color: #9059ff; color: #ffffff; }
      `;
      const target = scope.nodeType === Node.DOCUMENT_NODE
        ? (scope.head || scope.documentElement)
        : scope;
      target.appendChild(style);
    } catch (e) {}
  }

  function paintAll() {
    const byDocument = new Map();
    for (const range of matches) {
      const doc = range.startContainer.ownerDocument || document;
      if (!byDocument.has(doc)) byDocument.set(doc, []);
      byDocument.get(doc).push(range);
    }
    for (const [doc, ranges] of byDocument) {
      const view = doc.defaultView;
      ensureHighlightStyles(doc);
      for (const range of ranges) {
        const root = range.startContainer.getRootNode();
        if (root && root.nodeType === Node.DOCUMENT_FRAGMENT_NODE && root.host) {
          ensureHighlightStyles(root);
        }
      }
      try {
        if (!view || !view.CSS || !view.CSS.highlights || !view.Highlight) continue;
        const all = new view.Highlight(...ranges);
        all.priority = 0;
        view.CSS.highlights.set(HL_ALL, all);
        highlightDocuments.add(doc);
      } catch (e) {
        console.warn("Better Quick Find: highlight failed", e);
      }
    }
  }

  function paintCurrent() {
    const range = matches[currentIndex - 1];
    if (!range) return;
    const doc = range.startContainer.ownerDocument || document;
    const view = doc.defaultView;
    try {
      if (view && view.CSS && view.CSS.highlights && view.Highlight) {
        const cur = new view.Highlight(range);
        cur.priority = 1;
        view.CSS.highlights.set(HL_CUR, cur);
        highlightDocuments.add(doc);
      } else {
        // Fallback for browsers without the CSS Custom Highlight API.
        const sel = view && view.getSelection();
        if (sel) {
          sel.removeAllRanges();
          sel.addRange(range);
        }
      }
    } catch (e) {
      console.warn("Better Quick Find: highlight failed", e);
    }
    scrollToMatch(range);
  }

  function scrollToMatch(range) {
    try {
      const topMargin = 80;
      const bottomMargin = 140; // keep clear of the find bar
      const view = range.startContainer.ownerDocument.defaultView || window;
      let rect = range.getBoundingClientRect();
      if (rect.top < topMargin || rect.bottom > view.innerHeight - bottomMargin) {
        const el = range.startContainer.parentElement;
        if (el) el.scrollIntoView({ block: "center", inline: "nearest" });
        rect = range.getBoundingClientRect();
        if (rect.top < topMargin || rect.bottom > view.innerHeight - bottomMargin) {
          view.scrollBy(0, rect.top + rect.height / 2 - view.innerHeight / 2);
        }
      }
    } catch (e) {}
  }

  // ---------- Searching ----------
  const SKIP_SELECTOR =
    "script,style,noscript,textarea,select,template,#better-find-bar";

  const blockCache = new Map();
  function blockOf(el) {
    let cur = el;
    let result = null;
    const chain = [];
    while (cur && cur.nodeType === Node.ELEMENT_NODE) {
      if (blockCache.has(cur)) {
        result = blockCache.get(cur);
        break;
      }
      chain.push(cur);
      const view = cur.ownerDocument && cur.ownerDocument.defaultView;
      let display = "block";
      try { display = view.getComputedStyle(cur).display; } catch (e) {}
      if (display !== "inline" && display !== "contents") {
        result = cur;
        break;
      }
      cur = cur.parentElement || (cur.getRootNode && cur.getRootNode().host) || null;
    }
    if (!result) result = chain.length ? chain[chain.length - 1] : document.documentElement;
    for (const c of chain) blockCache.set(c, result);
    return result;
  }

  // Build independent text indexes for the main document, open Shadow DOM
  // roots, and same-origin iframe documents. Keeping indexes separate avoids
  // accidental matches spanning unrelated documents or component boundaries.
  function buildIndexes() {
    blockCache.clear();
    const indexes = [];
    const pending = [{ root: document.body || document.documentElement, doc: document }];
    const seenRoots = new Set();
    const seenDocs = new Set([document]);

    while (pending.length) {
      const { root, doc } = pending.shift();
      if (!root || seenRoots.has(root)) continue;
      seenRoots.add(root);
      const view = doc.defaultView;
      const NF = view ? view.NodeFilter : NodeFilter;
      const walker = doc.createTreeWalker(root, NF.SHOW_TEXT, {
        acceptNode(n) {
          const p = n.parentElement;
          if (!p || n.data.length === 0) return NF.FILTER_REJECT;
          try { if (p.closest && p.closest(SKIP_SELECTOR)) return NF.FILTER_REJECT; } catch (e) {}
          return NF.FILTER_ACCEPT;
        }
      });
      let full = "";
      const segs = [];
      let lastBlock = null;
      let n;
      while ((n = walker.nextNode())) {
        const b = blockOf(n.parentElement);
        if (lastBlock && b !== lastBlock) full += "\n";
        segs.push({ node: n, start: full.length });
        full += n.data;
        lastBlock = b;
      }
      if (segs.length) indexes.push({ full, segs, doc });

      const elements = doc.createTreeWalker(root, NF.SHOW_ELEMENT);
      let el;
      while ((el = elements.nextNode())) {
        try {
          if (el.shadowRoot && el.shadowRoot.mode === "open") {
            pending.push({ root: el.shadowRoot, doc });
          }
        } catch (e) {}
        if (el.tagName === "IFRAME" || el.tagName === "FRAME") {
          try {
            const childDoc = el.contentDocument;
            if (childDoc && !seenDocs.has(childDoc)) {
              seenDocs.add(childDoc);
              pending.push({ root: childDoc.body || childDoc.documentElement, doc: childDoc });
            }
          } catch (e) {
            // Cross-origin frames are intentionally skipped by the browser's
            // same-origin security model.
          }
        }
      }
    }
    return indexes;
  }

  function locate(segs, pos) {
    let lo = 0;
    let hi = segs.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (segs[mid].start <= pos) lo = mid;
      else hi = mid - 1;
    }
    return segs[lo];
  }

  function buildRegex(q) {
    let src = q
      .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      .replace(/\s+/g, "\\s+");
    if (entireWord) {
      src = `(?<![\\p{L}\\p{N}_])${src}(?![\\p{L}\\p{N}_])`;
    }
    return new RegExp(src, "gu" + (caseSensitive ? "" : "i"));
  }

  function runSearch(query, options = {}) {
    const previousIndex = currentIndex;
    removeHighlights();
    matches = [];
    currentIndex = 0;

    if (!query) {
      updateCount();
      return;
    }

    let re;
    try {
      re = buildRegex(query);
    } catch (e) {
      updateCount(String(e));
      return;
    }

    const indexes = buildIndexes();
    const found = [];
    for (const { full, segs, doc } of indexes) {
      re.lastIndex = 0;
      let m;
      while (found.length < MAX_MATCHES && (m = re.exec(full)) !== null) {
        if (m[0].length === 0) {
          re.lastIndex++;
          continue;
        }
        const s = m.index;
        const e = s + m[0].length;
        const a = locate(segs, s);
        const b = locate(segs, e - 1);
        try {
          const range = doc.createRange();
          range.setStart(a.node, Math.min(s - a.start, a.node.data.length));
          range.setEnd(b.node, Math.min(e - b.start, b.node.data.length));
          // Skip matches that are not rendered (display:none etc.).
          if (range.getClientRects().length > 0) found.push(range);
        } catch (err) {}
      }
      if (found.length >= MAX_MATCHES) break;
    }

    matches = found;
    if (matches.length > 0) {
      currentIndex =
        options.keepIndex && previousIndex >= 1 && previousIndex <= matches.length
          ? previousIndex
          : 1;
      paintAll();
      paintCurrent();
    }
    updateCount();
  }

  function goTo(delta) {
    if (matches.length === 0) return;
    let index = currentIndex + delta;
    if (index > matches.length) index = 1;
    if (index < 1) index = matches.length;
    currentIndex = index;
    paintCurrent();
    updateCount();
  }

  // ---------- Show / hide ----------
  function showBar(initialChar = null) {
    if (!isSiteEnabled()) return;
    bar.classList.remove("hidden");
    isBarOpen = true;
    input.focus();
    if (initialChar) {
      input.value = initialChar;
      runSearch(initialChar);
    } else {
      input.select();
    }
  }

  function hideBar() {
    // Cancel a debounced search that has not run yet.
    if (searchTimeout !== null) {
      clearTimeout(searchTimeout);
      searchTimeout = null;
    }

    bar.classList.add("hidden");
    isBarOpen = false;

    // All highlighting is ours, so removing it is deterministic.
    matches = [];
    currentIndex = 0;
    removeHighlights();
    try {
      if (document.activeElement && document.activeElement !== document.body) {
        document.activeElement.blur();
      }
    } catch (e) {}
    updateCount();
  }

  function toggleBar() {
    if (isBarOpen) hideBar();
    else showBar();
  }

  // ---------- Event listeners for the bar itself ----------
  input.addEventListener("input", () => {
    clearTimeout(searchTimeout);
    searchTimeout = setTimeout(() => {
      searchTimeout = null;
      runSearch(input.value.trim());
    }, 120); // small debounce
  });

  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      goTo(e.shiftKey ? -1 : 1);
    } else if (e.key === "Tab") {
      e.preventDefault();
      e.stopPropagation();
      goTo(e.shiftKey ? -1 : 1);
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      e.stopPropagation();
      goTo(-1);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      e.stopPropagation();
      goTo(1);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      hideBar();
    }
  });

  prevBtn.addEventListener("click", () => goTo(-1));
  nextBtn.addEventListener("click", () => goTo(1));
  closeBtn.addEventListener("click", hideBar);

  caseCb.addEventListener("change", () => {
    caseSensitive = caseCb.checked;
    runSearch(input.value.trim(), { keepIndex: true });
  });

  wordCb.addEventListener("change", () => {
    entireWord = wordCb.checked;
    runSearch(input.value.trim(), { keepIndex: true });
  });

  // ---------- Override native Quick Find / type-ahead ----------
  // Many modern sites implement autocomplete/search widgets with custom
  // elements (for example, a DIV with role="combobox") rather than a native
  // INPUT. Treat those widgets as text-entry areas too, so type-ahead never
  // steals the characters the site needs for its own search.
  const TEXT_ENTRY_SELECTOR = [
    "input", "textarea", "select", "[contenteditable='true']", "[contenteditable='']",
    "[role='textbox']", "[role='searchbox']", "[role='combobox']", "[role='search']",
    "[aria-autocomplete]", "[data-lexical-editor='true']", ".ProseMirror", ".ql-editor"
  ].join(",");

  function isEditable(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    let cur = el;
    while (cur && cur !== document.documentElement) {
      const tag = cur.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
      if (cur.isContentEditable || cur.matches(TEXT_ENTRY_SELECTOR)) return true;

      // Some custom controls are focusable but omit a formal ARIA role.
      // Protect them when they expose the usual autocomplete/listbox hooks.
      if (cur.hasAttribute("tabindex") && cur.getAttribute("tabindex") !== "-1" &&
          (cur.hasAttribute("aria-controls") || cur.hasAttribute("aria-expanded") ||
           cur.hasAttribute("aria-haspopup"))) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  function isTypingTarget(e) {
    if (isEditable(e.target) || isEditable(document.activeElement)) return true;
    // composedPath also catches controls inside open shadow roots.
    if (typeof e.composedPath === "function") {
      for (const item of e.composedPath()) {
        if (isEditable(item)) return true;
        if (item === document) break;
      }
    }
    return false;
  }

  document.addEventListener("keydown", (e) => {
    if (!isSiteEnabled()) return;

    // Let the bar handle its own keys
    if (isBarOpen && (e.target === input || bar.contains(e.target))) {
      return;
    }

    // Never take over typing/navigation while focus is in a native or custom
    // site control, even when the Better Quick Find bar is already open.
    if (isTypingTarget(e)) return;

    if (e.ctrlKey || e.metaKey || e.altKey) return;

    // F3 / Shift+F3, Tab and Arrow keys when bar is open
    if (isBarOpen) {
      if (e.key === "F3") {
        e.preventDefault();
        e.stopPropagation();
        goTo(e.shiftKey ? -1 : 1);
        return;
      }
      if (e.key === "Tab") {
        e.preventDefault();
        e.stopPropagation();
        goTo(e.shiftKey ? -1 : 1);
        return;
      }
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        e.stopPropagation();
        goTo(-1);
        return;
      }
      if (e.key === "ArrowRight") {
        e.preventDefault();
        e.stopPropagation();
        goTo(1);
        return;
      }
    }

    // Escape closes the bar
    if (e.key === "Escape" && isBarOpen) {
      e.preventDefault();
      e.stopPropagation();
      hideBar();
      return;
    }

    // Let websites use number keys for their own shortcuts (for example,
    // Duolingo's numbered word-matching exercises) while Quick Find is closed.
    // Numbers remain searchable when the find bar is already open.
    if (!isBarOpen && /^[1-9]$/.test(e.key)) return;

    // Only intercept printable characters after the editable-control guard above.
    // Space should remain a normal page key; it must not open or feed Quick Find.
    if (e.key.length !== 1 || e.key === " ") return;

    // Steal the key for our find bar
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();

    if (!isBarOpen) {
      showBar(e.key);
    } else {
      input.value += e.key;
      runSearch(input.value.trim());
      input.focus();
    }
  }, true);

  // Intercept classic Quick Find triggers
  document.addEventListener("keydown", (e) => {
    if (!isSiteEnabled()) return;
    if (e.key === "/" || e.key === "'") {
      if (isTypingTarget(e)) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;

      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();

      if (!isBarOpen) {
        showBar();
      } else {
        input.focus();
      }
    }
  }, true);

  // ---------- Messages from background (keyboard shortcuts) ----------
  browser.runtime.onMessage.addListener((msg) => {
    if (!isSiteEnabled()) {
      if (isBarOpen) hideBar();
      return;
    }
    if (msg.action === "toggle") {
      toggleBar();
    } else if (msg.action === "next") {
      if (!isBarOpen) showBar();
      else goTo(1);
    } else if (msg.action === "prev") {
      if (!isBarOpen) showBar();
      else goTo(-1);
    }
  });
})();
