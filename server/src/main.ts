// Loyalty verification server.   node src/main.ts   (see server/README.md for the environment)
import { loadConfig } from './config.ts';
import { openDb } from './db.ts';
import { createServer } from './server.ts';

const cfg = loadConfig();
const db = openDb(cfg.dbPath);
const srv = createServer(db, cfg);
srv.listen(cfg.port, cfg.host, () => {
  const a = srv.address();
  const port = typeof a === 'object' && a ? a.port : cfg.port;
  console.log(`listening on http://${cfg.host}:${port}`);
});
const shutdown = () => srv.close(() => { db.close(); process.exit(0); });
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
