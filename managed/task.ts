import type { NimiAppScope } from '@nimiplatform/app-shell';
import { extractNimiErrorFields } from '@nimiplatform/sdk';
import {
  isNimiStorageAlreadyExistsError, isNimiStorageNotFoundError,
  type NimiLocalAppScenarioArtifact, type NimiLocalAppScenarioJob,
} from '@nimiplatform/sdk/app';
import { readFile, type LocalFile } from './projects';
import { parseMotion, type MotionTrack } from '../src/ui/motionPlayer';

export type TaskKind = 'head' | 'motion';
type Progress = (message: string, canCancel: boolean) => void;

function finished(job: NimiLocalAppScenarioJob): boolean {
  return ['completed', 'failed', 'timeout', 'canceled'].includes(job.status);
}

// Events provide prompt progress. Get is authoritative, including after a
// dropped event stream and when the submission response was already terminal.
async function observe(scope: NimiAppScope, initial: NimiLocalAppScenarioJob, cancel: AbortSignal, report: Progress) {
  const jobs = scope.client.ai.scenarioJobs;
  const { jobId } = initial;
  if (finished(initial)) return (await jobs.get(jobId)).job;
  const subscription = cancel.aborted ? null : jobs.subscribe(jobId).catch(() => null);
  let wake: (() => void) | undefined;
  let stopping = false;
  const progress = (job: NimiLocalAppScenarioJob) => {
    if (scope.signal.aborted || cancel.aborted || finished(job)) return;
    if (job.status !== 'running') {
      report('Waiting for the local model…', true);
      return;
    }
    const action = job.scenarioType === 'vision-face-track' ? 'Tracking video' : 'Building your head';
    report(`${action} on this PC…`, true);
  };
  async function follow() {
    const events = await subscription;
    if (!events || scope.signal.aborted) return;
    for await (const { job } of events) {
      if (finished(job)) {
        wake?.();
        return;
      }
      progress(job);
    }
  }
  void follow().catch(() => wake?.());
  try {
    for (;;) {
      scope.signal.throwIfAborted();
      if (cancel.aborted && !stopping) {
        stopping = true;
        await jobs.cancel(jobId, 'Canceled by user');
      }
      const { job } = await jobs.get(jobId);
      scope.signal.throwIfAborted();
      if (finished(job)) return job;
      progress(job);
      if (cancel.aborted && !stopping) continue;
      await new Promise<void>(resolve => {
        const timer = setTimeout(done, 2000);
        function done() {
          clearTimeout(timer);
          scope.signal.removeEventListener('abort', done);
          cancel.removeEventListener('abort', done);
          wake = undefined;
          resolve();
        }
        wake = done;
        scope.signal.addEventListener('abort', done);
        cancel.addEventListener('abort', done);
      });
    }
  } finally {
    void subscription?.then(events => events?.cancel()).catch(() => {});
  }
}

function photoMime(file: File): 'image/jpeg' | 'image/png' {
  if (file.type !== 'image/jpeg' && file.type !== 'image/png') throw new Error('Choose a JPEG or PNG portrait.');
  if (!file.size || file.size > 32 * 1024 * 1024) throw new Error('Choose a photo up to 32 MiB.');
  return file.type;
}

async function videoMime(file: File): Promise<'video/mp4'> {
  if (file.type !== 'video/mp4') throw new Error('Choose an MP4 video.');
  if (!file.size || file.size > 256 * 1024 * 1024) throw new Error('Choose a video up to 256 MiB.');
  // Runtime checks stream count, codec, total decoded pixels and frame count.
  // Do not infer the number of frames from a duration or average frame rate.
  const video = document.createElement('video');
  video.preload = 'metadata';
  try {
    await new Promise<void>((resolve, reject) => {
      video.onloadedmetadata = () => resolve();
      video.onerror = () => reject(new Error('Choose a playable H.264 MP4.'));
      video.src = URL.createObjectURL(file);
    });
    const { videoWidth: width, videoHeight: height } = video;
    const longer = Math.max(width, height);
    if (!width || !height || longer > 1920 || width * height > 1920 * 1080 || longer > 4 * Math.min(width, height)) {
      throw new Error('Use a video up to 2,073,600 pixels per frame, with a long side of at most 1,920 pixels and an aspect ratio up to 4:1.');
    }
    return 'video/mp4';
  } finally {
    URL.revokeObjectURL(video.src);
    video.removeAttribute('src');
    video.load();
  }
}

