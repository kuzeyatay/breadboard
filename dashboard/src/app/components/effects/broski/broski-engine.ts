// Broski: a 3D head on a 2D body, ported from github.com/joeblau/broski
// (Swift/Metal) to WebGL2. One shared GL canvas renders every on-screen
// Broski and copies each into its own 2D canvas, so a long chat full of
// answers never runs into the browser's live WebGL context limit.
//
// Beyond the original rig, the face is expressive: lids that tilt like brows,
// a happy lower lid, uneven eyes, and head squash-and-stretch. Feelings are clips built from those.
import { STAGE_GESTURES, type BroskiGesture, type BroskiStage } from "./broski-stage.ts";
import { pagePresented } from "../../../../lib/presented-work.ts";

type Vec2 = [number, number];
const deg = Math.PI / 180;
const DURATION: Record<BroskiGesture, number> = {
  blink: 0.22, doubleBlink: 0.55, winkLeft: 0.75, winkRight: 0.75, smile: 1.8, tilt: 1.7, nod: 1.2,
  shake: 1.3, lookAround: 3.0, surprised: 1.4, squint: 1.6, think: 2.6, listen: 3.0, sleep: Infinity,
  laugh: 1.7, joy: 1.9, sad: 2.6, confused: 2.3, excited: 1.6, amazed: 1.9, skeptical: 1.9,
  proud: 1.9, nervous: 2.0, yawn: 2.3, giggle: 1.1,
};

const ease = (x: number) => { const t = Math.min(Math.max(x, 0), 1); return t * t * (3 - 2 * t); };
const envelope = (t: number, a = 0.2, r = 0.25) => t <= 0 || t >= 1 ? 0 : t < a ? ease(t / a) : t > 1 - r ? ease((1 - t) / r) : 1;
const blinkPulse = (time: number, at: number, len = 0.2) => {
  const x = (time - at) / len;
  return x <= 0 || x >= 1 ? 0 : x < 0.4 ? ease(x / 0.4) : ease((1 - x) / 0.6);
};
const clamp = (x: number, lo: number, hi: number) => Math.min(Math.max(x, lo), hi);
const rand = (a: number, b: number) => a + Math.random() * (b - a);
const bounce = (time: number, hz: number) => Math.abs(Math.sin(time * Math.PI * hz));

interface Delta {
  yaw: number; pitch: number; roll: number; lift: number; lean: number;
  blinkL: number; blinkR: number; smile: number; squint: number; eyeScale: number; glow: number;
  look: Vec2 | null; lookWeight: number;
  /** + lowers the inner lid corners (cross), − the outer ones (sad, pleading). */
  lidTilt: number;
  /** Upper lid coming down flat (focus, sleepy). */
  lidCut: number;
  /** Lower lid pushed up by a grin. */
  lowerLid: number;
  /** + makes the right eye bigger and the left smaller, − the reverse. */
  asym: number;
  /** Head squash (−) and stretch (+). */
  stretch: number;
}
const newDelta = (): Delta => ({
  yaw: 0, pitch: 0, roll: 0, lift: 0, lean: 0, blinkL: 0, blinkR: 0, smile: 0, squint: 0, eyeScale: 0, glow: 0,
  look: null, lookWeight: 0, lidTilt: 0, lidCut: 0, lowerLid: 0, asym: 0, stretch: 0,
});
function addDelta(d: Delta, o: Delta) {
  d.yaw += o.yaw; d.pitch += o.pitch; d.roll += o.roll; d.lift += o.lift; d.lean += o.lean;
  d.blinkL = Math.max(d.blinkL, o.blinkL); d.blinkR = Math.max(d.blinkR, o.blinkR);
  d.smile = Math.max(d.smile, o.smile); d.squint = Math.max(d.squint, o.squint);
  d.eyeScale += o.eyeScale; d.glow += o.glow;
  if (o.look && o.lookWeight >= d.lookWeight) { d.look = o.look; d.lookWeight = o.lookWeight; }
  d.lidTilt += o.lidTilt; d.lidCut = Math.max(d.lidCut, o.lidCut); d.lowerLid = Math.max(d.lowerLid, o.lowerLid);
  d.asym += o.asym;
  d.stretch += o.stretch;
}

