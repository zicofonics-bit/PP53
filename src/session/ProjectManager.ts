import {
  PROJECT_PCM_BIT_DEPTH,
  PROJECT_SAMPLE_RATE,
  resolveSessionSampleRate,
  SessionSampleRate,
} from '../audio/AudioStandard';
import { encodePcmWav } from '../audio/wavEncoder';
import { CassetteState } from '../cassette/Cassette';
import { StoredCassetteBundle } from '../cassette/CassetteLibrary';
import { MachineId } from '../machines/Machine';
import { ChannelMixerState, normalizeLoadedSession, Tascam244Session } from './Session';

export interface DecodedWavAudio {
  sampleRate: number;
  numChannels: number;
  bitDepth: number;
  audioFormat: number;
  channels: Float32Array[];
}

export function decodePcmWav(buffer: ArrayBuffer): DecodedWavAudio {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < 44) {
    throw new Error('Archivo WAV inválido o truncado (< 44 bytes).');
  }
  const view = new DataView(buffer);
  const readTag = (offset: number): string =>
    String.fromCharCode(
      view.getUint8(offset),
      view.getUint8(offset + 1),
      view.getUint8(offset + 2),
      view.getUint8(offset + 3)
    );

  if (readTag(0) !== 'RIFF' || readTag(8) !== 'WAVE') {
    throw new Error('Encabezado RIFF/WAVE inválido.');
  }

  let audioFormat = 1;
  let numChannels = 1;
  let sampleRate = 48000;
  let bitDepth = 24;
  let fmtFound = false;
  let dataOffset = -1;
  let dataSize = 0;

  let offset = 12;
  const totalBytes = buffer.byteLength;
  while (offset + 8 <= totalBytes) {
    const chunkId = readTag(offset);
    const chunkSize = view.getUint32(offset + 4, true);
    const payloadOffset = offset + 8;
    const clampedSize = Math.max(0, Math.min(chunkSize, totalBytes - payloadOffset));

    if (chunkId === 'fmt ' && clampedSize >= 16) {
      fmtFound = true;
      audioFormat = view.getUint16(payloadOffset, true);
      numChannels = Math.max(1, view.getUint16(payloadOffset + 2, true));
      sampleRate = Math.max(8000, view.getUint32(payloadOffset + 4, true));
      bitDepth = view.getUint16(payloadOffset + 14, true);
    } else if (chunkId === 'data') {
      dataOffset = payloadOffset;
      dataSize = clampedSize;
    }

    const padded = chunkSize + (chunkSize % 2 === 1 ? 1 : 0);
    if (padded <= 0 && chunkSize === 0) {
      offset = payloadOffset;
    } else {
      offset = payloadOffset + padded;
    }
  }

  if (!fmtFound || dataOffset < 0) {
    throw new Error('El archivo WAV no contiene chunks fmt y data válidos.');
  }
  if (audioFormat !== 1 && audioFormat !== 3) {
    throw new Error(`Formato WAV no soportado (audioFormat=${audioFormat}). Se requiere PCM lineal o IEEE float.`);
  }
  if (bitDepth !== 16 && bitDepth !== 24 && bitDepth !== 32) {
    throw new Error(`Profundidad de bits no soportada (${bitDepth}-bit). Se admite 16, 24 o 32 bits.`);
  }

  const bytesPerSample = bitDepth / 8;
  const frameBytes = bytesPerSample * numChannels;
  const numFrames = frameBytes > 0 ? Math.floor(dataSize / frameBytes) : 0;
  const channels = Array.from({ length: numChannels }, () => new Float32Array(numFrames));

  let pos = dataOffset;
  if (audioFormat === 3 && bitDepth === 32) {
    for (let i = 0; i < numFrames; i++) {
      for (let ch = 0; ch < numChannels; ch++) {
        channels[ch][i] = view.getFloat32(pos, true);
        pos += 4;
      }
    }
  } else if (bitDepth === 32) {
    for (let i = 0; i < numFrames; i++) {
      for (let ch = 0; ch < numChannels; ch++) {
        const v = view.getInt32(pos, true);
        channels[ch][i] = v < 0 ? v / 0x80000000 : v / 0x7fffffff;
        pos += 4;
      }
    }
  } else if (bitDepth === 24) {
    for (let i = 0; i < numFrames; i++) {
      for (let ch = 0; ch < numChannels; ch++) {
        const b0 = view.getUint8(pos);
        const b1 = view.getUint8(pos + 1);
        const b2 = view.getUint8(pos + 2);
        let signed = b0 | (b1 << 8) | (b2 << 16);
        if (signed & 0x800000) signed |= ~0xffffff;
        channels[ch][i] = signed < 0 ? signed / 0x800000 : signed / 0x7fffff;
        pos += 3;
      }
    }
  } else {
    for (let i = 0; i < numFrames; i++) {
      for (let ch = 0; ch < numChannels; ch++) {
        const v = view.getInt16(pos, true);
        channels[ch][i] = v < 0 ? v / 0x8000 : v / 0x7fff;
        pos += 2;
      }
    }
  }

  return {
    sampleRate,
    numChannels,
    bitDepth,
    audioFormat,
    channels,
  };
}

