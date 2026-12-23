import { z } from 'zod';

/**
 * AI orchestration contracts.
 *
 * The orchestration layer runs on the AI Box and coordinates AI-driven work
 * against desktop projects through the Workspace Host. It is intentionally
 * capability-gated: the backend may inspect projects freely, but any action
 * that mutates files or runs commands requires an explicit user approval.
 *
 * Wire methods are additive to PROTOCOL_VERSION and are advertised through
 * the `orchestration.v1` capability during `system.hello`.
 */

/** A task is a top-level unit of AI work owned by a project. */
export type TaskKind = 'coder' | 'helper';
export type TaskStatus =
  | 'queued'
  | 'running'
  | 'awaiting-approval'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface Task {
  id: string;
  projectId: string;
  kind: TaskKind;
  label: string;
  status: TaskStatus;
  /** Human-readable description of what the task is trying to accomplish. */
  description: string;
  createdAt: string;
  updatedAt: string;
  endedAt: string | null;
  /** Approval id this task is blocked on, while awaiting-approval. */
  awaitingApprovalId: string | null;
  error: string | null;
}

export interface TaskStep {
  id: string;
  taskId: string;
  label: string;
  status: 'pending' | 'running' | 'completed' | 'failed';
  startedAt: string | null;
  endedAt: string | null;
  output: string;
  error: string | null;
}

/** A discovery made while working on a project (read-only by default). */
export type FindingKind = 'symbol' | 'reference' | 'test-result' | 'diagnostic' | 'note';

export interface Finding {
  id: string;
  projectId: string;
  taskId: string | null;
  kind: FindingKind;
  path: string;
  line: number | null;
  message: string;
  createdAt: string;
}

/** An action the AI wants to take that requires explicit user approval. */
export type ApprovalAction = 'write-file' | 'run-command' | 'delete-file';

export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired';

export interface Approval {
  id: string;
  projectId: string;
  taskId: string | null;
  action: ApprovalAction;
  /** Human-readable description shown to the user in the approval dialog. */
  description: string;
  /** Structured parameters for the approved action (JSON schema is caller-defined). */
  params: Record<string, unknown>;
  status: ApprovalStatus;
  createdAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
}

export interface ModelInfo {
  name: string;
  size: number;
  modifiedAt: string;
  digest: string;
}

/** A message in a chat session. */
export type ChatRole = 'user' | 'assistant' | 'system';

export interface ChatMessage {
  role: ChatRole;
  content: string;
}

/** Input to `helper.ask`: read-only question answering over a project. */
export interface HelperAskParams {
  projectId: string;
  question: string;
  /** Conversation history (most recent last). The assistant message is appended. */
  history: ChatMessage[];
  model?: string;
}

/** Result of `helper.ask`. */
export interface HelperAskResult {
  answer: string;
  model: string;
  findings: Finding[];
}

/** Input to `coder.run`: AI-driven project modification. */
export interface CoderRunParams {
  projectId: string;
  taskId: string;
  goal: string;
  rootPath: string;
  model?: string;
}

/** Result of `coder.run`. */
export interface CoderRunResult {
  taskId: string;
  status: TaskStatus;
  findings: Finding[];
  approvals: Approval[];
}

/** A symbol located in project source. */
export interface SymbolInfo {
  id: string;
  projectId: string;
  path: string;
  line: number;
  column: number | null;
  name: string;
  kind: 'function' | 'class' | 'interface' | 'type' | 'variable' | 'import';
  signature: string | null;
}

/** Input to `intelligence.query`. */
export interface IntelligenceQueryParams {
  projectId: string;
  query: string;
  /** Max results to return. */
  limit?: number;
}

/** Result of `intelligence.query`. */
export interface IntelligenceQueryResult {
  symbols: SymbolInfo[];
}

