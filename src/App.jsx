/*
  BlackJackWinner – real‑time blackjack analysis (canvas app)

  IMPORTANT LEGAL/ETHICS NOTE
  Using electronic assistance for real‑time advantage play is prohibited by most casinos and may be illegal in some jurisdictions.
  This code is provided for education, simulation, and post‑session analysis. Do not use during live casino play where it violates rules or law.

  ABOUT THIS FILE
  Single‑file React app with modular sections to keep it canvas‑friendly. In a real project, split into files.
  Sections:
    1) Card/hand utilities
    2) Card counting engines (Hi‑Lo, Wong Halves, Omega II)
    3) Basic strategy + index‑based deviations (Hi‑Lo indices)
    4) Vision pipeline (camera + simulated detector + canvas overlay)
    5) Audio pipeline (mic transcription + parsing)
    6) State machine, UI, and visualization

  Design goals:
    • Robust to lighting/orientation by using detector abstractions so you can swap in TF.js or ONNX models.
    • Minimal table interaction during play, fully automated once started.
    • Discreet heads‑up UI for smart‑glasses, plus post‑game summary mode.
*/

import React, { useEffect, useMemo, useRef, useState } from "react";

/********************
 * 1) CARD / HAND UTILITIES
 ********************/

/** Suits and ranks */
const SUITS = ["♣", "♦", "♥", "♠"]; // Suits are mostly cosmetic for counting
const RANKS = ["A", "2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K"];

/** Produce a standard 52‑card deck */
function makeDeck() {
  const deck = [];
  for (const s of SUITS) {
    for (const r of RANKS) deck.push({ rank: r, suit: s, id: `${r}${s}` });
  }
  return deck;
}

/** Numeric value for rank (Aces handled specially downstream) */
function rankValue(rank) {
  if (rank === "A") return 11; // provisional
  if (["K", "Q", "J", "10"].includes(rank)) return 10;
  return parseInt(rank, 10);
}

/** Compute hand totals */
function evaluateHand(cards) {
  let total = 0;
  let aces = 0;
  for (const c of cards) {
    if (c.rank === "A") aces += 1;
    total += rankValue(c.rank);
  }
  // Downgrade Aces from 11 to 1 while total > 21
  while (total > 21 && aces > 0) {
    total -= 10;
    aces -= 1;
  }
  const soft = cards.some(c => c.rank === "A") && total <= 21 && (cards.reduce((a, c) => a + (c.rank === "A" ? 11 : rankValue(c.rank)), 0) !== total);
  return { total, soft, isPair: cards.length === 2 && cards[0].rank === cards[1].rank };
}

/** Convenience */
const cardStr = c => `${c.rank}${c.suit}`;

/********************
 * 2) CARD COUNTING ENGINES
 ********************/

const COUNT_SYSTEMS = {
  "Hi-Lo": {
    tags: { A: -1, K: -1, Q: -1, J: -1, "10": -1, "9": 0, "8": 0, "7": 0, "6": +1, "5": +1, "4": +1, "3": +1, "2": +1 },
    name: "Hi‑Lo (balanced)",
  },
  "Wong Halves": {
    tags: { A: -1, K: -1, Q: -1, J: -1, "10": -1, "9": -0.5, "8": 0, "7": +0.5, "6": +1, "5": +1.5, "4": +1, "3": +1, "2": +0.5 },
    name: "Wong Halves (balanced)",
  },
  "Omega II": {
    tags: { A: 0, K: -2, Q: -2, J: -2, "10": -2, "9": -1, "8": 0, "7": +1, "6": +2, "5": +2, "4": +2, "3": +1, "2": +1 },
    name: "Omega II (balanced)",
  },
};

