import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getFirestore, collection, doc, setDoc, updateDoc, deleteDoc,
  onSnapshot, serverTimestamp, writeBatch, runTransaction, increment,
  query, where
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

// =========================================================================
// 1. CONFIGURATION, PASSCODES & SCORING CONSTANTS
// =========================================================================
const firebaseConfig = {
  apiKey: "AIzaSyC3HTP2HjCgrUWlIg7gjk4b9ql3omlNNTM",
  authDomain: "youth-parliament-poll.firebaseapp.com",
  projectId: "youth-parliament-poll",
  storageBucket: "youth-parliament-poll.firebasestorage.app",
  messagingSenderId: "309656301445",
  appId: "1:309656301445:web:2c7dbf9d244f243ab01eec",
  measurementId: "G-Z3R6X2TZQK"
};

const ADMIN_PASSCODE = "@Nkit_26";
const JUDGE_PASSCODE = "judge@26"; // Share only with judges
const DEFAULT_SPEECH_DURATION_SEC = 150; // Default 2:30 (configurable in Admin: 2:00 / 2:30 / 3:00)
const WARNING_THRESHOLD_SEC = 30;        // Amber timer cue in the final 30 seconds
const MAX_REASON_CHARS = 400;            // Optional audience comment character cap

const JUDGE_CRITERIA = [
  { key: "content", label: "Content", desc: "Knowledge, research, and relevance" },
  { key: "delivery", label: "Delivery", desc: "Confidence, fluency, and presentation" },
  { key: "communication", label: "Communication", desc: "Clarity, articulation, and engagement" }
];

// =========================================================================
// 2. INITIALIZE FIREBASE & APP STATE
// =========================================================================
const app = initializeApp(firebaseConfig);
const db = getFirestore(app);

let eventConfig = {
  title: "Youth Parliament 2026",
  topic: "Should AI Regulation Be Centralized Globally?",
  topicR1: "Should AI Regulation Be Centralized Globally?",
  topicR2: "Round 2 Finalists Debate Topic",
  activeRound: "r1", // "r1" | "r2"
  speechDurationSec: DEFAULT_SPEECH_DURATION_SEC,
  round2SpeakerIds: [],
  votingOpen: true,
  allowMultiVotes: false,
  autoCloseAtZero: false,
  activeSpeakerId: "",
  completedSpeakerIds: [], // Legacy R1 fallback
  completedR1: [],
  completedR2: [],
  timerState: "idle", // "idle" | "running" | "paused"
  timerEndAtMs: 0,
  timerRemainingSec: DEFAULT_SPEECH_DURATION_SEC
};

// Admin-published Leaderboards (stored together in single doc `config/leaderboard`)
let publishedLeaderboard = {
  r1: { published: false, publishedAtMs: 0, topic: "", totalValidVotes: 0, uniqueJudgeCount: 0, rows: [] },
  r2: { published: false, publishedAtMs: 0, topic: "", totalValidVotes: 0, uniqueJudgeCount: 0, rows: [] }
};
let selectedPublicLbRound = "r1";
let userPickedPublicLbRound = false;

let currentRoute = "vote"; // "vote" | "stage" | "judge" | "admin"
let speakers = [];         // All participants sorted by Serial No.

// Admin-only live state
let adminVotes = [];
let adminJudgeScores = [];
let adminListenersAttached = false;
let adminStandingsRound = "r1";

// Judge-only state (scoring only — no live results access)
let isJudgeUnlocked = false;
let currentJudge = { id: "", name: "" };
let myJudgeScores = [];
let judgeOwnScoresUnsub = null;
let pendingJudgeCriteria = { content: null, delivery: null, communication: null };
let pendingJudgeKey = "";
let isSubmittingJudgeScore = false;

// Audience Check-In & Voting state
let isEditingVoterName = false;
let selectedAudienceScore = null;
let isSubmittingVote = false;
let lastVoteUnlockState = null;
let lastRenderedStageKey = null;

// Admin UI state
let isAdminUnlocked = false;
let selectedQrRole = ""; // "" | "judge" | "stage"
let toastTimer = null;

const expandedSpeakerIds = new Set();

// =========================================================================
// 3. UTILITIES, ROUND HELPERS & STORAGE
// =========================================================================
function $(id) {
  return document.getElementById(id);
}

function onEvent(id, eventName, handler) {
  const el = $(id);
  if (el) el.addEventListener(eventName, handler);
}

function escapeHtml(str = "") {
  return String(str).replace(/[&<>"']/g, (m) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  }[m]));
}

function normalizeText(str = "") {
  return String(str).replace(/\s+/g, " ").trim();
}

function slugify(str = "") {
  return normalizeText(str).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "") || "judge";
}

function naturalCompare(a = "", b = "") {
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: "base" });
}

function getActiveRound() {
  return eventConfig.activeRound === "r2" ? "r2" : "r1";
}

function getRoundLabel(round = getActiveRound()) {
  return round === "r2" ? "Round 2" : "Round 1";
}

function getRoundTopic(round = getActiveRound()) {
  if (round === "r2") {
    return normalizeText(eventConfig.topicR2 || "") || "Round 2 Finalists Debate";
  }
  return normalizeText(eventConfig.topicR1 || eventConfig.topic || "") || "Debate Topic";
}

function getSpeechDurationSec() {
  const val = Number(eventConfig.speechDurationSec);
  return Number.isFinite(val) && val >= 30 ? Math.floor(val) : DEFAULT_SPEECH_DURATION_SEC;
}

function getDocRound(docData, docId = "") {
  if (docData?.round === "r2" || String(docId).startsWith("r2__")) return "r2";
  return "r1";
}

function getRound2Set() {
  return new Set(Array.isArray(eventConfig.round2SpeakerIds) ? eventConfig.round2SpeakerIds : []);
}

function getSpeakersForRound(round = getActiveRound()) {
  if (round === "r2") {
    const r2Set = getRound2Set();
    return speakers.filter((s) => r2Set.has(s.id));
  }
  return speakers;
}

function getCompletedSetForRound(round = getActiveRound()) {
  if (round === "r2") {
    return new Set(Array.isArray(eventConfig.completedR2) ? eventConfig.completedR2 : []);
  }
  if (Array.isArray(eventConfig.completedR1)) {
    return new Set(eventConfig.completedR1);
  }
  return new Set(Array.isArray(eventConfig.completedSpeakerIds) ? eventConfig.completedSpeakerIds : []);
}

function getSpeakerSerial(speaker, fallbackIdx = 0) {
  if (speaker && Number.isFinite(Number(speaker.serialNo)) && Number(speaker.serialNo) > 0) {
    return Number(speaker.serialNo);
  }
  if (speaker && Number.isFinite(Number(speaker.order)) && Number(speaker.order) > 0) {
    return Number(speaker.order);
  }
  return fallbackIdx + 1;
}

function sortSpeakersBySerial(list) {
  return [...list].sort((a, b) => {
    const as = getSpeakerSerial(a, Number.MAX_SAFE_INTEGER - 1);
    const bs = getSpeakerSerial(b, Number.MAX_SAFE_INTEGER - 1);
    return as - bs || naturalCompare(a.name, b.name);
  });
}

function getSpeakerById(speakerId) {
  const idx = speakers.findIndex((s) => s.id === speakerId);
  if (idx < 0) return { speaker: null, serial: null };
  return { speaker: speakers[idx], serial: getSpeakerSerial(speakers[idx], idx) };
}