/** Wire method parameters/results for the orchestration namespace. */
export interface OrchestrationMethods {
  'ollama.list': { params: Record<string, never>; result: { models: ModelInfo[] } };
  'ollama.chat': {
    params: { model: string; messages: ChatMessage[]; stream?: boolean };
    result: { message: ChatMessage; model: string };
  };
  'helper.ask': { params: HelperAskParams; result: HelperAskResult };
  'coder.run': { params: CoderRunParams; result: CoderRunResult };
  'coder.clarify': { params: CoderClarifyParams; result: CoderClarifyResult };
  'coder.respondToClarification': {
    params: ClarificationResponse;
    result: { accepted: boolean };
  };
  'coder.plan': { params: CoderPlanParams; result: CoderPlanResult };
  'coder.implement': { params: CoderImplementParams; result: CoderImplementResult };
  'coder.verify': { params: CoderVerifyParams; result: CoderVerifyResult };
  'coder.repair': { params: CoderRepairParams; result: CoderRepairResult };
  'tasks.create': {
    params: { projectId: string; kind: TaskKind; label: string; description: string };
    result: { task: Task };
  };
  'tasks.list': { params: { projectId: string }; result: { tasks: Task[] } };
  'tasks.get': { params: { taskId: string }; result: { task: Task | null } };
  'tasks.cancel': { params: { taskId: string }; result: { cancelled: boolean } };
  'tasks.approve': { params: { approvalId: string }; result: { approved: boolean } };
  'tasks.reject': { params: { approvalId: string }; result: { rejected: boolean } };
  'tasks.approvals': {
    params: { projectId: string };
    result: { approvals: Approval[] };
  };
  'intelligence.index': { params: { projectId: string }; result: { indexed: number } };
  'intelligence.query': { params: IntelligenceQueryParams; result: IntelligenceQueryResult };
}

/** Event payloads emitted by the orchestration layer. */
export interface OrchestrationEventPayloads {
  'task.created': { task: Task };
  'task.updated': { task: Task };
  'task.step.started': { taskId: string; step: TaskStep };
  'task.step.completed': { taskId: string; step: TaskStep };
  'task.completed': { taskId: string; status: TaskStatus };
  'approval.requested': { approval: Approval };
  'approval.decided': { approvalId: string; status: ApprovalStatus };
  'finding.added': { finding: Finding };
}

export type OrchestrationEventType = keyof OrchestrationEventPayloads;

// ---------------------------------------------------------------- schemas

export const taskStatusSchema = z.enum([
  'queued',
  'running',
  'awaiting-approval',
  'completed',
  'failed',
  'cancelled',
]);

export const taskKindSchema = z.enum(['coder', 'helper']);

export const taskSchema = z
  .object({
    id: z.string().min(1).max(128),
    projectId: z.string().min(1).max(128),
    kind: taskKindSchema,
    label: z.string().min(1).max(200),
    status: taskStatusSchema,
    description: z.string().min(1).max(2000),
    createdAt: z.string(),
    updatedAt: z.string(),
    endedAt: z.string().nullable(),
    awaitingApprovalId: z.string().min(1).max(128).nullable(),
    error: z.string().max(2000).nullable(),
  })
  .strict();

export const taskStepSchema = z
  .object({
    id: z.string().min(1).max(128),
    taskId: z.string().min(1).max(128),
    label: z.string().min(1).max(200),
    status: z.enum(['pending', 'running', 'completed', 'failed']),
    startedAt: z.string().nullable(),
    endedAt: z.string().nullable(),
    output: z.string().max(100_000),
    error: z.string().max(2000).nullable(),
  })
  .strict();

export const findingKindSchema = z.enum(['symbol', 'reference', 'test-result', 'diagnostic', 'note']);

export const findingSchema = z
  .object({
    id: z.string().min(1).max(128),
    projectId: z.string().min(1).max(128),
    taskId: z.string().min(1).max(128).nullable(),
    kind: findingKindSchema,
    path: z.string().min(1).max(4096),
    line: z.number().int().nonnegative().nullable(),
    message: z.string().min(1).max(2000),
    createdAt: z.string(),
  })
  .strict();

export const approvalActionSchema = z.enum(['write-file', 'run-command', 'delete-file']);

export const approvalStatusSchema = z.enum(['pending', 'approved', 'rejected', 'expired']);