export interface ProjectTrackFileEntry {
  trackNumber: number;
  relativePath: string; // e.g. "Audio/Track_01.wav"
  sampleRate: SessionSampleRate;
  sampleCount: number;
  durationSeconds: number;
  bitDepth: 24;
  present: boolean;
  hasSignal: boolean;
  checksum: string;
}

export interface ProjectHardwareRoutingEntry {
  channelNumber: number;
  inputSelect: ChannelMixerState['inputSelect'];
  audioInputDeviceId: string;
  audioInputDeviceLabel: string;
  audioInputChannel: number;
  recArmed: boolean;
}

export interface ProjectBackupEntry {
  id: string;
  relativePath: string;
  createdAtIso: string;
  contentHash: string;
  sampleRate: SessionSampleRate;
}

export interface CaseProjectManifest {
  packageType: 'case-project-manifest';
  schemaVersion: 1;
  projectId: string;
  name: string;
  machineId: MachineId;
  sampleRate: SessionSampleRate;
  createdAtIso: string;
  updatedAtIso: string;
  storageMode: 'directory' | 'indexeddb' | 'portable';
  autosaveEnabled: boolean;
  lastBackupId?: string;
  lastBackupContentHash?: string;
  contentHash: string;
  trackFiles: ProjectTrackFileEntry[];
  audioRoutingSnapshot: ProjectHardwareRoutingEntry[];
  session: Tascam244Session;
  cassette: CassetteState;
  secondaryCassette?: StoredCassetteBundle | null;
}

export interface PortableCaseProjectBundle {
  packageType: 'case-portable-project';
  schemaVersion: 1;
  manifest: CaseProjectManifest;
  /** Base64-encoded 24-bit PCM WAV files keyed by relativePath ("Audio/Track_01.wav") */
  audioWavBase64: Record<string, string>;
  backups?: Array<{
    entry: ProjectBackupEntry;
    bundleJson?: string;
  }>;
}

export interface MissingProjectAudioTrack {
  trackNumber: number;
  relativePath: string;
  reason: string;
}

export interface MissingProjectDevice {
  channelNumber: number;
  deviceId: string;
  deviceLabel: string;
  physicalChannel: number;
}

export interface ProjectOpenInspection {
  ok: boolean;
  manifest: CaseProjectManifest;
  missingAudioTracks: MissingProjectAudioTrack[];
  missingDevices: MissingProjectDevice[];
  warnings: string[];
  availableBackups: ProjectBackupEntry[];
}

export interface ProjectDirectoryAdapter {
  readonly kind: 'browser-fsa' | 'memory';
  readonly name: string;
  readText(relativePath: string): Promise<string | null>;
  readBinary(relativePath: string): Promise<ArrayBuffer | null>;
  writeText(relativePath: string, content: string): Promise<void>;
  writeBinary(relativePath: string, data: ArrayBuffer | Uint8Array): Promise<void>;
  listFiles(dirRelativePath: string): Promise<string[]>;
  exists(relativePath: string): Promise<boolean>;
}

interface FileSystemWritableLike {
  write(data: string | BufferSource): Promise<void>;
  close(): Promise<void>;
}

interface FileSystemFileHandleLike {
  kind: 'file';
  name: string;
  getFile(): Promise<File>;
  createWritable(): Promise<FileSystemWritableLike>;
}

export interface FileSystemDirectoryHandleLike {
  kind: 'directory';
  name: string;
  getDirectoryHandle(
    name: string,
    options?: { create?: boolean }
  ): Promise<FileSystemDirectoryHandleLike>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<FileSystemFileHandleLike>;
  entries?: () => AsyncIterable<[string, { kind: 'file' | 'directory'; name: string }]>;
}

function splitRelativePath(relativePath: string): { dirs: string[]; fileName: string } {
  const parts = relativePath
    .split('/')
    .map((p) => p.trim())
    .filter((p) => p.length > 0 && p !== '.');
  if (parts.length === 0) {
    throw new Error('Ruta relativa vacía.');
  }
  const fileName = parts[parts.length - 1];
  return { dirs: parts.slice(0, -1), fileName };
}

export function isFileSystemDirectoryPickerSupported(): boolean {
  if (typeof window === 'undefined') return false;
  const win = window as unknown as { showDirectoryPicker?: unknown };
  return typeof win.showDirectoryPicker === 'function';
}

export async function pickProjectDirectoryWithBrowserUi(): Promise<ProjectDirectoryAdapter | null> {
  if (!isFileSystemDirectoryPickerSupported()) {
    throw new Error(
      'Este navegador no admite acceso directo a carpetas (File System Access API). Usá almacenamiento local o paquete portable .caseproj.json.'
    );
  }
  const win = window as unknown as {
    showDirectoryPicker: (opts?: { mode?: 'read' | 'readwrite' }) => Promise<FileSystemDirectoryHandleLike>;
  };
  try {
    const handle = await win.showDirectoryPicker({ mode: 'readwrite' });
    return createBrowserDirectoryAdapter(handle);
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      return null;
    }
    throw err;
  }
}