function parseSpeakerLine(line, fallbackSerial) {
  const trimmed = line.trim();
  if (!trimmed) return null;

  const parts = trimmed.split("|").map((p) => p.trim()).filter((p) => p.length > 0);
  let serialNo = fallbackSerial;
  let name = "";
  let portfolio = "Delegate";

  if (parts.length >= 2 && /^#?\d+$/.test(parts[0])) {
    serialNo = parseInt(parts[0].replace("#", ""), 10);
    name = parts[1];
    portfolio = parts[2] || "Delegate";
  } else {
    const rawName = parts[0] || "";
    portfolio = parts[1] || "Delegate";
    const leadMatch = rawName.match(/^#?(\d+)[\.\)\-\:\s]+(.+)$/);
    if (leadMatch) {
      serialNo = parseInt(leadMatch[1], 10);
      name = leadMatch[2].trim();
    } else {
      name = rawName;
    }
  }

  if (!name) return null;
  if (!Number.isFinite(serialNo) || serialNo < 1) serialNo = fallbackSerial;
  return { serialNo, name, portfolio };
}

function formatTime(sec) {
  const safe = Math.max(0, Math.floor(sec));
  const m = String(Math.floor(safe / 60)).padStart(2, "0");
  const s = String(safe % 60).padStart(2, "0");
  return `${m}:${s}`;
}

function safeStorageGet(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}

function safeStorageSet(key, val) {
  try { localStorage.setItem(key, val); } catch { /* ignore */ }
}

function safeSessionGet(key) {
  try { return sessionStorage.getItem(key); } catch { return null; }
}

function safeSessionSet(key, val) {
  try { sessionStorage.setItem(key, val); } catch { /* ignore */ }
}

function safeSessionRemove(key) {
  try { sessionStorage.removeItem(key); } catch { /* ignore */ }
}

function getSavedVoterName() {
  return normalizeText(safeStorageGet("yp_voter_name") || "");
}

function getDeviceId() {
  let id = safeStorageGet("yp_device_id");
  if (!id) {
    id = (typeof crypto !== "undefined" && crypto.randomUUID)
      ? crypto.randomUUID()
      : `dev_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    safeStorageSet("yp_device_id", id);
  }
  return id;
}

function getVotedMapKey(round = getActiveRound()) {
  return `yp_voted_${round}`;
}

function getVotedSpeakersMap(round = getActiveRound()) {
  try {
    const map = JSON.parse(safeStorageGet(getVotedMapKey(round)) || "{}");
    if (round === "r1" && Object.keys(map).length === 0) {
      const legacy = JSON.parse(safeStorageGet("yp_voted_speakers") || "{}");
      return legacy;
    }
    return map;
  } catch {
    return {};
  }
}

function markSpeakerVotedLocally(round, speakerId, score) {
  const map = getVotedSpeakersMap(round);
  map[speakerId] = score;
  safeStorageSet(getVotedMapKey(round), JSON.stringify(map));
}

function clearLocalVotedSpeakers(round) {
  safeStorageSet(getVotedMapKey(round), "{}");
  if (round === "r1") safeStorageSet("yp_voted_speakers", "{}");
}

function getTimestampMs(item) {
  if (item?.createdAt && typeof item.createdAt.toMillis === "function") {
    return item.createdAt.toMillis();
  }
  return 0;
}

function showConnectionBanner(msg) {
  const banner = $("config-warning");
  if (!banner) return;
  banner.textContent = msg;
  banner.classList.remove("hidden");
}

function hideConnectionBanner() {
  const banner = $("config-warning");
  if (banner) banner.classList.add("hidden");
}

function showToast(msg, isError = false) {
  const toast = $("toast");
  if (!toast) return;
  toast.textContent = msg;
  toast.className = `fixed bottom-5 right-5 z-50 px-4 py-2.5 rounded-lg text-sm font-medium shadow-xl border transition ${
    isError
      ? "bg-rose-950 text-rose-200 border-rose-700"
      : "bg-emerald-950 text-emerald-200 border-emerald-700"
  }`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.add("hidden"), 3200);
}

// =========================================================================
// 4. TIMER, CHIT STATUS & IMMEDIATE VOTING WINDOW LOGIC
// =========================================================================
function getRemainingSeconds() {
  const dur = getSpeechDurationSec();
  if (!eventConfig.activeSpeakerId) return dur;
  if (eventConfig.timerState === "running") {
    return Math.max(0, Math.ceil((Number(eventConfig.timerEndAtMs || 0) - Date.now()) / 1000));
  }
  if (eventConfig.timerState === "paused") {
    return Math.max(0, Math.floor(Number(eventConfig.timerRemainingSec ?? dur)));
  }
  return dur;
}

function isSpeechTimeUp() {
  return Boolean(eventConfig.activeSpeakerId) && eventConfig.timerState === "running" && getRemainingSeconds() === 0;
}

function isVotingCurrentlyUnlocked() {
  if (!eventConfig.votingOpen) return false;
  if (!eventConfig.activeSpeakerId) return false;
  if (eventConfig.timerState === "idle") return false;
  if (eventConfig.autoCloseAtZero && getRemainingSeconds() <= 0) return false;
  return true;
}

function isJudgeScoringActiveFor(speakerId) {
  return Boolean(eventConfig.activeSpeakerId) &&
    speakerId === eventConfig.activeSpeakerId &&
    eventConfig.timerState !== "idle";
}

function getSpeakerStatus(speakerId, round = getActiveRound()) {
  const completed = getCompletedSetForRound(round);
  if (round === getActiveRound() && speakerId === eventConfig.activeSpeakerId) return "live";
  if (completed.has(speakerId)) return "completed";
  return "waiting";
}

function getTimerColorClass(rem, timeUp) {
  if (timeUp) return "text-rose-400";
  if (eventConfig.timerState === "running" && rem <= WARNING_THRESHOLD_SEC) return "text-amber-400";
  if (eventConfig.timerState === "running") return "text-emerald-400";
  return "text-white";
}

function isAnyPublicLeaderboardPublished() {
  return Boolean(
    (publishedLeaderboard.r1?.published && publishedLeaderboard.r1.rows?.length) ||
    (publishedLeaderboard.r2?.published && publishedLeaderboard.r2.rows?.length)
  );
}

// =========================================================================
// 5. HASH ROUTING (NO PUBLIC FOOTER — DIRECT LINKS ONLY)
// =========================================================================
function applyHashRoute() {
  const hash = window.location.hash.replace("#", "").toLowerCase();
  if (["stage", "judge", "admin"].includes(hash)) {
    currentRoute = hash;
  } else {
    currentRoute = "vote";
  }

  ["vote", "stage", "judge", "admin"].forEach((view) => {
    const el = $(`tab-${view}`);
    if (el) el.classList.toggle("hidden", view !== currentRoute);
  });

  const roleBadge = $("role-badge");
  const roleLabels = {
    stage: "Main Screen",
    judge: "Judge Portal",
    admin: "Admin Console"
  };

  if (roleBadge) {
    if (roleLabels[currentRoute]) {
      roleBadge.textContent = roleLabels[currentRoute];
      roleBadge.classList.remove("hidden");
    } else {
      roleBadge.classList.add("hidden");
    }
  }

  renderPublicLeaderboard();
  syncVoterCheckinUI();
  syncAllStageViews(true);
}

window.addEventListener("hashchange", applyHashRoute);

// =========================================================================
// 6. REAL-TIME FIRESTORE LISTENERS (QUOTA-OPTIMIZED)
// =========================================================================
onSnapshot(
  doc(db, "config", "event"),
  (snap) => {
    hideConnectionBanner();
    if (snap.exists()) {
      const incoming = snap.data();
      eventConfig = {
        ...eventConfig,
        ...incoming,
        topicR1: incoming.topicR1 ?? incoming.topic ?? eventConfig.topicR1,
        topicR2: incoming.topicR2 ?? eventConfig.topicR2,
        activeRound: incoming.activeRound === "r2" ? "r2" : "r1",
        speechDurationSec: Number(incoming.speechDurationSec) || DEFAULT_SPEECH_DURATION_SEC
      };
    }
    syncConfigUI();
  },
  (err) => {
    showConnectionBanner(`Firestore error: ${err.message}. Check Firestore Database & Rules.`);
  }
);

// Single-document Public Leaderboard listener (stores both R1 and R2 independently)
onSnapshot(
  doc(db, "config", "leaderboard"),
  (snap) => {
    const emptyLb = { published: false, publishedAtMs: 0, topic: "", totalValidVotes: 0, uniqueJudgeCount: 0, rows: [] };
    if (snap.exists()) {
      const data = snap.data();
      if (data.r1 || data.r2) {
        publishedLeaderboard = {
          r1: { ...emptyLb, ...(data.r1 || {}) },
          r2: { ...emptyLb, ...(data.r2 || {}) }
        };
      } else if (data.published && Array.isArray(data.rows)) {
        publishedLeaderboard = {
          r1: { ...emptyLb, ...data },
          r2: { ...emptyLb }
        };
      } else {
        publishedLeaderboard = { r1: { ...emptyLb }, r2: { ...emptyLb } };
      }
    } else {
      publishedLeaderboard = { r1: { ...emptyLb }, r2: { ...emptyLb } };
    }

    if (!userPickedPublicLbRound) {
      if (publishedLeaderboard.r2.published) selectedPublicLbRound = "r2";
      else if (publishedLeaderboard.r1.published) selectedPublicLbRound = "r1";
    } else {
      if (selectedPublicLbRound === "r2" && !publishedLeaderboard.r2.published && publishedLeaderboard.r1.published) {
        selectedPublicLbRound = "r1";
      } else if (selectedPublicLbRound === "r1" && !publishedLeaderboard.r1.published && publishedLeaderboard.r2.published) {
        selectedPublicLbRound = "r2";
      }
    }

    renderPublicLeaderboard();
    renderAdminLeaderboardControls();
    syncVoterCheckinUI();
    syncConfigUI();
  },
  (err) => {
    console.error("Leaderboard listener error:", err);
  }
);

onSnapshot(
  collection(db, "speakers"),
  (snap) => {
    speakers = sortSpeakersBySerial(snap.docs.map((d) => ({ id: d.id, ...d.data() })));

    renderAudienceRoster();
    syncAllStageViews(true);

    if (isJudgeUnlocked) {
      renderJudgeWorkspace();
    }
    if (isAdminUnlocked) {
      renderAdminSpeakerSelect();
      renderAdminSpeakersList();
      renderRound2FinalistsSelector();
      renderAdminConfidentialResults();
    }
  },
  (err) => {
    console.error("Speakers listener error:", err);
    showConnectionBanner(`Could not load participants: ${err.message}`);
  }
);

function ensureAdminListeners() {
  if (adminListenersAttached) return;
  adminListenersAttached = true;

  onSnapshot(
    collection(db, "votes"),
    (snap) => {
      adminVotes = snap.docs
        .map((d) => ({ id: d.id, ...d.data(), round: getDocRound(d.data(), d.id) }))
        .sort((a, b) => getTimestampMs(b) - getTimestampMs(a));
      renderRound2FinalistsSelector();
      renderAdminConfidentialResults();
      renderModerationTable();
    },
    (err) => showToast(`Could not load votes: ${err.message}`, true)
  );

  onSnapshot(
    collection(db, "judgeScores"),
    (snap) => {
      adminJudgeScores = snap.docs.map((d) => ({ id: d.id, ...d.data(), round: getDocRound(d.data(), d.id) }));
      renderRound2FinalistsSelector();
      renderAdminConfidentialResults();
    },
    (err) => showToast(`Could not load judge scores: ${err.message}`, true)
  );
}

// =========================================================================
// 7. PUBLIC LEADERBOARD RENDERER (MAIN SCREEN & JUDGE ONLY — NOT AUDIENCE)
//    - Hidden from Audience (default route)
//    - Auto-hides whenever a live speaker is active on stage
//    - Round 1: Table of all participants & scores (no podium cards)
//    - Round 2: First Place & Runner Up cards + full table of all R2 finalists
// =========================================================================
function renderPublicLeaderboard() {
  const section = $("public-leaderboard-section");
  if (!section) return;

  const r1Live = Boolean(publishedLeaderboard.r1?.published && publishedLeaderboard.r1.rows?.length);
  const r2Live = Boolean(publishedLeaderboard.r2?.published && publishedLeaderboard.r2.rows?.length);
  const visibleOnRoute =
    currentRoute === "stage" ||
    (currentRoute === "judge" && isJudgeUnlocked);
  const speakerOnStage = Boolean(eventConfig.activeSpeakerId);

  if ((!r1Live && !r2Live) || !visibleOnRoute || speakerOnStage) {
    section.classList.add("hidden");
    return;
  }

  if (selectedPublicLbRound === "r2" && !r2Live) selectedPublicLbRound = "r1";
  if (selectedPublicLbRound === "r1" && !r1Live) selectedPublicLbRound = "r2";

  const activeLb = publishedLeaderboard[selectedPublicLbRound];
  const rows = Array.isArray(activeLb?.rows) ? activeLb.rows : [];
  const isR2 = selectedPublicLbRound === "r2";

  section.classList.remove("hidden");

  const tabsWrap = $("public-lb-tabs");
  if (tabsWrap) {
    tabsWrap.classList.toggle("hidden", !(r1Live && r2Live));
    if ($("public-lb-tab-r1")) {
      $("public-lb-tab-r1").className = !isR2
        ? "px-3 py-1.5 rounded-md text-xs font-semibold bg-amber-500 text-slate-950 transition"
        : "px-3 py-1.5 rounded-md text-xs font-semibold text-slate-300 hover:text-white transition";
    }
    if ($("public-lb-tab-r2")) {
      $("public-lb-tab-r2").className = isR2
        ? "px-3 py-1.5 rounded-md text-xs font-semibold bg-amber-500 text-slate-950 transition"
        : "px-3 py-1.5 rounded-md text-xs font-semibold text-slate-300 hover:text-white transition";
    }
  }

  if ($("public-lb-round-pill")) {
    $("public-lb-round-pill").textContent = isR2 ? "Round 2 — Final Results" : "Round 1 — Official Results";
  }
  if ($("public-lb-title")) {
    $("public-lb-title").textContent = isR2 ? "Round 2 Final Leaderboard" : "Round 1 Standings";
  }
  if ($("public-leaderboard-table-title")) {
    $("public-leaderboard-table-title").textContent = isR2
      ? "Complete Standings — Round 2 Finalists"
      : "Complete Standings — All Round 1 Participants";
  }

  const publishedTime = activeLb.publishedAtMs
    ? new Date(activeLb.publishedAtMs).toLocaleTimeString()
    : "";
  const topicNote = activeLb.topic ? `Topic: ${activeLb.topic} • ` : "";
  if ($("public-leaderboard-meta")) {
    $("public-leaderboard-meta").textContent =
      `${topicNote}80% Judge + 20% Audience (tie-breaker: higher Judge score) • ${activeLb.uniqueJudgeCount || 0} Judge(s) • ${activeLb.totalValidVotes || 0} Audience Vote(s)${publishedTime ? ` • Published at ${publishedTime}` : ""}`;
  }
  if ($("public-leaderboard-count")) {
    $("public-leaderboard-count").textContent = `${rows.length} participant(s)`;
  }

  const podium = $("public-leaderboard-podium");
  if (podium) {
    if (!isR2) {
      podium.classList.add("hidden");
      podium.innerHTML = "";
    } else {
      podium.classList.remove("hidden");
      const top2 = rows.slice(0, 2);
      const r2Styles = [
        {
          label: "First Place",
          card: "bg-gradient-to-b from-amber-500/20 to-slate-950/90 border-amber-400/60",
          badge: "bg-amber-400 text-slate-950",
          score: "text-amber-300"
        },
        {
          label: "Runner Up",
          card: "bg-gradient-to-b from-slate-300/15 to-slate-950/90 border-slate-400/50",
          badge: "bg-slate-200 text-slate-950",
          score: "text-slate-200"
        }
      ];

      podium.innerHTML = top2.map((r, i) => {
        const st = r2Styles[i] || r2Styles[1];
        const serial = r.serialNo ?? r.slot ?? (i + 1);
        return `
          <div class="rounded-2xl border p-5 space-y-3 ${st.card}">
            <div class="flex items-center justify-between gap-2">
              <span class="text-xs font-extrabold uppercase tracking-wider px-3 py-1 rounded-full ${st.badge}">#${r.rank || i + 1} • ${st.label}</span>
              <div class="text-right">
                <span class="block text-[10px] uppercase text-slate-400">Overall Score</span>
                <span class="text-3xl font-extrabold font-mono ${st.score}">${Number(r.finalTotal).toFixed(2)}<span class="text-xs text-slate-400 font-sans">/10</span></span>
              </div>
            </div>
            <div>
              <p class="text-xl font-bold text-white truncate">
                <span class="text-xs font-mono text-indigo-300 mr-1.5">S#${serial}</span>${escapeHtml(r.name)}
              </p>
              <p class="text-xs text-slate-400 truncate">${escapeHtml(r.portfolio || "Delegate")}</p>
            </div>
            <div class="grid grid-cols-2 gap-2 pt-2 border-t border-slate-800/80 text-xs">
              <div class="bg-slate-950/60 rounded-lg px-3 py-2">
                <span class="text-slate-400 block text-[11px]">Judge's Score (80%)</span>
                <strong class="text-amber-300">${Number(r.judgeMean).toFixed(2)}/10</strong>
                <span class="text-slate-500"> (${Number(r.judgeWeighted).toFixed(2)}/8)</span>
              </div>
              <div class="bg-slate-950/60 rounded-lg px-3 py-2">
                <span class="text-slate-400 block text-[11px]">Audience's Score (20%)</span>
                <strong class="text-emerald-300">${Number(r.audienceMean).toFixed(2)}/10</strong>
                <span class="text-slate-500"> (${Number(r.audienceWeighted).toFixed(2)}/2)</span>
              </div>
            </div>
          </div>
        `;
      }).join("");
    }
  }

  const tbody = $("public-leaderboard-table-body");
  if (!tbody) return;

  tbody.innerHTML = rows.map((r, idx) => {
    const rank = r.rank || idx + 1;
    const serial = r.serialNo ?? r.slot ?? (idx + 1);
    const rankBadgeCls = isR2
      ? (rank === 1 ? "bg-amber-400 text-slate-950" : rank === 2 ? "bg-slate-200 text-slate-950" : "bg-slate-800 text-slate-300")
      : "bg-slate-800 text-slate-200";

    const r2PlaceTag = isR2 && rank === 1
      ? `<span class="text-[10px] font-bold uppercase px-2 py-0.5 rounded-full bg-amber-500/20 text-amber-300 border border-amber-500/40 ml-1.5">First Place</span>`
      : isR2 && rank === 2
        ? `<span class="text-[10px] font-bold uppercase px-2 py-0.5 rounded-full bg-slate-300/20 text-slate-200 border border-slate-400/40 ml-1.5">Runner Up</span>`
        : "";

    return `
      <tr class="hover:bg-slate-900/60 transition">
        <td class="py-3 px-3.5 whitespace-nowrap">
          <span class="inline-flex items-center justify-center w-7 h-7 rounded-full text-xs font-bold ${rankBadgeCls}">#${rank}</span>
        </td>
        <td class="py-3 px-3.5">
          <p class="font-semibold text-white text-sm flex items-center flex-wrap">
            <span class="text-xs font-mono text-indigo-300 mr-1.5">S#${serial}</span>${escapeHtml(r.name)}
            ${r2PlaceTag}
          </p>
          <p class="text-xs text-slate-400">${escapeHtml(r.portfolio || "Delegate")}</p>
        </td>
        <td class="py-3 px-3.5 text-right whitespace-nowrap text-xs">
          <span class="text-amber-300 font-semibold">${Number(r.judgeMean).toFixed(2)}/10</span>
          <span class="block text-[11px] text-slate-400">${Number(r.judgeWeighted).toFixed(2)}/8 • ${Number(r.judgeCount || 0)} judge(s)</span>
        </td>
        <td class="py-3 px-3.5 text-right whitespace-nowrap text-xs">
          <span class="text-emerald-300 font-semibold">${Number(r.audienceMean).toFixed(2)}/10</span>
          <span class="block text-[11px] text-slate-400">${Number(r.audienceWeighted).toFixed(2)}/2 • ${Number(r.audienceCount || 0)} vote(s)</span>
        </td>
        <td class="py-3 px-3.5 text-right whitespace-nowrap">
          <span class="inline-block bg-indigo-500/15 border border-indigo-500/30 text-indigo-300 font-bold font-mono text-sm px-2.5 py-1 rounded-lg">
            ${Number(r.finalTotal).toFixed(2)} / 10
          </span>
        </td>
      </tr>
    `;
  }).join("");
}

onEvent("public-lb-tab-r1", "click", () => {
  userPickedPublicLbRound = true;
  selectedPublicLbRound = "r1";
  renderPublicLeaderboard();
});

onEvent("public-lb-tab-r2", "click", () => {
  userPickedPublicLbRound = true;
  selectedPublicLbRound = "r2";
  renderPublicLeaderboard();
});

function renderAdminLeaderboardControls() {
  const statusEl = $("admin-leaderboard-status");
  const pubBtn = $("publish-leaderboard-btn");
  const hideBtn = $("hide-leaderboard-btn");
  if (!statusEl || !pubBtn || !hideBtn) return;

  const r = adminStandingsRound;
  const rLabel = getRoundLabel(r);
  const lb = publishedLeaderboard[r];

  if (lb?.published) {
    const timeStr = lb.publishedAtMs
      ? ` (${new Date(lb.publishedAtMs).toLocaleTimeString()})`
      : "";
    statusEl.textContent = `${rLabel} Leaderboard: LIVE${timeStr}`;
    statusEl.className = "text-xs font-semibold px-2.5 py-0.5 rounded-full bg-amber-500/20 text-amber-300 border border-amber-500/40";
    pubBtn.textContent = `↻ Update ${rLabel} Leaderboard`;
    hideBtn.textContent = `Hide ${rLabel} Leaderboard`;
    hideBtn.classList.remove("hidden");
  } else {
    statusEl.textContent = `${rLabel} Leaderboard: Hidden`;
    statusEl.className = "text-xs font-semibold px-2.5 py-0.5 rounded-full bg-slate-800 text-slate-300 border border-slate-700";
    pubBtn.textContent = `🏆 Publish ${rLabel} Leaderboard`;
    hideBtn.classList.add("hidden");
  }
}

// =========================================================================
// 8. SHARED HEADER, MAIN STAGE SCREEN & LIVE CLOCK SYNC
// =========================================================================
function syncConfigUI() {
  const round = getActiveRound();
  const roundLabel = getRoundLabel(round);
  const roundTopic = getRoundTopic(round);
  const durFormatted = formatTime(getSpeechDurationSec());

  if ($("header-title")) $("header-title").textContent = eventConfig.title;
  if ($("header-round-badge")) {
    $("header-round-badge").textContent = round === "r2" ? "Round 2 • Finalists" : "Round 1";
    $("header-round-badge").className = round === "r2"
      ? "text-xs font-bold uppercase tracking-wider px-2.5 py-0.5 rounded-full bg-amber-500/20 text-amber-300 border border-amber-500/40"
      : "text-xs font-bold uppercase tracking-wider px-2.5 py-0.5 rounded-full bg-indigo-500/20 text-indigo-300 border border-indigo-500/40";
  }
  if ($("header-topic")) $("header-topic").textContent = `${roundLabel} Topic: ${roundTopic}`;

  const badge = $("status-badge");
  if (badge) {
    if (isAnyPublicLeaderboardPublished() && !eventConfig.activeSpeakerId && currentRoute !== "vote") {
      badge.textContent = "Results Published";
      badge.className = "text-xs font-semibold px-2.5 py-0.5 rounded-full bg-amber-500/20 text-amber-300 border border-amber-500/40";
    } else if (!eventConfig.votingOpen) {
      badge.textContent = "Voting Paused";
      badge.className = "text-xs font-semibold px-2.5 py-0.5 rounded-full bg-rose-500/20 text-rose-300 border border-rose-500/30";
    } else if (isVotingCurrentlyUnlocked()) {
      badge.textContent = "Voting Live Now";
      badge.className = "text-xs font-semibold px-2.5 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/30";
    } else if (eventConfig.activeSpeakerId) {
      badge.textContent = "Speaker Staged";
      badge.className = "text-xs font-semibold px-2.5 py-0.5 rounded-full bg-indigo-500/20 text-indigo-300 border border-indigo-500/30";
    } else {
      badge.textContent = "Standby";
      badge.className = "text-xs font-semibold px-2.5 py-0.5 rounded-full bg-slate-800 text-slate-300 border border-slate-700";
    }
  }

  if ($("stage-empty-round-label")) $("stage-empty-round-label").textContent = `${roundLabel} — Stage Standby`;
  if ($("stage-round-pill")) $("stage-round-pill").textContent = roundLabel;
  if ($("audience-roster-round-label")) $("audience-roster-round-label").textContent = round === "r2" ? "Round 2 Finalists" : "Round 1";
  if ($("judge-stage-round")) $("judge-stage-round").textContent = roundLabel;
  if ($("judge-roster-round-label")) $("judge-roster-round-label").textContent = round === "r2" ? "Round 2 Finalists" : "Round 1";

  if ($("admin-round-btn-r1")) {
    $("admin-round-btn-r1").className = round === "r1"
      ? "px-3.5 py-1.5 rounded-lg text-xs font-bold bg-indigo-600 text-white transition"
      : "px-3.5 py-1.5 rounded-lg text-xs font-bold text-slate-300 hover:text-white transition";
  }
  if ($("admin-round-btn-r2")) {
    $("admin-round-btn-r2").className = round === "r2"
      ? "px-3.5 py-1.5 rounded-lg text-xs font-bold bg-amber-500 text-slate-950 transition"
      : "px-3.5 py-1.5 rounded-lg text-xs font-bold text-slate-300 hover:text-white transition";
  }

  if ($("admin-start-timer-btn")) $("admin-start-timer-btn").textContent = `▶ Start ${durFormatted} Speech`;
  if ($("admin-reset-timer-btn")) $("admin-reset-timer-btn").textContent = `↺ Reset ${durFormatted}`;
  if ($("admin-stage-duration-label")) {
    $("admin-stage-duration-label").textContent = `${roundLabel} • ${durFormatted} timer • Instant voting`;
  }
  if ($("reset-completed-btn")) $("reset-completed-btn").textContent = `Reset ${roundLabel} Spoken`;
  if ($("reset-votes-btn")) $("reset-votes-btn").textContent = `Reset ${roundLabel} Audience Votes`;

  const titleInp = $("cfg-title");
  const topicR1Inp = $("cfg-topic-r1");
  const topicR2Inp = $("cfg-topic-r2");
  const durSel = $("cfg-speech-duration");
  if (titleInp && document.activeElement !== titleInp) titleInp.value = eventConfig.title;
  if (topicR1Inp && document.activeElement !== topicR1Inp) topicR1Inp.value = eventConfig.topicR1 || "";
  if (topicR2Inp && document.activeElement !== topicR2Inp) topicR2Inp.value = eventConfig.topicR2 || "";
  if (durSel && document.activeElement !== durSel) durSel.value = String(getSpeechDurationSec());

  if ($("cfg-voting-open")) $("cfg-voting-open").checked = Boolean(eventConfig.votingOpen);
  if ($("cfg-allow-multi")) $("cfg-allow-multi").checked = Boolean(eventConfig.allowMultiVotes);
  if ($("cfg-auto-close")) $("cfg-auto-close").checked = Boolean(eventConfig.autoCloseAtZero);

  renderPublicLeaderboard();
  renderAdminSpeakerSelect();
  renderAdminSpeakersList();
  renderRound2FinalistsSelector();
  renderAudienceRoster();
  if (isJudgeUnlocked) renderJudgeWorkspace();
  syncVoterCheckinUI();
  syncAllStageViews(true);
}

function updateMainStageScreenUI(activeSpeaker, activeSerial, formatted, rem, timeUp, unlocked, timerColor) {
  const emptyBox = $("stage-screen-empty");
  const liveBox = $("stage-screen-live");
  if (!emptyBox || !liveBox) return;

  const round = getActiveRound();
  const roundLabel = round === "r2" ? "Round 2 — Finalists" : "Round 1";
  const topic = getRoundTopic(round);

  if ($("stage-screen-empty-round")) $("stage-screen-empty-round").textContent = roundLabel;
  if ($("stage-screen-empty-topic")) $("stage-screen-empty-topic").textContent = `Topic: ${topic}`;

  if (!activeSpeaker) {
    emptyBox.classList.toggle("hidden", isAnyPublicLeaderboardPublished());
    liveBox.classList.add("hidden");
    return;
  }

  emptyBox.classList.add("hidden");
  liveBox.classList.remove("hidden");

  if ($("stage-screen-round")) $("stage-screen-round").textContent = roundLabel;
  if ($("stage-screen-serial")) $("stage-screen-serial").textContent = `Serial #${activeSerial}`;
  if ($("stage-screen-name")) $("stage-screen-name").textContent = activeSpeaker.name;
  if ($("stage-screen-portfolio")) $("stage-screen-portfolio").textContent = activeSpeaker.portfolio || "Delegate";
  if ($("stage-screen-topic")) $("stage-screen-topic").textContent = `Topic: ${topic}`;

  const timerEl = $("stage-screen-timer");
  if (timerEl) {
    timerEl.textContent = formatted;
    timerEl.className = `text-7xl sm:text-9xl lg:text-[11rem] leading-none font-mono font-black tracking-tight ${timerColor}`;
  }

  const statusEl = $("stage-screen-status");
  if (statusEl) {
    if (timeUp) statusEl.textContent = "TIME UP!";
    else if (eventConfig.timerState === "running" && rem <= WARNING_THRESHOLD_SEC) statusEl.textContent = "FINAL 30 SECONDS";
    else if (eventConfig.timerState === "running") statusEl.textContent = "SPEECH IN PROGRESS";
    else if (eventConfig.timerState === "paused") statusEl.textContent = "TIMER PAUSED";
    else statusEl.textContent = "READY TO START";
  }

  const voteBadge = $("stage-screen-voting-badge");
  if (voteBadge) {
    if (!eventConfig.votingOpen) {
      voteBadge.textContent = "Voting Paused";
      voteBadge.className = "inline-block text-sm font-bold uppercase tracking-wider px-4 py-1.5 rounded-full bg-rose-500/20 text-rose-300 border border-rose-500/40";
    } else if (unlocked) {
      voteBadge.textContent = "Audience & Judge Voting LIVE";
      voteBadge.className = "inline-block text-sm font-bold uppercase tracking-wider px-4 py-1.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 animate-pulse";
    } else {
      voteBadge.textContent = "Voting Opens When Speech Starts";
      voteBadge.className = "inline-block text-sm font-bold uppercase tracking-wider px-4 py-1.5 rounded-full bg-slate-800 text-slate-300 border border-slate-700";
    }
  }
}

function syncAllStageViews(forceRefresh = false) {
  const round = getActiveRound();
  const { speaker: activeSpeaker, serial: activeSerial } = getSpeakerById(eventConfig.activeSpeakerId);
  const rem = getRemainingSeconds();
  const formatted = formatTime(rem);
  const unlocked = isVotingCurrentlyUnlocked();
  const timeUp = isSpeechTimeUp();
  const timerColor = getTimerColorClass(rem, timeUp);

  const adminTimerEl = $("admin-stage-timer");
  if (adminTimerEl) {
    adminTimerEl.textContent = formatted;
    adminTimerEl.className = `text-5xl font-mono font-bold mt-1 ${timerColor}`;
  }

  const adminBadge = $("admin-stage-state-badge");
  if (adminBadge) {
    if (!activeSpeaker) {
      adminBadge.textContent = `${getRoundLabel(round)}: Standby`;
      adminBadge.className = "self-start lg:self-auto text-xs font-semibold px-3 py-1.5 rounded-full bg-slate-800 text-slate-300";
    } else if (unlocked) {
      adminBadge.textContent = rem === 0 ? "Time Up — Voting Still Open" : `${getRoundLabel(round)} LIVE (${formatted})`;
      adminBadge.className = "self-start lg:self-auto text-xs font-semibold px-3 py-1.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/40";
    } else if (eventConfig.timerState === "running") {
      adminBadge.textContent = "Time Up — Voting Closed";
      adminBadge.className = "self-start lg:self-auto text-xs font-semibold px-3 py-1.5 rounded-full bg-rose-500/20 text-rose-300 border border-rose-500/40";
    } else if (eventConfig.timerState === "paused") {
      adminBadge.textContent = `Paused at ${formatted}`;
      adminBadge.className = "self-start lg:self-auto text-xs font-semibold px-3 py-1.5 rounded-full bg-amber-500/20 text-amber-300 border border-amber-500/40";
    } else {
      adminBadge.textContent = `Staged (#${activeSerial} ${activeSpeaker.name})`;
      adminBadge.className = "self-start lg:self-auto text-xs font-semibold px-3 py-1.5 rounded-full bg-slate-800 text-slate-200";
    }
  }

  const judgeTimerEl = $("judge-stage-timer");
  if (judgeTimerEl) {
    judgeTimerEl.textContent = formatted;
    judgeTimerEl.className = `font-mono text-3xl font-bold ${timerColor}`;
  }

  updateMainStageScreenUI(activeSpeaker, activeSerial, formatted, rem, timeUp, unlocked, timerColor);

  const emptyBanner = $("stage-empty-banner");
  const liveCard = $("stage-live-card");
  if (!emptyBanner || !liveCard) return;

  if (!activeSpeaker) {
    emptyBanner.classList.remove("hidden");
    liveCard.classList.add("hidden");
    lastRenderedStageKey = null;
    lastVoteUnlockState = null;
    return;
  }

  emptyBanner.classList.add("hidden");
  liveCard.classList.remove("hidden");

  if ($("stage-speaker-serial")) $("stage-speaker-serial").textContent = `Serial #${activeSerial}`;
  if ($("stage-speaker-name")) $("stage-speaker-name").textContent = activeSpeaker.name;
  if ($("stage-speaker-portfolio")) $("stage-speaker-portfolio").textContent = activeSpeaker.portfolio || "Delegate";

  const timerDisplay = $("stage-timer-display");
  if (timerDisplay) {
    timerDisplay.textContent = formatted;
    timerDisplay.className = `text-6xl sm:text-7xl font-mono font-extrabold tracking-wider mt-1 ${timerColor}`;
  }

  const timerStatus = $("stage-timer-status");
  const votingPill = $("stage-voting-pill");

  if (timerStatus && votingPill) {
    if (!eventConfig.votingOpen) {
      timerStatus.textContent = "Voting Paused";
      votingPill.textContent = "Voting Paused by Admin";
      votingPill.className = "text-xs font-semibold px-2.5 py-0.5 rounded-full bg-rose-500/20 text-rose-300 border border-rose-500/30";
    } else if (unlocked) {
      timerStatus.textContent = timeUp ? "Time Up — Submit Now!" : rem <= WARNING_THRESHOLD_SEC ? "Final 30s — Vote Now!" : "Voting Open Now!";
      votingPill.textContent = "VOTING LIVE";
      votingPill.className = "text-xs font-semibold px-2.5 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 animate-pulse";
    } else if (eventConfig.timerState === "running") {
      timerStatus.textContent = "Voting Closed";
      votingPill.textContent = "Voting Closed";
      votingPill.className = "text-xs font-semibold px-2.5 py-0.5 rounded-full bg-rose-500/20 text-rose-300 border border-rose-500/30";
    } else if (eventConfig.timerState === "paused") {
      timerStatus.textContent = "Timer Paused";
      votingPill.textContent = "Paused";
      votingPill.className = "text-xs font-semibold px-2.5 py-0.5 rounded-full bg-amber-500/20 text-amber-300 border border-amber-500/30";
    } else {
      timerStatus.textContent = "Starting Soon";
      votingPill.textContent = "Voting Opens on Start";
      votingPill.className = "text-xs font-semibold px-2.5 py-0.5 rounded-full bg-slate-800 text-slate-300 border border-slate-700";
    }
  }

  const stageKey = `${round}:${activeSpeaker.id}`;
  const speakerChanged = stageKey !== lastRenderedStageKey;
  if (speakerChanged) {
    selectedAudienceScore = null;
    if ($("audience-selected-score")) $("audience-selected-score").textContent = "Not selected";
    if ($("vote-reason")) $("vote-reason").value = "";
    if ($("char-count")) $("char-count").textContent = `0 / ${MAX_REASON_CHARS}`;
    if ($("vote-error")) $("vote-error").classList.add("hidden");
    buildAudienceScorePills();
    lastRenderedStageKey = stageKey;
  }

  if (forceRefresh || speakerChanged || unlocked !== lastVoteUnlockState) {
    lastVoteUnlockState = unlocked;

    const votedMap = getVotedSpeakersMap(round);
    const prevScore = votedMap[activeSpeaker.id];
    const alreadyVoted = Boolean(prevScore) && !eventConfig.allowMultiVotes;

    const lockedBox = $("vote-locked-box");
    const doneBox = $("vote-done-box");
    const activeForm = $("vote-active-form");

    if (alreadyVoted) {
      lockedBox.classList.add("hidden");
      activeForm.classList.add("hidden");
      doneBox.classList.remove("hidden");
      $("vote-done-msg").textContent =
        `You scored ${activeSpeaker.name} (${prevScore}/10) in ${getRoundLabel(round)}. Voting opens again for the next speaker.`;
    } else if (unlocked) {
      lockedBox.classList.add("hidden");
      doneBox.classList.add("hidden");
      activeForm.classList.remove("hidden");
      syncVoterCheckinUI();
    } else {
      activeForm.classList.add("hidden");
      doneBox.classList.add("hidden");
      lockedBox.classList.remove("hidden");
      const lockedMsg = $("vote-locked-msg");
      if (!eventConfig.votingOpen) {
        lockedMsg.textContent = "Voting is temporarily paused by the organizers.";
      } else if (rem === 0 && eventConfig.autoCloseAtZero) {
        lockedMsg.textContent = "The voting window for this speaker has closed.";
      } else {
        lockedMsg.textContent = `Voting for ${activeSpeaker.name} opens immediately as soon as the timer starts.`;
      }
    }

    renderAudienceRoster();
  }
}

setInterval(() => {
  if (eventConfig.activeSpeakerId) {
    syncAllStageViews(false);
  }
}, 250);

// =========================================================================
// 9. AUDIENCE PRE-VOTING CHECK-IN, VOTING & PARTICIPANT DIRECTORY
// =========================================================================
function syncVoterCheckinUI() {
  const wrapper = $("voter-checkin-wrapper");
  const checkinCard = $("voter-checkin-form-card");
  const registeredBar = $("voter-registered-bar");
  const registeredNameEl = $("voter-registered-name");
  const cancelBtn = $("voter-checkin-cancel-btn");
  const activeVoterLabel = $("vote-active-voter-label");
  const missingAlert = $("vote-missing-name-alert");
  const submitBtn = $("submit-vote-btn");

  if (wrapper) wrapper.classList.remove("hidden");

  const savedName = getSavedVoterName();
  const hasValidName = savedName.length >= 2;

  if (checkinCard && registeredBar) {
    if (hasValidName && !isEditingVoterName) {
      checkinCard.classList.add("hidden");
      registeredBar.classList.remove("hidden");
      if (registeredNameEl) registeredNameEl.textContent = savedName;
    } else {
      checkinCard.classList.remove("hidden");
      registeredBar.classList.add("hidden");
      if (cancelBtn) cancelBtn.classList.toggle("hidden", !hasValidName);
    }
  }

  if (activeVoterLabel) {
    activeVoterLabel.textContent = hasValidName ? savedName : "Not registered yet";
    activeVoterLabel.className = hasValidName
      ? "text-sm font-semibold text-white truncate"
      : "text-sm font-semibold text-amber-300 truncate";
  }
  if (missingAlert) {
    missingAlert.classList.toggle("hidden", hasValidName);
  }
  if (submitBtn && !isSubmittingVote) {
    submitBtn.disabled = !hasValidName;
  }
}

function saveVoterCheckin() {
  const input = $("voter-checkin-input");
  const errEl = $("voter-checkin-error");
  if (!input) return;
  const cleaned = normalizeText(input.value);

  if (cleaned.length < 2) {
    if (errEl) {
      errEl.textContent = "Please enter your name or roll number (at least 2 characters).";
      errEl.classList.remove("hidden");
    }
    input.focus();
    return;
  }

  if (errEl) errEl.classList.add("hidden");
  safeStorageSet("yp_voter_name", cleaned);
  isEditingVoterName = false;
  syncVoterCheckinUI();
  showToast(`Checked in as ${cleaned}! You're ready to vote.`);
}

onEvent("voter-checkin-save-btn", "click", saveVoterCheckin);
onEvent("voter-checkin-input", "keydown", (e) => {
  if (e.key === "Enter") saveVoterCheckin();
});

onEvent("voter-change-btn", "click", () => {
  isEditingVoterName = true;
  const input = $("voter-checkin-input");
  if (input) input.value = getSavedVoterName();
  if ($("voter-checkin-error")) $("voter-checkin-error").classList.add("hidden");
  syncVoterCheckinUI();
  if (input) {
    input.focus();
    input.select();
  }
});

onEvent("voter-checkin-cancel-btn", "click", () => {
  isEditingVoterName = false;
  if ($("voter-checkin-error")) $("voter-checkin-error").classList.add("hidden");
  syncVoterCheckinUI();
});

onEvent("vote-focus-checkin-btn", "click", () => {
  isEditingVoterName = true;
  syncVoterCheckinUI();
  const input = $("voter-checkin-input");
  if (input) {
    input.scrollIntoView({ behavior: "smooth", block: "center" });
    setTimeout(() => input.focus(), 250);
  }
});

function buildAudienceScorePills() {
  const grid = $("audience-score-grid");
  if (!grid) return;
  grid.innerHTML = Array.from({ length: 10 }, (_, i) => {
    const val = i + 1;
    const active = selectedAudienceScore === val;
    return `
      <button type="button" data-aud-score="${val}" class="aud-score-btn py-2.5 rounded-xl font-bold text-sm border transition ${
        active
          ? "bg-indigo-600 border-indigo-400 text-white ring-2 ring-indigo-400/60 scale-105"
          : "bg-slate-950 border-slate-700 text-slate-200 hover:border-indigo-400 hover:bg-slate-800"
      }">${val}</button>
    `;
  }).join("");

  grid.querySelectorAll(".aud-score-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      selectedAudienceScore = Number(btn.dataset.audScore);
      if ($("audience-selected-score")) $("audience-selected-score").textContent = `${selectedAudienceScore} / 10`;
      buildAudienceScorePills();
    });
  });
}

