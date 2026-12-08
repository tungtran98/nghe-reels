// Nghe Reels: offline player for the audio track of imported reels.
// Media files are stored in IndexedDB on the device; nothing is uploaded.
// Small per-reel state (position, listened flag), the last reel and listening stats live in localStorage.
"use strict";

const DB_NAME = "nghe-reels";
const DB_VERSION = 1;
const STORE = "reels";
const SETTINGS_KEY = "nghe-reels:settings";
const PROGRESS_KEY = "nghe-reels:progress";
const LAST_KEY = "nghe-reels:last";
const STATS_KEY = "nghe-reels:stats";
const DEFAULT_SETTINGS = {
  mode: "all",
  speed: 0.75,
  repeats: 1,
  normalFirst: false,
  gap: 0,
  filterSeries: "",
  filterStatus: "",
};
// Resume only when the saved position is past the first seconds and before the last seconds.
const RESUME_MARGIN = 3;
// A day counts toward the streak after this many seconds of listening.
const STREAK_MIN_SECONDS = 60;

const $ = (sel) => document.querySelector(sel);
const audio = $("#player");

let db;
let items = [];
let settings = { ...DEFAULT_SETTINGS, ...loadJson(SETTINGS_KEY, {}) };
let progress = loadJson(PROGRESS_KEY, {}); // { [id]: { pos, done } }
let stats = loadJson(STATS_KEY, { days: {} }); // { days: { "YYYY-MM-DD": { s: seconds, r: [finished ids] } } }
let searchText = "";
let expandedId = null;
let selectedDay = null;

// Playback state. `id` is the current reel; `inGap` means the silent pause clip is playing.
// `pendingSeek` is applied once the new source has metadata (iOS ignores seeks before that).
const state = { id: null, pass: 1, url: null, inGap: false, afterGap: null, sleepAt: 0, pendingSeek: null };

// ---------- local storage ----------

function loadJson(key, fallback) {
  try {
    const value = JSON.parse(localStorage.getItem(key) || "null");
    return value && typeof value === "object" ? value : fallback;
  } catch {
    return fallback;
  }
}

function saveJson(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage full or blocked: keep working in memory */
  }
}

const saveSettings = () => saveJson(SETTINGS_KEY, settings);

