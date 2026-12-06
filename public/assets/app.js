/* ==========================================================================
   tik2mp4 — shared front-end logic
   Works across three page variants, switched by <body data-page="...">:
     home   — generic downloader  (baixar video tiktok)
     salvar — save / archive page (salvar video tiktok)
     mp3    — audio extraction    (tiktok mp3)
   ========================================================================== */
(function () {
  'use strict';

  var PAGE = document.body.getAttribute('data-page') || 'home';

  var form = document.getElementById('searchForm');
  var input = document.getElementById('urlInput');
  var submitBtn = document.getElementById('submitBtn');
  var pasteBtn = document.getElementById('pasteBtn');
  var resultArea = document.getElementById('resultArea');
  var header = document.getElementById('siteHeader');

  if (!form || !input || !resultArea) return;

  var loading = false;

  /* ---------- copy per page ---------- */
  var LABELS = {
    home: {
      cta: 'Baixar',
      primaryVideo: 'MP4 HD',
      secondaryVideo: 'MP4 SD',
      audio: 'Áudio MP3'
    },
    salvar: {
      cta: 'Baixar',
      primaryVideo: 'Salvar em HD',
      secondaryVideo: 'Salvar em SD',
      audio: 'Salvar só o áudio'
    },
    mp3: {
      cta: 'Baixar',
      primaryVideo: 'MP4 HD',
      secondaryVideo: 'MP4 SD',
      audio: 'Baixar MP3'
    }
  };
  var L = LABELS[PAGE] || LABELS.home;

  /* ---------- helpers ---------- */
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function fmtDuration(sec) {
    var s = Number(sec) || 0;
    if (s <= 0) return '';
    var m = Math.floor(s / 60);
    var r = Math.floor(s % 60);
    return m + ':' + (r < 10 ? '0' : '') + r;
  }

  function fmtBytes(b) {
    var n = Number(b) || 0;
    if (!n) return '';
    if (n < 1024 * 1024) return (n / 1024).toFixed(0) + ' KB';
    return (n / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function setLoading(on) {
    loading = on;
    submitBtn.disabled = on;
    submitBtn.classList.toggle('loading', on);
  }

  function clearResult() { resultArea.innerHTML = ''; }

  function showError(msg) {
    resultArea.innerHTML =
      '<div class="error-box">' +
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 8v5"/><path d="M12 16.5v.01"/></svg>' +
        '<p>' + esc(msg) + '</p>' +
      '</div>';
  }

  function showSkeleton() {
    resultArea.innerHTML =
      '<div class="skeleton">' +
        '<div class="sk sk-thumb"></div>' +
        '<div class="sk-lines">' +
          '<div class="sk sk-line w40"></div>' +
          '<div class="sk sk-line"></div>' +
          '<div class="sk sk-line w60"></div>' +
          '<div class="sk sk-line h40"></div>' +
        '</div>' +
      '</div>';
  }

  var ICON_DOWNLOAD = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11m0 0l-4.2-4.2M12 15l4.2-4.2"/><path d="M5 19h14"/></svg>';
  var ICON_SAVE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M19 21H5a2 2 0 01-2-2V5a2 2 0 012-2h11l5 5v11a2 2 0 01-2 2z"/><path d="M17 21v-8H7v8M7 3v5h8"/></svg>';
  var ICON_MUSIC = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>';

  function videoBtn(m, opts) {
    var cls = 'dl-btn' + (opts.primary ? ' primary' : '');
    var label = opts.label;
    var sizeHtml = opts.bytes ? ' · <span class="size">' + esc(fmtBytes(opts.bytes)) + '</span>' : '';
    var icon = PAGE === 'salvar' ? ICON_SAVE : ICON_DOWNLOAD;
    return '<a class="' + cls + '" href="/api/dl/' + esc(m.id) + '" download>' +
      icon + '<span>' + esc(label) + sizeHtml + '</span></a>';
  }

  function audioBtn(m, primary) {
    var cls = 'audio' + (primary ? ' primary' : '');
    return '<a class="dl-btn ' + cls + '" href="/api/dl/' + esc(m.id) + '" download>' +
      ICON_MUSIC + '<span>' + esc(L.audio) + '</span></a>';
  }

  function buildActions(data) {
    var vids = data.video || {};
    var hasHd = !!vids.hd;
    var hasSd = !!vids.sd;
    var hasAudio = !!data.audio;

    /* MP3 page: audio is the hero action */
    if (PAGE === 'mp3') {
      var out = [];
      if (hasAudio) out.push(audioBtn(data.audio, true));
      if (hasHd) out.push(videoBtn(vids.hd, { primary: false, label: L.primaryVideo, bytes: vids.hd.bytes }));
      else if (hasSd) out.push(videoBtn(vids.sd, { primary: false, label: L.primaryVideo, bytes: vids.sd.bytes }));
      return out;
    }

    var btns = [];
    if (hasHd) {
      btns.push(videoBtn(vids.hd, { primary: true, label: L.primaryVideo, bytes: vids.hd.bytes }));
      if (hasSd) btns.push(videoBtn(vids.sd, { primary: false, label: L.secondaryVideo, bytes: vids.sd.bytes }));
    } else if (hasSd) {
      btns.push(videoBtn(vids.sd, { primary: true, label: L.primaryVideo, bytes: vids.sd.bytes }));
    }
    if (hasAudio) btns.push(audioBtn(data.audio, false));
    return btns;
  }

  function renderResult(data) {
    var html = '<div class="card">';

    html += '<div class="result-top">';
    html += '<div class="thumb">';
    if (data.cover) {
      html += '<img src="' + esc(data.cover) + '" alt="Capa do vídeo do TikTok" loading="eager" onerror="this.style.display=\'none\'" />';
    }
    if (data.duration) html += '<span class="dur">' + esc(fmtDuration(data.duration)) + '</span>';
    html += '</div>';

    html += '<div class="meta">';
    if (data.author && (data.author.nickname || data.author.username)) {
      html += '<div class="author">';
      if (data.author.avatar) {
        html += '<img src="' + esc(data.author.avatar) + '" alt="" loading="lazy" onerror="this.style.display=\'none\'" />';
      }
      html += '<span class="author-name">' + esc(data.author.nickname || ('@' + data.author.username)) + '</span></div>';
    }
    if (data.title) html += '<p class="title">' + esc(data.title) + '</p>';
    if (data.musicTitle) {
      html += '<div class="music-row">' + ICON_MUSIC + '<span>' + esc(data.musicTitle) + '</span></div>';
    }
    html += '</div></div>';

    var btns = buildActions(data);
    if (btns.length) html += '<div class="actions">' + btns.join('') + '</div>';

    if (data.images && data.images.length) {
      html += '<div class="slides">';
      data.images.forEach(function (src, i) {
        html += '<a class="slide" href="' + esc(src) + '" target="_blank" rel="noopener">' +
          '<img src="' + esc(src) + '" alt="Imagem ' + (i + 1) + '" loading="lazy" referrerpolicy="no-referrer" />' +
          '<span class="n">' + (i + 1) + '</span></a>';
      });
      html += '</div>';
    }

    html += '</div>';
    resultArea.innerHTML = html;
  }

  function parse(rawUrl) {
    if (loading) return;
    var url = (rawUrl || '').trim();
    if (!url) {
      showError('Cole o link de um vídeo do TikTok primeiro.');
      input.focus();
      return;
    }

    setLoading(true);
    clearResult();
    showSkeleton();

    fetch('/api/info', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: url })
    })
      .then(function (r) { return r.json().then(function (j) { return { status: r.status, body: j }; }); })
      .then(function (res) {
        if (res.body && res.body.ok && res.body.result) {
          renderResult(res.body.result);
        } else {
          showError((res.body && res.body.message) || 'Não foi possível processar esse link. Tente outro.');
        }
      })
      .catch(function () {
        showError('Falha de conexão. Verifique sua internet e tente novamente.');
      })
      .finally(function () { setLoading(false); });
  }

  /* ---------- events ---------- */
  form.addEventListener('submit', function (e) {
    e.preventDefault();
    parse(input.value);
  });

  input.addEventListener('paste', function () {
    setTimeout(function () {
      var v = input.value.trim();
      if (/^https?:\/\/(\w+\.)?tiktok\.com\//i.test(v)) parse(v);
    }, 60);
  });

  if (pasteBtn) {
    if (navigator.clipboard && navigator.clipboard.readText) {
      pasteBtn.style.display = 'inline-flex';
    }
    pasteBtn.addEventListener('click', function () {
      navigator.clipboard.readText().then(function (text) {
        input.value = text.trim();
        input.focus();
        if (/^https?:\/\/(\w+\.)?tiktok\.com\//i.test(input.value)) parse(input.value);
      }).catch(function () { input.focus(); });
    });
  }

  /* header border on scroll */
  function onScroll() {
    if (!header) return;
    if (window.scrollY > 8) header.classList.add('scrolled');
    else header.classList.remove('scrolled');
  }
  window.addEventListener('scroll', onScroll, { passive: true });
  onScroll();

  /* query-string support: /pt/salvar-video-tiktok?url=... */
  try {
    var qs = new URLSearchParams(window.location.search);
    var q = qs.get('url');
    if (q) {
      input.value = q;
      if (/tiktok\.com/i.test(q)) parse(q);
    }
  } catch (e) {}
})();
