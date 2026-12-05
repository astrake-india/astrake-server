/**
 * Scheduled Tasks DSL — thin declarative wrapper around Bun.cron() with IANA timezone support.
 */

import type { AstrakeScheduledTask, SchedulerContext } from "./types";

const NICKNAMES: Record<string, string> = {
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
  "@monthly": "0 0 1 * *",
  "@weekly": "0 0 * * 0",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@hourly": "0 * * * *"
};

const MONTH_NAMES: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12
};

const WEEKDAY_NAMES: Record<string, number> = {
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6
};

export interface ParsedCron {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  domWildcard: boolean;
  dowWildcard: boolean;
}

export interface ZonedCronParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  dayOfWeek: number;
  minuteKey: string;
}

function parseCronToken(token: string, min: number, max: number, aliases?: Record<string, number>): number {
  const lower = token.trim().toLowerCase();
  const mapped = aliases && lower in aliases ? aliases[lower]! : Number(lower);
  if (!Number.isInteger(mapped) || mapped < min || mapped > max) {
    throw new Error(`Invalid cron field value "${token}" (expected ${min}-${max})`);
  }
  return mapped;
}

function parseCronField(
  field: string,
  min: number,
  max: number,
  aliases?: Record<string, number>,
  normalizeSunday = false
): { values: Set<number>; isWildcard: boolean } {
  const trimmed = field.trim();
  const isWildcard = trimmed === "*";
  const values = new Set<number>();

  for (const part of trimmed.split(",")) {
    const [rangePart, stepPart] = part.split("/");
    if (!rangePart) throw new Error(`Invalid cron segment "${part}"`);
    const step = stepPart !== undefined ? Number(stepPart) : 1;
    if (!Number.isInteger(step) || step <= 0) {
      throw new Error(`Invalid cron step "${stepPart}"`);
    }

    let start: number;
    let end: number;
    if (rangePart === "*") {
      start = min;
      end = max;
    } else if (rangePart.includes("-")) {
      const [a, b] = rangePart.split("-");
      if (!a || !b) throw new Error(`Invalid cron range "${rangePart}"`);
      start = parseCronToken(a, min, max, aliases);
      end = parseCronToken(b, min, max, aliases);
      if (start > end) {
        throw new Error(`Invalid cron range "${rangePart}" (start > end)`);
      }
    } else {
      const single = parseCronToken(rangePart, min, max, aliases);
      start = single;
      end = stepPart !== undefined ? max : single;
    }

    for (let v = start; v <= end; v += step) {
      values.add(normalizeSunday && v === 7 ? 0 : v);
    }
  }

  return { values, isWildcard };
}

export function parseCronExpression(expr: string): ParsedCron {
  const normalized = NICKNAMES[expr.trim().toLowerCase()] ?? expr.trim();
  const parts = normalized.split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(`Invalid cron expression "${expr}" (expected 5 fields)`);
  }
  const minF = parseCronField(parts[0]!, 0, 59);
  const hourF = parseCronField(parts[1]!, 0, 23);
  const domF = parseCronField(parts[2]!, 1, 31);
  const monF = parseCronField(parts[3]!, 1, 12, MONTH_NAMES);
  const dowF = parseCronField(parts[4]!, 0, 7, WEEKDAY_NAMES, true);

  return {
    minutes: minF.values,
    hours: hourF.values,
    daysOfMonth: domF.values,
    months: monF.values,
    daysOfWeek: dowF.values,
    domWildcard: domF.isWildcard,
    dowWildcard: dowF.isWildcard
  };
}

export function getZonedCronParts(date: Date, timeZone: string): ZonedCronParts {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hourCycle: "h23"
  });
  const formatted = fmt.formatToParts(date);
  const map: Record<string, string> = {};
  for (const p of formatted) {
    if (p.type !== "literal") map[p.type] = p.value;
  }
  const year = Number(map.year);
  const month = Number(map.month);
  const day = Number(map.day);
  const rawHour = Number(map.hour);
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = Number(map.minute);
  const weekdayKey = (map.weekday ?? "sun").slice(0, 3).toLowerCase();
  const dayOfWeek = WEEKDAY_NAMES[weekdayKey] ?? 0;
  const minuteKey = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")} ${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
  return { year, month, day, hour, minute, dayOfWeek, minuteKey };
}

export function matchesCronParts(parsed: ParsedCron, parts: ZonedCronParts): boolean {
  if (!parsed.minutes.has(parts.minute)) return false;
  if (!parsed.hours.has(parts.hour)) return false;
  if (!parsed.months.has(parts.month)) return false;
  if (!parsed.domWildcard && !parsed.dowWildcard) {
    return parsed.daysOfMonth.has(parts.day) || parsed.daysOfWeek.has(parts.dayOfWeek);
  }
  if (!parsed.domWildcard && !parsed.daysOfMonth.has(parts.day)) return false;
  if (!parsed.dowWildcard && !parsed.daysOfWeek.has(parts.dayOfWeek)) return false;
  return true;
}

function parseDelayMs(delay: string): number {
  const match = delay.match(/^(\d+(?:\.\d+)?)\s*(s|m|h|ms)$/i);
  if (!match) return 0;
  const value = parseFloat(match[1]!);
  const unit = match[2]!.toLowerCase();
  const multipliers: Record<string, number> = {
    ms: 1,
    s: 1000,
    m: 60 * 1000,
    h: 60 * 60 * 1000
  };
  return Math.floor(value * (multipliers[unit] ?? 1000));
}