export function createBrowserDirectoryAdapter(
  rootHandle: FileSystemDirectoryHandleLike
): ProjectDirectoryAdapter {
  const navigateDir = async (dirs: string[], create: boolean): Promise<FileSystemDirectoryHandleLike | null> => {
    let current = rootHandle;
    for (const d of dirs) {
      try {
        current = await current.getDirectoryHandle(d, { create });
      } catch {
        return null;
      }
    }
    return current;
  };

  return {
    kind: 'browser-fsa',
    name: rootHandle.name || 'Proyecto C.A.S.E.',
    async readText(relativePath: string): Promise<string | null> {
      const { dirs, fileName } = splitRelativePath(relativePath);
      const dir = await navigateDir(dirs, false);
      if (!dir) return null;
      try {
        const fh = await dir.getFileHandle(fileName, { create: false });
        const file = await fh.getFile();
        return await file.text();
      } catch {
        return null;
      }
    },
    async readBinary(relativePath: string): Promise<ArrayBuffer | null> {
      const { dirs, fileName } = splitRelativePath(relativePath);
      const dir = await navigateDir(dirs, false);
      if (!dir) return null;
      try {
        const fh = await dir.getFileHandle(fileName, { create: false });
        const file = await fh.getFile();
        return await file.arrayBuffer();
      } catch {
        return null;
      }
    },
    async writeText(relativePath: string, content: string): Promise<void> {
      const { dirs, fileName } = splitRelativePath(relativePath);
      const dir = await navigateDir(dirs, true);
      if (!dir) throw new Error(`No se pudo crear carpeta para ${relativePath}`);
      const fh = await dir.getFileHandle(fileName, { create: true });
      const writable = await fh.createWritable();
      await writable.write(content);
      await writable.close();
    },
    async writeBinary(relativePath: string, data: ArrayBuffer | Uint8Array): Promise<void> {
      const { dirs, fileName } = splitRelativePath(relativePath);
      const dir = await navigateDir(dirs, true);
      if (!dir) throw new Error(`No se pudo crear carpeta para ${relativePath}`);
      const fh = await dir.getFileHandle(fileName, { create: true });
      const writable = await fh.createWritable();
      const bytes = data instanceof Uint8Array ? new Uint8Array(data) : new Uint8Array(data);
      await writable.write(bytes);
      await writable.close();
    },
    async listFiles(dirRelativePath: string): Promise<string[]> {
      const cleanDirs = dirRelativePath
        .split('/')
        .map((p) => p.trim())
        .filter((p) => p.length > 0 && p !== '.');
      const dir = await navigateDir(cleanDirs, false);
      if (!dir || typeof dir.entries !== 'function') return [];
      const out: string[] = [];
      for await (const [entryName, handle] of dir.entries()) {
        if (handle.kind === 'file') out.push(entryName);
      }
      return out.sort();
    },
    async exists(relativePath: string): Promise<boolean> {
      const { dirs, fileName } = splitRelativePath(relativePath);
      const dir = await navigateDir(dirs, false);
      if (!dir) return false;
      try {
        await dir.getFileHandle(fileName, { create: false });
        return true;
      } catch {
        return false;
      }
    },
  };
}

export interface MemoryProjectDirectoryAdapter extends ProjectDirectoryAdapter {
  deleteFile(relativePath: string): void;
  getFileMap(): Map<string, Uint8Array>;
}

export function createMemoryDirectoryAdapter(name = 'Proyecto_Memoria'): MemoryProjectDirectoryAdapter {
  const files = new Map<string, Uint8Array>();
  const normalize = (p: string) =>
    p
      .split('/')
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && s !== '.')
      .join('/');

  return {
    kind: 'memory',
    name,
    async readText(relativePath: string): Promise<string | null> {
      const bytes = files.get(normalize(relativePath));
      if (!bytes) return null;
      return new TextDecoder().decode(bytes);
    },
    async readBinary(relativePath: string): Promise<ArrayBuffer | null> {
      const bytes = files.get(normalize(relativePath));
      if (!bytes) return null;
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      return copy.buffer;
    },
    async writeText(relativePath: string, content: string): Promise<void> {
      files.set(normalize(relativePath), new TextEncoder().encode(content));
    },
    async writeBinary(relativePath: string, data: ArrayBuffer | Uint8Array): Promise<void> {
      const src = data instanceof Uint8Array ? data : new Uint8Array(data);
      const copy = new Uint8Array(src.byteLength);
      copy.set(src);
      files.set(normalize(relativePath), copy);
    },
    async listFiles(dirRelativePath: string): Promise<string[]> {
      const prefix = normalize(dirRelativePath);
      const prefixWithSlash = prefix ? `${prefix}/` : '';
      const out: string[] = [];
      for (const key of files.keys()) {
        if (!prefixWithSlash) {
          if (!key.includes('/')) out.push(key);
        } else if (key.startsWith(prefixWithSlash)) {
          const rest = key.slice(prefixWithSlash.length);
          if (!rest.includes('/')) out.push(rest);
        }
      }
      return out.sort();
    },
    async exists(relativePath: string): Promise<boolean> {
      return files.has(normalize(relativePath));
    },
    deleteFile(relativePath: string): void {
      files.delete(normalize(relativePath));
    },
    getFileMap(): Map<string, Uint8Array> {
      return files;
    },
  };
}

