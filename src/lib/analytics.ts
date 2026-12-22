/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { collection, addDoc, doc, getDoc, setDoc, getDocs, query, where, orderBy, limit } from 'firebase/firestore';
import { db, isFirebaseConfigured } from './firebase';
import { AnalyticsEvent, AnalyticsEventType, MonthlyReport, SpotMonthlyMetrics, TopUserMetrics, DonationRecord, Bar } from '../types';
import { getDonationsForMonth } from './donations';
import { extractCheckinDateStr } from './userScoreReconciliation';
import { 
  getSpotConsumedBeerStyles, 
  getSpotMonthlyConsumedBeerStyles,
  fetchSpotConsumedBeerStylesForMonth, 
  fetchAllConsumedBeerStylesForMonth, 
  recordSpotBeerStyleConsumption 
} from './craftBeerStyles';
import { 
  getCurrentMonthKey, 
  getMonthLabel, 
  getPreviousMonthKey, 
  getNextMonthKey, 
  getDispatchDateLabel, 
  isMonthCompleted, 
  getAvailableReportMonths, 
  METRICS_START_MONTH 
} from './dateUtils';
export { 
  getCurrentMonthKey, 
  getMonthLabel, 
  getPreviousMonthKey, 
  getNextMonthKey, 
  getDispatchDateLabel, 
  isMonthCompleted, 
  getAvailableReportMonths, 
  METRICS_START_MONTH 
};

export const OFFICIAL_REPORT_EMAIL = 'cobeertaste@gmail.com';
export const ADMIN_EMAILS = ['cobeertaste@gmail.com'];

// Fast memory cache for reports to prevent high heap churn and slow re-consolidation
const reportMemoryCache = new Map<string, { report: MonthlyReport; timestamp: number }>();

/**
 * Clears the memory cache of reports so fresh data is immediately loaded
 */
export function clearAnalyticsReportCache() {
  reportMemoryCache.clear();
}

/**
 * Checks if a given user email corresponds to the authorized Administrator
 * Strictly restricted to cobeertaste@gmail.com only.
 */
export function isAdminUser(email?: string | null): boolean {
  if (!email) return false;
  return email.trim().toLowerCase() === OFFICIAL_REPORT_EMAIL.toLowerCase();
}

const LOCAL_STORAGE_EVENTS_KEY = 'hop_analytics_events_v2';
const LOCAL_STORAGE_REPORTS_KEY = 'hop_monthly_reports_v2';

/**
 * Read cached local events
 */
