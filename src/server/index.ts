import { createApp } from './app';

const port = Number(process.env.PORT ?? 8787);
const host = process.env.HOST ?? '0.0.0.0';
// ALLOWED_ORIGINS — origin'ы фронтенда на другом домене (например, https://user.github.io).
// Пробелы и завершающие слэши отбрасываются; '*' не поддерживается намеренно.
const allowedOrigins = (process.env.ALLOWED_ORIGINS ?? '')
  .split(',')
  .map((value) => value.trim().replace(/\/+$/, ''))
  .filter((value) => value.length > 0 && value !== '*');

const app = createApp({
  hostGraceMs: Number(process.env.HOST_GRACE_MS ?? 120_000),
  emptyGraceMs: Number(process.env.EMPTY_GRACE_MS ?? 60_000),
  corsOrigins: allowedOrigins,
});

app
  .listen(port, host)
  .then(({ port: actual }) => {
    console.log(
      `CoViewing listening on http://localhost:${actual} (ws path /ws, rooms in memory)` +
        (allowedOrigins.length > 0 ? `; CORS for: ${allowedOrigins.join(', ')}` : ''),
    );
  })
  .catch((error: Error) => {
    console.error(`Не удалось запустить сервер на ${host}:${port}: ${error.message}`);
    process.exitCode = 1;
  });

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  console.log(`\n${signal}: останавливаю сервер…`);
  try {
    await app.close();
  } catch (error) {
    console.error('Ошибка остановки', error);
  } finally {
    process.exit(0);
  }
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
