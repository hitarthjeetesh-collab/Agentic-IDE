import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type {
  ClarificationAnswer,
  ClarificationRequest,
  ClarificationResponse,
  CoderClarifyParams,
  CoderClarifyResult,
  CoderImplementParams,
  CoderImplementResult,
  CoderPlanParams,
  CoderPlanResult,
  CoderRepairParams,
  CoderRepairResult,
  CoderVerifyParams,
  CoderVerifyResult,
  FileChange,
  ImplementationPlan,
  PlanStep,
  RepairAttempt,
  Task,
  TaskComplexity,
  TaskStatus,
  VerificationCheck,
  VerificationResult,
} from '@agentic-ide/contracts';
import { OllamaProvider } from './ollama';
import { Intelligence } from './intelligence';
import { ApprovalGateway } from './approvals';
import { Scheduler } from './scheduler';

const MAX_CLARIFICATION_QUESTIONS = 5;
const MAX_REPAIR_ATTEMPTS = 3;
const VERIFICATION_TIMEOUT_MS = 60_000;

/**
 * The Coder service: turns a natural-language goal into verified code changes.
 *
 * Pipeline:
 *   clarify   ->  plan  ->  implement  ->  verify  ->  (repair)*
 *
 * Each stage is explicit and inspectable. The Coder never mutates files
 * directly; all changes flow through the approval gateway and the Workspace
 * Host change applier.
 *
 * Model selection:
 *   - clarification / analysis: smallest capable model
 *   - planning: small model
 *   - implementation: largest coding-capable model
 */
export class CoderService {
  private readonly ollama: OllamaProvider;
  private readonly intelligence: Intelligence;
  private readonly approvals: ApprovalGateway;
  private readonly scheduler: Scheduler;
  private changeApplier: ((approval: { id: string; action: string; params: Record<string, unknown>; projectId: string }) => Promise<void>) | undefined;

  // In-flight clarification state keyed by task id.
  private readonly clarifications = new Map<string, ClarificationRequest>();
  // Plans keyed by task id.
  private readonly plans = new Map<string, ImplementationPlan>();
  // Verification results keyed by task id.
  private readonly verificationResults = new Map<string, VerificationResult[]>();

  constructor(
    ollama: OllamaProvider,
    intelligence: Intelligence,
    approvals: ApprovalGateway,
    scheduler: Scheduler,
    changeApplier?: (approval: {
      id: string;
      action: string;
      params: Record<string, unknown>;
      projectId: string;
    }) => Promise<void>,
  ) {
    this.ollama = ollama;
    this.intelligence = intelligence;
    this.approvals = approvals;
    this.scheduler = scheduler;
    this.changeApplier = changeApplier;
  }

  setChangeApplier(
    applier: (approval: {
      id: string;
      action: string;
      params: Record<string, unknown>;
      projectId: string;
    }) => Promise<void>,
  ): void {
    this.changeApplier = applier;
  }

  // =========================================================================
  // Stage 1: Clarification
  // =========================================================================

