import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOG_PATH = path.resolve(__dirname, '../../data/server.log');
const MAX_RECENT_ERRORS = 20;

export interface LoggedErrorEntry {
  ts: string;
  tag: string;
  message: string;
}

const recentErrors: LoggedErrorEntry[] = [];

export function logServerEvent(tag: string, message: string, isError = false): void {
  const ts = new Date().toISOString();
  const line = `[${ts}] [${tag}] ${message}`;
  if (isError) {
    recentErrors.unshift({ ts, tag, message });
    if (recentErrors.length > MAX_RECENT_ERRORS) {
      recentErrors.length = MAX_RECENT_ERRORS;
    }
    console.error(line);
  } else {
    console.log(line);
  }
  try {
    fs.mkdirSync(path.dirname(LOG_PATH), { recursive: true });
    if (fs.existsSync(LOG_PATH) && fs.statSync(LOG_PATH).size > 512 * 1024) {
      const tail = fs.readFileSync(LOG_PATH, 'utf8').split('\n').slice(-200).join('\n');
      fs.writeFileSync(LOG_PATH, tail ? `${tail}\n` : '', 'utf8');
    }
    fs.appendFileSync(LOG_PATH, `${line}\n`, 'utf8');
  } catch {
    // Non-fatal if disk write fails
  }
}

export function getRecentServerErrors(): LoggedErrorEntry[] {
  return [...recentErrors];
}
