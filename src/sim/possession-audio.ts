import type { ManualActionKind } from "./engine";

/**
 * Zero-dependency Web Audio procedural ambient soundscape and tactile synth
 * for the 3D bot optical visor. Starts lazily on first gesture and respects
 * mute preference cleanly.
 */
export class PossessionAudioEngine {
  private _ctx: AudioContext | null = null;
  private _masterGain: GainNode | null = null;
  private _ambientGain: GainNode | null = null;
  private _windFilter: BiquadFilterNode | null = null;
  private _muted: boolean;
  private _started = false;

  /** Create an audio controller with initial mute state. */
  constructor(initialMuted = false) {
    this._muted = initialMuted;
  }

  get muted(): boolean {
    return this._muted;
  }

  /** Lazily initialize and unlock the Web Audio context after a user gesture. */
  unlock(): void {
    if (this._started || typeof window === "undefined") return;
    const AudioCtx = window.AudioContext;
    if (!AudioCtx) return;
    try {
      const ctx = new AudioCtx();
      const master = ctx.createGain();
      master.gain.value = this._muted ? 0 : 0.22;
      master.connect(ctx.destination);

      // Gentle alien wind noise bed through a lowpass filter.
      const bufferSize = ctx.sampleRate * 2;
      const noiseBuffer = ctx.createBuffer(1, bufferSize, ctx.sampleRate);
      const data = noiseBuffer.getChannelData(0);
      let lastOut = 0;
      for (let i = 0; i < bufferSize; i += 1) {
        const white = Math.random() * 2 - 1;
        lastOut = (lastOut + 0.03 * white) / 1.03;
        data[i] = lastOut * 2.2;
      }
      const noise = ctx.createBufferSource();
      noise.buffer = noiseBuffer;
      noise.loop = true;

      const filter = ctx.createBiquadFilter();
      filter.type = "lowpass";
      filter.frequency.value = 260;
      filter.Q.value = 1.2;

      const ambientGain = ctx.createGain();
      ambientGain.gain.value = 0.26;

      // Soft warm harmonic drone tuned to an alien fifth (D2 + A2).
      const droneA = ctx.createOscillator();
      droneA.type = "sine";
      droneA.frequency.value = 73.42;
      const droneB = ctx.createOscillator();
      droneB.type = "triangle";
      droneB.frequency.value = 110.0;
      const droneGain = ctx.createGain();
      droneGain.gain.value = 0.06;

      noise.connect(filter);
      filter.connect(ambientGain);
      droneA.connect(droneGain);
      droneB.connect(droneGain);
      droneGain.connect(ambientGain);
      ambientGain.connect(master);

      noise.start();
      droneA.start();
      droneB.start();

      this._ctx = ctx;
      this._masterGain = master;
      this._ambientGain = ambientGain;
      this._windFilter = filter;
      this._started = true;
    } catch {
      // Browser audio blocked or unavailable; keep silent gracefully.
    }
  }

  /** Toggle or explicitly set audio mute with smooth gain ramp. */
  setMuted(muted: boolean): void {
    this._muted = muted;
    if (!this._muted) this.unlock();
    if (this._ctx && this._masterGain) {
      if (!this._muted && this._ctx.state === "suspended") void this._ctx.resume();
      this._masterGain.gain.setTargetAtTime(this._muted ? 0 : 0.22, this._ctx.currentTime, 0.06);
    }
  }

  /** Modulate ambient wind resonance gently with live storm intensity in `[0, 1]`. */
  updateAtmosphere(storminess: number): void {
    if (!this._ctx || !this._windFilter || !this._ambientGain || this._muted) return;
    const now = this._ctx.currentTime;
    this._windFilter.frequency.setTargetAtTime(210 + storminess * 380, now, 0.4);
    this._ambientGain.gain.setTargetAtTime(0.2 + storminess * 0.16, now, 0.4);
  }

  /** Play the Dungeon Keeper dive-in resonant swoop. */
  playDive(): void {
    this._tone(440, 130, 0.34, "sine", 0.22);
    this._tone(660, 195, 0.28, "triangle", 0.12);
  }

  /** Play the No Man's Sky terrain scan shimmer pulse. */
  playScan(): void {
    this._tone(320, 880, 0.42, "sine", 0.18);
    this._tone(480, 1320, 0.38, "triangle", 0.09);
  }

  /** Play a gentle hover-hop lift cue. */
  playHop(): void {
    this._tone(180, 340, 0.14, "sine", 0.12);
  }

  /** Play tactile confirmation or precondition feedback for manual actions. */
  playAction(kind: ManualActionKind, ok: boolean): void {
    if (!ok) {
      this._tone(160, 115, 0.14, "triangle", 0.16);
      return;
    }
    if (kind === "scan") {
      this.playScan();
    } else if (kind === "gather") {
      this._tone(520, 680, 0.12, "sine", 0.16);
    } else if (kind === "build") {
      this._tone(330, 495, 0.22, "triangle", 0.18);
      this._tone(495, 660, 0.28, "sine", 0.16);
    } else if (kind === "inspect" || kind === "repair") {
      this._tone(440, 660, 0.16, "sine", 0.15);
    } else if (kind === "speak") {
      this._tone(740, 580, 0.09, "square", 0.06);
    }
  }

  /** Close the Web Audio context cleanly when exiting 3D possession. */
  dispose(): void {
    if (this._ctx) {
      void this._ctx.close().catch(() => {});
      this._ctx = null;
      this._masterGain = null;
      this._ambientGain = null;
      this._windFilter = null;
      this._started = false;
    }
  }

  private _tone(
    startHz: number,
    endHz: number,
    duration: number,
    type: OscillatorType,
    volume: number,
  ): void {
    if (this._muted) return;
    this.unlock();
    if (!this._ctx || !this._masterGain) return;
    if (this._ctx.state === "suspended") void this._ctx.resume();
    const now = this._ctx.currentTime;
    const osc = this._ctx.createOscillator();
    const gain = this._ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(startHz, now);
    osc.frequency.exponentialRampToValueAtTime(Math.max(20, endHz), now + duration);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(volume, now + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);
    osc.connect(gain);
    gain.connect(this._masterGain);
    osc.start(now);
    osc.stop(now + duration + 0.02);
  }
}
