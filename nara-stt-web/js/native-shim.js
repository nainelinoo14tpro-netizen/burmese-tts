// SPDX-License-Identifier: Apache-2.0
// Native bridge shim — ONLY active inside the Translate STT Android app,
// where the native shell exposes window.NeloNative. In a normal browser
// this file does nothing.
//
// It presents Android's own SpeechRecognizer through the standard
// webkitSpeechRecognition interface so live.js runs unchanged: the app
// needs no Chrome and no browser at runtime. Recognition itself is done
// by the device's speech service (online, same as Chrome's service).
(function () {
  'use strict';
  if (!window.NeloNative) return;

  var current = null; // the shim instance whose session is live

  function NativeReco() {
    this.lang = 'my-MM';
    this.continuous = true;
    this.interimResults = true;
    this.maxAlternatives = 1;
    this.onresult = null;
    this.onerror = null;
    this.onend = null;
    this.onstart = null;
    this._active = false;
  }
  NativeReco.prototype.start = function () {
    current = this;
    this._active = true;
    window.NeloNative.startReco(this.lang);
    if (this.onstart) this.onstart();
  };
  NativeReco.prototype.stop = function () {
    if (current === this) window.NeloNative.stopReco();
    // onend arrives via __neloReco.end() from the native side.
  };
  NativeReco.prototype.abort = NativeReco.prototype.stop;

  function resultEvent(transcript, isFinal) {
    var res = { isFinal: isFinal, length: 1 };
    res[0] = { transcript: transcript, confidence: 1 };
    return { resultIndex: 0, results: [res] };
  }

  // Called from the native shell (MainActivity) via evaluateJavascript.
  window.__neloReco = {
    partial: function (t) {
      if (current && current._active && current.onresult) {
        current.onresult(resultEvent(t, false));
      }
    },
    final: function (t) {
      if (current && current._active && current.onresult) {
        current.onresult(resultEvent(t, true));
      }
    },
    error: function (name) {
      if (current && current.onerror) current.onerror({ error: name });
    },
    end: function () {
      var c = current;
      if (!c || !c._active) return;
      c._active = false;
      if (c.onend) c.onend();
    }
  };

  window.SpeechRecognition = NativeReco;
  window.webkitSpeechRecognition = NativeReco;
})();