function gestureDelta(g: BroskiGesture, time: number): Delta {
  const d = newDelta(), t = time / DURATION[g];
  switch (g) {
    case "blink": d.blinkL = d.blinkR = blinkPulse(time, 0, DURATION.blink); break;
    case "doubleBlink": d.blinkL = d.blinkR = Math.max(blinkPulse(time, 0, 0.2), blinkPulse(time, 0.28, 0.22)); break;
    case "winkLeft": case "winkRight": {
      const e = envelope(t, 0.18, 0.35);
      if (g === "winkLeft") d.blinkL = e; else d.blinkR = e;
      d.roll = (g === "winkLeft" ? 1 : -1) * 7 * deg * e; d.smile = 0.25 * e; d.lift = 0.01 * e;
 break;
    }
    case "smile": {
      const e = envelope(t, 0.15, 0.25);
      d.smile = e; d.pitch = 5 * deg * e; d.roll = 4 * deg * Math.sin(time * 3) * e; d.lift = 0.015 * e; d.glow = 0.15 * e;
 break;
    }
    case "tilt": { const e = envelope(t, 0.25, 0.3); d.roll = 17 * deg * e; d.yaw = -6 * deg * e; d.pitch = 3 * deg * e; d.eyeScale = 0.06 * e; d.asym = 0.3 * e; d.lidTilt = -0.25 * e; break; }
    case "nod": { const e = envelope(t, 0.1, 0.25); d.pitch = -11 * deg * Math.sin(time * 2 * Math.PI * 2) * e; d.blinkL = d.blinkR = 0.15 * e; break; }
    case "shake": { const e = envelope(t, 0.1, 0.3); d.yaw = 16 * deg * Math.sin(time * 2 * Math.PI * 2.2) * e; d.squint = 0.3 * e; d.lidTilt = 0.3 * e; break; }
    case "lookAround": {
      const x = time < 0.4 ? -ease(time / 0.4) : time < 1.2 ? -1 : time < 1.7 ? -1 + 2 * ease((time - 1.2) / 0.5) : time < 2.5 ? 1 : 1 - ease((time - 2.5) / 0.5);
      d.look = [x * 0.85, 0.05]; d.lookWeight = envelope(t, 0.05, 0.12); d.blinkL = d.blinkR = blinkPulse(time, 1.25, 0.2);
      d.eyeScale = 0.1 * d.lookWeight; break;
    }
    case "surprised": {
      const e = envelope(t, 0.06, 0.45);
      d.eyeScale = 0.32 * e; d.pitch = 8 * deg * e; d.lift = 0.035 * e; d.lean = -0.06 * e; d.glow = 0.6 * e;
      d.stretch = 0.07 * e; d.lidTilt = -0.3 * e; break;
    }
    case "squint": { const e = envelope(t, 0.2, 0.3); d.squint = 0.85 * e; d.pitch = -4 * deg * e; d.yaw = 7 * deg * e; d.lean = 0.05 * e; d.lidCut = 0.3 * e; break; }
    case "think": {
      const e = envelope(t, 0.18, 0.2);
      d.look = [0.55, 0.65]; d.lookWeight = e; d.roll = -6 * deg * e; d.squint = 0.3 * e; d.glow = (0.25 + 0.25 * Math.sin(time * 6)) * e;
      d.asym = 0.5 * e; d.lidCut = 0.15 * e; break;
    }
    case "listen": { const e = envelope(t, 0.15, 0.2); d.lean = 0.08 * e; d.roll = 8 * deg * e; d.eyeScale = 0.05 * e; d.glow = (0.2 + 0.35 * (0.5 + 0.5 * Math.sin(time * 5))) * e; d.lidTilt = -0.25 * e; break; }
    case "sleep": {
      const e = ease(time / 1.2);
      d.blinkL = d.blinkR = e; d.pitch = -14 * deg * e + 2 * deg * Math.sin(time * 1.1) * e; d.roll = 6 * deg * e; d.lift = -0.02 * e; d.glow = -0.55 * e;
      d.stretch = -0.03 * e * (0.5 + 0.5 * Math.sin(time * 1.1)); break;
    }
    // ---- feelings
    case "laugh": {
      const e = envelope(t, 0.1, 0.25);
      d.smile = e; d.pitch = 10 * deg * e; d.lift = 0.025 * bounce(time, 7) * e; d.roll = 5 * deg * Math.sin(time * 9) * e; d.glow = 0.35 * e;
      d.stretch = 0.04 * bounce(time, 7) * e; break;
    }
    case "joy": {
      const e = envelope(t, 0.15, 0.25);
      d.lowerLid = 0.6 * e; d.eyeScale = 0.1 * e; d.lift = 0.02 * Math.sin(time * 6) * e; d.roll = 7 * deg * Math.sin(time * 3.5) * e;
      d.glow = 0.4 * e; d.stretch = 0.03 * e; break;
    }
    case "sad": {
      const e = envelope(t, 0.2, 0.25);
      d.lidTilt = -0.75 * e; d.lidCut = 0.2 * e; d.pitch = -13 * deg * e; d.lift = -0.025 * e; d.glow = -0.35 * e;
      d.look = [0, -0.55]; d.lookWeight = 0.6 * e; d.stretch = -0.04 * e; break;
    }
    case "confused": {
      const e = envelope(t, 0.15, 0.25);
      d.asym = 0.8 * e; d.roll = 12 * deg * e; d.lidTilt = 0.4 * Math.sin(time * 2.5) * e;
      d.look = [-0.4, 0.5]; d.lookWeight = 0.7 * e; break;
    }
    case "excited": {
      const e = envelope(t, 0.08, 0.25);
      d.eyeScale = 0.25 * e; d.lift = 0.035 * bounce(time, 5) * e; d.stretch = 0.05 * bounce(time, 5) * e; d.glow = 0.5 * e;
      d.lowerLid = 0.25 * e; break;
    }
    case "amazed": {
      const e = envelope(t, 0.08, 0.35);
      d.eyeScale = 0.42 * e; d.stretch = 0.1 * e; d.lean = -0.05 * e; d.pitch = 5 * deg * e; d.glow = 0.6 * e;
      d.lidTilt = -0.35 * e; break;
    }
    case "skeptical": {
      const e = envelope(t, 0.15, 0.25);
      d.asym = -0.7 * e; d.lidCut = 0.25 * e; d.roll = -8 * deg * e; d.yaw = 8 * deg * e; d.pitch = -3 * deg * e;
 break;
    }
    case "proud": {
      const e = envelope(t, 0.15, 0.25);
      d.pitch = 13 * deg * e; d.lowerLid = 0.35 * e; d.lidCut = 0.15 * e; d.stretch = 0.04 * e; d.glow = 0.25 * e;
 break;
    }
    case "nervous": {
      const e = envelope(t, 0.1, 0.2);
      d.yaw = 4 * deg * Math.sin(time * 19) * e; d.lidTilt = -0.45 * e; d.eyeScale = -0.08 * e; d.lean = -0.04 * e;
      d.look = [Math.sin(time * 3.2) * 0.6, -0.15]; d.lookWeight = 0.6 * e; break;
    }
    case "yawn": {
      const e = envelope(t, 0.3, 0.3);
      d.lidCut = 0.7 * e; d.stretch = 0.09 * e; d.pitch = 11 * deg * e; d.glow = -0.2 * e; break;
    }
    case "giggle": {
      const e = envelope(t, 0.1, 0.25);
      d.smile = 0.85 * e; d.roll = 6 * deg * Math.sin(time * 12) * e; d.lift = 0.015 * bounce(time, 9) * e;
 break;
    }
  }
  return d;
}

