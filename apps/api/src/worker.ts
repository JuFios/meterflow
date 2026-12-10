import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { JsonLogger } from './json-logger';
import { exitOnFailedStart } from './start-failure';
import { WorkerModule } from './worker.module';

// On SIGTERM or SIGINT the dispatcher stops claiming, waits for the attempts in flight and the pool closes; a
// delivery cut off anyway is sent again once its lease expires.
async function bootstrap() {
  const app = await NestFactory.createApplicationContext(WorkerModule, { logger: new JsonLogger() });
  app.enableShutdownHooks();
}
bootstrap().catch(exitOnFailedStart('worker'));
