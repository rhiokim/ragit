import type { DecisionPolicy } from "./decision-policy.js";
import { AdmissionSummary, ArtifactStatus, RedactionSummary, RetrievalHit } from "./types.js";
import type { SnapshotMetadata } from "./snapshot.js";

export type MemoryOpenLoopStatus = "open" | "blocked" | "in_progress" | "closed";

export interface DecisionRef {
  id: string;
  path: string;
  hash: string;
}

export interface MemoryDecision extends DecisionPolicy {
  source?: { path: string; hash: string; snapshotSha: string; citation: RetrievalHit["citation"] };
  id: string;
  title: string;
  summary: string;
  rationale?: string;
  alternatives?: string[];
  consequences?: string[];
  relatedFiles?: string[];
}

export interface MemoryOpenLoop {
  id: string;
  title: string;
  status: MemoryOpenLoopStatus;
  nextAction: string;
  blockingConditions?: string[];
  relatedFiles?: string[];
  sourceSessionId?: string;
}

interface PromotionCandidateBase {
  id?: string;
  title: string;
  summary: string;
  tags?: string[];
}

export interface DecisionPromotionCandidate extends PromotionCandidateBase, DecisionPolicy {
  kind: "decision";
  context?: string;
  decision?: string;
  consequences?: string[];
  alternatives?: string[];
}

export interface GlossaryPromotionCandidate extends PromotionCandidateBase {
  kind: "glossary";
  term?: string;
  definition?: string;
  aliases?: string[];
}

export interface PlanPromotionCandidate extends PromotionCandidateBase {
  kind: "plan";
  milestones?: string[];
  workBreakdown?: string[];
}

export interface ObservationCandidate extends PromotionCandidateBase {
  kind: "constraint" | "feedback" | "failure" | "insight";
  details?: string[];
}

export type PromotionCandidate =
  | DecisionPromotionCandidate
  | GlossaryPromotionCandidate
  | PlanPromotionCandidate
  | ObservationCandidate;

export interface MemoryEpisodeRef {
  id: string;
  title?: string;
}

export interface SessionWrapInput {
  decisionIds?: string[];
  goal: string;
  summary: string;
  constraints: string[];
  decisions: MemoryDecision[];
  openLoops: MemoryOpenLoop[];
  nextActions: string[];
  promotionCandidates: PromotionCandidate[];
  episode?: MemoryEpisodeRef;
  artifactRefs?: string[];
  sourceHeadSha?: string | null;
  createdAt?: string;
}

export interface ArtifactLink {
  id: string;
  digest: string;
  status: ArtifactStatus;
  version: string;
  relations: string;
  superseded?: boolean;
}
export type LinkState = "verified" | "reviewed" | "unverified" | "missing" | "changed" | "incompatible" | "superseded" | "inactive";
export type LinkSummary = Partial<Record<LinkState, number>>;

interface CheckpointBaseline {
  decisionIds?: string[];
  linkedDecisionIds?: string[];
  artifactLinks?: ArtifactLink[];
  decisionRefs?: DecisionRef[] | null;
  decisionBaseline?: { evaluatedAt: number; digest: string };
  workingDecisionIds?: string[];
}

export interface SessionWrapRecord extends CheckpointBaseline {
  sessionId: string;
  goal: string;
  summary: string;
  constraints: string[];
  decisions: MemoryDecision[];
  openLoops: MemoryOpenLoop[];
  nextActions: string[];
  promotionCandidates: PromotionCandidate[];
  episode?: MemoryEpisodeRef;
  artifactRefs: string[];
  sourceHeadSha: string | null;
  createdAt: string;
}

export interface WorkingMemoryState extends CheckpointBaseline {
  // Set only by automatic selection, never trusted from disk.
  fallback?: true;
  goal: string;
  summary: string;
  constraints: string[];
  decisions: MemoryDecision[];
  openLoops: MemoryOpenLoop[];
  nextActions: string[];
  latestSessionId: string | null;
  episode?: MemoryEpisodeRef;
  artifactRefs: string[];
  sourceHeadSha: string | null;
  updatedAt: string;
}

export interface OpenLoopRegistry {
  latestSessionId: string | null;
  updatedAt: string;
  items: MemoryOpenLoop[];
}

export interface RecallPacket {
  handoff: { status: "none" | "ready" | "retry" | "review"; reasons: string[]; blockedActionIndexes?: number[] };
  serializedBytes: number;
  decisionReview: {
    status: "unchanged" | "changed" | "unavailable" | "none";
    scope?: "linked" | "repository";
    total?: number;
    relevant?: number;
    omitted?: number;
    changed: string[];
    retired: string[];
  };
  evidence: import("./commandInputs.js").EvidenceBaseline & { links?: LinkSummary; changes: ("head" | "scope" | "candidates")[] };
  sessionFreshness: "current" | "historical" | "unavailable" | "none";
  sessionIntegrity: "verified" | "legacy" | "none";
  budget: import("./recall-budget.js").RecallBudget;
  goal: string;
  summary: string | null;
  constraints: string[];
  openLoops: MemoryOpenLoop[];
  relatedDecisions: MemoryDecision[];
  retrievedHits: RetrievalHit[];
  nextActions: string[];
  latestSessionId: string | null;
  sourceHeadSha: string | null;
  snapshotSha: string | null;
  snapshot: SnapshotMetadata;
  createdAt: string;
  warnings: string[];
  redactionSummary?: RedactionSummary;
}

export interface MemoryWrapResult {
  sessionDigest: string;
  sessionId: string;
  sessionPath: string;
  currentPath: string;
  openLoopsPath: string;
  sourceHeadSha: string | null;
  dryRun: boolean;
  admission: AdmissionSummary;
  warnings: string[];
}

export interface PromotionBatchInput {
  promotionCandidates: PromotionCandidate[];
  sourceSessionId?: string | null;
  sourceHeadSha?: string | null;
  artifactRefs?: string[];
}

export interface MemoryPromoteResult {
  createdFiles: string[];
  plannedFiles: string[];
  sourceHeadSha: string | null;
  ingested: boolean;
  dryRun: boolean;
  admission: AdmissionSummary;
  warnings: string[];
}