/**
 * The face and pose a stage holds for as long as it lasts, so each stage reads
 * differently even between clips — the way the orb changes icon. `hue`
 * shifts the head and body colours (radians).
 */
function stageHold(stage: BroskiStage, time: number): { d: Delta; hue: number } {
  const d = newDelta();
  switch (stage) {
    case "composing": // Thinking: gaze up and aside, one eye bigger, glow swells.
      d.look = [0.45, 0.55]; d.lookWeight = 0.75; d.roll = -4 * deg; d.glow = 0.2 + 0.2 * Math.sin(time * 2.2);
      d.asym = 0.35; d.lidCut = 0.1;
      return { d, hue: 0 };
    case "solving": // Planning, reasoning, reviewing: brows knit, flat lids.
      d.squint = 0.35; d.lidTilt = 0.15; d.lidCut = 0.3; d.roll = 7 * deg; d.pitch = -5 * deg; d.lean = 0.04;
      d.look = [-0.2 + 0.12 * Math.sin(time * 0.9), -0.15]; d.lookWeight = 0.6; d.stretch = -0.02;

      return { d, hue: 2.2 };
    case "searching": // Eyes wide, brows up, sweeping side to side, small "o".
      d.eyeScale = 0.18; d.lidTilt = -0.2; d.look = [Math.sin(time * 1.7) * 0.9, 0.1]; d.lookWeight = 0.85; d.glow = 0.15;
      d.stretch = 0.03;
      return { d, hue: 0.9 };
    case "listening":
      d.lean = 0.07; d.roll = 9 * deg; d.glow = 0.2 + 0.3 * (0.5 + 0.5 * Math.sin(time * 5)); d.lidTilt = -0.3;

      return { d, hue: 1.6 };
    case "connecting": // Dim, drowsy lids, pulsing while something spins up.
      d.glow = -0.35 + 0.45 * (0.5 + 0.5 * Math.sin(time * 3.2)); d.lidCut = 0.45; d.eyeScale = -0.1;
      d.stretch = -0.02 * Math.sin(time * 3.2);
      return { d, hue: 1.25 };
    case "working": { // Writing: eyes run along lines of text.
      const line = (time * 0.8) % 1;
      d.look = [-0.7 + 1.4 * line, -0.35 - 0.1 * Math.floor((time * 0.8) % 3)]; d.lookWeight = 0.8;
      d.pitch = -6 * deg + 2 * deg * Math.sin(time * 4); d.lidCut = 0.25; d.lidTilt = 0.15;

      return { d, hue: 0.4 };
    }
    case "weaving": // Building: grinning eyes, a little sway.
      d.smile = 0.55; d.lowerLid = 0.3; d.roll = 6 * deg * Math.sin(time * 1.6); d.glow = 0.25; d.stretch = 0.02;

      return { d, hue: 2.9 };
    case "waiting": // Parked on you: looks straight out, big pleading eyes.
      d.look = [0, 0]; d.lookWeight = 0.9; d.eyeScale = 0.16; d.lean = 0.05; d.lidTilt = -0.45;

      return { d, hue: 0 };
    default:
      return { d, hue: 0 };
  }
}

class Spring {
  value: number; velocity = 0;
  constructor(v = 0) { this.value = v; }
  step(target: number, dt: number, omega: number): number {
    const n = Math.max(1, Math.ceil(dt * 240)), h = dt / n;
    for (let i = 0; i < n; i++) {
      this.velocity += (omega * omega * (target - this.value) - 2 * omega * this.velocity) * h;
      this.value += this.velocity * h;
    }
    return this.value;
  }
}

export interface Pose {
  yaw: number; pitch: number; roll: number; lift: number; lean: number;
  blinkL: number; blinkR: number; smile: number; squint: number; eyeScale: number; glow: number;
  eye: Vec2; breath: number; bodyShift: number; hue: number;
  lidTilt: number; lidCut: number; lowerLid: number; asym: number;
  stretch: number;
}

/** Idle life, attention, stage faces, feelings and sleep for one Broski. */
export class BroskiEngine {
  calm = false;
  stage: BroskiStage = "idle";
  asleep = false;
  /** 0…1: how close the cursor is. Up close he brightens and grins a little. */
  near = 0;
  pose: Pose = {
    yaw: 0, pitch: 0, roll: 0, lift: 0, lean: 0, blinkL: 0, blinkR: 0, smile: 0, squint: 0, eyeScale: 1, glow: 0.75,
    eye: [0, 0], breath: 0, bodyShift: 0, hue: 0, lidTilt: 0, lidCut: 0, lowerLid: 0, asym: 0,
    stretch: 0,
  };
  private clips: { g: BroskiGesture; start: number }[] = [];
  private time = Math.random() * 20; // instances side by side should not move in lockstep
  private target: Vec2 | null = null;
  private targetSetAt = 0;
  private sleepStart = 0;
  private nextBlink = 1.5;
  private nextSaccade = 0.8;
  private saccade: Vec2 = [0, 0];
  private nextStageGesture = 0;
  private stageIndex = 0;
  private s = Object.fromEntries(
    ["eyeX", "eyeY", "yaw", "pitch", "roll", "lift", "lean", "body", "smile", "squint", "hue", "lidTilt", "lidCut",
      "lowerLid", "asym", "stretch", "near"].map((k) => [k, new Spring()])
      .concat([["eyeScale", new Spring(1)], ["glow", new Spring(0.75)]]),
  ) as Record<string, Spring>;

