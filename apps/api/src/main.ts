import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { configureHttp } from './http-setup';
import { JsonLogger } from './json-logger';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { logger: new JsonLogger() });
  configureHttp(app);
  app.enableShutdownHooks();
  const port = Number(process.env.PORT ?? 3001);
  await app.listen(port);
  new Logger('main').log(`meterflow api listening on ${port}`);
}
// A failed start exits at once: a server or pool opened before the failure would otherwise keep a process that serves
// nothing alive, and the orchestrator would not restart it.
bootstrap().catch((err: unknown) => {
  const error = err instanceof Error ? err : new Error(String(err));
  new JsonLogger().error(`api failed to start: ${error.message}`, error.stack ?? '', 'main');
  process.exit(1);
});
