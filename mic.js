"use strict";
(() => {
  // src/shared/pitch.ts
  var DEC = 4;
  var SR = 44100 / DEC;
  var HOP = 110.25;
  var W = 256;
  var TAU_MIN = Math.floor(SR / 1100);
  var TAU_MAX = Math.floor(SR / 60) + 1;
  var MAX_CANDIDATES = 5;
  var VOICED_MAX = 0.5;
  var UNVOICED_COST = 0.32;
  var JUMP_COST = 0.9;
  var SWITCH_COST = 0.12;
  var GOOD_DIP = 0.3;
  var MULTIPLE_COST = 0.2;
  var FLOOR_RMS = 10 ** (-50 / 20);
  var SAME_RUN_SEMITONES = 3;
  var hzToSemitone = (hz) => 12 * Math.log2(hz / 440) + 69;
  var cm = new Float64Array(TAU_MAX);
  function candidatesAt(y, s) {
    let energy = 0;
    for (let j = 0; j < W; j++) energy += y[s + j] * y[s + j];
    if (Math.sqrt(energy / W) < FLOOR_RMS) return [];
    let cum = 0;
    cm[0] = 1;
    for (let tau = 1; tau < TAU_MAX; tau++) {
      let sum = 0;
      for (let j = 0; j < W; j++) {
        const v = y[s + j] - y[s + j + tau];
        sum += v * v;
      }
      cum += sum;
      cm[tau] = sum * tau / Math.max(cum, 1e-12);
    }
    const kept = [];
    for (let tau = TAU_MIN; tau < TAU_MAX - 1; tau++) {
      const q = cm[tau];
      if (!(q < cm[tau - 1] && q <= cm[tau + 1] && q < VOICED_MAX)) continue;
      const p = cm[tau - 1];
      const r = cm[tau + 1];
      const den = p + r - 2 * q;
      const t = tau + (Math.abs(den) > 1e-9 ? 0.5 * (p - r) / den : 0);
      let cost = q;
      for (const k of kept) {
        const ratio = t / k.t;
        const m = Math.round(ratio);
        if (m >= 2 && Math.abs(ratio - m) < 0.03 * m && k.dip < GOOD_DIP) {
          cost = q + MULTIPLE_COST;
          break;
        }
      }
      kept.push({ t, dip: q, cost });
    }
    kept.sort((a, b) => a.cost - b.cost);
    return kept.slice(0, MAX_CANDIDATES).map((k) => ({ hz: SR / k.t, cost: k.cost }));
  }
  var silence = { hz: 0, cost: UNVOICED_COST };
  function stepCost(fromHz, toHz) {
    if (toHz === 0) return fromHz === 0 ? 0 : SWITCH_COST;
    if (fromHz === 0) return SWITCH_COST;
    return JUMP_COST * Math.abs(Math.log2(toHz / fromHz));
  }
  var STREAM_MIN_RUN = 4;
  var StreamPitch = class {
    /** The averaging filters' last samples, and which sample comes next. */
    hist1 = new Float32Array(DEC);
    hist2 = new Float32Array(DEC);
    sum1 = 0;
    sum2 = 0;
    count = 0;
    y = new Float32Array(4096);
    len = 0;
    /** Where the next frame starts in y (fractional: a frame is 110.25 samples). */
    at = 0;
    states = [silence];
    costs = [silence.cost];
    run = 0;
    last = 0;
    recent = new Float32Array(3);
    recentN = 0;
    /** Mono at 44.1 kHz. */
    push(samples) {
      for (const s of samples) {
        const i = this.count & DEC - 1;
        this.sum1 += s - this.hist1[i];
        this.hist1[i] = s;
        const a = this.sum1 / DEC;
        this.sum2 += a - this.hist2[i];
        this.hist2[i] = a;
        this.count++;
        if ((this.count & DEC - 1) === 0) {
          if (this.len === this.y.length) this.compact();
          this.y[this.len++] = this.sum2 / DEC;
        }
      }
      const out = [];
      while (Math.floor(this.at) + W + TAU_MAX <= this.len) {
        out.push(this.step(candidatesAt(this.y, Math.floor(this.at))));
        this.at += HOP;
      }
      return out;
    }
    compact() {
      const keep = Math.floor(this.at);
      this.y.copyWithin(0, keep, this.len);
      this.len -= keep;
      this.at -= keep;
    }
    step(candidates) {
      const now = [silence, ...candidates];
      const cost = new Array(now.length);
      let best = 0;
      for (let j = 0; j < now.length; j++) {
        let low = Infinity;
        for (let k = 0; k < this.states.length; k++) low = Math.min(low, this.costs[k] + stepCost(this.states[k].hz, now[j].hz));
        cost[j] = low + now[j].cost;
        if (cost[j] < cost[best]) best = j;
      }
      const floor = cost[best];
      this.costs = cost.map((c) => c - floor);
      this.states = now;
      const hz = now[best].hz;
      const steady = hz > 0 && this.last > 0 && Math.abs(12 * Math.log2(hz / this.last)) < SAME_RUN_SEMITONES;
      this.run = hz > 0 ? steady ? this.run + 1 : 1 : 0;
      this.last = hz;
      if (!steady) this.recentN = 0;
      if (this.run < STREAM_MIN_RUN) return 0;
      this.recent[this.recentN++ % 3] = hz;
      return Float32Array.from(this.recent.subarray(0, Math.min(3, this.recentN))).sort()[Math.min(3, this.recentN) >> 1];
    }
  };

  // test/phone-mic/core.ts
  function isPartyOrigin(origin) {
    const match = /^http:\/\/(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?::\d{1,5})?$/.exec(origin);
    if (!match) return false;
    const [a, b, c, d] = match.slice(1).map(Number);
    if ([a, b, c, d].some((n) => n > 255)) return false;
    return a === 10 || a === 192 && b === 168 || a === 172 && b >= 16 && b <= 31;
  }
  var NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
  function noteName(hz) {
    if (!(hz > 0)) return "";
    const semitone = Math.round(hzToSemitone(hz));
    return NAMES[(semitone % 12 + 12) % 12] + (Math.floor(semitone / 12) - 1);
  }
  function median(values) {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }
  var Resampler = class {
    step;
    /** Where the next output sample falls, counted from the start of the next block. -1 is the last block's final sample. */
    at = 0;
    last = 0;
    constructor(from, to) {
      this.step = from / to;
    }
    push(block) {
      if (this.step === 1) return block;
      const out = [];
      while (this.at <= block.length - 1) {
        const i = Math.floor(this.at);
        const a = i < 0 ? this.last : block[i];
        const b = block[Math.min(i + 1, block.length - 1)];
        out.push(a + (b - a) * (this.at - i));
        this.at += this.step;
      }
      this.last = block[block.length - 1] ?? this.last;
      this.at -= block.length;
      return Float32Array.from(out);
    }
  };

  // test/phone-mic/page/mic.ts
  var el = (id) => document.getElementById(id);
  var status = el("status");
  var note = el("note");
  var delay = el("delay");
  var button = el("start");
  var party = window.opener;
  var partyOrigin = null;
  var onAnswer = null;
  var say = (text) => {
    status.textContent = text;
  };
  addEventListener("message", (e) => {
    if (!party || e.source !== party || !isPartyOrigin(e.origin)) return;
    if (e.data?.type === "karaok-hello" && !partyOrigin) {
      partyOrigin = e.origin;
      button.disabled = false;
      say("Party page found. Tap the button, then allow the mic.");
    } else if (e.origin === partyOrigin && e.data?.type === "karaok-answer" && typeof e.data.sdp === "string") {
      onAnswer?.(e.data.sdp);
    } else if (e.origin === partyOrigin && e.data?.type === "karaok-problem") {
      say("The party page couldn't reach the PC. Close this tab and try again.");
      button.disabled = false;
    }
  });
  if (party) {
    const announce = () => {
      if (!partyOrigin) party.postMessage({ type: "karaok-ready" }, "*");
    };
    announce();
    const timer = setInterval(() => partyOrigin ? clearInterval(timer) : announce(), 400);
    setTimeout(() => {
      if (!partyOrigin) say("The party page isn't answering. Close this tab and open it from the party page again.");
    }, 6e3);
  } else {
    say("Open this page from the karaOK! party page on your phone.");
  }
  async function keepAwake() {
    try {
      await navigator.wakeLock?.request("screen");
    } catch {
    }
  }
  var gathered = (pc) => new Promise((done) => {
    if (pc.iceGatheringState === "complete") return done();
    pc.addEventListener("icegatheringstatechange", () => {
      if (pc.iceGatheringState === "complete") done();
    });
    setTimeout(done, 2e3);
  });
  async function start() {
    button.disabled = true;
    say("Opening the mic...");
    const ctx = new AudioContext();
    void ctx.resume();
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false }
      });
    } catch (e) {
      void ctx.close();
      button.disabled = false;
      const name = e?.name;
      say(name === "NotAllowedError" ? "The mic is blocked. Allow it for this page, then tap again." : `Couldn't open the mic (${name}).`);
      return;
    }
    void keepAwake();
    const pc = new RTCPeerConnection();
    const channel = pc.createDataChannel("pitch", { ordered: false, maxRetransmits: 0 });
    const trips = [];
    let beeps = "";
    let seq = 0;
    channel.addEventListener("open", () => {
      say("Connected. Sing something.");
      setInterval(() => {
        if (channel.readyState === "open") channel.send(JSON.stringify({ ping: performance.now() }));
      }, 250);
    });
    channel.addEventListener("message", (e) => {
      const data = JSON.parse(e.data);
      if (typeof data.pong === "number") {
        trips.push(performance.now() - data.pong);
        if (trips.length > 40) trips.shift();
      }
      if (typeof data.beep === "number") beeps = ` Beep test: ${Math.round(data.beep)} ms.`;
      const trip = median(trips);
      if (trip !== null) delay.textContent = `Wi-Fi delay to the PC: about ${(trip / 2).toFixed(1)} ms.${beeps}`;
    });
    pc.addEventListener("connectionstatechange", () => {
      if (pc.connectionState === "failed") say("Couldn't connect to the PC. Are both on the same Wi-Fi?");
      if (pc.connectionState === "disconnected") say("Lost the PC. Waiting for it...");
      if (pc.connectionState === "connected" && channel.readyState === "open") say("Connected. Sing something.");
    });
    await ctx.audioWorklet.addModule("worklet.js");
    const tap = new AudioWorkletNode(ctx, "mic-tap", { numberOfInputs: 1, numberOfOutputs: 0 });
    const resampler = new Resampler(ctx.sampleRate, 44100);
    const pitch = new StreamPitch();
    tap.port.onmessage = (e) => {
      const hz = pitch.push(resampler.push(e.data));
      if (!hz.length) return;
      note.textContent = noteName(hz[hz.length - 1]);
      if (channel.readyState !== "open") return;
      const trip = median(trips);
      channel.send(JSON.stringify({ n: seq++, hz: hz.map((h) => Math.round(h * 10) / 10), trip }));
    };
    ctx.createMediaStreamSource(stream).connect(tap);
    say("Connecting to the PC...");
    onAnswer = (sdp) => {
      onAnswer = null;
      pc.setRemoteDescription({ type: "answer", sdp }).catch((e) => say(`The PC's answer didn't work (${e.name}).`));
    };
    await pc.setLocalDescription(await pc.createOffer());
    await gathered(pc);
    party.postMessage({ type: "karaok-offer", sdp: pc.localDescription.sdp }, partyOrigin);
  }
  button.addEventListener("click", () => {
    start().catch((e) => {
      say(`Something went wrong (${e.name}: ${e.message}).`);
      button.disabled = false;
    });
  });
})();