  constructor() { this.nextBlink += this.time; this.nextSaccade += this.time; }

  perform(g: BroskiGesture) {
    if (g === "sleep") { if (this.asleep) this.wake(); else this.sleep(); return; }
    if (this.asleep) { this.wake(); return; }
    this.clips = this.clips.filter((c) => c.g !== g);
    this.clips.push({ g, start: this.time });
  }

  sleep() { if (!this.asleep) { this.clips = []; this.asleep = true; this.sleepStart = this.time; } }

  wake() {
    if (!this.asleep) return;
    this.asleep = false;
    this.clips = [{ g: "surprised", start: this.time }, { g: "doubleBlink", start: this.time + 0.1 }];
  }

  setStage(stage: BroskiStage) {
    if (stage === this.stage) return;
    if (stage !== "idle") this.wake();
    this.stage = stage;
    this.stageIndex = 0;
    this.nextStageGesture = this.time + 1.2;
  }

  /** Look at a point, -1…1 around the head (+y up). `null` lets go. */
  attend(point: Vec2 | null) {
    if (point) {
      if (!this.target) this.clips.push({ g: "blink", start: this.time });
      this.target = [clamp(point[0], -1.2, 1.2), clamp(point[1], -1.2, 1.2)];
      this.targetSetAt = this.time;
    } else this.target = null;
  }

  step(rawDt: number) {
    const dt = Math.min(Math.max(rawDt, 0), 1 / 20);
    this.time += dt;
    const time = this.time, motion = this.calm ? 0.35 : 1, s = this.s;
    // Keep watching the cursor for a while after it stops, then drift back to idle life.
    if (this.target && time - this.targetSetAt > 8) this.target = null;
    const wander: Vec2 = [(Math.sin(time * 0.31) * 0.6 + Math.sin(time * 0.73 + 1.3) * 0.4) * 0.22 * motion, (Math.sin(time * 0.23 + 0.7) * 0.5 + Math.sin(time * 0.61) * 0.3) * 0.22 * motion];
    let look: Vec2 = this.target ?? wander;

    const gestures = STAGE_GESTURES[this.stage];
    if (!this.asleep && gestures.length && time >= this.nextStageGesture) {
      this.perform(gestures[this.stageIndex++ % gestures.length]);
      this.nextStageGesture = time + rand(3, 4.5);
    }
    this.clips = this.clips.filter((c) => time - c.start <= DURATION[c.g]);
    const { d, hue } = stageHold(this.stage, time);
    const near = s.near.step(this.stage === "idle" && !this.asleep ? this.near : 0, dt, 6);
    if (near > 0.01) {
      const n = newDelta();
      n.eyeScale = 0.12 * near; n.lowerLid = 0.25 * near; n.glow = 0.2 * near; n.lean = 0.04 * near;

      addDelta(d, n);
    }
    for (const c of this.clips) addDelta(d, gestureDelta(c.g, time - c.start));
    if (this.asleep) addDelta(d, gestureDelta("sleep", time - this.sleepStart));
    if (d.look) look = [look[0] + (d.look[0] - look[0]) * d.lookWeight, look[1] + (d.look[1] - look[1]) * d.lookWeight];
    if (!this.asleep && time >= this.nextBlink) { this.clips.push({ g: Math.random() < 0.15 ? "doubleBlink" : "blink", start: time }); this.nextBlink = time + rand(2.2, 5.5); }
    if (time >= this.nextSaccade) { this.saccade = [rand(-0.25, 0.25) * motion, rand(-0.18, 0.18) * motion]; this.nextSaccade = time + rand(0.6, 2.4); }

    const sk = this.target ? 0.3 : 1;
    const eye: Vec2 = [clamp(look[0] * 0.9 + this.saccade[0] * sk, -1, 1), clamp(look[1] * 0.9 + this.saccade[1] * sk, -1, 1)];
    const breath = Math.sin(time * 2 * Math.PI / (this.asleep ? 6 : 4.2)) * motion;
    const p = this.pose;
    p.eye = [s.eyeX.step(eye[0], dt, 18), s.eyeY.step(eye[1], dt, 18)];
    p.yaw = s.yaw.step(look[0] * 34 * deg + d.yaw * motion, dt, 6.5);
    p.pitch = s.pitch.step(look[1] * 20 * deg + d.pitch * motion, dt, 6.5);
    p.roll = s.roll.step(-look[0] * 4 * deg + d.roll * motion + Math.sin(time * 0.5) * 1.2 * deg * motion, dt, 5.5);
    p.lift = s.lift.step(d.lift * motion + breath * 0.006, dt, 9);
    p.lean = s.lean.step(d.lean, dt, 6);
    p.bodyShift = s.body.step(look[0] * 0.022 + d.roll * 0.03, dt, 3);
    p.blinkL = clamp(d.blinkL, 0, 1); p.blinkR = clamp(d.blinkR, 0, 1);
    p.smile = s.smile.step(clamp(d.smile, 0, 1), dt, 12);
    p.squint = s.squint.step(clamp(d.squint, 0, 1), dt, 12);
    p.eyeScale = s.eyeScale.step(clamp(1 + d.eyeScale, 0.6, 1.6), dt, 16);
    p.glow = s.glow.step(clamp(0.75 + d.glow, 0, 1.6), dt, 8);
    p.hue = s.hue.step(hue, dt, 4);
    p.lidTilt = s.lidTilt.step(clamp(d.lidTilt, -1, 1), dt, 12);
    p.lidCut = s.lidCut.step(clamp(d.lidCut, 0, 0.9), dt, 12);
    p.lowerLid = s.lowerLid.step(clamp(d.lowerLid, 0, 0.9), dt, 12);
    p.asym = s.asym.step(clamp(d.asym, -1, 1), dt, 10);
    p.stretch = s.stretch.step(clamp(d.stretch * motion, -0.12, 0.14), dt, 14);
    p.breath = breath;
  }
}

