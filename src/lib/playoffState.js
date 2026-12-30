import { getLeagueOverview, getWinnersBracket, getLeagueMatchups } from './sleeper.js';

/**
 * Unified CRFFL Playoff & Toilet Bowl State Resolver for Newsroom (Weeks 15-17).
 *
 * League Rules:
 * - 6 teams make the Championship Playoffs (2 Division Winners + 4 At-Large).
 * - Week 15 (Quarterfinals):
 *     - Division Winners (#1 & #2) have a FIRST-ROUND BYE and do NOT play an official H2H game.
 *     - Seeds #3-#6 re-seed and play 2 Quarterfinal matchups.
 *     - The 4 non-playoff teams (#7-#10) begin the 3-week cumulative Toilet Bowl.
 * - Week 16 (Semifinals):
 *     - Quarterfinal winners re-seed and advance to face Division Winners (#1 & #2).
 *     - The 2 Quarterfinal losers carry their Week 15 losing scores down into the Toilet Bowl
 *       with the 4 non-playoff teams (6 teams total).
 * - Week 17 (Championship Week):
 *     - Semifinal winners play for the CRFFL Championship; losers play for 3rd Place.
 *     - Toilet Bowl is a 3-week (Weeks 15 + 16 + 17) cumulative total score contest.
 *       Sleeper H2H matchups for Toilet Bowl teams DO NOT MATTER.
 */

export function getPlayoffRoundInfo(weekNumber) {
  const w = parseInt(weekNumber, 10);
  if (w === 15) return { isPlayoffs: true, round: 1, name: 'Playoff Quarterfinals', shortName: 'Quarterfinals', code: 'QF' };
  if (w === 16) return { isPlayoffs: true, round: 2, name: 'Playoff Semifinals', shortName: 'Semifinals', code: 'SF' };
  if (w === 17) return { isPlayoffs: true, round: 3, name: 'Championship Week', shortName: 'Championship', code: 'FINALS' };
  if (w > 17) return { isPlayoffs: true, round: 4, name: 'Season Complete', shortName: 'Final', code: 'FINAL' };
  return { isPlayoffs: false, round: 0, name: `Week ${w}`, shortName: `Week ${w}`, code: `W${w}` };
}

