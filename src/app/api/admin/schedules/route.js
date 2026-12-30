import { NextResponse } from 'next/server';
import { verifyAdminSession } from '@/lib/adminAuth';
import {
  getReporterSchedules,
  updateReporterSchedule,
  setAllReportersEnabled,
  areAllReportersPaused,
  getSeasonRecapProgress,
} from '@/lib/reporterSchedules';

export const dynamic = 'force-dynamic';

export async function GET(request) {
  try {
    const auth = await verifyAdminSession(request);
    if (!auth.authorized) {
      return NextResponse.json(
        { error: auth.error || 'Unauthorized: Commissioner clearance required.' },
        { status: 401 }
      );
    }

    const [schedules, offseasonShutdown, recapProgress] = await Promise.all([
      getReporterSchedules(),
      areAllReportersPaused(),
      getSeasonRecapProgress(2026).catch(() => null),
    ]);
    return NextResponse.json({
      success: true,
      schedules,
      offseasonShutdown,
      recapProgress,
    });
  } catch (err) {
    console.error('Error fetching reporter schedules:', err);
    return NextResponse.json(
      { error: err.message || 'Failed to fetch reporter schedules.' },
      { status: 500 }
    );
  }
}

export async function POST(request) {
  try {
    const auth = await verifyAdminSession(request);
    if (!auth.authorized) {
      return NextResponse.json(
        { error: auth.error || 'Unauthorized: Commissioner clearance required.' },
        { status: 401 }
      );
    }

    const body = await request.json();
    const { action, reporter_id, day_of_week, time_of_day, enabled } = body;

    // Bulk Newsroom Offseason Shutdown / New-Season Restart actions
    if (action === 'shutdown_offseason' || action === 'restart_season') {
      const enableAll = action === 'restart_season';
      const updatedSchedules = await setAllReportersEnabled(
        enableAll,
        enableAll ? 'Commissioner Eric Vaughan (Season Restart)' : 'Commissioner Eric Vaughan (Offseason Shutdown)'
      );
      return NextResponse.json({
        success: true,
        action,
        offseasonShutdown: !enableAll,
        schedules: updatedSchedules,
      });
    }

    if (!reporter_id) {
      return NextResponse.json(
        { error: 'Missing required parameter: reporter_id.' },
        { status: 400 }
      );
    }

    const updated = await updateReporterSchedule(
      reporter_id,
      { day_of_week, time_of_day, enabled },
      'Commissioner Eric Vaughan'
    );

    return NextResponse.json({ success: true, schedule: updated });
  } catch (err) {
    console.error('Error updating reporter schedule:', err);
    return NextResponse.json(
      { error: err.message || 'Failed to update reporter schedule.' },
      { status: 500 }
    );
  }
}