// ---------------------------------------------------------------- framing

const HEAD_Y = -0.19, HEAD_H = 0.42;
/** Head-and-shoulders framing for a small avatar box. */
export function broskiLayout(w: number, h: number) {
  const unit = Math.max(1, Math.min(h / 0.9, w * 1.25)), cx = w / 2, cy = h * 0.47;
  const hx = cx, hy = cy + HEAD_Y * unit;
  return {
    unit, cx, cy, hx, hy,
    lookTarget: (x: number, y: number): Vec2 => [(x - hx) / (0.55 * unit), -(y - hy) / (0.55 * unit)],
    isOnHead: (x: number, y: number) => ((x - hx) / (0.17 * unit)) ** 2 + ((y - hy) / (HEAD_H * 0.55 * unit)) ** 2 <= 1,
  };
}

// ---------------------------------------------------------------- shaders

const COMMON = `#version 300 es
precision highp float;
uniform mat4 uVP, uModel; uniform vec4 uEyes, uLook, uGaze, uBody, uCanvas, uFace; uniform float uH, uHue; uniform vec3 uCam;
// Hue rotation in YIQ, so a stage can recolour Broski without changing brightness.
vec3 hueShift(vec3 c, float a) {
  if (abs(a) < 1e-3) return c;
  mat3 toYIQ = mat3(0.299, 0.596, 0.211, 0.587, -0.274, -0.523, 0.114, -0.322, 0.312);
  mat3 toRGB = mat3(1.0, 1.0, 1.0, 0.956, -0.272, -1.106, 0.621, -0.647, 1.703);
  vec3 yiq = toYIQ * c; float cs = cos(a), sn = sin(a);
  yiq.yz = vec2(yiq.y * cs - yiq.z * sn, yiq.y * sn + yiq.z * cs);
  return clamp(toRGB * yiq, 0.0, 1.0);
}
`;
const BODY_VS = `#version 300 es
void main(){ vec2 p = vec2(float((gl_VertexID<<1)&2), float(gl_VertexID&2)); gl_Position = vec4(p*2.0-1.0,0.0,1.0); }`;
const BODY_FS = COMMON + `
out vec4 o;
float pw(float y, vec2 a, vec2 b, float sA, float sB){ float span=b.x-a.x; float t=clamp((y-a.x)/span,0.0,1.0);
  return mix(a.y,b.y,t*t*(3.0-2.0*t)) + span*t*(1.0-t)*((1.0-t)*sA - t*sB); }
void main(){
  vec2 fc = vec2(gl_FragCoord.x, uH - gl_FragCoord.y);
  vec2 p = (fc - uCanvas.xy) / uCanvas.z;
  float dark=uLook.z, neckX=uBody.x, shift=uBody.y, breath=uBody.z, headY=uBody.w;
  p.y -= breath*0.004*smoothstep(headY,0.15,p.y);
  vec2 neckTop=vec2(neckX,headY), collar=vec2(0.070,0.089), shoulder=vec2(0.193,0.282), outerEdge=vec2(0.310,0.382);
  float width;
  if (p.y < collar.x) width = pw(p.y, vec2(min(headY,collar.x-0.01),0.081), collar, 0.0, 0.20);
  else if (p.y < shoulder.x) width = pw(p.y, collar, shoulder, 0.20, 2.2);
  else width = pw(p.y, shoulder, outerEdge, 2.2, 0.0);
  width *= mix(0.55,1.0,smoothstep(headY,headY+0.085,p.y));
  float bc = mix(neckX,shift,smoothstep(headY,outerEdge.x,p.y));
  float d = max(abs(p.x-bc)-width, headY-p.y);
  float soft = mix(0.002,0.040,smoothstep(0.22,0.46,p.y)) + uCanvas.w;
  float alpha = 1.0 - smoothstep(-soft,soft,d);
  float fadeY = p.y + 0.045*pow(clamp(abs(p.x-bc)/width,0.0,1.0),2.0);
  alpha *= 1.0 - smoothstep(0.275,0.51,fadeY);
  if (alpha <= 0.001) discard;
  float side = abs(p.x-shift);
  float neckness = 1.0 - smoothstep(0.03,0.14,abs(p.x - mix(neckX,shift,smoothstep(neckTop.y,0.2,p.y))));
  vec3 light = vec3(1.00,0.56,0.22);
  light = mix(light, vec3(1.00,0.78,0.25), (1.0-smoothstep(neckTop.y+0.085,neckTop.y+0.205,p.y))*neckness);
  light = mix(light, vec3(0.96,0.50,0.48), smoothstep(0.14,0.28,p.y)*0.6);
  light = mix(light, vec3(0.66,0.52,0.90), smoothstep(0.05,0.22,side)*smoothstep(0.10,0.22,p.y));
  float lower = smoothstep(0.20,0.40,p.y);
  vec3 haze = mix(vec3(0.62,0.68,0.95), vec3(0.72,0.90,0.84), smoothstep(-0.25,0.20,p.x-shift));
  light = mix(light, haze, lower*0.9);
  vec3 dc = vec3(0.05,0.18,0.85);
  float throat = exp(-pow(length((p - vec2(mix(neckX,shift,0.5),0.14))*vec2(1.6,1.0))/0.14, 2.0));
  dc = mix(dc, vec3(0.12,0.34,1.0), (1.0-smoothstep(0.05,0.30,side))*0.8);
  dc = mix(dc, vec3(0.88,0.94,1.0), clamp(throat*(0.85+0.4*uEyes.w),0.0,1.0));
  dc *= mix(1.0,0.35,lower);
  vec3 col = hueShift(mix(light, dc, dark), uHue);
  o = vec4(col*alpha, alpha);
}`;
const HEAD_VS = COMMON + `
layout(location=0) in vec3 aPos; layout(location=1) in vec3 aNormal;
out vec3 vObj, vNormal, vWorld;
void main(){ vec4 w = uModel*vec4(aPos,1.0); gl_Position = uVP*w; vObj=aPos; vNormal=normalize((uModel*vec4(aNormal,0.0)).xyz); vWorld=w.xyz; }`;
const HEAD_FS = COMMON + `
in vec3 vObj, vNormal, vWorld; out vec4 o;
vec3 ramp(float t, vec3 c0, float t0, vec3 c1, float t1){ return mix(c0,c1,smoothstep(t0,t1,t)); }
vec3 headLight(float t){ vec3 c=vec3(1.00,0.86,0.25);
  c=ramp(t,c,-1.00,vec3(1.00,0.58,0.22),-0.55); c=ramp(t,c,-0.55,vec3(0.97,0.38,0.43),-0.05);
  c=ramp(t,c,-0.05,vec3(0.86,0.40,0.60),0.45); c=ramp(t,c,0.45,vec3(0.63,0.53,0.87),1.00); return c; }
vec3 headDark(float t){ vec3 c=vec3(0.86,0.93,1.00);
  c=ramp(t,c,-1.00,vec3(0.36,0.58,1.00),-0.55); c=ramp(t,c,-0.55,vec3(0.16,0.38,1.00),0.10);
  c=ramp(t,c,0.10,vec3(0.10,0.24,0.92),1.00); return c; }
float sdArc(vec2 p, float radius, float th, float ha){ p.x=abs(p.x); vec2 sc=vec2(sin(ha),cos(ha));
  float d = (sc.y*p.x > sc.x*p.y) ? length(p-sc*radius) : abs(length(p)-radius); return d-th; }
// One eye. uFace = (lidTilt, lidCut, lowerLid, asym).
float eyeD(vec2 p, float side, float blink, float smile, float squint, float scale, vec2 off){
  scale *= 1.0 + 0.22*uFace.w*side;
  vec2 q = p - (vec2(0.165*side,-0.060)+off);
  float open = max(1.0-blink,0.0); open *= 1.0-0.45*squint;
  // Upright oval, a little taller than wide; flattens into a bar as it closes.
  vec2 r = vec2(0.060*scale*(1.0+0.30*(1.0-open)), max(0.074*scale*open,0.0075));
  float dE = (length(q/r)-1.0)*min(r.x,r.y);
  // Upper lid: comes down flat, and tilts like a brow (+ inner corner low, − outer low).
  float inner = -side*q.x / max(r.x, 1e-4);
  float lid = r.y*(1.0-1.5*uFace.y) - uFace.x*r.y*0.9*(inner+1.0)*0.6;
  dE = max(dE, q.y - lid);
  // Lower lid pushed up by a grin.
  dE = max(dE, -q.y - r.y*(1.0-1.3*uFace.z));
  float dS = sdArc(q+vec2(0.0,0.035*scale), 0.062*scale, 0.0085, 1.15);
  return mix(dE, dS, smoothstep(0.0,1.0,smile)); }
void main(){
  vec3 n = normalize(vNormal); vec3 v = normalize(uCam - vWorld);
  float facing = clamp(dot(n,v),0.0,1.0), dark = uLook.z;
  float t = clamp((vObj.y+0.03)/0.59,-1.0,1.0), side = vObj.x/0.41;
  vec3 col = hueShift(mix(headLight(t+side*0.06), headDark(t), dark), uHue);
  col += dark*vec3(0.25,0.40,1.0)*pow(1.0-facing,3.0)*0.6;
  vec2 p = vObj.xy; float onFace = smoothstep(0.18,0.32,vObj.z);
  vec2 off = uGaze.xy*vec2(0.030,0.020);
  float de = min(eyeD(p,-1.0,uEyes.x,uEyes.z,uGaze.w,uLook.w,off), eyeD(p,1.0,uEyes.y,uEyes.z,uGaze.w,uLook.w,off));
  float aa = max(fwidth(de),1e-4)*0.9;
  float core = (1.0-smoothstep(-aa,aa,de))*onFace;
  float halo = uEyes.w*exp(-max(de,0.0)/(0.006+uLook.x*0.045))*onFace;
  col = mix(col, mix(vec3(1.0,0.93,0.86),vec3(0.80,0.90,1.0),dark), clamp(halo*0.85,0.0,1.0));
  col = mix(col, vec3(1.0), core);
  float alpha = smoothstep(0.0,0.18,facing);
  o = vec4(col*alpha, alpha);
}`;