function useCounter(systemKey, shoeDecks, cardsSeen) {
  const system = COUNT_SYSTEMS[systemKey] ?? COUNT_SYSTEMS["Hi-Lo"];
  const running = useMemo(() => cardsSeen.reduce((sum, c) => sum + (system.tags[c.rank] ?? 0), 0), [cardsSeen, system]);
  const remainingCards = Math.max(0, shoeDecks * 52 - cardsSeen.length);
  const remainingDecks = remainingCards / 52;
  const trueCount = remainingDecks > 0 ? running / remainingDecks : running;
  return { running, trueCount: Number(trueCount.toFixed(2)), remainingDecks: Number(remainingDecks.toFixed(2)), system };
}

/********************
 * 3) BASIC STRATEGY ENGINE + INDEX DEVIATIONS (Hi‑Lo)
 ********************/

/**
 * Rules model
 *  - h17: dealer hits soft 17 if true, otherwise S17
 *  - das: double after split allowed
 *  - rsa: resplit aces allowed
 *  - decks: number of decks in shoe
 */
const DEFAULT_RULES = { h17: true, das: true, rsa: false, decks: 6 };

/** Convert dealer upcard rank to value 2..11 */
function dealerUpVal(rank) {
  if (rank === "A") return 11;
  if (["K", "Q", "J", "10"].includes(rank)) return 10;
  return parseInt(rank, 10);
}

/** Base strategy decisions */
const ACTIONS = { HIT: "Hit", STAND: "Stand", DOUBLE: "Double", SPLIT: "Split", SURRENDER: "Surrender", INSURANCE: "Insurance" };

function basicStrategy(player, dealerUp, rules = DEFAULT_RULES) {
  const d = dealerUpVal(dealerUp.rank);
  const { total, soft, isPair } = evaluateHand(player);

  // Pairs
  if (isPair) {
    const r = player[0].rank;
    if (r === "A") return ACTIONS.SPLIT;
    if (r === "10" || r === "K" || r === "Q" || r === "J") return ACTIONS.STAND;
    if (r === "9") return [2,3,4,5,6,8,9].includes(d) ? ACTIONS.SPLIT : ACTIONS.STAND; // not vs 7,10,A
    if (r === "8") return ACTIONS.SPLIT;
    if (r === "7") return d <= 7 ? ACTIONS.SPLIT : ACTIONS.HIT;
    if (r === "6") return d <= 6 ? ACTIONS.SPLIT : ACTIONS.HIT;
    if (r === "5") return d <= 9 ? ACTIONS.DOUBLE : ACTIONS.HIT;
    if (r === "4") return rules.das && d >= 5 && d <= 6 ? ACTIONS.SPLIT : ACTIONS.HIT;
    if (r === "3" || r === "2") return d <= 7 ? ACTIONS.SPLIT : ACTIONS.HIT;
  }

  // Soft totals
  if (soft) {
    if (total >= 19) return ACTIONS.STAND; // A,8 or better stands in most games
    if (total === 18) {
      if (d >= 3 && d <= 6) return ACTIONS.DOUBLE;
      if (d === 2 || d === 7 || d === 8) return ACTIONS.STAND;
      return ACTIONS.HIT; // 9,10,A
    }
    if (total === 17) return d >= 3 && d <= 6 ? ACTIONS.DOUBLE : ACTIONS.HIT;
    if (total === 16 || total === 15) return d >= 4 && d <= 6 ? ACTIONS.DOUBLE : ACTIONS.HIT;
    if (total === 14 || total === 13) return d >= 5 && d <= 6 ? ACTIONS.DOUBLE : ACTIONS.HIT;
  }

  // Hard totals
  if (total >= 17) return ACTIONS.STAND;
  if (total === 16) return d <= 6 ? ACTIONS.STAND : ACTIONS.HIT;
  if (total === 15) return d <= 6 ? ACTIONS.STAND : ACTIONS.HIT;
  if (total === 14 || total === 13) return d <= 6 ? ACTIONS.STAND : ACTIONS.HIT;
  if (total === 12) return d >= 4 && d <= 6 ? ACTIONS.STAND : ACTIONS.HIT;
  if (total === 11) {
    if (d === 11) return rules.h17 ? ACTIONS.DOUBLE : ACTIONS.HIT; // double vs A if H17
    return ACTIONS.DOUBLE; // vs 2-10
  }
  if (total === 10) return d <= 9 ? ACTIONS.DOUBLE : ACTIONS.HIT;
  if (total === 9) return d >= 3 && d <= 6 ? ACTIONS.DOUBLE : ACTIONS.HIT;
  return ACTIONS.HIT; // 8 or less
}

