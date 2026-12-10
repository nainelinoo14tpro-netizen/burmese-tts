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
  var livePanel = $('livePanel');
  var liveMicBtn = $('liveMicBtn');
  var liveMicIcon = $('liveMicIcon');
  var liveStopIcon = $('liveStopIcon');
  var liveTime = $('liveTime');
  var liveHint = $('liveHint');
  var liveBox = $('liveBox');
  var liveErr = $('liveErr');
  var pairsView = $('pairsView');
  var pairsEmpty = $('pairsEmpty');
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
  // Which languages the result cards show — chosen by the user in the
  // ဘာသာပြန် popup, remembered across visits.
  var showLangs = { my: true, en: true, th: true };
  try {
    var savedLangs = JSON.parse(localStorage.getItem('stt_show_langs') || 'null');
    if (savedLangs) ORDER.forEach(function (c) {
      if (typeof savedLangs[c] === 'boolean') showLangs[c] = savedLangs[c];
    });
  } catch (e) { /* keep defaults */ }
  var entries = []; // { orig, code, trans: {code: string|null} }
  var transChain = Promise.resolve();
  var lastResultTs = 0;
  var watchdogId = null;
  var pendingInterim = ''; // latest not-yet-final text (rescue on restart)
  var reconnecting = false;
  var editingEntry = null; // entry whose card is in edit mode
  var editLock = false;    // while editing, renders pause so typing survives
  var speakingEntry = null; // entry + line currently being read aloud (TTS)
  var speakingCode = null;
  var SPEAKER_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H3v6h3l5 4z" fill="currentColor" stroke="none"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.4 5.6a9 9 0 0 1 0 12.8"/></svg>';
  var PENCIL_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.8 2.8 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5z"/></svg>';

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
    livePanel.classList.toggle('is-live', on);
    liveMicBtn.classList.toggle('recording', on);
    liveMicIcon.hidden = on;
    liveStopIcon.hidden = !on;
    liveHint.textContent = on
      ? 'နားထောင်နေတယ် — ရပ်ဖို့ ထပ်နှိပ်ပါ'
      : 'နှိပ်ပြီး စကားပြောပါ — စာသား တန်းပေါ်မယ်';
  }

  // ---------------------------------------------------------------------
  // Result cards
  // ---------------------------------------------------------------------
  function lineEl(code, text, entry) {
    var line = document.createElement('div');
    line.className = 'pair-line c-' + code;
    var tag = document.createElement('span');
    tag.className = 'pair-tag';
    tag.textContent = TAG[code];
    var body = document.createElement('span');
    body.textContent = text;
    line.appendChild(tag);
    line.appendChild(body);
    if (entry) {
      // Every line can be listened to in its own language.
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'line-play' + ((speakingEntry === entry && speakingCode === code) || (tzPlayingEntry === entry && code === 'my') ? ' playing' : '');
      b.setAttribute('aria-label', 'အသံနဲ့ နားထောင်');
      b.innerHTML = SPEAKER_SVG;
      // While this Burmese line's Thazin audio is still (re)generating
      // the button waits — disabled and gently pulsing — instead of
      // falling back to the phone voice (user's refinement,
      // 2026-12-10). It becomes pressable the moment the audio is
      // ready; on a generation error it re-enables (phone voice).
      if (code === 'my' && entry.code === 'my' && tz.state === 'on' &&
          (entry.audioState === 'queued' || entry.audioState === 'busy')) {
        b.disabled = true;
        b.classList.add('gen-wait');
        b.setAttribute('aria-label', 'Thazin အသံ ထုတ်နေတယ်…');
      }
      b.addEventListener('click', function () { speakLine(entry, code, text); });
      line.appendChild(b);
    }
    return line;
  }

  function smallBtn(label, cls) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = cls;
    b.textContent = label;
    return b;
  }

  function renderCards(scrollNew) {
    if (editLock) return; // typing in the editor must survive re-renders
    pairsView.querySelectorAll('.pair-card').forEach(function (n) { n.remove(); });
    pairsEmpty.style.display = entries.length ? 'none' : '';
    entries.forEach(function (e) {
      var card = document.createElement('div');
      card.className = 'pair-card o-' + e.code;
      if (editingEntry === e) {
        var ta = document.createElement('textarea');
        ta.className = 'edit-area';
        ta.value = e.orig;
        card.appendChild(ta);
        var row = document.createElement('div');
        row.className = 'edit-row';
        var saveB = smallBtn('သိမ်းမယ်', 'btn gold small');
        saveB.addEventListener('click', function () { saveEdit(e, ta); });
        var cancelB = smallBtn('မလုပ်တော့', 'btn ghost small');
        cancelB.addEventListener('click', function () { cancelEdit(); });
        row.appendChild(cancelB);
        row.appendChild(saveB);
        card.appendChild(row);
        pairsView.appendChild(card);
        return;
      }
      var tools = document.createElement('div');
      tools.className = 'card-tools';
      var editB = document.createElement('button');
      editB.type = 'button';
      editB.className = 'tool-btn';
      editB.setAttribute('aria-label', 'စာသား ပြင်မယ်');
      editB.innerHTML = PENCIL_SVG;
      editB.addEventListener('click', function () { startEdit(e); });
      tools.appendChild(editB);
      card.appendChild(tools);
      if (showLangs[e.code]) card.appendChild(lineEl(e.code, e.orig, e));
      ORDER.forEach(function (code) {
        if (code === e.code || !showLangs[code]) return;
        var t = e.trans[code];
        if (t === null) card.appendChild(lineEl(code, '…'));
        else if (t) card.appendChild(lineEl(code, t, e));
      });
      pairsView.appendChild(card);
    });
    clearBtn.disabled = !entries.length;
    // The results view scrolls internally (the page itself never moves):
    // a new card scrolls the inner view to the newest entry.
    if (scrollNew) pairsView.scrollTop = pairsView.scrollHeight;
  }

  clearBtn.addEventListener('click', function () {
    entries.forEach(tzInvalidate);
    tzStopAudio();
    entries = [];
    transChain = Promise.resolve();
    editingEntry = null;
    editLock = false;
    speakingEntry = null;
    speakingCode = null;
    if (window.speechSynthesis) window.speechSynthesis.cancel();
    if (window.NeloNative) window.NeloNative.stopSpeak();
    renderCards(false);
  });

  // ---------------------------------------------------------------------
  // Translation (gtx → MyMemory), sequential queue. The ဘာသာပြန် button
  // opens a popup where the user picks which languages the cards show;
  // both translations are always fetched so switching is instant.
  // ---------------------------------------------------------------------
  var transPopup = $('transPopup');
  var chk = { my: $('chkMy'), en: $('chkEn'), th: $('chkTh') };
  function syncTransUi() {
    ORDER.forEach(function (c) { chk[c].checked = showLangs[c]; });
    var shown = ORDER.filter(function (c) { return showLangs[c]; });
    transToggleBtn.textContent = 'ဘာသာပြန် · ' + shown.map(function (c) { return TAG[c]; }).join('+');
    transToggleBtn.classList.toggle('active', shown.some(function (c) { return c !== curCode(); }));
  }
  function saveShowLangs() {
    try { localStorage.setItem('stt_show_langs', JSON.stringify(showLangs)); } catch (e) { /* ignore */ }
  }
  transToggleBtn.addEventListener('click', function () {
    syncTransUi();
    transPopup.hidden = false;
  });
  $('transDone').addEventListener('click', function () { transPopup.hidden = true; });
  transPopup.addEventListener('click', function (ev) {
    if (ev.target === transPopup) transPopup.hidden = true;
  });
  ORDER.forEach(function (c) {
    chk[c].addEventListener('change', function () {
      showLangs[c] = chk[c].checked;
      if (!ORDER.some(function (k) { return showLangs[k]; })) showLangs[c] = true; // never zero
      saveShowLangs();
      syncTransUi();
      renderCards(false);
    });
  });

  // Inside the Android app, translation runs through the native shell
  // (no CORS, no browser): window.NeloNative.translate(id, text, from, to)
  // calls back __neloTxDone(id, ok, text).
  var txSeq = 0;
  var txPending = {};
  window.__neloTxDone = function (id, ok, text) {
    var p = txPending[id];
    if (!p) return;
    delete txPending[id];
    if (ok && text) p.resolve(text); else p.reject(new Error('native-tx'));
  };

  function translateText(text, from, to) {
    if (window.NeloNative && window.NeloNative.translate) {
      return new Promise(function (resolve, reject) {
        var id = ++txSeq;
        txPending[id] = { resolve: resolve, reject: reject };
        window.NeloNative.translate(id, text, from, to);
      });
    }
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

  function queueTranslations(e) {
    var from = e.code;
    var text = e.orig;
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

  function addEntry(text) {
    var from = curCode();
    var e = { orig: text, code: from, trans: {}, audioState: 'none', audioUrl: null };
    ORDER.forEach(function (code) { if (code !== from) e.trans[code] = null; });
    entries.push(e);
    renderCards(true);
    queueTranslations(e);
    tzPregen(e);
  }

  // ---------------------------------------------------------------------
  // Card tools: edit the text (translations regenerate), read it aloud
  // ---------------------------------------------------------------------
  function startEdit(e) {
    editingEntry = e;
    renderCards(false);
    editLock = true;
    var ta = pairsView.querySelector('.edit-area');
    if (ta) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }
  }
  function cancelEdit() {
    editingEntry = null;
    editLock = false;
    renderCards(false);
  }
  function saveEdit(e, ta) {
    var t = ta.value.trim();
    editingEntry = null;
    editLock = false;
    if (t && t !== e.orig) {
      e.orig = t;
      ORDER.forEach(function (code) { if (code !== e.code) e.trans[code] = null; });
      renderCards(false);
      queueTranslations(e); // translations follow the edited text
      if (e.code === 'my') { tzInvalidate(e); tzPregen(e); } // Thazin audio follows too
    } else {
      renderCards(false);
    }
  }

  // Native TTS callbacks (Android app shell).
  var ttsSeq = 0;
  var ttsPendingId = 0;
  window.__neloTtsDone = function (id) {
    if (id !== ttsPendingId) return;
    speakingEntry = null; speakingCode = null;
    renderCards(false);
  };
  window.__neloTtsUnsupported = function (id) {
    if (id !== ttsPendingId) return;
    speakingEntry = null; speakingCode = null;
    showLiveError('ဒီဖုန်းမှာ အဲဒီဘာသာ အသံဖတ် မရပါ');
    renderCards(false);
  };

  function speakLine(e, code, text) {
    // Burmese originals: once the Thazin pack is downloaded, play its
    // pre-generated audio. While a line is still generating its
    // speaker button is disabled (see lineEl), so the phone-voice
    // fall-through below is only a safety net and the error path.
    if (code === 'my' && e.code === 'my' && tz.state === 'on') {
      if (tzPlayingEntry === e) { tzStopAudio(); renderCards(false); return; }
      if (e.audioState === 'ready' && e.audioUrl) { tzPlayEntry(e); return; }
      tzPregen(e);
    }
    tzStopAudio();
    if (window.NeloNative && window.NeloNative.speak) {
      // Android app: the phone voice is the device's own TTS engine,
      // driven natively (WebView has no working speechSynthesis).
      window.NeloNative.stopSpeak();
      if (speakingEntry === e && speakingCode === code) {
        speakingEntry = null; speakingCode = null;
        renderCards(false);
        return;
      }
      speakingEntry = e;
      speakingCode = code;
      ttsPendingId = ++ttsSeq;
      window.NeloNative.speak(ttsPendingId, text, { my: 'my-MM', en: 'en-US', th: 'th-TH' }[code]);
      renderCards(false);
      return;
    }
    if (!window.speechSynthesis) {
      showLiveError('ဒီ browser မှာ အသံဖတ် feature မရပါ');
      return;
    }
    window.speechSynthesis.cancel();
    if (speakingEntry === e && speakingCode === code) {
      speakingEntry = null; speakingCode = null;
      renderCards(false);
      return;
    }
    var u = new SpeechSynthesisUtterance(text);
    u.lang = { my: 'my-MM', en: 'en-US', th: 'th-TH' }[code];
    speakingEntry = e;
    speakingCode = code;
    u.onend = u.onerror = function () {
      if (speakingEntry === e && speakingCode === code) {
        speakingEntry = null; speakingCode = null;
        renderCards(false);
      }
    };
    window.speechSynthesis.speak(u);
    renderCards(false);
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
      if (rec !== r) return; // stale instance from before a restart
      lastResultTs = Date.now();
      if (reconnecting) {
        reconnecting = false;
        liveHint.textContent = 'နားထောင်နေတယ် — ရပ်ဖို့ ထပ်နှိပ်ပါ';
      }
      var interim = '';
      for (var i = ev.resultIndex; i < ev.results.length; i++) {
        var res = ev.results[i];
        var txt = res[0] && res[0].transcript ? res[0].transcript : '';
        if (res.isFinal) {
          var t = txt.trim();
          if (t) {
            // A render/translation fault must never silently swallow a
            // finished sentence: surface it on the page instead.
            try { addEntry(t); } catch (err) {
              showLiveError('စာသားရေးရာမှာ ပြဿနာ ဖြစ်ပါတယ်: ' + (err && err.message ? err.message : err));
            }
          }
        } else {
          interim += txt;
        }
      }
      pendingInterim = interim;
      liveBox.textContent = interim;
      // Auto-scroll: the newest spoken words stay in view as the
      // interim text grows past the box height.
      liveBox.scrollTop = liveBox.scrollHeight;
    };

    r.onerror = function (ev) {
      if (rec !== r) return; // stale instance from before a restart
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
      if (rec !== r) return; // stale instance from before a restart
      running = false;
      if (wantOn) {
        // Restart with a FRESH recognizer: on Android Chrome, calling
        // start() again on an ended instance can silently never deliver
        // results again — the session looks alive (timer runs, mic icon
        // pulses) but no text ever arrives. That is the freeze the user
        // hit on 2026-12-09 21:47. Restart almost immediately: every
        // extra 100ms of delay is a hole in the captured audio.
        setTimeout(function () { if (wantOn) restartRecognizer(); }, 50);
      } else {
        setLiveUi(false);
        stopTimer();
        stopWatchdog();
      }
    };
    return r;
  }

  // Chrome's Android speech service ends sessions on its own (pauses,
  // its own limits). Any interim text that never got a final result
  // would simply vanish at that point — the user caught exactly that
  // on 2026-12-09: the first written text disappeared instead of
  // joining the results. Rescue it as a card before every restart.
  function rescueInterim() {
    var t = pendingInterim.trim();
    pendingInterim = '';
    if (!t) return;
    var last = entries[entries.length - 1];
    if (last && last.orig === t) return; // already saved as a final
    try { addEntry(t); } catch (e) { /* never block a restart */ }
  }

  function restartRecognizer() {
    rescueInterim();
    var old = rec;
    rec = null;
    running = false;
    if (old) { try { old.stop(); } catch (e) { /* ignore */ } }
    lastResultTs = Date.now();
    if (wantOn) {
      // Show the reconnect honestly instead of looking frozen; the
      // first result of the new session restores the listening hint.
      reconnecting = true;
      liveHint.textContent = 'ပြန်ချိတ်နေတယ်…';
      rec = buildRecognizer();
      try { rec.start(); running = true; } catch (e) { /* already running */ }
    }
  }

  // If the speech service stalls (no interim or final for 10s while the
  // session should be live), force a fresh recognizer instead of
  // sitting frozen forever.
  function startWatchdog() {
    stopWatchdog();
    lastResultTs = Date.now();
    watchdogId = setInterval(function () {
      if (wantOn && Date.now() - lastResultTs > 10000) restartRecognizer();
    }, 3000);
  }
  function stopWatchdog() {
    if (watchdogId) { clearInterval(watchdogId); watchdogId = null; }
  }

  function stopLive() {
    rescueInterim();
    wantOn = false;
    liveBox.textContent = '';
    if (rec && running) { try { rec.stop(); } catch (e) { /* ignore */ } }
    setLiveUi(false);
    stopTimer();
    stopWatchdog();
  }

  liveMicBtn.addEventListener('click', function () {
    hideLiveError();
    if (!wantOn) {
      wantOn = true;
      netErrCount = 0;
      rec = buildRecognizer(); // always a fresh instance (see restart note)
      try { rec.start(); running = true; } catch (e) { /* already running */ }
      setLiveUi(true);
      startTimer();
      startWatchdog();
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
    syncTransUi();
    Object.keys(langBtns).forEach(function (k) {
      langBtns[k].classList.toggle('active', k === code);
    });
    liveBox.style.color = { my: '#eec96a', en: '#6ec1ff', th: '#ff8fab' }[LANGS[code].code];
    if (rec) {
      // Language switch mid-session: swap in a fresh recognizer with
      // the new language, keeping the session (and timer) running.
      var wasOn = wantOn;
      if (wasOn) netErrCount = 0;
      restartRecognizer();
    }
  }
  Object.keys(langBtns).forEach(function (k) {
    langBtns[k].addEventListener('click', function () { setLang(k); });
  });

  // ---------------------------------------------------------------------
  // Thazin (Nara) voice pack — optional, Burmese lines only.
  // The user's design (2026-12-10): Burmese listen defaults to the
  // phone voice. A download button fetches the Thazin pack (~190 MB,
  // once, into Cache Storage). Once downloaded, every Burmese line's
  // audio is pre-generated in the background the moment the line
  // lands, so Play is instant; while a line is still generating, Play
  // uses the phone voice (no waiting). Editing a line discards its
  // old audio and regenerates. eng/th lines always use the phone
  // voice. The engine is the proven Nara Mini v1 browser engine
  // (js/nara/), models stream from the public HF repo.
  // ---------------------------------------------------------------------
  var thazinBtn = $('thazinBtn');
  var thazinDel = $('thazinDel');
  var tz = { state: 'checking', tts: null, front: null, meta: null, chain: Promise.resolve(), dlText: '' };
  var tzPlayingEntry = null;
  var tzPlayer = new Audio();
  tzPlayer.addEventListener('ended', function () { tzPlayingEntry = null; renderCards(false); });

  function tzRenderBtn() {
    thazinDel.hidden = tz.state !== 'on';
    thazinBtn.classList.toggle('active', tz.state === 'on');
    if (tz.state === 'checking') { thazinBtn.textContent = 'Thazin အသံ စစ်နေတယ်…'; thazinBtn.disabled = true; }
    else if (tz.state === 'absent') { thazinBtn.textContent = 'Thazin အသံ ဒေါင်းမယ် · ~190 MB'; thazinBtn.disabled = false; }
    else if (tz.state === 'downloading') { thazinBtn.textContent = tz.dlText || 'Thazin ဒေါင်းနေတယ်…'; thazinBtn.disabled = true; }
    else if (tz.state === 'loading') { thazinBtn.textContent = 'Thazin အသံ ပြင်နေတယ်…'; thazinBtn.disabled = true; }
    else if (tz.state === 'on') { thazinBtn.textContent = 'Thazin အသံ · အဆင်သင့် ✓'; thazinBtn.disabled = true; }
    else { thazinBtn.textContent = 'Thazin မရပါ — ပြန်ကြိုးစားရန် နှိပ်ပါ'; thazinBtn.disabled = false; thazinBtn.title = tz.errMsg || ''; }
  }
  function tzSetState(s) { tz.state = s; tzRenderBtn(); }

  async function tzInit() {
    // Load the two engine modules separately and NEVER hide the
    // controls on failure (v17 hid them, which left the user staring
    // at an empty section with no clue): surface the real error on
    // the page and let a tap retry.
    try {
      if (!tz.tts) tz.tts = await import('./nara/tts.js');
    } catch (err) {
      console.warn('thazin tts.js load failed', err);
      tz.errMsg = 'tts.js: ' + (err && err.message ? err.message : err);
      tzSetState('error');
      showLiveError('Thazin engine load မရပါ — ' + tz.errMsg);
      return;
    }
    try {
      if (!tz.front) tz.front = await import('./nara/frontend.js');
    } catch (err) {
      console.warn('thazin frontend.js load failed', err);
      tz.errMsg = 'frontend.js: ' + (err && err.message ? err.message : err);
      tzSetState('error');
      showLiveError('Thazin engine load မရပါ — ' + tz.errMsg);
      return;
    }
    try {
      if (!(await tz.tts.isVoiceCached('thazin'))) { tzSetState('absent'); return; }
      tzSetState('loading');
      tz.meta = await tz.tts.fetchMeta('thazin');
      await tz.tts.loadVoice('thazin');
      tzSetState('on');
      entries.forEach(tzPregen);
    } catch (err) {
      console.warn('thazin init', err);
      tzSetState('absent');
    }
  }

  async function tzDownload() {
    if (!tz.tts || tz.state === 'downloading' || tz.state === 'loading') return;
    tzSetState('downloading');
    try {
      tz.meta = await tz.tts.fetchMeta('thazin');
      var all = 0;
      tz.tts.VOICE_FILES.forEach(function (f) { all += f.bytes; });
      var got = {};
      await tz.tts.loadVoice('thazin', function (file, r) {
        got[file] = r;
        var done = 0;
        Object.keys(got).forEach(function (k) { done += got[k]; });
        var pct = Math.min(100, Math.round((done / all) * 100));
        tz.dlText = 'Thazin ဒေါင်းနေတယ် · ' + pct + '% (' + (done / 1e6).toFixed(0) + '/' + Math.round(all / 1e6) + ' MB)';
        tzRenderBtn();
      });
      tzSetState('on');
      entries.forEach(tzPregen);
    } catch (err) {
      console.warn('thazin download', err);
      tzSetState('error');
    }
  }

  function tzPregen(e) {
    if (!e || e.code !== 'my' || tz.state !== 'on' || !tz.front || !tz.meta) return;
    if (e.audioState === 'ready' || e.audioState === 'busy' || e.audioState === 'queued') return;
    e.audioState = 'queued';
    renderCards(false); // speaker button shows its waiting state
    tz.chain = tz.chain.then(async function () {
      if (e.audioState !== 'queued') return; // invalidated while waiting
      e.audioState = 'busy';
      try {
        var built = await tz.front.textToPieces(e.orig, tz.meta.vocab);
        var samples = await tz.tts.synthesize('thazin', built.pieces, null, 1);
        if (e.audioState !== 'busy') return; // edited/cleared meanwhile — discard
        e.audioUrl = URL.createObjectURL(tz.tts.encodeWav(samples, 24000));
        e.audioState = 'ready';
        renderCards(false); // speaker button becomes pressable
      } catch (err) {
        console.warn('thazin gen', err);
        if (e.audioState === 'busy') { e.audioState = 'error'; renderCards(false); }
      }
    });
  }

  function tzInvalidate(e) {
    if (e.audioUrl) { try { URL.revokeObjectURL(e.audioUrl); } catch (x) {} e.audioUrl = null; }
    if (tzPlayingEntry === e) tzStopAudio();
    e.audioState = 'none';
  }

  function tzPlayEntry(e) {
    if (window.speechSynthesis) window.speechSynthesis.cancel();
    if (window.NeloNative) window.NeloNative.stopSpeak();
    speakingEntry = null;
    speakingCode = null;
    tzPlayingEntry = e;
    tzPlayer.src = e.audioUrl;
    tzPlayer.play().catch(function () { tzPlayingEntry = null; renderCards(false); });
    renderCards(false);
  }

  function tzStopAudio() {
    if (tzPlayingEntry) {
      try { tzPlayer.pause(); } catch (x) {}
      tzPlayingEntry = null;
    }
  }

  thazinBtn.addEventListener('click', function () {
    if (tz.state === 'absent') tzDownload();
    else if (tz.state === 'error') { if (!tz.tts || !tz.front) tzInit(); else tzDownload(); }
  });
  // Delete is deliberately two-step (the controls live inside the
  // translation popup, and the pack is ~190 MB to re-download): the
  // first tap arms the button for 4 seconds, only a second tap inside
  // that window actually deletes.
  var tzDelArmed = false;
  var tzDelTimer = null;
  function tzDelDisarm() {
    tzDelArmed = false;
    if (tzDelTimer) { clearTimeout(tzDelTimer); tzDelTimer = null; }
    thazinDel.textContent = 'ဖျက်မယ်';
    thazinDel.classList.remove('armed');
  }
  thazinDel.addEventListener('click', async function () {
    if (!tzDelArmed) {
      tzDelArmed = true;
      thazinDel.textContent = 'တကယ် ဖျက်မှာလား? ထပ်နှိပ်ပါ';
      thazinDel.classList.add('armed');
      tzDelTimer = setTimeout(tzDelDisarm, 4000);
      return;
    }
    tzDelDisarm();
    try { await tz.tts.deleteVoice('thazin'); } catch (err) { console.warn(err); }
    tzStopAudio();
    entries.forEach(tzInvalidate);
    tzSetState('absent');
    renderCards(false);
  });
  tzInit();

  syncTransUi();
  renderCards(false);

  // Boot splash (the brand loading animation): fade it out once the
  // app is up, with a hard fallback so it can never trap the user.
  var bootEl = $('bootOverlay');
  if (bootEl) {
    var bootGone = false;
    var hideBoot = function () {
      if (bootGone) return;
      bootGone = true;
      bootEl.classList.add('hide');
      setTimeout(function () { if (bootEl.parentNode) bootEl.remove(); }, 600);
    };
    if (document.readyState === 'complete') setTimeout(hideBoot, 750);
    else window.addEventListener('load', function () { setTimeout(hideBoot, 750); });
    setTimeout(hideBoot, 3500);
  }
})();
