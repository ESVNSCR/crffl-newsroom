import { NextResponse } from 'next/server';
import { getNflState, getLeagueUsers, getLeagueRosters, getLeagueMatchups, getWinnersBracket, MANAGERS, DEFAULT_LEAGUE_ID } from '@/lib/sleeper';
import { getSleeperPlayerMap } from '@/lib/sleeperPlayers';
import { buildNewsroomPlayoffState } from '@/lib/playoffState';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    const requestedWeek = searchParams.get('week');

    // 1. Fetch current NFL state
    const nflState = await getNflState();
    const currentWeek = requestedWeek ? Number(requestedWeek) : (nflState?.week || 3);

    // 2. Fetch league users, rosters, and matchups
    const [users, rosters, matchupsRaw, playerMap] = await Promise.all([
      getLeagueUsers(DEFAULT_LEAGUE_ID),
      getLeagueRosters(DEFAULT_LEAGUE_ID),
      getLeagueMatchups(currentWeek, DEFAULT_LEAGUE_ID),
      getSleeperPlayerMap().catch(() => ({})),
    ]);

    // Build user mapping
    const userMap = {};
    (users || []).forEach(u => {
      userMap[u.user_id] = {
        username: u.display_name,
        teamName: u.metadata?.team_name || u.display_name,
        avatar: u.avatar,
      };
    });

    // Build roster mapping to manager metadata
    const rosterMap = {};
    (rosters || []).forEach(r => {
      const u = userMap[r.owner_id] || {};
      const username = u.username || '';
      
      // Match against MANAGERS constant
      const managerMeta = MANAGERS[username] || Object.values(MANAGERS).find(
        m => m.managerName.toLowerCase() === username.toLowerCase() ||
             m.teamName.toLowerCase() === (u.teamName || '').toLowerCase()
      ) || {
        managerName: username || `Team ${r.roster_id}`,
        teamName: u.teamName || `Team ${r.roster_id}`,
        logo: '/logos/league.png',
      };

      rosterMap[r.roster_id] = {
        rosterId: r.roster_id,
        ownerId: r.owner_id,
        managerName: managerMeta.managerName,
        teamName: managerMeta.teamName,
        logo: managerMeta.logo,
        record: `${r.settings?.wins || 0}-${r.settings?.losses || 0}`,
        totalPoints: Number(((r.settings?.fpts || 0) + (r.settings?.fpts_decimal || 0) / 100).toFixed(2)),
      };
    });

    // 3. Build rich per-roster live scoring objects (keyed by rosterId)
    const liveByRoster = {};
    const grouped = {};
    (matchupsRaw || []).forEach(m => {
      const rosterInfo = rosterMap[m.roster_id] || {
        managerName: `Roster ${m.roster_id}`,
        teamName: `Team ${m.roster_id}`,
        logo: '/logos/league.png',
        record: '0-0',
      };

      const starters = m.starters || [];
      const startersPoints = m.starters_points || [];
      const playersPoints = m.players_points || {};

      let startersPlayed = 0;
      let startersRemaining = 0;

      const starterDetails = starters.map((pid, idx) => {
        const pInfo = playerMap[pid] || {};
        const score = typeof startersPoints[idx] === 'number'
          ? startersPoints[idx]
          : (typeof playersPoints[pid] === 'number' ? playersPoints[pid] : 0);

        const hasPlayed = score !== 0;
        if (hasPlayed) {
          startersPlayed++;
        } else {
          startersRemaining++;
        }

        return {
          id: pid,
          name: pInfo.name || `Player ${pid}`,
          pos: pInfo.pos || 'N/A',
          team: pInfo.team || 'FA',
          points: Number(score.toFixed(2)),
          hasPlayed,
        };
      });

      const currentPoints = Number((typeof m.points === 'number' ? m.points : 0).toFixed(2));
      const projected = Number((currentPoints + (startersRemaining * 14.8)).toFixed(2));

      const teamObj = {
        rosterId: m.roster_id,
        managerName: rosterInfo.managerName,
        teamName: rosterInfo.teamName,
        logo: rosterInfo.logo,
        record: rosterInfo.record,
        points: currentPoints,
        currentPoints,
        projected,
        projectedPoints: projected,
        startersCount: starters.length,
        startersPlayed,
        startersRemaining,
        starters: starterDetails,
      };

      liveByRoster[m.roster_id] = teamObj;

      // Only group valid non-null matchup_ids for regular season H2H
      if (m.matchup_id != null) {
        if (!grouped[m.matchup_id]) grouped[m.matchup_id] = [];
        grouped[m.matchup_id].push(teamObj);
      }
    });

    const buildMatchupCard = (id, teamA, teamB, extra = {}) => {
      const pointsA = teamA.points || 0;
      const pointsB = teamB.points || 0;
      const margin = Number(Math.abs(pointsA - pointsB).toFixed(2));
      const leader = pointsA > pointsB ? teamA.managerName : pointsB > pointsA ? teamB.managerName : 'Tied';

      const projA = teamA.projected || 1;
      const projB = teamB.projected || 1;
      const totalProj = projA + projB;
      const winProbA = Math.max(5, Math.min(95, Math.round((projA / totalProj) * 100)));
      const winProbB = 100 - winProbA;

      const anyStartersPlaying = (teamA.startersRemaining > 0 || teamB.startersRemaining > 0);
      const isThriller = margin < 12 && anyStartersPlaying;
      const isBlowout = margin > 40;

      let statusLabel = 'Pre-Game';
      if (teamA.startersPlayed > 0 || teamB.startersPlayed > 0) {
        statusLabel = anyStartersPlaying ? 'In Progress' : 'Final';
      }

      const tA = { ...teamA, winProbability: winProbA };
      const tB = { ...teamB, winProbability: winProbB };

      return {
        matchupId: id,
        team1: tA,
        team2: tB,
        teamA: tA,
        teamB: tB,
        margin,
        projectedMargin: Number(Math.abs(projA - projB).toFixed(2)),
        leader,
        winProbA,
        winProbB,
        isThriller,
        isClose: isThriller || margin < 12,
        isBlowout,
        status: statusLabel,
        statusLabel,
        ...extra,
      };
    };

    // 4. Playoff Mode (Weeks 15-17) vs Regular Season (Weeks 1-14)
    let isPlayoffs = false;
    let playoffRound = null;
    let byeTeams = [];
    let toiletBowl = [];
    let matchups = [];

    if (currentWeek >= 15 && currentWeek <= 17) {
      const priorPlayoffWeeks = [15, 16, 17].filter(w => w < currentWeek);
      const [winnersBracket, ...priorMatchupsArr] = await Promise.all([
        getWinnersBracket(DEFAULT_LEAGUE_ID).catch(() => []),
        ...priorPlayoffWeeks.map(w => getLeagueMatchups(w, DEFAULT_LEAGUE_ID).catch(() => [])),
      ]);

      const playoffMatchupsByWeek = { [currentWeek]: matchupsRaw || [] };
      priorPlayoffWeeks.forEach((w, idx) => {
        playoffMatchupsByWeek[w] = Array.isArray(priorMatchupsArr[idx]) ? priorMatchupsArr[idx] : [];
      });

      const rostersForState = {};
      (rosters || []).forEach(r => {
        const info = rosterMap[r.roster_id] || {};
        rostersForState[r.roster_id] = {
          rosterId: r.roster_id,
          managerName: info.managerName,
          teamName: info.teamName,
          logoUrl: info.logo,
          division: r.settings?.division || null,
          wins: r.settings?.wins || 0,
          losses: r.settings?.losses || 0,
          ties: r.settings?.ties || 0,
          record: info.record || '0-0',
          pointsFor: info.totalPoints || 0,
        };
      });

      const pState = buildNewsroomPlayoffState({
        weekNumber: currentWeek,
        rostersMap: rostersForState,
        winnersBracket,
        playoffMatchupsByWeek,
      });

      isPlayoffs = true;
      playoffRound = pState.roundInfo.name;

      // Official Championship Bracket matchups ONLY
      matchups = pState.playoffMatchups
        .filter(pm => pm.teamA && pm.teamB)
        .map((pm, idx) => {
          const liveA = { ...(liveByRoster[pm.teamA.rosterId] || {}), seed: pm.teamA.seed };
          const liveB = { ...(liveByRoster[pm.teamB.rosterId] || {}), seed: pm.teamB.seed };
          return buildMatchupCard(idx + 1, liveA, liveB, {
            playoffLabel: pm.label,
            stage: pm.stage,
          });
        });

      // Week 15 First-Round Bye Teams
      byeTeams = pState.byeTeams.map(bt => ({
        ...(liveByRoster[bt.rosterId] || {}),
        seed: bt.seed,
      }));

      // Toilet Bowl 3-Week Cumulative Leaderboard (Weeks 15-17)
      toiletBowl = pState.toiletBowlTeams.map(tb => {
        const live = liveByRoster[tb.rosterId] || {};
        const priorBanked = Number((tb.cumulativeTotal - tb.currentWeekPoints).toFixed(2));
        const liveProjectedTotal = Number((priorBanked + (live.projected || tb.currentWeekPoints)).toFixed(2));
        return {
          ...live,
          rank: tb.toiletBowlRank,
          seed: tb.seed,
          droppedFromPlayoffs: tb.droppedFromPlayoffs,
          week15: tb.week15,
          week16: tb.week16,
          week17: tb.week17,
          priorBanked,
          cumulativeTotal: tb.cumulativeTotal,
          projectedCumulativeTotal: liveProjectedTotal,
        };
      });
    } else {
      matchups = Object.entries(grouped)
        .filter(([, teams]) => teams.length >= 2)
        .map(([mid, teams]) => buildMatchupCard(Number(mid), teams[0], teams[1]));
    }

    // Sort: GRITZone Thrillers first, then by closest margin
    matchups.sort((a, b) => {
      if (a.isThriller && !b.isThriller) return -1;
      if (!a.isThriller && b.isThriller) return 1;
      return a.margin - b.margin;
    });

    return NextResponse.json({
      success: true,
      week: currentWeek,
      isPlayoffs,
      playoffRound,
      seasonType: nflState?.season_type || 'regular',
      lastUpdated: new Date().toISOString(),
      matchups,
      byeTeams,
      toiletBowl,
    }, {
      headers: {
        'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=60',
      },
    });
  } catch (err) {
    console.error('live-matchups route error:', err);
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}
