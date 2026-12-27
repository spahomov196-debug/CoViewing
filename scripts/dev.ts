/**
 * Запуск dev-режима: сервер (tsx) + Vite. Используется `npm run dev`.
 * Для продакшен-подобной проверки: npm run build && npm start.
 */
import { spawn, type ChildProcess } from 'node:child_process';

const children: ChildProcess[] = [];

function run(command: string, args: string[], name: string): void {
  const child = spawn(command, args, { stdio: 'inherit', shell: process.platform === 'win32' });
  children.push(child);
  child.on('exit', (code) => {
    console.log(`[dev] ${name} завершился с кодом ${code ?? 0}`);
    if (code !== 0) shutdown(code ?? 0);
  });
}

let stopping = false;
function shutdown(code: number): void {
  if (stopping) return;
  stopping = true;
  for (const child of children) {
    if (!child.killed) child.kill();
  }
  process.exit(code);
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

run('npx', ['tsx', 'src/server/index.ts'], 'server');
run('npx', ['vite'], 'vite');