function buildHead(rings = 64, segments = 96) {
  const surface = (theta: number, phi: number): number[] => {
    const y = -0.02 + 0.58 * Math.cos(theta), templeY = 0.13, above = y >= templeY;
    const height = above ? (y - templeY) / (0.56 - templeY) : (templeY - y) / (templeY + 0.60);
    const radius = Math.sqrt(Math.max(0, 1 - Math.pow(height, above ? 2 : 1.68)));
    const jaw = ease((y - templeY) / (-0.60 - templeY)), facing = Math.cos(phi);
    const centerZ = -0.045 + 0.19 * jaw, depth = facing >= 0 ? 0.44 - 0.085 * jaw : 0.48 - 0.13 * jaw;
    return [0.410 * radius * Math.sin(phi), y, centerZ + depth * radius * facing];
  };
  const v: number[] = [], eps = 1e-4;
  for (let r = 0; r <= rings; r++) {
    const th = Math.PI * r / rings;
    for (let g = 0; g <= segments; g++) {
      const ph = 2 * Math.PI * g / segments, p = surface(th, ph);
      let n: number[];
      if (r === 0) n = [0, 1, 0];
      else if (r === rings) n = [0, -1, 0];
      else {
        const a = surface(th + eps, ph), b = surface(th - eps, ph), c = surface(th, ph + eps), e = surface(th, ph - eps);
        const dt = [a[0] - b[0], a[1] - b[1], a[2] - b[2]], dp = [c[0] - e[0], c[1] - e[1], c[2] - e[2]];
        n = [dt[1] * dp[2] - dt[2] * dp[1], dt[2] * dp[0] - dt[0] * dp[2], dt[0] * dp[1] - dt[1] * dp[0]];
        const l = Math.hypot(n[0], n[1], n[2]) || 1;
        n = n.map((x) => x / l);
        if (n[0] * p[0] + n[1] * p[1] + n[2] * p[2] < 0) n = n.map((x) => -x);
      }
      v.push(...p, ...n);
    }
  }
  const idx: number[] = [], row = segments + 1;
  for (let r = 0; r < rings; r++) for (let g = 0; g < segments; g++) {
    const a = r * row + g, b = a + row, c = b + 1, d = a + 1;
    if (r !== 0) idx.push(a, b, d);
    if (r !== rings - 1) idx.push(d, b, c);
  }
  return { verts: new Float32Array(v), idx: new Uint16Array(idx) };
}

