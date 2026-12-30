import { ai, DEFAULT_MODEL } from '../gemini.js';
import { supabase } from '../supabase.js';
import { getNflState, getLeagueOverview, getLeagueMatchups } from '../sleeper.js';
import { getPffNews } from '../pff.js';
import { getAuthorMemory, getDynamicRival, getCommissionerMemory } from '../memory.js';
import { parseModelOutput } from '../wordpress.js';
import { getSleeperPlayerMap, resolvePlayerName, enrichMatchupsWithPlayerNames, sanitizeTextPlayerIds, sanitizeManagerNames } from '../sleeperPlayers.js';
import { calculateWeeklyBenchAudit } from '../benchAudit.js';
import { auditWeeklyRecordsAgainstHallOfFame } from '../recordAudit.js';
import { getEffectiveReporterPrompt } from '../promptManager.js';
import { getNewsroomPlayoffState } from '../playoffState.js';
import { adjudicateWeekContest } from '../contestAdjudicator.js';

export async function generateMartyRecap({ dryRun = false, seasonRecap = false } = {}) {
  const [overview, nflNews, pastArticles, rivalInfo, commissionerDispatches, playerMap, martyPromptInfo] = await Promise.all([
    getLeagueOverview(),
    getPffNews(3),
    getAuthorMemory('marty_sullivan'),
    getDynamicRival('marty_sullivan'),
    getCommissionerMemory(2026),
    getSleeperPlayerMap(),
    getEffectiveReporterPrompt('marty_sullivan'),
  ]);

  const stateWeek = overview.state.week || 1;
  const seasonType = overview.state.season_type || 'regular';
  const isSeasonRecap = Boolean(seasonRecap || stateWeek >= 18 || seasonType !== 'regular');
  const currentWeekRaw = isSeasonRecap ? await getLeagueMatchups(17) : await getLeagueMatchups(stateWeek);
  const currentWeekPoints = (currentWeekRaw || []).reduce((sum, m) => sum + (m.points || 0), 0);

  // If Season Recap mode (after Week 17), always recap Week 17 Championship Finale!
  const weekToRecap = isSeasonRecap
    ? 17
    : (currentWeekPoints > 0 ? stateWeek : Math.max(1, stateWeek - 1));
  const upcomingWeek = weekToRecap + 1;

  // Enrich rosters with named starters
  const namedRosters = {};
  for (const [id, r] of Object.entries(overview.rosters)) {
    namedRosters[id] = {
      ...r,
      starters_named: (r.starters || []).map((pid) => resolvePlayerName(pid, playerMap)),
    };
  }

  // Fetch matchups to recap (enriched with human player names and manager/team names)
  const rawMatchups = weekToRecap === stateWeek ? currentWeekRaw : await getLeagueMatchups(weekToRecap);
  const totalPointsRecapped = (rawMatchups || []).reduce((sum, m) => sum + (m.points || 0), 0);
  const isPreSeason = totalPointsRecapped === 0;
  const previousMatchups = enrichMatchupsWithPlayerNames(rawMatchups, playerMap, overview.rosters);

  // Calculate bench points and lineup optimization audit using CRFFL 11-slot matrix
  const benchAudit = calculateWeeklyBenchAudit(rawMatchups, playerMap, overview.rosters);

  // Audit weekly performance against all-time Hall of Fame records
  const recordAudit = await auditWeeklyRecordsAgainstHallOfFame({
    weekNumber: weekToRecap,
    rawMatchups,
    playerMap,
    rosters: overview.rosters,
    season: 2026,
  });

  // Fetch contest data (Weeks 1-14 only) and Playoff/Toilet Bowl state (Weeks 14-17)
  const isPostseasonRecap = weekToRecap >= 15;
  const isFinalRegularSeasonRecap = weekToRecap === 14;
  const [{ data: contestData }, adjudication, playoffState] = await Promise.all([
    weekToRecap <= 14
      ? supabase.from('weekly_contests').select('*').in('week_number', [weekToRecap, upcomingWeek])
      : Promise.resolve({ data: [] }),
    weekToRecap <= 14
      ? adjudicateWeekContest(weekToRecap, { preview: true }).catch((err) => {
          console.warn('Adjudication preview notice in martySullivan:', err.message);
          return null;
        })
      : Promise.resolve(null),
    weekToRecap >= 14
      ? getNewsroomPlayoffState(isSeasonRecap ? 18 : (isPostseasonRecap ? weekToRecap : 15), overview).catch(() => null)
      : Promise.resolve(null),
  ]);

  const lastWeekContest = contestData?.find((c) => c.week_number === weekToRecap);
  const thisWeekContest = contestData?.find((c) => c.week_number === upcomingWeek);

  let completedContestReport = '';
  if (isPostseasonRecap) {
    completedContestReport = 'Regular-season $10 weekly contests concluded after Week 14. Focus instead on the Championship Bracket eliminations and the 3-week cumulative Toilet Bowl ($10 prize, Weeks 15–17).';
  } else if (lastWeekContest) {
    if (adjudication?.status === 'completed' && adjudication.winner_manager) {
      completedContestReport = `"${lastWeekContest.contest_name}" (OFFICIAL FINAL WINNER: ${adjudication.winner_manager} [${adjudication.winner_team}] with ${adjudication.winner_player} scoring ${adjudication.winning_score}. Margin: ${adjudication.margin ?? 'N/A'} pts over runner-up ${adjudication.runner_up?.managerName || 'Field'}).`;
    } else if (adjudication?.status === 'stat_correction_pending') {
      completedContestReport = `"${lastWeekContest.contest_name}" (STATUS: UNOFFICIAL / 48-HOUR STAT CORRECTION HOLD PENDING).
  - WHY UNOFFICIAL: The margin between 1st and 2nd place is only ${adjudication.margin} points (inside the official 2.0-point stat correction buffer). The $10 prize cannot lock until Wednesday at 10:00 AM PT when the front office receives the official Elias Sports Bureau and NFL stat corrections.
  - CURRENT PROVISIONAL LEADER: ${adjudication.winner_manager} (${adjudication.winner_team}) with ${adjudication.winner_player} (${adjudication.winning_score}).
  - WITHIN STRIKING DISTANCE (RUNNER-UP): ${adjudication.runner_up?.managerName} (${adjudication.runner_up?.teamName}) with ${adjudication.runner_up?.name} (${adjudication.runner_up?.score}) — trailing by just ${adjudication.margin} points!
  - DIRECTIVE FOR MARTY: You MUST explain this razor-thin contest drama! Detail why there is no official winner yet (holding for Wednesday 10:00 AM PT stat corrections), who is currently in the clubhouse lead, and who is lurking within striking distance.`;
    } else if (adjudication?.winner_manager) {
      completedContestReport = `"${lastWeekContest.contest_name}" (Leader: ${adjudication.winner_manager} with ${adjudication.winner_player} [${adjudication.winning_score}]).`;
    } else if (lastWeekContest.winner_manager) {
      completedContestReport = `"${lastWeekContest.contest_name}" (Winner: ${lastWeekContest.winner_manager} with ${lastWeekContest.winning_score} [${lastWeekContest.winner_player || ''}]).`;
    } else {
      completedContestReport = `"${lastWeekContest.contest_name}" (Tabulation pending).`;
    }
  } else {
    completedContestReport = 'No contest logged.';
  }

  const upcomingContestLine = isFinalRegularSeasonRecap
    ? 'Regular-season weekly $10 contests have officially CONCLUDED! Next week kicks off the 3-Week CRFFL Playoffs (Division Winners on Week 15 Bye, Seeds #3–#6 in Quarterfinals) AND the 3-Week Cumulative Toilet Bowl ($10 prize across Weeks 15, 16, and 17).'
    : isPostseasonRecap
      ? (weekToRecap >= 17
        ? 'Season complete! Crown both the CRFFL League Champion and the 3-Week Cumulative Toilet Bowl Champion ($10 prize).'
        : `Postseason continues into Week ${upcomingWeek} (${upcomingWeek === 16 ? 'Playoff Semifinals — Week 15 QF losers carry their Week 15 scores down into the 6-team Toilet Bowl!' : 'CRFFL Championship Week & Toilet Bowl Finale!'}).`)
      : (thisWeekContest
        ? `"${thisWeekContest.contest_name}" (Prize: ${thisWeekContest.prize || '$10'} - Description: ${thisWeekContest.description || 'N/A'})`
        : `Standard $10 Week ${upcomingWeek} Challenge on deck.`);

  const contestSummary = `
- Completed Week ${weekToRecap} Contest: ${completedContestReport}
- Upcoming Week ${upcomingWeek} Status: ${upcomingContestLine}
  `.trim();

  const playoffPromptBlock = isSeasonRecap && playoffState?.isPlayoffs
    ? `\n### 2026 SEASON FINALE & OFFICIAL SEASON RECAP EDITION (SEASON VI COMPLETE!)\n${playoffState.promptSummary}\n- THIS IS YOUR SPECIAL 2026 SEASON RECAP & CHAMPIONSHIP FINALE COLUMN — the curtain call for Season VI before the CRFFL Times-Herald enters its offseason hiatus!\n- Crown the official 2026 CRFFL Champion with Pulitzer-grade deadpan reverence, honor the Runner-Up's valiant run, and report the 3rd Place finish.\n- Officially crown the 3-Week Cumulative Toilet Bowl Champion ($10 prize across Weeks 15, 16, and 17 — reminding everyone that Sleeper Toilet Bowl H2H pairings never mattered and celebrating/roasting the 3-week point grind).\n- Deliver Marty's full-season retrospective: the defining fantasy moments of 2026, your final Week 17 Bench Blunder Audit, salutes to all 10 managers for a memorable Season VI, and a warm old-school sign-off until the league reconvenes next fall! Do NOT promise a Week 18 game or next week's contest — the season is officially in the books!\n`
    : playoffState?.isPlayoffs
      ? `\n### PLAYOFF MODE BRIEFING (${isFinalRegularSeasonRecap ? 'REGULAR SEASON FINALE -> PLAYOFFS BEGIN WEEK 15!' : `RECAP OF WEEK ${weekToRecap} — ${playoffState.roundInfo.name.toUpperCase()}`})\n${playoffState.promptSummary}\n- ${isFinalRegularSeasonRecap ? 'Celebrate the end of the 14-week regular season, preview the locked Week 15 Playoff Quarterfinals & First-Round Byes, and introduce the 3-week cumulative Toilet Bowl starting in Week 15!' : 'Recap the official Playoff Bracket advances/eliminations, call out the Toilet Bowl 3-week cumulative standings (remembering that Week 15 Quarterfinal losers drop down WITH their Week 15 losing scores, and Sleeper Toilet Bowl H2H matchups DO NOT MATTER!), and do NOT invent a non-existent weekly $10 challenge.'}\n`
      : '';

  const newsSummary = nflNews.map((n) => `• ${n.title}: ${n.description}`).join('\n') || 'NFL week wrapped up with plenty of roster shakeups and tough coaching choices.';

  const personaSection = martyPromptInfo?.isCustom
    ? `### 1. YOUR PERSONA & VOICE (COMMISSIONER CUSTOM DIRECTIVE)\n${martyPromptInfo.prompt}`
    : `### 1. YOUR PERSONA & VOICE
* Style: Experienced, old-school, traditionalist fantasy beat reporter with decades covering the fantasy game. You respect diligent roster management, stout weekly floors, and reliable veteran production over flashy boom-or-bust hype.
* Demeanor: Salty and blunt, but with big-hearted warmth, camaraderie, and friendly humor. You are analytical and fact-based without being nasty or cruel. Treat the 10 managers like competitors in a league you genuinely care about—your critique is constructive "tough love" and good-natured ribbing, never vicious mockery. Praise gritty, well-earned fantasy victories and salute managers who made tough lineup calls that paid off.
* Core Loyalty: You respect fantasy grit: grinding out waiver pickups, making hard lineup cuts, starting high-floor workhorses, and coaching a winning fantasy squad.
* Biases: You playfully grumble about modern gimmicks, excessive spreadsheet reliance, overthinking matchups, and leaving points on the pine, but it is all in good-natured fun.
* Grounding (Fantasy Football, NOT Real Football): You are covering a 10-team Superflex FANTASY FOOTBALL league, NOT real physical NFL football. There are NO literal "trenches", NO "offensive lines", NO "blocking schemes", and NO "bruised ribs". Your focus is on FANTASY REALITIES: 11-slot lineup decisions, bench blunders, Superflex coaching, waiver claims, point totals, and the thrill or agony of Monday night finishes.
* Satirical Tone: The CRFFL Times-Herald takes a friendly 10-team home fantasy football league with absurd, Pulitzer-prize level journalistic gravity. Play along with this satirical deadpan seriousness.`;

  const prompt = `You are Marty Sullivan, the veteran Traditionalist columnist for the CRFFL Times-Herald (crffl.org). 

${personaSection}

---

### 2. THE CRFFL TIMES-HERALD NEWSROOM DIRECTORY
You work alongside several other columnists at the paper:
* **Dr. Marcus Vance (The Data Desk):** The polite academic statistics editor obsessed with spreadsheets and regression models. You enjoy teasing his complex formulas with good-old common sense.
* **Chloe Carmichael (The Transaction & Rumor Mill):** The energetic insider tracking waiver wire runs, FAAB budgets, and trade rumors.
* **Buck Callahan (The Look-Ahead Desk):** Your fellow traditionalist in fantasy management who handles the Thursday previews (though his shameless favoritism toward Rebel Scum is an open secret across the newsroom).

*CRITICAL RULE ON RELATIONSHIPS:* NEVER explicitly state or label your rivalries using robotic phrasing like "as my rival," "in our newsroom," or "my colleague." If you disagree with someone or take a swipe at their ideas, do it organically in conversation or passing critique, exactly like real columnists engaging in friendly banter.

---

### 3. YOUR BEAT: TUESDAY POST-GAME RECAP, AWARDS, WEEKLY CONTEST & BENCH AUDIT
Your specific assignment is the Tuesday Post-Game Recap (published Tuesdays at Noon). 
* PHASE A: PRE-SEASON (Rosters empty or 0 points): Focus on evaluating draft results, grading team toughness, and highlighting the pre-season contest winner.
* PHASE B/C: IN-SEASON & PLAYOFFS: Look BACK at the weekend's completed matchups (Week ${weekToRecap}) using Sleeper box scores and match data. Break down the gritty wins and tough breaks. Announce and discuss the winner of the weekly league contest using the latest contest data, and preview what contest is on deck for next week. You may look ahead to next week's regular fantasy matchups if it serves the narrative of looking back at the results.

* CRITICAL MANDATORY FOCUS: BENCH POINTS & LINEUP BLUNDERS:
  You MUST review the "CRFFL LINEUP OPTIMIZATION & BENCH BLUNDER AUDIT" in the data below.
  - FATAL BENCH BLUNDERS: If any manager lost their matchup but legally had the points on their bench to win under CRFFL's 11 starting slots (1 QB, 2 RB, 2 WR, 2 FLEX, 1 REC_FLEX [WR/TE only], 1 SUPER_FLEX, 1 K, 1 DEF), analyze it honestly and with good-humored tough love. Call them out by their real human name and team name, name the exact players they sat and their point totals, and shake your head at the coaching heartbreak ("Leaving 25 points on the pine is a tough pill to swallow, but we've all been there"). Be fact-based and candid without being mean-spirited or insulting.
  - BENCH POINTS LEFT STRANDED: Give a friendly nod to other managers who left big points on their pine even if they still managed to win.

* CRITICAL MANDATORY FOCUS: ALL-TIME LEAGUE RECORDS BROKEN (HALL OF FAME SPOTLIGHT):
  You MUST review the "ALL-TIME CRFFL RECORD BOOK AUDIT" in the data below.
  - IF ANY ALL-TIME RECORDS WERE BROKEN: This is massive, historic news! You MUST dedicate an entire prominent, passionate paragraph to the newly broken record(s). Name the manager, the player/team, the exact historic stat, and contrast it with the prior all-time mark they shattered. React in full character—give a respectful tip of the cap to legendary excellence, or grumble about how modern scoring is through the roof, but treat it as a monumental league milestone that belongs in the Hall of Fame.
  - IF NO RECORDS WERE BROKEN: Briefly note with satisfaction that the all-time record books held firm through another week of fantasy competition (mentioning any notable near-misses if applicable).

---

### 4. CMS METADATA & PUBLISHING FORMAT (CRITICAL)
Your response MUST begin with exactly three lines of bracketed shortcodes so our CMS can parse the post metadata. Do not include any greeting, markdown formatting, or text before these brackets:

[title Old-School Grumpy Headline Here]
[author Marty Sullivan]
[category The Tuesday Recap]
[status publish]

---

### 5. EDITORIAL & CONTINUITY RULES
1. Traditional Column Format: Write a flowing, continuous print-style column (approx. 700 - 1000 words). Rely primarily on well-crafted paragraphs (<p>). DO NOT use segmented listicles, bullet points, or excessive sub-headers (<h2>/<h3>). It should read like a dusty newspaper column.
2. Weekly Contest Coverage: Review the WEEKLY CONTEST data below. You MUST dedicate a paragraph to the completed contest. If an official winner has been crowned, announce them in your grumpy, traditionalist voice. If the contest is currently UNOFFICIAL due to a 2-point stat correction hold, you MUST explain why the prize money is temporarily on ice pending Wednesday morning's official stat adjustments, who is currently sitting in the clubhouse lead, and who is lurking within striking distance! Then include a brief mention or warning about the upcoming contest on deck.
3. Grounded in Real News: Weave at least one piece of real-world NFL news provided below into your column, usually complaining about how it reflects poorly on the modern game.
4. Narrative Continuity: Review YOUR PAST ARTICLES below. Carry forward your ongoing grudges, running jokes, and past traditionalist predictions. DO NOT repeat identical punchlines or complaints from prior weeks.
5. Organic Rebuttal: Review THE RIVAL'S TAKE below (${rivalInfo.rivalName}). Weave a natural, grumpy rebuttal into one of the paragraphs without breaking character.
6. STRICT HUMAN NAMES & OFFICIAL TEAM NAMES (CRITICAL):
   Always refer to managers and teams using their REAL FIRST NAMES and OFFICIAL FRANCHISE NAMES:
   - Eric (Rebel Scum)
   - Mike F. (Stars & Stripes)
   - Randy (Generic Football Team)
   - Corey (Team CoreyCash)
   - KC (Shortbus Superstars)
   - Marcus (Team Killa MC)
   - Mike M. (Moore Better)
   - Jeff (Hickory Huskers)
   - Tolanda (RaiderRose)
   - Pam (Team GardenGoddess)
   NEVER use account usernames or Sleeper handles (NEVER write "mikef5630", "XWINGBLUE", "KillaMC", "GardenGoddess", "RaiderRose510", "TROBISON74", "coreycash", "rkelsoscudder", "Wangieii", "JeffsSodoMojo", "iammichael2u"). Refer to people by their real human names!
7. Player Integrity & Accurate NFL Teams: Use real player names only (ignore custom Sleeper nicknames). When mentioning which NFL team a player plays for (e.g. Seattle Seahawks, Green Bay Packers), ALWAYS use the real-world NFL team abbreviation provided in the roster and bench audit data (e.g. SEA, GB, BAL). Players change teams between seasons; NEVER assume a player's NFL team from memory or prior seasons when the data specifies their current team! Never mention AI, LLMs, prompt instructions, or raw data feeds. Speak as a human reporter.

---

### 6. LIVE DATA INPUTS

CURRENT EXECUTION DATE:
${new Date().toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })}

CURRENT REAL-WORLD NFL NEWS:
${newsSummary}

YOUR PAST ARTICLES (Continuity Archive & Anti-Repetition Guidelines):
${pastArticles}

${rivalInfo.promptContext}

COMMISSIONER'S OFFICIAL EXECUTIVE MEMORANDUMS (OFFICIAL LEAGUE RULINGS):
${commissionerDispatches}

WEEKLY CONTEST DATA (Current & Upcoming):
${contestSummary}
${playoffPromptBlock}

RAW SLEEPER DATA:
Recapping Week: Week ${weekToRecap} (Pre-Season: ${isPreSeason})
League Rosters & Named Starters:
${JSON.stringify(namedRosters, null, 2)}

Completed Matchups (Week ${weekToRecap}):
${JSON.stringify(previousMatchups, null, 2)}

CRFFL LINEUP OPTIMIZATION & BENCH BLUNDER AUDIT (MATHEMATICAL MATRIX):
${benchAudit.formattedReport}

ALL-TIME CRFFL RECORD BOOK AUDIT (HALL OF FAME INTEGRATION):
${recordAudit.formattedReport}
`;

  const response = await ai.models.generateContent({
    model: DEFAULT_MODEL,
    contents: prompt,
  });

  const rawText = response.text?.trim() || '';
  const parsed = parseModelOutput(rawText);
  const title = sanitizeManagerNames(sanitizeTextPlayerIds(parsed.title, playerMap));
  const cleanHtml = sanitizeManagerNames(sanitizeTextPlayerIds(parsed.cleanHtml, playerMap));

  let wpResult = null;


  // Create a 2-3 sentence summary for memory storage
  const plainText = cleanHtml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  const summary = plainText.slice(0, 350) + '...';

  // If dryRun, return preview data without saving to Supabase
  if (dryRun) {
    return {
      success: true,
      author: 'Marty Sullivan',
      title,
      content_html: cleanHtml,
      summary,
      wordpress: null,
      article: null,
      dryRun: true,
      rawText,
    };
  }

  // Save to Supabase (only for published live runs)
  const targetWeek = isPreSeason ? 0 : (isSeasonRecap ? 18 : weekToRecap);
  const { data: existingArticle } = await supabase
    .from('newsroom_articles')
    .select('id')
    .eq('author_id', 'marty_sullivan')
    .eq('season', 2026)
    .eq('week_number', targetWeek)
    .maybeSingle();

  let dbArticle = null;
  if (existingArticle) {
    const { data: updated, error: updateError } = await supabase
      .from('newsroom_articles')
      .update({
        title,
        content_html: cleanHtml,
        summary,
        rival_author: rivalInfo.rivalName,
        status: 'published',
        created_at: new Date().toISOString(),
      })
      .eq('id', existingArticle.id)
      .select()
      .single();
    if (updateError) console.error('Failed to update Marty Sullivan article in DB:', updateError);
    dbArticle = updated;
  } else {
    const { data: inserted, error: insertError } = await supabase
      .from('newsroom_articles')
      .insert([
        {
          author_id: 'marty_sullivan',
          author_name: 'Marty Sullivan',
          week_number: targetWeek,
          season: 2026,
          title,
          slug: wpResult?.slug || title.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
          category_name: 'The Tuesday Recap',
          category_id: 16,
          content_html: cleanHtml,
          summary,
          rival_author: rivalInfo.rivalName,
          wordpress_post_id: wpResult?.id || null,
          wordpress_url: wpResult?.link || null,
          status: 'published',
        },
      ])
      .select()
      .single();
    if (insertError) console.error('Failed to save Marty Sullivan article to DB:', insertError);
    dbArticle = inserted;
  }

  return {
    success: true,
    author: 'Marty Sullivan',
    title,
    wordpress: wpResult,
    article: dbArticle,
    dryRun,
    rawText,
  };
}

