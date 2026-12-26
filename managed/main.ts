import { requireNimiRuntime, waitForNimiShell, type NimiAppScope } from '@nimiplatform/app-shell';
import { OpenXRAvatarScene } from '../src/avatar/openxrAvatarScene';
import { OpenXRRigControls } from '../src/ui/rigControls';
import { MotionPlayer, parseMotion, type MotionTrack } from '../src/ui/motionPlayer';
import { StudioTask, type TaskKind, type TaskResult } from './task';
import { listProjects, openProject, saveProject, type Avatar, type LocalFile, type OpenMode } from './projects';
import icon from '../assets/app-icon.png';
import bloop from '../public/avatars/avatar1.glb?url';
import ribbit from '../public/avatars/avatar2.glb?url';
import mochi from '../public/avatars/avatar3.glb?url';
import zorp from '../public/avatars/avatar4.glb?url';
import santa from '../public/avatars/santa-cartoon.glb?url';
import realSanta from '../public/avatars/santa.glb?url';
import '../src/styles/main.css';
import './studio.css';

const builtins: Avatar[] = [
  { name: 'Bloop', url: bloop }, { name: 'Ribbit', url: ribbit },
  { name: 'Mochi', url: mochi }, { name: 'Zorp', url: zorp },
  { name: 'Santa', url: santa }, { name: 'Real Santa', url: realSanta },
];
const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const stage = document.querySelector('.stage-container')!;
const choices = document.querySelector('.dock-avatars')!;
const drawer = byId('rig');
const scene = new OpenXRAvatarScene(byId('avatar-canvas'));
const mirrorButton = byId('btn-motion-mirror');
const reference = byId<HTMLVideoElement>('reference');
let referenceLoad: AbortController | null = null;
const taskBox = byId('task');
const cancel = byId<HTMLButtonElement>('cancel-task');
const resume = byId<HTMLButtonElement>('resume-task');
const applyResult = byId<HTMLButtonElement>('apply-result');
const forget = byId<HTMLButtonElement>('forget-task');
const newHead = byId<HTMLButtonElement>('new-head');
const trackVideo = byId<HTMLButtonElement>('track-video');
let task: StudioTask | null = null;
let active = builtins[0];
let motion: LocalFile | null = null;
let manual = true;
let mirror = false;
let noticeTimeout: number;

// Start a new edit before asynchronous reads or avatar loading. A pending
// result can still be used explicitly, even after its original edit ends.
let workspace = new AbortController();
function changeWorkspace() {
  workspace.abort();
  workspace = new AbortController();
  return workspace.signal;
}

function notice(text: string) {
  byId('error').hidden = true;
  byId('notice').textContent = text;
  byId('notice').hidden = !text;
  clearTimeout(noticeTimeout);
  noticeTimeout = window.setTimeout(() => { byId('notice').hidden = true; }, 3500);
}

function fail(error: unknown) {
  if (error instanceof DOMException && error.name === 'AbortError') return;
  byId('notice').hidden = true;
  byId('error').textContent = error instanceof Error ? error.message : 'The operation could not be completed.';
  byId('error').hidden = false;
}

const rig = new OpenXRRigControls(() => {
  changeWorkspace();
  manual = true;
  if (motion) player.manualEdit();
  apply();
});
const player = new MotionPlayer(pose => {
  manual = false;
  rig.syncFromTracking({ weights: pose.openxrWeights, headRotVec: pose.headRotVec,
    leftEyeRotVec: pose.leftEyeRotVec, rightEyeRotVec: pose.rightEyeRotVec,
    eyeRotationsMeasured: pose.eyeRotationsMeasured });
  if (!drawer.inert) rig.refreshUi();
  apply();
});

function apply() {
  const { weights, headRotVec, leftEyeRotVec, rightEyeRotVec } = rig.state;
  scene.setPose({ openxrWeights: weights, headRotVec, leftEyeRotVec, rightEyeRotVec,
    mirror, eyeRotationsMeasured: rig.state.eyeRotationsMeasured }, true);
}

