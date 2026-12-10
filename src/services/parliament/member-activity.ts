/** @fileoverview Count member activity through the bill, question, and vote services. */

import { z } from 'zod';
import { countSignedBills } from './bill-index.js';
import type { Legislature } from './identifiers.js';
import type { MemberIds } from './member-crosswalk.js';
import type { MemberProfile } from './member-profile.js';
import type { Notice } from './pagination.js';
import { countSignedQuestions } from './questions.js';
import { votePositions } from './vote-schema.js';
import { countMemberVotes } from './votes.js';

export const memberActivitySchema = z.strictObject({
  bills: z
    .strictObject({
      first_signatory: z.int().nonnegative().describe('Distinct bills signed as first signatory.'),
      co_signatory: z.int().nonnegative().describe('Distinct bills signed only as co-signatory.'),
    })
    .optional()
    .describe(
      'Distinct bills signed in covered sources. Merged bills joined through a phase the member signed count once.',
    ),
  questions: z
    .int()
    .nonnegative()
    .optional()
    .describe('Distinct parliamentary oversight acts signed.'),
  votes: z
    .array(
      z
        .strictObject({
          position: z.enum(votePositions).describe('Normalized vote position.'),
          count: z.int().nonnegative().describe('Votes with this recorded position.'),
        })
        .describe('One normalized vote position and its count.'),
    )
    .optional()
    .describe('Distinct votes by recorded position.'),
});

/** Omit unsupported metrics and report mixed chamber coverage independently for each metric. */
export async function memberActivity(
  ids: MemberIds,
  profile: MemberProfile,
  term: Legislature,
  signal: AbortSignal,
) {
  const chamberList = [
    ...new Set(
      profile.mandates
        .filter(({ legislature }) => legislature === term)
        .map(({ chamber }) => chamber),
    ),
  ];
  const relevant = chamberList.length ? chamberList : [ids.requested.chamber];
  const modern = typeof term === 'number' && term >= 13;
  const hasCamera = relevant.includes('camera');
  const notices: Notice[] = [];
  const cameraQuestionCoverage = typeof term === 'number' && term >= 7 && hasCamera;
  if (!modern && relevant.includes('senato')) {
    notices.push({
      code: 'activity_coverage',
      reference_topic: 'legislatures',
      message: `The Senate bill index and oversight graph start in legislature 13. Senate bills and oversight activity are unavailable for legislature ${term}.`,
    });
  }
  if (!modern && !cameraQuestionCoverage && hasCamera) {
    notices.push({
      code: 'activity_coverage',
      reference_topic: 'legislatures',
      message: `The Camera oversight graph starts in legislature 7. Camera oversight activity is unavailable for legislature ${term}.`,
    });
  }
  if (!modern) {
    notices.push({
      code: 'activity_coverage',
      reference_topic: 'legislatures',
      message: `Electronic roll calls for both chambers start in legislature 13. Vote positions are unavailable for legislature ${term}.`,
    });
  }
  const [bills, questions, votes] = await Promise.all([
    modern || hasCamera ? countSignedBills(ids, term, signal) : undefined,
    modern || cameraQuestionCoverage ? countSignedQuestions(ids, term, signal) : undefined,
    modern ? countMemberVotes(ids, term, signal) : undefined,
  ]);
  const activity: z.infer<typeof memberActivitySchema> = {
    ...(bills !== undefined && { bills }),
    ...(questions !== undefined && { questions }),
    ...(votes !== undefined && { votes }),
  };
  return { activity, notices };
}
