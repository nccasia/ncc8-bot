import * as dotenv from 'dotenv';
dotenv.config();

import { setDefaultAutoSelectFamilyAttemptTimeout } from 'net';
// The database is ~250ms away, right at Node's default 250ms limit per address,
// so connections failed at random with AggregateError [ETIMEDOUT].
setDefaultAutoSelectFamilyAttemptTimeout(5000);

import { NestFactory } from '@nestjs/core';
import { AppModule } from '@app/app.module';
import { BotGateway } from '@app/gateway/bot.gateway';
import { APP_CONSTANTS } from '@app/common/constants';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);

  app.enableCors({
    origin: APP_CONSTANTS.HTTP.CORS.ORIGIN,
    methods: APP_CONSTANTS.HTTP.CORS.METHODS,
  });

  const bot = app.get(BotGateway);
  bot.initEvent();

  const PORT = process.env.PORT || 8080; // use Railway's injected port

  await app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on 0.0.0.0:${PORT}`);
  });
}
bootstrap().catch((error) => {
  console.error(error);
  process.exit(1);
});
