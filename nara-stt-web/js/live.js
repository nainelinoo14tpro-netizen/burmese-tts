// SPDX-License-Identifier: Apache-2.0
// «အသံ → စာ» — Live-only speech-to-text (Chrome Web Speech API).
// Languages: Burmese (my-MM), English (en-US), Thai (th-TH) — one
// recognizer hears one language at a time. Each finished sentence is
// shown as a framed card: the original line first, then translations
// into the other two languages, one colour per language
// (my = gold, en = blue, th = pink). Translation engines: Google gtx
// endpoint, then MyMemory; requests run sequentially so cards stay in
// speaking order. Phone-verified iteratively 2026-12-09.
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var liveMicBtn = $('liveMicBtn');
  var liveMicIcon = $('liveMicIcon');
  var liveStopIcon = $('liveStopIcon');
  var liveTime = $('liveTime');
  var liveHint = $('liveHint');
  var liveBox = $('liveBox');
  var liveErr = $('liveErr');
  var pairsView = $('pairsView');
  var pairsEmpty = $('pairsEmpty');
  var copyBtn = $('copyBtn');
  var clearBtn = $('clearBtn');
  var transToggleBtn = $('transToggle');

  var LANGS = {
    'my-MM': { code: 'my', label: 'မြန်မာ' },
    'en-US': { code: 'en', label: 'English' },
    'th-TH': { code: 'th', label: 'ไทย' }
  };
  var TAG = { my: 'mm', en: 'eng', th: 'th' };
  var ORDER = ['my', 'en', 'th'];

  var SR = window.SpeechRecognition || window.webkitSpeechRecognition;

  function showLiveError(msg) {
    liveErr.textContent = msg;
    liveErr.hidden = false;
  }
  function hideLiveError() { liveErr.hidden = true; }

  // ---------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------
  var rec = null;
  var wantOn = false;
  var running = false;
  var netErrCount = 0;
  var startTs = 0;
  var timerId = null;
  var lang = 'my-MM';
  var transOn = true;
  var entries = []; // { orig, code, showTrans, trans: {code: string|null} }
  var transChain = Promise.resolve();

  function curCode() { return LANGS[lang].code; }

  function fmtClock(ms) {
    var s = Math.floor(ms / 1000);
    return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
  }
  function startTimer() {
    startTs = Date.now();
    liveTime.textContent = '0:00';
    timerId = setInterval(function () {
      liveTime.textContent = fmtClock(Date.now() - startTs);
    }, 500);
  }
  function stopTimer() {
    if (timerId) { clearInterval(timerId); timerId = null; }
  }

  function setLiveUi(on) {
    liveMicBtn.classList.toggle('recording', on);
    liveMicIcon.hidden = on;
    liveStopIcon.hidden = !on;
    liveHint.textContent = on
      ? 'နားထောင်နေတယ် — ရပ်ဖို့ နောက်တစ်ခါ နှိပ်ပါ'
      : 'ခလုတ်ကို နှိပ်ပြီး စကားပြောပါ — စာသား တန်းပေါ်လာမယ်';
  }

  // ---------------------------------------------------------------------
  // Result cards
  // ---------------------------------------------------------------------
  function lineEl(code, text) {
    var line = document.createElement('div');
    line.className = 'pair-line c-' + code;
    var tag = document.createElement('span');
    tag.className = 'pair-tag';
    tag.textContent = TAG[code];
    var body = document.createElement('span');
    body.textContent = text;
    line.appendChild(tag);
    line.appendChild(body);
    return line;
  }

  function renderCards(scrollNew) {
    pairsView.querySelectorAll('.pair-card').forEach(function (n) { n.remove(); });
    pairsEmpty.style.display = entries.length ? 'none' : '';
    entries.forEach(function (e) {
      var card = document.createElement('div');
      card.className = 'pair-card o-' + e.code;
      card.appendChild(lineEl(e.code, e.orig));
      if (e.showTrans) {
        ORDER.forEach(function (code) {
          if (code === e.code) return;
          var t = e.trans[code];
          if (t === null) card.appendChild(lineEl(code, '…'));
          else if (t) card.appendChild(lineEl(code, t));
        });
      }
      pairsView.appendChild(card);
    });
    copyBtn.disabled = !entries.length;
    clearBtn.disabled = !entries.length;
    if (scrollNew && entries.length) {
      var cards = pairsView.querySelectorAll('.pair-card');
      var last = cards[cards.length - 1];
      if (last) last.scrollIntoView({ block: 'nearest' });
    }
  }

  function entryText(e) {
    var lines = [TAG[e.code] + '-' + e.orig];
    if (e.showTrans) {
      ORDER.forEach(function (code) {
        if (code === e.code) return;
        var t = e.trans[code];
        if (t) lines.push(TAG[code] + '-' + t);
      });
    }
    return lines.join('\n');
  }

  copyBtn.addEventListener('click', function () {
    var text = entries.map(entryText).join('\n\n');
    if (!text) return;
    function done() {
      var old = copyBtn.textContent;
      copyBtn.textContent = 'Copy ယူပြီး ✓';
      setTimeout(function () { copyBtn.textContent = old; }, 1200);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(function () { fallbackCopy(text); done(); });
    } else {
      fallbackCopy(text);
      done();
    }
  });
  function fallbackCopy(text) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch (e) { /* ignore */ }
    ta.remove();
  }

  clearBtn.addEventListener('click', function () {
    entries = [];
    transChain = Promise.resolve();
    renderCards(false);
  });

  // ---------------------------------------------------------------------
  // Translation (gtx → MyMemory), sequential queue
  // ---------------------------------------------------------------------
  transToggleBtn.addEventListener('click', function () {
    transOn = !transOn;
    transToggleBtn.classList.toggle('active', transOn);
    transToggleBtn.textContent = transOn ? 'ဘာသာပြန် · ဖွင့်' : 'ဘာသာပြန် · ပိတ်';
  });

  function translateText(text, from, to) {
    var body = new URLSearchParams();
    body.set('q', text);
    return fetch('https://translate.googleapis.com/translate_a/single?client=gtx&sl=' + from + '&tl=' + to + '&dt=t', { method: 'POST', body: body })
      .then(function (r) { if (!r.ok) throw new Error('gtx'); return r.json(); })
      .then(function (d) {
        var out = '';
        (d[0] || []).forEach(function (seg) { if (seg[0]) out += seg[0]; });
        if (!out) throw new Error('empty');
        return out;
      })
      .catch(function () {
        return fetch('https://api.mymemory.translated.net/get?q=' + encodeURIComponent(text) + '&langpair=' + encodeURIComponent(from + '|' + to))
          .then(function (r) { return r.json(); })
          .then(function (d) {
            var t = d && d.responseData && d.responseData.translatedText;
            if (!t) throw new Error('mm');
            return t;
          });
      });
  }

  function addEntry(text) {
    var from = curCode();
    var e = { orig: text, code: from, showTrans: transOn, trans: {} };
    ORDER.forEach(function (code) { if (code !== from) e.trans[code] = null; });
    entries.push(e);
    renderCards(true);
    if (!transOn) return;
    ORDER.forEach(function (to) {
      if (to === from) return;
      transChain = transChain.then(function () {
        return translateText(text, from, to).then(function (t) {
          e.trans[to] = t;
        }).catch(function () {
          e.trans[to] = '';
        }).then(function () { renderCards(false); });
      });
    });
  }

  // ---------------------------------------------------------------------
  // Recognizer session
  // ---------------------------------------------------------------------
  function buildRecognizer() {
    var r = new SR();
    r.lang = lang;
    r.continuous = true;
    r.interimResults = true;
    r.maxAlternatives = 1;

    r.onresult = function (ev) {
      var interim = '';
      for (var i = ev.resultIndex; i < ev.results.length; i++) {
        var res = ev.results[i];
        var txt = res[0] && res[0].transcript ? res[0].transcript : '';
        if (res.isFinal) {
          var t = txt.trim();
          if (t) addEntry(t);
        } else {
          interim += txt;
        }
      }
      liveBox.textContent = interim;
    };

    r.onerror = function (ev) {
      var code = ev.error || '';
      if (code === 'language-not-supported') {
        wantOn = false;
        showLiveError(LANGS[lang].label + ' (' + lang + ') ကို ဒီ online service က မထောက်ပံ့ပါ — ဒီ browser မှာ မရပါ။ Chrome နောက်ဆုံး version နဲ့ စမ်းကြည့်ပါ။');
      } else if (code === 'not-allowed' || code === 'service-not-allowed') {
        wantOn = false;
        showLiveError('Mic ခွင့်ပြုချက် မရပါ — browser ရဲ့ site setting မှာ Microphone ကို Allow လုပ်ပေးပါ');
      } else if (code === 'audio-capture') {
        wantOn = false;
        showLiveError('Mic မတွေ့ပါ / mic ကနေ အသံ မဝင်ပါ — mic ကို စစ်ပြီး ပြန်စမ်းပါ');
      } else if (code === 'network') {
        netErrCount++;
        if (netErrCount >= 3) {
          wantOn = false;
          showLiveError('Network error ထပ်ခါထပ်ခါ ဖြစ်နေတယ် — Google speech service ဆီ ချိတ်မရပါ (internet ကို စစ်ပါ)');
        }
      }
      // 'no-speech' / 'aborted' → onend restarts while wantOn
    };

    r.onend = function () {
      running = false;
      if (wantOn) {
        setTimeout(function () {
          if (wantOn && !running) {
            try { r.start(); running = true; } catch (e) { /* already running */ }
          }
        }, 250);
      } else {
        setLiveUi(false);
        stopTimer();
      }
    };
    return r;
  }

  function stopLive() {
    wantOn = false;
    liveBox.textContent = '';
    if (rec && running) { try { rec.stop(); } catch (e) { /* ignore */ } }
    setLiveUi(false);
    stopTimer();
  }

  liveMicBtn.addEventListener('click', function () {
    hideLiveError();
    if (!wantOn) {
      wantOn = true;
      netErrCount = 0;
      if (!rec) rec = buildRecognizer();
      try { rec.start(); running = true; } catch (e) { /* already running */ }
      setLiveUi(true);
      startTimer();
    } else {
      stopLive();
    }
  });

  if (!SR) {
    liveMicBtn.disabled = true;
    liveHint.textContent = 'ဒီ browser မှာ Live မရပါ — Chrome browser နဲ့ ဖွင့်ပါ';
  }

  // ---------------------------------------------------------------------
  // Language choice (my-MM / en-US / th-TH). Switching mid-session
  // restarts the recognizer with the new language.
  // ---------------------------------------------------------------------
  var langBtns = { 'my-MM': $('langMy'), 'en-US': $('langEn'), 'th-TH': $('langTh') };
  function setLang(code) {
    if (lang === code) return;
    lang = code;
    Object.keys(langBtns).forEach(function (k) {
      langBtns[k].classList.toggle('active', k === code);
    });
    liveBox.style.color = { my: '#eec96a', en: '#6ec1ff', th: '#ff8fab' }[LANGS[code].code];
    if (rec) {
      var wasOn = wantOn;
      wantOn = false; // stop the old recognizer without touching the UI/timer
      try { rec.stop(); } catch (e) { /* ignore */ }
      rec = null;
      running = false;
      if (wasOn) {
        wantOn = true;
        netErrCount = 0;
        rec = buildRecognizer();
        try { rec.start(); running = true; } catch (e) { /* already running */ }
      }
    }
  }
  Object.keys(langBtns).forEach(function (k) {
    langBtns[k].addEventListener('click', function () { setLang(k); });
  });

  renderCards(false);
})();
