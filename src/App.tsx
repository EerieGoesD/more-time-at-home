import { useEffect, useMemo, useRef, useState } from "react";
import "./App.css";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { onBackButtonPress } from "@tauri-apps/api/app";
import { save, open } from "@tauri-apps/plugin-dialog";
import { writeTextFile, readTextFile } from "@tauri-apps/plugin-fs";
import {
  isPermissionGranted,
  requestPermission,
  sendNotification,
} from "@tauri-apps/plugin-notification";

import type { IsoDate } from "./lib/dateUtils";
import {
  isoFromYMD,
  parseIso,
  addDays,
  dayOfWeek,
  daysInMonth,
  totalDaysInYear,
  isNaturalWeekend,
  todayIso,
  formatShort,
} from "./lib/dateUtils";
import { COUNTRIES, COUNTRY_NAMES } from "./lib/countries";
import { fetchHolidays } from "./lib/holidays";
import type { PlanState, PlanFile, Constraints } from "./lib/state";
import { makeEmptyConstraints, planToFile, fileToPlan, isWeekend } from "./lib/state";
import { optimizeLeaves, isBridgeDay } from "./lib/optimizer";
import { generateIcs, groupConsecutiveDates } from "./lib/ics";
import { dlog } from "./lib/debug";
import appIcon from "../src-tauri/icons/128x128@2x.png";

const SETTINGS_KEY = "more-time-at-home.settings";
const THEME_KEY = "moretimeathome.theme";
// Android only: the plan as it stands, so it is still there after the phone
// closes the app in the background.
const PLAN_KEY = "more-time-at-home.plan";

const LINKS = {
  eerie: "https://eeriegoesd.com",
  report: "https://support.eeriegoesd.com/report-issue/more-time-at-home",
  discussions: "https://support.eeriegoesd.com/community/more-time-at-home",
  feature: "https://support.eeriegoesd.com/suggest-feature/more-time-at-home",
  coffee: "https://buymeacoffee.com/eeriegoesd",
  nager: "https://date.nager.at",
  privacy: "https://eeriegoesd.com/privacy-policy/more-time-at-home/",
  terms: "https://eeriegoesd.com/terms/more-time-at-home/",
  contact: "mailto:eeriegoesd@gmail.com",
};

const IS_APPLE =
  document.documentElement.classList.contains("mac") || document.documentElement.classList.contains("ios");
const IS_ANDROID = document.documentElement.classList.contains("android");
const IS_IOS = document.documentElement.classList.contains("ios");
const IS_MAC = document.documentElement.classList.contains("mac");
// A phone or tablet: one window, a finger, and the footer's links in Settings.
const IS_TOUCH = IS_ANDROID || IS_IOS;
// What a press is called: a finger taps, a mouse clicks.
const TAP = IS_TOUCH ? "tap" : "click";
const PRESS = IS_TOUCH ? "Tap" : "Press";
const NO_NOTIFICATIONS = IS_ANDROID
  ? "Notifications are off for More Time at Home. Turn them on in your phone's settings, then try again."
  : IS_IOS ? "Notifications are off for More Time at Home. Turn them on in Settings > Notifications, then try again."
  : IS_MAC ? "Notifications are off for More Time at Home. Turn them on in System Settings > Notifications, then try again."
  : "Windows did not allow notifications for this app. Turn them on in Windows Settings, then try again.";

// ── The free trial and purchase: Google Play and AppGallery (Android), the
// App Store (Mac, iPhone and iPad: app-related/apple/free_trial_model.txt) ──
// The AppGallery build (MORETIME_STORE=huawei) sells through HUAWEI IAP
// instead; its plugin sets this before the page runs (licensing.rs, huawei).
const IS_HUAWEI = (window as unknown as { __MT_STORE__?: string }).__MT_STORE__ === "huawei";
// MUST match TRIAL_MS in src-tauri/src/licensing.rs and apple_store.rs (7 days
// in the App Store and AppGallery builds, 15 in the Google Play one).
const TRIAL_DAYS = IS_APPLE || IS_HUAWEI ? 7 : 15;
const DAY_MS = 86400000;
const STORE_NAME = IS_APPLE ? "the App Store" : IS_HUAWEI ? "AppGallery" : "Google Play";
// The same string is defined in licensing.rs; keep the two identical.
const STORE_UNREACHABLE = `Can't connect to ${STORE_NAME}. Check your internet connection and try again.`;
const CANCEL_NOTE = "Purchase canceled.";
const PENDING_NOTE = `Your purchase is waiting for ${STORE_NAME}.`;
const WHAT_STOPS = "planning your leave";
// The App Store pages (paywall_layout.txt): what the app does, and what stops.
const APP_NAME = "More Time at Home";
const APPLE_LINE = "Places your paid leave around public holidays for the most days off.";
const APPLE_AFTER = `Planning and saving stop until you buy ${APP_NAME}.`;
const BENEFITS = [
  "Leave placed around public holidays",
  "Public holidays for 26 countries",
  "Half days and custom holidays",
  "Calendar export with alerts",
];

interface StoreStatus {
  owned: boolean;
  pending: boolean;
  trialStartMs: number;
  nowMs: number;
  storeReady: boolean;
  setup: boolean;
}

interface Lic {
  // This build sells through Google Play.
  store: boolean;
  // The first answer is in, so the start screen never flashes for someone
  // who has bought.
  known: boolean;
  // Play and the trial server both answered just now.
  ready: boolean;
  // Test builds only: Play does not know the product yet.
  setup: boolean;
  owned: boolean;
  pending: boolean;
  trialStartMs: number;
  // How far the trial server's clock is ahead of the phone's.
  clockAhead: number;
  price: string;
  // A development build showing one of the purchase screens on request.
  preview: boolean;
}

const LIC0: Lic = {
  store: (IS_ANDROID || IS_APPLE) && isTauri(), known: false, ready: false, setup: false, owned: false, pending: false,
  trialStartMs: 0, clockAhead: 0, price: "", preview: false,
};

type BuyKind = "start" | "offer" | "paywall";

const isUserCancel = (e: unknown) => /cancel/i.test(String(e ?? ""));
function errText(e: unknown): string {
  return typeof e === "string" ? e : (e as Error)?.message ?? String(e);
}
const trialEnded = (e: unknown) => /free trial has ended/i.test(errText(e));
function friendlyStoreError(e: unknown): string {
  return trialEnded(e) ? errText(e) : STORE_UNREACHABLE;
}

interface AppSettings {
  remindersEnabled: boolean;
  daysBefore: number;
  notifiedStarts: IsoDate[];
  lastIcsExportPath: string | null;
  showUsage: boolean;
}

const DEFAULT_SETTINGS: AppSettings = {
  remindersEnabled: true,
  daysBefore: 7,
  notifiedStarts: [],
  lastIcsExportPath: null,
  // On a phone the usage line starts off; Settings turns it on.
  showUsage: !IS_TOUCH,
};

function loadSettings(): AppSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
  } catch { /* ignore */ }
  return { ...DEFAULT_SETTINGS };
}

function saveSettings(s: AppSettings) {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(s)); } catch { /* ignore */ }
}

// Android: a notification with no long text opens out to an empty box, and
// without a named icon the status bar shows a generic "i". The icon is
// res/drawable/ic_notification.xml.
function sendReminder(body: string) {
  sendNotification(IS_ANDROID
    ? { title: "More Time at Home", body, largeBody: body, icon: "ic_notification" }
    : { title: "More Time at Home", body });
}

function openUrl(url: string) {
  if (isTauri()) invoke("open_url", { url }).catch(e => dlog("ERROR", "links", `open ${url}: ${e}`));
  else window.open(url, "_blank", "noopener");
}

const INITIAL_YEAR = new Date().getFullYear();

// Android, iPhone and iPad: the plan kept from the last time the app was open.
function readSavedPlan(): PlanState | null {
  if (!IS_TOUCH) return null;
  try {
    const raw = localStorage.getItem(PLAN_KEY);
    if (!raw) return null;
    const file = JSON.parse(raw) as PlanFile;
    if (typeof file?.year !== "number" || !file.countryCode || !file.calculateFrom) return null;
    return fileToPlan(file);
  } catch {
    return null;
  }
}
const SAVED_PLAN = readSavedPlan();

function initialState(): PlanState {
  if (SAVED_PLAN) return SAVED_PLAN;
  return {
    year: INITIAL_YEAR,
    countryCode: "US",
    nationalHolidays: new Set(),
    customHolidays: new Set(),
    plannedLeaves: new Set(),
    halfDayLeaves: new Set(),
    weekendOverrides: new Set(),
    paidLeavesAmount: "20",
    calculateFrom: isoFromYMD(INITIAL_YEAR, 1, 1),
    weekStartsMonday: true,
    constraints: makeEmptyConstraints(),
  };
}

const YEARS = (() => {
  const arr: number[] = [];
  for (let y = INITIAL_YEAR - 2; y <= INITIAL_YEAR + 5; y++) arr.push(y);
  // A plan kept from a year outside that range keeps its year in the list.
  if (SAVED_PLAN && !arr.includes(SAVED_PLAN.year)) arr.push(SAVED_PLAN.year);
  return arr.sort((a, b) => a - b);
})();

function countryName(code: string): string {
  return Object.entries(COUNTRIES).find(([, v]) => v === code)?.[0] ?? code;
}

function fmtNum(n: number): string {
  return n % 1 === 0 ? n.toString() : n.toFixed(1);
}

function plural(n: number, one: string, many: string): string {
  return `${fmtNum(n)} ${n === 1 ? one : many}`;
}

function longDate(iso: IsoDate): string {
  const { year, month, day } = parseIso(iso);
  return new Date(Date.UTC(year, month - 1, day)).toLocaleDateString(undefined, {
    timeZone: "UTC", weekday: "long", day: "numeric", month: "long", year: "numeric",
  });
}

function shortMonth(year: number, month: number): string {
  return new Date(Date.UTC(year, month - 1, 1)).toLocaleDateString(undefined, { timeZone: "UTC", month: "long" });
}

