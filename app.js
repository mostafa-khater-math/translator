/* Mutarjim — two-way speech translator (Arabic/English <-> Chinese)
   No build step, no API keys. Translation uses public keyless endpoints with a fallback chain. */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var SR = window.SpeechRecognition || window.webkitSpeechRecognition;

  var LANGS = {
    ar: { rec: ['ar-EG', 'ar-SA', 'ar'], tts: 'ar-SA', label: 'العربية', code: 'ar', rtl: true },
    en: { rec: ['en-US', 'en-GB', 'en'], tts: 'en-US', label: 'English', code: 'en', rtl: false },
    zh: { rec: ['zh-CN', 'zh-Hans', 'zh'], tts: 'zh-CN', label: '中文', code: 'zh', rtl: false }
  };

  var STORE_KEY = 'mutrajim.v1';
  var state = {
    his: 'ar',
    autoSpeak: true,
    entries: [],
    listening: false,
    dir: null,
    lastEngine: ''
  };

  /* ---------------- persistence ---------------- */
  function load() {
    try {
      var raw = localStorage.getItem(STORE_KEY);
      if (!raw) return;
      var s = JSON.parse(raw);
      if (s.his === 'ar' || s.his === 'en') state.his = s.his;
      if (typeof s.autoSpeak === 'boolean') state.autoSpeak = s.autoSpeak;
      if (Array.isArray(s.entries)) state.entries = s.entries.slice(-60);
    } catch (e) { /* ignore */ }
  }
  function save() {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify({
        his: state.his, autoSpeak: state.autoSpeak, entries: state.entries.slice(-60)
      }));
    } catch (e) { /* ignore */ }
  }

  /* ---------------- helpers ---------------- */
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function norm(lang) {
    var l = String(lang || '').toLowerCase();
    if (l.indexOf('zh') === 0) return 'zh';
    if (l.indexOf('ar') === 0) return 'ar';
    if (l.indexOf('en') === 0) return 'en';
    return l;
  }
  function guessLang(text) {
    if (/[\u0600-\u06FF]/.test(text)) return 'ar';
    if (/[\u3400-\u9FFF\uF900-\uFAFF]/.test(text)) return 'zh';
    return 'en';
  }
  function timeStr(ts) {
    try {
      return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    } catch (e) { return ''; }
  }
  function toast(msg, ms) {
    var t = $('toast');
    t.textContent = msg;
    t.classList.remove('hidden');
    clearTimeout(toast._t);
    toast._t = setTimeout(function () { t.classList.add('hidden'); }, ms || 2600);
  }
  function fetchTimeout(url, opts, ms) {
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, ms);
    var o = Object.assign({}, opts || {}, { signal: ctrl.signal });
    return fetch(url, o).then(function (r) {
      clearTimeout(timer);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r;
    }, function (e) { clearTimeout(timer); throw e; });
  }

  /* ---------------- translation engines ---------------- */
  function splitChunks(text, max) {
    if (text.length <= max) return [text];
    var parts = text.split(/(?<=[.!?。！？\n])\s*/);
    var out = [], cur = '';
    parts.forEach(function (p) {
      if ((cur + p).length > max && cur) { out.push(cur); cur = p; }
      else cur += p;
    });
    if (cur) out.push(cur);
    return out;
  }

  function gtx(text, sl, tl) {
    var chunks = splitChunks(text, 1200);
    return chunks.reduce(function (chain, chunk) {
      return chain.then(function (acc) {
        var url = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=' +
          encodeURIComponent(sl) + '&tl=' + encodeURIComponent(tl) + '&dt=t&q=' + encodeURIComponent(chunk);
        return fetchTimeout(url, null, 8000).then(function (r) { return r.json(); }).then(function (j) {
          var out = '';
          if (j && j[0]) j[0].forEach(function (seg) { if (seg && seg[0]) out += seg[0]; });
          if (!out) throw new Error('empty');
          return { text: (acc.text ? acc.text + ' ' : '') + out, detected: (j && j[2]) || acc.detected || sl };
        });
      });
    }, Promise.resolve({ text: '', detected: sl }));
  }

  function gtxChrome(text, sl, tl) {
    var url = 'https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=' +
      encodeURIComponent(sl) + '&tl=' + encodeURIComponent(tl) + '&q=' + encodeURIComponent(text);
    return fetchTimeout(url, null, 8000).then(function (r) { return r.json(); }).then(function (j) {
      var out = '', detected = sl;
      if (Array.isArray(j)) {
        if (Array.isArray(j[0])) {
          j.forEach(function (seg) { if (seg && seg[0]) out += seg[0]; });
          detected = j[0][1] || sl;
        } else {
          out = String(j[0] || '');
          detected = j[1] || sl;
        }
      }
      if (!out) throw new Error('empty');
      return { text: out, detected: detected };
    });
  }

  function mymemory(text, sl, tl) {
    var from = norm(sl) === 'auto' ? guessLang(text) : norm(sl);
    var to = norm(tl);
    var map = { ar: 'ar', en: 'en', zh: 'zh-CN' };
    var pair = (map[from] || from) + '|' + (map[to] || to);
    var url = 'https://api.mymemory.translated.net/get?q=' + encodeURIComponent(text) + '&langpair=' + encodeURIComponent(pair);
    return fetchTimeout(url, null, 9000).then(function (r) { return r.json(); }).then(function (j) {
      var out = j && j.responseData && j.responseData.translatedText;
      if (!out || /MYMEMORY WARNING|QUERY LENGTH LIMIT/i.test(out)) throw new Error('empty');
      return { text: out, detected: from };
    });
  }

  /* ---------------- colloquial engine (Gemini) ---------------- */
  var AI_STORE = 'mutrajim.gemini.v1';
  var ai = {
    key: '',
    model: 'gemini-3.5-flash-lite',
    lastError: ''
  };

  var SYS_PROMPT = [
    'You are a real-time interpreter between two people sitting face to face across a desk.',
    'One of them speaks Egyptian colloquial Arabic (sometimes mixing in English words); the other speaks Mandarin Chinese.',
    '',
    'Rules, in priority order:',
    '1. Fidelity first. Translate exactly what the speaker means. Add nothing, drop nothing. Never explain, never summarise, never answer the question, never add commentary, never add quotation marks.',
    '2. Keep every number, name, date, time, amount, address and unit exactly as spoken. Never round, convert, reformat or spell them out differently.',
    '3. Write the register people actually speak, never written style:',
    '   - Into Arabic: natural Egyptian colloquial (عامية مصرية), the way people talk in Cairo, not Modern Standard Arabic.',
    '   - Into Chinese: everyday spoken Mandarin (口语), short clauses, the way a person says it out loud, not 书面语.',
    '   - Into English: natural spoken English.',
    '4. Colloquial is the register only. It is never a licence to paraphrase: if a phrase has no clean equivalent, give the closest faithful rendering, not a prettier one.',
    '5. If the speech is unclear or cut off, translate the part you are sure of and mark the gap with […]. Never invent words to fill it.',
    '6. Output only the translation. No preamble, no notes, no alternatives, no transliteration.'
  ].join('\n');

  var TARGET_NAME = { 'zh-CN': 'Mandarin Chinese (spoken)', 'ar': 'Egyptian colloquial Arabic', 'en': 'English (spoken)' };

  function aiTargetName(tl) {
    var n = norm(tl);
    return TARGET_NAME[n === 'zh' ? 'zh-CN' : n] || TARGET_NAME['zh-CN'];
  }

  function loadAI() {
    try {
      var raw = localStorage.getItem(AI_STORE);
      if (!raw) return;
      var s = JSON.parse(raw);
      if (s && typeof s.key === 'string') ai.key = s.key;
      if (s && typeof s.model === 'string' && s.model) ai.model = s.model;
    } catch (e) { /* ignore */ }
  }
  function saveAI() {
    try { localStorage.setItem(AI_STORE, JSON.stringify({ key: ai.key, model: ai.model })); } catch (e) { /* ignore */ }
  }

  function stripWrapper(s) {
    var t = String(s || '').trim();
    t = t.replace(/^```[a-z]*\s*/i, '').replace(/```$/, '').trim();
    if (t.length > 1 && /^["“«]/.test(t) && /["”»]$/.test(t)) t = t.slice(1, -1).trim();
    return t;
  }

  function gemini(text, sl, tl) {
    if (!ai.key) { var e0 = new Error('no key'); e0.noKey = true; throw e0; }
    var url = 'https://generativelanguage.googleapis.com/v1beta/models/' +
      encodeURIComponent(ai.model) + ':generateContent';
    var body = {
      systemInstruction: { parts: [{ text: SYS_PROMPT }] },
      contents: [{ role: 'user', parts: [{ text: 'Target language: ' + aiTargetName(tl) + '\nSpeak this sentence:' + '\n' + text }] }],
      generationConfig: { temperature: 0.2, topP: 0.9, maxOutputTokens: 400 }
    };
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, 15000);
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': ai.key },
      body: JSON.stringify(body),
      signal: ctrl.signal
    }).then(function (r) {
      clearTimeout(timer);
      return r.text().then(function (t) {
        var j = null;
        try { j = JSON.parse(t); } catch (e) { /* not json */ }
        return { ok: r.ok, status: r.status, json: j };
      });
    }).then(function (res) {
      var j = res.json;
      if (j && j.error) {
        // Google's own wording is what the user needs to see, e.g. "API key not valid".
        var err = new Error(j.error.message || ('HTTP ' + res.status));
        err.code = j.error.code;
        throw err;
      }
      if (!res.ok) throw new Error('HTTP ' + res.status);
      var c = j && j.candidates && j.candidates[0];
      var out = c && c.content && c.content.parts ? c.content.parts.map(function (p) { return p.text || ''; }).join('') : '';
      out = stripWrapper(out);
      if (!out) throw new Error('empty answer' + (c && c.finishReason ? ' (' + c.finishReason + ')' : ''));
      return { text: out, detected: guessLang(text) };
    }).catch(function (err) {
      ai.lastError = (err && err.message) || 'error';
      throw err;
    });
  }

  var ENGINES = [
    { name: 'Gemini', fn: gemini, needsKey: true },
    { name: 'Google', fn: gtx },
    { name: 'Google', fn: gtxChrome },
    { name: 'MyMemory', fn: mymemory }
  ];

  // A grossly short translation means a clause was dropped (seen once with Google's endpoint).
  // Retry on the second Google host and keep the longer answer.
  function looksTruncated(src, out) {
    var s = String(src || '').replace(/\s+/g, '');
    var o = String(out || '').replace(/\s+/g, '');
    return s.length > 40 && o.length < s.length * 0.28;
  }

  function translate(text, sl, tl) {
    var i = 0;
    function attempt() {
      if (i >= ENGINES.length) return Promise.reject(new Error('all engines failed'));
      var e = ENGINES[i++];
      if (e.needsKey && !ai.key) return attempt();
      return e.fn(text, sl, tl).then(function (r) {
        if (!r || !r.text || !r.text.trim()) throw new Error('empty');
        r.engine = e.name;
        if (e.name === 'Google' && e.fn === gtx && looksTruncated(text, r.text)) {
          return gtxChrome(text, sl, tl).then(function (r2) {
            if (r2 && r2.text && r2.text.length > r.text.length) { r2.engine = 'Google'; return r2; }
            return r;
          }).catch(function () { return r; });
        }
        return r;
      }).catch(function () { return attempt(); });
    }
    return attempt();
  }

  /* ---------------- speech output ---------------- */
  var voicesCache = [];
  function refreshVoices() {
    if (!('speechSynthesis' in window)) return [];
    voicesCache = window.speechSynthesis.getVoices() || [];
    return voicesCache;
  }
  if ('speechSynthesis' in window) {
    refreshVoices();
    window.speechSynthesis.onvoiceschanged = function () { refreshVoices(); renderVoiceList(); };
  }

  var PREF = {
    zh: [/ting-?ting/i, /meijia/i, /sinji/i, /li-?mu/i, /yu-?shu/i],
    ar: [/maged/i, /laila/i, /ar[-_]sa/i, /arabic/i],
    en: [/samantha/i, /alex/i, /daniel/i, /google us english/i, /en[-_]us/i]
  };

  function pickVoice(langKey) {
    var vs = voicesCache.length ? voicesCache : refreshVoices();
    var want = LANGS[langKey] ? LANGS[langKey].tts : langKey;
    var pre = norm(want);
    var cands = vs.filter(function (v) { return norm(v.lang) === pre; });
    if (!cands.length) return null;
    var order = PREF[pre] || [];
    for (var i = 0; i < order.length; i++) {
      for (var j = 0; j < cands.length; j++) {
        if (order[i].test(cands[j].name) || order[i].test(cands[j].voiceURI)) return cands[j];
      }
    }
    var local = cands.filter(function (v) { return v.localService; });
    return (local[0] || cands[0]);
  }

  var primed = false;
  function primeSpeech() {
    if (primed || !('speechSynthesis' in window)) return;
    try {
      var u = new SpeechSynthesisUtterance(' ');
      u.volume = 0;
      window.speechSynthesis.speak(u);
      primed = true;
    } catch (e) { /* ignore */ }
  }

  function stopSpeaking() {
    if ('speechSynthesis' in window) {
      try { window.speechSynthesis.cancel(); } catch (e) { /* ignore */ }
    }
  }

  var speakGen = 0;
  function once(fn) { var done = false; return function () { if (done) return; done = true; fn(); }; }

  function speak(text, langKey, force) {
    if (!text) return;
    if (!('speechSynthesis' in window)) { toast('This browser has no speech output.'); return; }
    if (!state.autoSpeak && !force) return;
    try {
      window.speechSynthesis.cancel();
      var u = new SpeechSynthesisUtterance(text);
      var v = pickVoice(langKey);
      if (v) u.voice = v;
      u.lang = LANGS[langKey] ? LANGS[langKey].tts : 'zh-CN';
      u.rate = norm(u.lang) === 'zh' ? 0.92 : 0.98;
      u.pitch = 1;
      // In continuous mode the microphone is muted while the app talks, so the app
      // never hears its own voice and translates it back.
      var gen = ++speakGen;
      var finish = once(function () { if (gen === speakGen) contResumeAfterSpeech(); });
      u.onend = finish;
      u.onerror = finish;
      setTimeout(finish, Math.min(20000, 1500 + String(text).length * 130));
      contPauseForSpeech();
      window.speechSynthesis.speak(u);
      if (!v && !state.warnedVoice) {
        state.warnedVoice = true;
        toast('No ' + (norm(u.lang) === 'zh' ? 'Chinese' : norm(u.lang) === 'ar' ? 'Arabic' : 'English') +
          ' voice found on this device. Add it in Settings → Accessibility → Spoken Content → Voices.', 5200);
      }
    } catch (e) {
      toast('Speech output failed.');
    }
  }

  /* ---------------- cards ---------------- */
  function dirLabel(dir) { return dir === 'mine' ? 'You' : '中文'; }

  function makeCard(entry) {
    var art = document.createElement('article');
    art.className = 'card ' + entry.dir;
    art.dataset.id = entry.id;

    var dstLang = norm(entry.dstLang);
    var isRTL = dstLang === 'ar';
    art.innerHTML =
      '<div class="card-top">' +
        '<span class="who">' + esc(dirLabel(entry.dir)) + '</span>' +
        '<span class="meta">' + esc(entry.engine || '') + (entry.engine ? ' · ' : '') + esc(timeStr(entry.ts)) + '</span>' +
      '</div>' +
      '<p class="src" dir="auto">' + esc(entry.src) + '</p>' +
      '<p class="dst" dir="' + (isRTL ? 'rtl' : 'ltr') + '" lang="' + esc(entry.dstLang || '') + '">' + esc(entry.dst) + '</p>' +
      '<div class="row">' +
        '<button type="button" class="act play">🔊 Listen</button>' +
        '<button type="button" class="act check">↺ Back-check</button>' +
        '<button type="button" class="act copy">Copy</button>' +
      '</div>' +
      '<p class="back hidden"></p>';

    var playBtn = art.querySelector('.play');
    var checkBtn = art.querySelector('.check');
    var copyBtn = art.querySelector('.copy');
    var backEl = art.querySelector('.back');
    var dstEl = art.querySelector('.dst');

    playBtn.addEventListener('click', function (ev) {
      ev.stopPropagation();
      speak(entry.dst, norm(entry.dstLang), true);
    });
    copyBtn.addEventListener('click', function (ev) {
      ev.stopPropagation();
      var txt = entry.dst;
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(txt).then(function () { toast('Copied'); }, function () { toast('Copy failed'); });
      } else {
        var ta = document.createElement('textarea');
        ta.value = txt; document.body.appendChild(ta); ta.select();
        try { document.execCommand('copy'); toast('Copied'); } catch (e) { toast('Copy failed'); }
        document.body.removeChild(ta);
      }
    });
    checkBtn.addEventListener('click', function (ev) {
      ev.stopPropagation();
      if (entry.back) { backEl.textContent = entry.back; backEl.classList.remove('hidden'); return; }
      backEl.classList.remove('hidden');
      backEl.innerHTML = '<span class="shimmer"></span>';
      var target = norm(entry.srcLang) === 'zh' ? 'zh-CN' : state.his;
      translate(entry.dst, norm(entry.dstLang) === 'zh' ? 'zh-CN' : state.his, target).then(function (r) {
        entry.back = 'Back-check: ' + r.text;
        backEl.textContent = entry.back;
        save();
      }).catch(function () {
        backEl.textContent = 'Back-check unavailable right now.';
      });
    });
    dstEl.addEventListener('click', function () { openViewer(entry); });

    return art;
  }

  function addEntry(entry) {
    entry.id = entry.id || ('e' + Date.now() + Math.random().toString(36).slice(2, 6));
    state.entries.push(entry);
    if (state.entries.length > 60) state.entries = state.entries.slice(-60);
    var intro = $('intro');
    if (intro) intro.classList.add('hidden');
    $('feed').appendChild(makeCard(entry));
    scrollFeed();
    save();
    return entry;
  }

  function addPending(dir, src) {
    var id = 'p' + Date.now();
    var art = document.createElement('article');
    art.className = 'card ' + dir + ' pending';
    art.dataset.id = id;
    var isRTL = norm(state.his) === 'ar';
    art.innerHTML =
      '<div class="card-top"><span class="who">' + esc(dirLabel(dir)) + '</span><span class="meta">translating…</span></div>' +
      '<p class="src" dir="auto">' + esc(src) + '</p>' +
      '<p class="dst" dir="' + (dir === 'theirs' ? (isRTL ? 'rtl' : 'ltr') : 'ltr') + '"><span class="shimmer"></span></p>';
    var intro = $('intro');
    if (intro) intro.classList.add('hidden');
    $('feed').appendChild(art);
    scrollFeed();
    return { id: id, dir: dir, src: src, ts: Date.now(), el: art };
  }

  function resolvePending(pending, res, dstLang) {
    var el = pending.el;
    var entry = {
      id: pending.id, dir: pending.dir, src: pending.src, srcLang: res.detected || 'auto',
      dst: res.text, dstLang: dstLang, engine: res.engine, ts: pending.ts
    };
    var fresh = makeCard(entry);
    el.replaceWith(fresh);
    state.entries.push(entry);
    if (state.entries.length > 60) state.entries = state.entries.slice(-60);
    state.lastEngine = res.engine;
    updateStatus();
    scrollFeed();
    save();
    speak(entry.dst, norm(dstLang));
    return entry;
  }

  function failPending(pending, err) {
    var el = pending.el;
    el.classList.remove('pending');
    el.classList.add('failed');
    el.querySelector('.meta').textContent = 'failed';
    el.querySelector('.dst').textContent = 'Translation failed. Check the connection and try again.';
    var row = document.createElement('div');
    row.className = 'row';
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'act';
    btn.textContent = '↻ Retry';
    btn.addEventListener('click', function () {
      el.remove();
      processTurn(pending.src, pending.dir);
    });
    row.appendChild(btn);
    el.appendChild(row);
    console.warn('translate error', err);
  }

  function scrollFeed() {
    var f = $('feed');
    requestAnimationFrame(function () { f.scrollTop = f.scrollHeight; });
  }

  function renderAll() {
    var feed = $('feed');
    Array.prototype.slice.call(feed.querySelectorAll('.card')).forEach(function (n) { n.remove(); });
    if (state.entries.length) {
      var intro = $('intro');
      if (intro) intro.classList.add('hidden');
      state.entries.forEach(function (e) { feed.appendChild(makeCard(e)); });
      scrollFeed();
    }
  }

  /* ---------------- turn processing ---------------- */
  function processTurn(text, dir) {
    text = (text || '').trim();
    if (!text) return;
    var tl = dir === 'mine' ? 'zh-CN' : (state.his === 'ar' ? 'ar' : 'en');
    var pending = addPending(dir, text);
    translate(text, 'auto', tl).then(function (res) {
      // If he spoke Chinese into his own button, answer in his language instead.
      if (dir === 'mine' && norm(res.detected) === 'zh') {
        return translate(text, 'zh-CN', state.his).then(function (r2) {
          resolvePending(pending, r2, state.his);
        });
      }
      resolvePending(pending, res, tl);
    }).catch(function (err) {
      failPending(pending, err);
    });
  }

  /* ---------------- speech input ---------------- */
  var rec = null;
  var watchdog = null;
  var liveText = '';

  function setLive(text, dir) {
    var box = $('live');
    var t = $('liveText');
    if (text === null) { box.classList.add('hidden'); return; }
    box.classList.remove('hidden');
    box.classList.toggle('theirs', dir === 'theirs');
    t.textContent = text || 'Listening…';
    t.setAttribute('dir', 'auto');
  }

  function setMicState(dir) {
    var mine = $('micMine'), theirs = $('micTheirs');
    mine.classList.toggle('rec', dir === 'mine');
    theirs.classList.toggle('rec', dir === 'theirs');
  }

  function stopListening(silent) {
    if (watchdog) { clearTimeout(watchdog); watchdog = null; }
    if (rec) {
      try { rec.onend = null; rec.onerror = null; rec.stop(); } catch (e) { /* ignore */ }
      rec = null;
    }
    state.listening = false;
    state.dir = null;
    setMicState(null);
    setLive(null);
    if (!silent) { /* nothing */ }
  }

  function errorMessage(code) {
    switch (code) {
      case 'not-allowed':
      case 'service-not-allowed':
        return 'Microphone unavailable or blocked. Allow it in Settings, or type instead.';
      case 'no-speech':
        return 'I did not hear anything. Try again.';
      case 'audio-capture':
        return 'No microphone found.';
      case 'network':
        return 'Speech service unreachable. Check the connection, or type instead.';
      case 'aborted':
        return '';
      default:
        return 'Voice input stopped (' + code + ').';
    }
  }

  function startListening(dir) {
    if (!SR) {
      toast('Voice input is not available here. Type instead.', 3200);
      openSheet(dir);
      return;
    }
    if (state.listening) {
      stopListening();
      if (state.dir === dir) return;
    }
    primeSpeech();
    stopSpeaking();

    state.listening = true;
    state.dir = dir;
    setMicState(dir);
    setLive('Listening…', dir);

    var langKey = dir === 'mine' ? state.his : 'zh';
    var locales = LANGS[langKey].rec.slice();
    var li = 0;

    function begin() {
      var r = new SR();
      rec = r;
      r.lang = locales[li];
      r.continuous = false;
      r.interimResults = true;
      r.maxAlternatives = 1;
      var finalText = '';
      var interimText = '';
      var finished = false;

      r.onresult = function (ev) {
        interimText = '';
        for (var i = ev.resultIndex; i < ev.results.length; i++) {
          var res = ev.results[i];
          if (res.isFinal) finalText += res[0].transcript;
          else interimText += res[0].transcript;
        }
        setLive(finalText || interimText, dir);
        if (finalText && !finished) {
          finished = true;
          var text = finalText.trim();
          stopListening(true);
          if (text) processTurn(text, dir);
        }
      };

      r.onerror = function (ev) {
        var code = ev && ev.error;
        if (code === 'language-not-supported' && li < locales.length - 1) {
          li++;
          try { r.onend = null; r.abort(); } catch (e) { /* ignore */ }
          rec = null;
          begin();
          return;
        }
        if (code === 'aborted') return;
        stopListening(true);
        var msg = errorMessage(code);
        if (msg) toast(msg, 3400);
        if (code === 'not-allowed' || code === 'service-not-allowed' || code === 'network') {
          setTimeout(function () { openSheet(dir); }, 400);
        }
      };

      r.onend = function () {
        if (finished) return;
        var text = (finalText || interimText).trim();
        stopListening(true);
        if (text) processTurn(text, dir);
        else toast('I did not catch that. Try again.', 2600);
      };

      try {
        r.start();
      } catch (e) {
        stopListening(true);
        toast('Could not start the microphone. Type instead.', 3200);
        return;
      }

      if (watchdog) clearTimeout(watchdog);
      watchdog = setTimeout(function () {
        if (state.listening) {
          try { r.stop(); } catch (e) { /* ignore */ }
        }
      }, 25000);
    }
    begin();
  }

  /* ---------------- continuous listening ---------------- */
  var CONT_GRACE = 1200;     // ms of quiet that closes an utterance
  var CONT_MAX_CHARS = 320;  // runaway guard when there is neither pause nor punctuation

  var cont = {
    on: false, dir: 'mine', startedAt: 0, tick: null,
    rec: null, buffer: '', flushTimer: null, restartTimer: null, watchdog: null,
    lastResultAt: 0, fails: 0, paused: false, segEmpty: 0, locale: null, stoppedReason: ''
  };

  function contDirText() {
    if (cont.dir === 'mine') return (state.his === 'ar' ? 'AR' : 'EN') + '→中';
    return '中→' + (state.his === 'ar' ? 'AR' : 'EN');
  }

  function contTimeText() {
    var s = Math.max(0, Math.floor((Date.now() - cont.startedAt) / 1000));
    var m = Math.floor(s / 60), ss = s % 60;
    return (m < 10 ? '0' : '') + m + ':' + (ss < 10 ? '0' : '') + ss;
  }

  function renderCont() {
    var pill = $('contPill'), bar = $('contBar');
    if (!pill || !bar) return;
    var stopped = !!cont.stoppedReason;
    if (!cont.on && !stopped) {
      pill.classList.remove('hidden');
      bar.classList.add('hidden');
      $('micMine').classList.remove('cont-live');
      $('micTheirs').classList.remove('cont-live');
      return;
    }
    pill.classList.add('hidden');
    bar.classList.remove('hidden');
    bar.classList.toggle('theirs', cont.dir === 'theirs');
    bar.classList.toggle('stopped', stopped);
    bar.classList.toggle('speaking', !stopped && cont.paused);
    $('contTime').textContent = contTimeText();
    $('contDir').textContent = contDirText();
    $('contLabel').textContent = stopped ? 'Stopped — tap to resume' : (cont.paused ? 'Speaking…' : 'Still listening');
    $('contStop').textContent = stopped ? 'Resume' : 'Stop';
    $('micMine').classList.toggle('cont-live', cont.on && cont.dir === 'mine');
    $('micTheirs').classList.toggle('cont-live', cont.on && cont.dir === 'theirs');
  }

  function contStart(dir) {
    if (!SR) { toast('Voice input is not available here. Type instead.', 3200); openSheet(dir || 'mine'); return; }
    if (cont.on) return;
    stopListening(true);
    stopSpeaking();
    primeSpeech();
    cont.on = true;
    cont.dir = dir || cont.dir || 'mine';
    cont.startedAt = Date.now();
    cont.buffer = '';
    cont.fails = 0;
    cont.paused = false;
    cont.segEmpty = 0;
    cont.locale = null;
    cont.stoppedReason = '';
    if (cont.tick) clearInterval(cont.tick);
    cont.tick = setInterval(function () {
      var t = $('contTime');
      if (t && cont.on) t.textContent = contTimeText();
    }, 1000);
    renderCont();
    setLive('Listening…', cont.dir);
    startContRec();
  }

  function contStop(reason) {
    var wasOn = cont.on;
    cont.on = false;
    cont.paused = false;
    clearTimeout(cont.flushTimer); cont.flushTimer = null;
    clearTimeout(cont.restartTimer); cont.restartTimer = null;
    clearTimeout(cont.watchdog); cont.watchdog = null;
    if (cont.tick) { clearInterval(cont.tick); cont.tick = null; }
    var r = cont.rec;
    cont.rec = null;
    if (r) { try { r.onend = null; r.onerror = null; r.abort(); } catch (e) { /* ignore */ } }
    if (wasOn) flushBuffer();
    setLive(null);
    cont.stoppedReason = reason || '';
    renderCont();
    if (reason === 'refused') toast('The microphone was refused. Tap Resume to try again.', 4200);
    else if (reason === 'failed') toast('Listening stopped. Tap Resume to continue.', 4200);
  }

  function contRestart(delay) {
    if (!cont.on || cont.paused) return;
    clearTimeout(cont.restartTimer);
    cont.restartTimer = setTimeout(function () {
      cont.restartTimer = null;
      startContRec();
    }, delay == null ? 250 : delay);
  }

  function abortContRec(delay) {
    var r = cont.rec;
    cont.rec = null;
    if (r) { try { r.onend = null; r.onerror = null; r.abort(); } catch (e) { /* ignore */ } }
    contRestart(delay);
  }

  function startContRec() {
    if (!cont.on || cont.paused) return;
    var langKey = cont.dir === 'mine' ? state.his : 'zh';
    var locales = LANGS[langKey].rec;
    var locale = cont.locale && locales.indexOf(cont.locale) >= 0 ? cont.locale : locales[0];
    var r;
    try { r = new SR(); } catch (e) { contStop('failed'); return; }
    cont.rec = r;
    r.lang = locale;
    r.continuous = false;
    r.interimResults = true;
    r.maxAlternatives = 1;
    var gotText = false;
    var startedAt = Date.now();

    r.onresult = function (ev) {
      cont.fails = 0;
      cont.segEmpty = 0;
      var interim = '', fin = '';
      for (var i = ev.resultIndex; i < ev.results.length; i++) {
        var res = ev.results[i];
        if (res.isFinal) fin += res[0].transcript; else interim += res[0].transcript;
      }
      if (interim) {
        gotText = true;
        cont.lastResultAt = Date.now();
        setLive(cont.buffer ? cont.buffer + ' ' + interim : interim, cont.dir);
      }
      if (fin) {
        gotText = true;
        cont.lastResultAt = Date.now();
        contAppend(fin);
      }
    };

    r.onerror = function (ev) { contOnError(ev && ev.error, locale, locales); };

    r.onend = function () {
      if (cont.rec === r) cont.rec = null;
      if (!cont.on || cont.paused) return;
      if (gotText) contRestart(220);
      else { cont.segEmpty++; contRestart(900); }
    };

    try {
      r.start();
    } catch (e) {
      cont.rec = null;
      contRestart(700);
      return;
    }

    (function armWatch() {
      clearTimeout(cont.watchdog);
      cont.watchdog = setTimeout(function () {
        if (!cont.on || cont.paused) return;
        var idle = Date.now() - Math.max(cont.lastResultAt, startedAt);
        if (gotText && idle > 9000) { abortContRec(200); return; }
        if (!gotText && Date.now() - startedAt > 20000) { abortContRec(200); return; }
        armWatch();
      }, 3000);
    })();
  }

  function contOnError(code, locale, locales) {
    if (code === 'language-not-supported') {
      var i = locales.indexOf(locale);
      if (i >= 0 && i < locales.length - 1) { cont.locale = locales[i + 1]; abortContRec(150); return; }
    }
    if (code === 'aborted') { if (cont.on && !cont.paused && !cont.restartTimer) contRestart(300); return; }
    if (code === 'not-allowed' || code === 'service-not-allowed') { contStop('refused'); return; }
    if (code === 'no-speech') { contRestart(700); return; }
    cont.fails++;
    if (cont.fails >= 3) { contStop('failed'); return; }
    abortContRec(700 * cont.fails);
  }

  // Index just past the last real sentence boundary, or -1. Digits like 3.5 are not boundaries.
  function lastBoundary(s) {
    var idx = -1;
    var marks = '.!?\u061F\u3002\uFF01\uFF1F\u2026';
    var closers = '"\u201D\u2019)\uFF09]';
    for (var i = 0; i < s.length; i++) {
      if (marks.indexOf(s.charAt(i)) < 0) continue;
      var prev = i > 0 ? s.charAt(i - 1) : '';
      var next = i + 1 < s.length ? s.charAt(i + 1) : '';
      if (/\d/.test(prev) && /\d/.test(next)) continue;
      var j = i + 1;
      while (j < s.length && closers.indexOf(s.charAt(j)) >= 0) j++;
      idx = j;
      i = j - 1;
    }
    return idx;
  }

  function contAppend(text) {
    var t = String(text || '').trim();
    if (!t) return;
    cont.buffer = cont.buffer ? cont.buffer + ' ' + t : t;
    var cut = lastBoundary(cont.buffer);
    if (cut > 0) {
      var ready = cont.buffer.slice(0, cut).trim();
      cont.buffer = cont.buffer.slice(cut).trim();
      if (ready) processTurn(ready, cont.dir);
    } else if (cont.buffer.length > CONT_MAX_CHARS) {
      var sp = cont.buffer.lastIndexOf(' ');
      var at = sp > 40 ? sp : CONT_MAX_CHARS;
      var head = cont.buffer.slice(0, at).trim();
      cont.buffer = cont.buffer.slice(at).trim();
      if (head) processTurn(head, cont.dir);
    }
    scheduleFlush();
  }

  function scheduleFlush() {
    clearTimeout(cont.flushTimer);
    cont.flushTimer = setTimeout(function () {
      cont.flushTimer = null;
      flushBuffer();
    }, CONT_GRACE);
  }

  function flushBuffer() {
    clearTimeout(cont.flushTimer);
    cont.flushTimer = null;
    var buf = cont.buffer.trim();
    cont.buffer = '';
    if (buf) processTurn(buf, cont.dir);
  }

  function contPauseForSpeech() {
    if (!cont.on || cont.paused) return;
    cont.paused = true;
    clearTimeout(cont.restartTimer); cont.restartTimer = null;
    clearTimeout(cont.watchdog); cont.watchdog = null;
    var r = cont.rec;
    cont.rec = null;
    if (r) { try { r.onend = null; r.onerror = null; r.stop(); } catch (e) { /* ignore */ } }
    setLive(null);
    renderCont();
  }

  function contResumeAfterSpeech() {
    if (!cont.on || !cont.paused) return;
    cont.paused = false;
    renderCont();
    contRestart(300);
  }

  function contSwitch(dir) {
    if (!cont.on || cont.dir === dir) return;
    flushBuffer();
    cont.dir = dir;
    cont.locale = null;
    setLive('Listening…', dir);
    abortContRec(200);
    renderCont();
  }

  /* ---------------- typing sheet ---------------- */
  var sheetDir = 'mine';
  function openSheet(dir) {
    sheetDir = dir || 'mine';
    var seg = $('sheetLang');
    Array.prototype.forEach.call(seg.querySelectorAll('button'), function (b) {
      b.classList.toggle('on', b.dataset.dir === sheetDir);
    });
    $('sheetLangTheirs').textContent = state.his === 'ar' ? '→ العربية' : '→ English';
    $('sheetHint').textContent = SR
      ? 'Type, or tap the microphone key on the iPhone keyboard and speak, then press Translate.'
      : 'Voice input is not available in this browser. Tap the microphone key on the iPhone keyboard and speak, then press Translate.';
    $('sheetWrap').classList.remove('hidden');
    setTimeout(function () { $('sheetInput').focus(); }, 120);
  }
  function closeSheet() {
    $('sheetWrap').classList.add('hidden');
    $('sheetInput').value = '';
  }

  /* ---------------- viewer ---------------- */
  function openViewer(entry) {
    $('viewerSrc').textContent = entry.src;
    $('viewerSrc').setAttribute('dir', 'auto');
    var d = $('viewerDst');
    d.textContent = entry.dst;
    d.setAttribute('dir', norm(entry.dstLang) === 'ar' ? 'rtl' : 'ltr');
    $('viewer').classList.remove('hidden');
    fitViewer();
    setTimeout(fitViewer, 60);
  }
  function fitViewer() {
    var d = $('viewerDst');
    var srcH = $('viewerSrc').getBoundingClientRect().height || 0;
    var avail = Math.max(140, window.innerHeight - 210 - srcH);
    var size = 46;
    d.style.fontSize = size + 'px';
    var guard = 0;
    while (d.getBoundingClientRect().height > avail && size > 17 && guard < 60) {
      size -= 2;
      d.style.fontSize = size + 'px';
      guard++;
    }
  }

  /* ---------------- status / voice list ---------------- */
  function updateStatus() {
    var s = $('statusLine');
    if (!navigator.onLine) { s.textContent = 'Offline — no translation'; return; }
    s.textContent = state.lastEngine ? ('Online · ' + state.lastEngine) : 'مترجم فوري · 实时翻译';
  }

  function renderVoiceList() {
    var box = $('voiceList');
    if (!box) return;
    if (!('speechSynthesis' in window)) {
      box.innerHTML = '<div class="voice-line"><span>Speech output</span><span class="no">not available</span></div>';
      return;
    }
    refreshVoices();
    var rows = [['zh', 'Chinese (中文)'], ['ar', 'Arabic (العربية)'], ['en', 'English']].map(function (p) {
      var v = pickVoice(p[0]);
      return '<div class="voice-line"><span>' + p[1] + '</span><span class="' + (v ? 'ok' : 'no') + '">' +
        (v ? esc(v.name) : 'no voice installed') + '</span></div>';
    });
    var total = voicesCache.length;
    rows.push('<div class="voice-line"><span>Voices on device</span><span>' + total + '</span></div>');
    box.innerHTML = rows.join('');
  }

  /* ---------------- AI settings + sample check ---------------- */
  var SAMPLES = [
    { text: 'أنا محتاج أقدم على إجازة الأسبوع الجاي، ممكن أعرف الإجراءات؟', tl: 'zh-CN' },
    { text: 'المرتب بيتحول يوم كام في الشهر؟', tl: 'zh-CN' },
    { text: 'أنا مش فاهم حاجة في العقد، ممكن تشرحولي بالراحة؟', tl: 'zh-CN' },
    { text: 'الأوضة فيها نت ومية ولا لأ؟', tl: 'zh-CN' },
    { text: 'أنا عايز أزور الشقة بكرة الساعة أربعة العصر، ينفع؟', tl: 'zh-CN' },
    { text: 'لو حصلت مشكلة في الشقة، أكلم مين؟', tl: 'zh-CN' },
    { text: '我们这边合同是两年一签，试用期两个月。', tl: 'his' },
    { text: '房租每个月五号之前交，押一付三。', tl: 'his' },
    { text: '明天下午三点我在办公室等您，可以吗？', tl: 'his' },
    { text: '这个费用不包括水电，水电您自己交。', tl: 'his' }
  ];

  function renderAI() {
    var st = $('aiStatus');
    if (!st) return;
    if (ai.key) {
      st.innerHTML = 'On. Gemini (' + esc(ai.model) + ') translates first; Google Translate takes over automatically if a call fails or the daily quota runs out.' +
        (ai.lastError ? '<br><span class="no">Last error: ' + esc(ai.lastError) + '</span>' : '');
    } else {
      st.textContent = 'Not set up. Google Translate is being used, which gives formal Arabic and written Chinese.';
    }
    var m = $('aiModel');
    if (m && document.activeElement !== m) m.value = ai.model;
  }

  function setAiState(text, kind) {
    var el = $('aiSaveState');
    if (!el) return;
    if (!text) {
      el.className = 'ai-state hidden';
      el.textContent = '';
      return;
    }
    el.className = 'ai-state' + (kind ? ' ' + kind : '');
    el.textContent = text;
  }

  function runSamples() {
    if (!ai.key) { toast('Add a key first.', 2600); return; }
    var box = $('sampleOut');
    box.innerHTML = '';
    var rows = SAMPLES.map(function (s) {
      var row = document.createElement('div');
      row.className = 'sample-row';
      row.innerHTML = '<div class="s-src" dir="auto"></div><div class="s-dst">…</div>';
      row.querySelector('.s-src').textContent = s.text;
      box.appendChild(row);
      return { row: row, s: s, out: '' };
    });
    var i = 0;
    function next() {
      if (i >= rows.length) { toast('Sample lines finished.', 2400); renderAI(); return; }
      var it = rows[i++];
      var tl = it.s.tl === 'his' ? state.his : it.s.tl;
      gemini(it.s.text, 'auto', tl).then(function (r) {
        var d = it.row.querySelector('.s-dst');
        d.textContent = r.text;
        it.out = r.text;
      }).catch(function (e) {
        var d = it.row.querySelector('.s-dst');
        d.classList.add('bad');
        d.textContent = 'Failed: ' + ((e && e.message) || 'error');
      }).then(function () { setTimeout(next, 400); });
    }
    next();
  }

  function copySamples() {
    var rows = Array.prototype.slice.call(document.querySelectorAll('#sampleOut .sample-row'));
    if (!rows.length) { toast('Run the sample lines first.', 2600); return; }
    var lines = rows.map(function (row, i) {
      return (i + 1) + '. ' + row.querySelector('.s-src').textContent + '\n   -> ' + row.querySelector('.s-dst').textContent;
    });
    var txt = lines.join('\n');
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(txt).then(function () { toast('Copied.'); }, function () { toast('Copy failed.'); });
    } else {
      var ta = document.createElement('textarea');
      ta.value = txt; document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); toast('Copied.'); } catch (e) { toast('Copy failed.'); }
      document.body.removeChild(ta);
    }
  }

  /* ---------------- events ---------------- */
  function bind() {
    $('micMine').addEventListener('click', function () { if (cont.on) contSwitch('mine'); else startListening('mine'); });
    $('micTheirs').addEventListener('click', function () { if (cont.on) contSwitch('theirs'); else startListening('theirs'); });
    $('liveStop').addEventListener('click', function () { stopListening(); });
    $('typeBtn').addEventListener('click', function () { openSheet('mine'); });

    $('contPill').addEventListener('click', function () { contStart('mine'); });
    $('contStop').addEventListener('click', function () {
      if (cont.stoppedReason) { cont.stoppedReason = ''; contStart(cont.dir); }
      else contStop('');
    });

    $('aiSave').addEventListener('click', function () {
      var v = $('aiKey').value.trim();
      if (!v) { setAiState('Paste a key in the box first.', 'bad'); toast('Paste a key first.', 2600); return; }
      ai.key = v;
      ai.lastError = '';
      saveAI();
      $('aiKey').value = '';
      renderAI();
      setAiState('Saved. Checking the key with Google…', 'pending');
      toast('Checking the key…', 2200);
      gemini('مرحبا، إزيك؟', 'auto', 'zh-CN').then(function (r) {
        ai.lastError = '';
        renderAI();
        setAiState('Saved and working. Gemini answered: ' + r.text, 'ok');
        toast('Colloquial engine on: ' + r.text, 4200);
      }).catch(function (e) {
        renderAI();
        setAiState('Saved, but Google rejected it: ' + ((e && e.message) || 'unknown error') +
          '. Check the key at aistudio.google.com/apikey and paste it again.', 'bad');
        toast('Key saved, but the test call failed: ' + ((e && e.message) || 'error'), 6000);
      });
    });
    $('aiClear').addEventListener('click', function () {
      ai.key = '';
      ai.lastError = '';
      saveAI();
      renderAI();
      setAiState('Key removed. Google Translate is used.', 'pending');
      toast('Key removed. Google Translate is used.', 3000);
    });
    $('aiShow').addEventListener('click', function () {
      var el = $('aiKey');
      el.type = el.type === 'password' ? 'text' : 'password';
      $('aiShow').textContent = el.type === 'password' ? 'Show' : 'Hide';
    });
    $('aiModel').addEventListener('change', function () {
      var v = $('aiModel').value.trim();
      ai.model = v || 'gemini-3.5-flash-lite';
      saveAI();
      renderAI();
    });
    $('aiSamples').addEventListener('click', runSamples);
    $('aiCopy').addEventListener('click', copySamples);

    Array.prototype.forEach.call($('langSeg').querySelectorAll('button'), function (b) {
      b.addEventListener('click', function () {
        state.his = b.dataset.lang;
        Array.prototype.forEach.call($('langSeg').querySelectorAll('button'), function (x) {
          x.classList.toggle('on', x === b);
        });
        applyHisLang();
        save();
        if (cont.on) {
          flushBuffer();
          cont.locale = null;
          abortContRec(200);
          renderCont();
        }
      });
    });

    $('speakToggle').addEventListener('click', function () {
      state.autoSpeak = !state.autoSpeak;
      $('speakToggle').setAttribute('aria-pressed', String(state.autoSpeak));
      if (!state.autoSpeak) stopSpeaking();
      save();
      toast(state.autoSpeak ? 'Spoken answers on' : 'Spoken answers off');
    });

    $('menuBtn').addEventListener('click', function () {
      $('menuWrap').classList.remove('hidden');
      renderVoiceList();
    });
    $('menuClose').addEventListener('click', function () { $('menuWrap').classList.add('hidden'); });
    $('menuWrap').addEventListener('click', function (e) { if (e.target === $('menuWrap')) $('menuWrap').classList.add('hidden'); });

    $('sheetClose').addEventListener('click', closeSheet);
    $('sheetWrap').addEventListener('click', function (e) { if (e.target === $('sheetWrap')) closeSheet(); });
    Array.prototype.forEach.call($('sheetLang').querySelectorAll('button'), function (b) {
      b.addEventListener('click', function () {
        sheetDir = b.dataset.dir;
        Array.prototype.forEach.call($('sheetLang').querySelectorAll('button'), function (x) {
          x.classList.toggle('on', x === b);
        });
      });
    });
    $('sheetGo').addEventListener('click', function () {
      var v = $('sheetInput').value.trim();
      if (!v) { $('sheetInput').focus(); return; }
      closeSheet();
      processTurn(v, sheetDir);
    });

    $('viewer').addEventListener('click', function () { $('viewer').classList.add('hidden'); });

    $('testZh').addEventListener('click', function () { speak('你好，很高兴认识你。', 'zh', true); });
    $('testAr').addEventListener('click', function () {
      speak(state.his === 'ar' ? 'مرحباً، كيف حالك؟' : 'Hello, how are you?', state.his, true);
    });

    $('clearAll').addEventListener('click', function () {
      if (!confirm('Clear the whole conversation?')) return;
      state.entries = [];
      save();
      renderAll();
      $('menuWrap').classList.add('hidden');
      $('intro').classList.remove('hidden');
      toast('Conversation cleared');
    });

    window.addEventListener('online', function () { updateStatus(); $('banner').classList.add('hidden'); });
    window.addEventListener('offline', function () {
      updateStatus();
      var b = $('banner');
      b.textContent = 'No internet connection. Translation needs a connection.';
      b.classList.remove('hidden');
    });
    window.addEventListener('resize', function () {
      if (!$('viewer').classList.contains('hidden')) fitViewer();
    });
  }

  function applyHisLang() {
    var L = LANGS[state.his];
    $('micMineSub').textContent = L.label + ' → 中文';
    $('micTheirsSub').textContent = '中文 → ' + L.label;
    $('sheetLangTheirs').textContent = state.his === 'ar' ? '→ العربية' : '→ English';
  }

  /* ---------------- boot ---------------- */
  function boot() {
    load();
    loadAI();
    $('speakToggle').setAttribute('aria-pressed', String(state.autoSpeak));
    Array.prototype.forEach.call($('langSeg').querySelectorAll('button'), function (b) {
      b.classList.toggle('on', b.dataset.lang === state.his);
    });
    applyHisLang();
    bind();
    renderAll();
    updateStatus();

    if (!navigator.onLine) {
      var b = $('banner');
      b.textContent = 'No internet connection. Translation needs a connection.';
      b.classList.remove('hidden');
    }
    if (!SR) {
      var bn = $('banner');
      bn.textContent = 'Voice input is not available in this browser. Use the keyboard button ⌨ and the iPhone keyboard microphone.';
      bn.classList.remove('hidden');
    }
    $('engineInfo').textContent = 'Automatic: Gemini with your own key, then Google Translate, then MyMemory. No account or key is needed for the fallbacks.';
    renderAI();
    renderCont();

    // expose a tiny hook for automated testing only
    window.__mutarjim = {
      state: state,
      ai: ai,
      cont: cont,
      processTurn: processTurn,
      translate: translate,
      speak: speak,
      pickVoice: pickVoice,
      contStart: contStart,
      contStop: contStop,
      contAppend: contAppend,
      lastBoundary: lastBoundary,
      runSamples: runSamples,
      SAMPLES: SAMPLES
    };
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
