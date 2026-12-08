import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { WorkerModule } from './worker.module';

// On SIGTERM or SIGINT the dispatcher stops claiming, waits for the attempts in flight and the pool closes; a
// delivery cut off anyway is sent again once its lease expires.
async function bootstrap() {
  const app = await NestFactory.createApplicationContext(WorkerModule);
  app.enableShutdownHooks();
}
bootstrap().catch((err: Error) => {
  // eslint-disable-next-line no-console
  console.error(`worker failed to start: ${err.message}`);
  process.exitCode = 1;
});
