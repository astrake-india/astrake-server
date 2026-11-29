/**
 * Scheduled Tasks DSL — thin declarative wrapper around Bun.cron().
 */

import type { AstrakeScheduledTask, SchedulerContext } from "./types";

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

/**
 * Start all enabled scheduled tasks using Bun.cron.
 * Returns a handle with a stop() function for graceful shutdown and in-flight task draining.
 */
export function startScheduler(
  tasks: AstrakeScheduledTask[],
  ctx: SchedulerContext
): SchedulerHandle {
  const activeTasks = tasks.filter((t) => t.enabled !== false);
  const cronJobs: { stop?: () => void }[] = [];
  const inFlight = new Set<Promise<void>>();

  for (const task of activeTasks) {
    ctx.logger.event("scheduler:start", `task "${task.name}" scheduled with cron "${task.cron}"`);

    const cronFn = (Bun as unknown as { cron?: (expr: string, cb: () => Promise<void>) => { stop?: () => void; unref?: () => void } }).cron;
    if (typeof cronFn === "function") {
      const job = cronFn(task.cron, async () => {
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
        try {
          await runPromise;
        } finally {
          inFlight.delete(runPromise);
        }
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
