import type { EquipmentKey, LocationsData, MarketColor, MarketEntry, ReloadTier } from './types.js';

export interface ResolvedMarket {
  market: MarketEntry;
  effective_score: number;
  effective_tier: ReloadTier;
  market_color: MarketColor;
  effective_exit_deadhead_miles: number;
  expected_reload_rev: number;
  seasonal_note: string | null;
}

export function tierToMarketColor(tier: ReloadTier): MarketColor {
  if (tier === 'STRONG') return 'GREEN';
  if (tier === 'DEAD') return 'RED';
  return 'AMBER';
}

const STATE_NAME_TO_CODE: Record<string, string> = {
  alabama: 'AL', arizona: 'AZ', arkansas: 'AR', california: 'CA', colorado: 'CO',
  connecticut: 'CT', delaware: 'DE', florida: 'FL', georgia: 'GA', idaho: 'ID',
  illinois: 'IL', indiana: 'IN', iowa: 'IA', kansas: 'KS', kentucky: 'KY',
  louisiana: 'LA', maine: 'ME', maryland: 'MD', massachusetts: 'MA', michigan: 'MI',
  minnesota: 'MN', mississippi: 'MS', missouri: 'MO', montana: 'MT', nebraska: 'NE',
  nevada: 'NV', 'new hampshire': 'NH', 'new jersey': 'NJ', 'new mexico': 'NM', 'new york': 'NY',
  'north carolina': 'NC', 'north dakota': 'ND', ohio: 'OH', oklahoma: 'OK', oregon: 'OR',
  pennsylvania: 'PA', 'rhode island': 'RI', 'south carolina': 'SC', 'south dakota': 'SD',
  tennessee: 'TN', texas: 'TX', utah: 'UT', vermont: 'VT', virginia: 'VA',
  washington: 'WA', 'west virginia': 'WV', wisconsin: 'WI', wyoming: 'WY',
};

const TZ_IANA_TO_LABEL: Record<string, string> = {
  'America/New_York': 'ET',
  'America/Detroit': 'ET',
  'America/Indiana/Indianapolis': 'ET',
  'America/Chicago': 'CT',
  'America/Denver': 'MT',
  'America/Phoenix': 'MT',
  'America/Boise': 'MT',
  'America/Los_Angeles': 'PT',
};

const LOWERCASE_ENGLISH_AMBIGUOUS_CODES = new Set([
  'AL', 'CO', 'DE', 'HI', 'ID', 'IN', 'LA', 'MA', 'ME', 'OH', 'OK', 'OR', 'PA', 'WA',
]);

const NON_CITY_WORDS = new Set([
  'today', 'tomorrow', 'am', 'pm', 'in', 'at', 'on', 'the', 'a', 'an', 'and', 'to', 'from',
  'urgent', 'load', 'picking', 'pickup', 'delivered', 'delivery', 'deliver', 'commodity', 'weight',
  'pounds', 'pay', 'paying', 'rate', 'for', 'this', 'one', 'is', 'going', 'be', 'miles',
  'factoring', 'factor', 'company', 'insurance', 'coi', 'certificate', 'liability', 'cargo',
  'quick', 'lumper', 'detention', 'tonu', 'layover', 'broker', 'brokerage', 'carrier',
  'dispatch', 'dispatcher', 'service', 'email', 'confirmation', 'tracking', 'eld', 'cdl',
  'mc', 'dot', 'authority', 'safety', 'rating', 'driver', 'truck', 'trailer', 'unit',
  'pallet', 'pallets', 'tarp', 'tarps', 'coils', 'steel', 'phone', 'number', 'office',
  'hours', 'question', 'problem', 'deal', 'setup', 'needed', 'need', 'have', 'has',
  'help', 'please', 'thank', 'thanks', 'soon', 'later', 'set', 'up', 'with', 'or',
  'you', 'your', 'our', 'my', 'we', 'they', 'yes', 'yeah', 'ok', 'okay', 'alright',
  'fine', 'good', 'great', 'best', 'max', 'only', 'just', 'also', 'then', 'here', 'there',
  // Equipment / problem speech is never part of a city name: "reefer
  // Tucson, AZ", "tow near Amarillo, TX", "alarm near Flagstaff, AZ" and
  // "broke down near Amarillo, TX" must resolve to the real city only,
  // never "Reefer Tucson" / "Tow Near Amarillo" / "Down Near Amarillo".
  'reefer', 'flatbed', 'dry', 'van', 'near', 'tow', 'alarm', 'down', 'broke',
  'broken', 'stuck', 'waiting', 'safe', 'shoulder', 'rejected', 'rejection',
  'seal', 'mismatch', 'ghosting', 'tracking', 'stopped', 'temperature',
  'rising', 'climbing', 'hours', 'late', 'delay', 'closed', 'cancelled',
  'canceled', 'stop', 'stops', 'extra', 'final', 'first', 'second', 'third',
]);