export type TaskResult =
  | { kind: 'head'; asset: LocalFile }
  | { kind: 'motion'; asset: LocalFile; track: MotionTrack; summary: NonNullable<NimiLocalAppScenarioJob['faceTrackSummary']> };

function uncertainReply(error: unknown): boolean {
  const { reasonCode, diagnostic, interruption } = extractNimiErrorFields(error);
  if (interruption) return interruption.resubmitDisposition === 'outcome-uncertain';
  if (diagnostic) return diagnostic.layer === 'transport' || diagnostic.layer === 'wire_decode';
  // An unclassified lost response or a failure to read it can follow admission.
  return !reasonCode || [
    'runtime-service-unavailable', 'runtime-service-error-unclassified', 'runtime-service-untrusted',
    'runtime-restarted', 'canceled', 'RUNTIME_UNAVAILABLE', 'OPERATION_TIMEOUT',
    'SDK_LOCAL_APP_PROJECTION_INVALID', 'AI_OUTPUT_INVALID',
  ].includes(reasonCode);
}

export class StudioTask {
  private submitted = false;
  private previewPending = false;

  constructor(readonly kind: TaskKind, private readonly id: string = crypto.randomUUID()) {}

  // Only this window can resume an interrupted preview. The action ID
  // locates the job, whose ownership Runtime checks on every lookup.
  get reloadKey(): string {
    return this.kind + '/' + this.id + (this.previewPending ? '/preview' : '');
  }

  static fromReload(value: string): StudioTask | null {
    const match = /^(head|motion)\/([a-f0-9-]{36})(\/preview)?$/.exec(value);
    if (!match) return null;
    const action = new StudioTask(match[1] as TaskKind, match[2]);
    action.submitted = true;
    action.previewPending = Boolean(match[3]);
    return action;
  }

  get canRecover(): boolean {
    return this.submitted;
  }

  private get extension() {
    return this.kind === 'motion' ? '.json' : '.glb';
  }

  private get previewPath() {
    return `previews/${this.id}${this.extension}`;
  }

  private async matchingPreview(scope: NimiAppScope, primary: NimiLocalAppScenarioArtifact) {
    scope.signal.throwIfAborted();
    const record = await scope.client.storage.assets.stat(this.previewPath).catch(error => {
      if (isNimiStorageNotFoundError(error)) return null;
      throw error;
    });
    return record?.relativePath === this.previewPath && record.sizeBytes === primary.sizeBytes
      && record.sha256 === `sha256:${primary.sha256}` ? record : null;
  }

  async discardPreview(scope: NimiAppScope) {
    if (!this.previewPending) return;
    // The connection may now belong to a different account. Have Runtime
    // authorize the original submission before touching the private preview.
    scope.signal.throwIfAborted();
    const { job } = await scope.client.ai.scenarioJobs.lookupSubmission(this.id);
    if (job.status !== 'completed' || job.scenarioType !== (this.kind === 'motion' ? 'vision-face-track' : 'vision-head-reconstruct')) return;
    if (!await this.matchingPreview(scope, job.artifacts[0])) return;
    scope.signal.throwIfAborted();
    await scope.client.storage.assets.remove(this.previewPath);
    this.previewPending = false;
  }

