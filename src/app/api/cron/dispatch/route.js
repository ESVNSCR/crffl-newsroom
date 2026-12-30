import { NextResponse } from 'next/server';
import { generateMartyRecap } from '@/lib/reporters/martySullivan';
import { generateChloeTransactions } from '@/lib/reporters/chloeCarmichael';
import { generateMarcusPowerRankings } from '@/lib/reporters/marcusVance';
import { generateBuckPreview } from '@/lib/reporters/buckCallahan';
import {
  getReporterScheduleById,
  normalizeReporterId,
  checkAndTriggerSeasonEndShutdown,
  getSeasonRecapProgress,
} from '@/lib/reporterSchedules';
import { verifyAdminSession } from '@/lib/adminAuth';
import { supabase } from '@/lib/supabase';
import { getNflState } from '@/lib/sleeper';

export const dynamic = 'force-dynamic';
export const maxDuration = 120; // 120s timeout for Vercel Pro serverless generation

const SCHEDULED_DAYS_FALLBACK = {
  marty: 'Tuesday',
  marty_sullivan: 'Tuesday',
  chloe: 'Wednesday',
  chloe_carmichael: 'Wednesday',
  marcus: 'Tuesday',
  marcus_vance: 'Tuesday',
  buck: 'Thursday',
  buck_callahan: 'Thursday',
};

function getPacificDay() {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    weekday: 'long',
  });
  return formatter.format(new Date());
}

