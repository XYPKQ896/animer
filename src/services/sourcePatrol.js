const PATROL_CONCURRENCY = 3;
const STARTUP_DELAY_MS = 90 * 1000;

export function createSourcePatrolService(config, store, sourceManager, logger) {
  let runningPromise = null;
  let lastReport = null;
  let startupTimer = null;
  let intervalTimer = null;

  async function runPatrol({ autoDisable = null, includeBuiltinDemo = false } = {}) {
    if (runningPromise) return runningPromise;

    runningPromise = (async () => {
      const settings = store.getSettings();
      const threshold = Math.max(0, Number(settings.sourceAutoDisableThreshold ?? 3) || 0);
      const shouldAutoDisable = autoDisable === null ? threshold > 0 : Boolean(autoDisable);

      const allSources = sourceManager.listSources();
      const targets = allSources.filter((s) => s.enabled && (includeBuiltinDemo || !s.builtinDemo));

      const results = [];
      const autoDisabled = [];
      let nextIdx = 0;

      async function worker() {
        while (nextIdx < targets.length) {
          const src = targets[nextIdx++];
          const check = await sourceManager.checkHealth(src.id);
          let disabledByPatrol = false;
          if (
            !check.ok &&
            shouldAutoDisable &&
            threshold > 0 &&
            !src.builtinDemo &&
            Number(check.consecutiveFailures || 0) >= threshold
          ) {
            sourceManager.setSourceEnabled(src.id, false);
            disabledByPatrol = true;
            autoDisabled.push({
              sourceId: src.id,
              sourceName: src.name,
              consecutiveFailures: check.consecutiveFailures,
              reason: check.message || '连续巡检失败',
            });
          }
          results.push({
            ...check,
            sourceName: src.name,
            disabledByPatrol,
          });
        }
      }

      const workers = Math.min(PATROL_CONCURRENCY, Math.max(1, targets.length));
      if (targets.length > 0) {
        await Promise.all(Array.from({ length: workers }, () => worker()));
      }

      const ranAt = Date.now();
      store.updateSettings({ sourcePatrolLastRunAt: ranAt });

      const okCount = results.filter((r) => r.ok).length;
      const failedCount = results.length - okCount;
      lastReport = {
        ranAt,
        checkedCount: results.length,
        okCount,
        failedCount,
        autoDisableThreshold: threshold,
        autoDisabled,
        results,
      };

      logger?.info?.(
        'patrol',
        `Source patrol finished: ${okCount}/${results.length} ok, ${failedCount} failed, ${autoDisabled.length} auto-disabled`
      );

      return {
        ...lastReport,
        sources: sourceManager.listSources(),
      };
    })().finally(() => {
      runningPromise = null;
    });

    return runningPromise;
  }

  function disableFailingSources({ minFailures = 1 } = {}) {
    const minFail = Math.max(1, Number(minFailures) || 1);
    const sources = sourceManager.listSources();
    const disabledIds = [];
    const disabledNames = [];

    for (const src of sources) {
      if (!src.enabled || src.builtinDemo) continue;
      if (src.healthStatus === 'error' || Number(src.consecutiveFailures || 0) >= minFail) {
        sourceManager.setSourceEnabled(src.id, false);
        disabledIds.push(src.id);
        disabledNames.push(src.name);
      }
    }

    if (disabledIds.length > 0) {
      logger?.info?.('patrol', `Disabled ${disabledIds.length} failing sources: ${disabledIds.join(', ')}`);
    }

    return {
      disabledCount: disabledIds.length,
      disabledIds,
      disabledNames,
      sources: sourceManager.listSources(),
    };
  }

  function getStatus() {
    const settings = store.getSettings();
    const sources = sourceManager.listSources();
    const failingEnabledCount = sources.filter(
      (s) => s.enabled && !s.builtinDemo && (s.healthStatus === 'error' || Number(s.consecutiveFailures || 0) > 0)
    ).length;

    return {
      enabled: Boolean(settings.sourcePatrolEnabled),
      intervalMinutes: Math.max(30, Math.min(1440, Number(settings.sourcePatrolIntervalMinutes || 360) || 360)),
      autoDisableThreshold: Math.max(0, Number(settings.sourceAutoDisableThreshold ?? 3) || 0),
      lastRunAt: Number(settings.sourcePatrolLastRunAt || 0),
      running: Boolean(runningPromise),
      failingEnabledCount,
      lastReport,
    };
  }

  function clearTimers() {
    if (startupTimer) {
      clearTimeout(startupTimer);
      startupTimer = null;
    }
    if (intervalTimer) {
      clearInterval(intervalTimer);
      intervalTimer = null;
    }
  }

  function reschedule() {
    clearTimers();
    const settings = store.getSettings();
    if (!settings.sourcePatrolEnabled) return;

    const intervalMinutes = Math.max(30, Math.min(1440, Number(settings.sourcePatrolIntervalMinutes || 360) || 360));
    const intervalMs = intervalMinutes * 60 * 1000;
    const lastRunAt = Number(settings.sourcePatrolLastRunAt || 0);

    if (!lastRunAt || Date.now() - lastRunAt >= intervalMs) {
      startupTimer = setTimeout(() => {
        startupTimer = null;
        runPatrol().catch((err) => {
          logger?.warn?.('patrol', `Scheduled startup patrol failed: ${err.message}`);
        });
      }, STARTUP_DELAY_MS);
      startupTimer?.unref?.();
    }

    intervalTimer = setInterval(() => {
      runPatrol().catch((err) => {
        logger?.warn?.('patrol', `Scheduled periodic patrol failed: ${err.message}`);
      });
    }, intervalMs);
    intervalTimer?.unref?.();
  }

  function close() {
    clearTimers();
  }

  return {
    runPatrol,
    disableFailingSources,
    getStatus,
    reschedule,
    close,
  };
}