function setMirror(value: boolean) {
  mirror = value;
  mirrorButton.setAttribute('aria-pressed', String(value));
  reference.classList.toggle('mirrored', value);
  apply();
}

function showRig(open: boolean) {
  drawer.inert = !open;
  drawer.classList.toggle('open', open);
  byId('app').classList.toggle('drawer-open', open);
  byId('pose').setAttribute('aria-expanded', String(open));
  byId(open ? 'close-rig' : 'pose').focus({ preventScroll: true });
  if (open) rig.refreshUi();
}

function removeVideo() {
  referenceLoad?.abort();
  referenceLoad = null;
  player.stopComparing();
  if (reference.src) {
    URL.revokeObjectURL(reference.src);
    reference.removeAttribute('src');
    reference.load();
  }
  stage.classList.remove('comparing');
  byId('comparison').hidden = true;
}

async function compareVideo(file: File) {
  removeVideo();
  referenceLoad = new AbortController();
  const { signal } = referenceLoad;
  byId('comparison').hidden = false;
  stage.classList.add('comparing');
  try {
    // A browser can preserve a non-zero PTS or normalize the presentation
    // timeline. Use the actual first displayed frame in its own media clock.
    const firstFrame = await new Promise<number>((resolve, reject) => {
      const request = reference.requestVideoFrameCallback((_, frame) => resolve(frame.mediaTime));
      signal.addEventListener('abort', () => {
        reference.cancelVideoFrameCallback(request);
        reject(signal.reason);
      }, { once: true });
      reference.addEventListener('error', () => reject(new Error('Choose the original playable MP4.')),
        { signal, once: true });
      reference.src = URL.createObjectURL(file);
    });
    signal.throwIfAborted();
    player.compare(reference, firstFrame);
  } catch (error) {
    if (signal.aborted) return;
    removeVideo();
    throw error;
  }
}

function loadMotion(source: LocalFile, track: MotionTrack, tick = 0) {
  removeVideo();
  motion = source;
  stage.classList.add('motion-active');
  player.load(track, source.file.name, tick);
}

function closeMotion() {
  removeVideo();
  motion = null;
  stage.classList.remove('motion-active');
  player.clear();
  rig.resetAll();
}

function avatarChip(avatar: Avatar) {
  const chip = Object.assign(document.createElement('button'), { avatar });
  chip.className = 'avatar-chip';
  if ('asset' in avatar) chip.classList.add('custom-avatar');
  chip.textContent = chip.title = avatar.name;
  chip.onclick = () => { void selectAvatar(avatar, changeWorkspace()).catch(fail); };
  return chip;
}

function existingChip(choice: Avatar) {
  return Array.from(choices.querySelectorAll<ReturnType<typeof avatarChip>>('.avatar-chip')).find(({ avatar }) =>
    avatar === choice || ('asset' in choice && choice.asset.path && 'asset' in avatar && choice.asset.path === avatar.asset.path));
}

async function selectAvatar(avatar: Avatar, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const chip = existingChip(avatar) ?? avatarChip(avatar);
  const custom = 'asset' in avatar;
  const url = custom ? URL.createObjectURL(avatar.asset.file) : avatar.url;
  try {
    const { superseded } = await scene.loadAvatar(url, { selfContained: custom, signal });
    if (superseded) return false;
    active = avatar;
    byId('error').hidden = true;
    choices.querySelector('.active')?.classList.remove('active');
    if (!chip.isConnected) choices.append(chip);
    chip.classList.add('active');
    chip.scrollIntoView({ block: 'nearest', inline: 'center' });
    return true;
  } finally {
    if (custom) URL.revokeObjectURL(url);
  }
}

function chooseFile(button: string, input: string, open: (file: File, signal: AbortSignal) => Promise<unknown>) {
  const field = byId<HTMLInputElement>(input);
  byId(button).onclick = () => field.click();
  field.onchange = () => {
    const file = field.files?.[0];
    field.value = '';
    if (file) void open(file, changeWorkspace()).catch(fail);
  };
}

