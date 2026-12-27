// The chat window: a page this server gives to a browser on the same computer.
//
// The page cannot read `.env`, so it gets a key of its own. A client that holds
// the instance key asks for a ticket and opens the page with it. The page trades
// the ticket for the window key once and keeps that key in its own storage. No
// cookie is used: browsers send cookies of 127.0.0.1 to every local port.
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

/** The link passes through a command line and the browser's history. */
export const WINDOW_TICKET_MS = 2 * 60 * 1000;
const MAX_TICKETS = 20;

export class WindowAccess {
  /** Ends together with the instance key, and does not reveal it. */
  readonly key: string;
  private readonly tickets = new Map<string, number>();

  constructor(token: string) {
    this.key = crypto
      .createHmac('sha256', token)
      .update('skoobi local chat window')
      .digest('base64url');
  }

  issueTicket(): string {
    const now = Date.now();
    for (const [ticket, expires] of this.tickets) {
      if (expires <= now || this.tickets.size >= MAX_TICKETS) {
        this.tickets.delete(ticket);
      }
    }
    const ticket = crypto.randomBytes(32).toString('base64url');
    this.tickets.set(ticket, now + WINDOW_TICKET_MS);
    return ticket;
  }

  /** The window key, once per ticket. */
  redeem(ticket: string): string | undefined {
    const expires = this.tickets.get(ticket);
    this.tickets.delete(ticket);
    return expires !== undefined && expires > Date.now() ? this.key : undefined;
  }
}

const WEB_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'web',
);

/** By exact name only: nothing of a request reaches the file system. */
const WINDOW_FILES: Record<string, { file: string; type: string }> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/markdown.js': { file: 'markdown.js', type: 'text/javascript; charset=utf-8' },
  '/texts.js': { file: 'texts.js', type: 'text/javascript; charset=utf-8' },
  '/styles.css': { file: 'styles.css', type: 'text/css; charset=utf-8' },
  '/icon.svg': { file: 'icon.svg', type: 'image/svg+xml' },
  '/manifest.webmanifest': {
    file: 'manifest.webmanifest',
    type: 'application/manifest+json',
  },
};

export interface WindowFile {
  content: Buffer;
  headers: Record<string, string>;
}

/** The page holds no data and no key, so it needs no authorization. */
export function windowFile(pathname: string): WindowFile | undefined {
  if (!Object.hasOwn(WINDOW_FILES, pathname)) return undefined;
  const { file, type } = WINDOW_FILES[pathname];
  return {
    content: fs.readFileSync(path.join(WEB_DIR, file)),
    headers: {
      'Content-Type': type,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy':
        "default-src 'none'; script-src 'self'; style-src 'self'; " +
        "connect-src 'self'; img-src 'self' blob:; manifest-src 'self'; " +
        "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    },
  };
}
