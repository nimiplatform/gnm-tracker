import type { AvatarPoseInput } from '../avatar/openxrAvatarScene';

type MotionPose = Omit<AvatarPoseInput, 'mirror'>;
type MotionFrame =
  | { pts: number; status: 'tracked'; pose: MotionPose }
  | { pts: number; status: 'untracked' };

export interface MotionTrack {
  frames: MotionFrame[];
  timeBase: { num: number; den: number };
  durationTicks: number;
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function readVector(value: unknown, length: number, name: string): Float32Array {
  if (!Array.isArray(value) || value.length !== length ||
      !value.every(v => Number.isFinite(v) && Number.isFinite(Math.fround(v)))) {
    throw new Error(`Expected ${length} finite numbers in ${name}.`);
  }
  if (name === 'weights' && value.some(v => v < 0 || v > 1)) {
    throw new Error('Expression weights must be between 0 and 1.');
  }
  return new Float32Array(value);
}

export function parseMotion(text: string): MotionTrack {
  const data = JSON.parse(text);
  if (data?.version !== 1) throw new Error('Choose a version 1 motion file.');
  const { timeBase, durationTicks, frames } = data;
  if (!positiveInteger(timeBase?.num) || !positiveInteger(timeBase.den) ||
      !positiveInteger(durationTicks) || !Array.isArray(frames) || !frames.length) {
    throw new Error('This file needs a time base, a duration and at least one frame.');
  }
  const result: MotionFrame[] = [];
  let tracked = false;
  for (const frame of frames) {
    if (!Number.isSafeInteger(frame?.pts) || frame.pts <= (result.at(-1)?.pts ?? -Infinity)) {
      throw new Error('Frame timestamps must be strictly increasing integers.');
    }
    const { pts, status } = frame;
    if (status === 'untracked' && Object.keys(frame).length === 2) {
      result.push({ pts, status });
    } else if (status === 'tracked') {
      tracked = true;
      result.push({
        pts, status,
        pose: {
          openxrWeights: readVector(frame.weights, 68, 'weights'),
          headRotVec: readVector(frame.headRotVec, 3, 'headRotVec'),
          leftEyeRotVec: readVector(frame.leftEyeRotVec, 3, 'leftEyeRotVec'),
          rightEyeRotVec: readVector(frame.rightEyeRotVec, 3, 'rightEyeRotVec'),
          eyeRotationsMeasured: true,
        },
      });
    } else {
      throw new Error(`Check the tracking status and data for frame ${result.length + 1}.`);
    }
  }
  if (!tracked) throw new Error('This file has no tracked frames.');
  if (result.at(-1)!.pts - result[0].pts >= durationTicks) {
    throw new Error('The duration must include the last frame.');
  }
  return { timeBase, durationTicks, frames: result };
}

// The display timestamp belongs to the source. Keep the playhead relative to
// the first frame and never assume equal spacing, including around a gap.
export function frameIndexAt(track: MotionTrack, tick: number): number {
  const { frames } = track;
  let low = 0;
  let high = frames.length;
  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2);
    if (frames[mid].pts - frames[0].pts <= tick) low = mid;
    else high = mid;
  }
  return low;
}

const neutral: MotionPose = {
  openxrWeights: new Float32Array(68),
  headRotVec: new Float32Array(3),
  leftEyeRotVec: new Float32Array(3),
  rightEyeRotVec: new Float32Array(3),
};

function clock(seconds: number): string {
  const centiseconds = Math.round(seconds * 100);
  const minutes = Math.floor(centiseconds / 6000);
  return `${minutes}:${((centiseconds % 6000) / 100).toFixed(2).padStart(5, '0')}`;
}

export class MotionPlayer {
  private readonly play = document.querySelector<HTMLButtonElement>('#btn-motion-play')!;
  private readonly seek = document.querySelector<HTMLInputElement>('#motion-seek')!;
  private readonly time = document.getElementById('motion-time')!;
  private readonly status = document.getElementById('motion-status')!;
  private track: MotionTrack | null = null;
  private video: HTMLVideoElement | null = null;
  private videoStart = 0;
  private raf: number | null = null;
  private tick = 0;
  private index = -1;

  constructor(private readonly show: (pose: MotionPose) => void) {
    this.seek.addEventListener('input', () => {
      this.pause();
      this.seekTo(this.seek.valueAsNumber, true);
    });
    this.play.addEventListener('click', () => {
      if (this.raf !== null) this.pause();
      else this.start();
    });
  }

  get position(): number {
    return this.tick;
  }