export class LocationEngine {
  private sortedAliases: Array<{ alias: string; market: MarketEntry }> = [];

  constructor(private readonly data: LocationsData) {
    // Tucson is its OWN market, never a Phoenix alias: Phoenix -> Tucson
    // is a real 110-mile lane, and aliasing Tucson into Phoenix collapsed
    // both ends into one market (lane became Phoenix -> Phoenix or
    // Unknown -> Phoenix). Older data files on the laptop still carry
    // the alias, so strip it here and synthesize Tucson if absent —
    // UPDATE never overwrites the user's data folder.
    const markets = data.markets.map((m) =>
      m.city.toLowerCase() === 'tucson'
        ? m
        : { ...m, aliases: m.aliases.filter((a) => a.toLowerCase() !== 'tucson') }
    );
    if (!markets.some((m) => m.city.toLowerCase() === 'tucson' && m.state === 'AZ')) {
      markets.push({
        id: 'tuc_az',
        city: 'Tucson',
        state: 'AZ',
        tz: 'America/Phoenix',
        tz_label: 'MT',
        aliases: ['tucson'],
        lat: 32.22,
        lon: -110.97,
        reload_score: 40,
        tier: 'NEUTRAL',
        market_color: 'AMBER',
        avg_exit_deadhead_miles: 110,
        expected_reload_rev: 700,
        reason_ur: 'Tucson alag market hai, Phoenix se 110 mile — reload aksar Phoenix ki taraf',
      });
    }
    // Bare satellite cities brokers actually say ("Ogden to Sparks",
    // no state): Ogden is the Salt Lake market, Sparks is Reno.
    // Laptop data files predate these aliases, so ensure them here.
    for (const m of markets) {
      if (m.id === 'slc_ut' && !m.aliases.some((a) => a.toLowerCase() === 'ogden')) m.aliases.push('ogden');
      if (m.id === 'rno_nv' && !m.aliases.some((a) => a.toLowerCase() === 'sparks')) m.aliases.push('sparks');
    }
    for (const m of markets) {
      for (const a of m.aliases) {
        this.sortedAliases.push({ alias: a.toLowerCase(), market: m });
      }
      this.sortedAliases.push({ alias: `${m.city.toLowerCase()}, ${m.state.toLowerCase()}`, market: m });
      this.sortedAliases.push({ alias: `${m.city.toLowerCase()} ${m.state.toLowerCase()}`, market: m });
    }
    this.sortedAliases.sort((a, b) => b.alias.length - a.alias.length);
  }

