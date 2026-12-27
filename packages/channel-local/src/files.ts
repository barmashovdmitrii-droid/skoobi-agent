// Photos and documents the owner sends with a question.
import { createHash, randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import { Transform, type Readable } from 'stream';
import { pipeline } from 'stream/promises';

import {
  documentPlaceholder,
  extractDocumentPreview,
  safeTelegramDocumentName,
  type TelegramDocumentResult,
} from '@skoobi/channel-telegram/document-telegram';
import { logger } from '@skoobi/shared/logger';

import {
  PARTIAL_UPLOAD_PREFIX,
  type LocalChatTranscript,
  type StoredChatFile,
  type UploadOutcome,
} from './transcript.js';

/** The same as a Telegram bot can receive. */
export const MAX_FILE_BYTES = 20 * 1024 * 1024;

/** The formats the engine shows to the model, told by content, not by name. */
function imageExtension(head: Buffer): string | null {
  if (head.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return '.jpg';
  if (head.subarray(0, 8).equals(Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'))) return '.png';
  const ascii = head.toString('latin1');
  if (/^GIF8[79]a/.test(ascii)) return '.gif';
  if (/^RIFF[\s\S]{4}WEBP/.test(ascii)) return '.webp';
  return null;
}

/** Store an uploaded file of a checked size; it waits there for the message that names it. */
export async function receiveFile(
  transcript: LocalChatTranscript,
  id: string,
  rawName: string,
  body: Readable,
): Promise<{ outcome: UploadOutcome; name: string; size: number }> {
  const revision = transcript.historyRevision();
  const name = safeTelegramDocumentName(rawName);
  // Text extraction goes by extension, so the partial file has the real one.
  const received = path.join(
    transcript.preparedFilesDir(),
    `${PARTIAL_UPLOAD_PREFIX}${randomUUID()}${path.extname(name).slice(0, 16)}`,
  );
  const hash = createHash('sha256');
  let size = 0;
  let head = Buffer.alloc(0);
  const measure = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      size += chunk.length;
      hash.update(chunk);
      if (head.length < 12) head = Buffer.concat([head, chunk.subarray(0, 12)]);
      done(null, chunk);
    },
  });
  try {
    await pipeline(
      body,
      measure,
      fs.createWriteStream(received, { flags: 'wx', mode: 0o600 }),
    );
    const image = imageExtension(head);
    const document = image ? undefined : await extractDocumentPreview(received);
    const outcome = transcript.addUpload(
      {
        id,
        name,
        size,
        sha256: hash.digest('hex'),
        image,
        preview: document?.preview ?? null,
        previewStatus: document?.extractionStatus ?? null,
      },
      received,
      revision,
    );
    return { outcome, name, size };
  } finally {
    fs.rmSync(received, { force: true });
  }
}

/**
 * Put the file where the agent may read it, and describe it the way Telegram
 * files are described: history, previews and image input all know that form.
 */
export function handFileToAgent(file: StoredChatFile, receivedDir: string): string {
  const extension = file.image ?? path.extname(file.name).slice(0, 16);
  const stem = path.basename(file.name, path.extname(file.name)).slice(0, 80);
  const target = path.join(
    receivedDir,
    file.image ? `local-${file.id}${extension}` : `local-${file.id}-${stem}${extension}`,
  );
  let filePath: string | null = target;
  try {
    fs.mkdirSync(receivedDir, { recursive: true });
    if (!fs.lstatSync(receivedDir).isDirectory()) throw new Error('received/ is not a directory');
    // The agent writes here too: replace a link instead of following it.
    fs.rmSync(target, { force: true });
    fs.copyFileSync(file.path, target, fs.constants.COPYFILE_EXCL);
  } catch (err) {
    // The question still goes out, and says that its file is missing.
    logger.error({ err, fileId: file.id }, 'A local chat file was not handed over');
    filePath = null;
  }
  if (file.image) {
    return filePath
      ? `[Photo. File: received/${path.basename(target)} — use Read tool to inspect visual context]`
      : '[Photo — download failed]';
  }
  return documentPlaceholder({
    filePath,
    originalName: file.name,
    preview: file.preview,
    extractedChars: file.preview?.length ?? 0,
    extractionStatus: (file.previewStatus ??
      'unsupported') as TelegramDocumentResult['extractionStatus'],
  });
}

/** For old messages: the agent learns that there was a file, not its content. */
export function mentionFile(file: StoredChatFile): string {
  return file.image ? '[Photo]' : `[Document: ${file.name}]`;
}

/** Copies the agent got; its own files in the same directory stay. */
export function removeHandedFiles(receivedDir: string): void {
  if (!fs.lstatSync(receivedDir, { throwIfNoEntry: false })?.isDirectory()) return;
  for (const name of fs.readdirSync(receivedDir)) {
    if (/^local-[0-9a-f]{8}-[0-9a-f-]{27}/.test(name)) {
      fs.rmSync(path.join(receivedDir, name), { recursive: true, force: true });
    }
  }
}
