// ICU reports some zones under legacy IDs (e.g. Asia/Katmandu, Europe/Kiev); the Postgres image's
// tz database does not know those links, so map them to the current names.
const ZONE_ALIASES: Record<string, string> = {
  'Europe/Kiev': 'Europe/Kyiv',
  'Asia/Katmandu': 'Asia/Kathmandu',
  'Asia/Calcutta': 'Asia/Kolkata',
  'Asia/Saigon': 'Asia/Ho_Chi_Minh',
  'Asia/Rangoon': 'Asia/Yangon',
};

export function processTimeZone(): string {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return ZONE_ALIASES[zone] ?? zone;
}