  // Previews have no project references. Reuse an existing path only after
  // this request lost an earlier receipt and the exact output matches.
  private async preview(scope: NimiAppScope, primary: NimiLocalAppScenarioArtifact, title: string): Promise<LocalFile> {
    const { assets } = scope.client.storage;
    const relativePath = this.previewPath;
    const resuming = this.previewPending;
    this.previewPending = true;
    const saved = await assets.adoptArtifact({ artifactId: primary.artifactId, relativePath }).catch(async error => {
      if (isNimiStorageAlreadyExistsError(error) ? !resuming : !uncertainReply(error)) {
        this.previewPending = false;
        throw error;
      }
      const record = await this.matchingPreview(scope, primary);
      if (!record) throw error;
      return record;
    });
    try {
      const { file } = await readFile(scope, { path: saved.relativePath, name: title + this.extension });
      return { file };
    } finally {
      if (!scope.signal.aborted) {
        await assets.remove(saved.relativePath);
        this.previewPending = false;
      }
    }
  }

  private async submit(scope: NimiAppScope, artifactId: string, report: Progress) {
    const jobs = scope.client.ai.scenarioJobs;
    const motion = this.kind === 'motion';
    this.submitted = true;
    report(motion ? 'Starting tracking…' : 'Starting reconstruction…', true);
    try {
      return await jobs.submit({
        type: motion ? 'vision-face-track' : 'vision-head-reconstruct',
        inputs: [{ role: 'source', mediaKind: motion ? 'video' : 'image', ref: { artifactId } }],
      }, { selection: { slotId: this.kind }, clientSubmissionId: this.id });
    } catch (error) {
      if (!uncertainReply(error)) {
        this.submitted = false;
        throw error;
      }
      scope.signal.throwIfAborted();
      report('Checking the submission…', false);
      return jobs.lookupSubmission(this.id).catch(() => { throw error; });
    }
  }

  async run(scope: NimiAppScope, cancel: AbortSignal, report: Progress, source?: File): Promise<TaskResult> {
    const { client, signal } = scope;
    signal.throwIfAborted();
    const jobs = client.ai.scenarioJobs;
    const motion = this.kind === 'motion';
    let job: NimiLocalAppScenarioJob;
    if (source) {
      report(motion ? 'Reading video…' : 'Reading portrait…', true);
      const mimeType = motion ? await videoMime(source) : photoMime(source);
      const uploadSignal = AbortSignal.any([signal, cancel]);
      uploadSignal.throwIfAborted();
      report(motion ? 'Preparing video on this PC…' : 'Preparing portrait on this PC…', true);
      const { artifactId } = await client.ai.artifacts.uploadStream({
        body: source, mimeType, signal: uploadSignal,
      });
      uploadSignal.throwIfAborted();
      ({ job } = await this.submit(scope, artifactId, report));
    } else {
      // Runtime authorizes the current account and registered App subject
      // before resolving this action ID. Never replay a lost submission.
      report('Checking the submission…', false);
      ({ job } = await jobs.lookupSubmission(this.id));
    }
    signal.throwIfAborted();
    const result = await observe(scope, job, cancel, report);
    signal.throwIfAborted();
    if (result.status !== 'completed') {
      this.submitted = false;
      if (result.status === 'canceled') throw new DOMException('Canceled.', 'AbortError');
      if (result.reasonCode === 'ai-face-target-missing') throw new Error('No face found. Choose a clearer view of the face.');
      if (result.reasonCode === 'ai-face-target-ambiguous') throw new Error('Choose a source showing only one person.');
      throw new Error(result.reasonDetail || result.reasonCode || 'The task did not finish.');
    }
    if (cancel.aborted) {
      this.submitted = false;
      throw new Error('The task finished before it could be canceled. The result was not applied.');
    }
    report(motion ? 'Loading motion…' : 'Loading your head…', false);
    const [primary] = result.artifacts;
    signal.throwIfAborted();
    const title = source?.name.replace(/\.[^.]+$/, '') ?? (motion ? 'Recovered motion' : 'Recovered head');
    const asset = await this.preview(scope, primary, title);
    signal.throwIfAborted();
    if (!motion) return { kind: 'head', asset };
    const text = await asset.file.text();
    signal.throwIfAborted();
    try {
      return { kind: 'motion', asset, track: parseMotion(text), summary: result.faceTrackSummary! };
    } catch (error) {
      this.submitted = false;
      throw error;
    }
  }
}
