import Database from 'better-sqlite3';
import type {
  Approval,
  ClarificationResponse,
  CoderClarifyParams,
  CoderClarifyResult,
  CoderImplementParams,
  CoderImplementResult,
  CoderPlanParams,
  CoderPlanResult,
  CoderRepairParams,
  CoderRepairResult,
  CoderRunParams,
  CoderRunResult,
  CoderVerifyParams,
  CoderVerifyResult,
  HelperAskParams,
  HelperAskResult,
  HelperConversation,
  HelperConversationMessage,
  HelperConversationCreateParams,
  HelperConversationDeleteParams,
  HelperConversationGetParams,
  HelperConversationListParams,
  HelperNavigateParams,
  HelperNavigateResult,
  HelperSearchParams,
  HelperSearchResult,
  HelperSettings,
  IntelligenceQueryParams,
  IntelligenceQueryResult,
  ModelInfo,
  Task,
} from '@agentic-ide/contracts';
import type { ProjectIntelligence } from './symbol-index';
import { ApprovalGateway } from './approvals';
import { CoderService } from './coder-service';
import { HelperAgent } from './helper-agent';
import { OllamaProvider } from './ollama';
import { Intelligence } from './intelligence';
import { Scheduler } from './scheduler';

/**
 * The orchestration layer: coordinates AI-driven work against desktop projects.
 *
 * It composes the Ollama inference provider, the sequential task scheduler,
 * the capability/approval gateway, a lightweight project intelligence indexer,
 * and the Coder service (clarify -> plan -> implement -> verify -> repair).
 *
 * Shares the backend's SQLite database so orchestration state is durable
 * alongside events and projects.
 */
export class Orchestrator {
  readonly ollama: OllamaProvider;
  readonly scheduler: Scheduler;
  readonly approvals: ApprovalGateway;
  readonly intelligence: Intelligence;
  readonly coder: CoderService;
  readonly helper: HelperAgent;

  private changeApplier: ((approval: Approval) => Promise<void>) | undefined;

  constructor(db: Database.Database, options: { changeApplier?: (approval: Approval) => Promise<void> } = {}) {
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = FULL');

    this.ollama = new OllamaProvider();
    this.approvals = new ApprovalGateway(db);
    this.intelligence = new Intelligence();
    this.changeApplier = options.changeApplier;

    // Adapter: converts the CoderService's minimal change-applier shape into a
    // full Approval for the Workspace Host change applier.
    const coderChangeApplier: (a: {
      id: string;
      action: string;
      params: Record<string, unknown>;
      projectId: string;
    }) => Promise<void> = (a) => {
      const bound = this.changeApplier;
      if (!bound) return Promise.resolve();
      return bound({
        id: a.id,
        action: a.action as Approval['action'],
        params: a.params,
        projectId: a.projectId,
        taskId: a.projectId,
        description: '',
        status: 'pending',
        createdAt: new Date().toISOString(),
        decidedAt: null,
        decidedBy: null,
      });
    };

    this.scheduler = new Scheduler(db, this.ollama, this.approvals, coderChangeApplier);

    this.coder = new CoderService(
      this.ollama,
      this.intelligence,
      this.approvals,
      this.scheduler,
      coderChangeApplier,
    );

    this.helper = new HelperAgent(this.ollama, this.intelligence, this.scheduler);
  }

  /** Register (or replace) the change applier used to apply approved changes through the Workspace Host. */
  setChangeApplier(applier: (approval: Approval) => Promise<void>): void {
    this.changeApplier = applier;
  }

  // ---------------------------------------------------------------- tasks

  createTask(params: {
    projectId: string;
    kind: 'coder' | 'helper';
    label: string;
    description: string;
  }): Task {
    return this.scheduler.create(params);
  }

  listTasks(projectId: string): Task[] {
    return this.scheduler.list(projectId);
  }

  getTask(taskId: string): Task | null {
    return this.scheduler.get(taskId);
  }

  cancelTask(taskId: string): boolean {
    return this.scheduler.cancel(taskId);
  }

