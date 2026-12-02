import dotenv from 'dotenv';
import path from 'node:path';
import mongoose from 'mongoose';
import { Complaint, OutboxEvent, seed } from '@nagrik-setu/domain';
import { loadConfig } from './config';
import {
  buildWorkerConfig,
  startAnalysisWorker,
  recoverAnalysisEvent,
} from './workers/analysis-worker';

dotenv.config();
dotenv.config({
  path: path.resolve(process.cwd(), '../../.env'),
});

async function main() {
  const config = loadConfig();

  const recoveryMode =
    process.argv[2] === '--recover-analysis';

  if (recoveryMode && config.RUN_WORKER) {
    throw new Error(
      'Disable RUN_WORKER before recovering analysis events',
    );
  }

  const workerConfig =
    config.RUN_WORKER && !recoveryMode
      ? buildWorkerConfig(config)
      : undefined;

  await mongoose.connect(config.MONGO_URI);
  console.log('Connected to MongoDB');

  // Ensure required indexes exist before accepting requests.
  await Complaint.createIndexes();
  await OutboxEvent.createIndexes();

  if (recoveryMode) {
    try {
      const eventId = process.argv[3];

      if (!eventId) {
        throw new Error('Analysis event ID is required');
      }

      const recovered = await recoverAnalysisEvent(eventId);

      console.log(
        recovered
          ? 'Analysis event returned to pending'
          : 'No recoverable analysis event found',
      );
    } finally {
      await mongoose.disconnect();
    }

    return;
  }

  try {
    const seedResult = await seed();
    console.log('Master data initialized:', seedResult);
  } catch (err) {
    console.warn('Master data auto-seed notice:', err);
  }

  // Load routes after environment variables are available.
  const { createApp } = await import('./app');

  const app = createApp({
    clientOrigin: config.CLIENT_ORIGIN,
  });

  const port = config.PORT ?? 4000;
  const server = app.listen(port);

  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });

  console.log(`API listening on port ${port}`);

  const worker = workerConfig
    ? startAnalysisWorker(workerConfig)
    : undefined;

  console.log(
    worker
      ? 'Analysis worker started'
      : 'Analysis worker disabled',
  );

  let shuttingDown = false;

  async function shutdown(signal: string) {
    if (shuttingDown) return;

    shuttingDown = true;
    console.log(`Shutting down: ${signal}`);

    try {
      await Promise.all([
        worker?.stop(),
        new Promise<void>((resolve, reject) => {
          server.close((err) => {
            if (err) reject(err);
            else resolve();
          });
        }),
      ]);

      await mongoose.disconnect();
      console.log('Shutdown completed');
    } catch (err) {
      console.error('Shutdown failed:', err);
      process.exit(1);
    }
  }

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });

  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
}

main().catch((err) => {
  console.error('Failed to start:', err);
  process.exit(1);
});