function fnv1aHexBytes(bytes: Uint8Array): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < bytes.length; i++) {
    h1 ^= bytes[i];
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= bytes[i] ^ (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

function fnv1aHexString(str: string): string {
  return fnv1aHexBytes(new TextEncoder().encode(str));
}

function bufferHasSignal(buf: Float32Array): boolean {
  for (let i = 0; i < buf.length; i++) {
    if (Math.abs(buf[i]) > 1e-7) return true;
  }
  return false;
}

export function formatTrackWavRelativePath(trackNumber: number): string {
  return `Audio/Track_${String(trackNumber).padStart(2, '0')}.wav`;
}

export function buildAudioRoutingSnapshot(
  session: Tascam244Session,
  detectedDevices: ReadonlyArray<{ deviceId: string; label: string }>
): ProjectHardwareRoutingEntry[] {
  return session.mixer.channels.map((ch, idx) => {
    const devId = ch.audioInputDeviceId ?? 'default';
    const found = detectedDevices.find((d) => d.deviceId === devId);
    const label =
      found?.label ??
      (devId === 'test-synth'
        ? 'Sinte de prueba interno'
        : devId === 'default'
          ? 'Entrada predeterminada'
          : devId);
    return {
      channelNumber: idx + 1,
      inputSelect: ch.inputSelect,
      audioInputDeviceId: devId,
      audioInputDeviceLabel: label,
      audioInputChannel: ch.audioInputChannel ?? 1,
      recArmed: ch.recArmed !== false,
    };
  });
}

export interface SaveProjectPayload {
  projectId: string;
  name: string;
  machineId: MachineId;
  sampleRate: SessionSampleRate;
  createdAtIso?: string;
  storageMode: 'directory' | 'indexeddb' | 'portable';
  autosaveEnabled: boolean;
  lastBackupId?: string;
  lastBackupContentHash?: string;
  session: Tascam244Session;
  cassette: CassetteState;
  secondaryCassette?: StoredCassetteBundle | null;
  trackBuffers: ReadonlyArray<Float32Array>;
  detectedDevices: ReadonlyArray<{ deviceId: string; label: string }>;
  createBackup?: boolean;
}

export interface SaveProjectResult {
  manifest: CaseProjectManifest;
  backupCreated: boolean;
  skippedDuplicateBackup: boolean;
  backupEntry?: ProjectBackupEntry;
  wavFiles: Array<{ relativePath: string; arrayBuffer: ArrayBuffer; checksum: string }>;
}

function computeCanonicalManifestHash(
  payload: SaveProjectPayload,
  trackEntries: ProjectTrackFileEntry[]
): string {
  const sessionClone = JSON.parse(JSON.stringify(payload.session)) as Tascam244Session;
  // Ignore volatile timestamps/history ticks when checking whether state actually changed
  if (sessionClone.productionMetadata) {
    sessionClone.productionMetadata.updatedAtIso = '';
  }
  const canonical = JSON.stringify({
    name: payload.name,
    machineId: payload.machineId,
    sampleRate: payload.sampleRate,
    session: sessionClone,
    cassetteId: payload.cassette.id,
    cassetteLabel: payload.cassette.shellState.label,
    cassetteFormulation: payload.cassette.formulationId,
    cassetteWriteProtected: Boolean(payload.cassette.shellState.writeProtected),
    tracks: trackEntries.map((t) => ({
      n: t.trackNumber,
      len: t.sampleCount,
      sr: t.sampleRate,
      c: t.checksum,
    })),
  });
  return fnv1aHexString(canonical);
}

export function buildProjectSaveArtifacts(payload: SaveProjectPayload): {
  manifest: CaseProjectManifest;
  wavFiles: Array<{ relativePath: string; arrayBuffer: ArrayBuffer; checksum: string }>;
} {
  const sampleRate = resolveSessionSampleRate(payload.sampleRate, PROJECT_SAMPLE_RATE);
  const nowIso = new Date().toISOString();
  const trackCount = Math.max(4, payload.trackBuffers.length);
  const trackFiles: ProjectTrackFileEntry[] = [];
  const wavFiles: Array<{ relativePath: string; arrayBuffer: ArrayBuffer; checksum: string }> = [];

  for (let i = 0; i < trackCount; i++) {
    const trackNumber = i + 1;
    const relativePath = formatTrackWavRelativePath(trackNumber);
    const pcm = payload.trackBuffers[i] ?? new Float32Array(0);
    const stableExportDate =
      payload.session.productionMetadata?.updatedAtIso ||
      payload.createdAtIso ||
      '2026-01-01T00:00:00.000Z';
    const wavBuf = encodePcmWav([pcm], sampleRate, {
      bitDepth: PROJECT_PCM_BIT_DEPTH,
      dither: false,
      metadata: {
        projectName: payload.name,
        mixName: `Track ${String(trackNumber).padStart(2, '0')}`,
        exportDateIso: stableExportDate,
      },
    });
    const checksum = fnv1aHexBytes(
      new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength)
    );
    wavFiles.push({ relativePath, arrayBuffer: wavBuf, checksum });
    trackFiles.push({
      trackNumber,
      relativePath,
      sampleRate,
      sampleCount: pcm.length,
      durationSeconds: pcm.length / sampleRate,
      bitDepth: 24,
      present: true,
      hasSignal: bufferHasSignal(pcm),
      checksum,
    });
  }

  const contentHash = computeCanonicalManifestHash(payload, trackFiles);
  const cleanSession: Tascam244Session = {
    ...(JSON.parse(JSON.stringify(payload.session)) as Tascam244Session),
    sampleRate,
    productionMetadata: {
      ...payload.session.productionMetadata,
      title: payload.name,
      updatedAtIso: nowIso,
    },
  };

  const manifest: CaseProjectManifest = {
    packageType: 'case-project-manifest',
    schemaVersion: 1,
    projectId: payload.projectId,
    name: payload.name,
    machineId: payload.machineId,
    sampleRate,
    createdAtIso: payload.createdAtIso ?? nowIso,
    updatedAtIso: nowIso,
    storageMode: payload.storageMode,
    autosaveEnabled: payload.autosaveEnabled,
    lastBackupId: payload.lastBackupId,
    lastBackupContentHash: payload.lastBackupContentHash,
    contentHash,
    trackFiles,
    audioRoutingSnapshot: buildAudioRoutingSnapshot(cleanSession, payload.detectedDevices),
    session: cleanSession,
    cassette: JSON.parse(JSON.stringify(payload.cassette)) as CassetteState,
    secondaryCassette: payload.secondaryCassette
      ? (JSON.parse(JSON.stringify(payload.secondaryCassette)) as StoredCassetteBundle)
      : null,
  };

  return { manifest, wavFiles };
}

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  if (typeof btoa === 'function') {
    return btoa(binary);
  }
  return Buffer.from(bytes).toString('base64');
}