  private extractStateRightAfterMatch(normText: string, matchEndIndex: number): string | null {
    // A shorter alias can end before a "City" suffix ("salt lake" in
    // "Salt Lake City, NV"): look past the suffix so the explicit state
    // is still seen and the wrong-state market is not substituted.
    const tail = normText
      .slice(matchEndIndex, matchEndIndex + 40)
      .replace(/^\s+city(?=\s*,|\s+[a-z]{2}\b|\s*$)/, '');
    const m = tail.match(/^\s*,?\s*([a-z]{2,15}(?:\s+[a-z]{2,15})?)\b/i);
    if (!m) return null;
    const raw = m[1].toLowerCase().trim();
    const stateNames = Object.keys(STATE_NAME_TO_CODE).sort((a, b) => b.length - a.length);
    for (const sName of stateNames) {
      if (raw === sName || raw.startsWith(`${sName} `)) {
        return STATE_NAME_TO_CODE[sName];
      }
    }
    const twoLetter = raw.split(/\s+/)[0].toUpperCase();
    if (twoLetter.length === 2 && this.data.state_timezones[twoLetter]) {
      // Only treat bare 2-letter lowercase tokens as states if preceded by comma in normText or common non-ambiguous state code
      if (!/^(IN|OR|ME|OK|ON|AT|TO|IS|IT|BE|AS|OH|HI|PA|LA)$/.test(twoLetter) || /^\s*,/.test(tail)) {
        return twoLetter;
      }
    }
    return null;
  }

  findMarketInText(text: string): MarketEntry | null {
    const all = this.findAllMarketsInText(text);
    return all.length > 0 ? all[0].market : null;
  }

  findAllMarketsInText(text: string): Array<{ market: MarketEntry; index: number }> {
    const norm = text.toLowerCase().replace(/[^a-z0-9,\s]/g, ' ');
    const matches: Array<{ market: MarketEntry; index: number }> = [];
    const seenIds = new Set<string>();

    for (const item of this.sortedAliases) {
      if (seenIds.has(item.market.id)) continue;
      const escaped = item.alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`(?:^|\\s|,)(${escaped})(?=$|\\s|,|\\.)`, 'gi');
      let m: RegExpExecArray | null;
      while ((m = re.exec(norm)) !== null) {
        const matchPos = m.index + (m[0].length - m[1].length);
        const matchEnd = matchPos + m[1].length;
        const explicitState = this.extractStateRightAfterMatch(norm, matchEnd);
        if (explicitState && explicitState !== item.market.state) {
          // Never substitute a wrong state when speaker explicitly gave <City>, <State>!
          continue;
        }
        seenIds.add(item.market.id);
        matches.push({ market: item.market, index: matchPos });
        break;
      }
    }

    // Supplement with generic "<City>, <State>" matches not already covered (e.g. Kansas City, KS or Columbus, GA)
    for (const g of this.findGenericCityStateMatches(text)) {
      if (!seenIds.has(g.market.id) && !matches.some((x) => Math.abs(x.index - g.index) < 12)) {
        seenIds.add(g.market.id);
        matches.push(g);
      }
    }