export const approvalSchema = z
  .object({
    id: z.string().min(1).max(128),
    projectId: z.string().min(1).max(128),
    taskId: z.string().min(1).max(128).nullable(),
    action: approvalActionSchema,
    description: z.string().min(1).max(500),
    params: z.record(z.string(), z.unknown()),
    status: approvalStatusSchema,
    createdAt: z.string(),
    decidedAt: z.string().nullable(),
    decidedBy: z.string().min(1).max(128).nullable(),
  })
  .strict();

export const modelInfoSchema = z
  .object({
    name: z.string().min(1).max(200),
    size: z.number().int().nonnegative(),
    modifiedAt: z.string(),
    digest: z.string().min(1).max(128),
  })
  .strict();

export const chatRoleSchema = z.enum(['user', 'assistant', 'system']);

export const chatMessageSchema = z
  .object({
    role: chatRoleSchema,
    content: z.string(),
  })
  .strict();

export const helperAskParamsSchema = z
  .object({
    projectId: z.string().min(1).max(128),
    taskId: z.string().min(1).max(128).nullable(),
    conversationId: z.string().min(1).max(128).nullable(),
    rootPath: z.string().min(1).max(4096),
    question: z.string().min(1).max(4000),
    history: z.array(chatMessageSchema).max(100),
    model: z.string().min(1).max(200).optional(),
  })
  .strict();

export const coderRunParamsSchema = z
  .object({
    projectId: z.string().min(1).max(128),
    taskId: z.string().min(1).max(128),
    goal: z.string().min(1).max(4000),
    rootPath: z.string().min(1).max(4096),
    model: z.string().min(1).max(200).optional(),
  })
  .strict();

export const createTaskParamsSchema = z
  .object({
    projectId: z.string().min(1).max(128),
    kind: taskKindSchema,
    label: z.string().min(1).max(200),
    description: z.string().min(1).max(2000),
  })
  .strict();

export const listTasksParamsSchema = z.object({ projectId: z.string().min(1).max(128) }).strict();

export const getTaskParamsSchema = z.object({ taskId: z.string().min(1).max(128) }).strict();

export const cancelTaskParamsSchema = z.object({ taskId: z.string().min(1).max(128) }).strict();

export const approveParamsSchema = z.object({ approvalId: z.string().min(1).max(128) }).strict();

export const listApprovalsParamsSchema = z.object({ projectId: z.string().min(1).max(128) }).strict();

export const intelligenceQueryParamsSchema = z
  .object({
    projectId: z.string().min(1).max(128),
    query: z.string().min(1).max(1000),
    limit: z.number().int().min(1).max(100).optional(),
  })
  .strict();

export const intelligenceIndexParamsSchema = z.object({ projectId: z.string().min(1).max(128) }).strict();

export const ollamaListParamsSchema = z.object({}).strict();

export const ollamaChatParamsSchema = z
  .object({
    model: z.string().min(1).max(200),
    messages: z.array(chatMessageSchema).min(1).max(200),
    stream: z.boolean().optional(),
  })
  .strict();

export const ollamaChatResultSchema = z
  .object({
    message: chatMessageSchema,
    model: z.string().min(1).max(200),
  })
  .strict();

export const helperAskResultSchema = z
  .object({
    conversationId: z.string().min(1).max(128),
    answer: z.string(),
    model: z.string().min(1).max(200),
    findings: z.array(findingSchema),
    suggestsCoder: z.boolean(),
  })
  .strict();

export const coderRunResultSchema = z
  .object({
    taskId: z.string().min(1).max(128),
    status: taskStatusSchema,
    findings: z.array(findingSchema),
    approvals: z.array(approvalSchema),
  })
  .strict();

export const intelligenceQueryResultSchema = z
  .object({
    symbols: z.array(
      z
        .object({
          id: z.string().min(1).max(128),
          projectId: z.string().min(1).max(128),
          path: z.string().min(1).max(4096),
          line: z.number().int().nonnegative(),
          column: z.number().int().nonnegative().nullable(),
          name: z.string().min(1).max(200),
          kind: z.enum([
            'function',
            'class',
            'interface',
            'type',
            'variable',
            'import',
          ]),
          signature: z.string().max(2000).nullable(),
        })
        .strict(),
    ),
  })
  .strict();

