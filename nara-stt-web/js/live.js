// SPDX-License-Identifier: Apache-2.0
// Live (Online) mode for «အသံ → စာ»: Chrome Web Speech API, lang my-MM.
// Phone-verified 2026-12-09 on the standalone live.html test page.
// This file is independent of js/app.js (the verified offline SAR path);
// the only shared surface is the #result textarea — finals are appended
// there and an 'input' event is dispatched so app.js updates the Copy
// button state itself.
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var modeOfflineBtn = $('modeOffline');
  var modeLiveBtn = $('modeLive');
  var modelCard = $('modelCard');
  var inputPanel = $('inputPanel');
  var stagePanel = $('stagePanel');
  var livePanel = $('livePanel');
  var liveMicBtn = $('liveMicBtn');
  var liveMicIcon = $('liveMicIcon');
  var liveStopIcon = $('liveStopIcon');
  var liveTime = $('liveTime');
  var liveHint = $('liveHint');
  var liveBox = $('liveBox');
  var liveErr = $('liveErr');
  var result = $('result');

  var SR = window.SpeechRecognition || window.webkitSpeechRecognition;

  function showLiveError(msg) {
    liveErr.textContent = msg;
    liveErr.hidden = false;
  }
  function hideLiveError() { liveErr.hidden = true; }

  // ---------------------------------------------------------------------
  // Recognizer session
  // ---------------------------------------------------------------------
  var rec = null;
  var wantOn = false;
  var running = false;
  var netErrCount = 0;
  var startTs = 0;
  var timerId = null;
  var lang = 'my-MM';
  var langLabel = 'မြန်မာ';
  var transOn = true;
  var entries = [];
  var sessionBase = '';
  var transChain = Promise.resolve();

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

  function appendFinal(txt) {
    var cur = result.value;
    result.value = (cur && !/\s$/.test(cur) ? cur + ' ' : cur) + txt;
    result.scrollTop = result.scrollHeight;
    // Let app.js refresh the Copy button state from the shared textarea.
    result.dispatchEvent(new Event('input', { bubbles: true }));
  }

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
          if (txt) {
            if (transOn) addEntry(txt); else appendFinal(txt);
          }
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
        showLiveError(langLabel + ' (' + lang + ') ကို ဒီ online service က မထောက်ပံ့ပါ — Live ပုံစံ ဒီ browser မှာ မရပါ။ Offline ပုံစံကို သုံးပါ။');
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
      entries = [];
      sessionBase = result.value;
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
  // Language choice (my-MM / en-US). One recognizer hears one language;
  // switching mid-session restarts the recognizer with the new language.
  // ---------------------------------------------------------------------
  var langMyBtn = $('langMy');
  var langEnBtn = $('langEn');
  function setLang(code, label) {
    if (lang === code) return;
    lang = code;
    langLabel = label;
    langMyBtn.classList.toggle('active', code === 'my-MM');
    langEnBtn.classList.toggle('active', code === 'en-US');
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
  langMyBtn.addEventListener('click', function () { setLang('my-MM', 'မြန်မာ'); });
  langEnBtn.addEventListener('click', function () { setLang('en-US', 'English'); });

  // ---------------------------------------------------------------------
  // Paired translation. Each finished sentence is rendered as two lines:
  //   mm-<original>      eng-<original>
  //   eng-<translation>  mm-<translation>
  // Engine chain: Google gtx endpoint, then MyMemory. Translations run
  // sequentially so pairs stay in speaking order. A failed translation
  // drops its second line instead of blocking the transcript.
  // ---------------------------------------------------------------------
  var transToggleBtn = $('transToggle');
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
    var isMy = (lang === 'my-MM');
    var e = {
      orig: text,
      origLabel: isMy ? 'mm' : 'eng',
      transLabel: isMy ? 'eng' : 'mm',
      trans: null
    };
    entries.push(e);
    renderPairs();
    var from = isMy ? 'my' : 'en';
    var to = isMy ? 'en' : 'my';
    transChain = transChain.then(function () {
      return translateText(text, from, to).then(function (t) {
        e.trans = t;
      }).catch(function () {
        e.trans = '';
      }).then(renderPairs);
    });
  }

  function renderPairs() {
    var parts = entries.map(function (e) {
      var s = e.origLabel + '-' + e.orig;
      if (e.trans === null) s += '\n' + e.transLabel + '-…';
      else if (e.trans) s += '\n' + e.transLabel + '-' + e.trans;
      return s;
    });
    var body = parts.join('\n\n');
    result.value = sessionBase ? (sessionBase.replace(/\s+$/, '') + '\n\n' + body) : body;
    result.dispatchEvent(new Event('input', { bubbles: true }));
  }

  // ---------------------------------------------------------------------
  // Mode switching. Offline (SAR) elements are owned by app.js; here we
  // only toggle visibility, never its internal state.
  // ---------------------------------------------------------------------
  function setMode(live) {
    modeOfflineBtn.classList.toggle('active', !live);
    modeLiveBtn.classList.toggle('active', live);
    modelCard.hidden = live;
    inputPanel.hidden = live;
    if (live) {
      stagePanel.hidden = true;
    } else {
      if (wantOn) stopLive();
    }
    livePanel.hidden = !live;
  }
  modeOfflineBtn.addEventListener('click', function () { setMode(false); });
  modeLiveBtn.addEventListener('click', function () { setMode(true); });
})();
