import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Android notifications through Termux:API. When the binary is absent (a laptop,
 * CI, a plain ssh session) the notifier is a silent no-op, so the bot loop never
 * depends on it.
 */
export function termuxNotifyAvailable(env = process.env) {
  if (env.TICKDECK_NOTIFY === '0') return false;
  if (env.TICKDECK_NOTIFY === '1') return true;
  if (env.TERMUX_VERSION || env.PREFIX?.includes('com.termux')) return true;
  const dirs = String(env.PATH ?? '').split(path.delimiter).filter(Boolean);
  return dirs.some((dir) => dir.includes('com.termux') && fs.existsSync(path.join(dir, 'termux-notification')));
}

export function createNotifier({ enabled = termuxNotifyAvailable(), exec = execFile, log = () => {} } = {}) {
  return function notify({ title = 'TickDeck', body = '', id = 'tickdeck', priority = 'default' } = {}) {
    if (!enabled) return { sent: false, reason: 'Termux notifications unavailable' };
    try {
      exec('termux-notification', ['--title', title, '--content', body, '--id', id, '--priority', priority], (err) => {
        if (err) log(`notification failed: ${err.message}`);
      });
    } catch (err) {
      log(`notification failed: ${err.message}`);
      return { sent: false, reason: err.message };
    }
    return { sent: true };
  };
}