function renderAudienceRoster() {
  const grid = $("speaker-roster-grid");
  if (!grid) return;
  const round = getActiveRound();
  const roundSpeakers = getSpeakersForRound(round);
  const queryText = ($("speaker-search")?.value || "").trim().toLowerCase();
  const votedMap = getVotedSpeakersMap(round);
  const unlocked = isVotingCurrentlyUnlocked();

  const indexed = roundSpeakers.map((s) => ({
    speaker: s,
    serial: getSpeakerSerial(s, speakers.findIndex((x) => x.id === s.id))
  }));
  const filtered = indexed.filter(({ speaker, serial }) =>
    String(serial).includes(queryText.replace("#", "")) ||
    (speaker.name || "").toLowerCase().includes(queryText) ||
    (speaker.portfolio || "").toLowerCase().includes(queryText)
  );

  if (filtered.length === 0) {
    const msg = roundSpeakers.length === 0
      ? (round === "r2"
        ? "Round 2 finalists will appear here once selected by the organizers."
        : "Participants will appear here once added by organizers.")
      : "No participants match your search.";
    grid.innerHTML = `<p class="text-sm text-slate-400 col-span-full py-6 text-center">${msg}</p>`;
    return;
  }

  grid.innerHTML = filtered.map(({ speaker: s, serial }) => {
    const status = getSpeakerStatus(s.id, round);
    const myScore = votedMap[s.id];

    let badgeHtml = `<span class="text-[11px] font-medium px-2 py-0.5 rounded-full bg-slate-800 text-slate-400">Waiting</span>`;
    let borderCls = "bg-slate-950/60 border-slate-800";

    if (status === "live" && unlocked && (!myScore || eventConfig.allowMultiVotes)) {
      badgeHtml = `<span class="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 animate-pulse">VOTING LIVE</span>`;
      borderCls = "bg-emerald-950/20 border-emerald-500/50";
    } else if (status === "live") {
      badgeHtml = `<span class="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-indigo-500/20 text-indigo-300 border border-indigo-500/40">NOW SPEAKING</span>`;
      borderCls = "bg-indigo-950/20 border-indigo-500/50";
    } else if (status === "completed") {
      badgeHtml = `<span class="text-[11px] font-medium px-2 py-0.5 rounded-full bg-slate-800/80 text-slate-400">Spoken ✓</span>`;
      borderCls = "bg-slate-950/40 border-slate-800/70 opacity-80";
    }

    if (myScore && !eventConfig.allowMultiVotes) {
      badgeHtml = `<span class="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-emerald-900/50 text-emerald-300 border border-emerald-700/60">Voted (${myScore}/10) ✓</span>`;
    }

    return `
      <div class="p-3.5 rounded-xl border ${borderCls} flex items-center justify-between gap-2">
        <div class="flex items-center gap-2.5 min-w-0">
          <span class="w-8 h-8 rounded-lg bg-slate-800 text-slate-200 text-xs font-bold flex items-center justify-center shrink-0">#${serial}</span>
          <div class="min-w-0">
            <p class="font-semibold text-sm text-white truncate">${escapeHtml(s.name)}</p>
            <p class="text-xs text-slate-400 truncate">${escapeHtml(s.portfolio || "Delegate")}</p>
          </div>
        </div>
        <div class="shrink-0">${badgeHtml}</div>
      </div>
    `;
  }).join("");
}