// ---------------------------------------------------------------- clarification

export type ClarificationQuestionType = 'multiple-choice' | 'text';

export interface ClarificationQuestion {
  id: string;
  /** Human-readable question shown to the user. */
  text: string;
  type: ClarificationQuestionType;
  /** Options for multiple-choice questions. */
  options: string[];
  /** Whether the user may skip this question. */
  optional: boolean;
  /** Suggested default answer, if determinable from project context. */
  suggestedAnswer: string | null;
  /** Why this question is being asked. */
  rationale: string;
}

export interface ClarificationRequest {
  projectId: string;
  taskId: string;
  reason: string;
  questions: ClarificationQuestion[];
  /** Whether implementation is paused pending answers. */
  paused: boolean;
}

export interface ClarificationAnswer {
  questionId: string;
  answer: string | string[];
}

export interface ClarificationResponse {
  projectId: string;
  taskId: string;
  answers: ClarificationAnswer[];
}

// ---------------------------------------------------------------- planning

export type TaskComplexity = 'low' | 'medium' | 'high';

export interface PlanStep {
  id: string;
  label: string;
  description: string;
  status: 'pending' | 'running' | 'completed' | 'failed' | 'skipped';
  files: string[];
  operations: string[]; // e.g. ['write-file', 'run-command']
  startedAt: string | null;
  endedAt: string | null;
}

export interface ImplementationPlan {
  id: string;
  taskId: string;
  summary: string;
  /** Detailed description suitable for a hover/expanded view. */
  details: string;
  complexity: TaskComplexity;
  steps: PlanStep[];
  /** Files the plan will touch. */
  files: string[];
  /** Dependencies / subsystems involved. */
  dependencies: string[];
  expectedOperations: string[];
  createdAt: string;
}

// ---------------------------------------------------------------- changes

export type ChangeType = 'create' | 'modify' | 'delete';

export interface FileChange {
  path: string;
  changeType: ChangeType;
  /** Original content (for modify/delete). Null for create. */
  originalContent: string | null;
  /** Proposed new content (for create/modify). Null for delete. */
  proposedContent: string | null;
  additions: number;
  deletions: number;
  /** Human-readable description of the change. */
  description: string;
  /** Validation warnings before application. */
  warnings: string[];
}

export interface ChangeProposal {
  projectId: string;
  taskId: string;
  changes: FileChange[];
  /** Overall validation result. */
  valid: boolean;
  validationMessages: string[];
}

// ---------------------------------------------------------------- verification

export type VerificationCheck = 'typecheck' | 'lint' | 'test' | 'build';

export interface VerificationResult {
  taskId: string;
  check: VerificationCheck;
  status: 'passed' | 'failed' | 'skipped' | 'not-run';
  output: string;
  error?: string;
  durationMs: number;
}

export interface RepairAttempt {
  attemptNumber: number;
  failure: string;
  fix: string;
  status: 'pending' | 'completed' | 'failed';
}

// ---------------------------------------------------------------- extended coder methods

export interface CoderClarifyParams {
  projectId: string;
  taskId: string;
  goal: string;
  rootPath: string;
}

export interface CoderClarifyResult {
  clarification: ClarificationRequest | null; // null if no clarification needed
}

export interface CoderPlanParams {
  projectId: string;
  taskId: string;
  rootPath: string;
}

export interface CoderPlanResult {
  plan: ImplementationPlan;
}

export interface CoderImplementParams {
  projectId: string;
  taskId: string;
  planId: string;
  rootPath: string;
}

export interface CoderImplementResult {
  appliedChanges: FileChange[];
  pendingApprovals: string[]; // approval ids awaiting user decision
}

export interface CoderVerifyParams {
  projectId: string;
  taskId: string;
  checks: VerificationCheck[];
  rootPath: string;
}

export interface CoderVerifyResult {
  results: VerificationResult[];
}

export interface CoderRepairParams {
  projectId: string;
  taskId: string;
  maxAttempts: number;
  rootPath: string;
}

export interface CoderRepairResult {
  attempts: RepairAttempt[];
  resolved: boolean;
}