    matches.sort((a, b) => a.index - b.index);
    return matches;
  }

  private findGenericCityStateMatches(text: string): Array<{ market: MarketEntry; index: number }> {
    const stateNames = Object.keys(STATE_NAME_TO_CODE).join('|');
    const stateCodes = Object.keys(this.data.state_timezones).join('|');
    // Up to THREE city words: "Salt Lake City, UT" must not truncate to
    // "Lake City, UT" when no known-market alias covers it. Each token
    // excludes non-city words, or "Picking up in Kansas City, Kansas"
    // greedily eats "Picking up in" + state "Kansas" and leaves "City".
    const nonCity = [...NON_CITY_WORDS].join('|');
    const cityWord = `(?!(?:${nonCity})\\b)[A-Za-z]{2,18}`;
    const re = new RegExp(
      `\\b(${cityWord}(?:\\s+${cityWord}){0,2})\\s*,?\\s+(${stateNames}|${stateCodes})\\b`,
      'gi'
    );
    const out: Array<{ market: MarketEntry; index: number }> = [];

    for (const m of text.matchAll(re)) {
      const allTokens = m[1].trim().split(/\s+/);
      // Strip leading non-city words instead of rejecting the whole match
      // ("pickup Abilene, TX" / "going to Salt Lake City, UT"): keep the
      // longest suffix with no non-city word inside it.
      let startIdx = 0;
      for (let i = 0; i < allTokens.length; i += 1) {
        if (NON_CITY_WORDS.has(allTokens[i].toLowerCase())) startIdx = i + 1;
      }
      const rawCityWords = allTokens.slice(startIdx);
      if (rawCityWords.length === 0) continue;
      if (rawCityWords.some((w) => w.length < 3 && !/^(st|ft|mt)$/i.test(w))) continue;

      const city = rawCityWords
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
        .join(' ');
      const stateToken = m[2].trim();
      const stateCode =
        stateToken.length === 2
          ? stateToken.toUpperCase()
          : STATE_NAME_TO_CODE[stateToken.toLowerCase()] || '';
      if (!stateCode || !this.data.state_timezones[stateCode]) continue;
      // Rule: lowercase 2-letter English words (or, in, me, ok, oh, hi, pa, la, de, ma, al, co, id, wa)
      // are NEVER state codes, comma or no comma! Non-ambiguous 2-letter lowercase tokens still require comma.
      if (stateToken.length === 2 && stateToken === stateToken.toLowerCase()) {
        if (LOWERCASE_ENGLISH_AMBIGUOUS_CODES.has(stateCode) || !m[0].includes(',')) {
          continue;
        }
      }

      const iana = this.getTimezoneForState(stateCode);
      const tzLabel = TZ_IANA_TO_LABEL[iana] || 'CT';
      const cityOffset = m[0].toLowerCase().indexOf(rawCityWords[0].toLowerCase());
      out.push({
        index: (m.index ?? 0) + Math.max(0, cityOffset),
        market: {
          id: `custom_${city.toLowerCase().replace(/\s+/g, '_')}_${stateCode.toLowerCase()}`,
          city,
          state: stateCode,
          tz: iana,
          tz_label: tzLabel,
          aliases: [city.toLowerCase()],
          lat: 39.8,
          lon: -86.1,
          reload_score: 60,
          tier: 'NEUTRAL',
          avg_exit_deadhead_miles: 50,
          reason_ur: `${city}, ${stateCode} normal market hai`,
        },
      });
    }
    return out;
  }

  resolveEffectiveReload(
    market: MarketEntry,
    equipment: EquipmentKey,
    now: Date = new Date()
  ): ResolvedMarket {
    const month = now.getMonth() + 1;
    const ov = market.seasonal_override;
    if (ov && ov.months.includes(month) && ov.equipment.includes(equipment)) {
      return {
        market,
        effective_score: ov.reload_score,
        effective_tier: ov.tier,
        market_color: tierToMarketColor(ov.tier),
        effective_exit_deadhead_miles: ov.avg_exit_deadhead_miles,
        expected_reload_rev: market.expected_reload_rev ?? 800,
        seasonal_note: ov.note,
      };
    }

    return {
      market,
      effective_score: market.reload_score,
      effective_tier: market.tier,
      market_color: market.market_color || tierToMarketColor(market.tier),
      effective_exit_deadhead_miles: market.avg_exit_deadhead_miles,
      expected_reload_rev: market.expected_reload_rev ?? (market.tier === 'DEAD' ? 650 : 0),
      seasonal_note: null,
    };
  }

  estimateRoadMiles(fromCityOrText: string, toMarket: MarketEntry | null): number {
    if (!toMarket || !fromCityOrText) return 0;
    const fromMarket = this.findMarketInText(fromCityOrText);
    if (!fromMarket) return 0;
    if (fromMarket.id === toMarket.id) return 15;

    const toRad = (deg: number) => (deg * Math.PI) / 180;
    const R = 3958.8;
    const dLat = toRad(toMarket.lat - fromMarket.lat);
    const dLon = toRad(toMarket.lon - fromMarket.lon);
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(fromMarket.lat)) *
        Math.cos(toRad(toMarket.lat)) *
        Math.sin(dLon / 2) ** 2;
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return Math.round(R * c * 1.18);
  }

  getTimezoneForState(stateCode: string): string {
    return this.data.state_timezones[stateCode.toUpperCase()] || 'America/Chicago';
  }
}