onEvent("speaker-search", "input", renderAudienceRoster);

onEvent("vote-reason", "input", (e) => {
  const len = e.target.value.length;
  const counter = $("char-count");
  if (counter) counter.textContent = `${len} / ${MAX_REASON_CHARS}`;
});

function showVoteError(msg) {
  const errEl = $("vote-error");
  if (!errEl) return;
  errEl.textContent = msg;
  errEl.classList.remove("hidden");
}

onEvent("submit-vote-btn", "click", async () => {
  if (isSubmittingVote) return;
  if ($("vote-error")) $("vote-error").classList.add("hidden");

  if (!isVotingCurrentlyUnlocked()) return showVoteError("Voting is currently closed for this speaker.");

  const round = getActiveRound();
  const activeSpeaker = speakers.find((s) => s.id === eventConfig.activeSpeakerId);
  if (!activeSpeaker) return showVoteError("No speaker is currently active.");

  const votedMap = getVotedSpeakersMap(round);
  if (votedMap[activeSpeaker.id] && !eventConfig.allowMultiVotes) {
    syncAllStageViews(true);
    return showVoteError(`You have already voted for this speaker in ${getRoundLabel(round)}.`);
  }

  const voterName = getSavedVoterName();
  const reason = normalizeText($("vote-reason")?.value || "");

  if (voterName.length < 2) {
    isEditingVoterName = true;
    syncVoterCheckinUI();
    $("voter-checkin-input")?.focus();
    return showVoteError("Please save your Name / Roll No. in Step 1 — Audience Check-In above first.");
  }
  if (!selectedAudienceScore || selectedAudienceScore < 1 || selectedAudienceScore > 10) {
    return showVoteError("Please select a score from 1 to 10.");
  }

  const btn = $("submit-vote-btn");
  isSubmittingVote = true;
  btn.disabled = true;
  btn.textContent = "Submitting...";

  try {
    const deviceId = getDeviceId();
    const voteDocId = eventConfig.allowMultiVotes
      ? `${round}__${activeSpeaker.id}__${deviceId}__${Date.now()}`
      : `${round}__${activeSpeaker.id}__${deviceId}`;

    const voteRef = doc(db, "votes", voteDocId);
    const statsRef = doc(db, "speakerStats", `${round}__${activeSpeaker.id}`);
    const scoreToSave = selectedAudienceScore;

    await runTransaction(db, async (tx) => {
      const existing = await tx.get(voteRef);
      if (!eventConfig.allowMultiVotes && existing.exists()) {
        throw new Error("ALREADY_VOTED");
      }
      tx.set(voteRef, {
        round,
        speakerId: activeSpeaker.id,
        speakerName: activeSpeaker.name,
        voterName,
        deviceId,
        score: scoreToSave,
        reason,
        flagged: false,
        createdAt: serverTimestamp()
      });
      tx.set(statsRef, {
        round,
        speakerId: activeSpeaker.id,
        voteCount: increment(1),
        scoreSum: increment(scoreToSave)
      }, { merge: true });
    });

    if (!eventConfig.allowMultiVotes) {
      markSpeakerVotedLocally(round, activeSpeaker.id, scoreToSave);
    }

    selectedAudienceScore = null;
    if ($("audience-selected-score")) $("audience-selected-score").textContent = "Not selected";
    if ($("vote-reason")) $("vote-reason").value = "";
    if ($("char-count")) $("char-count").textContent = `0 / ${MAX_REASON_CHARS}`;
    buildAudienceScorePills();
    syncAllStageViews(true);
    showToast(`Score recorded for ${activeSpeaker.name} (${getRoundLabel(round)})!`);
  } catch (err) {
    if (err.message === "ALREADY_VOTED") {
      markSpeakerVotedLocally(round, activeSpeaker.id, selectedAudienceScore || 1);
      syncAllStageViews(true);
      showVoteError(`You have already voted for this speaker in ${getRoundLabel(round)}.`);
    } else {
      showVoteError(`Failed to submit vote: ${err.message}`);
    }
  } finally {
    isSubmittingVote = false;
    btn.disabled = getSavedVoterName().length < 2;
    btn.textContent = "Submit Score for Active Speaker";
  }
});

// =========================================================================
// 10. SCORING MATH: SEPARATE PER ROUND (80% 3-CRITERIA JUDGE + 20% AUDIENCE)
//     Tie-breaker on equal Overall Score: Higher Judge's Score wins
// =========================================================================
function getJudgeRecordMean(js) {
  const c = Number(js.content);
  const d = Number(js.delivery);
  const m = Number(js.communication);
  if (c >= 1 && c <= 10 && d >= 1 && d <= 10 && m >= 1 && m <= 10) {
    return (c + d + m) / 3;
  }
  const fallback = Number(js.score);
  return fallback >= 1 && fallback <= 10 ? fallback : null;
}

function buildStandingsFromAggregates(round, speakerStatsMap, judgeScoreDocs, commentsBySpeaker = null) {
  const roundSpeakers = getSpeakersForRound(round);
  const judgesBySpeaker = {};
  const uniqueJudges = new Set();

  judgeScoreDocs.forEach((js) => {
    if (getDocRound(js, js.id) !== round) return;
    const meanScore = getJudgeRecordMean(js);
    if (meanScore !== null) {
      if (!judgesBySpeaker[js.speakerId]) judgesBySpeaker[js.speakerId] = [];
      judgesBySpeaker[js.speakerId].push({ ...js, computedMean: meanScore });
      uniqueJudges.add(js.judgeId || js.judgeName);
    }
  });

  let totalValidVotes = 0;

  const rows = roundSpeakers.map((s) => {
    const serialNo = getSpeakerSerial(s, speakers.findIndex((x) => x.id === s.id));
    const stat = speakerStatsMap[s.id] || { voteCount: 0, scoreSum: 0 };
    const audienceCount = Math.max(0, Number(stat.voteCount) || 0);
    const audienceSum = Math.max(0, Number(stat.scoreSum) || 0);
    const audienceMean = audienceCount > 0 ? audienceSum / audienceCount : 0;
    totalValidVotes += audienceCount;

    const jList = judgesBySpeaker[s.id] || [];
    const jSum = jList.reduce((acc, j) => acc + Number(j.computedMean), 0);
    const judgeMean = jList.length > 0 ? jSum / jList.length : 0;

    const withCriteria = jList.filter((j) =>
      Number(j.content) >= 1 && Number(j.delivery) >= 1 && Number(j.communication) >= 1
    );
    const avgContent = withCriteria.length > 0
      ? withCriteria.reduce((acc, j) => acc + Number(j.content), 0) / withCriteria.length
      : 0;
    const avgDelivery = withCriteria.length > 0
      ? withCriteria.reduce((acc, j) => acc + Number(j.delivery), 0) / withCriteria.length
      : 0;
    const avgCommunication = withCriteria.length > 0
      ? withCriteria.reduce((acc, j) => acc + Number(j.communication), 0) / withCriteria.length
      : 0;

    const judgeWeighted = judgeMean * 0.8;
    const audienceWeighted = audienceMean * 0.2;
    const finalTotal = judgeWeighted + audienceWeighted;

    return {
      ...s,
      serialNo,
      audienceCount,
      audienceMean,
      audienceWeighted,
      audienceComments: commentsBySpeaker ? (commentsBySpeaker[s.id] || []) : null,
      judgeCount: jList.length,
      judgeMean,
      judgeWeighted,
      avgContent,
      avgDelivery,
      avgCommunication,
      judgeEntries: jList.sort((a, b) => naturalCompare(a.judgeName, b.judgeName)),
      finalTotal
    };
  });

  rows.sort((a, b) => {
    const totalDiff = Number(b.finalTotal.toFixed(6)) - Number(a.finalTotal.toFixed(6));
    if (totalDiff !== 0) return totalDiff;
    const judgeDiff = Number(b.judgeMean.toFixed(6)) - Number(a.judgeMean.toFixed(6));
    if (judgeDiff !== 0) return judgeDiff;
    const audDiff = Number(b.audienceMean.toFixed(6)) - Number(a.audienceMean.toFixed(6));
    if (audDiff !== 0) return audDiff;
    return a.serialNo - b.serialNo;
  });

  return { rows, totalValidVotes, uniqueJudgeCount: uniqueJudges.size };
}

function calculateAdminStandings(round = adminStandingsRound) {
  const validVotes = adminVotes.filter(
    (v) => getDocRound(v, v.id) === round && !v.flagged && Number(v.score) >= 1 && Number(v.score) <= 10
  );
  const statsMap = {};
  const commentsMap = {};

  validVotes.forEach((v) => {
    if (!statsMap[v.speakerId]) statsMap[v.speakerId] = { voteCount: 0, scoreSum: 0 };
    statsMap[v.speakerId].voteCount += 1;
    statsMap[v.speakerId].scoreSum += Number(v.score);
    if (!commentsMap[v.speakerId]) commentsMap[v.speakerId] = [];
    commentsMap[v.speakerId].push(v);
  });

  return buildStandingsFromAggregates(round, statsMap, adminJudgeScores, commentsMap);
}

