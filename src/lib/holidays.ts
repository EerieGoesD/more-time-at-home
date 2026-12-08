import type { IsoDate } from "./dateUtils";

export interface NagerHoliday {
  date: string;
  localName: string;
  name: string;
  global: boolean;
}

export async function fetchHolidays(year: number, countryCode: string): Promise<IsoDate[]> {
  const url = `https://date.nager.at/api/v3/PublicHolidays/${year}/${countryCode}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Nager API ${res.status}`);
  const data = (await res.json()) as NagerHoliday[];
  // Regional holidays (global: false) only apply to some states or regions.
  return data.filter(h => h.global).map(h => h.date).filter(Boolean);
}