function progress(message: string, canCancel: boolean) {
  byId('task-status').textContent = message;
  cancel.hidden = !canCancel;
}

function clearTask() {
  task = null;
  taskBox.hidden = true;
  newHead.disabled = trackVideo.disabled = false;
  cancel.onclick = null;
  applyResult.hidden = true;
  applyResult.onclick = null;
}

function offerRecovery(request: StudioTask) {
  task = request;
  taskBox.hidden = false;
  newHead.disabled = trackVideo.disabled = true;
  cancel.onclick = null;
  resume.hidden = forget.hidden = false;
  forget.textContent = 'Forget request';
  progress('Check the result or forget this request. Forgetting does not stop work on your PC.', false);
}

async function presentResult(scope: NimiAppScope, result: TaskResult, file?: File, origin?: AbortSignal) {
  const { asset } = result;
  if (origin && !origin.aborted) {
    if (result.kind === 'motion') {
      loadMotion(asset, result.track);
      clearTask();
      const { frameCount, trackedCount, durationMs } = result.summary;
      notice(`Tracked ${trackedCount} of ${frameCount} frames · ${(durationMs / 1000).toFixed(2)} s`);
      if (file) await compareVideo(file);
      return;
    }
    const signal = AbortSignal.any([scope.signal, origin]);
    if (await selectAvatar({ name: asset.file.name, asset }, signal)) {
      clearTask();
      notice('Head ready. Save a project to return to this character.');
      return;
    }
  }
  if (scope.signal.aborted) return;
  const motion = result.kind === 'motion';
  progress(motion ? 'Motion ready. Replace your current pose and motion?' : 'Head ready. Replace your current character?', false);
  forget.textContent = 'Discard';
  applyResult.textContent = motion ? 'Apply motion' : 'Apply head';
  applyResult.hidden = forget.hidden = false;
  applyResult.onclick = () => {
    applyResult.hidden = forget.hidden = true;
    void presentResult(scope, result, file, changeWorkspace()).catch(error => {
      if (scope.signal.aborted) return;
      clearTask();
      fail(error);
    });
  };
}

async function runTask(scope: NimiAppScope, request: StudioTask, file?: File) {
  scope.signal.throwIfAborted();
  const origin = file ? workspace.signal : undefined;
  notice('');
  task = request;
  newHead.disabled = trackVideo.disabled = true;
  taskBox.hidden = false;
  resume.hidden = forget.hidden = true;
  const stop = new AbortController();
  cancel.onclick = () => {
    progress('Canceling…', false);
    stop.abort();
  };
  let result: TaskResult | undefined;
  try {
    result = await request.run(scope, stop.signal, progress, file);
    scope.signal.throwIfAborted();
    cancel.onclick = null;
    await presentResult(scope, result, file, origin);
  } catch (error) {
    if (scope.signal.aborted) return;
    if (stop.signal.aborted && error instanceof DOMException && error.name === 'AbortError') notice('Canceled.');
    else fail(error);
    if (task === request) {
      // A local GLB that failed to load won't change on another job lookup.
      if (!result && request.canRecover) offerRecovery(request);
      else clearTask();
    }
  }
}

function ask(dialog: HTMLDialogElement, confirm: string, scope: NimiAppScope, submit: () => Promise<void>) {
  dialog.returnValue = '';
  dialog.onclose = () => {
    dialog.onclose = null;
    if (dialog.returnValue === confirm && !scope.signal.aborted) void submit().catch(fail);
    dialog.querySelector('form')?.reset();
  };
  dialog.showModal();
}

async function startTask(kind: TaskKind) {
  const feature = kind === 'head' ? 'Create a head' : 'Track video';
  const gate = await requireNimiRuntime({ action: 'ai', feature, slotId: kind });
  if (!gate.ok) return;
  ask(byId(`${kind}-dialog`), 'create', gate.scope, async () => {
    const file = byId<HTMLInputElement>(kind === 'head' ? 'photo' : 'video').files![0];
    await runTask(gate.scope, new StudioTask(kind), file);
  });
}

