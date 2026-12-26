import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'vite';
import { createHash } from 'node:crypto';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';

const vite = await createServer({
  configFile: false,
  server: { middlewareMode: true, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true },
});
const { listProjects, openProject, saveProject } = await vite.ssrLoadModule('/managed/projects.ts');
const { StudioTask } = await vite.ssrLoadModule('/managed/task.ts');
const { OpenXRAvatarDriver } = await vite.ssrLoadModule('/src/lib/openxrAvatarDriver.ts');
await vite.close();

const builtin = { name: 'Bloop', url: 'avatar1.glb' };
const bloop = await readFile('public/avatars/avatar1.glb');
const glb = await readFile('public/avatars/avatar2.glb');
const avatar = () => ({ name: 'Ribbit.glb', asset: { file: new File([glb], 'Ribbit.glb') } });
const tracked = {
  pts: 701, status: 'tracked', weights: Array(68).fill(0),
  headRotVec: [0.1, 0.4, -0.2], leftEyeRotVec: [0, 0, 0], rightEyeRotVec: [0.1, -0.2, 0.05],
};
tracked.weights[16] = 0.6;
const clip = {
  version: 1, timeBase: { num: 1, den: 90 }, durationTicks: 18,
  frames: [tracked, { pts: 704, status: 'untracked' }, { ...tracked, pts: 715 }],
};
const motion = () => ({ file: new File([JSON.stringify(clip)], 'take.json') });
const error = reasonCode => Object.assign(new Error(reasonCode), { reasonCode });

// Exercise the real project and task implementations. Only the storage
// transport and the local Job service are replaced for fault injection.
function memoryStore() {
  const files = new Map();
  const reads = [];
  const removed = [];
  const assets = {
    async write({ relativePath, mediaType, body }) {
      if (files.has(relativePath)) throw error('APP_STORAGE_ENTRY_ALREADY_EXISTS');
      const sha256 = 'sha256:' + createHash('sha256').update(await body.bytes()).digest('hex');
      const asset = { relativePath, createdAt: new Date().toISOString(), mediaType, sizeBytes: body.size, sha256 };
      files.set(relativePath, { asset, body });
      return asset;
    },
    async read({ relativePath }) {
      reads.push(relativePath);
      const { asset, body } = files.get(relativePath) ?? {};
      if (!asset) throw error('APP_STORAGE_ENTRY_NOT_FOUND');
      return { asset, body: body.stream() };
    },
    async stat(path) {
      if (!files.has(path)) throw error('APP_STORAGE_ENTRY_NOT_FOUND');
      return files.get(path).asset;
    },
    async remove(path) {
      removed.push(path);
      return { removed: files.delete(path) };
    },
    async list({ prefix }) {
      const matches = [...files.values()].map(({ asset }) => asset).filter(a => a.relativePath.startsWith(prefix));
      return { assets: matches, nextCursor: '' };
    },
  };
  const scope = { client: { storage: { assets } }, signal: new AbortController().signal };
  return { assets, files, scope, reads, removed };
}

test('old character and motion can be combined either way without reading the other assets or rewriting originals', async () => {
  const { assets, files, scope, reads } = memoryStore();
  const old = avatar();
  const recording = motion();
  const pose = {
    weights: tracked.weights, headRotVec: tracked.headRotVec,
    leftEyeRotVec: tracked.leftEyeRotVec, rightEyeRotVec: tracked.rightEyeRotVec,
  };
  // Original character-only document, before the motion or eye controls changed.
  await assets.write({ relativePath: 'avatars/old.glb', body: old.asset.file });
  await assets.write({ relativePath: 'projects/old/project-Portrait.json', body: new Blob([JSON.stringify({
    avatar: { path: 'avatars/old.glb', name: old.name }, motion: null, tick: 0, mirror: false, pose,
  })]) });
  await saveProject(scope, 'Take', builtin, recording, 14.5, true, null);
  const refs = await listProjects(scope);
  const portrait = refs.find(r => r.title === 'Portrait');
  const take = refs.find(r => r.title === 'Take');
  const originals = new Map(files);
  const first = await openProject(scope, portrait, [], 'project');
  assert.deepEqual(Buffer.from(await first.choice.asset.file.arrayBuffer()), glb);
  reads.length = 0;
  const selected = await openProject(scope, take, [], 'motion');
  assert.deepEqual(reads, [take.path, recording.path]);
  assert.equal(selected.mode, 'motion');
  assert.equal(selected.tick, 14.5);
  assert.equal(selected.mirror, true);
  assert.deepEqual(selected.track.frames.map(f => f.pts), [701, 704, 715]);
  await assert.rejects(openProject(scope, portrait, [], 'motion'), /no motion/);
  await saveProject(scope, 'Together', first.choice, selected.source, selected.tick, selected.mirror, null);
  assert.equal(files.size, originals.size + 1);
  for (const [path, data] of originals) assert.equal(files.get(path), data);
  const together = (await listProjects(scope)).find(r => r.title === 'Together');
  const reopened = await openProject(scope, together, [], 'project');
  assert.equal(reopened.choice.asset.path, first.choice.asset.path);
  assert.equal(reopened.source.path, recording.path);
  assert.equal(reopened.tick, selected.tick);
  assert.equal(reopened.mirror, selected.mirror);
  assert.deepEqual(reopened.track, selected.track);
  reads.length = 0;
  assert.equal((await openProject(scope, together, [], 'character')).choice.asset.path, first.choice.asset.path);
  assert.deepEqual(reads, [together.path, first.choice.asset.path]);
  assert.equal((await openProject(scope, take, [builtin], 'character')).choice, builtin);
});

