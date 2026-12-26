import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { createServer } from 'vite';

const vite = await createServer({
  configFile: false,
  server: { middlewareMode: true, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true },
});
const { parseMotion, frameIndexAt } = await vite.ssrLoadModule('/src/ui/motionPlayer.ts');
const { OpenXRAvatarDriver } = await vite.ssrLoadModule('/src/lib/openxrAvatarDriver.ts');
await vite.close();

const tracked = {
  pts: 701, status: 'tracked', weights: new Array(68).fill(0),
  headRotVec: [0.1, 0.4, -0.2], leftEyeRotVec: [0, 0, 0], rightEyeRotVec: [0.1, -0.2, 0.05],
};
tracked.weights[16] = 0.6;
tracked.weights[24] = 0.4;
const gap = { pts: 704, status: 'untracked' };
const clip = {
  version: 1, timeBase: { num: 1, den: 90 }, durationTicks: 18,
  frames: [tracked, gap, { ...tracked, pts: 715 }],
};
const read = data => parseMotion(JSON.stringify(data));

test('non-zero source timestamps, unequal intervals and last frame hold', () => {
  const track = read(clip);
  assert.deepEqual(track.frames.map(f => f.pts), [701, 704, 715]);
  assert.deepEqual([0, 2.99, 3, 13.99, 14, 17, 18].map(t => frameIndexAt(track, t)),
    [0, 0, 1, 1, 2, 2, 2]);
  assert.deepEqual(track.frames[1], gap);
});

test('reject broken timelines, invented observations and malformed poses', () => {
  for (const change of [
    { version: 2 }, { timeBase: { num: 0, den: 1 } }, { timeBase: { num: 1, den: 1.5 } },
    { durationTicks: 14 }, { frames: [] }, { frames: [gap] }, { frames: [tracked, tracked] },
    { frames: [gap, tracked] }, { frames: [tracked, { ...gap, weights: tracked.weights }] },
  ]) assert.throws(() => read({ ...clip, ...change }));
  for (const change of [
    { status: 'lost' }, { pts: 0.5 }, { headRotVec: [0, 0] }, { rightEyeRotVec: [null, 0, 0] },
    { leftEyeRotVec: [1e100, 0, 0] }, { weights: [] }, { weights: new Array(68).fill(1.1) },
  ]) assert.throws(() => read({ ...clip, frames: [{ ...tracked, ...change }] }));
});

const { openxrNames } = JSON.parse(await readFile('public/data/gnm_v4_landmarks.json', 'utf8'));

// A lid and one vertex per eye. The two rigs differ only in whether the gaze
// morphs also move the left eyeball. Neither declares proprietary metadata.
function fourJointRig(movesEye) {
  const root = new THREE.Group();
  const bones = ['neck', 'head', 'left_eye', 'right_eye'].map(name =>
    Object.assign(new THREE.Bone(), { name }));
  root.add(bones[0]);
  bones[0].add(bones[1]);
  bones[1].add(bones[2], bones[3]);
  const geometry = new THREE.BufferGeometry();
  const vec = values => new THREE.Float32BufferAttribute(values, 3);
  geometry.setAttribute('position', vec([0, 0, 0, 0.03, 0, 0, -0.03, 0, 0]));
  geometry.setAttribute('skinIndex', new THREE.Uint16BufferAttribute([1, 0, 0, 0, 2, 0, 0, 0, 3, 0, 0, 0], 4));
  geometry.setAttribute('skinWeight', new THREE.Float32BufferAttribute([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0], 4));
  geometry.morphTargetsRelative = true;
  geometry.morphAttributes.position = openxrNames.map(name =>
    Object.assign(vec([0, 0.003, 0, movesEye ? 0.002 : 0, 0, 0, 0, 0, 0]), { name }));
  const mesh = new THREE.SkinnedMesh(geometry);
  root.add(mesh);
  mesh.bind(new THREE.Skeleton(bones));
  return { root, mesh, bones };
}

const frame = { valid: true, ...read(clip).frames[0].pose };
const quat = vec => {
  const axis = new THREE.Vector3(...vec);
  const angle = axis.length();
  return new THREE.Quaternion().setFromAxisAngle(axis.normalize(), angle);
};

test('gaze morphs can follow lids without turning eyeballs twice, including zero and roll', () => {
  for (const movesEye of [false, true]) {
    const { root, mesh, bones } = fourJointRig(movesEye);
    const driver = new OpenXRAvatarDriver(root, { mirror: false });
    assert.equal(driver.stats.matchedMorphs, 68);
    assert.equal(driver.stats.matchedBones, 4);
    driver.applyFrame(frame, true);
    assert.equal(mesh.morphTargetInfluences[16], movesEye ? 0 : frame.openxrWeights[16]);
    assert.equal(mesh.morphTargetInfluences[24], frame.openxrWeights[24]);
    assert.equal(bones[2].quaternion.w, 1);
    assert.ok(bones[3].quaternion.angleTo(quat(tracked.rightEyeRotVec)) < 1e-6);
    driver.setMirror(true);
    driver.applyFrame(frame, true);
    assert.equal(mesh.morphTargetInfluences[19], movesEye ? 0 : frame.openxrWeights[16]);
    assert.equal(bones[3].quaternion.w, 1);
    assert.ok(bones[2].quaternion.angleTo(quat([0.1, 0.2, -0.05])) < 1e-6);
  }
});

test('four- and five-joint rigs each apply the entire source head rotation once', async () => {
  const bytes = await readFile('public/avatars/avatar1.glb');
  const loader = new GLTFLoader().register(() => ({ name: 'skipTextureDecode', loadTexture: async () => null }));
  const { scene } = await loader.parseAsync(Uint8Array.from(bytes).buffer, '');
  const { root, bones } = fourJointRig(false);
  for (const [avatar, head] of [[root, bones[1]], [scene, scene.getObjectByName('cn_head_jnt')]]) {
    const driver = new OpenXRAvatarDriver(avatar, { mirror: false });
    const rest = head.getWorldQuaternion(new THREE.Quaternion());
    driver.applyFrame(frame, true);
    const rotation = head.getWorldQuaternion(new THREE.Quaternion()).multiply(rest.invert());
    assert.ok(rotation.angleTo(quat(tracked.headRotVec)) < 1e-6);
  }
});
