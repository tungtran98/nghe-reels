// Nghe Reels: offline player for the audio track of imported reels.
// Media files are stored in IndexedDB on the device; nothing is uploaded.
"use strict";

const DB_NAME = "nghe-reels";
const DB_VERSION = 1;
const STORE = "reels";
const SETTINGS_KEY = "nghe-reels:settings";
const DEFAULT_SETTINGS = { mode: "all", speed: 0.75, repeats: 1, normalFirst: false, gap: 0 };

const $ = (sel) => document.querySelector(sel);
const audio = $("#player");

let db;
let items = [];
let settings = loadSettings();

// Playback state. `id` is the current reel; `inGap` means the silent pause clip is playing.
const state = { id: null, pass: 1, url: null, inGap: false, afterGap: null, sleepAt: 0 };

// ---------- settings ----------

function loadSettings() {
  try {
    return { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}") };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveSettings() {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
}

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

// ---------- playback ----------

function rateFor(pass) {
  return settings.normalFirst && settings.repeats > 1 && pass === 1 ? 1 : settings.speed;
}

function applyRate() {
  const rate = state.inGap ? 1 : rateFor(state.pass);
  audio.defaultPlaybackRate = rate;
  audio.playbackRate = rate;
}

async function playReel(id, pass = 1) {
  const item = items[indexOf(id)];
  if (!item) return;
  state.inGap = false;
  state.afterGap = null;
  if (state.id !== id || !state.url) {
    const old = state.url;
    state.url = URL.createObjectURL(item.blob);
    if (old) URL.revokeObjectURL(old);
  }
  state.id = id;
  state.pass = pass;
  if (audio.src !== state.url) audio.src = state.url;
  audio.preservesPitch = true;
  audio.webkitPreservesPitch = true;
  applyRate();
  try {
    audio.currentTime = 0;
  } catch {
    /* metadata not loaded yet: playback starts at 0 anyway */
  }
  await startAudio();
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
  audio.src = silenceUrl(settings.gap);
  applyRate();
  setStatus(`Nghỉ ${settings.gap} giây…`);
  startAudio();
}

function next(fromEnded = false) {
  const idx = indexOf(state.id);
  if (idx + 1 < items.length) return playReel(items[idx + 1].id);
  if ((settings.mode === "loopAll" || !fromEnded) && items.length) return playReel(items[0].id);
  audio.pause();
  setStatus("Đã phát hết danh sách.");
  render();
}

function prev() {
  if (audio.currentTime > 3 && !state.inGap) {
    audio.currentTime = 0;
    return;
  }
  const idx = indexOf(state.id);
  const target = idx > 0 ? items[idx - 1] : items[items.length - 1];
  if (target) playReel(target.id);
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
  const isLast =
    settings.mode === "all" &&
    state.pass >= settings.repeats &&
    indexOf(state.id) === items.length - 1;
  if (settings.gap > 0 && !isLast) return playGap(afterPass);
  afterPass();
});

audio.addEventListener("error", () => {
  if (state.inGap || !audio.src) return;
  const item = current();
  setStatus(`Không phát được “${item ? item.name : "file"}”, chuyển reel tiếp.`);
  if (items.length > 1) next(true);
});

audio.addEventListener("loadedmetadata", applyRate);
audio.addEventListener("play", () => {
  applyRate();
  setMediaState("playing");
  renderPlayButton();
});
audio.addEventListener("pause", () => {
  setMediaState("paused");
  renderPlayButton();
});

audio.addEventListener("timeupdate", () => {
  if (sleepDue()) return stopForSleep();
  if (state.inGap) return;
  const dur = audio.duration;
  $("#t-cur").textContent = fmtTime(audio.currentTime);
  $("#t-dur").textContent = fmtTime(dur);
  if (Number.isFinite(dur) && dur > 0) {
    $("#seek").value = Math.round((audio.currentTime / dur) * 1000);
    if ("mediaSession" in navigator && navigator.mediaSession.setPositionState) {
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
  }
  renderSleep();
});

function togglePlay() {
  if (!state.id) {
    if (items.length) playReel(items[0].id);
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
    play: () => startAudio(),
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
  }
  await dbDelete(id);
  items.splice(indexOf(id), 1);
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

function render() {
  const item = current();
  $("#now-title").textContent = item ? item.name : "Chưa chọn reel";
  $("#now-meta").textContent = item ? passLabel() : " ";
  $("#count").textContent = items.length ? `(${items.length})` : "";
  $("#empty").hidden = items.length > 0;

  const list = $("#list");
  list.replaceChildren(
    ...items.map((it, i) => {
      const li = document.createElement("li");
      li.className = "item" + (it.id === state.id ? " active" : "");
      li.dataset.id = it.id;

      const main = document.createElement("button");
      main.className = "item-main";
      main.dataset.act = "play";
      const name = document.createElement("span");
      name.className = "item-name";
      name.textContent = `${i + 1}. ${it.name}`;
      const dur = document.createElement("span");
      dur.className = "item-dur";
      dur.textContent = it.duration ? fmtTime(it.duration) : "";
      main.append(name, dur);

      const actions = document.createElement("div");
      actions.className = "item-actions";
      for (const [act, label, text] of [
        ["up", "Đưa lên", "▲"],
        ["down", "Đưa xuống", "▼"],
        ["rename", "Đổi tên", "✎"],
        ["delete", "Xoá", "✕"],
      ]) {
        const b = document.createElement("button");
        b.dataset.act = act;
        b.setAttribute("aria-label", `${label} ${it.name}`);
        b.textContent = text;
        actions.append(b);
      }
      li.append(main, actions);
      return li;
    })
  );
  renderPlayButton();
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
  $("#list").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-act]");
    if (!btn) return;
    const id = btn.closest("li").dataset.id;
    const act = btn.dataset.act;
    if (act === "play") playReel(id);
    else if (act === "up") moveItem(id, -1);
    else if (act === "down") moveItem(id, 1);
    else if (act === "rename") renameItem(id);
    else if (act === "delete") removeItem(id);
  });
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
