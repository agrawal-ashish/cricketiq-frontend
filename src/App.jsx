import { useState, useEffect, useRef, useCallback } from "react";

// ── API CONFIG ─────────────────────────────────────────────────────────────
// Questions now come from the CricketIQ API instead of being bundled here.
// Point this at wherever the API is running (see cricketiq-api/README.md).
const API_BASE_URL = "https://api.cricketiq.club";

// ── FIREBASE CONFIG (Google Sign-In) ────────────────────────────────────────
// Replace every value below with your own project's config, from:
// Firebase Console → Project Settings → General → Your apps → SDK setup and
// configuration. These values are safe to be public in client code — Firebase
// security relies on Security Rules, not on hiding this config.
import { initializeApp } from "firebase/app";
import { getAuth, GoogleAuthProvider, signInWithPopup, onAuthStateChanged, signOut } from "firebase/auth";
import { initializeFirestore, doc, getDoc, setDoc, updateDoc, onSnapshot, runTransaction, serverTimestamp, deleteField } from "firebase/firestore";

const firebaseConfig = {
  apiKey: "AIzaSyC2yyapAkZmri4JXHiLU2kFWsMYB8dUHoM",
  authDomain: "cricketiq-2bca5.firebaseapp.com",
  projectId: "cricketiq-2bca5",
  storageBucket: "cricketiq-2bca5.firebasestorage.app",
  messagingSenderId: "806707387268",
  appId: "1:806707387268:web:689b4f3f13b187e7789bd1",
};

const firebaseApp = initializeApp(firebaseConfig);
const auth = getAuth(firebaseApp);
const googleProvider = new GoogleAuthProvider();
// Long polling instead of the default streaming channel: iOS Safari (and some
// mobile networks) silently stall the streaming connection, which is why a
// phone could sit on an old question while the laptop moved on.
const db = initializeFirestore(firebaseApp, { experimentalForceLongPolling: true });

// ── MULTIPLAYER ROOMS ────────────────────────────────────────────────────────
// Room state lives in Firestore, one document per room at rooms/{code}.
// MAX_ROOM_PLAYERS includes the host — a 5-player room is the host + 4 joiners.
const MAX_ROOM_PLAYERS = 5;
const ROOM_QUESTION_COUNT = 25;      // fallback for rooms created before the picker existed
const ROOM_DEFAULT_QUESTIONS = 10;
const ROOM_MIN_QUESTIONS = 1;
const ROOM_MAX_QUESTIONS = 50;

function generateRoomCode() {
  return String(Math.floor(100000 + Math.random() * 900000)); // 6 digits, always
}

function getOrCreateLocalPlayerId() {
  // A stable per-device identity for room participation, independent of
  // Google sign-in — lets anonymous players join rooms without a sign-in
  // gate, while still being distinguishable from other players in the room.
  try {
    let id = localStorage.getItem("cricketiq_player_id");
    if (!id) {
      id = "p_" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
      localStorage.setItem("cricketiq_player_id", id);
    }
    return id;
  } catch {
    return "p_" + Math.random().toString(36).slice(2, 10); // private browsing fallback, non-persistent
  }
}

// Creates a new room, retrying on the astronomically rare chance of a code
// collision. Returns the created room's code.
async function createRoom({ playerId, playerName, questionCount = ROOM_DEFAULT_QUESTIONS }) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = generateRoomCode();
    const roomRef = doc(db, "rooms", code);
    const existing = await getDoc(roomRef);
    if (existing.exists()) continue; // extremely unlikely, but retry with a new code
    await setDoc(roomRef, {
      code,
      hostId: playerId,
      status: "waiting",
      createdAt: serverTimestamp(),
      questionIds: [],
      questionCount,
      currentQuestionIndex: 0,
      players: {
        [playerId]: { name: playerName, isHost: true, score: 0, joinedAt: serverTimestamp() },
      },
    });
    return code;
  }
  throw new Error("Couldn't create a room right now — try again.");
}

// Joins an existing room by code. Uses a transaction so two people racing to
// take the last open slot can't both succeed and overfill the room.
async function joinRoom({ code, playerId, playerName }) {
  const roomRef = doc(db, "rooms", code);
  return runTransaction(db, async (tx) => {
    const snap = await tx.get(roomRef);
    if (!snap.exists()) throw new Error("That room code doesn't exist. Check it and try again.");
    const room = snap.data();
    if (room.status !== "waiting") throw new Error("That room's match has already started.");
    const players = room.players || {};
    if (players[playerId]) return room; // already in this room (e.g., reconnecting) — fine
    if (Object.keys(players).length >= MAX_ROOM_PLAYERS) {
      throw new Error("That room is full (5 players max).");
    }
    tx.update(roomRef, {
      [`players.${playerId}`]: { name: playerName, isHost: false, score: 0, joinedAt: serverTimestamp() },
    });
    return { ...room, players: { ...players, [playerId]: { name: playerName, isHost: false, score: 0 } } };
  });
}

function leaveRoom({ code, playerId }) {
  const roomRef = doc(db, "rooms", code);
  return updateDoc(roomRef, { [`players.${playerId}`]: deleteField() }).catch(() => {});
  // Failure here (e.g., room already deleted) is fine to ignore — leaving is best-effort.
}

// Lets a player flag themselves as ready in the lobby. Purely a status the
// whole room can see — the host can still start with 2+ players.
function setPlayerReady({ code, playerId, ready }) {
  return updateDoc(doc(db, "rooms", code), { [`players.${playerId}.ready`]: !!ready });
}

const ROOM_TIMER_SECONDS = 20; // matches solo mode's per-question timer