function fmtBytes(b: number): string {
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${Math.round(b / 1024)} KB`;
  return `${(b / 1024 / 1024).toFixed(1)} MB`;
}

// ── What a day is, and the choices for it ──
type DayKind = "working" | "weekend" | "leave" | "half" | "public" | "custom";

const KIND_LABEL: Record<DayKind, string> = {
  working: "Working Day",
  weekend: "Weekend",
  leave: "Leave Day",
  half: "Half-Day Leave",
  public: "Public Holiday",
  custom: "Custom Holiday",
};

const KIND_DESC: Record<DayKind, string> = {
  working: "A normal day at work.",
  weekend: "A day off every week.",
  leave: "Uses one of your paid leave days.",
  half: "Uses half of one paid leave day.",
  public: "A day off for everyone in the country.",
  custom: "A day off that is not a public holiday, such as a company day off. Uses no leave.",
};

function dayKind(date: IsoDate, s: PlanState): DayKind {
  if (s.plannedLeaves.has(date)) return s.halfDayLeaves.has(date) ? "half" : "leave";
  if (s.customHolidays.has(date)) return "custom";
  if (s.nationalHolidays.has(date)) return "public";
  if (isNaturalWeekend(date) && !s.weekendOverrides.has(date)) return "weekend";
  return "working";
}

function setDayKind(s: PlanState, date: IsoDate, kind: DayKind): PlanState {
  const ns: PlanState = {
    ...s,
    nationalHolidays: new Set(s.nationalHolidays),
    customHolidays: new Set(s.customHolidays),
    plannedLeaves: new Set(s.plannedLeaves),
    halfDayLeaves: new Set(s.halfDayLeaves),
    weekendOverrides: new Set(s.weekendOverrides),
  };
  ns.nationalHolidays.delete(date);
  ns.customHolidays.delete(date);
  ns.plannedLeaves.delete(date);
  ns.halfDayLeaves.delete(date);
  ns.weekendOverrides.delete(date);
  if (kind === "working" && isNaturalWeekend(date)) ns.weekendOverrides.add(date);
  if (kind === "leave" || kind === "half") ns.plannedLeaves.add(date);
  if (kind === "half") ns.halfDayLeaves.add(date);
  if (kind === "public") ns.nationalHolidays.add(date);
  if (kind === "custom") ns.customHolidays.add(date);
  return ns;
}

// ── Icons (24 viewBox, Apple's shapes: tauri_ui.txt section 7) ──
const I = {
  sun: (
    <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r="4.5" fill="currentColor" />
      <g stroke="currentColor" strokeWidth="2" strokeLinecap="round">
        <path d="M12 2.5v2.6M12 18.9v2.6M2.5 12h2.6M18.9 12h2.6M5.22 5.22l1.84 1.84M16.94 16.94l1.84 1.84M18.78 5.22l-1.84 1.84M7.06 16.94l-1.84 1.84" />
      </g>
    </svg>
  ),
  moon: (
    <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M20.5 14.2A8.6 8.6 0 0 1 9.8 3.5a8.6 8.6 0 1 0 10.7 10.7z" fill="currentColor" />
    </svg>
  ),
  gear: (
    <svg width="21" height="21" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg>
  ),
  close: (
    <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
      <path d="M7 7l10 10M17 7L7 17" />
    </svg>
  ),
  closeSmall: (
    <svg width="12" height="12" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M6 6l12 12M18 6L6 18" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
    </svg>
  ),
  sliders: (
    <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round">
      <path d="M4 7.5h9.5M17.5 7.5H20M4 16.5h2.5M10.5 16.5H20" />
      <circle cx="15.5" cy="7.5" r="2" />
      <circle cx="8.5" cy="16.5" r="2" />
    </svg>
  ),
  chevronDown: (
    <svg width="12" height="12" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
      <path d="M6 9l6 6 6-6" />
    </svg>
  ),
  tick: (
    <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M5 12.6l4.4 4.4L19 7.4" />
    </svg>
  ),
  tickSmall: (
    <svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M5 12.6l4.4 4.4L19 7.4" />
    </svg>
  ),
};

type SheetName = "settings" | "options" | "actions" | "howto" | "day";

export default function App() {
  const [state, setState] = useState<PlanState>(initialState);
  const [settings, setSettingsState] = useState<AppSettings>(loadSettings);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const setSettings = (patch: Partial<AppSettings>) => {
    const next = { ...settingsRef.current, ...patch };
    settingsRef.current = next;
    saveSettings(next);
    setSettingsState(next);
  };

  const [theme, setTheme] = useState<string>(document.documentElement.getAttribute("data-theme") ?? "dark");
  const [themeSwapped, setThemeSwapped] = useState(false);
  const [error, setError] = useState<{ text: string; action?: string; run?: () => void } | null>(null);
  const [snack, setSnack] = useState<{ text: string; action?: string; run?: () => void; id: number } | null>(null);
  const [planning, setPlanning] = useState(false);
  const [leaveError, setLeaveError] = useState("");
  const [justPlanned, setJustPlanned] = useState<Set<IsoDate>>(new Set());
  const [summaryKey, setSummaryKey] = useState(0);
  const [scrolled, setScrolled] = useState(false);

  const [sheet, setSheet] = useState<SheetName | null>(null);
  const [sheetClosing, setSheetClosing] = useState(false);
  const [dayOpen, setDayOpen] = useState<IsoDate | null>(null);
  const [clearOpen, setClearOpen] = useState(false);
  // True from the tap on Clear the Calendar until its question is up, so Back
  // stays the app's own while the sheet hands over to the question.
  const [clearPending, setClearPending] = useState(false);
  const [clearClosing, setClearClosing] = useState(false);

  const [appVersion, setAppVersion] = useState("");
  const [usage, setUsage] = useState<{ cpu: string; ram: string; cache: string }>({ cpu: "", ram: "", cache: "" });
  const [debugOn, setDebugOn] = useState(false);

  // ── Google Play: the free trial and the purchase (Android only) ──
  const [lic, setLicState] = useState<Lic>(LIC0);
  const licRef = useRef(lic);
  const setLic = (patch: Partial<Lic>) => {
    const next = { ...licRef.current, ...patch };
    licRef.current = next;
    setLicState(next);
  };
  const [offerOpen, setOfferOpen] = useState(false);
  // The App Store build's pop-up: a message and OK, on top of Settings.
  const [alertText, setAlertText] = useState("");
  // The buy page opens by itself once per launch, never twice.
  const offerShown = useRef(false);
  const [buyMsg, setBuyMsg] = useState<{ text: string; note: boolean }>({ text: "", note: true });
  const [buyBusy, setBuyBusy] = useState(false);
  // Judged again every minute, so the paywall shows the moment the trial ends.
  const [, setMinute] = useState(0);

  const applyStatus = (s: StoreStatus | null) => {
    // Offline, Rust judges from the answers it kept, so those count too.
    setLic({
      clockAhead: Math.max(0, Number(s?.nowMs || 0) - Date.now()),
      known: true,
      ready: !!s?.storeReady,
      setup: !!s?.setup,
      owned: !!s?.owned,
      pending: !!s?.pending,
      trialStartMs: Number(s?.trialStartMs) || 0,
    });
  };
  const refreshStore = async () => {
    try { applyStatus(await invoke<StoreStatus>("iap_status")); } catch { /* the last answer stands */ }
    try { setLic({ price: (await invoke<string>("iap_price")) || "" }); } catch { /* no price: the pages say "Buy" */ }
  };

  useEffect(() => {
    if (!LIC0.store) return;
    const timers: number[] = [];
    void (async () => {
      let dev = false;
      try { dev = (await invoke<boolean>("dev_build")) === true; } catch { /* a store build */ }
      if (dev) {
        // tauri dev only: localStorage "moretimeathome_dev_license" set to
        // start, trial, expired, owned or setup (":noprice" for no price)
        // shows that screen without Google Play.
        let mode: string | null = null;
        try { mode = localStorage.getItem("moretimeathome_dev_license"); } catch { /* ignore */ }
        if (mode) {
          const [kind, flag] = mode.split(":");
          setLic({
            preview: true,
            known: true,
            ready: kind !== "setup",
            setup: kind === "setup",
            price: flag === "noprice" ? "" : IS_APPLE ? "3,99 €" : "$2.99",
            owned: kind === "owned",
            trialStartMs: kind === "trial" ? Date.now() - 2 * DAY_MS : kind === "expired" ? Date.now() - (TRIAL_DAYS + 1) * DAY_MS : 0,
          });
          return;
        }
      }
      await refreshStore();
      // Until Play has answered, ask again at 2 and 6 seconds.
      for (const wait of [2000, 6000]) {
        timers.push(window.setTimeout(() => {
          if (!licRef.current.ready && !licRef.current.setup) void refreshStore();
        }, wait));
      }
    })();
    // Back at the front: ask again, which also frees a Buy button left
    // waiting by a purchase that is still pending.
    const onVisible = () => {
      if (document.hidden || licRef.current.preview) return;
      setBuyBusy(false);
      void refreshStore();
    };
    document.addEventListener("visibilitychange", onVisible);
    const minute = window.setInterval(() => setMinute(m => m + 1), 60000);
    return () => {
      timers.forEach(t => clearTimeout(t));
      document.removeEventListener("visibilitychange", onVisible);
      clearInterval(minute);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const trialLeftMs = lic.trialStartMs + TRIAL_DAYS * DAY_MS - (Date.now() + lic.clockAhead);
  const unbought = lic.store && lic.known && !lic.owned;
  // The start screen and the paywall cannot be closed, and win over the offer.
  // The App Store build shows them only once the store has answered; while
  // it is silent the app stays open (free_trial_model.txt, fail-open).
  const forced: BuyKind | null = unbought && !lic.setup && (!IS_APPLE || lic.ready)
    ? (lic.trialStartMs === 0 ? "start" : trialLeftMs <= 0 ? "paywall" : null)
    : null;
  const buyScreen: BuyKind | null = !unbought ? null : forced ?? (offerOpen ? "offer" : null);
  const daysLeft = lic.trialStartMs > 0 && !lic.setup && trialLeftMs > 0 ? Math.max(1, Math.ceil(trialLeftMs / DAY_MS)) : 0;

  useEffect(() => {
    // The App Store build never opens it by itself: the trial bar is the way
    // to buy there (free_trial_model.txt).
    if (!IS_APPLE && unbought && !forced && !offerShown.current) {
      offerShown.current = true;
      setBuyMsg({ text: "", note: true });
      setOfferOpen(true);
    }
  }, [unbought, forced]);

  // True when the plan may be worked on now. Planning asks first, so an ended
  // trial shows the purchase page instead.
  const canUse = () => {
    const l = licRef.current;
    if (!l.store || !l.known || l.owned || l.setup) return true;
    if (IS_APPLE && !l.ready) return true;
    return l.trialStartMs > 0 && l.trialStartMs + TRIAL_DAYS * DAY_MS - (Date.now() + l.clockAhead) > 0;
  };

  const startTrial = async () => {
    setBuyBusy(true);
    setBuyMsg({ text: "", note: true });
    // The buy page does not open by itself again in this launch.
    offerShown.current = true;
    try {
      if (licRef.current.preview) setLic({ trialStartMs: Date.now() });
      else {
        await invoke("iap_start_trial");
        await refreshStore();
      }
    } catch (e) {
      setBuyMsg({ text: friendlyStoreError(e), note: false });
    } finally {
      setBuyBusy(false);
    }
  };

  // fromPage: the words go on the purchase page's own line; from Settings
  // they go in the note at the bottom, over everything.
  const buyUnlock = async (fromPage: boolean) => {
    const say = (text: string, note: boolean) => (fromPage ? setBuyMsg({ text, note }) : showSnack(text));
    setBuyBusy(true);
    if (fromPage) setBuyMsg({ text: "", note: true });
    try {
      if (licRef.current.preview) setLic({ owned: true });
      else {
        await invoke("iap_buy");
        await refreshStore();
      }
    } catch (e) {
      if (isUserCancel(e)) say(CANCEL_NOTE, true);
      else say(friendlyStoreError(e), false);
    } finally {
      setBuyBusy(false);
    }
  };

  const restoreUnlock = async (fromPage: boolean) => {
    // The App Store build's Settings has no message line: its answer opens in
    // a pop-up on top of Settings (paywall_layout.txt, section 1).
    const say = (text: string, note: boolean) =>
      (fromPage && !licRef.current.owned ? setBuyMsg({ text, note })
        : IS_APPLE && !fromPage ? setAlertText(text) : showSnack(text));
    try {
      if (!licRef.current.preview) {
        await invoke("iap_restore");
        const s = await invoke<StoreStatus>("iap_status");
        if (!s || !s.storeReady) {
          say(STORE_UNREACHABLE, false);
          return;
        }
        applyStatus(s);
      }
      say(licRef.current.owned ? "Purchase restored." : (IS_APPLE ? "No purchase found for this Apple ID." : IS_HUAWEI ? "No purchase found for this HUAWEI ID." : "No purchase found for this Google account."), true);
    } catch (e) {
      if (isUserCancel(e)) say(CANCEL_NOTE, true);
      else say(friendlyStoreError(e), false);
    }
  };

  // Android, iPhone and iPad: the plan is kept as it changes.
  useEffect(() => {
    if (!IS_TOUCH) return;
    try { localStorage.setItem(PLAN_KEY, JSON.stringify(planToFile(state))); } catch { /* ignore */ }
  }, [state]);

  // ── Start-up ──
  useEffect(() => {
    // A plan kept from last time already holds its holidays and its leave.
    if (!SAVED_PLAN || SAVED_PLAN.nationalHolidays.size === 0) {
      void loadHolidaysFor(state.year, state.countryCode, !!SAVED_PLAN);
    }
    if (isTauri()) {
      invoke<string>("app_version").then(setAppVersion).catch(() => {});
      invoke<boolean>("debug_on").then(setDebugOn).catch(() => {});
      invoke("set_window_theme", { theme }).catch(() => {});
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The usage line: CPU and RAM every 2 s, the data folder's size every 10 s.
  useEffect(() => {
    if (!isTauri() || !settings.showUsage) return;
    let ticks = 0;
    const poll = () => {
      invoke<[string, string]>("usage").then(([cpu, ram]) => setUsage(u => ({ ...u, cpu, ram }))).catch(() => {});
      if (ticks++ % 5 === 0) {
        invoke<number>("cache_size").then(b => setUsage(u => ({ ...u, cache: fmtBytes(b) }))).catch(() => {});
      }
    };
    poll();
    const id = setInterval(poll, 2000);
    return () => clearInterval(id);
  }, [settings.showUsage]);

  // With Debug on, the window says it is alive every 10 s.
  useEffect(() => {
    if (!debugOn) return;
    const id = setInterval(() => {
      dlog("TRACE", "window", `window alive, ${document.visibilityState === "visible" ? "on screen" : "hidden"}`);
    }, 10000);
    return () => clearInterval(id);
  }, [debugOn]);

  // Android: Back closes what is open, topmost first, the way Esc does on a
  // desktop. A listener is registered only while something is open: with one
  // registered Back does nothing else, so with nothing open Back is Android's
  // own and the app goes to the background. The start screen and the paywall
  // have no way out, so Back there leaves the app too.
  const backOpen = clearOpen || clearPending || buyScreen === "offer" || !!sheet;
  const backRun = useRef<() => void>(() => {});
  backRun.current = () => {
    if (clearOpen) closeClear();
    else if (buyScreen === "offer") setOfferOpen(false);
    else if (sheet) closeSheet();
  };
  useEffect(() => {
    if (!IS_ANDROID || !isTauri() || !backOpen) return;
    const listener = onBackButtonPress(() => backRun.current()).catch(() => null);
    return () => { void listener.then(l => l?.unregister()).catch(() => {}); };
  }, [backOpen]);

  // Esc closes the dialog on top, else the sheet.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (clearOpen) closeClear();
      else if (sheet) closeSheet();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  });

  // A note goes away by itself after a few seconds.
  useEffect(() => {
    if (!snack) return;
    const id = setTimeout(() => setSnack(null), snack.action ? 6000 : 3000);
    return () => clearTimeout(id);
  }, [snack]);

  const showSnack = (text: string, action?: string, run?: () => void) =>
    setSnack({ text, action, run, id: Date.now() });

  const openSheet = (name: SheetName) => {
    setSheetClosing(false);
    setSheet(name);
  };
  const closeSheet = () => {
    setSheetClosing(true);
    setTimeout(() => {
      setSheet(null);
      setSheetClosing(false);
      setDayOpen(null);
    }, 190);
  };
  const closeClear = () => {
    setClearClosing(true);
    setTimeout(() => {
      setClearOpen(false);
      setClearClosing(false);
    }, 190);
  };

  const applyTheme = (t: string) => {
    document.documentElement.setAttribute("data-theme", t);
    try { localStorage.setItem(THEME_KEY, t); } catch { /* ignore */ }
    setTheme(t);
    setThemeSwapped(true);
    if (isTauri()) invoke("set_window_theme", { theme: t }).catch(() => {});
  };

  // keepLeave: the start-up fetch for a plan kept from last time, whose leave
  // days stay as they are.
  const loadHolidaysFor = async (year: number, countryCode: string, keepLeave = false) => {
    setError(null);
    try {
      const dates = await fetchHolidays(year, countryCode);
      setState(s => ({
        ...s,
        year,
        countryCode,
        nationalHolidays: new Set(dates),
        plannedLeaves: keepLeave ? s.plannedLeaves : new Set(),
        halfDayLeaves: keepLeave ? s.halfDayLeaves : new Set(),
      }));
      dlog("INFO", "holidays", `${dates.length} public holidays loaded for ${countryCode} ${year}`);
    } catch (e) {
      dlog("ERROR", "holidays", `${countryCode} ${year}: ${(e as Error).message}`);
      setState(s => ({ ...s, year, countryCode }));
      setError({
        text: `Couldn't load the public holidays for ${countryName(countryCode)} ${year}. Check the internet connection, then try again.`,
        action: "Try Again",
        run: () => void loadHolidaysFor(year, countryCode, keepLeave),
      });
    }
  };

  const markPlanChanged = () => {
    if (settingsRef.current.lastIcsExportPath) {
      showSnack("The plan changed since your last calendar export.", "Export Again", () => void onExportIcs());
    }
  };

  const onYearChange = (y: number) => {
    const cur = parseIso(state.calculateFrom);
    setState(s => ({ ...s, year: y, calculateFrom: isoFromYMD(y, cur.month, cur.day) }));
    void loadHolidaysFor(y, state.countryCode);
  };

  const onCountryChange = (name: string) => {
    void loadHolidaysFor(state.year, COUNTRIES[name]);
  };

  const onPickKind = (date: IsoDate, kind: DayKind) => {
    setState(s => setDayKind(s, date, kind));
    dlog("INFO", "calendar", `${date} set to ${KIND_LABEL[kind]}`);
    closeSheet();
    markPlanChanged();
  };

  // Right-click on a leave day is a shortcut for half day; the day's own
  // choices have it as well, so nothing is only on a right-click.
  const onDayRightClick = (date: IsoDate, e: React.MouseEvent) => {
    e.preventDefault();
    if (!state.plannedLeaves.has(date)) return;
    setState(s => setDayKind(s, date, s.halfDayLeaves.has(date) ? "leave" : "half"));
    markPlanChanged();
  };

  const onPlan = async () => {
    if (!canUse()) {
      setMinute(m => m + 1);
      return;
    }
    const amount = parseInt(state.paidLeavesAmount, 10);
    if (Number.isNaN(amount) || amount < 0) {
      setLeaveError("Enter how many paid leave days you have, from 0 up.");
      return;
    }
    setLeaveError("");
    setPlanning(true);
    // Let the button show "Planning" before the work blocks the page.
    await new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)));
    let startDate = state.calculateFrom;
    const sd = parseIso(startDate);
    if (sd.year !== state.year) startDate = isoFromYMD(state.year, sd.month, sd.day);
    const began = performance.now();
    const { plannedLeaves, warning } = optimizeLeaves(state, amount, startDate, state.constraints);
    const ms = Math.round(performance.now() - began);
    dlog("INFO", "plan", `${amount} days from ${startDate}, options ${JSON.stringify(state.constraints)}: ${plannedLeaves.size} placed in ${ms} ms${warning ? `, ${warning}` : ""}`);
    setPlanning(false);
    if (warning) {
      setError({
        text: `${warning}. Turn that limit off in Plan Options, or choose an earlier start date.`,
        action: "Plan Options",
        run: () => { setError(null); openSheet("options"); },
      });
      return;
    }
    setError(null);
    const before = { planned: state.plannedLeaves, half: state.halfDayLeaves };
    setJustPlanned(new Set([...plannedLeaves].filter(d => !state.plannedLeaves.has(d))));
    setState(s => ({ ...s, plannedLeaves, halfDayLeaves: new Set() }));
    setSummaryKey(k => k + 1);
    showSnack(`${plural(plannedLeaves.size, "leave day", "leave days")} placed.`, "Undo", () => {
      setState(s => ({ ...s, plannedLeaves: before.planned, halfDayLeaves: before.half }));
      setSummaryKey(k => k + 1);
    });
    markPlanChanged();
  };

  // On Android a picked file is a content:// address, which only Rust can
  // open; the App Store builds write through Rust too, so nothing is written
  // once the free trial has ended. Windows writes and reads the path itself.
  const viaRust = IS_ANDROID || IS_APPLE;
  const writeText = (path: string, text: string) =>
    (viaRust ? invoke<void>("write_picked", { path, text }) : writeTextFile(path, text));
  const readText = (path: string) =>
    (viaRust ? invoke<string>("read_picked", { path }) : readTextFile(path));

  // Asks where to save, then writes. iPhone and iPad: the save box copies a
  // file the app already has, so the file is written first, in the app's own
  // Documents folder, and taken away again once the box closes
  // (app-related/apple/ios/saving_files.txt). Null when the box was closed.
  const saveFile = async (suggested: string, startAt: string | null, filter: { name: string; extensions: string[] }, text: string): Promise<string | null> => {
    if (IS_IOS) {
      await invoke("stage_export", { name: suggested, text });
      try {
        return (await save({ defaultPath: suggested, filters: [filter] })) ?? null;
      } finally {
        invoke("unstage_export", { name: suggested }).catch(() => {});
      }
    }
    const path = await save({ defaultPath: startAt ?? suggested, filters: [filter] });
    if (!path) return null;
    await writeText(path, text);
    return path;
  };

  const onSave = async () => {
    closeSheet();
    try {
      const path = await saveFile(`HolidayPlan_${state.year}_${state.countryCode}.hplan`, null,
        { name: "Holiday Plan", extensions: ["hplan"] }, JSON.stringify(planToFile(state), null, 2));
      if (!path) return;
      dlog("INFO", "file", `plan saved to ${path}`);
      showSnack("Plan saved.");
    } catch (e) {
      dlog("ERROR", "file", `save: ${errText(e)}`);
      if (trialEnded(e)) return void refreshStore();
      setError({ text: "Couldn't save the plan there. Choose another folder and try again.", action: "Try Again", run: () => void onSave() });
    }
  };

  const onLoad = async () => {
    closeSheet();
    const selected = await open({ multiple: false, filters: [{ name: "Holiday Plan", extensions: ["hplan"] }] });
    if (!selected || Array.isArray(selected)) return;
    try {
      const text = await readText(selected as string);
      const file = JSON.parse(text) as PlanFile;
      setState(fileToPlan(file));
      setSummaryKey(k => k + 1);
      dlog("INFO", "file", `plan opened from ${selected}`);
      showSnack("Plan opened.");
      markPlanChanged();
    } catch (e) {
      dlog("ERROR", "file", `open ${selected}: ${errText(e)}`);
      setError({ text: "That file couldn't be opened as a plan. Choose a .hplan file saved by More Time at Home.", action: "Try Again", run: () => void onLoad() });
    }
  };

  const onExportIcs = async () => {
    closeSheet();
    if (state.plannedLeaves.size === 0) {
      showSnack(`No leave planned yet. ${PRESS} Plan My Leave, or ${TAP} a day to mark it.`);
      return;
    }
    try {
      // Android hands back an address, not a path, so the name starts fresh;
      // so does the iPhone's save box.
      const path = await saveFile(`LeavePlan_${state.year}_${state.countryCode}.ics`,
        IS_TOUCH ? null : settingsRef.current.lastIcsExportPath,
        { name: "Calendar file", extensions: ["ics"] }, generateIcs(state));
      if (!path) return;
      if (!IS_IOS) setSettings({ lastIcsExportPath: path });
      dlog("INFO", "file", `${state.plannedLeaves.size} leave days exported to ${path}`);
      showSnack(`${plural(state.plannedLeaves.size, "leave day", "leave days")} saved to the calendar file.`);
      // An iPhone or iPad cannot hand a file path to another app.
      if (isTauri() && !IS_IOS) invoke("open_file", { path }).catch(e => dlog("WARN", "file", `open ${path}: ${e}`));
    } catch (e) {
      dlog("ERROR", "file", `export: ${errText(e)}`);
      if (trialEnded(e)) return void refreshStore();
      setError({ text: "Couldn't save the calendar file there. Choose another folder and try again.", action: "Try Again", run: () => void onExportIcs() });
    }
  };

  const onPrint = () => {
    closeSheet();
    // Android's and the iPhone's web views have no print box of their own:
    // the system's is opened from Rust, on this same page and its print rules.
    // The Mac asks its web view to print the same way.
    setTimeout(() => {
      if ((IS_ANDROID || IS_APPLE) && isTauri()) invoke("print_page").catch(e => dlog("ERROR", "print", String(e)));
      else window.print();
    }, 250);
  };

  // ── Reminders: a notification before each stretch of leave ──
  useEffect(() => {
    const tick = async () => {
      const s = settingsRef.current;
      if (!isTauri() || !s.remindersEnabled || state.plannedLeaves.size === 0) return;
      const target = addDays(todayIso(), Math.max(0, s.daysBefore));
      const blocks = groupConsecutiveDates([...state.plannedLeaves].sort(), state);
      for (const block of blocks) {
        const start = block[0];
        if (start !== target || s.notifiedStarts.includes(start)) continue;
        try {
          if (!(await isPermissionGranted())) continue;
          const body = block.length === 1
            ? `Planned leave starts in ${plural(s.daysBefore, "day", "days")}: ${formatShort(start)}`
            : `${block.length}-day planned leave starts in ${plural(s.daysBefore, "day", "days")}: ${formatShort(start)}`;
          sendReminder(body);
          setSettings({ notifiedStarts: [...settingsRef.current.notifiedStarts, start] });
          dlog("INFO", "reminders", `reminder sent for ${start}`);
        } catch (e) {
          dlog("ERROR", "reminders", `${start}: ${e}`);
        }
      }
    };
    void tick();
    const id = setInterval(tick, 60 * 60 * 1000);
    return () => clearInterval(id);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state]);

  const askNotifications = async (): Promise<boolean> => {
    if (!isTauri()) return false;
    try {
      return (await isPermissionGranted()) || (await requestPermission()) === "granted";
    } catch {
      return false;
    }
  };

  const onDebugToggle = async (on: boolean) => {
    if (!isTauri()) return;
    await invoke("set_debug", { on }).catch(() => {});
    setDebugOn(on);
    if (on) invoke("show_debug").catch(() => {});
  };

  // ── Figures ──
  const stats = useMemo(() => {
    const total = totalDaysInYear(state.year);
    let off = 0;
    let offWithLeave = 0;
    let plannedInYear = 0;
    let runLen = 0;
    let runHasLeave = false;
    const closeRun = () => {
      if (runHasLeave) offWithLeave += runLen;
      runLen = 0;
      runHasLeave = false;
    };
    for (let m = 1; m <= 12; m++) {
      const dim = daysInMonth(state.year, m);
      for (let d = 1; d <= dim; d++) {
        const iso = isoFromYMD(state.year, m, d);
        const w = isWeekend(iso, state.weekendOverrides);
        const nh = state.nationalHolidays.has(iso);
        const ch = state.customHolidays.has(iso);
        const pl = state.plannedLeaves.has(iso);
        if (w || nh || ch || pl) {
          off++;
          runLen++;
          if (pl) {
            runHasLeave = true;
            plannedInYear++;
          }
        } else {
          closeRun();
        }
      }
    }
    closeRun();
    const working = total - off;
    const halfCount = [...state.halfDayLeaves].filter(d => state.plannedLeaves.has(d)).length;
    const usedLeaves = state.plannedLeaves.size - halfCount * 0.5;
    // Days off in every stretch that holds leave, minus the leave days
    // themselves: the weekends and holidays the leave joins up with.
    const efficiency = usedLeaves > 0 ? (offWithLeave - plannedInYear) / usedLeaves : 0;
    return { off, working, total, usedLeaves, halfCount, efficiency, offWithLeave };
  }, [state]);

  const paid = parseInt(state.paidLeavesAmount, 10);
  const optionsOn = Object.values(state.constraints).some(Boolean);
  const country = countryName(state.countryCode);
  const meta = [
    country,
    String(state.year),
    plural(state.nationalHolidays.size, "public holiday", "public holidays"),
    state.customHolidays.size > 0 ? plural(state.customHolidays.size, "custom holiday", "custom holidays") : "",
  ].filter(Boolean).join(" · ");

  let sumTitle: string;
  let sumSub: string;
  if (stats.usedLeaves > 0) {
    sumTitle = `${plural(stats.usedLeaves, "leave day", "leave days")} give you ${stats.offWithLeave} days off`;
    const left = Number.isNaN(paid) ? null : paid - stats.usedLeaves;
    const leftText = left === null ? "" : left >= 0
      ? `${fmtNum(left)} of ${paid} leave days left`
      : `${fmtNum(-left)} more than your ${paid} leave days`;
    sumSub = [
      `${stats.efficiency.toFixed(2)} extra days per leave day`,
      `${stats.off} days off in ${state.year} (${((stats.off * 100) / stats.total).toFixed(1)}%)`,
      `${stats.working} working days`,
      leftText,
    ].filter(Boolean).join(" · ");
  } else {
    sumTitle = "No leave planned yet";
    sumSub = `${PRESS} Plan My Leave to place your ${Number.isNaN(paid) ? "" : `${paid} `}leave days, or ${TAP} any day to mark it.`;
  }

  const usageLine = [
    appVersion ? `v${appVersion}` : "",
    settings.showUsage && usage.cpu && usage.cpu !== "n/a" ? `CPU: ${usage.cpu}` : "",
    settings.showUsage && usage.ram && usage.ram !== "n/a" ? `RAM: ${usage.ram}` : "",
    settings.showUsage && usage.cache ? `Cache: ${usage.cache}` : "",
  ].filter(Boolean).join(" | ");

  const today = todayIso();

  return (
    <div id="app">
      {IS_APPLE && unbought && !forced && (
        <div className="trial-bar">
          <span className="trial-text">
            {lic.ready && daysLeft > 0
              ? (daysLeft === 1 ? "1 day left in your free trial" : `${daysLeft} days left in your free trial`)
              : `${APP_NAME} is a one-time purchase`}
          </span>
          <button className="btn btn-accent" type="button" disabled={buyBusy} onClick={() => {
            if (lic.ready && daysLeft > 0) void buyUnlock(false);
            else { setBuyMsg({ text: "", note: true }); setOfferOpen(true); }
          }}>
            {lic.ready && daysLeft > 0 ? (lic.price ? `Buy for ${lic.price}` : "Buy") : `Buy ${APP_NAME}`}
          </button>
        </div>
      )}
      <div className="shell">
        <main className="content" onScroll={e => setScrolled((e.target as HTMLElement).scrollTop > 2)}>
          <header className={`header${scrolled ? " scrolled" : ""}`}>
            <div className="header-in">
              <div className="tb-title">
                <h1 className="board-name">More Time at Home</h1>
                <div className="board-meta">{meta}</div>
              </div>
              <div className="tb-view">
                <select className="glass" aria-label="Year" value={state.year} onChange={e => onYearChange(parseInt(e.target.value, 10))}>
                  {YEARS.map(y => <option key={y} value={y}>{y}</option>)}
                </select>
                <select className="glass" aria-label="Country" value={country} onChange={e => onCountryChange(e.target.value)}>
                  {COUNTRY_NAMES.map(n => <option key={n} value={n}>{n}</option>)}
                </select>
              </div>
              <div className="header-actions">
                <div className="tool-group glass">
                  <button
                    key={theme}
                    className={`round-btn${themeSwapped ? " swap" : ""}`}
                    type="button"
                    aria-label="Switch theme"
                    title={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
                    onClick={() => applyTheme(theme === "dark" ? "light" : "dark")}
                  >
                    {theme === "dark" ? I.sun : I.moon}
                  </button>
                  <button className="round-btn" type="button" title="Settings" aria-label="Settings" onClick={() => openSheet("settings")}>
                    {I.gear}
                  </button>
                </div>
              </div>
            </div>
          </header>

          {error && (
            <div className="error-strip" role="alert">
              <span>{error.text}</span>
              {error.action && <button className="btn" type="button" onClick={() => error.run?.()}>{error.action}</button>}
              <button className="error-close" type="button" aria-label="Dismiss" onClick={() => setError(null)}>{I.closeSmall}</button>
            </div>
          )}

          <div className="deck">
            <section className="planner" aria-label="Plan">
              <div className="planner-field">
                <label className="field-label" htmlFor="leaveDays">Paid leave days</label>
                <input
                  id="leaveDays"
                  className="text-in num"
                  type="number"
                  min={0}
                  value={state.paidLeavesAmount}
                  onChange={e => { setLeaveError(""); setState(s => ({ ...s, paidLeavesAmount: e.target.value })); }}
                />
              </div>
              <div className="planner-field grow">
                <label className="field-label" htmlFor="startFrom">Start from</label>
                <input
                  id="startFrom"
                  className="text-in date"
                  type="date"
                  value={state.calculateFrom}
                  onChange={e => setState(s => ({ ...s, calculateFrom: e.target.value }))}
                />
                {leaveError && <div className="field-note">{leaveError}</div>}
              </div>
              <button className="btn opt-btn" type="button" aria-label="Plan options" title="Plan options" onClick={() => openSheet("options")}>
                {I.sliders}<span>Options</span>
                {optionsOn && <span className="opt-dot" />}
              </button>
              <button className="btn btn-accent go-btn" type="button" disabled={planning} onClick={() => void onPlan()}>
                {planning && <span className="spinner" />}
                <span key={planning ? "p" : "i"} className={`lbl${planning ? " swap" : ""}`}>{planning ? "Planning" : "Plan My Leave"}</span>
              </button>
            </section>

            <section className="summary" aria-label="Summary">
              <div className="sum-head">
                <div key={`t${summaryKey}`} className={`sum-title${summaryKey ? " swap" : ""}`}>{sumTitle}</div>
                <div className="sum-sub">{sumSub}</div>
                <button className="btn btn-tint sum-act" type="button" onClick={() => openSheet("actions")}>
                  Plan Actions {I.chevronDown}
                </button>
              </div>
              <div className="legend" aria-label="Key">
                <span className="legend-item"><span className="day leave">8</span>Leave day</span>
                <span className="legend-item"><span className="day leave half">8</span>Half-day leave</span>
                <span className="legend-item"><span className="day public">8</span>Public holiday</span>
                <span className="legend-item"><span className="day custom">8</span>Custom holiday</span>
                <span className="legend-item"><span className="day weekend">8</span>Weekend</span>
                {state.plannedLeaves.size === 0 && <span className="legend-item"><span className="day bridge">8</span>Bridge day: one leave day joins 4 or more days off</span>}
              </div>
            </section>

            <div className="calendar-grid">
              {Array.from({ length: 12 }, (_, i) => i + 1).map(m => (
                <MonthPanel
                  key={`${state.year}-${m}`}
                  index={m - 1}
                  month={m}
                  state={state}
                  today={today}
                  justPlanned={justPlanned}
                  onDay={d => { setDayOpen(d); openSheet("day"); }}
                  onDayRight={onDayRightClick}
                />
              ))}
            </div>
          </div>
        </main>
      </div>

      <div className="float-anchor">
        {snack && (
          <div key={snack.id} className={`snack${snack.action ? "" : " plain"}`} role="status">
            <span>{snack.text}</span>
            {snack.action && <button type="button" onClick={() => { snack.run?.(); setSnack(null); }}>{snack.action}</button>}
          </div>
        )}
      </div>

      <footer className="footer">
        <div className="brand-sub">{usageLine}</div>
        <div className="footer-links">
          <a href="#" className="flink flink-eerie" onClick={e => { e.preventDefault(); openUrl(LINKS.eerie); }}>Made by EERIE</a>
          {/* Android: these three are the Support section of Settings, and
              Support This Project is the row under it. */}
          {!IS_TOUCH && <a href="#" className="flink" onClick={e => { e.preventDefault(); openUrl(LINKS.report); }}>Report Issue</a>}
          {!IS_TOUCH && <a href="#" className="flink" onClick={e => { e.preventDefault(); openUrl(LINKS.discussions); }}>Discussions</a>}
          {!IS_TOUCH && <a href="#" className="flink" onClick={e => { e.preventDefault(); openUrl(LINKS.feature); }}>Feature Request</a>}
          {!IS_APPLE && !IS_ANDROID && (
            <a href="#" className="flink flink-coffee" onClick={e => { e.preventDefault(); openUrl(LINKS.coffee); }}>&#9749; Support This Project</a>
          )}
        </div>
      </footer>

      {sheet && (
        <div className={`overlay${sheetClosing ? " closing" : ""}`} onClick={closeSheet}>
          <div className="sheet" role="dialog" aria-modal="true" onClick={e => e.stopPropagation()}>
            {sheet === "settings" && (
              <SettingsSheet
                state={state}
                setState={setState}
                settings={settings}
                setSettings={setSettings}
                debugOn={debugOn}
                appVersion={appVersion}
                onDebug={v => void onDebugToggle(v)}
                onOpenDebug={() => { if (isTauri()) invoke("show_debug").catch(() => {}); }}
                buyLine={!unbought || IS_APPLE ? null
                  : lic.pending ? PENDING_NOTE
                  : daysLeft > 0 ? (daysLeft === 1 ? "1 day left in your free trial" : `${daysLeft} days left in your free trial`)
                  : "More Time at Home is a one-time purchase"}
                canRestore={lic.store}
                appleRestore={IS_APPLE && lic.store}
                onBuy={() => { closeSheet(); void buyUnlock(false); }}
                onRestore={() => void restoreUnlock(false)}
                onTest={async () => {
                  if (!(await askNotifications())) {
                    showSnack(NO_NOTIFICATIONS);
                    return;
                  }
                  sendReminder("Test reminder: this is how upcoming leave alerts look.");
                }}
                onRemindersOn={async () => {
                  setSettings({ remindersEnabled: true });
                  if (!(await askNotifications())) {
                    showSnack(NO_NOTIFICATIONS);
                  }
                }}
                onHowTo={() => setSheet("howto")}
                onClose={closeSheet}
              />
            )}
            {sheet === "options" && (
              <OptionsSheet
                c={state.constraints}
                set={patch => setState(s => ({ ...s, constraints: { ...s.constraints, ...patch } }))}
                onClose={closeSheet}
              />
            )}
            {sheet === "actions" && (
              <ActionsSheet
                hasLeave={state.plannedLeaves.size > 0}
                onExport={() => void onExportIcs()}
                onPrint={onPrint}
                onSave={() => void onSave()}
                onLoad={() => void onLoad()}
                onClear={() => { setClearPending(true); closeSheet(); setTimeout(() => { setClearOpen(true); setClearPending(false); }, 200); }}
                onClose={closeSheet}
              />
            )}
            {sheet === "howto" && <HowToSheet onClose={closeSheet} />}
            {sheet === "day" && dayOpen && (
              <DaySheet date={dayOpen} state={state} onPick={k => onPickKind(dayOpen, k)} onClose={closeSheet} />
            )}
          </div>
        </div>
      )}

      {clearOpen && (
        <ClearDialog
          closing={clearClosing}
          onClose={closeClear}
          onClear={opts => {
            setState(s => ({
              ...s,
              weekendOverrides: opts.weekends ? new Set() : s.weekendOverrides,
              nationalHolidays: opts.national ? new Set() : s.nationalHolidays,
              customHolidays: opts.custom ? new Set() : s.customHolidays,
              plannedLeaves: opts.planned ? new Set() : s.plannedLeaves,
              halfDayLeaves: opts.planned ? new Set() : s.halfDayLeaves,
            }));
            setSummaryKey(k => k + 1);
            dlog("INFO", "calendar", `cleared ${JSON.stringify(opts)}`);
            closeClear();
            markPlanChanged();
          }}
        />
      )}

      {alertText && <AlertDialog text={alertText} onClose={() => setAlertText("")} />}

      {buyScreen && IS_APPLE && (
        <AppleBuyPage
          kind={buyScreen}
          price={lic.price}
          msg={buyMsg}
          busy={buyBusy}
          onMain={() => void (buyScreen === "start" ? startTrial() : buyUnlock(true))}
          onRestore={() => void restoreUnlock(true)}
          onClose={() => setOfferOpen(false)}
        />
      )}
      {buyScreen && !IS_APPLE && (
        <BuyPage
          kind={buyScreen}
          price={lic.price}
          daysLeft={daysLeft}
          pending={lic.pending}
          msg={buyMsg}
          busy={buyBusy}
          onMain={() => void (buyScreen === "start" ? startTrial() : buyUnlock(true))}
          onRestore={() => void restoreUnlock(true)}
          onClose={() => setOfferOpen(false)}
        />
      )}
    </div>
  );
}

