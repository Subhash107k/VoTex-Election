import { requestJson, authHeader, ApiError } from "./apiClient";
import { fetchWithCache, invalidateCache } from "../utils/apiCache";

export interface Candidate {
  id: string;
  name?: string;
  fullName?: string;
  label: string;
  party?: string;
  partyId?: string;
  politicalPartyName?: string;
  partyLogo?: string | null;
  partyLogoUrl?: string | null;
  photo?: string | null;
  photoUrl?: string | null;
  candidatePhoto?: string | null;
  symbol?: string | null;
  manifestoText?: string;
  visionStatement?: string;
  electionPosition?: string;
  electoralConstituency?: string;
  status?: string;
}

export interface Election {
  id: string;
  title: string;
  description?: string;
  category?: string;
  startsAt?: string;
  endsAt?: string;
  active?: boolean;
  status?: string;
  candidates?: Candidate[];
}

export interface VoteReceipt {
  receiptId: string;
  electionId: string;
  electionTitle: string;
  candidateId: string;
  candidateName: string;
  candidateParty: string;
  timestamp: string;
  anonymousVoterHash: string;
  faceVerificationId?: string;
  signature: string;
}

export async function getElections(
  token: string | null,
  options?: { signal?: AbortSignal; forceRefresh?: boolean },
): Promise<Election[]> {
  const headers = { ...(authHeader(token) as any) };
  const data = await fetchWithCache<any>(
    `/api/elections`,
    { headers, signal: options?.signal },
    { ttlMs: 20_000, forceRefresh: options?.forceRefresh },
  );
  const list = data?.elections || (Array.isArray(data) ? data : null);
  if (list && Array.isArray(list)) {
    return list;
  }
  return [];
}

export async function getVotingStatus(
  token: string | null,
  options?: { signal?: AbortSignal; forceRefresh?: boolean },
): Promise<Set<string>> {
  if (!token) return new Set();
  try {
    const headers = authHeader(token);
    const data = await fetchWithCache<{ statuses: Array<{ electionId: string; voted: boolean }> }>(
      "/api/users/voting-status",
      { headers, signal: options?.signal },
      { ttlMs: 15_000, forceRefresh: options?.forceRefresh },
    );
    if (data?.statuses && Array.isArray(data.statuses)) {
      const votedSet = new Set<string>();
      data.statuses.forEach((s) => {
        if (s.voted) votedSet.add(s.electionId);
      });
      return votedSet;
    }
  } catch (e: any) {
    if (e?.name === "AbortError") throw e;
    // ignore transient voting-status lookup errors
  }
  return new Set();
}

export async function castVote(
  token: string | null,
  payload: {
    electionId: string;
    candidateId: string;
    faceVerificationId?: string;
    fallbackToken?: string;
    webauthnAssertionId?: string;
    anonymousVoterHash?: string;
  },
): Promise<{ success: boolean; receipt?: VoteReceipt; message?: string }> {
  const authHeaders = {
    ...(authHeader(token) as any),
    "Content-Type": "application/json",
  };

  // Phase 1 (Authenticated): Verify voter eligibility, atomically consume biometric/fallback
  // authorization, record election-scoped participation, and receive an unlinkable votingToken.
  const tokenResp = await requestJson<{
    success: boolean;
    participationCode: string;
    participatedBucket: string;
    votingToken: string;
    expiresAt: string;
    message?: string;
  }>(`/api/elections/${encodeURIComponent(payload.electionId)}/voting-token`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      electionId: payload.electionId,
      faceVerificationId: payload.faceVerificationId,
      fallbackToken: payload.fallbackToken,
      webauthnAssertionId: payload.webauthnAssertionId,
    }),
  });

  if (!tokenResp?.success || !tokenResp.votingToken) {
    throw new ApiError(
      tokenResp?.message || "Failed to obtain anonymous voting authorization.",
      403,
      tokenResp,
    );
  }

  // Phase 2 (UNAUTHENTICATED — ZERO Authorization header, ZERO voter identity):
  // Submit candidate choice with ONLY the unlinkable single-use votingToken.
  const castResp = await requestJson<{
    success: boolean;
    ballotCommitHash: string;
    electionId: string;
    submittedBucket: string;
    message?: string;
  }>(`/api/ballots/cast`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      electionId: payload.electionId,
      votingToken: tokenResp.votingToken,
      candidateId: payload.candidateId,
    }),
  });

  if (!castResp?.success) {
    throw new ApiError(
      castResp?.message || "Failed to cast sealed ballot. Please retry.",
      500,
      castResp,
    );
  }
  invalidateCache("voting-status");
  invalidateCache("elections");
  invalidateCache("stats");

  // Receipt-free, non-linkable storage: NEVER store candidateId, ballotId, or faceVerificationId
  const receiptObj: VoteReceipt = {
    receiptId: tokenResp.participationCode,
    electionId: payload.electionId,
    electionTitle: "Certified Election Ballot",
    candidateId: "",
    candidateName: "Sealed Ballot (Secret)",
    candidateParty: "Protected",
    timestamp: castResp.submittedBucket || tokenResp.participatedBucket,
    anonymousVoterHash: castResp.ballotCommitHash || "SHA256:VERIFIED",
    faceVerificationId: "",
    signature: castResp.ballotCommitHash || "SHA256:SEALED",
  };
  saveLocalVoteReceipt(receiptObj);
  return {
    success: true,
    receipt: receiptObj,
    message: castResp.message,
  };
}

export function clearLocalVoteReceipts() {
  try {
    localStorage.removeItem("votex_voter_receipts");
  } catch {
    // ignore
  }
}

export function getLocalVoteReceipts(): VoteReceipt[] {
  try {
    const raw = localStorage.getItem("votex_voter_receipts");
    if (!raw) return [];
    const list: VoteReceipt[] = JSON.parse(raw);
    const seen = new Set<string>();
    return list.filter((r) => {
      const key = r.electionId || r.receiptId;
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  } catch {
    return [];
  }
}

export function saveLocalVoteReceipt(receipt: VoteReceipt) {
  try {
    const existing = getLocalVoteReceipts();
    const updated = [receipt, ...existing.filter((r) => r.electionId !== receipt.electionId)];
    localStorage.setItem("votex_voter_receipts", JSON.stringify(updated));
  } catch (e) {
    console.error("Failed to store vote receipt", e);
  }
}

