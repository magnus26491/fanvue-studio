import { config } from './config';
import { closeDb, migrate } from './db';
import { buildApp } from './server';
import { workerLoop } from './worker';

let stopping = false;

async function main() {
  // Fail fast on missing secrets rather than serving an unprotected page.
  config.dashboard.password();
  config.dashboard.sessionSecret();
  await migrate();

  const server = buildApp().listen(config.port(), () => {
    console.log(`Studio listening on ${config.port()} (${config.publicUrl()})`);
  });
  const worker = workerLoop(() => stopping);

  for (const sig of ['SIGTERM', 'SIGINT'] as const) {
    process.on(sig, async () => {
      console.log(`${sig}: finishing the current step and stopping`);
      stopping = true;
      server.close();
      await worker;
      await closeDb();
      process.exit(0);
    });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