// ── The purchase pages (Android): start, the offer once per launch, paywall ──
function BuyPage({ kind, price, daysLeft, pending, msg, busy, onMain, onRestore, onClose }: {
  kind: BuyKind;
  price: string;
  daysLeft: number;
  pending: boolean;
  msg: { text: string; note: boolean };
  busy: boolean;
  onMain: () => void;
  onRestore: () => void;
  onClose: () => void;
}) {
  const title = kind === "start" ? `Try More Time at Home free for ${TRIAL_DAYS} days`
    : kind === "paywall" ? "Your free trial has ended"
    : daysLeft > 0 ? (daysLeft === 1 ? "1 day left in your free trial" : `${daysLeft} days left in your free trial`)
    : "Buy More Time at Home";
  const line = kind === "start" ? "Every feature included. No account, no card, no ads."
    : kind === "paywall" ? `Unlock More Time at Home to keep ${WHAT_STOPS}. Your plan is right where you left it.`
    : `Unlock it now and keep ${WHAT_STOPS} for good.`;
  const mainLabel = kind === "start" ? "Start Free Trial" : price ? `Unlock for ${price}` : "Buy More Time at Home";
  const small = kind === "start" ? "Nothing is charged automatically." : `One payment through ${STORE_NAME}. No subscription.`;
  const shown = msg.text || (pending && kind !== "start" ? PENDING_NOTE : "");
  return (
    <div className="buy-page" role="dialog" aria-modal="true" aria-label={title}>
      <div className={`buy-page-top${kind === "offer" ? " with-close" : ""}`}>
        {kind === "offer" && (
          <button className="buy-page-close" type="button" aria-label="Not Now" onClick={onClose}>{I.close}</button>
        )}
      </div>
      <div className="buy-page-scroll">
        <div className="buy-page-col">
          <img className="buy-page-icon" src={appIcon} alt="" />
          <h2 className="buy-page-title">{title}</h2>
          <p className="buy-page-line">{line}</p>
          <ul className="buy-page-benefits">
            {BENEFITS.map(b => (
              <li key={b}><span className="buy-page-tick">{I.tickSmall}</span>{b}</li>
            ))}
          </ul>
          {kind === "start" ? (
            <ol className="buy-page-steps">
              <li><strong>Today</strong><span>Every feature, free.</span></li>
              <li><strong>{`Day ${TRIAL_DAYS}`}</strong><span>The free trial ends. Nothing is charged.</span></li>
              <li><strong>After that</strong><span>{`${price ? `${price} once` : "One payment"} to keep ${WHAT_STOPS}. Not a subscription.`}</span></li>
            </ol>
          ) : price ? (
            <div className="buy-plan">
              <div className="buy-plan-words">
                <span className="buy-plan-name">Lifetime</span>
                <span className="buy-plan-note">Pay once. Yours for good.</span>
              </div>
              <strong className="buy-plan-price">{price}</strong>
            </div>
          ) : null}
        </div>
      </div>
      <div className="buy-page-bottom">
        <div className="buy-page-col">
          <p className={`buy-page-msg${msg.text && !msg.note ? "" : " note"}`} aria-live="polite">{shown}</p>
          <button className="buy-page-main" type="button" disabled={busy} onClick={onMain}>{mainLabel}</button>
          <p className="buy-page-small">{small}</p>
          <button className="buy-page-restore" type="button" onClick={onRestore}>Restore Purchases</button>
        </div>
      </div>
    </div>
  );
}

