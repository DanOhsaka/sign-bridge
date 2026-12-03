/* ============================================================
   SignBridge — Transcript renderer (transcript.js)
   ------------------------------------------------------------
   Streaming sentence UX: words append into ONE continuous
   paragraph (like a generating sentence), not a vertical queue
   of per-word timestamped cards.

   Teaching design kept:
     • confidence is visible on every word (coloured underline)
     • low-confidence words unfold alternates inline
     • source badge (Live) shown once for the stream
     • optional per-word timestamps + live-word pulse
     • aria-live so screen readers announce signing
   ============================================================ */

window.SB = window.SB || {};

SB._TX_EMPTY_HTML =
  '<div class="empty tx-empty">' +
  '<div class="empty-title">Waiting for signs</div>' +
  '<div class="empty-hint" id="txEmptyHint">Words stream here as one growing sentence when Live recognition is confident.</div>' +
  "</div>";

function SB_formatClock(d) {
  var h = d.getHours();
  var m = d.getMinutes();
  var s = d.getSeconds();
  var pad = function (n) { return n < 10 ? "0" + n : String(n); };
  return pad(h) + ":" + pad(m) + ":" + pad(s);
}

/* Transcript manages one <div class="transcript"> container. */
SB.Transcript = function (container, opts) {
  opts = opts || {};
  var el = container;
  var self = this;

  /* single streaming sentence surface */
  var stream = null;
  var sentence = null;
  var sourceEl = null;
  var pendingBreak = false;
  var lastWordEl = null;
  var startedAt = null;
  var letterFinalizeTimer = null;
  var letterSuggestEl = null;
  /* Soft-seal delay for an open joined run (visual LEAD → lead). */
  var LETTER_JOIN_MS = 5000;
  /* After soft seal, still accept more letters into the same word. */
  var LETTER_CONTINUE_MS = 8000;
  var letterContinueUntil = 0;

  function setWorkspaceStatus(mode, live) {
    var status = document.getElementById("txStatus");
    var dot = document.getElementById("txLiveDot");
    if (status) {
      status.textContent = mode || "Idle";
      status.classList.toggle("is-live", !!live);
      status.classList.toggle("is-active", mode === "Streaming" || mode === "Live");
    }
    if (dot) {
      dot.classList.toggle("is-on", !!live || mode === "Streaming");
    }
  }

  function updateCurrentSign(tok) {
    var word = document.getElementById("txCurrentWord");
    var conf = document.getElementById("txCurrentConf");
    var time = document.getElementById("txCurrentTime");
    var panel = document.getElementById("txCurrent");
    if (!word) return;
    if (!tok || !tok.text) {
      word.textContent = "—";
      word.className = "tx-current-word";
      if (conf) conf.textContent = "";
      if (time) time.textContent = "";
      if (panel) panel.classList.remove("has-sign");
      return;
    }
    var label = (tok.glyph ? tok.glyph + " " : "") + tok.text;
    word.textContent = label;
    word.className = "tx-current-word " + SB.confClass(tok.conf);
    if (conf) conf.textContent = SB.confPct(tok.conf);
    if (time) time.textContent = SB_formatClock(new Date());
    if (panel) panel.classList.add("has-sign");
  }

  function ensureStream(tok) {
    if (!stream) {
      el.innerHTML = "";
      stream = document.createElement("div");
      stream.className = "transcript-stream";

      var meta = document.createElement("div");
      meta.className = "stream-meta";
      sourceEl = document.createElement("span");
      sourceEl.className = "stream-src src-" + (tok.source || "live");
      sourceEl.textContent = "● Live";
      meta.appendChild(sourceEl);

      var hint = document.createElement("span");
      hint.className = "stream-hint";
      hint.innerHTML = '<span class="live-word-pip" aria-hidden="true"></span> streaming';
      meta.appendChild(hint);

      if (!startedAt) startedAt = new Date();
      var clock = document.createElement("span");
      clock.className = "stream-clock";
      clock.textContent = "Started " + SB_formatClock(startedAt);
      meta.appendChild(clock);

      sentence = document.createElement("p");
      sentence.className = "stream-sentence is-streaming";
      sentence.setAttribute("aria-live", "polite");

      stream.appendChild(meta);
      stream.appendChild(sentence);
      el.appendChild(stream);
      setWorkspaceStatus("Streaming", tok.source === "live" || tok.source === "lstm");
    } else if (sourceEl && tok.source) {
      sourceEl.className = "stream-src src-" + (tok.source || "live");
      sourceEl.textContent = "● Live";
      setWorkspaceStatus(
        tok.source === "lstm" ? "Live" : "Streaming",
        true
      );
    }
    return sentence;
  }

  function appendBreakIfNeeded() {
    if (!pendingBreak || !sentence || !sentence.childNodes.length) {
      pendingBreak = false;
      return;
    }
    /* soft sentence break — keep one continuous stream, no new card */
    var gap = document.createElement("span");
    gap.className = "sentence-gap";
    gap.setAttribute("aria-hidden", "true");
    gap.textContent = " · ";
    sentence.appendChild(gap);
    pendingBreak = false;
  }

  function isSingleLetter(text) {
    return /^[A-Za-z]$/.test(String(text || "").trim());
  }

  function wordLetters(span) {
    return String(span && span.dataset.text != null ? span.dataset.text : "")
      .replace(/\s+/g, "");
  }

  function clearLetterTimer() {
    if (letterFinalizeTimer != null) {
      clearTimeout(letterFinalizeTimer);
      letterFinalizeTimer = null;
    }
  }

  function scheduleLetterFinalize() {
    clearLetterTimer();
    letterFinalizeTimer = setTimeout(function () {
      letterFinalizeTimer = null;
      finalizeLetterRun();
      refreshLetterSuggest();
    }, LETTER_JOIN_MS);
  }

  function nowMs() {
    return (typeof performance !== "undefined" && performance.now)
      ? performance.now()
      : Date.now();
  }

  /** Open letter run, or sealed letter-origin word still inside the continue window. */
  function canExtendLetterWord() {
    if (!lastWordEl || lastWordEl.dataset.letterOrigin !== "1") return false;
    if (lastWordEl.dataset.letterRun === "1") return true;
    return nowMs() < letterContinueUntil;
  }

  /**
   * Trailing fingerspell pieces: consecutive single-letter words and/or
   * one letter-origin word at the end — timing-independent coalesce source.
   */
  function trailingLetterSpans() {
    if (!sentence) return [];
    var words = SB.$$(".word", sentence);
    var out = [];
    var i;
    for (i = words.length - 1; i >= 0; i--) {
      var w = words[i];
      var t = wordLetters(w);
      if (!t) break;
      /* Split single letters always coalesce — gaps may exceed any timer. */
      if (/^[A-Za-z]$/.test(t) || w.dataset.letterRun === "1") {
        out.unshift(w);
        continue;
      }
      /* Sealed multi-letter origin only while continue window is open. */
      if (
        w.dataset.letterOrigin === "1" &&
        /^[A-Za-z]+$/.test(t) &&
        nowMs() < letterContinueUntil
      ) {
        out.unshift(w);
        break;
      }
      break;
    }
    return out;
  }

  function removeLetterSuggest() {
    if (letterSuggestEl && letterSuggestEl.parentNode) {
      letterSuggestEl.parentNode.removeChild(letterSuggestEl);
    }
    letterSuggestEl = null;
    if (sentence) {
      SB.$$(".word.is-letter-piece", sentence).forEach(function (w) {
        w.classList.remove("is-letter-piece");
      });
    }
  }

  function proposedJoinFromSpans(spans) {
    return spans
      .map(function (s) { return wordLetters(s); })
      .join("")
      .replace(/\s+/g, "")
      .toLowerCase();
  }

  /** Hover chip “(idea?)” after split / open letter runs — click merges. */
  function refreshLetterSuggest() {
    if (!sentence) {
      removeLetterSuggest();
      return;
    }
    var trail = trailingLetterSpans();
    var proposal = proposedJoinFromSpans(trail);
    var splitSingles = trail.filter(function (s) {
      return /^[A-Za-z]$/.test(wordLetters(s));
    }).length;
    var openRun = trail.length === 1 && trail[0].dataset.letterRun === "1" &&
      wordLetters(trail[0]).length >= 2;
    var needsSuggest = proposal.length >= 2 && (splitSingles >= 2 || openRun);

    if (!needsSuggest) {
      removeLetterSuggest();
      return;
    }

    trail.forEach(function (s) { s.classList.add("is-letter-piece"); });

    if (!letterSuggestEl) {
      letterSuggestEl = document.createElement("button");
      letterSuggestEl.type = "button";
      letterSuggestEl.className = "letter-suggest";
      letterSuggestEl.addEventListener("click", function (e) {
        e.preventDefault();
        e.stopPropagation();
        applyLetterSuggest();
      });
    }
    letterSuggestEl.textContent = "(" + proposal + "?)";
    letterSuggestEl.setAttribute(
      "aria-label",
      "Join letters into “" + proposal + "”"
    );
    letterSuggestEl.title = "Join letters → “" + proposal + "”";

    var anchor = trail[trail.length - 1];
    var anchorWrap = anchor.closest ? anchor.closest(".word-wrap") : null;
    var after = anchorWrap || anchor;
    if (letterSuggestEl.parentNode !== sentence || letterSuggestEl.previousSibling !== after) {
      if (after.nextSibling) sentence.insertBefore(letterSuggestEl, after.nextSibling);
      else sentence.appendChild(letterSuggestEl);
    }
  }

  function applyLetterSuggest() {
    var trail = trailingLetterSpans();
    var proposal = proposedJoinFromSpans(trail);
    if (!proposal || proposal.length < 2) {
      removeLetterSuggest();
      return;
    }
    pendingBreak = false;
    coalesceLetterSpans(trail, "");
    if (lastWordEl) {
      lastWordEl.dataset.letterRun = "1";
      finalizeLetterRun();
      closeLetterOrigin();
    }
    removeLetterSuggest();
    SB.toast("Joined “" + proposal + "”", "ok");
    scrollToLatest();
  }

  /** Merge trailing letter spans into one open run; optional extra letter. */
  function coalesceLetterSpans(spans, extraLetter) {
    if (!spans || !spans.length) return null;
    var keeper = spans[0];
    var joined = spans.map(function (s) { return wordLetters(s); }).join("");
    joined = (joined + (extraLetter || "")).replace(/\s+/g, "").toUpperCase();
    var i;
    for (i = 1; i < spans.length; i++) {
      var node = spans[i];
      var prev = node.previousElementSibling;
      if (prev && prev.classList && prev.classList.contains("sentence-gap")) prev.remove();
      var wrap = node.closest ? node.closest(".word-wrap") : null;
      (wrap || node).remove();
    }
    /* Drop a gap immediately before keeper if it became orphaned mid-run */
    var before = keeper.previousElementSibling;
    if (before && before.classList && before.classList.contains("sentence-gap")) {
      var bprev = before.previousElementSibling;
      if (!bprev || (bprev.classList && bprev.classList.contains("sentence-gap"))) before.remove();
    }
    keeper.dataset.text = joined;
    keeper.dataset.letterRun = "1";
    keeper.dataset.letterOrigin = "1";
    keeper.classList.add("is-letter-run", "is-live-word", "is-letter-piece");
    setWordLabel(keeper, joined, "");
    var delBtn = keeper.querySelector(".word-del");
    if (delBtn) delBtn.setAttribute("aria-label", "Remove “" + joined + "”");
    if (lastWordEl && lastWordEl !== keeper) lastWordEl.classList.remove("is-live-word");
    lastWordEl = keeper;
    return keeper;
  }

  /** Rewrite visible label while keeping conf / timestamp / delete controls. */
  function setWordLabel(span, text, glyph) {
    if (!span) return;
    var label = ((glyph ? glyph + " " : "") + text).replace(/\s+/g, " ").trim();
    var nodes = span.childNodes;
    var i;
    for (i = nodes.length - 1; i >= 0; i--) {
      if (nodes[i].nodeType === 3) span.removeChild(nodes[i]);
    }
    var del = span.querySelector(".word-del");
    var textNode = document.createTextNode(label + " ");
    if (del && del.parentNode === span) span.insertBefore(textNode, del);
    else span.insertBefore(textNode, span.firstChild);
  }

  function attachWordDelete(span) {
    var del = document.createElement("button");
    del.type = "button";
    del.className = "word-del";
    del.setAttribute("aria-label", "Remove “" + (span.dataset.text || "word") + "”");
    del.title = "Remove this word";
    del.textContent = "×";
    del.addEventListener("click", function (e) {
      e.preventDefault();
      e.stopPropagation();
      removeWordEl(span);
    });
    span.appendChild(del);
    span.addEventListener("keydown", function (e) {
      if (e.key === "Backspace" || e.key === "Delete") {
        e.preventDefault();
        removeWordEl(span);
      }
    });
  }

  function removeWordEl(span) {
    if (!span || !sentence) return;
    clearLetterTimer();
    var wrap = span.closest ? span.closest(".word-wrap") : null;
    var target = wrap || span;
    var nextFocus = target.nextElementSibling || target.previousElementSibling;
    target.remove();
    if (lastWordEl === span) {
      var words = sentence.querySelectorAll(".word");
      lastWordEl = words.length ? words[words.length - 1] : null;
    }
    /* Drop orphan gaps left at edges */
    SB.$$(".sentence-gap", sentence).forEach(function (gap) {
      if (!gap.previousElementSibling || !gap.nextElementSibling) gap.remove();
    });
    if (!sentence.querySelector(".word")) {
      self.clear();
      SB.toast("Transcript empty", "info");
      return;
    }
    if (nextFocus && typeof nextFocus.focus === "function") {
      try { nextFocus.focus(); } catch (e) {}
    }
    SB.toast("Removed word", "info");
    refreshLetterSuggest();
  }

  /**
   * Soft-seal an open fingerspelling run (LEAD → lead).
   * Keeps letterOrigin so a slower next letter can still extend the same word.
   */
  function finalizeLetterRun() {
    clearLetterTimer();
    if (!lastWordEl || lastWordEl.dataset.letterRun !== "1") return;
    var joined = String(lastWordEl.dataset.text || "").replace(/\s+/g, "").toLowerCase();
    if (!joined) return;
    lastWordEl.dataset.text = joined;
    lastWordEl.dataset.letterRun = "0";
    lastWordEl.dataset.letterOrigin = "1";
    lastWordEl.classList.remove("is-letter-run");
    setWordLabel(lastWordEl, joined, "");
    var del = lastWordEl.querySelector(".word-del");
    if (del) del.setAttribute("aria-label", "Remove “" + joined + "”");
    var conf = parseFloat(lastWordEl.dataset.conf);
    lastWordEl.title = "Confidence " +
      (isNaN(conf) ? "—" : SB.confPct(conf)) +
      " · joined letters → “" + joined + "” — hover × to remove";
    letterContinueUntil = nowMs() + LETTER_CONTINUE_MS;
  }

  /** Hard close letter-origin so the next letter starts a new word. */
  function closeLetterOrigin() {
    letterContinueUntil = 0;
    if (lastWordEl && lastWordEl.dataset.letterOrigin === "1") {
      lastWordEl.dataset.letterOrigin = "0";
    }
  }

  function appendNewWord(tok, text, letterRun) {
    var now = new Date();
    var span = document.createElement("span");
    span.className = "word is-live-word " + SB.confClass(tok.conf) +
      (letterRun ? " is-letter-run" : "");
    span.dataset.conf = tok.conf;
    span.dataset.text = text;
    span.dataset.ts = String(now.getTime());
    if (letterRun) {
      span.dataset.letterRun = "1";
      span.dataset.letterOrigin = "1";
    }
    span.title = "Confidence " + SB.confPct(tok.conf) + " · " + SB_formatClock(now) +
      " — hover × to remove";
    span.setAttribute("tabindex", "0");

    setWordLabel(span, text, letterRun ? "" : tok.glyph);
    attachWordDelete(span);

    var val = document.createElement("span");
    val.className = "conf-val";
    val.textContent = SB.confPct(tok.conf);
    span.appendChild(val);

    var ts = document.createElement("span");
    ts.className = "word-ts";
    ts.textContent = SB_formatClock(now);
    span.appendChild(ts);

    if (lastWordEl) lastWordEl.classList.remove("is-live-word");
    lastWordEl = span;

    /* Live: sentence stream only — never unfold "Did you mean?".
       Demo may still show alternates for teaching near-misses. */
    var isLiveTok = tok && String(tok.source || "").indexOf("live") === 0;
    if (!isLiveTok && tok.alt && tok.alt.length && tok.conf < 0.8) {
      var wrap = document.createElement("span");
      wrap.className = "word-wrap";
      wrap.appendChild(span);

      var altRow = document.createElement("span");
      altRow.className = "word-alts";
      var lbl = document.createElement("span");
      lbl.className = "alt-lbl";
      lbl.textContent = "Did you mean?";
      altRow.appendChild(lbl);
      tok.alt.forEach(function (a) {
        var btn = document.createElement("button");
        btn.className = "alt-btn";
        btn.textContent = a;
        btn.addEventListener("click", function () {
          span.dataset.text = a;
          span.dataset.letterRun = "0";
          span.classList.remove("is-letter-run");
          setWordLabel(span, a, tok.glyph);
          span.className = "word is-live-word " + SB.confClass(0.95);
          span.title = "Confirmed manually · " + SB_formatClock(now) + " — hover × to remove";
          var d = span.querySelector(".word-del");
          if (d) d.setAttribute("aria-label", "Remove “" + a + "”");
          altRow.remove();
          updateCurrentSign({ text: a, conf: 0.95, glyph: tok.glyph });
        });
        altRow.appendChild(btn);
      });
      wrap.appendChild(altRow);
      sentence.appendChild(wrap);
    } else {
      sentence.appendChild(span);
    }
    return span;
  }

  function extendLetterWord(tok, letter) {
    var base = String(lastWordEl.dataset.text || "").replace(/\s+/g, "").toUpperCase();
    var joined = base + letter;
    lastWordEl.dataset.text = joined;
    lastWordEl.dataset.letterRun = "1";
    lastWordEl.dataset.letterOrigin = "1";
    lastWordEl.classList.add("is-letter-run", "is-live-word", "is-letter-piece");
    var prevConf = parseFloat(lastWordEl.dataset.conf);
    if (!isNaN(prevConf) && typeof tok.conf === "number") {
      lastWordEl.dataset.conf = String(Math.min(prevConf, tok.conf));
    }
    setWordLabel(lastWordEl, joined, "");
    var delBtn = lastWordEl.querySelector(".word-del");
    if (delBtn) delBtn.setAttribute("aria-label", "Remove “" + joined + "”");
    var confEl = lastWordEl.querySelector(".conf-val");
    if (confEl && typeof tok.conf === "number") confEl.textContent = SB.confPct(tok.conf);
    scheduleLetterFinalize();
  }

  /* one recognised token → one word appended to the growing sentence */
  self.addToken = function (tok) {
    ensureStream(tok);

    var raw = (tok && tok.text != null) ? String(tok.text) : "";
    var text = raw.replace(/\s+/g, " ").trim();
    if (!text) return;

    /* Keep CURRENT SIGN in lockstep with Last Signed / transcript. */
    updateCurrentSign(tok);

    /* Fingerspelling: join consecutive single letters into one word. */
    if (isSingleLetter(text)) {
      var letter = text.toUpperCase();
      pendingBreak = false;
      var trail = trailingLetterSpans();
      /* Timing-independent: coalesce any trailing letter pieces first. */
      if (trail.length) {
        coalesceLetterSpans(trail, letter);
        if (tok && typeof tok.conf === "number") {
          var prevConf = parseFloat(lastWordEl.dataset.conf);
          if (!isNaN(prevConf)) {
            lastWordEl.dataset.conf = String(Math.min(prevConf, tok.conf));
          } else {
            lastWordEl.dataset.conf = String(tok.conf);
          }
          var confEl = lastWordEl.querySelector(".conf-val");
          if (confEl) confEl.textContent = SB.confPct(tok.conf);
        }
        scheduleLetterFinalize();
        refreshLetterSuggest();
        scrollToLatest();
        if (opts.onToken) opts.onToken(tok);
        return;
      }
      if (canExtendLetterWord()) {
        extendLetterWord(tok, letter);
        refreshLetterSuggest();
        scrollToLatest();
        if (opts.onToken) opts.onToken(tok);
        return;
      }
      appendBreakIfNeeded();
      finalizeLetterRun();
      closeLetterOrigin();
      appendNewWord(tok, letter, true);
      scheduleLetterFinalize();
      refreshLetterSuggest();
      scrollToLatest();
      if (opts.onToken) opts.onToken(tok);
      return;
    }

    appendBreakIfNeeded();
    finalizeLetterRun();
    closeLetterOrigin();
    removeLetterSuggest();
    appendNewWord(tok, text, false);
    scrollToLatest();
    if (opts.onToken) opts.onToken(tok);
  };

  self.finalizeLetters = function () {
    finalizeLetterRun();
    refreshLetterSuggest();
  };

  /* Keep the newest guess at the bottom of the transcript pane. */
  function scrollToLatest() {
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }

  /* mark a soft pause between phrases — does NOT open a new card */
  self.endUtterance = function () {
    finalizeLetterRun();
    refreshLetterSuggest();
    if (sentence && sentence.querySelector(".word")) pendingBreak = true;
    if (lastWordEl) lastWordEl.classList.remove("is-live-word");
  };

  self.bubbleText = function () {
    return self.allText();
  };

  self.clear = function () {
    clearLetterTimer();
    letterContinueUntil = 0;
    letterSuggestEl = null;
    el.innerHTML = SB._TX_EMPTY_HTML;
    stream = null;
    sentence = null;
    sourceEl = null;
    pendingBreak = false;
    lastWordEl = null;
    startedAt = null;
    updateCurrentSign(null);
    setWorkspaceStatus("Idle", false);
  };

  self.allText = function () {
    if (!sentence) return "";
    return SB.$$(".word", sentence)
      .map(function (w) { return w.dataset.text || w.textContent; })
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
  };

  self.downloadText = function (filename) {
    var text = self.allText();
    if (!text) return false;
    var stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
    var name = filename || ("signbridge-transcript-" + stamp + ".txt");
    var header = "SignBridge Live Transcript\n" +
      "Exported " + new Date().toLocaleString() + "\n" +
      "----------------------------------------\n\n";
    var blob = new Blob([header + text + "\n"], { type: "text/plain;charset=utf-8" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1500);
    return true;
  };

  self.setCurrentSign = updateCurrentSign;
  self.setStatus = setWorkspaceStatus;

  /** Update empty-state copy for Live vs Demo (no-op once tokens exist). */
  self.setLiveHint = function (hint) {
    var h = document.getElementById("txEmptyHint");
    if (!h) {
      var empty = el.querySelector(".empty-hint");
      if (empty) h = empty;
    }
    if (h && hint) h.innerHTML = hint;
    var title = el.querySelector(".empty-title");
    if (title && hint) title.textContent = "Waiting for signs";
  };

  self.speakAll = function () { SB.speak(self.allText()); };

  /* initial workspace chrome */
  setWorkspaceStatus("Idle", false);
  updateCurrentSign(null);
};

/* Shared "last sign" spotlight on the translate page */
SB.Spotlight = function (el) {
  var wordEl = SB.$(".spotlight-word", el);
  var confEl = SB.$(".conf-fill", el);
  var altsEl = SB.$(".spotlight-alts", el);

  return {
    show: function (tok) {
      wordEl.className = "spotlight-word " + SB.confClass(tok.conf);
      wordEl.innerHTML =
        (tok.glyph ? '<span class="glyph">' + tok.glyph + "</span>" : "") +
        SB.escHtml(tok.text) +
        '<span class="conf-pct">' + SB.confPct(tok.conf) + "</span>";
      confEl.style.width = (tok.conf * 100).toFixed(0) + "%";
      confEl.classList.toggle("is-low", tok.conf < 0.7);

      altsEl.innerHTML = "";
      /* Live: no "Did you mean?" — Demo teaching near-misses only */
      var liveSrc = tok && String(tok.source || "").indexOf("live") === 0;
      if (!liveSrc && tok.alt && tok.alt.length && tok.conf < 0.8) {
        var lbl = document.createElement("span");
        lbl.className = "alt-lbl";
        lbl.textContent = "Did you mean?";
        altsEl.appendChild(lbl);
        tok.alt.forEach(function (a) {
          var btn = document.createElement("button");
          btn.className = "alt-btn";
          btn.textContent = a;
          btn.addEventListener("click", function () {
            wordEl.textContent = a;
            wordEl.className = "spotlight-word is-high";
            confEl.style.width = "97%";
            altsEl.innerHTML = "";
            SB.toast("Confirmed: " + a + " — taught the model a correction", "ok");
          });
          altsEl.appendChild(btn);
        });
      }
    },
    clear: function () {
      wordEl.textContent = "—";
      wordEl.className = "spotlight-word";
      confEl.style.width = "0%";
      altsEl.innerHTML = "";
    },
  };
};