test('rejected same-title saves remove only new files and leave the old snapshot and shared motion readable', async () => {
  const { scope, assets, files, removed } = memoryStore();
  const title = '同名练习 · Motion 01';
  const source = motion();
  await saveProject(scope, title, builtin, source, 14.5, true, null);
  const original = new Map(files);
  const custom = avatar();
  const write = assets.write;
  assets.write = input => {
    if (input.relativePath.startsWith('projects/')) throw error('APP_STORAGE_QUOTA_EXCEEDED');
    return write(input);
  };
  await assert.rejects(saveProject(scope, title, custom, source, 0, false, null), /QUOTA/);
  assert.deepEqual(files, original);
  assert.equal(custom.asset.path, undefined);
  assert.equal(removed.length, 1);
  assert.match(removed[0], /^avatars\//);
  const [ref] = await listProjects(scope);
  const reopened = await openProject(scope, ref, [builtin], 'project');
  assert.equal(reopened.tick, 14.5);
  assert.equal(reopened.mirror, true);
  assert.equal(reopened.source.path, source.path);
  assets.write = input => {
    if (input.relativePath.startsWith('motions/')) throw error('APP_STORAGE_QUOTA_EXCEEDED');
    return write(input);
  };
  await assert.rejects(saveProject(scope, title, custom, motion(), 1, false, null), /QUOTA/);
  assert.deepEqual(files, original);
  for (const invalid of ['../unsafe', 'x'.repeat(63) + '\ud83d', 'x\ude00', 'x\u007f']) {
    await assert.rejects(saveProject(scope, invalid, custom, null, 0, false, null), /name/);
  }
  assert.equal(removed.length, 2);
  assets.write = input => {
    if (input.relativePath.startsWith('projects/')) throw error('SDK_LOCAL_APP_ASSET_INPUT_INVALID');
    return write(input);
  };
  await assert.rejects(saveProject(scope, title, custom, source, 0, false, null), /ASSET_INPUT_INVALID/);
  assert.equal(removed.length, 3);
  assert.deepEqual(files, original);
  assert.equal(custom.asset.path, undefined);
  assets.write = write;
  await saveProject(scope, title, custom, source, 0, false, null);
  const copies = await listProjects(scope);
  assert.deepEqual(copies.map(r => r.title), [title, title]);
  assert.notEqual(copies[0].path, copies[1].path);
  assert.equal(files.size, original.size + 2);
});

test('a lost file write receipt never duplicates the asset after retry or claims a collision', async () => {
  for (const mode of ['lost', 'disconnect', 'different bytes', 'already exists']) {
    const { scope, assets, files, removed } = memoryStore();
    const first = new AbortController();
    const write = assets.write;
    const custom = avatar();
    const recording = motion();
    let attempted;
    assets.write = async input => {
      if (!input.relativePath.startsWith(mode === 'disconnect' ? 'motions/' : 'avatars/')) return write(input);
      attempted = input.relativePath;
      const body = mode === 'different bytes' ? new Blob([new Uint8Array(input.body.size)]) : input.body;
      await write({ ...input, body });
      if (mode === 'disconnect') first.abort();
      throw error(mode === 'already exists' ? 'APP_STORAGE_ENTRY_ALREADY_EXISTS' : 'runtime-service-unavailable');
    };
    await assert.rejects(saveProject({ ...scope, signal: first.signal }, 'Take', custom, recording, 0, false, null));
    assert.equal(custom.asset.path, undefined);
    assert.deepEqual(await listProjects(scope), []);
    assets.write = write;
    await saveProject(scope, 'Take', custom, recording, 0, false, null);
    const [project] = await listProjects(scope);
    const reopened = await openProject(scope, project, [], 'project');
    assert.deepEqual(Buffer.from(await reopened.choice.asset.file.arrayBuffer()), glb);
    assert.equal(reopened.source.path, recording.path);
    if (mode === 'different bytes' || mode === 'already exists') {
      assert.notEqual(custom.asset.path, attempted);
      assert.ok(files.has(attempted));
      assert.deepEqual(removed, []);
    } else {
      assert.equal(files.size, 3);
      if (mode === 'disconnect') assert.equal(recording.path, attempted);
    }
  }
});

test('lost final replies never remove referenced assets, including when confirmation is unavailable', async () => {
  for (const readable of [true, false]) {
    const { scope, assets, removed } = memoryStore();
    const write = assets.write;
    const read = assets.read;
    assets.write = async input => {
      const result = await write(input);
      if (input.relativePath.startsWith('projects/')) throw error('runtime-service-unavailable');
      return result;
    };
    if (!readable) assets.read = async () => { throw error('runtime-service-unavailable'); };
    const source = motion();
    const save = saveProject(scope, 'Lost reply', builtin, source, 14.5, true, null);
    if (readable) {
      await save;
      assert.ok(source.path);
    } else {
      await assert.rejects(save, /confirm the save/);
      assert.equal(source.path, undefined);
    }
    assets.read = read;
    assert.deepEqual(removed, []);
    const [ref] = await listProjects(scope);
    assets.write = input => {
      if (input.relativePath.startsWith('projects/')) throw error('APP_STORAGE_QUOTA_EXCEEDED');
      return write(input);
    };
    await assert.rejects(saveProject(scope, 'Retry', builtin, source, 0, false, null), /QUOTA/);
    assert.equal((await openProject(scope, ref, [builtin], 'project')).tick, 14.5);
  }
});

const noop = () => {};
const portrait = new File(['input'], 'photo.png', { type: 'image/png' });

function service() {
  const store = memoryStore();
  const submitted = [];
  const lookedUp = [];
  const asset = new Blob([glb]);
  const primary = {
    artifactId: 'output', sizeBytes: glb.byteLength, sha256: createHash('sha256').update(glb).digest('hex'),
  };
  const job = { jobId: 'original', scenarioType: 'vision-head-reconstruct', status: 'completed', artifacts: [primary] };
  const jobs = {
    async submit(_spec, options) {
      submitted.push(options.clientSubmissionId);
      return { job };
    },
    async lookupSubmission(id) { lookedUp.push(id); return { job }; },
    async get(jobId) { assert.equal(jobId, job.jobId); return { job }; },
  };
  store.assets.adoptArtifact = async ({ artifactId, relativePath }) => {
    assert.equal(artifactId, primary.artifactId);
    return store.assets.write({ relativePath, body: asset });
  };
  const connected = (viewKey, controller = new AbortController()) => ({
    signal: controller.signal, viewKey,
    client: {
      storage: store.scope.client.storage,
      ai: { scenarioJobs: jobs, artifacts: { uploadStream: async () => ({ artifactId: 'input' }) } },
    },
  });
  return { ...store, jobs, job, connected, submitted, lookedUp };
}

test('portrait preflight rejects unsupported types and empty files before upload', async () => {
  const { connected } = service();
  const scope = connected('first');
  scope.client.ai.artifacts.uploadStream = () => assert.fail('invalid input reached upload');
  for (const [source, message] of [
    [new File(['image'], 'image.gif', { type: 'image/gif' }), /JPEG or PNG/],
    [new File([], 'empty.jpg', { type: 'image/jpeg' }), /32 MiB/],
  ]) {
    await assert.rejects(new StudioTask('head').run(scope, new AbortController().signal, noop, source), message);
  }
});

test('explicit admission failures never trigger a lookup or block a new request', async () => {
  for (const reason of ['AI_INPUT_INVALID', 'LOCAL_APP_ACCESS_DENIED', 'AI_LOCAL_MODEL_UNAVAILABLE']) {
    const { jobs, connected, lookedUp } = service();
    jobs.submit = async () => { throw error(reason); };
    const request = new StudioTask('head');
    await assert.rejects(request.run(connected('first'), new AbortController().signal, noop, portrait), { reasonCode: reason });
    assert.deepEqual(lookedUp, []);
    assert.equal(request.canRecover, false);
  }
});

test('a lost submit response is looked up once under the current grant without resubmission', async () => {
  for (const reconnect of [false, true]) {
    const { jobs, connected, submitted, lookedUp, files } = service();
    const old = new AbortController();
    const submit = jobs.submit;
    jobs.submit = async (...args) => {
      await submit(...args);
      if (reconnect) old.abort();
      throw error('runtime-service-unavailable');
    };
    const request = new StudioTask('head');
    const cancel = new AbortController();
    let result = request.run(connected('first', old), cancel.signal, noop, portrait);
    if (reconnect) {
      await assert.rejects(result, { name: 'AbortError' });
      assert.deepEqual(lookedUp, []);
      assert.equal(request.canRecover, true);
      const current = connected('replacement');
      const lookup = jobs.lookupSubmission;
      jobs.lookupSubmission = async id => {
        assert.equal(id, submitted[0]);
        throw error('AI_JOB_NOT_FOUND');
      };
      await assert.rejects(request.run(current, cancel.signal, noop), /NOT_FOUND/);
      assert.equal(request.canRecover, true);
      jobs.lookupSubmission = lookup;
      result = request.run(current, cancel.signal, noop);
    }
    const { asset } = await result;
    assert.equal(submitted.length, 1);
    assert.deepEqual(lookedUp, submitted);
    assert.deepEqual(Buffer.from(await asset.file.arrayBuffer()), glb);
    assert.equal(asset.path, undefined);
    assert.equal(files.size, 0);
  }
});

test('a lost adoption response is resolved by exact bytes, and failed preview reads release only the temporary asset', async () => {
  for (const mode of ['lost', 'different', 'identical', 'broken read']) {
    const { connected, assets, files, removed } = service();
    const adopt = assets.adoptArtifact;
    assets.adoptArtifact = async input => {
      if (mode === 'different' || mode === 'identical') {
        await assets.write({ relativePath: input.relativePath, body: new Blob([mode === 'different' ? 'other' : glb]) });
        throw error('APP_STORAGE_ENTRY_ALREADY_EXISTS');
      }
      const saved = await adopt(input);
      if (mode === 'lost') throw error('runtime-service-unavailable');
      return saved;
    };
    if (mode === 'broken read') assets.read = async () => { throw error('read failed'); };
    const run = new StudioTask('head').run(connected('first'), new AbortController().signal, noop, portrait);
    if (mode === 'different' || mode === 'identical') {
      await assert.rejects(run, /ALREADY_EXISTS/);
      assert.equal(files.size, 1);
      assert.deepEqual(removed, []);
    } else {
      if (mode === 'lost') assert.equal((await run).asset.file.size, glb.byteLength);
      else await assert.rejects(run, /read failed/);
      assert.equal(files.size, 0);
      assert.equal(removed.length, 1);
      assert.match(removed[0], /^previews\//);
    }
  }
});

test('reload during preview reads the original adopted bytes and removes them without resubmitting', async () => {
  const { assets, connected, files, submitted, lookedUp } = service();
  const first = new AbortController();
  const read = assets.read;
  assets.read = async input => {
    first.abort();
    return read(input);
  };
  const request = new StudioTask('head');
  await assert.rejects(request.run(connected('first', first), new AbortController().signal, noop, portrait),
    { name: 'AbortError' });
  assert.equal(files.size, 1);
  assets.read = read;
  const resumed = StudioTask.fromReload(request.reloadKey);
  const result = await resumed.run(connected('second'), new AbortController().signal, noop);
  assert.deepEqual(Buffer.from(await result.asset.file.arrayBuffer()), glb);
  assert.deepEqual(lookedUp, submitted);
  assert.equal(submitted.length, 1);
  assert.equal(files.size, 0);
});

test('cancel while submit is pending reaches Cancel and final Get without reading a late result', async () => {
  for (const status of ['canceled', 'completed']) {
    const { connected, jobs, job, files, reads } = service();
    const controller = new AbortController();
    const calls = [];
    jobs.submit = async () => {
      controller.abort();
      return { job: { ...job, status: 'running' } };
    };
    jobs.cancel = async id => { calls.push(['cancel', id]); };
    jobs.get = async id => { calls.push(['get', id]); return { job: { ...job, status } }; };
    const request = new StudioTask('head');
    await assert.rejects(request.run(connected('first'), controller.signal, noop, portrait), /Canceled|not applied/);
    assert.deepEqual(calls, [['cancel', 'original'], ['get', 'original']]);
    assert.equal(request.canRecover, false);
    assert.equal(files.size, 0);
    assert.deepEqual(reads, []);
  }
});

// Drive the actual main.ts handlers, player, rig and driver without WebGL or
// Home. These controls keep only DOM state exercised by this interaction.
async function studio(scope, actions = new Map()) {
  const nodes = new Map();
  class Element extends EventTarget {
    dataset = {};
    style = {};
    children = [];
    classList = { add: noop, remove: noop, toggle: noop };
    set id(value) { nodes.set(value, this); }
    append(...children) { this.children.push(...children); }
    appendChild(child) { this.append(child); }
    querySelector() { return null; }
    querySelectorAll() { return []; }
    replaceChildren() { this.children = []; }
    setAttribute(name, value) { this[name] = value; }
    removeAttribute(name) { delete this[name]; }
    showModal() { this.open = true; }
    close(value) { this.open = false; this.returnValue = value; this.onclose?.(); }
    scrollIntoView() {}
    requestVideoFrameCallback(callback) { queueMicrotask(() => callback(0, { mediaTime: 0 })); }
    load() {}
  }
  function get(id) {
    if (!nodes.has(id)) nodes.set(id, new Element());
    return nodes.get(id);
  }
  globalThis.document = {
    getElementById: get, querySelector: selector => get(selector.replace(/^#/, '')),
    querySelectorAll: () => [], createDocumentFragment: () => new Element(),
    createElement(tag) {
      const element = new Element();
      if (tag === 'video') {
        element.videoWidth = element.videoHeight = 100;
        queueMicrotask(() => element.onloadedmetadata());
      }
      return element;
    },
  };
  globalThis.window = Object.assign(new EventTarget(), { setTimeout: noop, sessionStorage: {
    getItem: key => actions.get(key) ?? null,
    setItem: (key, value) => actions.set(key, value),
    removeItem: key => actions.delete(key),
  } });
  globalThis.ResizeObserver = class { observe() {} };
  const loader = new GLTFLoader().register(() => ({ name: 'skipTextureDecode', loadTexture: async () => null }));
  const { scene } = await loader.parseAsync(Uint8Array.from(bloop).buffer, '');
  const driver = new OpenXRAvatarDriver(scene, { mirror: false });
  const shell = Object.assign(new EventTarget(), { scope, snapshot: { identity: { status: 'signed-in' } } });
  const state = { shell, scope, loads: 0, scene };
  globalThis.studioTest = state;
  const server = await createServer({
    configFile: false, publicDir: false,
    ssr: { noExternal: ['@nimiplatform/app-shell'] },
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    plugins: [{
      name: 'studio-host',
      enforce: 'pre',
      resolveId(id) {
        if (id === '@nimiplatform/app-shell') return '\0shell';
        if (id === '../src/avatar/openxrAvatarScene') return '\0scene';
      },
      load(id) {
        if (id === '\0shell') return `
          export const requireNimiRuntime = async () => ({ ok: true, scope: globalThis.studioTest.scope });
          export const waitForNimiShell = async () => globalThis.studioTest.shell;
        `;
        if (id === '\0scene') return 'export const OpenXRAvatarScene = globalThis.studioTest.View';
      },
    }],
  });
  state.View = class {
    async init() {}
    async loadAvatar() { state.loads++; return {}; }
    clearAvatar() {}
    setPose(input) {
      state.pose = structuredClone(input);
      driver.setMirror(input.mirror);
      driver.applyFrame({ valid: true, ...input }, true);
    }
  };
  try { await server.ssrLoadModule('/managed/main.ts'); }
  finally { await server.close(); }
  return { get, state };
}

const settle = () => new Promise(resolve => setImmediate(resolve));

async function startJob(get, kind) {
  get('photo').files = [portrait];
  get('video').files = [new File(['input'], 'other.mp4', { type: 'video/mp4' })];
  get(kind === 'head' ? 'new-head' : 'track-video').onclick();
  await settle();
  get(kind + '-dialog').close('create');
  await settle();
}

test('opening Save freezes the displayed character and pose until Apply, even after Cancel', async t => {
  for (const kind of ['head', 'motion']) {
    for (const confirm of ['save', 'cancel']) {
      const { jobs, job, connected, assets } = service();
      const scope = connected('first');
      const { get, state } = await studio(scope);
      const pending = Promise.withResolvers();
      jobs.submit = () => pending.promise;
      if (kind === 'motion') {
        assets.adoptArtifact = ({ relativePath }) => assets.write({ relativePath, body: motion().file });
        job.faceTrackSummary = { frameCount: 3, trackedCount: 2, durationMs: 200 };
      }
      get('bs-JawDrop').value = '0.75';
      get('bs-JawDrop').dispatchEvent(new Event('input'));
      const { loads, pose } = state;
      await startJob(get, kind);
      get('project-name').maxLength = 64;
      get('save').onclick();
      await settle();
      assert.equal(get('save-dialog').open, true);
      assert.equal(get('project-name').value, 'Bloop');
      pending.resolve({ job });
      await t.waitFor(() => assert.equal(get('apply-result').hidden, false, get('error').textContent), { interval: 5 });
      get('save-dialog').close(confirm);
      if (confirm === 'save') await t.waitFor(() => assert.equal(get('save').disabled, false), { interval: 5 });
      assert.equal(state.loads, loads);
      assert.deepEqual(state.pose, pose);
      get('apply-result').onclick();
      await settle();
      if (kind === 'head') assert.equal(state.loads, loads + 1);
      else assert.equal(get('motion-name').textContent, 'other.json');
      const entries = await listProjects(scope);
      if (confirm === 'cancel') assert.deepEqual(entries, []);
      else {
        const saved = await openProject(scope, entries[0], [builtin], 'project');
        assert.equal(saved.choice, builtin);
        assert.equal(saved.source, null);
        assert.equal(saved.state.weights[24], 0.75);
      }
    }
  }
});

test('Projects ignores double clicks and stale lists during Save and allows retry after failure', async () => {
  const { scope, assets } = memoryStore();
  const { get } = await studio(scope);
  const picker = get('projects');
  const pending = Promise.withResolvers();
  let calls = 0;
  assets.list = () => { calls++; return pending.promise; };
  picker.onclick();
  picker.onclick();
  await settle();
  assert.equal(calls, 1);
  assert.equal(picker.disabled, true);
  pending.resolve({ assets: [], nextCursor: '' });
  await settle();
  assert.equal(get('open-dialog').open, true);
  get('open-dialog').close();
  const late = Promise.withResolvers();
  assets.list = () => late.promise;
  picker.onclick();
  await settle();
  get('save').onclick();
  await settle();
  assert.equal(get('save-dialog').open, true);
  late.resolve({ assets: [], nextCursor: '' });
  await settle();
  assert.equal(get('open-dialog').open, false);
  assert.equal(get('save-dialog').open, true);
  assert.equal(picker.disabled, false);
  get('save-dialog').close('cancel');
  assets.list = async () => { throw error('runtime-service-unavailable'); };
  picker.onclick();
  await settle();
  assert.equal(get('open-dialog').open, false);
  assert.equal(picker.disabled, false);
  assets.list = async () => ({ assets: [], nextCursor: '' });
  picker.onclick();
  await settle();
  assert.equal(get('open-dialog').open, true);
});

test('Forget after a preview disconnect removes only the original authorized output', async t => {
  for (const mode of ['original', 'changed', 'denied']) {
    const { assets, connected, jobs, files, submitted, lookedUp, removed } = service();
    const first = new AbortController();
    const actions = new Map();
    const { get, state } = await studio(connected('first', first), actions);
    const read = assets.read;
    assets.read = async input => {
      first.abort();
      state.shell.dispatchEvent(new CustomEvent('nimi:scope-change', { detail: { scope: null, retained: true } }));
      return read(input);
    };
    await startJob(get, 'head');
    await t.waitFor(() => assert.equal(get('resume-task').hidden, false), { interval: 5 });
    const [path] = files.keys();
    assert.equal(path, 'previews/' + submitted[0] + '.glb');
    if (mode === 'changed') files.get(path).asset.sha256 = 'sha256:' + '0'.repeat(64);
    if (mode === 'denied') jobs.lookupSubmission = async () => { throw error('AI_JOB_NOT_FOUND'); };
    window.dispatchEvent(new Event('pagehide'));
    const reopened = await studio(connected('second'), actions);
    reopened.get('forget-task').onclick();
    await settle();
    assert.equal(reopened.get('task').hidden, true);
    assert.equal(submitted.length, 1);
    if (mode !== 'denied') assert.deepEqual(lookedUp, submitted);
    assert.deepEqual(removed, mode === 'original' ? [path] : []);
    assert.equal(files.size, mode === 'original' ? 0 : 1);
  }
});

test('invalid local output ends recovery but a failed preview read can still be checked', async t => {
  for (const mode of ['motion', 'head', 'read']) {
    const { connected, assets } = service();
    const { get, state } = await studio(connected('first'));
    if (mode === 'motion') {
      const invalid = { ...clip, frames: [{ ...tracked, headRotVec: [1e100, 0, 0] }] };
      assets.adoptArtifact = ({ relativePath }) => assets.write({ relativePath, body: new Blob([JSON.stringify(invalid)]) });
    } else if (mode === 'read') {
      assets.read = async () => { throw error('runtime-service-unavailable'); };
    } else {
      state.View.prototype.loadAvatar = async () => { throw new Error('Choose a rigged GLB.'); };
    }
    await startJob(get, mode === 'motion' ? 'motion' : 'head');
    await t.waitFor(() => assert.equal(get('error').hidden, false), { interval: 5 });
    assert.match(get('error').textContent, /finite numbers|rigged GLB|unavailable/);
    assert.equal(get('task').hidden, mode !== 'read');
    assert.equal(get('new-head').disabled, mode === 'read');
  }
});

test('default project titles retain whole emoji at the UTF-16 input limit and save without an orphan', async t => {
  const { scope, files } = memoryStore();
  const { get } = await studio(scope);
  get('project-name').maxLength = 64;
  for (const length of [62, 63]) {
    const prefix = 'x'.repeat(length);
    const expected = length === 62 ? prefix + '😀' : prefix;
    get('avatar-input').files = [new File([glb], prefix + '😀.glb')];
    get('avatar-input').onchange();
    await settle();
    get('save').onclick();
    await settle();
    assert.equal(get('project-name').value, expected);
    get('save-dialog').close('save');
    await t.waitFor(() => assert.equal(get('save').disabled, false), { interval: 5 });
    const project = (await listProjects(scope)).find(r => r.title === expected);
    assert.ok(project);
    assert.ok(files.has((await openProject(scope, project, [], 'project')).choice.asset.path));
  }
  assert.equal(files.size, 4);
});

test('Bloop keeps single-channel gaze through paired edits in either order, mirror and save/reopen', async t => {
  const { scope } = memoryStore();
  const { get, state } = await studio(scope);
  const eyes = ['lf_eye_jnt', 'rt_eye_jnt'].map(name => state.scene.getObjectByName(name));
  const edit = (id, value) => {
    get(id).value = String(value);
    get(id).dispatchEvent(new Event('input'));
  };
  edit('bs-EyesLookLeftL', 1);
  assert.ok(Math.abs(eyes[0].quaternion.y - 0.3007) < 0.001);
  edit('rng-eye-pitch', 10);
  assert.equal(state.pose.openxrWeights[16], 1);
  assert.ok(Math.abs(eyes[0].quaternion.y - 0.3007) < 0.001);
  assert.equal(eyes[1].quaternion.y, 0);
  const pitch = state.pose.rightEyeRotVec[0];
  edit('bs-EyesLookRightR', 0.5);
  assert.equal(state.pose.rightEyeRotVec[0], pitch);
  assert.equal(state.pose.leftEyeRotVec[1], Math.fround(35 * Math.PI / 180));
  assert.equal(state.pose.rightEyeRotVec[1], Math.fround(-17.5 * Math.PI / 180));
  const left = eyes[0].quaternion.clone();
  get('btn-motion-mirror').onclick();
  assert.ok(Math.abs(eyes[1].quaternion.y + left.y) < 1e-6);
  const mirrored = eyes.map(eye => eye.quaternion.clone());
  get('save').onclick();
  await settle();
  get('save-dialog').close('save');
  await t.waitFor(() => assert.equal(get('save').disabled, false), { interval: 5 });
  get('btn-reset-rig').dispatchEvent(new Event('click'));
  edit('bs-EyesLookUpR', 1);
  edit('rng-eye-yaw', 7);
  assert.equal(state.pose.rightEyeRotVec[0], Math.fround(-15 * Math.PI / 180));
  assert.equal(state.pose.leftEyeRotVec[0], 0);
  get('projects').onclick();
  await settle();
  get('project-list').children[0].children[0].onclick();
  await t.waitFor(() => assert.match(get('notice').textContent, /Opened/), { interval: 5 });
  for (const [side, eye] of eyes.entries()) assert.ok(eye.quaternion.angleTo(mirrored[side]) < 1e-6);
});

test('editing one angle preserves unrounded and out-of-range rotations on all other axes', async t => {
  const { scope } = memoryStore();
  const { get, state } = await studio(scope);
  const frame = { ...tracked, headRotVec: [0.1055, 1.2, -0.2127], leftEyeRotVec: [0.112, 0.307, -0.03] };
  const input = get('motion-input');
  input.files = [new File([JSON.stringify({ ...clip, frames: [frame] })], 'pose.json')];
  input.onchange();
  await t.waitFor(() => assert.ok(state.pose), { interval: 5 });
  const change = (id, value) => {
    get(id).value = String(value);
    get(id).dispatchEvent(new Event('input'));
  };
  const original = state.pose;
  change('rng-eye-pitch', 12);
  assert.deepEqual(state.pose.headRotVec, original.headRotVec);
  assert.equal(state.pose.openxrWeights[16], original.openxrWeights[16]);
  for (const eye of ['leftEyeRotVec', 'rightEyeRotVec']) {
    assert.equal(state.pose[eye][0], Math.fround(12 * Math.PI / 180));
    assert.deepEqual(state.pose[eye].slice(1), original[eye].slice(1));
  }
  change('rng-eye-yaw', -7);
  assert.deepEqual(state.pose.headRotVec, original.headRotVec);
  for (const eye of ['leftEyeRotVec', 'rightEyeRotVec']) {
    assert.equal(state.pose[eye][0], Math.fround(12 * Math.PI / 180));
    assert.equal(state.pose[eye][1], Math.fround(-7 * Math.PI / 180));
    assert.equal(state.pose[eye][2], original[eye][2]);
  }
  const before = state.pose;
  change('rng-head-roll', 15);
  assert.deepEqual(state.pose.headRotVec.slice(0, 2), original.headRotVec.slice(0, 2));
  assert.equal(state.pose.headRotVec[2], Math.fround(15 * Math.PI / 180));
  assert.deepEqual(state.pose.leftEyeRotVec, before.leftEyeRotVec);
  assert.deepEqual(state.pose.rightEyeRotVec, before.rightEyeRotVec);
  input.files = [motion().file];
  input.onchange();
  await t.waitFor(() => assert.equal(state.pose.leftEyeRotVec[0], 0), { interval: 5 });
  change('rng-eye-pitch', 10);
  assert.ok(state.pose.openxrWeights[16] > 0);
  assert.equal(state.pose.leftEyeRotVec[1], 0);
  change('bs-EyesLookDownR', 0.3);
  assert.equal(state.pose.leftEyeRotVec[1], 0);
  assert.equal(state.pose.rightEyeRotVec[1], Math.fround(-0.2));
  assert.equal(state.pose.rightEyeRotVec[2], Math.fround(0.05));
});

test('session change retains only the original request, explicit check uses the fresh scope, and sign-out or revocation clears it', async t => {
  const { jobs, connected, submitted, lookedUp } = service();
  const first = new AbortController();
  const actions = new Map();
  let { get, state } = await studio(connected('first', first), actions);
  const emit = (name, detail) => state.shell.dispatchEvent(new CustomEvent(name, { detail }));
  const submit = jobs.submit;
  jobs.submit = async (...args) => {
    await submit(...args);
    first.abort();
    emit('nimi:scope-change', { scope: null, reason: 'session-changed' });
    throw first.signal.reason;
  };
  get('photo').files = [portrait];
  get('new-head').onclick();
  await settle();
  get('head-dialog').close('create');
  await settle();
  assert.equal(get('resume-task').hidden, false);
  assert.deepEqual(lookedUp, []);
  window.dispatchEvent(new Event('pagehide'));
  assert.deepEqual([...actions.values()], ['head/' + submitted[0]]);
  ({get, state} = await studio(connected('second'), actions));
  assert.equal(actions.size, 0);
  assert.equal(get('resume-task').hidden, false);
  assert.deepEqual(lookedUp, []);
  emit('nimi:scope-change', { scope: state.scope, reason: 'connected' });
  get('resume-task').onclick();
  await t.waitFor(() => assert.equal(get('apply-result').hidden, false, get('error').textContent), { interval: 5 });
  assert.deepEqual(lookedUp, submitted);
  assert.equal(submitted.length, 1);
  emit('nimi:scope-change', { scope: null, reason: 'session-changed' });
  assert.equal(get('apply-result').onclick, null);
  emit('nimi:state-change', { snapshot: { identity: { status: 'signed-out' } } });
  assert.equal(get('task').hidden, true);
  assert.equal(get('new-head').disabled, false);
  get('new-head').onclick();
  await settle();
  get('head-dialog').close('create');
  await settle();
  emit('nimi:scope-change', { scope: null, reason: 'revoked' });
  assert.equal(get('task').hidden, true);
  assert.equal(get('new-head').disabled, false);
});

test('later project edits survive either pending result, including measured zero eye rotation, mirror and save/reopen', async t => {
  const { jobs, job, assets, connected, files } = service();
  const scope = connected('first');
  await saveProject(scope, 'Take', builtin, motion(), 14.5, true, null);
  const { state, get } = await studio(scope);
  const eyes = ['lf_eye_jnt', 'rt_eye_jnt'].map(name => state.scene.getObjectByName(name));
  const input = (id, value) => {
    get(id).value = value;
    get(id).dispatchEvent(new Event('input'));
  };
  async function open(title) {
    get('projects').onclick();
    await settle();
    const row = get('project-list').children.find(row => row.children[0].children[0] === title);
    assert.ok(row, get('error').textContent);
    row.children[0].onclick();
    await t.waitFor(() => assert.equal(get('notice').textContent, `Opened “${title}”.`, get('error').textContent), { interval: 5 });
  }
  for (const kind of ['head', 'motion']) {
    const pending = Promise.withResolvers();
    jobs.submit = () => pending.promise;
    if (kind === 'motion') {
      assets.adoptArtifact = ({ relativePath }) => assets.write({ relativePath, body: motion().file });
      job.faceTrackSummary = { frameCount: 3, trackedCount: 2, durationMs: 200 };
    }
    await startJob(get, kind);
    await open('Take');
    assert.equal(get('motion-seek').valueAsNumber, 14.5);
    assert.equal(state.pose.mirror, true);
    const rest = eyes[1].quaternion.clone();
    input('bs-JawDrop', '0.75');
    assert.ok(eyes[1].quaternion.angleTo(rest) < 1e-6);
    assert.equal(state.pose.openxrWeights[24], 0.75);
    const { loads, pose } = state;
    pending.resolve({ job });
    await t.waitFor(() => assert.equal(get('apply-result').hidden, false, get('error').textContent), { interval: 5 });
    assert.equal(get('apply-result').textContent, kind === 'head' ? 'Apply head' : 'Apply motion');
    assert.equal(state.loads, loads);
    assert.deepEqual(state.pose, pose);
    assert.equal(get('motion-seek').valueAsNumber, 14.5);
    assert.equal(get('motion-name').textContent, 'take.json');
    assert.equal(get('motion-status').textContent, 'Manual pose');
    assert.equal([...files.keys()].some(p => p.startsWith('previews/')), false);
    get('forget-task').onclick();
    get('save').onclick();
    await settle();
    get('project-name').value = kind;
    get('save-dialog').close('save');
    await t.waitFor(() => assert.equal(get('save').disabled, false), { interval: 5 });
    input('bs-EyesLookLeftL', '0.45');
    assert.ok(eyes[1].quaternion.angleTo(rest) > 0.1);
    await open(kind);
    assert.ok(eyes[1].quaternion.angleTo(rest) < 1e-6);
    assert.equal(state.pose.mirror, true);
    assert.equal(state.pose.openxrWeights[24], 0.75);
    get('btn-motion-mirror').onclick();
    const other = eyes[0].quaternion.clone();
    input('bs-JawDrop', '0.25');
    assert.ok(eyes[0].quaternion.angleTo(other) < 1e-6);
  }
});