function renderAdminResultsList(rows, round) {
  const list = $("admin-results-list");
  if (!list) return;

  if (rows.length === 0) {
    list.innerHTML = `<p class="text-sm text-slate-400">${
      round === "r2"
        ? "No Round 2 finalists selected yet. Use the Top 7 / Top 10 selector above."
        : "No participants added yet."
    }</p>`;
    return;
  }

  list.innerHTML = rows.map((s, idx) => {
    const key = `admin:${round}:${s.id}`;
    const isOpen = expandedSpeakerIds.has(key) ? "open" : "";
    const rankCls = round === "r2"
      ? (idx === 0 ? "bg-amber-500 text-slate-950" : idx === 1 ? "bg-slate-300 text-slate-950" : "bg-slate-800 text-slate-300")
      : (idx < 7 ? "bg-indigo-500/30 text-indigo-200 border border-indigo-500/40" : "bg-slate-800 text-slate-300");

    return `
      <details data-exp-key="${key}" ${isOpen} class="bg-slate-950/70 border border-slate-800 rounded-xl p-4">
        <summary class="flex flex-col md:flex-row md:items-center justify-between gap-3 cursor-pointer list-none">
          <div class="flex items-center gap-3">
            <span class="w-8 h-8 rounded-full flex items-center justify-center text-xs font-bold shrink-0 ${rankCls}">#${idx + 1}</span>
            <div>
              <p class="font-semibold text-white">
                <span class="text-xs font-mono text-indigo-300 mr-1.5">S#${s.serialNo}</span>${escapeHtml(s.name)}
                ${round === "r2" && idx === 0 ? `<span class="text-[10px] font-bold uppercase px-2 py-0.5 rounded-full bg-amber-500/20 text-amber-300 ml-1.5">First Place</span>` : ""}
                ${round === "r2" && idx === 1 ? `<span class="text-[10px] font-bold uppercase px-2 py-0.5 rounded-full bg-slate-300/20 text-slate-200 ml-1.5">Runner Up</span>` : ""}
              </p>
              <p class="text-xs text-slate-400">
                ${escapeHtml(s.portfolio || "Delegate")} • ${s.judgeCount} judge(s) • ${s.audienceCount} audience vote(s)
              </p>
            </div>
          </div>

          <div class="flex flex-wrap items-center gap-4 text-xs sm:text-right">
            <div>
              <span class="text-slate-400 block">Judge's Score (80%)</span>
              <span class="text-amber-300 font-semibold">${s.judgeMean.toFixed(2)}/10</span>
              <span class="text-slate-500"> → ${s.judgeWeighted.toFixed(2)}/8</span>
            </div>
            <div>
              <span class="text-slate-400 block">Audience's Score (20%)</span>
              <span class="text-emerald-300 font-semibold">${s.audienceMean.toFixed(2)}/10</span>
              <span class="text-slate-500"> → ${s.audienceWeighted.toFixed(2)}/2</span>
            </div>
            <div class="bg-indigo-500/15 border border-indigo-500/30 rounded-lg px-3 py-1.5 text-center min-w-[92px]">
              <span class="text-[10px] uppercase text-indigo-300 block">Overall</span>
              <span class="text-lg font-bold text-indigo-300">${s.finalTotal.toFixed(2)}</span>
              <span class="text-[10px] text-slate-400">/10</span>
            </div>
          </div>
        </summary>

        <div class="mt-4 pt-3 border-t border-slate-800 grid grid-cols-1 md:grid-cols-2 gap-4">
          <div class="space-y-2.5">
            <p class="text-xs font-semibold text-amber-300 uppercase">Judge Breakdown (${s.judgeEntries.length})</p>
            ${s.judgeEntries.length > 0 ? `
              <div class="grid grid-cols-3 gap-2 text-center">
                <div class="bg-slate-900 border border-slate-800 rounded-lg p-2">
                  <span class="text-[10px] text-slate-400 block">Avg Content</span>
                  <span class="text-xs font-bold text-amber-200">${s.avgContent.toFixed(2)}/10</span>
                </div>
                <div class="bg-slate-900 border border-slate-800 rounded-lg p-2">
                  <span class="text-[10px] text-slate-400 block">Avg Delivery</span>
                  <span class="text-xs font-bold text-amber-200">${s.avgDelivery.toFixed(2)}/10</span>
                </div>
                <div class="bg-slate-900 border border-slate-800 rounded-lg p-2">
                  <span class="text-[10px] text-slate-400 block">Avg Comm.</span>
                  <span class="text-xs font-bold text-amber-200">${s.avgCommunication.toFixed(2)}/10</span>
                </div>
              </div>
            ` : ""}
            ${s.judgeEntries.length === 0
              ? `<p class="text-xs text-slate-500 italic">No judge scores submitted yet for ${getRoundLabel(round)}.</p>`
              : s.judgeEntries.map((j) => {
                const has3 = Number(j.content) >= 1 && Number(j.delivery) >= 1 && Number(j.communication) >= 1;
                return `
                  <div class="bg-slate-900 rounded-lg px-3 py-2 text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-1">
                    <span class="text-slate-200 font-medium">${escapeHtml(j.judgeName)}</span>
                    <div class="flex items-center gap-2 flex-wrap">
                      ${has3
                        ? `<span class="text-[11px] text-slate-400">C:${Number(j.content)} • D:${Number(j.delivery)} • Cm:${Number(j.communication)}</span>`
                        : ""
                      }
                      <span class="text-amber-300 font-bold">Mean: ${Number(j.computedMean).toFixed(2)}/10</span>
                    </div>
                  </div>
                `;
              }).join("")
            }
          </div>

          <div class="space-y-2">
            <p class="text-xs font-semibold text-emerald-300 uppercase">Audience Votes &amp; Comments (${(s.audienceComments || []).length})</p>
            <div class="space-y-1.5 max-h-52 overflow-y-auto pr-1">
              ${(s.audienceComments || []).length === 0
                ? `<p class="text-xs text-slate-500 italic">No audience votes yet for ${getRoundLabel(round)}.</p>`
                : s.audienceComments.map((c) => `
                  <div class="bg-slate-900 rounded-lg p-2.5 text-xs">
                    <div class="flex justify-between gap-2 mb-1">
                      <span class="text-slate-400 font-medium">${escapeHtml(c.voterName)}</span>
                      <span class="text-emerald-300 font-bold">${Number(c.score)} / 10</span>
                    </div>
                    ${c.reason
                      ? `<p class="text-slate-200">"${escapeHtml(c.reason)}"</p>`
                      : `<p class="text-slate-500 italic">No comment provided</p>`
                    }
                  </div>
                `).join("")
              }
            </div>
          </div>
        </div>
      </details>
    `;
  }).join("");

  list.querySelectorAll("details[data-exp-key]").forEach((det) => {
    det.addEventListener("toggle", () => {
      const k = det.dataset.expKey;
      if (det.open) expandedSpeakerIds.add(k);
      else expandedSpeakerIds.delete(k);
    });
  });
}

function setAdminStandingsRound(round) {
  adminStandingsRound = round === "r2" ? "r2" : "r1";
  if ($("admin-standings-tab-r1")) {
    $("admin-standings-tab-r1").className = adminStandingsRound === "r1"
      ? "px-3 py-1 rounded-md text-xs font-semibold bg-indigo-600 text-white"
      : "px-3 py-1 rounded-md text-xs font-semibold text-slate-300 hover:text-white";
  }
  if ($("admin-standings-tab-r2")) {
    $("admin-standings-tab-r2").className = adminStandingsRound === "r2"
      ? "px-3 py-1 rounded-md text-xs font-semibold bg-amber-500 text-slate-950"
      : "px-3 py-1 rounded-md text-xs font-semibold text-slate-300 hover:text-white";
  }
  renderAdminLeaderboardControls();
  renderAdminConfidentialResults();
}

onEvent("admin-standings-tab-r1", "click", () => setAdminStandingsRound("r1"));
onEvent("admin-standings-tab-r2", "click", () => setAdminStandingsRound("r2"));

function renderAdminConfidentialResults() {
  if (!isAdminUnlocked) return;
  const round = adminStandingsRound;
  const { rows, totalValidVotes, uniqueJudgeCount } = calculateAdminStandings(round);
  if ($("admin-stat-speakers")) $("admin-stat-speakers").textContent = rows.length;
  if ($("admin-stat-votes")) $("admin-stat-votes").textContent = totalValidVotes;
  if ($("admin-stat-judges")) $("admin-stat-judges").textContent = uniqueJudgeCount;
  renderAdminResultsList(rows, round);
}

// =========================================================================
// 11. JUDGE PORTAL (#judge — 3-CRITERIA SCORING ONLY, NO LIVE RESULTS)
// =========================================================================
const savedJudgeName = safeStorageGet("yp_judge_name");
if (savedJudgeName && $("judge-name-input")) $("judge-name-input").value = savedJudgeName;

function resetPendingJudgeCriteria() {
  pendingJudgeCriteria = { content: null, delivery: null, communication: null };
}

function subscribeMyJudgeScores(judgeId) {
  if (judgeOwnScoresUnsub) {
    judgeOwnScoresUnsub();
    judgeOwnScoresUnsub = null;
  }
  const q = query(collection(db, "judgeScores"), where("judgeId", "==", judgeId));
  judgeOwnScoresUnsub = onSnapshot(
    q,
    (snap) => {
      myJudgeScores = snap.docs.map((d) => ({ id: d.id, ...d.data(), round: getDocRound(d.data(), d.id) }));
      renderJudgeWorkspace();
    },
    (err) => showToast(`Could not load your scores: ${err.message}`, true)
  );
}

function unlockJudgeSession(name, silent = false) {
  currentJudge = { id: slugify(name), name };
  safeStorageSet("yp_judge_name", name);
  safeSessionSet("yp_judge_session", JSON.stringify(currentJudge));
  isJudgeUnlocked = true;
  resetPendingJudgeCriteria();
  pendingJudgeKey = "";
  if ($("judge-passcode")) $("judge-passcode").value = "";
  $("judge-login")?.classList.add("hidden");
  $("judge-panel")?.classList.remove("hidden");
  if ($("judge-welcome-name")) $("judge-welcome-name").textContent = `Signed in as ${name}`;

  subscribeMyJudgeScores(currentJudge.id);
  renderPublicLeaderboard();
  renderJudgeWorkspace();
  if (!silent) showToast(`Welcome, ${name}!`);
}

function attemptJudgeLogin() {
  const errEl = $("judge-login-err");
  if (errEl) errEl.classList.add("hidden");

  const name = normalizeText($("judge-name-input")?.value || "");
  const pass = $("judge-passcode")?.value || "";

  if (name.length < 2) {
    if (errEl) {
      errEl.textContent = "Please enter your name.";
      errEl.classList.remove("hidden");
    }
    return;
  }
  if (pass !== JUDGE_PASSCODE && pass !== ADMIN_PASSCODE) {
    if (errEl) {
      errEl.textContent = "Incorrect judge passcode.";
      errEl.classList.remove("hidden");
    }
    return;
  }

  unlockJudgeSession(name, false);
}

onEvent("judge-login-btn", "click", attemptJudgeLogin);
onEvent("judge-passcode", "keydown", (e) => {
  if (e.key === "Enter") attemptJudgeLogin();
});

onEvent("judge-logout-btn", "click", () => {
  if (judgeOwnScoresUnsub) {
    judgeOwnScoresUnsub();
    judgeOwnScoresUnsub = null;
  }
  safeSessionRemove("yp_judge_session");
  isJudgeUnlocked = false;
  currentJudge = { id: "", name: "" };
  myJudgeScores = [];
  resetPendingJudgeCriteria();
  pendingJudgeKey = "";
  $("judge-panel")?.classList.add("hidden");
  $("judge-login")?.classList.remove("hidden");
  renderPublicLeaderboard();
});

function getMyJudgeRecordFor(speakerId, round = getActiveRound()) {
  return myJudgeScores.find((j) => j.speakerId === speakerId && getDocRound(j, j.id) === round) || null;
}

async function submitJudgeCriteriaScore(speaker, criteria) {
  if (!currentJudge.id || isSubmittingJudgeScore) return;
  const round = getActiveRound();

  if (!isJudgeScoringActiveFor(speaker.id)) {
    return showToast("You can only score a participant while they are actively speaking on stage.", true);
  }
  if (getMyJudgeRecordFor(speaker.id, round)) {
    return showToast(`Your ${getRoundLabel(round)} score for ${speaker.name} is already confirmed.`, true);
  }

  const content = Number(criteria.content);
  const delivery = Number(criteria.delivery);
  const communication = Number(criteria.communication);
  if (
    !Number.isInteger(content) || content < 1 || content > 10 ||
    !Number.isInteger(delivery) || delivery < 1 || delivery > 10 ||
    !Number.isInteger(communication) || communication < 1 || communication > 10
  ) {
    return showToast("Please rate all 3 criteria (Content, Delivery, Communication) from 1 to 10.", true);
  }

  const meanScore = (content + delivery + communication) / 3;

  isSubmittingJudgeScore = true;
  renderJudgeWorkspace();

  try {
    const docId = `${round}__${speaker.id}__${currentJudge.id}`;
    const scoreRef = doc(db, "judgeScores", docId);

    await runTransaction(db, async (tx) => {
      const existing = await tx.get(scoreRef);
      if (existing.exists()) {
        throw new Error("ALREADY_CONFIRMED");
      }
      tx.set(scoreRef, {
        round,
        speakerId: speaker.id,
        speakerName: speaker.name,
        judgeId: currentJudge.id,
        judgeName: currentJudge.name,
        content,
        delivery,
        communication,
        score: Number(meanScore.toFixed(4)),
        updatedAt: serverTimestamp()
      });
    });

    resetPendingJudgeCriteria();
    pendingJudgeKey = "";
    showToast(`Confirmed ${meanScore.toFixed(2)}/10 for ${speaker.name} (${getRoundLabel(round)})!`);
  } catch (err) {
    if (err.message === "ALREADY_CONFIRMED") {
      resetPendingJudgeCriteria();
      showToast(`Your ${getRoundLabel(round)} score for ${speaker.name} is already confirmed.`, true);
    } else {
      showToast(`Could not confirm score: ${err.message}`, true);
    }
  } finally {
    isSubmittingJudgeScore = false;
    renderJudgeWorkspace();
  }
}