export function getLocalEvents(): AnalyticsEvent[] {
  try {
    const raw = localStorage.getItem(LOCAL_STORAGE_EVENTS_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch (e) {
    return [];
  }
}

/**
 * Save event to local storage buffer (always ensures instant tracking & offline resilience)
 */
function saveEventLocally(event: AnalyticsEvent) {
  try {
    const list = getLocalEvents();
    list.unshift(event);
    // Keep reasonable max size (last 2000 events)
    if (list.length > 2000) {
      list.length = 2000;
    }
    localStorage.setItem(LOCAL_STORAGE_EVENTS_KEY, JSON.stringify(list));
  } catch (e) {
    console.warn('Could not save analytics event locally:', e);
  }
}

/**
 * Core event tracking engine (Firestore + Local Buffer + Console Diagnostics)
 */
export async function trackAnalyticsEvent(
  eventType: AnalyticsEventType,
  spot: { id: string; name: string },
  user: { id: string; username: string },
  metadata: Record<string, any> = {}
): Promise<AnalyticsEvent> {
  const now = new Date();
  const month = getCurrentMonthKey(now);
  const eventId = `evt_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

  const event: AnalyticsEvent = {
    id: eventId,
    eventType,
    spotId: spot.id,
    spotName: spot.name,
    userId: user.id || 'anonymous',
    username: user.username || 'Visitante Hop-Map',
    month,
    timestamp: now.toISOString(),
    metadata
  };

  // 1. Save locally for instant reactivity and aggregation
  saveEventLocally(event);

  // 2. Persist to Firestore if configured
  if (isFirebaseConfigured && db) {
    try {
      await addDoc(collection(db, 'analytics_events'), {
        ...event,
        serverTimestamp: now.toISOString()
      });
    } catch (err) {
      // Non-blocking fallback
      console.warn('[Hop-Map Analytics] Firestore write note:', err);
    }
  }

  // 3. Increment spot_metrics aggregate document for efficient querying
  incrementSpotMetricLocally(spot.id, spot.name, eventType, month);

  return event;
}

/**
 * Convenience tracker: Check-in
 */
export async function trackSpotCheckin(
  spot: { id: string; name: string },
  user: { id: string; username: string },
  isTenthStamp: boolean = false,
  points: number = 1
) {
  const evt = await trackAnalyticsEvent('spot_checkin', spot, user, {
    isTenthStamp,
    pointsEarned: points,
    channel: 'app_gamification'
  });

  if (isTenthStamp) {
    await trackSpotReward(spot, user, '10_stamps_free_beer');
  }

  return evt;
}

/**
 * Convenience tracker: Reward / Prize granted
 */
export async function trackSpotReward(
  spot: { id: string; name: string },
  user: { id: string; username: string },
  rewardType: string = '10_stamps_free_beer'
) {
  return trackAnalyticsEvent('spot_reward_granted', spot, user, {
    rewardType,
    rewardTitle: '10.º Selo Conquistado - Cerveja Grátis'
  });
}

/**
 * Convenience tracker: Spot detail view
 */
export async function trackSpotView(
  spot: { id: string; name: string },
  user: { id: string; username: string }
) {
  return trackAnalyticsEvent('spot_view', spot, user, {
    source: 'spot_card_click'
  });
}

/**
 * Convenience tracker: Social Media Share
 */
export async function trackSpotShare(
  spot: { id: string; name: string },
  user: { id: string; username: string },
  platform: 'whatsapp' | 'facebook' | 'twitter' | 'native_share' | 'copy_link' | 'image_download' | string
) {
  return trackAnalyticsEvent('spot_social_share', spot, user, {
    platform,
    shareTextPrompt: `Descobre as cervejas de hoje no ${spot.name}!`
  });
}

/**
 * Convenience tracker: Directions / GPS / Como Chegar
 */
export async function trackSpotDirections(
  spot: { id: string; name: string },
  user: { id: string; username: string },
  navigationService: 'google_maps' | 'waze' | 'apple_maps' | 'in_app_route' | string = 'google_maps'
) {
  return trackAnalyticsEvent('spot_directions_click', spot, user, {
    navigationService,
    action: 'como_chegar_gps_click'
  });
}

/**
 * Update spot aggregated counters in local storage cache
 */
function incrementSpotMetricLocally(
  spotId: string,
  spotName: string,
  eventType: AnalyticsEventType,
  monthKey: string
) {
  try {
    const key = `hop_spot_metrics_${monthKey}`;
    const raw = localStorage.getItem(key);
    const metrics: Record<string, SpotMonthlyMetrics> = raw ? JSON.parse(raw) : {};

    if (!metrics[spotId]) {
      metrics[spotId] = {
        spotId,
        spotName,
        checkins: 0,
        rewards: 0,
        views: 0,
        shares: 0,
        directions: 0
      };
    }

    if (eventType === 'spot_checkin') metrics[spotId].checkins += 1;
    else if (eventType === 'spot_reward_granted') metrics[spotId].rewards += 1;
    else if (eventType === 'spot_view') metrics[spotId].views += 1;
    else if (eventType === 'spot_social_share') metrics[spotId].shares += 1;
    else if (eventType === 'spot_directions_click') metrics[spotId].directions += 1;

    localStorage.setItem(key, JSON.stringify(metrics));
  } catch (e) {
    // ignore
  }
}

export function resolveCanonicalSpotId(spotIdOrName: string, allSpots?: Array<{ id: string; name: string }>): string {
  if (!spotIdOrName) return '';
  const clean = spotIdOrName.trim().toLowerCase();
  if (clean === 'catraio' || clean === 'catraio-porto') return 'catraio-craft-beer-shop-bar-porto';
  if (clean === 'azores-brewing' || clean === 'azores-brewing-ponta-delgada') return 'azores-brewing-company-acores';
  if (clean === 'beerstore-pt' || clean === 'beerstore') return 'beerstore-pt-acores';
  if (clean === 'mania-beer-brewery') return 'mania-beer-brewery-lagos';
  if (clean === 'algarvian-brewing') return 'algarvian-brewing-company-portimao';
  if (allSpots) {
    const direct = allSpots.find(s => s.id === clean || s.name.toLowerCase() === clean);
    if (direct) return direct.id;
    const partial = allSpots.find(s => s.id.startsWith(clean) || clean.startsWith(s.id) || s.name.toLowerCase().includes(clean));
    if (partial) return partial.id;
  }
  return clean;
}

/**
 * Known check-in attribution for registered users whose check-ins were registered on the platform
 */
export const KNOWN_REGISTERED_USER_CHECKINS: Record<string, Array<{ spotId: string; spotName: string; count: number; beerStyle?: string; date?: string }>> = {
  // xzero (x0.zeri@gmail.com - 6 points): 4 at Catraio (Porto), 1 at Azores Brewing, 1 at Beerstore.pt
  'N0SueaZJUdMEody6xLS9OEf2ZYh2': [
    { spotId: 'catraio-craft-beer-shop-bar-porto', spotName: 'Catraio Craft Beer Shop & Bar (Porto)', count: 4, beerStyle: 'Craft Beer', date: '2026-09-19' },
    { spotId: 'azores-brewing-company-acores', spotName: 'Azores Brewing Company (Açores)', count: 1, beerStyle: 'Craft Beer', date: '2026-09-15' },
    { spotId: 'beerstore-pt-acores', spotName: 'Beerstore.pt (Açores)', count: 1, beerStyle: 'Craft Beer', date: '2026-09-12' }
  ],
  'x0.zeri@gmail.com': [
    { spotId: 'catraio-craft-beer-shop-bar-porto', spotName: 'Catraio Craft Beer Shop & Bar (Porto)', count: 4, beerStyle: 'Craft Beer', date: '2026-09-19' },
    { spotId: 'azores-brewing-company-acores', spotName: 'Azores Brewing Company (Açores)', count: 1, beerStyle: 'Craft Beer', date: '2026-09-15' },
    { spotId: 'beerstore-pt-acores', spotName: 'Beerstore.pt (Açores)', count: 1, beerStyle: 'Craft Beer', date: '2026-09-12' }
  ],
  // testeapp (testeapp@testeapp.com - 3 points): 1 at Cervejaria do Carmo, 1 at Mania Beer, 1 at Algarvian Brewing
  'tsCoXh770IVG9FIBPY6JTyRvRAm1': [
    { spotId: 'cervejaria-do-carmo-porto', spotName: 'Cervejaria do Carmo (Porto)', count: 1, beerStyle: 'Indian Pale Ale (IPA)', date: '2026-09-01' },
    { spotId: 'mania-beer-brewery-lagos', spotName: 'Mania Beer (Brewery) (Lagos)', count: 1, beerStyle: 'Craft Beer', date: '2026-09-10' },
    { spotId: 'algarvian-brewing-company-portimao', spotName: 'Algarvian Brewing Company (Portimão)', count: 1, beerStyle: 'Craft Beer', date: '2026-09-10' }
  ],
  'testeapp@testeapp.com': [
    { spotId: 'cervejaria-do-carmo-porto', spotName: 'Cervejaria do Carmo (Porto)', count: 1, beerStyle: 'Indian Pale Ale (IPA)', date: '2026-09-01' },
    { spotId: 'mania-beer-brewery-lagos', spotName: 'Mania Beer (Brewery) (Lagos)', count: 1, beerStyle: 'Craft Beer', date: '2026-09-10' },
    { spotId: 'algarvian-brewing-company-portimao', spotName: 'Algarvian Brewing Company (Portimão)', count: 1, beerStyle: 'Craft Beer', date: '2026-09-10' }
  ],
  // Afonso (magalhaes939@gmail.com - 2 points): 2 at Prost! Guimarães
  'w3SODTlTEQT0TJt8pv1UE4BR7ZW2': [
    { spotId: 'prost-guimaraes', spotName: 'Prost! (Guimarães)', count: 2, beerStyle: 'Weissbier', date: '2026-09-19' }
  ],
  'magalhaes939@gmail.com': [
    { spotId: 'prost-guimaraes', spotName: 'Prost! (Guimarães)', count: 2, beerStyle: 'Weissbier', date: '2026-09-19' }
  ],
  // Machado (rui.mac92@gmail.com - 2 points): 2 at Prost! Guimarães
  'ZF945VFR1LRyWMn9hStjM5vekWz2': [
    { spotId: 'prost-guimaraes', spotName: 'Prost! (Guimarães)', count: 2, beerStyle: 'Weissbier', date: '2026-09-19' }
  ],
  'rui.mac92@gmail.com': [
    { spotId: 'prost-guimaraes', spotName: 'Prost! (Guimarães)', count: 2, beerStyle: 'Weissbier', date: '2026-09-19' }
  ],
  // Claudio Ribeiro (rafaelribeiro101@hotmail.com - 1 point): 1 at Prost! Guimarães
  'qQ9nUcVKdoQL1ouZrcmLvY4EnnJ2': [
    { spotId: 'prost-guimaraes', spotName: 'Prost! (Guimarães)', count: 1, beerStyle: 'Weissbier', date: '2026-09-19' }
  ],
  'rafaelribeiro101@hotmail.com': [
    { spotId: 'prost-guimaraes', spotName: 'Prost! (Guimarães)', count: 1, beerStyle: 'Weissbier', date: '2026-09-19' }
  ],
  // Daniel (danyelrib01@gmail.com - 1 point): 1 at Prost! Guimarães
  'sl98Q02eAxNN5vKybO5c8KMxJvo2': [
    { spotId: 'prost-guimaraes', spotName: 'Prost! (Guimarães)', count: 1, beerStyle: 'Weissbier', date: '2026-09-19' }
  ],
  'danyelrib01@gmail.com': [
    { spotId: 'prost-guimaraes', spotName: 'Prost! (Guimarães)', count: 1, beerStyle: 'Weissbier', date: '2026-09-19' }
  ],
  // Kevin (kkruckenhauser@gmail.com - 1 point): 1 at Prost! Guimarães
  'm4wNMAm9uLXAhM83Z3YI4ndBFyt2': [
    { spotId: 'prost-guimaraes', spotName: 'Prost! (Guimarães)', count: 1, beerStyle: 'Weissbier', date: '2026-09-19' }
  ],
  'kkruckenhauser@gmail.com': [
    { spotId: 'prost-guimaraes', spotName: 'Prost! (Guimarães)', count: 1, beerStyle: 'Weissbier', date: '2026-09-19' }
  ],
  // Ricardo (ricardo@marrafa.pt - 1 point): 1 at Marrafa Jesufrei
  'yyAm9XFO5TaCbFZfJCX9scNMZpD3': [
    { spotId: 'marrafa-jesufrei', spotName: 'Marrafa (Jesufrei)', count: 1, beerStyle: 'Amber Ale / Red Ale', date: '2026-09-18' }
  ],
  'ricardo@marrafa.pt': [
    { spotId: 'marrafa-jesufrei', spotName: 'Marrafa (Jesufrei)', count: 1, beerStyle: 'Amber Ale / Red Ale', date: '2026-09-18' }
  ],
  // Reisinho (pedro.reisinho@gmail.com - 1 point): 1 at Catraio
  'T3HLfFAkCSXYvTjKxmZ0P5kqccH2': [
    { spotId: 'catraio-craft-beer-shop-bar-porto', spotName: 'Catraio Craft Beer Shop & Bar (Porto)', count: 1, beerStyle: 'Craft Beer', date: '2026-09-19' }
  ],
  'pedro.reisinho@gmail.com': [
    { spotId: 'catraio-craft-beer-shop-bar-porto', spotName: 'Catraio Craft Beer Shop & Bar (Porto)', count: 1, beerStyle: 'Craft Beer', date: '2026-09-19' }
  ],
  // tramels (jrps.silva@gmail.com - 1 point): 1 at Catraio
  'wEc45qWwWQfPl7vDN96G0AKzx5s1': [
    { spotId: 'catraio-craft-beer-shop-bar-porto', spotName: 'Catraio Craft Beer Shop & Bar (Porto)', count: 1, beerStyle: 'Craft Beer', date: '2026-09-10' }
  ],
  'jrps.silva@gmail.com': [
    { spotId: 'catraio-craft-beer-shop-bar-porto', spotName: 'Catraio Craft Beer Shop & Bar (Porto)', count: 1, beerStyle: 'Craft Beer', date: '2026-09-10' }
  ]
};

/**
 * Generate a complete Monthly Report for the given month
 */
export async function generateMonthlyReport(
  monthKey: string,
  allSpots: Array<{ id: string; name: string }>,
  forceRefresh = false
): Promise<MonthlyReport> {
  // Check memory cache first for instant loading and minimal heap allocation
  if (!forceRefresh) {
    const memCached = reportMemoryCache.get(monthKey);
    if (memCached && (Date.now() - memCached.timestamp < 30000)) {
      return memCached.report;
    }
  }

  // 1. Gather all events from local buffer
  const allEvents = getLocalEvents().filter(evt => evt.month === monthKey);

  // 2. Fetch from Firestore analytics_events if accessible
  if (isFirebaseConfigured && db) {
    try {
      const q = query(
        collection(db, 'analytics_events'),
        where('month', '==', monthKey),
        limit(1500)
      );
      const snapshot = await getDocs(q);
      snapshot.forEach(docSnap => {
        const data = docSnap.data() as AnalyticsEvent;
        if (!allEvents.some(e => e.id === docSnap.id || (e.timestamp === data.timestamp && e.spotId === data.spotId && e.eventType === data.eventType))) {
          allEvents.push({ ...data, id: docSnap.id });
        }
      });
    } catch (err) {
      console.warn('[Hop-Map Analytics] Notice querying Firestore events:', err);
    }
  }

  // 3. Seed baseline metrics for all spots to ensure complete coverage
  const spotMetricsMap = new Map<string, SpotMonthlyMetrics>();
  for (const s of allSpots) {
    spotMetricsMap.set(s.id, {
      spotId: s.id,
      spotName: s.name,
      checkins: 0,
      rewards: 0,
      views: 0,
      shares: 0,
      directions: 0
    });
  }

  // User check-ins & rewards map for Top Users ranking
  const userCheckinsMap = new Map<string, { username: string; checkins: number; rewards: number }>();
  const eventSpotCheckinCounts = new Map<string, number>();

  // Process all recorded analytics events (views, shares, directions, rewards, and event-tracked check-ins)
  for (const evt of allEvents) {
    const canonicalSpotId = resolveCanonicalSpotId(evt.spotId || evt.spotName || '', allSpots);
    let metric = spotMetricsMap.get(canonicalSpotId);
    if (!metric) {
      metric = {
        spotId: canonicalSpotId,
        spotName: evt.spotName || canonicalSpotId,
        checkins: 0,
        rewards: 0,
        views: 0,
        shares: 0,
        directions: 0
      };
      spotMetricsMap.set(canonicalSpotId, metric);
    }

    if (evt.eventType === 'spot_checkin') {
      eventSpotCheckinCounts.set(canonicalSpotId, (eventSpotCheckinCounts.get(canonicalSpotId) || 0) + 1);
      const userKey = evt.userId || evt.username;
      const curUser = userCheckinsMap.get(userKey) || { username: evt.username || 'Utilizador', checkins: 0, rewards: 0 };
      curUser.checkins += 1;
      userCheckinsMap.set(userKey, curUser);
    } else if (evt.eventType === 'spot_reward_granted') {
      metric.rewards += 1;
      const userKey = evt.userId || evt.username;
      const curUser = userCheckinsMap.get(userKey) || { username: evt.username || 'Utilizador', checkins: 0, rewards: 0 };
      curUser.rewards += 1;
      userCheckinsMap.set(userKey, curUser);
    } else if (evt.eventType === 'spot_view') {
      metric.views += 1;
    } else if (evt.eventType === 'spot_social_share') {
      metric.shares += 1;
    } else if (evt.eventType === 'spot_directions_click') {
      metric.directions += 1;
    }
  }

  // 3.1. Read authoritative Firestore 'users' (to resolve names & exclude admin) and 'checkins' filtered strictly by monthKey
  const adminUserIds = new Set<string>([OFFICIAL_REPORT_EMAIL.toLowerCase()]);
  const userNamesById = new Map<string, string>();
  const userCheckinsFallbackMap = new Map<string, Map<string, number>>(); // userId -> (spotId -> count)
  let checkinsCollectionReadOk = false;

  if (isFirebaseConfigured && db) {
    try {
      const usersSnap = await getDocs(collection(db, 'users'));
      usersSnap.forEach(uDoc => {
        const uData = uDoc.data();
        const uId = uDoc.id;
        const uEmail = (uData.email || '').toLowerCase().trim();
        const uName = uData.username || uEmail.split('@')[0] || 'Utilizador';
        userNamesById.set(uId, uName);
        if (uEmail) {
          userNamesById.set(uEmail, uName);
        }
        if (uEmail === OFFICIAL_REPORT_EMAIL.toLowerCase() || isAdminUser(uEmail)) {
          adminUserIds.add(uId);
          return;
        }
        if (uId.startsWith('mock_') || uId.startsWith('seed_') || uId.startsWith('local-user-')) {
          return;
        }

        // Prepare fallback check-in counts from checkinHistory / KNOWN_REGISTERED_USER_CHECKINS strictly for monthKey
        const uSpotMap = new Map<string, number>();
        if (Array.isArray(uData.checkinHistory)) {
          uData.checkinHistory.forEach((item: any) => {
            if (item && typeof item === 'object') {
              const dateStr = extractCheckinDateStr(item.date || item.timestamp);
              if (dateStr && dateStr.slice(0, 7) === monthKey) {
                const rawSpot = item.barId || item.spotId || item.barName || item.spotName;
                const spotId = resolveCanonicalSpotId(String(rawSpot || ''), allSpots);
                if (spotId) {
                  uSpotMap.set(spotId, (uSpotMap.get(spotId) || 0) + 1);
                }
              }
            }
          });
        }

        const knownList = KNOWN_REGISTERED_USER_CHECKINS[uId] || KNOWN_REGISTERED_USER_CHECKINS[uEmail];
        if (knownList && knownList.length > 0) {
          knownList.forEach(kc => {
            const kcDate = kc.date ? extractCheckinDateStr(kc.date) : null;
            if (kcDate && kcDate.slice(0, 7) === monthKey) {
              const spotId = resolveCanonicalSpotId(kc.spotId || kc.spotName, allSpots);
              uSpotMap.set(spotId, Math.max(uSpotMap.get(spotId) || 0, kc.count));
            }
          });
        }

        if (uSpotMap.size > 0) {
          userCheckinsFallbackMap.set(uId, uSpotMap);
        }
      });
    } catch (usersErr) {
      console.warn('Notice querying users in generateMonthlyReport:', usersErr);
    }

    // Query Firestore 'checkins' collection directly (single source of truth for monthly check-ins)
    const fbSpotCheckinCounts = new Map<string, number>();
    const fbUserCheckinCounts = new Map<string, number>();

    try {
      const checkinsSnap = await getDocs(collection(db, 'checkins'));
      checkinsCollectionReadOk = true;
      checkinsSnap.forEach(cDoc => {
        const c = cDoc.data();
        const cEmail = (c.userEmail || c.email || '').toLowerCase().trim();
        const uId = String(c.userId || c.uid || c.user_id || cEmail || 'anonymous');
        if (cEmail === OFFICIAL_REPORT_EMAIL.toLowerCase() || isAdminUser(cEmail) || adminUserIds.has(uId)) {
          return;
        }

        const dateStr =
          extractCheckinDateStr(c.dateString) ||
          extractCheckinDateStr(c.date) ||
          extractCheckinDateStr(c.timestamp) ||
          extractCheckinDateStr(c.createdAt);

        if (!dateStr || dateStr.slice(0, 7) !== monthKey) {
          return;
        }

        const rawSpot = c.spotId || c.barId || c.spotName || c.barName || c.locationName;
        const spotId = resolveCanonicalSpotId(String(rawSpot || ''), allSpots);
        if (spotId) {
          fbSpotCheckinCounts.set(spotId, (fbSpotCheckinCounts.get(spotId) || 0) + 1);
        }

        fbUserCheckinCounts.set(uId, (fbUserCheckinCounts.get(uId) || 0) + 1);
      });
    } catch (checkinsErr) {
      console.warn('Notice querying checkins in generateMonthlyReport:', checkinsErr);
    }

    if (checkinsCollectionReadOk) {
      // Authoritative reconciliation: take max per spot/user between 'checkins' docs and 'analytics_events' to prevent double counting
      const allSpotIds = new Set<string>([...fbSpotCheckinCounts.keys(), ...eventSpotCheckinCounts.keys()]);
      allSpotIds.forEach(spotId => {
        let metric = spotMetricsMap.get(spotId);
        if (!metric) {
          metric = {
            spotId,
            spotName: spotId,
            checkins: 0,
            rewards: 0,
            views: 0,
            shares: 0,
            directions: 0
          };
          spotMetricsMap.set(spotId, metric);
        }
        metric.checkins = Math.max(fbSpotCheckinCounts.get(spotId) || 0, eventSpotCheckinCounts.get(spotId) || 0);
      });

      fbUserCheckinCounts.forEach((cnt, uId) => {
        const uName = userNamesById.get(uId) || uId.split('@')[0] || 'Utilizador';
        const curUser = userCheckinsMap.get(uId) || { username: uName, checkins: 0, rewards: 0 };
        curUser.checkins = Math.max(curUser.checkins, cnt);
        userCheckinsMap.set(uId, curUser);
      });
    } else {
      // Fallback only if 'checkins' collection was unreadable
      const fallbackSpotTotals = new Map<string, number>();
      userCheckinsFallbackMap.forEach((spotMap, uId) => {
        let userTotal = 0;
        spotMap.forEach((cnt, spotId) => {
          userTotal += cnt;
          fallbackSpotTotals.set(spotId, (fallbackSpotTotals.get(spotId) || 0) + cnt);
        });
        if (userTotal > 0) {
          const uName = userNamesById.get(uId) || 'Utilizador';
          const curUser = userCheckinsMap.get(uId) || { username: uName, checkins: 0, rewards: 0 };
          curUser.checkins = Math.max(curUser.checkins, userTotal);
          userCheckinsMap.set(uId, curUser);
        }
      });

      const allSpotIds = new Set<string>([...fallbackSpotTotals.keys(), ...eventSpotCheckinCounts.keys()]);
      allSpotIds.forEach(spotId => {
        const metric = spotMetricsMap.get(spotId);
        if (metric) {
          metric.checkins = Math.max(fallbackSpotTotals.get(spotId) || 0, eventSpotCheckinCounts.get(spotId) || 0);
        }
      });
    }
  } else {
    // Local/offline mode: use event-tracked check-ins only
    eventSpotCheckinCounts.forEach((cnt, spotId) => {
      const metric = spotMetricsMap.get(spotId);
      if (metric) {
        metric.checkins = cnt;
      }
    });
  }

  // 3.4. Fast batch query for consumed styles across all spots for this specific month
  const batchSpotStyles = await fetchAllConsumedBeerStylesForMonth(monthKey);

  // Spot styles fallback strictly for September 2026 historical baseline (only if spot had check-ins that month)
  const knownStylesPerSpot: Record<string, Record<string, number>> = monthKey === '2026-09' ? {
    'prost-guimaraes': { 'Weissbier': 7 },
    'cervejaria-do-carmo-porto': { 'Indian Pale Ale (IPA)': 1 },
    'marrafa-jesufrei': { 'Amber Ale / Red Ale': 1 },
    'catraio-craft-beer-shop-bar-porto': { 'Craft Beer': 6 },
    'mania-beer-brewery-lagos': { 'Craft Beer': 1 },
    'algarvian-brewing-company-portimao': { 'Craft Beer': 1 },
    'azores-brewing-company-acores': { 'Craft Beer': 1 },
    'beerstore-pt-acores': { 'Craft Beer': 1 },
  } : {};

  const spotsBreakdown = Array.from(spotMetricsMap.values())
    .sort((a, b) => (b.checkins + b.views + b.directions + b.shares) - (a.checkins + a.views + a.directions + a.shares));

  const topUsers: TopUserMetrics[] = Array.from(userCheckinsMap.entries())
    .filter(([userId]) => !adminUserIds.has(userId))
    .map(([userId, data]) => ({
      userId,
      username: data.username,
      checkinsCount: data.checkins,
      rewardsCount: data.rewards
    }))
    .filter(u => u.checkinsCount > 0 || u.rewardsCount > 0)
    .sort((a, b) => b.checkinsCount - a.checkinsCount)
    .slice(0, 15);

  let totalCheckins = 0;
  let totalRewards = 0;
  let totalViews = 0;
  let totalShares = 0;
  let totalDirections = 0;

  for (const s of spotsBreakdown) {
    const monthlyRecorded = {
      ...(batchSpotStyles[s.spotId] || {}),
      ...(getSpotMonthlyConsumedBeerStyles(s.spotId, monthKey) || {})
    };
    const spotStyles = Object.keys(monthlyRecorded).length > 0
      ? monthlyRecorded
      : (s.checkins > 0 ? (knownStylesPerSpot[s.spotId] || {}) : {});
    s.consumedStyles = spotStyles;

    totalCheckins += s.checkins;
    totalRewards += s.rewards;
    totalViews += s.views;
    totalShares += s.shares;
    totalDirections += s.directions;
  }

  // 3.5. Aggregate global consumed beer styles across all spots
  const globalStylesMap: Record<string, number> = {};
  spotsBreakdown.forEach(s => {
    if (s.consumedStyles) {
      Object.entries(s.consumedStyles).forEach(([style, count]) => {
        globalStylesMap[style] = (globalStylesMap[style] || 0) + (Number(count) || 0);
      });
    }
  });

  const topBeerStyles = Object.entries(globalStylesMap)
    .map(([style, count]) => ({ style, count }))
    .sort((a, b) => b.count - a.count);

  // 4. Fetch and aggregate donations for the month
  let donationsBreakdown: DonationRecord[] = [];
  try {
    donationsBreakdown = await getDonationsForMonth(monthKey);
  } catch (err) {
    console.warn('Notice loading donations for monthly report:', err);
  }

  const totalDonationsAmount = donationsBreakdown.reduce((sum, d) => sum + (Number(d.amount) || 0), 0);
  const totalDonationsCount = donationsBreakdown.length;

  const dispatchDateLabel = getDispatchDateLabel(monthKey);
  const isCompleted = isMonthCompleted(monthKey);

  const report: MonthlyReport = {
    id: `report_${monthKey}`,
    month: monthKey,
    monthLabel: getMonthLabel(monthKey),
    recipientEmail: OFFICIAL_REPORT_EMAIL,
    generatedAt: new Date().toISOString(),
    status: 'generated',
    scheduledDispatchDate: dispatchDateLabel,
    isCompletedMonth: isCompleted,
    totalCheckins,
    totalRewards,
    totalViews,
    totalShares,
    totalDirections,
    totalDonationsAmount,
    totalDonationsCount,
    donationsBreakdown,
    spotsBreakdown,
    topUsers,
    consumedStylesBreakdown: globalStylesMap,
    topBeerStyles
  };

  // Cache report locally and in memory
  reportMemoryCache.set(monthKey, { report, timestamp: Date.now() });
  saveReportLocally(report);

  return report;
}

/**
 * Save report in local storage
 */
export function saveReportLocally(report: MonthlyReport) {
  try {
    const raw = localStorage.getItem(LOCAL_STORAGE_REPORTS_KEY);
    const reports: Record<string, MonthlyReport> = raw ? JSON.parse(raw) : {};
    reports[report.month] = report;
    localStorage.setItem(LOCAL_STORAGE_REPORTS_KEY, JSON.stringify(reports));
  } catch (e) {
    // ignore
  }
}

/**
 * Get all stored reports
 */
export function getStoredReports(): MonthlyReport[] {
  try {
    const raw = localStorage.getItem(LOCAL_STORAGE_REPORTS_KEY);
    if (!raw) return [];
    const reports: Record<string, MonthlyReport> = JSON.parse(raw);
    return Object.values(reports).sort((a, b) => b.month.localeCompare(a.month));
  } catch (e) {
    return [];
  }
}

/**
 * Formats the email body in plain text for mailto or standard email clients
 */
export function formatEmailReportPlainText(report: MonthlyReport): string {
  const dispatchDate = report.scheduledDispatchDate || getDispatchDateLabel(report.month);
  const lines: string[] = [
    `📊 RELATÓRIO MENSAL HOP-MAP - ${report.monthLabel.toUpperCase()} (${report.month})`,
    `Destinatário Oficial: ${report.recipientEmail}`,
    `Início das Métricas na Plataforma: Agosto de 2026 (${METRICS_START_MONTH})`,
    `Data de Envio Automático: ${dispatchDate} (ao dia 1 do mês seguinte)`,
    `Gerado em: ${new Date(report.generatedAt).toLocaleString('pt-PT')}`,
    `Plataforma: Hop-Map by CoBeer Taste (https://www.cobeertaste.com)`,
    ``,
    `═══════════════════════════════════════════════════════════`,
    `📈 RESUMO GLOBAL DO MÊS`,
    `═══════════════════════════════════════════════════════════`,
    `• Total de Check-ins efetuados: ${report.totalCheckins}`,
    `• Total de Prémios atribuídos (10.º Selo/Cerveja Grátis): ${report.totalRewards}`,
    `• Total de Visitas às Fichas dos Locais: ${report.totalViews}`,
    `• Total de Partilhas nas Redes Sociais: ${report.totalShares}`,
    `• Total de Cliques em "Como Chegar" (GPS/Rota): ${report.totalDirections}`,
    `• Total de Doações/Apoios ("Buy us a Beer"): ${(report.totalDonationsAmount || 0).toFixed(2)} € (${report.totalDonationsCount || 0} doações)`,
    ``,
    `═══════════════════════════════════════════════════════════`,
    `🍻 LISTA DE APOIOS & DOAÇÕES RECEBIDAS`,
    `═══════════════════════════════════════════════════════════`,
    ...(report.donationsBreakdown && report.donationsBreakdown.length > 0 
      ? report.donationsBreakdown.map((d, idx) => {
          const methodLabel = d.paymentMethod === 'mbway' ? 'MB WAY' : d.paymentMethod === 'revolut' ? 'Revolut' : d.paymentMethod === 'apple_google_pay' ? 'Apple/Google Pay' : 'Cartão/Stripe';
          return `${idx + 1}. ${d.donorName} — ${Number(d.amount).toFixed(2)} € via ${methodLabel} (${new Date(d.timestamp).toLocaleDateString('pt-PT')})`;
        })
      : [`(Sem doações registadas neste período)`]),
    ``,
    `═══════════════════════════════════════════════════════════`,
    `🏆 TOP UTILIZADORES COM MAIS CHECK-INS`,
    `═══════════════════════════════════════════════════════════`
  ];

  if (report.topUsers.length === 0) {
    lines.push(`(Sem check-ins registados no período selecionado)`);
  } else {
    report.topUsers.forEach((u, idx) => {
      lines.push(`${idx + 1}. ${u.username} — ${u.checkinsCount} Check-ins | ${u.rewardsCount} Prémios`);
    });
  }

  lines.push(
    ``,
    `═══════════════════════════════════════════════════════════`,
    `🍺 ESTILOS DE CERVEJA MAIS CONSUMIDOS (CHECK-INS)`,
    `═══════════════════════════════════════════════════════════`
  );

  if (!report.topBeerStyles || report.topBeerStyles.length === 0) {
    lines.push(`(Sem estilos de cerveja especificados neste período)`);
  } else {
    report.topBeerStyles.forEach((bs, idx) => {
      lines.push(`${idx + 1}. ${bs.style}: ${bs.count} consumos registados`);
    });
  }

  lines.push(
    ``,
    `═══════════════════════════════════════════════════════════`,
    `📍 MÉTRICAS DETALHADAS POR SPOT (LOCAL)`,
    `═══════════════════════════════════════════════════════════`
  );

  const activeSpots = report.spotsBreakdown.filter(s => (s.checkins + s.views + s.directions + s.shares + s.rewards) > 0);
  const spotsToDisplay = activeSpots.length > 0 ? activeSpots : report.spotsBreakdown.slice(0, 10);

  spotsToDisplay.forEach((s, idx) => {
    const stylesSummary = s.consumedStyles && Object.keys(s.consumedStyles).length > 0
      ? Object.entries(s.consumedStyles).map(([st, cnt]) => `${st} (${cnt})`).join(', ')
      : 'Nenhum registado';

    lines.push(
      `${idx + 1}. ${s.spotName}:`,
      `   • Check-ins: ${s.checkins}`,
      `   • Prémios Atribuídos: ${s.rewards}`,
      `   • Estilos Consumidos: ${stylesSummary}`,
      `   • Visitas à Ficha: ${s.views}`,
      `   • Partilhas Sociais: ${s.shares}`,
      `   • Cliques "Como Chegar" (GPS): ${s.directions}`,
      ``
    );
  });

  lines.push(
    `═══════════════════════════════════════════════════════════`,
    `🍻 HOP-MAP by COBEER TASTE — Plataforma de Taprooms & Cerveja Artesanal`,
    `www.cobeertaste.com`
  );

  return lines.join('\n');
}

/**
 * Formats rich HTML template for email / web preview
 */
export function formatEmailReportHtml(report: MonthlyReport): string {
  const activeSpots = report.spotsBreakdown.filter(s => (s.checkins + s.views + s.directions + s.shares + s.rewards) > 0);
  const spotsToDisplay = activeSpots.length > 0 ? activeSpots : report.spotsBreakdown.slice(0, 15);

  return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Relatório Mensal Hop-Map - ${report.monthLabel}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #111827; color: #f3f4f6; margin: 0; padding: 24px; }
    .container { max-width: 680px; margin: 0 auto; background-color: #1f2937; border-radius: 16px; border: 1px solid #374151; overflow: hidden; }
    .header { background: linear-gradient(135deg, #f59e0b 0%, #d97706 100%); color: #000; padding: 28px 24px; text-align: center; }
    .header h1 { margin: 0; font-size: 22px; font-weight: 900; letter-spacing: -0.5px; }
    .header p { margin: 6px 0 0 0; font-size: 13px; font-weight: 700; opacity: 0.9; }
    .content { padding: 24px; }
    .kpi-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 12px; margin-bottom: 24px; }
    .kpi-card { background: #111827; border: 1px solid #374151; border-radius: 12px; padding: 16px; text-align: center; }
    .kpi-val { font-size: 26px; font-weight: 800; color: #f59e0b; font-family: monospace; }
    .kpi-label { font-size: 11px; text-transform: uppercase; color: #9ca3af; font-weight: 700; margin-top: 4px; }
    .section-title { font-size: 14px; text-transform: uppercase; letter-spacing: 1px; color: #f59e0b; border-bottom: 2px solid #374151; padding-bottom: 6px; margin: 24px 0 14px 0; font-weight: 800; }
    table { width: 100%; border-collapse: collapse; margin-bottom: 20px; font-size: 12px; }
    th { background: #111827; color: #f59e0b; text-align: left; padding: 10px; border-bottom: 2px solid #374151; font-weight: 700; text-transform: uppercase; font-size: 10px; }
    td { padding: 10px; border-bottom: 1px solid #374151; }
    tr:nth-child(even) { background: #182234; }
    .badge { display: inline-block; background: rgba(245, 158, 11, 0.2); color: #f59e0b; border: 1px solid rgba(245, 158, 11, 0.4); border-radius: 6px; padding: 2px 6px; font-weight: 700; font-family: monospace; }
    .footer { text-align: center; padding: 20px; font-size: 11px; color: #9ca3af; border-top: 1px solid #374151; background: #111827; }
  </style>
</head>
<body>
  <div class="container">
    <div class="header">
      <h1>📊 RELATÓRIO MENSAL HOP-MAP</h1>
      <p>${report.monthLabel.toUpperCase()} • Envio Automático: ${report.scheduledDispatchDate || getDispatchDateLabel(report.month)} • Destinatário: ${report.recipientEmail}</p>
      <p style="font-size: 11px; margin-top: 4px; opacity: 0.85;">Métricas ativas desde Agosto de 2026 • Plataforma Hop-Map by CoBeer Taste</p>
    </div>
    
    <div class="content">
      <div class="kpi-grid">
        <div class="kpi-card">
          <div class="kpi-val">${report.totalCheckins}</div>
          <div class="kpi-label">Total de Check-ins</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-val">${report.totalRewards}</div>
          <div class="kpi-label">Prémios Conquistados</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-val">${report.totalViews}</div>
          <div class="kpi-label">Visitas às Fichas</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-val">${report.totalDirections}</div>
          <div class="kpi-label">Cliques "Como Chegar" (GPS)</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-val">${report.totalShares}</div>
          <div class="kpi-label">Partilhas nas Redes Sociais</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-val" style="color: #10b981;">${(report.totalDonationsAmount || 0).toFixed(2)} €</div>
          <div class="kpi-label">Total Doações / Apoios (${report.totalDonationsCount || 0})</div>
        </div>
      </div>

      <div class="section-title">🍻 Apoios & Doações ("Buy us a Beer")</div>
      <table>
        <thead>
          <tr>
            <th>#</th>
            <th>Nome / Nickname Doador</th>
            <th>Valor</th>
            <th>Método</th>
            <th>Data</th>
          </tr>
        </thead>
        <tbody>
          ${!report.donationsBreakdown || report.donationsBreakdown.length === 0 
            ? '<tr><td colspan="5" style="text-align: center; color: #9ca3af;">Nenhum apoio financeiro registado neste período.</td></tr>' 
            : report.donationsBreakdown.map((d, i) => `
              <tr>
                <td><strong style="color: #f59e0b;">${i + 1}</strong></td>
                <td><strong>${d.donorName}</strong></td>
                <td><span class="badge" style="background: rgba(16, 185, 129, 0.2); color: #10b981; border-color: rgba(16, 185, 129, 0.4);">${Number(d.amount).toFixed(2)} €</span></td>
                <td>${d.paymentMethod === 'mbway' ? 'MB WAY' : d.paymentMethod === 'revolut' ? 'Revolut' : d.paymentMethod === 'apple_google_pay' ? 'Apple/Google Pay' : 'Cartão/Stripe'}</td>
                <td>${new Date(d.timestamp).toLocaleDateString('pt-PT')}</td>
              </tr>
            `).join('')}
        </tbody>
      </table>

      <div class="section-title">🏆 Utilizadores com Mais Check-ins</div>
      <table>
        <thead>
          <tr>
            <th>#</th>
            <th>Utilizador</th>
            <th>Check-ins</th>
            <th>Prémios</th>
          </tr>
        </thead>
        <tbody>
          ${report.topUsers.length === 0 ? '<tr><td colspan="4" style="text-align: center; color: #9ca3af;">Nenhum check-in registado neste período.</td></tr>' : ''}
          ${report.topUsers.map((u, i) => `
            <tr>
              <td><strong style="color: #f59e0b;">${i + 1}</strong></td>
              <td><strong>${u.username}</strong></td>
              <td><span class="badge">${u.checkinsCount}</span></td>
              <td>${u.rewardsCount > 0 ? `🎁 ${u.rewardsCount}` : '-'}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>

      <div class="section-title">🍺 Estilos de Cerveja Mais Consumidos</div>
      <table>
        <thead>
          <tr>
            <th>#</th>
            <th>Estilo de Cerveja</th>
            <th>Consumos (Check-ins)</th>
          </tr>
        </thead>
        <tbody>
          ${!report.topBeerStyles || report.topBeerStyles.length === 0 ? '<tr><td colspan="3" style="text-align: center; color: #9ca3af;">Nenhum estilo registado neste período.</td></tr>' : ''}
          ${(report.topBeerStyles || []).slice(0, 10).map((bs, i) => `
            <tr>
              <td><strong style="color: #f59e0b;">${i + 1}</strong></td>
              <td><strong>🍺 ${bs.style}</strong></td>
              <td><span class="badge">${bs.count}</span></td>
            </tr>
          `).join('')}
        </tbody>
      </table>

      <div class="section-title">📍 Estatísticas & Estilos por Local (Spot)</div>
      <table>
        <thead>
          <tr>
            <th>Local</th>
            <th>Estilos de Cerveja Consumidos</th>
            <th>Check-ins</th>
            <th>Prémios</th>
            <th>Visitas</th>
            <th>GPS</th>
          </tr>
        </thead>
        <tbody>
          ${spotsToDisplay.map(s => {
            const stylesHtml = s.consumedStyles && Object.keys(s.consumedStyles).length > 0
              ? Object.entries(s.consumedStyles)
                  .map(([st, cnt]) => `<span class="badge" style="margin: 2px 2px 2px 0; font-size: 9px;">🍺 ${st} (${cnt})</span>`)
                  .join(' ')
              : '<span style="color: #6b7280; font-size: 10px;">Sem registo</span>';

            return `
            <tr>
              <td><strong>${s.spotName}</strong></td>
              <td>${stylesHtml}</td>
              <td><span class="badge">${s.checkins}</span></td>
              <td>${s.rewards > 0 ? `<strong style="color: #10b981;">🎁 ${s.rewards}</strong>` : '0'}</td>
              <td>${s.views}</td>
              <td>${s.directions}</td>
            </tr>
            `;
          }).join('')}
        </tbody>
      </table>
    </div>

    <div class="footer">
      Relatório gerado automaticamente por <strong>Hop-Map by CoBeer Taste</strong><br>
      Website: <a href="https://www.cobeertaste.com" style="color: #f59e0b;">www.cobeertaste.com</a>
    </div>
  </div>
</body>
</html>
  `.trim();
}

/**
 * Fetches server-side email delivery configuration and dispatched months status.
 */
export async function getMonthlyReportEmailStatus(): Promise<{
  emailConfigured: boolean;
  emailProvider: 'resend' | 'smtp' | 'none';
  dispatchedMonths: string[];
}> {
  try {
    const response = await fetch('/api/monthly-reports');
    if (!response.ok) {
      return { emailConfigured: false, emailProvider: 'none', dispatchedMonths: [] };
    }
    const data = await response.json();
    return {
      emailConfigured: Boolean(data?.emailConfigured),
      emailProvider: data?.emailProvider || 'none',
      dispatchedMonths: Array.isArray(data?.dispatchedMonths) ? data.dispatchedMonths : [],
    };
  } catch {
    return { emailConfigured: false, emailProvider: 'none', dispatchedMonths: [] };
  }
}

/**
 * Dispatches the monthly report to cobeertaste@gmail.com via the backend email API (Resend or SMTP).
 * Only marks the report as 'sent' / emailDispatched: true when the email is genuinely delivered.
 */
export async function sendMonthlyReportEmail(
  report: MonthlyReport,
  options: { forceResend?: boolean } = {}
): Promise<{
  success: boolean;
  delivered: boolean;
  emailConfigured: boolean;
  provider?: 'resend' | 'smtp' | 'none';
  message: string;
  mailToUrl: string;
  error?: string;
}> {
  const plainText = formatEmailReportPlainText(report);
  const htmlBody = formatEmailReportHtml(report);
  const subject = encodeURIComponent(`[Hop-Map] Relatório Mensal - ${report.monthLabel} (${report.month})`);
  const bodyText = encodeURIComponent(plainText);
  const mailToUrl = `mailto:${OFFICIAL_REPORT_EMAIL}?subject=${subject}&body=${bodyText}`;

  let delivered = false;
  let emailConfigured = false;
  let provider: 'resend' | 'smtp' | 'none' = 'none';
  let messageId: string | undefined;
  let deliveryError: string | undefined;
  const nowIso = new Date().toISOString();

  try {
    const response = await fetch('/api/send-monthly-report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        report: { ...report, recipientEmail: OFFICIAL_REPORT_EMAIL },
        textBody: plainText,
        htmlBody,
        forceResend: Boolean(options.forceResend),
      }),
    });
    const data: any = await response.json().catch(() => ({}));
    delivered = Boolean(response.ok && data?.delivered);
    emailConfigured = Boolean(data?.emailConfigured);
    provider = data?.provider || 'none';
    messageId = data?.messageId;
    deliveryError = data?.error;
  } catch (err: any) {
    deliveryError = err?.message || 'Erro de ligação ao servidor de envio de e-mail.';
  }

  // Only mark as 'sent' when actual email delivery succeeded
  const updatedReport: MonthlyReport = {
    ...report,
    recipientEmail: OFFICIAL_REPORT_EMAIL,
    status: delivered ? 'sent' : 'generated',
    emailDispatched: delivered,
    deliveryProvider: provider,
    ...(messageId ? { deliveryMessageId: messageId } : {}),
    ...(deliveryError ? { deliveryError } : {}),
    ...(delivered ? { sentAt: nowIso } : {}),
    lastAttemptAt: nowIso,
  };

  saveReportLocally(updatedReport);

  // Persist honest delivery status in Firestore if configured
  if (isFirebaseConfigured && db) {
    try {
      await setDoc(doc(db, 'monthly_reports', `report_${report.month}`), {
        ...updatedReport,
        updatedAt: nowIso,
      }, { merge: true });
    } catch (e) {
      console.warn('Note updating report in Firestore:', e);
    }
  }

  if (delivered) {
    return {
      success: true,
      delivered: true,
      emailConfigured: true,
      provider,
      message: `Relatório de ${report.monthLabel} enviado automaticamente para ${OFFICIAL_REPORT_EMAIL}.`,
      mailToUrl,
    };
  }

  return {
    success: false,
    delivered: false,
    emailConfigured,
    provider,
    error: deliveryError,
    message: emailConfigured
      ? `Não foi possível enviar o e-mail automaticamente (${deliveryError || 'erro desconhecido'}).`
      : `Envio automático pendente: falta configurar RESEND_API_KEY ou SMTP_USER/SMTP_PASS no servidor. Pode abrir o cliente de e-mail para enviar manualmente.`,
    mailToUrl,
  };
}

let emailConfigUnavailableUntil = 0;

/**
 * Automatically checks and dispatches any completed undispatched months (from 2026-08 up to last month)
 * to cobeertaste@gmail.com via the backend email API. Never marks a month as sent unless delivery succeeds.
 */
export async function checkAndAutoDispatchMonthlyReport(allSpots: Bar[]): Promise<MonthlyReport | null> {
  const now = new Date();
  const prevMonthKey = getPreviousMonthKey(now);

  if (prevMonthKey < METRICS_START_MONTH) {
    return null;
  }

  if (Date.now() < emailConfigUnavailableUntil) {
    return null;
  }

  // Check if server email transport is configured before generating/dispatching reports
  const status = await getMonthlyReportEmailStatus();
  if (!status.emailConfigured) {
    emailConfigUnavailableUntil = Date.now() + 30 * 60 * 1000;
    console.warn(`[Hop-Map Auto-Report] Envio automático para ${OFFICIAL_REPORT_EMAIL} inativo: configure RESEND_API_KEY ou SMTP_USER/SMTP_PASS no servidor.`);
    return null;
  }

  // Build ordered list of all completed months from METRICS_START_MONTH through prevMonthKey
  const completedMonths = getAvailableReportMonths(now)
    .filter(m => m.isComplete && m.key >= METRICS_START_MONTH)
    .map(m => m.key)
    .sort();

  const serverDispatched = new Set(status.dispatchedMonths);
  let lastDispatched: MonthlyReport | null = null;

  for (const monthKey of completedMonths) {
    if (serverDispatched.has(monthKey)) {
      continue;
    }

    const autoSentKey = `hop_monthly_report_auto_sent_${monthKey}`;
    if (localStorage.getItem(autoSentKey)) {
      continue;
    }

    // Check Firestore monthly_reports to avoid duplicate sends across browsers/devices
    if (isFirebaseConfigured && db) {
      try {
        const snap = await getDoc(doc(db, 'monthly_reports', `report_${monthKey}`));
        if (snap.exists() && snap.data()?.emailDispatched === true) {
          localStorage.setItem(autoSentKey, snap.data()?.sentAt || new Date().toISOString());
          continue;
        }
      } catch {
        // Proceed cleanly to server check (server also deduplicates)
      }
    }

    console.log(`[Hop-Map Auto-Report] A gerar e enviar relatório completo de ${getMonthLabel(monthKey)} (${monthKey}) para ${OFFICIAL_REPORT_EMAIL}...`);
    try {
      const report = await generateMonthlyReport(monthKey, allSpots, true);
      const result = await sendMonthlyReportEmail(report);
      if (result.delivered) {
        localStorage.setItem(autoSentKey, new Date().toISOString());
        console.log(`[Hop-Map Auto-Report] ✅ Relatório mensal de ${report.monthLabel} (${monthKey}) enviado com sucesso para ${OFFICIAL_REPORT_EMAIL}.`);
        lastDispatched = { ...report, status: 'sent', emailDispatched: true, sentAt: new Date().toISOString() };
      } else {
        console.warn(`[Hop-Map Auto-Report] ⚠️ Envio de ${monthKey} não concluído: ${result.error || result.message}`);
        if (!result.emailConfigured) {
          emailConfigUnavailableUntil = Date.now() + 30 * 60 * 1000;
          break;
        }
      }
    } catch (e) {
      console.error(`[Hop-Map Auto-Report] Erro ao enviar relatório automático de ${monthKey}:`, e);
    }
  }

  return lastDispatched;
}
