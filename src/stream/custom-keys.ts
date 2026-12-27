// 自己的程序 (custom-bots.ts) by the key a seat or a record holds: its place, colour and name. Apart from
// custom-bots.ts because the line-up (lineup.ts) needs this and nothing of the browser: the tests load it.

/**
 * The two places, each a colour far from every one of the list (lineup.ts, humans.ts): olive
 * and a deep teal. Orange was tried first and could not be told from Opus on the field.
 */
export const CUSTOM_SLOTS = [
  { number: 1, color: '#8a9a0b' },
  { number: 2, color: '#00737a' },
] as const;
export const CUSTOM_KEYS = CUSTOM_SLOTS.map(({ number }) => `custom-${number}`);

/** The names of the programs in the places now, by place; custom-bots.ts keeps them up to date. */
export const customNames: (string | null)[] = CUSTOM_SLOTS.map(() => null);

const CUSTOM_KEY = /^custom-([12])(?::(.*))?$/su;
export const isCustom = (key: string) => CUSTOM_KEY.test(key);

/** A program's place, colour and name, from a seat's `custom-<n>` or a record's `custom-<n>:<name>`. */
export function customOf(key: string) {
  const match = CUSTOM_KEY.exec(key);
  if (!match) return null;
  const number = Number(match[1]);
  return {
    number,
    color: CUSTOM_SLOTS[number - 1].color,
    name: match[2] ?? customNames[number - 1] ?? `自己的程序${number}`,
  };
}

/**
 * What a seat's `custom-<n>` is recorded as for the group being started: the name it has now, so a program
 * put in again under another name is a row of its own on the night's boards, as a renamed guest is.
 */
export const customRecordKey = (seatKey: string) => {
  const custom = customOf(seatKey);
  return custom ? `custom-${custom.number}:${custom.name}` : seatKey;
};