// ---------- IndexedDB ----------

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: "id" });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function run(mode, fn) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const req = fn(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(req ? req.result : undefined);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

const dbAll = () => run("readonly", (s) => s.getAll());
const dbPut = (item) => run("readwrite", (s) => s.put(item));
const dbDelete = (id) => run("readwrite", (s) => s.delete(id));
const dbPutMany = (list) =>
  run("readwrite", (s) => {
    list.forEach((i) => s.put(i));
    return null;
  });

// ---------- helpers ----------

const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const baseName = (name) => name.replace(/\.[^.]+$/, "");
const rateLabel = (r) => `${String(r).replace(".", ",")}x`;

function fmtTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return "0:00";
  const s = Math.floor(sec);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function fmtMinutes(sec) {
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} phút`;
  return `${Math.floor(min / 60)} giờ ${min % 60} phút`;
}

// Lowercase, no diacritics: "Thử Thách" and "thu thach" compare equal.
const fold = (s) =>
  s.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/đ/g, "d").replace(/Đ/g, "d").toLowerCase();

function dayKey(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function setStatus(text) {
  $("#status").textContent = text || "";
}

const indexOf = (id) => items.findIndex((i) => i.id === id);
const current = () => items[indexOf(state.id)];

function mediaDuration(file) {
  return new Promise((resolve) => {
    const probe = document.createElement("audio");
    const url = URL.createObjectURL(file);
    let done = false;
    const finish = (d) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      probe.removeAttribute("src");
      URL.revokeObjectURL(url);
      resolve(Number.isFinite(d) ? d : null);
    };
    const timer = setTimeout(() => finish(null), 15000);
    probe.preload = "metadata";
    probe.onloadedmetadata = () => finish(probe.duration);
    probe.onerror = () => finish(null);
    probe.src = url;
  });
}

// Silent WAV clip used as the pause between passes. Playing silence keeps the iOS audio
// session alive while the screen is locked; a JS timer could be suspended there.
const silenceUrls = new Map();
function silenceUrl(seconds) {
  if (silenceUrls.has(seconds)) return silenceUrls.get(seconds);
  const rate = 8000;
  const bytes = rate * seconds * 2;
  const buf = new ArrayBuffer(44 + bytes);
  const v = new DataView(buf);
  const ascii = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  ascii(0, "RIFF");
  v.setUint32(4, 36 + bytes, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  ascii(36, "data");
  v.setUint32(40, bytes, true);
  const url = URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
  silenceUrls.set(seconds, url);
  return url;
}

// ---------- per-reel progress ----------

const getProgress = (id) => progress[id] || { pos: 0, done: 0 };

function setProgress(id, patch) {
  progress[id] = { ...getProgress(id), ...patch };
  saveJson(PROGRESS_KEY, progress);
}

let lastSavedPos = -1;
function savePosition(force = false) {
  if (!state.id || state.inGap || !audio.src) return;
  const t = audio.currentTime;
  if (!Number.isFinite(t) || (!force && Math.abs(t - lastSavedPos) < 3)) return;
  lastSavedPos = t;
  setProgress(state.id, { pos: t });
}

function resumePosition(item) {
  const pos = getProgress(item.id).pos || 0;
  const dur = item.duration || Infinity;
  return pos > RESUME_MARGIN && pos < dur - RESUME_MARGIN ? pos : 0;
}

function toggleDone(id) {
  const done = getProgress(id).done ? 0 : Date.now();
  setProgress(id, { done, pos: 0 });
  render();
}

// ---------- listening stats ----------

function dayRecord(key) {
  if (!stats.days[key]) stats.days[key] = { s: 0, r: [] };
  return stats.days[key];
}

let unsavedSeconds = 0;
function addListening(seconds) {
  dayRecord(dayKey()).s += seconds;
  unsavedSeconds += seconds;
  if (unsavedSeconds >= 10) saveStats();
}

function saveStats() {
  unsavedSeconds = 0;
  saveJson(STATS_KEY, stats);
  renderStats();
}

function countFinished(id) {
  const rec = dayRecord(dayKey());
  if (!rec.r.includes(id)) rec.r.push(id);
  saveStats();
}

function streakDays() {
  const d = new Date();
  const secondsOn = (day) => (stats.days[dayKey(day)] || { s: 0 }).s;
  // Today still counts as "in progress": the streak survives until today ends.
  if (secondsOn(d) < STREAK_MIN_SECONDS) d.setDate(d.getDate() - 1);
  let n = 0;
  while (secondsOn(d) >= STREAK_MIN_SECONDS) {
    n++;
    d.setDate(d.getDate() - 1);
  }
  return n;
}

// Media-time based: robust when iOS delivers timeupdate sparsely with the screen locked.
const tracker = { id: null, t: null };
function trackListening() {
  if (state.inGap || audio.paused) return;
  const t = audio.currentTime;
  if (tracker.id === state.id && tracker.t !== null) {
    const d = t - tracker.t;
    if (d > 0 && d < 120) addListening(d / (audio.playbackRate || 1));
  }
  tracker.id = state.id;
  tracker.t = t;
}

// ---------- series, search and filters ----------

// Series of the "Tiếng anh 60 phút" reels, matched on the folded name. First match wins.
const SERIES = [
  ["Tiếng Anh ngành Nail", /\bnail\b/],
  ["Phát âm IPA", /\bipa\b|phien am quoc te/],
  ["1000 câu giao tiếp (các tập)", /1000 cau (giao tiep|tieng anh)|\btap ?\d+/],
  ["Thử thách 5 câu mỗi ngày", /thu thach|5 cau .*moi ngay|moi ngay.*5 cau/],
  ["Từ vựng mỗi ngày (1500 từ)", /1500|tu vung ngay|\bngay \d+/],
  ["600 câu giao tiếp", /\b600 cau/],
  ["525 câu siêu ngắn", /\b525\b/],
  ["100 cấu trúc câu", /100 cau truc/],
  ["Tập nói tiếng Anh", /tap noi|\bbai \d+\b|hoc noi tieng anh/],
  ["Sân bay", /san bay/],
  ["Cụm động từ", /cum dong tu|phrasal/],
  ["Câu giao tiếp lẻ", /\bcau\b(?! truc)/],
  ["Phát âm", /phat am/],
  ["Từ vựng theo chủ đề", /tu vung/],
];
const OTHER_SERIES = "Khác";

const seriesCache = new Map();
function seriesOf(item) {
  if (!seriesCache.has(item.name)) {
    const f = fold(item.name);
    const hit = SERIES.find(([, re]) => re.test(f));
    seriesCache.set(item.name, hit ? hit[0] : OTHER_SERIES);
  }
  return seriesCache.get(item.name);
}

function statusOf(item) {
  const p = getProgress(item.id);
  if (p.done) return "done";
  return resumePosition(item) ? "partial" : "new";
}

const filtering = () => Boolean(searchText.trim() || settings.filterSeries || settings.filterStatus);

// The visible list is also the play queue. The reel that is playing stays in it even when it
// stops matching the status filter (it becomes "listened" while it plays).
function visibleItems() {
  const q = fold(searchText.trim());
  return items.filter((it) => {
    if (q && !fold(it.name).includes(q)) return false;
    if (settings.filterSeries && seriesOf(it) !== settings.filterSeries) return false;
    if (settings.filterStatus && it.id !== state.id && statusOf(it) !== settings.filterStatus) return false;
    return true;
  });
}

function nextVisible() {
  const at = indexOf(state.id);
  return visibleItems().find((it) => indexOf(it.id) > at);
}

// ---------- playback ----------

function rateFor(pass) {
  return settings.normalFirst && settings.repeats > 1 && pass === 1 ? 1 : settings.speed;
}

function applyRate() {
  const rate = state.inGap ? 1 : rateFor(state.pass);
  audio.defaultPlaybackRate = rate;
  audio.playbackRate = rate;
}

// Points the player at a reel without starting it. Returns the start position.
function loadReel(item, pass, start) {
  if (state.id && state.id !== item.id) savePosition(true);
  state.inGap = false;
  state.afterGap = null;
  if (state.id !== item.id || !state.url) {
    const old = state.url;
    state.url = URL.createObjectURL(item.blob);
    if (old) URL.revokeObjectURL(old);
  }
  state.id = item.id;
  state.pass = pass;
  tracker.t = null;
  lastSavedPos = start;
  saveJson(LAST_KEY, { id: item.id, pass });
  if (audio.src !== state.url) {
    state.pendingSeek = start;
    audio.src = state.url;
  }
  audio.preservesPitch = true;
  audio.webkitPreservesPitch = true;
  applyRate();
  try {
    audio.currentTime = start;
  } catch {
    /* metadata not loaded yet: pendingSeek applies it on loadedmetadata */
  }
  return start;
}

// `resume` continues a half-listened reel; repeats of the same reel always start at 0.
async function playReel(id, pass = 1, resume = false) {
  const item = items[indexOf(id)];
  if (!item) return;
  const start = loadReel(item, pass, resume ? resumePosition(item) : 0);
  await startAudio();
  if (start && !audio.paused) setStatus(`Phát tiếp từ ${fmtTime(start)}.`);
  updateMediaSession();
  render();
}

async function startAudio() {
  try {
    await audio.play();
    if (!state.inGap) setStatus("");
  } catch {
    setStatus("Bấm ▶ để phát.");
  }
}

function playGap(then) {
  state.inGap = true;
  state.afterGap = then;
  state.pendingSeek = null;
  audio.src = silenceUrl(settings.gap);
  applyRate();
  setStatus(`Nghỉ ${settings.gap} giây…`);
  startAudio();
}

function next(fromEnded = false) {
  const after = nextVisible();
  if (after) return playReel(after.id, 1, true);
  const list = visibleItems();
  if ((settings.mode === "loopAll" || !fromEnded) && list.length) return playReel(list[0].id, 1, true);
  audio.pause();
  setStatus("Đã phát hết danh sách.");
  render();
}

function prev() {
  if (audio.currentTime > 3 && !state.inGap) {
    audio.currentTime = 0;
    return;
  }
  const at = indexOf(state.id);
  const list = visibleItems();
  const before = list.filter((it) => indexOf(it.id) < at);
  const target = before.length ? before[before.length - 1] : list[list.length - 1];
  if (target) playReel(target.id, 1, true);
}

function afterPass() {
  const repeats = Math.max(1, Number(settings.repeats));
  if (settings.mode === "one") return playReel(state.id, (state.pass % repeats) + 1);
  if (state.pass < repeats) return playReel(state.id, state.pass + 1);
  return next(true);
}

audio.addEventListener("ended", () => {
  if (sleepDue()) return stopForSleep();
  if (state.inGap) {
    const then = state.afterGap;
    state.inGap = false;
    state.afterGap = null;
    if (then) then();
    return;
  }
  // A pass reached the end: the reel counts as listened and restarts from 0 next time.
  const p = getProgress(state.id);
  setProgress(state.id, { pos: 0, done: p.done || Date.now() });
  countFinished(state.id);
  const isLast = settings.mode === "all" && state.pass >= settings.repeats && !nextVisible();
  if (settings.gap > 0 && !isLast) return playGap(afterPass);
  afterPass();
});

audio.addEventListener("error", () => {
  if (state.inGap || !audio.src) return;
  const item = current();
  setStatus(`Không phát được “${item ? item.name : "file"}”, chuyển reel tiếp.`);
  if (items.length > 1) next(true);
});

audio.addEventListener("loadedmetadata", () => {
  applyRate();
  if (!state.inGap && state.pendingSeek !== null) {
    if (state.pendingSeek > 0) audio.currentTime = state.pendingSeek;
    state.pendingSeek = null;
  }
});
audio.addEventListener("seeking", () => {
  tracker.t = null;
});
audio.addEventListener("play", () => {
  applyRate();
  setMediaState("playing");
  renderPlayButton();
});
audio.addEventListener("pause", () => {
  savePosition(true);
  saveStats();
  setMediaState("paused");
  renderPlayButton();
});

audio.addEventListener("timeupdate", () => {
  if (sleepDue()) return stopForSleep();
  if (state.inGap) return;
  trackListening();
  savePosition();
  renderTime(audio.currentTime, audio.duration);
  const dur = audio.duration;
  if (Number.isFinite(dur) && dur > 0 && "mediaSession" in navigator && navigator.mediaSession.setPositionState) {
    try {
      navigator.mediaSession.setPositionState({
        duration: dur,
        playbackRate: audio.playbackRate,
        position: Math.min(audio.currentTime, dur),
      });
    } catch {
      /* some iOS versions reject position updates mid-load */
    }
  }
  renderSleep();
});

function togglePlay() {
  if (!state.id) {
    const first = visibleItems()[0];
    if (first) playReel(first.id, 1, true);
    return;
  }
  if (audio.paused) startAudio();
  else audio.pause();
}

// ---------- sleep timer ----------

function sleepDue() {
  return state.sleepAt > 0 && Date.now() >= state.sleepAt;
}

function stopForSleep() {
  state.sleepAt = 0;
  audio.pause();
  $("#set-sleep").value = "0";
  setStatus("Đã tắt theo hẹn giờ.");
}

function renderSleep() {
  if (!state.sleepAt) return;
  const min = Math.max(1, Math.ceil((state.sleepAt - Date.now()) / 60000));
  if (!state.inGap) setStatus(`Tự tắt sau ${min} phút.`);
}

// ---------- lock screen and headphone controls ----------

function setMediaState(s) {
  if ("mediaSession" in navigator) navigator.mediaSession.playbackState = s;
}

function passLabel() {
  if (settings.mode === "one") return `Lặp 1 reel · lần ${state.pass} · ${rateLabel(rateFor(state.pass))}`;
  return `Lần ${state.pass}/${settings.repeats} · ${rateLabel(rateFor(state.pass))}`;
}

function updateMediaSession() {
  if (!("mediaSession" in navigator) || typeof MediaMetadata === "undefined") return;
  const item = current();
  if (!item) return;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: item.name,
    artist: "Nghe Reels",
    album: passLabel(),
    artwork: [{ src: "icons/icon-512.png", sizes: "512x512", type: "image/png" }],
  });
}

function setupMediaSession() {
  if (!("mediaSession" in navigator)) return;
  const handlers = {
    play: () => (state.id ? startAudio() : togglePlay()),
    pause: () => audio.pause(),
    previoustrack: () => prev(),
    nexttrack: () => next(),
  };
  for (const [action, fn] of Object.entries(handlers)) {
    try {
      navigator.mediaSession.setActionHandler(action, fn);
    } catch {
      /* action not supported on this browser */
    }
  }
}

// ---------- list management ----------

const MEDIA_EXT = /\.(m4a|mp3|aac|wav|caf|aif|aiff|flac|ogg|opus|mp4|m4v|mov|3gp|webm)$/i;
const isMedia = (file) => /^(audio|video)\//.test(file.type) || MEDIA_EXT.test(file.name);

async function addFiles(picked) {
  const files = picked.filter(isMedia);
  const skipped = picked.length - files.length;
  if (!files.length) {
    if (skipped) setStatus(`Bỏ qua ${skipped} file không phải âm thanh hoặc video.`);
    return;
  }
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  let order = items.reduce((m, i) => Math.max(m, i.order), 0);
  let added = 0;
  for (const file of files) {
    setStatus(`Đang thêm ${added + 1}/${files.length}…`);
    const blob = file.slice(0, file.size, file.type);
    const item = {
      id: newId(),
      name: baseName(file.name),
      type: file.type,
      blob,
      duration: await mediaDuration(blob),
      order: ++order,
      addedAt: Date.now(),
    };
    try {
      await dbPut(item);
      items.push(item);
      added++;
    } catch {
      setStatus("Không lưu được: bộ nhớ của app có thể đã đầy.");
      break;
    }
  }
  render();
  if (added) setStatus(`Đã thêm ${added} reel.` + (skipped ? ` Bỏ qua ${skipped} file không phải âm thanh hoặc video.` : ""));
}

async function removeItem(id) {
  const item = items[indexOf(id)];
  if (!item || !confirm(`Xoá “${item.name}” khỏi danh sách?`)) return;
  if (state.id === id) {
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
    if (state.url) URL.revokeObjectURL(state.url);
    state.id = null;
    state.url = null;
    localStorage.removeItem(LAST_KEY);
  }
  await dbDelete(id);
  items.splice(indexOf(id), 1);
  delete progress[id];
  saveJson(PROGRESS_KEY, progress);
  render();
}

async function renameItem(id) {
  const item = items[indexOf(id)];
  if (!item) return;
  const name = prompt("Tên mới", item.name);
  if (!name || !name.trim()) return;
  item.name = name.trim();
  await dbPut(item);
  if (state.id === id) updateMediaSession();
  render();
}

async function moveItem(id, delta) {
  const a = indexOf(id);
  const b = a + delta;
  if (a < 0 || b < 0 || b >= items.length) return;
  [items[a].order, items[b].order] = [items[b].order, items[a].order];
  [items[a], items[b]] = [items[b], items[a]];
  await dbPutMany([items[a], items[b]]);
  render();
}

// ---------- rendering ----------

function renderPlayButton() {
  const btn = $("#btn-play");
  const playing = !audio.paused;
  btn.textContent = playing ? "⏸" : "▶";
  btn.setAttribute("aria-label", playing ? "Tạm dừng" : "Phát");
}

function renderTime(cur, dur) {
  $("#t-cur").textContent = fmtTime(cur);
  $("#t-dur").textContent = fmtTime(dur);
  if (Number.isFinite(dur) && dur > 0) $("#seek").value = Math.round((cur / dur) * 1000);
}

function renderSeriesOptions() {
  const select = $("#filter-series");
  const counts = new Map();
  items.forEach((it) => counts.set(seriesOf(it), (counts.get(seriesOf(it)) || 0) + 1));
  const names = [...SERIES.map(([n]) => n), OTHER_SERIES].filter((n) => counts.has(n));
  if (settings.filterSeries && !counts.has(settings.filterSeries)) {
    settings.filterSeries = "";
    saveSettings();
  }
  const all = document.createElement("option");
  all.value = "";
  all.textContent = "Tất cả loạt bài";
  select.replaceChildren(
    all,
    ...names.map((n) => {
      const o = document.createElement("option");
      o.value = n;
      o.textContent = `${n} (${counts.get(n)})`;
      return o;
    })
  );
  select.value = settings.filterSeries;
}

function itemNote(it) {
  const parts = [];
  if (it.duration) parts.push(fmtTime(it.duration));
  const p = getProgress(it.id);
  if (p.done) parts.push("✓ đã nghe");
  else if (resumePosition(it)) parts.push(`nghe dở ${fmtTime(p.pos)}`);
  return parts.join(" · ");
}

function actionButton(act, label, text, extra = {}) {
  const b = document.createElement("button");
  b.dataset.act = act;
  b.setAttribute("aria-label", label);
  b.textContent = text;
  for (const [k, v] of Object.entries(extra)) b.setAttribute(k, v);
  return b;
}

function render() {
  const item = current();
  $("#now-title").textContent = item ? item.name : "Chưa chọn reel";
  $("#now-meta").textContent = item ? passLabel() : " ";
  $("#empty").hidden = items.length > 0;
  $("#filters").hidden = items.length === 0;
  renderSeriesOptions();

  const visible = visibleItems();
  $("#count").textContent = !items.length ? "" : filtering() ? `(${visible.length}/${items.length})` : `(${items.length})`;
  $("#no-match").hidden = !items.length || visible.length > 0;
  const canMove = !filtering();

  $("#list").replaceChildren(
    ...visible.map((it) => {
      const done = Boolean(getProgress(it.id).done);
      const li = document.createElement("li");
      li.className = "item" + (it.id === state.id ? " active" : "") + (done ? " done" : "");
      li.dataset.id = it.id;

      const main = document.createElement("button");
      main.className = "item-main";
      main.dataset.act = "play";
      const name = document.createElement("span");
      name.className = "item-name";
      name.textContent = `${indexOf(it.id) + 1}. ${it.name}`;
      const note = document.createElement("span");
      note.className = "item-dur";
      note.textContent = itemNote(it);
      main.append(name, note);

      const actions = document.createElement("div");
      actions.className = "item-actions";
      actions.append(
        actionButton("done", `${done ? "Bỏ đánh dấu đã nghe" : "Đánh dấu đã nghe"} ${it.name}`, "✓", {
          "aria-pressed": String(done),
          class: done ? "on" : "",
        }),
        actionButton("more", `Thao tác khác ${it.name}`, "⋯", { "aria-expanded": String(expandedId === it.id) })
      );
      li.append(main, actions);

      if (expandedId === it.id) {
        const more = document.createElement("div");
        more.className = "item-more";
        if (canMove) {
          more.append(actionButton("up", `Đưa lên ${it.name}`, "▲"), actionButton("down", `Đưa xuống ${it.name}`, "▼"));
        }
        more.append(actionButton("rename", `Đổi tên ${it.name}`, "✎"), actionButton("delete", `Xoá ${it.name}`, "✕"));
        li.append(more);
      }
      return li;
    })
  );
  renderPlayButton();
  renderStats();
}

const WEEKDAYS = ["CN", "T2", "T3", "T4", "T5", "T6", "T7"];
const WEEKDAY_NAMES = ["Chủ nhật", "Thứ hai", "Thứ ba", "Thứ tư", "Thứ năm", "Thứ sáu", "Thứ bảy"];

function renderStats() {
  const today = stats.days[dayKey()] || { s: 0, r: [] };
  $("#st-today").textContent = String(Math.floor(today.s / 60));
  $("#st-streak").textContent = String(streakDays());
  const doneCount = items.filter((it) => getProgress(it.id).done).length;
  $("#st-done").textContent = `${doneCount}/${items.length}`;

  // Last 7 days, oldest first. Scale has a 10-minute floor so one short day is not a full bar.
  const days = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const rec = stats.days[dayKey(d)] || { s: 0, r: [] };
    days.push({ d, key: dayKey(d), s: rec.s, r: rec.r.length, today: i === 0 });
  }
  const max = Math.max(600, ...days.map((x) => x.s));
  $("#st-week").replaceChildren(
    ...days.map((x) => {
      const b = document.createElement("button");
      b.className = "day" + (x.key === selectedDay ? " selected" : "");
      b.dataset.day = x.key;
      const label = `${WEEKDAY_NAMES[x.d.getDay()]} ${x.d.getDate()}/${x.d.getMonth() + 1}: ${fmtMinutes(x.s)}, nghe xong ${x.r} reel`;
      b.setAttribute("aria-label", label);
      b.title = label;
      const track = document.createElement("span");
      track.className = "day-track";
      const bar = document.createElement("span");
      bar.className = "day-bar";
      bar.style.height = x.s > 0 ? `${Math.max(4, Math.round((x.s / max) * 100))}%` : "0";
      track.append(bar);
      const lbl = document.createElement("span");
      lbl.className = "day-label";
      lbl.textContent = x.today ? "Nay" : WEEKDAYS[x.d.getDay()];
      b.append(track, lbl);
      return b;
    })
  );

  const week = days.reduce((sum, x) => sum + x.s, 0);
  const total = Object.values(stats.days).reduce((sum, x) => sum + x.s, 0);
  const picked = days.find((x) => x.key === selectedDay);
  $("#st-note").textContent = picked
    ? `${WEEKDAY_NAMES[picked.d.getDay()]} ${picked.d.getDate()}/${picked.d.getMonth() + 1}: ${fmtMinutes(picked.s)}, nghe xong ${picked.r} reel.`
    : `7 ngày qua: ${fmtMinutes(week)} · Tổng cộng: ${fmtMinutes(total)}. Chạm vào cột để xem từng ngày.`;
}

function bindSettings() {
  const bind = (sel, key, parse) => {
    const el = $(sel);
    el.value = String(settings[key]);
    el.addEventListener("change", () => {
      settings[key] = parse(el.value);
      saveSettings();
      applyRate();
      updateMediaSession();
      render();
    });
  };
  bind("#set-mode", "mode", String);
  bind("#set-speed", "speed", Number);
  bind("#set-repeats", "repeats", Number);
  bind("#set-gap", "gap", Number);
  bind("#filter-status", "filterStatus", String);
  bind("#filter-series", "filterSeries", String);

  const normalFirst = $("#set-normal-first");
  normalFirst.checked = settings.normalFirst;
  normalFirst.addEventListener("change", () => {
    settings.normalFirst = normalFirst.checked;
    saveSettings();
    applyRate();
    render();
  });

  $("#set-sleep").addEventListener("change", (e) => {
    const min = Number(e.target.value);
    state.sleepAt = min ? Date.now() + min * 60000 : 0;
    setStatus(min ? `Tự tắt sau ${min} phút.` : "Đã bỏ hẹn giờ.");
  });
}

function bindUi() {
  $("#file-input").addEventListener("change", async (e) => {
    await addFiles([...e.target.files]);
    e.target.value = "";
  });
  $("#btn-play").addEventListener("click", togglePlay);
  $("#btn-next").addEventListener("click", () => next());
  $("#btn-prev").addEventListener("click", prev);
  $("#btn-back").addEventListener("click", () => {
    if (!state.inGap) audio.currentTime = Math.max(0, audio.currentTime - 5);
  });
  $("#seek").addEventListener("input", (e) => {
    const dur = audio.duration;
    if (!state.inGap && Number.isFinite(dur)) audio.currentTime = (Number(e.target.value) / 1000) * dur;
  });
  $("#search").addEventListener("input", (e) => {
    searchText = e.target.value;
    render();
  });
  $("#list").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-act]");
    if (!btn) return;
    const id = btn.closest("li").dataset.id;
    const act = btn.dataset.act;
    if (act === "play") playReel(id, 1, true);
    else if (act === "done") toggleDone(id);
    else if (act === "more") {
      expandedId = expandedId === id ? null : id;
      render();
    } else if (act === "up") moveItem(id, -1);
    else if (act === "down") moveItem(id, 1);
    else if (act === "rename") renameItem(id);
    else if (act === "delete") removeItem(id);
  });
  $("#st-week").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-day]");
    if (!btn) return;
    selectedDay = selectedDay === btn.dataset.day ? null : btn.dataset.day;
    renderStats();
  });
  // iOS may kill a backgrounded app without further events: persist on the way out.
  const flush = () => {
    savePosition(true);
    saveStats();
  };
  window.addEventListener("pagehide", flush);
  document.addEventListener("visibilitychange", () => document.visibilityState === "hidden" && flush());
}

// Shows the reel that was playing last time, at its saved position, ready for ▶.
function restoreLast() {
  const last = loadJson(LAST_KEY, null);
  const item = last && items[indexOf(last.id)];
  if (!item) return;
  const pass = last.pass >= 1 && last.pass <= settings.repeats ? last.pass : 1;
  const start = loadReel(item, pass, resumePosition(item));
  renderTime(start, item.duration);
  updateMediaSession();
  if (start) setStatus(`Bấm ▶ để nghe tiếp từ ${fmtTime(start)}.`);
}

async function init() {
  bindSettings();
  bindUi();
  setupMediaSession();
  const standalone = window.navigator.standalone || matchMedia("(display-mode: standalone)").matches;
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent);
  $("#install-hint").hidden = !ios || standalone;
  try {
    db = await openDb();
    items = (await dbAll()).sort((a, b) => a.order - b.order);
    restoreLast();
  } catch {
    setStatus("Trình duyệt không cho lưu dữ liệu. Thử mở bằng Safari, không dùng chế độ riêng tư.");
  }
  render();
  if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost")) {
    // Reload once when a new version takes over, so updates show without reopening the app twice.
    const hadController = Boolean(navigator.serviceWorker.controller);
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (hadController && audio.paused) location.reload();
    });
    navigator.serviceWorker.register("sw.js").catch(() => {});
  }
}

init();
