// Offline sandbox entrypoint for predicted-predictions-week-01 (program/v1, Node 22+, stdlib only).
// Writes /output/PREDICTED.json with mode 0644 without chmodding the /output mount point.

import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const raw = readFileSync(join(BOT_DIR, 'PREDICTED.json'), 'utf8');
const parsed = JSON.parse(raw) as { handle?: string; order?: { client_order_id?: string }; receipt?: { signature?: string } };
if (!parsed.handle || !parsed.order?.client_order_id?.startsWith('mf1:') || !parsed.receipt?.signature) {
  console.error('Invalid PREDICTED.json');
  process.exit(1);
}
mkdirSync(OUTPUT_DIR, { recursive: true });
const dst = join(OUTPUT_DIR, 'PREDICTED.json');
writeFileSync(dst, raw, { encoding: 'utf8', mode: 0o644 });
chmodSync(dst, 0o644);