/** Hi‑Lo index plays (subset of most valuable) */
const HILO_INDEX_DEVIATIONS = [
  // Format: { playerTotal, soft, pairRank|null, dealerUp, operator, index, from, to }
  // Examples assume no surrender. Add Surrender indices if you use LS games.
  { id: "16v10", playerTotal: 16, soft: false, pairRank: null, dealerUp: 10, op: ">=", index: 0, to: ACTIONS.STAND, from: ACTIONS.HIT },
  { id: "15v10", playerTotal: 15, soft: false, pairRank: null, dealerUp: 10, op: ">=", index: 4, to: ACTIONS.STAND, from: ACTIONS.HIT },
  { id: "12v3",  playerTotal: 12, soft: false, pairRank: null, dealerUp: 3,  op: ">=", index: 2, to: ACTIONS.STAND, from: ACTIONS.HIT },
  { id: "12v2",  playerTotal: 12, soft: false, pairRank: null, dealerUp: 2,  op: ">=", index: 3, to: ACTIONS.STAND, from: ACTIONS.HIT },
  { id: "12v4",  playerTotal: 12, soft: false, pairRank: null, dealerUp: 4,  op: ">=", index: 0, to: ACTIONS.STAND, from: ACTIONS.HIT }, // negative would hit
  { id: "10v10", playerTotal: 10, soft: false, pairRank: null, dealerUp: 10, op: ">=", index: 4, to: ACTIONS.DOUBLE, from: ACTIONS.HIT },
  { id: "11vA",  playerTotal: 11, soft: false, pairRank: null, dealerUp: 11, op: ">=", index: 1, to: ACTIONS.DOUBLE, from: ACTIONS.HIT },
  { id: "9v2",   playerTotal: 9,  soft: false, pairRank: null, dealerUp: 2,  op: ">=", index: 1, to: ACTIONS.DOUBLE, from: ACTIONS.HIT },
  { id: "10vA",  playerTotal: 10, soft: false, pairRank: null, dealerUp: 11, op: ">=", index: 4, to: ACTIONS.DOUBLE, from: ACTIONS.HIT },
];

function applyDeviations(player, dealerUp, rules, trueCount, baseAction) {
  const d = dealerUpVal(dealerUp.rank);
  const { total, soft, isPair } = evaluateHand(player);
  const pairRank = isPair ? player[0].rank : null;

  for (const dev of HILO_INDEX_DEVIATIONS) {
    if (
      dev.playerTotal === total &&
      dev.soft === soft &&
      (dev.pairRank === null || dev.pairRank === pairRank) &&
      ((dev.dealerUp === 11 && d === 11) || dev.dealerUp === d)
    ) {
      const pass = dev.op === ">=" ? trueCount >= dev.index : trueCount <= dev.index;
      if (pass) return dev.to;
    }
  }
  return baseAction;
}

function recommendAction(player, dealerUp, rules, trueCount) {
  const base = basicStrategy(player, dealerUp, rules);
  const final = applyDeviations(player, dealerUp, rules, trueCount, base);
  return { base, final };
}

/********************
 * 4) VISION PIPELINE (camera + simulated)
 ********************/

/** Rectangle helper for canvas overlays */
class Rect { constructor(x,y,w,h,label="") { this.x=x; this.y=y; this.w=w; this.h=h; this.label=label; } }

/**
 * Detector abstraction. Replace SimulatedDetector with a TF.js model that returns {cards: [{box:Rect, rank, suit, seat}]} per frame.
 */