// ---------------------------------------------------------------- helper agent

/** A persistent conversation between the user and the Helper Agent. */
export interface HelperConversation {
  id: string;
  projectId: string | null;
  title: string;
  createdAt: string;
  updatedAt: string;
}

/** A single message in a Helper conversation. */
export interface HelperConversationMessage {
  id: string;
  conversationId: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  createdAt: string;
}

/** Input to `helper.ask`: read-only question answering over a project. */
export interface HelperAskParams {
  projectId: string;
  taskId: string | null;
  conversationId: string | null;
  rootPath: string;
  question: string;
  /** Conversation history (most recent last). */
  history: ChatMessage[];
  model?: string;
}

/** Result of `helper.ask`. */
export interface HelperAskResult {
  conversationId: string;
  answer: string;
  model: string;
  findings: Finding[];
  /** Whether the Helper is offering to forward this to the Coder. */
  suggestsCoder: boolean;
}

/** Input to `helper.conversations.create`. */
export interface HelperConversationCreateParams {
  projectId: string | null;
  title: string;
}

/** Input to `helper.conversations.get`. */
export interface HelperConversationGetParams {
  conversationId: string;
}

/** Input to `helper.conversations.list`. */
export interface HelperConversationListParams {
  projectId: string | null;
}

/** Input to `helper.conversations.delete`. */
export interface HelperConversationDeleteParams {
  conversationId: string;
}

/** A search result from global search. */
export interface HelperSearchResult {
  type: 'file' | 'command' | 'setting' | 'panel' | 'command-palette';
  id: string;
  title: string;
  subtitle: string;
  path: string | null;
  action: string | null;
}

/** Input to `helper.search`. */
export interface HelperSearchParams {
  projectId: string | null;
  query: string;
  limit?: number;
}

/** Navigation target for the Helper to open. */
export type HelperNavigationTarget =
  | { type: 'file'; path: string }
  | { type: 'panel'; panel: 'explorer' | 'history' | 'runtime' | 'ai' }
  | { type: 'setting'; setting: string }
  | { type: 'command'; command: string };

/** Input to `helper.navigate`. */
export interface HelperNavigateParams {
  target: HelperNavigationTarget;
}

/** Result of `helper.navigate`. */
export interface HelperNavigateResult {
  opened: boolean;
  message: string;
}

/** Helper settings. */
export interface HelperSettings {
  askBeforeModify: boolean;
}

/** Extended orchestration methods including Helper Agent. */
export interface ExtendedOrchestrationMethods {
  'coder.clarify': { params: CoderClarifyParams; result: CoderClarifyResult };
  'coder.respondToClarification': {
    params: ClarificationResponse;
    result: { accepted: boolean };
  };
  'coder.plan': { params: CoderPlanParams; result: CoderPlanResult };
  'coder.implement': { params: CoderImplementParams; result: CoderImplementResult };
  'coder.verify': { params: CoderVerifyParams; result: CoderVerifyResult };
  'coder.repair': { params: CoderRepairParams; result: CoderRepairResult };
  'helper.ask': { params: HelperAskParams; result: HelperAskResult };
  'helper.conversations.create': {
    params: HelperConversationCreateParams;
    result: { conversation: HelperConversation };
  };
  'helper.conversations.list': {
    params: HelperConversationListParams;
    result: { conversations: HelperConversation[] };
  };
  'helper.conversations.get': {
    params: HelperConversationGetParams;
    result: { conversation: HelperConversation; messages: HelperConversationMessage[] };
  };
  'helper.conversations.delete': {
    params: HelperConversationDeleteParams;
    result: { deleted: boolean };
  };
  'helper.search': { params: HelperSearchParams; result: { results: HelperSearchResult[] } };
  'helper.navigate': { params: HelperNavigateParams; result: HelperNavigateResult };
  'helper.settings.get': { params: Record<string, never>; result: HelperSettings };
  'helper.settings.set': {
    params: Partial<HelperSettings>;
    result: HelperSettings;
  };
}

// ---------------------------------------------------------------- schemas

export const clarificationQuestionTypeSchema = z.enum([
  'multiple-choice',
  'text',
]);

