import { STREAK_MILESTONES, calculateStreakStats } from './streaks';
import { UserProfile } from '../types';

export interface RawCheckinRecord {
  userId?: string;
  uid?: string;
  user_id?: string;
  userEmail?: string;
  email?: string;
  spotId?: string;
  barId?: string;
  spotName?: string;
  barName?: string;
  locationName?: string;
  dateString?: string;
  date?: string;
  timestamp?: unknown;
  createdAt?: unknown;
}

export interface ReconcileUserScoreInput {
  userId: string;
  userData: Record<string, any>;
  userCheckins?: RawCheckinRecord[];
  knownCheckins?: Array<{ spotId: string; spotName: string; count: number; beerStyle?: string; date?: string }>;
  reviewsCount?: number;
  referenceTodayStr?: string;
}

export interface ReconciledUserScoreResult {
  points: number;
  spotCheckinsCount: number;
  currentStreak: number;
  longestStreak: number;
  awardedStreakMilestones: number[];
  streakBonusPoints: number;
  hasChanges: boolean;
}

/**
 * Normalizes strings, ISO timestamps, or Firestore Timestamp objects into YYYY-MM-DD (local date).
 */
export function extractCheckinDateStr(raw: unknown): string | null {
  if (!raw) return null;

  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
      return trimmed.slice(0, 10);
    }
    const parsed = new Date(trimmed);
    if (!isNaN(parsed.getTime())) {
      const y = parsed.getFullYear();
      const m = String(parsed.getMonth() + 1).padStart(2, '0');
      const d = String(parsed.getDate()).padStart(2, '0');
      return `${y}-${m}-${d}`;
    }
    return null;
  }

  if (typeof raw === 'object' && raw !== null) {
    const obj = raw as { toDate?: () => Date; seconds?: number };
    let dt: Date | null = null;
    if (typeof obj.toDate === 'function') {
      try {
        dt = obj.toDate();
      } catch {
        dt = null;
      }
    } else if (typeof obj.seconds === 'number') {
      dt = new Date(obj.seconds * 1000);
    }
    if (dt && !isNaN(dt.getTime())) {
      const y = dt.getFullYear();
      const m = String(dt.getMonth() + 1).padStart(2, '0');
      const d = String(dt.getDate()).padStart(2, '0');
      return `${y}-${m}-${d}`;
    }
  }

  return null;
}

/**
 * Reconciles a user's total HOPS points and streak milestone bonuses idempotently
 * using all recorded check-ins in Firestore (`checkins`), user stamps/history,
 * streak milestones, festivals, routes, and ratings.
 */