export function buildNewsroomPlayoffState({
  weekNumber,
  rostersMap = {},
  winnersBracket = [],
  playoffMatchupsByWeek = {},
}) {
  const week = parseInt(weekNumber, 10);
  const roundInfo = getPlayoffRoundInfo(week);

  if (!roundInfo.isPlayoffs) {
    return {
      isPlayoffs: false,
      weekNumber: week,
      roundInfo,
      byeTeams: [],
      playoffMatchups: [],
      allRounds: { qf: [], sf: [], finals: [] },
      toiletBowlTeams: [],
      teamStatusMap: {},
      promptSummary: '',
    };
  }

  const wb = Array.isArray(winnersBracket) ? winnersBracket : [];

  const getWeekEntry = (rosterId, w) => (playoffMatchupsByWeek[w] || []).find((m) => m.roster_id === rosterId) || null;
  const getWeekPts = (rosterId, w) => {
    const e = getWeekEntry(rosterId, w);
    return e ? parseFloat((e.points || 0).toFixed(2)) : 0;
  };

  // Resolve prior/current round winners & losers even before Sleeper updates winners_bracket on Tuesday morning
  const bracketById = {};
  wb.forEach((g) => { if (g.m != null) bracketById[g.m] = g; });

  const resolveOutcome = (game) => {
    if (!game) return { t1: null, t2: null, w: null, l: null };
    const resolveSlot = (directId, fromRef) => {
      if (directId) return directId;
      if (!fromRef || typeof fromRef !== 'object') return null;
      if (fromRef.w != null) return resolveOutcome(bracketById[fromRef.w]).w;
      if (fromRef.l != null) return resolveOutcome(bracketById[fromRef.l]).l;
      return null;
    };
    const t1 = resolveSlot(game.t1, game.t1_from);
    const t2 = resolveSlot(game.t2, game.t2_from);
    let w = game.w || null;
    let l = game.l || null;
    if ((!w || !l) && t1 && t2) {
      const r = game.r || game.round;
      const gameWeek = r === 1 ? 15 : r === 2 ? 16 : r === 3 ? 17 : null;
      if (gameWeek && week > gameWeek) {
        const p1 = getWeekPts(t1, gameWeek);
        const p2 = getWeekPts(t2, gameWeek);
        if (p1 > 0 || p2 > 0) {
          w = p1 >= p2 ? t1 : t2;
          l = p1 >= p2 ? t2 : t1;
        }
      }
    }
    return { t1, t2, w, l };
  };

  const resolvedWb = wb.map((g) => {
    const res = resolveOutcome(g);
    return { ...g, t1: res.t1, t2: res.t2, w: res.w, l: res.l };
  });

  const r1Games = resolvedWb.filter((m) => (m.r || m.round) === 1).sort((a, b) => a.m - b.m);
  const r2SemiGames = resolvedWb.filter((m) => (m.r || m.round) === 2 && !m.p).sort((a, b) => a.m - b.m);
  const r3Games = resolvedWb.filter((m) => (m.r || m.round) === 3).sort((a, b) => (a.p || 99) - (b.p || 99));

  const r1RosterIds = new Set();
  r1Games.forEach((g) => {
    if (g.t1) r1RosterIds.add(g.t1);
    if (g.t2) r1RosterIds.add(g.t2);
  });

  const byeRosterIds = [];
  r2SemiGames.forEach((g) => {
    if (g.t1 && !r1RosterIds.has(g.t1) && !byeRosterIds.includes(g.t1)) byeRosterIds.push(g.t1);
    if (g.t2 && !r1RosterIds.has(g.t2) && !byeRosterIds.includes(g.t2)) byeRosterIds.push(g.t2);
  });

  const playoffRosterSet = new Set([...byeRosterIds, ...r1RosterIds]);
  const allTeams = Object.values(rostersMap);

  // Fallback if winners_bracket not yet populated
  if (playoffRosterSet.size < 6 && allTeams.length >= 6) {
    const sorted = [...allTeams].sort((a, b) => b.wins - a.wins || b.pointsFor - a.pointsFor);
    const d1 = sorted.find((t) => t.division === 1);
    const d2 = sorted.find((t) => t.division === 2);
    [d1, d2].filter(Boolean).forEach((t) => {
      if (!byeRosterIds.includes(t.rosterId)) byeRosterIds.push(t.rosterId);
      playoffRosterSet.add(t.rosterId);
    });
    sorted.filter((t) => !playoffRosterSet.has(t.rosterId)).slice(0, 6 - playoffRosterSet.size).forEach((t) => playoffRosterSet.add(t.rosterId));
  }

  // Compute canonical seeds 1-10
  const seedMap = {};
  const sortedByes = byeRosterIds
    .map((id) => rostersMap[id])
    .filter(Boolean)
    .sort((a, b) => b.wins - a.wins || b.pointsFor - a.pointsFor);
  sortedByes.forEach((t, i) => { seedMap[t.rosterId] = i + 1; });

  const sortedWildcards = [...playoffRosterSet]
    .filter((id) => !byeRosterIds.includes(id))
    .map((id) => rostersMap[id])
    .filter(Boolean)
    .sort((a, b) => b.wins - a.wins || b.pointsFor - a.pointsFor);
  sortedWildcards.forEach((t, i) => { seedMap[t.rosterId] = i + 3; });

  const nonPlayoffTeams = allTeams
    .filter((t) => !playoffRosterSet.has(t.rosterId))
    .sort((a, b) => b.wins - a.wins || b.pointsFor - a.pointsFor);
  nonPlayoffTeams.forEach((t, i) => { seedMap[t.rosterId] = i + 7; });

  const hydrateGame = (g, w, label, shortLabel, stage) => {
    const t1 = g.t1 ? rostersMap[g.t1] : null;
    const t2 = g.t2 ? rostersMap[g.t2] : null;
    return {
      bracketMatchId: g.m,
      week: w,
      label,
      shortLabel,
      stage,
      winnerRosterId: g.w || null,
      loserRosterId: g.l || null,
      teamA: t1 ? { ...t1, seed: seedMap[t1.rosterId] || null, weekPoints: getWeekPts(t1.rosterId, w), rawMatchup: getWeekEntry(t1.rosterId, w) } : null,
      teamB: t2 ? { ...t2, seed: seedMap[t2.rosterId] || null, weekPoints: getWeekPts(t2.rosterId, w), rawMatchup: getWeekEntry(t2.rosterId, w) } : null,
    };
  };

  const qfGames = r1Games.map((g, i) => hydrateGame(g, 15, `Quarterfinal #${i + 1}`, `QF #${i + 1}`, 'quarterfinal'));
  const sfGames = r2SemiGames.map((g, i) => hydrateGame(g, 16, `Semifinal #${i + 1}`, `SF #${i + 1}`, 'semifinal'));
  const finalsGames = r3Games
    .filter((g) => g.p === 1 || g.p === 3)
    .map((g) => hydrateGame(
      g,
      17,
      g.p === 1 ? 'CRFFL Championship' : '3rd Place Matchup',
      g.p === 1 ? 'Championship' : '3rd Place',
      g.p === 1 ? 'championship' : 'third_place'
    ));

  const playoffMatchups = week === 15 ? qfGames : week === 16 ? sfGames : finalsGames;

  const byeTeams = sortedByes.map((t) => ({
    ...t,
    seed: seedMap[t.rosterId] || null,
    week15Points: getWeekPts(t.rosterId, 15),
    rawMatchup: getWeekEntry(t.rosterId, 15),
  }));

  // Toilet Bowl: 4 non-playoff teams in Week 15; expands to 6 in Weeks 16-17 with W15 QF losers carrying their W15 scores
  const qfLoserIds = r1Games.map((g) => g.l).filter(Boolean);
  const tbRosterIds = new Set(nonPlayoffTeams.map((t) => t.rosterId));
  if (week >= 16 || qfLoserIds.length > 0) {
    qfLoserIds.forEach((id) => tbRosterIds.add(id));
  }

  const toiletBowlTeams = [...tbRosterIds]
    .map((id) => {
      const info = rostersMap[id];
      if (!info) return null;
      const w15 = getWeekPts(id, 15);
      const w16 = week >= 16 ? getWeekPts(id, 16) : 0;
      const w17 = week >= 17 ? getWeekPts(id, 17) : 0;
      const cumulativeTotal = parseFloat((w15 + w16 + w17).toFixed(2));
      return {
        ...info,
        seed: seedMap[id] || null,
        droppedFromPlayoffs: qfLoserIds.includes(id),
        week15: w15,
        week16: w16,
        week17: w17,
        currentWeekPoints: getWeekPts(id, week),
        cumulativeTotal,
        rawMatchup: getWeekEntry(id, week),
      };
    })
    .filter(Boolean)
    .sort((a, b) => b.cumulativeTotal - a.cumulativeTotal || b.pointsFor - a.pointsFor);

  toiletBowlTeams.forEach((t, i) => { t.toiletBowlRank = i + 1; });

  // Status map per rosterId for quick lookup by reporters & UI cards
  const teamStatusMap = {};
  const champGame = finalsGames.find((g) => g.stage === 'championship');
  const thirdGame = finalsGames.find((g) => g.stage === 'third_place');

  const isSeasonComplete = week >= 18 || Boolean(champGame?.winnerRosterId);
  const resolveParticipant = (game, rosterId) => {
    if (!game || !rosterId) return null;
    if (game.teamA?.rosterId === rosterId) return game.teamA;
    if (game.teamB?.rosterId === rosterId) return game.teamB;
    return rostersMap[rosterId] ? { ...rostersMap[rosterId], weekPoints: getWeekPts(rosterId, 17) } : null;
  };

  const champion = champGame?.winnerRosterId ? resolveParticipant(champGame, champGame.winnerRosterId) : null;
  const runnerUp = champGame?.loserRosterId ? resolveParticipant(champGame, champGame.loserRosterId) : null;
  const thirdPlace = thirdGame?.winnerRosterId ? resolveParticipant(thirdGame, thirdGame.winnerRosterId) : null;
  const fourthPlace = thirdGame?.loserRosterId ? resolveParticipant(thirdGame, thirdGame.loserRosterId) : null;
  const toiletBowlChampion = isSeasonComplete && toiletBowlTeams.length > 0 ? toiletBowlTeams[0] : null;

  allTeams.forEach((t) => {
    const id = t.rosterId;
    const seed = seedMap[id] || null;
    const tb = toiletBowlTeams.find((x) => x.rosterId === id);

    if (champGame?.winnerRosterId === id) {
      teamStatusMap[id] = { bucket: 'champion', label: '🏆 2026 CRFFL CHAMPION', seed, isAlive: true, finalFinish: 1 };
    } else if (champGame?.loserRosterId === id) {
      teamStatusMap[id] = { bucket: 'runner_up', label: '🥈 2026 CRFFL Runner-Up', seed, isAlive: false, finalFinish: 2 };
    } else if (thirdGame?.winnerRosterId === id) {
      teamStatusMap[id] = { bucket: 'third_place', label: '🥉 3rd Place Finish', seed, isAlive: false, finalFinish: 3 };
    } else if (thirdGame?.loserRosterId === id) {
      teamStatusMap[id] = { bucket: 'fourth_place', label: '4th Place Finish', seed, isAlive: false, finalFinish: 4 };
    } else if (champGame && (champGame.teamA?.rosterId === id || champGame.teamB?.rosterId === id)) {
      teamStatusMap[id] = { bucket: 'championship', label: '🏆 Championship Finalist', seed, isAlive: true };
    } else if (thirdGame && (thirdGame.teamA?.rosterId === id || thirdGame.teamB?.rosterId === id)) {
      teamStatusMap[id] = { bucket: 'third_place', label: '🥉 3rd Place Game', seed, isAlive: false };
    } else if (week === 15 && byeRosterIds.includes(id)) {
      teamStatusMap[id] = { bucket: 'bye', label: `Seed #${seed} — First-Round Bye`, seed, isAlive: true };
    } else if (week === 15 && r1RosterIds.has(id)) {
      teamStatusMap[id] = { bucket: 'quarterfinal', label: `Seed #${seed} — Quarterfinalist`, seed, isAlive: true };
    } else if (week === 16 && sfGames.some((g) => g.teamA?.rosterId === id || g.teamB?.rosterId === id)) {
      teamStatusMap[id] = { bucket: 'semifinal', label: `Seed #${seed} — Semifinalist`, seed, isAlive: true };
    } else if (tb) {
      const tbLabel = isSeasonComplete && tb.toiletBowlRank === 1
        ? `🚽 Toilet Bowl Champion ($10 — ${tb.cumulativeTotal.toFixed(1)} pts)`
        : `🚽 Toilet Bowl #${tb.toiletBowlRank} (${tb.cumulativeTotal.toFixed(1)} pts)`;
      teamStatusMap[id] = {
        bucket: 'toilet_bowl',
        label: tbLabel,
        seed,
        isAlive: false,
        finalFinish: 4 + tb.toiletBowlRank,
        toiletBowlRank: tb.toiletBowlRank,
        cumulativeTotal: tb.cumulativeTotal,
        droppedFromPlayoffs: tb.droppedFromPlayoffs,
      };
    } else {
      teamStatusMap[id] = { bucket: 'active', label: `Seed #${seed}`, seed, isAlive: playoffRosterSet.has(id) };
    }
  });

  // Build crisp prompt summary for all 4 CRFFL reporters
  const lines = [];
  lines.push(`=== CRFFL PLAYOFF MODE — WEEK ${week}: ${roundInfo.name.toUpperCase()} ===`);
  lines.push('OFFICIAL CRFFL POSTSEASON RULES (DO NOT VIOLATE):');
  lines.push('1. 6 teams make the Championship Playoffs (2 Division Winners + 4 At-Large).');
  lines.push('2. WEEK 15 (QUARTERFINALS): The 2 Division Winners (#1 & #2) have a FIRST-ROUND BYE and DO NOT PLAY an official head-to-head matchup in Week 15. Seeds #3-#6 re-seed and play 2 Quarterfinal matchups.');
  lines.push('3. WEEK 16 (SEMIFINALS): The 2 Week 15 winners advance and re-seed to play the two Division Winners (#1 & #2).');
  lines.push('4. WEEK 17 (CHAMPIONSHIP): Semifinal winners play for the CRFFL Championship; Semifinal losers play for 3rd Place.');
  lines.push('5. TOILET BOWL (WEEKS 15, 16, 17 — 3-WEEK CUMULATIVE CONTEST): The 4 non-playoff teams start in Week 15. The 2 losers of the Week 15 Quarterfinals TAKE THEIR WEEK 15 LOSING SCORES WITH THEM and drop down into the Toilet Bowl (6 teams total). Sleeper still shows H2H pairings for Toilet Bowl teams, but THOSE H2H MATCHUPS DO NOT MATTER — ONLY the 3-week accumulated total score (Week 15 + Week 16 + Week 17) determines the Toilet Bowl Champion ($10 prize).');
  lines.push('6. Weekly $10 regular-season contests ENDED after Week 14. Do NOT promise or invent a Week 15/16/17 weekly $10 challenge.');

  if (week === 15 && byeTeams.length > 0) {
    lines.push('\nFIRST-ROUND BYE TEAMS (IDLE IN WEEK 15 — NO OFFICIAL H2H OPPONENT):');
    byeTeams.forEach((t) => {
      lines.push(`- Seed #${t.seed}: ${t.managerName} (${t.teamName}, ${t.record}, ${t.pointsFor.toFixed(2)} PF) — ${t.divisionName || 'Division'} Winner BYE`);
    });
  }

  if (playoffMatchups.length > 0) {
    lines.push(`\nOFFICIAL WEEK ${week} CHAMPIONSHIP BRACKET MATCHUPS:`);
    playoffMatchups.forEach((m) => {
      const aStr = m.teamA ? `#${m.teamA.seed} ${m.teamA.managerName} (${m.teamA.teamName}, ${m.teamA.record}) [${m.teamA.weekPoints.toFixed(2)} pts]` : 'TBD';
      const bStr = m.teamB ? `#${m.teamB.seed} ${m.teamB.managerName} (${m.teamB.teamName}, ${m.teamB.record}) [${m.teamB.weekPoints.toFixed(2)} pts]` : 'TBD';
      lines.push(`- ${m.label}: ${aStr} vs ${bStr}`);
    });
  }

  if (toiletBowlTeams.length > 0) {
    lines.push(`\nTOILET BOWL 3-WEEK CUMULATIVE STANDINGS (${toiletBowlTeams.length} TEAMS — IGNORE SLEEPER H2H PAIRINGS):`);
    toiletBowlTeams.forEach((t) => {
      const tag = t.droppedFromPlayoffs ? ' [Dropped from W15 QF w/ W15 score]' : '';
      lines.push(`- TB #${t.toiletBowlRank}: ${t.managerName} (${t.teamName}) | Total: ${t.cumulativeTotal.toFixed(2)} pts (W15: ${t.week15.toFixed(2)}, W16: ${t.week16.toFixed(2)}, W17: ${t.week17.toFixed(2)})${tag}`);
    });
  }

  if (isSeasonComplete) {
    lines.push('\n=== OFFICIAL 2026 CRFFL FINAL SEASON RESULTS (SEASON VI COMPLETE) ===');
    if (champion && runnerUp) {
      lines.push(`- 🏆 2026 CRFFL CHAMPION: ${champion.managerName} (${champion.teamName}) defeated ${runnerUp.managerName} (${runnerUp.teamName}), ${champion.weekPoints.toFixed(2)} to ${runnerUp.weekPoints.toFixed(2)}!`);
    }
    if (thirdPlace && fourthPlace) {
      lines.push(`- 🥉 3RD PLACE: ${thirdPlace.managerName} (${thirdPlace.teamName}) defeated ${fourthPlace.managerName} (${fourthPlace.teamName}), ${thirdPlace.weekPoints.toFixed(2)} to ${fourthPlace.weekPoints.toFixed(2)}.`);
    }
    if (toiletBowlChampion) {
      lines.push(`- 🚽 2026 TOILET BOWL CHAMPION ($10 PRIZE): ${toiletBowlChampion.managerName} (${toiletBowlChampion.teamName}) with a 3-week cumulative total of ${toiletBowlChampion.cumulativeTotal.toFixed(2)} pts (W15: ${toiletBowlChampion.week15.toFixed(2)}, W16: ${toiletBowlChampion.week16.toFixed(2)}, W17: ${toiletBowlChampion.week17.toFixed(2)}).`);
    }
  }

  return {
    isPlayoffs: true,
    isSeasonComplete,
    weekNumber: week,
    roundInfo,
    seedMap,
    playoffRosterIds: [...playoffRosterSet],
    byeTeams,
    playoffMatchups,
    allRounds: { qf: qfGames, sf: sfGames, finals: finalsGames },
    toiletBowlTeams,
    teamStatusMap,
    seasonSummary: {
      champion,
      runnerUp,
      thirdPlace,
      fourthPlace,
      toiletBowlChampion,
    },
    promptSummary: lines.join('\n'),
  };
}

export async function getNewsroomPlayoffState(targetWeek = null, existingOverview = null) {
  const overview = existingOverview || (await getLeagueOverview());
  const week = targetWeek ? parseInt(targetWeek, 10) : (overview.state?.week || 1);

  if (week < 15) {
    return buildNewsroomPlayoffState({ weekNumber: week, rostersMap: overview.rosters });
  }

  const weeksToFetch = [15, 16, 17].filter((w) => w <= Math.min(17, week));
  const [wb, ...weeklyMatchups] = await Promise.all([
    getWinnersBracket().catch(() => []),
    ...weeksToFetch.map((w) => getLeagueMatchups(w).catch(() => [])),
  ]);

  const playoffMatchupsByWeek = {};
  weeksToFetch.forEach((w, idx) => {
    playoffMatchupsByWeek[w] = Array.isArray(weeklyMatchups[idx]) ? weeklyMatchups[idx] : [];
  });

  return buildNewsroomPlayoffState({
    weekNumber: week,
    rostersMap: overview.rosters,
    winnersBracket: wb,
    playoffMatchupsByWeek,
  });
}
