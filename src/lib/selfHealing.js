import { supabase } from './supabase.js';
import { getNflState } from './sleeper.js';
import { generateMarcusPowerRankings } from './reporters/marcusVance.js';
import { generateMartyRecap } from './reporters/martySullivan.js';
import { generateChloeTransactions } from './reporters/chloeCarmichael.js';
import { generateBuckPreview } from './reporters/buckCallahan.js';
import {
  getReporterScheduleById,
  areAllReportersPaused,
  checkAndTriggerSeasonEndShutdown,
  getSeasonRecapProgress,
} from './reporterSchedules.js';

// In-memory concurrency locks to prevent multiple simultaneous requests
// from triggering duplicate AI generations in the same instance
const activeGenerations = {};

/**
 * Returns current Pacific (America/Los_Angeles) day, hour (0-23), and minute
 */
export function getPacificDateTime() {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    weekday: 'long',
    hour: 'numeric',
    minute: 'numeric',
    hour12: false,
  }).formatToParts(new Date());

  const get = (type) => parts.find((p) => p.type === type)?.value;
  return {
    day: get('weekday'),
    hour: parseInt(get('hour'), 10),
    minute: parseInt(get('minute'), 10),
  };
}

/**
 * Self-healing check specifically for Dr. Marcus Vance's Power Rankings.
 * Scheduled: Tuesdays at 2:00 PM (14:00) Pacific.
 * If the current time is Tuesday >= 14:00 (or later in the week) and
 * no power rankings exist for the current NFL week, generate them immediately.
 */
export async function selfHealMarcusPowerRankings(currentWeekNumber) {
  try {
    // Respect Commissioner pause / Offseason Shutdown
    const marcusSched = await getReporterScheduleById('marcus_vance');
    if (marcusSched && marcusSched.enabled === false) {
      return { skipped: true, reason: 'Marcus Vance schedule paused (Offseason Shutdown)' };
    }

    let week = currentWeekNumber;
    let seasonType = 'regular';
    if (!week) {
      const state = await getNflState();
      week = state?.week || 1;
      seasonType = state?.season_type || 'regular';
    }
    const isSeasonRecap = week >= 18 || seasonType !== 'regular';
    const targetWeek = isSeasonRecap ? 18 : week;

    // Check if rankings for this week already exist in DB
    const { data: existingRanking } = await supabase
      .from('power_rankings')
      .select('id, week_number')
      .eq('season', 2026)
      .eq('week_number', targetWeek)
      .maybeSingle();

    if (existingRanking) {
      return { alreadyExists: true, weekNumber: targetWeek };
    }

    const { day, hour } = getPacificDateTime();
    const isTuesdayAfter2pm = day === 'Tuesday' && hour >= 14;
    const isLaterInWeek = ['Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'].includes(day);

    if (isTuesdayAfter2pm || isLaterInWeek) {
      const lockKey = `marcus_week_${targetWeek}`;
      if (activeGenerations[lockKey]) {
        console.log(`[selfHealMarcus] Generation already in progress for Week ${targetWeek}. Awaiting existing promise...`);
        return await activeGenerations[lockKey];
      }

      console.log(`[selfHealMarcus] Week ${targetWeek} Power Rankings missing past Tuesday 2:00 PM PT. Triggering JIT generation...`);
      activeGenerations[lockKey] = generateMarcusPowerRankings({ dryRun: false, seasonRecap: isSeasonRecap });
      const result = await activeGenerations[lockKey];
      delete activeGenerations[lockKey];
      if (isSeasonRecap) {
        await checkAndTriggerSeasonEndShutdown(2026).catch(() => {});
      }
      return { generated: true, weekNumber: targetWeek, result };
    }

    return { skipped: true, reason: 'Before scheduled publication time (Tuesday 2:00 PM PT)' };
  } catch (err) {
    console.error('[selfHealMarcus] Error in self-healing Marcus Vance:', err);
    return { error: err.message };
  }
}

/**
 * Evaluates all editorial beats and auto-dispatches any overdue columnists.
 */
