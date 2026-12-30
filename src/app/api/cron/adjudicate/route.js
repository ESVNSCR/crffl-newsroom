import { NextResponse } from 'next/server';
import { getNflState } from '@/lib/sleeper';
import { adjudicateWeekContest } from '@/lib/contestAdjudicator';
import { syncHofWeekMatchups } from '@/lib/hofSync';
import { verifyAdminSession } from '@/lib/adminAuth';
import { supabase } from '@/lib/supabase';
import { areAllReportersPaused } from '@/lib/reporterSchedules';

export const dynamic = 'force-dynamic';
export const maxDuration = 120;

async function handleAdjudication(request) {
  const { searchParams } = new URL(request.url);
  const requestedWeek = searchParams.get('week');
  const secret = searchParams.get('secret');
  const force = searchParams.get('force') === 'true';
  const preview = searchParams.get('preview') === 'true';

  // Verify Cron Secret or Commissioner Session Cookie
  const authHeader = request.headers.get('authorization');
  const cronSecret = process.env.CRON_SECRET;
  const isBearerValid = cronSecret && authHeader === `Bearer ${cronSecret}`;
  const isQueryValid = cronSecret && secret === cronSecret;
  const adminCheck = await verifyAdminSession(request);

  if (!isBearerValid && !isQueryValid && !adminCheck.authorized) {
    return NextResponse.json({ error: 'Unauthorized: Commissioner clearance required' }, { status: 401 });
  }

  // Respect Offseason Shutdown unless explicitly forced or targeting a specific week
  if (!force && !requestedWeek && (await areAllReportersPaused())) {
    return NextResponse.json({
      success: true,
      skipped: true,
      offseasonShutdown: true,
      message: 'Newsroom is shut down for the offseason. Weekly adjudication & HOF sync paused until next season.',
    });
  }

  let weeksToAdjudicate = [];
  let hofWeeksToSync = [];
  if (requestedWeek) {
    const rw = Number(requestedWeek);
    if (rw <= 14) weeksToAdjudicate = [rw];
    if (rw >= 1 && rw <= 17) hofWeeksToSync = [rw];
  } else {
    const state = await getNflState().catch(() => ({ week: 1 }));
    const currentWeek = state.week || 1;
    const isRegularSeasonType = (state.season_type || 'regular') === 'regular';
    const effectiveWeek = isRegularSeasonType ? Math.min(17, currentWeek) : 17;

    // Check all uncompleted weekly contests (Weeks 1-14 only!)
    const { data: dbContests } = await supabase
      .from('weekly_contests')
      .select('week_number, status')
      .lte('week_number', Math.min(14, effectiveWeek))
      .neq('status', 'completed')
      .order('week_number', { ascending: true });

    if (dbContests && dbContests.length > 0) {
      weeksToAdjudicate = dbContests.map((c) => c.week_number).filter((w) => w >= 1 && w <= 14);
    } else if (effectiveWeek <= 14) {
      if (effectiveWeek > 1) weeksToAdjudicate.push(effectiveWeek - 1);
      weeksToAdjudicate.push(effectiveWeek);
    }

    // Also sync completed Playoff weeks (15-17) to Hall of Fame without crashing weekly_contests
    if (effectiveWeek >= 15) {
      if (effectiveWeek > 15) hofWeeksToSync.push(effectiveWeek - 1);
      if (effectiveWeek <= 17) hofWeeksToSync.push(effectiveWeek);
    }
  }

  try {
    const results = [];
    for (const w of weeksToAdjudicate) {
      const result = await adjudicateWeekContest(w, { force, preview });

      let hofSyncResult = null;
      if (result.isFinal && result.status === 'completed') {
        try {
          hofSyncResult = await syncHofWeekMatchups(w, { force, preview });
        } catch (hofErr) {
          console.warn(`HOF matchup sync notice for week ${w}:`, hofErr.message);
          hofSyncResult = { success: false, error: hofErr.message };
        }
      }

      results.push({
        week: w,
        adjudication: result,
        hofSync: hofSyncResult,
      });
    }

    // Playoff HOF Sync (Weeks 15-17 — weekly $10 contests do not run after Week 14)
    for (const pw of hofWeeksToSync) {
      if (weeksToAdjudicate.includes(pw)) continue;
      let hofSyncResult = null;
      try {
        hofSyncResult = await syncHofWeekMatchups(pw, { force, preview });
      } catch (hofErr) {
        console.warn(`Playoff HOF matchup sync notice for week ${pw}:`, hofErr.message);
        hofSyncResult = { success: false, error: hofErr.message };
      }
      results.push({
        week: pw,
        adjudication: {
          week: pw,
          status: 'not_applicable',
          message: `Week ${pw} is a CRFFL Playoff week — weekly $10 regular-season contests ended after Week 14.`,
        },
        hofSync: hofSyncResult,
      });
    }

    return NextResponse.json({
      success: true,
      timestamp: new Date().toISOString(),
      results: results.length === 1 ? results[0] : results,
      adjudication: results.length === 1 ? results[0].adjudication : results.map((r) => r.adjudication),
    });
  } catch (err) {
    console.error('Error during weekly contest adjudication:', err);
    return NextResponse.json(
      { error: err.message, stack: err.stack },
      { status: 500 }
    );
  }
}

export async function GET(request) {
  return handleAdjudication(request);
}

export async function POST(request) {
  return handleAdjudication(request);
}