export function reconcileUserScoreAndStreaks({
  userData,
  userCheckins = [],
  knownCheckins = [],
  reviewsCount = 0,
  referenceTodayStr,
}: ReconcileUserScoreInput): ReconciledUserScoreResult {
  const storedPoints = typeof userData.points === 'number' && !isNaN(userData.points) ? userData.points : 0;
  const storedCurrentStreak = typeof userData.currentStreak === 'number' ? userData.currentStreak : 0;
  const storedLongestStreak = typeof userData.longestStreak === 'number' ? userData.longestStreak : 0;
  const storedAwardedMilestones: number[] = Array.isArray(userData.awardedStreakMilestones)
    ? userData.awardedStreakMilestones.filter((n: unknown): n is number => typeof n === 'number' && !isNaN(n))
    : [];
  const storedStreakBonusPoints =
    typeof userData.streakBonusPoints === 'number' && !isNaN(userData.streakBonusPoints)
      ? userData.streakBonusPoints
      : 0;

  // 1. Reconcile base spot check-ins (1 check-in = 1 HOP)
  const fbCheckinsCount = userCheckins.length;

  const stampsSum: number =
    userData.stamps && typeof userData.stamps === 'object'
      ? Object.values(userData.stamps as Record<string, unknown>).reduce<number>((acc, val) => {
          const num = typeof val === 'number' ? val : parseInt(String(val), 10);
          return acc + (!isNaN(num) && num > 0 ? num : 0);
        }, 0)
      : 0;

  const historyCount = Array.isArray(userData.checkinHistory) ? userData.checkinHistory.length : 0;
  const checkedBarsCount = Array.isArray(userData.checkedInBars) ? userData.checkedInBars.length : 0;
  const knownSum = knownCheckins.reduce((acc, kc) => acc + (kc.count || 0), 0);

  const spotCheckinsCount = Math.max(fbCheckinsCount, stampsSum, historyCount, knownSum, checkedBarsCount);

  // 2. Collect all check-in dates from Firestore `checkins` + known check-ins + user profile fields
  const extraDates: string[] = [];
  for (const c of userCheckins) {
    const dStr =
      extractCheckinDateStr(c.dateString) ||
      extractCheckinDateStr(c.date) ||
      extractCheckinDateStr(c.timestamp) ||
      extractCheckinDateStr(c.createdAt);
    if (dStr) extraDates.push(dStr);
  }
  for (const kc of knownCheckins) {
    if (kc.date) {
      const dStr = extractCheckinDateStr(kc.date);
      if (dStr) extraDates.push(dStr);
    }
  }

  const streakUserSlice: Pick<
    UserProfile,
    'checkinHistory' | 'lastCheckinDates' | 'tenStampsDates' | 'currentStreak' | 'longestStreak' | 'awardedStreakMilestones'
  > = {
    checkinHistory: Array.isArray(userData.checkinHistory) ? userData.checkinHistory : [],
    lastCheckinDates: userData.lastCheckinDates && typeof userData.lastCheckinDates === 'object' ? userData.lastCheckinDates : {},
    tenStampsDates: userData.tenStampsDates && typeof userData.tenStampsDates === 'object' ? userData.tenStampsDates : {},
    currentStreak: storedCurrentStreak,
    longestStreak: storedLongestStreak,
    awardedStreakMilestones: storedAwardedMilestones,
  };

  const streakStats = calculateStreakStats(streakUserSlice, extraDates, referenceTodayStr);
  const currentStreak = streakStats.currentStreak;
  const longestStreak = Math.max(streakStats.longestStreak, storedLongestStreak);

  // 3. Reconcile streak milestones and cumulative bonus HOPS
  const earnedMilestones = STREAK_MILESTONES.filter(
    (m) => longestStreak >= m.days || storedAwardedMilestones.includes(m.days)
  );
  const awardedStreakMilestones = earnedMilestones.map((m) => m.days).sort((a, b) => a - b);
  const computedMilestonesBonus = earnedMilestones.reduce((sum, m) => sum + m.bonusHops, 0);
  const streakBonusPoints = Math.max(storedStreakBonusPoints, computedMilestonesBonus);

  // 4. Other legitimate point sources
  const festivalBonus = (Array.isArray(userData.checkedInFestivals) ? userData.checkedInFestivals.length : 0) * 3;
  const routeBonus = (Array.isArray(userData.completedRoutes) ? userData.completedRoutes.length : 0) * 5;
  const storedReviews = typeof userData.reviewsCount === 'number' ? userData.reviewsCount : 0;
  const reviewBonus = Math.max(storedReviews, reviewsCount);

  const minimumExpectedPoints =
    spotCheckinsCount + streakBonusPoints + festivalBonus + routeBonus + reviewBonus;
  const points = Math.max(storedPoints, minimumExpectedPoints);

  const milestonesDiffer =
    awardedStreakMilestones.length !== storedAwardedMilestones.length ||
    awardedStreakMilestones.some((m, i) => m !== [...storedAwardedMilestones].sort((a, b) => a - b)[i]);

  const hasChanges =
    points !== storedPoints ||
    currentStreak !== storedCurrentStreak ||
    longestStreak !== storedLongestStreak ||
    streakBonusPoints !== storedStreakBonusPoints ||
    milestonesDiffer;

  return {
    points,
    spotCheckinsCount,
    currentStreak,
    longestStreak,
    awardedStreakMilestones,
    streakBonusPoints,
    hasChanges,
  };
}