// ── The App Store purchase pages: start, paywall and the offer
// (app-related/apple/paywall_layout.txt). The price comes first and biggest;
// one column on iPhone and iPad, two side by side in a Mac window. ──
function AppleBuyPage({ kind, price, msg, busy, onMain, onRestore, onClose }: {
  kind: BuyKind;
  price: string;
  msg: { text: string; note: boolean };
  busy: boolean;
  onMain: () => void;
  onRestore: () => void;
  onClose: () => void;
}) {
  // Esc closes the offer only; the start page and the paywall ignore it.
  useEffect(() => {
    if (kind !== "offer") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onClose(); }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [kind, onClose]);
  const title = kind === "start" ? APP_NAME : kind === "paywall" ? "Your free trial has ended" : `Buy ${APP_NAME}`;
  const once = price ? "" : " You pay once.";
  const line = kind === "start" ? `${APPLE_LINE}${once}` : `Buy ${APP_NAME} to keep ${WHAT_STOPS}.${once}`;
  const mainLabel = kind === "start" ? "Start Free Trial" : price ? `Buy for ${price}` : `Buy ${APP_NAME}`;
  const left = (
    <>
      <img className="buy-page-icon" src={appIcon} alt="" />
      <h2 className="buy-page-title">{title}</h2>
      <p className="buy-page-line">{line}</p>
    </>
  );
  const benefits = (
    <ul className="buy-page-benefits">
      {BENEFITS.map(b => (
        <li key={b}><span className="buy-page-tick">{I.tickSmall}</span>{b}</li>
      ))}
    </ul>
  );
  const priceBox = price ? (
    <div className="buy-page-price">
      <span className="buy-page-plan">Lifetime</span>
      <strong>{price}</strong>
      <span className="buy-page-paid">Paid once. Not a subscription.</span>
    </div>
  ) : null;
  const steps = kind === "start" ? (
    <ol className="buy-page-steps">
      <li><strong>Today</strong><span>{`Every feature, free for ${TRIAL_DAYS} days.`}</span></li>
      <li><strong>{`Day ${TRIAL_DAYS}`}</strong><span>The free trial ends. Nothing is charged.</span></li>
      <li><strong>After that</strong><span>{APPLE_AFTER}</span></li>
    </ol>
  ) : null;
  const msgLine = <p className={`buy-page-msg${msg.text && !msg.note ? "" : " note"}`} aria-live="polite">{msg.text}</p>;
  const action = (
    <>
      <button className="buy-page-main" type="button" disabled={busy} onClick={onMain}>{mainLabel}</button>
      {kind === "start" && <p className="buy-page-small">Nothing is charged automatically.</p>}
      <button className="buy-page-restore" type="button" disabled={busy} onClick={onRestore}>Restore Purchases</button>
    </>
  );
  const close = kind === "offer"
    ? <button className="buy-page-close" type="button" aria-label="Not Now" onClick={onClose}>{I.close}</button>
    : null;

  if (IS_MAC) {
    return (
      <div className="buy-page apple mac" role="dialog" aria-modal="true" aria-label={title}>
        {close}
        <div className="buy-mac">
          <div className="buy-mac-left">{left}{benefits}</div>
          <div className="buy-mac-right">{priceBox}{steps}{action}{msgLine}</div>
        </div>
      </div>
    );
  }
  return (
    <div className="buy-page apple" role="dialog" aria-modal="true" aria-label={title}>
      <div className={`buy-page-top${close ? " with-close" : ""}`}>{close}</div>
      <div className="buy-page-scroll">
        <div className="buy-page-col">
          {left}
          {priceBox}
          {steps}
          {benefits}
        </div>
      </div>
      <div className="buy-page-bottom">
        <div className="buy-page-col">
          {msgLine}
          {action}
        </div>
      </div>
    </div>
  );
}