export const clarificationQuestionSchema = z
  .object({
    id: z.string().min(1).max(128),
    text: z.string().min(1).max(1000),
    type: clarificationQuestionTypeSchema,
    options: z.array(z.string().min(1).max(200)).max(20),
    optional: z.boolean().default(false),
    suggestedAnswer: z.string().max(500).nullable(),
    rationale: z.string().min(1).max(1000),
  })
  .strict();

export const clarificationRequestSchema = z
  .object({
    projectId: z.string().min(1).max(128),
    taskId: z.string().min(1).max(128),
    reason: z.string().min(1).max(2000),
    questions: z.array(clarificationQuestionSchema),
    paused: z.boolean().default(true),
  })
  .strict();

export const clarificationAnswerSchema = z
  .object({
    questionId: z.string().min(1).max(128),
    answer: z.union([z.string(), z.array(z.string())]),
  })
  .strict();

export const clarificationResponseSchema = z
  .object({
    projectId: z.string().min(1).max(128),
    taskId: z.string().min(1).max(128),
    answers: z.array(clarificationAnswerSchema),
  })
  .strict();

export const taskComplexitySchema = z.enum(['low', 'medium', 'high']);

export const planStepSchema = z
  .object({
    id: z.string().min(1).max(128),
    label: z.string().min(1).max(200),
    description: z.string().min(1).max(2000),
    status: z.enum([
      'pending',
      'running',
      'completed',
      'failed',
      'skipped',
    ]),
    files: z.array(z.string().min(1).max(4096)),
    operations: z.array(z.string().min(1).max(100)),
    startedAt: z.string().nullable(),
    endedAt: z.string().nullable(),
  })
  .strict();

export const implementationPlanSchema = z
  .object({
    id: z.string().min(1).max(128),
    taskId: z.string().min(1).max(128),
    summary: z.string().min(1).max(500),
    details: z.string().min(1).max(5000),
    complexity: taskComplexitySchema,
    steps: z.array(planStepSchema),
    files: z.array(z.string().min(1).max(4096)),
    dependencies: z.array(z.string().min(1).max(4096)),
    expectedOperations: z.array(z.string().min(1).max(100)),
    createdAt: z.string(),
  })
  .strict();

export const changeTypeSchema = z.enum(['create', 'modify', 'delete']);

export const fileChangeSchema = z
  .object({
    path: z.string().min(1).max(4096),
    changeType: changeTypeSchema,
    originalContent: z.string().nullable(),
    proposedContent: z.string().nullable(),
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
    description: z.string().min(1).max(1000),
    warnings: z.array(z.string().min(1).max(1000)),
  })
  .strict();

export const changeProposalSchema = z
  .object({
    projectId: z.string().min(1).max(128),
    taskId: z.string().min(1).max(128),
    changes: z.array(fileChangeSchema),
    valid: z.boolean(),
    validationMessages: z.array(z.string().min(1).max(1000)),
  })
  .strict();

export const verificationCheckSchema = z.enum([
  'typecheck',
  'lint',
  'test',
  'build',
]);

export const verificationResultSchema = z
  .object({
    taskId: z.string().min(1).max(128),
    check: verificationCheckSchema,
    status: z.enum(['passed', 'failed', 'skipped', 'not-run']),
    output: z.string(),
    error: z.string().optional(),
    durationMs: z.number().int().nonnegative(),
  })
  .strict();

export const repairAttemptSchema = z
  .object({
    attemptNumber: z.number().int().nonnegative(),
    failure: z.string().min(1).max(2000),
    fix: z.string().min(1).max(2000),
    status: z.enum(['pending', 'completed', 'failed']),
  })
  .strict();

export const coderClarifyParamsSchema = z
  .object({
    projectId: z.string().min(1).max(128),
    taskId: z.string().min(1).max(128),
    goal: z.string().min(1).max(4000),
    rootPath: z.string().min(1).max(4096),
  })
  .strict();

export const coderClarifyResultSchema = z
  .object({
    clarification: clarificationRequestSchema.nullable(),
  })
  .strict();

