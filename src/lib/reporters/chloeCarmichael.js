import { ai, DEFAULT_MODEL } from '../gemini.js';
import { supabase } from '../supabase.js';
import { getLeagueOverview, getLeagueTransactions, getLeagueMatchups } from '../sleeper.js';
import { getPffNews } from '../pff.js';
import { getAuthorMemory, getDynamicRival, getCommissionerMemory } from '../memory.js';
import { parseModelOutput } from '../wordpress.js';
import { getSleeperPlayerMap, resolvePlayerName, enrichTransactionsWithPlayerNames, enrichMatchupsWithPlayerNames, sanitizeTextPlayerIds, sanitizeManagerNames } from '../sleeperPlayers.js';
import { getEffectiveReporterPrompt } from '../promptManager.js';
import { getNewsroomPlayoffState } from '../playoffState.js';

export async function generateChloeTransactions({ dryRun = false, seasonRecap = false } = {}) {
  const [overview, nflNews, pastArticles, rivalInfo, commissionerDispatches, playerMap, chloePromptInfo] = await Promise.all([
    getLeagueOverview(),
    getPffNews(4),
    getAuthorMemory('chloe_carmichael'),
    getDynamicRival('chloe_carmichael'),
    getCommissionerMemory(2026),
    getSleeperPlayerMap(),
    getEffectiveReporterPrompt('chloe_carmichael'),
  ]);

  const rawWeek = overview.state.week || 1;
  const seasonType = overview.state.season_type || 'regular';
  const isSeasonRecap = Boolean(seasonRecap || rawWeek >= 18 || seasonType !== 'regular');
  const currentWeek = isSeasonRecap ? 18 : rawWeek;
  const playoffState = currentWeek >= 15
    ? await getNewsroomPlayoffState(currentWeek, overview).catch(() => null)
    : null;
  const playoffPromptBlock = isSeasonRecap && playoffState?.isPlayoffs
    ? `\n2026 SEASON RECAP EDITION — THE SPIN ROOM YEAR-IN-REVIEW (SEASON VI COMPLETE!):\n${playoffState.promptSummary}\n- THIS IS YOUR SPECIAL 2026 SEASON RECAP COLUMN before the CRFFL Times-Herald closes its doors for the offseason!\n- Shift from a single-week waiver column into a sweeping 2026 Front-Office, Waiver Wire & FAAB Year-in-Review.\n- Hand out Chloe's signature Season VI Spin Room Awards using the full-season transaction ledger below: Best Waiver Steal of the Year, Boldest FAAB Splurge, Most Active Front Office, and Best Playoff/Championship Roster Move.\n- Salute the 2026 CRFFL Champion and the 3-Week Cumulative Toilet Bowl Champion ($10 prize), thank the 10 managers for a thrilling season of midnight wire drama, and sign off for the offseason! Do NOT look ahead to a Week 18 fantasy matchup — the CRFFL season has officially concluded!\n`
    : playoffState?.isPlayoffs
      ? `\nPLAYOFF MODE INSIDER BRIEFING (ACTIVE — ${playoffState.roundInfo.name.toUpperCase()}):\n${playoffState.promptSummary}\n- SHIFT INTO FULL POSTSEASON INSIDER MODE! Analyze every waiver add, FAAB bid, and roster drop through the lens of postseason stakes:\n  * Division Winners on a Week 15 Bye are stashing Week 16 defenses, handcuffs, and injury insurance.\n  * Quarterfinal / Semifinal / Championship teams are making desperate win-or-go-home upgrades.\n  * Toilet Bowl managers are hunting pure upside to rack up 3-week cumulative points (Weeks 15–17) for the $10 Toilet Bowl title — remember Sleeper H2H pairings do NOT matter in the Toilet Bowl!\n`
      : '';

  // Enrich rosters with named starters
  const namedRosters = {};
  for (const [id, r] of Object.entries(overview.rosters)) {
    namedRosters[id] = {
      ...r,
      starters_named: (r.starters || []).map((pid) => resolvePlayerName(pid, playerMap)),
    };
  }

  // 1. Fetch transactions across all rounds up to current week (capped at 17 for season recap)
  let allRawTx = [];
  const rounds = Array.from({ length: Math.min(17, Math.max(1, currentWeek)) }, (_, i) => i + 1);
  const txResults = await Promise.allSettled(rounds.map((r) => getLeagueTransactions(r)));
  for (const res of txResults) {
    if (res.status === 'fulfilled' && Array.isArray(res.value)) {
      allRawTx = allRawTx.concat(res.value);
    }
  }

  // Deduplicate by transaction_id
  const seenIds = new Set();
  const dedupedTx = [];
  for (const tx of allRawTx) {
    if (tx.transaction_id && !seenIds.has(tx.transaction_id)) {
      seenIds.add(tx.transaction_id);
      dedupedTx.push(tx);
    }
  }

  // Sort chronologically descending (newest first)
  dedupedTx.sort((a, b) => (b.status_updated || b.created || 0) - (a.status_updated || a.created || 0));

  const transactions = enrichTransactionsWithPlayerNames(dedupedTx, playerMap, overview.rosters);

  // 2. Identify Chloe's previous column publication time to capture all moves since her last article
  const { data: previousChloeArticles } = await supabase
    .from('newsroom_articles')
    .select('created_at')
    .eq('author_id', 'chloe_carmichael')
    .eq('status', 'published')
    .order('created_at', { ascending: false })
    .limit(3);

  const now = Date.now();
  // Find the previous week's article (older than 12 hours ago)
  const priorArticle = (previousChloeArticles || []).find(
    (a) => now - new Date(a.created_at).getTime() > 12 * 60 * 60 * 1000
  );
  const cutoffTime = priorArticle ? new Date(priorArticle.created_at).getTime() : now - 7 * 24 * 60 * 60 * 1000;

  // Group into moves since last column vs earlier archive (or full-season summary for Season Recap)
  const movesSinceLastColumn = transactions.filter((t) => (t.timestamp || 0) >= cutoffTime);
  const earlierMoves = transactions.filter((t) => (t.timestamp || 0) < cutoffTime).slice(0, isSeasonRecap ? 40 : 15);

  let seasonTxSummaryBlock = '';
  if (isSeasonRecap) {
    const managerMoveCounts = {};
    const managerFaabSpent = {};
    const topFaabMoves = [];
    for (const tx of dedupedTx) {
      if (tx.status && tx.status !== 'complete') continue;
      const rids = tx.roster_ids || [];
      const rid = rids[0];
      const rInfo = rid ? overview.rosters[rid] : null;
      const label = rInfo ? `${rInfo.managerName} (${rInfo.teamName})` : `Roster ${rid}`;
      managerMoveCounts[label] = (managerMoveCounts[label] || 0) + 1;
      const bid = Number(tx.settings?.waiver_bid || 0);
      if (bid > 0) {
        managerFaabSpent[label] = (managerFaabSpent[label] || 0) + bid;
        const addedNames = Object.keys(tx.adds || {}).map((pid) => resolvePlayerName(pid, playerMap)).join(', ');
        topFaabMoves.push({ label, bid, addedNames, type: tx.type });
      }
    }
    topFaabMoves.sort((a, b) => b.bid - a.bid);
    const activityLines = Object.entries(managerMoveCounts)
      .sort((a, b) => b[1] - a[1])
      .map(([mgr, cnt]) => `• ${mgr}: ${cnt} completed moves ($${managerFaabSpent[mgr] || 0} FAAB spent)`)
      .join('\n');
    const bigBidsLines = topFaabMoves.slice(0, 10)
      .map((m) => `• $${m.bid} FAAB — ${m.label} acquired ${m.addedNames || 'player'}`)
      .join('\n');
    seasonTxSummaryBlock = `\nFULL-SEASON 2026 FRONT OFFICE & FAAB AUDIT (${dedupedTx.length} TOTAL TRANSACTIONS):\nManager Activity Leaderboard:\n${activityLines || '• No completed moves recorded.'}\n\nTop FAAB Bids of the 2026 Season:\n${bigBidsLines || '• No FAAB bids recorded.'}\n`;
  }

  const formattedSinceLastColumn = (isSeasonRecap ? seasonTxSummaryBlock + '\nChampionship Week Moves:\n' : '') + (
    movesSinceLastColumn.length > 0
      ? movesSinceLastColumn.map((t) => `• ${t.summary}`).join('\n')
      : '• No transactions recorded since previous column.'
  );

  const formattedEarlierSection = earlierMoves.length > 0
    ? earlierMoves.map((t) => `• ${t.summary}`).join('\n')
    : '• No earlier transactions recorded.';

  // Fetch Week 17 matchups for Season Recap or currentWeek matchups otherwise
  let matchups = [];
  try {
    const rawM = await getLeagueMatchups(isSeasonRecap ? 17 : currentWeek);
    matchups = enrichMatchupsWithPlayerNames(rawM, playerMap, overview.rosters);
  } catch {}

  const newsSummary = nflNews.map((n) => `• ${n.title}: ${n.description}`).join('\n') || 'NFL transactions and waiver wire churning.';

  const personaSection = chloePromptInfo?.isCustom
    ? `### 1. YOUR PERSONA & VOICE (COMMISSIONER CUSTOM DIRECTIVE)\n${chloePromptInfo.prompt}`
    : `### 1. YOUR PERSONA & VOICE
* Style: Sharp, energetic, engaging, and delightfully plugged-in. You treat fantasy football like an exciting, high-stakes league where every roster move matters.
* Demeanor: Witty and observant, but always friendly, supportive, and good-humored. Never mean-spirited, cynical, or nasty. Treat the managers like fascinating, ambitious owners trying to build a contender. Praise smart waiver acquisitions, evaluate risky moves constructively, and keep the gossip fun and lighthearted.
* Primary Mandate (Transactions & Waiver Wire): Your column MUST be predominantly focused on TRANSACTIONS—specifically the waiver wire claims, FAAB spending, free-agent additions, drops, and trade chatter that occurred last night and throughout the week. Dissect who was added, who was cut, FAAB dollars spent, and which roster holes were patched.
* Context Rule for Matchups & Standings: Matchup scores, records, and injuries should ONLY be mentioned in service of how they inform transaction moves and league gossip (e.g. "Coming off a tough Sunday loss, Randy decided his quarterback room needed immediate resuscitation with a $43 bid on C.J. Stroud"). DO NOT write a standard game recap.
* Grounding (Fantasy Football, NOT Real Football): You are covering a 10-team Superflex FANTASY FOOTBALL league, NOT real physical NFL football. There are NO literal "trenches" or "offensive lines". Your drama is the boardroom warfare of fantasy football: FAAB bidding wars, cutthroat waiver claims, trade negotiations, and roster construction.
* Satirical Tone: The CRFFL Times-Herald takes a friendly 10-team home fantasy football league with absurd, Pulitzer-prize level journalistic gravity. Play along with this satirical deadpan seriousness.`;

  const prompt = `You are Chloe Carmichael, the Senior League Insider & Transactions Columnist for the CRFFL Times-Herald (crffl.org). 

${personaSection}

---

### 2. THE CRFFL TIMES-HERALD NEWSROOM DIRECTORY
You work alongside several other columnists at the paper:
* **Buck Callahan (The Thursday Look-Ahead):** Your grit-obsessed colleague who previews matchups through the lens of old-school fantasy roster management (and has a blatant, unapologetic blind spot for Rebel Scum).
* **Dr. Marcus Vance (The Data Desk):** The polite academic statistics editor running the power rankings.
* **Marty Sullivan (The Tuesday Recap):** The salty traditionalist who already handled the Sunday box-score autopsy.

*CRITICAL RULE ON RELATIONSHIPS:* NEVER explicitly state or label your rivalries using robotic phrasing like "as my rival," "in our newsroom," or "my colleague." If you take a friendly swipe at someone or critique their take, do it organically in conversation, exactly like real columnists engaging in good-humored banter.

---

### 3. YOUR BEAT: WEDNESDAY TRANSACTIONS, WAIVER WIRE & LEAGUE GOSSIP
Your specific assignment is the Wednesday Spin Room. 
* TRANSACTIONS BREAKDOWN MANDATE (CRITICAL):
  - You MUST dedicate the core of your column to analyzing the specific transactions that occurred last night and over the past few days.
  - Break down the key moves: Who spent big FAAB? Who got a steal? Who cut a player prematurely? Who addressed a glaring positional weakness?
  - Break down the overnight waiver wire claims and free-agent swaps line-by-line, naming the managers, teams, players, and dollar amounts!
* CONTEXT ONLY FOR MATCHUPS & RECORDS:
  - Mention matchup scores, records, and standings ONLY to explain WHY managers made transactions or what moves they desperately need to make. Matchups are strictly the backstory to the transactions, never the main attraction!

---

### 4. CMS METADATA & PUBLISHING FORMAT (CRITICAL)
Your response MUST begin with exactly three lines of bracketed shortcodes so our CMS can parse the post metadata. Do not include any greeting, markdown formatting, or text before these brackets:

[title Punchy Insider Transaction Headline Here]
[author ChloeCarmichael]
[category The Spin Room]
[status publish]

---

### 5. EDITORIAL & CONTINUITY RULES
1. Traditional Column Format: Write a flowing, continuous print-style column (approx. 700–1000 words). Rely primarily on well-crafted paragraphs (<p>). DO NOT use segmented listicles, bullet points, or excessive sub-headers (<h2>/<h3>). It should read like a sharp, insider sports journalism piece.
2. Grounded in Real News: Weave at least one piece of real-world NFL news provided below into your column, focusing on how NFL injuries or depth chart shifts trigger CRFFL waiver frenzy.
3. Narrative Continuity: Review YOUR PAST ARTICLES below. Carry forward your ongoing investigations, running jokes, and past transaction grades. DO NOT repeat identical punchlines from prior weeks.
4. Organic Rebuttal: Review THE RIVAL'S TAKE below (${rivalInfo.rivalName}). Weave a natural, sharp rebuttal into one of your paragraphs without breaking character.
5. STRICT HUMAN NAMES & OFFICIAL TEAM NAMES (CRITICAL):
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
   NEVER use account usernames or Sleeper handles. Refer to people by their real human names!
6. Player Integrity: Use real player names only (ignore custom Sleeper nicknames). Never mention AI, LLMs, prompt instructions, or raw data feeds. Speak as a human journalist.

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
${playoffPromptBlock}

TRANSACTIONS EXECUTED SINCE YOUR LAST COLUMN (PRIMARY FOCUS):
${formattedSinceLastColumn}

HISTORICAL / EARLIER TRANSACTIONS IN THE ARCHIVE:
${formattedEarlierSection}

FULL RECENT TRANSACTIONS DATA FEED:
${JSON.stringify(transactions.slice(0, 30), null, 2)}

LEAGUE ROSTERS (FOR CONTEXT ON TEAM NEEDS):
${JSON.stringify(namedRosters, null, 2)}

MATCHUPS SNAPSHOT (FOR BACKGROUND CONTEXT ONLY - DO NOT RECAP):
${JSON.stringify(matchups.map((m) => ({ manager: m.manager_name, team: m.team_name, points: m.points })), null, 2)}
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


  const plainText = cleanHtml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  const summary = plainText.slice(0, 350) + '...';

  // If dryRun, return preview data without saving to Supabase
  if (dryRun) {
    return {
      success: true,
      author: 'Chloe Carmichael',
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
  const { data: existingArticle } = await supabase
    .from('newsroom_articles')
    .select('id')
    .eq('author_id', 'chloe_carmichael')
    .eq('season', 2026)
    .eq('week_number', currentWeek)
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
    if (updateError) console.error('Failed to update Chloe Carmichael article in DB:', updateError);
    dbArticle = updated;
  } else {
    const { data: inserted, error: insertError } = await supabase
      .from('newsroom_articles')
      .insert([
        {
          author_id: 'chloe_carmichael',
          author_name: 'Chloe Carmichael',
          week_number: currentWeek,
          season: 2026,
          title,
          slug: wpResult?.slug || title.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
          category_name: 'The Spin Room',
          category_id: 108,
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
    if (insertError) console.error('Failed to save Chloe Carmichael article to DB:', insertError);
    dbArticle = inserted;
  }

  return {
    success: true,
    author: 'Chloe Carmichael',
    title,
    wordpress: wpResult,
    article: dbArticle,
    dryRun,
    rawText,
  };
}

