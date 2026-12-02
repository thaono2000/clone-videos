/** A distinct diarization label must not automatically share a profile with another label.
 * A human can still confirm that diarization split one actual speaker into multiple labels. */
export function uniqueAutomaticMatches(speakers, matchProfile) {
  const candidates = new Map(speakers.map(s => [s.speaker_id, matchProfile(s.matches)]));
  const counts = new Map();
  for (const match of candidates.values()) if (match?.profileId) counts.set(match.profileId, (counts.get(match.profileId) || 0) + 1);
  for (const [id, match] of candidates) if (match && counts.get(match.profileId) > 1) candidates.set(id, null);
  return candidates;
}