function renderJudgeWorkspace() {
  if (!isJudgeUnlocked) return;

  const round = getActiveRound();
  const roundSpeakers = getSpeakersForRound(round);
  const banner = $("judge-stage-banner");
  const { speaker: active, serial: activeSerial } = getSpeakerById(eventConfig.activeSpeakerId);

  if (banner) {
    if (!active) {
      resetPendingJudgeCriteria();
      pendingJudgeKey = "";
      banner.classList.add("hidden");
    } else {
      const currentKey = `${round}:${active.id}`;
      if (pendingJudgeKey !== currentKey) {
        resetPendingJudgeCriteria();
        pendingJudgeKey = currentKey;
      }

      banner.classList.remove("hidden");
      if ($("judge-stage-round")) $("judge-stage-round").textContent = getRoundLabel(round);
      if ($("judge-stage-serial")) $("judge-stage-serial").textContent = `Serial #${activeSerial}`;
      if ($("judge-stage-name")) $("judge-stage-name").textContent = `${active.name} (${active.portfolio || "Delegate"})`;
      if ($("judge-stage-timer")) $("judge-stage-timer").textContent = formatTime(getRemainingSeconds());

      const container = $("judge-stage-scores");
      const canScoreNow = isJudgeScoringActiveFor(active.id);
      const myRec = getMyJudgeRecordFor(active.id, round);

      if (container) {
        if (!canScoreNow) {
          container.innerHTML = `
            <div class="bg-slate-950/70 border border-amber-500/30 rounded-xl p-4 text-center text-xs text-amber-300">
              Participant is staged for ${getRoundLabel(round)} — 3-criteria scoring unlocks automatically as soon as Admin starts the speech.
            </div>
          `;
        } else if (myRec) {
          const meanVal = getJudgeRecordMean(myRec);
          const has3 = Number(myRec.content) >= 1 && Number(myRec.delivery) >= 1 && Number(myRec.communication) >= 1;
          container.innerHTML = `
            <div class="bg-emerald-950/60 border border-emerald-500/50 rounded-xl p-4 space-y-3">
              <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div>
                  <p class="text-sm font-bold text-emerald-300">${getRoundLabel(round)} Score Confirmed &amp; Locked ✓</p>
                  <p class="text-xs text-emerald-200/80">Your final rating for ${escapeHtml(active.name)} has been recorded.</p>
                </div>
                <span class="self-start sm:self-auto text-lg font-bold px-3.5 py-1.5 rounded-lg bg-emerald-500/20 text-emerald-200 border border-emerald-500/40">
                  Mean: ${meanVal !== null ? meanVal.toFixed(2) : "-"} / 10
                </span>
              </div>
              ${has3 ? `
                <div class="grid grid-cols-3 gap-2 text-center pt-2 border-t border-emerald-800/60">
                  <div class="bg-slate-950/60 rounded-lg p-2">
                    <span class="text-[10px] uppercase text-slate-400 block">Content</span>
                    <span class="text-sm font-bold text-emerald-200">${Number(myRec.content)} / 10</span>
                  </div>
                  <div class="bg-slate-950/60 rounded-lg p-2">
                    <span class="text-[10px] uppercase text-slate-400 block">Delivery</span>
                    <span class="text-sm font-bold text-emerald-200">${Number(myRec.delivery)} / 10</span>
                  </div>
                  <div class="bg-slate-950/60 rounded-lg p-2">
                    <span class="text-[10px] uppercase text-slate-400 block">Communication</span>
                    <span class="text-sm font-bold text-emerald-200">${Number(myRec.communication)} / 10</span>
                  </div>
                </div>
              ` : ""}
            </div>
          `;
        } else {
          const cVal = pendingJudgeCriteria.content;
          const dVal = pendingJudgeCriteria.delivery;
          const mVal = pendingJudgeCriteria.communication;
          const allSelected = Boolean(cVal && dVal && mVal);
          const previewMean = allSelected ? ((cVal + dVal + mVal) / 3).toFixed(2) : null;

          const criteriaHtml = JUDGE_CRITERIA.map((crit) => {
            const chosen = pendingJudgeCriteria[crit.key];
            const pills = Array.from({ length: 10 }, (_, i) => {
              const val = i + 1;
              const picked = chosen === val;
              return `
                <button type="button" data-crit-key="${crit.key}" data-crit-val="${val}" ${isSubmittingJudgeScore ? "disabled" : ""}
                  class="py-2 rounded-lg font-bold text-sm border transition ${
                    picked
                      ? "bg-amber-500 border-amber-300 text-slate-950 ring-2 ring-amber-400/60 scale-105"
                      : "bg-slate-950 border-slate-700 text-slate-200 hover:border-amber-400"
                  }">${val}</button>
              `;
            }).join("");

            return `
              <div class="bg-slate-950/60 border border-slate-800 rounded-xl p-3.5 space-y-2.5">
                <div class="flex items-center justify-between gap-2">
                  <div>
                    <p class="text-sm font-bold text-white">${crit.label}</p>
                    <p class="text-[11px] text-slate-400">${crit.desc}</p>
                  </div>
                  <span class="text-xs font-bold px-2.5 py-1 rounded-md ${
                    chosen ? "bg-amber-500/20 text-amber-300 border border-amber-500/40" : "bg-slate-800 text-slate-400"
                  }">
                    ${chosen ? `${chosen} / 10` : "Not rated"}
                  </span>
                </div>
                <div class="grid grid-cols-5 sm:grid-cols-10 gap-1.5">${pills}</div>
              </div>
            `;
          }).join("");

          const confirmBarHtml = `
            <div class="pt-2 flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-t border-slate-800/80">
              <div class="text-xs text-slate-300 space-y-0.5">
                <p>
                  Content: <strong class="text-amber-300">${cVal ?? "—"}</strong> •
                  Delivery: <strong class="text-amber-300">${dVal ?? "—"}</strong> •
                  Communication: <strong class="text-amber-300">${mVal ?? "—"}</strong>
                </p>
                <p class="text-slate-400">
                  ${allSelected
                    ? `Your ${getRoundLabel(round)} Mean: <strong class="text-emerald-300 text-sm">${previewMean} / 10</strong> (click Confirm to lock)`
                    : `Rate all 3 criteria above to calculate your mean and unlock Confirm.`
                  }
                </p>
              </div>
              <button type="button" id="judge-confirm-score-btn" ${!allSelected || isSubmittingJudgeScore ? "disabled" : ""}
                class="bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 disabled:cursor-not-allowed text-white font-semibold px-5 py-2.5 rounded-xl text-sm transition shadow-lg shadow-emerald-950/50 whitespace-nowrap">
                ${isSubmittingJudgeScore
                  ? "Confirming..."
                  : allSelected
                    ? `Confirm Score (${previewMean}/10)`
                    : "Rate All 3 to Confirm"
                }
              </button>
            </div>
          `;

          container.innerHTML = criteriaHtml + confirmBarHtml;

          container.querySelectorAll("button[data-crit-key]").forEach((btn) => {
            btn.addEventListener("click", () => {
              pendingJudgeCriteria[btn.dataset.critKey] = Number(btn.dataset.critVal);
              renderJudgeWorkspace();
            });
          });

          const confirmBtn = $("judge-confirm-score-btn");
          if (confirmBtn) {
            confirmBtn.addEventListener("click", () => submitJudgeCriteriaScore(active, pendingJudgeCriteria));
          }
        }
      }
    }
  }

  const listContainer = $("judge-speaker-list");
  if (!listContainer) return;
  const queryText = ($("judge-speaker-search")?.value || "").trim().toLowerCase();
  const indexed = roundSpeakers.map((s) => ({
    speaker: s,
    serial: getSpeakerSerial(s, speakers.findIndex((x) => x.id === s.id))
  }));
  const filtered = indexed.filter(({ speaker, serial }) =>
    String(serial).includes(queryText.replace("#", "")) ||
    (speaker.name || "").toLowerCase().includes(queryText) ||
    (speaker.portfolio || "").toLowerCase().includes(queryText)
  );

  const standbyNote = !active
    ? `<div class="bg-slate-950/70 border border-slate-800 rounded-xl p-4 text-center text-xs text-slate-400">
         <span class="text-slate-200 font-semibold">${getRoundLabel(round)} Standby:</span> 3-criteria scoring unlocks in the spotlight card above when the next speaker starts.
       </div>`
    : "";

  if (filtered.length === 0) {
    listContainer.innerHTML = standbyNote + `<p class="text-sm text-slate-400 py-4 text-center">${
      round === "r2" && roundSpeakers.length === 0
        ? "Round 2 finalists have not been selected yet."
        : "No participants found."
    }</p>`;
    return;
  }

  listContainer.innerHTML = standbyNote + filtered.map(({ speaker: s, serial }) => {
    const myRec = getMyJudgeRecordFor(s.id, round);
    const myMean = myRec ? getJudgeRecordMean(myRec) : null;
    const status = getSpeakerStatus(s.id, round);
    const canScoreNow = isJudgeScoringActiveFor(s.id);

    let statusPill = `<span class="text-[10px] font-medium px-2 py-0.5 rounded-full bg-slate-800 text-slate-400">Waiting</span>`;
    let borderCls = "bg-slate-950/60 border-slate-800";

    if (status === "live" && myMean !== null) {
      statusPill = `<span class="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/40">NOW SPEAKING — CONFIRMED</span>`;
      borderCls = "bg-emerald-950/20 border-emerald-500/40";
    } else if (status === "live" && canScoreNow) {
      statusPill = `<span class="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 animate-pulse">SCORING LIVE ABOVE ↑</span>`;
      borderCls = "bg-indigo-950/35 border-indigo-500/50";
    } else if (status === "live") {
      statusPill = `<span class="text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-500/20 text-amber-300">STAGED — STARTING SOON</span>`;
      borderCls = "bg-indigo-950/20 border-indigo-500/40";
    } else if (status === "completed") {
      statusPill = `<span class="text-[10px] font-medium px-2 py-0.5 rounded-full bg-slate-800 text-slate-400">Spoken ✓</span>`;
      borderCls = "bg-slate-950/40 border-slate-800/70 opacity-85";
    }

    const scoreBadge = myMean !== null
      ? `<span class="text-xs font-bold px-2.5 py-1 rounded-lg bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">Confirmed: ${myMean.toFixed(2)}/10 ✓</span>`
      : status === "completed"
        ? `<span class="text-xs text-slate-500">Not scored</span>`
        : `<span class="text-xs text-slate-500">${canScoreNow ? "Rate 3 criteria above ↑" : "Locked until called"}</span>`;

    return `
      <div class="p-3.5 rounded-xl border ${borderCls} flex items-center justify-between gap-3 flex-wrap">
        <div class="flex items-center gap-2.5 min-w-0">
          <span class="w-8 h-8 rounded-lg bg-slate-800 text-slate-200 text-xs font-bold flex items-center justify-center shrink-0">#${serial}</span>
          <div class="min-w-0">
            <div class="flex items-center gap-2 flex-wrap">
              <span class="font-semibold text-white text-sm">${escapeHtml(s.name)}</span>
              ${statusPill}
            </div>
            <p class="text-xs text-slate-400 truncate">${escapeHtml(s.portfolio || "Delegate")}</p>
          </div>
        </div>
        <div class="shrink-0">${scoreBadge}</div>
      </div>
    `;
  }).join("");
}

onEvent("judge-speaker-search", "input", renderJudgeWorkspace);

// =========================================================================
// 12. ADMIN CONSOLE (#admin — ROUNDS, TOP 7/10 FINALISTS, CHITS, LEADERBOARDS)
// =========================================================================
function unlockAdminSession(silent = false) {
  isAdminUnlocked = true;
  safeSessionSet("yp_admin_session", "1");
  $("admin-login")?.classList.add("hidden");
  $("admin-panel")?.classList.remove("hidden");
  $("admin-login-err")?.classList.add("hidden");

  ensureAdminListeners();
  initQRSection();
  setAdminStandingsRound(getActiveRound());
  renderAdminSpeakerSelect();
  renderAdminSpeakersList();
  renderRound2FinalistsSelector();
  renderModerationTable();
  syncAllStageViews(true);
  if (!silent) showToast("Admin panel unlocked.");
}

function attemptAdminLogin() {
  const input = $("admin-passcode");
  if (!input) return;
  if (input.value === ADMIN_PASSCODE) {
    input.value = "";
    unlockAdminSession(false);
  } else {
    $("admin-login-err")?.classList.remove("hidden");
  }
}

onEvent("admin-login-btn", "click", attemptAdminLogin);
onEvent("admin-passcode", "keydown", (e) => {
  if (e.key === "Enter") attemptAdminLogin();
});

onEvent("admin-open-stage-screen-btn", "click", () => {
  const baseUrl = window.location.href.split("#")[0];
  window.open(`${baseUrl}#stage`, "_blank");
});

async function updateStageConfig(partial) {
  try {
    await setDoc(doc(db, "config", "event"), { ...eventConfig, ...partial }, { merge: true });
  } catch (err) {
    showToast(`Stage update failed: ${err.message}`, true);
  }
}

async function switchLiveRound(targetRound) {
  const next = targetRound === "r2" ? "r2" : "r1";
  if (next === getActiveRound()) return;

  if (next === "r2" && getRound2Set().size === 0) {
    showToast("Select Top 7 or Top 10 Round 2 finalists first!", true);
    $("r2-finalists-grid")?.scrollIntoView({ behavior: "smooth", block: "center" });
    return;
  }

  if (!confirm(`Switch live stage to ${getRoundLabel(next)}? This clears any currently staged speaker without deleting scores.`)) return;

  await updateStageConfig({
    activeRound: next,
    activeSpeakerId: "",
    timerState: "idle",
    timerEndAtMs: 0,
    timerRemainingSec: getSpeechDurationSec()
  });

  setAdminStandingsRound(next);
  showToast(`Switched live event to ${getRoundLabel(next)}!`);
}

onEvent("admin-round-btn-r1", "click", () => switchLiveRound("r1"));
onEvent("admin-round-btn-r2", "click", () => switchLiveRound("r2"));

function renderRound2FinalistsSelector() {
  if (!isAdminUnlocked) return;
  const grid = $("r2-finalists-grid");
  const countBadge = $("r2-finalists-count");
  if (!grid) return;

  const r2Set = getRound2Set();
  if (countBadge) countBadge.textContent = `${r2Set.size} finalist(s) selected`;

  if (speakers.length === 0) {
    grid.innerHTML = `<p class="text-xs text-slate-500 col-span-full py-3 text-center">Add participants first to select Round 2 finalists.</p>`;
    return;
  }

  const { rows: r1Rows } = calculateAdminStandings("r1");

  grid.innerHTML = r1Rows.map((r, idx) => {
    const selected = r2Set.has(r.id);
    return `
      <button type="button" data-toggle-r2="${r.id}"
        class="toggle-r2-btn text-left p-2.5 rounded-xl border transition flex items-center justify-between gap-2 ${
          selected
            ? "bg-amber-500/15 border-amber-400/60 text-white"
            : "bg-slate-950/60 border-slate-800 text-slate-300 hover:border-slate-600"
        }">
        <div class="min-w-0">
          <p class="text-xs font-semibold truncate">
            <span class="text-slate-400 mr-1">#${idx + 1}</span>
            <span class="text-indigo-300 font-mono mr-1">S#${r.serialNo}</span>${escapeHtml(r.name)}
          </p>
          <p class="text-[11px] text-slate-400">R1 Overall: <strong class="text-amber-300">${r.finalTotal.toFixed(2)}/10</strong></p>
        </div>
        <span class="text-[10px] font-bold px-2 py-0.5 rounded-full shrink-0 ${
          selected ? "bg-amber-400 text-slate-950" : "bg-slate-800 text-slate-400"
        }">${selected ? "R2 ✓" : "Add"}</span>
      </button>
    `;
  }).join("");

  grid.querySelectorAll(".toggle-r2-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.dataset.toggleR2;
      const set = getRound2Set();
      if (set.has(id)) set.delete(id);
      else set.add(id);
      await updateStageConfig({ round2SpeakerIds: Array.from(set) });
    });
  });
}

async function selectTopNForRound2(n) {
  const { rows } = calculateAdminStandings("r1");
  if (rows.length === 0) return showToast("Add participants first.", true);
  const picked = rows.slice(0, n).map((r) => r.id);
  await updateStageConfig({ round2SpeakerIds: picked });
  showToast(`Selected Top ${picked.length} participant(s) from Round 1 for Round 2!`);
}

onEvent("r2-select-top7-btn", "click", () => selectTopNForRound2(7));
onEvent("r2-select-top10-btn", "click", () => selectTopNForRound2(10));
onEvent("r2-select-all-btn", "click", async () => {
  if (speakers.length === 0) return showToast("No participants to select.", true);
  await updateStageConfig({ round2SpeakerIds: speakers.map((s) => s.id) });
  showToast(`Selected all ${speakers.length} participants for Round 2.`);
});
onEvent("r2-clear-btn", "click", async () => {
  if (!confirm("Clear all Round 2 finalists?")) return;
  await updateStageConfig({ round2SpeakerIds: [] });
  showToast("Round 2 finalists cleared.");
});

async function switchToChitSpeaker(speakerId) {
  const round = getActiveRound();
  if (speakerId && round === "r2" && !getRound2Set().has(speakerId)) {
    return showToast("That participant is not in the Round 2 finalists list.", true);
  }

  const completed = getCompletedSetForRound(round);
  if (eventConfig.activeSpeakerId && eventConfig.activeSpeakerId !== speakerId && eventConfig.timerState !== "idle") {
    completed.add(eventConfig.activeSpeakerId);
  }

  const completedPatch = round === "r2"
    ? { completedR2: Array.from(completed) }
    : { completedR1: Array.from(completed), completedSpeakerIds: Array.from(completed) };

  await updateStageConfig({
    ...completedPatch,
    activeSpeakerId: speakerId,
    timerState: "idle",
    timerEndAtMs: 0,
    timerRemainingSec: getSpeechDurationSec()
  });

  if (!speakerId) {
    showToast("Stage cleared.");
    return;
  }
  const { speaker: sp, serial } = getSpeakerById(speakerId);
  if (sp) {
    showToast(`Staged #${serial} ${sp.name} for ${getRoundLabel(round)}. Click Start when ready.`);
  }
}

function handleQuickChitLookup() {
  const input = $("admin-chit-search");
  if (!input) return;
  const raw = normalizeText(input.value);
  if (!raw) return showToast("Enter a Serial No. or participant name.", true);

  const round = getActiveRound();
  const pool = getSpeakersForRound(round);
  if (pool.length === 0) {
    return showToast(round === "r2" ? "Select Round 2 finalists first." : "Add participants first.", true);
  }

  let match = null;
  if (/^#?\d+$/.test(raw)) {
    const targetNum = parseInt(raw.replace("#", ""), 10);
    match = pool.find((s) => getSpeakerSerial(s, speakers.findIndex((x) => x.id === s.id)) === targetNum);
  }
  if (!match) {
    const lower = raw.toLowerCase();
    match = pool.find((s) => (s.name || "").toLowerCase() === lower) ||
      pool.find((s) => (s.name || "").toLowerCase().includes(lower));
  }

  if (!match) {
    return showToast(`No ${getRoundLabel(round)} participant found matching "${raw}".`, true);
  }

  input.value = "";
  switchToChitSpeaker(match.id);
}

onEvent("admin-chit-pick-btn", "click", handleQuickChitLookup);
onEvent("admin-chit-search", "keydown", (e) => {
  if (e.key === "Enter") handleQuickChitLookup();
});

