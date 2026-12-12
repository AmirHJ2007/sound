// Admin CLI.  The database (with the keys) lives at LOYALTY_DB, outside the repository.
//
//   node src/admin.ts create --name "Cafe Name" [--id N]   new cafe, random key, prints the firmware snippet
//   node src/admin.ts resync --cafe ID [--counter N]        set last_counter (default 0) after a flash wipe
//   node src/admin.ts rotate-key --cafe ID                  new key + counter 0, prints the firmware snippet
//   node src/admin.ts list                                  cafes and counters (never keys)
import { parseArgs } from 'node:util';
import { resolveDbPath } from './config.ts';
import { createCafe, listCafes, openDb, resyncCafe, rotateKey, type CafeRow } from './db.ts';

export function firmwareSnippet(cafe: CafeRow): string {
  const hex = Array.from(cafe.key, b => '0x' + b.toString(16).padStart(2, '0'));
  return [
    `// ${cafe.name}: paste into loyalty_tx.ino. SECRET: do not commit, share or screenshot this.`,
    `const uint16_t CAFE_ID = ${cafe.id};`,
    `const uint8_t KEY[16] = {`,
    `  ${hex.slice(0, 8).join(', ')},`,
    `  ${hex.slice(8).join(', ')}`,
    `};`,
  ].join('\n');
}

function intArg(v: string | undefined, name: string): number {
  const n = Number(v);
  if (v === undefined || !Number.isInteger(n) || n < 0) throw new Error(`--${name} must be a non-negative integer`);
  return n;
}

function main(argv: string[]) {
  const cmd = argv[0];
  const { values } = parseArgs({
    args: argv.slice(1),
    options: { name: { type: 'string' }, id: { type: 'string' }, cafe: { type: 'string' }, counter: { type: 'string' } },
  });
  const dbPath = resolveDbPath();
  const db = openDb(dbPath);
  try {
    switch (cmd) {
      case 'create': {
        if (!values.name) throw new Error('--name is required');
        const cafe = createCafe(db, values.name, { id: values.id === undefined ? undefined : intArg(values.id, 'id') });
        console.error(`created cafe ${cafe.id} in ${dbPath}; the key is shown only now:`);
        console.log(firmwareSnippet(cafe));
        break;
      }
      case 'resync': {
        const id = intArg(values.cafe, 'cafe');
        const counter = values.counter === undefined ? 0 : intArg(values.counter, 'counter');
        resyncCafe(db, id, counter);
        console.log(`cafe ${id}: last_counter = ${counter}, used counters cleared`);
        console.error('warning: codes broadcast before the wipe with counters in (' + counter + ', ' + (counter + 32767) +
          '] are valid again. If someone may have recorded them, use rotate-key instead.');
        break;
      }
      case 'rotate-key': {
        const cafe = rotateKey(db, intArg(values.cafe, 'cafe'));
        console.error(`cafe ${cafe.id}: new key, last_counter = 0. Flash the new key and reset the device counter:`);
        console.log(firmwareSnippet(cafe));
        break;
      }
      case 'list':
        for (const c of listCafes(db)) console.log(`${c.id}\t${c.name}\tlast_counter=${c.last_counter}\tstamps=${c.stamps}`);
        break;
      default:
        console.error('usage: admin.ts create --name NAME [--id N] | resync --cafe ID [--counter N] | rotate-key --cafe ID | list');
        process.exitCode = 2;
    }
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  try { main(process.argv.slice(2)); }
  catch (e) { console.error('error: ' + (e instanceof Error ? e.message : e)); process.exit(1); }
}