// A message and OK, on top of Settings: the App Store build's answer to
// Restore Purchases there. OK or Esc closes it.
function AlertDialog({ text, onClose }: { text: string; onClose: () => void }) {
  const okRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    okRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onClose(); }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);
  return (
    <div className="overlay dialog-overlay" onClick={onClose}>
      <div className="sheet dialog" role="alertdialog" aria-modal="true" onClick={e => e.stopPropagation()}>
        <p className="alert-text">{text}</p>
        <div className="sheet-actions">
          <span className="spacer" />
          <button ref={okRef} className="btn btn-accent" type="button" onClick={onClose}>OK</button>
        </div>
      </div>
    </div>
  );
}

// ── Calendar ──
function MonthPanel({
  index, month, state, today, justPlanned, onDay, onDayRight,
}: {
  index: number;
  month: number;
  state: PlanState;
  today: IsoDate;
  justPlanned: Set<IsoDate>;
  onDay: (d: IsoDate) => void;
  onDayRight: (d: IsoDate, e: React.MouseEvent) => void;
}) {
  const dayNames = state.weekStartsMonday
    ? ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]
    : ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const first = isoFromYMD(state.year, month, 1);
  const dim = daysInMonth(state.year, month);
  const startCol = state.weekStartsMonday ? (dayOfWeek(first) + 6) % 7 : dayOfWeek(first);
  const totalCells = Math.ceil((startCol + dim) / 7) * 7;
  const cells: (IsoDate | null)[] = [];
  let day = 1;
  for (let i = 0; i < totalCells; i++) {
    if (i < startCol || day > dim) cells.push(null);
    else { cells.push(isoFromYMD(state.year, month, day)); day++; }
  }
  const showBridges = state.plannedLeaves.size === 0;

  return (
    <div className="month" style={{ ["--i" as string]: index }}>
      <div className="month-name">{shortMonth(state.year, month)}</div>
      <div className="dow-row">
        {dayNames.map(n => <div key={n} className="dow">{n}</div>)}
      </div>
      <div className="day-grid">
        {cells.map((iso, i) => {
          if (iso === null) return <div key={i} className="day empty" />;
          const kind = dayKind(iso, state);
          let cls = "day";
          if (kind === "leave") cls += " leave";
          else if (kind === "half") cls += " leave half";
          else if (kind === "custom") cls += " custom";
          else if (kind === "public") cls += " public";
          else if (kind === "weekend") cls += " weekend";
          else if (showBridges && isBridgeDay(iso, state)) cls += " bridge";
          if (justPlanned.has(iso)) cls += " just";
          if (iso === today) cls += " today";
          const { day: dn } = parseIso(iso);
          const bridge = cls.includes("bridge");
          return (
            <button
              key={iso}
              type="button"
              className={cls}
              title={`${longDate(iso)}: ${bridge ? "Bridge day" : KIND_LABEL[kind]}`}
              aria-label={`${longDate(iso)}, ${bridge ? "bridge day" : KIND_LABEL[kind]}`}
              onClick={() => onDay(iso)}
              onContextMenu={e => onDayRight(iso, e)}
            >
              {kind === "half" ? `${dn}½` : dn}
            </button>
          );
        })}
      </div>
    </div>
  );
}

