import fs from 'node:fs';
import { rawPreviewOf } from '../shared/protocol.ts';
import { OpenError, resolveOpenTarget } from './open.ts';
import { MAX_IMAGE_BYTES, WorkspaceError } from './workspace.ts';

export type LocalMediaKind = 'image' | 'video' | 'audio';

export interface LocalMediaFile {
  fd: number;
  absPath: string;
  mime: string;
  kind: LocalMediaKind;
  size: number;
  etag: string;
  mtimeMs: number;
}

const OPEN_FLAGS = process.platform === 'win32'
  ? fs.constants.O_RDONLY
  : fs.constants.O_RDONLY | fs.constants.O_NONBLOCK;

// Opens an existing local image, video, or audio file for desktop StreamView inline preview.
// Desktop loopback only: mobile.ts explicitly rejects /api/local-media with 403.
export function openLocalMedia(rawTarget: string, platform: NodeJS.Platform = process.platform): LocalMediaFile {
  if (typeof rawTarget !== 'string' || !rawTarget.trim()) {
    throw new WorkspaceError(400, '缺少媒体文件路径');
  }
  let resolvedPath: string;
  try {
    resolvedPath = resolveOpenTarget(rawTarget, platform).path;
  } catch (e) {
    if (e instanceof OpenError) throw new WorkspaceError(e.status, e.message);
    throw e;
  }
  // Reject NTFS alternate data streams (e.g. notes.txt:hidden.png) that would bypass extension checks.
  if (platform === 'win32' && resolvedPath.slice(2).includes(':')) {
    throw new WorkspaceError(400, '文件路径无效');
  }
  const preview = rawPreviewOf(resolvedPath);
  if (!preview || preview.kind === 'pdf') {
    throw new WorkspaceError(415, '只支持预览本地图片、视频和音频文件');
  }

  let fd: number;
  try {
    fd = fs.openSync(resolvedPath, OPEN_FLAGS);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'EISDIR') throw new WorkspaceError(400, '目标不是文件');
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new WorkspaceError(404, '文件不存在');
    throw new WorkspaceError(403, '无法读取文件（可能被占用或没有权限）');
  }

  try {
    const st = fs.fstatSync(fd, { bigint: true });
    if (!st.isFile()) throw new WorkspaceError(400, '目标不是普通文件');
    const size = Number(st.size);
    if (preview.kind === 'image' && size > MAX_IMAGE_BYTES) {
      throw new WorkspaceError(413, '图片体积过大');
    }
    const mtimeMs = Number(st.mtimeNs / 1_000_000n);
    const etag = `"${st.size.toString(16)}-${st.mtimeNs.toString(16)}"`;
    return {
      fd,
      absPath: resolvedPath,
      mime: preview.mime,
      kind: preview.kind,
      size,
      etag,
      mtimeMs,
    };
  } catch (e) {
    fs.closeSync(fd);
    throw e;
  }
}