// Publish / Update / Hide Separate Round 1 & Round 2 Leaderboards (Main Screen & Judge Only)
onEvent("publish-leaderboard-btn", "click", async () => {
  const round = adminStandingsRound;
  const rLabel = getRoundLabel(round);
  const { rows, totalValidVotes, uniqueJudgeCount } = calculateAdminStandings(round);
  if (rows.length === 0) {
    return showToast(round === "r2" ? "Select Round 2 finalists first." : "Add participants first.", true);
  }

  const isUpdate = Boolean(publishedLeaderboard[round]?.published);
  const desc = round === "r2"
    ? "First Place, Runner Up & all Round 2 finalists' scores"
    : "all Round 1 participants' scores (no podium cards)";
  if (!confirm(`${isUpdate ? "Update" : "Publish"} the ${rLabel} leaderboard on Main Screen & Judge portal (hidden from Audience) showing ${desc}?`)) return;

  const btn = $("publish-leaderboard-btn");
  btn.disabled = true;
  btn.textContent = "Publishing...";

  try {
    const serializedRows = rows.map((r, idx) => ({
      rank: idx + 1,
      id: r.id,
      serialNo: r.serialNo,
      name: r.name || "",
      portfolio: r.portfolio || "Delegate",
      judgeCount: r.judgeCount,
      judgeMean: Number(r.judgeMean.toFixed(2)),
      judgeWeighted: Number(r.judgeWeighted.toFixed(2)),
      avgContent: Number(r.avgContent.toFixed(2)),
      avgDelivery: Number(r.avgDelivery.toFixed(2)),
      avgCommunication: Number(r.avgCommunication.toFixed(2)),
      audienceCount: r.audienceCount,
      audienceMean: Number(r.audienceMean.toFixed(2)),
      audienceWeighted: Number(r.audienceWeighted.toFixed(2)),
      finalTotal: Number(r.finalTotal.toFixed(2))
    }));

    const payload = {
      published: true,
      publishedAtMs: Date.now(),
      topic: getRoundTopic(round),
      totalValidVotes,
      uniqueJudgeCount,
      rows: serializedRows
    };

    await setDoc(doc(db, "config", "leaderboard"), { [round]: payload }, { merge: true });

    if (eventConfig.activeSpeakerId) {
      const liveRound = getActiveRound();
      const completed = getCompletedSetForRound(liveRound);
      if (eventConfig.timerState !== "idle") completed.add(eventConfig.activeSpeakerId);
      const completedPatch = liveRound === "r2"
        ? { completedR2: Array.from(completed) }
        : { completedR1: Array.from(completed), completedSpeakerIds: Array.from(completed) };
      await updateStageConfig({
        ...completedPatch,
        activeSpeakerId: "",
        timerState: "idle",
        timerEndAtMs: 0,
        timerRemainingSec: getSpeechDurationSec()
      });
    }

    showToast(`${rLabel} Leaderboard is now LIVE on Main Screen & Judge portal (hidden from Audience)!`);
  } catch (err) {
    showToast(`Failed to publish leaderboard: ${err.message}`, true);
  } finally {
    btn.disabled = false;
    renderAdminLeaderboardControls();
  }
});

onEvent("hide-leaderboard-btn", "click", async () => {
  const round = adminStandingsRound;
  const rLabel = getRoundLabel(round);
  if (!confirm(`Hide the ${rLabel} leaderboard from Main Screen and Judge views?`)) return;
  try {
    await setDoc(doc(db, "config", "leaderboard"), {
      [round]: { ...(publishedLeaderboard[round] || {}), published: false }
    }, { merge: true });
    showToast(`${rLabel} leaderboard hidden.`);
  } catch (err) {
    showToast(`Failed to hide leaderboard: ${err.message}`, true);
  }
});

function renderAdminSpeakerSelect() {
  const sel = $("admin-speaker-select");
  if (!sel) return;
  const round = getActiveRound();
  const roundSpeakers = getSpeakersForRound(round);
  const completed = getCompletedSetForRound(round);

  sel.innerHTML = `<option value="">— No Speaker Active (${getRoundLabel(round)} Standby) —</option>` +
    roundSpeakers.map((s) => {
      const serial = getSpeakerSerial(s, speakers.findIndex((x) => x.id === s.id));
      const doneTag = completed.has(s.id) ? " ✓ Spoken" : "";
      return `<option value="${s.id}">#${serial} ${escapeHtml(s.name)} (${escapeHtml(s.portfolio || "Delegate")})${doneTag}</option>`;
    }).join("");
  sel.value = roundSpeakers.some((s) => s.id === eventConfig.activeSpeakerId) ? eventConfig.activeSpeakerId : "";
}

onEvent("admin-speaker-select", "change", async (e) => {
  await switchToChitSpeaker(e.target.value);
});

onEvent("admin-start-timer-btn", "click", async () => {
  const selectedId = $("admin-speaker-select")?.value;
  if (!selectedId) return showToast("Select a participant chit first.", true);
  const round = getActiveRound();
  const completed = getCompletedSetForRound(round);
  completed.delete(selectedId);

  const dur = getSpeechDurationSec();
  const startFrom = (eventConfig.timerState === "paused" && eventConfig.activeSpeakerId === selectedId && eventConfig.timerRemainingSec > 0)
    ? eventConfig.timerRemainingSec
    : dur;

  const completedPatch = round === "r2"
    ? { completedR2: Array.from(completed) }
    : { completedR1: Array.from(completed), completedSpeakerIds: Array.from(completed) };

  await updateStageConfig({
    ...completedPatch,
    activeSpeakerId: selectedId,
    timerState: "running",
    timerEndAtMs: Date.now() + startFrom * 1000,
    timerRemainingSec: startFrom
  });
  showToast(`${getRoundLabel(round)} (${formatTime(startFrom)}) started! Audience & Judge voting are LIVE.`);
});

onEvent("admin-pause-timer-btn", "click", async () => {
  if (!eventConfig.activeSpeakerId) return showToast("No speaker active.", true);
  if (eventConfig.timerState === "running") {
    const rem = getRemainingSeconds();
    await updateStageConfig({ timerState: "paused", timerRemainingSec: rem, timerEndAtMs: 0 });
    showToast(`Timer paused at ${formatTime(rem)}.`);
  } else if (eventConfig.timerState === "paused") {
    const rem = Math.max(0, Number(eventConfig.timerRemainingSec || 0));
    await updateStageConfig({ timerState: "running", timerEndAtMs: Date.now() + rem * 1000 });
    showToast("Timer resumed.");
  }
});

onEvent("admin-add-30s-btn", "click", async () => {
  if (!eventConfig.activeSpeakerId) return showToast("No speaker active.", true);
  const rem = getRemainingSeconds() + 30;
  if (eventConfig.timerState === "running") {
    await updateStageConfig({ timerEndAtMs: Date.now() + rem * 1000, timerRemainingSec: rem });
  } else {
    await updateStageConfig({ timerState: "paused", timerRemainingSec: rem, timerEndAtMs: 0 });
  }
  showToast("Added +30 seconds.");
});

onEvent("admin-reset-timer-btn", "click", async () => {
  if (!eventConfig.activeSpeakerId) return;
  const dur = getSpeechDurationSec();
  await updateStageConfig({
    timerState: "idle",
    timerEndAtMs: 0,
    timerRemainingSec: dur
  });
  showToast(`Timer reset to ${formatTime(dur)}.`);
});

onEvent("admin-close-stage-btn", "click", async () => {
  const round = getActiveRound();
  const completed = getCompletedSetForRound(round);
  if (eventConfig.activeSpeakerId && eventConfig.timerState !== "idle") {
    completed.add(eventConfig.activeSpeakerId);
  }
  const completedPatch = round === "r2"
    ? { completedR2: Array.from(completed) }
    : { completedR1: Array.from(completed), completedSpeakerIds: Array.from(completed) };

  await updateStageConfig({
    ...completedPatch,
    activeSpeakerId: "",
    timerState: "idle",
    timerEndAtMs: 0,
    timerRemainingSec: getSpeechDurationSec()
  });
  showToast("Speaker finished & stage closed.");
});

onEvent("cfg-auto-close", "change", async (e) => {
  await updateStageConfig({ autoCloseAtZero: e.target.checked });
  showToast(e.target.checked ? "Audience voting will auto-lock at 00:00." : "Audience voting stays open after 00:00 until closed.");
});

// Role QR Codes & Portal Links (Audience, Judge, Main Screen, Admin)
function isLocalUrl(url = "") {
  return /^(file:|https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0))/i.test(url.trim());
}

function normalizeQrUrl(raw = "") {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed) || /^file:/i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

function getActiveQrUrl() {
  const base = normalizeQrUrl($("qr-url-input")?.value || "").split("#")[0];
  if (!base) return "";
  return selectedQrRole ? `${base}#${selectedQrRole}` : base;
}

function initQRSection() {
  const urlInput = $("qr-url-input");
  if (urlInput) urlInput.value = window.location.href.split("#")[0];
  renderQRCode();
}

function renderQRCode() {
  const box = $("qr-box");
  if (!box) return;
  const targetUrl = getActiveQrUrl();
  $("qr-localhost-warning")?.classList.toggle("hidden", !isLocalUrl(targetUrl));

  const roleNames = { "": "Audience", judge: "Judge", stage: "Main Screen" };
  if ($("download-qr-btn")) {
    $("download-qr-btn").textContent = `Download ${roleNames[selectedQrRole] || "Audience"} QR (PNG)`;
  }

  box.innerHTML = "";
  if (typeof QRCode === "undefined") {
    box.innerHTML = `<p class="text-xs text-rose-600 text-center px-3 font-medium">QR library failed to load. Check internet connection or disable ad blocker, then refresh.</p>`;
    return;
  }
  if (!targetUrl) return;

  new QRCode(box, {
    text: targetUrl,
    width: 220,
    height: 220,
    colorDark: "#000000",
    colorLight: "#ffffff",
    correctLevel: QRCode.CorrectLevel.M
  });
}

document.querySelectorAll(".qr-role-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    selectedQrRole = btn.dataset.qrRole || "";
    document.querySelectorAll(".qr-role-btn").forEach((b) => {
      const active = (b.dataset.qrRole || "") === selectedQrRole;
      b.className = active
        ? "qr-role-btn px-3 py-1.5 rounded-lg text-xs font-semibold bg-indigo-600 text-white"
        : "qr-role-btn px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-800 text-slate-300 hover:text-white";
    });
    renderQRCode();
  });
});

onEvent("generate-qr-btn", "click", () => {
  const urlInput = $("qr-url-input");
  if (!urlInput) return;
  const cleanBase = normalizeQrUrl(urlInput.value).split("#")[0];
  if (!cleanBase) return showToast("Enter a valid URL first.", true);
  urlInput.value = cleanBase;
  renderQRCode();
  showToast("QR code updated.");
});

onEvent("download-qr-btn", "click", () => {
  const sourceCanvas = document.querySelector("#qr-box canvas");
  const sourceImg = document.querySelector("#qr-box img");
  if (!sourceCanvas && !sourceImg?.src) return showToast("Generate a QR code first.", true);

  const fileRole = selectedQrRole || "audience";
  const downloadDataUrl = (dataUrl) => {
    const link = document.createElement("a");
    link.href = dataUrl;
    link.download = `youth-parliament-${fileRole}-qr.png`;
    link.click();
    showToast(`${fileRole.toUpperCase()} QR PNG downloaded.`);
  };

  if (sourceCanvas) {
    const pad = 24;
    const out = document.createElement("canvas");
    out.width = sourceCanvas.width + pad * 2;
    out.height = sourceCanvas.height + pad * 2;
    const ctx = out.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, out.width, out.height);
    ctx.drawImage(sourceCanvas, pad, pad);
    downloadDataUrl(out.toDataURL("image/png"));
  } else {
    downloadDataUrl(sourceImg.src);
  }
});

onEvent("fullscreen-qr-btn", "click", () => {
  const targetUrl = getActiveQrUrl();
  if (!targetUrl || typeof QRCode === "undefined") return;

  const modalBox = $("qr-modal-box");
  if (!modalBox) return;
  modalBox.innerHTML = "";
  const qrSize = Math.min(360, Math.max(240, window.innerWidth - 96));

  new QRCode(modalBox, {
    text: targetUrl,
    width: qrSize,
    height: qrSize,
    colorDark: "#000000",
    colorLight: "#ffffff",
    correctLevel: QRCode.CorrectLevel.M
  });

  const modalTitles = {
    "": `${eventConfig.title} — Scan to Vote`,
    judge: `${eventConfig.title} — Judge Scoring Portal`,
    stage: `${eventConfig.title} — Main Stage Display`
  };
  if ($("modal-event-title")) $("modal-event-title").textContent = modalTitles[selectedQrRole] || eventConfig.title;
  if ($("modal-url-text")) $("modal-url-text").textContent = targetUrl;
  $("qr-modal")?.classList.remove("hidden");
});

onEvent("close-qr-modal", "click", () => {
  $("qr-modal")?.classList.add("hidden");
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") $("qr-modal")?.classList.add("hidden");
});

async function copyRoleLink(hashSuffix, label) {
  const base = normalizeQrUrl($("qr-url-input")?.value || "").split("#")[0];
  const fullUrl = hashSuffix ? `${base}#${hashSuffix}` : base;
  try {
    await navigator.clipboard.writeText(fullUrl);
    showToast(`Copied ${label} Link: ${fullUrl}`);
  } catch {
    prompt(`Copy this ${label} URL:`, fullUrl);
  }
}

onEvent("copy-audience-link-btn", "click", () => copyRoleLink("", "Audience"));
onEvent("copy-judge-link-btn", "click", () => copyRoleLink("judge", "Judge"));
onEvent("copy-stage-link-btn", "click", () => copyRoleLink("stage", "Main Screen"));
onEvent("copy-admin-link-btn", "click", () => copyRoleLink("admin", "Admin"));

// Event Settings, Topics, Timer Duration, Participants & Per-Round Resets
onEvent("save-config-btn", "click", async () => {
  const btn = $("save-config-btn");
  btn.disabled = true;
  btn.textContent = "Saving...";
  try {
    const newDur = Number($("cfg-speech-duration")?.value) || DEFAULT_SPEECH_DURATION_SEC;
    const topicR1 = normalizeText($("cfg-topic-r1")?.value || "");
    const topicR2 = normalizeText($("cfg-topic-r2")?.value || "");

    const patch = {
      title: normalizeText($("cfg-title")?.value || "") || "Youth Parliament",
      topic: topicR1,
      topicR1,
      topicR2,
      speechDurationSec: newDur,
      votingOpen: Boolean($("cfg-voting-open")?.checked),
      allowMultiVotes: Boolean($("cfg-allow-multi")?.checked)
    };
    if (eventConfig.timerState === "idle") {
      patch.timerRemainingSec = newDur;
    }

    await updateStageConfig(patch);
    showToast("Event settings & round topics saved!");
  } finally {
    btn.disabled = false;
    btn.textContent = "Save Settings";
  }
});

onEvent("bulk-add-btn", "click", async () => {
  const textarea = $("bulk-speakers");
  if (!textarea) return;
  const lines = textarea.value.split("\n").map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return showToast("Enter at least one participant name.", true);

  const btn = $("bulk-add-btn");
  btn.disabled = true;
  btn.textContent = "Adding...";

  try {
    let nextSerial = speakers.reduce((m, s, idx) => Math.max(m, getSpeakerSerial(s, idx)), 0);
    const batch = writeBatch(db);
    let count = 0;

    lines.forEach((line) => {
      const parsed = parseSpeakerLine(line, nextSerial + 1);
      if (!parsed) return;
      nextSerial = Math.max(nextSerial, parsed.serialNo);
      const ref = doc(collection(db, "speakers"));
      batch.set(ref, {
        serialNo: parsed.serialNo,
        order: parsed.serialNo,
        name: parsed.name,
        portfolio: parsed.portfolio
      });
      count++;
    });

    if (count > 0) {
      await batch.commit();
      textarea.value = "";
      showToast(`Added ${count} participant(s) with serial numbers.`);
    }
  } catch (err) {
    showToast(`Failed to add participants: ${err.message}`, true);
  } finally {
    btn.disabled = false;
    btn.textContent = "Add Participants";
  }
});