class SimulatedDetector {
  constructor() {
    this.deck = shuffle(makeDeck());
    this.cursor = 0;
  }
  nextCard() {
    if (this.cursor >= this.deck.length) { this.deck = shuffle(makeDeck()); this.cursor = 0; }
    return this.deck[this.cursor++];
  }
  /** Fake detect from a video frame */
  detect(frame, seats) {
    // Not actually using frame. For demo, deal a round if table requests it.
    return { boxes: [], cards: [] };
  }
}

/** Simple Fisher‑Yates shuffle */
function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** Hook to wire camera and draw on a canvas */
function useCamera(canvasRef, enabled) {
  const [ready, setReady] = useState(false);
  const videoRef = useRef(null);

  useEffect(() => {
    if (!enabled) return;
    const video = document.createElement("video");
    video.autoplay = true;
    video.playsInline = true;
    video.muted = true;
    videoRef.current = video;

    let stream;
    navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false })
      .then(s => {
        stream = s;
        video.srcObject = s;
        video.onloadedmetadata = () => {
          setReady(true);
          video.play();
          const loop = () => {
            const canvas = canvasRef.current;
            if (canvas && ready) {
              const ctx = canvas.getContext("2d");
              // Fit video to canvas
              canvas.width = 640; canvas.height = 360;
              ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
            }
            requestAnimationFrame(loop);
          };
          requestAnimationFrame(loop);
        };
      })
      .catch(() => setReady(false));

    return () => {
      if (stream) stream.getTracks().forEach(t => t.stop());
    };
  }, [enabled, canvasRef, ready]);

  return { ready, videoRef };
}

/********************
 * 5) AUDIO PIPELINE (mic transcription + parsing)
 ********************/

function useSpeechOld(enabled) {
  const [supported, setSupported] = useState(false);
  const [listening, setListening] = useState(false);
  const [transcript, setTranscript] = useState("");

  useEffect(() => {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) { setSupported(false); return; }
    setSupported(true);
    const rec = new SR();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = "en-US";

    rec.onresult = (e) => {
      let t = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        t += e.results[i][0].transcript;
      }
      setTranscript(t);
    };

    if (enabled) {
      try { rec.start(); setListening(true); } catch {}
    }
    return () => { try { rec.stop(); setListening(false); } catch {} };
  }, [enabled]);

  return { supported, listening, transcript };
}

function useSpeech(enabled) {
  const [supported, setSupported] = useState(false);
  const [listening, setListening] = useState(false);
  const [transcript, setTranscript] = useState("");

  useEffect(() => {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) { setSupported(false); return; }
    setSupported(true);

    const rec = new SR();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = "en-US";

    rec.onresult = (e) => {
      let chunk = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        chunk += e.results[i][0].transcript;
      }
      setTranscript(prev => (prev + " " + chunk).trim());
    };

    rec.onend = () => {
      // Auto-restart if still enabled
      if (enabled) {
        try { rec.start(); setListening(true); } catch {}
      } else {
        setListening(false);
      }
    };

    if (enabled) {
      try { rec.start(); setListening(true); } catch {}
    }

    return () => {
      try { rec.stop(); } catch {}
      setListening(false);
    };
  }, [enabled]);

  return { supported, listening, transcript };
}


