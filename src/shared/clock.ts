/**
 * Оценка серверного времени по ping/pong. Чистая логика без DOM и Node API.
 */
export type ClockSample = { rttMs: number; offsetMs: number };

export class ServerClock {
  private readonly maxSamples: number;
  private samples: ClockSample[] = [];
  private offsetMs = 0;

  constructor(maxSamples = 8) {
    this.maxSamples = Math.max(1, maxSamples);
  }

  /** Текущее серверное время (мс). */
  now(): number {
    return Date.now() + this.offsetMs;
  }

  get offset(): number {
    return this.offsetMs;
  }

  get sampleCount(): number {
    return this.samples.length;
  }

  /**
   * Учитывает один ping/pong: t0 — локальное время отправки, t1 — получения,
   * serverNow — время сервера из ответа pong. Берём смещение из замера с наименьшим RTT.
   */
  addSample(t0: number, t1: number, serverNow: number): void {
    const rttMs = Math.max(0, t1 - t0);
    const offsetMs = serverNow - (t0 + t1) / 2;
    this.samples.push({ rttMs, offsetMs });
    if (this.samples.length > this.maxSamples) this.samples.shift();
    let best = this.samples[0] as ClockSample;
    for (const sample of this.samples) {
      if (sample.rttMs < best.rttMs) best = sample;
    }
    this.offsetMs = best.offsetMs;
  }

  /** Грубая оценка по полю serverNow широковещательного сообщения, пока нет pong. */
  nudge(serverNow: number): void {
    if (this.samples.length === 0) this.offsetMs = serverNow - Date.now();
  }

  reset(): void {
    this.samples = [];
    this.offsetMs = 0;
  }
}