/**
 * Run a task with optional retry logic and exponential backoff.
 * Rethrows the final error once retries are exhausted.
 */
async function runWithRetry(
  task: AstrakeScheduledTask,
  ctx: SchedulerContext
): Promise<void> {
  const maxRetries = task.retries ?? 0;
  const baseDelay = task.retryDelay ? parseDelayMs(task.retryDelay) : 0;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      await task.handler(ctx);
      return;
    } catch (err) {
      ctx.logger.error(`scheduler:${task.name}`, err);
      if (attempt < maxRetries) {
        const delay = baseDelay * Math.pow(2, attempt);
        if (delay > 0) await Bun.sleep(delay);
      } else {
        throw err;
      }
    }
  }
}

export interface SchedulerHandle {
  stop: () => Promise<void>;
  readonly taskCount: number;
}

export interface SchedulerOptions {
  timezone?: string;
}

function executeScheduledTask(
  task: AstrakeScheduledTask,
  ctx: SchedulerContext,
  inFlight: Set<Promise<void>>
): Promise<void> {
  const runPromise = (async () => {
    ctx.logger.event("scheduler:run", `task "${task.name}" running`);
    const start = Date.now();
    try {
      await runWithRetry(task, ctx);
      const duration = Date.now() - start;
      ctx.logger.event("scheduler:done", `task "${task.name}" completed`);
      if (task.log) await ctx.database.writeCronLog(task.name, duration).catch(() => {});
    } catch (err) {
      const duration = Date.now() - start;
      ctx.logger.error(`scheduler:${task.name}:failed`, err);
      if (task.onError) {
        try {
          await task.onError(err, ctx);
        } catch (hookErr) {
          ctx.logger.error(`scheduler:${task.name}:onError`, hookErr);
        }
      }
      if (task.log) await ctx.database.writeCronLog(task.name, duration, String(err)).catch(() => {});
    }
  })();
  inFlight.add(runPromise);
  return runPromise.finally(() => {
    inFlight.delete(runPromise);
  });
}

/**
 * Start all enabled scheduled tasks using Bun.cron (or IANA timezone-aware ticker when `timezone` is set).
 * Returns a handle with a stop() function for graceful shutdown and in-flight task draining.
 */
export function startScheduler(
  tasks: AstrakeScheduledTask[],
  ctx: SchedulerContext,
  options?: SchedulerOptions
): SchedulerHandle {
  const activeTasks = tasks.filter((t) => t.enabled !== false);
  const cronJobs: { stop?: () => void }[] = [];
  const inFlight = new Set<Promise<void>>();

  for (const task of activeTasks) {
    const tz = task.timezone ?? options?.timezone;
    if (tz) {
      // Validate IANA timezone & cron expression upfront
      new Intl.DateTimeFormat("en-US", { timeZone: tz });
      const parsed = parseCronExpression(task.cron);
      ctx.logger.event("scheduler:start", `task "${task.name}" scheduled with cron "${task.cron}" (${tz})`);

      let lastFiredKey = "";
      let stopped = false;
      let intervalId: ReturnType<typeof setInterval> | undefined;
      let timeoutId: ReturnType<typeof setTimeout> | undefined;

      const checkAndFire = () => {
        if (stopped) return;
        const parts = getZonedCronParts(new Date(), tz);
        if (parts.minuteKey !== lastFiredKey && matchesCronParts(parsed, parts)) {
          lastFiredKey = parts.minuteKey;
          void executeScheduledTask(task, ctx, inFlight);
        }
      };

      const msToNextMinute = Math.max(50, 60_000 - (Date.now() % 60_000) + 25);
      timeoutId = setTimeout(() => {
        checkAndFire();
        if (!stopped) {
          intervalId = setInterval(checkAndFire, 60_000);
          if (typeof intervalId.unref === "function") intervalId.unref();
        }
      }, msToNextMinute);
      if (typeof timeoutId.unref === "function") timeoutId.unref();

      cronJobs.push({
        stop: () => {
          stopped = true;
          if (timeoutId) clearTimeout(timeoutId);
          if (intervalId) clearInterval(intervalId);
        }
      });
      continue;
    }

    ctx.logger.event("scheduler:start", `task "${task.name}" scheduled with cron "${task.cron}"`);

    const cronFn = (Bun as unknown as { cron?: (expr: string, cb: () => Promise<void>) => { stop?: () => void; unref?: () => void } }).cron;
    if (typeof cronFn === "function") {
      const job = cronFn(task.cron, async () => {
        await executeScheduledTask(task, ctx, inFlight);
      });
      if (job && typeof job.stop === "function") {
        cronJobs.push(job);
      } else if (job && typeof job.unref === "function") {
        cronJobs.push({ stop: () => job.unref?.() });
      }
    } else {
      ctx.logger.error("scheduler", `Bun.cron not available — task "${task.name}" will not run. Upgrade to Bun >= 1.1.x`);
    }
  }

  return {
    stop: async () => {
      for (const job of cronJobs) {
        job.stop?.();
      }
      if (inFlight.size > 0) {
        await Promise.allSettled(Array.from(inFlight));
      }
      ctx.logger.event("scheduler:stop", `stopped ${cronJobs.length} scheduled task(s)`);
    },
    get taskCount() {
      return activeTasks.length;
    }
  };
}
