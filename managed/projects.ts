import type { NimiAppScope } from '@nimiplatform/app-shell';
import { extractNimiErrorFields } from '@nimiplatform/sdk';
import {
  isNimiStorageAlreadyExistsError, isNimiStorageNotFoundError,
  type NimiLocalAppAssetRecord,
} from '@nimiplatform/sdk/app';
import type { ManualRigState } from '../src/ui/rigControls';
import { parseMotion } from '../src/ui/motionPlayer';

export type LocalFile = { file: File; path?: string; pendingPath?: string };
export type Avatar = { name: string; url: string } | { name: string; asset: LocalFile };
type SavedFile = { name: string; path: string };
type SavedPose = {
  weights: number[]; headRotVec: number[]; leftEyeRotVec: number[]; rightEyeRotVec: number[];
  eyeRotationsMeasured?: boolean;
};
type ProjectRef = { path: string; title: string; saved: string };
type Project = {
  avatar: { builtin: string } | SavedFile;
  motion: SavedFile | null;
  tick: number;
  mirror: boolean;
  pose: SavedPose | null;
};

const invalid = () => new Error('This project cannot be opened. Its saved data is incomplete.');

export async function readFile(scope: NimiAppScope, ref: SavedFile): Promise<LocalFile> {
  scope.signal.throwIfAborted();
  const { asset, body } = await scope.client.storage.assets.read({ relativePath: ref.path });
  const bytes = new Uint8Array(asset.sizeBytes);
  let offset = 0;
  for await (const chunk of body) {
    scope.signal.throwIfAborted();
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return { file: new File([bytes], ref.name, { type: asset.mediaType }), path: asset.relativePath };
}

// List only metadata. Each project has its own ID and immutable JSON asset,
// so opening the picker never reads or rewrites all of the saved poses.
export function projectRef(record: Pick<NimiLocalAppAssetRecord, 'relativePath' | 'createdAt'>): ProjectRef {
  const match = /^projects\/[^/]+\/project-(.+)\.json$/u.exec(record.relativePath);
  if (!match) throw invalid();
  return { path: record.relativePath, title: match[1], saved: record.createdAt };
}

export async function listProjects(scope: NimiAppScope): Promise<ProjectRef[]> {
  const entries: ProjectRef[] = [];
  let cursor = '';
  do {
    scope.signal.throwIfAborted();
    const page = await scope.client.storage.assets.list({ prefix: 'projects/', ...(cursor && { cursor }) });
    entries.push(...page.assets.map(projectRef));
    cursor = page.nextCursor;
  } while (cursor);
  return entries.sort((a, b) => Date.parse(b.saved) - Date.parse(a.saved));
}

function writeRejected(error: unknown) {
  const { reasonCode } = extractNimiErrorFields(error);
  return isNimiStorageAlreadyExistsError(error) || reasonCode === 'SDK_LOCAL_APP_ASSET_INPUT_INVALID'
    || reasonCode === 'APP_STORAGE_QUOTA_EXCEEDED'
    || reasonCode === 'APP_STORAGE_OBJECT_TOO_LARGE' || reasonCode === 'APP_STORAGE_PATH_INVALID';
}

// Only a path issued to this file before project submission can be pending.
// Reuse it after a disconnect only if the current store has the same bytes.
async function pendingAsset(scope: NimiAppScope, source: LocalFile) {
  const { file, pendingPath } = source;
  if (!pendingPath) return;
  const record = await scope.client.storage.assets.stat(pendingPath).catch(error => {
    if (isNimiStorageNotFoundError(error)) return null;
    throw error;
  });
  if (record?.relativePath === pendingPath && record.sizeBytes === file.size) {
    const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
    const hex = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    if (record.sha256 === `sha256:${hex}`) return pendingPath;
  }
  delete source.pendingPath;
}

export async function saveProject(scope: NimiAppScope, title: string, avatar: Avatar,
  motion: LocalFile | null, tick: number, mirror: boolean, pose: ManualRigState | null): Promise<void> {
  if (!title.trim() || /[\\/<>:"|?*\u0000-\u001f\u007f\ud800-\udfff]/u.test(title)) {
    throw new Error('Choose a project name without slashes or special filename characters.');
  }
  const relativePath = `projects/${crypto.randomUUID()}/project-${title.normalize('NFC')}.json`;
  const { assets } = scope.client.storage;
  // Only expose new paths for reuse after the snapshot itself has committed.
  const created = new Map<LocalFile, string>();
  async function saveFile(source: LocalFile, type: 'avatar' | 'motion'): Promise<SavedFile> {
    const name = source.file.name;
    if (source.path) return { name, path: source.path };
    scope.signal.throwIfAborted();
    const avatar = type === 'avatar';
    const previous = await pendingAsset(scope, source);
    scope.signal.throwIfAborted();
    const path = previous ?? `${type}s/${crypto.randomUUID()}.${avatar ? 'glb' : 'json'}`;
    if (!previous) {
      source.pendingPath = path;
      try {
        await assets.write({
          relativePath: path,
          mediaType: avatar ? 'model/gltf-binary' : 'application/json',
          body: source.file,
        });
      } catch (error) {
        if (writeRejected(error)) delete source.pendingPath;
        else if (!scope.signal.aborted && await pendingAsset(scope, source)) created.set(source, path);
        throw error;
      }
    }
    created.set(source, path);
    return { name, path };
  }

  const snapshot = pose && {
    weights: [...pose.weights], headRotVec: [...pose.headRotVec],
    leftEyeRotVec: [...pose.leftEyeRotVec], rightEyeRotVec: [...pose.rightEyeRotVec],
    eyeRotationsMeasured: pose.eyeRotationsMeasured,
  };
  let document: string | undefined;
  try {
    const entry: Project = {
      mirror, pose: snapshot, tick,
      avatar: 'url' in avatar ? { builtin: avatar.name } : await saveFile(avatar.asset, 'avatar'),
      motion: motion && await saveFile(motion, 'motion'),
    };
    scope.signal.throwIfAborted();
    document = JSON.stringify(entry);
    // From this point even a lost reply could leave a project referencing
    // these assets. A later save must never mistake them for abandoned files.
    for (const source of created.keys()) delete source.pendingPath;
    await assets.write({ relativePath, mediaType: 'application/json', body: new Blob([document]) });
  } catch (error) {
    scope.signal.throwIfAborted();
    if (!document || writeRejected(error)) {
      await Promise.all([...created].map(async ([source, path]) => {
        await assets.remove(path);
        delete source.pendingPath;
      }));
      throw error;
    }
    // A lost reply can mean the project already references these files.
    // Never roll them back if the final write is still in doubt.
    const saved = await readFile(scope, { path: relativePath, name: title }).catch(() => null);
    if (!saved || await saved.file.text() !== document) {
      throw new Error('Could not confirm the save. Check Projects before saving another copy.');
    }
  }
  for (const [source, path] of created) source.path = path;
}

export type OpenMode = 'project' | 'character' | 'motion';

export async function openProject(
  scope: NimiAppScope, ref: ProjectRef, builtins: Avatar[], mode: OpenMode
) {
  const { file } = await readFile(scope, { name: ref.title, path: ref.path });
  const project: Project = JSON.parse(await file.text());
  if (!project || typeof project !== 'object') throw invalid();
  const { avatar, motion, tick, mirror, pose } = project;
  const validFile = (f: SavedFile, kind: string) =>
    typeof f?.name === 'string' && typeof f.path === 'string' && f.path.startsWith(kind + '/');
  if (mode !== 'character' && (typeof mirror !== 'boolean' || !Number.isFinite(tick) || tick < 0
      || (motion !== null && !validFile(motion, 'motions')))) throw invalid();
  const source = mode !== 'character' && motion ? await readFile(scope, motion) : null;
  const track = source && parseMotion(await source.file.text());
  if (track && tick > track.durationTicks) throw invalid();
  if (mode === 'motion') {
    if (!source || !track) throw new Error('This project has no motion. Choose a project with a recording.');
    return { mode, source, track, tick, mirror } as const;
  }
  if (!avatar || typeof avatar !== 'object') throw invalid();
  let choice: Avatar;
  if ('builtin' in avatar) {
    const builtin = builtins.find(item => item.name === avatar.builtin);
    if (!builtin) throw invalid();
    choice = builtin;
  } else {
    if (!validFile(avatar, 'avatars')) throw invalid();
    choice = { name: avatar.name, asset: await readFile(scope, avatar) };
  }
  if (mode === 'character') return { mode, choice } as const;
  let state: ManualRigState | null = null;
  if (pose) {
    if (pose.eyeRotationsMeasured !== undefined && typeof pose.eyeRotationsMeasured !== 'boolean') throw invalid();
    const vector = (input: number[], size: number) => {
      if (!Array.isArray(input) || input.length !== size || !input.every(Number.isFinite)) throw invalid();
      return new Float32Array(input);
    };
    state = {
      weights: vector(pose.weights, 68), headRotVec: vector(pose.headRotVec, 3),
      leftEyeRotVec: vector(pose.leftEyeRotVec, 3), rightEyeRotVec: vector(pose.rightEyeRotVec, 3),
      eyeRotationsMeasured: pose.eyeRotationsMeasured,
    };
  }
  return { mode, choice, source, track, tick, mirror, state } as const;
}