function base64ToArrayBuffer(b64: string): ArrayBuffer {
  if (typeof atob === 'function') {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out.buffer;
  }
  const buf = Buffer.from(b64, 'base64');
  const out = new Uint8Array(buf.byteLength);
  out.set(buf);
  return out.buffer;
}

export function serializePortableProjectBundle(
  manifest: CaseProjectManifest,
  wavFiles: ReadonlyArray<{ relativePath: string; arrayBuffer: ArrayBuffer }>
): PortableCaseProjectBundle {
  const audioWavBase64: Record<string, string> = {};
  for (const wf of wavFiles) {
    audioWavBase64[wf.relativePath] = arrayBufferToBase64(wf.arrayBuffer);
  }
  return {
    packageType: 'case-portable-project',
    schemaVersion: 1,
    manifest,
    audioWavBase64,
  };
}

export async function saveProjectToDirectory(
  adapter: ProjectDirectoryAdapter,
  payload: SaveProjectPayload
): Promise<SaveProjectResult> {
  const { manifest, wavFiles } = buildProjectSaveArtifacts({
    ...payload,
    storageMode: 'directory',
  });

  // Check latest existing backup in Backups/ to avoid duplicate snapshots
  const existingBackupFiles = await adapter.listFiles('Backups');
  let latestExistingHash = payload.lastBackupContentHash;
  if (!latestExistingHash && existingBackupFiles.length > 0) {
    const latestName = existingBackupFiles[existingBackupFiles.length - 1];
    const latestRaw = await adapter.readText(`Backups/${latestName}`);
    if (latestRaw) {
      try {
        const parsed = JSON.parse(latestRaw) as PortableCaseProjectBundle;
        latestExistingHash = parsed?.manifest?.contentHash;
      } catch {
        // ignore corrupted prior backup
      }
    }
  }

  const shouldCreateBackup = Boolean(payload.createBackup);
  const isDuplicateBackup =
    shouldCreateBackup && Boolean(latestExistingHash && latestExistingHash === manifest.contentHash);

  let backupEntry: ProjectBackupEntry | undefined;
  let backupCreated = false;

  if (shouldCreateBackup && !isDuplicateBackup) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupId = `bkp-${stamp}-${manifest.contentHash.slice(0, 6)}`;
    const backupPath = `Backups/${backupId}.caseproj.json`;
    manifest.lastBackupId = backupId;
    manifest.lastBackupContentHash = manifest.contentHash;
    const backupBundle = serializePortableProjectBundle(manifest, wavFiles);
    await adapter.writeText(backupPath, JSON.stringify(backupBundle, null, 2));
    backupCreated = true;
    backupEntry = {
      id: backupId,
      relativePath: backupPath,
      createdAtIso: manifest.updatedAtIso,
      contentHash: manifest.contentHash,
      sampleRate: manifest.sampleRate,
    };
  } else if (latestExistingHash) {
    manifest.lastBackupContentHash = latestExistingHash;
  }

  for (const wf of wavFiles) {
    await adapter.writeBinary(wf.relativePath, wf.arrayBuffer);
  }
  await adapter.writeText('Session/Proyecto.case', JSON.stringify(manifest, null, 2));

  return {
    manifest,
    backupCreated,
    skippedDuplicateBackup: shouldCreateBackup && isDuplicateBackup,
    backupEntry,
    wavFiles,
  };
}