async function checkTask() {
  const pending = task;
  const gate = await requireNimiRuntime({ action: 'ai', feature: 'Check result' });
  if (gate.ok && pending && task === pending) await runTask(gate.scope, pending);
}

async function save() {
  const gate = await requireNimiRuntime({ action: 'storage', feature: 'Save project' });
  if (!gate.ok) return;
  changeWorkspace();
  player.pause();
  const title = byId<HTMLInputElement>('project-name');
  const suggestion = active.name.replace(/\.glb$/i, '') +
    (motion ? ' · ' + motion.file.name.replace(/\.json$/i, '') : '');
  // maxLength counts UTF-16 units. Drop a high surrogate split at the limit.
  title.value = suggestion.slice(0, title.maxLength).replace(/[\ud800-\udbff]$/u, '');
  const button = byId<HTMLButtonElement>('save');
  ask(byId('save-dialog'), 'save', gate.scope, async () => {
    button.disabled = true;
    try {
      const name = title.value.trim();
      await saveProject(gate.scope, name, active, motion, motion ? player.position : 0, mirror, manual ? rig.state : null);
      if (!gate.scope.signal.aborted) notice(`Saved “${name}” on this PC.`);
    } finally {
      button.disabled = false;
    }
  });
}

async function projects() {
  const origin = workspace.signal;
  const gate = await requireNimiRuntime({ action: 'storage', feature: 'Open a project' });
  if (!gate.ok || origin.aborted) return;
  const { scope } = gate;
  const list = await listProjects(scope);
  scope.signal.throwIfAborted();
  origin.throwIfAborted();
  player.pause();
  const dialog = byId<HTMLDialogElement>('open-dialog');
  const container = byId('project-list');
  byId('open-hint').textContent = list.length
    ? 'Open a title to replace the whole project. “Use character” keeps your performance. “Use motion” keeps your character and loads the saved playhead and mirror setting.'
    : 'Save your first project to return to it here.';
  container.replaceChildren();
  for (const entry of list) {
    const row = document.createElement('div');
    row.className = 'project-row';
    const item = document.createElement('button');
    item.className = 'action-btn project-open';
    item.setAttribute('aria-label', `Open project ${entry.title}`);
    const time = document.createElement('time');
    time.textContent = new Date(entry.saved).toLocaleString();
    item.append(entry.title, time);
    const use = document.createElement('button');
    use.className = 'action-btn';
    use.textContent = 'Use character';
    use.setAttribute('aria-label', `Use character from ${entry.title}`);
    const useMotion = document.createElement('button');
    useMotion.className = 'action-btn';
    useMotion.textContent = 'Use motion';
    useMotion.setAttribute('aria-label', `Use motion from ${entry.title}`);
    const choose = (mode: OpenMode) => {
      dialog.close();
      const signal = AbortSignal.any([scope.signal, changeWorkspace()]);
      void openProject(scope, entry, builtins, mode).then(async opened => {
        signal.throwIfAborted();
        if (opened.mode === 'motion') {
          loadMotion(opened.source, opened.track, opened.tick);
          setMirror(opened.mirror);
          notice(`Using motion from “${entry.title}”.`);
          return;
        }
        if (!(await selectAvatar(opened.choice, signal))) return;
        if (opened.mode === 'character') return;
        const { source, track, tick, mirror, state } = opened;
        if (source && track) loadMotion(source, track, tick);
        else closeMotion();
        if (state) {
          manual = true;
          rig.syncFromTracking(state);
          rig.refreshUi();
          if (motion) player.manualEdit();
        }
        setMirror(mirror);
        notice(`Opened “${entry.title}”.`);
      }).catch(fail);
    };
    item.onclick = () => choose('project');
    use.onclick = () => choose('character');
    useMotion.onclick = () => choose('motion');
    row.append(item, use, useMotion);
    container.append(row);
  }
  dialog.onclose = () => container.replaceChildren();
  dialog.showModal();
}