// Fetches the shared question set (once, from the host's device) and writes
// it into the room so every player reads the exact same set of questions in the
// exact same order — clients never fetch their own independent set.
async function startRoomGame({ code }) {
  const roomRef = doc(db, "rooms", code);
  const snap = await getDoc(roomRef);
  if (!snap.exists()) throw new Error("This room no longer exists.");
  const room = snap.data();
  const count = Math.min(Math.max(parseInt(room.questionCount, 10) || ROOM_QUESTION_COUNT, 1), ROOM_MAX_QUESTIONS);

  const res = await fetch(`${API_BASE_URL}/api/questions/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ count }),
  });
  if (!res.ok) throw new Error("Couldn't load questions for the room.");
  const data = await res.json();
  const questions = (data.questions || []).slice(0, count);
  if (questions.length === 0) throw new Error("Couldn't load questions for the room.");

  const resetFields = {
    status: "playing",
    questions,
    currentQuestionIndex: 0,
    questionStartedAt: serverTimestamp(),
  };
  Object.keys(room.players || {}).forEach((pid) => {
    resetFields[`players.${pid}.score`] = 0;
    resetFields[`players.${pid}.wrongCount`] = 0;
    resetFields[`players.${pid}.lastAnsweredIndex`] = -1;
  });
  await updateDoc(roomRef, resetFields);
}

// Host-only: advances the room to the next question, or marks it finished if
// that was the last one. Uses a transaction guarded on the expected current
// index, so if two triggers fire close together (everyone-answered AND the
// timer expiring, say), only the first one actually does anything — the
// second sees the index no longer matches and safely no-ops.
async function advanceRoomQuestion({ code, expectedIndex, totalQuestions }) {
  const roomRef = doc(db, "rooms", code);
  return runTransaction(db, async (tx) => {
    const snap = await tx.get(roomRef);
    if (!snap.exists()) return;
    const room = snap.data();
    if (room.currentQuestionIndex !== expectedIndex) return; // someone else already advanced it
    const nextIndex = expectedIndex + 1;
    if (nextIndex >= totalQuestions) {
      tx.update(roomRef, { status: "finished" });
    } else {
      tx.update(roomRef, { currentQuestionIndex: nextIndex, questionStartedAt: serverTimestamp() });
    }
  });
}

// questionStartedAt is a Firestore server timestamp (or, for a write that hasn't
// round-tripped yet, a local estimate of one). Older rooms stored plain numbers.
function roomStartMs(room) {
  const v = room && room.questionStartedAt;
  if (!v) return null;
  if (typeof v === "number") return v;
  if (typeof v.toMillis === "function") return v.toMillis();
  return null;
}

// ── ADSENSE CONFIG ───────────────────────────────────────────────────────────
// Replace with your real publisher ID once AdSense approves your site
// (AdSense dashboard → Account → Account information). Create ad units there
// too, and replace the two slot IDs below with the real ones for each unit.
// Everything ad-related stays completely inactive — no ad calls, no empty ad
// boxes — until you replace this placeholder, so this is safe to ship now.
const ADSENSE_CLIENT_ID = "ca-pub-XXXXXXXXXXXXXXXX";
const ADSENSE_ENABLED = ADSENSE_CLIENT_ID !== "ca-pub-XXXXXXXXXXXXXXXX";
const AD_SLOT_HOME = "XXXXXXXXXX";   // ad unit slot ID for the home screen strip
const AD_SLOT_RESULT = "XXXXXXXXXX"; // ad unit slot ID for the results screen strip

// Reusable display-ad "strip" — renders nothing at all until ADSENSE_ENABLED
// is true, so there's no empty/broken-looking ad box before you're approved.
function AdStrip({ slot }) {
  const pushedRef = useRef(false);
  useEffect(() => {
    if (!ADSENSE_ENABLED || pushedRef.current) return;
    try {
      pushedRef.current = true;
      (window.adsbygoogle = window.adsbygoogle || []).push({});
    } catch (e) {
      console.error("AdSense push failed:", e);
    }
  }, []);

  if (!ADSENSE_ENABLED) return null;

  return (
    <ins className="adsbygoogle"
      style={{ display: "block", width: "100%", minHeight: 90 }}
      data-ad-client={ADSENSE_CLIENT_ID}
      data-ad-slot={slot}
      data-ad-format="auto"
      data-full-width-responsive="true"
    />
  );
}

// Shuffle options PER question at runtime so correct answer is random position
function prepareQuestion(q) {
  const shuffled = [...q.opts].sort(() => Math.random() - 0.5);
  return { ...q, shuffledOpts: shuffled, correctIdx: shuffled.indexOf(q.ans) };
}

const CAT_META = {
  "Rules & Format":        { color:"#60a5fa", icon:"🏏" },
  "Records & Stats":       { color:"#ef4444", icon:"📊" },
  "World Cup - ODI":       { color:"#34d399", icon:"🏆" },
  "World Cup - T20":       { color:"#a78bfa", icon:"🚀" },
  "IPL":                   { color:"#ec4899", icon:"💎" },
  "Teams & History":       { color:"#fbbf24", icon:"📜" },
  "Grounds & Trivia":      { color:"#38bdf8", icon:"🏟" },
  "Legends & Players":     { color:"#f59e0b", icon:"👑" },
  "Women's Cricket":       { color:"#fb7185", icon:"⭐" },
  "Domestic Cricket":      { color:"#22d3ee", icon:"🏛" },
  "Captains & Leadership": { color:"#facc15", icon:"🎖" },
  "Bowling Styles":        { color:"#c084fc", icon:"🎯" },
  "Rivalries & Trophies":  { color:"#f97316", icon:"🔥" },
  "Cricket Terminology":   { color:"#60a5fa", icon:"📖" },
};

const shuffle = a => [...a].sort(() => Math.random() - 0.5);
const MAX_WRONG = 3;

// ── PARTICLE SYSTEM ──────────────────────────────────────────────────────────
function Particles({ trigger, color }) {
  const [particles, setParticles] = useState([]);
  useEffect(() => {
    if (!trigger) return;
    const p = Array.from({ length: 18 }, (_, i) => ({
      id: Date.now() + i, x: 50 + (Math.random() - 0.5) * 60,
      vx: (Math.random() - 0.5) * 8, vy: -(Math.random() * 6 + 3),
      size: Math.random() * 8 + 4, color,
      shape: ["●","★","✦","◆"][Math.floor(Math.random()*4)]
    }));
    setParticles(p);
    const t = setTimeout(() => setParticles([]), 1200);
    return () => clearTimeout(t);
  }, [trigger]);
  return (
    <div style={{ position:"absolute", inset:0, pointerEvents:"none", overflow:"hidden", zIndex:50 }}>
      {particles.map(p => (
        <div key={p.id} style={{
          position:"absolute", left:`${p.x}%`, top:"50%",
          fontSize: p.size, color: p.color,
          animation:`particleFly 1.2s forwards`,
          "--vx": `${p.vx * 20}px`, "--vy": `${p.vy * 20}px`,
        }}>{p.shape}</div>
      ))}
    </div>
  );
}

// ── RIPPLE BUTTON ─────────────────────────────────────────────────────────────
function RippleBtn({ children, onClick, className, disabled, style }) {
  const ref = useRef();
  const handleClick = (e) => {
    if (disabled) return;
    const btn = ref.current;
    const r = btn.getBoundingClientRect();
    const size = Math.min(Math.max(r.width, r.height) * 2, 220);
    const ripple = document.createElement("span");
    ripple.style.cssText = `position:absolute;border-radius:50%;background:rgba(255,255,255,0.25);
      width:${size}px;height:${size}px;
      left:${e.clientX-r.left-size/2}px;
      top:${e.clientY-r.top-size/2}px;
      animation:rippleAnim 0.6s linear forwards;pointer-events:none;`;
    btn.appendChild(ripple);
    setTimeout(() => ripple.remove(), 600);
    onClick && onClick(e);
  };
  return (
    <button ref={ref} onClick={handleClick} className={className} disabled={disabled} style={{ position:"relative", overflow:"hidden", ...style }}>
      {children}
    </button>
  );
}

const GOOGLE_G = (
  <svg width="18" height="18" viewBox="0 0 18 18" style={{ flexShrink:0 }}>
    <path fill="#4285F4" d="M17.64 9.2c0-.64-.06-1.25-.16-1.84H9v3.48h4.84a4.14 4.14 0 0 1-1.8 2.72v2.26h2.9c1.7-1.57 2.7-3.88 2.7-6.62z"/>
    <path fill="#34A853" d="M9 18c2.43 0 4.47-.8 5.96-2.18l-2.9-2.26c-.8.54-1.83.86-3.06.86-2.35 0-4.34-1.59-5.05-3.72H.96v2.33A9 9 0 0 0 9 18z"/>
    <path fill="#FBBC05" d="M3.95 10.7A5.4 5.4 0 0 1 3.67 9c0-.59.1-1.17.28-1.7V4.97H.96A9 9 0 0 0 0 9c0 1.45.35 2.83.96 4.03l2.99-2.33z"/>
    <path fill="#EA4335" d="M9 3.58c1.32 0 2.51.46 3.44 1.35l2.58-2.58C13.46.89 11.43 0 9 0A9 9 0 0 0 .96 4.97l2.99 2.33C4.66 5.17 6.65 3.58 9 3.58z"/>
  </svg>
);
// One Continue-with-Google button for the whole app.
function GoogleBtn({ onClick, working, className = "" }) {
  return (
    <RippleBtn className={"sg-google-btn " + className} onClick={onClick} disabled={working}>
      {GOOGLE_G}
      {working ? "Signing in…" : "Continue with Google"}
    </RippleBtn>
  );
}


// ── CIRCULAR TIMER ────────────────────────────────────────────────────────────
function CircularTimer({ total=20, onExpire }) {
  const [t, setT] = useState(total);
  const ref = useRef();
  useEffect(() => {
    setT(total);
    ref.current = setInterval(() => {
      setT(prev => {
        if (prev <= 1) { clearInterval(ref.current); onExpire && onExpire(); return 0; }
        return prev - 1;
      });
    }, 1000);
    return () => clearInterval(ref.current);
  }, [total]);
  const pct = t / total;
  const r = 24, circ = 2 * Math.PI * r;
  const color = t > 10 ? "#4ADE80" : t > 5 ? "#FBBF24" : "#F87171";
  return (
    <div style={{ position:"relative", width:64, height:64, flexShrink:0 }}>
      <svg width="64" height="64" style={{ transform:"rotate(-90deg)" }}>
        <circle cx="32" cy="32" r={r} fill="none" stroke="rgba(43,55,88,0.8)" strokeWidth="4" />
        <circle cx="32" cy="32" r={r} fill="none" stroke={color} strokeWidth="4"
          strokeDasharray={circ} strokeDashoffset={circ * (1 - pct)}
          style={{ transition:"stroke-dashoffset 0.9s linear, stroke 0.5s" }} />
      </svg>
      <span style={{ position:"absolute", inset:0, display:"flex", alignItems:"center", justifyContent:"center",
        fontFamily:"var(--f-disp)", fontSize:22, color, lineHeight:1 }}>{t}</span>
    </div>
  );
}

// ── LOGO ─────────────────────────────────────────────────────────────────────
// One mark, used everywhere (nav, splash, share card, favicon, app icons).
const LOGO_MARK_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="50" cy="50" r="50" fill="#C8FF4D"/><g transform="rotate(40 50 50)"><rect x="39" y="14" width="22" height="48" rx="6" fill="#E8913F"/><rect x="39" y="14" width="9" height="48" rx="4" fill="#F5B06A" opacity=".55"/><rect x="46" y="60" width="8" height="24" rx="3.5" fill="#0B1020"/><rect x="46" y="68" width="8" height="2.4" fill="#C8FF4D" opacity=".7"/><rect x="46" y="74" width="8" height="2.4" fill="#C8FF4D" opacity=".7"/></g><circle cx="73" cy="74" r="9.5" fill="#E5383B"/><path d="M66.6 70.5c4 1.6 8.8 1.6 12.8 0M66.6 77.5c4-1.6 8.8-1.6 12.8 0" stroke="#fff" stroke-width="1.6" fill="none" stroke-linecap="round"/></svg>';
function LogoMark({ size = 34, className = "" }) {
  return <img className={className} src={"data:image/svg+xml;utf8," + encodeURIComponent(LOGO_MARK_SVG)} width={size} height={size} alt="" draggable="false" />;
}

// ── SCORE POP ─────────────────────────────────────────────────────────────────
function ScorePop({ value, visible }) {
  return visible ? (
    <div style={{ position:"absolute", top:"-20px", right:"10px", fontFamily:"var(--f-disp)",
      fontSize:22, color:"#C8FF4D", animation:"scorePop 0.8s forwards", pointerEvents:"none", zIndex:60 }}>
      +{value}
    </div>
  ) : null;
}

// ═══════════════════════════════════════════════════════════════════════════════
// HOME SCREEN
// ═══════════════════════════════════════════════════════════════════════════════
// ═══════════════════════════════════════════════════════════════════════════════
// PLAY MODE MODAL — shown the instant "Play now" is tapped
// ═══════════════════════════════════════════════════════════════════════════════
function PlayModeModal({ onPlayOffline, onPlayRoom, onClose }) {
  return (
    <div className="pm-overlay" onClick={onClose}>
      <div className="pm-modal" onClick={e => e.stopPropagation()}>
        <div className="pm-title">CHOOSE YOUR MATCH</div>
        <RippleBtn className="pm-card pm-card-offline" onClick={onPlayOffline}>
          <span className="pm-card-icon">🏏</span>
          <span className="pm-card-text">
            <span className="pm-card-heading pm-heading-offline">SOLO INNINGS</span>
            <span className="pm-card-sub">Play on your own. 3 lives, endless questions</span>
          </span>
        </RippleBtn>
        <RippleBtn className="pm-card pm-card-room" onClick={onPlayRoom}>
          <span className="pm-card-icon">👥</span>
          <span className="pm-card-text">
            <span className="pm-card-heading pm-heading-room">CREATE OR JOIN ROOM</span>
            <span className="pm-card-sub">Compete live with up to 5 friends</span>
          </span>
        </RippleBtn>
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════════
// ROOM SCREEN — create/join, then the live lobby while players gather
// ═══════════════════════════════════════════════════════════════════════════════
// ── You / Career page ──────────────────────────────────────────────────
function CountUp({ value, suffix = "" }) {
  const [v, setV] = useState(0);
  useEffect(() => {
    const reduce = typeof window !== "undefined" && window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduce || !value) { setV(value); return; }
    let raf, t0;
    const step = (t) => {
      if (t0 == null) t0 = t;
      const k = Math.min(1, (t - t0) / 700);
      setV(Math.round(value * (1 - Math.pow(1 - k, 3))));
      if (k < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [value]);
  return <>{v}{suffix}</>;
}

const PF_LOCK = (
  <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
);
const PF_AWARD = (
  <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="8" r="6"/><path d="M15.48 12.89 17 22l-5-3-5 3 1.52-9.11"/></svg>
);
const PF_TRASH = (
  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v6M14 11v6"/></svg>
);

const BADGE_THEME = {
  "first-innings": ["#C8FF4D", "#4D7A00"],
  "half-century":  ["#7DD3FC", "#0369A1"],
  "century":       ["#FDE68A", "#B45309"],
  "hat-trick":     ["#C4B5FD", "#5B21B6"],
  "sharp-eye":     ["#86EFAC", "#15803D"],
  "marathon":      ["#FDBA74", "#C2410C"],
  "on-fire":       ["#FCA5A5", "#B91C1C"],
  "know-it-all":   ["#F9A8D4", "#9D174D"],
  "veteran":       ["#67E8F9", "#0E7490"],
};
function badgeProgress(id, st) {
  const map = {
    "first-innings": [st.gamesPlayed, 1], "half-century": [st.bestScore, 50], "century": [st.bestScore, 100],
    "hat-trick": [st.bestStreak, 3], "marathon": [st.gamesPlayed, 5], "on-fire": [st.bestStreak, 7],
    "know-it-all": [st.totalCorrect, 100], "veteran": [st.gamesPlayed, 25],
  };
  const m = map[id]; if (!m) return null; // Sharp Eye is per-match, no running total
  return { cur: Math.min(m[0], m[1]), max: m[1] };
}
function BadgeGlyph({ id }) {
  const f = "#fff";
  switch (id) {
    case "first-innings": return <g fill="none" stroke={f} strokeWidth="3.5" strokeLinecap="round"><circle cx="60" cy="60" r="17"/><path d="M47 51Q60 60 47 69M73 51Q60 60 73 69"/></g>;
    case "half-century": return <text x="60" y="73" textAnchor="middle" fontSize="40" fill={f} style={{ fontFamily: "var(--f-disp)" }}>50</text>;
    case "century": return <text x="60" y="71" textAnchor="middle" fontSize="31" fill={f} style={{ fontFamily: "var(--f-disp)" }}>100</text>;
    case "hat-trick": return <g stroke={f} strokeWidth="4" strokeLinecap="round"><path d="M48 46V76M60 46V76M72 46V76"/><path d="M46 44H62M58 44H74" strokeWidth="3"/></g>;
    case "sharp-eye": return <g fill="none" stroke={f} strokeWidth="3.5"><circle cx="60" cy="60" r="19"/><circle cx="60" cy="60" r="11"/><circle cx="60" cy="60" r="3.5" fill={f}/></g>;
    case "marathon": return <g fill="none" stroke={f} strokeWidth="3.5" strokeLinecap="round"><path d="M44 48h32a12 12 0 0 1 0 24H44a12 12 0 0 1 0-24z"/><path d="M48 55h24a5 5 0 0 1 0 10H48a5 5 0 0 1 0-10z" opacity=".7"/></g>;
    case "on-fire": return <path fill={f} d="M60 38C64 49 75 53 73 67C72 76 66 81 60 81C53 81 47 76 47 67C47 60 51 58 53 51C56 55 58 56 58 51C58 47 58 43 60 38Z"/>;
    case "know-it-all": return <g fill="none" stroke={f} strokeWidth="3.5" strokeLinecap="round"><path d="M60 41a15 15 0 0 0-8 27v5h16v-5a15 15 0 0 0-8-27z"/><path d="M54 80h12M56 86h8"/></g>;
    case "veteran": return <g><path fill="none" stroke={f} strokeWidth="3.5" strokeLinejoin="round" d="M60 38L79 46V62C79 73 71 80 60 84C49 80 41 73 41 62V46Z"/><path fill={f} d="M60 50l3.2 6.6 7.2 1-5.2 5 1.3 7.2-6.5-3.5-6.5 3.5 1.3-7.2-5.2-5 7.2-1z"/></g>;
    default: return null;
  }
}
function BadgeMedal({ id, earned, size = 112, uid }) {
  const [c1, c2] = BADGE_THEME[id] || ["#C8FF4D", "#4D7A00"];
  const g1 = `bm-r-${uid}`, g2 = `bm-f-${uid}`;
  return (
    <svg className={`pf-medal ${earned ? "pf-medal-on" : "pf-medal-off"}`} width={size} height={size} viewBox="0 0 120 120" style={{ "--c1": c1, "--c2": c2 }} aria-hidden="true">
      <defs>
        <linearGradient id={g1} x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor={earned ? c1 : "#4B5675"}/><stop offset=".5" stopColor="#fff" stopOpacity={earned ? ".9" : ".15"}/><stop offset="1" stopColor={earned ? c2 : "#2B3758"}/></linearGradient>
        <radialGradient id={g2} cx=".35" cy=".3" r=".9"><stop offset="0" stopColor={earned ? c1 : "#3A4466"}/><stop offset="1" stopColor={earned ? c2 : "#1B2440"}/></radialGradient>
      </defs>
      <circle cx="60" cy="60" r="56" fill={`url(#${g1})`} />
      <circle cx="60" cy="60" r="49" fill="#0B1020" opacity=".55" />
      <circle cx="60" cy="60" r="45" fill={`url(#${g2})`} />
      <ellipse cx="46" cy="38" rx="26" ry="14" fill="#fff" opacity={earned ? ".22" : ".06"} transform="rotate(-24 46 38)" />
      <g opacity={earned ? 1 : .35}><BadgeGlyph id={id} /></g>
      {!earned && <g transform="translate(93 93)"><circle r="12" fill="#0B1020" stroke="#2B3758" strokeWidth="2"/><g transform="translate(-7 -8) scale(.6)" fill="none" stroke="#9AA5C4" strokeWidth="3" strokeLinecap="round"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></g></g>}
    </svg>
  );
}
function tiltMove(e) {
  if (e.pointerType === "touch") return;
  const el = e.currentTarget, r = el.getBoundingClientRect();
  const x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height;
  el.style.setProperty("--rx", ((0.5 - y) * 14).toFixed(2) + "deg");
  el.style.setProperty("--ry", ((x - 0.5) * 16).toFixed(2) + "deg");
  el.style.setProperty("--mx", (x * 100).toFixed(1) + "%");
  el.style.setProperty("--my", (y * 100).toFixed(1) + "%");
}
function tiltEnd(e) {
  const el = e.currentTarget;
  ["--rx", "--ry"].forEach(k => el.style.setProperty(k, "0deg"));
  el.style.setProperty("--mx", "50%"); el.style.setProperty("--my", "0%");
}
function BadgeCard({ badge, earned, progress, index, onOpen }) {
  const [c1, c2] = BADGE_THEME[badge.id];
  return (
    <button
      className={`pf-bcard ${earned ? "pf-bcard-on" : ""}`}
      style={{ "--c1": c1, "--c2": c2, "--i": index }}
      onPointerMove={tiltMove} onPointerLeave={tiltEnd} onClick={() => onOpen(badge.id)}
      aria-label={`${badge.label}: ${earned ? "unlocked" : "locked"}. ${badge.description}`}
    >
      <span className="pf-bcard-glare" />
      <span className="pf-bcard-medal"><BadgeMedal id={badge.id} earned={earned} uid={"c" + badge.id} /></span>
      <span className="pf-bcard-name">{badge.label}</span>
      <span className="pf-bcard-desc">{badge.description}</span>
      {earned
        ? <span className="pf-chip">UNLOCKED</span>
        : progress
          ? <span className="pf-prog"><span className="pf-prog-bar"><i style={{ width: `${(progress.cur / progress.max) * 100}%` }} /></span><span className="pf-prog-txt">{progress.cur} / {progress.max}</span></span>
          : <span className="pf-chip pf-chip-off">LOCKED</span>}
    </button>
  );
}
function BadgeModal({ badge, earned, progress, onClose }) {
  const [c1, c2] = BADGE_THEME[badge.id];
  useEffect(() => {
    const k = (e) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);
  const bits = useRef(Array.from({ length: 30 }, (_, i) => {
    const a = (i / 30) * Math.PI * 2 + (i % 3) * 0.2, d = 90 + (i * 37 % 70);
    return { x: Math.cos(a) * d, y: Math.sin(a) * d - 20, s: 5 + (i * 7 % 6), c: i % 3 === 0 ? c1 : i % 3 === 1 ? c2 : "#fff", t: (i * 29 % 25) / 100 };
  })).current;
  return (
    <div className="pf-mo-overlay" onClick={onClose} role="dialog" aria-modal="true" aria-label={badge.label}>
      <div className="pf-mo-card" onClick={e => e.stopPropagation()} style={{ "--c1": c1, "--c2": c2 }}>
        <button className="pf-mo-x" onClick={onClose} aria-label="Close">✕</button>
        <div className="pf-mo-stage" onPointerMove={tiltMove} onPointerLeave={tiltEnd}>
          <div className="pf-mo-glow" />
          {earned && bits.map((b, i) => <span key={i} className="pf-bit" style={{ "--x": b.x + "px", "--y": b.y + "px", width: b.s, height: b.s, background: b.c, animationDelay: b.t + "s" }} />)}
          <div className="pf-mo-medal"><BadgeMedal id={badge.id} earned={earned} size={180} uid="modal" /></div>
        </div>
        <p className="pf-mo-state">{earned ? "BADGE UNLOCKED" : "LOCKED"}</p>
        <h3 className="pf-mo-name">{badge.label}</h3>
        <p className="pf-mo-desc">{badge.description}</p>
        {!earned && progress && (
          <div className="pf-mo-prog">
            <span className="pf-prog-bar pf-prog-lg"><i style={{ width: `${(progress.cur / progress.max) * 100}%` }} /></span>
            <span className="pf-prog-txt">{progress.cur} / {progress.max}. {progress.max - progress.cur} to go</span>
          </div>
        )}
        {!earned && !progress && <p className="pf-mo-hint">Play a match and answer at least 4 questions with 80% right.</p>}
      </div>
    </div>
  );
}

function ProfileScreen({ stats, user, authReady, onHub, onRooms, onRanks, onPlay, onSignOut, onReset }) {
  const [signInStatus, setSignInStatus] = useState("idle");
  const [showReset, setShowReset] = useState(false);
  const [openBadge, setOpenBadge] = useState(null);
  useEffect(() => {
    if (!showReset) return;
    const k = (e) => { if (e.key === "Escape") setShowReset(false); };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [showReset]);
  const signIn = async () => {
    setSignInStatus("working");
    try { await signInWithPopup(auth, googleProvider); setSignInStatus("idle"); }
    catch (err) { console.error("Google sign-in failed:", err); setSignInStatus("error"); }
  };

  const played = stats.totalCorrect + stats.totalWrong;
  const accuracy = played ? Math.round((stats.totalCorrect / played) * 100) : 0;
  const avgScore = stats.pointsGames ? Math.round(stats.totalPoints / stats.pointsGames) : null;
  const maxScore = Math.max(1, ...stats.history.map(h => h.score));
  const name = user?.displayName || user?.email || "You";
  const first = (name || "Y")[0].toUpperCase();

  const topRow = [
    ["Matches", stats.gamesPlayed, ""],
    ["Top score", stats.bestScore, ""],
    ["Accuracy", accuracy, "%"],
    ["Best streak", stats.bestStreak, ""],
  ];
  const moreRow = [
    ["Correct", stats.totalCorrect, "", "pf-good"],
    ["Incorrect", stats.totalWrong, "", "pf-bad"],
    ["Avg score", avgScore, "", ""],
    ["Total points", stats.pointsGames ? stats.totalPoints : null, "", ""],
  ];
  const dateLabel = (iso) => { try { return new Date(iso).toLocaleDateString(undefined, { day:"numeric", month:"short", year:"numeric" }); } catch { return ""; } };

  return (
    <div className="hn-root">
      <div className="hn-floodlight" />
      <TopNav active="you" onHub={onHub} onRooms={onRooms} onYou={() => {}} onRanks={onRanks} user={user} onSignOut={onSignOut} authReady={authReady} />

      <main className="pf-main">
        <div className="pf-head pf-reveal">
          <div className="pf-avatar">
            {user?.photoURL
              ? <img src={user.photoURL} alt="" referrerPolicy="no-referrer" />
              : <span>{user ? first : "Y"}</span>}
          </div>
          <div className="pf-head-text">
            <h1 className="pf-h1">{user ? name : "YOUR CAREER"}</h1>
            <p className="pf-sub">{user ? "Your career · saved to your account" : "Log in to start building your career."}</p>
          </div>
        </div>

        {authReady && !user ? (
          <div className="pf-login pf-reveal" style={{ animationDelay: ".08s" }}>
            <p className="pf-login-title">Your stats live here</p>
            <p className="pf-login-body">Log in with Google and every match you play is counted: matches, top score, accuracy, streaks and badges. It follows you across devices.</p>
            <GoogleBtn onClick={signIn} working={signInStatus === "working"} />
            {signInStatus === "error" && <p className="pf-login-err">Couldn't sign in. Check that popups aren't blocked, then try again.</p>}
          </div>
        ) : !authReady ? null : (
          <>
            <div className="pf-grid">
              {topRow.map(([label, value, suffix], i) => (
                <div key={label} className="pf-stat pf-reveal" style={{ animationDelay: `${i * 0.06}s` }}>
                  <p className="pf-stat-lbl">{label}</p>
                  <p className="pf-stat-val"><CountUp value={value} suffix={suffix} /></p>
                </div>
              ))}
            </div>
            <div className="pf-grid pf-grid-sm">
              {moreRow.map(([label, value, suffix, tone], i) => (
                <div key={label} className="pf-stat pf-stat-sm pf-reveal" style={{ animationDelay: `${0.24 + i * 0.05}s` }}>
                  <p className="pf-stat-lbl">{label}</p>
                  <p className={`pf-stat-val ${tone}`}>{value == null ? "—" : <CountUp value={value} suffix={suffix} />}</p>
                </div>
              ))}
            </div>

            <section className="pf-section pf-reveal" style={{ animationDelay: ".3s" }}>
              <h2 className="pf-h2">Badges <span className="pf-count">{stats.badges.length}/{BADGES.length}</span></h2>
              <div className="pf-badges">
                {BADGES.map((b, i) => (
                  <BadgeCard key={b.id} badge={b} index={i} earned={stats.badges.includes(b.id)} progress={badgeProgress(b.id, stats)} onOpen={setOpenBadge} />
                ))}
              </div>
            </section>

            <section className="pf-section pf-reveal" style={{ animationDelay: ".36s" }}>
              <h2 className="pf-h2">Recent innings</h2>
              {stats.history.length === 0 ? (
                <div className="pf-empty">
                  <p>No matches yet.</p>
                  <button className="pf-cta" onClick={onPlay}>PLAY YOUR FIRST INNINGS</button>
                </div>
              ) : (
                <div className="pf-list">
                  {stats.history.slice(0, 10).map((h, i) => {
                    const tot = h.correct + h.wrong;
                    const acc = tot ? Math.round((h.correct / tot) * 100) : 0;
                    return (
                      <div key={h.date + i} className="pf-row" style={{ animationDelay: `${i * 0.04}s` }}>
                        <div className="pf-row-main">
                          <p className="pf-row-mode">{h.mode}</p>
                          <p className="pf-row-meta">{dateLabel(h.date)} · {h.correct} correct · {h.wrong} wrong · {acc}%</p>
                        </div>
                        <div className="pf-bar"><div style={{ width: `${(h.score / maxScore) * 100}%` }} /></div>
                        <span className="pf-row-score">{h.score}</span>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {stats.gamesPlayed > 0 && (
              <button className="pf-reset" onClick={() => setShowReset(true)}>
                {PF_TRASH} Reset my stats
              </button>
            )}
          </>
        )}
      </main>

      {openBadge && (() => { const b = BADGES.find(x => x.id === openBadge); return b ? (
        <BadgeModal badge={b} earned={stats.badges.includes(b.id)} progress={badgeProgress(b.id, stats)} onClose={() => setOpenBadge(null)} />
      ) : null; })()}

      {showReset && (
        <div className="pf-mo-overlay" onClick={() => setShowReset(false)} role="alertdialog" aria-modal="true" aria-label="Reset stats">
          <div className="pf-rs-card" onClick={e => e.stopPropagation()}>
            <p className="pf-rs-title">DELETE YOUR STATS?</p>
            <p className="pf-rs-body">This erases your matches, scores, badges and match history, and removes you from the leaderboards. It can't be undone.</p>
            <div className="pf-rs-actions">
              <button className="pf-rs-no" onClick={() => setShowReset(false)} autoFocus>NO, KEEP THEM</button>
              <button className="pf-rs-yes" onClick={() => { setShowReset(false); onReset(); }}>YES, DELETE</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// ── Ranks / Leaderboard page ───────────────────────────────────────────
const RK_SCOPES = [
  { id: "daily",   label: "Today",     board: "today's board" },
  { id: "weekly",  label: "This week", board: "this week's board" },
  { id: "alltime", label: "All time",  board: "the all-time board" },
];
const RK_STALE_MS = 20000;

function fmtCountdown(ms) {
  if (ms <= 0) return "any moment";
  const m = Math.floor(ms / 60000), h = Math.floor(m / 60), d = Math.floor(h / 24);
  if (d >= 1) return `${d}d ${h % 24}h`;
  if (h >= 1) return `${h}h ${m % 60}m`;
  return `${Math.max(1, m)}m`;
}

function RkAvatar({ name, photoURL, className = "" }) {
  const [bad, setBad] = useState(false);
  useEffect(() => { setBad(false); }, [photoURL]);
  return (
    <span className={`rk-av ${className}`}>
      {photoURL && !bad
        ? <img src={photoURL} alt="" referrerPolicy="no-referrer" onError={() => setBad(true)} />
        : <span>{(name || "?").trim().charAt(0).toUpperCase()}</span>}
    </span>
  );
}

const RK_CROWN = (
  <svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor" aria-hidden="true"><path d="M3 8l4.5 4L12 5l4.5 7L21 8l-2 11H5L3 8z"/></svg>
);
const RK_REFRESH = (
  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/></svg>
);

function RkPodium({ entries, loading, canJoin }) {
  // visual order: 2nd, 1st, 3rd
  return (
    <div className="rk-podium">
      {[1, 0, 2].map((idx) => {
        const e = entries[idx];
        const label = idx === 0 ? "1" : idx === 1 ? "2" : "3";
        if (!e) {
          return (
            <div key={idx} className={`rk-slot rk-slot-${idx} rk-slot-empty ${loading ? "rk-shimmer" : ""}`}>
              <span className="rk-av rk-av-ghost"><span>?</span></span>
              <p className="rk-slot-name">{loading ? "\u00A0" : "Open spot"}</p>
              <p className="rk-slot-sub">{loading ? "\u00A0" : canJoin ? "Could be you" : "Up for grabs"}</p>
              <div className="rk-block"><p className="rk-block-rank">#{label}</p></div>
            </div>
          );
        }
        return (
          <div key={idx} className={`rk-slot rk-slot-${idx} ${e.isMe ? "rk-slot-me" : ""}`} style={{ animationDelay: `${[0.12, 0, 0.24][idx]}s` }}>
            {e.isMe && <span className="rk-you">YOU</span>}
            <RkAvatar name={e.name} photoURL={e.photoURL} className={e.isMe ? "rk-av-me" : ""} />
            <p className="rk-slot-name" title={e.name}>{e.name}</p>
            <p className="rk-slot-sub">{e.matches} {e.matches === 1 ? "match" : "matches"} · {e.accuracy}%</p>
            <div className="rk-block">
              {e.rank === 1 && <span className="rk-crown">{RK_CROWN}</span>}
              <p className="rk-block-pts"><CountUp value={e.points} /></p>
              <p className="rk-block-rank">#{e.rank}</p>
            </div>
          </div>
        );
      })}
    </div>
  );
}

function RanksScreen({ user, authReady, onHub, onRooms, onProfile, onPlay, onSignOut }) {
  const [scope, setScope] = useState("weekly");
  const [boards, setBoards] = useState({});   // scope -> { data, at }
  const [meta, setMeta] = useState({});       // scope -> { loading, error }
  const [slow, setSlow] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [signInStatus, setSignInStatus] = useState("idle");
  const [copied, setCopied] = useState(false);
  const boardsRef = useRef({});
  const reqRef = useRef({});
  const uidRef = useRef(user ? user.uid : null);
  const canNativeShare = typeof navigator !== "undefined" && typeof navigator.share === "function";
  const SHARE_URL = "https://cricketiq.club";
  const SHARE_TEXT = "I'm playing CricketIQ, the cricket trivia game. Think you can beat my score? Join the leaderboard:";
  const copyLink = async () => {
    try { await navigator.clipboard.writeText(SHARE_URL); }
    catch (e) {
      try { const t = document.createElement("textarea"); t.value = SHARE_URL; document.body.appendChild(t); t.select(); document.execCommand("copy"); t.remove(); } catch (e2) {}
    }
    setCopied(true); setTimeout(() => setCopied(false), 2200);
  };
  const shareLink = async () => {
    try { await navigator.share({ title: "CricketIQ", text: SHARE_TEXT, url: SHARE_URL }); }
    catch (e) { /* cancelled */ }
  };

  const load = useCallback(async (sc) => {
    const id = (reqRef.current[sc] || 0) + 1;
    reqRef.current[sc] = id;
    setMeta(m => ({ ...m, [sc]: { loading: true, error: null } }));
    if (user) await Promise.race([flushPendingMatches(user), new Promise(r => setTimeout(r, 6000))]);
    const r = await lbRequest(`/api/leaderboard?scope=${sc}`, { user });
    if (reqRef.current[sc] !== id) return;
    if (r.ok && r.data && Array.isArray(r.data.entries)) {
      const val = { data: r.data, at: Date.now() };
      boardsRef.current = { ...boardsRef.current, [sc]: val };
      setBoards(boardsRef.current);
      setMeta(m => ({ ...m, [sc]: { loading: false, error: null } }));
    } else {
      const error = r.status === 503 ? "setup" : r.status === 0 ? "network" : (r.data && r.data.error) || "other";
      setMeta(m => ({ ...m, [sc]: { loading: false, error } }));
    }
  }, [user]);

  // a different person (or logged out) must never see the previous person's "me"
  useEffect(() => {
    const uid = user ? user.uid : null;
    if (uidRef.current !== uid) { uidRef.current = uid; boardsRef.current = {}; setBoards({}); }
  }, [user]);

  useEffect(() => {
    if (!authReady) return;
    const b = boardsRef.current[scope];
    if (!b || Date.now() - b.at > RK_STALE_MS) load(scope);
  }, [scope, authReady, user, load]);

  const cur = boards[scope];
  const curMeta = meta[scope] || { loading: !cur, error: null };
  const loadingFirst = (curMeta.loading || !authReady) && !cur;

  useEffect(() => {
    if (!loadingFirst) { setSlow(false); return; }
    const t = setTimeout(() => setSlow(true), 5000);
    return () => clearTimeout(t);
  }, [loadingFirst, scope]);

  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 30000); return () => clearInterval(t); }, []);
  const resetsAt = cur && cur.data.period ? cur.data.period.resetsAt : null;
  const expiredRef = useRef(0);
  useEffect(() => {
    if (resetsAt && now >= resetsAt && expiredRef.current !== resetsAt) { expiredRef.current = resetsAt; load(scope); }
  }, [now, resetsAt, scope, load]);

  const signIn = async () => {
    setSignInStatus("working");
    try { await signInWithPopup(auth, googleProvider); setSignInStatus("idle"); }
    catch (err) { console.error("Google sign-in failed:", err); setSignInStatus("error"); }
  };

  const data = cur ? cur.data : null;
  const entries = data ? data.entries : [];
  const me = data ? data.me : null;
  const total = data ? data.totalPlayers : 0;
  const scopeInfo = RK_SCOPES.find(x => x.id === scope);
  const idx = RK_SCOPES.findIndex(x => x.id === scope);
  const rest = entries.slice(3);
  const meInTop = entries.some(e => e.isMe);

  const emptyCopy = {
    daily:   ["Nobody has played today yet.", "Finish a solo match and you take #1 on today's board."],
    weekly:  ["No one is on this week's board yet.", "Play a match and you start the week out in front."],
    alltime: ["The all-time board is wide open.", "Every point you score counts. Be the first name here."],
  }[scope];

  let hint = null;
  if (data && total === 0) hint = { title: emptyCopy[0], body: emptyCopy[1] };
  else if (data && total === 1 && entries[0] && !entries[0].isMe && user) hint = { title: `${entries[0].name} is out in front.`, body: "Play a match and take the top spot." };
  else if (data && total === 2 && !me) hint = { title: "The podium has room.", body: "One spot is still open for the next player who scores." };

  let gapLine = null;
  if (me && data) {
    if (me.rank === 1) {
      const second = entries.find(e => e.points < me.points);
      gapLine = second ? `You lead by ${me.points - second.points} pts` : (entries.filter(e => e.points === me.points).length > 1 ? "Tied for the lead" : "You're the only player so far");
    } else {
      const above = entries.filter(e => e.points > me.points).slice(-1)[0];
      if (entries.some(e => !e.isMe && e.points === me.points)) gapLine = `Tied for #${me.rank}`;
      else if (above) gapLine = `${above.points - me.points} pts behind #${above.rank}`;
      else gapLine = "Keep climbing";
    }
  }

  const errText = {
    setup:   ["The leaderboard is still being set up.", "Check back soon."],
    network: ["Couldn't reach the server.", "Check your connection and try again."],
  }[curMeta.error] || [curMeta.error ? "Couldn't load the rankings." : "", "Try again in a moment."];

  return (
    <div className="hn-root">
      <div className="hn-floodlight" />
      <TopNav active="ranks" onHub={onHub} onRooms={onRooms} onYou={onProfile} onRanks={() => {}} user={user} onSignOut={onSignOut} authReady={authReady} />

      <main className="rk-main">
        <div className="rk-reveal">
          <h1 className="rk-h1">LEADERBOARD</h1>
          <p className="rk-sub">Total points from solo matches. Play more, score higher, climb.</p>
        </div>

        <div className="rk-tabs rk-reveal" style={{ animationDelay: ".05s" }} role="tablist">
          <span className="rk-tab-ind" style={{ transform: `translateX(${idx * 100}%)` }} />
          {RK_SCOPES.map(sc => (
            <button key={sc.id} role="tab" aria-selected={scope === sc.id} className={`rk-tab ${scope === sc.id ? "rk-tab-on" : ""}`} onClick={() => setScope(sc.id)}>{sc.label}</button>
          ))}
        </div>

        <div className="rk-meta rk-reveal" style={{ animationDelay: ".08s" }}>
          <span>{data ? `${total} ${total === 1 ? "player" : "players"}` : "\u00A0"}</span>
          <span className="rk-dot">·</span>
          <span>{scope === "alltime" ? "Never resets" : resetsAt ? `Resets in ${fmtCountdown(resetsAt - now)}` : "\u00A0"}</span>
          <button className={`rk-refresh ${curMeta.loading && cur ? "rk-spin" : ""}`} onClick={() => load(scope)} disabled={curMeta.loading} aria-label="Refresh rankings">{RK_REFRESH}</button>
        </div>

        {curMeta.error && !cur ? (
          <div className="rk-panel rk-error">
            <p className="rk-panel-title">{errText[0]}</p>
            <p className="rk-panel-body">{errText[1]}</p>
            <button className="rk-btn" onClick={() => load(scope)}>TRY AGAIN</button>
          </div>
        ) : (
          <>
            {curMeta.error && cur && <p className="rk-stale">Couldn't refresh. Showing the last results.</p>}
            <RkPodium entries={entries} loading={loadingFirst} canJoin={!me} />
            {loadingFirst && slow && <p className="rk-slow">Waking up the server. The first load can take up to 30 seconds.</p>}

            {hint && (
              <div className="rk-hint rk-reveal">
                <p className="rk-hint-title">{hint.title}</p>
                <p className="rk-hint-body">{hint.body}</p>
                {hint.action && <button className="rk-link" onClick={hint.action.fn}>{hint.action.label}</button>}
              </div>
            )}

            {rest.length > 0 && (
              <div className="rk-list">
                {rest.map((e, i) => (
                  <div key={e.rank + e.name + i} className={`rk-row ${e.isMe ? "rk-row-me" : ""}`} style={{ animationDelay: `${i * 0.035}s` }}>
                    <span className="rk-row-rank">{e.rank}</span>
                    <RkAvatar name={e.name} photoURL={e.photoURL} className={e.isMe ? "rk-av-me" : ""} />
                    <div className="rk-row-main">
                      <p className="rk-row-name">{e.name}{e.isMe && <span className="rk-you rk-you-inline">YOU</span>}</p>
                      <p className="rk-row-meta">{e.matches} {e.matches === 1 ? "match" : "matches"} · best streak {e.bestStreak}</p>
                    </div>
                    <span className="rk-row-acc">{e.accuracy}%</span>
                    <span className="rk-row-pts">{e.points}</span>
                  </div>
                ))}
              </div>
            )}

            {user && me && data && (
              <div className="rk-invite rk-reveal">
                <p className="rk-invite-title">Bring your friends.</p>
                <p className="rk-invite-body">Share <strong>cricketiq.club</strong> and see who really knows their cricket. Every friend who plays joins this board.</p>
                <div className="rk-invite-btns">
                  {canNativeShare && <button className="rk-btn" onClick={shareLink}>SHARE WITH FRIENDS</button>}
                  <button className={canNativeShare ? "rk-link rk-invite-copy" : "rk-btn"} onClick={copyLink}>{copied ? "LINK COPIED ✓" : "COPY LINK"}</button>
                </div>
              </div>
            )}

            {authReady && (
              !user ? (
                <div className="rk-panel rk-me-panel rk-reveal">
                  <div className="rk-me-text">
                    <p className="rk-panel-title">Want a spot on the board?</p>
                    <p className="rk-panel-body">Log in with Google and your solo matches count toward the rankings.</p>
                  </div>
                  <GoogleBtn className="rk-google" onClick={signIn} working={signInStatus === "working"} />
                  {signInStatus === "error" && <p className="rk-err">Couldn't sign in. Check that popups aren't blocked, then try again.</p>}
                </div>
              ) : me ? (
                <div className={`rk-panel rk-me-panel rk-me-ranked rk-reveal`}>
                  <RkAvatar name={me.name} photoURL={me.photoURL} className="rk-av-me" />
                  <div className="rk-me-text">
                    <p className="rk-me-label">YOUR RANK{!meInTop ? " · outside the top 50" : ""}</p>
                    <p className="rk-me-rank">#{me.rank}<span> of {total}</span></p>
                    <p className="rk-panel-body">{me.matches} {me.matches === 1 ? "match" : "matches"} · {me.accuracy}% accuracy{gapLine ? ` · ${gapLine}` : ""}</p>
                  </div>
                  <span className="rk-me-pts">{me.points}<small>PTS</small></span>
                </div>
              ) : data ? (
                <div className="rk-panel rk-me-panel rk-reveal">
                  <div className="rk-me-text">
                    <p className="rk-panel-title">You're not on {scopeInfo.board} yet.</p>
                    <p className="rk-panel-body">Finish a solo match and you're in.</p>
                  </div>
                  <button className="rk-btn" onClick={onPlay}>PLAY A MATCH</button>
                </div>
              ) : null
            )}

            <p className="rk-foot">Today and this week follow India time (IST): the day resets at midnight and the week on Monday. Ties go to whoever got there first.</p>
          </>
        )}
      </main>
    </div>
  );
}

function RoomScreen({ user, onExit, onSolo, onProfile, onRanks, onSignOut, onGameStart, onRequestStart }) {
  const [phase, setPhase] = useState("create-join"); // create-join | lobby
  const [joinCode, setJoinCode] = useState("");
  const [qPick, setQPick] = useState("10");   // "10" | "15" | "custom"
  const [customQ, setCustomQ] = useState("");
  const [nameInput, setNameInput] = useState("");
  const [busy, setBusy] = useState(null); // null | "create" | "join"
  const [error, setError] = useState(null);
  const [room, setRoom] = useState(null); // live room doc, once created/joined
  const [roomCode, setRoomCode] = useState(null);

  const playerId = useRef(getOrCreateLocalPlayerId()).current;
  const playerName = user?.displayName || nameInput.trim();

  // Live room updates once we're in a room. Every client — host and joiners
  // alike — watches room.status here and navigates to the quiz screen the
  // moment it flips to "playing". This was the actual bug: previously only
  // the host's own button click triggered navigation directly, so joiners'
  // screens had no mechanism to react to the game starting at all, even
  // though the underlying room data was updating correctly for everyone.
  useEffect(() => {
    if (!roomCode) return;
    const roomRef = doc(db, "rooms", roomCode);
    const unsub = onSnapshot(
      roomRef,
      (snap) => {
        if (!snap.exists()) { setError("This room no longer exists."); setPhase("create-join"); setRoomCode(null); return; }
        const data = snap.data();
        console.log("Room snapshot — players now:", Object.entries(data.players || {}).map(([id, p]) => `${p.name} (${id.slice(0,8)})`));
        setRoom(data);
        if (data.status === "playing") {
          onGameStart?.(roomCode);
        }
      },
      (err) => {
        console.error("Room listener error:", err);
        setError("Lost connection to the room. Try leaving and rejoining.");
      }
    );
    return unsub;
  }, [roomCode]);

  // Safety net: if the live listener goes quiet, poll the room every 3s so a
  // stalled phone still sees joiners and the game starting.
  useEffect(() => {
    if (!roomCode) return;
    const id = setInterval(async () => {
      try {
        const snap = await getDoc(doc(db, "rooms", roomCode));
        if (!snap.exists()) return;
        const data = snap.data();
        setRoom(data);
        if (data.status === "playing") onGameStart?.(roomCode);
      } catch { /* offline: try again next tick */ }
    }, 3000);
    return () => clearInterval(id);
  }, [roomCode]);

  // Defensive catch-up: iOS Safari (and mobile browsers generally) can
  // suspend a backgrounded tab's real-time connection to save battery —
  // e.g. exactly the case where you create a room on your phone, then
  // switch away to open it on another device to join. The write from the
  // other device succeeds either way, but the backgrounded tab's listener
  // may not hear about it until something wakes it back up. Rather than
  // relying purely on that connection to self-heal, force a fresh read the
  // moment this tab becomes visible again.
  useEffect(() => {
    if (!roomCode) return;
    const handleVisible = async () => {
      if (document.visibilityState !== "visible") return;
      try {
        const snap = await getDoc(doc(db, "rooms", roomCode));
        if (snap.exists()) {
          console.log("Tab became visible — re-synced room state");
          setRoom(snap.data());
        }
      } catch (err) {
        console.error("Visibility re-sync failed:", err);
      }
    };
    document.addEventListener("visibilitychange", handleVisible);
    return () => document.removeEventListener("visibilitychange", handleVisible);
  }, [roomCode]);

  const needsName = !user && !nameInput.trim();

  const handleCreate = async () => {
    if (needsName) { setError("Enter a name first."); return; }
    let questionCount = parseInt(qPick, 10);
    if (qPick === "custom") {
      questionCount = parseInt(customQ, 10);
      if (!Number.isInteger(questionCount) || questionCount < ROOM_MIN_QUESTIONS || questionCount > ROOM_MAX_QUESTIONS) {
        setError(`Pick between ${ROOM_MIN_QUESTIONS} and ${ROOM_MAX_QUESTIONS} questions.`);
        return;
      }
    }
    setBusy("create"); setError(null);
    try {
      const code = await createRoom({ playerId, playerName, questionCount });
      setRoomCode(code);
      setPhase("lobby");
    } catch (err) {
      setError(err.message || "Couldn't create a room right now.");
    } finally {
      setBusy(null);
    }
  };

  const handleJoin = async () => {
    if (needsName) { setError("Enter a name first."); return; }
    if (joinCode.trim().length !== 6) { setError("Room codes are 6 digits."); return; }
    setBusy("join"); setError(null);
    try {
      await joinRoom({ code: joinCode.trim(), playerId, playerName });
      setRoomCode(joinCode.trim());
      setPhase("lobby");
    } catch (err) {
      setError(err.message || "Couldn't join that room.");
    } finally {
      setBusy(null);
    }
  };

  const handleLeave = () => {
    if (roomCode) leaveRoom({ code: roomCode, playerId });
    setRoom(null); setRoomCode(null); setPhase("create-join"); setError(null);
  };

  const [copied, setCopied] = useState(false);
  const handleCopyCode = async () => {
    if (!navigator.clipboard || !roomCode) return;
    try {
      await navigator.clipboard.writeText(roomCode);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {}
  };

  const handleShareRoom = async () => {
    if (!roomCode) return;
    const text = `Join my CricketIQ room! Code: ${roomCode}`;
    const url = "https://cricketiq.club";
    if (navigator.share) {
      try { await navigator.share({ text, url }); } catch {} // AbortError on cancel — fine, ignore
    } else if (navigator.clipboard) {
      // Desktop fallback — no share sheet available, so copy instead
      try { await navigator.clipboard.writeText(`${text} — play at ${url}`); setCopied(true); setTimeout(() => setCopied(false), 2000); } catch {}
    }
  };

  if (phase === "lobby" && !room) {
    // Brief gap between setPhase("lobby") and the first Firestore snapshot
    // arriving — show a loading state instead of falling through to the
    // create/join screen, which would be a confusing flash back.
    return (
      <div className="room-root">
        <div className="room-loading">Connecting to room…</div>
      </div>
    );
  }

  if (phase === "lobby" && room) {
    const getMillis = (p) => (p.joinedAt && typeof p.joinedAt.toMillis === "function") ? p.joinedAt.toMillis() : 0;
    const players = Object.entries(room.players || {}).sort((a, b) => getMillis(a[1]) - getMillis(b[1]));
    const isHost = room.hostId === playerId;
    const me = (room.players || {})[playerId];
    const imReady = !!(me && me.ready);
    const qCount = room.questionCount || ROOM_QUESTION_COUNT;
    const canStart = players.length >= 2;

    return (
      <div className="hn-root">
        <div className="hn-floodlight" />
        <TopNav active="rooms" onHub={handleLeave} onRooms={() => {}} onYou={onProfile && (() => { handleLeave(); onProfile(); })} onRanks={onRanks && (() => { handleLeave(); onRanks(); })} user={user} onSignOut={onSignOut} />

        <main className="lob-main">
          <p className="lob-label">Room code</p>
          <button className="lob-code-box" onClick={handleCopyCode} aria-label="Copy room code">
            {roomCode}
            <span className="lob-copy-ic">{copied ? "✓" : "⧉"}</span>
          </button>

          <button className="lob-share" onClick={handleShareRoom}>↗ SHARE ROOM</button>

          <div className="lob-list">
            {players.map(([id, p]) => (
              <div key={id} className="lob-row">
                <div className="lob-left">
                  <div className="lob-avatar">{(p.name || "?").charAt(0).toUpperCase()}</div>
                  <div>
                    <p className="lob-name">{p.name}</p>
                    <p className="lob-role">{p.isHost ? "Host" : "Player"}{id === playerId ? " · You" : ""}</p>
                  </div>
                </div>
                <span className={`lob-chip ${p.ready ? "lob-chip-ready" : ""}`}>
                  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="M20 6 9 17l-5-5" /></svg>
                  {p.ready ? "Ready" : "In lobby"}
                </span>
              </div>
            ))}
          </div>

          <p className="lob-meta">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" /><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75" /></svg>
            {players.length} of {MAX_ROOM_PLAYERS} players · {qCount} questions · {ROOM_TIMER_SECONDS}s each
          </p>

          <div className="lob-cta">
            <button
              className={`lob-ready ${imReady ? "lob-ready-on" : ""}`}
              onClick={() => setPlayerReady({ code: roomCode, playerId, ready: !imReady }).catch(() => setError("Couldn't update your status. Try again."))}
            >
              {imReady ? "READY" : "MARK READY"}
            </button>
            {isHost ? (
              <>
                <RippleBtn className="lob-start" onClick={() => onRequestStart?.(roomCode)} disabled={!canStart}>
                  START MATCH
                </RippleBtn>
                {!canStart && <p className="lob-hint">Waiting for at least one more player to join.</p>}
              </>
            ) : (
              <div className="lob-waiting">Waiting for the host to start…</div>
            )}
            <button className="lob-leave" onClick={handleLeave}>← Leave room</button>
            {error && <p className="lob-error" role="alert">{error}</p>}
          </div>
        </main>
      </div>
    );
  }

  const customN = parseInt(customQ, 10);
  const customValid = Number.isInteger(customN) && customN >= ROOM_MIN_QUESTIONS && customN <= ROOM_MAX_QUESTIONS;
  const customBad = qPick === "custom" && customQ !== "" && !customValid;
  const createBlocked = qPick === "custom" && !customValid;

  return (
    <div className="hn-root">
      <div className="hn-floodlight" />
      <TopNav active="rooms" onHub={onExit} onRooms={() => {}} onYou={onProfile} onRanks={onRanks} user={user} onSignOut={onSignOut} />

      <main className="rm-main">
        <h1 className="rm-h1">ROOMS</h1>
        <p className="rm-lede">Same questions, same clock, one winner. Up to {MAX_ROOM_PLAYERS} players per room.</p>

        {!user &&
          <input
            className="rm-name"
            placeholder="Your name"
            aria-label="Your name"
            value={nameInput}
            onChange={e => setNameInput(e.target.value)}
            maxLength={20}
          />
        }

        <div className="rm-grid">
          <section className="rm-card">
            <span className="rm-card-icon rm-icon-lime">⚔</span>
            <h2 className="rm-card-title">Create a room</h2>
            <p className="rm-card-body">You get a 6-digit code to share. Highest score wins.</p>

            <div className="rm-q">
              <p className="rm-q-label">Questions per match</p>
              <div className="rm-q-row">
                {["10", "15"].map((n) => (
                  <button
                    key={n}
                    aria-pressed={qPick === n}
                    className={`rm-q-chip ${qPick === n ? "rm-q-on" : ""}`}
                    onClick={() => { setQPick(n); setError(null); }}
                  >{n}</button>
                ))}
                <button
                  aria-pressed={qPick === "custom"}
                  className={`rm-q-chip ${qPick === "custom" ? "rm-q-on" : ""}`}
                  onClick={() => { setQPick("custom"); setError(null); }}
                >Custom</button>
              </div>
              {qPick === "custom" && (
                <div className="rm-q-custom-wrap">
                  <label htmlFor="rm-custom-q" className="rm-q-custom-label">Enter question count</label>
                  <input
                    id="rm-custom-q"
                    className="rm-q-input"
                    placeholder="e.g. 12"
                    inputMode="numeric"
                    maxLength={2}
                    autoFocus
                    value={customQ}
                    aria-invalid={customBad}
                    onChange={e => { setCustomQ(e.target.value.replace(/\D/g, "").slice(0, 2)); setError(null); }}
                    onKeyDown={e => { if (e.key === "Enter" && !createBlocked) handleCreate(); }}
                  />
                  <p className={`rm-q-help ${customBad ? "rm-q-help-bad" : ""}`}>
                    Choose a whole number from {ROOM_MIN_QUESTIONS} to {ROOM_MAX_QUESTIONS}.
                  </p>
                </div>
              )}
            </div>

            <RippleBtn className="rm-btn-primary" onClick={handleCreate} disabled={!!busy || createBlocked}>
              {busy === "create" ? "CREATING…" : "CREATE ROOM"}
            </RippleBtn>
          </section>

          <section className="rm-card">
            <span className="rm-card-icon rm-icon-sky">⇥</span>
            <h2 className="rm-card-title">Join a room</h2>
            <p className="rm-card-body">Got a code from a friend? Drop it in.</p>
            <input
              className="rm-code"
              placeholder="000000"
              aria-label="Room code"
              value={joinCode}
              onChange={e => setJoinCode(e.target.value.replace(/\D/g, "").slice(0,6))}
              onKeyDown={e => { if (e.key === "Enter") handleJoin(); }}
              inputMode="numeric"
              maxLength={6}
            />
            <RippleBtn className="rm-btn-outline" onClick={handleJoin} disabled={!!busy}>
              {busy === "join" ? "JOINING…" : "JOIN ROOM"}
            </RippleBtn>
          </section>
        </div>

        {error && <p className="rm-error" role="alert">{error}</p>}

        <section className="rm-how">
          <h3 className="rm-how-title">
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" /><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75" /></svg>
            How a room works
          </h3>
          <ol className="rm-steps">
            {[
              "Create a room and pick how many questions the match runs for.",
              "Share the 6-digit code. Anyone with it lands in your lobby.",
              "When everyone is ready, the host starts and the same questions go out to all players.",
              "Highest score at the end tops the leaderboard.",
            ].map((t, i) => (
              <li key={i}><span className="rm-step-num">{i + 1}</span>{t}</li>
            ))}
          </ol>
        </section>

        <p className="rm-solo-wrap"><button className="rm-solo" onClick={onSolo}>Prefer to bat alone? Play a solo innings →</button></p>
      </main>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════════
// ROOM QUIZ SCREEN — synchronized play: everyone sees the same question,
// the room only advances once everyone's answered (or the timer runs out)
// ═══════════════════════════════════════════════════════════════════════════════
function RoomQuizScreen({ roomCode, playerId, onFinish, onLeave }) {
  const [room, setRoom] = useState(null);
  const [error, setError] = useState(null);
  const [chosen, setChosen] = useState(null);
  const [elim, setElim] = useState([]);
  const [lifelines, setLifelines] = useState({ ff: true, skip: true });
  const [preparedQ, setPreparedQ] = useState(null);
  const [popVal, setPopVal] = useState(0);
  const [showPop, setShowPop] = useState(false);
  const [streak, setStreak] = useState(0);
  const [secondsLeft, setSecondsLeft] = useState(ROOM_TIMER_SECONDS);

  const seenIndexRef = useRef(-1); // last question index we've already prepared locally
  const advanceTimeoutRef = useRef(null);
  const lastSnapRef = useRef(Date.now()); // when we last heard from Firestore
  const advanceTriedRef = useRef(-1);      // question index we've already tried to advance from

  // Live room state
  useEffect(() => {
    const roomRef = doc(db, "rooms", roomCode);
    const unsub = onSnapshot(
      roomRef,
      (snap) => {
        if (!snap.exists()) { setError("This room no longer exists."); return; }
        lastSnapRef.current = Date.now();
        setRoom(snap.data({ serverTimestamps: "estimate" }));
      },
      (err) => {
        console.error("Room quiz listener error:", err);
        setError("Lost connection to the room. Try rejoining from the home screen.");
      }
    );
    return unsub;
  }, [roomCode]);

  // Same defensive catch-up as the lobby screen — force a fresh read when
  // this tab regains focus, in case the background connection missed an
  // update while the tab was suspended.
  useEffect(() => {
    const handleVisible = async () => {
      if (document.visibilityState !== "visible") return;
      try {
        const snap = await getDoc(doc(db, "rooms", roomCode));
        if (snap.exists()) { lastSnapRef.current = Date.now(); setRoom(snap.data({ serverTimestamps: "estimate" })); }
      } catch (err) {
        console.error("Visibility re-sync failed:", err);
      }
    };
    document.addEventListener("visibilitychange", handleVisible);
    return () => document.removeEventListener("visibilitychange", handleVisible);
  }, [roomCode]);

  // Safety net: if the live listener has been quiet for a few seconds, do a
  // direct read. A phone whose connection stalls then recovers within ~3s
  // instead of sitting on an old question.
  useEffect(() => {
    const id = setInterval(async () => {
      if (Date.now() - lastSnapRef.current < 2500) return;
      try {
        const snap = await getDoc(doc(db, "rooms", roomCode));
        if (snap.exists()) { lastSnapRef.current = Date.now(); setRoom(snap.data({ serverTimestamps: "estimate" })); }
      } catch { /* offline: try again next tick */ }
    }, 3000);
    return () => clearInterval(id);
  }, [roomCode]);

  // When the shared question index changes, prepare that question locally
  // (shuffle its options) and reset this player's per-question local state.
  useEffect(() => {
    if (!room || !room.questions) return;
    if (room.status === "finished") { onFinish?.(); return; }
    if (room.currentQuestionIndex !== seenIndexRef.current) {
      seenIndexRef.current = room.currentQuestionIndex;
      const q = room.questions[room.currentQuestionIndex];
      if (q) setPreparedQ(prepareQuestion(q));
      setChosen(null);
      setElim([]);
    }
  }, [room?.currentQuestionIndex, room?.status]);

  // Synced countdown, based on the shared questionStartedAt timestamp rather
  // than each device's own clock starting fresh — keeps everyone's timer
  // showing roughly the same remaining time regardless of render timing.
  useEffect(() => {
    const startMs = roomStartMs(room);
    if (!startMs) return;
    const tick = () => {
      const elapsed = Math.floor((Date.now() - startMs) / 1000);
      setSecondsLeft(Math.max(0, ROOM_TIMER_SECONDS - elapsed));
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [room?.questionStartedAt, room?.currentQuestionIndex]);

  const me = room?.players?.[playerId];
  const isHost = room?.hostId === playerId;
  const hasAnsweredCurrent = me && (me.lastAnsweredIndex ?? -1) >= (room?.currentQuestionIndex ?? 0);

  const submitAnswer = async (idx, wasSkip) => {
    if (!room || !preparedQ || chosen !== null || secondsLeft <= 0) return;
    setChosen(idx ?? -1);
    const correct = !wasSkip && idx === preparedQ.correctIdx;
    const bonus = streak >= 4 ? 10 : streak >= 2 ? 5 : 0;
    const pts = correct ? 10 + bonus : 0;
    if (correct) { setStreak(s => s + 1); setPopVal(pts); setShowPop(true); setTimeout(() => setShowPop(false), 900); }
    else { setStreak(0); }

    const newScore = (me?.score || 0) + pts;
    const newWrong = (me?.wrongCount || 0) + (!wasSkip && !correct ? 1 : 0);
    const questionIndex = room.currentQuestionIndex;
    try {
      await updateDoc(doc(db, "rooms", roomCode), {
        [`players.${playerId}.score`]: newScore,
        [`players.${playerId}.wrongCount`]: newWrong,
        [`players.${playerId}.lastAnsweredIndex`]: questionIndex,
      });

      // If I'm the host and everyone ELSE has already answered (from the
      // most recent state I have), advance right now — don't wait for my
      // own write above to round-trip back through the snapshot listener
      // before the "has everyone answered" check gets a chance to re-run.
      // That round-trip wait is the most likely explanation for the delay:
      // when the host answers last, the room previously wouldn't advance
      // until either that round-trip completed or the timer ran out.
      {
        const othersReady = Object.entries(room.players || {})
          .filter(([id]) => id !== playerId)
          .every(([, p]) => (p.lastAnsweredIndex ?? -1) >= questionIndex);
        if (othersReady) {
          advanceRoomQuestion({ code: roomCode, expectedIndex: questionIndex, totalQuestions: room.questions.length })
            .catch(err => console.error("Immediate advance failed:", err));
        }
      }
    } catch (err) {
      console.error("Failed to submit answer:", err);
    }
  };

  const useFiftyFifty = () => {
    if (!lifelines.ff || chosen !== null || !preparedQ) return;
    setLifelines(l => ({ ...l, ff: false }));
    const wrongIdxs = [0,1,2,3].filter(i => i !== preparedQ.correctIdx);
    const toEliminate = wrongIdxs.sort(() => Math.random()-0.5).slice(0,2);
    setElim(toEliminate);
  };
  const useSkipLifeline = () => {
    if (!lifelines.skip || chosen !== null) return;
    setLifelines(l => ({ ...l, skip: false }));
    submitAnswer(null, true);
  };

  // ANY player's device watches for "everyone's answered" and advances. The
  // transaction only lets the first attempt win, so it's safe for all of them
  // to try — and the game no longer depends on the host's phone staying awake.
  useEffect(() => {
    if (!room || room.status !== "playing") return;
    const players = Object.values(room.players || {});
    if (players.length === 0) return;
    const idx = room.currentQuestionIndex;
    const allAnswered = players.every(p => (p.lastAnsweredIndex ?? -1) >= idx);
    if (allAnswered && advanceTriedRef.current !== idx) {
      advanceTriedRef.current = idx;
      advanceRoomQuestion({ code: roomCode, expectedIndex: idx, totalQuestions: room.questions.length })
        .catch(err => { advanceTriedRef.current = -1; console.error("Advance (all-answered) failed:", err); });
    }
  }, [room, roomCode]);

  // Timer-expiry fallback, on EVERY device (not just the host's). A backgrounded
  // or throttled phone used to freeze the whole room here. Non-hosts wait an
  // extra 1.5s so the host normally wins; if the host is stalled, someone
  // else moves the game on. The transaction makes duplicate attempts harmless.
  useEffect(() => {
    const startMs = roomStartMs(room);
    if (!room || room.status !== "playing" || !startMs) return;
    if (advanceTimeoutRef.current) clearTimeout(advanceTimeoutRef.current);
    const idx = room.currentQuestionIndex;
    const total = room.questions.length;
    const msRemaining = ROOM_TIMER_SECONDS * 1000 - (Date.now() - startMs);
    advanceTimeoutRef.current = setTimeout(() => {
      advanceRoomQuestion({ code: roomCode, expectedIndex: idx, totalQuestions: total })
        .catch(err => console.error("Advance (timeout) failed:", err));
    }, Math.max(0, msRemaining) + (isHost ? 0 : 1500));
    return () => clearTimeout(advanceTimeoutRef.current);
  }, [room?.currentQuestionIndex, room?.questionStartedAt, isHost, roomCode]);

  if (error) {
    return (
      <div className="qs-root">
        <p className="room-error">{error}</p>
        <RippleBtn className="room-primary-btn" onClick={onLeave}>BACK TO HOME</RippleBtn>
      </div>
    );
  }

  if (!room || !preparedQ) {
    return <div className="room-root"><div className="room-loading">Loading match…</div></div>;
  }

  const q = preparedQ;
  const catMeta = CAT_META[q?.cat] || { color:"#60a5fa", icon:"🏏" };
  const labels = ["A","B","C","D"];
  const players = Object.entries(room.players || {});
  const answeredIds = players.filter(([id,p]) => (p.lastAnsweredIndex ?? -1) >= room.currentQuestionIndex).map(([id]) => id);
  const totalQ = room.questions.length;
  const pendingCount = players.length - answeredIds.length;

  return (
    <div className="qs-root">
      <div className="qs-topbar">
        <div className="qs-ll-mini-row">
          <RippleBtn className={`qs-ll-mini ${!lifelines.ff ? "qs-ll-mini-used" : ""}`} onClick={useFiftyFifty} disabled={!lifelines.ff || chosen !== null}>
            <span className="qs-ll-mini-icon">50:50</span>
            {!lifelines.ff && <div className="qs-ll-mini-strike" />}
          </RippleBtn>
          <RippleBtn className={`qs-ll-mini ${!lifelines.skip ? "qs-ll-mini-used" : ""}`} onClick={useSkipLifeline} disabled={!lifelines.skip || chosen !== null}>
            <span className="qs-ll-mini-icon">⏭ SKIP</span>
            {!lifelines.skip && <div className="qs-ll-mini-strike" />}
          </RippleBtn>
        </div>
        <div className="qs-topbar-spacer" />
        <div className="qs-score-wrap">
          <ScorePop value={popVal} visible={showPop} />
          <div className="qs-score">{me?.score || 0} <span>PTS</span></div>
        </div>
      </div>

      <div className="room-progress-track">
        <div className="room-progress-fill" style={{ width: `${((room.currentQuestionIndex + 1) / totalQ) * 100}%` }} />
      </div>

      <div className="qs-card-wrap">
        <div className="qs-card-top">
          <div className="qs-cat-badge" style={{ "--cc": catMeta.color }}>
            <span>{catMeta.icon}</span> {q.cat.toUpperCase()}
          </div>
          <div style={{ position:"relative", width:64, height:64, flexShrink:0 }}>
            <svg width="64" height="64" style={{ transform:"rotate(-90deg)" }}>
              <circle cx="32" cy="32" r="24" fill="none" stroke="rgba(43,55,88,0.8)" strokeWidth="4" />
              <circle cx="32" cy="32" r="24" fill="none" stroke={secondsLeft > 10 ? "#4ADE80" : secondsLeft > 5 ? "#FBBF24" : "#F87171"} strokeWidth="4"
                strokeDasharray={2*Math.PI*24} strokeDashoffset={2*Math.PI*24*(1-secondsLeft/ROOM_TIMER_SECONDS)}
                style={{ transition:"stroke-dashoffset 0.9s linear, stroke 0.5s" }} />
            </svg>
            <span style={{ position:"absolute", inset:0, display:"flex", alignItems:"center", justifyContent:"center",
              fontFamily:"var(--f-disp)", fontSize:22, color: secondsLeft > 10 ? "#4ADE80" : secondsLeft > 5 ? "#FBBF24" : "#F87171", lineHeight:1 }}>{secondsLeft}</span>
          </div>
        </div>
        <div className="qs-qnum" style={{ color: catMeta.color }}>QUESTION {room.currentQuestionIndex + 1}</div>
        <div className="qs-qtext">{q.q}</div>
      </div>

      <div className="qs-options">
        {q.shuffledOpts.map((opt, idx) => {
          const isElim = elim.includes(idx);
          const isChosen = chosen === idx;
          const isCorrect = (chosen !== null) && idx === q.correctIdx;
          const isWrong = isChosen && idx !== q.correctIdx;
          let state = "idle";
          if (isElim) state = "elim";
          else if (isCorrect) state = "correct";
          else if (isWrong) state = "wrong";
          else if (chosen !== null) state = "dim";
          return (
            <RippleBtn key={idx} className={`qs-opt qs-opt-${state}`} style={{ "--cc": catMeta.color }}
              onClick={() => submitAnswer(idx, false)} disabled={isElim || chosen !== null || secondsLeft <= 0}>
              <span className={`qs-opt-label qs-opt-label-${state}`}>{labels[idx]}</span>
              <span className="qs-opt-text" style={isElim ? { textDecoration:"line-through", color:"#475569" } : {}}>{opt}</span>
              {isCorrect && <span className="qs-opt-check">✓</span>}
              {isWrong && <span className="qs-opt-cross">✗</span>}
            </RippleBtn>
          );
        })}
      </div>

      {hasAnsweredCurrent &&
        <div className="room-waiting-block">
          <div className="room-waiting-text">{pendingCount > 0 ? `Waiting for ${pendingCount} more player${pendingCount === 1 ? "" : "s"} to answer…` : "Everyone's in. Next question…"}</div>
          <div className="room-waiting-avatars">
            {players.map(([id, p]) => (
              <div key={id} className={`room-waiting-avatar ${answeredIds.includes(id) ? "room-waiting-avatar-done" : ""}`}>
                {(p.name || "?")[0].toUpperCase()}
              </div>
            ))}
          </div>
        </div>
      }
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════════
// ROOM LEADERBOARD — shown to everyone once the match ends
// ═══════════════════════════════════════════════════════════════════════════════
function RoomLeaderboardScreen({ roomCode, playerId, onBackHome }) {
  const [room, setRoom] = useState(null);

  useEffect(() => {
    const roomRef = doc(db, "rooms", roomCode);
    const unsub = onSnapshot(roomRef, (snap) => { if (snap.exists()) setRoom(snap.data()); }, () => {});
    return unsub;
  }, [roomCode]);

  if (!room) return <div className="room-root"><div className="room-loading">Loading results…</div></div>;

  const ranked = Object.entries(room.players || {})
    .map(([id, p]) => ({ id, ...p }))
    .sort((a, b) => (b.score||0) - (a.score||0));

  return (
    <div className="rs-root">
      <div className="lb-trophy">🏆</div>
      <div className="lb-title">MATCH RESULTS</div>
      <div className="lb-room-code">Room {roomCode.slice(0,3)} {roomCode.slice(3)}</div>

      <div className="lb-list">
        {ranked.map((p, i) => (
          <div key={p.id} className={`lb-row ${i === 0 ? "lb-row-first" : ""}`}>
            <div className="lb-rank" style={{ color: i === 0 ? "#C8FF4D" : "#9AA5C4" }}>{i + 1}</div>
            <div className="lb-avatar" style={i === 0 ? { background:"#C8FF4D", color:"#0B1020" } : undefined}>
              {(p.name || "?")[0].toUpperCase()}
            </div>
            <div className="lb-name">{p.name}</div>
            {p.isHost && <div className="lb-host">Host</div>}
            <div className="lb-score" style={{ color: i === 0 ? "#C8FF4D" : "#F5F7FF" }}>{p.score || 0}</div>
          </div>
        ))}
      </div>

      <RippleBtn className="rs-cta" onClick={onBackHome}>🏠 BACK TO HOME</RippleBtn>
    </div>
  );
}

const NAV_ITEMS = [
  { id: "hub", label: "Home" },
  { id: "rooms", label: "Rooms" },
  { id: "live", label: "Live", soon: true },
  { id: "news", label: "News", soon: true },
  { id: "podcasts", label: "Podcasts", soon: true },
  { id: "ranks", label: "Ranks" },
  { id: "you", label: "Your stats" },
];

function TopNav({ active, onHub, onRooms, onYou, onRanks, user, onSignOut, authReady = true }) {
  const [signInStatus, setSignInStatus] = useState("idle"); // idle | working | error
  const handleSignIn = async () => {
    setSignInStatus("working");
    try {
      await signInWithPopup(auth, googleProvider);
    } catch (err) {
      console.error("Google sign-in failed:", err);
      setSignInStatus("error");
    }
  };
  useEffect(() => {
    if (signInStatus !== "error") return;
    const t = setTimeout(() => setSignInStatus("idle"), 4000);
    return () => clearTimeout(t);
  }, [signInStatus]);

  // Tapping the user chip opens a small confirm menu instead of signing out
  // immediately — signing out is a deliberate second action from there.
  const [showLogoutMenu, setShowLogoutMenu] = useState(false);
  const userMenuRef = useRef(null);
  useEffect(() => {
    if (!showLogoutMenu) return;
    const handleOutside = (e) => {
      if (userMenuRef.current && !userMenuRef.current.contains(e.target)) {
        setShowLogoutMenu(false);
      }
    };
    document.addEventListener("mousedown", handleOutside);
    document.addEventListener("touchstart", handleOutside);
    return () => {
      document.removeEventListener("mousedown", handleOutside);
      document.removeEventListener("touchstart", handleOutside);
    };
  }, [showLogoutMenu]);

  // Hub and Rooms are live. The rest show a "coming soon" note until they
  // have real data behind them.
  const [menuOpen, setMenuOpen] = useState(false);
  const [soonLabel, setSoonLabel] = useState(null);
  const soonTimer = useRef(null);
  const flashSoon = (label) => {
    setSoonLabel(label);
    clearTimeout(soonTimer.current);
    soonTimer.current = setTimeout(() => setSoonLabel(null), 2600);
  };
  useEffect(() => () => clearTimeout(soonTimer.current), []);
  const goNav = (item) => {
    setMenuOpen(false);
    if (item.id === "hub") return onHub();
    if (item.id === "rooms") return onRooms();
    if (item.id === "you") return onYou && onYou();
    if (item.id === "ranks") return onRanks && onRanks();
    if (item.soon) return flashSoon(item.label);
  };

  return (
    <>
      <header className="hn-bar">
        <div className="hn-bar-inner">
          <button className="hn-brand" onClick={onHub} aria-label="CricketIQ home">
            <LogoMark className="hn-brand-ball" size={34} />
            <span className="hn-brand-word">CRICKET<span>IQ</span></span>
          </button>

          <nav className="hn-nav" aria-label="Primary">
            {NAV_ITEMS.map((item) => (
              <button
                key={item.id}
                className={`hn-nav-item ${item.id === active ? "hn-nav-active" : ""}`}
                onClick={() => goNav(item)}
              >
                {item.label}
                {item.soon && <span className="hn-soon-chip">Coming soon</span>}
              </button>
            ))}
          </nav>

          <div className="hn-right">
            {!user && (
              <button className={`hn-login-pill ${authReady ? "" : "hn-pending"}`} onClick={handleSignIn} disabled={signInStatus === "working"}>
                {signInStatus === "working" ? "Signing in…" : "Log in"}
              </button>
            )}
            {user ? (
              <div className="hs-user-wrap" ref={userMenuRef}>
                <button className="hs-user-chip" onClick={() => setShowLogoutMenu(v => !v)} title="Account">
                  {user.photoURL
                    ? <img src={user.photoURL} alt="" className="hs-user-avatar" referrerPolicy="no-referrer" />
                    : <span className="hs-user-avatar hs-user-avatar-fallback">{(user.displayName || "?")[0]}</span>
                  }
                  <span className="hs-user-name">{user.displayName || user.email}</span>
                </button>
                {showLogoutMenu &&
                  <div className="hs-user-menu">
                    <button className="hs-user-menu-item" onClick={() => { setShowLogoutMenu(false); onSignOut(); }}>
                      Log out
                    </button>
                  </div>
                }
              </div>
            ) : null}
            <button className={`hn-burger ${menuOpen ? "hn-burger-open" : ""}`} aria-label="Toggle menu" aria-expanded={menuOpen} onClick={() => setMenuOpen(o => !o)}>
              <span className="hn-burger-lines" aria-hidden="true"><i /><i /><i /></span>
            </button>
          </div>
        </div>

        <div className={`hn-drawer-wrap ${menuOpen ? "hn-drawer-open" : ""}`} aria-hidden={!menuOpen}>
          <div className="hn-drawer-clip">
            <nav className="hn-drawer" aria-label="Menu">
              {NAV_ITEMS.map((item, i) => (
                <button
                  key={item.id}
                  style={{ "--i": i }}
                  tabIndex={menuOpen ? 0 : -1}
                  className={`hn-drawer-item ${item.id === active ? "hn-drawer-active" : ""}`}
                  onClick={() => goNav(item)}
                >
                  <span>{item.label}</span>
                  {item.soon && <span className="hn-soon-chip">Coming soon</span>}
                </button>
              ))}
            </nav>
          </div>
        </div>
      </header>

      {signInStatus === "error" && (
        <div className="hn-toast" role="alert">Couldn't sign in. Check that popups aren't blocked, then try again.</div>
      )}
      {soonLabel && (
        <div className="hn-toast" role="status">{soonLabel} is coming soon.</div>
      )}
    </>
  );
}

function HomeScreen({ onStart, onRooms, onProfile, onRanks, stats, totalQuestions, user, onSignOut, showSignInLink, authReady = true }) {
  const [entered, setEntered] = useState(false);
  useEffect(() => { setTimeout(() => setEntered(true), 80); }, []);

  const [signInStatus, setSignInStatus] = useState("idle"); // idle | working | error
  const handleSignIn = async () => {
    setSignInStatus("working");
    try {
      await signInWithPopup(auth, googleProvider);
    } catch (err) {
      console.error("Google sign-in failed:", err);
      setSignInStatus("error");
    }
  };

  // Soon-tiles flash a short note; the nav bar has its own copy of this.
  const [soonLabel, setSoonLabel] = useState(null);
  const soonTimer = useRef(null);
  const flashSoon = (label) => {
    setSoonLabel(label);
    clearTimeout(soonTimer.current);
    soonTimer.current = setTimeout(() => setSoonLabel(null), 2600);
  };
  useEffect(() => () => clearTimeout(soonTimer.current), []);

  const canPlay = user || !showSignInLink;
  const TILES = [
    { key: "solo", title: "Solo Innings", body: "3 lives, 2 lifelines, endless questions.", tone: "hn-tone-lime", icon: "▶", onClick: onStart },
    { key: "h2h", title: "Head to Head", body: "Create a room, share the code, settle it.", tone: "hn-tone-sky", icon: "⚔", onClick: onRooms },
    { key: "ranks", title: "Club Ranks", body: "Daily, weekly and all-time standings.", tone: "hn-tone-amber", icon: "♛", onClick: onRanks },
    { key: "daily", title: "Daily Challenge", body: "One fresh set every day. Beat the clock.", tone: "hn-tone-green", icon: "◷", soon: true },
  ];

  return (
    <div className="hn-root">
      <div className="hn-floodlight" />

      <TopNav active="hub" onHub={() => {}} onRooms={onRooms} onYou={onProfile} onRanks={onRanks} user={user} onSignOut={onSignOut} authReady={authReady} />

      {soonLabel && (
        <div className="hn-toast" role="status">{soonLabel} is coming soon.</div>
      )}

      <main className={`hn-main ${entered ? "hs-in" : ""}`}>
        <section className="hn-hero">
          <span className="hn-eyebrow">The ultimate cricket challenge</span>
          <h1 className="hn-h1">KNOW THE<br /><span>GAME</span> BETTER</h1>
          <p className="hn-lede">
            Answer until you run out of lives. Use 50:50 or Skip when you're stuck, and chain right answers for a streak bonus. Play solo, or take on friends in a room.
          </p>

          {!authReady ? (
            <div className="hn-cta-row" style={{ visibility: "hidden" }} aria-hidden="true">
              <button className="hn-cta" tabIndex={-1}><span>PLAY NOW</span><span className="hn-cta-arrow">▶</span></button>
            </div>
          ) : canPlay ? (
            <div className="hn-cta-row">
              <RippleBtn className="hn-cta" onClick={onStart}>
                <span>PLAY NOW</span><span className="hn-cta-arrow">▶</span>
              </RippleBtn>
            </div>
          ) : (
            <div className="hs-signin-row hn-signin">
              <p className="hs-signin-prompt">Sign in with Google to keep playing</p>
              <GoogleBtn className="hs-google-btn hs-google-btn-primary" onClick={handleSignIn} working={signInStatus === "working"} />
              {signInStatus === "error" &&
                <p className="hs-signin-error">Couldn't sign in — check that popups aren't blocked, then try again.</p>
              }
            </div>
          )}

        </section>
        <section className="hn-tiles">
          {TILES.map((t) => (
            <button
              key={t.key}
              className={`hn-tile ${t.tone} ${t.soon ? "hn-tile-soon" : ""}`}
              onClick={t.soon ? () => flashSoon(t.title) : t.onClick}
            >
              <span className="hn-tile-icon">{t.icon}</span>
              <span className="hn-tile-arrow">↗</span>
              <h3 className="hn-tile-title">{t.title}</h3>
              <p className="hn-tile-body">{t.body}</p>
              {t.soon && <span className="hn-tile-badge">SOON</span>}
            </button>
          ))}
        </section>

        {ADSENSE_ENABLED &&
          <div className="hs-ad-strip">
            <AdStrip slot={AD_SLOT_HOME} />
          </div>
        }

        <div className="hs-footer-links">
          <a href="/about.html" target="_blank" rel="noopener noreferrer">About</a>
          <span>·</span>
          <a href="/privacy.html" target="_blank" rel="noopener noreferrer">Privacy</a>
          <span>·</span>
          <a href="/cricket-guide.html" target="_blank" rel="noopener noreferrer">Cricket guide</a>
        </div>
      </main>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════════
// QUIZ SCREEN
// ═══════════════════════════════════════════════════════════════════════════════
function QuizScreen({ questions, onEnd, answeredCorrectly, recentlySeen, onMarkCorrect, showSignInGate, onSignInResolved, user }) {
  // Tracks whether the sign-in gate has already been shown+dismissed within
  // THIS game-over transition (separate from the App-level "ever seen" flag,
  // which persists across sessions).
  const [gateDismissed, setGateDismissed] = useState(false);
  const shouldShowGate = showSignInGate && !gateDismissed;
  const dismissGate = () => { setGateDismissed(true); onSignInResolved?.(); };

  // ── Game-over ad interstitial ── (effect itself is defined further down,
  // after `phase` state exists — see below)
  const [readyForResults, setReadyForResults] = useState(false);
  const adTriggeredRef = useRef(false);

  // correctSeen = correctly answered IDs (excluded forever across all games)
  const correctSeen   = useRef(new Set(answeredCorrectly));
  // shownThisGame = every question shown in this session + last session (no immediate repeats)
  const shownThisGame = useRef(new Set([...answeredCorrectly, ...recentlySeen]));
  // currentQIdRef = stable ref to the on-screen question ID — always excluded from pickNext
  const currentQIdRef = useRef(null);
  // inputLockedRef = true for a brief window right after a new question renders.
  // Guards against a real issue on slower touch-response browsers (notably iOS
  // Safari): if someone taps an answer, doesn't see the reveal animate fast
  // enough, and taps again out of confusion, those extra taps can end up
  // arriving just as the NEXT question mounts — landing on a freshly-enabled
  // button at the same screen position and silently answering it without the
  // user meaning to. This swallows any taps in that brief post-mount window,
  // which real intentional answers (read the question, then tap) never fall
  // inside anyway.
  const inputLockedRef = useRef(false);

  // Pick the next question: never repeats correct answers, current question, or session-seen questions
  const pickNext = () => {
    let pool = questions.filter(
      q => !correctSeen.current.has(q.id) &&
           !shownThisGame.current.has(q.id) &&
           q.id !== currentQIdRef.current
    );
    // Safety: if all unseen questions are exhausted, reset "seen this game" tracking
    // (correctly answered ones stay excluded forever)
    if (pool.length === 0) {
      shownThisGame.current = new Set(correctSeen.current);
      pool = questions.filter(
        q => !correctSeen.current.has(q.id) && q.id !== currentQIdRef.current
      );
    }
    if (pool.length === 0) return null;
    const pick = pool[Math.floor(Math.random() * pool.length)];
    shownThisGame.current.add(pick.id);  // mark shown immediately so goNext never re-picks it
    return prepareQuestion(pick);
  };

  // currentQ is the single stable question state — only swapped inside goNext
  const [currentQ, setCurrentQ] = useState(() => {
    const first = pickNext();
    if (first) currentQIdRef.current = first.id;
    return first;
  });

  const [chosen,   setChosen]   = useState(null);
  const [wrong,    setWrong]    = useState(0);
  const [score,    setScore]    = useState(0);
  const [streak,   setStreak]   = useState(0);
  const maxStreakRef = useRef(0); // highest streak reached this game — used on the share card
  const [answered, setAnswered] = useState(0);
  const [skipped, setSkipped] = useState(0);
  const [lifelines, setLL]      = useState({ ff: true, skip: true });
  const [elim,     setElim]     = useState([]);
  const [phase,    setPhase]    = useState("question");

  // Fires once per game, right before results are shown (after the sign-in
  // gate, if it was shown). Uses Google's Ad Placement API (adBreak), which
  // only exists on window once the real AdSense script has loaded — which
  // only happens after your site is approved and the real publisher ID is
  // in index.html. Until then, window.adBreak is simply undefined, so this
  // silently falls through to "show results immediately" — zero risk to the
  // live game while ads aren't active yet.
  useEffect(() => {
    if ((phase !== "gameover" && phase !== "complete") || shouldShowGate || adTriggeredRef.current) return;
    adTriggeredRef.current = true;
    if (ADSENSE_ENABLED && typeof window.adBreak === "function") {
      window.adBreak({
        type: "next",
        name: "game_over",
        // adBreakDone fires reliably whether or not an ad actually showed
        // (no fill, blocked, frequency-capped, etc.) — safest hook to resume on.
        adBreakDone: () => setReadyForResults(true),
      });
    } else {
      setReadyForResults(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, shouldShowGate]);

  const [particleTrigger, setPT] = useState(0);
  const [showPop,  setShowPop]  = useState(false);
  const [popVal,   setPopVal]   = useState(0);
  const [timerKey, setTimerKey] = useState(0);
  const [timeUp,   setTimeUp]   = useState(false);
  const [cardFlip, setCardFlip] = useState(false);
  const [qNum, setQNum] = useState(1); // shown number; only bumps when the new question actually appears

  const q       = currentQ;
  const catMeta = CAT_META[q?.cat] || { color:"#60a5fa", icon:"🏏" };

  // goNext: swap question only after animation — reads refs so no stale closure issues
  const goNext = useCallback(() => {
    setCardFlip(true);
    setTimeout(() => {
      const next = pickNext();
      setChosen(null); setElim([]); setTimeUp(false); setShowPop(false); setCardFlip(false);
      if (!next) { setPhase("complete"); return; }
      currentQIdRef.current = next.id;  // update ref before render so pickNext excludes it immediately
      setCurrentQ(next);
      setQNum(n => n + 1);
      setPhase("question");
      setTimerKey(k => k + 1);
      inputLockedRef.current = true;
      setTimeout(() => { inputLockedRef.current = false; }, 350);
    }, 420);
  }, []);

  const handleTimeUp = useCallback(() => {
    if (phase !== "question" || chosen !== null) return;
    setTimeUp(true);
    const nw = wrong + 1;
    setWrong(nw); setStreak(0); setAnswered(a => a + 1);
    if (nw >= MAX_WRONG) { setTimeout(() => setPhase("gameover"), 1500); }
    else                 { setTimeout(goNext, 1500); }
  }, [phase, chosen, wrong, goNext]);

  const handleAnswer = (idx) => {
    if (phase !== "question" || chosen !== null || timeUp || inputLockedRef.current) return;
    setChosen(idx);
    setAnswered(a => a + 1);
    const correct = idx === q.correctIdx;

    if (correct) {
      const bonus = streak >= 4 ? 10 : streak >= 2 ? 5 : 0;
      const pts   = 10 + bonus;
      const newStreak = streak + 1;
      setScore(s => s + pts); setStreak(newStreak);
      if (newStreak > maxStreakRef.current) maxStreakRef.current = newStreak;
      setPopVal(pts); setShowPop(true); setPT(t => t + 1);
      correctSeen.current.add(q.id);  // add BEFORE goNext so pickNext excludes it
      onMarkCorrect(q.id);
      setTimeout(() => setShowPop(false), 900);
      setTimeout(goNext, 1600);
    } else {
      const nw = wrong + 1;
      setWrong(nw); setStreak(0);
      if (nw >= MAX_WRONG) { setTimeout(() => setPhase("gameover"), 1500); }
      else                 { setTimeout(goNext, 1600); }
    }
  };

  const useFiftyFifty = () => {
    if (!lifelines.ff || phase !== "question" || chosen !== null) return;
    const wrongIdxs = [0, 1, 2, 3].filter(i => i !== q.correctIdx);
    setElim(shuffle(wrongIdxs).slice(0, 2));
    setLL(l => ({ ...l, ff: false }));
  };

  const useSkip = () => {
    if (!lifelines.skip || phase !== "question" || chosen !== null) return;
    setLL(l => ({ ...l, skip: false }));
    setAnswered(a => a + 1); setSkipped(k => k + 1);
    goNext();
  };

  // Pass shownThisGame back to parent so next game starts without these questions
  const finishGame = (sc, corr, wr) => onEnd(sc, corr, shownThisGame.current, wr, maxStreakRef.current);

  if (phase === "gameover") {
    if (shouldShowGate) return <SignInGate onContinue={dismissGate} />;
    if (!readyForResults) return null; // brief moment while adBreak resolves (instant if ads aren't active yet)
    return <ResultScreen score={score} correct={answered - wrong - skipped} total={answered} wrong={wrong} maxStreak={maxStreakRef.current} user={user} reason="gameover" onEnd={() => finishGame(score, answered - wrong - skipped, wrong)} />;
  }
  if (phase === "complete") {
    if (shouldShowGate) return <SignInGate onContinue={dismissGate} />;
    if (!readyForResults) return null;
    return <ResultScreen score={score} correct={answered - wrong - skipped} total={answered} wrong={wrong} maxStreak={maxStreakRef.current} user={user} reason="complete" onEnd={() => finishGame(score, answered - wrong - skipped, wrong)} />;
  }

  const livesLeft = MAX_WRONG - wrong;
  const labels    = ["A", "B", "C", "D"];

  return (
    <div className="qs-root">
      {/* Background glow follows category color */}
      <div className="qs-bg-glow" style={{ background: catMeta.color }} />

      {/* Particles */}
      <div style={{ position:"fixed", inset:0, pointerEvents:"none", zIndex:100 }}>
        <Particles trigger={particleTrigger} color={catMeta.color} />
      </div>

      {/* TOP BAR */}
      <div className="qs-topbar">
        <div className="qs-lives">
          {[...Array(MAX_WRONG)].map((_,i) => (
            <div key={i} className={`qs-heart ${i < livesLeft ? "alive":"dead"}`}>
              {i < livesLeft ? "❤️" : "🩶"}
            </div>
          ))}
        </div>

        <div className="qs-topbar-divider" />

        <div className="qs-ll-mini-row">
          <RippleBtn className={`qs-ll-mini ${!lifelines.ff ? "qs-ll-mini-used" : ""}`}
            onClick={useFiftyFifty} disabled={!lifelines.ff || chosen !== null}>
            <span className="qs-ll-mini-icon">50:50</span>
            {!lifelines.ff && <div className="qs-ll-mini-strike" />}
          </RippleBtn>
          <RippleBtn className={`qs-ll-mini ${!lifelines.skip ? "qs-ll-mini-used" : ""}`}
            onClick={useSkip} disabled={!lifelines.skip || chosen !== null}>
            <span className="qs-ll-mini-icon">⏭ SKIP</span>
            {!lifelines.skip && <div className="qs-ll-mini-strike" />}
          </RippleBtn>
        </div>

        <div className="qs-topbar-spacer" />

        {streak >= 2 &&
          <div className="qs-streak" style={{ "--sc": catMeta.color }}>
            🔥 {streak}×
          </div>
        }

        <div className="qs-score-wrap" style={{ position:"relative" }}>
          <ScorePop value={popVal} visible={showPop} />
          <div className="qs-score">{score} <span>PTS</span></div>
        </div>
      </div>


      {/* LIVE STATS RIBBON */}
      <div className="qs-ribbon">
        <div className="qs-ribbon-item">
          <span className="qs-ribbon-val" style={{ color: catMeta.color }}>{answered}</span>
          <span className="qs-ribbon-lbl">ANSWERED</span>
        </div>
        <div className="qs-ribbon-sep" />
        <div className="qs-ribbon-item">
          <span className="qs-ribbon-val" style={{ color:"#34d399" }}>{answered - wrong - skipped}</span>
          <span className="qs-ribbon-lbl">CORRECT</span>
        </div>
        <div className="qs-ribbon-sep" />
        <div className="qs-ribbon-item">
          <span className="qs-ribbon-val" style={{ color:"#ef4444" }}>{wrong}</span>
          <span className="qs-ribbon-lbl">WRONG</span>
        </div>
        <div className="qs-ribbon-sep" />
        <div className="qs-ribbon-item">
          <span className="qs-ribbon-val" style={{ color:"#a78bfa" }}>{streak}</span>
          <span className="qs-ribbon-lbl">STREAK</span>
        </div>
      </div>

      {/* QUESTION CARD */}
      <div className={`qs-card-wrap ${cardFlip ? "flipping" : ""}`}>
        {/* Cat + Timer row */}
        <div className="qs-card-top">
          <div className="qs-cat-badge" style={{ "--cc": catMeta.color }}>
            <span>{catMeta.icon}</span> {q.cat.toUpperCase()}
          </div>
          <CircularTimer key={timerKey} total={20} onExpire={handleTimeUp} />
        </div>

        {/* Q number strip */}
        <div className="qs-qnum" style={{ color: catMeta.color }}>
          QUESTION {qNum}
        </div>

        {/* Question text */}
        <div className="qs-qtext">
          {timeUp ? "⏰ Time's up! The answer was:" : q.q}
        </div>
        {timeUp && <div className="qs-correct-reveal">{q.ans}</div>}
      </div>

      {/* OPTIONS */}
      <div className="qs-options">
        {q.shuffledOpts.map((opt, idx) => {
          const isElim     = elim.includes(idx);
          const isChosen   = chosen === idx;
          const isCorrect  = (chosen !== null || timeUp) && idx === q.correctIdx;
          const isWrong    = isChosen && idx !== q.correctIdx;
          let state = "idle";
          if (isElim)    state = "elim";
          else if (isCorrect) state = "correct";
          else if (isWrong)   state = "wrong";
          else if (chosen !== null || timeUp) state = "dim";

          return (
            <RippleBtn key={idx}
              className={`qs-opt qs-opt-${state}`}
              style={{ "--cc": catMeta.color }}
              onClick={() => handleAnswer(idx)}
              disabled={isElim || chosen !== null || timeUp}
            >
              <span className={`qs-opt-label qs-opt-label-${state}`}>{labels[idx]}</span>
              <span className="qs-opt-text" style={ isElim ? { textDecoration:"line-through", color:"#475569" } : {} }>{opt}</span>
              {isCorrect && <span className="qs-opt-check">✓</span>}
              {isWrong   && <span className="qs-opt-cross">✗</span>}
            </RippleBtn>
          );
        })}
      </div>
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════════════════════
// SIGN-IN GATE — shown once, right after the player's first-ever completed game
// ═══════════════════════════════════════════════════════════════════════════════
function SignInGate({ onContinue }) {
  const [status, setStatus] = useState("idle"); // idle | working | error
  const [show, setShow] = useState(false);
  useEffect(() => { setTimeout(() => setShow(true), 100); }, []);

  const handleGoogleSignIn = async () => {
    setStatus("working");
    try {
      await signInWithPopup(auth, googleProvider);
      onContinue();
    } catch (err) {
      // Common cause: popup blocked, or the user closed it — let them retry or skip
      console.error("Google sign-in failed:", err);
      setStatus("error");
    }
  };

  return (
    <div className="sg-root">
      <div className={`sg-content ${show ? "sg-in" : ""}`}>
        <div className="sg-icon">🏏</div>
        <h2 className="sg-title">Nice first round!</h2>
        <p className="sg-sub">Sign in with Google to save your progress — pick up right where you left off, on any device.</p>

        <GoogleBtn onClick={handleGoogleSignIn} working={status === "working"} />

        {status === "error" &&
          <p className="sg-error">Couldn't complete sign-in — check that popups aren't blocked, then try again.</p>
        }

        <button className="sg-skip" onClick={onContinue}>Skip for now</button>
      </div>
    </div>
  );
}


// ═══════════════════════════════════════════════════════════════════════════════
// RESULT SCREEN
// ═══════════════════════════════════════════════════════════════════════════════
// ── SHARE CARD GENERATION ────────────────────────────────────────────────────
// Renders the result as a downloadable/shareable image via the Canvas API
// directly, rather than a DOM-to-image library. Deliberate choice: this
// design uses gradient text and custom web fonts, both of which DOM-to-canvas
// libraries (html2canvas etc.) are known to render inconsistently across
// browsers. Drawing directly gives full, predictable control instead.
function waitForFonts() {
  if (typeof document === "undefined" || !document.fonts) return Promise.resolve();
  return Promise.all([
    document.fonts.load("400 100px 'Anton'"),
    document.fonts.load("400 16px 'Inter'"),
    document.fonts.load("700 100px 'Bebas Neue'"),
    document.fonts.load("700 40px 'Barlow Condensed'"),
  ]).then(() => document.fonts.ready).catch(() => {});
}

async function generateShareCardBlob({ score, rank, correct, wrong, maxStreak, userName }) {
  await waitForFonts();
  const markImg = await new Promise((res) => {
    const im = new Image();
    im.onload = () => res(im); im.onerror = () => res(null);
    im.src = "data:image/svg+xml;utf8," + encodeURIComponent(LOGO_MARK_SVG);
  });

  const W = 1080, H = 1350;
  const canvas = document.createElement("canvas");
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext("2d");
  ctx.textAlign = "center";

  // Background
  const bg = ctx.createLinearGradient(0, 0, 0, H);
  bg.addColorStop(0, "#080B16");
  bg.addColorStop(1, "#0D1530");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  // ── Layout: each step reports its own real height via ctx.measureText's
  // actualBoundingBoxAscent/Descent, rather than guessed pixel offsets —
  // that guessing is exactly what caused the subtitle/score overlap before.
  // "text" steps are baseline-positioned (need ascent to place correctly);
  // "stats"/"pill" are fixed-height blocks positioned from their top edge.
  const GAP_TIGHT = 12, GAP_SMALL = 26, GAP_MED = 42, GAP_LARGE = 58;
  const cleanSub = rank.sub.replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, "").trim();

  const steps = [
    { type:"logo", gap:GAP_LARGE },
    { type:"text", text:rank.icon, font:"120px sans-serif", fill:"#ffffff", gap:GAP_SMALL },
    { type:"text", text:rank.title, font:"400 50px 'Anton'", fill:rank.color, gap:GAP_TIGHT },
    { type:"text", text:cleanSub, font:"400 28px 'Barlow Condensed', sans-serif", fill:"#94a3b8", gap:GAP_LARGE },
    ...(userName ? [{ type:"text", text:`${userName.toUpperCase()} SCORED`, font:"600 28px 'Barlow Condensed', sans-serif", fill:"#94a3b8", letterSpacing:"3px", gap:GAP_MED }] : []),
    { type:"text", text:String(score), font:"400 200px 'Anton'", fill:rank.color, gap: userName ? GAP_LARGE : GAP_TIGHT },
    ...(!userName ? [{ type:"text", text:"POINTS", font:"400 32px 'Anton'", fill:"#475569", letterSpacing:"6px", gap:GAP_LARGE }] : []),
    { type:"stats", gap:GAP_LARGE },
    { type:"text", text:"Think you know cricket better?", font:"400 28px 'Barlow Condensed', sans-serif", fill:"#94a3b8", gap:GAP_MED },
    { type:"pill", gap:0 },
  ];

  // Measure pass
  const metrics = steps.map(s => {
    if (s.type === "stats") return { ascent:0, descent:90 };
    if (s.type === "pill")  return { ascent:0, descent:76 };
    if (s.type === "logo")  return { ascent:0, descent:92 };
    ctx.font = s.font;
    const m = ctx.measureText(s.text);
    const fontPx = parseInt(s.font.match(/(\d+)px/)[1], 10);
    return {
      ascent:  m.actualBoundingBoxAscent  || fontPx * 0.75,
      descent: m.actualBoundingBoxDescent || fontPx * 0.2,
    };
  });
  const totalHeight = metrics.reduce((sum, m, i) => sum + m.ascent + m.descent + steps[i].gap, 0);

  // Center the block, biased slightly toward the top third — reads better
  // than dead-center for a card shaped like this.
  let cursorY = Math.max(60, (H - totalHeight) / 2 - 30);
  const blockStartY = cursorY;

  // Ambient glows, anchored to where the content actually ends up (not
  // fixed absolute positions), so they stay visually correct regardless of
  // exactly how tall the final content block is.
  const glow1cy = blockStartY + totalHeight * 0.22;
  const glow1 = ctx.createRadialGradient(W/2, glow1cy, 20, W/2, glow1cy, 360);
  glow1.addColorStop(0, "rgba(200,255,77,0.16)");
  glow1.addColorStop(1, "rgba(200,255,77,0)");
  ctx.fillStyle = glow1;
  ctx.fillRect(0, 0, W, H);

  const glow2cy = blockStartY + totalHeight * 0.82;
  const glow2 = ctx.createRadialGradient(W/2, glow2cy, 20, W/2, glow2cy, 300);
  glow2.addColorStop(0, "rgba(245,158,11,0.12)");
  glow2.addColorStop(1, "rgba(245,158,11,0)");
  ctx.fillStyle = glow2;
  ctx.fillRect(0, 0, W, H);

  // Draw pass
  steps.forEach((step, i) => {
    const { ascent, descent } = metrics[i];
    ctx.font = step.font || "";
    if (step.letterSpacing) ctx.letterSpacing = step.letterSpacing;

    if (step.type === "logo") {
      const MARK = 88, GAP = 22;
      ctx.font = "76px 'Anton', 'Impact', sans-serif";
      ctx.letterSpacing = "4px";
      const w1 = ctx.measureText("CRICKET").width, w2 = ctx.measureText("IQ").width;
      const total = MARK + GAP + w1 + w2;
      const x0 = W/2 - total/2;
      if (markImg) ctx.drawImage(markImg, x0, cursorY + 2, MARK, MARK);
      ctx.textAlign = "left";
      const by = cursorY + 2 + MARK/2 + 28;
      ctx.fillStyle = "#F5F7FF"; ctx.fillText("CRICKET", x0 + MARK + GAP, by);
      ctx.fillStyle = "#C8FF4D"; ctx.fillText("IQ", x0 + MARK + GAP + w1, by);
      ctx.textAlign = "center";
      ctx.letterSpacing = "0px";
    } else if (step.type === "text") {
      const baselineY = cursorY + ascent;
      if (step.grad) {
        const m = ctx.measureText(step.text);
        const g = ctx.createLinearGradient(W/2 - m.width/2, 0, W/2 + m.width/2, 0);
        g.addColorStop(0, step.grad[0]);
        g.addColorStop(1, step.grad[1]);
        ctx.fillStyle = g;
      } else {
        ctx.fillStyle = step.fill;
      }
      ctx.fillText(step.text, W/2, baselineY);
    } else if (step.type === "stats") {
      const statsBaselineY = cursorY + 44;
      const statsData = [
        { val: correct, lbl: "CORRECT", color: "#34d399" },
        { val: wrong, lbl: "WRONG", color: "#ef4444" },
        { val: `${maxStreak}\u{1F525}`, lbl: "BEST STREAK", color: "#f59e0b" },
      ];
      const colW = 220;
      const startX = W/2 - colW;
      statsData.forEach((s, si) => {
        const x = startX + si * colW;
        ctx.font = "400 44px 'Anton'";
        ctx.fillStyle = s.color;
        ctx.fillText(String(s.val), x, statsBaselineY);
        ctx.font = "600 20px 'Barlow Condensed', sans-serif";
        ctx.fillStyle = "#64748b";
        ctx.letterSpacing = "2px";
        ctx.fillText(s.lbl, x, statsBaselineY + 34);
        ctx.letterSpacing = "0px";
        if (si > 0) {
          ctx.strokeStyle = "#1e3a5f";
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.moveTo(x - colW/2, statsBaselineY - 40);
          ctx.lineTo(x - colW/2, statsBaselineY + 16);
          ctx.stroke();
        }
      });
    } else if (step.type === "pill") {
      const pillW = 340, pillH = 76, pillX = W/2 - pillW/2, pillY = cursorY;
      const pillGrad = ctx.createLinearGradient(pillX, 0, pillX + pillW, 0);
      pillGrad.addColorStop(0, "#C8FF4D");
      pillGrad.addColorStop(1, "#C8FF4D");
      ctx.fillStyle = pillGrad;
      const r = pillH / 2;
      ctx.beginPath();
      ctx.moveTo(pillX + r, pillY);
      ctx.arcTo(pillX + pillW, pillY, pillX + pillW, pillY + pillH, r);
      ctx.arcTo(pillX + pillW, pillY + pillH, pillX, pillY + pillH, r);
      ctx.arcTo(pillX, pillY + pillH, pillX, pillY, r);
      ctx.arcTo(pillX, pillY, pillX + pillW, pillY, r);
      ctx.closePath();
      ctx.fill();
      ctx.font = "400 36px 'Anton'";
      ctx.fillStyle = "#0f172a";
      ctx.fillText("cricketiq.club", W/2, pillY + pillH/2 + 13);
    }

    if (step.letterSpacing) ctx.letterSpacing = "0px";
    cursorY += ascent + descent + step.gap;
  });

  return new Promise(resolve => canvas.toBlob(resolve, "image/png", 0.95));
}

function ResultScreen({ score, correct, total, wrong, maxStreak, user, reason, onEnd }) {
  const [show, setShow] = useState(false);
  useEffect(() => { setTimeout(() => setShow(true), 100); }, []);
  const pct  = Math.round((correct / total) * 100);
  const rank = score >= 90
    ? { title:"CRICKET GOD",    sub:"Absolute legend of the game 🐐",  color:"#f59e0b", icon:"👑" }
    : score >= 70
    ? { title:"ALL-ROUNDER",    sub:"Outstanding performance! 🌟",      color:"#34d399", icon:"🏆" }
    : score >= 50
    ? { title:"CLUB CAPTAIN",   sub:"Solid knock, keep practising 🏏",  color:"#38bdf8", icon:"🎖" }
    : score >= 30
    ? { title:"NET PRACTICE",   sub:"More drills needed, champ 💪",     color:"#a78bfa", icon:"🏋" }
    :             { title:"ROOKIE",         sub:"Time to hit the books! 📖",       color:"#ef4444", icon:"😅" };

  const bars = [
    { lbl:"CORRECT",  val: correct, tot: total, color:"#34d399" },
    { lbl:"WRONG",    val: wrong,   tot: total, color:"#ef4444" },
    { lbl:"ACCURACY", val: pct,     tot: 100,   color:"#f59e0b", pct: true },
  ];

  const [shareStatus, setShareStatus] = useState("idle"); // idle | working | error
  const handleShare = async () => {
    setShareStatus("working");
    try {
      const blob = await generateShareCardBlob({
        score, rank, correct, wrong,
        maxStreak: maxStreak || 0,
        userName: user?.displayName || null,
      });
      if (!blob) throw new Error("Image generation failed");

      const shareText = "I just scored " + score + " on CricketIQ \uD83C\uDFCF Think you know cricket better? Beat my score:";
      const shareUrl = "https://cricketiq.club";
      const file = new File([blob], "cricketiq-score.png", { type: "image/png" });

      // Native share sheet, with the image + a genuinely clickable link
      // alongside it — WhatsApp, Instagram, etc. all support file+url together.
      if (navigator.share && navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], text: shareText, url: shareUrl });
      } else {
        // Fallback (mainly desktop browsers without a share sheet): download
        // the image directly, and copy shareable text+link to the clipboard
        // so the link is still easy to paste in wherever they share it.
        const link = document.createElement("a");
        link.href = URL.createObjectURL(blob);
        link.download = "cricketiq-score.png";
        link.click();
        URL.revokeObjectURL(link.href);
        if (navigator.clipboard) {
          try { await navigator.clipboard.writeText(`${shareText} ${shareUrl}`); } catch {}
        }
      }
      setShareStatus("idle");
    } catch (err) {
      // AbortError fires when the user just closes the native share sheet —
      // not a real error, don't show a message for that.
      if (err && err.name === "AbortError") { setShareStatus("idle"); return; }
      console.error("Share failed:", err);
      setShareStatus("error");
    }
  };

  return (
    <div className="rs-root">
      <div className="rs-bg-glow" style={{ background: rank.color }} />
      {/* Confetti dots */}
      {reason === "complete" && [...Array(24)].map((_,i) => (
        <div key={i} className="rs-confetti" style={{
          left: `${Math.random()*100}%`, animationDelay:`${Math.random()*1.5}s`,
          background: ["#C8FF4D","#F87171","#4ADE80","#38BDF8","#A78BFA"][i%5],
          animationDuration: `${Math.random()*1+1}s`
        }} />
      ))}

      <div className={`rs-content ${show ? "rs-show":""}`}>
        <div className="rs-icon-wrap" style={{ "--ring-color": rank.color }}>
          <div className="rs-icon">{rank.icon}</div>
        </div>

        <div className="rs-result-label" style={{ color: rank.color }}>{rank.title}</div>
        <div className="rs-result-sub">{rank.sub}</div>

        {reason === "complete" &&
          <div className="rs-gameover-tag" style={{ color:"#34d399", background:"#34d39911", borderColor:"#34d39933" }}>🏆 YOU MASTERED ALL QUESTIONS!</div>
        }
        {reason === "gameover" &&
          <div className="rs-gameover-tag">INNINGS ENDED · ALL LIVES LOST</div>
        }

        {/* Big score */}
        <div className="rs-score-block">
          <div className="rs-score-num" style={{ color: rank.color }}>{score}</div>
          <div className="rs-score-lbl">POINTS</div>
        </div>

        {/* Stat bars */}
        <div className="rs-bars">
          {bars.map((b, i) => (
            <div key={i} className="rs-bar-row" style={{ animationDelay:`${0.3 + i*0.15}s` }}>
              <div className="rs-bar-head">
                <span>{b.lbl}</span>
                <span style={{ color: b.color }}>{b.pct ? `${b.val}%` : `${b.val}/${b.tot}`}</span>
              </div>
              <div className="rs-bar-track">
                <div className="rs-bar-fill" style={{ width: show ? `${(b.val/b.tot)*100}%` : "0%", background: b.color }} />
              </div>
            </div>
          ))}
        </div>

        <RippleBtn className="rs-share-cta" onClick={handleShare} disabled={shareStatus === "working"}>
          {shareStatus === "working" ? "Preparing…" : "\uD83D\uDCE4 SHARE MY SCORE"}
        </RippleBtn>
        {shareStatus === "error" &&
          <p className="rs-share-error">Couldn't share right now — try again in a moment.</p>
        }

        <RippleBtn className="rs-cta" onClick={onEnd}>
          🏠 BACK TO HOME
        </RippleBtn>

        {ADSENSE_ENABLED &&
          <div className="rs-ad-strip">
            <AdStrip slot={AD_SLOT_RESULT} />
          </div>
        }
      </div>
    </div>
  );
}

// ── PERSISTENCE (localStorage) ──────────────────────────────────────────────
// Keeps track of which questions this device/browser has already answered
// correctly (excluded forever) and which were shown in the last game
// (excluded from the very next game), so returning players don't see the
// same questions repeated across separate visits — not just within one
// continuous play session.
// ── Leaderboard client ──────────────────────────────────────────────
// Finished solo matches are sent to the API (which checks them and stores
// them). If the API is asleep or offline, the match waits in a small queue on
// this device and is retried later, so a slow server never loses a score.
const LB_PENDING_PREFIX = "cricketiq_lb_pending_";
function newMatchId() { return "m" + Date.now().toString(36) + Math.random().toString(36).slice(2, 10); }
function loadPending(uid) {
  try { const a = JSON.parse(localStorage.getItem(LB_PENDING_PREFIX + uid) || "[]"); return Array.isArray(a) ? a.slice(-30) : []; } catch { return []; }
}
function savePending(uid, arr) { try { localStorage.setItem(LB_PENDING_PREFIX + uid, JSON.stringify(arr.slice(-30))); } catch {} }
async function lbRequest(path, { method = "GET", user = null, body = null, timeoutMs = 45000 } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const headers = {};
    if (body) headers["Content-Type"] = "application/json";
    if (user) { try { headers.Authorization = "Bearer " + await user.getIdToken(); } catch {} }
    const res = await fetch(`${API_BASE_URL}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: ctl.signal });
    let data = null; try { data = await res.json(); } catch {}
    return { ok: res.ok, status: res.status, data };
  } catch {
    return { ok: false, status: 0, data: null };
  } finally { clearTimeout(timer); }
}
let lbFlushing = false;
async function flushPendingMatches(user) {
  if (!user || lbFlushing) return;
  lbFlushing = true;
  try {
    for (let guard = 0; guard < 40; guard++) {
      const q = loadPending(user.uid);
      if (!q.length) break;
      const m = q[0];
      const r = await lbRequest("/api/leaderboard/submit", { method: "POST", user, body: m });
      const hopeless = r.status >= 400 && r.status < 500 && r.status !== 401 && r.status !== 429;
      if (r.ok || hopeless) savePending(user.uid, loadPending(user.uid).filter(x => x.matchId !== m.matchId));
      else break; // offline, server error, expired login or rate limit: keep it and try again later
    }
  } finally { lbFlushing = false; }
}
function queueMatchForBoard(user, m) { savePending(user.uid, [...loadPending(user.uid), m]); return flushPendingMatches(user); }

const BADGES = [
  { id:"first-innings", label:"First Innings", description:"Play your first match" },
  { id:"half-century",  label:"Half Century",  description:"Score 50+ in a single match" },
  { id:"century",       label:"Century",       description:"Score 100+ in a single match" },
  { id:"hat-trick",     label:"Hat-trick",     description:"Answer 3 in a row correctly" },
  { id:"sharp-eye",     label:"Sharp Eye",     description:"Finish a match at 80%+ accuracy" },
  { id:"marathon",      label:"Marathon",      description:"Play 5 matches" },
  { id:"on-fire",       label:"On Fire",       description:"Answer 7 in a row correctly" },
  { id:"know-it-all",   label:"Know-it-all",   description:"Get 100 answers right overall" },
  { id:"veteran",       label:"Veteran",       description:"Play 25 matches" },
];
const BADGE_IDS = BADGES.map(b => b.id);
const EMPTY_STATS = { gamesPlayed:0, bestScore:0, totalCorrect:0, totalWrong:0, totalPoints:0, pointsGames:0, bestStreak:0, history:[], badges:[] };
const LS_STATS_PREFIX = "cricketiq_stats_";
const HISTORY_MAX = 20;
function cleanStats(o) {
  const n = v => (Number.isFinite(+v) && +v > 0 ? Math.floor(+v) : 0);
  const history = Array.isArray(o?.history)
    ? o.history.filter(h => h && h.date).map(h => ({ date:String(h.date), score:n(h.score), correct:n(h.correct), wrong:n(h.wrong), mode:String(h.mode || "Solo Innings") })).slice(0, HISTORY_MAX)
    : [];
  const badges = Array.isArray(o?.badges) ? o.badges.filter(b => BADGE_IDS.includes(b)) : [];
  const pointsGames = o?.pointsGames != null ? n(o.pointsGames) : (n(o?.totalPoints) > 0 ? n(o?.gamesPlayed) : 0); // older saves had no points total
  return { gamesPlayed:n(o?.gamesPlayed), bestScore:n(o?.bestScore), totalCorrect:n(o?.totalCorrect), totalWrong:n(o?.totalWrong), totalPoints:n(o?.totalPoints), pointsGames, bestStreak:n(o?.bestStreak), history, badges };
}
// Badges follow from the totals, plus any earned earlier that can't be re-derived (Sharp Eye).
function withBadges(st, extra = []) {
  const b = new Set([...(st.badges || []), ...extra]);
  if (st.gamesPlayed >= 1)  b.add("first-innings");
  if (st.bestScore >= 50)   b.add("half-century");
  if (st.bestScore >= 100)  b.add("century");
  if (st.bestStreak >= 3)   b.add("hat-trick");
  if (st.bestStreak >= 7)   b.add("on-fire");
  if (st.gamesPlayed >= 5)  b.add("marathon");
  if (st.gamesPlayed >= 25) b.add("veteran");
  if (st.totalCorrect >= 100) b.add("know-it-all");
  return { ...st, badges: BADGE_IDS.filter(id => b.has(id)) };
}
function joinHistory(a, b) {
  const seen = new Set(); const out = [];
  [...a, ...b].sort((x, y) => (x.date < y.date ? 1 : -1)).forEach(h => { const k = h.date + "|" + h.score; if (!seen.has(k)) { seen.add(k); out.push(h); } });
  return out.slice(0, HISTORY_MAX);
}
// Same account seen twice (this device vs cloud): keep the larger of each number.
function maxStats(a, b) {
  a = cleanStats(a); b = cleanStats(b);
  return withBadges({ gamesPlayed:Math.max(a.gamesPlayed,b.gamesPlayed), bestScore:Math.max(a.bestScore,b.bestScore), totalCorrect:Math.max(a.totalCorrect,b.totalCorrect), totalWrong:Math.max(a.totalWrong,b.totalWrong), totalPoints:Math.max(a.totalPoints,b.totalPoints), pointsGames:Math.max(a.pointsGames,b.pointsGames), bestStreak:Math.max(a.bestStreak,b.bestStreak), history:joinHistory(a.history,b.history), badges:[...a.badges,...b.badges] });
}
// Two separate stretches of play (saved + guest games): add them up.
function mergeStats(a, b) {
  a = cleanStats(a); b = cleanStats(b);
  return withBadges({ gamesPlayed:a.gamesPlayed+b.gamesPlayed, bestScore:Math.max(a.bestScore,b.bestScore), totalCorrect:a.totalCorrect+b.totalCorrect, totalWrong:a.totalWrong+b.totalWrong, totalPoints:a.totalPoints+b.totalPoints, pointsGames:a.pointsGames+b.pointsGames, bestStreak:Math.max(a.bestStreak,b.bestStreak), history:joinHistory(a.history,b.history), badges:[...a.badges,...b.badges] });
}
function recordMatch(prev, r) {
  prev = cleanStats(prev);
  const played = r.correct + r.wrong;
  const next = {
    gamesPlayed: prev.gamesPlayed + 1,
    bestScore: Math.max(prev.bestScore, r.score),
    totalCorrect: prev.totalCorrect + r.correct,
    totalWrong: prev.totalWrong + r.wrong,
    totalPoints: prev.totalPoints + r.score,
    pointsGames: prev.pointsGames + 1,
    bestStreak: Math.max(prev.bestStreak, r.bestStreak || 0),
    history: [{ date: new Date().toISOString(), score: r.score, correct: r.correct, wrong: r.wrong, mode: r.mode || "Solo Innings" }, ...prev.history].slice(0, HISTORY_MAX),
    badges: prev.badges,
  };
  return withBadges(next, played >= 4 && r.correct / played >= 0.8 ? ["sharp-eye"] : []);
}
function loadLocalStats(uid) {
  try { return cleanStats(JSON.parse(localStorage.getItem(LS_STATS_PREFIX + uid) || "{}")); } catch { return cleanStats({}); }
}
function saveLocalStats(uid, st) {
  try { localStorage.setItem(LS_STATS_PREFIX + uid, JSON.stringify(cleanStats(st))); } catch {}
}
// Cloud copy at users/{uid}. Needs the updated Firestore rules; if they
// aren't published yet this fails silently and the local copy still works.
async function loadCloudStats(uid) {
  try { const snap = await getDoc(doc(db, "users", uid)); return snap.exists() ? cleanStats(snap.data().stats) : null; } catch { return null; }
}
async function saveCloudStats(uid, st) {
  try { await setDoc(doc(db, "users", uid), { stats: cleanStats(st), updatedAt: serverTimestamp() }, { merge: true }); } catch {}
}
const LS_CORRECT_KEY = "cricketiq_correct_ids";
const LS_RECENT_KEY  = "cricketiq_recent_ids";
const LS_SEEN_SIGNIN_KEY = "cricketiq_seen_signin_prompt"; // "1" once shown, whether signed in or skipped

function loadIdSet(key) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return new Set();
    const arr = JSON.parse(raw);
    return new Set(Array.isArray(arr) ? arr.filter(Number.isInteger) : []);
  } catch {
    return new Set(); // localStorage unavailable (private browsing, etc.) — degrade gracefully
  }
}

function saveIdSet(key, set) {
  try {
    localStorage.setItem(key, JSON.stringify([...set]));
  } catch {
    // Quota exceeded or unavailable — fine, this is a nice-to-have, not critical
  }
}

function loadFlag(key) {
  try { return localStorage.getItem(key) === "1"; } catch { return false; }
}
function saveFlag(key, value) {
  try { localStorage.setItem(key, value ? "1" : "0"); } catch { /* ignore */ }
}

// ═══════════════════════════════════════════════════════════════════════════════
// ROOT APP
// ═══════════════════════════════════════════════════════════════════════════════
export default function App() {
  const [screen, setScreen]     = useState("home");
  const [showPlayModeModal, setShowPlayModeModal] = useState(false);
  const [activeRoomCode, setActiveRoomCode] = useState(null);
  const [answered, setAnswered] = useState(() => loadIdSet(LS_CORRECT_KEY)); // correctly answered — excluded forever
  const [recentlySeen, setRecentlySeen] = useState(() => loadIdSet(LS_RECENT_KEY)); // all shown last game — excluded next game
  const [stats, setStats]       = useState(() => cleanStats({}));

  // Persist to localStorage whenever these change, so a returning player
  // (new tab, reopened browser, different day) keeps getting fresh questions.
  useEffect(() => { saveIdSet(LS_CORRECT_KEY, answered); }, [answered]);
  useEffect(() => { saveIdSet(LS_RECENT_KEY, recentlySeen); }, [recentlySeen]);

  // ── Google Sign-In gate ──
  // Shown once, right after the player's first-ever completed game (win or
  // lose). Never asked again after that — whether they signed in or skipped.
  const [user, setUser] = useState(null); // Firebase user object, or null
  const [authReady, setAuthReady] = useState(false); // true once Firebase has checked for an existing session
  const [hasSeenSignInPrompt, setHasSeenSignInPrompt] = useState(() => loadFlag(LS_SEEN_SIGNIN_KEY));

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (firebaseUser) => {
      setUser(firebaseUser);
      setAuthReady(true);
      if (firebaseUser) { setHasSeenSignInPrompt(true); saveFlag(LS_SEEN_SIGNIN_KEY, true); }
    });
    return unsubscribe;
  }, []);

  // Real numbers per account. On sign-in: take the bigger of the local and
  // cloud copies, add any games played as a guest this visit, then save back.
  const guestStatsRef = useRef(cleanStats({}));
  const guestMatchesRef = useRef([]); // matches played before logging in; sent to the leaderboard once they log in
  useEffect(() => {
    if (!user) { setStats(cleanStats({})); return; }
    const uid = user.uid;
    let cancelled = false;
    const local = loadLocalStats(uid);
    const guest = guestStatsRef.current; guestStatsRef.current = cleanStats({});
    guestMatchesRef.current.forEach(m => savePending(uid, [...loadPending(uid), m]));
    guestMatchesRef.current = [];
    flushPendingMatches(user);
    setStats(mergeStats(local, guest));
    (async () => {
      const cloud = await loadCloudStats(uid);
      if (cancelled) return;
      const merged = mergeStats(cloud ? maxStats(cloud, local) : local, guest);
      setStats(prev => maxStats(prev, merged));
      saveLocalStats(uid, merged); saveCloudStats(uid, merged);
    })();
    return () => { cancelled = true; };
  }, [user?.uid]);

  const markSignInPromptSeen = () => {
    setHasSeenSignInPrompt(true);
    saveFlag(LS_SEEN_SIGNIN_KEY, true);
  };

  // Only gate the very first-ever completed game: no prior games this
  // session/device (stats.gamesPlayed === 0), not already signed in, and
  // not already shown/dismissed before. authReady avoids a flash of the
  // gate before Firebase has had a chance to report an existing session.
  const showSignInGate = authReady && stats.gamesPlayed === 0 && !user && !hasSeenSignInPrompt;

  // Questions now come from the CricketIQ API instead of a bundled array.
  const [questions, setQuestions] = useState(null); // null = not loaded yet
  const [loadError, setLoadError] = useState(null);
  const [loadKey, setLoadKey]     = useState(0); // bump to retry the fetch

  useEffect(() => {
    let cancelled = false;
    setLoadError(null);
    // Uses /questions/session instead of /questions/game: a much smaller,
    // randomized batch (rather than all 1000 questions every load) that
    // excludes whatever this device has already answered correctly. Faster
    // load, especially on mobile, and it's *why* the no-repeat behavior
    // actually holds across sessions rather than just within one sitting.
    // Deliberately NOT re-run when `answered` changes mid-game — only on
    // initial load / explicit retry (loadKey) — so an in-progress round
    // never gets its question pool swapped out from under it.
    fetch(`${API_BASE_URL}/api/questions/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ excludeIds: [...answered], count: 400 }),
    })
      .then(res => {
        if (!res.ok) throw new Error(`API responded with ${res.status}`);
        return res.json();
      })
      .then(data => {
        if (cancelled) return;
        if (!data.questions || data.questions.length === 0) {
          throw new Error("API returned no questions");
        }
        setQuestions(data.questions);
      })
      .catch(err => {
        if (!cancelled) setLoadError(err.message);
      });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadKey]);


  return (
    <>
      <style>{`
@import url('https://fonts.googleapis.com/css2?family=Anton&family=Inter:wght@400;500;600;700&family=Bebas+Neue&family=Barlow+Condensed:wght@400;600;700&family=Barlow:wght@400;500;600&display=swap');
:root{--f-disp:'Anton','Impact','Bebas Neue',sans-serif;--f-body:'Inter',ui-sans-serif,system-ui,-apple-system,'Segoe UI',sans-serif}

@keyframes rippleAnim{0%{transform:scale(0);opacity:1}100%{transform:scale(1);opacity:0}}
@keyframes particleFly{0%{transform:translate(0,0) scale(1);opacity:1}100%{transform:translate(var(--vx),var(--vy)) scale(0);opacity:0}}
@keyframes scorePop{0%{transform:translateY(0) scale(1);opacity:1}100%{transform:translateY(-40px) scale(1.4);opacity:0}}
@keyframes fadeSlideUp{from{opacity:0;transform:translateY(30px)}to{opacity:1;transform:translateY(0)}}
@keyframes fadeIn{from{opacity:0}to{opacity:1}}
@keyframes scaleIn{from{opacity:0;transform:scale(0.85)}to{opacity:1;transform:scale(1)}}
@keyframes heartbeat{0%,100%{transform:scale(1)}50%{transform:scale(0.8)}}
@keyframes streakPop{0%{transform:scale(0.5) rotate(-5deg);opacity:0}60%{transform:scale(1.15) rotate(2deg)}100%{transform:scale(1) rotate(0);opacity:1}}
@keyframes glowPulse{0%,100%{opacity:0.18}50%{opacity:0.32}}
@keyframes confettiFall{0%{transform:translateY(-20px) rotate(0);opacity:1}100%{transform:translateY(110vh) rotate(720deg);opacity:0}}
@keyframes ringRotate{from{transform:rotate(0)}to{transform:rotate(360deg)}}
@keyframes dotPop{from{transform:scale(0)}to{transform:scale(1)}}
@keyframes cardFlipOut{0%{transform:rotateY(0)}100%{transform:rotateY(-90deg)}}
@keyframes barGrow{from{width:0}to{width:100%}}
@keyframes hsIn{from{opacity:0;transform:translateY(40px)}to{opacity:1;transform:translateY(0)}}
@keyframes ballOrbit{0%,100%{transform:scale(1) rotate(0)}50%{transform:scale(1.08) rotate(8deg)}}
@keyframes lightSweep{0%,100%{opacity:0.06}50%{opacity:0.14}}

*,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
html,body{min-height:100%;background:#080B16}
body{font-family:var(--f-body);color:#F5F7FF;overflow-x:hidden;text-size-adjust:100%;-webkit-text-size-adjust:100%;-moz-text-size-adjust:100%}
button{font-family:inherit;cursor:pointer;border:none;outline:none;background:none}
button:disabled{cursor:not-allowed}

/* ── HOME ─────────────────────────────── */
.hs-root{
  min-height:100vh;min-height:100dvh;width:100%;max-width:520px;margin:0 auto;
  padding:calc(28px + env(safe-area-inset-top, 0px)) calc(20px + env(safe-area-inset-right, 0px)) calc(40px + env(safe-area-inset-bottom, 0px)) calc(20px + env(safe-area-inset-left, 0px));
  position:relative;overflow:hidden;
  display:flex;flex-direction:column;align-items:center;justify-content:center;gap:22px;
}
.hs-light{position:absolute;width:500px;height:500px;border-radius:50%;pointer-events:none;animation:lightSweep 4s infinite ease-in-out;}
.hs-user-wrap{position:absolute;top:calc(16px + env(safe-area-inset-top, 0px));right:calc(16px + env(safe-area-inset-right, 0px));z-index:3}
.hs-user-chip{
  display:flex;align-items:center;gap:6px;
  background:#0f172a;border:1px solid #1e3a5f;border-radius:20px;
  padding:4px 12px 4px 4px;
}
.hs-user-avatar{width:24px;height:24px;border-radius:50%;object-fit:cover}
.hs-user-avatar-fallback{display:flex;align-items:center;justify-content:center;background:#334155;color:#e2e8f0;font-size:12px;font-weight:700}
.hs-user-name{font-size:11px;color:#94a3b8;max-width:110px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.hs-user-menu{
  position:absolute;top:calc(100% + 6px);right:0;min-width:120px;
  background:#0f172a;border:1px solid #1e3a5f;border-radius:12px;
  padding:4px;box-shadow:0 8px 24px rgba(0,0,0,0.4);
  animation:scaleIn 0.15s ease both;transform-origin:top right;
}
.hs-user-menu-item{
  width:100%;text-align:left;font-size:13px;color:#f87171;
  padding:8px 12px;border-radius:8px;
}
@media (hover: hover) {
  .hs-user-menu-item:hover{background:#ef444422}
}
.hs-light-1{background:radial-gradient(circle,#f59e0b22 0%,transparent 70%);top:-150px;left:-100px;animation-delay:0s}
.hs-light-2{background:radial-gradient(circle,#ef444422 0%,transparent 70%);top:-100px;right:-120px;animation-delay:1.5s}
.hs-light-3{background:radial-gradient(circle,#38bdf822 0%,transparent 70%);bottom:-200px;left:50%;transform:translateX(-50%);animation-delay:3s}
.hs-ring{position:absolute;border-radius:50%;border:1px solid rgba(255,255,255,0.03);left:50%;top:40%;pointer-events:none;}
.hs-ring-1{width:300px;height:300px;transform:translate(-50%,-50%)}
.hs-ring-2{width:500px;height:500px;transform:translate(-50%,-50%)}
.hs-ring-3{width:700px;height:700px;transform:translate(-50%,-50%)}

.hs-content{display:flex;flex-direction:column;align-items:center;gap:22px;width:100%;position:relative;z-index:1;}
.hs-content.hs-in{animation:hsIn 0.25s ease both}

.hs-logo-block{text-align:center;display:flex;flex-direction:column;align-items:center;gap:8px}
.hs-ball-wrap{position:relative;display:inline-block;margin-bottom:4px}
.hs-ball{width:84px;height:84px;display:block;border-radius:50%;animation:ballOrbit 3s ease-in-out infinite;filter:drop-shadow(0 0 24px rgba(200,255,77,0.5))}
.hs-ball-glow{position:absolute;inset:-14px;border-radius:50%;background:radial-gradient(circle,rgba(200,255,77,0.22),transparent 70%);pointer-events:none}
.hs-title{font-family:var(--f-disp);font-weight:400;font-size:64px;letter-spacing:.05em;line-height:1;color:#F5F7FF}
.hs-title span{color:#C8FF4D}
.hs-tagline{font-family:'Barlow Condensed',sans-serif;font-size:12px;letter-spacing:4px;color:#475569;text-transform:uppercase}

.hs-stats{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;width:100%}
.hs-stat-card{background:linear-gradient(135deg,#0f172a,#1e293b);border:1px solid #1e3a5f;border-radius:14px;padding:16px 8px;text-align:center;animation:scaleIn 0.25s ease both}
.hs-stat-icon{font-size:22px;margin-bottom:4px}
.hs-stat-val{font-family:'Bebas Neue',sans-serif;font-size:30px;color:#f59e0b}
.hs-stat-lbl{font-size:10px;color:#475569;letter-spacing:2px;text-transform:uppercase;margin-top:2px}

.hs-rules{width:100%;background:linear-gradient(135deg,#0f172a,#1a2744);border:1px solid #1e3a5f;border-radius:16px;padding:18px 16px}
.hs-rules-grid{display:flex;flex-direction:column;gap:12px}
.hs-rule-item{display:flex;gap:12px;align-items:flex-start}
.hs-rule-icon{font-size:20px;flex-shrink:0;margin-top:1px}
.hs-rule-text{flex:1;min-width:0;text-align:left}
.hs-rule-head{font-family:'Barlow Condensed',sans-serif;font-weight:700;font-size:14px;color:#e2e8f0;letter-spacing:1px;text-align:left}
.hs-rule-sub{font-size:12px;color:#64748b;margin-top:2px;text-align:left}

.hs-cta{
  width:100%;padding:0;border-radius:16px;overflow:hidden;
  background:linear-gradient(135deg,#b5d99c,#ffff82);
  box-shadow:0 8px 32px #b5d99c44;transition:transform 0.2s,box-shadow 0.2s;
}
@media (hover: hover) {
  .hs-cta:hover{transform:translateY(-3px);box-shadow:0 12px 40px #b5d99c66}
  .hs-cta:hover .hs-cta-arrow{transform:translateX(4px)}
}
.hs-cta:active{transform:translateY(0)}
.hs-cta-inner{display:flex;align-items:center;justify-content:center;gap:12px;padding:18px 32px;font-family:'Bebas Neue',sans-serif;font-size:24px;letter-spacing:3px;color:#0f172a}
.hs-cta-arrow{font-size:18px;animation:none;transition:transform 0.2s}
.hs-cta-shine{position:absolute;top:0;left:-100%;width:60%;height:100%;background:linear-gradient(105deg,transparent,rgba(255,255,255,0.2),transparent);animation:shineSlide 3s infinite;pointer-events:none}
.hs-signin-row{display:flex;flex-direction:column;align-items:center;gap:10px;width:100%;margin-top:2px}
.hs-signin-prompt{font-family:'Barlow Condensed',sans-serif;font-size:14px;color:#94a3b8;text-align:center;margin:0}
.hs-google-btn{width:100%}
.hs-google-btn-primary{padding:18px;font-size:17px}
.hs-signin-error{font-size:11px;color:#ef4444;text-align:center;max-width:280px;margin:0}
.hs-ad-strip{width:100%;margin-top:8px}
.hs-footer-links{display:flex;align-items:center;justify-content:center;gap:8px;margin-top:4px;font-size:11px;color:#475569}
/* ── HOME v2 (Stadium Night nav shell) ─────────────── */
@keyframes hnToast{from{opacity:0;transform:translate(-50%,8px)}to{opacity:1;transform:translate(-50%,0)}}
html,body{width:100%;max-width:none}
body{display:block !important;place-items:initial !important}
#root{max-width:none !important;width:100% !important;margin:0 !important;padding:0 !important;border:0 !important;text-align:left !important}
.hn-root{min-height:100vh;min-height:100dvh;width:100%;position:relative;overflow-x:hidden;background:#080B16;color:#F5F7FF;font-family:var(--f-body)}
.hn-floodlight{position:absolute;left:0;right:0;top:0;height:520px;pointer-events:none;background:radial-gradient(ellipse 80% 60% at 50% -10%,rgba(200,255,77,0.18),transparent 70%)}
.hn-bar{position:sticky;top:0;z-index:20;border-bottom:1px solid rgba(60,75,120,0.6);background:rgba(8,11,22,0.72);backdrop-filter:blur(16px);-webkit-backdrop-filter:blur(16px);padding-top:env(safe-area-inset-top,0px)}
.hn-bar-inner{width:100%;height:64px;padding:0 calc(clamp(16px,4vw,56px) + env(safe-area-inset-right,0px)) 0 calc(clamp(16px,4vw,56px) + env(safe-area-inset-left,0px));display:flex;align-items:center;justify-content:space-between;gap:12px}
.hn-brand{display:flex;align-items:center;gap:10px;flex-shrink:0}
.hn-brand-ball{width:34px;height:34px;border-radius:50%;display:block;box-shadow:0 0 24px -6px #C8FF4D}
.hn-brand-word{font-family:var(--f-disp);font-size:24px;letter-spacing:.05em;line-height:1}
.hn-brand-word span{color:#C8FF4D}
.hn-nav{display:none;align-items:center;gap:4px}
.hn-nav{gap:10px}
.hn-nav-item{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;min-height:38px;padding:6px 14px;border-radius:999px;font-size:14px;font-weight:500;color:#9AA5C4;transition:color .2s,background .2s}
.hn-soon-chip{padding:0 6px;line-height:13px;border-radius:999px;background:#101A33;border:1px solid rgba(200,255,77,0.45);color:#C8FF4D;font-family:var(--f-body);font-size:9px;font-weight:600;letter-spacing:.8px;text-transform:uppercase;white-space:nowrap}
.hn-nav-active{background:#C8FF4D;color:#0B1020}
@media (hover:hover){.hn-nav-item:not(.hn-nav-active):hover{color:#F5F7FF}}
.hn-right{display:flex;align-items:center;gap:8px}
.hn-right .hs-user-wrap{position:relative;top:auto;right:auto}
.hn-login-pill{padding:8px 18px;border-radius:999px;border:1px solid rgba(200,255,77,0.6);color:#C8FF4D;font-size:14px;font-weight:600;transition:background .2s,color .2s}
@media (hover:hover){.hn-login-pill:hover{background:#C8FF4D;color:#0B1020}}
.hn-login-pill:disabled{opacity:.6}
.hn-login-pill.hn-pending{visibility:hidden}
.hn-burger{width:40px;height:40px;border-radius:50%;border:1px solid #2A3558;color:#F5F7FF;font-size:16px;display:grid;place-items:center}
.hn-drawer{width:100%;padding:12px clamp(16px,4vw,56px) 16px;display:grid;grid-template-columns:1fr 1fr;gap:8px;border-top:1px solid rgba(60,75,120,0.6);animation:fadeIn .2s ease both}
.hn-drawer-item{display:flex;align-items:center;justify-content:space-between;padding:12px 14px;border-radius:12px;border:1px solid rgba(60,75,120,0.7);font-size:14px;color:#9AA5C4;text-align:left}
.hn-drawer-item em{font-style:normal;font-size:10px;letter-spacing:1px;text-transform:uppercase;color:#6B7699}
.hn-drawer-active{background:#C8FF4D;color:#0B1020;border-color:#C8FF4D}
.hn-toast{position:fixed;left:50%;bottom:calc(28px + env(safe-area-inset-bottom,0px));transform:translateX(-50%);z-index:60;background:#101A33;border:1px solid rgba(200,255,77,0.5);color:#F5F7FF;padding:10px 18px;border-radius:999px;font-size:13px;white-space:nowrap;animation:hnToast .2s ease both}
.hn-main{position:relative;z-index:1;width:100%;padding:28px calc(clamp(16px,4vw,56px) + env(safe-area-inset-right,0px)) calc(40px + env(safe-area-inset-bottom,0px)) calc(clamp(16px,4vw,56px) + env(safe-area-inset-left,0px));display:flex;flex-direction:column;gap:28px}
.hn-main.hs-in{animation:hsIn .25s ease both}
.hn-hero{text-align:center;display:flex;flex-direction:column;align-items:center;gap:18px;padding-top:12px}
.hn-eyebrow{display:inline-block;padding:6px 16px;border-radius:999px;border:1px solid rgba(200,255,77,0.4);background:rgba(200,255,77,0.1);color:#C8FF4D;font-size:11px;font-weight:600;letter-spacing:3px;text-transform:uppercase}
.hn-h1{font-family:var(--f-disp);font-weight:400;font-size:clamp(56px,15vw,112px);line-height:.95;letter-spacing:2px}
.hn-h1 span{color:#C8FF4D;text-shadow:0 0 36px rgba(200,255,77,0.7)}
.hn-lede{max-width:520px;font-size:15px;line-height:1.55;color:#9AA5C4;text-wrap:balance}
.hn-cta-row{margin-top:8px;display:flex;flex-wrap:wrap;gap:12px;justify-content:center;width:100%}
.hn-cta{display:inline-flex;align-items:center;gap:10px;padding:16px 34px;border-radius:999px;background:#C8FF4D;color:#0B1020;font-family:var(--f-disp);font-size:22px;letter-spacing:2px;box-shadow:0 0 40px -8px rgba(200,255,77,0.6);transition:transform .2s}
.hn-cta-arrow{font-size:13px;transition:transform .2s}
@media (hover:hover){.hn-cta:hover{transform:scale(1.03)}.hn-cta:hover .hn-cta-arrow{transform:translateX(4px)}}
.hn-cta:active{transform:scale(.99)}
.hn-cta-ghost{padding:16px 26px;border-radius:999px;border:1px solid #2A3558;color:#F5F7FF;font-family:var(--f-disp);font-size:22px;letter-spacing:2px;transition:border-color .2s,color .2s}
@media (hover:hover){.hn-cta-ghost:hover{border-color:rgba(200,255,77,0.7);color:#C8FF4D}}
.hn-signin{max-width:360px}
.hn-stats-wrap{display:flex;flex-direction:column;gap:12px}
.hn-stats-label{margin:0;font-size:11px;font-weight:600;letter-spacing:3px;color:#9AA5C4;text-align:center}
.hn-stats{display:grid;grid-template-columns:repeat(4,1fr);gap:8px}
.hn-stats .hn-stat{padding:16px 4px;border-radius:16px}
.hn-stats .hn-stat-val{font-size:30px}
.hn-stats .hn-stat-lbl{font-size:9px;letter-spacing:1.6px}
.hn-stats .hn-stat:nth-child(4) .hn-stat-val{color:#F87171}
.hn-stat{padding:18px 8px;text-align:center;border-radius:18px;background:rgba(16,26,51,0.78);border:1px solid rgba(60,75,120,0.8);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px)}
.hn-stat-val{font-family:var(--f-disp);font-size:38px;line-height:1;color:#C8FF4D}
.hn-stat-lbl{margin-top:6px;font-size:10px;letter-spacing:2.5px;color:#9AA5C4}
.hn-tiles{display:grid;grid-template-columns:1fr;gap:14px}
.hn-tile{position:relative;text-align:left;color:#F5F7FF;display:block;width:100%;padding:22px;border-radius:18px;border:1px solid #1E2848;overflow:hidden;transition:transform .25s cubic-bezier(.22,1,.36,1),border-color .2s}
@media (hover:hover){.hn-tile:hover{transform:translateY(-4px);border-color:rgba(200,255,77,0.4)}}
.hn-tile:active{transform:translateY(-1px) scale(.99)}
.hn-tone-lime{background:linear-gradient(135deg,rgba(200,255,77,0.2),rgba(200,255,77,0.04))}
.hn-tone-sky{background:linear-gradient(135deg,rgba(56,189,248,0.22),rgba(56,189,248,0.04))}
.hn-tone-amber{background:linear-gradient(135deg,rgba(245,176,65,0.22),rgba(245,176,65,0.04))}
.hn-tone-green{background:linear-gradient(135deg,rgba(74,222,128,0.2),rgba(74,222,128,0.04))}
.hn-tile-icon{display:block;font-size:26px;color:#C8FF4D;line-height:1}
.hn-tile-arrow{position:absolute;top:18px;right:20px;color:#6B7699;font-size:18px}
.hn-tile-title{margin-top:16px;font-family:var(--f-disp);font-weight:400;font-size:26px;letter-spacing:1px}
.hn-tile-body{margin-top:4px;font-size:14px;color:#9AA5C4}
.hn-tile-soon{opacity:.8}
.hn-tile-badge{position:absolute;right:18px;bottom:16px;padding:3px 9px;border-radius:999px;border:1px solid #2A3558;font-size:10px;letter-spacing:1.5px;color:#9AA5C4}
@media (min-width:640px){
  .hn-tiles{grid-template-columns:1fr 1fr}
  .hn-main{gap:36px;padding-top:40px}
}
@media (min-width:1024px){
  .hn-nav{display:flex}
  .hn-burger{display:none}
}
@media (max-width:520px){.hn-right .hs-user-name{display:none}.hn-right .hs-user-chip{padding:4px}.hn-brand-word{font-size:22px}.hn-brand-ball{width:30px;height:30px}.hn-bar-inner{gap:8px}}
@media (prefers-reduced-motion:reduce){.hn-main.hs-in,.hn-toast,.hn-drawer{animation:none}}

/* ── ROOMS + LOBBY (sizes follow the Lovable design spec) ───────────── */
.hn-brand{background:none;text-align:left;color:#F5F7FF;padding:0}
.rm-main{position:relative;z-index:1;width:100%;max-width:800px;margin:0 auto;padding:32px calc(16px + env(safe-area-inset-right,0px)) calc(64px + env(safe-area-inset-bottom,0px)) calc(16px + env(safe-area-inset-left,0px));animation:hsIn .25s ease both}
.rm-h1{font-family:var(--f-disp);font-weight:400;font-size:60px;line-height:1;letter-spacing:.02em;color:#F5F7FF}
.rm-lede{margin-top:8px;font-size:16px;line-height:1.5;color:#9AA5C4}
.rm-name{display:block;width:100%;max-width:420px;margin-top:20px;background:#080B16;border:1px solid #2B3758;border-radius:20px;padding:12px 16px;font-family:var(--f-body);font-size:16px;color:#F5F7FF}
.rm-name::placeholder{color:#5B6688}
.rm-name:focus,.rm-code:focus,.rm-q-input:focus{outline:none;border-color:#C8FF4D}
.rm-grid{display:grid;grid-template-columns:1fr;gap:16px;margin-top:32px}
.rm-card{padding:24px;border-radius:24px;background:rgba(16,26,51,0.78);border:1px solid rgba(43,55,88,0.8);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);display:flex;flex-direction:column}
.rm-card-icon{font-size:28px;line-height:1}
.rm-icon-lime{color:#C8FF4D}
.rm-icon-sky{color:#38BDF8}
.rm-card-title{margin-top:16px;font-family:var(--f-disp);font-weight:400;font-size:30px;line-height:1.2;letter-spacing:.02em;color:#F5F7FF}
.rm-card-body{margin-top:4px;font-size:14px;line-height:1.45;color:#9AA5C4}
.rm-q{margin-top:20px}
.rm-q-label{font-size:12px;letter-spacing:.1em;text-transform:uppercase;color:#9AA5C4}
.rm-q-row{display:flex;gap:8px;margin-top:8px}
.rm-q-chip{flex:1;min-width:0;padding:10px 12px;border-radius:20px;border:1px solid #2B3758;background:transparent;color:#F5F7FF;font-family:var(--f-disp);font-size:20px;line-height:1.4;transition:border-color .2s,background .2s,color .2s}
.rm-q-chip.rm-q-on{background:#C8FF4D;border-color:#C8FF4D;color:#0B1020}
@media (hover:hover){.rm-q-chip:not(.rm-q-on):hover{border-color:rgba(200,255,77,0.6)}}
.rm-q-custom-wrap{margin-top:16px;animation:fadeIn .2s ease both}
.rm-q-custom-label{font-size:14px;color:#9AA5C4}
.rm-q-input{display:block;width:100%;margin-top:8px;background:#080B16;border:1px solid #2B3758;border-radius:20px;padding:12px 16px;font-family:var(--f-disp);font-size:24px;color:#F5F7FF}
.rm-q-input::placeholder{color:#5B6688}
.rm-q-help{margin-top:8px;font-size:12px;color:#9AA5C4}
.rm-q-help-bad{color:#F87171}
.rm-code{display:block;width:100%;margin-top:20px;background:#080B16;border:1px solid #2B3758;border-radius:20px;padding:14px 16px;text-align:center;font-family:var(--f-disp);font-size:30px;letter-spacing:.4em;text-indent:.4em;color:#F5F7FF}
.rm-code::placeholder{color:rgba(154,165,196,0.4)}
.rm-btn-primary,.rm-btn-outline{width:100%;margin-top:auto;padding:14px;border-radius:999px;font-family:var(--f-disp);font-size:20px;line-height:1.4;letter-spacing:.05em;transition:background .2s,color .2s,transform .15s}
.rm-card .rm-q,.rm-card .rm-code{margin-bottom:24px}
.rm-btn-primary{border:1px solid #C8FF4D;background:#C8FF4D;color:#0B1020;box-shadow:0 0 40px -8px rgba(200,255,77,0.55)}
.rm-btn-outline{border:1px solid #38BDF8;color:#38BDF8}
@media (hover:hover){.rm-btn-outline:hover{background:#38BDF8;color:#0B1020}}
.rm-btn-primary:active,.rm-btn-outline:active{transform:scale(.97)}
.rm-btn-primary:disabled{opacity:.4;cursor:not-allowed}
.rm-btn-outline:disabled{opacity:.6}
.rm-error{margin-top:16px;font-size:14px;color:#F87171}
.rm-how{margin-top:32px;padding:24px;border-radius:24px;border:1px solid #2B3758}
.rm-how-title{display:flex;align-items:center;gap:8px;font-family:var(--f-disp);font-weight:400;font-size:24px;line-height:1.3;letter-spacing:.02em;color:#F5F7FF}
.rm-how-title svg{color:#C8FF4D}
.rm-steps{list-style:none;margin-top:16px;display:flex;flex-direction:column;gap:12px;font-size:14px;line-height:1.45;color:#9AA5C4}
.rm-steps li{display:flex;gap:12px}
.rm-step-num{flex-shrink:0;width:24px;height:24px;border-radius:50%;display:grid;place-items:center;background:rgba(200,255,77,0.15);color:#C8FF4D;font-size:12px;font-weight:700}
.rm-solo-wrap{margin-top:24px;text-align:center}
.rm-solo{font-size:14px;color:#9AA5C4}
@media (hover:hover){.rm-solo:hover{color:#C8FF4D}}
@media (min-width:640px){.rm-grid{grid-template-columns:1fr 1fr}}
@media (min-width:768px){.rm-h1{font-size:60px}}

.lob-main{position:relative;z-index:1;width:100%;max-width:608px;margin:0 auto;padding:24px calc(16px + env(safe-area-inset-right,0px)) calc(64px + env(safe-area-inset-bottom,0px)) calc(16px + env(safe-area-inset-left,0px));text-align:center;animation:hsIn .25s ease both}
.lob-label{font-size:12px;letter-spacing:.3em;text-transform:uppercase;color:#9AA5C4}
.lob-code-box{margin-top:8px;display:inline-flex;align-items:center;gap:12px;padding:16px 32px;border-radius:24px;border:1px solid rgba(200,255,77,0.4);background:rgba(200,255,77,0.1);box-shadow:0 0 40px -8px rgba(200,255,77,0.55);font-family:var(--f-disp);font-size:60px;line-height:1;letter-spacing:.2em;color:#C8FF4D;transition:transform .15s}
.lob-code-box:active{transform:scale(.96)}
.lob-copy-ic{font-family:var(--f-body);font-size:20px;letter-spacing:0;opacity:.6}
.lob-share{display:block;margin:16px auto 0;padding:6px 18px;border-radius:999px;border:1px solid rgba(200,255,77,0.5);color:#C8FF4D;font-family:var(--f-disp);font-size:15px;letter-spacing:.08em;transition:background .2s,color .2s}
@media (hover:hover){.lob-share:hover{background:#C8FF4D;color:#0B1020}}
.lob-list{margin-top:32px;display:grid;gap:12px;text-align:left}
.lob-row{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:16px 20px;border-radius:20px;background:rgba(16,26,51,0.78);border:1px solid rgba(43,55,88,0.8);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px)}
.lob-left{display:flex;align-items:center;gap:12px;min-width:0}
.lob-avatar{flex-shrink:0;width:40px;height:40px;border-radius:50%;display:grid;place-items:center;background:rgba(200,255,77,0.15);color:#C8FF4D;font-family:var(--f-disp);font-size:18px}
.lob-name{font-family:var(--f-disp);font-size:20px;line-height:1.4;letter-spacing:.02em;color:#F5F7FF;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.lob-role{font-size:12px;line-height:1.35;color:#9AA5C4}
.lob-chip{display:inline-flex;align-items:center;gap:6px;flex-shrink:0;padding:4px 12px;border-radius:999px;background:rgba(74,222,128,0.15);color:#4ADE80;font-size:12px;line-height:1.5}
.lob-chip-ready{background:#4ADE80;color:#0B1020;font-weight:600}
.lob-meta{margin-top:24px;display:flex;align-items:center;justify-content:center;gap:8px;font-size:14px;color:#9AA5C4}
.lob-cta{margin-top:32px;display:grid;gap:12px}
.lob-ready{width:100%;padding:12px;border-radius:999px;border:1px solid #2B3758;color:#F5F7FF;font-family:var(--f-disp);font-size:20px;line-height:1.4;letter-spacing:.05em;transition:border-color .2s,background .2s,color .2s}
.lob-ready-on{border-color:#4ADE80;background:rgba(74,222,128,0.15);color:#4ADE80}
@media (hover:hover){.lob-ready:not(.lob-ready-on):hover{border-color:rgba(200,255,77,0.6)}}
.lob-start{width:100%;padding:16px;border-radius:999px;background:#C8FF4D;color:#0B1020;font-family:var(--f-disp);font-size:24px;line-height:1.35;letter-spacing:.05em;box-shadow:0 0 40px -8px rgba(200,255,77,0.55);transition:transform .15s}
.lob-start:active:not(:disabled){transform:scale(.97)}
.lob-start:disabled{opacity:.4;cursor:not-allowed}
.lob-hint{font-size:12px;color:#9AA5C4}
.lob-waiting{padding:16px;border-radius:999px;border:1px dashed #2B3758;color:#9AA5C4;font-size:14px}
.lob-leave{padding-top:8px;font-size:14px;color:#9AA5C4}
@media (hover:hover){.lob-leave:hover{color:#C8FF4D}}
.lob-error{font-size:14px;color:#F87171}
@media (prefers-reduced-motion:reduce){.rm-main,.lob-main,.rm-q-custom-wrap{animation:none}}



.hs-footer-links a{color:#64748b;text-decoration:underline}
.rs-ad-strip{width:100%;margin-top:8px}
@keyframes shineSlide{0%{left:-100%}50%,100%{left:150%}}

.hs-footer{font-size:11px;color:#334155;letter-spacing:2px;text-transform:uppercase}

/* ── QUIZ ─────────────────────────────── */
.qs-root{
  min-height:100vh;min-height:100dvh;width:100%;max-width:520px;margin:0 auto;
  padding:calc(20px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) calc(28px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px));
  display:flex;flex-direction:column;gap:14px;
  position:relative;overflow:hidden;
  transform:translateZ(0);-webkit-transform:translateZ(0);
}
.qs-bg-glow{position:absolute;width:500px;height:500px;border-radius:50%;filter:blur(90px);opacity:0.08;top:50%;left:50%;transform:translate(-50%,-50%);pointer-events:none;z-index:0;animation:glowPulse 3s infinite;transition:background 0.5s}

.qs-topbar{display:flex;align-items:center;gap:6px;position:relative;z-index:1;flex-wrap:wrap;row-gap:8px}
.qs-topbar-spacer{flex:1;min-width:4px}
.qs-topbar-divider{width:1px;height:24px;background:#1e3a5f;flex-shrink:0}
.qs-lives{display:flex;gap:4px;flex-shrink:0}
.qs-heart{font-size:19px;transition:all 0.3s}
.qs-heart.dead{animation:heartbeat 0.4s ease}
.qs-score-wrap{position:relative;flex-shrink:0}
.qs-score{font-family:var(--f-disp);font-size:19px;color:#f59e0b;background:#0f172a;border:1px solid #f59e0b33;border-radius:18px;padding:3px 11px;white-space:nowrap}
.qs-score span{font-size:11px;color:#475569;margin-left:2px}
.qs-streak{font-family:var(--f-disp);font-size:15px;color:var(--sc);background:color-mix(in srgb,var(--sc) 15%,transparent);border:1px solid color-mix(in srgb,var(--sc) 40%,transparent);border-radius:18px;padding:3px 9px;animation:streakPop 0.4s ease;flex-shrink:0;white-space:nowrap}

.qs-ll-mini-row{display:flex;gap:6px;flex-shrink:0}
.qs-ll-mini{
  display:flex;align-items:center;justify-content:center;gap:3px;
  background:linear-gradient(135deg,#0f172a,#1e293b);
  border:1.5px solid #1e3a5f;border-radius:9px;padding:5px 8px;
  transition:all 0.2s;position:relative;flex-shrink:0;
}
@media (hover: hover) {
  .qs-ll-mini:hover:not(:disabled){border-color:#a78bfa;box-shadow:0 3px 12px #a78bfa22}
}
.qs-ll-mini-icon{font-family:var(--f-disp);font-size:12px;color:#a78bfa;letter-spacing:0.5px;white-space:nowrap}
.qs-ll-mini-used{opacity:0.35}
.qs-ll-mini-strike{position:absolute;inset:0;border-radius:10px;overflow:hidden}
.qs-ll-mini-strike::after{content:'';position:absolute;top:50%;left:-5%;width:110%;height:1.5px;background:#ef4444;transform:rotate(-20deg)}

.qs-ribbon{display:flex;align-items:center;justify-content:space-between;background:linear-gradient(135deg,#0f172a,#131c35);border:1px solid #1e3a5f;border-radius:14px;padding:10px 16px;position:relative;z-index:1}
.qs-ribbon-item{display:flex;flex-direction:column;align-items:center;gap:2px;flex:1}
.qs-ribbon-val{font-family:var(--f-disp);font-size:22px;line-height:1;transition:color 0.3s}
.qs-ribbon-lbl{font-size:9px;color:#475569;letter-spacing:2px;font-family:var(--f-body);font-weight:700}
.qs-ribbon-sep{width:1px;height:28px;background:#1e3a5f}

.qs-card-wrap{
  background:linear-gradient(135deg,#0f172a 0%,#131c35 100%);
  border:1px solid #1e3a5f;border-radius:20px;padding:20px;
  position:relative;z-index:1;
  transform-style:preserve-3d;transition:transform 0.35s ease;
}
.qs-card-wrap.flipping{animation:cardFlipOut 0.4s ease forwards}
.qs-card-top{display:flex;justify-content:space-between;align-items:center;margin-bottom:12px}
.qs-cat-badge{
  font-family:var(--f-body);font-size:12px;font-weight:700;letter-spacing:2px;
  color:var(--cc);background:color-mix(in srgb,var(--cc) 15%,transparent);
  border:1px solid color-mix(in srgb,var(--cc) 35%,transparent);
  border-radius:20px;padding:5px 12px;display:flex;gap:6px;align-items:center;
}
.qs-qnum{font-family:var(--f-disp);font-size:13px;letter-spacing:3px;margin-bottom:10px}
.qs-qtext{font-family:var(--f-body);font-size:18px;font-weight:600;line-height:1.5;color:#e2e8f0}
.qs-correct-reveal{font-family:var(--f-disp);font-size:20px;color:#34d399;margin-top:8px;letter-spacing:1px}

.qs-options{display:flex;flex-direction:column;gap:10px;position:relative;z-index:1}
.qs-opt{
  display:flex;align-items:center;gap:13px;padding:14px 16px;
  border-radius:14px;border:1.5px solid #1e3a5f;
  background:linear-gradient(135deg,#0f172a,#131c35);
  text-align:left;transition:transform 0.15s,border-color 0.2s,background 0.2s;
  animation:fadeSlideUp 0.35s ease both;
  opacity:1;
  color:#e2e8f0;width:100%;
}
@media (hover: hover) {
  .qs-opt:hover:not(:disabled){transform:translateX(6px);border-color:var(--cc);background:linear-gradient(135deg,#1a2744,#1e2f50)}
}
.qs-opt-label{
  width:32px;height:32px;border-radius:9px;display:flex;align-items:center;justify-content:center;
  font-family:var(--f-disp);font-size:16px;flex-shrink:0;
  background:#1e293b;color:#64748b;border:1.5px solid #334155;transition:all 0.2s;
}
.qs-opt-label-correct{background:#34d399;color:#fff;border-color:#34d399;box-shadow:0 0 12px #34d39966}
.qs-opt-label-wrong{background:#ef4444;color:#fff;border-color:#ef4444;box-shadow:0 0 12px #ef444466}
.qs-opt-text{flex:1;font-size:14px;font-weight:500;line-height:1.4}
.qs-opt-check{font-size:20px;color:#34d399;font-weight:900;margin-left:auto}
.qs-opt-cross{font-size:20px;color:#ef4444;font-weight:900;margin-left:auto}

.qs-opt-correct{border-color:#34d399;background:linear-gradient(135deg,#052e16,#0d2818)!important;animation:scaleIn 0.3s ease}
.qs-opt-wrong{border-color:#ef4444;background:linear-gradient(135deg,#2d0707,#1e0f0f)!important;animation:shake 0.4s ease}
.qs-opt-elim{opacity:0.15 !important;pointer-events:none;animation:none !important;filter:grayscale(1);transform:none !important}
.qs-opt-dim{opacity:0.4 !important;pointer-events:none}
@keyframes shake{0%,100%{transform:translateX(0)}20%{transform:translateX(-8px)}40%{transform:translateX(8px)}60%{transform:translateX(-5px)}80%{transform:translateX(5px)}}

/* ── RESULT ─────────────────────────── */
.rs-root{
  min-height:100vh;min-height:100dvh;width:100%;max-width:520px;margin:0 auto;
  padding:calc(28px + env(safe-area-inset-top, 0px)) calc(20px + env(safe-area-inset-right, 0px)) calc(28px + env(safe-area-inset-bottom, 0px)) calc(20px + env(safe-area-inset-left, 0px));
  display:flex;flex-direction:column;align-items:center;justify-content:center;
  position:relative;overflow:hidden;gap:0;
  transform:translateZ(0);-webkit-transform:translateZ(0);
}
.rs-bg-glow{position:absolute;width:500px;height:500px;border-radius:50%;filter:blur(100px);opacity:0.12;top:50%;left:50%;transform:translate(-50%,-50%);pointer-events:none;animation:glowPulse 2.5s infinite}
.rs-confetti{position:fixed;width:10px;height:10px;border-radius:2px;animation:confettiFall 2s ease-in both}

.rs-content{position:relative;z-index:1;display:flex;flex-direction:column;align-items:center;gap:16px;width:100%;opacity:0;transition:opacity 0.5s,transform 0.5s;transform:translateY(20px)}
.rs-show{opacity:1;transform:translateY(0)}
.rs-icon-wrap{position:relative;display:flex;align-items:center;justify-content:center;width:96px;height:96px;margin:0 auto 24px;isolation:isolate}
.rs-icon-wrap::before{content:'';position:absolute;inset:-12px;border-radius:50%;border:2px solid var(--ring-color,#94a3b8);opacity:0.4;animation:ringRotate 8s linear infinite;pointer-events:none;z-index:-1}
.rs-icon{font-size:80px;line-height:1;display:flex;align-items:center;justify-content:center;animation:scaleIn 0.6s cubic-bezier(.34,1.56,.64,1) both}
.rs-result-label{font-family:var(--f-disp);font-size:36px;letter-spacing:4px}
.rs-result-sub{font-size:14px;color:#94a3b8;text-align:center}
.rs-gameover-tag{font-family:var(--f-body);font-size:12px;letter-spacing:3px;color:#ef4444;background:#ef444411;border:1px solid #ef444433;border-radius:20px;padding:4px 14px}

.rs-score-block{text-align:center;margin:4px 0}
.rs-score-num{font-family:var(--f-disp);font-size:88px;line-height:1;letter-spacing:-2px}
.rs-score-lbl{font-family:var(--f-disp);font-size:16px;letter-spacing:6px;color:#475569;margin-top:-8px}

.rs-bars{width:100%;background:linear-gradient(135deg,#0f172a,#1a2744);border:1px solid #1e3a5f;border-radius:18px;padding:20px;display:flex;flex-direction:column;gap:16px}
.rs-bar-row{animation:fadeSlideUp 0.5s ease both}
.rs-bar-head{display:flex;justify-content:space-between;font-family:var(--f-body);font-size:13px;font-weight:700;letter-spacing:2px;color:#94a3b8;margin-bottom:8px}
.rs-bar-track{background:#1e293b;border-radius:6px;height:8px;overflow:hidden}
.rs-bar-fill{height:100%;border-radius:6px;transition:width 1s cubic-bezier(.34,1.2,.64,1)}

.rs-share-cta{
  width:100%;padding:18px;border-radius:16px;margin-top:4px;
  background:linear-gradient(135deg,#b5d99c,#ffff82);
  border:none;
  font-family:var(--f-disp);font-size:20px;letter-spacing:3px;color:#0f172a;
  transition:all 0.2s;box-shadow:0 4px 16px rgba(181,217,156,0.15);
}
.rs-share-cta:disabled{opacity:0.7}
@media (hover: hover) {
  .rs-share-cta:hover:not(:disabled){transform:translateY(-2px);box-shadow:0 8px 24px rgba(181,217,156,0.25)}
}
.rs-share-error{font-size:12px;color:#ef4444;text-align:center;margin:0}

.rs-cta{
  width:100%;padding:18px;border-radius:16px;
  background:linear-gradient(135deg,#1e293b,#273549);
  border:1.5px solid #334155;
  font-family:var(--f-disp);font-size:20px;letter-spacing:3px;color:#e2e8f0;
  transition:all 0.2s;margin-top:4px;
}
@media (hover: hover) {
  .rs-cta:hover{border-color:#f59e0b;color:#f59e0b;transform:translateY(-2px);box-shadow:0 6px 20px #f59e0b22}
}

/* ── SIGN-IN GATE ─────────────────────── */
.sg-root{
  min-height:100vh;min-height:100dvh;width:100%;max-width:520px;margin:0 auto;
  padding:calc(28px + env(safe-area-inset-top, 0px)) calc(20px + env(safe-area-inset-right, 0px)) calc(28px + env(safe-area-inset-bottom, 0px)) calc(20px + env(safe-area-inset-left, 0px));
  display:flex;flex-direction:column;align-items:center;justify-content:center;
  position:relative;overflow:hidden;
  transform:translateZ(0);-webkit-transform:translateZ(0);
}
.sg-content{display:flex;flex-direction:column;align-items:center;gap:14px;width:100%;text-align:center;opacity:0;transform:translateY(20px);transition:opacity 0.5s,transform 0.5s}
.sg-in{opacity:1;transform:translateY(0)}
.sg-icon{font-size:64px;line-height:1;display:flex;align-items:center;justify-content:center;height:80px;animation:scaleIn 0.6s cubic-bezier(.34,1.56,.64,1) both}
.sg-title{font-family:var(--f-disp);font-size:28px;letter-spacing:2px;margin:0;color:#e2e8f0}
.sg-sub{font-size:14px;color:#94a3b8;line-height:1.5;max-width:340px;margin:0 0 8px}
.sg-google-btn{
  width:100%;max-width:320px;padding:14px 20px;border-radius:14px;
  background:#fff;color:#1f1f1f;
  display:flex;align-items:center;justify-content:center;gap:10px;
  font-family:var(--f-body);font-size:15px;font-weight:600;
  transition:all 0.2s;box-shadow:0 4px 16px rgba(0,0,0,0.2);
}
@media (hover: hover) {
  .sg-google-btn:hover:not(:disabled){transform:translateY(-2px);box-shadow:0 6px 20px rgba(0,0,0,0.3)}
}
.sg-google-btn:disabled{opacity:0.7}
.sg-error{font-size:12px;color:#ef4444;max-width:300px;margin:0}
.sg-skip{margin-top:4px;font-size:13px;color:#64748b;text-decoration:underline;background:none;padding:8px}

/* ── PLAY MODE MODAL ──────────────────── */
.pm-overlay{position:fixed;inset:0;background:rgba(0,0,0,0.32);backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);display:flex;align-items:center;justify-content:center;z-index:50;padding:20px}
.pm-modal{width:100%;max-width:360px;background:linear-gradient(180deg,#0a1420,#0f172a);border-radius:24px;border:1px solid #1e3a5f;padding:26px 22px;animation:scaleIn 0.25s ease both}
.pm-title{font-family:var(--f-disp);font-size:20px;letter-spacing:2px;color:#e2e8f0;text-align:center;margin-bottom:20px}
.pm-card{width:100%;display:flex;align-items:center;gap:14px;border-radius:16px;padding:18px;margin-bottom:12px;text-align:left;transition:transform 0.15s}
.pm-card:last-child{margin-bottom:0}
.pm-card-offline{background:linear-gradient(135deg,#0f172a,#1a2744);border:1.5px solid #1e3a5f}
.pm-card-room{background:linear-gradient(135deg,#0f172a,#1a2744);border:1.5px solid #1e3a5f}
.pm-card-icon{font-size:28px;flex-shrink:0}
.pm-card-text{display:flex;flex-direction:column;gap:2px}
.pm-card-heading{font-family:var(--f-disp);font-size:18px;letter-spacing:1px}
.pm-heading-offline{color:#b5d99c}
.pm-heading-room{color:#c4b5fd}
.pm-card-sub{font-family:var(--f-body);font-size:13px;color:#94a3b8}

/* ── ROOM SCREEN ──────────────────────── */
.room-root{
  min-height:100vh;min-height:100dvh;width:100%;max-width:520px;margin:0 auto;
  padding:calc(20px + env(safe-area-inset-top, 0px)) calc(20px + env(safe-area-inset-right, 0px)) calc(28px + env(safe-area-inset-bottom, 0px)) calc(20px + env(safe-area-inset-left, 0px));
  display:flex;flex-direction:column;position:relative;
  transform:translateZ(0);-webkit-transform:translateZ(0);
}
.room-back{align-self:flex-start;font-family:var(--f-body);font-size:14px;color:#94a3b8;background:none;padding:6px 0;margin-bottom:16px}
.room-title{font-family:var(--f-disp);font-size:22px;letter-spacing:2px;color:#e2e8f0;margin-bottom:4px}
.room-subtitle{font-family:var(--f-body);font-size:13px;color:#64748b;margin-bottom:22px}
.room-tabs{display:flex;background:#0f172a;border-radius:12px;padding:4px;margin-bottom:20px}
.room-tab{flex:1;text-align:center;padding:10px;border-radius:9px;font-family:var(--f-disp);font-size:14px;letter-spacing:1px;color:#64748b;background:none}
.room-tab-active{background:#ffffff;color:#1f1f1f}
.room-name-input,.room-code-input{
  width:100%;background:#0f172a;border:1.5px solid #1e3a5f;border-radius:12px;
  padding:14px 16px;font-family:var(--f-body);font-size:16px;color:#e2e8f0;
  margin-bottom:16px;box-sizing:border-box;
}
.room-code-input{font-family:var(--f-disp);font-size:24px;letter-spacing:8px;text-align:center}
.room-name-input::placeholder,.room-code-input::placeholder{color:#475569;letter-spacing:normal}
.room-desc{font-family:var(--f-body);font-size:14px;color:#94a3b8;line-height:1.5;margin:0 0 20px}
.room-primary-btn{width:100%;background:linear-gradient(135deg,#b5d99c,#ffff82);color:#0f172a;font-family:var(--f-disp);font-size:17px;letter-spacing:2px;padding:16px;border-radius:14px}
.room-primary-btn:disabled{opacity:0.7}
.room-error{font-family:var(--f-body);font-size:13px;color:#ef4444;text-align:center;margin-top:14px}

.room-code-label{font-family:var(--f-body);font-size:12px;letter-spacing:2px;color:#64748b;text-align:center;margin-bottom:8px}
.room-code{font-family:var(--f-disp);font-size:40px;letter-spacing:9px;color:#b5d99c;text-align:center;margin-bottom:18px}
.room-share-row{display:flex;gap:10px;margin-bottom:26px}
.room-share-btn{flex:1;background:#0f172a;border:1px solid #1e3a5f;border-radius:12px;padding:12px;display:flex;align-items:center;justify-content:center;gap:6px;font-family:var(--f-disp);font-size:12px;letter-spacing:1px;color:#e2e8f0}
.room-share-icon{font-size:14px}
.room-share-primary{background:#ffffff;border-color:transparent;color:#1f1f1f}
.room-players-label{font-family:var(--f-body);font-size:12px;letter-spacing:1px;color:#64748b;margin-bottom:10px}
.room-players-list{display:flex;flex-direction:column;gap:8px;margin-bottom:24px;flex:1}
.room-player-row{display:flex;align-items:center;gap:10px;background:#0f172a;border:1px solid #1e3a5f;border-radius:12px;padding:10px 14px}
.room-player-avatar{width:28px;height:28px;border-radius:50%;background:#b5d99c;display:flex;align-items:center;justify-content:center;font-family:var(--f-disp);font-size:13px;color:#0f172a;flex-shrink:0}
.room-player-name{font-family:var(--f-body);font-size:14px;color:#e2e8f0;flex:1;text-align:left}
.room-player-host{font-family:var(--f-body);font-size:10px;letter-spacing:1px;color:#f59e0b}
.room-player-empty{border-style:dashed;color:#475569;font-family:var(--f-body);font-size:13px;justify-content:center}
.room-start-btn{width:100%;background:linear-gradient(135deg,#b5d99c,#ffff82);color:#0f172a;font-family:var(--f-disp);font-size:17px;letter-spacing:2px;padding:16px;border-radius:14px}
.room-start-btn:disabled{opacity:0.5}
.room-waiting-host{text-align:center;font-family:var(--f-body);font-size:14px;color:#94a3b8;padding:16px}
.room-loading{text-align:center;font-family:var(--f-body);font-size:15px;color:#94a3b8;padding:60px 20px}

/* ── ROOM QUIZ ────────────────────────── */
.room-waiting-block{margin-top:20px;text-align:center;position:relative;z-index:1}
.room-waiting-text{font-family:var(--f-body);font-size:13px;color:#94a3b8;margin-bottom:10px}
.room-waiting-avatars{display:flex;justify-content:center;gap:6px}
.room-waiting-avatar{width:26px;height:26px;border-radius:50%;background:#1e3a5f;color:#64748b;display:flex;align-items:center;justify-content:center;font-family:var(--f-disp);font-size:11px;transition:all 0.3s}
.room-waiting-avatar-done{background:#34d399;color:#052e14}
.room-progress-track{width:100%;height:6px;background:#0f172a;border-radius:4px;overflow:hidden;margin:14px 0 4px;position:relative;z-index:1}
.room-progress-fill{height:100%;background:linear-gradient(90deg,#b5d99c,#34d399);border-radius:4px;transition:width 0.5s ease}

/* ── ROOM LEADERBOARD ─────────────────── */
.lb-trophy{font-size:44px;text-align:center;margin-bottom:14px}
.lb-title{font-family:var(--f-disp);font-size:24px;letter-spacing:2px;color:#f59e0b;text-align:center;margin-bottom:4px}
.lb-room-code{font-family:var(--f-body);font-size:12px;color:#64748b;text-align:center;margin-bottom:24px}
.lb-list{display:flex;flex-direction:column;gap:8px;width:100%;margin-bottom:24px}
.lb-row{display:flex;align-items:center;gap:12px;background:#0f172a;border:1px solid #1e3a5f;border-radius:12px;padding:12px 14px}
.lb-row-first{background:linear-gradient(135deg,#2d2408,#3d3010);border-color:#f59e0b}
.lb-rank{font-family:var(--f-disp);font-size:18px;width:20px;flex-shrink:0}
.lb-avatar{width:30px;height:30px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-family:var(--f-disp);font-size:14px;flex-shrink:0}
.lb-name{font-family:var(--f-body);font-size:15px;color:#e2e8f0;flex:1;text-align:left}
.lb-score{font-family:var(--f-disp);font-size:20px}

/* ══ STADIUM NIGHT restyle: quiz, results, sign-in, modal, leaderboard ══ */
body::before{content:'';position:fixed;inset:0;background:radial-gradient(60% 40% at 50% 0%,rgba(200,255,77,0.07),transparent 70%);pointer-events:none}
.qs-root,.rs-root,.sg-root,.room-root{position:relative;z-index:1}

/* quiz — top bar */
.qs-ll-mini{background:transparent;border:1px solid #2B3758;border-radius:999px;padding:5px 10px}
.qs-heart{font-size:17px}
.qs-topbar{gap:6px}
@media (max-width:420px){.qs-topbar-divider{display:none}.qs-score{padding:3px 10px;font-size:18px}.qs-ll-mini-row{gap:4px}}
@media (hover:hover){.qs-ll-mini:hover:not(:disabled){border-color:rgba(200,255,77,0.6);box-shadow:none}}
.qs-ll-mini-icon{font-size:13px;color:#C8FF4D;letter-spacing:.05em}
.qs-ll-mini-strike{border-radius:999px}
.qs-ll-mini-strike::after{background:#F87171}
.qs-score{font-size:20px;color:#C8FF4D;background:rgba(200,255,77,0.1);border:1px solid rgba(200,255,77,0.4);border-radius:999px;padding:4px 14px}
.qs-score span{font-family:var(--f-body);font-size:11px;color:#9AA5C4;letter-spacing:.08em}
.qs-streak{border-radius:999px}
.qs-topbar-divider{background:#2B3758}

/* quiz — ribbon + question card */
.qs-ribbon{background:rgba(16,26,51,0.78);border:1px solid rgba(43,55,88,0.8);border-radius:20px;backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px)}
.qs-ribbon-val{font-size:24px}
.qs-ribbon-lbl{font-size:10px;color:#9AA5C4;letter-spacing:.14em;font-weight:600}
.qs-ribbon-sep{background:#2B3758}
.qs-card-wrap{background:rgba(16,26,51,0.78);border:1px solid rgba(43,55,88,0.8);border-radius:24px;padding:22px;backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px)}
.qs-cat-badge{font-size:11px;font-weight:600;letter-spacing:.12em;padding:6px 12px;border-radius:999px}
.qs-qnum{font-size:15px;letter-spacing:.2em;margin-bottom:10px}
.qs-qtext{font-size:19px;font-weight:600;line-height:1.45;color:#F5F7FF}
.qs-correct-reveal{font-size:24px;color:#4ADE80;letter-spacing:.04em}

/* quiz — answer options */
.qs-opt{border-radius:20px;border:1px solid #2B3758;background:rgba(16,26,51,0.78);color:#F5F7FF;padding:14px 16px}
@media (hover:hover){.qs-opt:hover:not(:disabled){transform:translateX(4px);border-color:rgba(200,255,77,0.6);background:rgba(26,39,72,0.9)}}
.qs-opt-label{width:36px;height:36px;border-radius:50%;background:rgba(200,255,77,0.15);color:#C8FF4D;border:0;font-size:18px}
.qs-opt-label-correct{background:#4ADE80;color:#0B1020;box-shadow:0 0 14px rgba(74,222,128,0.5)}
.qs-opt-label-wrong{background:#F87171;color:#0B1020;box-shadow:0 0 14px rgba(248,113,113,0.5)}
.qs-opt-text{font-size:15px;font-weight:500;color:#F5F7FF}
.qs-opt-check{color:#4ADE80}
.qs-opt-cross{color:#F87171}
.qs-opt-correct{border-color:#4ADE80;background:rgba(74,222,128,0.12)!important}
.qs-opt-wrong{border-color:#F87171;background:rgba(248,113,113,0.12)!important}

/* room quiz extras */
.room-progress-track{height:6px;background:rgba(43,55,88,0.6);border-radius:999px}
.room-progress-fill{background:#C8FF4D;border-radius:999px;box-shadow:0 0 12px rgba(200,255,77,0.55)}
.room-waiting-text{font-size:13px;color:#9AA5C4}
.room-waiting-avatar{background:rgba(200,255,77,0.15);color:#C8FF4D;width:28px;height:28px;font-size:13px}
.room-waiting-avatar-done{background:#4ADE80;color:#0B1020}
.room-loading{color:#9AA5C4;font-size:15px}
.room-error{color:#F87171}
.room-primary-btn{width:100%;background:#C8FF4D;color:#0B1020;font-family:var(--f-disp);font-size:20px;letter-spacing:.05em;padding:14px;border-radius:999px;box-shadow:0 0 40px -8px rgba(200,255,77,0.55)}

/* results */
.rs-result-label{font-size:42px;letter-spacing:.05em}
.rs-result-sub{font-size:14px;color:#9AA5C4}
.rs-gameover-tag{font-size:11px;font-weight:600;letter-spacing:.14em;border-radius:999px;color:#F87171;background:rgba(248,113,113,0.1);border-color:rgba(248,113,113,0.35)}
.rs-score-num{font-size:96px;letter-spacing:.01em}
.rs-score-lbl{font-size:16px;letter-spacing:.3em;color:#9AA5C4;margin-top:-4px}
.rs-bars{background:rgba(16,26,51,0.78);border:1px solid rgba(43,55,88,0.8);border-radius:24px;backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px)}
.rs-bar-head{font-size:12px;font-weight:600;letter-spacing:.12em;color:#9AA5C4}
.rs-bar-track{background:rgba(43,55,88,0.6);border-radius:999px}
.rs-bar-fill{border-radius:999px}
.rs-share-cta{padding:14px;border-radius:999px;background:#C8FF4D;font-size:22px;letter-spacing:.05em;color:#0B1020;box-shadow:0 0 40px -8px rgba(200,255,77,0.55)}
@media (hover:hover){.rs-share-cta:hover:not(:disabled){transform:translateY(-1px);box-shadow:0 0 48px -6px rgba(200,255,77,0.7)}}
.rs-share-error{color:#F87171}
.rs-cta{padding:13px;border-radius:999px;background:transparent;border:1px solid #2B3758;font-size:20px;letter-spacing:.05em;color:#F5F7FF}
@media (hover:hover){.rs-cta:hover{border-color:rgba(200,255,77,0.6);color:#C8FF4D;transform:none;box-shadow:none}}

/* sign-in gate */
.sg-title{font-size:34px;letter-spacing:.03em;color:#F5F7FF}
.sg-sub{color:#9AA5C4}
.sg-google-btn{border-radius:999px;padding:14px 20px}
.sg-error{color:#F87171}
.sg-skip{color:#9AA5C4}

/* play-mode modal */
.pm-overlay{background:rgba(3,5,12,0.92);backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px)}
.pm-modal{background:rgba(16,26,51,0.95);border:1px solid rgba(43,55,88,0.9);border-radius:24px;max-width:380px;box-shadow:0 30px 80px -20px rgba(0,0,0,0.7)}
.pm-title{font-size:26px;letter-spacing:.04em;color:#F5F7FF}
.pm-card{border-radius:20px;padding:16px 18px}
.pm-card-offline,.pm-card-room{background:rgba(8,11,22,0.6);border:1px solid #2B3758}
@media (hover:hover){.pm-card:hover{border-color:rgba(200,255,77,0.6)}}
.pm-card-heading{font-size:20px;letter-spacing:.04em}
.pm-heading-offline{color:#C8FF4D}
.pm-heading-room{color:#38BDF8}
.pm-card-sub{font-size:13px;color:#9AA5C4}

/* room leaderboard */
.lb-trophy{font-size:48px;line-height:1.3;margin-bottom:16px;text-align:center}
.lb-title{font-size:44px;line-height:1.1;letter-spacing:.03em;color:#C8FF4D;margin-bottom:8px;text-align:center}
.lb-room-code{font-size:12px;letter-spacing:.3em;text-transform:uppercase;color:#9AA5C4;margin-bottom:28px}
.lb-list{gap:12px;margin-bottom:28px}
.lb-row{gap:12px;background:rgba(16,26,51,0.78);border:1px solid rgba(43,55,88,0.8);border-radius:20px;padding:14px 18px;backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px)}
.lb-row-first{background:rgba(200,255,77,0.1);border-color:rgba(200,255,77,0.4);box-shadow:0 0 40px -10px rgba(200,255,77,0.5)}
.lb-rank{font-size:22px;width:24px}
.lb-avatar{width:40px;height:40px;font-size:18px;background:rgba(200,255,77,0.15);color:#C8FF4D}
.lb-name{font-family:var(--f-disp);font-size:20px;letter-spacing:.02em;color:#F5F7FF;line-height:1.3}
.lb-host{font-size:11px;color:#C8FF4D;background:rgba(200,255,77,0.12);border-radius:999px;padding:3px 10px}
.lb-score{font-size:26px}

/* ── Continue with Google: big, same scale as the Play Now CTA ───────── */
.hn-signin{max-width:440px;gap:14px}
.hs-signin-prompt{font-family:var(--f-body);font-size:13px;font-weight:400;color:#9AA5C4;text-align:center}
.sg-google-btn{width:100%;max-width:440px;min-height:64px;padding:18px 28px;border-radius:999px;background:#fff;color:#0B1020;gap:14px;font-family:var(--f-body);font-size:18px;font-weight:600;letter-spacing:0;box-shadow:0 0 40px -10px rgba(200,255,77,0.55),0 6px 20px rgba(0,0,0,0.35);transition:transform .15s,box-shadow .2s}
.sg-google-btn svg{width:24px;height:24px}
.hs-google-btn-primary{padding:18px 28px;font-size:18px}
@media (hover:hover){.sg-google-btn:hover:not(:disabled){transform:translateY(-2px);box-shadow:0 0 48px -8px rgba(200,255,77,0.7),0 10px 28px rgba(0,0,0,0.4)}}
.sg-google-btn:active:not(:disabled){transform:scale(.98)}
.sg-skip{font-size:15px;padding:12px;color:#9AA5C4}
.hs-signin-error{font-size:13px;color:#F87171;max-width:340px}
.sg-error{font-size:13px;max-width:340px}
@media (max-width:480px){.sg-google-btn{min-height:60px;font-size:17px}}

/* Page background — fixes the grey band under long pages on phones.
   Cause: the Vite template sets :root{background-color:#242424}. :root outranks
   a plain "html" rule, so the grey stayed on the page canvas, and because the
   body was exactly one screen tall (height:100%), anything scrolled past it
   showed grey. Force the colour on :root itself and let the body grow. */
:root{background-color:#080B16!important;color-scheme:dark}
html,body{background:#080B16!important;min-height:100%;height:auto!important}
      
/* ── You / Career page ── */
.pf-main{position:relative;z-index:1;width:100%;max-width:1040px;margin:0 auto;padding:36px calc(clamp(16px,4vw,32px) + env(safe-area-inset-right,0px)) calc(64px + env(safe-area-inset-bottom,0px)) calc(clamp(16px,4vw,32px) + env(safe-area-inset-left,0px))}
@keyframes pfUp{from{opacity:0;transform:translateY(12px)}to{opacity:1;transform:none}}
.pf-reveal{animation:pfUp .5s cubic-bezier(.22,1,.36,1) both}
.pf-head{display:flex;align-items:center;gap:18px}
.pf-avatar{width:80px;height:80px;flex-shrink:0;border-radius:18px;background:rgba(200,255,77,0.14);display:grid;place-items:center;overflow:hidden;font-family:var(--f-disp);font-size:44px;color:#C8FF4D;box-shadow:0 0 36px rgba(200,255,77,0.22)}
.pf-avatar img{width:100%;height:100%;object-fit:cover}
.pf-head-text{min-width:0}
.pf-h1{margin:0;font-family:var(--f-disp);font-weight:400;font-size:clamp(30px,7vw,50px);line-height:1.05;color:#F5F7FF;letter-spacing:.5px;text-transform:uppercase;overflow-wrap:anywhere}
.pf-sub{margin:6px 0 0;font-size:14px;color:#9AA5C4}
.pf-grid{display:grid;grid-template-columns:repeat(2,1fr);gap:12px;margin-top:32px}
.pf-grid-sm{margin-top:12px}
@media (min-width:768px){.pf-grid{grid-template-columns:repeat(4,1fr)}}
.pf-stat{padding:20px;border-radius:20px;background:rgba(16,26,51,0.78);border:1px solid rgba(43,55,88,0.8);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);transition:transform .25s,border-color .25s}
@media (hover:hover){.pf-stat:hover{transform:translateY(-3px);border-color:rgba(200,255,77,0.35)}}
.pf-stat-lbl{font-size:12px;letter-spacing:2.5px;text-transform:uppercase;color:#9AA5C4}
.pf-stat-val{margin-top:4px;font-family:var(--f-disp);font-size:42px;line-height:1.15;color:#C8FF4D;font-variant-numeric:tabular-nums}
.pf-stat-sm{padding:16px 20px}
.pf-stat-sm .pf-stat-val{font-size:30px;color:#F5F7FF}
.pf-stat-val.pf-good{color:#4ADE80}
.pf-stat-val.pf-bad{color:#F87171}
.pf-section{margin-top:44px}
.pf-h2{font-family:var(--f-disp);font-weight:400;font-size:32px;line-height:1.1;color:#F5F7FF;display:flex;align-items:baseline;gap:12px}
.pf-count{font-family:var(--f-body);font-size:13px;letter-spacing:1px;color:#9AA5C4}
.pf-badges{margin-top:18px;display:grid;grid-template-columns:repeat(2,1fr);gap:12px}
@media (min-width:900px){.pf-badges{grid-template-columns:repeat(3,1fr);gap:16px}}
@keyframes pfPop{0%{opacity:0;transform:perspective(700px) translateY(18px) scale(.86)}60%{opacity:1;transform:perspective(700px) translateY(-4px) scale(1.03)}100%{opacity:1;transform:perspective(700px)}}
@keyframes pfFloat{from{transform:translateY(0)}to{transform:translateY(-6px)}}
@keyframes pfSweep{0%,55%{transform:translateX(-130%)}100%{transform:translateX(130%)}}
@keyframes pfGlow{0%,100%{opacity:.45;transform:scale(.92)}50%{opacity:.9;transform:scale(1.06)}}
.pf-bcard{position:relative;overflow:hidden;display:flex;flex-direction:column;align-items:center;text-align:center;gap:6px;padding:22px 14px 18px;border-radius:22px;border:1px solid rgba(43,55,88,0.9);background:linear-gradient(180deg,rgba(16,26,51,0.7),rgba(8,11,22,0.9));color:#F5F7FF;cursor:pointer;transform-style:preserve-3d;transform:perspective(700px) rotateX(var(--rx,0deg)) rotateY(var(--ry,0deg));transition:transform .18s ease-out,border-color .25s,box-shadow .25s;animation:pfPop .7s cubic-bezier(.22,1,.36,1) backwards;animation-delay:calc(var(--i)*70ms + 380ms);-webkit-tap-highlight-color:transparent}
.pf-bcard-glare{position:absolute;inset:0;border-radius:inherit;pointer-events:none;opacity:0;transition:opacity .25s;background:radial-gradient(circle at var(--mx,50%) var(--my,0%),rgba(255,255,255,.2),transparent 55%)}
@media (hover:hover){.pf-bcard:hover{border-color:var(--c1)}.pf-bcard:hover .pf-bcard-glare{opacity:1}}
.pf-bcard:active{transform:perspective(700px) scale(.97)}
.pf-bcard-on{border-color:color-mix(in srgb,var(--c1) 55%,transparent);box-shadow:0 0 34px -6px color-mix(in srgb,var(--c1) 55%,transparent),inset 0 0 40px -22px var(--c1);background:linear-gradient(180deg,color-mix(in srgb,var(--c2) 38%,#101A33),rgba(8,11,22,0.92))}
.pf-bcard-on::after{content:"";position:absolute;inset:0;pointer-events:none;background:linear-gradient(115deg,transparent 38%,rgba(255,255,255,.16) 50%,transparent 62%);animation:pfSweep 4.2s ease-in-out infinite;animation-delay:calc(var(--i)*400ms)}
.pf-bcard-medal{position:relative;display:grid;place-items:center;margin-bottom:6px}
.pf-bcard-on .pf-bcard-medal::before{content:"";position:absolute;width:130px;height:130px;border-radius:50%;background:radial-gradient(circle,var(--c1),transparent 68%);filter:blur(16px);animation:pfGlow 3.2s ease-in-out infinite}
.pf-bcard-on .pf-medal{position:relative;animation:pfFloat 3s ease-in-out infinite alternate;animation-delay:calc(var(--i)*250ms);filter:drop-shadow(0 6px 10px rgba(0,0,0,.5))}
.pf-medal-off{position:relative}
.pf-bcard-name{font-family:var(--f-disp);font-size:22px;line-height:1.1;letter-spacing:.5px}
.pf-bcard-desc{font-size:12px;line-height:1.4;color:#9AA5C4;min-height:34px}
.pf-chip{margin-top:4px;padding:5px 12px;border-radius:999px;font-size:10px;font-weight:700;letter-spacing:2px;color:#0B1020;background:linear-gradient(90deg,var(--c1),color-mix(in srgb,var(--c1) 60%,#fff))}
.pf-chip-off{background:rgba(43,55,88,.8);color:#9AA5C4}
.pf-prog{margin-top:4px;width:100%;display:flex;flex-direction:column;gap:5px;align-items:center}
.pf-prog-bar{display:block;width:80%;height:6px;border-radius:99px;background:rgba(43,55,88,.8);overflow:hidden}
.pf-prog-bar i{display:block;height:100%;border-radius:99px;background:linear-gradient(90deg,var(--c2),var(--c1))}
.pf-prog-lg{width:100%;height:10px}
.pf-prog-txt{font-size:11px;letter-spacing:1px;color:#9AA5C4}
.pf-mo-overlay{position:fixed;inset:0;z-index:70;display:flex;align-items:center;justify-content:center;padding:20px;background:rgba(3,5,12,0.9);backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);animation:pfFade .2s ease both}
@keyframes pfFade{from{opacity:0}to{opacity:1}}
@keyframes pfModal{from{opacity:0;transform:translateY(16px) scale(.94)}to{opacity:1;transform:none}}
.pf-mo-card{position:relative;width:100%;max-width:380px;padding:28px 24px 26px;border-radius:28px;text-align:center;border:1px solid color-mix(in srgb,var(--c1) 45%,transparent);background:linear-gradient(180deg,color-mix(in srgb,var(--c2) 40%,#101A33),#080B16);box-shadow:0 0 80px -10px color-mix(in srgb,var(--c1) 45%,transparent);animation:pfModal .35s cubic-bezier(.22,1,.36,1) both}
.pf-mo-x{position:absolute;top:14px;right:14px;width:34px;height:34px;border-radius:50%;background:rgba(255,255,255,.08);color:#F5F7FF;font-size:14px}
.pf-mo-stage{position:relative;height:210px;display:grid;place-items:center;transform-style:preserve-3d;transform:perspective(700px) rotateX(var(--rx,0deg)) rotateY(var(--ry,0deg));transition:transform .15s ease-out}
.pf-mo-glow{position:absolute;width:240px;height:240px;border-radius:50%;background:radial-gradient(circle,var(--c1),transparent 66%);filter:blur(26px);opacity:.55;animation:pfGlow 3s ease-in-out infinite}
@keyframes pfSpin{from{transform:rotateY(-540deg) scale(.4);opacity:0}to{transform:none;opacity:1}}
.pf-mo-medal{position:relative;animation:pfSpin 1s cubic-bezier(.22,1,.36,1) both;filter:drop-shadow(0 10px 18px rgba(0,0,0,.55))}
@keyframes pfBurst{0%{transform:translate(0,0) scale(.3);opacity:1}100%{transform:translate(var(--x),var(--y)) scale(1) rotate(260deg);opacity:0}}
.pf-bit{position:absolute;left:50%;top:50%;border-radius:2px;opacity:0;animation:pfBurst 1.1s cubic-bezier(.15,.8,.3,1) .35s both}
.pf-mo-state{margin-top:10px;font-size:11px;font-weight:700;letter-spacing:4px;color:var(--c1)}
.pf-mo-name{margin-top:6px;font-family:var(--f-disp);font-weight:400;font-size:38px;line-height:1.05;color:#F5F7FF}
.pf-mo-desc{margin-top:6px;font-size:14px;color:#9AA5C4}
.pf-mo-prog{margin-top:18px;display:flex;flex-direction:column;gap:8px;align-items:center}
.pf-mo-hint{margin-top:16px;font-size:13px;color:#9AA5C4}
.pf-rs-card{width:100%;max-width:360px;padding:28px 24px 24px;border-radius:24px;text-align:center;border:1px solid rgba(248,113,113,.4);background:linear-gradient(180deg,#101A33,#080B16);box-shadow:0 0 60px -14px rgba(248,113,113,.4);animation:pfModal .3s cubic-bezier(.22,1,.36,1) both}
.pf-rs-title{font-family:var(--f-disp);font-size:28px;letter-spacing:1px;color:#F5F7FF}
.pf-rs-body{margin-top:10px;font-size:14px;line-height:1.55;color:#9AA5C4}
.pf-rs-actions{margin-top:22px;display:flex;gap:10px}
.pf-rs-actions button{flex:1;padding:14px 10px;border-radius:999px;font-family:var(--f-disp);font-size:17px;letter-spacing:1.2px;transition:transform .15s}
.pf-rs-actions button:active{transform:scale(.97)}
.pf-rs-no{background:#C8FF4D;color:#0B1020}
.pf-rs-yes{background:rgba(248,113,113,.14);color:#F87171;border:1px solid rgba(248,113,113,.5)}
.pf-empty{margin-top:16px;padding:40px 20px;border-radius:20px;border:1px dashed rgba(60,75,120,0.9);text-align:center;color:#9AA5C4}
.pf-cta{margin-top:18px;padding:14px 28px;border-radius:999px;background:#C8FF4D;color:#0B1020;font-family:var(--f-disp);font-size:20px;letter-spacing:1.5px;box-shadow:0 0 28px rgba(200,255,77,0.28);transition:transform .15s}
.pf-cta:active{transform:scale(.97)}
.pf-list{margin-top:16px;display:flex;flex-direction:column;gap:8px}
@keyframes pfRow{from{opacity:0;transform:translateX(-14px)}to{opacity:1;transform:none}}
.pf-row{display:flex;align-items:center;gap:16px;padding:12px 16px;border-radius:14px;border:1px solid rgba(43,55,88,0.9);animation:pfRow .4s ease both}
.pf-row-main{min-width:0;flex:1}
.pf-row-mode{font-size:14px;font-weight:500;color:#F5F7FF;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pf-row-meta{margin-top:2px;font-size:12px;color:#9AA5C4}
.pf-bar{width:96px;height:8px;border-radius:99px;background:rgba(43,55,88,0.7);overflow:hidden;flex-shrink:0}
.pf-bar>div{height:100%;border-radius:99px;background:#C8FF4D;transition:width .7s ease}
.pf-row-score{width:48px;text-align:right;font-family:var(--f-disp);font-size:22px;color:#F5F7FF;font-variant-numeric:tabular-nums}
@media (max-width:520px){.pf-bar{display:none}.pf-avatar{width:64px;height:64px;font-size:34px}}
.pf-reset{margin-top:40px;display:inline-flex;align-items:center;gap:8px;font-size:13px;color:#9AA5C4;transition:color .2s}
.pf-reset:hover{color:#F87171}
.pf-login{margin-top:32px;padding:32px 24px;border-radius:22px;background:rgba(16,26,51,0.78);border:1px solid rgba(43,55,88,0.8);text-align:center;display:flex;flex-direction:column;align-items:center;gap:12px}
.pf-login-title{font-family:var(--f-disp);font-size:30px;color:#F5F7FF}
.pf-login-body{max-width:460px;font-size:14px;line-height:1.55;color:#9AA5C4}
.pf-login .sg-google-btn{margin-top:8px}
.pf-login-err{font-size:13px;color:#F87171}
@media (prefers-reduced-motion:reduce){.pf-reveal,.pf-row,.pf-bcard,.pf-bcard-on::after,.pf-bcard-on .pf-medal,.pf-bcard-medal::before,.pf-mo-medal,.pf-bit,.pf-mo-glow{animation:none!important}.pf-bcard{opacity:1}}

/* ── Ranks / Leaderboard page ── */
.rk-main{position:relative;z-index:1;width:100%;max-width:820px;margin:0 auto;padding:36px calc(clamp(16px,4vw,28px) + env(safe-area-inset-right,0px)) calc(64px + env(safe-area-inset-bottom,0px)) calc(clamp(16px,4vw,28px) + env(safe-area-inset-left,0px))}
@keyframes rkUp{from{opacity:0;transform:translateY(12px)}to{opacity:1;transform:none}}
.rk-reveal{animation:rkUp .5s cubic-bezier(.22,1,.36,1) both}
.rk-h1{margin:0;font-family:var(--f-disp);font-weight:400;font-size:clamp(38px,9vw,62px);line-height:1.05;letter-spacing:.5px;color:#F5F7FF}
.rk-sub{margin:8px 0 0;font-size:14px;color:#9AA5C4}
.rk-tabs{position:relative;margin-top:24px;display:grid;grid-template-columns:repeat(3,1fr);width:100%;max-width:380px;padding:4px;border-radius:999px;background:rgba(16,26,51,0.78);border:1px solid rgba(43,55,88,0.8)}
.rk-tab-ind{position:absolute;top:4px;bottom:4px;left:4px;width:calc((100% - 8px) / 3);border-radius:999px;background:#C8FF4D;box-shadow:0 0 22px rgba(200,255,77,0.35);transition:transform .32s cubic-bezier(.22,1,.36,1)}
.rk-tab{position:relative;z-index:1;padding:10px 6px;border-radius:999px;font-size:13px;font-weight:600;color:#9AA5C4;transition:color .2s}
.rk-tab-on{color:#0B1020}
.rk-meta{margin-top:14px;display:flex;align-items:center;gap:8px;font-size:12px;letter-spacing:1px;text-transform:uppercase;color:#9AA5C4;min-height:28px}
.rk-dot{opacity:.5}
.rk-refresh{margin-left:auto;display:grid;place-items:center;width:30px;height:30px;border-radius:50%;color:#9AA5C4;background:rgba(255,255,255,.05);transition:color .2s,background .2s}
.rk-refresh:hover{color:#C8FF4D;background:rgba(200,255,77,.1)}
.rk-refresh:disabled{opacity:.7}
@keyframes rkSpin{to{transform:rotate(360deg)}}
.rk-spin svg{animation:rkSpin .8s linear infinite}
.rk-podium{margin-top:30px;display:grid;grid-template-columns:repeat(3,1fr);align-items:end;gap:10px}
@keyframes rkRise{from{opacity:0;transform:translateY(30px)}to{opacity:1;transform:none}}
.rk-slot{position:relative;min-width:0;text-align:center;display:flex;flex-direction:column;align-items:center;animation:rkRise .6s cubic-bezier(.22,1,.36,1) both}
.rk-av{width:56px;height:56px;border-radius:50%;flex-shrink:0;display:inline-grid;place-items:center;overflow:hidden;background:rgba(200,255,77,.14);color:#C8FF4D;font-family:var(--f-disp);font-size:26px;border:2px solid transparent}
.rk-av img{width:100%;height:100%;object-fit:cover}
.rk-av-ghost{background:transparent;border:2px dashed rgba(60,75,120,.9);color:#4B5675}
.rk-av-me{border-color:#C8FF4D;box-shadow:0 0 0 3px rgba(200,255,77,.2),0 0 26px rgba(200,255,77,.55)}
.rk-slot-name{width:100%;margin:8px 0 0;font-family:var(--f-disp);font-size:19px;line-height:1.15;color:#F5F7FF;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.rk-slot-sub{margin:2px 0 0;font-size:11px;color:#9AA5C4;white-space:nowrap}
.rk-block{position:relative;width:100%;margin-top:12px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;border-radius:16px 16px 0 0;border:1px solid rgba(60,75,120,.8);border-bottom:0;background:linear-gradient(0deg,rgba(200,255,77,.16),rgba(16,26,51,0))}
.rk-slot-0 .rk-block{height:150px}
.rk-slot-1 .rk-block{height:112px}
.rk-slot-2 .rk-block{height:84px}
.rk-block-pts{margin:0;font-family:var(--f-disp);font-size:30px;line-height:1;color:#C8FF4D;font-variant-numeric:tabular-nums}
.rk-block-rank{margin:0;font-size:11px;letter-spacing:2.5px;text-transform:uppercase;color:#9AA5C4}
.rk-crown{color:#FBBF24;margin-bottom:2px;display:inline-flex;filter:drop-shadow(0 0 8px rgba(251,191,36,.5))}
.rk-slot-empty{opacity:.75}
.rk-slot-empty .rk-block{background:transparent;border-style:dashed;border-color:rgba(60,75,120,.7)}
.rk-slot-empty .rk-block-rank{font-size:15px;color:#4B5675}
@keyframes rkShimmer{0%,100%{opacity:.45}50%{opacity:.8}}
.rk-shimmer{animation:rkShimmer 1.4s ease-in-out infinite}
.rk-slot-me .rk-block{border-color:#C8FF4D;background:linear-gradient(0deg,rgba(200,255,77,.34),rgba(200,255,77,.06));box-shadow:0 0 34px -4px rgba(200,255,77,.55),inset 0 0 24px -10px rgba(200,255,77,.6)}
.rk-slot-me .rk-slot-name{color:#C8FF4D}
.rk-you{position:absolute;top:-12px;left:50%;transform:translateX(-50%);z-index:2;padding:3px 9px;border-radius:999px;background:#C8FF4D;color:#0B1020;font-size:10px;font-weight:800;letter-spacing:2px;box-shadow:0 0 16px rgba(200,255,77,.6)}
.rk-you-inline{position:static;transform:none;display:inline-block;margin-left:8px;vertical-align:middle;padding:2px 7px;font-size:9px;box-shadow:none}
.rk-slow{margin-top:14px;text-align:center;font-size:13px;color:#9AA5C4}
.rk-stale{margin-top:12px;font-size:12px;color:#FBBF24}
.rk-hint{margin-top:18px;padding:18px 20px;border-radius:18px;text-align:center;border:1px dashed rgba(60,75,120,.9);background:rgba(16,26,51,.4)}
.rk-hint-title{margin:0;font-family:var(--f-disp);font-size:22px;color:#F5F7FF}
.rk-hint-body{margin:6px 0 0;font-size:13px;line-height:1.5;color:#9AA5C4}
.rk-link{margin-top:12px;padding:10px 20px;border-radius:999px;border:1px solid rgba(200,255,77,.5);color:#C8FF4D;font-size:12px;font-weight:700;letter-spacing:2px}
.rk-list{margin-top:20px;border-radius:20px;overflow:hidden;border:1px solid rgba(43,55,88,.9);background:rgba(16,26,51,.4)}
@keyframes rkRow{from{opacity:0;transform:translateX(-14px)}to{opacity:1;transform:none}}
.rk-row{display:flex;align-items:center;gap:12px;padding:12px 16px;border-bottom:1px solid rgba(43,55,88,.7);animation:rkRow .4s ease both;transition:background .2s}
.rk-row:last-child{border-bottom:0}
@media (hover:hover){.rk-row:not(.rk-row-me):hover{background:rgba(255,255,255,.03)}}
.rk-row .rk-av{width:38px;height:38px;font-size:17px}
.rk-row-rank{width:28px;font-family:var(--f-disp);font-size:20px;color:#9AA5C4;font-variant-numeric:tabular-nums}
.rk-row-main{min-width:0;flex:1}
.rk-row-name{margin:0;font-size:14px;font-weight:600;color:#F5F7FF;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.rk-row-meta{margin:2px 0 0;font-size:12px;color:#9AA5C4;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.rk-row-acc{width:44px;text-align:right;font-size:12px;color:#9AA5C4;font-variant-numeric:tabular-nums}
.rk-row-pts{width:64px;text-align:right;font-family:var(--f-disp);font-size:22px;color:#F5F7FF;font-variant-numeric:tabular-nums}
.rk-row-me{border:0;background:linear-gradient(90deg,rgba(200,255,77,.2),rgba(200,255,77,.05));box-shadow:inset 0 0 0 1.5px #C8FF4D,0 0 28px -6px rgba(200,255,77,.6);position:relative;z-index:1}
.rk-row-me .rk-row-rank,.rk-row-me .rk-row-pts,.rk-row-me .rk-row-name{color:#C8FF4D}
.rk-panel{margin-top:20px;padding:18px 20px;border-radius:20px;border:1px solid rgba(43,55,88,.9);background:rgba(16,26,51,.78)}
.rk-panel-title{margin:0;font-family:var(--f-disp);font-size:22px;color:#F5F7FF}
.rk-panel-body{margin:4px 0 0;font-size:13px;line-height:1.5;color:#9AA5C4}
.rk-error{text-align:center;margin-top:30px;padding:30px 20px}
.rk-me-panel{display:flex;align-items:center;gap:14px;flex-wrap:wrap}
.rk-me-text{min-width:0;flex:1 1 200px}
.rk-me-ranked{border-color:#C8FF4D;background:linear-gradient(90deg,rgba(200,255,77,.18),rgba(200,255,77,.04));box-shadow:0 0 0 1px rgba(200,255,77,.5),0 0 40px -8px rgba(200,255,77,.55)}
.rk-me-label{margin:0;font-size:10px;font-weight:700;letter-spacing:3px;color:#C8FF4D}
.rk-me-rank{margin:2px 0 0;font-family:var(--f-disp);font-size:38px;line-height:1.05;color:#C8FF4D}
.rk-me-rank span{font-family:var(--f-body);font-size:13px;color:#9AA5C4;letter-spacing:.5px}
.rk-me-pts{font-family:var(--f-disp);font-size:36px;line-height:1;color:#C8FF4D;text-align:right;font-variant-numeric:tabular-nums}
.rk-me-pts small{display:block;font-family:var(--f-body);font-size:10px;letter-spacing:2.5px;color:#9AA5C4;margin-top:3px}
.rk-btn{padding:13px 24px;border-radius:999px;background:#C8FF4D;color:#0B1020;font-family:var(--f-disp);font-size:17px;letter-spacing:1.3px;box-shadow:0 0 24px rgba(200,255,77,.25);transition:transform .15s}
.rk-btn:active{transform:scale(.97)}
.rk-btn:disabled{opacity:.6}
.rk-me-panel .rk-google{width:auto;flex:0 1 340px;max-width:340px}
@media (max-width:640px){.rk-me-panel .rk-google{flex:1 1 100%;max-width:none}}
.rk-err{width:100%;margin:0;font-size:13px;color:#F87171}
.rk-foot{margin:26px 0 0;text-align:center;font-size:11px;line-height:1.6;color:#6B7699}
@media (max-width:520px){.rk-av{width:46px;height:46px;font-size:21px}.rk-slot-name{font-size:16px}.rk-block-pts{font-size:25px}.rk-row-acc{display:none}.rk-podium{gap:6px}}
@media (prefers-reduced-motion:reduce){.rk-reveal,.rk-slot,.rk-row,.rk-shimmer,.rk-spin svg{animation:none!important}.rk-tab-ind{transition:none}}

/* ── Mobile nav: bigger burger + avatar, animated drawer, lit-up chips ── */
.hn-burger{position:relative;flex-shrink:0}
.hn-burger-lines{position:relative;display:block;width:22px;height:16px}
.hn-burger-lines i{position:absolute;left:0;width:22px;height:2.5px;border-radius:2px;background:#F5F7FF;transition:transform .3s cubic-bezier(.22,1,.36,1),opacity .2s,top .3s cubic-bezier(.22,1,.36,1)}
.hn-burger-lines i:nth-child(1){top:0}
.hn-burger-lines i:nth-child(2){top:6.75px}
.hn-burger-lines i:nth-child(3){top:13.5px}
.hn-burger-open .hn-burger-lines i:nth-child(1){top:6.75px;transform:rotate(45deg)}
.hn-burger-open .hn-burger-lines i:nth-child(2){opacity:0;transform:scaleX(.2)}
.hn-burger-open .hn-burger-lines i:nth-child(3){top:6.75px;transform:rotate(-45deg)}
.hn-burger:active{transform:scale(.94)}
.hn-drawer-wrap{display:grid;grid-template-rows:0fr;opacity:0;visibility:hidden;transition:grid-template-rows .32s cubic-bezier(.22,1,.36,1),opacity .25s ease,visibility 0s linear .32s}
.hn-drawer-wrap.hn-drawer-open{grid-template-rows:1fr;opacity:1;visibility:visible;transition:grid-template-rows .32s cubic-bezier(.22,1,.36,1),opacity .25s ease,visibility 0s}
.hn-drawer-clip{overflow:hidden;min-height:0}
.hn-drawer{animation:none;border-top:1px solid rgba(60,75,120,0.6)}
.hn-drawer-item{flex-wrap:wrap;gap:4px 8px;opacity:0;transform:translateY(8px);transition:opacity .25s ease,transform .25s ease,background .2s,color .2s}
.hn-drawer-open .hn-drawer-item{opacity:1;transform:none;transition-delay:calc(var(--i) * 40ms),calc(var(--i) * 40ms),0s,0s}
.hn-drawer-item .hn-soon-chip{font-size:8.5px;letter-spacing:.6px;line-height:14px;box-shadow:0 0 10px -2px rgba(200,255,77,0.35)}
@media (min-width:1024px){.hn-drawer-wrap{display:none}}
@media (max-width:520px){
  .hn-right .hs-user-chip{width:40px;height:40px;padding:0;border-radius:50%;gap:0;justify-content:center;overflow:hidden;border:1px solid #2A3558}
  .hn-right .hs-user-avatar{width:100%;height:100%}
  .hn-right .hs-user-avatar-fallback{font-size:16px}
}
@media (prefers-reduced-motion:reduce){.hn-drawer-wrap,.hn-drawer-item,.hn-burger-lines i{transition:none}}

/* ── Quiz: HUD (hearts, lifelines, points) stays pinned under the status bar ── */
.qs-root{overflow:visible;overflow:clip}
.qs-topbar{position:sticky;top:0;z-index:40;margin:calc(-20px - env(safe-area-inset-top,0px)) calc(-16px - env(safe-area-inset-right,0px)) -4px calc(-16px - env(safe-area-inset-left,0px));padding:calc(20px + env(safe-area-inset-top,0px)) calc(16px + env(safe-area-inset-right,0px)) 10px calc(16px + env(safe-area-inset-left,0px));background:rgba(8,11,22,0.9);backdrop-filter:blur(16px);-webkit-backdrop-filter:blur(16px);border-bottom:1px solid rgba(60,75,120,0.5)}

.rk-invite{margin-top:20px;padding:26px 22px;border-radius:22px;text-align:center;background:linear-gradient(135deg,rgba(200,255,77,.18),rgba(200,255,77,.04));border:1px solid rgba(200,255,77,.35)}
.rk-invite-title{margin:0;font-family:var(--f-disp);font-size:30px;letter-spacing:1px;text-transform:uppercase;color:#F5F7FF}
.rk-invite-body{margin:8px auto 0;max-width:460px;font-size:14px;line-height:1.55;color:#9AA5C4}
.rk-invite-body strong{color:#C8FF4D;font-weight:600}
.rk-invite-btns{margin-top:18px;display:flex;flex-wrap:wrap;gap:10px;justify-content:center}
.rk-invite-btns .rk-link{margin-top:0}
`}</style>

      {loadError && (
        <div className="hs-root">
          <div className="hs-content hs-in">
            <div className="hs-logo-block">
              <div className="hs-ball-wrap">
                <LogoMark className="hs-ball" size={84} />
              </div>
              <h1 className="hs-title">CRICKET<span>IQ</span></h1>
              <p className="hs-tagline">COULDN'T REACH THE QUESTION API</p>
            </div>
            <p style={{ color:"#94a3b8", fontSize:14, textAlign:"center", maxWidth:340 }}>
              Make sure the CricketIQ API is running at <code>{API_BASE_URL}</code> (<code>npm start</code> inside <code>cricketiq-api</code>), then retry.
            </p>
            <RippleBtn className="hs-cta" onClick={() => { setQuestions(null); setLoadKey(k => k + 1); }}>
              <span className="hs-cta-inner">
                <span>RETRY</span>
                <span className="hs-cta-arrow">↻</span>
              </span>
            </RippleBtn>
          </div>
        </div>
      )}

      {!loadError && screen === "home" && (
        <HomeScreen
          onStart={() => setShowPlayModeModal(true)}
          onRooms={() => setScreen("room")}
          onProfile={() => setScreen("profile")}
          onRanks={() => setScreen("ranks")}
          stats={stats}
          totalQuestions={questions ? questions.length : 0}
          authReady={authReady}
          user={user}
          onSignOut={() => signOut(auth)}
          showSignInLink={hasSeenSignInPrompt}
        />
      )}

      {showPlayModeModal && (
        <PlayModeModal
          onClose={() => setShowPlayModeModal(false)}
          onPlayOffline={() => { setShowPlayModeModal(false); setScreen("quiz"); }}
          onPlayRoom={() => { setShowPlayModeModal(false); setScreen("room"); }}
        />
      )}

      {screen === "profile" && (
        <ProfileScreen
          stats={stats}
          user={user}
          authReady={authReady}
          onHub={() => setScreen("home")}
          onRooms={() => setScreen("room")}
          onRanks={() => setScreen("ranks")}
          onPlay={() => setShowPlayModeModal(true)}
          onSignOut={() => { signOut(auth); setScreen("home"); }}
          onReset={() => { const z = cleanStats({}); setStats(z); if (user) { saveLocalStats(user.uid, z); saveCloudStats(user.uid, z); savePending(user.uid, []); lbRequest("/api/leaderboard/me", { method: "DELETE", user }); } }}
        />
      )}

      {screen === "ranks" && (
        <RanksScreen
          user={user}
          authReady={authReady}
          onHub={() => setScreen("home")}
          onRooms={() => setScreen("room")}
          onProfile={() => setScreen("profile")}
          onPlay={() => setShowPlayModeModal(true)}
          onSignOut={() => { signOut(auth); setScreen("home"); }}
        />
      )}

      {screen === "room" && (
        <RoomScreen
          user={user}
          onProfile={() => setScreen("profile")}
          onRanks={() => setScreen("ranks")}
          onExit={() => setScreen("home")}
          onSolo={() => setScreen("quiz")}
          onSignOut={() => signOut(auth)}
          onRequestStart={async (roomCode) => {
            // Host-only: writes the actual "start" to Firestore. Does NOT
            // navigate directly — every client, including this one, picks
            // up the resulting status change via the shared listener below
            // and navigates through the exact same path.
            try {
              await startRoomGame({ code: roomCode });
            } catch (err) {
              console.error("Failed to start room game:", err);
            }
          }}
          onGameStart={(roomCode) => {
            // Fires for every client (host and joiners alike) the moment
            // room.status flips to "playing" — this is the one and only
            // place navigation into the quiz screen happens.
            setActiveRoomCode(roomCode);
            setScreen("room-quiz");
          }}
        />
      )}

      {screen === "room-quiz" && activeRoomCode && (
        <RoomQuizScreen
          roomCode={activeRoomCode}
          playerId={getOrCreateLocalPlayerId()}
          onFinish={() => setScreen("room-leaderboard")}
          onLeave={() => { setActiveRoomCode(null); setScreen("home"); }}
        />
      )}

      {screen === "room-leaderboard" && activeRoomCode && (
        <RoomLeaderboardScreen
          roomCode={activeRoomCode}
          playerId={getOrCreateLocalPlayerId()}
          onBackHome={() => { setActiveRoomCode(null); setScreen("home"); }}
        />
      )}

      {questions !== null && screen === "quiz" && (
        <QuizScreen
          key={stats.gamesPlayed}
          questions={questions}
          onEnd={(score, correct, seenIds, wrongCount = 0, bestStreak = 0) => {
            setRecentlySeen(seenIds);          // exclude these from next game start
            const res = { score, correct, wrong: wrongCount, bestStreak, mode: "Solo Innings" };
            const board = { matchId: newMatchId(), score, correct, wrong: wrongCount, bestStreak };
            if (user) {
              const next = recordMatch(stats, res);
              setStats(next); saveLocalStats(user.uid, next); saveCloudStats(user.uid, next);
              queueMatchForBoard(user, board);
            } else {
              guestMatchesRef.current = [...guestMatchesRef.current, board].slice(-30);
              guestStatsRef.current = recordMatch(guestStatsRef.current, res);
              setStats(s => recordMatch(s, res));
            }
            setScreen("home");
          }}
          answeredCorrectly={answered}
          recentlySeen={recentlySeen}
          onMarkCorrect={id => setAnswered(prev => new Set([...prev, id]))}
          showSignInGate={showSignInGate}
          onSignInResolved={markSignInPromptSeen}
          user={user}
        />
      )}
    </>
  );
}