export const coderPlanParamsSchema = z
  .object({
    projectId: z.string().min(1).max(128),
    taskId: z.string().min(1).max(128),
    rootPath: z.string().min(1).max(4096),
  })
  .strict();

export const coderPlanResultSchema = z
  .object({
    plan: implementationPlanSchema,
  })
  .strict();

export const coderImplementParamsSchema = z
  .object({
    projectId: z.string().min(1).max(128),
    taskId: z.string().min(1).max(128),
    planId: z.string().min(1).max(128),
    rootPath: z.string().min(1).max(4096),
  })
  .strict();

export const coderImplementResultSchema = z
  .object({
    appliedChanges: z.array(fileChangeSchema),
    pendingApprovals: z.array(z.string().min(1).max(128)),
  })
  .strict();

export const coderVerifyParamsSchema = z
  .object({
    projectId: z.string().min(1).max(128),
    taskId: z.string().min(1).max(128),
    checks: z.array(verificationCheckSchema).min(1).max(10),
    rootPath: z.string().min(1).max(4096),
  })
  .strict();

export const coderVerifyResultSchema = z
  .object({
    results: z.array(verificationResultSchema),
  })
  .strict();

export const coderRepairParamsSchema = z
  .object({
    projectId: z.string().min(1).max(128),
    taskId: z.string().min(1).max(128),
    maxAttempts: z.number().int().min(1).max(10),
    rootPath: z.string().min(1).max(4096),
  })
  .strict();

export const coderRepairResultSchema = z
  .object({
    attempts: z.array(repairAttemptSchema),
    resolved: z.boolean(),
  })
  .strict();

// ---------------------------------------------------------------- helper agent schemas

export const helperConversationSchema = z
  .object({
    id: z.string().min(1).max(128),
    projectId: z.string().min(1).max(128).nullable(),
    title: z.string().min(1).max(200),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .strict();

export const helperConversationMessageSchema = z
  .object({
    id: z.string().min(1).max(128),
    conversationId: z.string().min(1).max(128),
    role: z.enum(['user', 'assistant', 'system']),
    content: z.string(),
    createdAt: z.string(),
  })
  .strict();

export const helperConversationCreateParamsSchema = z
  .object({
    projectId: z.string().min(1).max(128).nullable(),
    title: z.string().min(1).max(200),
  })
  .strict();

export const helperConversationGetParamsSchema = z
  .object({
    conversationId: z.string().min(1).max(128),
  })
  .strict();

export const helperConversationListParamsSchema = z
  .object({
    projectId: z.string().min(1).max(128).nullable(),
  })
  .strict();

export const helperConversationDeleteParamsSchema = z
  .object({
    conversationId: z.string().min(1).max(128),
  })
  .strict();

export const helperSearchResultSchema = z
  .object({
    type: z.enum(['file', 'command', 'setting', 'panel', 'command-palette']),
    id: z.string().min(1).max(128),
    title: z.string().min(1).max(200),
    subtitle: z.string().min(1).max(500),
    path: z.string().min(1).max(4096).nullable(),
    action: z.string().min(1).max(200).nullable(),
  })
  .strict();

export const helperSearchParamsSchema = z
  .object({
    projectId: z.string().min(1).max(128).nullable(),
    query: z.string().min(1).max(1000),
    limit: z.number().int().min(1).max(100).optional(),
  })
  .strict();

export const helperNavigationTargetSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('file'), path: z.string().min(1).max(4096) }),
  z.object({
    type: z.literal('panel'),
    panel: z.enum(['explorer', 'history', 'runtime', 'ai']),
  }),
  z.object({ type: z.literal('setting'), setting: z.string().min(1).max(200) }),
  z.object({ type: z.literal('command'), command: z.string().min(1).max(200) }),
]);

export const helperNavigateParamsSchema = z
  .object({
    target: helperNavigationTargetSchema,
  })
  .strict();

export const helperNavigateResultSchema = z
  .object({
    opened: z.boolean(),
    message: z.string().min(1).max(500),
  })
  .strict();

export const helperSettingsSchema = z
  .object({
    askBeforeModify: z.boolean(),
  })
  .strict();