  compare(video: HTMLVideoElement, firstFrame: number): void {
    // The motion ends at the last displayed video frame. Media duration can
    // include a longer audio track and cannot identify the original video.
    const { timeBase } = this.track!;
    const seconds = timeBase.num / timeBase.den;
    this.pause();
    this.video = video;
    this.videoStart = firstFrame;
    this.seekVideo(this.tick * seconds);
  }

  private seekVideo(seconds: number): void {
    const video = this.video!;
    const target = this.videoStart + seconds;
    // Chromium initially clamps seeks to the MP4 movie length, then extends
    // its range when it decodes the non-zero source timestamps near the end.
    video.ondurationchange = target > video.duration ? () => {
      if (video.duration >= target) video.ondurationchange = null;
      if (video.currentTime < video.duration) video.currentTime = target;
    } : null;
    video.currentTime = target;
  }

  stopComparing(): void {
    this.pause();
    if (this.video) this.video.ondurationchange = null;
    this.video = null;
  }

  load(track: MotionTrack, name: string, tick = 0): void {
    this.pause();
    this.track = track;
    document.getElementById('motion-name')!.textContent = name;
    this.seek.max = String(track.durationTicks);
    const stops: string[] = [];
    let last = '';
    for (const frame of track.frames) {
      const color = frame.status === 'tracked' ? 'var(--accent)' : 'var(--danger)';
      if (last === color) continue;
      const progress = (frame.pts - track.frames[0].pts) / track.durationTicks * 100;
      if (last) stops.push(`${last} ${progress}%`);
      stops.push(`${color} ${progress}%`);
      last = color;
    }
    this.seek.style.background = stops.length > 1
      ? `linear-gradient(90deg, ${stops.join(', ')})`
      : 'var(--accent)';
    this.seekTo(tick, true);
  }

  private start(): void {
    const { durationTicks, timeBase } = this.track!;
    const start = this.tick === durationTicks ? 0 : this.tick;
    const now = performance.now();
    this.seekTo(start, true);
    this.play.textContent = 'Pause';
    const video = this.video;
    if (video) {
      void video.play().catch(error => {
        if (video !== this.video || error.name === 'AbortError') return;
        this.pause();
        this.status.textContent = 'Video playback failed';
      });
    }
    let lastFrameAt: number | undefined;
    const advance = () => {
      let tick = video
        ? (video.currentTime - this.videoStart) * timeBase.den / timeBase.num
        : start + (performance.now() - now) * timeBase.den / (1000 * timeBase.num);
      if (video?.ended) {
        // The video clock can stop at the final PTS, before its display interval ends.
        lastFrameAt ??= performance.now();
        tick += (performance.now() - lastFrameAt) * timeBase.den / (1000 * timeBase.num);
      }
      this.seekTo(Math.min(Math.max(tick, 0), durationTicks));
      if (this.tick === durationTicks) this.pause();
      else this.raf = requestAnimationFrame(advance);
    };
    this.raf = requestAnimationFrame(advance);
  }

  pause(): void {
    if (this.raf === null) return;
    this.video?.pause();
    cancelAnimationFrame(this.raf);
    this.raf = null;
    this.play.textContent = 'Play';
  }

  manualEdit(): void {
    this.pause();
    this.status.textContent = 'Manual pose';
  }

  clear(): void {
    this.pause();
    this.track = null;
    this.tick = 0;
    this.index = -1;
    this.status.textContent = this.time.textContent = '';
    document.getElementById('motion-name')!.textContent = '';
    this.seek.valueAsNumber = 0;
    this.seek.removeAttribute('aria-valuetext');
    this.seek.removeAttribute('max');
    this.seek.style.background = '';
  }

  refresh(): void {
    if (this.track) this.seekTo(this.tick, true);
  }

  private seekTo(tick: number, force = false): void {
    const track = this.track!;
    const { durationTicks, timeBase, frames } = track;
    this.tick = tick;
    this.seek.valueAsNumber = tick;
    const seconds = timeBase.num / timeBase.den;
    if (force && this.video) this.seekVideo(tick * seconds);
    this.time.textContent = `${clock(tick * seconds)} / ${clock(durationTicks * seconds)}`;
    this.seek.setAttribute('aria-valuetext', this.time.textContent);
    const index = frameIndexAt(track, tick);
    if (index === this.index && !force) return;
    this.index = index;
    const frame = frames[index];
    this.status.textContent = frame.status === 'tracked'
      ? `Frame ${index + 1} / ${frames.length}`
      : 'Untracked · neutral';
    this.show(frame.status === 'tracked' ? frame.pose : neutral);
  }
}
