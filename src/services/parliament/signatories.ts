/** @fileoverview Match the signatories both chambers publish for one Camera bill phase. */

import { uniqueRecords } from './bill-query.js';
import type { BillPhase } from './bill-schema.js';

type Signatory = NonNullable<BillPhase['signatories']>[number];

/** The government a Senate label names after a minister: `<office> <name> (Gov. Meloni-I)`. */
const governmentSuffix = /\(Gov\.[^()]*\)$/u;

/** Words of a name without case, accents, or apostrophes, which each publisher writes its own way. */
function nameWords(name: string): string[] {
  // Marks go before decomposition too: NFD sorts a long run of them in quadratic time.
  return (
    name
      .replace(/\p{M}/gu, '')
      .normalize('NFD')
      .replace(/[\p{M}'’‘`´]/gu, '')
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  );
}

const wordsKey = (words: readonly string[]) => words.toSorted().join(' ');

/** Compare names in either word order: `IANNONE Antonio` and `Antonio Iannone` share a key. */
export const nameKey = (name: string) => wordsKey(nameWords(name));

/** Test Camera names against one Senate name, which may carry an office or the title `On.`. */
function senateNameMatcher({ name, member_id }: Signatory) {
  if (!member_id && governmentSuffix.test(name)) {
    const label = nameWords(name.replace(governmentSuffix, ''));
    return (words: readonly string[], key: string) =>
      words.length > 1 && wordsKey(label.slice(-words.length)) === key;
  }
  const own = nameKey(member_id ? name : name.replace(/^On\.\s/u, ''));
  return (_words: readonly string[], key: string) => key === own;
}

/** A linked senator stands as published; otherwise Camera's fields win and an office is kept. */
function mergeSignatory(indexed: Signatory, local: Signatory): Signatory {
  if (indexed.member_id) return indexed;
  return {
    ...indexed,
    ...local,
    ...(governmentSuffix.test(indexed.name) && { name: indexed.name }),
  };
}

/**
 * List each signatory of a Camera phase once. Neither publisher's list is complete, so a Senate
 * and a Camera record merge only when their names match one to one, and every other record stays.
 * Two records with a member ID each stay apart: a shared name does not establish that the IDs
 * belong to one person.
 */
export function mergeSignatories(
  indexed: readonly Signatory[],
  local: readonly Signatory[],
): Signatory[] {
  const candidates = local.map((camera) => {
    const words = nameWords(camera.name);
    return { camera, words, key: wordsKey(words) };
  });
  const pairs = indexed.flatMap((senate) => {
    const matches = senateNameMatcher(senate);
    return candidates.flatMap(({ camera, words, key }) =>
      !(senate.member_id && camera.member_id) && matches(words, key) ? [{ senate, camera }] : [],
    );
  });
  const matched = new Map(
    pairs
      .filter((pair) =>
        pairs.every(
          (other) =>
            other === pair || (other.senate !== pair.senate && other.camera !== pair.camera),
        ),
      )
      .map(({ senate, camera }) => [senate, camera]),
  );
  const merged = new Set(matched.values());
  return uniqueRecords([
    ...indexed.map((senate) => {
      const camera = matched.get(senate);
      return camera ? mergeSignatory(senate, camera) : senate;
    }),
    ...local.filter((camera) => !merged.has(camera)),
  ]);
}