// ── Sheets ──
function SheetHead({ title, kind, onClose }: { title: string; kind?: string; onClose: () => void }) {
  return (
    <div className="sheet-head">
      <div className="sheet-head-text">
        <div className="sheet-title">{title}</div>
        {kind && <div className="sheet-kind">{kind}</div>}
      </div>
      <button className="sheet-close" type="button" aria-label="Close" onClick={onClose}>{I.close}</button>
    </div>
  );
}

function DaySheet({ date, state, onPick, onClose }: {
  date: IsoDate;
  state: PlanState;
  onPick: (k: DayKind) => void;
  onClose: () => void;
}) {
  const current = dayKind(date, state);
  const kinds: DayKind[] = isNaturalWeekend(date)
    ? ["weekend", "working", "leave", "half", "public", "custom"]
    : ["working", "leave", "half", "public", "custom"];
  const bridge = state.plannedLeaves.size === 0 && current === "working" && isBridgeDay(date, state);
  return (
    <>
      <SheetHead
        title={longDate(date)}
        kind={bridge ? "A bridge day: one leave day here joins 4 or more days off." : `Now a ${KIND_LABEL[current].toLowerCase()}.`}
        onClose={onClose}
      />
      <div className="group">
        {kinds.map(k => (
          <button key={k} type="button" className="row" onClick={() => onPick(k)} aria-pressed={k === current}>
            <span className={`day swatch${k === "leave" ? " leave" : k === "half" ? " leave half" : k === "working" ? "" : ` ${k}`}`}>
              {parseIso(date).day}{k === "half" ? "½" : ""}
            </span>
            <span className="row-text" style={{ flex: 1 }}>
              <span className="row-label">{KIND_LABEL[k]}</span>
              <span className="row-desc">{KIND_DESC[k]}</span>
            </span>
            {k === current && <span className="row-tick">{I.tick}</span>}
          </button>
        ))}
      </div>
    </>
  );
}