// Column-major 4x4 helpers.
type M4 = Float32Array;
const mul = (a: M4, b: M4): M4 => { const o = new Float32Array(16); for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) { let s = 0; for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k]; o[c * 4 + r] = s; } return o; };
const ident = (): M4 => { const m = new Float32Array(16); m[0] = m[5] = m[10] = m[15] = 1; return m; };
const trans = (x: number, y: number, z: number) => { const m = ident(); m[12] = x; m[13] = y; m[14] = z; return m; };
const scale3 = (x: number, y: number, z: number) => { const m = ident(); m[0] = x; m[5] = y; m[10] = z; return m; };
const rotX = (a: number) => { const m = ident(), c = Math.cos(a), s = Math.sin(a); m[5] = c; m[6] = s; m[9] = -s; m[10] = c; return m; };
const rotY = (a: number) => { const m = ident(), c = Math.cos(a), s = Math.sin(a); m[0] = c; m[2] = -s; m[8] = s; m[10] = c; return m; };
const rotZ = (a: number) => { const m = ident(), c = Math.cos(a), s = Math.sin(a); m[0] = c; m[1] = s; m[4] = -s; m[5] = c; return m; };
const persp = (fov: number, aspect: number, n: number, f: number) => { const m = new Float32Array(16), ys = 1 / Math.tan(fov / 2); m[0] = ys / aspect; m[5] = ys; m[10] = (f + n) / (n - f); m[11] = -1; m[14] = 2 * f * n / (n - f); return m; };
const xform = (m: M4, v: number[]) => [0, 1, 2, 3].map((r) => m[r] * v[0] + m[4 + r] * v[1] + m[8 + r] * v[2] + m[12 + r] * v[3]);

// ---------------------------------------------------------------- shared renderer

const UNIFORMS = ["uVP", "uModel", "uEyes", "uLook", "uGaze", "uBody", "uCanvas", "uFace", "uH", "uHue", "uCam"] as const;
type Program = { p: WebGLProgram; u: Record<(typeof UNIFORMS)[number], WebGLUniformLocation | null> };

class SharedRenderer {
  readonly canvas = document.createElement("canvas");
  private gl: WebGL2RenderingContext;
  private body: Program;
  private head: Program;
  private headVao: WebGLVertexArrayObject;
  private emptyVao: WebGLVertexArrayObject;
  private indexCount: number;