/** Parse transcript into card hints or table events */
function parseAudioTranscript(t) {
  const events = [];
  if (!t || !t.trim()) return events;
  const lower = t.toLowerCase();
  const spokenToRank = new Map([
    ["ace", "A"], ["two", "2"], ["three", "3"], ["four", "4"], ["five", "5"], ["six", "6"],
    ["seven", "7"], ["eight", "8"], ["nine", "9"], ["ten", "10"], ["jack", "J"], ["queen", "Q"], ["king", "K"],
  ]);
  const suitWords = new Map([["clubs","♣"],["diamonds","♦"],["hearts","♥"],["spades","♠"]]);

  // Sample phrases: "player has sixteen", "dealer shows ten", "insurance" etc.
  if (lower.includes("insurance")) events.push({ type: "INSURANCE_OFFER" });

  // Extract explicit rank mentions
  for (const [word, r] of spokenToRank) {
    if (lower.includes(word)) events.push({ type: "RANK_MENTION", rank: r });
  }
  for (const [word, s] of suitWords) {
    if (lower.includes(word)) events.push({ type: "SUIT_MENTION", suit: s });
  }
  if (/(double|doubling)/.test(lower)) events.push({ type: "ACTION_HINT", action: ACTIONS.DOUBLE });
  if (/(split|splitting)/.test(lower)) events.push({ type: "ACTION_HINT", action: ACTIONS.SPLIT });
  if (/(stand|stay)/.test(lower)) events.push({ type: "ACTION_HINT", action: ACTIONS.STAND });
  if (/(hit)/.test(lower)) events.push({ type: "ACTION_HINT", action: ACTIONS.HIT });

  return events;
}

/********************
 * 6) STATE, UI, AND VISUALIZATION
 ********************/

const SEATS = ["Hero", "Seat 1", "Seat 2", "Seat 3", "Seat 4", "Seat 5", "Dealer"]; // Hero is the user

function Card({ c }) {
  return (
    <div className="w-10 h-14 rounded-md border flex items-center justify-center bg-white text-black shadow">
      <span className="text-xs">{c.rank}{c.suit}</span>
    </div>
  );
}

function SeatRow({ title, cards }) {
  const { total, soft } = evaluateHand(cards);
  return (
    <div className="flex items-center gap-2 py-1">
      <div className="w-24 text-sm font-semibold">{title}</div>
      <div className="flex gap-1">{cards.map(c => <Card key={c.id+Math.random()} c={c} />)}</div>
      <div className="ml-2 text-xs text-gray-600">{cards.length ? `${total}${soft ? " (soft)" : ""}` : ""}</div>
    </div>
  );
}