onEvent("seed-speakers-btn", "click", async () => {
  if (!confirm("Add 28 sample Youth Parliament participants?")) return;
  const btn = $("seed-speakers-btn");
  btn.disabled = true;
  btn.textContent = "Loading...";
  try {
    let nextSerial = speakers.reduce((m, s, idx) => Math.max(m, getSpeakerSerial(s, idx)), 0);
    const batch = writeBatch(db);
    for (let i = 1; i <= 28; i++) {
      nextSerial += 1;
      const ref = doc(collection(db, "speakers"));
      batch.set(ref, {
        serialNo: nextSerial,
        order: nextSerial,
        name: `Speaker ${String(nextSerial).padStart(2, "0")}`,
        portfolio: `Constituency ${nextSerial}`
      });
    }
    await batch.commit();
    showToast("28 sample participants added.");
  } catch (err) {
    showToast(`Failed: ${err.message}`, true);
  } finally {
    btn.disabled = false;
    btn.textContent = "Load 28 Sample";
  }
});

onEvent("reset-completed-btn", "click", async () => {
  const round = getActiveRound();
  if (!confirm(`Clear all 'Spoken ✓' badges for ${getRoundLabel(round)}?`)) return;
  if (round === "r2") {
    await updateStageConfig({ completedR2: [] });
  } else {
    await updateStageConfig({ completedR1: [], completedSpeakerIds: [] });
  }
  showToast(`${getRoundLabel(round)} spoken flags reset.`);
});

onEvent("reset-votes-btn", "click", async () => {
  const round = getActiveRound();
  const rLabel = getRoundLabel(round);
  const roundVotes = adminVotes.filter((v) => getDocRound(v, v.id) === round);
  if (roundVotes.length === 0) return showToast(`No ${rLabel} audience votes to clear.`);
  if (!confirm(`Permanently delete all ${roundVotes.length} ${rLabel} audience votes? The other round and judge scores will NOT be touched.`)) return;

  const btn = $("reset-votes-btn");
  btn.disabled = true;
  btn.textContent = "Clearing...";
  try {
    for (let i = 0; i < roundVotes.length; i += 400) {
      const batch = writeBatch(db);
      roundVotes.slice(i, i + 400).forEach((v) => batch.delete(doc(db, "votes", v.id)));
      await batch.commit();
    }
    if (speakers.length > 0) {
      const statsBatch = writeBatch(db);
      speakers.forEach((s) => {
        statsBatch.set(doc(db, "speakerStats", `${round}__${s.id}`), { round, speakerId: s.id, voteCount: 0, scoreSum: 0 });
        if (round === "r1") {
          statsBatch.set(doc(db, "speakerStats", s.id), { round: "r1", speakerId: s.id, voteCount: 0, scoreSum: 0 });
        }
      });
      await statsBatch.commit();
    }
    clearLocalVotedSpeakers(round);
    showToast(`All ${rLabel} audience votes & stats cleared.`);
  } catch (err) {
    showToast(`Reset failed: ${err.message}`, true);
  } finally {
    btn.disabled = false;
    btn.textContent = `Reset ${rLabel} Audience Votes`;
  }
});

function renderAdminSpeakersList() {
  const container = $("admin-speakers-list");
  if (!container) return;
  if (speakers.length === 0) {
    container.innerHTML = `<p class="text-xs text-slate-500 text-center py-4">No participants yet.</p>`;
    return;
  }

  const round = getActiveRound();
  const completed = getCompletedSetForRound(round);
  const r2Set = getRound2Set();

  container.innerHTML = speakers.map((s, idx) => {
    const serial = getSpeakerSerial(s, idx);
    const isDone = completed.has(s.id);
    const isActive = s.id === eventConfig.activeSpeakerId;
    const isR2Finalist = r2Set.has(s.id);
    const canStage = round === "r1" || isR2Finalist;

    return `
      <div class="flex items-center justify-between gap-2 ${
        isActive ? "bg-indigo-950/50 border-indigo-500/60" : "bg-slate-950/70 border-slate-800"
      } border rounded-lg px-2.5 py-2">
        <div class="flex items-center gap-2 min-w-0">
          <button type="button" data-edit-serial="${s.id}" data-cur-serial="${serial}"
            class="edit-serial-btn text-[11px] font-bold text-indigo-300 hover:text-amber-300 bg-slate-900 border border-slate-700 rounded px-1.5 py-0.5 shrink-0"
            title="Click to edit Serial No.">#${serial}</button>
          <div class="min-w-0">
            <p class="text-xs font-semibold text-white truncate">
              ${escapeHtml(s.name)}
              ${isR2Finalist ? `<span class="text-[9px] font-bold uppercase px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 ml-1">R2</span>` : ""}
            </p>
            <p class="text-[11px] text-slate-400 truncate">${escapeHtml(s.portfolio || "Delegate")}</p>
          </div>
        </div>
        <div class="flex items-center gap-1 shrink-0">
          <button type="button" data-stage-sp="${s.id}" ${canStage ? "" : "disabled"}
            class="stage-sp-btn px-2 py-0.5 text-[11px] font-semibold rounded disabled:opacity-30 ${
              isActive ? "bg-indigo-600 text-white" : "bg-amber-500/20 text-amber-300 hover:bg-amber-500 hover:text-slate-950"
            } transition">${isActive ? "On Stage" : "Stage"}</button>
          <button type="button" data-toggle-done="${s.id}" class="toggle-done-btn px-1.5 py-0.5 text-[11px] rounded ${
            isDone ? "bg-emerald-900/60 text-emerald-300" : "bg-slate-800 text-slate-400 hover:text-white"
          }" title="Toggle Spoken (${getRoundLabel(round)})">${isDone ? "Spoken ✓" : "Mark"}</button>
          <button type="button" data-del-sp="${s.id}" class="del-sp-btn px-1.5 py-0.5 text-[11px] text-rose-400 hover:underline">Del</button>
        </div>
      </div>
    `;
  }).join("");

  container.querySelectorAll(".stage-sp-btn").forEach((btn) => {
    btn.addEventListener("click", () => switchToChitSpeaker(btn.dataset.stageSp));
  });

  container.querySelectorAll(".edit-serial-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.dataset.editSerial;
      const cur = btn.dataset.curSerial;
      const next = prompt("Enter new Serial Number:", cur);
      if (next === null) return;
      const parsed = parseInt(next.trim(), 10);
      if (!Number.isFinite(parsed) || parsed < 1) {
        return showToast("Serial number must be a positive number.", true);
      }
      try {
        await updateDoc(doc(db, "speakers", id), { serialNo: parsed, order: parsed });
        showToast(`Updated Serial No. to #${parsed}.`);
      } catch (err) {
        showToast(`Update failed: ${err.message}`, true);
      }
    });
  });

  container.querySelectorAll(".toggle-done-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.dataset.toggleDone;
      const r = getActiveRound();
      const set = getCompletedSetForRound(r);
      if (set.has(id)) set.delete(id);
      else set.add(id);
      const patch = r === "r2"
        ? { completedR2: Array.from(set) }
        : { completedR1: Array.from(set), completedSpeakerIds: Array.from(set) };
      await updateStageConfig(patch);
    });
  });

  container.querySelectorAll(".del-sp-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!confirm("Delete this participant?")) return;
      btn.disabled = true;
      try {
        await deleteDoc(doc(db, "speakers", btn.dataset.delSp));
        showToast("Participant deleted.");
      } catch (err) {
        showToast(`Delete failed: ${err.message}`, true);
        btn.disabled = false;
      }
    });
  });
}

async function recomputeSpeakerStats(round, speakerId, overrideList) {
  let voteCount = 0;
  let scoreSum = 0;
  overrideList.forEach((v) => {
    if (getDocRound(v, v.id) === round && v.speakerId === speakerId && !v.flagged && Number(v.score) >= 1 && Number(v.score) <= 10) {
      voteCount += 1;
      scoreSum += Number(v.score);
    }
  });
  await setDoc(doc(db, "speakerStats", `${round}__${speakerId}`), {
    round,
    speakerId,
    voteCount,
    scoreSum
  });
}

function renderModerationTable() {
  const tbody = $("moderation-table-body");
  if (!tbody) return;
  const filterVal = $("mod-filter-round")?.value || "all";
  const list = filterVal === "all"
    ? adminVotes
    : adminVotes.filter((v) => getDocRound(v, v.id) === filterVal);

  if (list.length === 0) {
    tbody.innerHTML = `<tr><td colspan="6" class="py-4 text-center text-slate-500">No audience votes submitted yet.</td></tr>`;
    return;
  }

  tbody.innerHTML = list.map((v) => {
    const r = getDocRound(v, v.id);
    return `
      <tr class="${v.flagged ? "opacity-50 line-through" : ""}">
        <td class="py-2 pr-2 text-[11px]">
          <span class="px-2 py-0.5 rounded-full font-bold ${
            r === "r2" ? "bg-amber-500/20 text-amber-300" : "bg-indigo-500/20 text-indigo-300"
          }">${r.toUpperCase()}</span>
        </td>
        <td class="py-2 pr-2 text-xs font-medium">${escapeHtml(v.voterName)}</td>
        <td class="py-2 pr-2 text-xs text-indigo-300">${escapeHtml(v.speakerName)}</td>
        <td class="py-2 pr-2 text-xs font-bold text-emerald-300">${Number(v.score) || "-"}/10</td>
        <td class="py-2 pr-2 text-xs ${v.reason ? "text-slate-300" : "text-slate-500 italic"}">${v.reason ? escapeHtml(v.reason) : "No comment"}</td>
        <td class="py-2 text-right whitespace-nowrap space-x-2">
          <button data-flag-id="${v.id}" data-round="${r}" data-speaker-id="${v.speakerId}" data-flagged="${Boolean(v.flagged)}" class="flag-btn text-xs text-amber-400 hover:underline">
            ${v.flagged ? "Restore" : "Flag Spam"}
          </button>
          <button data-del-vote="${v.id}" data-round="${r}" data-speaker-id="${v.speakerId}" class="del-vote-btn text-xs text-rose-400 hover:underline">Delete</button>
        </td>
      </tr>
    `;
  }).join("");

  tbody.querySelectorAll(".flag-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const voteId = btn.dataset.flagId;
      const r = btn.dataset.round;
      const spId = btn.dataset.speakerId;
      const nextFlag = btn.dataset.flagged !== "true";
      btn.disabled = true;
      try {
        await updateDoc(doc(db, "votes", voteId), { flagged: nextFlag });
        const simulated = adminVotes.map((v) => (v.id === voteId ? { ...v, flagged: nextFlag } : v));
        await recomputeSpeakerStats(r, spId, simulated);
        showToast(nextFlag ? "Vote flagged & averages updated." : "Vote restored & averages updated.");
      } catch (err) {
        showToast(`Failed: ${err.message}`, true);
        btn.disabled = false;
      }
    });
  });

  tbody.querySelectorAll(".del-vote-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!confirm("Permanently delete this vote?")) return;
      const voteId = btn.dataset.delVote;
      const r = btn.dataset.round;
      const spId = btn.dataset.speakerId;
      btn.disabled = true;
      try {
        await deleteDoc(doc(db, "votes", voteId));
        const remaining = adminVotes.filter((v) => v.id !== voteId);
        await recomputeSpeakerStats(r, spId, remaining);
        showToast("Vote deleted & averages updated.");
      } catch (err) {
        showToast(`Failed: ${err.message}`, true);
        btn.disabled = false;
      }
    });
  });
}

onEvent("mod-filter-round", "change", renderModerationTable);

// CSV Exports (Per-Round Standings & Comments)
function downloadCsv(filename, lines) {
  const blob = new Blob(["\uFEFF" + lines.join("\n")], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

onEvent("export-csv-btn", "click", () => {
  const round = adminStandingsRound;
  const { rows } = calculateAdminStandings(round);
  if (rows.length === 0) return showToast(`No ${getRoundLabel(round)} participant data to export.`, true);

  const lines = [
    [
      "Round", "Rank", "Serial No.", "Participant", "Portfolio",
      "Judges Count", "Avg Content (/10)", "Avg Delivery (/10)", "Avg Communication (/10)",
      "Judge Mean (/10)", "Judge Score 80% (/8)",
      "Audience Votes", "Audience Mean (/10)", "Audience Score 20% (/2)",
      "Overall Score (/10)"
    ].join(",")
  ];
  rows.forEach((r, i) => {
    lines.push([
      getRoundLabel(round),
      i + 1,
      r.serialNo,
      `"${String(r.name || "").replace(/"/g, '""')}"`,
      `"${String(r.portfolio || "").replace(/"/g, '""')}"`,
      r.judgeCount,
      r.avgContent.toFixed(2),
      r.avgDelivery.toFixed(2),
      r.avgCommunication.toFixed(2),
      r.judgeMean.toFixed(2),
      r.judgeWeighted.toFixed(2),
      r.audienceCount,
      r.audienceMean.toFixed(2),
      r.audienceWeighted.toFixed(2),
      r.finalTotal.toFixed(2)
    ].join(","));
  });
  downloadCsv(`youth-parliament-${round}-standings.csv`, lines);
  showToast(`${getRoundLabel(round)} Standings CSV downloaded.`);
});

onEvent("export-comments-csv-btn", "click", () => {
  const round = adminStandingsRound;
  const roundVotes = adminVotes.filter((v) => getDocRound(v, v.id) === round);
  if (roundVotes.length === 0) return showToast(`No ${getRoundLabel(round)} audience comments to export.`, true);

  const lines = [["Round", "Speaker", "Voter", "Score (/10)", "Status", "Comment"].join(",")];
  roundVotes.forEach((v) => {
    lines.push([
      getRoundLabel(round),
      `"${String(v.speakerName || "").replace(/"/g, '""')}"`,
      `"${String(v.voterName || "").replace(/"/g, '""')}"`,
      Number(v.score) || 0,
      v.flagged ? "Flagged" : "Valid",
      `"${String(v.reason || "").replace(/"/g, '""')}"`
    ].join(","));
  });
  downloadCsv(`youth-parliament-${round}-comments.csv`, lines);
  showToast(`${getRoundLabel(round)} Comments CSV downloaded.`);
});

// =========================================================================
// 13. MAIN SCREEN (#stage) CLEAN FULLSCREEN TOGGLE
// =========================================================================
function toggleMainScreenFullscreen() {
  const docEl = document.documentElement;
  const isFs = Boolean(document.fullscreenElement || document.webkitFullscreenElement);

  if (!isFs) {
    const req = docEl.requestFullscreen || docEl.webkitRequestFullscreen || docEl.msRequestFullscreen;
    if (req) {
      Promise.resolve(req.call(docEl)).catch((err) => {
        showToast(`Fullscreen blocked by browser: ${err.message}`, true);
      });
    } else {
      showToast("Fullscreen is not supported in this browser. Press F11 on a laptop.", true);
    }
  } else {
    const exit = document.exitFullscreen || document.webkitExitFullscreen || document.msExitFullscreen;
    if (exit) {
      Promise.resolve(exit.call(document)).catch(() => {});
    }
  }
}

const stageFsBtn = $("stage-fullscreen-btn");
if (stageFsBtn) {
  stageFsBtn.addEventListener("click", toggleMainScreenFullscreen);

  const syncFsUI = () => {
    const isFs = Boolean(document.fullscreenElement || document.webkitFullscreenElement);
    stageFsBtn.textContent = isFs ? "Exit Fullscreen" : "Toggle Fullscreen";
    const hideChrome = isFs && currentRoute === "stage";
    $("app-header")?.classList.toggle("hidden", hideChrome);
  };
  document.addEventListener("fullscreenchange", syncFsUI);
  document.addEventListener("webkitfullscreenchange", syncFsUI);
}

// =========================================================================
// 14. BOOTSTRAP UI & PERSISTENT ADMIN / JUDGE TAB SESSIONS
// =========================================================================
if ($("voter-checkin-input")) $("voter-checkin-input").value = getSavedVoterName();
buildAudienceScorePills();
syncVoterCheckinUI();
applyHashRoute();
syncConfigUI();

if (safeSessionGet("yp_admin_session") === "1") {
  unlockAdminSession(true);
}

const savedJudgeSession = safeSessionGet("yp_judge_session");
if (savedJudgeSession) {
  try {
    const parsed = JSON.parse(savedJudgeSession);
    if (parsed?.name) unlockJudgeSession(parsed.name, true);
  } catch {
    safeSessionRemove("yp_judge_session");
  }
}