async function handleDispatch(request) {
  try {
    const { searchParams } = new URL(request.url);
    const reporter = searchParams.get('reporter')?.toLowerCase();
    const secret = searchParams.get('secret');
    const force = searchParams.get('force') === 'true';

    // Verify Vercel Cron Secret OR Commissioner Session
    const authHeader = request.headers.get('authorization');
    const cronSecret = process.env.CRON_SECRET;
    const adminCheck = await verifyAdminSession(request);

    if (!adminCheck.authorized) {
      const isBearerValid = Boolean(cronSecret && authHeader === `Bearer ${cronSecret}`);
      const isQueryValid = Boolean(cronSecret && secret === cronSecret);
      if (!isBearerValid && !isQueryValid) {
        return NextResponse.json({ error: 'Unauthorized: Invalid Cron Secret or Commissioner clearance required' }, { status: 401 });
      }
    }

    // Auto Mode: evaluates day/time and dispatches overdue reporters
    if (reporter === 'auto' || !reporter) {
      const { autoDispatchOverdueReporters } = await import('@/lib/selfHealing');
      const autoResult = await autoDispatchOverdueReporters();
      return NextResponse.json({ success: true, mode: 'auto', ...autoResult });
    }

    const normId = normalizeReporterId(reporter);
    const validReporters = ['marty_sullivan', 'chloe_carmichael', 'marcus_vance', 'buck_callahan'];
    if (!validReporters.includes(normId)) {
      return NextResponse.json(
        { error: `Unknown reporter: "${reporter}". Valid options: marty, chloe, marcus, buck, auto` },
        { status: 400 }
      );
    }

    // Fetch dynamic schedule from Supabase
    const schedule = await getReporterScheduleById(normId);
    const expectedDay = schedule?.day_of_week || SCHEDULED_DAYS_FALLBACK[reporter] || 'Tuesday';
    const isEnabled = schedule ? schedule.enabled : true;

    if (!isEnabled && !force) {
      return NextResponse.json({
        success: true,
        skipped: true,
        offseasonShutdown: true,
        message: `Publication schedule paused: ${schedule?.reporter_name || reporter} is currently paused in the Commissioner Portal (Offseason Shutdown / Manual Pause). Use force=true or restart the Newsroom in /admin/schedule.`,
        reporter: normId,
      });
    }

    // Schedule Guard: Check day of the week in Pacific Time (Portland, Oregon)
    const currentPacificDay = getPacificDay();

    if (currentPacificDay !== expectedDay && !force) {
      return NextResponse.json(
        {
          error: `Publication schedule gate: ${schedule?.reporter_name || reporter} is scheduled for ${expectedDay}s (Pacific Time / Portland, OR). Current day in Portland is ${currentPacificDay}. Publication blocked to prevent premature article release.`,
          reporter,
          expectedDay,
          currentPacificDay,
          timezone: 'America/Los_Angeles (Portland, OR)',
        },
        { status: 400 }
      );
    }

    // Idempotency & Season-End Recap / Shutdown Check
    let currentWeek = 1;
    let seasonType = 'regular';
    try {
      const nflState = await getNflState();
      currentWeek = nflState?.week || 1;
      seasonType = nflState?.season_type || 'regular';
    } catch (err) {
      console.warn('Could not fetch NFL state for dispatch idempotency check:', err.message);
    }

    const isSeasonRecapWindow = currentWeek >= 18 || seasonType !== 'regular';
    const targetWeekNumber = isSeasonRecapWindow ? 18 : currentWeek;

    if (!force) {
      // If we are past Week 17 (Week 18 Season Recap week or postseason rollover):
      // Allow EACH of the 4 reporters to publish ONE final 2026 Season Recap (week_number = 18).
      // Once all 4 have published, automatically shut down the Newsroom until restarted next season!
      if (isSeasonRecapWindow) {
        const recapProgress = await getSeasonRecapProgress(2026);
        if (recapProgress.allPublished) {
          await checkAndTriggerSeasonEndShutdown(2026);
          return NextResponse.json({
            success: true,
            skipped: true,
            offseasonShutdown: true,
            message: `All 4 2026 Season Recap articles have been published. Newsroom is shut down for the offseason until restarted by the Commissioner.`,
            reporter: normId,
          });
        }
      }

      // Check if Marcus has already published power rankings for this week
      if (normId === 'marcus_vance') {
        const { data: existingRanking } = await supabase
          .from('power_rankings')
          .select('id, created_at')
          .eq('season', 2026)
          .eq('week_number', targetWeekNumber)
          .maybeSingle();

        if (existingRanking) {
          return NextResponse.json({
            success: true,
            skipped: true,
            message: `Power Rankings for Week ${targetWeekNumber} have already been published. Execution skipped to prevent duplicate release. Use force=true to override.`,
            reporter: normId,
            publishedAt: existingRanking.created_at,
          });
        }
      } else {
        // For other columnists, check newsroom_articles for existing publication this week
        const { data: existingArticle } = await supabase
          .from('newsroom_articles')
          .select('id, title, created_at')
          .eq('author_id', normId)
          .eq('season', 2026)
          .eq('week_number', targetWeekNumber)
          .maybeSingle();

        if (existingArticle) {
          return NextResponse.json({
            success: true,
            skipped: true,
            message: `${schedule?.reporter_name || reporter} has already published for Week ${targetWeekNumber} ("${existingArticle.title}"). Execution skipped to prevent duplicate release. Use force=true to override.`,
            reporter: normId,
            publishedAt: existingArticle.created_at,
          });
        }
      }
    }

    let result;
    switch (normId) {
      case 'marty_sullivan':
        result = await generateMartyRecap({ dryRun: false, seasonRecap: isSeasonRecapWindow });
        break;
      case 'chloe_carmichael':
        result = await generateChloeTransactions({ dryRun: false, seasonRecap: isSeasonRecapWindow });
        break;
      case 'marcus_vance':
        result = await generateMarcusPowerRankings({ dryRun: false, seasonRecap: isSeasonRecapWindow });
        break;
      case 'buck_callahan':
        result = await generateBuckPreview({ dryRun: false, seasonRecap: isSeasonRecapWindow });
        break;
    }

    // After any Season Recap dispatch, automatically shut down the Newsroom once all 4 recaps are live!
    let shutdownStatus = null;
    if (isSeasonRecapWindow) {
      shutdownStatus = await checkAndTriggerSeasonEndShutdown(2026).catch((err) => {
        console.warn('Season-end shutdown check error:', err.message);
        return null;
      });
    }

    return NextResponse.json({
      success: true,
      reporter: normId,
      seasonRecap: isSeasonRecapWindow,
      shutdownStatus,
      result,
    });
  } catch (err) {
    console.error('Error executing newsroom cron dispatch:', err);
    return NextResponse.json({ error: err.message, stack: err.stack }, { status: 500 });
  }
}

export async function GET(request) {
  return handleDispatch(request);
}

export async function POST(request) {
  return handleDispatch(request);
}
