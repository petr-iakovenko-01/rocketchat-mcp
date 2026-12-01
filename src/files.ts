import { createWriteStream } from 'node:fs';
import { access, mkdir, rename, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import type { RcMessage } from './format.js';

export interface FileRef {
  name: string;
  /** Server path ("/file-upload/<id>/<name>") or absolute URL. */
  url: string;
  type?: string;
  size?: number;
}

const MIME_TYPES: Record<string, string> = {
  '.txt': 'text/plain',
  '.log': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.yaml': 'application/yaml',
  '.yml': 'application/yaml',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.7z': 'application/x-7z-compressed',
  '.rar': 'application/vnd.rar',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

export function guessMimeType(fileName: string): string {
  return MIME_TYPES[path.extname(fileName).toLowerCase()] ?? 'application/octet-stream';
}

export function defaultDownloadDir(): string {
  const fromEnv = process.env.ROCKETCHAT_DOWNLOAD_DIR?.trim();
  return fromEnv ? path.resolve(fromEnv) : path.join(os.homedir(), 'Downloads', 'rocketchat-mcp');
}

/** Makes a name safe for Windows/macOS/Linux file systems. */
export function sanitizeFileName(name: string): string {
  const cleaned = name
    .replace(/[<>:"/\\|?*\u0000-\u001F]/g, '_')
    .replace(/[. ]+$/, '')
    .trim();
  return cleaned || 'file';
}

function fileUploadPath(id: string, name: string): string {
  return `/file-upload/${encodeURIComponent(id)}/${encodeURIComponent(name)}`;
}

/** Files attached to a message (one entry per uploaded file, thumbnails skipped). */
export function fileRefsFromMessage(m: RcMessage): FileRef[] {
  const refs: FileRef[] = [];
  const seen = new Set<string>();
  const add = (ref: FileRef) => {
    if (seen.has(ref.url)) return;
    seen.add(ref.url);
    refs.push(ref);
  };
  const meta = new Map((m.files ?? (m.file ? [m.file] : [])).map((f) => [f._id, f]));

  for (const a of m.attachments ?? []) {
    if (!a.title_link || a.message_link) continue;
    if (!(a.title_link_download || a.type === 'file' || a.title_link.includes('/file-upload/'))) continue;
    const id = /\/file-upload\/([^/]+)\//.exec(a.title_link)?.[1];
    const f = id ? meta.get(decodeURIComponent(id)) : undefined;
    add({ name: a.title || f?.name || 'file', url: a.title_link, type: f?.type, size: f?.size });
  }
  if (refs.length === 0) {
    for (const f of meta.values()) {
      if (!f.name || /^thumb-/i.test(f.name)) continue;
      add({ name: f.name, url: fileUploadPath(f._id, f.name), type: f.type, size: f.size });
    }
  }
  return refs;
}

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/** "report.pdf" -> "report (1).pdf" while the target exists. */
async function uniquePath(dir: string, name: string): Promise<string> {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  let candidate = path.join(dir, name);
  for (let i = 1; await exists(candidate); i++) candidate = path.join(dir, `${stem} (${i})${ext}`);
  return candidate;
}

/** Streams an HTTP response body to disk (via a temp file, so partial downloads never look complete). */
export async function saveResponse(
  res: Response,
  dir: string,
  fileName: string,
  overwrite: boolean,
): Promise<{ path: string; bytes: number }> {
  await mkdir(dir, { recursive: true });
  const name = sanitizeFileName(fileName);
  const target = overwrite ? path.join(dir, name) : await uniquePath(dir, name);
  const tmp = `${target}.part-${process.pid}-${Date.now()}`;
  let bytes = 0;
  const body = Readable.fromWeb(res.body as unknown as WebReadableStream<Uint8Array>);
  body.on('data', (chunk: Buffer) => (bytes += chunk.length));
  try {
    await pipeline(body, createWriteStream(tmp));
    if (overwrite) await rm(target, { force: true });
    await rename(tmp, target);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
  return { path: target, bytes };
}

export function formatBytes(n: number | undefined): string {
  if (n === undefined) return '?';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${units[i]}`;
}