export default function BlackJackWinner() {
  // Table state
  const [shoeDecks, setShoeDecks] = useState(6);
  const [rules, setRules] = useState(DEFAULT_RULES);
  const [systemKey, setSystemKey] = useState("Hi-Lo");

  const [table, setTable] = useState({
    seats: {
      "Hero": [],
      "Seat 1": [],
      "Seat 2": [],
      "Seat 3": [],
      "Seat 4": [],
      "Seat 5": [],
      "Dealer": [],
    },
    discard: [],
  });

  const [autoPlay, setAutoPlay] = useState(true);
  const [cameraOn, setCameraOn] = useState(false);
  const [micOn, setMicOn] = useState(false);
  const [log, setLog] = useState([]);

  // Canvas
  const canvasRef = useRef(null);
  useCamera(canvasRef, cameraOn);

  // Audio
  const { supported: srSupported, listening, transcript } = useSpeech(micOn);
  const audioEvents = useMemo(() => parseAudioTranscript(transcript), [transcript]);

  // Detector
  const detectorRef = useRef(new SimulatedDetector());

  // Cards seen
  const cardsSeen = useMemo(() => {
    const all = Object.values(table.seats).flat();
    return all.concat(table.discard);
  }, [table]);

  const { running, trueCount, remainingDecks } = useCounter(systemKey, shoeDecks, cardsSeen);

  // Recommend action for Hero
  const dealerUp = table.seats["Dealer"][0] || { rank: "?", suit: "?", id: "?" };
  const { base, final } = useMemo(() => {
    if (table.seats["Hero"].length >= 2 && table.seats["Dealer"].length >= 1 && dealerUp.rank !== "?") {
      return recommendAction(table.seats["Hero"], dealerUp, { ...rules, decks: shoeDecks }, trueCount);
    }
    return { base: "", final: "" };
  }, [table, dealerUp, rules, shoeDecks, trueCount]);

  // Insurance prompt
  const insuranceSuggested = dealerUp.rank === "A" && trueCount >= 3;

  // Actions
  function logMsg(m) { setLog(prev => [m, ...prev].slice(0, 200)); }

  function dealRound() {
    const det = detectorRef.current;
    const next = { ...table, seats: Object.fromEntries(Object.keys(table.seats).map(k => [k, []])) };
    // Initial 2 to players, 1 up + 1 down to dealer (we show only upcard visually)
    const order = ["Hero","Seat 1","Seat 2","Seat 3","Seat 4","Seat 5","Dealer"]; // first card
    for (const s of order) next.seats[s].push(det.nextCard());
    for (const s of order) {
      if (s === "Dealer") {
        // downcard goes to discard store as hidden placeholder
        const hole = det.nextCard();
        next.seats[s].push({ ...hole, id: hole.id+"_hole", rank: "?", suit: "?" });
      } else {
        next.seats[s].push(det.nextCard());
      }
    }
    setTable(next);
    logMsg("Dealt a new round");
  }

  function hitHero() {
    const det = detectorRef.current;
    setTable(t => ({ ...t, seats: { ...t.seats, "Hero": [...t.seats["Hero"], det.nextCard()] } }));
  }
  function standHero() { logMsg("Hero stands"); }
  function doubleHero() { const det = detectorRef.current; setTable(t => ({ ...t, seats: { ...t.seats, "Hero": [...t.seats["Hero"], det.nextCard()] } })); logMsg("Hero doubles"); }
  function splitHero() {
    const det = detectorRef.current;
    const h = table.seats["Hero"];
    if (h.length === 2 && h[0].rank === h[1].rank) {
      // Very simplified single split demo: move second card to Seat 1 as a placeholder side hand
      const c1 = h[0], c2 = h[1];
      const newHero = [c1, det.nextCard()];
      const seat1 = [c2, det.nextCard()];
      setTable(t => ({ ...t, seats: { ...t.seats, "Hero": newHero, "Seat 1": seat1 } }));
      logMsg("Hero splits once (demo)");
    }
  }

  // Draw detection overlays (for simulation, draw bounding boxes for Hero hand positions)
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    // Clear overlay layer
    ctx.save();
    ctx.globalAlpha = 0.9;
    ctx.fillStyle = "rgba(0,0,0,0.2)";
    ctx.fillRect(0,0,canvas.width, canvas.height);
    ctx.restore();

    // Fake boxes for seats
    const boxes = [
      new Rect(60, 260, 100, 70, "Hero"),
      new Rect(180, 250, 90, 70, "Seat 1"),
      new Rect(280, 240, 90, 70, "Seat 2"),
      new Rect(380, 230, 90, 70, "Seat 3"),
      new Rect(480, 240, 90, 70, "Seat 4"),
      new Rect(580, 250, 90, 70, "Seat 5"),
      new Rect(320, 60, 110, 70, "Dealer"),
    ];
    ctx.strokeStyle = "white";
    ctx.lineWidth = 1;
    ctx.font = "10px sans-serif";
    for (const b of boxes) {
      ctx.strokeRect(b.x, b.y, b.w, b.h);
      ctx.fillStyle = "rgba(255,255,255,0.8)";
      ctx.fillText(b.label, b.x + 4, b.y + 12);
    }

    // Heads‑up strip
    ctx.fillStyle = "rgba(0,0,0,0.6)";
    ctx.fillRect(0, 0, canvas.width, 30);
    ctx.fillStyle = "white";
    ctx.font = "12px monospace";
    ctx.fillText(`RC ${running >= 0 ? "+" : ""}${running}  TC ${trueCount}  RemDecks ${remainingDecks}`, 8, 20);

    if (insuranceSuggested) {
      ctx.fillStyle = "rgba(255,215,0,0.85)";
      ctx.fillRect(canvas.width - 180, 5, 170, 20);
      ctx.fillStyle = "black";
      ctx.fillText("Insurance favored (TC≥3)", canvas.width - 175, 20);
    }
  }, [table, running, trueCount, remainingDecks, insuranceSuggested]);

  // Minimal automation: if autoPlay and base recommendation is Hit/Double, highlight
  useEffect(() => {
    if (!autoPlay) return;
    if (!final) return;
    // Only log, do not auto hit to keep demo deterministic
    logMsg(`Recommendation: ${final}`);
  }, [final, autoPlay]);

  return (
    <div className="min-h-screen bg-neutral-950 text-neutral-100 p-4">
      <div className="max-w-6xl mx-auto grid grid-cols-1 lg:grid-cols-3 gap-4">
        {/* LEFT: Video + overlay */}
        <div className="lg:col-span-2">
          <div className="text-xl font-bold mb-2">BlackJackWinner</div>
          <canvas ref={canvasRef} className="w-full rounded-xl border border-neutral-800 bg-black" width={640} height={360} />
          <div className="mt-2 flex gap-2 items-center text-sm">
            <label className="flex items-center gap-1"><input type="checkbox" checked={cameraOn} onChange={e=>setCameraOn(e.target.checked)} /> Camera</label>
            <label className="flex items-center gap-1"><input type="checkbox" checked={micOn} onChange={e=>setMicOn(e.target.checked)} /> Mic {srSupported ? (listening ? "(on)" : "(ready)") : "(unsupported)"}</label>
            <label className="flex items-center gap-1"><input type="checkbox" checked={autoPlay} onChange={e=>setAutoPlay(e.target.checked)} /> Auto‑advice</label>
            <button className="px-2 py-1 rounded bg-emerald-600 hover:bg-emerald-700" onClick={dealRound}>Deal round</button>
            <button className="px-2 py-1 rounded bg-sky-700 hover:bg-sky-800" onClick={hitHero}>Hit</button>
            <button className="px-2 py-1 rounded bg-amber-700 hover:bg-amber-800" onClick={doubleHero}>Double</button>
            <button className="px-2 py-1 rounded bg-fuchsia-700 hover:bg-fuchsia-800" onClick={splitHero}>Split</button>
          </div>
        </div>

        {/* RIGHT: Cards, counts, recommendations */}
        <div className="space-y-3">
          <div className="p-3 bg-neutral-900 rounded-xl border border-neutral-800">
            <div className="font-semibold mb-2">Shoe and rules</div>
            <div className="flex items-center gap-2 text-sm">
              <label>Decks
                <input type="number" className="ml-2 w-16 bg-neutral-800 rounded p-1" value={shoeDecks} min={1} max={8} onChange={e=>setShoeDecks(parseInt(e.target.value||"6",10))} />
              </label>
              <label className="ml-2">H17
                <input type="checkbox" className="ml-1" checked={rules.h17} onChange={e=>setRules(r=>({...r, h17:e.target.checked}))} />
              </label>
              <label className="ml-2">DAS
                <input type="checkbox" className="ml-1" checked={rules.das} onChange={e=>setRules(r=>({...r, das:e.target.checked}))} />
              </label>
              <label className="ml-2">RSA
                <input type="checkbox" className="ml-1" checked={rules.rsa} onChange={e=>setRules(r=>({...r, rsa:e.target.checked}))} />
              </label>
            </div>
            <div className="mt-2 text-sm">
              <label>System
                <select className="ml-2 bg-neutral-800 rounded p-1" value={systemKey} onChange={e=>setSystemKey(e.target.value)}>
                  {Object.keys(COUNT_SYSTEMS).map(k => <option key={k} value={k}>{k}</option>)}
                </select>
              </label>
            </div>
          </div>

          <div className="p-3 bg-neutral-900 rounded-xl border border-neutral-800">
            <div className="font-semibold mb-2">Counts</div>
            <div className="text-sm">Running: <span className="font-mono">{running >= 0 ? "+" : ""}{running}</span></div>
            <div className="text-sm">True: <span className="font-mono">{trueCount}</span></div>
            <div className="text-sm">Remaining decks: <span className="font-mono">{remainingDecks}</span></div>
            {insuranceSuggested && <div className="mt-2 text-amber-300 text-xs">Insurance favored by TC≥3</div>}
          </div>

          <div className="p-3 bg-neutral-900 rounded-xl border border-neutral-800">
            <div className="font-semibold mb-2">Table</div>
            {SEATS.filter(s=>s!=="Dealer").map(s => <SeatRow key={s} title={s} cards={table.seats[s]} />)}
            <SeatRow title="Dealer" cards={table.seats["Dealer"]} />
          </div>

          <div className="p-3 bg-neutral-900 rounded-xl border border-neutral-800">
            <div className="font-semibold mb-2">Recommendation</div>
            <div className="text-sm">Base: <span className="font-semibold">{base || "—"}</span></div>
            <div className="text-sm">With indices: <span className="font-semibold text-emerald-300">{final || "—"}</span></div>
          </div>

          <div className="p-3 bg-neutral-900 rounded-xl border border-neutral-800">
            <div className="font-semibold mb-1">Mic transcript</div>
            <div className="text-xs h-16 overflow-auto whitespace-pre-wrap bg-neutral-800 rounded p-2">{transcript || ""}</div>
            <div className="text-xs mt-1 text-gray-400">Parsed events: {audioEvents.map((e,i)=>(<span key={i} className="mr-1">[{e.type}{e.rank?":"+e.rank:""}{e.suit?":"+e.suit:""}{e.action?":"+e.action:""}]</span>))}</div>
          </div>

          <div className="p-3 bg-neutral-900 rounded-xl border border-neutral-800">
            <div className="font-semibold mb-2">Log</div>
            <div className="text-xs space-y-1 max-h-40 overflow-auto">
              {log.map((l, i) => <div key={i} className="font-mono">{l}</div>)}
            </div>
          </div>
        </div>
      </div>

      {/* Developer notes / integration guide */}
      <div className="max-w-6xl mx-auto mt-6 p-4 bg-neutral-900 rounded-xl border border-neutral-800 text-sm leading-6">
        <div className="font-semibold mb-2">Integration guide</div>
        <ol className="list-decimal ml-5 space-y-1">
          <li>Replace <code>SimulatedDetector</code> with a real model. Train a lightweight object detector for card rank/suit glyphs. Good options: TensorFlow.js with MobileNet‑v3 backbone or ONNX Runtime Web with a small YOLO‑n. Labels: ranks {`{A,2..10,J,Q,K}`} and optional suits. Output bounding boxes with rank class and seat cluster. Track across frames with a Kalman Filter or a SORT/ByteTrack port to stabilize IDs.</li>
          <li>Seat association. Use fixed ROIs per seat like the overlay rectangles, or learn clusters by k‑means over stable bounding box centers. Dealer region stays at the far side of the table. Persist per‑seat hands until sweep to discard is detected by motion.</li>
          <li>Lighting and rotation. Train with heavy augmentation: random brightness/contrast, Gaussian noise, motion blur, rotation up to ±20°, perspective warps from oblique angles, partial occlusion with random patches.</li>
          <li>Audio. Web Speech API works for quick tests. For robust on‑device ASR, run small‑footprint Whisper.cpp or Vosk on the glasses and stream partial transcripts here. Keep <code>parseAudioTranscript</code> but extend with regexes like <code>/(dealer|she) shows (ten|ace|...)/</code> to bind ranks to seats.</li>
          <li>Count sync. Only count a card once when it becomes stable for N frames, and again when it leaves the table to avoid double counting. Use a per‑card UUID from tracker and a <code>counted</code> flag.</li>
          <li>Deviations. Current list covers the high‑value set. Expand with your preferred index pack. Keep the table parameterized per rule set and deck count.</li>
          <li>Heads‑up display. For smart glasses, render only the narrow top strip from the canvas with RC, TC, and a single‑word action. Use high contrast and no animations.</li>
          <li>Post‑session analysis. Persist hands, counts, decisions, and timestamps to an encrypted store on device. Generate EV deltas by comparing your action vs optimal with the observed TC.</li>
        </ol>
      </div>
    </div>
  );
}