  constructor() {
    const gl = this.canvas.getContext("webgl2", { antialias: true, alpha: true, premultipliedAlpha: true });
    if (!gl) throw new Error("WebGL2 unavailable");
    this.gl = gl;
    this.body = this.program(BODY_VS, BODY_FS);
    this.head = this.program(HEAD_VS, HEAD_FS);
    const mesh = buildHead();
    this.indexCount = mesh.idx.length;
    this.headVao = gl.createVertexArray()!;
    gl.bindVertexArray(this.headVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ARRAY_BUFFER, mesh.verts, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0);
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer()); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.idx, gl.STATIC_DRAW);
    this.emptyVao = gl.createVertexArray()!;
    gl.bindVertexArray(null);
  }

  get lost() { return this.gl.isContextLost(); }

  private program(vs: string, fs: string): Program {
    const gl = this.gl, p = gl.createProgram()!;
    for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]] as const) {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? "shader");
      gl.attachShader(p, s);
    }
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) ?? "link");
    const u = Object.fromEntries(UNIFORMS.map((n) => [n, gl.getUniformLocation(p, n)])) as Program["u"];
    return { p, u };
  }

  /** Draw one Broski at W×H device pixels and copy it into `target`. */
  draw(pose: Pose, darkness: number, target: CanvasRenderingContext2D, W: number, H: number) {
    const gl = this.gl, c = this.canvas;
    if (c.width < W || c.height < H) { c.width = Math.max(c.width, W); c.height = Math.max(c.height, H); }
    gl.viewport(0, 0, W, H);
    gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    const L = broskiLayout(W, H), dist = 3; // perspective 1500 in the original rig
    const headPx = HEAD_H * L.unit, visible = 1.16 * H / headPx, fov = 2 * Math.atan(visible / 2 / dist);
    const vp = mul(trans(2 * L.hx / W - 1, 1 - 2 * L.hy / H, 0), mul(persp(fov, W / H, 0.1, 50), trans(0, 0, -dist)));
    const pv = [0, -0.42, -0.05];
    // Squash and stretch keep the volume: taller is narrower.
    const sy = 1 + pose.stretch, sxz = 1 / Math.sqrt(Math.max(sy, 0.5));
    const model = mul(trans(0, pose.lift, pose.lean), mul(trans(pv[0], pv[1], pv[2]),
      mul(mul(mul(mul(rotY(pose.yaw), rotX(-pose.pitch)), rotZ(pose.roll)), scale3(sxz, sy, sxz)), trans(-pv[0], -pv[1], -pv[2]))));
    const nc = xform(mul(vp, model), [0, -0.20, 0.02, 1]);
    const neck = [((nc[0] / nc[3] + 1) / 2 * W - L.cx) / L.unit, ((1 - nc[1] / nc[3]) / 2 * H - L.cy) / L.unit];

    const set = ({ u }: Program) => {
      gl.uniformMatrix4fv(u.uVP, false, vp); gl.uniformMatrix4fv(u.uModel, false, model);
      gl.uniform4f(u.uEyes, pose.blinkL, pose.blinkR, pose.smile, pose.glow);
      gl.uniform4f(u.uLook, 0.5, 0, darkness, pose.eyeScale);
      gl.uniform4f(u.uGaze, pose.eye[0], pose.eye[1], 0, pose.squint);
      gl.uniform4f(u.uBody, neck[0], pose.bodyShift, pose.breath, neck[1]);
      gl.uniform4f(u.uCanvas, L.cx, L.cy, L.unit, 1 / L.unit);
      gl.uniform4f(u.uFace, pose.lidTilt, pose.lidCut, pose.lowerLid, pose.asym);
      gl.uniform1f(u.uH, H); gl.uniform1f(u.uHue, pose.hue); gl.uniform3f(u.uCam, 0, 0, dist);
    };
    gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.disable(gl.DEPTH_TEST);
    gl.useProgram(this.body.p); set(this.body); gl.bindVertexArray(this.emptyVao); gl.drawArrays(gl.TRIANGLES, 0, 3);
    // No culling: back faces have facing=0 → alpha 0, and the depth test keeps them behind.
    gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LESS);
    gl.useProgram(this.head.p); set(this.head); gl.bindVertexArray(this.headVao);
    gl.drawElements(gl.TRIANGLES, this.indexCount, gl.UNSIGNED_SHORT, 0);
    // Same task as the draw, so the GL drawing buffer is still intact for the copy.
    target.clearRect(0, 0, W, H);
    target.drawImage(c, 0, c.height - H, W, H, 0, 0, W, H);
  }
}

// ---------------------------------------------------------------- instances

export interface BroskiInstance {
  engine: BroskiEngine;
  canvas: HTMLCanvasElement;
  visible: boolean;
  dark: number;
  darkSpring: Spring;
}

let renderer: SharedRenderer | null | undefined;
const instances = new Set<BroskiInstance>();
let frame = 0, last = 0;

function sharedRenderer(): SharedRenderer | null {
  if (renderer === undefined || renderer?.lost) {
    try { renderer = new SharedRenderer(); } catch { renderer = null; }
  }
  return renderer;
}

/** False when this machine cannot draw Broski (no WebGL2); callers fall back to the orb. */
export function broskiSupported(): boolean { return sharedRenderer() !== null; }

function tick(now: number) {
  const dt = last ? (now - last) / 1000 : 0;
  last = now;
  // An Electron window can remain visible to Chromium underneath a tab.
  // Keep the pose and theme in sync, but skip layout, WebGL and the canvas
  // copy until the pane is incoming or visible (including either split pane).
  const r = pagePresented() ? sharedRenderer() : null;
  for (const it of instances) {
    it.engine.step(dt);
    if (!it.visible) continue;
    const darkness = it.darkSpring.step(it.dark, Math.min(dt, 0.05), 9);
    if (!r) continue;
    const dpr = window.devicePixelRatio || 1;
    const W = Math.max(1, Math.round(it.canvas.clientWidth * dpr)), H = Math.max(1, Math.round(it.canvas.clientHeight * dpr));
    if (it.canvas.width !== W || it.canvas.height !== H) { it.canvas.width = W; it.canvas.height = H; }
    const ctx = it.canvas.getContext("2d");
    if (ctx) r.draw(it.engine.pose, darkness, ctx, W, H);
  }
  frame = instances.size ? requestAnimationFrame(tick) : 0;
  if (!frame) last = 0;
}

export function registerBroski(it: BroskiInstance): () => void {
  // This observer tracks one canvas. A fast scroll can deliver both transitions at once.
  const io = new IntersectionObserver(entries => { it.visible = entries.at(-1)?.isIntersecting === true; });
  io.observe(it.canvas);
  instances.add(it);
  if (!frame) frame = requestAnimationFrame(tick);
  return () => {
    io.disconnect();
    instances.delete(it);
    if (!instances.size && frame) { cancelAnimationFrame(frame); frame = 0; last = 0; }
  };
}

export function newBroskiInstance(canvas: HTMLCanvasElement, dark: boolean): BroskiInstance {
  const d = dark ? 1 : 0;
  return { engine: new BroskiEngine(), canvas, visible: false, dark: d, darkSpring: new Spring(d) };
}
