// ==UserScript==
// @name         VietSchool Helper
// @namespace    https://truonghocviet.vn/
// @version      1.4.0
// @description  Sakura Edition cho VietSchool (tracnghiem*.truonghocviet.vn): tự chọn đáp án đã nhớ, giải cả đề bằng Gemini AI, tự luận, tự chuyển câu, xuất/nhập .txt, đồng bộ GitHub.
// @match        https://truonghocviet.vn/*
// @match        https://*.truonghocviet.vn/*
// @noframes
// @run-at       document-idle
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      generativelanguage.googleapis.com
// @connect      raw.githubusercontent.com
// @connect      api.github.com
// @connect      file.vietschool.vn
// @connect      *
// ==/UserScript==

// VietSchool Helper v1.0 - chuyển thể từ DeThiSo Helper v14 (Sakura Edition) cho hệ thống thi VietSchool.
(function () {
  'use strict';
  if (window.__vs11) return;
  window.__vs11 = true;

  const BANK_KEY = 'vs10-bank';
  const CFG_KEY = 'vs11-cfg';
  const SEP = ' ||| ';
  const pageWin = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
  const norm = s => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const flat = s => String(s || '').replace(/\s+/g, ' ').trim();
  const norm2 = s => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  const stripNo = s => String(s || '').replace(/^\s*Câu\s*\d+\s*[:./-]\s*/i, '');
  const loadKey = k => { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch (e) { return null; } };
  const now = () => Date.now();

  // ---------- Sổ đáp án ----------
  let idx2 = null;
  let bank = loadKey(BANK_KEY) || {};
  let bankVer = 0;
  const saveBank = () => { idx2 = null; bankVer++; try { localStorage.setItem(BANK_KEY, JSON.stringify(bank)); } catch (e) {} };

  // ---------- Cấu hình (lưu lại) ----------
  const DEF_MODEL = 'gemini-3.5-flash-lite';
  const cfg = Object.assign({ run: true, sel: true, next: true, submit: false, delay: 150, unk: 'ai', gkey: '', gsave: false, gmodel: DEF_MODEL, min: null, x: null, y: null }, loadKey(CFG_KEY) || {});
  let sessionGKey = cfg.gsave ? (cfg.gkey || '') : '';
  delete cfg.code;
  const saveCfg = () => {
    try {
      const toSave = Object.assign({}, cfg, { gkey: cfg.gsave ? sessionGKey : '' });
      localStorage.setItem(CFG_KEY, JSON.stringify(toSave));
    } catch (e) {}
  };
  let manualCode = '';
  let ghNote = '';
  let holdUntil = 0;
  let aiCache = {}; // key -> { status: 'loading'|'done'|'err', letter, text, reason, err }
  let aiBank = {};  // norm(qText) -> { q, correct }
  let aiBank2 = {}; // norm2(qText) -> { q, correct }
  let batchBusy = false;
  const capturedQs = {};
  try {
    const origLog = pageWin.console && pageWin.console.log;
    if (typeof origLog === 'function' && !pageWin.__vsLogHooked) {
      pageWin.__vsLogHooked = true;
      pageWin.console.log = function (...args) {
        try {
          for (const a of args) {
            if (a && typeof a === 'object' && (a.NoiDungCauHoi || a.cauhoi) && Array.isArray(a.dapan)) {
              const id = a.CauHoiID || a.cauhoiId || a.IndexBaiLamID || a.STTBaiLam || Object.keys(capturedQs).length;
              capturedQs[id] = a;
            }
          }
        } catch (e) {}
        return origLog.apply(this, args);
      };
    }
  } catch (e) {}

  // ---------- Mã đề (từ hash #/JoinRoom/<room>/<sub?>/<examId>/...) ----------
  function extractCode(v) {
    v = String(v || '').trim();
    if (!v) return '';
    const clean = s => s.toLowerCase().replace(/[^a-z0-9_-]/g, '');
    let raw = v;
    if (/^https?:/i.test(v)) {
      try {
        const u = new URL(v);
        raw = u.hash ? u.hash.replace(/^#/, '') : u.pathname;
      } catch (e) {}
    } else if (v.includes('#')) {
      raw = v.slice(v.indexOf('#') + 1);
    }
    const segs = raw.split('/').map(s => s.trim()).filter(Boolean);
    const jrIdx = segs.findIndex(s => /^JoinRoom$/i.test(s));
    if (jrIdx >= 0) {
      const rest = segs.slice(jrIdx + 1);
      // #/JoinRoom/36618/512/50052/true/0 -> ưu tiên segment thứ 3 (50052), không có thì lấy số >= 4 chữ số
      if (rest[2] && /^\d+$/.test(rest[2])) return clean(rest[2]);
      const cand = rest.find(s => /^\d{4,}$/.test(s));
      if (cand) return clean(cand);
    }
    if (segs.length > 1 || /^https?:/i.test(v)) {
      const skip = /^(home|index|joinroom|true|false|vi|en|exam|test|take|result)$/i;
      const cand = segs.filter(s => !skip.test(s) && !/^\d+$/.test(s));
      if (cand.length) return clean(cand[0]);
      const nums = segs.filter(s => /^\d{4,}$/.test(s));
      return nums.length ? clean(nums[nums.length - 1]) : '';
    }
    return clean(v);
  }
  const onRoomUrl = () => /#\/JoinRoom\//i.test(location.hash) || !!document.getElementById('div-baikiemtra');
  const autoCode = () => onRoomUrl() ? extractCode(location.href) : '';
  const examCode = () => extractCode(manualCode) || autoCode();

  const STRICT_EXAM = true;
  const SHARED_FALLBACK = true;
  const hasT = (r, c) => !!r && !!r.t && ('' + r.t).split(',').indexOf(c) >= 0;
  const addT = (t, c) => !c ? t : (!t ? c : (hasT({ t }, c) ? t : t + ',' + c));
  const putRec = (q, c, code) => {
    const k = norm(q), o = bank[k], same = !!o && norm(o.correct) === norm(c);
    bank[k] = { q, correct: c, t: same ? (code ? addT(o.t, code) : o.t) : (code || undefined) };
  };
  let scKey = '', scVal = '';
  const strictCode = () => {
    const c = examCode(), k = bankVer + '|' + c;
    if (k !== scKey) { scKey = k; scVal = STRICT_EXAM && c && (!SHARED_FALLBACK || Object.values(bank).some(r => r && hasT(r, c))) ? c : ''; }
    return scVal;
  };
  const usableWith = (r, sc) => !!(r && r.q && r.correct && (!sc || (!r.t && SHARED_FALLBACK) || hasT(r, sc)));

  function findRec(q) {
    const sc = strictCode();
    const qClean = stripNo(q);
    const r = bank[norm(q)] || bank[norm(qClean)];
    if (r && usableWith(r, sc)) return r;
    if (!idx2) {
      idx2 = {};
      Object.values(bank).forEach(v => {
        if (v && v.q) {
          const k = norm2(stripNo(v.q));
          (idx2[k] = idx2[k] || []).push(v);
        }
      });
    }
    return (idx2[norm2(qClean)] || []).find(v => usableWith(v, sc)) || null;
  }
  function matchLetter(texts, correct) {
    const L = Object.keys(texts);
    return L.find(k => norm(texts[k]) === norm(correct)) || L.find(k => norm2(texts[k]) === norm2(correct)) || null;
  }

  // ---------- Trạng thái tự động ----------
  let lastSnap = null;
  let st = { key: null };
  let lastAct = 0;
  const gapOk = () => now() - lastAct >= cfg.delay;
  const nextRetry = () => Math.max(2000, cfg.delay * 4);

  // ---------- Giao diện Sakura ----------
  const mq = q => { try { return !!(window.matchMedia && matchMedia(q).matches); } catch (e) { return false; } };
  const REDUCED = mq('(prefers-reduced-motion: reduce)');
  const COARSE = mq('(pointer: coarse)');
  if (typeof cfg.min !== 'boolean') cfg.min = innerWidth <= 640;
  if (typeof cfg.x !== 'number' || typeof cfg.y !== 'number') { cfg.x = null; cfg.y = null; }

  const css = document.createElement('style');
  css.textContent = `#vs11{--ink:#2b1b3d;--pk:#ff6fa8;--pk2:#c42a76;--pkl:#ffd3e4;--lv:#9c86f5;--gold:#ffd25e;--red:#e8404f;
--tx:#2b1b3d;--tx2:#7a6694;--paper:#fff8f1;--paper2:#ffeef6;--edge:#ffd3e4;--dot:rgba(255,111,168,.17);--box:#2b1b3d;--boxtx:#fff6fb;--inp:#fff;--trk:#d8cdea;--rim:rgba(255,255,255,0);
position:fixed;top:72px;right:max(12px,env(safe-area-inset-right,0px));width:var(--w,min(348px,calc(100vw - 16px)));height:var(--h,auto);margin:0;padding:0;
max-height:calc(100vh - 16px);max-height:calc(100dvh - 16px - env(safe-area-inset-top,0px) - env(safe-area-inset-bottom,0px));
display:flex;flex-direction:column;z-index:2147483647;
font:13px/1.5 "Hiragino Maru Gothic ProN","M PLUS Rounded 1c","Yu Gothic UI","Meiryo UI",system-ui,-apple-system,"Segoe UI",Roboto,"Noto Sans",sans-serif;
color:var(--tx);color-scheme:light;text-align:left;letter-spacing:normal;text-transform:none;
-webkit-text-size-adjust:100%;text-size-adjust:100%;touch-action:manipulation;
animation:vs11-in .5s cubic-bezier(.2,1.4,.4,1) both;
--ic-sync:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath d='M20 11a8 8 0 00-14.5-4M4 4v4h4M4 13a8 8 0 0014.5 4M20 20v-4h-4' fill='none' stroke='black' stroke-width='2.4' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");
--ic-cdl:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath d='M7 18a4.5 4.5 0 01-.6-8.96A6 6 0 0117.7 8.5 4 4 0 0117 18M12 11v7m0 0l-3-3m3 3l3-3' fill='none' stroke='black' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");
--ic-cup:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath d='M7 18a4.5 4.5 0 01-.6-8.96A6 6 0 0117.7 8.5 4 4 0 0117 18M12 18v-7m0 0l-3 3m3-3l3 3' fill='none' stroke='black' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");
--ic-dl:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath d='M12 4v11m0 0l-4-4m4 4l4-4M5 20h14' fill='none' stroke='black' stroke-width='2.4' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");
--ic-ul:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath d='M12 15V4m0 0L8 8m4-4l4 4M5 20h14' fill='none' stroke='black' stroke-width='2.4' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");
--ic-trash:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath d='M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3' fill='none' stroke='black' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E");
--ic-ai:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath d='M12 2l2.4 7.6L22 12l-7.6 2.4L12 22l-2.4-7.6L2 12l7.6-2.4z' fill='black'/%3E%3C/svg%3E");
--ic-link:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath d='M10 14a4 4 0 005.7 0l3-3a4 4 0 00-5.7-5.7l-1 1M14 10a4 4 0 00-5.7 0l-3 3a4 4 0 005.7 5.7l1-1' fill='none' stroke='%23ff6fa8' stroke-width='2.3' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E")}
@media (prefers-color-scheme:dark){#vs11{color-scheme:dark;--ink:#150b24;--tx:#fbeefa;--tx2:#c9b8e0;--pk2:#ff9fcd;--paper:#2a1a40;--paper2:#36234f;--edge:#4d3072;--dot:rgba(255,150,200,.11);--box:#150b24;--inp:#231536;--trk:#5a4a78;--rim:rgba(255,159,205,.55)}}
#vs11 *,#vs11 *::before,#vs11 *::after{box-sizing:border-box}
#vs11 button{-webkit-appearance:none;appearance:none;font:inherit;cursor:pointer;border:0;position:relative;overflow:hidden;-webkit-tap-highlight-color:transparent;margin:0}
#vs11 input,#vs11 select{font:inherit;color:var(--tx);margin:0}
#vs11 button:focus-visible,#vs11 summary:focus-visible,#vs11-head:focus-visible{outline:3px solid #7a4dff;outline-offset:2px}
#vs11-head button:focus-visible,#vs11-head:focus-visible{outline-color:#fff}
.vs11-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.vs11-card{position:relative;flex:1 1 auto;min-height:0;display:flex;flex-direction:column;overflow:hidden;border-radius:18px;border:3px solid var(--ink);
  background:radial-gradient(var(--dot) 1.3px,transparent 1.7px) 0 0/12px 12px,radial-gradient(var(--dot) 1.3px,transparent 1.7px) 6px 6px/12px 12px,var(--paper);
  box-shadow:inset 0 0 0 2px var(--edge),0 0 0 1.5px var(--rim),5px 6px 0 var(--ink),0 14px 30px rgba(60,20,80,.28)}
.vs11-card::after{content:"桜";position:absolute;right:-4px;bottom:-22px;z-index:0;font:900 132px/1 "Yu Mincho","Hiragino Mincho ProN","Noto Serif CJK JP","Noto Serif JP","Songti SC",serif;color:var(--pk);opacity:.09;pointer-events:none}
.vs11-fx{position:absolute;left:0;right:0;top:0;bottom:0;pointer-events:none;overflow:hidden;z-index:0}
.vs11-fx .pt{position:absolute;top:-16px;border-radius:150% 0 150% 0;background:linear-gradient(135deg,#ffd0e5,#ff8fc2);opacity:0;animation:vs11-fall linear infinite}
.vs11-fx .sp{position:absolute;background:#fff;clip-path:polygon(50% 0,61% 39%,100% 50%,61% 61%,50% 100%,39% 61%,0 50%,39% 39%);opacity:0;animation:vs11-sp ease-in-out infinite}
.vs11-fx .sp.v{background:#d9c8ff}.vs11-fx .sp.b{background:#cdeaff}
#vs11-head{position:relative;z-index:2;flex:none;display:flex;align-items:center;justify-content:space-between;padding:9px 10px 10px;color:#fff;cursor:grab;
  user-select:none;-webkit-user-select:none;touch-action:none;border-bottom:3px solid var(--ink);
  background:radial-gradient(rgba(255,255,255,.42) 1.4px,transparent 1.9px) 0 0/9px 9px,linear-gradient(180deg,#ff8dbb,#ff5f9d)}
#vs11-head::before{content:"";position:absolute;left:0;right:0;top:0;bottom:0;pointer-events:none;opacity:0;transition:opacity .4s;
  background:repeating-linear-gradient(105deg,transparent 0 16px,rgba(255,255,255,.3) 16px 19px);background-size:38px 100%}
#vs11.running #vs11-head::before{opacity:1;animation:vs11-lines 1.1s linear infinite}
.vs11-logo{position:relative;z-index:1;display:flex;align-items:center;min-width:0}
.vs11-ttl{min-width:0}
.vs11-title{font-weight:900;font-size:16px;line-height:1.2;letter-spacing:.5px;white-space:nowrap;color:#fff;
  text-shadow:-1.5px -1.5px 0 var(--ink),1.5px -1.5px 0 var(--ink),-1.5px 1.5px 0 var(--ink),1.5px 1.5px 0 var(--ink),0 2.5px 0 var(--ink)}
.vs11-sub{display:inline-flex;align-items:center;margin-top:3px;padding:0 8px 0 6px;border:1.5px solid var(--ink);border-radius:999px;background:#fff8f1;color:#c42a76;
  font-size:10.5px;font-weight:800;letter-spacing:.3px;white-space:nowrap;line-height:16px;text-shadow:none}
.vs11-dot{flex:none;width:7px;height:7px;margin-right:5px;border-radius:50%;background:#ffd25e;border:1.5px solid var(--ink)}
#vs11.running .vs11-dot{background:#5ff0a4;animation:vs11-dotp 1.6s ease-in-out infinite}
.vs11-hbtns{position:relative;z-index:1;display:flex;align-items:center;flex:none;margin-left:8px}
.vs11-hbtns>*+*{margin-left:7px}
#vs11 .vs11-runbtn{display:inline-flex;align-items:center;padding:5px 12px;border:2.5px solid var(--ink);border-radius:10px;font-weight:900;font-size:12.5px;min-height:34px;white-space:nowrap;box-shadow:0 3px 0 var(--ink);transition:transform .1s,box-shadow .1s}
#vs11 .vs11-runbtn::before{margin-right:6px;font-size:10px}
#vs11 .vs11-runbtn:active{transform:translateY(3px);box-shadow:0 0 0 var(--ink)}
#vs11 .vs11-runbtn.on{background:#fff8f1;color:#c42a76}
#vs11 .vs11-runbtn.on::before{content:"❚❚"}
#vs11 .vs11-runbtn.off{background:#ffd25e;color:#2b1b3d;animation:vs11-pulse 1.4s ease-in-out infinite}
#vs11 .vs11-runbtn.off::before{content:"▶"}
#vs11 .vs11-minbtn{width:34px;height:34px;border:2.5px solid var(--ink);border-radius:10px;background:#fff8f1;color:#2b1b3d;font-size:18px;font-weight:900;line-height:1;padding:0;box-shadow:0 3px 0 var(--ink);transition:transform .1s,box-shadow .1s}
#vs11 .vs11-minbtn:active{transform:translateY(3px);box-shadow:0 0 0 var(--ink)}
.vs11-mascot{position:relative;flex:none;width:50px;height:50px;margin-right:10px;border-radius:50%;border:3px solid var(--ink);
  background:radial-gradient(circle at 50% 30%,#fff,#ffd9ea 75%);box-shadow:2px 3px 0 rgba(43,27,61,.55)}
.vs11-mascot::before{content:"";position:absolute;left:-7px;right:-7px;top:-7px;bottom:-7px;border-radius:50%;border:2px dashed rgba(255,255,255,.95);opacity:0;transition:opacity .3s;pointer-events:none}
#vs11.running .vs11-mascot::before{opacity:1;animation:vs11-spin 9s linear infinite}
#vs11.running .vs11-mascot{animation:vs11-bob 3.2s ease-in-out infinite}
.vs11-mv{position:absolute;left:0;top:0;width:100%;height:100%;display:block;overflow:visible}
#vs11 .vs11-mv [data-for]{display:none}
#vs11[data-mood="idle"] .vs11-mv [data-for~="idle"],#vs11[data-mood="happy"] .vs11-mv [data-for~="happy"],#vs11[data-mood="star"] .vs11-mv [data-for~="star"],
#vs11[data-mood="sleep"] .vs11-mv [data-for~="sleep"],#vs11[data-mood="worry"] .vs11-mv [data-for~="worry"],#vs11[data-mood="think"] .vs11-mv [data-for~="think"]{display:inline}
.vs11-eo{transform-box:fill-box;transform-origin:50% 55%}
#vs11[data-mood="idle"] .vs11-eo{animation:vs11-blink 4.8s infinite}
#vs11[data-mood="think"] .vs11-eo{transform:translate(1.4px,-1.2px)}
#vs11[data-mood="star"] .vs11-mv{animation:vs11-hop .6s ease-out}
.vs11-spk{transform-box:fill-box;transform-origin:center;animation:vs11-sp 1.6s ease-in-out infinite}
.vs11-zz{animation:vs11-zz 2.4s ease-in-out infinite}
#vs11 .vs11-mrun{display:none}
#vs11.min{width:auto;height:auto;max-height:none;cursor:pointer;touch-action:none}
#vs11.min .vs11-card{flex-direction:row;align-items:center;overflow:visible;border:0;border-radius:0;background:none;box-shadow:none}
#vs11.min .vs11-card::after{display:none}
#vs11.min #vs11-body,#vs11.min .vs11-hbtns,#vs11.min .vs11-ttl,#vs11.min .vs11-fx{display:none}
#vs11.min #vs11-head{flex:none;width:64px;height:64px;padding:0;justify-content:center;border:3px solid var(--ink);border-radius:50%;cursor:pointer;
  box-shadow:3px 4px 0 var(--ink),0 8px 18px rgba(60,20,80,.3)}
#vs11.min #vs11-head::before{border-radius:50%}
#vs11.min .vs11-mascot{width:52px;height:52px;margin:0;border:0;background:none;box-shadow:none}
#vs11.min .vs11-mascot::before{left:-2px;right:-2px;top:-2px;bottom:-2px}
#vs11.min .vs11-mrun{display:flex;align-items:center;justify-content:center;flex:none;width:48px;height:48px;margin-left:10px;padding:0;
  border:3px solid var(--ink);border-radius:50%;background:var(--pk);color:#fff;box-shadow:3px 4px 0 var(--ink);transition:transform .1s,box-shadow .1s}
#vs11.min .vs11-mrun:active{transform:translate(3px,4px);box-shadow:0 0 0 var(--ink)}
#vs11.min:not(.running) .vs11-mrun{background:var(--gold);color:var(--ink);animation:vs11-ring 1.5s ease-in-out infinite}
#vs11 .vs11-mrun svg{width:22px;height:22px;fill:currentColor;pointer-events:none}
#vs11 .vs11-ic-pause{display:none}
#vs11.running .vs11-ic-pause{display:block}
#vs11.running .vs11-ic-play{display:none}
.vs11-badge{display:none;position:absolute;z-index:3;min-width:22px;height:22px;padding:0 5px;border:2px solid var(--ink);border-radius:999px;background:#fff8f1;color:#c42a76;
  font-weight:900;font-size:11px;line-height:1;align-items:center;justify-content:center;pointer-events:none}
#vs11.min .vs11-badge{display:flex;left:42px;top:42px}
#vs11.fold .vs11-card{transform-origin:32px 34px;animation:vs11-fold .24s cubic-bezier(.5,0,.9,.4) forwards}
#vs11.pop-in .vs11-card{transform-origin:32px 32px;animation:vs11-dock .55s cubic-bezier(.2,1.6,.4,1) both}
#vs11.unfold .vs11-card{transform-origin:32px 34px;animation:vs11-unfold .5s cubic-bezier(.2,1.35,.4,1) both}
#vs11.unfold .vs11-main>*{animation:vs11-rise .45s cubic-bezier(.2,1.3,.4,1) both}
.vs11-bst{position:absolute;z-index:6;width:11px;height:11px;margin:-5px;border-radius:150% 0 150% 0;pointer-events:none;animation:vs11-bst .8s cubic-bezier(.1,.7,.3,1) forwards}
.vs11-bst.s{border-radius:0;clip-path:polygon(50% 0,61% 39%,100% 50%,61% 61%,50% 100%,39% 61%,0 50%,39% 39%)}
#vs11-body{position:relative;z-index:1;flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior:contain;-webkit-overflow-scrolling:touch;padding:14px 12px 24px;scrollbar-width:thin;scrollbar-color:#ff8fc2 transparent}
#vs11-body::-webkit-scrollbar{width:6px}#vs11-body::-webkit-scrollbar-thumb{background:#ff8fc2;border-radius:6px}
.vs11-stats{display:grid;grid-template-columns:1fr 1fr;gap:9px;margin-bottom:6px}
.vs11-stat{position:relative;min-width:0;padding:6px 38px 8px 10px;border:2px solid var(--ink);border-radius:11px;background:var(--paper2);box-shadow:2px 3px 0 var(--ink)}
.vs11-stat::after{content:attr(data-jp);position:absolute;right:6px;top:7px;width:26px;height:26px;border-radius:5px;background:var(--red);color:#fff;
  font:900 15px/26px "Yu Mincho","Hiragino Mincho ProN","Noto Serif CJK JP","Noto Serif JP","Songti SC",serif;text-align:center;transform:rotate(7deg);
  box-shadow:inset 0 0 0 1.5px rgba(255,255,255,.65);opacity:.95;pointer-events:none}
.vs11-stat small{display:block;color:var(--tx2);font-size:11px;font-weight:700;white-space:nowrap}
.vs11-stat b{position:relative;display:inline-block;font-size:21px;line-height:1.15;color:var(--pk2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:100%;vertical-align:bottom}
.vs11-stat b.sm{font-size:15px;line-height:1.6}
.vs11-stat b.bump{animation:vs11-bump .5s cubic-bezier(.3,1.8,.5,1)}
.vs11-stat span{position:relative;color:var(--tx2);font-size:11px}
.vs11-bubble{position:relative;display:flex;align-items:flex-start;margin:20px 0 12px;padding:14px 26px 11px 13px;min-height:62px;border:2.5px solid var(--ink);border-radius:12px;background:var(--box);color:var(--boxtx);
  box-shadow:inset 0 0 0 2px rgba(255,211,228,.5),3px 4px 0 var(--ink)}
.vs11-bubble.pop{animation:vs11-pop .4s cubic-bezier(.3,1.7,.5,1)}
.vs11-np{position:absolute;left:12px;top:-13px;padding:0 12px;border:2.5px solid var(--ink);border-radius:999px;background:var(--pk);color:#fff;font-weight:900;font-size:11.5px;line-height:19px;letter-spacing:.4px;text-shadow:0 1px 0 rgba(43,27,61,.5)}
.vs11-caret{position:absolute;right:10px;bottom:8px;width:0;height:0;border-left:5px solid transparent;border-right:5px solid transparent;border-top:8px solid var(--gold);animation:vs11-caret 1s ease-in-out infinite}
#vs11-face{flex:none;margin-right:9px;font-weight:800;color:var(--gold);white-space:nowrap;font-size:12.5px}
#vs11-st{min-width:0;color:var(--boxtx);font-size:12.5px;word-break:break-word}
.vs11-sw{position:relative;display:flex;align-items:center;min-height:44px;padding:4px 6px;cursor:pointer;border-radius:12px;-webkit-tap-highlight-color:transparent}
@media (hover:hover){.vs11-sw:hover{background:rgba(255,111,168,.14)}}
.vs11-sw input{position:absolute;opacity:0;pointer-events:none;width:1px;height:1px}
.vs11-sw i{position:relative;flex:none;width:50px;height:28px;margin-right:11px;border:2.5px solid var(--ink);border-radius:999px;background:var(--trk);transition:background .25s}
.vs11-sw i::after{content:"✿";position:absolute;top:1.5px;left:2px;width:20px;height:20px;border:2px solid var(--ink);border-radius:50%;background:#fff;
  font:700 12px/16px system-ui,sans-serif;text-align:center;color:#c6bad8;transition:transform .3s cubic-bezier(.3,1.7,.5,1),color .2s}
.vs11-sw input:checked+i{background:var(--pk)}
.vs11-sw input:checked+i::after{transform:translateX(21px) rotate(72deg);color:#e0357f}
.vs11-sw input:focus-visible+i{outline:3px solid #7a4dff;outline-offset:2px}
.vs11-sw span{min-width:0;font-weight:700}
.vs11-box{position:relative;margin:9px 0;padding:9px 12px 10px;border:2px solid var(--ink);border-radius:12px;background:var(--paper2);box-shadow:2px 3px 0 var(--ink)}
.vs11-box small{color:var(--tx2)}
#vs11-ms{color:var(--pk2);font-size:14px}
#vs11-spd{-webkit-appearance:none;appearance:none;display:block;width:100%;height:13px;margin:14px 0 6px;padding:0;border:2px solid var(--ink);border-radius:999px;outline:0;cursor:pointer;touch-action:pan-y;
  background:linear-gradient(90deg,#ff6fa8 var(--p,15%),var(--trk) var(--p,15%))}
#vs11-spd::-webkit-slider-thumb{-webkit-appearance:none;width:26px;height:26px;border-radius:50%;border:3px solid var(--ink);background:radial-gradient(circle,#ffd25e 0 24%,#ff6fa8 27%);box-shadow:0 2px 0 var(--ink)}
#vs11-spd::-moz-range-thumb{width:20px;height:20px;border-radius:50%;border:3px solid var(--ink);background:radial-gradient(circle,#ffd25e 0 24%,#ff6fa8 27%)}
#vs11-spd::-moz-range-track{background:transparent}
.vs11-ends{display:flex;justify-content:space-between;font-size:11px;font-weight:700;color:var(--tx2);align-items:center}
.vs11-inp{display:block;width:100%;margin-top:6px;padding:8px 12px;border:2px solid var(--ink);border-radius:10px;background:var(--inp);outline:0;min-height:42px}
.vs11-inp:focus{border-color:var(--pk2);box-shadow:3px 3px 0 var(--pk)}
select.vs11-inp{-webkit-appearance:none;appearance:none;padding-right:34px;
  background-image:linear-gradient(45deg,transparent 50%,#c42a76 50%),linear-gradient(135deg,#c42a76 50%,transparent 50%);
  background-position:calc(100% - 19px) 55%,calc(100% - 14px) 55%;background-size:5px 5px,5px 5px;background-repeat:no-repeat}
.vs11-adv{margin:12px 0 0;border:2px solid var(--ink);border-radius:16px;overflow:hidden;background:linear-gradient(180deg,var(--paper2),var(--paper));box-shadow:2px 3px 0 var(--ink)}
.vs11-adv>summary{list-style:none;cursor:pointer;min-height:44px;padding:12px 14px;font-weight:800;font-size:13px;display:flex;gap:10px;align-items:center;-webkit-tap-highlight-color:transparent}
.vs11-adv>summary::-webkit-details-marker{display:none}
.vs11-adv>summary::before{content:"";flex:none;width:20px;height:20px;background:var(--pk2);-webkit-mask:var(--ic-sync) center/contain no-repeat;mask:var(--ic-sync) center/contain no-repeat}
.vs11-adv>summary::after{content:"▾";margin-left:auto;display:grid;place-items:center;width:22px;height:22px;border-radius:50%;border:2px solid var(--ink);background:var(--pk);color:#fff;font-size:11px;line-height:1;transition:transform .2s}
.vs11-adv[open]>summary{border-bottom:2px dashed var(--edge)}
.vs11-adv[open]>summary::after{transform:rotate(180deg)}
.vs11-advin{padding:12px}
#vs11-code{min-height:46px;margin:0;padding:10px 12px 10px 40px;border:2px solid var(--ink);border-radius:14px;font-size:13px;
  background:var(--inp) var(--ic-link) 13px center/17px no-repeat;box-shadow:inset 0 2px 0 rgba(43,27,61,.08)}
.vs11-acts{display:grid;grid-template-columns:1fr 1fr;gap:9px;margin-top:11px}
#vs11 .vs11-act{display:flex;align-items:center;justify-content:center;gap:8px;min-height:44px;padding:9px 12px;border:2px solid var(--ink);border-radius:14px;
  font-weight:800;font-size:12.5px;color:#fff;background:linear-gradient(135deg,#ff86b8,#f0488f);box-shadow:0 3px 0 var(--ink),inset 0 1px 0 rgba(255,255,255,.45);transition:transform .1s,box-shadow .1s,filter .15s}
#vs11 .vs11-act::before{content:"";flex:none;width:17px;height:17px;background:currentColor;pointer-events:none;-webkit-mask:var(--i) center/contain no-repeat;mask:var(--i) center/contain no-repeat}
#vs11 #vs11-gpull{--i:var(--ic-cdl)}#vs11 #vs11-gpush{--i:var(--ic-cup)}#vs11 #vs11-exp{--i:var(--ic-dl)}#vs11 #vs11-imp{--i:var(--ic-ul)}#vs11 #vs11-clr,#vs11 #vs11-gclr{--i:var(--ic-trash)}#vs11 #vs11-gchk{--i:var(--ic-sync)}#vs11 #vs11-ai1,#vs11 #vs11-aiall{--i:var(--ic-ai)}#vs11 #vs11-aibox>summary::before{-webkit-mask:var(--ic-ai) center/contain no-repeat;mask:var(--ic-ai) center/contain no-repeat}
#vs11 .vs11-act:active{transform:translateY(3px);box-shadow:0 0 0 var(--ink)}
#vs11 .vs11-act.wide{grid-column:1/-1}
#vs11 .vs11-act.wide.alt{background:linear-gradient(135deg,#b3a2ff,#7a5ae6)}
#vs11 .vs11-act:not(.wide):not(.danger){background:var(--inp);color:var(--tx)}
#vs11 #vs11-exp::before{background:var(--pk2)}#vs11 #vs11-imp::before{background:var(--lv)}
#vs11 .vs11-act.danger{grid-column:1/-1;min-height:40px;background:transparent;color:var(--red);border:2px dashed var(--red);box-shadow:none;font-size:12px}
#vs11 .vs11-act.danger:hover{background:var(--red);color:#fff}
.vs11-rip{position:absolute;border-radius:50%;background:rgba(255,255,255,.6);transform:scale(0);animation:vs11-rip .6s ease-out forwards;pointer-events:none}
.vs11-foot{display:flex;align-items:center;margin-top:14px;font-size:11px;font-weight:700;letter-spacing:.6px;color:var(--tx2)}
.vs11-foot::before,.vs11-foot::after{content:"";flex:1;height:2px;background:repeating-linear-gradient(90deg,var(--pk) 0 4px,transparent 4px 8px);opacity:.7}
.vs11-foot::before{margin-right:9px}.vs11-foot::after{margin-left:9px}
.vs11-trail{position:absolute;width:9px;height:9px;margin:-4px;border-radius:150% 0 150% 0;pointer-events:none;z-index:5;animation:vs11-trail .8s ease-out forwards}
.vs11-grip{position:absolute;right:2px;bottom:2px;z-index:7;width:28px;height:28px;border-radius:10px;cursor:nwse-resize;touch-action:none;opacity:.8}
.vs11-grip::before{content:"";position:absolute;right:6px;bottom:6px;width:13px;height:13px;background:linear-gradient(135deg,transparent 0 38%,var(--pk2) 38% 50%,transparent 50% 63%,var(--pk2) 63% 75%,transparent 75% 88%,var(--pk2) 88% 100%);clip-path:polygon(100% 0,100% 100%,0 100%)}
#vs11.min .vs11-grip{display:none}
.vs11-szh{display:flex;justify-content:space-between;align-items:baseline}
.vs11-szh label{font-weight:800}.vs11-szh b{color:var(--pk2);font-size:13px}
#vs11-sz{-webkit-appearance:none;appearance:none;display:block;width:100%;height:13px;margin:14px 0 8px;padding:0;border:2px solid var(--ink);border-radius:999px;outline:0;cursor:pointer;touch-action:pan-y;
  background:linear-gradient(90deg,#ff6fa8 var(--p,40%),var(--trk) var(--p,40%))}
#vs11-sz::-webkit-slider-thumb{-webkit-appearance:none;width:26px;height:26px;border-radius:50%;border:3px solid var(--ink);background:radial-gradient(circle,#ffd25e 0 24%,#ff6fa8 27%);box-shadow:0 2px 0 var(--ink)}
.vs11-chip{padding:3px 12px;border:2px solid var(--ink);border-radius:999px;background:var(--inp);color:var(--tx);font-weight:800;font-size:11px;box-shadow:0 2px 0 var(--ink)}
.vs11-tip{margin-top:8px;font-size:11px;color:var(--tx2)}
@media (min-width:1280px){#vs11{width:var(--w,372px)}#vs11.min{width:auto}}
@media print{#vs11{display:none!important}}
@keyframes vs11-in{from{opacity:0;transform:translateY(-16px) scale(.92)}to{opacity:1;transform:none}}
@keyframes vs11-lines{from{background-position:0 0}to{background-position:38px 0}}
@keyframes vs11-spin{to{transform:rotate(360deg)}}
@keyframes vs11-bob{0%,100%{transform:translateY(0) rotate(-4deg)}50%{transform:translateY(-3px) rotate(4deg)}}
@keyframes vs11-hop{0%{transform:translateY(0)}35%{transform:translateY(-6px) scale(1.08)}70%{transform:translateY(0) scale(.97)}100%{transform:none}}
@keyframes vs11-blink{0%,90%,100%{transform:scaleY(1)}95%{transform:scaleY(.08)}}
@keyframes vs11-sp{0%,100%{opacity:0;transform:scale(.2) rotate(0)}50%{opacity:.95;transform:scale(1) rotate(90deg)}}
@keyframes vs11-zz{0%{opacity:0;transform:translate(0,3px)}40%{opacity:1}100%{opacity:0;transform:translate(4px,-7px)}}
@keyframes vs11-fall{0%{opacity:0;transform:translate(0,0) rotate(0)}10%{opacity:.8}85%{opacity:.8}100%{opacity:0;transform:translate(var(--sx,0px),var(--fh,520px)) rotate(540deg)}}
@keyframes vs11-pulse{0%,100%{box-shadow:0 3px 0 var(--ink),0 0 0 0 rgba(255,243,160,.95)}50%{box-shadow:0 3px 0 var(--ink),0 0 0 8px rgba(255,243,160,0)}}
@keyframes vs11-ring{0%,100%{box-shadow:3px 4px 0 var(--ink),0 0 0 0 rgba(255,210,94,.95)}50%{box-shadow:3px 4px 0 var(--ink),0 0 0 10px rgba(255,210,94,0)}}
@keyframes vs11-dotp{0%,100%{opacity:1}50%{opacity:.4}}
@keyframes vs11-bump{0%{transform:scale(1)}40%{transform:scale(1.5) rotate(-5deg)}100%{transform:scale(1)}}
@keyframes vs11-pop{0%{transform:scale(.96)}60%{transform:scale(1.03)}100%{transform:scale(1)}}
@keyframes vs11-caret{0%,100%{transform:translateY(0)}50%{transform:translateY(3px)}}
@keyframes vs11-rip{to{transform:scale(1);opacity:0}}
@keyframes vs11-trail{0%{opacity:.95;transform:translate(0,0) rotate(0) scale(1)}100%{opacity:0;transform:translate(var(--dx),var(--dy)) rotate(var(--r)) scale(.3)}}
@keyframes vs11-fold{0%{transform:none;opacity:1}100%{transform:scale(.16) rotate(-14deg);opacity:0}}
@keyframes vs11-dock{0%{transform:scale(.25) rotate(-30deg);opacity:0}55%{opacity:1}100%{transform:none;opacity:1}}
@keyframes vs11-unfold{0%{transform:scale(.2) rotate(8deg);opacity:0}100%{transform:none;opacity:1}}
@keyframes vs11-rise{0%{opacity:0;transform:translateY(10px) scale(.96)}100%{opacity:1;transform:none}}
@keyframes vs11-bst{0%{opacity:1;transform:translate(0,0) rotate(0) scale(.5)}100%{opacity:0;transform:translate(var(--dx),var(--dy)) rotate(var(--r)) scale(1.15)}}
@media (prefers-reduced-motion:reduce){#vs11,#vs11 *{animation:none!important;transition:none!important}}`;
  (document.head || document.documentElement).appendChild(css);

  const rnd = (a, b) => a + Math.random() * (b - a);
  const nPt = COARSE ? 5 : 12, nSp = COARSE ? 3 : 7;
  const petals = REDUCED ? '' : Array.from({ length: nPt }, () => {
    const s = rnd(7, 14).toFixed(1);
    return `<span class="pt" style="left:${rnd(0, 96).toFixed(0)}%;width:${s}px;height:${s}px;--sx:${rnd(-24, 24).toFixed(0)}px;animation-duration:${rnd(7, 13).toFixed(1)}s;animation-delay:${(-rnd(0, 12)).toFixed(1)}s"></span>`;
  }).join('');
  const sparks = REDUCED ? '' : Array.from({ length: nSp }, (_, i) => {
    const s = rnd(8, 14).toFixed(0);
    return `<span class="sp ${['', 'v', 'b'][i % 3]}" style="left:${rnd(2, 94).toFixed(0)}%;top:${rnd(2, 94).toFixed(0)}%;width:${s}px;height:${s}px;animation-duration:${rnd(2.4, 4.5).toFixed(1)}s;animation-delay:${(-rnd(0, 4)).toFixed(1)}s"></span>`;
  }).join('');
  const fxHtml = REDUCED ? '' : `<div class="vs11-fx" aria-hidden="true">${petals}${sparks}</div>`;

  const MASCOT = `<svg class="vs11-mv" viewBox="0 0 64 64" aria-hidden="true" focusable="false">
    <defs>
      <linearGradient id="vs11-hair" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#cdb9ff"/><stop offset="1" stop-color="#9a7bf0"/></linearGradient>
      <linearGradient id="vs11-iris" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#4a2fb0"/><stop offset=".62" stop-color="#7d5cf0"/><stop offset="1" stop-color="#ff8cc4"/></linearGradient>
    </defs>
    <path d="M11 24L8 4l18 8z" fill="url(#vs11-hair)" stroke="#2b1b3d" stroke-width="2" stroke-linejoin="round"/><path d="M13.6 18.4L11.8 9.6l8 3.4z" fill="#ff9ccb"/>
    <path d="M53 24L56 4 38 12z" fill="url(#vs11-hair)" stroke="#2b1b3d" stroke-width="2" stroke-linejoin="round"/><path d="M50.4 18.4L52.2 9.6l-8 3.4z" fill="#ff9ccb"/>
    <path d="M9 34C9 14 19 8 32 8s23 6 23 26v9c0 6-4 10-9 10H18c-5 0-9-4-9-10z" fill="url(#vs11-hair)" stroke="#2b1b3d" stroke-width="2" stroke-linejoin="round"/>
    <ellipse cx="32" cy="38" rx="18" ry="14" fill="#fff1e8"/>
    <path d="M13 34C13 17 22 10 32 10S51 17 51 34L47 26L43 32L38 25L32 31L26 25L21 32L17 26Z" fill="url(#vs11-hair)" stroke="#2b1b3d" stroke-width="1.6" stroke-linejoin="round"/>
    <ellipse cx="19" cy="46.5" rx="3.6" ry="2.1" fill="#ff7fb3" opacity=".55"/><ellipse cx="45" cy="46.5" rx="3.6" ry="2.1" fill="#ff7fb3" opacity=".55"/>
    <g class="vs11-eo" data-for="idle worry think">
      <ellipse cx="24" cy="39" rx="4.7" ry="5.9" fill="#2b1b3d"/><ellipse cx="40" cy="39" rx="4.7" ry="5.9" fill="#2b1b3d"/>
      <ellipse cx="24" cy="40.2" rx="3.7" ry="4.7" fill="url(#vs11-iris)"/><ellipse cx="40" cy="40.2" rx="3.7" ry="4.7" fill="url(#vs11-iris)"/>
      <circle cx="25.8" cy="37" r="1.9" fill="#fff"/><circle cx="41.8" cy="37" r="1.9" fill="#fff"/>
      <path d="M18.4 35.6Q24 31.6 29.6 35.8M34.4 35.8Q40 31.6 45.6 35.6" stroke="#2b1b3d" stroke-width="2.3" fill="none" stroke-linecap="round"/>
    </g>
    <g data-for="star">
      <ellipse cx="24" cy="39" rx="4.7" ry="5.9" fill="#2b1b3d"/><ellipse cx="40" cy="39" rx="4.7" ry="5.9" fill="#2b1b3d"/>
      <path d="M24 34.6L25 37.9 28.3 39 25 40.1 24 43.4 23 40.1 19.7 39 23 37.9Z" fill="#fff"/>
      <path d="M40 34.6L41 37.9 44.3 39 41 40.1 40 43.4 39 40.1 35.7 39 39 37.9Z" fill="#fff"/>
    </g>
    <path data-for="happy" d="M19.5 41Q24 33.5 28.5 41M35.5 41Q40 33.5 44.5 41" stroke="#2b1b3d" stroke-width="2.6" fill="none" stroke-linecap="round"/>
    <path data-for="sleep" d="M19.5 38Q24 43.5 28.5 38M35.5 38Q40 43.5 44.5 38" stroke="#2b1b3d" stroke-width="2.6" fill="none" stroke-linecap="round"/>
    <path data-for="idle" d="M28.4 46.2Q30.2 49.2 32 46.2Q33.8 49.2 35.6 46.2" fill="none" stroke="#c42a76" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>
    <g data-for="happy star"><path d="M28 45.5Q32 53 36 45.5Z" fill="#e0357f" stroke="#2b1b3d" stroke-width="1.2" stroke-linejoin="round"/></g>
    <ellipse data-for="sleep" cx="32" cy="47" rx="1.9" ry="1.5" fill="#c42a76"/>
    <path data-for="worry" d="M28 48Q30 45.6 32 48T36 48" fill="none" stroke="#c42a76" stroke-width="1.7" stroke-linecap="round"/>
    <path data-for="think" d="M30 47h4" fill="none" stroke="#c42a76" stroke-width="1.9" stroke-linecap="round"/>
    <text data-for="think" x="46" y="21" font-size="15" font-weight="800" fill="#c42a76" stroke="#fff" stroke-width=".8" paint-order="stroke" font-family="system-ui,sans-serif">?</text>
    <text data-for="sleep" class="vs11-zz" x="47" y="18" font-size="12" font-weight="800" fill="#7e5ed6" stroke="#fff" stroke-width=".8" paint-order="stroke" font-family="system-ui,sans-serif">z</text>
  </svg>`;

  const panel = document.createElement('div');
  panel.id = 'vs11';
  panel.setAttribute('data-mood', 'idle');
  panel.innerHTML = `<div class="vs11-card">${fxHtml}
    <div id="vs11-head" title="Kéo để di chuyển">
      <div class="vs11-logo">
        <div class="vs11-mascot">${MASCOT}</div>
        <div class="vs11-ttl"><div class="vs11-title">HuyDz · VS</div><div class="vs11-sub"><span class="vs11-dot"></span>v1.4 · 桜 VIETSCHOOL</div></div>
      </div>
      <div class="vs11-hbtns">
        <button id="vs11-run" class="vs11-runbtn" type="button"></button>
        <button id="vs11-min" class="vs11-minbtn" type="button" title="Thu gọn" aria-label="Thu gọn">–</button>
      </div>
    </div>
    <button id="vs11-mrun" class="vs11-mrun" type="button" aria-label="Tạm dừng" title="Chạy / Tạm dừng"><svg class="vs11-ic-play" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.2v13.6a.8.8 0 001.2.7l10.6-6.8a.8.8 0 000-1.4L9.2 4.5A.8.8 0 008 5.2z"/></svg><svg class="vs11-ic-pause" viewBox="0 0 24 24" aria-hidden="true"><rect x="5.5" y="4.5" width="4.6" height="15" rx="1.4"/><rect x="13.9" y="4.5" width="4.6" height="15" rx="1.4"/></svg></button>
    <div id="vs11-body">
      <div class="vs11-main">
        <div class="vs11-stats">
          <div class="vs11-stat" data-jp="答"><small>Đáp án đề này</small><div><b id="vs11-cnt">0</b> <span id="vs11-tot">câu</span></div></div>
          <div class="vs11-stat" data-jp="番"><small>Mã đề</small><div><b id="vs11-codeshow" class="sm">–</b></div></div>
        </div>
        <div class="vs11-bubble"><span class="vs11-np">HuyDz</span><span id="vs11-face">(◕‿◕)</span><span id="vs11-st"></span><span class="vs11-sr" id="vs11-sr" aria-live="polite"></span><i class="vs11-caret"></i></div>

        <label class="vs11-sw"><input type="checkbox" id="vs11-sel"><i></i><span>Tự chọn đáp án đã nhớ</span></label>
        <label class="vs11-sw"><input type="checkbox" id="vs11-next"><i></i><span>Tự bấm sang câu tiếp</span></label>
        <label class="vs11-sw"><input type="checkbox" id="vs11-submit"><i></i><span>Tự bấm Nộp bài ở câu cuối</span></label>

        <div class="vs11-box">
          Độ trễ mỗi bước: <b id="vs11-ms"></b> ms <small>(0 = nhanh nhất)</small>
          <input type="range" id="vs11-spd" min="0" max="2000" step="50" aria-label="Độ trễ mỗi bước (ms)">
          <div class="vs11-ends"><span>nhanh</span><span>chậm</span></div>
        </div>
        <div class="vs11-box">
          <label for="vs11-unk">Câu chưa có trong sổ</label>
          <select id="vs11-unk" class="vs11-inp">
            <option value="wait">Dừng chờ tôi tự làm</option>
            <option value="guess">Chọn A rồi sang câu tiếp</option>
            <option value="ai">Hỏi Gemini AI rồi chọn</option>
          </select>
        </div>

        <details class="vs11-adv" id="vs11-aibox">
          <summary>Gemini AI (dán key để dùng)</summary>
          <div class="vs11-advin">
            <label for="vs11-gkey">Gemini API Key <small>(không có sẵn trong file)</small></label>
            <input id="vs11-gkey" class="vs11-inp" type="password" spellcheck="false" autocomplete="off" placeholder="Dán key AIza... vào đây để dùng">
            <label class="vs11-sw" style="min-height:36px;margin-top:4px"><input type="checkbox" id="vs11-gsave"><i></i><span>Nhớ key trên trình duyệt này</span></label>
            <label for="vs11-gmodel" style="display:block;margin-top:6px">Model Gemini</label>
            <input id="vs11-gmodel" class="vs11-inp" list="vs11-gmodels" type="text" spellcheck="false" autocomplete="off" placeholder="gemini-3.5-flash-lite">
            <datalist id="vs11-gmodels">
              <option value="gemini-3.5-flash-lite"></option>
              <option value="gemini-3.8-flash"></option>
              <option value="gemini-2.5-flash"></option>
            </datalist>
            <div class="vs11-acts">
              <button id="vs11-gchk" class="vs11-act wide" type="button">Kiểm tra key &amp; chọn model</button>
              <button id="vs11-aiall" class="vs11-act wide" type="button">Hỏi Gemini cả đề (1 nút)</button>
              <button id="vs11-ai1" class="vs11-act wide alt" type="button">Hỏi Gemini câu hiện tại</button>
              <button id="vs11-gclr" class="vs11-act danger" type="button">Xoá API Key đang nhập</button>
            </div>
            <div class="vs11-tip">Lấy key miễn phí tại aistudio.google.com/apikey. Mặc định chỉ giữ trong tab hiện tại (tự quên khi đóng tab) trừ khi bật "Nhớ key".</div>
          </div>
        </details>

        <details class="vs11-adv">
          <summary>Đồng bộ &amp; dữ liệu</summary>
          <div class="vs11-advin">
            <input id="vs11-code" class="vs11-inp" type="text" spellcheck="false" autocomplete="off" autocapitalize="off" enterkeyhint="done" aria-label="Link hoặc mã đề">
            <div class="vs11-acts">
              <button id="vs11-gpull" class="vs11-act wide" type="button">Tải đáp án từ GitHub</button>
              <button id="vs11-gpush" class="vs11-act wide alt" type="button">Lưu sổ lên GitHub</button>
              <button id="vs11-exp" class="vs11-act" type="button">Xuất .txt</button>
              <button id="vs11-imp" class="vs11-act alt" type="button">Nhập .txt</button>
              <button id="vs11-clr" class="vs11-act danger" type="button" title="Xoá toàn bộ câu đã nhớ">Xoá sổ đã nhớ</button>
            </div>
          </div>
        </details>
        <input type="file" id="vs11-file" accept=".txt,text/plain" style="display:none">
        <div class="vs11-box vs11-size">
          <div class="vs11-szh"><label for="vs11-sz">Kích thước menu</label><b id="vs11-szv"></b></div>
          <input type="range" id="vs11-sz" min="280" max="560" step="10" aria-label="Chiều rộng menu">
          <div class="vs11-ends"><span>nhỏ</span><button type="button" id="vs11-szr" class="vs11-chip">Mặc định</button><span>lớn</span></div>
          <div class="vs11-tip">Kéo góc dưới bên phải để đổi cả chiều cao.</div>
        </div>
        <div class="vs11-foot">頑張ってね ✧ ganbatte ne~</div>
      </div>
    </div></div><span class="vs11-badge" id="vs11-badge">0</span>`;
  (document.body || document.documentElement).appendChild(panel);
  const $ = id => document.getElementById('vs11-' + id);
  const head = $('head');

  // ---------- Hiệu ứng UI ----------
  let typeT = 0, lastType = 0;
  function typeInto(el, text) {
    clearInterval(typeT);
    const sr = $('sr'); if (sr) sr.textContent = text;
    const t = Date.now(), fast = t - lastType < 300;
    lastType = t;
    if (REDUCED || fast || isMin() || text.length < 4) { el.textContent = text; return; }
    const step = Math.max(1, Math.ceil(text.length / 18));
    let i = 0;
    el.textContent = '';
    typeT = setInterval(() => { i += step; el.textContent = text.slice(0, i); if (i >= text.length) clearInterval(typeT); }, 18);
  }
  function burst() {
    if (REDUCED) return;
    const cx = isMin() ? 32 : 37, cy = isMin() ? 32 : 35, cols = ['#ffb3d4', '#ff6fa8', '#c9b6ff', '#ffd25e', '#a9dcff'];
    for (let i = 0; i < 14; i++) {
      const b = document.createElement('b'), a = (i / 14) * Math.PI * 2 + rnd(-.2, .2), d = rnd(34, 74);
      b.className = 'vs11-bst' + (i % 3 === 0 ? ' s' : '');
      b.style.left = cx + 'px'; b.style.top = cy + 'px';
      b.style.background = cols[i % cols.length];
      b.style.setProperty('--dx', (Math.cos(a) * d).toFixed(0) + 'px');
      b.style.setProperty('--dy', (Math.sin(a) * d).toFixed(0) + 'px');
      b.style.setProperty('--r', rnd(-300, 300).toFixed(0) + 'deg');
      b.addEventListener('animationend', () => b.remove());
      panel.appendChild(b);
    }
  }
  let curMood = 'idle';
  const setMood = m => { if (m !== curMood) { curMood = m; panel.setAttribute('data-mood', m); } };

  // ---------- Vị trí / thu gọn / kéo thả ----------
  const isMin = () => panel.classList.contains('min');
  let drag = null;
  function clampPanel() {
    if (drag) return;
    const w = panel.offsetWidth, h = panel.offsetHeight, M = 8;
    const vw = document.documentElement.clientWidth || innerWidth, vh = innerHeight;
    const x = Math.min(Math.max(M, panel.offsetLeft), Math.max(M, vw - w - M));
    const y = Math.min(Math.max(M, panel.offsetTop), Math.max(M, vh - h - M));
    panel.style.left = x + 'px'; panel.style.top = y + 'px'; panel.style.right = 'auto'; panel.style.bottom = 'auto';
  }
  function savePos() { cfg.x = panel.offsetLeft; cfg.y = panel.offsetTop; saveCfg(); }
  let morphing = false;
  function applyMin(v, silent) {
    cfg.min = !!v;
    panel.classList.toggle('min', cfg.min);
    if (!silent) saveCfg();
    requestAnimationFrame(() => { clampPanel(); if (!silent) savePos(); });
  }
  function setMin(v, silent) {
    v = !!v;
    if (morphing) return;
    if (silent || REDUCED || v === panel.classList.contains('min')) { applyMin(v, silent); return; }
    morphing = true;
    const fin = () => { panel.classList.remove('fold', 'pop-in', 'unfold'); morphing = false; };
    if (v) {
      panel.classList.add('fold');
      setTimeout(() => { panel.classList.remove('fold'); applyMin(true); panel.classList.add('pop-in'); burst(); setTimeout(fin, 560); }, 230);
    } else {
      applyMin(false); panel.classList.add('unfold'); burst(); setTimeout(fin, 700);
    }
  }
  if (cfg.x !== null) { panel.style.left = cfg.x + 'px'; panel.style.top = cfg.y + 'px'; panel.style.right = 'auto'; }

  const SZ = { minW: 280, maxW: 640, minH: 280, def: 348 };
  const vwNow = () => document.documentElement.clientWidth || innerWidth;
  const slider = $('sz');
  function applySize(save) {
    const maxW = Math.max(SZ.minW, vwNow() - 16);
    const hasW = typeof cfg.w === 'number', hasH = typeof cfg.h === 'number';
    if (hasW) panel.style.setProperty('--w', Math.min(Math.max(cfg.w, Math.min(SZ.minW, maxW)), maxW) + 'px'); else panel.style.removeProperty('--w');
    if (hasH) panel.style.setProperty('--h', Math.min(Math.max(cfg.h, SZ.minH), Math.max(SZ.minH, innerHeight - 16)) + 'px'); else panel.style.removeProperty('--h');
    const hi = Math.min(SZ.maxW, maxW), lo = Math.min(SZ.minW, hi);
    slider.min = lo; slider.max = hi;
    const w = hasW ? Math.min(cfg.w, hi) : (isMin() ? SZ.def : Math.round(panel.offsetWidth) || SZ.def);
    slider.value = w;
    slider.style.setProperty('--p', (hi > lo ? ((w - lo) / (hi - lo)) * 100 : 0) + '%');
    $('szv').textContent = hasW || hasH ? (hasW ? w : 'auto') + (hasH ? ' × ' + Math.round(cfg.h) : '') + ' px' : 'mặc định';
    if (save) saveCfg();
  }
  slider.oninput = e => { cfg.w = +e.target.value; applySize(true); };
  $('szr').onclick = () => { cfg.w = null; cfg.h = null; applySize(true); requestAnimationFrame(() => { clampPanel(); savePos(); }); };
  const grip = document.createElement('div');
  grip.className = 'vs11-grip'; grip.title = 'Kéo để đổi kích thước · bấm đúp = mặc định';
  panel.querySelector('.vs11-card').appendChild(grip);
  let rs = null;
  grip.addEventListener('pointerdown', e => {
    if ((e.pointerType === 'mouse' && e.button !== 0) || e.isPrimary === false) return;
    e.preventDefault(); e.stopPropagation();
    panel.style.left = panel.offsetLeft + 'px'; panel.style.top = panel.offsetTop + 'px'; panel.style.right = 'auto'; panel.style.bottom = 'auto';
    rs = { id: e.pointerId, sx: e.clientX, sy: e.clientY, w: panel.offsetWidth, h: panel.offsetHeight };
    try { grip.setPointerCapture(e.pointerId); } catch (x) {}
    panel.classList.add('sizing');
  });
  grip.addEventListener('pointermove', e => {
    if (!rs || e.pointerId !== rs.id) return;
    e.preventDefault();
    const maxW = Math.max(SZ.minW, Math.min(SZ.maxW, vwNow() - panel.offsetLeft - 8));
    const maxH = Math.max(SZ.minH, innerHeight - panel.offsetTop - 8);
    cfg.w = Math.round(Math.min(Math.max(SZ.minW, rs.w + e.clientX - rs.sx), maxW));
    cfg.h = Math.round(Math.min(Math.max(SZ.minH, rs.h + e.clientY - rs.sy), maxH));
    applySize(false);
  });
  const endSize = e => {
    if (!rs || e.pointerId !== rs.id) return;
    rs = null; panel.classList.remove('sizing');
    try { grip.releasePointerCapture(e.pointerId); } catch (x) {}
    saveCfg(); savePos();
  };
  grip.addEventListener('pointerup', endSize);
  grip.addEventListener('pointercancel', endSize);
  grip.addEventListener('dblclick', () => $('szr').click());
  addEventListener('resize', () => applySize(false));
  applySize(false);
  setMin(cfg.min, true);

  const fxEl = panel.querySelector('.vs11-fx');
  const onSize = () => { clampPanel(); if (fxEl) fxEl.style.setProperty('--fh', (panel.offsetHeight + 24) + 'px'); };
  if (window.ResizeObserver) { try { new ResizeObserver(onSize).observe(panel); } catch (e) {} }
  addEventListener('resize', onSize);
  $('min').onclick = () => setMin(true);

  panel.addEventListener('pointerdown', e => {
    if ((e.pointerType === 'mouse' && e.button !== 0) || e.isPrimary === false) return;
    const min = isMin();
    if (min && e.target.closest('.vs11-mrun')) return;
    if (!min && (!e.target.closest('#vs11-head') || e.target.closest('button'))) return;
    const r = panel.getBoundingClientRect();
    drag = { id: e.pointerId, ox: e.clientX - r.left, oy: e.clientY - r.top, sx: e.clientX, sy: e.clientY, moved: false, min };
    try { panel.setPointerCapture(e.pointerId); } catch (x) {}
  });
  panel.addEventListener('pointermove', e => {
    if (!drag || e.pointerId !== drag.id) return;
    if (!drag.moved && Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) < 6) return;
    drag.moved = true; e.preventDefault();
    panel.style.left = (e.clientX - drag.ox) + 'px'; panel.style.top = (e.clientY - drag.oy) + 'px';
    panel.style.right = 'auto'; panel.style.bottom = 'auto';
  });
  const endDrag = e => {
    if (!drag || e.pointerId !== drag.id) return;
    const d = drag; drag = null;
    try { panel.releasePointerCapture(e.pointerId); } catch (x) {}
    if (d.moved) { clampPanel(); savePos(); }
    else if (d.min && e.type === 'pointerup') setMin(false);
  };
  panel.addEventListener('pointerup', endDrag);
  panel.addEventListener('pointercancel', endDrag);

  function downloadTxt(name, text) {
    const blob = new Blob(['\uFEFF' + text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name; a.style.display = 'none';
    document.body.appendChild(a); a.click();
    setTimeout(() => { a.remove(); URL.revokeObjectURL(url); }, 4000);
  }

  // ---------- Trạng thái & Kaomoji ----------
  const FACES = [
    [/⚠️|không kết nối|token sai|lỗi GitHub|xung đột|giới hạn lượt|Gemini.*(?:sai|lỗi|rỗng|chưa nhập|quá giới hạn|không đọc)/, '(；′⌒`)', 'worry'],
    [/vừa học|đã lưu|đã tải|đã giải xong/, '(≧▽≦)', 'star'],
    [/xuất|nhập \+/, '(๑˃ᴗ˂)ﻭ', 'star'],
    [/câu mới|không khớp|chờ vào|không có trên GitHub|xem bài|đang hỏi Gemini|đang gom|Gemini giải/, '(・・?)', 'think'],
    [/đã chọn|đoán|đã điền|Gemini chọn|Gemini gợi ý/, '(๑•̀ㅂ•́)و✧', 'happy'],
    [/câu tiếp|chuyển câu/, '┌(・。・)┘♪', 'happy'],
    [/tạm dừng/, '(－ω－) zzZ', 'sleep'],
    [/đang chạy/, '(＾▽＾)', 'happy'],
    [/đáp án nhớ/, '(•̀ᴗ•́)و', 'happy'],
    [/xoá|trống/, '(・ω・)', 'idle']
  ];
  const faceFor = m => { const f = FACES.find(x => x[0].test(m)); return f ? [f[1], f[2]] : ['(◕‿◕)', cfg.run ? 'idle' : 'sleep']; };

  let lastMsg = '', lastShown = '', lastN = -1;
  let cntKey = '', cntVal = { n: 0, tot: 0 };
  function counts(code) {
    const k = bankVer + '|' + code;
    if (k !== cntKey) {
      cntKey = k;
      const all = Object.values(bank).filter(r => r && r.q && r.correct);
      cntVal = { tot: all.length, n: code ? all.filter(r => hasT(r, code)).length : all.length };
    }
    return cntVal;
  }
  function stat(msg) {
    if (msg !== undefined) lastMsg = msg;
    const code = examCode(), cc = counts(code), n = cc.n, tot = cc.tot;
    const m = (lastMsg || 'sẵn sàng nè ~') + (ghNote ? ' · ' + ghNote : '');
    const sig = n + '|' + tot + '|' + code + '|' + m;
    if (sig === lastShown) return;
    lastShown = sig;
    $('cnt').textContent = n;
    $('tot').textContent = SHARED_FALLBACK && code && tot !== n ? 'câu · sổ chung ' + tot : 'câu';
    $('badge').textContent = n > 99 ? '99+' : n;
    $('codeshow').textContent = code || '–';
    const fc = faceFor(lastMsg || '');
    $('face').textContent = fc[0]; setMood(fc[1]);
    typeInto($('st'), m.replace(/⚠️\s*/g, ''));
    const bub = panel.querySelector('.vs11-bubble');
    bub.classList.remove('pop'); void bub.offsetWidth; bub.classList.add('pop');
    if (lastN !== -1 && n !== lastN) {
      const c = $('cnt'); c.classList.remove('bump'); void c.offsetWidth; c.classList.add('bump');
    }
    lastN = n;
  }
  const say = msg => { holdUntil = now() + 4000; stat(msg); };
  const stt = msg => { if (now() >= holdUntil) stat(msg); else stat(); };

  const runLabel = () => {
    const b = $('run');
    b.textContent = cfg.run ? 'Tạm dừng' : 'Chạy nào!';
    b.className = 'vs11-runbtn ' + (cfg.run ? 'on' : 'off');
    panel.classList.toggle('running', !!cfg.run);
    $('mrun').setAttribute('aria-label', cfg.run ? 'Tạm dừng' : 'Chạy nào');
  };
  const fillSpd = () => $('spd').style.setProperty('--p', (cfg.delay / 20) + '%');

  $('sel').checked = cfg.sel; $('sel').onchange = e => { cfg.sel = e.target.checked; saveCfg(); };
  $('next').checked = cfg.next; $('next').onchange = e => { cfg.next = e.target.checked; saveCfg(); };
  $('submit').checked = !!cfg.submit; $('submit').onchange = e => { cfg.submit = e.target.checked; saveCfg(); };
  $('unk').value = cfg.unk; $('unk').onchange = e => {
    cfg.unk = e.target.value; saveCfg();
    if (cfg.unk === 'ai' && !sessionGKey) { $('aibox').open = true; say('dán Gemini API Key vào mục Gemini AI bên dưới nhé'); }
  };
  $('gkey').value = sessionGKey;
  $('gsave').checked = !!cfg.gsave;
  const applyGKey = (v, announce) => {
    sessionGKey = String(v || '').trim();
    if (cfg.gsave) saveCfg();
    aiCache = {};
    if (announce) say(sessionGKey ? 'đã nhận Gemini API key' : 'đã xoá Gemini API key');
  };
  $('gkey').oninput = e => applyGKey(e.target.value, false);
  $('gkey').onchange = e => applyGKey(e.target.value, true);
  $('gsave').onchange = e => { cfg.gsave = e.target.checked; saveCfg(); say(cfg.gsave ? 'sẽ nhớ key trên trình duyệt' : 'chỉ giữ key trong tab này'); };
  $('gclr').onclick = () => { $('gkey').value = ''; applyGKey('', true); saveCfg(); };
  $('gmodel').value = cfg.gmodel || DEF_MODEL;
  $('gmodel').onchange = e => { cfg.gmodel = e.target.value.trim().replace(/^models\//i, '') || DEF_MODEL; e.target.value = cfg.gmodel; saveCfg(); aiCache = {}; say('model: ' + cfg.gmodel); };
  $('gchk').onclick = async () => {
    const k = (sessionGKey || '').trim();
    if (!k) { say('chưa dán Gemini API Key'); return; }
    say('đang kiểm tra key & tải danh sách model…');
    const res = await fetchGeminiModels(k, true);
    if (res.err) say('⚠️ ' + res.err);
    else say(`OK (${res.list.length} model) · đang dùng: ${cfg.gmodel}`);
  };
  $('spd').value = cfg.delay; $('ms').textContent = cfg.delay; fillSpd();
  $('spd').oninput = e => { cfg.delay = +e.target.value; $('ms').textContent = cfg.delay; fillSpd(); saveCfg(); };
  $('run').onclick = $('mrun').onclick = () => { cfg.run = !cfg.run; runLabel(); saveCfg(); say(cfg.run ? 'đang chạy, cố lên!' : 'đã tạm dừng'); };
  runLabel(); stat('');

  // ---------- Xuất / nhập .txt ----------
  function exportTxt() {
    const lines = Object.values(bank).filter(r => r && r.q && r.correct).map(r => flat(r.q) + SEP + flat(r.correct));
    const head = ['# VietSchool Helper - sổ đáp án', '# Mỗi dòng: câu hỏi ||| đáp án đúng', ''];
    downloadTxt('vietschool-dap-an.txt', head.concat(lines).join('\n') + '\n');
    say(`đã xuất ${lines.length} câu`);
  }
  function importTxt(text) {
    let added = 0, skipped = 0;
    text.replace(/^\uFEFF/, '').split(/\r?\n/).forEach(line => {
      line = line.trim();
      if (!line || line.startsWith('#')) return;
      const i = line.lastIndexOf('|||');
      if (i < 0) { skipped++; return; }
      const q = flat(line.slice(0, i)), c = flat(line.slice(i + 3));
      if (!q || !c) { skipped++; return; }
      if (!bank[norm(q)]) added++;
      putRec(q, c, examCode());
    });
    saveBank();
    st = { key: null };
    say(`nhập +${added} câu mới` + (skipped ? `, bỏ ${skipped} dòng lỗi` : ''));
  }
  $('exp').onclick = exportTxt;

  // ---------- Đồng bộ GitHub (Huy7684/School/sakura-repo/banks/vietschool...) ----------
  const GHC = { user: 'Huy7684', repo: 'School', branch: 'main', dir: 'sakura-repo/', site: 'vietschool' };
  const ghEnc = str => { const u = new TextEncoder().encode(str); let s = ''; for (let i = 0; i < u.length; i += 8192) s += String.fromCharCode.apply(null, u.subarray(i, i + 8192)); return btoa(s); };
  const ghDec = b64 => new TextDecoder().decode(Uint8Array.from(atob(b64.replace(/\s/g, '')), c => c.charCodeAt(0)));
  const ghParse = txt => {
    const out = [];
    String(txt).replace(/^\uFEFF/, '').split(/\r?\n/).forEach(line => {
      line = line.trim();
      if (!line || line[0] === '#') return;
      const i = line.lastIndexOf('|||');
      if (i < 0) return;
      const q = flat(line.slice(0, i)), c = flat(line.slice(i + 3));
      if (q && c) out.push([q, c]);
    });
    return out;
  };
  function ghViaLoader(method, url, headers, data) {
    return new Promise(res => {
      const id = Math.random().toString(36).slice(2);
      const done = v => { document.removeEventListener('sakura-http-res', h); clearTimeout(t); res(v); };
      const h = e => { try { const o = JSON.parse(e.detail); if (o.id === id) done({ s: o.s, j: o.j }); } catch (x) {} };
      const t = setTimeout(() => done({ s: 0, j: null }), 25000);
      document.addEventListener('sakura-http-res', h);
      document.dispatchEvent(new CustomEvent('sakura-http', { detail: JSON.stringify({ id, method, url, headers, data }) }));
    });
  }
  function ghReq(method, tok, file, body) {
    const url = `https://api.github.com/repos/${GHC.user}/${GHC.repo}/contents/${GHC.dir}${file}` + (method === 'GET' ? '?ref=' + GHC.branch : '');
    const headers = { Authorization: 'Bearer ' + tok, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' };
    const data = body ? JSON.stringify(body) : undefined;
    return fetch(url, { method, headers, body: data })
      .then(async r => ({ s: r.status, j: await r.json().catch(() => null) }))
      .catch(() => ghViaLoader(method, url, headers, data));
  }
  const ghErr = s => s === 0 ? 'không kết nối được GitHub (mạng hoặc trang chặn)'
    : (s === 401 || s === 403) ? 'token sai/hết hạn/thiếu quyền Contents (HTTP ' + s + ')'
    : s === 404 ? 'token không thấy repo ' + GHC.repo + ' (HTTP 404)' : 'lỗi GitHub HTTP ' + s;
  async function ghPushFile(tok, file, items) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const cur = await ghReq('GET', tok, file);
      if (cur.s !== 200 && cur.s !== 404) return { err: ghErr(cur.s) };
      const map = {};
      if (cur.s === 200) ghParse(ghDec(cur.j.content)).forEach(([q, c]) => { map[norm(q)] = [q, c]; });
      let n = 0;
      items.forEach(([q, c]) => { const k = norm(q); if (!map[k] || norm(map[k][1]) !== norm(c)) n++; map[k] = [q, c]; });
      if (!n) return { n: 0 };
      const text = '# Mỗi dòng: câu hỏi ||| đáp án đúng\n' + Object.values(map).sort((a, b) => a[0].toLowerCase() < b[0].toLowerCase() ? -1 : 1).map(([q, c]) => `${q} ||| ${c}`).join('\n') + '\n';
      const put = await ghReq('PUT', tok, file, { message: `bank ${file}: +${n}`, content: ghEnc(text), branch: GHC.branch, sha: cur.s === 200 ? cur.j.sha : undefined });
      if (put.s === 200 || put.s === 201) return { n };
      if (put.s !== 409 && put.s !== 422) return { err: ghErr(put.s) };
    }
    return { err: 'xung đột phiên bản, bấm lưu lại nhé' };
  }
  let pushing = false;
  async function pushGithub() {
    if (pushing) return;
    const code = examCode();
    const all = Object.values(bank).filter(r => r && r.q && r.correct);
    const mine = code ? all.filter(r => hasT(r, code)) : [];
    const pair = r => [flat(r.q), flat(r.correct)];
    if (!all.length) return say('sổ đang trống, chưa có gì để lưu');
    let tok = prompt('Dán GitHub token để lưu (dùng 1 lần, không được lưu lại)\nSổ chung: ' + all.length + ' câu' + (code ? '\nĐề ' + code + ': ' + mine.length + ' câu' : '\n(chưa nhận ra mã đề)'), '');
    if (!tok || !tok.trim()) return say('đã huỷ, chưa lưu');
    tok = tok.trim();
    pushing = true;
    say('đang lưu lên GitHub...');
    try {
      const r1 = await ghPushFile(tok, `banks/${GHC.site}.txt`, all.map(pair));
      if (r1.err) return say(r1.err);
      let r2 = { n: 0 };
      if (code && mine.length) { r2 = await ghPushFile(tok, `banks/${GHC.site}/${code}.txt`, mine.map(pair)); if (r2.err) return say(r2.err); }
      say(r1.n || r2.n ? `đã lưu: sổ chung +${r1.n}` + (code && mine.length ? `, đề ${code} +${r2.n}` : '') : 'sổ đã khớp GitHub, không có gì mới');
    } finally { tok = null; pushing = false; }
  }
  $('gpush').onclick = pushGithub;

  const codeEl = $('code');
  codeEl.value = '';
  const labelOnly = c => /^(?:[A-F]\s*\.\s*)+$/i.test(flat(c));
  function ghGetPublic(file) {
    const url = `https://api.github.com/repos/${GHC.user}/${GHC.repo}/contents/${GHC.dir}${file}?ref=${GHC.branch}`;
    const headers = { Accept: 'application/vnd.github+json' };
    return fetch(url, { headers, cache: 'no-store' }).then(async r => ({ s: r.status, j: await r.json().catch(() => null) })).catch(() => ghViaLoader('GET', url, headers));
  }
  async function ghGetText(file) {
    const raw = `https://raw.githubusercontent.com/${GHC.user}/${GHC.repo}/${GHC.branch}/${GHC.dir}${file}`;
    try {
      const r = await fetch(raw, { cache: 'no-store' });
      if (r.status === 200) return { s: 200, text: await r.text() };
      if (r.status === 404) return { s: 404 };
    } catch (e) {
      try {
        const v = await ghViaLoader('GET', raw, {});
        if (v && v.s === 200 && typeof v.j === 'string') return { s: 200, text: v.j };
      } catch (e2) {}
    }
    const r = await ghGetPublic(file);
    if (r.s === 200 && r.j && r.j.content) return { s: 200, text: ghDec(r.j.content) };
    return { s: r.s };
  }
  async function pullShared(notePrefix) {
    const r = await ghGetText(`banks/${GHC.site}.txt`);
    if (r.s === 200) {
      const items = ghParse(r.text).filter(([q, c]) => !labelOnly(c));
      items.forEach(([q, c]) => putRec(q, c, ''));
      saveBank(); st = { key: null };
      ghNote = (notePrefix || '') + `sổ chung: đã tải ${items.length} câu`;
    } else if (r.s === 404) ghNote = (notePrefix || '') + 'GitHub chưa có sổ chung';
    else if (r.s === 0) ghNote = 'không kết nối được GitHub';
    else ghNote = 'lỗi GitHub HTTP ' + r.s;
    stat();
  }
  async function pullExam(code) {
    if (!code) { ghNote = ''; return stat(); }
    ghNote = 'đang tải đề ' + code + ' từ GitHub…'; stat();
    const r = await ghGetText(`banks/${GHC.site}/${code}.txt`);
    if (code !== examCode()) return;
    if (r.s === 200) {
      const items = ghParse(r.text).filter(([q, c]) => !labelOnly(c));
      items.forEach(([q, c]) => putRec(q, c, code));
      saveBank(); st = { key: null };
      ghNote = `đề ${code}: đã tải ${items.length} câu từ GitHub`;
      stat();
    } else if (r.s === 404) {
      await pullShared(`đề ${code} chưa có file riêng · `);
    } else if (r.s === 0) { ghNote = 'không kết nối được GitHub'; stat(); }
    else { ghNote = 'lỗi GitHub HTTP ' + r.s; stat(); }
  }
  const pullAuto = () => pullExam(examCode());
  $('gpull').onclick = () => { say('tải lại từ GitHub...'); pullAuto(); };
  codeEl.onchange = () => {
    manualCode = extractCode(codeEl.value); codeEl.value = manualCode;
    say(manualCode ? 'mã đề: ' + manualCode : 'dùng mã tự nhận từ trang: ' + (autoCode() || 'không có'));
    pullAuto();
  };
  setInterval(() => { const h = 'Link / mã đề (tự nhận: ' + (autoCode() || 'không có') + ')'; if (codeEl.placeholder !== h) codeEl.placeholder = h; }, 1500);

  let lastAuto = null;
  function watchUrl() {
    const c = autoCode();
    if (c === lastAuto) return;
    lastAuto = c; manualCode = ''; codeEl.value = ''; ghNote = '';
    if (c) pullAuto(); else stat();
  }
  setInterval(watchUrl, 700); watchUrl();

  $('imp').onclick = () => $('file').click();
  $('file').onchange = e => {
    const f = e.target.files[0];
    if (!f) return;
    const rd = new FileReader();
    rd.onload = () => importTxt(String(rd.result));
    rd.readAsText(f, 'utf-8');
    e.target.value = '';
  };
  $('clr').onclick = () => {
    const n = Object.keys(bank).length;
    if (!n) { say('sổ đang trống'); return; }
    if (confirm(`Xoá toàn bộ ${n} câu đã nhớ trong trình duyệt?\n(Nên bấm "Xuất .txt" trước nếu muốn giữ bản sao.)`)) {
      bank = {}; saveBank(); st = { key: null }; say(`đã xoá ${n} câu`);
    }
  };

  // ---------- Tiện ích DOM ----------
  const visible = el => !!el && el.getClientRects().length > 0 && getComputedStyle(el).display !== 'none' && getComputedStyle(el).visibility !== 'hidden';
  function btnEnabled(b) {
    if (!b || !visible(b) || b.disabled || b.getAttribute('aria-disabled') === 'true') return false;
    const cs = getComputedStyle(b);
    return cs.pointerEvents !== 'none' && !(parseFloat(cs.opacity) < 0.9);
  }
  function tap(el) {
    try {
      ['pointerdown', 'mousedown', 'pointerup', 'mouseup'].forEach(t => {
        const Ev = t.startsWith('pointer') && window.PointerEvent ? PointerEvent : MouseEvent;
        el.dispatchEvent(new Ev(t, { bubbles: true, cancelable: true, view: window }));
      });
    } catch (e) {}
    el.click();
  }

  // ---------- Hình ảnh trong câu hỏi / đáp án ----------
  const hashStr = s => { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0; return (h >>> 0).toString(36); };
  const imgId = im => {
    const src = im.currentSrc || im.getAttribute('src') || '';
    if (!src) return '';
    if (/^data:/i.test(src)) return 'd' + hashStr(src);
    if (/^blob:/i.test(src)) return 'b' + (im.naturalWidth || 0) + 'x' + (im.naturalHeight || 0);
    try { const u = new URL(src, location.href); return hashStr(decodeURIComponent(u.pathname)); } catch (e) { return hashStr(src); }
  };
  const realImgs = (root, skip) => [...root.querySelectorAll('img')].filter(im => {
    if (panel.contains(im) || (skip && skip.some(e => e.contains(im)))) return false;
    const r = im.getBoundingClientRect();
    return !(r.width && r.width < 14 && r.height < 14);
  });
  const imgsReady = list => list.every(im => (im.currentSrc || im.getAttribute('src')) && im.complete);
  const imgTag = list => { const ids = list.map(imgId).filter(Boolean); return ids.length ? ' [hình:' + ids.join(',') + ']' : ''; };

  // ---------- Đọc câu hỏi & đáp án VietSchool ----------
  function isReviewMode() {
    const sub = document.getElementById('bt-nopbai-end');
    const retry = document.getElementById('btn-ChamDiem');
    const viewBtn = document.getElementById('bt-xemlaibailam');
    return (!sub || !visible(sub)) && (visible(retry) || visible(viewBtn));
  }

  function snapshot() {
    const zone = document.getElementById('divCauHoiDapAnZone');
    if (!zone || !visible(zone)) return null;
    const qEl = zone.querySelector('[id^="div-noidungcauhoi-"], .tv-cauhoi');
    if (!qEl || !visible(qEl)) return null;

    const qImgs = realImgs(qEl);
    if (!imgsReady(qImgs)) return null;

    const idQ = (qEl.id || '').match(/(\d+)$/);
    const rawQ = flat(qEl.textContent);
    const mq = rawQ.match(/^Câu\s*(\d+)/i);
    const qno = (idQ && idQ[1]) || (mq && mq[1]) || '';
    const qText = rawQ.replace(/^\s*Câu\s*\d+\s*:\s*/i, '').trim();
    const q = (qText + imgTag(qImgs)).trim();
    const qImgUrls = qImgs.map(im => im.currentSrc || im.getAttribute('src')).filter(Boolean);
    const base = { q, qText, qno, stt: qno, zone, qEl, qImgUrls };

    // Câu "trắc nghiệm nhập số" (TNNS): không render .tv-dapan, chỉ có ô #txtTNNS
    const tnInput = zone.querySelector('#txtTNNS');
    if (tnInput && visible(tnInput)) {
      return Object.assign(base, {
        loai: 'TNNS', els: {}, clickEls: {}, inputs: {}, texts: {}, optImgs: {},
        tnInput, tnBtn: zone.querySelector('#btnChapNhanTNNS')
      });
    }

    const daBox = zone.querySelector('[id^="div-dapan-"]');
    if (!daBox || !visible(daBox)) return null;

    const items = [...daBox.querySelectorAll('.tv-dapan')].filter(visible);
    if (!items.length) return null;

    const els = {}, clickEls = {}, inputs = {}, texts = {}, optImgs = {};
    for (let i = 0; i < items.length; i++) {
      const el = items[i];
      const inp = el.querySelector('input[type="radio"], input[type="checkbox"]');
      const idM = (inp && inp.id || '').match(/-da-([A-F])$/i);
      const clsM = (inp && inp.className || '').match(/\btv-da-([A-F])\b/i);
      const ocM = (el.getAttribute('onclick') || '').match(/updateBailam\(\s*['"]([A-F])['"]/i);
      const L = ((idM && idM[1]) || (clsM && clsM[1]) || (ocM && ocM[1]) || 'ABCDEF'[i] || '').toUpperCase();
      if (!L) continue;

      const oImgs = realImgs(el);
      if (!imgsReady(oImgs)) return null;

      const txtEl = el.querySelector('[for]') || [...el.children].find(c => !c.querySelector('input')) || el;
      els[L] = el;
      clickEls[L] = txtEl;
      inputs[L] = inp || null;
      optImgs[L] = oImgs.map(im => im.currentSrc || im.getAttribute('src')).filter(Boolean);
      texts[L] = (flat(txtEl.textContent) + imgTag(oImgs)).trim();
    }
    if (Object.keys(els).length < 2) return null;

    const hasCb = Object.keys(inputs).some(L => inputs[L] && inputs[L].type === 'checkbox');
    return Object.assign(base, {
      loai: loaiFromDom(zone, hasCb),
      els, clickEls, inputs, texts, optImgs
    });
  }

  // VietSchool render 5 loại câu: TL (tự luận), TNNS (nhập số), TN2, TN4, TNDS (4 ý Đúng/Sai)
  function loaiFromDom(zone, hasCb) {
    const tip = zone.querySelector('#txtLoaiCauHoiTN');
    const t = tip ? flat(tip.textContent).toLowerCase() : '';
    if (/nhập số|nhap so|tra loi ngan|trả lời ngắn/.test(t)) return 'TNNS';
    if (/đúng sai|dung sai|4 ý|4 y /.test(t)) return 'TNDS';
    if (/2 đáp án|2 dap an/.test(t)) return 'TN2';
    if (/4 đáp án|4 dap an/.test(t)) return 'TN4';
    return hasCb ? 'TNDS' : 'TN4';
  }
  const loaiText = L => L === 'TNDS' ? 'đúng/sai 4 ý' : L === 'TNNS' ? 'trả lời số'
    : L === 'TN2' ? '2 đáp án' : '4 đáp án';

  // ---------- Ghi lựa chọn vào trang (ưu tiên API thật của VietSchool) ----------
  const ANS_TNDS = '[TNDS] ';
  const ANS_TNNS = '[TNNS] ';
  function vsApi() {
    try { return pageWin.classttn && pageWin.classttn.BaiLamSelected ? pageWin.classttn : null; } catch (e) { return null; }
  }
  function pickOption(snap, L) {
    const api = vsApi();
    if (api && typeof api.updateBailam === 'function') {
      try { api.updateBailam(L); return true; } catch (e) {}
    }
    const el = snap.clickEls[L] || snap.els[L];
    if (el) tap(el);
    const inp = snap.inputs[L];
    if (inp && !inp.checked && inp.type !== 'checkbox') tap(inp);
    return true;
  }
  const optionChecked = (snap, L) => {
    const inp = snap.inputs[L];
    return !!(inp && inp.checked);
  };
  function fillTnns(snap, val) {
    const inp = snap.tnInput;
    if (!inp) return false;
    inp.value = String(val);
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    inp.dispatchEvent(new Event('change', { bubbles: true }));
    if (snap.tnBtn) tap(snap.tnBtn);
    return true;
  }
  function applyDs(snap, on) {
    let changed = false;
    Object.keys(snap.els).forEach(L => {
      const want = on.indexOf(L) >= 0;
      if (optionChecked(snap, L) !== want) { pickOption(snap, L); changed = true; }
    });
    return changed;
  }
  function applyTarget(snap, t) {
    if (t.kind === 'num') return fillTnns(snap, t.val);
    if (t.kind === 'ds') return applyDs(snap, t.on);
    return pickOption(snap, t.letter);
  }
  function isApplied(snap, t) {
    if (t.kind === 'num') {
      const v = snap.tnInput ? String(snap.tnInput.value).trim() : '';
      return !!v && v === String(t.val);
    }
    if (t.kind === 'ds') return Object.keys(snap.els).every(L => optionChecked(snap, L) === (t.on.indexOf(L) >= 0));
    return optionChecked(snap, t.letter);
  }
  function tndsPayload(snap, on) {
    return ANS_TNDS + Object.keys(snap.els)
      .map(L => norm2(snap.texts[L]) + '=' + (on.indexOf(L) >= 0 ? 'D' : 'S')).join('~~');
  }
  // Nhận cả 2 dạng đã lưu: "DSDS" (theo thứ tự hiển thị) hoặc "textA=D~~textB=S~~..."
  function tndsLetters(snap, payload) {
    const Ls = Object.keys(snap.els);
    const raw = String(payload || '').trim().toUpperCase();
    if (!raw || !Ls.length) return null;
    if (/^[DS]+$/.test(raw) && raw.length === Ls.length) return Ls.filter((L, i) => raw[i] === 'D');
    const pair = {};
    raw.split('~~').forEach(seg => {
      const i = seg.lastIndexOf('=');
      if (i > 0) pair[norm2(seg.slice(0, i))] = (seg.slice(i + 1).trim()[0] || '').toUpperCase();
    });
    let hit = 0, out = [];
    Ls.forEach(L => {
      const v = pair[norm2(snap.texts[L])];
      if (v === 'D' || v === 'S') hit++;
      if (v === 'D') out.push(L);
    });
    return hit ? out : null;
  }
  function resolveCorrect(snap, correct) {
    const c = String(correct || '');
    if (!c) return null;
    if (c.indexOf(ANS_TNDS) === 0) {
      const on = tndsLetters(snap, c.slice(ANS_TNDS.length));
      return on ? { kind: 'ds', on } : null;
    }
    if (c.indexOf(ANS_TNNS) === 0) {
      const v = c.slice(ANS_TNNS.length).trim();
      return v ? { kind: 'num', val: v } : null;
    }
    if (c.indexOf(ES_TAG) === 0) return null;
    if (!snap.loai || snap.loai === 'TNNS') return null;
    if (snap.loai === 'TNDS') {
      const on = tndsLetters(snap, c);
      return on ? { kind: 'ds', on } : null;
    }
    const L = matchLetter(snap.texts, c);
    return L ? { kind: 'letter', letter: L } : null;
  }
  function targetFromCache(snap, cached) {
    if (!cached || cached.status !== 'done') return null;
    if (cached.kind === 'ds') {
      const on = tndsLetters(snap, cached.ds || '');
      return on ? { kind: 'ds', on } : null;
    }
    if (cached.kind === 'num') {
      const v = String(cached.num || '').trim();
      return v ? { kind: 'num', val: v } : null;
    }
    if (cached.kind === 'letter' && snap.els[cached.letter]) return { kind: 'letter', letter: cached.letter };
    return null;
  }
  function rememberAi(snap, t) {
    let correct = '';
    if (t.kind === 'ds') correct = tndsPayload(snap, t.on);
    else if (t.kind === 'num') correct = ANS_TNNS + t.val;
    else correct = snap.texts[t.letter] || '';
    if (!correct) return;
    const rec = { q: snap.q, correct };
    aiBank[norm(snap.q)] = rec;
    aiBank2[norm2(snap.q)] = rec;
  }
  function describeTarget(snap, t, src) {
    const pre = src === 'ai' || src === 'ai-manual' ? 'Gemini: ' : src === 'guess' ? 'đoán: ' : 'sổ: ';
    if (t.kind === 'ds') return pre + Object.keys(snap.els).map(L => L + (t.on.indexOf(L) >= 0 ? ' Đ' : ' S')).join(' · ');
    if (t.kind === 'num') return pre + t.val;
    return pre + t.letter;
  }
  function markTarget(snap, t, ai) {
    const col = ai ? '#9c86f5' : '#10B981', bg = ai ? 'rgba(156,134,245,.14)' : 'rgba(16,185,129,.12)';
    if (t.kind === 'num') { if (snap.tnInput) snap.tnInput.style.outline = '3px solid ' + col; return; }
    if (t.kind === 'ds') { t.on.forEach(L => snap.els[L] && markOption(snap.els[L], col, bg)); return; }
    if (snap.els[t.letter]) markOption(snap.els[t.letter], col, bg);
  }
  function setEssay(es, text) {
    const api = vsApi();
    if (api && typeof api.setBaiLam_TuLuan === 'function') {
      try { api.setBaiLam_TuLuan(text); if (es.ed) es.ed.style.outline = ''; return; } catch (e) {}
    }
    const ed = es.ed;
    if (!ed) return;
    if ('value' in ed) {
      ed.value = text;
      ed.dispatchEvent(new Event('input', { bubbles: true }));
      ed.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      ed.textContent = text;
      ed.dispatchEvent(new Event('input', { bubbles: true }));
    }
    ed.style.outline = '';
  }

  // ---------- Gemini AI (tùy chọn khi câu chưa có trong sổ) ----------
  async function httpReq(opts) {
    let fetchErr = '';
    try {
      const r = await fetch(opts.url, { method: opts.method || 'GET', headers: opts.headers, body: opts.body });
      if (opts.responseType === 'blob') return { ok: r.ok, status: r.status, response: await r.blob() };
      return { ok: r.ok, status: r.status, text: await r.text() };
    } catch (e) {
      fetchErr = (e && e.message) || 'fetch bị chặn';
    }
    const gmXhr = typeof GM_xmlhttpRequest === 'function' ? GM_xmlhttpRequest : (typeof GM !== 'undefined' && GM.xmlHttpRequest ? GM.xmlHttpRequest : null);
    if (gmXhr) {
      const gr = await new Promise(res => {
        try {
          gmXhr({
            method: opts.method || 'GET',
            url: opts.url,
            headers: opts.headers || {},
            data: opts.body,
            responseType: opts.responseType || 'text',
            timeout: 25000,
            onload: r => res({ ok: r.status >= 200 && r.status < 300, status: r.status, text: r.responseText || '', response: r.response }),
            onerror: e => res({ ok: false, status: 0, text: '', err: (e && (e.error || e.statusText)) || 'GM_xhr error' }),
            ontimeout: () => res({ ok: false, status: 0, text: '', err: 'GM_xhr timeout' })
          });
        } catch (ex) { res({ ok: false, status: 0, text: '', err: ex.message || 'GM_xhr exception' }); }
      });
      if (gr.status !== 0) return gr;
      console.error('[httpReq]', opts.url, 'fetch:', fetchErr, 'GM:', gr.err);
      return { ok: false, status: 0, text: '', err: gr.err || fetchErr };
    }
    console.error('[httpReq]', opts.url, 'fetch:', fetchErr);
    return { ok: false, status: 0, text: '', err: fetchErr };
  }
  function guessImgMime(mime, b64) {
    if (/^image\/(png|jpe?g|webp|gif)$/i.test(mime || '')) return mime;
    if (/^\/9j\//.test(b64)) return 'image/jpeg';
    if (/^iVBOR/.test(b64)) return 'image/png';
    if (/^R0lGOD/.test(b64)) return 'image/gif';
    if (/^UklGR/.test(b64)) return 'image/webp';
    return 'image/png';
  }
  async function imgToPart(url) {
    if (!url) return null;
    const m = url.match(/^data:([^;]+);base64,(.+)$/i);
    if (m) return { inlineData: { mimeType: guessImgMime(m[1], m[2]), data: m[2] } };
    const r = await httpReq({ url, responseType: 'blob' });
    if (!r.ok || !r.response) return null;
    return new Promise(res => {
      try {
        const rd = new FileReader();
        rd.onload = () => {
          const s = String(rd.result || '');
          const mm = s.match(/^data:([^;]+);base64,(.+)$/i);
          res(mm ? { inlineData: { mimeType: guessImgMime(mm[1], mm[2]), data: mm[2] } } : null);
        };
        rd.onerror = () => res(null);
        rd.readAsDataURL(r.response);
      } catch (e) { res(null); }
    });
  }
  let cachedModels = [];
  async function fetchGeminiModels(apiKey, autoPick) {
    const r = await httpReq({
      method: 'GET',
      url: `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`
    });
    if (!r.ok) {
      let detail = '';
      try { detail = JSON.parse(r.text).error.message || ''; } catch (e) {}
      return { err: r.status === 0 ? `không gọi được Google API (${r.err || 'mạng/CSP'})` : `HTTP ${r.status}` + (detail ? ': ' + detail : '') };
    }
    let models = [];
    try {
      const j = JSON.parse(r.text);
      models = (j.models || [])
        .filter(m => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
        .map(m => String(m.name || '').replace(/^models\//i, ''))
        .filter(n => n && !/(?:tts|image|live|embedding|aqa|vision-001|robotics|computer-use)/i.test(n));
    } catch (e) {}
    if (!models.length) return { err: 'key hợp lệ nhưng không có model generateContent khả dụng' };
    const score = n => {
      if (/^gemini-3\.5-flash-lite$/i.test(n)) return 110;
      if (/flash-lite/i.test(n) && !/thinking|exp/i.test(n)) return 105;
      if (/flash-lite/i.test(n)) return 100;
      if (/^gemini-3\.8-flash$/i.test(n)) return 90;
      if (/^gemini-2\.5-flash$/i.test(n)) return 85;
      if (/flash/i.test(n) && !/thinking|exp/i.test(n)) return 80;
      if (/flash/i.test(n)) return 70;
      if (/pro/i.test(n)) return 40;
      return 10;
    };
    models.sort((a, b) => score(b) - score(a));
    cachedModels = models;
    const dl = document.getElementById('vs11-gmodels');
    if (dl) dl.innerHTML = models.slice(0, 20).map(n => `<option value="${n}"></option>`).join('');
    if (autoPick || !models.includes(cfg.gmodel)) {
      cfg.gmodel = models[0];
      const inp = $('gmodel'); if (inp) inp.value = cfg.gmodel;
      saveCfg();
    }
    return { list: models };
  }
  async function callGeminiOnce(apiKey, model, parts, genCfg) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    return httpReq({
      method: 'POST',
      url,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts }], generationConfig: Object.assign({ temperature: 0.1 }, genCfg || {}) })
    });
  }
  // Schema ép cứng đầu ra: model bắt buộc trả đúng field + đúng enum, không viết lan man được
  function schemaFor(mode) {
    if (mode === 'ds') {
      const one = { type: 'string', enum: ['D', 'S'] };
      return {
        type: 'object',
        properties: {
          a: Object.assign({ description: 'Ý A đúng hay sai' }, one),
          b: Object.assign({ description: 'Ý B đúng hay sai' }, one),
          c: Object.assign({ description: 'Ý C đúng hay sai' }, one),
          d: Object.assign({ description: 'Ý D đúng hay sai' }, one),
          reason: { type: 'string', description: 'giải thích ngắn dưới 15 từ' }
        },
        required: ['a', 'b', 'c', 'd'],
        propertyOrdering: ['a', 'b', 'c', 'd', 'reason']
      };
    }
    if (mode === 'num') {
      return {
        type: 'object',
        properties: {
          answer: { type: 'string', description: 'chỉ gồm chữ số, dấu trừ và dấu chấm; tối đa 4 ký tự' },
          reason: { type: 'string', description: 'giải thích ngắn dưới 20 từ' }
        },
        required: ['answer'],
        propertyOrdering: ['answer', 'reason']
      };
    }
    if (mode === 'letter') {
      return {
        type: 'object',
        properties: {
          answer: { type: 'string', enum: ['A', 'B', 'C', 'D', 'E', 'F'] },
          reason: { type: 'string', description: 'giải thích ngắn dưới 12 từ' }
        },
        required: ['answer'],
        propertyOrdering: ['answer', 'reason']
      };
    }
    if (mode === 'map') {
      return {
        type: 'object',
        properties: {
          answers: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                n: { type: 'integer' },
                ans: { type: 'string', enum: ['A', 'B', 'C', 'D'] }
              },
              required: ['n', 'ans'],
              propertyOrdering: ['n', 'ans']
            }
          }
        },
        required: ['answers']
      };
    }
    return null;
  }
  function genCfgFor(mode, noSchema) {
    const g = { temperature: 0, topP: 0.05, topK: 1, maxOutputTokens: 1024 };
    if (!noSchema && mode && mode !== 'text') {
      const s = schemaFor(mode);
      if (s) { g.responseMimeType = 'application/json'; g.responseSchema = s; }
    }
    return g;
  }
  // Gọi Gemini có schema; nếu model cũ không nhận schema (HTTP 400) thì tự lùi về JSON thường
  const schemaBroken = {};
  async function callGeminiSmart(apiKey, model, parts, mode) {
    const wantSchema = !schemaBroken[model] && !!mode && mode !== 'text';
    let r = await callGeminiOnce(apiKey, model, parts, genCfgFor(mode, !wantSchema));
    if (!r.ok && r.status === 400 && wantSchema) {
      console.warn('[Gemini] model không nhận responseSchema, thử lại không schema');
      const r2 = await callGeminiOnce(apiKey, model, parts, genCfgFor(mode, true));
      if (r2.ok) schemaBroken[model] = true;
      r = r2;
    }
    return r;
  }
  // mode: 'letter' (A/B/C/D) | 'ds' (D/S cho 4 ý đúng-sai) | 'num' (trả lời số) | 'text' (tự luận)
  async function askGemini(key, promptText, imgUrls, mode, manualAsk) {
    const apiKey = (sessionGKey || '').trim();
    if (!apiKey) {
      aiCache[key] = { status: 'err', err: 'chưa dán Gemini API Key vào menu', manual: !!manualAsk };
      holdUntil = 0; tick();
      return;
    }
    if (!manualAsk && aiCache[key] && (aiCache[key].status === 'loading' || aiCache[key].status === 'done')) return;
    aiCache[key] = { status: 'loading', manual: !!manualAsk };
    const parts = [];
    for (const u of (imgUrls || []).slice(0, 4)) {
      const p = await imgToPart(u);
      if (p) parts.push(p);
    }
    parts.push({ text: promptText });
    let model = (cfg.gmodel || DEF_MODEL).trim().replace(/^models\//i, '');
    let r = await callGeminiSmart(apiKey, model, parts, mode);
    // Nếu model quá tải (503/429) hoặc không thấy (404) -> tự thử model dự phòng khác trong danh sách
    if (r.status === 404 || r.status === 503 || r.status === 429) {
      if (!cachedModels.length || r.status === 404) await fetchGeminiModels(apiKey, r.status === 404);
      const tried = new Set([model]);
      const alts = [...cachedModels, DEF_MODEL, 'gemini-3.8-flash', 'gemini-2.5-flash'].filter(m => m && !tried.has(m));
      for (const alt of alts.slice(0, 2)) {
        tried.add(alt);
        const r2 = await callGeminiSmart(apiKey, alt, parts, mode);
        if (r2.ok) { model = alt; r = r2; break; }
        if (r2.status !== 404 && r2.status !== 503 && r2.status !== 429) { model = alt; r = r2; break; }
      }
    }
    if (!r.ok) {
      let detail = '';
      try { detail = JSON.parse(r.text).error.message || ''; } catch (e) {}
      console.error('[Gemini lỗi]', r.status, model, r.text);
      let msg = r.status === 0 ? `không gọi được Google API (${r.err || 'mạng/trình duyệt chặn'})`
        : (r.status === 401 || r.status === 403) ? 'API Key sai/thiếu quyền (HTTP ' + r.status + ')'
        : r.status === 404 ? 'không thấy model "' + model + '" (bấm Kiểm tra key & chọn model)'
        : r.status === 429 ? 'quá giới hạn lượt gọi (HTTP 429) — tăng độ trễ lên ≥ 1500ms'
        : 'Gemini HTTP ' + r.status + (detail ? ': ' + detail.slice(0, 90) : '');
      aiCache[key] = { status: 'err', err: msg, manual: !!manualAsk };
      holdUntil = 0; tick();
      return;
    }
    let out = '';
    try {
      const j = JSON.parse(r.text);
      out = (j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts || [])
        .map(p => p.text || '').join('\n').trim();
    } catch (e) {}
    console.log('[Gemini]', model, '→', out);
    if (!out) {
      aiCache[key] = { status: 'err', err: 'Gemini trả về rỗng', manual: !!manualAsk };
      holdUntil = 0; tick();
      return;
    }
    const manual = !!manualAsk;
    const doneOk = obj => { aiCache[key] = Object.assign({ status: 'done', manual }, obj); holdUntil = 0; tick(); };
    const doneErr = msg => { aiCache[key] = { status: 'err', err: msg, manual }; holdUntil = 0; tick(); };
    if (!mode || mode === 'text') { doneOk({ text: out }); return; }

    const parsed = parseAiAnswer(mode, out);
    if (parsed.err) {
      // Cứu 1 lần: gửi lại prompt siết định dạng cho câu Đúng/Sai & nhập số
      if (mode === 'ds' || mode === 'num') {
        const strict = promptText + (mode === 'ds'
          ? '\n\nCHỈ TRẢ VỀ ĐÚNG 1 DÒNG JSON: {"answers":"DSDS"} — 4 ký tự D hoặc S, không chữ, không khoảng trắng.'
          : '\n\nCHỈ TRẢ VỀ ĐÚNG 1 DÒNG JSON: {"answer":"7.25"} — chỉ là số, không đơn vị.');
        const parts2 = parts.map(p => (p && typeof p.text === 'string') ? { text: strict } : p);
        const r2 = await callGeminiSmart(apiKey, model, parts2, mode);
        if (r2.ok) {
          let out2 = '';
          try {
            const j2 = JSON.parse(r2.text);
            out2 = (j2.candidates && j2.candidates[0] && j2.candidates[0].content && j2.candidates[0].content.parts || [])
              .map(p => p.text || '').join('\n').trim();
          } catch (e) {}
          if (out2) {
            console.log('[Gemini retry]', model, '→', out2);
            const p2 = parseAiAnswer(mode, out2);
            if (!p2.err) { doneOk(p2); return; }
          }
        }
      }
      doneErr(parsed.err);
      return;
    }
    doneOk(parsed);
  }
  // ---------- Đọc "4 ý Đúng/Sai" từ mọi kiểu trả lời của AI ----------
  function dsToken(v) {
    if (v == null) return '';
    let s = String(v).trim().toLowerCase();
    if (!s) return '';
    s = s.replace(/^[\s"'(\[]+|[\s"')\].,;]+$/g, '');
    if (!s) return '';
    if (/^(?:đúng|dung|true|t|1|yes|y|đ|d|✔|✓)$/.test(s)) return 'D';
    if (/^(?:sai|false|f|0|no|n|s|✘|✗|x)$/.test(s)) return 'S';
    if (/đúng|true|correct/.test(s)) return 'D';
    if (/sai|false|wrong|incorrect/.test(s)) return 'S';
    return '';
  }
  function dsSeq(v, depth) {
    depth = depth || 0;
    if (v == null || depth > 4) return '';
    if (typeof v === 'string') {
      const s = v.trim();
      if (!s) return '';
      const compact = s.toUpperCase().replace(/Đ/g, 'D').replace(/[^DS]/g, '');
      if (compact.length === 4 && /^[\sDSĐđs,;|/.\-]*$/.test(s)) return compact;
      const toks = s.split(/[\s,;|/]+/).map(dsToken).filter(Boolean);
      if (toks.length === 4) return toks.join('');
      const kw = s.match(/đúng|sai|true|false/gi) || [];
      if (kw.length === 4) {
        const r = kw.map(dsToken).join('');
        if (r.length === 4) return r;
      }
      return '';
    }
    if (Array.isArray(v)) {
      if (v.length !== 4) return '';
      const r = v.map(x => {
        if (x && typeof x === 'object') {
          for (const k of ['value', 'text', 'answer', 'noidung', 'result', 'dapAn', 'y']) {
            if (x[k] != null) return dsToken(x[k]);
          }
          const vals = Object.values(x);
          return vals.length === 1 ? dsToken(vals[0]) : '';
        }
        return dsToken(x);
      });
      return r.every(Boolean) ? r.join('') : '';
    }
    if (typeof v === 'object') {
      const up = {};
      Object.keys(v).forEach(k => { up[String(k).trim().toUpperCase()] = v[k]; });
      if (['A', 'B', 'C', 'D'].every(L => up[L] != null)) {
        const r = ['A', 'B', 'C', 'D'].map(L => {
          const x = up[L];
          if (x && typeof x === 'object') {
            for (const k of ['value', 'text', 'answer', 'noidung', 'result']) if (x[k] != null) return dsToken(x[k]);
            return '';
          }
          return dsToken(x);
        });
        if (r.every(Boolean)) return r.join('');
      }
      for (const val of Object.values(v)) {
        const r = dsSeq(val, depth + 1);
        if (r) return r;
      }
    }
    return '';
  }
  function dsFromText(txt) {
    const t = String(txt || '');
    const map = {};
    const re = /(?:^|[\s,;(\[>|])([ABCD])\s*(?:[:.)\-–—=]|\||\b)\s*([^\n\r,;|]+)/gi;
    let m;
    while ((m = re.exec(t)) !== null) {
      const L = m[1].toUpperCase();
      if (map[L]) continue;
      const v = dsToken(m[2]);
      if (v) map[L] = v;
    }
    if (['A', 'B', 'C', 'D'].every(L => map[L])) return ['A', 'B', 'C', 'D'].map(L => map[L]).join('');
    const toks = t.match(/đúng|sai|true|false|correct|wrong/gi) || [];
    if (toks.length === 4) {
      const s = toks.map(dsToken).join('');
      if (s.length === 4) return s;
    }
    const compact = t.toUpperCase().replace(/Đ/g, 'D').replace(/[^DS]/g, '');
    if (compact.length === 4) return compact;
    return '';
  }
  function extractDs(obj, out) {
    if (obj) {
      // 1) Dạng schema ép cứng: {"a":"D","b":"S","c":"D","d":"S"}
      const up = {};
      Object.keys(obj).forEach(k => { up[String(k).trim().toUpperCase()] = obj[k]; });
      if (['A', 'B', 'C', 'D'].every(L => up[L] != null)) {
        const seq = ['A', 'B', 'C', 'D'].map(L => dsToken(up[L])).join('');
        if (seq.length === 4) return seq;
      }
      for (const k of ['answers', 'answer', 'dapAn', 'dapan', 'ketQua', 'result', 'value']) {
        if (obj[k] !== undefined) { const r = dsSeq(obj[k], 0); if (r) return r; }
      }
      for (const v of Object.values(obj)) { const r = dsSeq(v, 0); if (r) return r; }
      const r3 = dsSeq(obj, 0);
      if (r3) return r3;
    }
    return dsFromText(out);
  }
  function parseAiAnswer(mode, out) {
    let obj = null;
    try {
      const cleaned = out.replace(/^```(?:json)?\s*|\s*```$/gi, '').trim();
      const jm = cleaned.match(/\{[\s\S]*\}/);
      obj = JSON.parse(jm ? jm[0] : cleaned);
    } catch (e) {}
    const reason = obj ? flat(obj.reason || obj.giaiThich || '') : '';

    if (mode === 'ds') {
      const ds = extractDs(obj, out);
      return ds ? { kind: 'ds', ds, reason }
        : { err: 'Gemini trả lời không đúng dạng 4 ý Đ/S — bấm "Hỏi Gemini câu hiện tại" để thử lại' };
    }

    if (mode === 'num') {
      let num = '';
      if (obj) {
        const v = obj.answer != null ? obj.answer : (obj.dapAn != null ? obj.dapAn : obj.value);
        if (v != null) num = String(v).trim();
      }
      num = num.replace(',', '.');
      if (!num) {
        const m = out.replace(',', '.').match(/-?\d+(?:\.\d+)?/);
        if (m) num = m[0];
      }
      num = num.replace(/[^\d.\-]/g, '').slice(0, 4);
      return num && /^-?\d*\.?\d+$/.test(num) ? { kind: 'num', num, reason } : { err: 'không đọc được đáp án số từ Gemini' };
    }

    let letter = '';
    if (obj) {
      const am = String(obj.answer || obj.dapAn || '').toUpperCase().match(/\b([A-F])\b/);
      letter = am ? am[1] : '';
    }
    if (!letter) {
      const m = out.match(/"answer"\s*:\s*"[^"]*?\b([A-F])\b/i)
        || out.match(/(?:đáp án|chọn|answer)\s*[:\-]?\s*\*{0,2}([A-F])\b/i)
        || out.match(/^\s*\*{0,2}([A-F])\b/im);
      if (m) letter = m[1].toUpperCase();
    }
    return /^[A-F]$/.test(letter) ? { kind: 'letter', letter, reason } : { err: 'không đọc được đáp án từ Gemini' };
  }
  function triggerGeminiMcq(snap, key, force) {
    if (force) delete aiCache[key];
    const imgs = [...(snap.qImgUrls || [])];
    Object.keys(snap.optImgs || {}).forEach(L => imgs.push(...snap.optImgs[L]));
    askGemini(key, promptFor(snap), imgs, modeFor(snap), !!force);
  }
  function modeFor(snap) {
    return snap.loai === 'TNDS' ? 'ds' : snap.loai === 'TNNS' ? 'num' : 'letter';
  }
  function promptFor(snap) {
    const q = snap.qText || '(xem ảnh)';
    const opts = Object.keys(snap.texts || {}).map(L => `${L}. ${snap.texts[L]}`).join('\n');
    if (snap.loai === 'TNDS') {
      return `Đây là câu hỏi gồm 4 ý A, B, C, D — mỗi ý ĐÚNG hoặc SAI.\n`
        + `Trả về DUY NHẤT 1 JSON: {"answers":"DSDS","reason":"ngắn dưới 15 từ"}\n`
        + `- answers LUÔN có đúng 4 ký tự, CHỈ gồm chữ D và S, theo đúng thứ tự A,B,C,D (D = Đúng, S = Sai).\n`
        + `- TUYỆT ĐỐI không viết chữ "Đúng"/"Sai", không thêm khoảng trắng hay dấu phẩy trong answers.\n\n`
        + `Câu hỏi: ${q}\n${opts}`;
    }
    if (snap.loai === 'TNNS') {
      return `Câu hỏi trả lời ngắn, đáp án là 1 số (tối đa 4 ký tự gồm dấu trừ và dấu chấm).\n`
        + `Trả về DUY NHẤT 1 JSON: {"answer":"12.5","reason":"ngắn dưới 20 từ"} — answer chỉ là số, không đơn vị.\n\n`
        + `Câu hỏi: ${q}`;
    }
    return `Chọn 1 đáp án đúng nhất cho câu trắc nghiệm sau. Trả về DUY NHẤT 1 JSON dạng {"answer":"A","reason":"giải thích ngắn dưới 12 từ"} (answer chỉ là 1 chữ cái in hoa).\n\n`
      + `Câu hỏi: ${q}\n${opts}`;
  }
  $('ai1').onclick = () => {
    const es = essayCommon();
    if (es) {
      const key = 'es|' + es.qno + '|' + norm(es.q);
      delete aiCache[key];
      st = { key, fills: 0, selAt: 0, saved: 0, nextTries: 0, nextAt: 0 };
      say('đang hỏi Gemini câu tự luận ' + (es.qno || 'hiện tại') + '…');
      askGemini(key, `Trả lời ngắn gọn, đúng trọng tâm bằng tiếng Việt cho câu tự luận sau:\n\n${es.qText}`, es.qImgUrls || [], 'text', true);
      return;
    }
    const snap = snapshot();
    if (!snap) { say('chưa thấy câu hỏi hỗ trợ trên màn hình'); return; }
    const key = snap.qno + '|' + norm(snap.q);
    st = { key, selTries: 0, selAt: 0, nextTries: 0, nextAt: 0, stuck: false };
    say('đang hỏi Gemini câu ' + (snap.qno || 'hiện tại') + '…');
    triggerGeminiMcq(snap, key, true);
  };

  // ---------- Giải cả đề bằng 1 nút (đọc toàn bộ câu hỏi từ classttn / log / DOM -> hỏi Gemini theo lô) ----------
  const htmlParser = new DOMParser();
  function htmlToInfo(html) {
    const doc = htmlParser.parseFromString(String(html || ''), 'text/html');
    const imgs = doc.body ? doc.body.querySelectorAll('img').length : 0;
    return { text: flat(doc.body ? doc.body.textContent : ''), hasImg: imgs > 0 };
  }
  function extractDapanInfo(d) {
    if (typeof d === 'string') return htmlToInfo(d);
    if (!d || typeof d !== 'object') return { text: '', hasImg: false };
    for (const k of ['NoiDung', 'noidung', 'NoiDungDapAn', 'DapAn', 'dapan', 'Text', 'text', 'Content', 'content']) {
      if (typeof d[k] === 'string' && d[k].trim()) return htmlToInfo(d[k]);
    }
    let best = { text: '', hasImg: false };
    for (const v of Object.values(d)) {
      if (typeof v === 'string') {
        const inf = htmlToInfo(v);
        if (inf.text.length > best.text.length && !/^[A-F]$/i.test(inf.text) && !/^\d+$/.test(inf.text)) best = inf;
      }
    }
    return best;
  }
  function findClassttnArray() {
    const seen = new Set();
    function walk(obj, depth) {
      if (!obj || typeof obj !== 'object' || depth > 3 || seen.has(obj)) return null;
      seen.add(obj);
      if (Array.isArray(obj)) {
        if (obj.length >= 2 && obj[0] && typeof obj[0] === 'object' && (obj[0].NoiDungCauHoi || obj[0].cauhoi) && Array.isArray(obj[0].dapan)) return obj;
        return null;
      }
      for (const k of Object.keys(obj)) {
        try { const r = walk(obj[k], depth + 1); if (r) return r; } catch (e) {}
      }
      return null;
    }
    try { if (pageWin.classttn) { const a = walk(pageWin.classttn, 0); if (a) return a; } } catch (e) {}
    const cap = Object.values(capturedQs);
    return cap.length >= 2 ? cap : null;
  }
  function normalizeObjQuestions(arr) {
    const out = [];
    for (let i = 0; i < arr.length; i++) {
      const o = arr[i];
      if (!o || !Array.isArray(o.dapan) || o.dapan.length < 2) continue;
      const qi = htmlToInfo(o.NoiDungCauHoi || o.cauhoi || '');
      const opts = {};
      let optImg = false;
      o.dapan.forEach((d, idx) => {
        const L = 'ABCDEF'[idx];
        if (!L) return;
        const inf = extractDapanInfo(d);
        if (inf.hasImg) optImg = true;
        if (inf.text || inf.hasImg) opts[L] = inf.text || '[ảnh]';
      });
      if (Object.keys(opts).length < 2) continue;
      const qno = String(o.STTBaiLam || (o.BaiLam && o.BaiLam.cau) || (i + 1));
      out.push({ qno, qText: qi.text, loai: o.LoaiCauHoi || 'TN4', hasImg: qi.hasImg || optImg, opts });
    }
    return out;
  }
  const waitMs = ms => new Promise(r => setTimeout(r, ms));
  async function scanDomQuestions() {
    const links = [...document.querySelectorAll('#div-cauhoi a[id^="a-c"]')];
    if (!links.length) return [];
    const startSnap = snapshot();
    const startNo = startSnap ? startSnap.qno : '';
    const out = [];
    for (let i = 0; i < links.length; i++) {
      const a = links[i];
      const num = (a.id.match(/(\d+)$/) || [])[1] || String(i + 1);
      a.click();
      let s = null;
      for (let w = 0; w < 24; w++) {
        await waitMs(25);
        s = snapshot();
        if (s && s.qno === num) break;
      }
      if (s) {
        const opts = {};
        Object.keys(s.texts).forEach(L => { opts[L] = s.texts[L]; });
        const hasOptImg = Object.values(s.optImgs || {}).some(arr => arr.length > 0);
        out.push({
          qno: s.qno, qText: s.qText, loai: s.loai || 'TN4',
          hasImg: (s.qImgUrls && s.qImgUrls.length > 0) || hasOptImg, opts
        });
      }
      if (i % 10 === 9) { holdUntil = 0; stt(`đang quét đề: ${i + 1}/${links.length}…`); }
    }
    if (startNo) {
      const back = document.getElementById('a-c' + startNo);
      if (back) back.click();
    }
    return out;
  }
  async function callGeminiWithFallback(apiKey, promptText, mode) {
    let model = (cfg.gmodel || DEF_MODEL).trim().replace(/^models\//i, '');
    const parts = [{ text: promptText }];
    let r = await callGeminiSmart(apiKey, model, parts, mode);
    if (r.status === 404 || r.status === 503 || r.status === 429) {
      if (!cachedModels.length || r.status === 404) await fetchGeminiModels(apiKey, r.status === 404);
      const tried = new Set([model]);
      const alts = [...cachedModels, DEF_MODEL, 'gemini-3.8-flash', 'gemini-2.5-flash'].filter(m => m && !tried.has(m));
      for (const alt of alts.slice(0, 2)) {
        tried.add(alt);
        const r2 = await callGeminiSmart(apiKey, alt, parts, mode);
        if (r2.ok) { model = alt; r = r2; break; }
        if (r2.status !== 404 && r2.status !== 503 && r2.status !== 429) { model = alt; r = r2; break; }
      }
    }
    return { r, model };
  }
  function findAiRec(q) {
    const qClean = stripNo(q);
    return aiBank[norm(q)] || aiBank[norm(qClean)] || aiBank2[norm2(qClean)] || null;
  }
  async function solveWholeExam() {
    if (batchBusy) return;
    const apiKey = (sessionGKey || '').trim();
    if (!apiKey) { $('aibox').open = true; say('⚠️ hãy dán Gemini API Key vào ô phía trên trước'); return; }
    if (!onRoomUrl()) { say('chờ vào phòng làm bài…'); return; }
    batchBusy = true;
    const btn = $('aiall');
    const oldTxt = btn.textContent;
    btn.disabled = true; btn.textContent = 'Đang giải cả đề…';
    try {
      holdUntil = 0; stt('đang gom câu hỏi cả đề…');
      let list = [];
      const arr = findClassttnArray();
      if (arr) list = normalizeObjQuestions(arr);
      const totalDom = document.querySelectorAll('#div-cauhoi a[id^="a-c"]').length;
      if (list.length < Math.max(1, totalDom - 5)) {
        list = await scanDomQuestions();
      }
      if (!list.length) { say('⚠️ không tìm thấy câu hỏi trắc nghiệm trên trang'); return; }
      let skippedImg = 0;
      const todo = list.filter(it => {
        if (!it.qText || it.hasImg) { skippedImg++; return false; }
        return !findRec(it.qText) && !findAiRec(it.qText);
      });
      if (cfg.unk === 'wait') { cfg.unk = 'ai'; $('unk').value = 'ai'; saveCfg(); }
      if (!todo.length) {
        say(`đã có đủ đáp án cho ${list.length - skippedImg}/${list.length} câu` + (skippedImg ? ` (${skippedImg} câu ảnh sẽ tự hỏi khi chạy tới)` : ''));
        return;
      }
      // Câu đúng/sai 4 ý và câu nhập số phải hỏi riêng từng câu (không gộp lô A/B/C/D được)
      const special = todo.filter(it => it.loai === 'TNDS' || it.loai === 'TNNS');
      const simple = todo.filter(it => it.loai !== 'TNDS' && it.loai !== 'TNNS');
      const BATCH = 25;
      let solved = 0;
      for (let i = 0; i < simple.length; i += BATCH) {
        const chunk = simple.slice(i, i + BATCH);
        holdUntil = 0; stt(`Gemini giải ${Math.min(i + chunk.length, simple.length)}/${todo.length} câu…`);
        const body = chunk.map((it, idx) => {
          const opts = Object.keys(it.opts).map(L => `${L}. ${it.opts[L]}`).join(' | ');
          return `${idx + 1}. ${it.qText}\n${opts}`;
        }).join('\n\n');
        const prompt = `Giải ${chunk.length} câu trắc nghiệm sau. Trả về DUY NHẤT 1 JSON object dạng {"1":"A","2":"C",...} (key là số 1..${chunk.length}, value chỉ là 1 chữ cái in hoa A/B/C/D). Không giải thích.\n\n${body}`;
        const { r, model } = await callGeminiWithFallback(apiKey, prompt, 'map');
        if (!r.ok) {
          let detail = '';
          try { detail = JSON.parse(r.text).error.message || ''; } catch (e) {}
          console.error('[Gemini cả đề lỗi]', r.status, model, r.text);
          say(`⚠️ Dừng ở lô ${i + 1}: HTTP ${r.status}` + (detail ? ' · ' + detail.slice(0, 70) : ''));
          return;
        }
        let out = '';
        try {
          const j = JSON.parse(r.text);
          out = (j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts || [])
            .map(p => p.text || '').join('\n').trim();
        } catch (e) {}
        console.log('[Gemini cả đề]', model, `lô ${i + 1}`, out);
        let map = {};
        try {
          const cleaned = out.replace(/^```(?:json)?\s*|\s*```$/gi, '').trim();
          const jm = cleaned.match(/\{[\s\S]*\}/);
          map = JSON.parse(jm ? jm[0] : cleaned);
        } catch (e) {
          let m;
          const re = /["']?(\d+)["']?\s*[:.\-]\s*["']?\s*([A-F])\b/gi;
          while ((m = re.exec(out)) !== null) map[m[1]] = m[2].toUpperCase();
        }
        // Schema 'map' trả về {answers:[{n,ans},...]} -> đổi thành {1:'A',2:'B'}
        if (map && Array.isArray(map.answers)) {
          const flatMap = {};
          map.answers.forEach(a => {
            if (a && a.n != null && a.ans) flatMap[String(a.n)] = String(a.ans).toUpperCase().charAt(0);
          });
          map = flatMap;
        }
        chunk.forEach((it, idx) => {
          const rawA = String(map[String(idx + 1)] || map[idx + 1] || '').toUpperCase();
          const am = rawA.match(/\b([A-F])\b/);
          const L = am ? am[1] : '';
          if (L && it.opts[L]) {
            const rec = { q: it.qText, correct: it.opts[L] };
            aiBank[norm(it.qText)] = rec;
            aiBank2[norm2(it.qText)] = rec;
            solved++;
          }
        });
        if (i + BATCH < simple.length) await waitMs(800);
      }

      for (let k = 0; k < special.length; k++) {
        const it = special[k];
        holdUntil = 0; stt(`Gemini giải ${loaiText(it.loai)} (${k + 1}/${special.length})…`);
        const fake = { loai: it.loai, qText: it.qText, texts: it.opts || {}, els: {} };
        Object.keys(it.opts || {}).forEach(L => { fake.els[L] = 1; });
        const rr = await callGeminiWithFallback(apiKey, promptFor(fake), modeFor(fake));
        if (!rr.r.ok) {
          let detail = '';
          try { detail = JSON.parse(rr.r.text).error.message || ''; } catch (e) {}
          say(`⚠️ Dừng ở câu ${k + 1}: HTTP ${rr.r.status}` + (detail ? ' · ' + detail.slice(0, 70) : ''));
          break;
        }
        let outS = '';
        try {
          const j = JSON.parse(rr.r.text);
          outS = (j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts || [])
            .map(p => p.text || '').join('\n').trim();
        } catch (e) {}
        console.log('[Gemini ' + it.loai + ']', rr.model, outS);
        const parsed = parseAiAnswer(modeFor(fake), outS);
        if (parsed.err) continue;
        let correct = '';
        if (parsed.kind === 'ds') correct = tndsPayload(fake, tndsLetters(fake, parsed.ds) || []);
        else if (parsed.kind === 'num') correct = ANS_TNNS + parsed.num;
        if (!correct) continue;
        const rec = { q: it.qText, correct };
        aiBank[norm(it.qText)] = rec;
        aiBank2[norm2(it.qText)] = rec;
        solved++;
        await waitMs(600);
      }
      st = { key: null };
      say(`đã giải xong +${solved}/${todo.length} câu` + (skippedImg ? ` (${skippedImg} câu ảnh tự hỏi khi chạy tới)` : '') + ' — bấm Chạy nào!');
    } finally {
      batchBusy = false;
      btn.disabled = false; btn.textContent = oldTxt;
      setTimeout(() => tick(), 50);
    }
  }
  $('aiall').onclick = solveWholeExam;

  // ---------- Tự luận VietSchool (#div-tuluan) ----------
  const ES_TAG = '[TL] ';
  function essayCommon() {
    const tl = document.getElementById('div-tuluan');
    if (!tl || !visible(tl)) return null;
    const ed = tl.querySelector('[id^="editor-bailam-tuluan"], textarea, [contenteditable="true"]');
    const qEl = document.querySelector('#divCauHoiDapAnZone [id^="div-noidungcauhoi-"], #divCauHoiDapAnZone .tv-cauhoi');
    if (!ed || !qEl) return null;
    const qImgs = realImgs(qEl);
    if (!imgsReady(qImgs)) return null;
    const rawQ = flat(qEl.textContent);
    const idQ = (qEl.id || '').match(/(\d+)$/);
    const mq = rawQ.match(/^Câu\s*(\d+)/i);
    const qno = (idQ && idQ[1]) || (mq && mq[1]) || '';
    const qText = rawQ.replace(/^\s*Câu\s*\d+\s*:\s*/i, '').trim();
    const qImgUrls = qImgs.map(im => im.currentSrc || im.getAttribute('src')).filter(Boolean);
    return { essay: true, q: (qText + imgTag(qImgs)).trim() + ' ¦ tự luận', qText, qno, ed, qImgUrls };
  }

  // ---------- Học đáp án ở màn hình Xem bài (nếu trang có tô màu xanh / chữ Đáp án đúng) ----------
  function tryLearnReview(snap) {
    if (!snap) return;
    let goodL = null;
    for (const L of Object.keys(snap.els)) {
      const el = snap.els[L];
      const cls = (el.className + ' ' + (el.parentElement ? el.parentElement.className : '')).toLowerCase();
      const cs = getComputedStyle(el);
      const bg = cs.backgroundColor || '';
      const br = cs.borderTopColor || '';
      const isGreenText = /đáp án đúng|correct/i.test(cls) || /#10b981|rgb\(0,\s*128,\s*0\)|rgb\(40,\s*167,\s*69\)|lightgreen/i.test(bg + ' ' + br);
      if (isGreenText) { goodL = L; break; }
    }
    if (!goodL) {
      const zone = document.getElementById('divCauHoiDapAnZone');
      const m = zone && flat(zone.innerText).match(/Đáp án đúng\s*:\s*([A-F])\b/i);
      if (m && snap.texts[m[1].toUpperCase()]) goodL = m[1].toUpperCase();
    }
    if (goodL && snap.texts[goodL]) {
      const k = norm(snap.q);
      const code = examCode();
      const ans = snap.texts[goodL];
      if (!bank[k] || norm(bank[k].correct) !== norm(ans) || (code && !hasT(bank[k], code))) {
        putRec(snap.q, ans, code);
        saveBank();
        stt('vừa học 1 câu (' + goodL + ')');
        return;
      }
    }
    stt('đang ở màn xem bài (chưa thấy dấu đáp án đúng)');
  }

  // ---------- Nút chuyển câu & Nộp bài ----------
  const clearOutline = snap => Object.values(snap.els).forEach(e => { e.style.outline = ''; e.style.boxShadow = ''; e.style.backgroundColor = ''; });
  const markOption = (el, col, bg) => {
    el.style.outline = `3px solid ${col}`;
    el.style.boxShadow = `inset 0 0 0 2px ${col}`;
    el.style.backgroundColor = bg;
  };
  function findConfirmSubmitBtn() {
    const sels = '.swal2-confirm, .sa-confirm-button-container button.confirm, .modal.show button, .modal.in button, .bootbox button';
    return [...document.querySelectorAll(sels)].find(b => !panel.contains(b) && btnEnabled(b) && /^(đồng ý|xác nhận|nộp bài|nộp|ok|có|yes)$/i.test(flat(b.textContent))) || null;
  }

  let subOpenAt = 0, subOpenTries = 0, subConfAt = 0, subConfTries = 0;
  function autoSubmit() {
    if (!cfg.submit) { stt('đã tới câu cuối — bấm Nộp bài để hoàn thành'); return; }
    const t = now();
    const conf = findConfirmSubmitBtn();
    if (conf) {
      if (subConfTries < 3 && t - subConfAt > 1500) {
        tap(conf); subConfTries++; subConfAt = t; lastAct = t; stt('đang xác nhận nộp bài…');
      }
      return;
    }
    const subBtn = document.getElementById('bt-nopbai-end');
    if (!subBtn || !btnEnabled(subBtn)) { stt('không thấy nút Nộp bài'); return; }
    if (subOpenTries >= 3) { stt('⚠️ Kẹt ở nút Nộp bài — hãy bấm tay'); return; }
    if (t - subOpenAt > 2500) { tap(subBtn); subOpenTries++; subOpenAt = t; lastAct = t; stt('đang mở hộp Nộp bài…'); }
  }

  function goNext(t) {
    if (!cfg.next) return;
    const nb = document.getElementById('bt-slider-right');
    if (!nb || nb.disabled || !btnEnabled(nb)) { autoSubmit(); return; }
    subOpenTries = 0; subConfTries = 0;
    if (st.nextTries >= 2) {
      if (t - st.nextAt > nextRetry()) { st.stuck = true; stt('⚠️ Kẹt ở nút Câu sau — hãy bấm tay'); }
      return;
    }
    if (st.nextTries === 0 || t - st.nextAt > nextRetry()) {
      if (!gapOk()) return;
      tap(nb);
      st.nextTries = (st.nextTries || 0) + 1;
      st.nextAt = t; lastAct = t;
      stt('sang câu tiếp…');
    }
  }

  function stepTake(snap) {
    lastSnap = snap;
    const key = snap.qno + '|' + norm(snap.q);
    if (st.key !== key) st = { key, selTries: 0, selAt: 0, nextTries: 0, nextAt: 0, stuck: false };

    const rec = findRec(snap.q);
    const aiRec = !rec ? findAiRec(snap.q) : null;
    let target = rec ? resolveCorrect(snap, rec.correct) : (aiRec ? resolveCorrect(snap, aiRec.correct) : null);
    let src = target ? (rec ? 'bank' : 'ai-bank') : '';

    if (!target) {
      const cached = aiCache[key];
      if (cfg.unk === 'ai' && cfg.run) {
        if (!cached) { stt('đang hỏi Gemini…'); triggerGeminiMcq(snap, key, false); return; }
        if (cached.status === 'loading') { stt('đang hỏi Gemini…'); return; }
        if (cached.status === 'err') { stt('⚠️ ' + cached.err); return; }
        target = targetFromCache(snap, cached);
        if (!target) { stt('⚠️ Gemini trả lời không khớp câu này'); return; }
        src = 'ai';
      } else if (cached && cached.status === 'loading') {
        stt('đang hỏi Gemini…'); return;
      } else if (cached && cached.status === 'err') {
        stt('⚠️ ' + cached.err); return;
      } else if (cached && cached.status === 'done') {
        target = targetFromCache(snap, cached);
        if (target) src = 'ai-manual';
      }
      if (!target) {
        const willGuess = cfg.run && cfg.unk === 'guess';
        if (!willGuess) {
          stt((rec || aiRec)
            ? 'đã nhớ câu nhưng không khớp đáp án (đề đổi chữ?) — tự chọn giúp mình nhé'
            : 'câu mới · ' + loaiText(snap.loai) + ' — tự làm rồi bấm sang câu tiếp');
          return;
        }
        if (snap.loai === 'TNNS') target = { kind: 'num', val: '1' };
        else if (snap.loai === 'TNDS') target = { kind: 'ds', on: [] };
        else target = { kind: 'letter', letter: Object.keys(snap.els)[0] || 'A' };
        src = 'guess';
      }
    }

    // Đáp án lấy từ AI thì nhớ luôn cho lần sau
    if (src === 'ai' || src === 'ai-manual') rememberAi(snap, target);

    const aiSrc = src === 'ai' || src === 'ai-manual';
    if (!cfg.run || (src !== 'guess' && !cfg.sel)) {
      clearOutline(snap);
      markTarget(snap, target, aiSrc);
      stt(describeTarget(snap, target, src) + ' · bật "Tự chọn" để tự điền');
      return;
    }
    if (st.stuck) return;

    const t = now();
    if (!st.selAt) st.selAt = t;

    if (!isApplied(snap, target)) {
      if (!gapOk()) return;
      clearOutline(snap);
      markTarget(snap, target, aiSrc);
      applyTarget(snap, target);
      st.selTries = (st.selTries || 0) + 1;
      st.selAt = t; lastAct = t;
      stt(describeTarget(snap, target, src) + ' · đang điền…');
      if (st.selTries > 15) { st.stuck = true; stt('⚠️ không điền được đáp án (trang chặn?) — bấm tay giúp mình'); }
      return;
    }

    // Chờ framework ghi nhận rồi mới sang câu tiếp
    if (t - st.selAt >= Math.max(350, cfg.delay)) {
      if (src === 'guess') stt(describeTarget(snap, target, src));
      goNext(t);
    }
  }

  function stepEssay(es) {
    const key = 'es|' + es.qno + '|' + norm(es.q);
    if (st.key !== key) st = { key, fills: 0, selAt: 0, saved: 0, nextTries: 0, nextAt: 0 };
    const rec = findRec(es.q);
    let text = rec && rec.correct && rec.correct.indexOf(ES_TAG) === 0 ? rec.correct.slice(ES_TAG.length).trim() : '';
    let fromAi = false, manualAi = false;
    if (!text) {
      const cached = aiCache[key];
      if (cfg.unk === 'ai' && cfg.run) {
        if (!cached) {
          stt('đang hỏi Gemini câu tự luận…');
          askGemini(key, `Trả lời ngắn gọn, đúng trọng tâm bằng tiếng Việt cho câu tự luận sau:\n\n${es.qText}`, es.qImgUrls || [], 'text', false);
          return;
        }
        if (cached.status === 'loading') { stt('đang hỏi Gemini câu tự luận…'); return; }
        if (cached.status === 'err') { stt('⚠️ ' + cached.err); return; }
        if (cached.status === 'done' && cached.text) { text = cached.text; fromAi = true; }
      } else if (cached && cached.status === 'loading') {
        stt('đang hỏi Gemini câu tự luận…'); return;
      } else if (cached && cached.status === 'err') {
        stt('⚠️ ' + cached.err); return;
      } else if (cached && cached.status === 'done' && cached.text) {
        text = cached.text; fromAi = true; manualAi = !!cached.manual;
      }
    }
    if (!text) { stt('câu tự luận mới — tự nhập rồi bấm Lưu bài'); return; }
    if ((!cfg.run && !manualAi) || !cfg.sel) {
      es.ed.style.outline = '3px solid #10B981';
      stt(fromAi ? 'Gemini đã gợi ý tự luận (bật Tự chọn để tự điền)' : 'đã nhớ đáp án tự luận');
      return;
    }
    const t = now();
    if (!st.fills) {
      if (!manualAi && !gapOk()) return;
      setEssay(es, text);
      st.fills = 1; st.selAt = t; lastAct = t;
      stt(fromAi ? 'Gemini đã điền tự luận' : 'đã điền đáp án tự luận');
      return;
    }
    if (manualAi && !cfg.run) return;
    const saveBtn = document.getElementById('bt-nopbai');
    if (saveBtn && btnEnabled(saveBtn) && !st.saved && t - st.selAt >= Math.max(400, cfg.delay) && gapOk()) {
      tap(saveBtn);
      st.saved = 1; st.selAt = t; lastAct = t;
      stt('đã bấm Lưu bài');
      return;
    }
    if (st.saved && t - st.selAt >= Math.max(400, cfg.delay)) goNext(t);
  }

  // ---------- Vòng lặp chính ----------
  function tick() {
    if (batchBusy) return;
    if (!onRoomUrl()) { lastSnap = null; stt('chờ vào phòng làm bài…'); return; }
    if (isReviewMode()) {
      const snap = snapshot();
      if (snap) tryLearnReview(snap);
      else stt('đang ở màn kết quả / xem bài');
      return;
    }
    const es = essayCommon();
    if (es) return stepEssay(es);
    const snap = snapshot();
    if (snap) return stepTake(snap);
    stt('đang chờ câu hỏi hiển thị…');
  }

  const FAST = COARSE ? 100 : 50;
  function loop() {
    try { if (!document.hidden) tick(); } catch (e) { console.error('VS Helper tick lỗi:', e); }
    setTimeout(loop, document.hidden ? 1500 : (onRoomUrl() && cfg.run ? (cfg.delay <= 150 ? FAST : 150) : 600));
  }
  loop();

  console.log('✅ VietSchool Helper v1.4 (ép responseSchema + đúng/sai 4 ý + nhập số) sẵn sàng.');
})();
