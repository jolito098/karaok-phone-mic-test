"use strict";
(() => {
  // src/shared/phoneMic.ts
  function isPartyOrigin(origin2) {
    const match = /^http:\/\/(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?::\d{1,5})?$/.exec(origin2);
    if (!match) return false;
    const [a, b, c, d] = match.slice(1).map(Number);
    if ([a, b, c, d].some((n) => n > 255)) return false;
    return a === 10 || a === 127 || a === 192 && b === 168 || a === 172 && b >= 16 && b <= 31;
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

  // src/phone-mic/mic.ts
  var get = (id) => document.getElementById(id);
  var start = get("start");
  var stop = get("stop");
  var screens = get("screens");
  var room = window.opener;
  var READY = "Tap the button, then allow the microphone.";
  var GLOW_MS = 250;
  var origin = null;
  var live = null;
  var answered = null;
  var refused = null;
  var wake = null;
  var glowUntil = 0;
  function show(state, message) {
    document.body.dataset.state = state;
    get("status").textContent = message;
    start.hidden = state === "on";
    stop.hidden = state !== "on";
    if (state !== "on") screens.scrollTo({ left: 0 });
    get("hint").textContent = state === "on" ? "Swipe left for a dark screen." : "Your phone only sends the note it hears, straight to the PC. No sound is saved or sent.";
  }
  addEventListener("message", (event) => {
    if (!room || event.source !== room || !isPartyOrigin(event.origin) || origin && event.origin !== origin) return;
    const { type, sdp, message } = event.data ?? {};
    if (type === "karaok-hello" && !origin) {
      origin = event.origin;
      start.disabled = false;
      show("off", READY);
    } else if (type === "karaok-answer" && typeof sdp === "string") answered?.(sdp);
    else if (type === "karaok-problem") refused?.(typeof message === "string" ? message : "Could not reach the PC. Try again.");
  });
  if (room) {
    const announce = () => {
      if (!origin) room.postMessage({ type: "karaok-ready" }, "*");
    };
    announce();
    const timer = setInterval(() => {
      if (origin) clearInterval(timer);
      else announce();
    }, 400);
    setTimeout(() => {
      if (!origin) show("off", "Your party page is not answering. Close this tab and tap the mic button there again.");
    }, 6e3);
  } else show("off", "Open this from the karaOK! party page on your phone.");
  async function keepAwake() {
    if (!live || document.hidden || wake && !wake.released) return;
    try {
      wake = await navigator.wakeLock?.request("screen") ?? null;
    } catch {
    }
  }
  var gathered = (pc) => new Promise((done) => {
    if (pc.iceGatheringState === "complete") {
      done();
      return;
    }
    pc.addEventListener("icegatheringstatechange", () => {
      if (pc.iceGatheringState === "complete") done();
    });
    setTimeout(done, 2e3);
  });
  function release({ pc, channel, ctx, stream }) {
    for (const track of stream.getTracks()) track.stop();
    void ctx.close().catch(() => {
    });
    if (channel.readyState === "open") channel.send(JSON.stringify({ bye: true }));
    setTimeout(() => pc.close(), 200);
  }
  function end(connection, state, message) {
    if (live !== connection) return;
    live = null;
    void wake?.release().catch(() => {
    });
    wake = null;
    release(connection);
    start.disabled = false;
    show(state, message);
  }
  async function connect() {
    start.disabled = true;
    show("off", "Opening the microphone\u2026");
    const ctx = new AudioContext();
    void ctx.resume();
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false }
      });
    } catch (error) {
      void ctx.close();
      start.disabled = false;
      show("off", error.name === "NotAllowedError" ? "The microphone is blocked. Allow it for this page in your browser, then tap again." : "Could not open the microphone. Close other apps that use it, then tap again.");
      return;
    }
    const pc = new RTCPeerConnection();
    const channel = pc.createDataChannel("pitch", { ordered: false, maxRetransmits: 0 });
    const connection = { pc, channel, ctx, stream };
    live = connection;
    const lost = (message) => end(connection, "lost", message);
    const slow = setTimeout(() => lost("Could not reach the PC. Check that both are on the same Wi-Fi, then tap again."), 15e3);
    channel.addEventListener("open", () => {
      clearTimeout(slow);
      if (live !== connection) return;
      show("on", "You are on. Sing near the bottom of your phone.");
      void keepAwake();
    });
    channel.addEventListener("message", (event) => {
      const { bye } = JSON.parse(event.data);
      if (!bye) return;
      end(connection, "off", bye === "taken" ? "Another phone is the mic now. Tap to take over." : bye === "done" ? "Your song is done. Go back to your party page." : "The party has ended.");
      if (bye === "done") window.close();
    });
    channel.addEventListener("close", () => lost("Lost the PC. Tap to connect again."));
    pc.addEventListener("connectionstatechange", () => {
      if (pc.connectionState === "failed") lost("Lost the PC. Check your Wi-Fi, then tap to connect again.");
    });
    stream.getAudioTracks()[0]?.addEventListener("ended", () => lost("The microphone stopped. Tap to turn it on again."));
    try {
      await ctx.audioWorklet.addModule("worklet.js");
      const tap = new AudioWorkletNode(ctx, "mic-tap", { numberOfInputs: 1, numberOfOutputs: 0 });
      const resampler = new Resampler(ctx.sampleRate, 44100);
      const pitch = new StreamPitch();
      let count = 0;
      tap.port.onmessage = ({ data }) => {
        const hz = pitch.push(resampler.push(data)).map((value) => Math.round(value * 10) / 10);
        if (!hz.length || live !== connection) return;
        if (hz.some((value) => value > 0)) glowUntil = performance.now() + GLOW_MS;
        if (channel.readyState === "open") channel.send(JSON.stringify({ i: count, hz }));
        count += hz.length;
      };
      ctx.createMediaStreamSource(stream).connect(tap);
      show("off", "Connecting to the PC\u2026");
      await pc.setLocalDescription(await pc.createOffer());
      await gathered(pc);
      const sdp = await new Promise((done, fail) => {
        answered = done;
        refused = (message) => fail(new Error(message));
        room.postMessage({ type: "karaok-offer", sdp: pc.localDescription.sdp }, origin);
      });
      await pc.setRemoteDescription({ type: "answer", sdp });
    } catch (error) {
      clearTimeout(slow);
      end(connection, "off", error.message);
    } finally {
      answered = refused = null;
    }
  }
  setInterval(() => {
    const singing = String(document.body.dataset.state === "on" && performance.now() < glowUntil);
    if (document.body.dataset.singing !== singing) document.body.dataset.singing = singing;
  }, 80);
  start.addEventListener("click", () => void connect());
  stop.addEventListener("click", () => {
    if (live) end(live, "off", "The mic is off. Tap to turn it on again.");
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden || !live) return;
    void live.ctx.resume();
    void keepAwake();
  });
  addEventListener("pagehide", () => {
    if (live) release(live);
  });
})();