export async function saveProjectCopyToDirectory(
  targetAdapter: ProjectDirectoryAdapter,
  payload: Omit<SaveProjectPayload, 'projectId' | 'createdAtIso' | 'lastBackupId' | 'lastBackupContentHash'> & {
    newName: string;
  }
): Promise<SaveProjectResult> {
  const newProjectId = `proj-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const nowIso = new Date().toISOString();
  const clonedSession = JSON.parse(JSON.stringify(payload.session)) as Tascam244Session;
  clonedSession.id = `sess-${newProjectId}`;
  clonedSession.productionMetadata = {
    ...clonedSession.productionMetadata,
    title: payload.newName,
    createdAtIso: nowIso,
    updatedAtIso: nowIso,
  };
  return saveProjectToDirectory(targetAdapter, {
    ...payload,
    projectId: newProjectId,
    name: payload.newName,
    createdAtIso: nowIso,
    session: clonedSession,
    createBackup: true,
  });
}

export function findMissingHardwareDevices(
  routingSnapshot: ReadonlyArray<ProjectHardwareRoutingEntry>,
  availableInputDevices: ReadonlyArray<{ deviceId: string; label: string; isVirtual?: boolean }>
): MissingProjectDevice[] {
  const missing: MissingProjectDevice[] = [];
  for (const entry of routingSnapshot) {
    const id = entry.audioInputDeviceId;
    if (!id || id === 'default' || id === 'test-synth') continue;
    const found = availableInputDevices.some((d) => d.deviceId === id);
    if (!found) {
      missing.push({
        channelNumber: entry.channelNumber,
        deviceId: id,
        deviceLabel: entry.audioInputDeviceLabel || id,
        physicalChannel: entry.audioInputChannel,
      });
    }
  }
  return missing;
}

export async function openProjectFromDirectory(
  adapter: ProjectDirectoryAdapter,
  availableInputDevices: ReadonlyArray<{ deviceId: string; label: string; isVirtual?: boolean }>
): Promise<{
  inspection: ProjectOpenInspection;
  trackBuffers: Array<Float32Array | null>;
}> {
  const rawManifest = await adapter.readText('Session/Proyecto.case');
  if (!rawManifest) {
    throw new Error('No se encontró el archivo Session/Proyecto.case en la carpeta seleccionada.');
  }
  let parsed: CaseProjectManifest;
  try {
    parsed = JSON.parse(rawManifest) as CaseProjectManifest;
  } catch {
    throw new Error('El archivo Session/Proyecto.case está dañado o no es JSON válido.');
  }
  if (!parsed || parsed.packageType !== 'case-project-manifest' || !parsed.session || !parsed.cassette) {
    throw new Error('Formato de proyecto C.A.S.E. inválido en Session/Proyecto.case.');
  }

  const normalizedSession = normalizeLoadedSession(parsed.session);
  const sampleRate = resolveSessionSampleRate(parsed.sampleRate ?? normalizedSession.sampleRate, PROJECT_SAMPLE_RATE);
  normalizedSession.sampleRate = sampleRate;

  const missingAudioTracks: MissingProjectAudioTrack[] = [];
  const warnings: string[] = [];
  const trackEntries = parsed.trackFiles?.length
    ? parsed.trackFiles
    : [1, 2, 3, 4].map((n) => ({
        trackNumber: n,
        relativePath: formatTrackWavRelativePath(n),
        sampleRate,
        sampleCount: 0,
        durationSeconds: 0,
        bitDepth: 24 as const,
        present: false,
        hasSignal: false,
        checksum: '',
      }));

  const trackBuffers: Array<Float32Array | null> = [];
  for (const tf of trackEntries) {
    const bin = await adapter.readBinary(tf.relativePath);
    if (!bin) {
      trackBuffers.push(null);
      if (tf.hasSignal || tf.sampleCount > 0 || tf.present) {
        missingAudioTracks.push({
          trackNumber: tf.trackNumber,
          relativePath: tf.relativePath,
          reason: 'Archivo WAV faltante en la carpeta Audio/',
        });
        warnings.push(`Falta archivo de audio esperado: ${tf.relativePath} (Pista ${tf.trackNumber}).`);
      }
      continue;
    }
    try {
      const decoded = decodePcmWav(bin);
      trackBuffers.push(decoded.channels[0] ?? new Float32Array(0));
    } catch (err) {
      trackBuffers.push(null);
      const reason = err instanceof Error ? err.message : 'WAV ilegible';
      missingAudioTracks.push({
        trackNumber: tf.trackNumber,
        relativePath: tf.relativePath,
        reason,
      });
      warnings.push(`No se pudo decodificar ${tf.relativePath}: ${reason}`);
    }
  }

  const routingSnapshot =
    parsed.audioRoutingSnapshot && parsed.audioRoutingSnapshot.length > 0
      ? parsed.audioRoutingSnapshot
      : buildAudioRoutingSnapshot(normalizedSession, []);
  const missingDevices = findMissingHardwareDevices(routingSnapshot, availableInputDevices);
  for (const md of missingDevices) {
    warnings.push(
      `Dispositivo de hardware ausente en CH ${md.channelNumber}: "${md.deviceLabel}" (Entrada física ${md.physicalChannel}). Asignación preservada.`
    );
  }

  const backupNames = await adapter.listFiles('Backups');
  const availableBackups: ProjectBackupEntry[] = [];
  for (const name of backupNames) {
    const rel = `Backups/${name}`;
    const text = await adapter.readText(rel);
    if (!text) continue;
    try {
      const b = JSON.parse(text) as PortableCaseProjectBundle;
      if (b?.manifest) {
        availableBackups.push({
          id: b.manifest.lastBackupId ?? name.replace(/\.caseproj\.json$/i, ''),
          relativePath: rel,
          createdAtIso: b.manifest.updatedAtIso,
          contentHash: b.manifest.contentHash,
          sampleRate: b.manifest.sampleRate,
        });
      }
    } catch {
      // skip invalid backup
    }
  }

  return {
    inspection: {
      ok: missingAudioTracks.length === 0 && missingDevices.length === 0,
      manifest: {
        ...parsed,
        sampleRate,
        session: normalizedSession,
        audioRoutingSnapshot: routingSnapshot,
      },
      missingAudioTracks,
      missingDevices,
      warnings,
      availableBackups,
    },
    trackBuffers,
  };
}

export function parsePortableProjectBundle(
  rawJson: string,
  availableInputDevices: ReadonlyArray<{ deviceId: string; label: string; isVirtual?: boolean }>
): {
  inspection: ProjectOpenInspection;
  trackBuffers: Array<Float32Array | null>;
} {
  let parsed: PortableCaseProjectBundle;
  try {
    parsed = JSON.parse(rawJson) as PortableCaseProjectBundle;
  } catch {
    throw new Error('El paquete .caseproj.json no es un JSON válido.');
  }
  if (!parsed || parsed.packageType !== 'case-portable-project' || !parsed.manifest) {
    throw new Error('El archivo seleccionado no corresponde a un paquete de proyecto C.A.S.E.');
  }
  const manifest = parsed.manifest;
  const normalizedSession = normalizeLoadedSession(manifest.session);
  const sampleRate = resolveSessionSampleRate(manifest.sampleRate ?? normalizedSession.sampleRate, PROJECT_SAMPLE_RATE);
  normalizedSession.sampleRate = sampleRate;

  const missingAudioTracks: MissingProjectAudioTrack[] = [];
  const warnings: string[] = [];
  const trackBuffers: Array<Float32Array | null> = [];

  for (const tf of manifest.trackFiles ?? []) {
    const b64 = parsed.audioWavBase64?.[tf.relativePath];
    if (!b64) {
      trackBuffers.push(null);
      if (tf.hasSignal || tf.sampleCount > 0) {
        missingAudioTracks.push({
          trackNumber: tf.trackNumber,
          relativePath: tf.relativePath,
          reason: 'Audio ausente dentro del paquete portable',
        });
        warnings.push(`Falta ${tf.relativePath} en el paquete portable.`);
      }
      continue;
    }
    try {
      const decoded = decodePcmWav(base64ToArrayBuffer(b64));
      trackBuffers.push(decoded.channels[0] ?? new Float32Array(0));
    } catch (err) {
      trackBuffers.push(null);
      const reason = err instanceof Error ? err.message : 'WAV corrupto';
      missingAudioTracks.push({
        trackNumber: tf.trackNumber,
        relativePath: tf.relativePath,
        reason,
      });
      warnings.push(`Error decodificando ${tf.relativePath}: ${reason}`);
    }
  }

  const routingSnapshot =
    manifest.audioRoutingSnapshot && manifest.audioRoutingSnapshot.length > 0
      ? manifest.audioRoutingSnapshot
      : buildAudioRoutingSnapshot(normalizedSession, []);
  const missingDevices = findMissingHardwareDevices(routingSnapshot, availableInputDevices);
  for (const md of missingDevices) {
    warnings.push(
      `Dispositivo de hardware ausente en CH ${md.channelNumber}: "${md.deviceLabel}" (Entrada física ${md.physicalChannel}). Asignación preservada.`
    );
  }

  return {
    inspection: {
      ok: missingAudioTracks.length === 0 && missingDevices.length === 0,
      manifest: {
        ...manifest,
        sampleRate,
        session: normalizedSession,
        audioRoutingSnapshot: routingSnapshot,
      },
      missingAudioTracks,
      missingDevices,
      warnings,
      availableBackups: (parsed.backups ?? []).map((b) => b.entry),
    },
    trackBuffers,
  };
}

// =============================================================================
// IndexedDB / Memory Fallback Store for Recent Projects & Deduplicated Backups
// =============================================================================

export interface StoredLocalProjectRecord {
  projectId: string;
  name: string;
  machineId: MachineId;
  sampleRate: SessionSampleRate;
  updatedAtIso: string;
  bundle: PortableCaseProjectBundle;
  backups: Array<{
    entry: ProjectBackupEntry;
    bundle: PortableCaseProjectBundle;
  }>;
}

const PROJECTS_DB_NAME = 'case_projects_v1';
const PROJECTS_DB_VERSION = 1;
const STORE_PROJECTS = 'projects';

const memoryProjectsFallback = new Map<string, StoredLocalProjectRecord>();
let cachedProjectsDbPromise: Promise<IDBDatabase> | null = null;

function openProjectsDb(): Promise<IDBDatabase> {
  if (cachedProjectsDbPromise) return cachedProjectsDbPromise;
  cachedProjectsDbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(PROJECTS_DB_NAME, PROJECTS_DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_PROJECTS)) {
        db.createObjectStore(STORE_PROJECTS, { keyPath: 'projectId' });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onclose = () => {
        cachedProjectsDbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      cachedProjectsDbPromise = null;
      reject(req.error);
    };
  });
  return cachedProjectsDbPromise;
}

export async function saveLocalProjectRecord(
  payload: SaveProjectPayload
): Promise<{
  record: StoredLocalProjectRecord;
  backupCreated: boolean;
  skippedDuplicateBackup: boolean;
}> {
  const { manifest, wavFiles } = buildProjectSaveArtifacts({
    ...payload,
    storageMode: 'indexeddb',
  });
  const bundle = serializePortableProjectBundle(manifest, wavFiles);
  const existing = await getLocalProjectRecord(payload.projectId);
  const backups = existing ? [...existing.backups] : [];
  const lastBackupHash = backups.length > 0 ? backups[backups.length - 1].entry.contentHash : undefined;

  let backupCreated = false;
  let skippedDuplicateBackup = false;
  if (payload.createBackup) {
    if (lastBackupHash && lastBackupHash === manifest.contentHash) {
      skippedDuplicateBackup = true;
    } else {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const id = `bkp-${stamp}-${manifest.contentHash.slice(0, 6)}`;
      manifest.lastBackupId = id;
      manifest.lastBackupContentHash = manifest.contentHash;
      const bkpEntry: ProjectBackupEntry = {
        id,
        relativePath: `Backups/${id}.caseproj.json`,
        createdAtIso: manifest.updatedAtIso,
        contentHash: manifest.contentHash,
        sampleRate: manifest.sampleRate,
      };
      backups.push({
        entry: bkpEntry,
        bundle: serializePortableProjectBundle(manifest, wavFiles),
      });
      // Keep bounded backup history (latest 20 snapshots)
      if (backups.length > 20) {
        backups.splice(0, backups.length - 20);
      }
      backupCreated = true;
    }
  }

  const record: StoredLocalProjectRecord = {
    projectId: manifest.projectId,
    name: manifest.name,
    machineId: manifest.machineId,
    sampleRate: manifest.sampleRate,
    updatedAtIso: manifest.updatedAtIso,
    bundle,
    backups,
  };

  if (typeof indexedDB === 'undefined') {
    memoryProjectsFallback.set(record.projectId, record);
    return { record, backupCreated, skippedDuplicateBackup };
  }

  const db = await openProjectsDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_PROJECTS, 'readwrite');
    tx.objectStore(STORE_PROJECTS).put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  return { record, backupCreated, skippedDuplicateBackup };
}

export async function getLocalProjectRecord(
  projectId: string
): Promise<StoredLocalProjectRecord | null> {
  if (typeof indexedDB === 'undefined') {
    return memoryProjectsFallback.get(projectId) ?? null;
  }
  const db = await openProjectsDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_PROJECTS, 'readonly');
    const req = tx.objectStore(STORE_PROJECTS).get(projectId);
    req.onsuccess = () => resolve((req.result as StoredLocalProjectRecord | undefined) ?? null);
    req.onerror = () => reject(req.error);
  });
}

export async function listLocalProjectRecords(): Promise<StoredLocalProjectRecord[]> {
  if (typeof indexedDB === 'undefined') {
    return Array.from(memoryProjectsFallback.values()).sort((a, b) =>
      b.updatedAtIso.localeCompare(a.updatedAtIso)
    );
  }
  const db = await openProjectsDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_PROJECTS, 'readonly');
    const req = tx.objectStore(STORE_PROJECTS).getAll();
    req.onsuccess = () => {
      const list = (req.result as StoredLocalProjectRecord[]) || [];
      list.sort((a, b) => b.updatedAtIso.localeCompare(a.updatedAtIso));
      resolve(list);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function deleteLocalProjectRecord(projectId: string): Promise<void> {
  if (typeof indexedDB === 'undefined') {
    memoryProjectsFallback.delete(projectId);
    return;
  }
  const db = await openProjectsDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_PROJECTS, 'readwrite');
    tx.objectStore(STORE_PROJECTS).delete(projectId);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}