  // ---------------------------------------------------------------- coder / helper

  async runCoder(params: CoderRunParams): Promise<CoderRunResult> {
    return this.scheduler.runCoder(params);
  }

  async askHelper(params: HelperAskParams): Promise<HelperAskResult> {
    return this.helper.ask(params);
  }

  // ---------------------------------------------------------------- helper pipeline

  async helperConversationsCreate(params: HelperConversationCreateParams): Promise<{ conversation: HelperConversation }> {
    return { conversation: this.helper.createConversation(params) };
  }

  async helperConversationsList(params: HelperConversationListParams): Promise<{ conversations: HelperConversation[] }> {
    return { conversations: this.helper.listConversations(params.projectId) };
  }

  async helperConversationsGet(params: HelperConversationGetParams): Promise<{
    conversation: HelperConversation;
    messages: HelperConversationMessage[];
  }> {
    const result = this.helper.getConversation(params.conversationId);
    if (!result) throw new Error('Conversation not found');
    return result;
  }

  async helperConversationsDelete(params: HelperConversationDeleteParams): Promise<{ deleted: boolean }> {
    return { deleted: this.helper.deleteConversation(params.conversationId) };
  }

  async helperSearch(params: HelperSearchParams): Promise<{ results: HelperSearchResult[] }> {
    return this.helper.search(params);
  }

  async helperNavigate(params: HelperNavigateParams): Promise<HelperNavigateResult> {
    return this.helper.navigate(params);
  }

  async helperSettingsGet(): Promise<HelperSettings> {
    return this.helper.getSettings();
  }

  async helperSettingsSet(params: Partial<HelperSettings>): Promise<HelperSettings> {
    return this.helper.setSettings(params);
  }

  // ---------------------------------------------------------------- coder pipeline

  async clarify(params: CoderClarifyParams): Promise<CoderClarifyResult> {
    return this.coder.clarify(params);
  }

  async respondToClarification(
    response: ClarificationResponse,
  ): Promise<{ accepted: boolean }> {
    return this.coder.respondToClarification(response);
  }

  async plan(params: CoderPlanParams): Promise<CoderPlanResult> {
    return this.coder.plan(params);
  }

  async implement(params: CoderImplementParams): Promise<CoderImplementResult> {
    return this.coder.implement(params);
  }

  async applyApprovedChange(approvalId: string): Promise<void> {
    await this.coder.applyApprovedChange(approvalId);
  }

  async verify(params: CoderVerifyParams): Promise<CoderVerifyResult> {
    return this.coder.verify(params);
  }

  async repair(params: CoderRepairParams): Promise<CoderRepairResult> {
    return this.coder.repair(params);
  }

  // ---------------------------------------------------------------- approvals

  listApprovals(projectId: string): Approval[] {
    return this.approvals.list(projectId);
  }

  listPendingApprovals(projectId: string): Approval[] {
    return this.approvals.listPending(projectId);
  }

  async applyApproval(approvalId: string): Promise<void> {
    await this.scheduler.applyApproval(approvalId);
  }

  rejectApproval(approvalId: string): void {
    this.scheduler.rejectApproval(approvalId);
  }

  // ---------------------------------------------------------------- ollama

  async listModels(): Promise<ModelInfo[]> {
    return this.scheduler.listModels();
  }

  async isOllamaAvailable(): Promise<boolean> {
    return this.scheduler.isOllamaAvailable();
  }

  // ---------------------------------------------------------------- intelligence

  indexProject(projectRoot: string): number {
    return this.intelligence.indexProject(projectRoot);
  }

  queryIntelligence(params: IntelligenceQueryParams, projectRoot: string): IntelligenceQueryResult {
    return this.intelligence.query(params, projectRoot);
  }

  snapshotIntelligence(projectRoot: string): ProjectIntelligence {
    return this.intelligence.snapshot(projectRoot);
  }

  async shutdown(): Promise<void> {
    await this.scheduler.shutdown();
    this.approvals.close();
  }
}