export async function autoDispatchOverdueReporters() {
  // Respect full Offseason Shutdown
  if (await areAllReportersPaused()) {
    return { skipped: true, offseasonShutdown: true, reason: 'All automated reporters are paused (Offseason Shutdown).' };
  }

  const { day, hour } = getPacificDateTime();
  let state = null;
  try {
    state = await getNflState();
  } catch (e) {
    console.warn('[autoDispatch] Failed to get NFL state:', e.message);
  }
  const currentWeek = state?.week || 1;
  const seasonType = state?.season_type || 'regular';
  const isSeasonRecap = currentWeek >= 18 || seasonType !== 'regular';
  const targetWeek = isSeasonRecap ? 18 : currentWeek;

  if (isSeasonRecap) {
    const progress = await getSeasonRecapProgress(2026);
    if (progress.allPublished) {
      await checkAndTriggerSeasonEndShutdown(2026);
      return { skipped: true, offseasonShutdown: true, reason: 'All 4 Season Recaps published — Newsroom shut down for offseason.' };
    }
  }

  const results = {};

  // Helper to check if a reporter is enabled and hasn't published for targetWeek
  const shouldAutoRun = async (reporterId) => {
    const sched = await getReporterScheduleById(reporterId);
    if (sched && sched.enabled === false) return { run: false, reason: 'Schedule paused' };
    const { data: existing } = await supabase
      .from('newsroom_articles')
      .select('id')
      .eq('author_id', reporterId)
      .eq('season', 2026)
      .eq('week_number', targetWeek)
      .maybeSingle();
    if (existing) return { run: false, reason: `Already published for Week ${targetWeek}` };
    return { run: true };
  };

  // 1. Marty Sullivan: Tuesday >= 12:00 PM PT
  const isMartyDue = (day === 'Tuesday' && hour >= 12) || ['Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'].includes(day);
  if (isMartyDue) {
    const check = await shouldAutoRun('marty_sullivan');
    if (check.run) {
      console.log('[autoDispatch] Marty Sullivan is overdue. Generating recap...');
      try {
        results.marty = await generateMartyRecap({ dryRun: false, seasonRecap: isSeasonRecap });
      } catch (err) {
        results.marty = { error: err.message };
      }
    } else {
      results.marty = { skipped: true, message: check.reason };
    }
  }

  // 2. Marcus Vance: Tuesday >= 2:00 PM (14:00) PT
  results.marcus = await selfHealMarcusPowerRankings(targetWeek);

  // 3. Chloe Carmichael: Wednesday >= 12:00 PM PT (including Week 18 Season Recap!)
  const isChloeDue = (day === 'Wednesday' && hour >= 12) || ['Thursday', 'Friday', 'Saturday', 'Sunday'].includes(day);
  if (isChloeDue) {
    const check = await shouldAutoRun('chloe_carmichael');
    if (check.run) {
      console.log('[autoDispatch] Chloe Carmichael is overdue. Generating column...');
      try {
        results.chloe = await generateChloeTransactions({ dryRun: false, seasonRecap: isSeasonRecap });
      } catch (err) {
        results.chloe = { error: err.message };
      }
    } else {
      results.chloe = { skipped: true, message: check.reason };
    }
  }

  // 4. Buck Callahan: Thursday >= 12:00 PM PT (including Week 18 Season Recap!)
  const isBuckDue = (day === 'Thursday' && hour >= 12) || ['Friday', 'Saturday', 'Sunday'].includes(day);
  if (isBuckDue) {
    const check = await shouldAutoRun('buck_callahan');
    if (check.run) {
      console.log('[autoDispatch] Buck Callahan is overdue. Generating column...');
      try {
        results.buck = await generateBuckPreview({ dryRun: false, seasonRecap: isSeasonRecap });
      } catch (err) {
        results.buck = { error: err.message };
      }
    } else {
      results.buck = { skipped: true, message: check.reason };
    }
  }

  let shutdownStatus = null;
  if (isSeasonRecap) {
    shutdownStatus = await checkAndTriggerSeasonEndShutdown(2026).catch(() => null);
  }

  return {
    day,
    hour,
    currentWeek: targetWeek,
    seasonRecap: isSeasonRecap,
    shutdownStatus,
    results,
  };
}