function SwitchRow({ label, desc, checked, onChange }: {
  label: string;
  desc?: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <label className="row">
      <span className="row-text">
        <span className="row-label">{label}</span>
        {desc && <span className="row-desc">{desc}</span>}
      </span>
      <input className="switch" type="checkbox" role="switch" checked={checked} onChange={e => onChange(e.target.checked)} />
    </label>
  );
}

function OptionsSheet({ c, set, onClose }: {
  c: Constraints;
  set: (patch: Partial<Constraints>) => void;
  onClose: () => void;
}) {
  return (
    <>
      <SheetHead title="Plan Options" kind="Limits Plan My Leave keeps to. Changes apply the next time you plan." onClose={onClose} />
      <div className="group-title">Days off in a row</div>
      <div className="group-note">Counts weekends and holidays as well as leave days.</div>
      <div className="group">
        <SwitchRow label="Min 5" checked={c.minDaysOff5} onChange={v => set({ minDaysOff5: v, minDaysOff10: v ? c.minDaysOff10 : false })} />
        <SwitchRow label="Min 10" checked={c.minDaysOff10} onChange={v => set({ minDaysOff10: v, minDaysOff5: v || c.minDaysOff5 })} />
        <SwitchRow label="Max 5" checked={c.maxDaysOff5} onChange={v => set({ maxDaysOff5: v, maxDaysOff10: v ? false : c.maxDaysOff10, maxDaysOff14: v ? false : c.maxDaysOff14 })} />
        <SwitchRow label="Max 10" checked={c.maxDaysOff10} onChange={v => set({ maxDaysOff10: v, maxDaysOff5: v ? false : c.maxDaysOff5, maxDaysOff14: v ? false : c.maxDaysOff14 })} />
        <SwitchRow label="Max 14" checked={c.maxDaysOff14} onChange={v => set({ maxDaysOff14: v, maxDaysOff5: v ? false : c.maxDaysOff5, maxDaysOff10: v ? false : c.maxDaysOff10 })} />
      </div>
      <div className="group-title">Paid leave in a row</div>
      <div className="group-note">Counts only leave days, not weekends or holidays.</div>
      <div className="group">
        <SwitchRow label="Min 5" checked={c.minPaid5} onChange={v => set({ minPaid5: v, minPaid10: v ? c.minPaid10 : false })} />
        <SwitchRow label="Min 10" checked={c.minPaid10} onChange={v => set({ minPaid10: v, minPaid5: v || c.minPaid5 })} />
        <SwitchRow label="Max 5" checked={c.maxPaid5} onChange={v => set({ maxPaid5: v, maxPaid10: v ? false : c.maxPaid10 })} />
        <SwitchRow label="Max 10" checked={c.maxPaid10} onChange={v => set({ maxPaid10: v, maxPaid5: v ? false : c.maxPaid5 })} />
      </div>
    </>
  );
}

function ActionsSheet({ hasLeave, onExport, onPrint, onSave, onLoad, onClear, onClose }: {
  hasLeave: boolean;
  onExport: () => void;
  onPrint: () => void;
  onSave: () => void;
  onLoad: () => void;
  onClear: () => void;
  onClose: () => void;
}) {
  return (
    <>
      <SheetHead title="Plan Actions" onClose={onClose} />
      <div className="group">
        <button type="button" className="row" onClick={onExport}>
          <span className="row-text">
            <span className="row-label">Export to Calendar</span>
            <span className="row-desc">
              {hasLeave
                ? "Saves an .ics file with each stretch of leave as one event, with an alert 7 days before" + (IS_IOS ? "." : ", and opens it.")
                : "No leave planned yet."}
            </span>
          </span>
          <span className="row-chev" />
        </button>
        <button type="button" className="row" onClick={onPrint}>
          <span className="row-text">
            <span className="row-label">Print or Save as PDF</span>
            <span className="row-desc">The year's calendar on one page.</span>
          </span>
          <span className="row-chev" />
        </button>
      </div>
      <div className="group">
        <button type="button" className="row" onClick={onSave}>
          <span className="row-text">
            <span className="row-label">Save Plan</span>
            <span className="row-desc">Keeps this year, country and every marked day in a .hplan file.</span>
          </span>
          <span className="row-chev" />
        </button>
        <button type="button" className="row" onClick={onLoad}>
          <span className="row-text">
            <span className="row-label">Open Plan</span>
            <span className="row-desc">Replaces the calendar with a saved .hplan file.</span>
          </span>
          <span className="row-chev" />
        </button>
      </div>
      <div className="group">
        <button type="button" className="row danger" onClick={onClear}>
          <span className="row-text">
            <span className="row-label">Clear the Calendar</span>
            <span className="row-desc">Choose what to take off before anything goes.</span>
          </span>
          <span className="row-chev" />
        </button>
      </div>
    </>
  );
}