function clearPrivateWork() {
  changeWorkspace();
  clearTask();
  document.querySelectorAll('dialog[open]').forEach(dialog => (dialog as HTMLDialogElement).close());
  choices.querySelectorAll('.custom-avatar').forEach(chip => chip.remove());
  notice('');
  byId('error').textContent = '';
  scene.clearAvatar();
  closeMotion();
  setMirror(false);
  active = builtins[0];
  void selectAvatar(active).catch(fail);
}

async function main() {
  byId<HTMLImageElement>('brand-icon').src = icon;
  byId<HTMLLinkElement>('favicon').href = icon;
  await scene.init();
  new ResizeObserver(scene.resize).observe(byId('viewport'));
  new ResizeObserver(() => {
    choices.querySelector('.active')?.scrollIntoView({ block: 'nearest', inline: 'center' });
  }).observe(choices);
  builtins.forEach(avatar => choices.append(avatarChip(avatar)));
  void selectAvatar(active).catch(fail);
  byId('pose').onclick = () => showRig(drawer.inert);
  byId('close-rig').onclick = () => showRig(false);
  mirrorButton.onclick = () => { changeWorkspace(); setMirror(!mirror); };
  byId('close-motion').onclick = () => { changeWorkspace(); closeMotion(); };
  byId('remove-video').onclick = () => { changeWorkspace(); removeVideo(); };
  byId('motion-seek').addEventListener('input', changeWorkspace);
  byId('btn-motion-play').addEventListener('click', changeWorkspace);
  chooseFile('compare', 'compare-input', compareVideo);
  chooseFile('add-avatar', 'avatar-input', (file, signal) => selectAvatar({ name: file.name, asset: { file } }, signal));
  chooseFile('open-motion', 'motion-input', async (file, signal) => {
    const track = parseMotion(await file.text());
    signal.throwIfAborted();
    loadMotion({ file }, track);
  });
  newHead.onclick = () => { void startTask('head').catch(fail); };
  trackVideo.onclick = () => { void startTask('motion').catch(fail); };
  resume.onclick = () => { void checkTask().catch(fail); };
  forget.onclick = () => {
    if (shell.scope) void task?.discardPreview(shell.scope).catch(fail);
    clearTask();
    notice(resume.hidden ? 'Result discarded.' : 'Request forgotten. Any work on your PC continues.');
  };
  byId('save').onclick = () => { void save().catch(fail); };
  const picker = byId<HTMLButtonElement>('projects');
  picker.onclick = () => {
    if (picker.disabled) return;
    picker.disabled = true;
    void projects().catch(fail).finally(() => { picker.disabled = false; });
  };
  const shell = await waitForNimiShell();
  // A reload replaces the connection and the renderer. Transfer only the
  // current action and preview state, never the grant, source file or project.
  const actionKey = 'gnm-tracker.pending-action';
  const pending = window.sessionStorage.getItem(actionKey);
  if (pending) {
    window.sessionStorage.removeItem(actionKey);
    const request = StudioTask.fromReload(pending);
    if (request && !shell.snapshot.revoked && shell.snapshot.identity.status !== 'signed-out') offerRecovery(request);
  }
  window.addEventListener('pagehide', () => {
    if (task?.canRecover) window.sessionStorage.setItem(actionKey, task.reloadKey);
  });
  shell.addEventListener('nimi:scope-change', ({ detail }) => {
    if (detail.reason === 'revoked' || detail.reason === 'signed-out') {
      clearPrivateWork();
    } else if (detail.reason === 'session-changed') {
      const pending = task;
      clearPrivateWork();
      if (pending?.canRecover) offerRecovery(pending);
    } else if (!detail.scope) {
      const pending = task;
      clearTask();
      if (detail.retained && pending?.canRecover) offerRecovery(pending);
      document.querySelectorAll<HTMLDialogElement>('dialog[open]').forEach(dialog => dialog.close());
    }
  });
  // Signing out or revoking while offline may leave the scope null throughout.
  shell.addEventListener('nimi:state-change', ({ detail: { snapshot } }) => {
    if (task && (snapshot.revoked || snapshot.identity.status === 'signed-out')) clearPrivateWork();
  });
}

void main().catch(fail);