  async clarify(params: CoderClarifyParams): Promise<CoderClarifyResult> {
    const task = this.scheduler.get(params.taskId);
    if (!task) throw new Error('Task not found');
    if (task.kind !== 'coder') throw new Error('Task is not a coder task');

    const available = await this.ollama.isAvailable();
    if (!available) {
      throw new Error('Ollama is unavailable; AI features are offline.');
    }

    // Index the project so we can answer questions from context.
    const projectRoot = params.rootPath;
    this.intelligence.indexProject(projectRoot);

    const snapshot = this.intelligence.snapshot(projectRoot);
    const model = await this.selectModel('analysis');

    const system = `You are a senior software engineer clarifying a coding task.
Given a user's goal and project context, determine whether the goal is clear
enough to implement without asking questions.

Project files and structure:
${this.describeSnapshot(snapshot)}

Rules:
- Only ask questions whose answers CANNOT be determined from the project context.
- Prefer multiple-choice questions with options derived from the project.
- Mark a question optional if the implementation can proceed with a sane default.
- If the goal is clear enough, return an empty questions array.
- Return JSON only, no markdown fences, with keys: "needsClarification" (boolean), "reason" (string), "questions" (array).
- Each question: {id, text, type: "multiple-choice"|"text", options: string[], optional: boolean, suggestedAnswer: string|null, rationale: string}`;

    const userPrompt = `User goal: ${params.goal}\nTask: ${task.label}\n`;

    const response = await this.ollama.chat({
      model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: userPrompt },
      ],
    });

    let parsed: {
      needsClarification?: boolean;
      reason?: string;
      questions?: unknown;
    } = {};
    try {
      parsed = this.parseJsonResponse(response.message.content) as {
        needsClarification?: boolean;
        reason?: string;
        questions?: unknown;
      };
    } catch {
      parsed = {};
    }

    if (!parsed.needsClarification) {
      return { clarification: null };
    }

    const rawQuestions = Array.isArray(parsed.questions) ? parsed.questions : [];
    const questions = rawQuestions
      .slice(0, MAX_CLARIFICATION_QUESTIONS)
      .map((q: any) => ({
        id: q.id ?? randomUUID(),
        text: String(q.text ?? ''),
        type: ['multiple-choice', 'text'].includes(q.type) ? q.type : 'text',
        options: Array.isArray(q.options) ? q.options : [],
        optional: q.optional ?? false,
        suggestedAnswer: q.suggestedAnswer ?? null,
        rationale: String(q.rationale ?? ''),
      }));

    const clarification: ClarificationRequest = {
      projectId: params.projectId,
      taskId: params.taskId,
      reason: String(parsed.reason ?? 'Goal requires clarification.'),
      questions,
      paused: true,
    };

    this.clarifications.set(params.taskId, clarification);

    // Mark the task as awaiting clarification (a form of awaiting-approval).
    this.scheduler.updateTask(params.taskId, {
      status: 'awaiting-approval',
      awaitingApprovalId: null,
    });

    return { clarification };
  }

  async respondToClarification(
    response: ClarificationResponse,
  ): Promise<{ accepted: boolean }> {
    const clarification = this.clarifications.get(response.taskId);
    if (!clarification) {
      return { accepted: false };
    }

    // Validate answers cover all non-optional questions.
    const questionMap = new Map(
      clarification.questions.map((q) => [q.id, q]),
    );
    for (const q of clarification.questions) {
      if (!q.optional) {
        const answer = response.answers.find((a) => a.questionId === q.id);
        if (!answer) {
          return { accepted: false };
        }
      }
    }

    // Store answers on the clarification for the planning stage to consume.
    (clarification as ClarificationRequest & { _answers?: ClarificationAnswer[] })._answers =
      response.answers;

    // Unpause the task so planning can proceed.
    this.scheduler.updateTask(response.taskId, {
      status: 'queued',
      awaitingApprovalId: null,
    });

    return { accepted: true };
  }

  // =========================================================================
  // Stage 2: Planning
  // =========================================================================

  async plan(params: CoderPlanParams): Promise<CoderPlanResult> {
    const task = this.scheduler.get(params.taskId);
    if (!task) throw new Error('Task not found');
    if (task.kind !== 'coder') throw new Error('Task is not a coder task');

    const projectRoot = params.rootPath;
    this.intelligence.indexProject(projectRoot);
    const snapshot = this.intelligence.snapshot(projectRoot);

    const clarification = this.clarifications.get(params.taskId);
    const answers = (clarification as ClarificationRequest & { _answers?: ClarificationAnswer[] })?._answers ?? [];

    const model = await this.selectModel('planning');

    const system = `You are a senior software engineer creating an implementation plan.
Given a user goal, project context, and any clarification answers, produce a concrete plan.

Project snapshot:
${this.describeSnapshot(snapshot)}

Clarification answers (may be empty):
${JSON.stringify(answers, null, 2)}

Return JSON only, no markdown fences, with keys:
- summary: short one-line summary of the plan
- details: detailed description for an expanded view
- complexity: "low" | "medium" | "high"
- steps: array of {id, label, description, files: string[], operations: string[]}
- files: array of file paths the plan will touch
- dependencies: array of subsystems/dependencies involved
- expectedOperations: array of operation types (e.g. ["write-file", "run-command"])

Rules:
- Break the goal into discrete, ordered steps.
- Each step should touch a small, coherent set of files.
- operations should be from: write-file, run-command, delete-file.
- Be specific about file paths derived from the project context.
- If the goal cannot be achieved with the available information, set complexity to "high" and note the gap in details.`;


    const userPrompt = `User goal: ${task.description}\nTask: ${task.label}\n`;

    const response = await this.ollama.chat({
      model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: userPrompt },
      ],
    });

    let parsed: {
      summary?: string;
      details?: string;
      complexity?: string;
      steps?: unknown;
      files?: unknown;
      dependencies?: unknown;
      expectedOperations?: unknown;
    } = {};
    try {
      parsed = this.parseJsonResponse(response.message.content) as {
        summary?: string;
        details?: string;
        complexity?: string;
        steps?: unknown;
        files?: unknown;
        dependencies?: unknown;
        expectedOperations?: unknown;
      };
    } catch {
      parsed = {};
    }

    const rawSteps = Array.isArray(parsed.steps) ? parsed.steps : [];
    const steps: PlanStep[] = rawSteps.map((s: any, i: number) => ({
      id: s.id ?? `step-${i + 1}`,
      label: String(s.label ?? `Step ${i + 1}`),
      description: String(s.description ?? ''),
      status: 'pending',
      files: Array.isArray(s.files) ? s.files : [],
      operations: Array.isArray(s.operations) ? s.operations : [],
      startedAt: null,
      endedAt: null,
    }));

    const plan: ImplementationPlan = {
      id: randomUUID(),
      taskId: params.taskId,
      summary: String(parsed.summary ?? 'Implement changes'),
      details: String(parsed.details ?? ''),
      complexity: (parsed.complexity === 'low' ||
      parsed.complexity === 'medium' ||
      parsed.complexity === 'high'
        ? parsed.complexity
        : 'medium') as TaskComplexity,
      steps,
      files: Array.isArray(parsed.files) ? parsed.files : [],
      dependencies: Array.isArray(parsed.dependencies) ? parsed.dependencies : [],
      expectedOperations: Array.isArray(parsed.expectedOperations)
        ? parsed.expectedOperations
        : [],
      createdAt: new Date().toISOString(),
    };

    this.plans.set(params.taskId, plan);
    this.plans.set(plan.id, plan);

    this.scheduler.updateTask(params.taskId, {
      status: 'running',
    });

    return { plan };
  }

  // =========================================================================
  // Stage 3: Implementation
  // =========================================================================

  async implement(params: CoderImplementParams): Promise<CoderImplementResult> {
    const plan = this.plans.get(params.planId);
    if (!plan) throw new Error('Plan not found');
    if (plan.taskId !== params.taskId) throw new Error('Plan does not belong to task');

    const task = this.scheduler.get(params.taskId);
    if (!task) throw new Error('Task not found');

    const projectRoot = params.rootPath;
    this.intelligence.indexProject(projectRoot);

    const model = await this.selectModel('coding');

    const appliedChanges: FileChange[] = [];
    const pendingApprovals: string[] = [];

    for (const step of plan.steps) {
      if (step.status !== 'pending') continue;

      this.scheduler.updateTask(params.taskId, {
        awaitingApprovalId: null,
      });
      this.setStepStatus(params.taskId, step.id, 'running');

      // Ask the model to generate concrete file changes for this step.
      const changes = await this.generateChangesForStep(
        model,
        task,
        step,
        projectRoot,
        appliedChanges,
      );

      for (const change of changes) {
        // Validate the change before proposing.
        const validation = this.validateChange(change, projectRoot);
        change.warnings = validation.warnings;

        // Create an approval for each change.
        const approval = this.approvals.create({
          projectId: params.projectId,
          taskId: params.taskId,
          action: change.changeType === 'delete' ? 'delete-file' : 'write-file',
          description: change.description,
          params: {
            path: change.path,
            changeType: change.changeType,
            originalContent: change.originalContent,
            proposedContent: change.proposedContent,
          },
        });
        pendingApprovals.push(approval.id);
        appliedChanges.push(change);
      }

      this.setStepStatus(params.taskId, step.id, 'completed');
    }

    if (pendingApprovals.length > 0) {
      this.scheduler.updateTask(params.taskId, {
        status: 'awaiting-approval',
        awaitingApprovalId: pendingApprovals[0] ?? null,
      });
    } else {
      this.scheduler.updateTask(params.taskId, {
        status: 'completed',
        endedAt: new Date().toISOString(),
      });
    }

    return { appliedChanges, pendingApprovals };
  }

  /** Apply an already-approved change through the change applier (Workspace Host). */
  async applyApprovedChange(approvalId: string): Promise<void> {
    const approval = this.approvals.get(approvalId);
    if (!approval) throw new Error('Approval not found');
    if (approval.status !== 'pending') throw new Error('Approval is not pending');
    if (!this.changeApplier) {
      throw new Error('No change applier is configured');
    }

    const change: FileChange = {
      path: String(approval.params.path ?? ''),
      changeType: (approval.params.changeType as FileChange['changeType']) ?? 'modify',
      originalContent: (approval.params.originalContent as string | null) ?? null,
      proposedContent: (approval.params.proposedContent as string | null) ?? null,
      additions: 0,
      deletions: 0,
      description: approval.description,
      warnings: [],
    };

    console.error(`DEBUG applyApprovedChange: calling changeApplier for ${approvalId}, changeApplier type: ${typeof this.changeApplier}`);

    await this.changeApplier({
      id: approval.id,
      action: approval.action,
      params: approval.params,
      projectId: approval.projectId,
    });

    console.error(`DEBUG applyApprovedChange: changeApplier completed for ${approvalId}`);
    this.approvals.decide(approvalId, 'approved', 'user');

    // If this was the task's awaiting approval, check if more approvals remain.
    const task = this.scheduler.get(approval.taskId ?? '');
    if (task && task.awaitingApprovalId === approvalId) {
      const pending = this.approvals.listPending(task.projectId).filter(
        (a) => a.taskId === task.id,
      );
      if (pending.length > 0) {
        this.scheduler.updateTask(task.id, {
          awaitingApprovalId: pending[0]?.id ?? null,
        });
      } else {
        this.scheduler.updateTask(task.id, {
          status: 'completed',
          endedAt: new Date().toISOString(),
        });
      }
    }
  }

  // =========================================================================
  // Stage 4: Verification
  // =========================================================================

  async verify(params: CoderVerifyParams): Promise<CoderVerifyResult> {
    const task = this.scheduler.get(params.taskId);
    if (!task) throw new Error('Task not found');

    const projectRoot = params.rootPath;

    const results: VerificationResult[] = [];

    for (const check of params.checks) {
      const start = Date.now();
      let status: VerificationResult['status'] = 'not-run';
      let output = '';
      let error: string | undefined;

      try {
        switch (check) {
          case 'typecheck': {
            const res = await this.runRuntimeTask(
              projectRoot,
              'typecheck',
              VERIFICATION_TIMEOUT_MS,
            );
            status = res.status === 'passed' ? 'passed' : 'failed';
            output = res.output;
            break;
          }
          case 'lint': {
            const res = await this.runRuntimeTask(
              projectRoot,
              'lint',
              VERIFICATION_TIMEOUT_MS,
            );
            status = res.status === 'passed' ? 'passed' : 'failed';
            output = res.output;
            break;
          }
          case 'test': {
            const res = await this.runRuntimeTask(
              projectRoot,
              'test',
              VERIFICATION_TIMEOUT_MS,
            );
            status = res.status === 'passed' ? 'passed' : 'failed';
            output = res.output;
            break;
          }
          case 'build': {
            const res = await this.runRuntimeTask(
              projectRoot,
              'build',
              VERIFICATION_TIMEOUT_MS,
            );
            status = res.status === 'passed' ? 'passed' : 'failed';
            output = res.output;
            break;
          }
        }
      } catch (err) {
        status = 'failed';
        error = err instanceof Error ? err.message : String(err);
        output = error;
      }

      results.push({
        taskId: params.taskId,
        check,
        status,
        output,
        ...(error ? { error } : {}),
        durationMs: Math.max(0, Date.now() - start),
      });
    }

    this.verificationResults.set(params.taskId, results);

    // If any check failed, mark the task as needing repair.
    const anyFailed = results.some((r) => r.status === 'failed');
    if (anyFailed) {
      this.scheduler.updateTask(params.taskId, {
        status: 'failed',
        error: 'Verification failed',
        endedAt: new Date().toISOString(),
      });
    } else {
      this.scheduler.updateTask(params.taskId, {
        status: 'completed',
        endedAt: new Date().toISOString(),
      });
    }

    return { results };
  }

  // =========================================================================
  // Stage 5: Repair
  // =========================================================================

  async repair(params: CoderRepairParams): Promise<CoderRepairResult> {
    const task = this.scheduler.get(params.taskId);
    if (!task) throw new Error('Task not found');

    const results = this.verificationResults.get(params.taskId) ?? [];
    const failed = results.filter((r) => r.status === 'failed');
    if (failed.length === 0) {
      return { attempts: [], resolved: true };
    }

    const projectRoot = params.rootPath;
    this.intelligence.indexProject(projectRoot);

    const model = await this.selectModel('coding');
    const attempts: RepairAttempt[] = [];

    for (let attempt = 0; attempt < Math.min(params.maxAttempts, MAX_REPAIR_ATTEMPTS); attempt++) {
      const failure = failed
        .map((r) => `${r.check}: ${r.output.slice(0, 1000)}`)
        .join('\n');

      const attemptRecord: RepairAttempt = {
        attemptNumber: attempt + 1,
        failure,
        fix: '',
        status: 'pending',
      };

      try {
        // Ask the model to propose a fix.
        const system = `You are a senior software engineer fixing a verification failure.
The following checks failed. Propose a fix as file changes.

Project root: ${projectRoot}
Failed checks:
${failure}

Return JSON only, no markdown fences, with key "changes": array of {path, changeType: "create"|"modify"|"delete", proposedContent, description}`;

        const response = await this.ollama.chat({
          model,
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: `Task goal: ${task.description}\n` },
          ],
        });

        let parsed: { changes?: unknown } = {};
        try {
          parsed = this.parseJsonResponse(response.message.content) as { changes?: unknown };
        } catch {
          parsed = {};
        }

        const rawChanges = Array.isArray(parsed.changes) ? parsed.changes : [];
        const fixesApplied: FileChange[] = [];

        for (const rc of rawChanges) {
          const change: FileChange = {
            path: String(rc.path ?? ''),
            changeType: (rc.changeType as FileChange['changeType']) ?? 'modify',
            originalContent: null,
            proposedContent: String(rc.proposedContent ?? ''),
            additions: 0,
            deletions: 0,
            description: String(rc.description ?? 'Fix verification failure'),
            warnings: [],
          };
          fixesApplied.push(change);
        }

        // Create approvals for the fixes.
        for (const change of fixesApplied) {
          const approval = this.approvals.create({
            projectId: params.projectId,
            taskId: params.taskId,
            action:
              change.changeType === 'delete' ? 'delete-file' : 'write-file',
            description: change.description,
            params: {
              path: change.path,
              changeType: change.changeType,
              originalContent: change.originalContent,
              proposedContent: change.proposedContent,
            },
          });
          this.pendingApprovalsForRepair.push(approval.id);
        }

        attemptRecord.fix = `Proposed ${fixesApplied.length} change(s) for approval`;
        attemptRecord.status = 'completed';
      } catch (err) {
        attemptRecord.fix = '';
        attemptRecord.status = 'failed';
      }

      attempts.push(attemptRecord);

      if (attempts.some((a) => a.status === 'completed')) {
        // After proposing fixes, re-verify.
        const reverify = await this.verify({
          projectId: params.projectId,
          taskId: params.taskId,
          checks: failed.map((r) => r.check),
          rootPath: params.rootPath,
        });
        const stillFailed = reverify.results.some((r) => r.status === 'failed');
        if (!stillFailed) {
          return { attempts, resolved: true };
        }
      }
    }

    return { attempts, resolved: false };
  }

  // =========================================================================
  // Helpers
  // =========================================================================

  private pendingApprovalsForRepair: string[] = [];

  /**
   * Parse a JSON response from the model, handling markdown code fences
   * and extracting JSON objects from mixed content.
   */
  private parseJsonResponse(content: string): unknown {
    const stripped = content.trim()
      .replace(/^```json\s*/, '')
      .replace(/^```\s*/, '')
      .replace(/\s*```$/, '');
    try {
      return JSON.parse(stripped);
    } catch {
      // Try to find a JSON object within the response
      const start = stripped.indexOf('{');
      const end = stripped.lastIndexOf('}');
      if (start !== -1 && end !== -1 && end > start) {
        try {
          return JSON.parse(stripped.substring(start, end + 1));
        } catch {
          return {};
        }
      }
      return {};
    }
  }

  private async selectModel(purpose: 'analysis' | 'planning' | 'coding'): Promise<string> {
    try {
      const models = await this.ollama.listModels();
      const names = models.map((m) => m.name);

      // Prefer coding-capable models for implementation.
      if (purpose === 'coding') {
        for (const preferred of [
          'qwen2.5-coder:3b',
          'qwen2.5-coder:7b',
          'qwen2.5-coder:14b',
          'qwen3:latest',
          'qwen2.5:7b',
        ]) {
          if (names.includes(preferred)) return preferred;
        }
      }

      // Smaller model for analysis/planning.
      if (purpose === 'analysis' || purpose === 'planning') {
        for (const preferred of [
          'qwen3:1.7b',
          'qwen2.5:1.5b',
          'qwen2.5:0.5b',
        ]) {
          if (names.includes(preferred)) return preferred;
        }
      }

      if (names.length > 0) return names[0]!;
    } catch {
      // Ollama unavailable; fall through.
    }
    return 'qwen3:latest';
  }

  private describeSnapshot(snapshot: ReturnType<Intelligence['snapshot']>): string {
    const lines: string[] = [];
    lines.push(`Files indexed: ${snapshot.files.size}`);
    lines.push(`Boundaries: ${snapshot.boundaries.map((b) => `${b.name} (${b.fileCount} files)`).join(', ')}`);
    for (const [relPath, role] of snapshot.roles) {
      lines.push(`  ${relPath}: ${role}`);
    }
    return lines.join('\n');
  }

  private async generateChangesForStep(
    model: string,
    task: Task,
    step: PlanStep,
    projectRoot: string,
    previousChanges: FileChange[],
  ): Promise<FileChange[]> {
    const relevantFiles = step.files;
    const fileContexts: string[] = [];

    for (const file of relevantFiles) {
      const full = path.join(projectRoot, file);
      let content = '';
      try {
        const fs = require('node:fs');
        content = fs.readFileSync(full, 'utf8');
      } catch {
        content = '<<file does not exist>>';
      }
      fileContexts.push(`--- ${file} ---\n${content.slice(0, 3000)}`);
    }

    const system = `You are a senior software engineer implementing a plan step.
Generate the exact file changes needed for this step. Return JSON only.

Available files (truncated to 3000 chars each):
${fileContexts.join('\n\n')}

Return JSON with key "changes": array of {path, changeType: "create"|"modify"|"delete", originalContent, proposedContent, description}`;

    const response = await this.ollama.chat({
      model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: `Step: ${step.label}\n${step.description}\nGoal: ${task.description}\n` },
      ],
    });

    console.error(`DEBUG MODEL RESPONSE for step "${step.label}": ${response.message.content}`);

    let parsed: { changes?: unknown } = {};
    try {
      parsed = this.parseJsonResponse(response.message.content) as { changes?: unknown };
    } catch {
      parsed = {};
    }

    const rawChanges = Array.isArray(parsed.changes) ? parsed.changes : [];
    const changes: FileChange[] = [];

    for (const rc of rawChanges) {
      const filePath = String(rc.path ?? '');
      const changeType = (rc.changeType as FileChange['changeType']) ?? 'modify';
      const full = path.join(projectRoot, filePath);
      let originalContent: string | null = null;
      try {
        const fs = require('node:fs');
        if (changeType === 'modify' || changeType === 'delete') {
          originalContent = fs.readFileSync(full, 'utf8');
        }
      } catch {
        originalContent = null;
      }
      changes.push({
        path: filePath,
        changeType,
        originalContent,
        proposedContent: changeType === 'delete' ? null : String(rc.proposedContent ?? ''),
        additions: 0,
        deletions: 0,
        description: String(rc.description ?? `Change ${filePath}`),
        warnings: [],
      });
    }

    return changes;
  }

  private validateChange(change: FileChange, projectRoot: string): {
    valid: boolean;
    warnings: string[];
  } {
    const warnings: string[] = [];
    const full = path.join(projectRoot, change.path);

    if (change.changeType === 'create') {
      const fs = require('node:fs');
      try {
        fs.accessSync(full);
        warnings.push(`File already exists: ${change.path}`);
      } catch {
        // File doesn't exist - good for create.
      }
    }

    if (change.changeType === 'modify' || change.changeType === 'delete') {
      try {
        const fs = require('node:fs');
        fs.accessSync(full);
      } catch {
        warnings.push(`File does not exist: ${change.path}`);
      }
    }

    if (
      change.proposedContent &&
      change.proposedContent.length > 16 * 1024 * 1024
    ) {
      warnings.push('Proposed content exceeds 16 MB limit.');
    }

    return { valid: warnings.length === 0, warnings };
  }

  private setStepStatus(
    taskId: string,
    stepId: string,
    status: PlanStep['status'],
  ): void {
    const plan = this.plans.get(taskId);
    if (!plan) return;
    const step = plan.steps.find((s) => s.id === stepId);
    if (!step) return;
    step.status = status;
    const now = new Date().toISOString();
    if (status === 'running') step.startedAt = now;
    if (status === 'completed' || status === 'failed') step.endedAt = now;
  }

  private async runRuntimeTask(
    projectRoot: string,
    category: 'typecheck' | 'lint' | 'test' | 'build',
    timeoutMs: number,
  ): Promise<{ status: 'passed' | 'failed'; output: string }> {
    // Map category to common package script names.
    const scriptMap: Record<string, string[]> = {
      typecheck: ['typecheck', 'type-check', 'tsc'],
      lint: ['lint', 'eslint'],
      test: ['test', 'tests'],
      build: ['build', 'compile'],
    };
    const candidates = scriptMap[category] ?? [];

    // Detect available scripts via intelligence/runtime detection.
    // For now, try the most common script directly.
    for (const script of candidates) {
      try {
        const { execFileSync } = require('node:child_process');
        const result = execFileSync('npm', ['run', script], {
          cwd: projectRoot,
          encoding: 'utf8',
          timeout: timeoutMs,
          maxBuffer: 10 * 1024 * 1024,
        });
        return { status: 'passed', output: result };
      } catch (err: any) {
        const output = err.stdout ?? err.stderr ?? err.message ?? String(err);
        return { status: 'failed', output: String(output) };
      }
    }

    return { status: 'failed', output: `No ${category} script found in package.json` };
  }
}