function SettingsSheet(p: {
  state: PlanState;
  setState: React.Dispatch<React.SetStateAction<PlanState>>;
  settings: AppSettings;
  setSettings: (patch: Partial<AppSettings>) => void;
  debugOn: boolean;
  appVersion: string;
  // Android: the purchase card's line until the app is bought, else null.
  buyLine: string | null;
  canRestore: boolean;
  // The App Store build: Restore Purchases in the footer, left of Done.
  appleRestore: boolean;
  onBuy: () => void;
  onRestore: () => void;
  onDebug: (v: boolean) => void;
  onOpenDebug: () => void;
  onTest: () => void;
  onRemindersOn: () => void;
  onHowTo: () => void;
  onClose: () => void;
}) {
  const [days, setDays] = useState(String(p.settings.daysBefore));
  return (
    <>
      <SheetHead title="Settings" onClose={p.onClose} />

      {p.buyLine && (
        <div className="settings-buy">
          <div className="settings-buy-top">
            <img className="settings-buy-mark" src={appIcon} alt="" />
            <div style={{ minWidth: 0 }}>
              <div className="settings-buy-title">More Time at Home</div>
              <div className="settings-buy-text">{p.buyLine}</div>
            </div>
          </div>
          <button className="settings-buy-btn" type="button" onClick={p.onBuy}>Buy More Time at Home</button>
        </div>
      )}

      <div className="group-title">Calendar</div>
      <div className="group">
        <label className="row">
          <span className="row-text"><span className="row-label">Week starts on</span></span>
          <select
            value={p.state.weekStartsMonday ? "mon" : "sun"}
            onChange={e => p.setState(s => ({ ...s, weekStartsMonday: e.target.value === "mon" }))}
          >
            <option value="mon">Monday</option>
            <option value="sun">Sunday</option>
          </select>
        </label>
      </div>

      <div className="group-title">Reminders</div>
      <div className="group">
        <SwitchRow
          label="Leave reminders"
          desc="A notification before each stretch of leave starts, while the app is open. Exported calendar events carry their own alert."
          checked={p.settings.remindersEnabled}
          onChange={v => (v ? p.onRemindersOn() : p.setSettings({ remindersEnabled: false }))}
        />
        <label className="row">
          <span className="row-text"><span className="row-label">Days before</span></span>
          <input
            className="text-in num"
            type="number"
            min={0}
            max={365}
            value={days}
            onChange={e => {
              setDays(e.target.value);
              const d = parseInt(e.target.value, 10);
              if (!Number.isNaN(d) && d >= 0 && d <= 365) p.setSettings({ daysBefore: d });
            }}
          />
        </label>
        <button type="button" className="row" onClick={p.onTest}>
          <span className="row-text"><span className="row-label">Send a Test Reminder</span></span>
          <span className="row-chev" />
        </button>
      </div>

      <div className="group-title">App</div>
      <div className="group">
        <SwitchRow
          label="Show app usage"
          desc={`How much this app is using, shown at the bottom of the ${IS_TOUCH ? "screen" : "window"}.`}
          checked={p.settings.showUsage}
          onChange={v => p.setSettings({ showUsage: v })}
        />
        {/* The Debug report opens in a window of its own, which a phone does not have. */}
        {!IS_TOUCH && <label className="row">
          <span className="row-text">
            <span className="row-label">Debug</span>
            {p.debugOn && (
              <span className="row-warn debug-group-in">
                Only for troubleshooting. Leaving this on uses processor time and disk space. May cause slow performance over time.
              </span>
            )}
          </span>
          {p.debugOn && (
            <a href="#" className="accent-link" onClick={e => { e.preventDefault(); p.onOpenDebug(); }}>Open</a>
          )}
          <input className="tick" type="checkbox" checked={p.debugOn} onChange={e => p.onDebug(e.target.checked)} />
        </label>}
        <button type="button" className="row" onClick={p.onHowTo}>
          <span className="row-text"><span className="row-label">How to Use</span></span>
          <span className="row-chev" />
        </button>
      </div>

      <div className="group-title">About</div>
      <div className="group">
        <div className="row">
          <span className="row-text"><span className="row-label">More Time at Home</span></span>
          <span className="row-value">{p.appVersion ? `v${p.appVersion}` : ""}</span>
        </div>
        <button type="button" className="row" onClick={() => openUrl(LINKS.nager)}>
          <span className="row-text">
            <span className="row-label">Public holidays from Nager.Date</span>
            <span className="row-desc">Only holidays for the whole country are used, not regional ones.</span>
          </span>
          <span className="arrow-out" />
        </button>
      </div>

      {IS_ANDROID && p.canRestore && (
        <>
          <div className="group-title">Purchase</div>
          <div className="group">
            <button type="button" className="row" onClick={p.onRestore}>
              <span className="row-text"><span className="row-label">Restore Purchases</span></span>
            </button>
          </div>
        </>
      )}

      {IS_TOUCH && (
        <>
          <div className="group-title">Support</div>
          <div className="group">
            <button type="button" className="row" onClick={() => openUrl(LINKS.report)}>
              <span className="row-text"><span className="row-label">Report Issue</span></span>
              <span className="arrow-out" />
            </button>
            <button type="button" className="row" onClick={() => openUrl(LINKS.discussions)}>
              <span className="row-text"><span className="row-label">Discussions</span></span>
              <span className="arrow-out" />
            </button>
            <button type="button" className="row" onClick={() => openUrl(LINKS.feature)}>
              <span className="row-text"><span className="row-label">Feature Request</span></span>
              <span className="arrow-out" />
            </button>
            {/* AppGallery review asks for a contact address, the privacy
                policy and the terms of use inside the app. */}
            {IS_HUAWEI && (
              <>
                <button type="button" className="row" onClick={() => openUrl(LINKS.contact)}>
                  <span className="row-text">
                    <span className="row-label">Contact Support</span>
                    <span className="row-desc">eeriegoesd@gmail.com</span>
                  </span>
                  <span className="arrow-out" />
                </button>
                <button type="button" className="row" onClick={() => openUrl(LINKS.privacy)}>
                  <span className="row-text"><span className="row-label">Privacy Policy</span></span>
                  <span className="arrow-out" />
                </button>
                <button type="button" className="row" onClick={() => openUrl(LINKS.terms)}>
                  <span className="row-text"><span className="row-label">Terms of Use</span></span>
                  <span className="arrow-out" />
                </button>
              </>
            )}
          </div>
          {/* No outside payment link in an App Store build (Guideline 3.1.1). */}
          {IS_ANDROID && (
            <div className="group">
              <button type="button" className="row coffee-row" onClick={() => openUrl(LINKS.coffee)}>
                <span className="row-text"><span className="row-label">Support This Project</span></span>
                <span className="arrow-out" />
              </button>
            </div>
          )}
        </>
      )}

      {p.appleRestore && (
        <div className="sheet-actions with-restore">
          <button className="btn" type="button" onClick={p.onRestore}>Restore Purchases</button>
          <span className="spacer" />
          <button className="btn btn-accent" type="button" onClick={p.onClose}>Done</button>
        </div>
      )}
    </>
  );
}

function HowToSheet({ onClose }: { onClose: () => void }) {
  return (
    <>
      <SheetHead title="How to Use" onClose={onClose} />
      <div className="sheet-text">
        <h3>Plan your leave</h3>
        <p>Pick the year and country at the top; their public holidays load by themselves. Enter how many paid leave days you have and the day to start from, then {PRESS.toLowerCase()} Plan My Leave. It places each leave day where it joins the most weekends and holidays into days off, spread across the year.</p>
        <h3>Change any day</h3>
        <p>{IS_TOUCH ? "Tap" : "Click"} a day to choose what it is: a working day, a leave day, a half-day leave, a public holiday or a custom holiday (a day off that is not a public holiday, such as a company day off).{IS_TOUCH ? "" : " Right-clicking a leave day switches it between a full and a half day."}</p>
        <h3>Plan options</h3>
        <p>Options sets limits on each stretch: how many days off in a row, and how many leave days in a row.</p>
        <h3>Keep and share the plan</h3>
        <p>Plan Actions exports the plan to your calendar, prints it or saves it as a PDF, and saves or opens a plan file.</p>
        <h3>Reminders</h3>
        <p>While the app is open it can send a notification before each stretch of leave. Exported calendar events carry their own alert 7 days before.</p>
      </div>
    </>
  );
}

function ClearDialog({ closing, onClose, onClear }: {
  closing: boolean;
  onClose: () => void;
  onClear: (opts: { weekends: boolean; national: boolean; custom: boolean; planned: boolean }) => void;
}) {
  const [planned, setPlanned] = useState(true);
  const [custom, setCustom] = useState(true);
  const [national, setNational] = useState(false);
  const [weekends, setWeekends] = useState(false);
  const cancelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => { cancelRef.current?.focus(); }, []);
  const none = !planned && !custom && !national && !weekends;
  const Tick = ({ label, desc, checked, set }: { label: string; desc: string; checked: boolean; set: (v: boolean) => void }) => (
    <label className="row">
      <span className="row-text"><span className="row-label">{label}</span><span className="row-desc">{desc}</span></span>
      <input className="tick" type="checkbox" checked={checked} onChange={e => set(e.target.checked)} />
    </label>
  );
  return (
    <div className={`overlay dialog-overlay${closing ? " closing" : ""}`} onClick={onClose}>
      <div className="sheet dialog" role="alertdialog" aria-modal="true" onClick={e => e.stopPropagation()}>
        <div className="sheet-title">Clear the calendar?</div>
        <div className="sheet-text">What is ticked comes off the calendar and cannot be brought back.</div>
        <div className="group">
          <Tick label="Leave days" desc="Full and half days." checked={planned} set={setPlanned} />
          <Tick label="Custom holidays" desc="Days off you added." checked={custom} set={setCustom} />
          <Tick label="Public holidays" desc="Come back when you pick the country again." checked={national} set={setNational} />
          <Tick label="Working weekends" desc="Weekend days marked as working days." checked={weekends} set={setWeekends} />
        </div>
        <div className="sheet-actions">
          <span className="spacer" />
          <button ref={cancelRef} className="btn" type="button" onClick={onClose}>Cancel</button>
          <button className="btn btn-danger" type="button" disabled={none} onClick={() => onClear({ weekends, national, custom, planned })}>Clear Ticked</button>
        </div>
      </div>
    </div>
  );
}
